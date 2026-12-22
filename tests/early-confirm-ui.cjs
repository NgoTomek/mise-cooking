// Glasses pinch = Enter on the focused control (click detail 0). Cooks two test
// recipes at 600x600 and checks that one pinch on a timed food's finish button
// confirms it (no check dialog), that Undo restores the cook exactly, that
// there is no 'Look for' line on the cooking screen, that focus goes to the
// main button or to a food that needs the cook now (never to a timed food that
// is not due: focus parks until the clock brings it there), and that
// ··· → Food checks stays available as an option. Section 7: a stray pinch
// after 'Noodles in' must not fire 'Greens in' early.
// Disposable database, random 127.0.0.1 port.
const {chromium}=require('playwright');
const {streamingOnly}=require('./stream-only.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {pathToFileURL}=require('node:url');
const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');

const appRoot=path.resolve(__dirname,'..');
const artifacts=process.env.MISE_TEST_OUTPUT||path.join(appRoot,'artifacts');
// Session timeouts: an Undo now also saves when it happened (cook.undoneAt),
// so it counts as activity. "Exactly" below means every other field.
const withoutUndoneAt=cook=>{if(!cook||typeof cook!=='object')return cook;const {undoneAt,...rest}=cook;return rest;};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function availablePort(){const l=net.createServer();l.listen(0,'127.0.0.1');await once(l,'listening');const p=l.address().port;await new Promise(r=>l.close(r));return p;}
async function stopServer(server){
  if(!server?.pid||server.exitCode!==null||server.signalCode!==null)return;
  const exited=once(server,'exit');server.kill('SIGTERM');
  const force=setTimeout(()=>server.kill('SIGKILL'),3000);force.unref();
  try{await exited;}finally{clearTimeout(force);}
}

(async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-one-pinch-'));
  let server,browser,serverLog='';const passed=[];
  try{
    const fixture=path.join(temporary,'clip.webm');
    const generated=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','4','-an','-c:v','libvpx','-b:v','300k','-deadline','realtime','-cpu-used','8','-threads','1','-y',fixture],{encoding:'utf8',timeout:30000});
    assert.equal(generated.status,0,generated.error||generated.stderr);
    const clip=fs.readFileSync(fixture),port=await availablePort(),base=`http://127.0.0.1:${port}`,env={...process.env};
    for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_|K_SERVICE)/.test(key))delete env[key];
    Object.assign(env,{MISE_DB_PATH:path.join(temporary,'test.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
    server=spawn(path.join(appRoot,'.venv/bin/python'),['tests/serve_fixtures.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
    for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{serverLog=(serverLog+chunk).slice(-12000);});
    let ready=false;
    for(let i=0;i<100&&!ready;i++){try{ready=(await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok;}catch{}if(!ready)await sleep(100);}
    assert.ok(ready,serverLog);

    const guided=await import(pathToFileURL(path.join(appRoot,'web/guided.js')).href);
    const recipe=await (await fetch(base+'/api/recipes/fixture-tray-bake')).json();
    const T0=Date.parse('2026-09-30T18:00:00Z');
    // Steps 0-8 done: the cook stands at Load the oven.
    let cook=guided.createCook(recipe,T0-600000);
    for(const i of [0,1,2,3,4,5,6,7,8])cook=guided.finishCookStep(guided.startCookStep(cook,i,T0-500000+i*2000),i,T0-499000+i*2000);
    const session=await (await fetch(base+'/api/session')).json();
    session.activeRecipeId=recipe.id;session.recipes[recipe.id]={stepIndex:12,completed:[0,1,2,3,4,5,6,7,8],checkedIngredients:[],cook};
    assert.equal((await fetch(base+'/api/session',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(session)})).status,200);
    const saved=async()=>(await (await fetch(base+'/api/session')).json()).recipes[recipe.id].cook;

    // Swipes are arrow keys driving spatial navigation on the glasses.
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true,args:['--enable-spatial-navigation']}));
    const context=await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce'});
    context.setDefaultTimeout(15000);
    const errors=[];context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin===base)return route.continue();
      if(url.hostname==='media.example')return route.fulfill({status:200,contentType:'video/webm',headers:{'access-control-allow-origin':'*'},body:clip});
      return route.abort();
    });
    const page=await context.newPage();
    let puts=0;page.on('request',request=>{if(request.method()==='PUT'&&new URL(request.url()).pathname==='/api/session')puts++;});
    await page.clock.install({time:T0});
    await page.goto(base+'/glasses');
    await page.locator('[data-checklist-state="current"]').waitFor();
    const focus=()=>page.evaluate(()=>{const a=document.activeElement;return {action:a?.matches?.('#main [data-up-next-preview] .step-video-surface')?'up-next-preview':a?.dataset?.action||a?.id||a?.tagName,text:(a?.innerText||'').replace(/\s+/g,' ').trim()};});
    // Where focus parks while waiting on a timed food that is not due: the
    // Up next preview clip when the waiting screen shows one (a pinch only
    // plays or pauses it), else Details. Never a food row.
    const parked=async()=>await page.locator('#main [data-up-next-preview] .step-video-surface').count()?'up-next-preview':'guided-details';
    const pinch=async()=>{const before=puts;await page.keyboard.press('Enter');await sleep(350);return puts-before;};
    const pinchSaved=async()=>{const w=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/session'&&r.request().method()==='PUT');await page.keyboard.press('Enter');assert.equal((await w).status(),200);await sleep(250);};
    const heading=()=>page.locator('[data-checklist-state="current"] .guided-label').innerText();

    const noLookFor=async where=>{
      assert.equal(await page.locator('#main [data-look-for], #main .step-look-for').count(),0,`${where}: no Look for element`);
      assert.doesNotMatch(await page.locator('#main').innerText(),/Look for/,`${where}: no Look for text on the cooking screen`);
    };
    const modalOpen=()=>page.locator('#modal').evaluate(d=>d.open);
    const undo=async()=>{await page.locator('#main [data-action="guided-undo"]').focus();await pinchSaved();assert.equal(await modalOpen(),false);};

    // Load the oven → Start 7:00 → Water on → (water heating, parked) → Blanch the beans.
    assert.equal(await heading(),'Load the oven');
    await pinchSaved();assert.equal(await heading(),'Roast the squash');
    await pinchSaved();assert.equal(await heading(),'Boil the water');
    assert.match((await focus()).text,/Water on/,'Boiling the water starts with its own label');
    await pinchSaved();
    // Boiling water is an untimed wait (one food rule): its
    // button shows at once, focus parks, a deliberate swipe confirms it.
    assert.equal(await heading(),'Water heating');
    assert.equal((await focus()).action,await parked(),'Water heating: focus parks');
    assert.match(await page.locator('#main .guided-actions .primary').innerText(),/Water boiling\s*✓/);
    assert.equal(await page.locator('#main [data-inline-undo]').count(),0,'No inline Undo beside a parked button');
    const boiling=await saved();
    assert.equal(await pinch(),0,'A stray pinch while the water heats records nothing');
    if(await modalOpen()){await page.keyboard.press('Escape');await sleep(200);}
    assert.deepEqual(await saved(),boiling);
    // A cook who only pinches: Details offers the parked confirmation, with
    // focus on Close.
    await page.locator('#main .step-details-button').focus();await pinch();
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'close-modal','Details opens on Close');
    assert.match(await page.locator('#modal .details-confirm').innerText(),/Water boiling\s*✓/);
    // One line says how to confirm, and one swipe Down
    // from Close reaches the button.
    assert.equal(await page.locator('#modal .details-confirm-hint').innerText(),'Ready? Swipe down, then pinch.');
    await page.keyboard.press('ArrowDown');await sleep(150);
    assert.equal(await page.evaluate(()=>document.activeElement?.classList.contains('details-confirm')),true,'One swipe Down from Close reaches the confirmation');
    await pinchSaved();
    assert.equal(await modalOpen(),false,'Confirming from Details closes it');
    assert.equal(await heading(),'Blanch the beans');
    assert.match((await focus()).text,/Start 0:30/);
    await pinchSaved();
    passed.push("tray bake 'Boil the water': 'Water on ▶', then 'Water heating' with 'Water boiling ✓' parked; a stray pinch records nothing; Details offers it too (focus on Close) with “Ready? Swipe down, then pinch.”; one swipe Down and one pinch there confirm it");

    // 1. A started timed step parks its finish button until due. A deliberate
    // swipe still finishes early; at due focus moves to it.
    const finishButton=page.locator('#main .guided-actions .primary');
    assert.match(await finishButton.innerText(),/Beans blanched\s*✓/,'The finish button shows its short confirmation label');
    assert.equal(await finishButton.getAttribute('data-food-wait'),'','It is parked');
    assert.equal((await focus()).action,await parked(),'After Start, focus parks (Up next preview or Details)');
    await noLookFor('Blanching');
    const blanching=await saved();
    assert.equal(await pinch(),0,'A stray pinch right after Start records nothing');
    if(await modalOpen()){await page.keyboard.press('Escape');await sleep(200);}
    await page.clock.fastForward(2000);
    assert.equal(await pinch(),0,'Nor a pinch 2 s in');
    if(await modalOpen()){await page.keyboard.press('Escape');await sleep(200);}
    assert.equal(await heading(),'Blanch the beans');
    // Details offers the parked confirmation too; focus starts on Close.
    await page.locator('#main .step-details-button').focus();await pinch();
    assert.equal(await modalOpen(),true);
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'close-modal','Details: focus on Close');
    assert.match(await page.locator('#modal .details-confirm').innerText(),/Beans blanched\s*✓/,'Details offers the confirmation');
    await page.keyboard.press('Escape');await sleep(200);
    await finishButton.focus();
    await pinchSaved();
    assert.equal(await modalOpen(),false,'No check dialog');
    let now=await saved();
    assert.ok(now.steps[10].completedAt!==null,'A deliberate swipe and pinch finish it before due');
    assert.equal(await heading(),'Drain the beans');
    assert.equal((await focus()).action,'guided-finish','Focus is on the next main button');
    await undo();
    assert.deepEqual(withoutUndoneAt(await saved()),withoutUndoneAt(blanching),'Undo restores the cook exactly, timer included');
    assert.equal((await focus()).action,await parked(),'After Undo focus parks again');
    await page.screenshot({path:path.join(artifacts,'one-pinch-foreground.png')});
    await page.clock.fastForward(31000);await sleep(1500);
    assert.match((await focus()).text,/Beans blanched ✓/,'At due, parked focus moves to the finish button');
    await sleep(300);
    await pinchSaved();
    assert.equal(await heading(),'Drain the beans');
    passed.push('a started timed step parks its finish button: stray pinches record nothing, Details offers it with focus on Close, a deliberate swipe finishes early, Undo is exact, and at due focus moves to it');
    await pinchSaved();

    // 2. Waiting on the roast (7:00, not due): focus parks (Up next preview or
    // Details), so a stray pinch records nothing. One food rule:
    // the rail row is display only and there is no button for a timed
    // food before it is due. ··· → Food checks stays the optional early path.
    const roast=page.locator('#main [data-background-step="13"] .food-status-button');
    assert.deepEqual([(await focus()).action,await roast.evaluate(el=>el===document.activeElement)],[await parked(),false],'Waiting on a timed food that is not due: focus parks, not on the roast row');
    assert.match(await roast.innerText(),/→ Oven at 220 °C/,'The row names the handoff it confirms');
    assert.equal(await roast.evaluate(el=>{el.focus();return document.activeElement===el;}),false,'The rail row cannot take focus');
    assert.equal(await page.locator('#main .guided-actions .primary').count(),0,'No main button for a timed food before it is due');
    await page.locator('#main .step-details-button').focus();
    await noLookFor('Waiting on the roast');
    await page.screenshot({path:path.join(artifacts,'one-pinch-waiting.png')});
    const roasting=await saved();
    assert.equal(await pinch(),0,'A pinch on parked Details records nothing');
    await page.keyboard.press('Escape');await sleep(200);
    assert.deepEqual(await saved(),roasting,'Still roasting after the stray pinch');
    await page.locator('#main [data-action="hud-more"]').focus();await pinch();
    await page.locator('#modal [data-action="guided-checks"]').focus();await pinch();
    await page.locator('#modal [data-action="guided-check"][data-index="13"]').focus();await pinch();
    await page.locator('#modal [data-action="guided-confirm-check"]').focus();
    await pinchSaved();
    assert.equal(await modalOpen(),false,'The check closes');
    now=await saved();
    assert.ok(now.steps[13].completedAt!==null&&now.steps[14].startedAt!==null,'Confirming early on purpose in ··· → Food checks raised the heat');
    assert.equal((await focus()).action,await parked(),'The finishing food (5:00, not due) is not focused: focus parks');
    await undo();
    assert.deepEqual(withoutUndoneAt(await saved()),withoutUndoneAt(roasting),'Undo restores the roast exactly: its original start, the finish not started');
    assert.equal((await focus()).action,await parked(),'After Undo focus parks again');
    passed.push('waiting on a not-yet-due roast parks focus (a stray pinch records nothing); its rail row is display only and has no button before due; ··· → Food checks confirms it early on purpose; Undo restores it exactly');

    // 3. At 7:00 the handoff is the main action and focus parked on Details moves to it.
    await page.clock.fastForward(7*60*1000);await sleep(1500);
    assert.match((await focus()).text,/Oven at 220 °C/,'Focus parked on Details moves to the due handoff');
    await pinchSaved();
    now=await saved();
    assert.ok(now.steps[13].completedAt-now.steps[13].startedAt>=420000,'Heat raised after 7:00');
    passed.push('at 7:00 focus moves to Oven at 220 °C and one pinch raises the heat');

    // 4. Finishing (5:00, not due): no button for it yet, the row is display only.
    const finish=page.locator('#main [data-background-step="14"] .food-status-button');
    assert.equal((await focus()).action,await parked(),'The finishing food is not due: focus parks');
    assert.match(await finish.innerText(),/→ Squash cooked/,'The confirmation is named before it is due');
    assert.equal(await page.locator('#main [data-action="guided-food-confirm"]').count(),0,'No Squash cooked button before due');
    assert.equal(await finish.evaluate(el=>{el.focus();return document.activeElement===el;}),false,'The rail row cannot take focus');
    await page.locator('#main .step-details-button').focus();
    await noLookFor('Finishing');
    await page.clock.fastForward(10000);await sleep(300);
    const finishing=await saved();
    passed.push('before 5:00 there is no Squash cooked button and its rail row cannot be focused');

    // 5. ··· → Food checks stays as an optional tool; Still cooking records nothing.
    await page.locator('#main [data-action="hud-more"]').focus();await pinch();
    await page.locator('#modal [data-action="guided-checks"]').focus();await pinch();
    await page.locator('#modal [data-action="guided-check"][data-index="14"]').focus();await pinch();
    assert.match(await page.locator('#modal-content').innerText(),/A knife slides in easily/);
    await page.locator('#modal [data-action="guided-keep-cooking"]').focus();
    assert.equal(await pinch(),0,'Still cooking records nothing');
    assert.equal((await focus()).action,await parked(),'Still cooking never lands back on that food');
    assert.deepEqual(withoutUndoneAt(await saved()),withoutUndoneAt(finishing),"Still cooking changed nothing");
    passed.push('··· → Food checks remains optional and Still cooking records nothing');

    // 6. At 5:00 focus parked on Details moves to the due food; one pinch confirms.
    await page.clock.fastForward(5*60*1000);await sleep(1500);
    assert.equal((await focus()).action,'guided-food-confirm','Once due, parked focus moves to the main button for that food');
    assert.match((await focus()).text,/Squash cooked\s*✓/,'It reads "Squash cooked ✓"');
    await pinchSaved();
    now=await saved();
    assert.ok(now.steps[14].completedAt-now.steps[14].startedAt>=300000,'Squash cooked recorded after 5:00');
    assert.equal(await heading(),'Serve');
    await noLookFor('Serve');
    passed.push('once due, parked focus moves to the main "Squash cooked ✓" button and one pinch records it');

    // 7. The noodle bowl and a nervous cook. While
    // the water heats nothing can be done; its button 'Water boiling ✓' is
    // shown but focus parks on Details, so pinches write nothing. One swipe to
    // the button and a pinch confirm it. After 'Noodles in' focus must not
    // land on anything whose one pinch is 'Greens in'.
    const noodles=await (await fetch(base+'/api/recipes/fixture-noodle-bowl')).json();
    const waterLabel=noodles.steps[1].completionLabel;
    const G0=await page.evaluate(()=>Date.now());
    let g,gcook=guided.createCook(noodles,G0-300000);
    // Bowls, water on, dressing, greens, strainer: waiting on the water.
    for(const [n,[kind,i]] of [['s',0],['f',0],['s',1],['s',2],['f',2],['s',3],['f',3],['s',5],['f',5]].entries())
      gcook=(kind==='s'?guided.startCookStep:guided.finishCookStep)(gcook,i,G0-290000+n*10000);
    const gsession=await (await fetch(base+'/api/session')).json();
    gsession.activeRecipeId=noodles.id;gsession.recipes[noodles.id]={stepIndex:4,completed:[0,2,3,5],checkedIngredients:[],cook:gcook};
    assert.equal((await fetch(base+'/api/session',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(gsession)})).status,200);
    const gsaved=async()=>(await (await fetch(base+'/api/session')).json()).recipes[noodles.id].cook;
    await page.goto(base+'/glasses');
    await page.locator('#main [data-action="guided-food-confirm"]').waitFor();await sleep(400);
    const waterButton=page.locator('#main .guided-actions .primary');
    assert.match(await waterButton.innerText(),new RegExp(`${waterLabel}\\s*✓`),`The main button reads '${waterLabel} ✓' while the water heats`);
    assert.equal((await focus()).action,'guided-details','Waiting on untimed water: focus parks on Details, not on its button');
    assert.equal(await page.locator('#main [data-background-step="1"] .food-status-button').evaluate(el=>{el.focus();return document.activeElement===el;}),false,'The water rail row cannot take focus');
    await page.locator('#main .step-details-button').focus();
    await page.screenshot({path:path.join(artifacts,'one-pinch-noodles-water.png')});
    const heating=await gsaved(),putsBeforeWater=puts;
    for(let i=0;i<3;i++){await pinch();}
    await page.keyboard.press('Escape');await sleep(200);
    assert.equal(puts-putsBeforeWater,0,'Three nervous pinches while the water heats: zero PUTs');
    assert.deepEqual(await gsaved(),heating,'The water is still heating');
    assert.equal(await page.locator('#main [data-inline-undo]').count(),0,'No inline Undo before any action on this screen');
    await page.locator('#main .step-details-button').focus();
    await page.keyboard.press('ArrowLeft');
    assert.match((await focus()).text,new RegExp(`${waterLabel}\\s*✓`),'One swipe from Details reaches the water button');
    await pinchSaved();
    g=await gsaved();
    assert.ok(g.steps[1].completedAt!==null&&g.steps[4].startedAt===null,'One deliberate pinch confirmed the water, and only the water');
    passed.push(`noodle bowl, water heating: '${waterLabel} ✓' is shown with focus parked on Details; three stray pinches write 0 PUTs; one swipe left + one pinch confirms it`);

    // Inline Undo: beside the main button for ~8 s, never focused, exact.
    assert.match((await focus()).text,/Noodles in/,'After the water, focus is on Noodles in, not on Undo');
    const inline=page.locator('#main .guided-actions [data-inline-undo]');
    assert.equal(await inline.count(),1,'↶ Undo appears beside the main button');
    await page.screenshot({path:path.join(artifacts,'one-pinch-noodles-inline-undo.png')});
    assert.equal(await page.evaluate(()=>document.scrollingElement.scrollHeight<=innerHeight+1&&document.scrollingElement.scrollWidth<=innerWidth+1),true,'No page scroll at 600x600 with the inline Undo');
    assert.equal(await page.locator('#main .checklist-toolbar [data-action="guided-undo"]').count(),1,'The top Undo remains');
    assert.ok(await inline.evaluate(el=>el.getBoundingClientRect().right<=document.querySelector('#main .guided-actions .primary').getBoundingClientRect().left+1),'Undo sits left of the main button');
    await page.keyboard.press('ArrowLeft');
    assert.equal((await focus()).action,'guided-undo-inline','One swipe left of the main button is ↶ Undo');
    await pinchSaved();
    assert.deepEqual(withoutUndoneAt(await gsaved()),withoutUndoneAt(heating),'The inline Undo reverses the water exactly');
    assert.equal((await focus()).action,'guided-details','After Undo, focus parks on Details again');
    assert.equal(await inline.count(),0,'No inline Undo for the older action');
    await page.locator('#main .guided-actions .primary').focus();await pinchSaved();
    assert.equal(await inline.count(),1);
    await page.clock.fastForward(7000);await sleep(200);
    assert.equal(await inline.count(),1,'Still there at 7 s');
    await page.clock.fastForward(1500);await sleep(200);
    assert.equal(await inline.count(),0,'Gone after about 8 s');
    assert.equal(await page.locator('#main .checklist-toolbar [data-action="guided-undo"]').count(),1,'The top Undo stays');
    assert.match((await focus()).text,/Noodles in/,'Focus is still on the main button');
    await page.screenshot({path:path.join(artifacts,'one-pinch-noodles-inline-undo-gone.png')});
    passed.push('inline ↶ Undo appears one swipe left of the main button after an action (focus stays on the main button), reverses exactly, and is gone after ~8 s while the top Undo stays');

    await pinchSaved();
    g=await gsaved();
    assert.ok(g.steps[4].startedAt!==null&&g.steps[6].startedAt===null,'Noodles in recorded; greens not started');
    // The Up next waiting screen previews the greens' clip: that clip is the
    // parking spot, so a stray pinch plays or pauses it and saves nothing.
    assert.equal(await page.locator('#main [data-up-next-preview="6"] .step-video-surface').count(),1,'Waiting on the noodles shows Up next: Greens in with its clip');
    assert.equal((await focus()).action,'up-next-preview','Waiting on the noodles (0:45, not due): focus parks on the Up next preview clip, not the noodle row');
    assert.equal(await page.locator('#main [data-background-step="4"] .food-status-button').evaluate(el=>el===document.activeElement),false,'Never on the noodle row, whose one pinch is Greens in');
    assert.match(await page.locator('#main [data-up-next] .up-next-tag').innerText(),/^Coming up · in 0:4\d$/,'The preview is tagged "Coming up · in m:ss": clearly not the current task');
    assert.equal(await page.locator('#main .guided-actions .primary').count(),0,'No button for the noodles before due');
    const cookingNoodles=await gsaved(),putsBeforeStray=puts;
    for(let i=0;i<2;i++){assert.equal(await pinch(),0,`Stray pinch ${i+1} after Noodles in records nothing`);assert.equal(await modalOpen(),false,'A stray pinch on the preview opens nothing');assert.equal((await focus()).action,'up-next-preview','Focus stays on the preview');}
    assert.equal(puts-putsBeforeStray,0,'Two stray pinches during the noodle wait: zero PUTs');
    assert.deepEqual(await gsaved(),cookingNoodles,'The greens are not in early');
    await page.screenshot({path:path.join(artifacts,'one-pinch-noodles-waiting.png')});
    // An inline Undo here would sit where the main button usually is, so the
    // usual Down swipe from the clip and a pinch would undo Noodles in.
    assert.equal(await page.locator('#main [data-inline-undo]').count(),0,'No inline Undo on a waiting screen without a main button');
    await page.keyboard.press('ArrowDown');
    assert.equal((await focus()).action,'guided-details','Down from the preview reaches Details, never an Undo');
    assert.deepEqual(await gsaved(),cookingNoodles);
    await page.clock.fastForward(45000);await sleep(1500);
    assert.match((await focus()).text,/Greens in\s*▶/,'At 0:45 the Greens in ▶ start button is back and focused');
    await page.clock.fastForward(3000);
    const greensPinchAt=await page.evaluate(()=>Date.now());
    await pinchSaved();
    g=await gsaved();
    assert.ok(g.steps[6].startedAt>=greensPinchAt&&g.steps[6].startedAt<=greensPinchAt+1000,`The greens start at the pinch (${g.steps[6].startedAt} vs ${greensPinchAt}), not at 0:45`);
    assert.ok(g.steps[4].completedAt-g.steps[4].startedAt>=45000&&g.steps[6].startedAt!==null,'Greens in recorded after 0:45');
    assert.equal(g.steps[7].startedAt,null,'Pot drained not started');
    assert.equal((await focus()).action,await parked(),'Waiting on the greens (0:10, not due): focus parks on the preview, else Details');
    const greensIn=await gsaved();
    assert.equal(await pinch(),0,'A stray pinch with the greens in records nothing');await page.keyboard.press('Escape');await sleep(150);
    assert.deepEqual(await gsaved(),greensIn,'The pot is not drained early');
    await page.clock.fastForward(10000);await sleep(1500);
    assert.match((await focus()).text,/Pot drained/,'At 0:10 the Pot drained button is focused');
    await pinchSaved();
    g=await gsaved();
    assert.ok(g.steps[6].completedAt-g.steps[6].startedAt>=10000&&g.steps[7].startedAt!==null,'Pot drained after 0:10');
    passed.push('noodle bowl: after Noodles in focus parks on the Up next preview clip with no inline Undo (Down reaches Details); two stray pinches write zero PUTs; Greens in ▶ is focused at 0:45 and starts at the pinch; Pot drained at 0:10');

    // An inline Undo the cook swiped onto must not stay for good after a
    // redraw replaced it. Held past 8 s, replaced as render() does, then
    // left: it goes.
    assert.equal(await page.locator('#main [data-inline-undo]').count(),1,'Inline Undo beside the drained confirmation');
    await page.keyboard.press('ArrowLeft');
    assert.equal((await focus()).action,'guided-undo-inline');
    await page.clock.fastForward(9000);await sleep(200);
    assert.equal(await page.locator('#main [data-inline-undo]').count(),1,'Held while the cook is on it');
    await page.evaluate(()=>{const old=document.querySelector('#main [data-inline-undo]'),copy=old.cloneNode(true);old.replaceWith(copy);copy.focus();});
    await sleep(100);
    assert.equal(await page.locator('#main [data-inline-undo]').count(),1,'A redraw that restores focus to the new copy keeps it');
    await page.keyboard.press('ArrowRight');await sleep(100);
    assert.equal(await page.locator('#main [data-inline-undo]').count(),0,'Moving off the redrawn copy removes it');
    passed.push('a held inline ↶ Undo survives a redraw that restores focus to it, and goes once the cook moves off it');
    assert.deepEqual(errors,[]);
    console.log(`One-pinch glasses checks passed (${passed.length}):\n- ${passed.join('\n- ')}`);
  }catch(error){
    console.error(serverLog.slice(-3000));throw error;
  }finally{
    await browser?.close();await stopServer(server);fs.rmSync(temporary,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
