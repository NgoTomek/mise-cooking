const {chromium}=require('playwright');
const {streamingOnly}=require('./stream-only.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const {pathToFileURL}=require('node:url');
const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');

const appRoot=path.resolve(__dirname,'..');
// Screenshots go to $MISE_TEST_OUTPUT when set, otherwise artifacts/.
const artifacts=process.env.MISE_TEST_OUTPUT||path.join(appRoot,'artifacts');
// Session timeouts: an Undo now also saves when it happened (cook.undoneAt),
// so it counts as activity. "Exactly" below means every other field.
const withoutUndoneAt=cook=>{if(!cook||typeof cook!=='object')return cook;const {undoneAt,...rest}=cook;return rest;};
const sleep=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
const mediaOrigin='https://handoff-video-fixture.test';

async function availablePort(){
  const listener=net.createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
  const port=listener.address().port;
  await new Promise((resolve,reject)=>listener.close(error=>error?reject(error):resolve()));
  return port;
}

async function stopServer(server){
  if(!server?.pid||server.exitCode!==null||server.signalCode!==null)return;
  const exited=once(server,'exit');server.kill('SIGTERM');
  const force=setTimeout(()=>server.kill('SIGKILL'),3000);force.unref();
  try{await exited;}finally{clearTimeout(force);}
}

(async()=>{
  // Nothing in this test talks to the user's saved kitchen or source media.
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-handoff-ui-'));
  let server,browser,serverError,serverLog='';
  const passed=[];
  try{
    const fixture=path.join(temporary,'original-test-pattern.webm');
    const generated=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','4','-an','-c:v','libvpx','-b:v','300k','-deadline','realtime','-cpu-used','8','-threads','1','-y',fixture],{encoding:'utf8',timeout:30000});
    assert.equal(generated.status,0,generated.error||generated.stderr);
    const clip=fs.readFileSync(fixture),port=await availablePort(),base=`http://127.0.0.1:${port}`,env={...process.env};
    for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_)/.test(key))delete env[key];
    Object.assign(env,{MISE_DB_PATH:path.join(temporary,'test.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
    server=spawn(path.join(appRoot,'.venv/bin/python'),['server.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
    server.on('error',error=>{serverError=error;});
    for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{serverLog=(serverLog+chunk.toString()).slice(-12000);});
    let ready=false;
    for(let attempt=0;attempt<100;attempt++){
      if(serverError)throw serverError;
      if(server.exitCode!==null)throw new Error(`Test server exited: ${serverLog}`);
      try{if((await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok){ready=true;break;}}catch{}
      await sleep(100);
    }
    assert.ok(ready,serverLog);
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
    const context=await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce'});
    context.setDefaultTimeout(15000);
    const errors=[];
    context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
    await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    await context.route(mediaOrigin+'/**',async route=>{
      const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||'');
      const headers={'access-control-allow-origin':'*','accept-ranges':'bytes','cache-control':'no-store'};
      if(range){
        const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),clip.length-1):clip.length-1;
        return route.fulfill({status:206,contentType:'video/webm',headers:{...headers,'content-range':`bytes ${start}-${end}/${clip.length}`},body:clip.subarray(start,end+1)});
      }
      return route.fulfill({status:200,contentType:'video/webm',headers,body:clip});
    });
    const request=context.request;
    const getSession=async()=>{
      const response=await request.get(base+'/api/session');assert.equal(response.status(),200);return response.json();
    };
    const putSession=async state=>{
      const response=await request.put(base+'/api/session',{data:state});assert.equal(response.status(),200,await response.text());return response.json();
    };
    const {createCook}=await import(pathToFileURL(path.join(appRoot,'web/guided.js')).href);
    const recipe=JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures/recipes.json'),'utf8'))[0];
    const imported=await request.post(base+'/api/import-text',{data:{title:'Isolated handoff fixture',text:'Ingredients:\n1 test portion\n\nSteps:\nPrepare the test portion.'}});
    assert.equal(imported.status(),200,await imported.text());
    recipe.id=(await imported.json()).id;recipe.title='Isolated handoff fixture';
    recipe.steps.push({text:'Keep the separate practice sauce cooking.',timerLabel:'Start separate sauce',timerSeconds:120,background:true,dependsOn:[],afterStart:[],runningLabel:'Separate sauce',completionLabel:'Sauce ready',checkpoint:'Confirm this separate food only when ready.',ingredients:[],phase:'cook'});
    recipe.steps.forEach((step,index)=>{
      // A distinct URL per checkpoint proves that promotion actually switches
      // to the next demonstration, rather than retaining the old video node.
      if(step.video)step.video={url:`${mediaOrigin}/${index}.webm`,sourceUrl:'https://example.com/original-qa-clip',posterUrl:null,credit:'Original locally generated QA clip',caption:`Checkpoint ${index}`,startSeconds:0,endSeconds:4};
    });
    const updated=await request.put(base+'/api/recipes/'+encodeURIComponent(recipe.id),{data:recipe});
    assert.equal(updated.status(),200,await updated.text());
    const stored=await updated.json();
    assert.equal(stored.steps[4].handoffTo,6);assert.equal(stored.steps[6].handoffTo,7);
    assert.equal(stored.steps[6].startLabel,'Greens in');
    passed.push('authored handoff and physical-confirmation labels survive recipe storage');

    const initialTime=Date.now();
    const setup=async(now,{equipmentReady=false,noodlesStarted=false}={})=>{
      const session=await getSession(),cook=createCook(stored,now-120000);
      for(const index of [0,1,2,3,...(equipmentReady?[5]:[])])Object.assign(cook.steps[index],{startedAt:now-100000+index*10000,completedAt:now-99000+index*10000});
      if(noodlesStarted)cook.steps[4].startedAt=now;
      cook.steps[11].startedAt=now-15000;
      session.activeRecipeId=stored.id;
      session.recipes[stored.id]={stepIndex:equipmentReady?4:5,completed:cook.steps.filter(step=>step.completedAt!==null).map(step=>step.index),checkedIngredients:[0],cook};
      session.notes[stored.id]='Original saved note remains intact.';
      return putSession(session);
    };
    let session=await setup(initialTime);
    const page=await context.newPage(),writes=[];
    page.on('request',request=>{if(request.method()==='PUT'&&new URL(request.url()).pathname==='/api/session')writes.push(request.postDataJSON());});
    await page.clock.install({time:initialTime-1000});await page.clock.pauseAt(initialTime);
    await page.goto(base+'/glasses');
    const action=(name,index)=>page.locator(`[data-action="${name}"][data-index="${index}"]`);
    const food=index=>page.locator(`[data-action="guided-food-done"][data-index="${index}"]`);
    const current=()=>page.locator('[data-checklist-state="current"]');
    const saveAction=async operation=>{
      const saved=page.waitForResponse(response=>response.url()===base+'/api/session'&&response.request().method()==='PUT');
      await operation();const response=await saved;assert.equal(response.status(),200,await response.text());
      await page.locator('#connection').filter({hasText:'Saved in your kitchen'}).waitFor({state:'attached'});
      return getSession();
    };
    const assertClip=async index=>{
      await current().locator('video').waitFor();
      const expected=`${mediaOrigin}/${index}.webm`;
      for(let attempt=0;attempt<100;attempt++){
        if(await current().locator('video').evaluate(video=>video.currentSrc)===expected)return;
        await sleep(50);
      }
      assert.equal(await current().locator('video').evaluate(video=>video.currentSrc),expected);
    };
    const assertFits=async locator=>{
      const bounds=await locator.boundingBox();assert.ok(bounds&&bounds.x>=0&&bounds.y>=0&&bounds.x+bounds.width<=601&&bounds.y+bounds.height<=601,JSON.stringify(bounds));
    };
    const assertActionContentsFit=async locator=>{
      const overflow=await locator.evaluate(button=>{
        const outer=button.getBoundingClientRect();
        return Array.from(button.children).map(child=>({text:child.textContent,...Object.fromEntries(['left','right','top','bottom'].map(key=>[key,child.getBoundingClientRect()[key]]))}))
          .filter(child=>child.left<outer.left||child.right>outer.right||child.top<outer.top||child.bottom>outer.bottom);
      });
      assert.deepEqual(overflow,[],'Physical-action labels and icons stay inside their button');
    };
    await action('guided-finish',5).waitFor();
    assert.equal(await action('guided-start',4).count(),0,'The noodles cannot begin before the strainer is ready');
    session=await saveAction(()=>action('guided-finish',5).click());
    await action('guided-start',4).waitFor();
    assert.match(await action('guided-start',4).innerText(),/Noodles in/);
    session=await saveAction(()=>action('guided-start',4).click());
    const noodleStart=session.recipes[stored.id].cook.steps[4].startedAt;
    const otherFood=structuredClone(session.recipes[stored.id].cook.steps[11]);
    assert.equal(noodleStart,initialTime);
    // Nothing else to do while the noodles cook: the glasses show its clock
    // and "Coming up · in 0:45" with the next step (and its clip as a preview).
    assert.match(await page.locator('#main [data-up-next]').innerText(),/^Coming up · in 0:45\s+Add the greens$/);
    assert.match(await page.locator('#main [data-waiting-clock="4"]').innerText(),/0:45\s+left/);
    passed.push('equipment is ready before the short timer, then Noodles in starts the food clock');
    const beforeDue=structuredClone(session);writes.length=0;
    // A control the cook chose (···) keeps focus when the clock promotes the
    // handoff. (Rail rows are display only on the glasses: one food rule.)
    await page.locator('#main .checklist-toolbar [data-action="hud-more"]').focus();
    await page.clock.runFor(45000);
    await action('guided-handoff',6).waitFor();
    assert.equal(await action('guided-handoff',6).getAttribute('data-from-index'),'4');
    assert.equal(await action('guided-handoff',6).getAttribute('data-cook-id'),session.recipes[stored.id].cook.id);
    assert.match(await current().getByRole('heading').innerText(),/Add the greens/);
    assert.match(await action('guided-handoff',6).innerText(),/Greens in/);
    await assertClip(6);await assertFits(current().locator('video'));await assertFits(action('guided-handoff',6));await assertActionContentsFit(action('guided-handoff',6));
    assert.deepEqual(await page.evaluate(()=>({action:document.activeElement?.dataset.action,index:document.activeElement?.dataset.index})),{action:'hud-more',index:undefined},'Clock promotion preserves a control the cook chose');
    assert.deepEqual(await getSession(),beforeDue,'Timer expiry changes presentation only');assert.equal(writes.length,0);
    passed.push('expiry promotes the next action and its clip without writes, clipping or focus theft');

    await page.clock.runFor(12000);
    const confirmationTime=await page.evaluate(()=>Date.now());writes.length=0;
    session=await saveAction(()=>action('guided-handoff',6).click());
    assert.equal(writes.length,1,'One physical handoff is one atomic saved change');
    const greens=session.recipes[stored.id].cook;
    assert.equal(greens.steps[4].startedAt,noodleStart);assert.equal(greens.steps[4].completedAt,confirmationTime);
    assert.equal(greens.steps[6].startedAt,confirmationTime);assert.equal(greens.steps[6].completedAt,null);
    assert.deepEqual(greens.steps[11],otherFood,'Unrelated food retains its original timer');
    assert.equal(await page.locator('[data-background-step="4"]').count(),0);
    // One clock per food: the large waiting clock shows the
    // greens' 0:10 and their rail tile keeps only what confirming records.
    assert.equal(await page.locator('[data-waiting-clock="6"] [data-clock-value]').innerText(),'0:10');
    assert.equal(await page.locator('[data-background-step="6"] [data-food-elapsed]').isVisible(),false,'No second, visible clock for the greens');
    assert.match(await page.locator('[data-background-step="6"]').innerText(),/→ Pot drained/);
    passed.push('late Greens in closes the noodles and starts the next timer at the actual confirmation time');

    // A mistaken Greens in (a double pinch) is one Undo away: the noodles resume
    // from its original start and the greens are not started.
    const undo=page.locator('#main [data-action="guided-undo"]');
    // One food rule: waiting on timed food that is not due,
    // there is no main button; focus parks on the Up next preview clip, else
    // Details. Rail rows are display only and never focused.
    const parkedOn=await page.evaluate(()=>document.querySelector('#main [data-up-next-preview] .step-video-surface')?'preview':'guided-details');
    assert.equal(await page.locator('#main .guided-actions .primary').count(),0,'No main button while waiting on food that is not due');
    if(parkedOn==='preview')assert.equal(await page.evaluate(()=>!!document.activeElement?.matches('#main [data-up-next-preview] .step-video-surface')),true,'Waiting on the greens: focus parks on the Up next preview clip');
    else assert.equal(await page.evaluate(()=>document.activeElement?.dataset.action),'guided-details','Waiting on the greens: focus parks on Details');
    assert.equal(await page.evaluate(()=>!!document.activeElement?.closest('.food-status-button')),false,'Never on a rail row');
    assert.notEqual(await page.evaluate(()=>document.activeElement?.dataset.index),'6','Focus is never on the greens row (0:10, not due), whose pinch is Pot drained');
    assert.deepEqual(await undo.evaluate(node=>({...node.dataset})),{action:'guided-undo',cookId:greens.id,kind:'handoff',index:'6',at:String(confirmationTime)});
    writes.length=0;
    session=await saveAction(()=>undo.click());
    assert.equal(writes.length,1,'One Undo is one saved write');
    const reopened=session.recipes[stored.id].cook;
    assert.deepEqual(reopened.steps[4],{...greens.steps[4],completedAt:null},'The noodles are running again from its original start');
    assert.deepEqual(reopened.steps[6],{...greens.steps[6],startedAt:null},'The greens are not started');
    assert.deepEqual(reopened.steps.filter((_,index)=>![4,6].includes(index)),greens.steps.filter((_,index)=>![4,6].includes(index)),'No other step changed');
    assert.match(await page.locator('#toast').innerText(),/^Greens in undone\. Noodles in the pot reopened/);
    await action('guided-handoff',6).waitFor();
    assert.equal(await page.locator('[data-background-step="4"] [data-food-elapsed]').innerText(),'0:57','The noodle clock counts from its original start');
    assert.deepEqual(await page.evaluate(()=>({action:document.activeElement?.dataset.action,index:document.activeElement?.dataset.index})),{action:'guided-handoff',index:'6'},'After Undo, Greens in is the focused main action again');
    session=await saveAction(()=>page.keyboard.press('Enter'));
    assert.deepEqual(withoutUndoneAt(session.recipes[stored.id].cook),withoutUndoneAt(greens),'One pinch records Greens in again at the same moment');
    assert.ok(Number.isFinite(session.recipes[stored.id].cook.undoneAt)&&session.recipes[stored.id].cook.undoneAt>=confirmationTime,'The Undo was saved as activity (undoneAt)');
    passed.push('Undo after Greens in restores the running noodles with its original start; one pinch confirms it again');

    await page.getByRole('button',{name:'Step details',exact:true}).click();
    const dialog=page.getByRole('dialog');await dialog.waitFor();
    await dialog.getByRole('button',{name:'Close',exact:true}).focus();
    const dialogTitle=await page.locator('#modal-title').innerText();
    writes.length=0;
    await page.clock.runFor(9000);
    assert.equal(await action('guided-handoff',7).count(),0,'The second phase is not due early because the first confirmation was late');
    await page.clock.runFor(1000);
    assert.equal(await dialog.isVisible(),true,'An open details dialog is not dismissed by a timer');
    assert.equal(await page.locator('#modal-title').innerText(),dialogTitle,'The current dialog content stays stable');
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'close-modal','Timer updates preserve focus inside the dialog');
    assert.deepEqual(await getSession(),session);assert.equal(writes.length,0);
    await dialog.getByRole('button',{name:'Close',exact:true}).click();
    await action('guided-handoff',7).waitFor();await assertClip(7);
    assert.match(await action('guided-handoff',7).innerText(),/Pot drained/);
    await assertActionContentsFit(action('guided-handoff',7));
    passed.push('the next deadline is relative to confirmation and preserves open details and keyboard focus');
    // The clock changed the main button as the dialog closed: a pinch within
    // 1.5 s is taken as one aimed at the old screen.
    assert.equal(await page.evaluate(()=>{document.querySelector('#main .guided-actions .primary').click();return document.getElementById('toast').textContent;}),'Now: Pot drained. Pinch again when it’s ready.');
    assert.equal(writes.length,0,'A pinch right after the swap records nothing');
    await page.clock.runFor(1600);
    session=await saveAction(()=>action('guided-handoff',7).click());
    const draining=session.recipes[stored.id].cook;
    assert.equal(draining.steps[6].completedAt,draining.steps[7].startedAt);
    assert.equal(draining.steps[7].completedAt,null,'Draining the pot starts the drip; it does not mark it drained');
    assert.deepEqual(draining.steps[11],otherFood);
    await action('guided-finish',7).waitFor();
    assert.equal(await action('guided-finish',8).count(),0,'Filling the bowls is blocked until draining is explicitly done');
    assert.deepEqual(await page.evaluate(()=>({action:document.activeElement?.dataset.action,index:document.activeElement?.dataset.index})),{action:'guided-finish',index:'7'},'After a handoff, focus moves to the main action: drained');
    // Holding Enter is one press: auto-repeat never reaches the next action.
    await page.clock.runFor(1000);
    const beforeHeldEnter=structuredClone(session),writesBeforeHeld=writes.length;
    session=await saveAction(async()=>{await page.keyboard.down('Enter');await page.keyboard.down('Enter');await page.keyboard.down('Enter');await page.keyboard.up('Enter');});
    await sleep(200);
    assert.equal(writes.length,writesBeforeHeld+1,'A held Enter makes one cooking write');
    assert.equal(typeof session.recipes[stored.id].cook.steps[7].completedAt,'number','The press confirmed the drain');
    assert.equal(session.recipes[stored.id].cook.steps[8].startedAt,null,'Auto-repeat did not continue into filling the bowls');
    // An accidental drained confirmation is recoverable exactly.
    assert.equal(await page.locator('#main [data-action="guided-undo"]').getAttribute('data-kind'),'completion');
    session=await saveAction(()=>page.locator('#main [data-action="guided-undo"]').click());
    assert.deepEqual(withoutUndoneAt(session.recipes[stored.id].cook),withoutUndoneAt(beforeHeldEnter.recipes[stored.id].cook),'Undo restores the drain step exactly');
    await action('guided-finish',7).waitFor();
    await page.clock.runFor(1000);
    session=await saveAction(()=>action('guided-finish',7).click());
    await action('guided-finish',8).waitFor();
    passed.push('Pot drained puts focus on the drained confirmation; a held Enter confirms once and Undo restores it exactly');

    // The compact rail shortcut confirms the same physical handoff, including
    // deliberate early action. Pointer down/up events must not double-save it.
    let now=await page.evaluate(()=>Date.now());
    session=await setup(now,{equipmentReady:true,noodlesStarted:true});
    await page.reload();await food(4).waitFor();writes.length=0;
    const earlyBefore=structuredClone(session);
    await food(4).click();assert.deepEqual(await getSession(),earlyBefore);assert.equal(writes.length,0);
    session=await saveAction(()=>food(4).dblclick());
    assert.equal(writes.length,1);assert.equal(session.revision,earlyBefore.revision+1);
    assert.equal(session.recipes[stored.id].cook.steps[4].completedAt,session.recipes[stored.id].cook.steps[6].startedAt);
    assert.equal(session.recipes[stored.id].cook.steps[6].completedAt,null);
    assert.deepEqual(session.recipes[stored.id].cook.steps[11],earlyBefore.recipes[stored.id].cook.steps[11]);
    passed.push('early rail double-click makes one handoff and single click changes nothing');
    now=await page.evaluate(()=>Date.now());
    session=await setup(now,{equipmentReady:true,noodlesStarted:true});
    await page.reload();await food(4).waitFor();writes.length=0;
    // One food rule: on the glasses the rail row is display only, so a pinch
    // cannot reach it. Confirming before due on purpose is ··· → Food checks,
    // the same single atomic handoff; ↶ Undo restores it exactly.
    const pinchBefore=structuredClone(session);
    await page.clock.runFor(2000);
    assert.equal(await food(4).evaluate(el=>{el.focus();return document.activeElement===el;}),false,'The rail row cannot take focus');
    assert.equal(await food(4).evaluate(el=>el.tagName),'DIV','The rail row is not a button on the glasses');
    await page.keyboard.press('Enter');await sleep(300);
    if(await page.locator('#modal').evaluate(d=>d.open)){await page.keyboard.press('Escape');await sleep(200);}
    assert.equal(writes.length,0,'A pinch while waiting writes nothing');
    await page.locator('#main .checklist-toolbar [data-action="hud-more"]').click();
    await page.locator('#modal [data-action="guided-checks"]').click();
    await page.locator('#modal [data-action="guided-check"][data-index="4"]').click();
    session=await saveAction(()=>page.locator('#modal [data-action="guided-confirm-check"]').click());
    assert.equal(writes.length,1);
    assert.equal(session.recipes[stored.id].cook.steps[4].completedAt,session.recipes[stored.id].cook.steps[6].startedAt);
    session=await saveAction(()=>page.locator('#main .checklist-toolbar [data-action="guided-undo"]').click());
    assert.deepEqual(withoutUndoneAt(session.recipes[stored.id].cook),withoutUndoneAt(pinchBefore.recipes[stored.id].cook),'Undo restores the noodles exactly');
    passed.push('glasses rail rows are display only (no focus, a pinch writes nothing); ··· → Food checks confirms early as the single atomic handoff; Undo restores it exactly');
    await food(4).waitFor();session=await saveAction(()=>food(4).dblclick());
    assert.equal(session.recipes[stored.id].cook.steps[6].startedAt,session.recipes[stored.id].cook.steps[4].completedAt,'A laptop double-click makes the handoff again');

    fs.mkdirSync(artifacts,{recursive:true});
    await page.clock.runFor(10000);await action('guided-handoff',7).waitFor();
    await page.mouse.move(0,0);await page.screenshot({path:path.join(artifacts,'handoff-device-fixture.png'),fullPage:false});

    // Practice actions are intentionally disposable, but a tester's report is
    // useful only if it survives separately from that temporary cook.
    const realBaseline=await getSession(),practice=await context.newPage(),practiceWrites=[];
    practice.on('request',request=>{if(request.method()==='PUT'&&new URL(request.url()).pathname==='/api/session')practiceWrites.push(request.postDataJSON());});
    const practiceNow=Date.now();
    await practice.clock.install({time:practiceNow-1000});await practice.clock.pauseAt(practiceNow);
    await practice.goto(`${base}/glasses?preview=1&demo=1&speed=1&recipe=${encodeURIComponent(stored.id)}`);
    const practiceAction=(name,index)=>practice.locator(`[data-action="${name}"][data-index="${index}"]`);
    await practiceAction('guided-finish',0).click();
    await practiceAction('guided-start',1).click();
    await practiceAction('guided-finish',2).click();
    await practiceAction('guided-finish',3).click();
    await practiceAction('guided-finish',5).click();
    await practiceAction('guided-food-done',1).dblclick();
    await practiceAction('guided-start',4).click();
    await practice.clock.runFor(45000);
    await practiceAction('guided-handoff',6).waitFor();
    assert.deepEqual(await getSession(),realBaseline);assert.equal(practiceWrites.length,0,'Practice and its clock do not save cooking progress');
    await practice.getByRole('button',{name:'More cooking tools',exact:true}).click();
    await practice.locator('[data-action="practice-feedback"]').click();
    const feedback=practice.locator('#practice-feedback-form');await feedback.waitFor();
    assert.match(await feedback.innerText(),/Add the greens/,'Feedback identifies the displayed handoff, not the previous timer');
    await feedback.locator('[name="category"][value="awkward-timing"]').check();
    await feedback.locator('[name="note"]').fill('The greens prompt needs to be clearer.');
    await practice.clock.runFor(25000);
    assert.equal(await feedback.isVisible(),true,'Feedback remains open while food timers keep running');
    const feedbackSaved=practice.waitForResponse(response=>response.url()===base+'/api/session'&&response.request().method()==='PUT');
    await feedback.getByRole('button',{name:'Save feedback',exact:true}).click();
    const feedbackResponse=await feedbackSaved;assert.equal(feedbackResponse.status(),200,await feedbackResponse.text());
    await feedback.waitFor({state:'hidden'});
    const afterFeedback=await getSession();
    assert.equal(practiceWrites.length,1,'Only the explicit feedback save writes to the real kitchen');
    assert.equal(afterFeedback.revision,realBaseline.revision+1);
    for(const key of ['activeRecipeId','recipes','timers','notes'])assert.deepEqual(afterFeedback[key],realBaseline[key],`Feedback preserves the real kitchen ${key}`);
    assert.deepEqual(afterFeedback.feedback.slice(0,-1),realBaseline.feedback);
    const report=afterFeedback.feedback.at(-1);
    assert.equal(report.type,'practice-feedback');assert.equal(report.recipeId,stored.id);
    assert.equal(report.stepIndex,6);assert.equal(report.stepLabel,'Add the greens');
    assert.notEqual(report.cookId,realBaseline.recipes[stored.id].cook.id,'The report belongs to the isolated practice attempt');
    assert.equal(report.category,'awkward-timing');assert.equal(report.note,'The greens prompt needs to be clearer.');
    assert.equal(report.runningFoodTimers.find(timer=>timer.stepIndex===4).elapsedSeconds,45,'The report captures the issue when opened, not after typing');
    assert.equal(await practiceAction('guided-handoff',6).isVisible(),true,'Saving feedback leaves the temporary cook at its pending handoff');
    // Closing a glasses dialog pops its Back guard asynchronously; let that
    // same-document traversal finish so it cannot abort the reload.
    await practice.waitForFunction(()=>!history.state?.miseDialog);await practice.waitForTimeout(50);
    await practice.reload();
    assert.deepEqual(await getSession(),afterFeedback,'The report survives a reload that resets disposable practice');
    passed.push('practice feedback stores the displayed checkpoint and opening-time timer context without touching real progress');
    await practice.goto(base);
    await practice.locator('[data-action="review-practice-feedback"]').click();
    const review=practice.getByRole('dialog',{name:'Practice feedback',exact:true});
    await review.getByText('The greens prompt needs to be clearer.',{exact:true}).waitFor();
    assert.match(await review.innerText(),/Add the greens/);
    assert.match(await review.innerText(),/Awkward timing/);
    assert.deepEqual(await getSession(),afterFeedback,'Reviewing practice feedback is read-only');
    assert.equal(practiceWrites.length,1);
    passed.push('the dashboard exposes saved checkpoint feedback without changing the kitchen');
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({isolatedDatabase:true,syntheticMedia:true,passed,errors,screenshots:['handoff-device-fixture.png']},null,2));
  }finally{
    try{if(browser)await browser.close();}finally{try{await stopServer(server);}finally{fs.rmSync(temporary,{recursive:true,force:true});}}
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
