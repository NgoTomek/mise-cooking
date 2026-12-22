const {chromium}=require('playwright');
const {streamingOnly}=require('./stream-only.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');

const appRoot=path.resolve(__dirname,'..');
// Screenshots go to $MISE_TEST_OUTPUT when set, otherwise artifacts/.
const artifacts=process.env.MISE_TEST_OUTPUT||path.join(appRoot,'artifacts');
const sleep=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
const mediaOrigin='https://parallel-video-fixture.test';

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
  // A disposable database, an ephemeral local port and original generated media
  // keep every action in this test separate from the user's actual kitchen.
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-parallel-ui-'));
  let server,browser,serverError,serverLog='';
  try{
    const fixture=path.join(temporary,'test-pattern.webm');
    const generated=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','4','-an','-c:v','libvpx','-b:v','300k','-deadline','realtime','-cpu-used','8','-threads','1','-y',fixture],{encoding:'utf8',timeout:30000});
    assert.equal(generated.status,0,`ffmpeg could not create the original test clip: ${generated.error||generated.stderr}`);
    const clip=fs.readFileSync(fixture);
    const port=await availablePort(),base=`http://127.0.0.1:${port}`,env={...process.env};
    for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_)/.test(key))delete env[key];
    Object.assign(env,{MISE_DB_PATH:path.join(temporary,'test.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
    server=spawn(path.join(appRoot,'.venv/bin/python'),['server.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
    server.on('error',error=>{serverError=error;});
    for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{serverLog=(serverLog+chunk.toString()).slice(-12000);});
    let ready=false;
    for(let attempt=0;attempt<100;attempt++){
      if(serverError)throw serverError;
      if(server.exitCode!==null)throw new Error(`Test server exited: ${serverLog}`);
      try{const response=await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)});if(response.ok){ready=true;break;}}catch{}
      await sleep(100);
    }
    assert.ok(ready,`Test server did not become ready: ${serverLog}`);
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
    const context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce'});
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
    const getSession=async()=>{const response=await request.get(base+'/api/session');assert.equal(response.status(),200);return response.json();};
    const selectFixtureRecipe=async id=>{
      // The companion website now browses recipes without starting a cook.
      // Seed only this disposable kitchen's selection, then exercise cooking
      // and cross-screen synchronization through the glasses interface.
      const session=await getSession();session.activeRecipeId=id;
      session.recipes[id] ||= {stepIndex:0,completed:[],checkedIngredients:[]};
      const response=await request.put(base+'/api/session',{data:session});
      assert.equal(response.status(),200,await response.text());
    };
    const saveAction=async(page,action)=>{
      const saved=page.waitForResponse(response=>response.url()===base+'/api/session'&&response.request().method()==='PUT');
      await action();const response=await saved;assert.equal(response.status(),200,await response.text());
      await page.waitForFunction(()=>document.querySelector('#connection')?.textContent==='Saved in your kitchen');
      return getSession();
    };
    const action=(page,name,index)=>page.locator(`[data-action="${name}"][data-index="${index}"]`);
    const background=(page,index)=>page.locator(`[data-background-step="${index}"]`);
    // Glasses rail rows are display only (one food rule): not buttons.
    const foodStatus=(page,index)=>page.locator(`.food-status-button[data-action="guided-food-done"][data-index="${index}"]`);
    const openFoodCheck=async(page,index)=>{
      await page.getByRole('button',{name:'More cooking tools',exact:true}).click();
      await page.locator('[data-action="guided-checks"]').click();
      await action(page,'guided-check',index).click();
    };
    const seconds=text=>text.replace(/^\+/,'').split(':').reduce((total,value)=>total*60+Number(value),0);
    const inViewport=async(page,locator,label)=>{
      const box=await locator.boundingBox(),viewport=page.viewportSize();
      const clipped=await locator.evaluate(node=>{
        const box=node.getBoundingClientRect(),parents=[];
        for(let parent=node.parentElement;parent;parent=parent.parentElement){
          const style=getComputedStyle(parent),rect=parent.getBoundingClientRect();
          if(/hidden|clip|auto|scroll/.test(style.overflowY)&&(box.top<rect.top-1||box.bottom>rect.bottom+1))parents.push({className:parent.className,top:rect.top,bottom:rect.bottom});
        }
        return parents;
      });
      const fits=box&&box.x>=-1&&box.y>=-1&&box.x+box.width<=viewport.width+1&&box.y+box.height<=viewport.height+1&&!clipped.length;
      if(!fits){fs.mkdirSync(artifacts,{recursive:true});await page.screenshot({path:path.join(artifacts,'parallel-layout-failure.png'),fullPage:false});}
      assert.ok(fits,`${label}: ${JSON.stringify({box,viewport,clipped})}`);
    };
    const noOverflow=async(page,label)=>assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,label);
    const checklist=async(page,currentLabel,{completed=false,upcoming=2}={})=>{
      const list=page.locator('ol.cook-checklist');
      assert.equal(await list.isVisible(),true,'Cooking tasks form a visible ordered checklist');
      const current=list.locator('li[data-checklist-state="current"]');
      assert.equal(await current.count(),1,'Exactly one task is current');
      assert.equal(await current.getAttribute('aria-current'),'step','The current task exposes its step semantics');
      assert.match(await current.innerText(),new RegExp(currentLabel),'The checklist identifies the actual foreground task');
      const future=list.locator('li[data-checklist-state="upcoming"]');
      assert.equal(await future.count(),upcoming,`Exactly ${upcoming} upcoming tasks keep the checklist compact`);
      assert.equal(await future.locator('[data-action="guided-start"], [data-action="guided-finish"], [data-action="guided-confirm-check"]').count(),0,'Upcoming rows cannot bypass the active task or its dependency gates');
      assert.equal(await future.locator('[aria-checked="true"], input:checked').count(),0,'Future tasks never appear completed');
      assert.equal(await future.locator('input[type="checkbox"]:enabled, [role="checkbox"]:not([aria-disabled="true"])').count(),0,'Upcoming tasks are not fake completion toggles');
      if(completed){
        const done=list.locator('li[data-checklist-state="complete"]');
        assert.ok(await done.count()>0,'Completed work stays visible beside the current and next tasks');
        await inViewport(page,done.last(),'The most recent completed task fits the glasses checklist');
      }
      await inViewport(page,current,'The current checklist task stays in view');
      if(upcoming)await inViewport(page,future.nth(upcoming-1),'The second upcoming task stays in view');
    };
    const largeDemonstration=async(page,currentLabel,actionName,index,visibleAction)=>{
      const current=page.locator('[data-checklist-state="current"]');
      const heading=current.getByRole('heading',{name:currentLabel,exact:true});
      assert.equal(await heading.isVisible(),true,'The current task remains a separate heading');
      assert.equal(await heading.evaluate(node=>!!node.closest('button')),false,'The title is not an implicit completion button');
      const button=action(page,actionName,index);
      assert.equal((await button.locator('span').first().textContent()).trim(),visibleAction,'The cooking action uses a short, explicit button label');
      assert.match(await button.getAttribute('aria-label'),new RegExp('^'+visibleAction.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')),'The accessible action name includes its visible label');
      const video=current.locator('[data-step-video-host] video');
      await video.waitFor();
      const bounds=await video.boundingBox();
      assert.ok(bounds&&bounds.width>330,`The demonstration is wider than 330px in the native 600px viewport: ${JSON.stringify(bounds)}`);
      assert.equal(await video.evaluate(node=>getComputedStyle(node).objectFit),'contain','The large clip preserves the complete source framing');
      await inViewport(page,video,'The full demonstration fits the native optical viewport');
      await inViewport(page,button,'The primary cooking action remains visible below the demonstration');
      const actionBounds=await button.boundingBox();
      if(visibleAction==='Done')assert.ok(actionBounds.width<=160&&actionBounds.height>=44&&actionBounds.height<=48,`Done stays compact and touchable: ${JSON.stringify(actionBounds)}`);
      assert.equal(await current.locator('.current-quantities, .step-amounts').count(),0,'The live HUD omits the old labelled ingredient strip');
      assert.equal(await current.locator('.cue-label, .current-check').count(),0,'The compact HUD omits redundant Use and Check rows');
      assert.equal(await current.locator('#current-step, .step-text').count(),0,'Parallel video tasks keep the detailed action wording in Details');
      const detailsButton=current.getByRole('button',{name:'Step details',exact:true});
      await inViewport(page,detailsButton,'Step details are directly accessible beside the primary action');
      const currentBounds=await current.boundingBox(),detailsBounds=await detailsButton.boundingBox();
      assert.ok(detailsBounds.x+detailsBounds.width<=currentBounds.x+currentBounds.width+1,'Details stays in the main column without occupying food-timer space');
    };
    const quietCookChrome=async page=>{
      assert.equal(await page.locator('#choose-recipe').isVisible(),false,'Ongoing glasses cooking hides the Recipes header control');
      assert.equal(await page.locator('.glasses-top .brand').isVisible(),false,'Ongoing glasses cooking hides the repeated brand');
      const rail=page.locator('.background-rail');
      if(await rail.count()){
        assert.doesNotMatch(await rail.innerText(),/On the go/i,'The side rail omits the redundant heading');
        assert.doesNotMatch(await rail.locator('h1,h2,h3,h4,h5,h6,[role="heading"],.background-rail-heading').allTextContents().then(parts=>parts.join(' ')),/Still cooking/i,'The side rail has no redundant Still cooking heading');
      }
    };
    const compactFoodStatus=async(page,index,cookId,{timed=true,overdue=false}={})=>{
      const row=foodStatus(page,index),card=background(page,index);
      assert.equal(await row.isVisible(),true,'The compact food row is visible');
      assert.deepEqual(await row.evaluate(node=>({tag:node.tagName,tabIndex:node.tabIndex})),{tag:'DIV',tabIndex:-1},'On the glasses the rail row is display only: not a button, not a focus stop');
      assert.equal(await row.getAttribute('data-cook-id'),cookId,'The status action is tied to its current cooking attempt');
      const visibleText=await card.evaluate(node=>{
        const copy=node.cloneNode(true);
        for(const hidden of copy.querySelectorAll('.visually-hidden, [hidden]'))hidden.remove();
        return copy.textContent;
      });
      assert.doesNotMatch(visibleText,/\b(?:Elapsed|Goal|Check(?: now)?)\b/i,'The small food status omits redundant visible labels and separate check buttons');
      assert.equal(await card.locator('.visually-hidden').evaluateAll(nodes=>nodes.every(node=>getComputedStyle(node).clipPath==='inset(50%)')),true,'Accessible timing and gesture descriptions remain visually clipped');
      assert.equal(await card.locator('[data-action="guided-check"]').count(),0,'The side rail has no separate Check action');
      const box=await row.boundingBox();
      assert.ok(box&&box.height>=44,'Small food typography preserves at least a 44px pointer (double-click) target');
      await inViewport(page,row,'The compact food status fits the optical viewport');
      if(timed){
        assert.match(visibleText,/\d+:\d+\s*\/\s*\d+:\d+/,'The compact clock presents elapsed / target');
        assert.match((await row.locator('.visually-hidden').allTextContents()).join(' '),/Elapsed[\s\S]*goal/,'Assistive technology retains the elapsed and target meanings');
        const typography=await row.locator('[data-food-elapsed]').evaluate(node=>({size:parseFloat(getComputedStyle(node).fontSize),color:getComputedStyle(node).color}));
        assert.ok(typography.size<=18,`Food numbers remain secondary to the main instruction: ${typography.size}px`);
        if(overdue){
          const rgb=typography.color.match(/[\d.]+/g).map(Number);
          assert.ok(rgb[0]>rgb[1]+20&&rgb[0]>rgb[2]+20,`Overdue time turns red: ${typography.color}`);
          assert.ok(seconds(await row.locator('[data-food-elapsed]').textContent())>=seconds(await row.locator('[data-food-target]').textContent()),'The red status corresponds to an elapsed target');
        }
      }else assert.equal(await row.locator('[data-food-elapsed], [data-food-target]').count(),0,'Untimed food readiness has no fabricated clock');
    };
    const imported=await request.post(base+'/api/import-text',{data:{title:'Parallel cooking practice',text:'Ingredients:\n1 test portion\n\nSteps:\nAdd the practice noodles to the pot.\nChop the practice garnish.\nMix the practice dressing.\nArrange the serving dish.\nWarm the serving water.\nFinish the practice dish.'}});
    assert.equal(imported.status(),200,await imported.text());
    const recipe=await imported.json();
    recipe.flowVersion=2;
    const definitions=[
      {timerLabel:'Add noodles',timerSeconds:16,background:true,dependsOn:[],afterStart:[],runningLabel:'Noodles in the pot',completionLabel:'Noodles drained',checkpoint:'Test a noodle. Drain when it reaches the texture you want.'},
      {timerLabel:'Chop garnish',timerSeconds:null,background:false,dependsOn:[],afterStart:[0],checkpoint:'The pieces are an even size.'},
      {timerLabel:'Mix dressing',timerSeconds:null,background:false,dependsOn:[1],afterStart:[0],checkpoint:'The dressing is combined.'},
      {timerLabel:'Arrange serving dish',timerSeconds:null,background:false,dependsOn:[2],afterStart:[0],checkpoint:'The serving dish is ready.'},
      {timerLabel:'Warm serving water',timerSeconds:null,background:true,dependsOn:[3],afterStart:[],runningLabel:'Serving water heating',completionLabel:'Water checked',checkpoint:'Check the serving water and turn off the heat when ready.'},
      {timerLabel:'Finish dish',timerSeconds:null,background:false,dependsOn:[0,3],afterStart:[4],checkpoint:'The dish is ready to serve.'}
    ];
    recipe.steps.forEach((step,index)=>Object.assign(step,definitions[index],{video:{url:mediaOrigin+'/practice.webm',sourceUrl:'https://example.com/original-qa-clip',posterUrl:null,credit:'Original locally generated QA clip',caption:'Practice demonstration',startSeconds:0,endSeconds:4}}));
    const edited=await request.put(base+'/api/recipes/'+encodeURIComponent(recipe.id),{data:recipe});
    assert.equal(edited.status(),200,await edited.text());
    const persisted=await edited.json();
    assert.equal(persisted.flowVersion,2,'The recipe retains its dependency flow version');
    definitions.forEach((expected,index)=>{for(const key of ['background','dependsOn','afterStart','runningLabel','completionLabel','checkpoint'])if(key in expected)assert.deepEqual(persisted.steps[index][key],expected[key],`Recipe preserves ${key} for step ${index}`);});

    await selectFixtureRecipe(recipe.id);
    const page=await context.newPage();await page.goto(base+'/glasses?recipe='+encodeURIComponent(recipe.id));
    const glasses=await context.newPage(),foodWrites=[];
    glasses.on('request',request=>{if(request.method()==='PUT'&&new URL(request.url()).pathname==='/api/session')foodWrites.push(request.url());});
    // The plain launch URL is phone-led: with no cook yet it waits for the
    // phone (the explicit ?recipe= link on `page` keeps the in-glasses intro).
    await glasses.setViewportSize({width:600,height:600});await glasses.goto(base+'/glasses');
    await glasses.locator('#main .glasses-idle').filter({hasText:'Choose a recipe on your phone'}).waitFor();
    assert.equal(await glasses.locator('#choose-recipe').isVisible(),false,'No recipe menu on the phone-led glasses');
    assert.equal(await glasses.locator('.glasses-top .brand').isVisible(),true,'Idle view retains the normal glasses header');
    assert.equal(await page.locator('#choose-recipe').isVisible(),true,'An explicit recipe link keeps recipe selection before cooking begins');
    let session=await saveAction(page,()=>page.getByRole('button',{name:'Start guided cook',exact:true}).click());
    const attemptId=session.recipes[recipe.id].cook.id;
    assert.ok(session.recipes[recipe.id].cook.steps.every(step=>step.startedAt===null&&step.completedAt===null),'Entering the cook leaves all actions unstarted');
    assert.equal(await action(page,'guided-finish',5).count(),0,'The dependent final step cannot start before its prerequisites');
    await action(glasses,'guided-start',0).waitFor();
    await quietCookChrome(glasses);
    await checklist(glasses,'Add noodles');
    await largeDemonstration(glasses,'Add noodles','guided-start',0,'Start 0:16');

    // A single semantic Enter starts one background task, without finishing it
    // or starting the newly eligible foreground task.
    const beforeStart=session.revision;
    await action(page,'guided-start',0).focus();
    session=await saveAction(page,()=>page.keyboard.press('Enter'));
    assert.equal(session.revision,beforeStart+1,'One Enter produces exactly one saved cooking action');
    const noodleStart=session.recipes[recipe.id].cook.steps[0].startedAt;
    assert.equal(typeof noodleStart,'number');
    assert.equal(session.recipes[recipe.id].cook.steps[0].completedAt,null);
    assert.equal(session.recipes[recipe.id].cook.steps[1].startedAt,null);
    await action(glasses,'guided-finish',1).waitFor();
    assert.equal((await getSession()).revision,session.revision,'Other-screen synchronization causes no extra session write');
    await background(glasses,0).waitFor();
    assert.equal(await background(glasses,0).locator('[data-food-target]').textContent(),'0:16');
    assert.match(await background(glasses,0).innerText(),/Noodles in the pot/);
    await compactFoodStatus(glasses,0,attemptId);
    await checklist(glasses,'Chop garnish');
    await largeDemonstration(glasses,'Chop garnish','guided-finish',1,'Done');
    const beforeSingleClick=await getSession();foodWrites.length=0;
    await foodStatus(glasses,0).click();
    await sleep(350);
    assert.deepEqual(foodWrites,[],'One pointer click on a food status never writes cooking state');
    assert.deepEqual(await getSession(),beforeSingleClick,'One pointer click leaves all food deadlines and progress unchanged');
    assert.equal(await glasses.getByRole('dialog').isVisible(),false,'One pointer click does not open a confirmation dialog');

    session=await saveAction(glasses,()=>action(glasses,'guided-finish',1).click());
    assert.equal(session.recipes[recipe.id].cook.steps[0].startedAt,noodleStart);
    session=await saveAction(glasses,()=>action(glasses,'guided-finish',2).click());
    assert.equal(session.recipes[recipe.id].cook.steps[0].completedAt,null,'Prep work does not complete a parallel food timer');
    assert.equal(session.recipes[recipe.id].cook.steps[1].completedAt!==null,true);
    assert.equal(session.recipes[recipe.id].cook.steps[2].completedAt!==null,true);
    assert.equal(session.recipes[recipe.id].cook.steps[3].completedAt,null);
    assert.ok(Date.now()-noodleStart<16000,'Two preparation tasks become available while noodles are still cooking');
    await checklist(glasses,'Arrange serving dish',{completed:true});
    await largeDemonstration(glasses,'Arrange serving dish','guided-finish',3,'Done');
    await quietCookChrome(glasses);
    const play=glasses.locator('[data-video-action="play"]');
    assert.equal(await play.isVisible(),true,'The large demonstration keeps its single playback control visible');
    const playBounds=await play.boundingBox();
    assert.ok(playBounds&&playBounds.width>=40&&playBounds.height>=40,'The glasses clip control retains a 40px input target');
    await inViewport(glasses,play,'The overlaid clip control remains inside the optical viewport and visible ancestors');
    assert.equal(await glasses.locator('[data-food-elapsed]').count(),1,'Untimed preparation has no elapsed stopwatch alongside the real food timer');
    const target=await background(glasses,0).locator('[data-food-target]').textContent();
    const firstElapsed=seconds(await background(glasses,0).locator('[data-food-elapsed]').textContent());
    await glasses.waitForFunction(previous=>Number(document.querySelector('[data-background-step="0"] [data-food-elapsed]')?.textContent.split(':').reduce((sum,value)=>sum*60+Number(value),0))>previous,firstElapsed);
    assert.equal(await background(glasses,0).locator('[data-food-target]').textContent(),target,'The original target stays fixed during foreground work');
    await action(glasses,'guided-finish',3).focus();
    await glasses.locator('[data-background-step="0"].is-overdue').waitFor({timeout:30000});
    await compactFoodStatus(glasses,0,attemptId,{overdue:true});
    session=await getSession();
    assert.equal(session.recipes[recipe.id].cook.steps[0].completedAt,null,'An overdue background timer never confirms food readiness');
    assert.equal(session.recipes[recipe.id].cook.steps[3].completedAt,null,'Expiry never advances the foreground task');
    // One food rule: a due food's confirmation is the main
    // button, and focus moves to it (one pinch). Nothing is saved by the clock.
    const noodlesDone=action(glasses,'guided-food-confirm',0);
    await noodlesDone.waitFor();
    assert.match(await noodlesDone.innerText(),/Noodles drained\s*✓/);
    assert.deepEqual(await glasses.evaluate(()=>({action:document.activeElement?.dataset.action,index:document.activeElement?.dataset.index})),{action:'guided-food-confirm',index:'0'},'When food becomes due, focus moves to its main button');
    await inViewport(glasses,noodlesDone,'The food confirmation fits the 600 × 600 optical viewport');

    const beforeCheck=await getSession();
    await openFoodCheck(glasses,0);
    const check=glasses.getByRole('dialog');await check.waitFor();
    assert.match(await check.innerText(),/Test a noodle/,'The timer leads to an explicit sensory checkpoint');
    await inViewport(glasses,action(glasses,'guided-confirm-check',0),'The readiness confirmation fits the glasses checkpoint dialog');
    await inViewport(glasses,check.getByRole('button',{name:'Still cooking',exact:true}),'The keep-cooking action fits the glasses checkpoint dialog');
    await check.getByRole('button',{name:'Still cooking',exact:true}).click();
    await check.waitFor({state:'hidden'});
    assert.deepEqual(await getSession(),beforeCheck,'Still cooking preserves the original start, target, deadline and progress');
    assert.equal(await glasses.locator('[data-background-step="0"].is-overdue').isVisible(),true,'Still cooking retains the overdue warning');
    // Still cooking gives the main button back to the cook's work for a while.
    await action(glasses,'guided-finish',3).waitFor();
    assert.equal(await action(glasses,'guided-food-confirm',0).count(),0,'After Still cooking the food leaves the main button');
    await noOverflow(glasses,'The concurrent HUD fits the native width');
    await inViewport(glasses,action(glasses,'guided-finish',3),'The foreground action fits the 600 × 600 optical viewport');
    await inViewport(glasses,foodStatus(glasses,0),'The background status fits the 600 × 600 optical viewport');

    const beforeDetails=await getSession();
    await glasses.getByRole('button',{name:'Step details',exact:true}).focus();
    await glasses.keyboard.press('Enter');
    const details=glasses.getByRole('dialog',{name:'Arrange serving dish',exact:true});
    await details.waitFor();
    assert.match(await details.innerText(),/Arrange the serving dish\./,'The compact checklist preserves the full instruction in accessible details');
    assert.match(await details.innerText(),/The serving dish is ready\./,'Readiness detail is available without permanently repeating it in the checklist');
    await details.getByRole('button',{name:'Close',exact:true}).click();
    await details.waitFor({state:'hidden'});
    assert.deepEqual(await getSession(),beforeDetails,'Reading full task details does not change timers or cooking progress');
    fs.mkdirSync(artifacts,{recursive:true});
    await glasses.locator('#toast').waitFor({state:'hidden'});
    await glasses.mouse.move(0,0);await glasses.screenshot({path:path.join(artifacts,'parallel-glasses.png'),fullPage:false});

    const preview=await context.newPage();await preview.setViewportSize({width:1280,height:800});
    const beforePreview=await getSession();
    await preview.goto(base+'/glasses?preview=1');
    await action(preview,'guided-food-confirm',0).waitFor();
    await background(preview,0).waitFor();
    await checklist(preview,'Noodles in the pot',{completed:true});
    await quietCookChrome(preview);
    assert.equal(await preview.locator('.preview-stage').evaluate(node=>getComputedStyle(node).mixBlendMode),'screen');
    assert.equal(await preview.locator('.preview-scene').isVisible(),true);
    await noOverflow(preview,'The concurrent scene preview has no horizontal overflow');
    await inViewport(preview,action(preview,'guided-food-confirm',0),'Scene preview keeps the main action in view');
    await inViewport(preview,foodStatus(preview,0),'Scene preview keeps the food status in view');
    await preview.mouse.move(0,0);await preview.screenshot({path:path.join(artifacts,'parallel-preview.png'),fullPage:false});
    await preview.setViewportSize({width:390,height:844});
    await preview.waitForFunction(()=>document.querySelector('.preview-placement').getBoundingClientRect().right<=innerWidth);
    await noOverflow(preview,'Narrow scene preview has no horizontal overflow');
    await inViewport(preview,action(preview,'guided-food-confirm',0),'Narrow scene preview preserves the main action');
    await inViewport(preview,foodStatus(preview,0),'Narrow scene preview preserves the background status');
    assert.deepEqual(await getSession(),beforePreview,'Inspecting scene preview does not mutate the cook');
    await preview.close();
    // Still cooking is screen-only: after a reload the due food is the main button again.
    await glasses.reload();await action(glasses,'guided-food-confirm',0).waitFor();
    await checklist(glasses,'Noodles in the pot',{completed:true});
    assert.equal((await getSession()).recipes[recipe.id].cook.id,attemptId,'Reload resumes the same parallel cooking attempt');
    assert.equal((await getSession()).recipes[recipe.id].cook.steps[0].startedAt,noodleStart,'Reload retains the original running timer');

    await openFoodCheck(glasses,0);await glasses.getByRole('button',{name:'Still cooking',exact:true}).click();
    await saveAction(glasses,()=>action(glasses,'guided-finish',3).click());
    session=await saveAction(glasses,()=>action(glasses,'guided-start',4).click());
    const heatingStart=session.recipes[recipe.id].cook.steps[4].startedAt;
    await background(glasses,4).waitFor();
    assert.match(await background(glasses,4).innerText(),/Serving water heating/i);
    assert.equal(await background(glasses,4).locator('[data-food-elapsed], [data-clock-value]').count(),0,'Unspecified heating readiness has no invented duration or stopwatch');
    await compactFoodStatus(glasses,4,attemptId,{timed:false});
    assert.equal(await action(glasses,'guided-finish',5).count(),0,'A foreground task stays blocked until a required background checkpoint is confirmed');
    assert.equal(await glasses.locator('[data-waiting-checkpoint]').isVisible(),true,'Blocked work explains that a food checkpoint is needed');
    assert.equal(await glasses.getByRole('region',{name:'Cooking timing summary',exact:true}).count(),0,'Unresolved checkpoints do not produce a finished report');
    await inViewport(glasses,foodStatus(glasses,0),'First background status remains visible alongside a second activity');
    await inViewport(glasses,foodStatus(glasses,4),'Second background status fits the 600 × 600 layout');
    await glasses.locator('#toast').waitFor({state:'hidden'});
    await glasses.mouse.move(0,0);await glasses.screenshot({path:path.join(artifacts,'parallel-two-timers.png'),fullPage:false});

    await openFoodCheck(glasses,0);
    const confirmedRevision=(await getSession()).revision;
    await action(glasses,'guided-confirm-check',0).focus();
    session=await saveAction(glasses,()=>glasses.keyboard.press('Enter'));
    assert.equal(session.revision,confirmedRevision+1,'One checkpoint Enter produces one confirmation');
    assert.equal(typeof session.recipes[recipe.id].cook.steps[0].completedAt,'number');
    assert.equal(session.recipes[recipe.id].cook.steps[5].startedAt,null,'Unlocking a dependent instruction does not start it automatically');
    assert.equal(session.recipes[recipe.id].cook.steps[4].startedAt,heatingStart);
    assert.equal(session.recipes[recipe.id].cook.steps[4].completedAt,null);
    assert.equal(await background(glasses,0).count(),0,'Confirmed food leaves the active side rail');
    session=await saveAction(glasses,()=>action(glasses,'guided-finish',5).click());
    assert.equal(session.recipes[recipe.id].cook.finishedAt,null,'Finishing foreground work leaves the cook open while a background activity remains');
    assert.equal(await glasses.getByRole('region',{name:'Cooking timing summary',exact:true}).count(),0);
    assert.equal(await foodStatus(glasses,4).isVisible(),true,'The remaining food status stays in view');
    // One food rule: waiting on untimed food, its confirmation is the main
    // button ('Water checked ✓'), but focus parks on Details so a stray pinch
    // records nothing; a deliberate move to the button and one press confirm.
    const waterChecked=action(glasses,'guided-food-confirm',4);
    await waterChecked.waitFor();
    assert.match(await waterChecked.innerText(),/Water checked\s*✓/);
    assert.equal(await waterChecked.getAttribute('data-food-wait'),'','The untimed food button waits to be chosen');
    assert.equal(await glasses.evaluate(()=>document.activeElement?.dataset.action),'guided-details','Finishing preparation while untimed food heats parks focus on Details');
    const beforeSpace=session.revision;foodWrites.length=0;
    await waterChecked.focus();
    session=await saveAction(glasses,()=>glasses.keyboard.press('Space'));
    assert.equal(session.revision,beforeSpace+1,'One native Space activation completes exactly one food checkpoint');
    assert.equal(foodWrites.length,1,'Space creates exactly one session write');
    const finishedCook=session.recipes[recipe.id].cook;
    assert.equal(typeof finishedCook.finishedAt,'number');
    assert.ok(finishedCook.steps.every(step=>step.startedAt!==null&&step.completedAt!==null),'Every foreground and background activity is explicitly completed');
    await glasses.getByRole('region',{name:'Cooking timing summary',exact:true}).waitFor();
    assert.equal(await glasses.locator('#choose-recipe').isVisible(),false,'Phone-led glasses keep the summary; the next recipe is chosen on the phone');
    assert.equal(await glasses.locator('.glasses-top .brand').isVisible(),true,'The summary restores the normal glasses header');
    await glasses.reload();await glasses.getByRole('region',{name:'Cooking timing summary',exact:true}).waitFor();
    assert.deepEqual((await getSession()).recipes[recipe.id].cook,finishedCook,'The complete parallel summary survives reload unchanged');

    // Two timed foods are denser than a timed food plus an untimed readiness
    // check. Cover both the running and overdue layouts in the same isolated DB.
    const twoFoodsImport=await request.post(base+'/api/import-text',{data:{title:'Two food timer practice',text:'Ingredients:\n2 test portions\n\nSteps:\nAdd the practice noodles to the pot.\nStart the practice sauce in a second pan.\nChop the practice garnish.'}});
    assert.equal(twoFoodsImport.status(),200,await twoFoodsImport.text());
    const twoFoods=await twoFoodsImport.json();
    twoFoods.flowVersion=2;
    const twoFoodDefinitions=[
      {timerLabel:'Add noodles',timerSeconds:60,background:true,dependsOn:[],afterStart:[],runningLabel:'Noodles in the pot',completionLabel:'Noodles drained',checkpoint:'Test and drain the noodles when ready.'},
      {timerLabel:'Start sauce',timerSeconds:90,background:true,dependsOn:[],afterStart:[0],runningLabel:'Sauce in the pan',completionLabel:'Sauce ready',checkpoint:'Check the sauce consistency before taking it off the heat.'},
      {timerLabel:'Chop garnish',timerSeconds:null,background:false,dependsOn:[],afterStart:[0,1],checkpoint:'The garnish is evenly chopped.'}
    ];
    twoFoods.steps.forEach((step,index)=>Object.assign(step,twoFoodDefinitions[index],{video:recipe.steps[index].video}));
    const twoFoodsSaved=await request.put(base+'/api/recipes/'+encodeURIComponent(twoFoods.id),{data:twoFoods});
    assert.equal(twoFoodsSaved.status(),200,await twoFoodsSaved.text());
    await selectFixtureRecipe(twoFoods.id);
    await page.goto(base+'/glasses?recipe='+encodeURIComponent(twoFoods.id));
    await saveAction(page,()=>page.getByRole('button',{name:'Start guided cook',exact:true}).click());
    await saveAction(page,()=>action(page,'guided-start',0).click());
    const twoFoodsSession=await saveAction(page,()=>action(page,'guided-start',1).click());
    await glasses.reload();await action(glasses,'guided-finish',2).waitFor();
    await largeDemonstration(glasses,'Chop garnish','guided-finish',2,'Done');
    assert.equal(await glasses.locator('[data-background-step]').count(),2,'Both foods remain independently present in the side rail');
    for(const [index,target] of [[0,'1:00'],[1,'1:30']]){
      const card=background(glasses,index);
      assert.equal(await card.locator('[data-food-target]').textContent(),target);
      await compactFoodStatus(glasses,index,twoFoodsSession.recipes[twoFoods.id].cook.id);
      await inViewport(glasses,card.locator('[data-food-elapsed]'),`Food ${index} elapsed value fits with two simultaneous timers`);
      await inViewport(glasses,card.locator('[data-food-target]'),`Food ${index} goal fits with two simultaneous timers`);
      await inViewport(glasses,foodStatus(glasses,index),`Food ${index} status fits with two simultaneous timers`);
    }
    await inViewport(glasses,action(glasses,'guided-finish',2),'The current preparation action fits alongside two food timers');
    await noOverflow(glasses,'Two timed foods do not widen the optical viewport');
    await quietCookChrome(glasses);
    await glasses.clock.install({time:Date.now()});
    await glasses.clock.fastForward(91000);
    for(const index of [0,1]){
      await glasses.locator(`[data-background-step="${index}"].is-overdue`).waitFor();
      await compactFoodStatus(glasses,index,twoFoodsSession.recipes[twoFoods.id].cook.id,{overdue:true});
      await inViewport(glasses,foodStatus(glasses,index),`Food ${index} compact red status remains unclipped when both timers are overdue`);
    }
    assert.deepEqual(await getSession(),twoFoodsSession,'Advancing the isolated browser clock never writes or auto-completes either food');
    await glasses.locator('#toast').waitFor({state:'hidden'});
    await glasses.mouse.move(0,0);await glasses.screenshot({path:path.join(artifacts,'parallel-two-food-timers.png'),fullPage:false});
    const beforeDoubleClick=await getSession();foodWrites.length=0;
    session=await saveAction(glasses,()=>foodStatus(glasses,0).dblclick());
    assert.equal(session.revision,beforeDoubleClick.revision+1,'The two pointer clicks and dblclick produce exactly one completion');
    assert.equal(foodWrites.length,1,'Double-click produces one session write');
    const afterDoubleClick=session.recipes[twoFoods.id].cook;
    assert.equal(typeof afterDoubleClick.steps[0].completedAt,'number','Double-click confirms only the targeted running food');
    assert.deepEqual(afterDoubleClick.steps[1],beforeDoubleClick.recipes[twoFoods.id].cook.steps[1],'The other food keeps its original start, goal and unfinished status');
    assert.deepEqual(afterDoubleClick.steps[2],beforeDoubleClick.recipes[twoFoods.id].cook.steps[2],'Double-click does not start or complete the foreground task');
    assert.equal(await background(glasses,0).count(),0,'The directly confirmed food leaves the side rail');
    assert.equal(await foodStatus(glasses,1).isVisible(),true,'Other food remains available after targeted confirmation');
    assert.equal(await glasses.getByRole('dialog').isVisible(),false,'Direct completion does not require an extra modal');
    const beforeEnter=session.revision;foodWrites.length=0;
    // The other overdue food is now the main button, one pinch away.
    await action(glasses,'guided-food-confirm',1).focus();
    session=await saveAction(glasses,()=>glasses.keyboard.press('Enter'));
    assert.equal(session.revision,beforeEnter+1,'One native Enter activation completes exactly one food checkpoint');
    assert.equal(foodWrites.length,1,'Enter creates exactly one session write');
    assert.equal(typeof session.recipes[twoFoods.id].cook.steps[1].completedAt,'number');
    assert.equal(session.recipes[twoFoods.id].cook.steps[2].completedAt,null,'Keyboard food confirmation preserves unfinished preparation');
    assert.equal(session.recipes[twoFoods.id].cook.finishedAt,null,'Completing food does not finish a cook with unfinished preparation');

    // Native pointer events must also land correctly through the scenic
    // preview's optical blend and transform, not only in the 600px device view.
    await saveAction(glasses,()=>action(glasses,'guided-finish',2).click());
    // Phone-led glasses end on the summary pointing back to the phone, with no
    // Cook again of their own; the next cook starts elsewhere (here the
    // explicit ?recipe= route, which keeps Cook again).
    await glasses.locator('#main .summary-next').filter({hasText:'Choose your next recipe on your phone'}).waitFor();
    assert.equal(await glasses.locator('#main [data-action="guided-again"], #main [data-action="feedback"]').count(),0,'No Cook again or feedback menu on the phone-led summary');
    await page.locator('[data-action="guided-again"]').waitFor({timeout:8000});
    await saveAction(page,()=>page.locator('[data-action="guided-again"]').click());
    await saveAction(glasses,()=>action(glasses,'guided-start',0).click());
    const previewCook=await saveAction(glasses,()=>action(glasses,'guided-start',1).click());
    const interactionPreview=await context.newPage(),sceneWrites=[];
    interactionPreview.on('request',request=>{if(request.method()==='PUT'&&new URL(request.url()).pathname==='/api/session')sceneWrites.push(request.url());});
    await interactionPreview.setViewportSize({width:1280,height:800});
    await interactionPreview.goto(base+'/glasses?preview=1');
    await foodStatus(interactionPreview,0).waitFor();
    await foodStatus(interactionPreview,0).click();
    await sleep(350);
    assert.deepEqual(sceneWrites,[],'A scenic-preview pointer click causes no write');
    assert.deepEqual(await getSession(),previewCook,'A scenic-preview single click keeps all cooking state intact');
    session=await saveAction(interactionPreview,()=>foodStatus(interactionPreview,0).dblclick());
    assert.equal(session.revision,previewCook.revision+1,'A pointer double-click through the scenic preview completes food exactly once');
    assert.equal(sceneWrites.length,1,'Scenic-preview double-click creates one session write');
    assert.equal(typeof session.recipes[twoFoods.id].cook.steps[0].completedAt,'number');
    assert.deepEqual(session.recipes[twoFoods.id].cook.steps[1],previewCook.recipes[twoFoods.id].cook.steps[1],'Scenic-preview double-click leaves the other food untouched');
    await interactionPreview.close();
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({isolatedDatabase:true,syntheticMedia:true,passed:['recipe dependency metadata round trip','semantic Enter starts exactly one background task','two glasses screens synchronize without extra writes','two foreground tasks while food cooks','food elapsed advances independently with fixed goal','no stopwatch for preparation','ordered checklist has one semantic current task','completed and exactly two upcoming tasks remain visible','upcoming rows cannot bypass or fake completion','active HUD omits repeated chrome and restores it after cooking','full task details are directly keyboard accessible without session writes','large uncropped video fits alongside one or two food timers','current title is separate from simple Done and Start controls','compact Done controls stay within the main column','overdue background does not auto-complete or advance foreground','More Food checks retains sensory checkpoint and Still cooking preserves deadline','600 × 600 foreground and side-rail layout','optical scene preview and narrow layout','parallel progress and deadline resume after reload','untimed heating without invented timer','dependency blocks until explicit food confirmation','one Enter confirms once without auto-starting next instruction','summary waits for every background checkpoint','finished parallel summary persists','compact 18px food statuses retain 44px targets and turn red overdue','single pointer click on food status causes no writes','double-click confirms only targeted food exactly once','native Enter and Space on the main food button confirm food exactly once','untimed food waits on the main button with focus parked on Details','due food takes the main button and focus; Still cooking returns it to the work','scenic-preview native double-click completes only targeted food','two timed food rails fit both running and overdue without state changes'],screenshots:['parallel-glasses.png','parallel-preview.png','parallel-two-timers.png','parallel-two-food-timers.png'],errors},null,2));
  }finally{
    try{if(browser)await browser.close();}finally{try{await stopServer(server);}finally{fs.rmSync(temporary,{recursive:true,force:true});}}
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
