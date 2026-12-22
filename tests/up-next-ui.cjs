// Waiting on a timer with nothing else to do: the glasses show the running
// clock large and "Up next: <step>" with that step's clip as a preview.
// Playing the preview saves nothing. A recipe with work to do meanwhile
// (rice pot: wet the tub while the rice stands) shows that work, not
// the preview. Disposable database, ephemeral port, generated clip, 600x600.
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
const SOUP='fixture-lentil-soup';
const RICE='fixture-rice-pot';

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
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-up-next-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||temporary;
  let server,browser,log='',failurePage=null;
  const passed=[];
  try{
    const fixture=path.join(temporary,'test-pattern.webm');
    const generated=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','4','-an','-c:v','libvpx','-b:v','300k','-deadline','realtime','-cpu-used','8','-threads','1','-y',fixture],{encoding:'utf8',timeout:30000});
    assert.equal(generated.status,0,`ffmpeg could not create the test clip: ${generated.error||generated.stderr}`);
    const clip=fs.readFileSync(fixture);
    const port=await availablePort(),base=`http://127.0.0.1:${port}`,env={...process.env};
    for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_)/.test(key))delete env[key];
    Object.assign(env,{MISE_DB_PATH:path.join(temporary,'test.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
    server=spawn(path.join(appRoot,'.venv/bin/python'),['tests/serve_fixtures.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
    for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{log=(log+chunk.toString()).slice(-12000);});
    let ready=false;
    for(let attempt=0;attempt<150&&!ready;attempt++){
      if(server.exitCode!==null)throw new Error(`Test server exited: ${log}`);
      try{ready=(await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok;}catch{}
      if(!ready)await sleep(100);
    }
    assert.ok(ready,`Test server did not become ready: ${log}`);
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
    const context=await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce'});
    context.setDefaultTimeout(15000);
    const errors=[];
    context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
    await context.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin===base)return route.continue();
      if(request.resourceType()!=='media')return route.abort();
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
    const putSession=async state=>{const response=await request.put(base+'/api/session',{data:state});assert.equal(response.status(),200,await response.text());};
    const library=(await (await request.get(base+'/api/recipes')).json()).recipes;
    const soup=library.find(recipe=>recipe.id===SOUP),rice=library.find(recipe=>recipe.id===RICE);
    assert.ok(soup&&(soup.flowVersion??1)===1,'The test kitchen has the one-step-at-a-time soup');
    assert.ok(rice&&rice.flowVersion===2,'The test kitchen has the parallel rice pot');

    const openPage=async url=>{
      const page=await context.newPage();failurePage=page;
      const puts=[];let inflight=0;
      page.on('request',req=>{if(req.method()==='PUT'&&new URL(req.url()).pathname==='/api/session'){puts.push(req.postDataJSON());inflight++;}});
      const settle=req=>{if(req.method()==='PUT'&&new URL(req.url()).pathname==='/api/session')inflight=Math.max(0,inflight-1);};
      page.on('requestfinished',settle);page.on('requestfailed',settle);
      const time=Date.now();await page.clock.install({time:time-1000});await page.clock.pauseAt(time);
      await page.goto(url);
      return {page,puts,idle:async()=>{for(let i=0;i<100&&inflight;i++)await sleep(20);await sleep(120);}};
    };
    const view=page=>page.evaluate(()=>{
      const current=document.querySelector('[data-checklist-state="current"]'),primary=current?.querySelector('.guided-actions .primary');
      const clock=document.querySelector('#main [data-waiting-clock]'),upNext=document.querySelector('#main [data-up-next]');
      return {current:current?Number(current.dataset.checklistIndex):null,
        primary:primary?{action:primary.dataset.action,index:Number(primary.dataset.index),text:primary.textContent.trim()}:null,
        clock:clock?{step:Number(clock.dataset.waitingClock),text:clock.textContent.replace(/\s+/g,' ').trim()}:null,
        upNext:upNext?{index:Number(upNext.dataset.upNext),text:upNext.textContent.replace(/\s+/g,' ').trim()}:null,
        video:!!current?.querySelector('[data-step-video-host] .step-video-media'),
        paragraphs:[...(current?.querySelectorAll('p.step-text')||[])].length,
        summary:!!document.querySelector('.timing-summary')};
    });
    // A pinch: move the paused page clock on first, as real pinches are apart.
    const pressPrimary=async(page,idle)=>{
      const state=await view(page);assert.ok(state.primary,`An action is available ${JSON.stringify(state)}`);
      await page.locator(`[data-checklist-state="current"] .guided-actions .primary`).focus();
      await page.clock.runFor(1000);await page.keyboard.press('Enter');await idle();
      return state.primary;
    };
    const fits=async(page,selector,label)=>{
      const box=await page.locator(selector).first().boundingBox();
      assert.ok(box&&box.x>=-1&&box.y>=-1&&box.x+box.width<=601&&box.y+box.height<=601,`${label} is inside the 600x600 view ${JSON.stringify(box)}`);
    };
    const noScroll=async(page,label)=>assert.deepEqual(await page.evaluate(()=>[document.documentElement.scrollWidth>innerWidth,document.documentElement.scrollHeight>innerHeight+1]),[false,false],`${label}: no scrolling at 600x600`);

    // ---------- (a) Soup: nothing to do while the soup simmers ----------
    {
      const session=await getSession();session.activeRecipeId=SOUP;session.recipes[SOUP]={stepIndex:0,completed:[],checkedIngredients:[]};await putSession(session);
      const {page,puts,idle}=await openPage(`${base}/glasses?recipe=${SOUP}`);
      await page.locator('#main [data-action="guided-begin"]').waitFor();
      await page.locator('#main [data-action="guided-begin"]').focus();await page.keyboard.press('Enter');await idle();
      await page.locator('#main [data-action="hud-more"]').waitFor();
      const simmer=soup.steps.findIndex(step=>step.timerLabel==='Soup simmering');
      assert.ok(simmer>0&&soup.steps[simmer].timerSeconds===600);
      // Before the simmer: a timed step that has not started shows no preview.
      for(let guard=0;guard<40;guard++){
        const state=await view(page);
        if(state.current===simmer&&state.primary?.action==='guided-finish')break;
        if(state.primary?.action==='guided-start')assert.equal(state.upNext,null,`No Up next while a step waits to be started ${JSON.stringify(state)}`);
        await pressPrimary(page,idle);
      }
      let state=await view(page);
      assert.equal(state.current,simmer,'The soup is simmering');
      assert.ok(state.clock,`The running timer is shown large ${JSON.stringify(state)}`);
      assert.equal(state.clock.step,simmer);
      assert.match(state.clock.text,/^(10:00|9:5\d) left$/,`The clock counts down the simmer: ${state.clock.text}`);
      assert.ok(state.upNext,'Up next is shown');
      assert.equal(state.upNext.index,simmer+1);
      // The tag carries the simmer's countdown, not only a handoff's.
      assert.match(state.upNext.text,new RegExp(`^Coming up · in (10:00|9:5\\d) ${soup.steps[simmer+1].timerLabel}$`),`Up next names the next step, tagged "Coming up · in m:ss" (${state.upNext.text})`);
      assert.match(await page.locator('#main [data-up-next] .up-next-tag').innerText(),/^Coming up · in (10:00|9:5\d)$/,'The tag says it is not the current task, and when');
      assert.equal(state.video,true,'The next step’s clip is in the player');
      assert.equal(state.paragraphs,0,'No paragraphs while waiting');
      assert.equal(state.primary?.action,'guided-finish','Confirming the soup is still the main action');
      // A running timer's finish button is parked like a timed food: focus is on the preview, so a stray pinch only plays it.
      assert.equal(await page.locator('#main .guided-actions .primary').getAttribute('data-food-wait'),'','The finish button is parked while the simmer runs');
      assert.equal(await page.evaluate(()=>document.activeElement?.matches('#main [data-up-next-preview] .step-video-surface')),true,'Focus parks on the preview');
      assert.equal(await page.locator('#main [data-foreground-step]').isVisible(),false,'One clock: no second, visible clock in the rail');
      const upcoming=await page.locator('li[data-checklist-state="upcoming"]').evaluateAll(rows=>rows.map(row=>Number(row.dataset.checklistIndex)));
      assert.ok(!upcoming.includes(simmer+1),'The Up next step is not listed twice');
      await fits(page,'#main [data-waiting-clock]','The clock');await fits(page,'#main [data-up-next]','Up next');
      await fits(page,'#main [data-checklist-state="current"] .step-video-media','The preview clip');
      await fits(page,'#main .guided-actions .primary','The main action');
      await noScroll(page,'soup simmering');
      fs.mkdirSync(outputDir,{recursive:true});
      await page.screenshot({path:path.join(outputDir,'up-next-soup-600.png')});
      // Play the preview: nothing saved, nothing started.
      const before=await getSession(),putsBefore=puts.length;
      await page.locator('#main [data-checklist-state="current"] .step-video-surface').focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(()=>{const v=document.querySelector('#main [data-checklist-state="current"] .step-video-media');return v&&!v.paused;},null,{timeout:10000});
      await sleep(800);await idle();
      assert.equal(puts.length,putsBefore,'Playing the Up next clip saves nothing');
      assert.deepEqual((await getSession()).recipes[SOUP].cook,before.recipes[SOUP].cook,'The saved cook is unchanged by the preview');
      state=await view(page);
      assert.equal(state.current,simmer,'Still on the simmer');assert.equal(state.upNext?.index,simmer+1);
      // Pause again with one more activation.
      await page.keyboard.press('Enter');
      await page.waitForFunction(()=>document.querySelector('#main [data-checklist-state="current"] .step-video-media')?.paused===true);
      assert.equal(puts.length,putsBefore,'Pausing saves nothing');
      // The simmer comes due while the parked preview plays full screen (a
      // stray pinch started it). The clock never swaps the clip, but once it
      // is paused focus moves to the finish button.
      await page.clock.runFor(597000);await idle();
      assert.equal(await page.evaluate(()=>!!document.activeElement?.matches('#main [data-up-next-preview] .step-video-surface')),true,'Focus is still parked on the preview');
      await page.keyboard.press('Enter');
      await page.waitForFunction(()=>document.body.classList.contains('video-expanded'));
      await page.clock.runFor(3000);await idle();
      assert.equal(await page.evaluate(()=>document.querySelector('.guided-live')?.classList.contains('is-overdue')),true,'The simmer is due');
      assert.equal(await page.evaluate(()=>document.body.classList.contains('video-expanded')),true,'The preview is still full screen at due');
      assert.equal(await page.evaluate(()=>!!document.activeElement?.matches('#main [data-up-next-preview] .step-video-surface')),true,'A full-screen clip keeps focus at due');
      await page.clock.runFor(2000);await idle();
      assert.equal(await page.evaluate(()=>!!document.activeElement?.matches('#main [data-up-next-preview] .step-video-surface')),true,'… for as long as it plays');
      await page.keyboard.press('Enter');
      await page.waitForFunction(()=>document.querySelector('#main [data-checklist-state="current"] .step-video-media')?.paused===true);
      await page.clock.runFor(1500);await idle();
      // Past the timer the clock reads overdue and Up next stays.
      state=await view(page);
      assert.match(state.clock?.text||'',/^\+\d+:\d\d overdue$/,`Overdue clock: ${JSON.stringify(state.clock)}`);
      assert.equal(state.upNext?.index,simmer+1);
      assert.equal(puts.length,putsBefore,'The clock saves nothing');
      // The due finish button is the task now: the tag drops its countdown
      // rather than saying "now".
      assert.match(await page.locator('#main [data-up-next] .up-next-tag').innerText(),/^Coming up$/);
      assert.equal(await page.evaluate(()=>document.activeElement?.matches('#main .guided-actions .primary:not([data-food-wait])')),true,'Once the clip is paused, focus moved to the finish button');
      // Confirming the soup moves on; the preview clip becomes the step's own clip.
      await pressPrimary(page,idle);
      state=await view(page);
      assert.equal(state.current,simmer+1);assert.equal(state.upNext,null,'Up next goes once there is something to do');assert.equal(state.clock,null);
      assert.deepEqual(errors,[]);
      passed.push(`soup: while the 10:00 simmer runs the glasses show "Coming up · in m:ss ${soup.steps[simmer+1].timerLabel}" with its clip and one clock; focus parks on the preview; playing and pausing it saved nothing (0 PUTs); overdue clock; due while the preview plays full screen, focus stays on it and moves to the finish button once it is paused; the tag then reads plain "Coming up"`);
      await page.close();
    }

    // ---------- (b) Rice pot: wet the tub while the rice stands ----------
    {
      const {page,puts,idle}=await openPage(`${base}/glasses?demo=1&speed=1&recipe=${RICE}`);
      await page.locator('#main [data-action="hud-more"]').waitFor();await idle();
      const release=rice.steps.findIndex(step=>step.runningLabel==='Rice standing'),tub=rice.steps.findIndex(step=>(step.afterStart||[]).includes(release));
      assert.ok(release>0&&tub>release,'The rice pot has the standing time and the meanwhile tub step');
      let sawPreviewDuringSoak=false;
      for(let guard=0;guard<40;guard++){
        const state=await view(page);
        if(state.primary?.index===tub)break;
        if(state.primary?.action==='guided-finish'&&state.primary.index===4){
          // The soak is a timed wait with nothing to do meanwhile: Up next.
          sawPreviewDuringSoak=!!state.clock&&state.upNext?.index===5;
        }
        await pressPrimary(page,idle);
      }
      assert.equal(sawPreviewDuringSoak,true,'The 20-minute soak shows its clock and Up next: Cook the rice');
      const state=await view(page);
      assert.equal(state.primary?.index,tub,`Wet the tub is available while the rice stands ${JSON.stringify(state)}`);
      assert.equal(state.upNext,null,'Work to do meanwhile is shown instead of Up next');
      assert.equal(state.clock,null);
      assert.equal(await page.locator(`[data-background-step="${release}"]`).isVisible(),true,'The standing timer runs in the rail');
      await noScroll(page,'rice meanwhile');
      await page.screenshot({path:path.join(outputDir,'up-next-rice-meanwhile-600.png')});
      assert.equal(puts.length,0,'Practice saves nothing');
      assert.deepEqual(errors,[]);
      passed.push('rice pot: while the rice stands the glasses offer "Wet the tub" (no Up next); the soak shows clock + Up next');
      await page.close();
    }
    console.log(`Up next browser checks passed (${passed.length}):\n- ${passed.join('\n- ')}`);
  }catch(error){
    if(failurePage&&!failurePage.isClosed()){try{fs.mkdirSync(outputDir,{recursive:true});await failurePage.screenshot({path:path.join(outputDir,'up-next-failure.png')});}catch{}}
    console.error(error);process.exitCode=1;
  }finally{
    await browser?.close();await stopServer(server);
    fs.rmSync(temporary,{recursive:true,force:true});
  }
})();
