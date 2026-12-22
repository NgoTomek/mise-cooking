// Glasses video: faster start and a bigger picture while playing.
//
// On glasses the current step's clip is buffered as soon as the step appears
// (preload=auto, never autoplay). A pinch (Enter on the focused video surface)
// plays it and it fills the 600x600 display; the next pinch pauses it and it
// returns to normal size, as it does when the clip ends. Overdue food stays
// visible on top of the expanded clip. Playback never completes a step or
// starts a timer, timer redraws never recreate the <video> node, and neither
// the dashboard nor the automated tour expands.
//
// Isolation: a disposable SQLite database on a random port and locally
// generated fixture media; every other remote request is blocked. Screenshots
// go only to $MISE_TEST_OUTPUT (or the OS temp directory), never artifacts/.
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
const sleep=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
const TOUR='banana-pancakes';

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
async function startServer(temporary){
  const port=await availablePort(),base=`http://127.0.0.1:${port}`,env={...process.env};
  for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_)/.test(key))delete env[key];
  Object.assign(env,{MISE_DB_PATH:path.join(temporary,'video-expand.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
  const server=spawn(path.join(appRoot,'.venv/bin/python'),['server.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
  let log='';for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{log=(log+chunk.toString()).slice(-12000);});
  for(let attempt=0;attempt<150;attempt++){
    if(server.exitCode!==null)throw new Error(`Test server exited: ${log}`);
    try{if((await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok)return {server,base};}catch{}
    await sleep(100);
  }
  await stopServer(server);throw new Error(`Test server did not become ready: ${log}`);
}

(async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-video-expand-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||temporary;fs.mkdirSync(outputDir,{recursive:true});
  let main,browser,failurePage=null;const passed=[];
  try{
    // Eight seconds is long enough to outlast a three-second food timer.
    const fixture=path.join(temporary,'clip.webm');
    const generated=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','8','-an','-c:v','libvpx','-b:v','300k','-deadline','realtime','-cpu-used','8','-threads','1','-y',fixture],{encoding:'utf8',timeout:30000});
    assert.equal(generated.status,0,`ffmpeg could not create the test clip: ${generated.error||generated.stderr}`);
    const clip=fs.readFileSync(fixture),mediaOrigin='https://expand-video-fixture.test';
    // A slow link: a gated clip sends nothing until its gate opens; a broken
    // clip answers 404 (a real media error). Requests are counted per path.
    const gates=new Map(),mediaHits=[];
    const gate=pathname=>{let open;const promise=new Promise(resolve=>{open=resolve;});gates.set(pathname,{promise,open});return ()=>{gates.delete(pathname);open();};};
    main=await startServer(temporary);const base=main.base;
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
    const context=await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce'});
    context.setDefaultTimeout(15000);
    const errors=[];context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
    // Local and seeded remote clips alike are answered with the fixture.
    await context.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin===base)return route.continue();
      if(url.origin!==mediaOrigin&&request.resourceType()!=='media')return route.abort();
      mediaHits.push(url.pathname);
      if(url.pathname.startsWith('/broken-'))return route.fulfill({status:404,contentType:'text/plain',body:'missing'});
      const held=gates.get(url.pathname);if(held)await held.promise;
      const range=/^bytes=(\d+)-(\d*)$/.exec(request.headers().range||'');
      const headers={'access-control-allow-origin':'*','accept-ranges':'bytes','cache-control':'no-store'};
      if(range){
        const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),clip.length-1):clip.length-1;
        return route.fulfill({status:206,contentType:'video/webm',headers:{...headers,'content-range':`bytes ${start}-${end}/${clip.length}`},body:clip.subarray(start,end+1)});
      }
      return route.fulfill({status:200,contentType:'video/webm',headers,body:clip});
    });
    const request=context.request;
    const getSession=async()=>{const response=await request.get(base+'/api/session');assert.equal(response.status(),200);return response.json();};
    const putSession=async state=>{const response=await request.put(base+'/api/session',{data:state});assert.equal(response.status(),200,await response.text());return response.json();};
    const video=n=>({url:`${mediaOrigin}/${typeof n==='string'?n:`step-${n}`}.webm`,posterUrl:`${mediaOrigin}/poster-${n}.png`,sourceUrl:'https://example.com/original-qa-clip',credit:'Locally generated QA clip',caption:`Demonstration ${n}`,startSeconds:0,endSeconds:null});
    const makeRecipe=async(title,flowVersion,definitions)=>{
      const text=`Ingredients:\n1 test broccoli\n\nSteps:\n${definitions.map((_,i)=>`Do test step ${i+1}.`).join('\n')}`;
      const imported=await request.post(base+'/api/import-text',{data:{title,text}});assert.equal(imported.status(),200);
      const recipe=await imported.json();recipe.flowVersion=flowVersion;
      recipe.steps.forEach((step,index)=>{const {clip:name,...definition}=definitions[index];Object.assign(step,definition,{video:video(name??index)});});
      const saved=await request.put(base+'/api/recipes/'+encodeURIComponent(recipe.id),{data:recipe});assert.equal(saved.status(),200,await saved.text());
      return recipe;
    };
    // (A) Parallel: broccoli cooks in the background while the current step's
    // clip plays, so the food becomes overdue under an expanded clip.
    const parallel=await makeRecipe('Expand parallel practice',2,[
      {timerLabel:'Add broccoli',timerSeconds:3,background:true,dependsOn:[],afterStart:[],runningLabel:'Broccoli in pot',completionLabel:'Broccoli out',checkpoint:'Take it out when ready.'},
      {timerLabel:'Mix dressing',timerSeconds:null,background:false,dependsOn:[],afterStart:[0],checkpoint:'The dressing is combined.'},
      {timerLabel:'Serve',timerSeconds:null,background:false,dependsOn:[0,1],afterStart:[],checkpoint:'Ready.'},
    ]);
    // (B) Sequential: the step's own timer becoming due re-renders the page.
    const sequential=await makeRecipe('Expand sequential practice',1,[
      {timerLabel:'Simmer',timerSeconds:3},{timerLabel:'Serve',timerSeconds:null},
    ]);
    // (C) Two background foods, started about a second apart, go due about a
    // second apart.
    const twoFoods=await makeRecipe('Expand two foods practice',2,[
      {timerLabel:'Add broccoli',timerSeconds:3,background:true,dependsOn:[],afterStart:[],runningLabel:'Broccoli in pot',completionLabel:'Broccoli out',checkpoint:'Take it out when ready.'},
      {timerLabel:'Add peas',timerSeconds:3,background:true,dependsOn:[],afterStart:[0],runningLabel:'Peas in pot',completionLabel:'Peas out',checkpoint:'Take them out when ready.'},
      {timerLabel:'Serve',timerSeconds:null,background:false,dependsOn:[0,1],afterStart:[],checkpoint:'Ready.'},
    ]);

    const openCook=async(recipe,{clock=false,init=null}={})=>{
      const session=await getSession();session.activeRecipeId=recipe.id;session.recipes[recipe.id]={stepIndex:0,completed:[],checkedIngredients:[]};await putSession(session);
      const page=await context.newPage();failurePage=page;
      if(clock)await page.clock.install();
      if(init)await page.addInitScript(init);
      const puts=[];page.on('request',req=>{if(req.method()==='PUT'&&new URL(req.url()).pathname==='/api/session')puts.push(req.url());});
      await page.goto(`${base}/glasses?recipe=${encodeURIComponent(recipe.id)}`);
      await page.locator('#main [data-action="guided-begin"]').waitFor();
      return {page,puts};
    };
    const saved=async(page,action)=>{
      const response=page.waitForResponse(r=>r.url()===base+'/api/session'&&r.request().method()==='PUT');
      await action();assert.equal((await response).status(),200);await sleep(150);
    };
    const press=async(page,selector)=>{await page.locator(selector).focus();await page.keyboard.press('Enter');};
    const cookOf=async id=>(await getSession()).recipes[id].cook;
    const clipState=page=>page.evaluate(()=>{
      const panel=document.querySelector('[data-step-video-host] .step-video-panel'),media=panel?.querySelector('video'),surface=panel?.querySelector('.step-video-surface');
      const rect=media?.getBoundingClientRect(),hit=document.elementFromPoint(300,300);
      return {present:!!media,expanded:!!panel?.classList.contains('is-expanded'),bodyExpanded:document.body.classList.contains('video-expanded'),
        paused:media?.paused??null,ended:media?.ended??null,preload:media?.preload??null,autoplay:media?.autoplay??null,muted:media?.muted??null,playsinline:media?.hasAttribute('playsinline')??null,
        buffered:media?media.buffered.length>0&&media.buffered.end(0)>0:false,readyState:media?.readyState??null,fit:media?getComputedStyle(media).objectFit:null,
        rect:rect?{x:Math.round(rect.x),y:Math.round(rect.y),width:Math.round(rect.width),height:Math.round(rect.height)}:null,
        focusOnSurface:!!surface&&document.activeElement===surface,centreIsSurface:!!surface&&hit===surface,mark:media?.__mark??null,label:surface?.getAttribute('aria-label')||null,
        volume:media?.volume??null,status:panel?.querySelector('.video-status')?.textContent??null,statusShown:panel?.querySelector('.video-status')?.dataset.important==='true',
        poster:media?.getAttribute('poster')||null,framePoster:panel?.querySelector('.step-video-frame')?.style.backgroundImage||'',hasFrame:panel?.querySelector('.step-video-frame')?.dataset.hasFrame??null,
        creditVisible:!!panel?.querySelector('.video-credit')&&!panel.querySelector('.video-credit').hidden,creditTabIndex:panel?.querySelector('.video-credit')?.tabIndex??null};
    });
    const markVideo=(page,mark)=>page.evaluate(value=>{document.querySelector('[data-step-video-host] video').__mark=value;},mark);
    const waitPlaying=page=>page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.paused===false);
    const waitPaused=page=>page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.paused===true);
    const shot=async(page,name)=>page.screenshot({path:path.join(outputDir,`video-expand-${name}.png`)});
    const cookFields=cook=>cook.steps.map(step=>[step.startedAt,step.completedAt]);

    // ---------- (1) preload on glasses, nothing plays by itself ----------
    const A=await openCook(parallel);let page=A.page;
    await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
    await page.locator('#main [data-action="hud-more"]').waitFor();
    await page.locator('[data-step-video-host] video').waitFor();
    {
      await page.waitForFunction(()=>{const v=document.querySelector('[data-step-video-host] video');return v&&v.buffered.length>0&&v.buffered.end(0)>0;},null,{timeout:10000});
      const state=await clipState(page);
      assert.equal(state.preload,'auto','The glasses clip preloads fully so a pinch starts at once');
      assert.equal(state.autoplay,false);assert.equal(state.muted,true);assert.equal(state.playsinline,true);
      assert.equal(state.paused,true,'Buffering never starts playback');assert.equal(state.expanded,false);
      assert.ok(state.buffered,'Media data is buffered before any pinch');
      passed.push('glasses: the current clip uses preload=auto and buffers before any pinch, muted, playsinline, never autoplaying');
    }

    // ---------- (2) pinch plays and expands; pinch pauses and collapses ----------
    const primary=()=>page.locator('[data-checklist-state="current"] .guided-actions .primary');
    await saved(page,async()=>{await primary().focus();await page.keyboard.press('Enter');});
    await page.waitForFunction(()=>document.querySelector('[data-checklist-state="current"]')?.dataset.checklistIndex==='1');
    await page.locator('[data-checklist-state="current"] [data-step-video-host] video').waitFor();
    const beforeVideo=await cookOf(parallel.id),putsBefore=A.puts.length;
    assert.ok(beforeVideo.steps[0].startedAt!==null&&beforeVideo.steps[1].completedAt===null);
    const normal=(await clipState(page)).rect;
    assert.ok(normal.width<400,`Before playing the clip is its normal size (${JSON.stringify(normal)})`);
    await markVideo(page,'mix-dressing');
    await page.locator('[data-video-action="play"]').focus();
    await page.keyboard.press('Enter');await waitPlaying(page);
    {
      const state=await clipState(page);
      assert.equal(state.expanded,true,`A pinch on the clip expands it: ${JSON.stringify(state)}`);
      assert.equal(state.bodyExpanded,true);
      assert.equal(state.rect.width,600,`The expanded clip fills the display width: ${JSON.stringify(state.rect)}`);
      assert.equal(state.fit,'contain','The expanded clip is letterboxed, never cropped');
      assert.equal(state.focusOnSurface,true,'Focus stays on the video surface while expanded');
      assert.equal(state.centreIsSurface,true,'The expanded surface sits above the checklist');
      assert.equal(state.label,'Pause clip');
      assert.equal(state.muted,false,'An explicit pinch on the clip plays it with sound');assert.equal(state.volume,1);
      await shot(page,'playing');
      passed.push('glasses: Enter on the focused clip plays it and expands it to the full 600px width, above the checklist, focus kept on the surface');
    }

    // ---------- (3) overdue food stays visible above the expanded clip ----------
    await page.waitForFunction(()=>document.querySelector('[data-background-step="0"]')?.classList.contains('is-overdue'),null,{timeout:8000});
    {
      const state=await clipState(page);
      assert.equal(state.expanded,true,'The clip stays expanded when food becomes due');
      assert.equal(state.paused,false,'The clip keeps playing through the timer redraw');
      assert.equal(state.mark,'mix-dressing','Timer redraws never recreate the <video> node');
      const due=await page.evaluate(()=>{
        // The raised rail ignores pointers (a stray click pauses the clip rather
        // than confirming food), so re-enable them only to probe the stacking.
        const card=document.querySelector('[data-background-step="0"]'),rect=card.getBoundingClientRect(),rail=card.closest('.background-rail');
        rail.style.pointerEvents='auto';
        const hit=document.elementFromPoint(rect.x+Math.min(rect.width/2,60),rect.y+rect.height/2);
        const passThrough=document.elementsFromPoint(rect.x+Math.min(rect.width/2,60),rect.y+rect.height/2);
        rail.style.pointerEvents='';
        const clickTarget=document.elementFromPoint(rect.x+Math.min(rect.width/2,60),rect.y+rect.height/2);
        return {visible:rect.width>0&&rect.height>0,top:Math.round(rect.top),bottom:Math.round(rect.bottom),onTop:!!hit&&card.contains(hit)&&passThrough.length>0,clickPauses:!!clickTarget?.classList.contains('step-video-surface'),
          text:card.innerText,color:getComputedStyle(card.querySelector('.food-status-button')).color,strip:getComputedStyle(card).borderTopColor};
      });
      assert.ok(due.visible&&due.onTop,`The overdue food is drawn above the expanded clip: ${JSON.stringify(due)}`);
      assert.equal(due.clickPauses,true,'A pointer click on the raised timer reaches the clip, never the food confirmation');
      assert.ok(due.top>=0&&due.bottom<=150,`The overdue food sits in the top band: ${JSON.stringify(due)}`);
      assert.match(due.text,/Broccoli in pot/);
      assert.equal(due.strip,'rgb(255, 90, 71)','A red strip marks the overdue food');
      const first=due.text;await sleep(1300);
      assert.notEqual(await page.locator('[data-background-step="0"]').innerText(),first,'The overdue clock keeps counting while the clip plays');
      await shot(page,'overdue');
      passed.push('glasses: food becoming overdue under an expanded clip stays visible on top (live red timer + strip) without recreating or stopping the video');
    }

    // ---------- (4) swiping focus away shrinks it; back to the clip regrows it ----------
    await page.locator('#main .step-details-button').focus();
    {
      const state=await clipState(page);
      assert.equal(state.expanded,false,'Focus leaving the clip returns it to normal size, so no covered control holds focus');
      assert.equal(state.bodyExpanded,false);assert.equal(state.paused,false,'Moving focus away does not stop playback');
      assert.equal(await page.locator('[data-background-step="0"]').evaluate(card=>getComputedStyle(card.closest('.background-rail')).position),'static');
    }
    await page.locator('[data-video-action="play"]').focus();
    assert.equal((await clipState(page)).expanded,false,'Focus landing on a playing clip never expands it: only playing does');
    assert.equal((await clipState(page)).paused,false);
    await page.keyboard.press('Enter');await waitPaused(page);
    assert.equal((await clipState(page)).expanded,false,'The pinch on the small playing clip pauses it');
    await page.keyboard.press('Enter');await waitPlaying(page);
    assert.equal((await clipState(page)).expanded,true,'The next pinch plays it full-screen again');
    passed.push('glasses: focus moving off the clip collapses it (still playing); focus returning does not expand it, the next play does');

    // ---------- (5) the next pinch pauses and collapses; focus stays ----------
    await page.keyboard.press('Enter');await waitPaused(page);
    {
      const state=await clipState(page);
      assert.equal(state.expanded,false);assert.equal(state.bodyExpanded,false);
      assert.deepEqual(state.rect,normal,'Paused, the clip returns to exactly its normal size');
      assert.equal(state.focusOnSurface,true,'Focus stays on the clip, so the next pinch plays again');
      assert.equal(state.mark,'mix-dressing');
      passed.push('glasses: the next Enter pauses the clip and returns it to its normal size with focus kept');
    }

    // ---------- (6) the clip ending collapses it ----------
    await page.keyboard.press('Enter');await waitPlaying(page);
    assert.equal((await clipState(page)).expanded,true);
    await page.locator('[data-step-video-host] video').evaluate(media=>{media.currentTime=Math.max(0,media.duration-0.4);});
    await page.waitForFunction(()=>!document.querySelector('[data-step-video-host] .step-video-panel')?.classList.contains('is-expanded'),null,{timeout:8000});
    {
      const state=await clipState(page);
      assert.equal(state.paused,true);assert.equal(state.bodyExpanded,false);assert.deepEqual(state.rect,normal);
      assert.equal(state.focusOnSurface,true);
      passed.push('glasses: the clip ending returns it to normal size');
    }

    // ---------- (6b) a `stalled` event during playback is not a failure ----------
    await page.keyboard.press('Enter');await waitPlaying(page);
    await page.waitForFunction(()=>document.querySelector('[data-step-video-host] .video-status')?.textContent==='');
    assert.equal((await clipState(page)).expanded,true);
    await page.locator('[data-step-video-host] video').evaluate(media=>media.dispatchEvent(new Event('stalled')));
    {
      const state=await clipState(page);
      assert.equal(state.expanded,true,`A stalled event keeps the clip expanded: ${JSON.stringify(state)}`);
      assert.equal(state.label,'Pause clip','A stall never turns the clip into Retry');assert.equal(state.paused,false);
      assert.doesNotMatch(state.status,/retry|longer/i);
    }
    await page.keyboard.press('Enter');await waitPaused(page);
    assert.equal((await clipState(page)).expanded,false);
    passed.push('glasses: a stalled event during expanded playback keeps playing, expanded, with no Retry');

    // ---------- (7) no playback ever changed the cook ----------
    await sleep(300);
    assert.deepEqual(cookFields(await cookOf(parallel.id)),cookFields(beforeVideo),'Playing, pausing and ending the clip never started or completed a step');
    assert.equal(A.puts.length,putsBefore,'Video playback made no session writes');
    passed.push('glasses: play, pause, expansion and clip end never complete a step, start a timer or write the session');

    // ---------- (8) completing the step while playing leaves no expansion behind ----------
    await page.keyboard.press('Enter');await waitPlaying(page);
    assert.equal((await clipState(page)).expanded,true);
    // (The broccoli is overdue by now, so its confirmation is the main
    // button once the clip collapsed: one food rule. Either way the step on
    // screen changes.)
    const shownBefore=await page.evaluate(()=>document.querySelector('[data-checklist-state="current"]')?.dataset.checklistIndex);
    // Moving to the main button collapses the clip, and the clock may then
    // swap that button for the due food: a pinch within 1.5 s of such a swap
    // is ignored, so this cook looks first.
    await page.locator('[data-checklist-state="current"] .guided-actions .primary').focus();await sleep(1700);
    await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary'));
    await page.waitForFunction(before=>document.querySelector('[data-checklist-state="current"]')?.dataset.checklistIndex!==before,shownBefore);
    assert.equal(await page.evaluate(()=>document.body.classList.contains('video-expanded')||!!document.querySelector('.step-video-panel.is-expanded')),false,'A replaced clip leaves no expansion behind');
    passed.push('glasses: moving on from a playing clip removes every trace of the expansion');
    await page.close();

    // ---------- (9) sequential: its own timer's due re-render keeps the same node ----------
    const B=await openCook(sequential);page=B.page;
    await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
    await page.locator('#main [data-action="hud-more"]').waitFor();
    await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary[data-action="guided-start"]'));
    // The large waiting clock is the step's visible clock; its rail row stays
    // in the markup, hidden, and shows over the full-screen clip.
    await page.locator('[data-foreground-step="0"]').waitFor({state:'attached'});
    await page.locator('[data-step-video-host] video').waitFor();
    await markVideo(page,'simmer');
    const seqBefore=await cookOf(sequential.id),seqPuts=B.puts.length;
    await page.locator('[data-video-action="play"]').focus();await page.keyboard.press('Enter');await waitPlaying(page);
    assert.equal((await clipState(page)).expanded,true);
    await page.waitForFunction(()=>document.querySelector('[data-foreground-step="0"]')?.classList.contains('is-overdue'),null,{timeout:8000});
    await sleep(400);
    {
      const state=await clipState(page);
      assert.equal(state.mark,'simmer','The due re-render reattaches the same <video> node');
      assert.equal(state.expanded,true,`The clip is still expanded after the due re-render: ${JSON.stringify(state)}`);
      assert.equal(state.focusOnSurface,true);
      await waitPlaying(page);
      const onTop=await page.evaluate(()=>{const card=document.querySelector('[data-foreground-step="0"]'),rail=card.closest('.background-rail'),r=card.getBoundingClientRect();rail.style.pointerEvents='auto';const hit=document.elementFromPoint(r.x+Math.min(r.width/2,60),r.y+r.height/2);rail.style.pointerEvents='';return r.height>0&&!!hit&&card.contains(hit);});
      assert.equal(onTop,true,'The step\'s own overdue timer shows above the expanded clip');
      await shot(page,'sequential-overdue');
    }
    await page.keyboard.press('Enter');await waitPaused(page);
    assert.equal((await clipState(page)).expanded,false);
    assert.deepEqual(cookFields(await cookOf(sequential.id)),cookFields(seqBefore),'The sequential step was neither finished nor restarted by the clip');
    assert.equal(B.puts.length,seqPuts);
    passed.push('glasses (sequential): the step timer going due re-renders without recreating, stopping or shrinking the clip; its timer shows on top');
    await page.close();

    // ---------- (9b) several overdue foods: one line, each with its strip ----------
    {
      const many=await makeRecipe('Expand rail practice',2,[
        {timerLabel:'Add broccoli',timerSeconds:3,background:true,dependsOn:[],afterStart:[],runningLabel:'Broccoli florets in the big pot',completionLabel:'Broccoli out',checkpoint:'Take it out.'},
        {timerLabel:'Add spinach',timerSeconds:3,background:true,dependsOn:[],afterStart:[0],runningLabel:'Spinach leaves blanching in pan',completionLabel:'Spinach out',checkpoint:'Take it out.'},
        {timerLabel:'Toast sesame',timerSeconds:3,background:true,dependsOn:[],afterStart:[1],runningLabel:'Sesame seeds toasting in skillet',completionLabel:'Sesame off',checkpoint:'Take it off.'},
        {timerLabel:'Mix dressing',timerSeconds:null,background:false,dependsOn:[],afterStart:[2],checkpoint:'Combined.'},
        {timerLabel:'Serve',timerSeconds:null,background:false,dependsOn:[0,1,2,3],afterStart:[],checkpoint:'Ready.'},
      ]);
      const C=await openCook(many);page=C.page;
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      for(const index of [0,1,2])await saved(page,()=>press(page,`[data-checklist-state="current"] .guided-actions .primary[data-index="${index}"]`));
      await page.waitForFunction(()=>document.querySelector('[data-checklist-state="current"]')?.dataset.checklistIndex==='3');
      await page.locator('[data-checklist-state="current"] [data-video-action="play"]').focus();await page.keyboard.press('Enter');await waitPlaying(page);
      await page.waitForFunction(()=>document.querySelectorAll('.background-task.is-overdue').length===3,null,{timeout:10000});await sleep(300);
      const rail=await page.evaluate(()=>{
        const media=document.querySelector('[data-step-video-host] video'),contentTop=(600-600*media.videoHeight/media.videoWidth)/2;
        return {expanded:document.body.classList.contains('video-expanded'),contentTop,
          cards:[...document.querySelectorAll('.background-task.is-overdue')].map(card=>{const r=card.getBoundingClientRect(),style=getComputedStyle(card);
            return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),strip:[style.borderTopWidth,style.borderTopStyle,style.borderTopColor],button:getComputedStyle(card.querySelector('.food-status-button')).backgroundColor};})};
      });
      assert.equal(rail.expanded,true);
      for(const card of rail.cards){
        assert.deepEqual(card.strip,['3px','solid','rgb(255, 90, 71)'],`Every overdue food keeps its red strip with several on the rail: ${JSON.stringify(rail)}`);
        assert.equal(card.button,'rgba(0, 0, 0, 0)','The pinned food never blacks out the clip');
        assert.equal(card.top,rail.cards[0].top,`The overdue foods share one line: ${JSON.stringify(rail)}`);
        assert.ok(card.bottom<=75,`The line fits the letterbox band of even a 4:3 clip: ${JSON.stringify(rail)}`);
        assert.ok(card.bottom<=rail.contentTop&&card.left>=0&&card.right<=600,`and never covers this clip's picture: ${JSON.stringify(rail)}`);
      }
      await shot(page,'rail-three-overdue');
      passed.push('glasses: three overdue foods above an expanded clip share one line in the letterbox band, each with its 3px red strip');
      await page.close();
    }

    // ---------- (9c) a slow clip keeps loading: no Retry, poster kept, plays when data comes ----------
    {
      const slow=await makeRecipe('Expand slow link',1,[{clip:'slow-a',timerLabel:'Wash'},{clip:'stuck-b',timerLabel:'Chop'},{clip:'broken-c',timerLabel:'Serve'}]);
      const releaseA=gate('/slow-a.webm'),releaseB=gate('/stuck-b.webm');
      const S=await openCook(slow,{clock:true,init:()=>{window.__stalls=0;document.addEventListener('stalled',()=>{window.__stalls++;},true);}});page=S.page;
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      await page.locator('[data-step-video-host] video').waitFor();
      await page.locator('[data-video-action="play"]').focus();await page.keyboard.press('Enter');
      {
        const state=await clipState(page);
        assert.equal(state.expanded,true);
        assert.doesNotMatch(state.status,/Loading/,`'Loading clip…' waits ~1.5 s, so a brief rebuffer never flashes it: ${JSON.stringify(state)}`);
      }
      await page.waitForFunction(()=>/^Loading clip…/.test(document.querySelector('[data-step-video-host] .video-status')?.textContent||''),null,{timeout:5000});
      // Chrome's own `stalled` (≈3 s with no bytes) arrives while the cook waits.
      await page.waitForFunction(()=>window.__stalls>0,null,{timeout:10000});
      await page.clock.runFor(20000);
      {
        const state=await clipState(page);
        assert.equal(state.label,'Pause clip',`A stalled, still-loading clip keeps the pinch as pause, never Retry: ${JSON.stringify(state)}`);
        assert.equal(state.expanded,true,'While loading, the wanted clip stays expanded');
        assert.match(state.status,/^Loading clip…/);assert.equal(state.statusShown,true,'A calm loading status is shown');
        assert.ok(state.poster&&state.framePoster.includes('poster-slow-a'),`The poster stays visible while loading: ${JSON.stringify(state)}`);
        assert.equal(state.hasFrame,'false');
        assert.equal(state.creditVisible,false,'No source link while merely loading');
        assert.equal(mediaHits.filter(p=>p==='/stuck-b.webm').length,0,'A stalled-but-loading clip does not start a competing warm of the next clip');
        await shot(page,'slow-loading');
      }
      releaseA();
      await waitPlaying(page);
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] .video-status')?.textContent==='');
      {
        const state=await clipState(page);
        assert.equal(state.label,'Pause clip');assert.equal(state.expanded,true);assert.equal(state.muted,false);
        assert.equal(state.hasFrame,'true');
      }
      passed.push('glasses: a clip with Chrome\'s stalled event and 20 s without data stays "Loading clip…" (shown only after ~1.5 s; poster, expanded, no Retry, no competing warm) and plays by itself once data arrives');
      await page.keyboard.press('Enter');await waitPaused(page);
      // Next step: this clip never answers. Retry appears only after 30 s of silence from the pinch.
      const index=()=>page.evaluate(()=>document.querySelector('[data-checklist-state="current"]')?.dataset.checklistIndex);
      const nextStep=async from=>{for(let i=0;i<3&&await index()===from;i++)await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary'));};
      await nextStep('0');assert.equal(await index(),'1');
      await page.locator('[data-video-action="play"]').focus();await page.keyboard.press('Enter');
      await page.clock.runFor(29000);
      assert.equal((await clipState(page)).label,'Pause clip','29 s without data: still loading');
      await page.clock.runFor(2000);
      {
        const state=await clipState(page);
        assert.equal(state.label,'Retry clip',`30 s with nothing at all offers Retry: ${JSON.stringify(state)}`);
        assert.equal(state.expanded,false,'A stuck clip shrinks back beside the controls');
        assert.match(state.status,/isn.t loading/);
        assert.equal(state.creditVisible,true);assert.equal(state.creditTabIndex,-1,'The source link is shown but is never a focus stop');
        await shot(page,'stuck-retry');
      }
      releaseB();
      await page.keyboard.press('Enter');await waitPlaying(page);
      assert.equal((await clipState(page)).label,'Pause clip','Retry reloads and plays');
      await page.keyboard.press('Enter');await waitPaused(page);
      passed.push('glasses: a clip with no data for 29 s is still loading; at 30 s it offers Retry (collapsed, source link unfocusable), and Retry plays it');
      // A real media error (404) still offers Retry at once.
      await nextStep('1');assert.equal(await index(),'2');
      await page.locator('[data-video-action="play"]').focus();await page.keyboard.press('Enter');
      await page.waitForFunction(()=>document.querySelector('.step-video-surface')?.getAttribute('aria-label')==='Retry clip',null,{timeout:10000});
      assert.match((await clipState(page)).status,/unavailable/);
      passed.push('glasses: a real media error still offers Retry immediately');
      await page.close();
    }

    // ---------- (9d) sound refused by the browser: plays muted with a brief notice ----------
    {
      const blocked=await makeRecipe('Expand sound blocked',1,[{clip:'sound-a',timerLabel:'Wash'}]);
      const P=await openCook(blocked,{init:()=>{const play=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){return this.muted?play.call(this):Promise.reject(new DOMException('Sound needs a gesture','NotAllowedError'));};}});page=P.page;
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      await page.locator('[data-video-action="play"]').focus();await page.keyboard.press('Enter');await waitPlaying(page);
      // `paused` turns false at play(); the notice follows the 'playing' event,
      // which can lag while the last of the clip is still being buffered.
      await page.waitForFunction(()=>/Sound blocked/.test(document.querySelector('[data-step-video-host] .video-status')?.textContent||''),null,{timeout:8000});
      {
        const state=await clipState(page);
        assert.equal(state.muted,true,'Refused sound falls back to muted playback');
        assert.equal(state.status,'Sound blocked — playing muted');assert.equal(state.statusShown,true);
        assert.equal(state.label,'Pause clip');
      }
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] .video-status')?.textContent==='',null,{timeout:8000});
      assert.equal((await clipState(page)).paused,false,'The notice clears and playback continues');
      passed.push('glasses: when the browser refuses sound (NotAllowedError) the clip plays muted with a brief "Sound blocked — playing muted"');
      await page.close();
    }

    // ---------- (9e) food due: one clear chime + red pulse, visible above the expanded clip; Undo re-arms ----------
    // AudioContext is spied on (oscillators and gain peaks); a poller records
    // the clip's lowest volume so the duck under the chime is seen.
    const audioSpy=()=>{
      window.__audio={contexts:0,oscillators:0,peaks:[]};
      const Real=window.AudioContext;
      window.AudioContext=class extends Real{
        constructor(...args){super(...args);window.__audio.contexts++;}
        createOscillator(){window.__audio.oscillators++;(window.__audio.times||=[]).push(performance.now());return super.createOscillator();}
        createGain(){const gain=super.createGain(),ramp=gain.gain.linearRampToValueAtTime.bind(gain.gain);gain.gain.linearRampToValueAtTime=(value,time)=>{window.__audio.peaks.push(value);return ramp(value,time);};return gain;}
      };
      window.__minVolume=1;
      setInterval(()=>{const media=document.querySelector('[data-step-video-host] video');if(media&&!media.paused&&!media.muted)window.__minVolume=Math.min(window.__minVolume,media.volume);},40);
    };
    const oscillators=page=>page.evaluate(()=>window.__audio?.oscillators??0);
    const pulseOf=(page,selector)=>page.evaluate(selector=>{
      const card=document.querySelector(selector);if(!card)return null;const style=getComputedStyle(card),rect=card.getBoundingClientRect();
      const rail=card.closest('.background-rail');if(rail)rail.style.pointerEvents='auto';
      const hit=document.elementFromPoint(rect.x+Math.min(rect.width/2,60),rect.y+rect.height/2);if(rail)rail.style.pointerEvents='';
      return {pulse:card.classList.contains('due-pulse'),background:style.backgroundColor,ring:style.boxShadow,onTop:rect.height>0&&!!hit&&card.contains(hit),expanded:document.body.classList.contains('video-expanded')};
    },selector);
    {
      const D=await openCook(parallel,{init:audioSpy});page=D.page;
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary[data-index="0"]'));
      await page.locator('[data-checklist-state="current"] [data-video-action="play"]').focus();await page.keyboard.press('Enter');await waitPlaying(page);
      assert.equal((await clipState(page)).expanded,true);
      assert.equal(await oscillators(page),0,'Nothing chimes before the food is due');
      await page.waitForFunction(()=>document.querySelector('[data-background-step="0"]')?.classList.contains('due-pulse'),null,{timeout:8000});
      {
        const pulse=await pulseOf(page,'[data-background-step="0"]');
        assert.equal(pulse.expanded,true,'The clip is still full-screen when the food goes due');
        assert.equal(pulse.onTop,true,`The pulsing timer is drawn above the expanded clip: ${JSON.stringify(pulse)}`);
        assert.equal(pulse.background,'rgba(255, 64, 48, 0.4)',`Reduced motion: a steady red highlight instead of a flash: ${JSON.stringify(pulse)}`);
        assert.match(pulse.ring,/inset/);
        const audio=await page.evaluate(()=>window.__audio);
        assert.equal(audio.oscillators,4,`One chime: two tones, each with an octave partial: ${JSON.stringify(audio)}`);
        assert.ok(Math.max(...audio.peaks)>=0.25,`The chime is clearly louder than the old 0.04 blips: ${JSON.stringify(audio.peaks)}`);
        await shot(page,'due-pulse-expanded');
      }
      await sleep(400);
      assert.ok(await page.evaluate(()=>window.__minVolume)<=0.25,'The playing clip is ducked under the chime');
      assert.equal((await clipState(page)).paused,false,'The chime ducks the clip; it never pauses it');
      await page.waitForFunction(()=>window.__audio.oscillators>=8,null,{timeout:4000});
      await page.waitForFunction(()=>!document.querySelector('.due-pulse'),null,{timeout:4000});
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.volume===1,null,{timeout:4000});
      await sleep(2500);
      assert.equal(await oscillators(page),8,'The chime repeats once, ~2 s later, and then stays quiet');
      assert.equal((await pulseOf(page,'[data-background-step="0"]')).pulse,false,'The pulse clears after ~2 s; the timer stays red');
      assert.equal(await page.locator('[data-background-step="0"]').evaluate(card=>card.classList.contains('is-overdue')),true);
      passed.push('glasses: food going due under an expanded clip plays one two-tone chime (4 oscillators, peak ≥0.25) repeated once ~2 s later, ducks the clip without pausing it, and pulses the pinned timer red for ~2 s');
      // ↶ Undo the broccoli start, start it again: the next due alerts again.
      await page.keyboard.press('Enter');await waitPaused(page);
      const undo=page.locator('#main [data-action="guided-undo"]');
      assert.equal(await undo.getAttribute('data-kind'),'start');assert.equal(await undo.getAttribute('data-index'),'0');
      await saved(page,async()=>{await undo.focus();await page.keyboard.press('Enter');});
      await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary[data-index="0"]'));
      await page.waitForFunction(()=>window.__audio.oscillators>=12,null,{timeout:8000});
      assert.equal(await page.locator('[data-background-step="0"]').evaluate(card=>card.classList.contains('due-pulse')),true,'The re-armed timer pulses again');
      await sleep(3000);
      assert.equal(await oscillators(page),16,'After Undo re-arms it, the timer alerts once more (chime + one repeat)');
      passed.push('glasses: ↶ Undo of the food start re-arms its due alert, which fires exactly once more');
      await page.close();
    }
    // A browser that refuses Web Audio still gets the pulse and the sequential toast.
    {
      const Q=await openCook(sequential,{init:()=>{window.AudioContext=function(){throw new DOMException('blocked','NotAllowedError');};window.webkitAudioContext=undefined;}});page=Q.page;
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary[data-action="guided-start"]'));
      await page.waitForFunction(()=>document.querySelector('[data-foreground-step="0"]')?.classList.contains('due-pulse'),null,{timeout:8000});
      assert.match(await page.locator('#toast').innerText(),/Timer reached/,'The sequential toast stays');
      await page.waitForFunction(()=>!document.querySelector('.due-pulse'),null,{timeout:4000});
      passed.push('glasses: with Web Audio blocked the due timer still pulses, and the sequential recipe keeps its toast');
      await page.close();
    }

    // Sequential: ↶ Undo of the start just after the timer went due cancels the repeat chime.
    {
      const U=await openCook(sequential,{init:audioSpy});page=U.page;
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary[data-action="guided-start"]'));
      await page.waitForFunction(()=>document.querySelector('[data-foreground-step="0"]')?.classList.contains('due-pulse'),null,{timeout:8000});
      assert.equal(await oscillators(page),4,'The due timer chimed once');
      const undo=page.locator('#main [data-action="guided-undo"]');
      assert.equal(await undo.getAttribute('data-kind'),'start');
      await saved(page,async()=>{await undo.focus();await page.keyboard.press('Enter');});
      assert.equal((await cookOf(sequential.id)).steps[0].startedAt,null,'The start was undone');
      await sleep(2800);
      assert.equal(await oscillators(page),4,'No repeat chime for a timer the cook just cleared');
      passed.push('glasses: sequential recipe, ↶ Undo of the start right after it went due cancels the repeat chime');
      await page.close();
    }
    // Two foods due about a second apart ring as one chime plus one shared repeat, never back to back.
    {
      const T=await openCook(twoFoods,{init:audioSpy});page=T.page;
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary[data-index="0"]'));
      await sleep(850);
      await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary[data-index="1"]'));
      const cook=await cookOf(twoFoods.id),at=value=>typeof value==='number'?value:Date.parse(value),gap=at(cook.steps[1].startedAt)-at(cook.steps[0].startedAt);
      assert.ok(gap>=900&&gap<=1400,`The two foods started about a second apart: ${gap} ms`);
      await page.waitForFunction(()=>document.querySelector('[data-background-step="1"]')?.classList.contains('due-pulse'),null,{timeout:8000});
      await sleep(4500);
      const audio=await page.evaluate(()=>window.__audio);
      const chimes=audio.times.filter((t,i)=>i%4===0);
      for(let i=1;i<chimes.length;i++)assert.ok(chimes[i]-chimes[i-1]>=1400,`Chimes never ring back to back: ${JSON.stringify(chimes)}`);
      assert.equal(audio.oscillators,8,`Two foods due a second apart: one chime and one shared repeat: ${JSON.stringify(chimes)}`);
      passed.push('glasses: two foods due about 1 s apart share one chime and one repeat (8 oscillators), at least 1.4 s apart');
      await page.close();
    }
    // A reload mid-cook leaves the AudioContext suspended until the next pinch
    // (the browser's autoplay rule, simulated). A chime due meanwhile is not
    // queued, so that pinch does not set off a late, stacked chime.
    {
      const suspendedAudio=()=>{
        window.__audio={oscillators:0,whileSuspended:0};window.__gestured=false;
        // A pinch in THIS document is what unlocks audio.
        for(const type of ['keydown','click'])window.addEventListener(type,event=>{if(event.isTrusted)window.__gestured=true;},true);
        const Real=window.AudioContext;
        window.AudioContext=class extends Real{
          constructor(...args){super(...args);this.__allowed=window.__gestured;this.__waiting=[];if(!this.__allowed)super.suspend();}
          get state(){return this.__allowed?super.state:'suspended';}
          resume(){
            if(this.__allowed||window.__gestured){this.__allowed=true;return super.resume().then(()=>{this.__waiting.splice(0).forEach(resolve=>resolve());});}
            return new Promise(resolve=>this.__waiting.push(resolve));
          }
          createOscillator(){window.__audio.oscillators++;if(this.state!=='running')window.__audio.whileSuspended++;return super.createOscillator();}
        };
      };
      const R=await openCook(sequential,{init:suspendedAudio});page=R.page;
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary[data-action="guided-start"]'));
      await page.reload();await page.locator('#main [data-action="hud-more"]').waitFor();
      await page.waitForFunction(()=>/Timer reached/.test(document.querySelector('#toast')?.textContent||''),null,{timeout:8000});
      await sleep(2800);
      let audio=await page.evaluate(()=>window.__audio);
      assert.equal(audio.oscillators,0,`Nothing is queued on the suspended context: ${JSON.stringify(audio)}`);
      await press(page,'#main [data-action="hud-more"]');await page.locator('#modal').waitFor({state:'visible'});
      await sleep(1500);
      audio=await page.evaluate(()=>window.__audio);
      assert.equal(audio.oscillators,0,`The next pinch sets off no late chime: ${JSON.stringify(audio)}`);
      passed.push('glasses: after a reload with sound still locked, a due timer queues no chime, so the next pinch plays nothing stale');
      await page.close();
    }

    // ---------- (9f) full-screen playback never touches browser history ----------
    // The glasses host caps same-document history entries (5, then pushState
    // replaces the current entry), so a pushState/back pair per play could
    // leave Mise. Pinch, pointer click, a click that
    // does not move focus, hover, focus passes, clip end and a step change
    // must make no history call at all; Escape pauses a full-screen clip.
    {
      const historySpy=()=>{window.__historyCalls=[];for(const name of ['pushState','replaceState','back','go','forward']){const original=history[name].bind(history);history[name]=(...args)=>{window.__historyCalls.push(name);return original(...args);};}};
      const E=await openCook(parallel,{init:historySpy});page=E.page;
      await page.evaluate(()=>{window.__sameDocument=true;});
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      const url=page.url(),lengthBefore=await page.evaluate(()=>history.length),before=await cookOf(parallel.id),putsBefore=E.puts.length;
      const surface='[data-checklist-state="current"] [data-video-action="play"]';
      await page.evaluate(()=>{window.__historyCalls.length=0;});
      // Pinch (Enter on the focused surface), five cycles.
      for(let i=0;i<5;i++){
        await page.locator(surface).focus();await page.keyboard.press('Enter');await waitPlaying(page);
        assert.equal((await clipState(page)).expanded,true,`Pinch ${i+1} plays full-screen`);
        await page.keyboard.press('Enter');await waitPaused(page);
        assert.equal((await clipState(page)).expanded,false);
      }
      // A pointer click on the small clip, with focus elsewhere first.
      await page.locator('[data-checklist-state="current"] .guided-actions .primary').focus();
      const box=await page.locator(surface).boundingBox();
      await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await sleep(200);
      assert.equal((await clipState(page)).expanded,false,'Hovering the clip does nothing');
      await page.mouse.click(box.x+box.width/2,box.y+box.height/2);await waitPlaying(page);
      {
        const state=await clipState(page);
        assert.equal(state.expanded,true,`A pointer click plays full-screen: ${JSON.stringify(state)}`);assert.equal(state.focusOnSurface,true);
      }
      await page.mouse.click(300,300);await waitPaused(page);
      assert.equal((await clipState(page)).expanded,false,'A second click on the full-screen clip pauses and shrinks it');
      // Activation that does not move focus (a host delivering click only).
      await page.locator('[data-checklist-state="current"] .guided-actions .primary').focus();
      await page.locator(surface).evaluate(button=>button.click());await waitPlaying(page);
      {
        const state=await clipState(page);
        assert.equal(state.expanded,true,`A click without focus still plays full-screen: ${JSON.stringify(state)}`);
        assert.equal(state.focusOnSurface,true,'…and takes focus, so the next pinch pauses it and no covered control is focused');
      }
      // Swiping focus off and back while it plays.
      for(let i=0;i<3;i++){
        await page.locator('#main .step-details-button').focus();assert.equal((await clipState(page)).expanded,false);
        await page.locator(surface).focus();
      }
      assert.equal((await clipState(page)).paused,false,'Focus passes never pause');
      await page.keyboard.press('Enter');await waitPaused(page);
      // Escape (a keyboard Back) pauses a full-screen clip and keeps focus on it.
      await page.keyboard.press('Enter');await waitPlaying(page);assert.equal((await clipState(page)).expanded,true);
      await page.keyboard.press('Escape');await waitPaused(page);
      {
        const state=await clipState(page);
        assert.equal(state.expanded,false);assert.equal(state.focusOnSurface,true,'Escape keeps focus on the clip');
      }
      // Clip end and a step change while full-screen.
      await page.keyboard.press('Enter');await waitPlaying(page);
      await page.locator('[data-step-video-host] video').evaluate(media=>{media.currentTime=Math.max(0,media.duration-0.3);});
      await page.waitForFunction(()=>!document.querySelector('.step-video-panel.is-expanded'),null,{timeout:8000});
      assert.deepEqual(cookFields(await cookOf(parallel.id)),cookFields(before));assert.equal(E.puts.length,putsBefore,'No playback wrote the session');
      await page.keyboard.press('Enter');await waitPlaying(page);
      await saved(page,()=>page.evaluate(()=>document.querySelector('[data-checklist-state="current"] .guided-actions .primary').click()));
      await page.waitForFunction(()=>!document.querySelector('.step-video-panel.is-expanded'));
      assert.deepEqual(await page.evaluate(()=>window.__historyCalls),[],'No pushState, replaceState or history.back() from any of it');
      assert.equal(await page.evaluate(()=>history.length),lengthBefore,'History did not grow');
      assert.equal(page.url(),url);assert.equal(await page.evaluate(()=>window.__sameDocument===true),true,'Still the same document');
      passed.push('glasses: pinch ×5, pointer click, a click without focus, hover, focus passes, Escape, clip end and a step change make no history call and never navigate; click-without-focus still expands and takes focus');
      await page.close();
    }

    // ---------- (9g) glasses posters are released with their step ----------
    {
      const posterRecipe=await makeRecipe('Expand posters',1,[{timerLabel:'Wash'},{timerLabel:'Chop'}]);
      posterRecipe.steps.forEach((step,index)=>{step.video.posterUrl=`https://images.example.com/poster-${index}.png`;});
      assert.equal((await request.put(base+'/api/recipes/'+encodeURIComponent(posterRecipe.id),{data:posterRecipe})).status(),200);
      const G=await openCook(posterRecipe);page=G.page;
      await saved(page,()=>press(page,'#main [data-action="guided-begin"]'));
      await page.locator('[data-checklist-state="current"][data-checklist-index="0"] [data-step-video-host] video').waitFor();
      let state=await clipState(page);
      assert.equal(state.poster,'https://images.example.com/poster-0.png');
      assert.match(state.framePoster,/poster-0\.png/);
      const at=()=>page.evaluate(()=>document.querySelector('[data-checklist-state="current"]')?.dataset.checklistIndex);
      for(let i=0;i<3&&await at()==='0';i++)await saved(page,()=>press(page,'[data-checklist-state="current"] .guided-actions .primary'));
      assert.equal(await at(),'1');
      await page.locator('[data-checklist-state="current"] [data-step-video-host] video').waitFor();
      state=await clipState(page);
      assert.equal(state.poster,'https://images.example.com/poster-1.png');
      assert.equal(await page.evaluate(()=>[...document.querySelectorAll('video[poster], [style*="background-image"]')].filter(node=>/poster-0/.test(node.getAttribute('poster')||node.style.backgroundImage)).length),0,'The step left behind keeps no poster');
      passed.push('glasses: a step left behind releases its poster');
      await page.close();
    }

    // ---------- (10) the automated tour never expands ----------
    // The bundled recipes have no clips: serve the tour's recipe with synthetic ones.
    await context.route(`${base}/api/recipes/${TOUR}`,async route=>{const response=await route.fetch(),tour=await response.json();tour.steps.forEach((step,index)=>{step.video=video(index);});await route.fulfill({response,json:tour});});
    page=await context.newPage();failurePage=page;
    await page.addInitScript(audioSpy);
    await page.goto(`${base}/glasses?preview=1&demo=1&tour=1&speed=1&recipe=${TOUR}`);
    await page.locator('#showcase-controls').waitFor();
    await page.locator('[data-checklist-state="current"] video').waitFor();
    const toggle=page.locator('#showcase-controls [data-action="showcase-toggle"]');
    if(/Resume demo/i.test(await toggle.innerText()))await toggle.click();
    await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.paused===false,null,{timeout:10000});
    await page.locator('[data-step-video-host] .step-video-surface').evaluate(surface=>surface.focus());
    await sleep(300);
    {
      const state=await clipState(page);
      assert.equal(state.expanded,false,'The tour\'s clip never expands');assert.equal(state.bodyExpanded,false);
      assert.ok(state.rect.width<400,`The tour keeps its layout: ${JSON.stringify(state.rect)}`);
      assert.equal(state.muted,true,'The tour stays muted');
      await sleep(1500);
      assert.equal(await oscillators(page),0,'The tour never chimes');assert.equal(await page.locator('.due-pulse').count(),0,'and never pulses');
      passed.push('tour: a playing, focused clip in the automated demo keeps its normal size and stays muted');
    }
    await page.close();

    // ---------- (11) the dashboard is unchanged ----------
    page=await context.newPage();failurePage=page;await page.setViewportSize({width:1440,height:1000});
    await page.goto(`${base}/?recipe=${encodeURIComponent(parallel.id)}`);
    await page.locator('[data-step-video-host] video').waitFor();
    {
      assert.equal(await page.locator('[data-step-video-host] video').evaluate(media=>media.preload),'metadata','The dashboard keeps metadata-only preload');
      const before=await page.locator('[data-step-video-host] video').boundingBox();
      await page.locator('[data-video-action="play"]').click();await waitPlaying(page);
      const state=await clipState(page),after=await page.locator('[data-step-video-host] video').boundingBox();
      assert.equal(state.expanded,false);assert.equal(state.bodyExpanded,false);
      assert.equal(state.muted,true,'The dashboard keeps starting muted, with its own Mute control');
      assert.deepEqual(after,before,'Playing on the dashboard does not resize the clip');
      await page.locator('[data-video-action="play"]').click();await waitPaused(page);
      passed.push('dashboard: preload stays metadata and a playing clip never expands');
    }
    await page.close();

    assert.deepEqual(errors,[],'No browser JavaScript errors');
    for(const label of passed)console.log(`✓ ${label}`);
    console.log(`\n${passed.length} video expansion checks passed.`);
  }catch(error){
    if(failurePage&&!failurePage.isClosed())await failurePage.screenshot({path:path.join(outputDir,'video-expand-failure.png')}).catch(()=>{});
    for(const label of passed)console.log(`✓ ${label}`);
    console.error(error);process.exitCode=1;
  }finally{
    await browser?.close().catch(()=>{});
    await stopServer(main?.server);
    if(!process.env.MISE_TEST_OUTPUT&&!process.exitCode)fs.rmSync(temporary,{recursive:true,force:true});
  }
})();
