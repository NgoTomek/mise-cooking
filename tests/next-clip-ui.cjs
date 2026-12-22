// Glasses: the next step's clip loads in the background.
//
// While a step is on screen, one hidden, muted <video preload="auto"> buffers the clip
// the cook most likely needs next (a pending handoff's target first, else the
// next unstarted step in plan order with a different clip). It starts only
// once the clip on screen has stopped downloading (or failed, or has had no
// bytes for 30 s; Chrome's 3 s `stalled` alone is still loading),
// so the two never share the link, and when its step arrives that
// same element becomes the player, so its buffered data is reused. Nothing
// autoplays, playback never changes the cook, and neither the automated tour
// nor the dashboard warms anything.
//
// Isolation: a disposable SQLite database on a random port and locally
// generated fixture media served by Playwright routes with a request log and
// `cache-control: no-store`, so any reuse is the element's own buffer, not the
// HTTP cache. Every other remote request is blocked. One section serves clips
// from a local HTTPS server through one throttled link (a self-signed cert made
// with openssl, mapped by --host-resolver-rules). Screenshots go only to
// $MISE_TEST_OUTPUT (or the OS temp directory), never artifacts/.
const {chromium}=require('playwright');
const {streamingOnly}=require('./stream-only.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const https=require('node:https');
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
  Object.assign(env,{MISE_DB_PATH:path.join(temporary,'next-clip.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
  const server=spawn(path.join(appRoot,'.venv/bin/python'),['server.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
  let log='';for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{log=(log+chunk.toString()).slice(-12000);});
  for(let attempt=0;attempt<150;attempt++){
    if(server.exitCode!==null)throw new Error(`Test server exited: ${log}`);
    try{if((await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok)return {server,base};}catch{}
    await sleep(100);
  }
  await stopServer(server);throw new Error(`Test server did not become ready: ${log}`);
}

// Runs in every page before its scripts: when did each clip become playable
// through, and how many warm / total <video> elements ever coexisted.
function instrument(){
  window.__ready=[];window.__stalls=[];window.__maxWarm=0;window.__maxVideos=0;
  document.addEventListener('stalled',event=>{
    const media=event.target;
    window.__stalls.push({src:media.currentSrc||media.src,warm:media.hasAttribute('data-warm-clip'),at:Date.now()});
  },true);
  document.addEventListener('canplaythrough',event=>{
    const media=event.target;
    window.__ready.push({src:media.currentSrc||media.src,warm:media.hasAttribute('data-warm-clip'),at:Date.now()});
  },true);
  const count=()=>{
    window.__maxWarm=Math.max(window.__maxWarm,document.querySelectorAll('video[data-warm-clip]').length);
    window.__maxVideos=Math.max(window.__maxVideos,document.querySelectorAll('video').length);
  };
  new MutationObserver(count).observe(document,{childList:true,subtree:true});
}

(async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-next-clip-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||temporary;fs.mkdirSync(outputDir,{recursive:true});
  let main,browser,clipServer,failurePage=null;const passed=[];
  try{
    const fixture=path.join(temporary,'clip.webm');
    const generated=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','8','-an','-c:v','libvpx','-b:v','300k','-deadline','realtime','-cpu-used','8','-threads','1','-y',fixture],{encoding:'utf8',timeout:30000});
    assert.equal(generated.status,0,`ffmpeg could not create the test clip: ${generated.error||generated.stderr}`);
    const clip=fs.readFileSync(fixture),mediaOrigin='https://next-clip-fixture.test';
    // A heavier clip for the throttled link (about 3 s to download at 300 KB/s).
    const bigFixture=path.join(temporary,'big.webm');
    const bigGenerated=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','8','-an','-c:v','libvpx','-b:v','900k','-deadline','realtime','-cpu-used','8','-threads','1','-y',bigFixture],{encoding:'utf8',timeout:30000});
    assert.equal(bigGenerated.status,0,`ffmpeg could not create the large test clip: ${bigGenerated.error||bigGenerated.stderr}`);
    const bigClip=fs.readFileSync(bigFixture);
    const keyFile=path.join(temporary,'key.pem'),certFile=path.join(temporary,'cert.pem');
    const certificate=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyFile,'-out',certFile,'-days','1','-subj','/CN=throttled-clip.test'],{encoding:'utf8',timeout:30000});
    assert.equal(certificate.status,0,`openssl could not create the test certificate: ${certificate.error||certificate.stderr}`);
    // Every download shares one token bucket, like the glasses' single radio link.
    const throttle={rate:300000,log:[],streams:new Set()};
    const pump=setInterval(()=>{
      let budget=throttle.rate/50,active=[...throttle.streams].filter(stream=>!stream.blocked);
      while(budget>=1&&active.length){
        const share=Math.max(1,Math.floor(budget/active.length));
        for(const stream of active){
          const size=Math.min(share,16384,stream.end-stream.pos+1),ok=stream.res.write(bigClip.subarray(stream.pos,stream.pos+size));
          stream.pos+=size;budget-=size;
          if(stream.pos>stream.end){throttle.streams.delete(stream);stream.res.end();stream.log.end=Date.now();}
          else if(!ok){stream.blocked=true;stream.res.once('drain',()=>{stream.blocked=false;});}
        }
        active=active.filter(stream=>throttle.streams.has(stream)&&!stream.blocked);
      }
    },20);pump.unref();
    clipServer=https.createServer({key:fs.readFileSync(keyFile),cert:fs.readFileSync(certFile)},(req,res)=>{
      const log={path:new URL(req.url,'https://throttled-clip.test').pathname,range:req.headers.range||null,start:Date.now(),end:null,aborted:null};
      throttle.log.push(log);
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
      const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(Number(range[2]),bigClip.length-1):bigClip.length-1;
      const headers={'content-type':'video/webm','accept-ranges':'bytes','cache-control':'no-store','access-control-allow-origin':'*','content-length':String(end-start+1)};
      if(range)res.writeHead(206,{...headers,'content-range':`bytes ${start}-${end}/${bigClip.length}`});else res.writeHead(200,headers);
      const stream={res,pos:start,end,log,blocked:false};
      res.on('close',()=>{if(throttle.streams.delete(stream))log.aborted=Date.now();});
      throttle.streams.add(stream);
    });
    clipServer.listen(0,'127.0.0.1');await once(clipServer,'listening');
    const throttledOrigin='https://throttled-clip.test';
    main=await startServer(temporary);const base=main.base;
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true,args:[`--host-resolver-rules=MAP throttled-clip.test 127.0.0.1:${clipServer.address().port}`,'--ignore-certificate-errors']}));
    const context=await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce'});
    context.setDefaultTimeout(15000);
    await context.addInitScript(instrument);
    const errors=[];context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
    // Every media request is logged. The first step's clip is slow, so the
    // gate (warm only after the clip on screen stopped downloading) is visible.
    // `delays` holds a clip's answer back longer (past Chrome's ~3 s `stalled`).
    const requests=[];const slow=new Set();const delays=new Map();
    await context.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin===base)return route.continue();
      if(url.origin!==mediaOrigin&&request.resourceType()!=='media')return route.abort();
      requests.push({path:url.origin===mediaOrigin?url.pathname:url.href,range:request.headers().range||null,at:Date.now()});
      if(slow.has(url.pathname))await sleep(1500);
      if(delays.has(url.pathname))await sleep(delays.get(url.pathname));
      const range=/^bytes=(\d+)-(\d*)$/.exec(request.headers().range||'');
      const headers={'access-control-allow-origin':'*','accept-ranges':'bytes','cache-control':'no-store'};
      try{
        if(range){
          const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),clip.length-1):clip.length-1;
          return await route.fulfill({status:206,contentType:'video/webm',headers:{...headers,'content-range':`bytes ${start}-${end}/${clip.length}`},body:clip.subarray(start,end+1)});
        }
        return await route.fulfill({status:200,contentType:'video/webm',headers,body:clip});
      }catch{}// An aborted (cancelled) warm request has nothing left to answer.
    });
    const hits=name=>requests.filter(entry=>entry.path===`/${name}.webm`);
    const request=context.request;
    const getSession=async()=>{const response=await request.get(base+'/api/session');assert.equal(response.status(),200);return response.json();};
    const putSession=async state=>{const response=await request.put(base+'/api/session',{data:state});assert.equal(response.status(),200,await response.text());return response.json();};
    const video=(name,origin=mediaOrigin)=>name===null?null:({url:`${origin}/${name}.webm`,sourceUrl:'https://example.com/original-qa-clip',credit:'Locally generated QA clip',caption:`Demonstration ${name}`,startSeconds:0,endSeconds:null});
    const makeRecipe=async(title,flowVersion,definitions)=>{
      const text=`Ingredients:\n1 test broccoli\n\nSteps:\n${definitions.map((_,i)=>`Do test step ${i+1}.`).join('\n')}`;
      const imported=await request.post(base+'/api/import-text',{data:{title,text}});assert.equal(imported.status(),200);
      const recipe=await imported.json();recipe.flowVersion=flowVersion;
      recipe.steps.forEach((step,index)=>{const {clip:name,origin,...fields}=definitions[index];Object.assign(step,fields,{video:video(name,origin)});});
      const saved=await request.put(base+'/api/recipes/'+encodeURIComponent(recipe.id),{data:recipe});assert.equal(saved.status(),200,await saved.text());
      return recipe;
    };
    const sequential=await makeRecipe('Next clip sequential',1,[
      {clip:'s0',timerLabel:'Wash'},{clip:'s1',timerLabel:'Chop'},{clip:null,timerLabel:'Rest'},{clip:'s3',timerLabel:'Serve'},
    ]);
    const parallel=await makeRecipe('Next clip parallel',2,[
      {clip:'p0',timerLabel:'Add broccoli',timerSeconds:6,background:true,dependsOn:[],afterStart:[],handoffTo:2,startLabel:'Broccoli in',runningLabel:'Broccoli in pot',completionLabel:'Broccoli out',checkpoint:'Add the peas after 6 seconds.'},
      {clip:'p1',timerLabel:'Mix dressing',timerSeconds:null,background:false,dependsOn:[],afterStart:[0],checkpoint:'The dressing is combined.'},
      {clip:'p2',timerLabel:'Add peas',timerSeconds:30,background:true,dependsOn:[0],afterStart:[],startLabel:'Peas in',runningLabel:'Peas in pot',completionLabel:'Peas out',checkpoint:'Lift out when bright.'},
      {clip:'p3',timerLabel:'Serve',timerSeconds:null,background:false,dependsOn:[1,2],afterStart:[],checkpoint:'Ready.'},
    ]);

    const openCook=async(recipe,pageContext=context,{clock=false}={})=>{
      const session=await getSession();session.activeRecipeId=recipe.id;session.recipes[recipe.id]={stepIndex:0,completed:[],checkedIngredients:[]};await putSession(session);
      const page=await pageContext.newPage();failurePage=page;
      if(clock)await page.clock.install();
      const puts=[];page.on('request',req=>{if(req.method()==='PUT'&&new URL(req.url()).pathname==='/api/session')puts.push(req.url());});
      await page.goto(`${base}/glasses?recipe=${encodeURIComponent(recipe.id)}`);
      await page.locator('#main [data-action="guided-begin"]').waitFor();
      return {page,puts};
    };
    const saved=async(page,action)=>{
      const response=page.waitForResponse(r=>r.url()===base+'/api/session'&&r.request().method()==='PUT');
      await action();assert.equal((await response).status(),200);await sleep(150);
    };
    const pressPrimary=page=>saved(page,async()=>{await page.locator('[data-checklist-state="current"] .guided-actions .primary').focus();await page.keyboard.press('Enter');});
    const currentIndex=page=>page.evaluate(()=>document.querySelector('[data-checklist-state="current"]')?.dataset.checklistIndex??null);
    const waitIndex=(page,index)=>page.waitForFunction(value=>document.querySelector('[data-checklist-state="current"]')?.dataset.checklistIndex===value,String(index),{timeout:12000});
    const cookOf=async id=>(await getSession()).recipes[id].cook;
    const cookFields=cook=>cook.steps.map(step=>[step.startedAt,step.completedAt]);
    const media=page=>page.evaluate(()=>{
      const player=document.querySelector('[data-step-video-host] video'),warm=[...document.querySelectorAll('video[data-warm-clip]')];
      const describe=node=>node&&{src:node.getAttribute('src'),path:node.getAttribute('src')?new URL(node.getAttribute('src')).pathname:null,mark:node.__mark??null,paused:node.paused,muted:node.muted,autoplay:node.autoplay,
        preload:node.preload,readyState:node.readyState,connected:node.isConnected,ariaHidden:node.getAttribute('aria-hidden'),tabIndex:node.tabIndex,
        style:node.getAttribute('style'),className:node.className,inPlayer:!!node.closest('[data-step-video-host]'),
        buffered:node.buffered.length?node.buffered.end(node.buffered.length-1):0,duration:node.duration};
      return {player:describe(player),warm:warm.map(describe),videos:document.querySelectorAll('video').length,maxWarm:window.__maxWarm,maxVideos:window.__maxVideos,
        active:document.activeElement?.tagName==='VIDEO'};
    });
    const waitWarm=(page,name,timeout=12000)=>page.waitForFunction(value=>{const node=document.querySelector('video[data-warm-clip]');return !!node&&node.getAttribute('src')?.endsWith(`/${value}.webm`);},name,{timeout});
    const waitWarmBuffered=(page)=>page.waitForFunction(()=>{const node=document.querySelector('video[data-warm-clip]');return !!node&&node.readyState>=4&&node.buffered.length>0&&node.buffered.end(node.buffered.length-1)>=node.duration-0.05;},null,{timeout:12000});
    const mark=(page,selector,value)=>page.evaluate(([css,label])=>{document.querySelector(css).__mark=label;},[selector,value]);
    const waitPlaying=page=>page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.paused===false);
    const waitPaused=page=>page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.paused===true);
    const surfaceLabel=page=>page.locator('[data-step-video-host] .step-video-surface').getAttribute('aria-label');
    const shot=async(page,name)=>page.screenshot({path:path.join(outputDir,`next-clip-${name}.png`)});

    // ---------- (a) the next clip is requested only after the current one can play ----------
    slow.add('/s0.webm');
    const S=await openCook(sequential);let page=S.page;
    await page.locator('[data-step-video-host] video').waitFor();
    await mark(page,'[data-step-video-host] video','intro-s0');
    await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
    await waitIndex(page,0);
    await waitWarm(page,'s1');
    {
      for(let attempt=0;attempt<100&&!hits('s1').length;attempt++)await sleep(50);// src is set before the route sees the request
      const firstS1=hits('s1')[0];
      assert.ok(firstS1,'The next step\'s clip was requested');
      assert.ok(hits('s0').length>=1&&firstS1.at>=hits('s0')[0].at+1500,`The next clip was requested only after the current clip's held-back answer arrived, not while it was still loading (s1 at ${firstS1.at}, s0 requested at ${hits('s0')[0]?.at})`);
      assert.equal(await currentIndex(page),'0','The request happened before the next step arrived');
      const state=await media(page);
      assert.equal(state.warm.length,1);
      const [warm]=state.warm;
      assert.equal(warm.preload,'auto');assert.equal(warm.muted,true);assert.equal(warm.autoplay,false);assert.equal(warm.paused,true,'The warm clip never plays');
      assert.equal(warm.ariaHidden,'true');assert.equal(warm.tabIndex,-1);assert.equal(warm.inPlayer,false);
      assert.equal(state.player.path,'/s0.webm');assert.equal(state.player.paused,true,'Nothing autoplays');
      assert.equal(state.player.mark,'intro-s0','Begin keeps the preview\'s element for the same first clip');
      assert.equal(hits('s0').length,1,`The first clip was downloaded once across Begin: ${JSON.stringify(hits('s0'))}`);
      const box=await page.locator('video[data-warm-clip]').boundingBox();
      assert.ok(!box||box.x+box.width<=0,`The warm element is off-screen: ${JSON.stringify(box)}`);
      passed.push('glasses: Begin keeps the preview\'s <video> for the same first clip (downloaded once); the next step\'s clip is requested only after the current clip finished loading, and before that step arrives (hidden, muted, preload=auto, paused, aria-hidden, not focusable)');
    }

    // ---------- (b) the step arrives: the warm element is adopted, no re-download ----------
    await waitWarmBuffered(page);
    await mark(page,'video[data-warm-clip]','warm-s1');
    const s1Before=hits('s1').length;
    await pressPrimary(page);
    if(await currentIndex(page)==='0')await pressPrimary(page);
    await waitIndex(page,1);
    const cookAtStep1=await cookOf(sequential.id),putsAtStep1=S.puts.length;
    {
      const state=await media(page);
      assert.equal(state.player.mark,'warm-s1',`The warmed <video> element itself became the player: ${JSON.stringify(state.player)}`);
      assert.equal(state.player.path,'/s1.webm');assert.equal(state.player.inPlayer,true);
      assert.equal(state.player.ariaHidden,null);assert.equal(state.player.style,null);assert.equal(state.player.className,'step-video-media');
      assert.ok(state.player.readyState>=3,`The adopted clip is ready immediately: ${JSON.stringify(state.player)}`);
      assert.equal(state.player.paused,true,'Arriving never autoplays');
      assert.equal(state.player.muted,true,'An adopted warm element stays muted until explicitly played');
    }
    await page.locator('[data-video-action="play"]').focus();await page.keyboard.press('Enter');await waitPlaying(page);
    await page.waitForFunction(()=>document.querySelector('[data-step-video-host] .video-status')?.textContent==='');
    assert.equal((await media(page)).player.muted,false,'The explicit pinch plays the adopted clip with sound');
    assert.ok(!(await media(page)).warm.some(node=>!node.muted),'Any warm element stays muted');
    await sleep(800);
    assert.equal(hits('s1').length,s1Before,`Adopting and playing the warmed clip made no new request for it (${JSON.stringify(hits('s1'))})`);
    assert.equal(await surfaceLabel(page),'Pause clip');
    passed.push(`glasses: when the step arrives the same <video> element is adopted and plays with no new request for its file (${s1Before} request(s) in total, all while warming)`);

    // ---------- (f1) expanded / stall / retry / error on the adopted element ----------
    {
      const playing=await page.evaluate(()=>({expanded:document.querySelector('[data-step-video-host] .step-video-panel').classList.contains('is-expanded'),body:document.body.classList.contains('video-expanded')}));
      assert.deepEqual(playing,{expanded:true,body:true},'The adopted clip expands while playing and focused');
      await shot(page,'adopted-expanded');
      await page.locator('[data-step-video-host] video').evaluate(node=>node.dispatchEvent(new Event('stalled')));
      assert.equal(await page.evaluate(()=>document.body.classList.contains('video-expanded')),true,'A stalled event keeps the adopted clip expanded');
      assert.equal(await surfaceLabel(page),'Pause clip','A stalled event never offers Retry');
      const beforeRetry=hits('s1').length;
      await page.locator('[data-step-video-host] video').evaluate(node=>node.dispatchEvent(new Event('error')));
      assert.equal(await surfaceLabel(page),'Retry clip','An error on the adopted element offers Retry');
      await page.keyboard.press('Enter');await waitPlaying(page);
      assert.equal(await surfaceLabel(page),'Pause clip','Retry reloads and plays the adopted element');
      assert.ok(hits('s1').length>beforeRetry,'Retry really reloads the adopted clip from the network');
      assert.equal((await media(page)).player.mark,'warm-s1','Retry keeps the same element');
      await page.keyboard.press('Enter');await waitPaused(page);
      assert.equal(await page.evaluate(()=>document.body.classList.contains('video-expanded')),false);
      await sleep(200);
      assert.equal(S.puts.length,putsAtStep1,'Playback, stall, retry and error made no session writes');
      assert.deepEqual(cookFields(await cookOf(sequential.id)),cookFields(cookAtStep1),'and never started or completed a step');
      passed.push('glasses: the adopted element keeps expand-while-playing, a stalled event keeps playing (no Retry), error → Retry and pause/collapse');
    }

    // Step 1 → step 2 has no clip: the next clip (s3) warms at once.
    await waitWarm(page,'s3');
    await pressPrimary(page);if(await currentIndex(page)==='1')await pressPrimary(page);
    await waitIndex(page,2);
    {
      const state=await media(page);
      assert.equal(state.player,null,'The step without a clip shows none');
      assert.equal(state.warm.length,1);assert.equal(state.warm[0].path,'/s3.webm','With no clip on screen the next clip keeps warming');
    }
    await mark(page,'video[data-warm-clip]','warm-s3');
    await pressPrimary(page);if(await currentIndex(page)==='2')await pressPrimary(page);
    await waitIndex(page,3);
    {
      const state=await media(page);
      assert.equal(state.player.mark,'warm-s3','A clip warmed during a step without video is adopted too');
      assert.equal(state.warm.length,0,'Nothing follows the last clip, so nothing warms');
      assert.equal(state.maxWarm,1,'Never more than one warm element');
      assert.ok(state.maxVideos<=2,`At most the player and one warm element: ${state.maxVideos}`);
    }
    await pressPrimary(page);if(await page.locator('.timing-summary').count()===0)await pressPrimary(page);
    await page.locator('.timing-summary').waitFor();
    assert.equal((await media(page)).videos,0,'The finished summary disposes the player and any warm clip');
    passed.push('glasses (sequential): a step without video keeps the next clip warming; the last clip warms nothing; the summary disposes every clip');
    await page.close();slow.clear();

    // ---------- (e) handoff, late confirmation and undo: predictions change and cancel ----------
    const P=await openCook(parallel);page=P.page;
    await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
    await waitIndex(page,0);
    await waitWarm(page,'p1');await waitWarmBuffered(page);
    await mark(page,'video[data-warm-clip]','warm-p1');
    await pressPrimary(page);// Broccoli in: the dressing (p1) is on screen.
    await waitIndex(page,1);
    assert.equal((await media(page)).player.mark,'warm-p1','Starting the food adopts the warmed dressing clip');
    // The broccoli's pending handoff target (peas) is the next prediction.
    await waitWarm(page,'p2');
    await mark(page,'video[data-warm-clip]','warm-p2');
    await sleep(1500);
    assert.equal((await media(page)).player.mark,'warm-p1','Clock redraws keep the adopted node');
    await waitWarmBuffered(page);
    const p2Before=hits('p2').length;
    // The handoff becomes due by the clock alone: its clip is the warm one.
    await waitIndex(page,2);
    {
      const state=await media(page);
      assert.equal(state.player.mark,'warm-p2',`The due handoff shows the warmed peas clip: ${JSON.stringify(state.player)}`);
      assert.equal(hits('p2').length,p2Before,'with no new request');
      const cook=await cookOf(parallel.id);
      assert.equal(cook.steps[2].startedAt,null,'Warming or showing the clip never starts the peas');
    }
    passed.push('glasses (parallel): the pending handoff target warms while the food cooks, and the clock-promoted handoff adopts it without a new request or a timer start');
    // The dressing (still unstarted) is predicted again.
    await waitWarm(page,'p1');
    await mark(page,'video[data-warm-clip]','warm-p1-again');
    // Late confirmation of Peas in (a pinch within 1.5 s of the clock
    // changing the main button is ignored; this one is later).
    await sleep(1600);
    await pressPrimary(page);
    await waitIndex(page,1);
    assert.equal((await media(page)).player.mark,'warm-p1-again','After the late confirmation the dressing clip is adopted');
    await waitWarm(page,'p3');
    await mark(page,'video[data-warm-clip]','warm-p3');
    const oldWarm=await page.evaluateHandle(()=>document.querySelector('video[data-warm-clip]'));
    // Undo the handoff: the peas reopen as due, so the prediction changes.
    await saved(page,()=>page.locator('#main [data-action="guided-undo"]').click());
    await waitIndex(page,2);
    {
      const old=await oldWarm.evaluate(node=>({connected:node.isConnected,src:node.getAttribute('src'),networkState:node.networkState}));
      assert.deepEqual({connected:old.connected,src:old.src},{connected:false,src:null},`The abandoned warm clip is removed and its download aborted: ${JSON.stringify(old)}`);
      const state=await media(page);
      assert.ok(state.warm.length<=1);
      assert.equal(state.player.path,'/p2.webm');
      const cook=await cookOf(parallel.id);
      assert.equal(cook.steps[2].startedAt,null);assert.equal(cook.steps[0].completedAt,null,'Undo reopened the broccoli');
    }
    await waitWarm(page,'p1');
    {
      const state=await media(page);
      assert.equal(state.warm.length,1);assert.equal(state.maxWarm,1,'Never more than one warm element on this page');
      assert.ok(state.maxVideos<=2,`At most the player and one warm element: ${state.maxVideos}`);
    }
    passed.push('glasses (parallel): late confirmation adopts the predicted clip; Undo changes the prediction, cancelling (src removed + load) and removing the old warm element; at most one warm element');
    await page.close();

    // 'Loading clip…' appears once a wait has lasted ~1.5 s (polled from Node:
    // some pages here run on an installed clock).
    const waitLoadingNotice=async page=>{
      for(let attempt=0;attempt<60;attempt++){if(/^Loading clip…/.test(await page.locator('[data-step-video-host] .video-status').innerText()))return;await sleep(100);}
      assert.fail('"Loading clip…" never appeared while the clip waited');
    };
    // ---------- (g) a warm clip slower than Chrome's ~3 s `stalled` is still adopted ----------
    {
      const slowWarm=await makeRecipe('Next clip slow warm',1,[{clip:'w0',timerLabel:'Wash'},{clip:'w1',timerLabel:'Chop'}]);
      delays.set('/w1.webm',6000);
      const W=await openCook(slowWarm);page=W.page;
      await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
      await waitIndex(page,0);
      await waitWarm(page,'w1');
      await page.waitForFunction(()=>window.__stalls.some(entry=>entry.warm&&entry.src.endsWith('/w1.webm')),null,{timeout:8000});
      await mark(page,'video[data-warm-clip]','warm-w1');
      assert.equal(hits('w1').length,1);
      await pressPrimary(page);if(await currentIndex(page)==='0')await pressPrimary(page);
      await waitIndex(page,1);
      const state=await media(page);
      assert.equal(state.player.mark,'warm-w1',`The stalled but still-fetching warm element became the player: ${JSON.stringify(state.player)}`);
      assert.equal(await surfaceLabel(page),'Play clip','Its stall is not a failure: no Retry');
      // A pinch while it is still loading keeps the intent; it plays once bytes arrive.
      await page.locator('[data-step-video-host] .step-video-surface').focus();await page.keyboard.press('Enter');
      assert.equal(await surfaceLabel(page),'Pause clip');
      assert.doesNotMatch(await page.locator('[data-step-video-host] .video-status').innerText(),/Loading/,'No "Loading clip…" for the first ~1.5 s of a wait');
      await waitLoadingNotice(page);
      await waitPlaying(page);
      assert.equal(await surfaceLabel(page),'Pause clip');
      assert.equal(hits('w1').length,1,`The slow clip was requested once, not again from zero: ${JSON.stringify(hits('w1'))}`);
      await page.keyboard.press('Enter');await waitPaused(page);
      passed.push('glasses: a warm clip whose first bytes take longer than Chrome\'s ~3 s stalled event is adopted as loading (no Retry), a pinch waits and plays it, and it is requested once');
      await page.close();delays.clear();
    }

    // ---------- (h) slow vs stuck clip on screen and the next clip's warm ----------
    {
      const stuck=await makeRecipe('Next clip stuck',1,[{clip:'h0',timerLabel:'Wash'},{clip:'h1',timerLabel:'Chop'}]);
      delays.set('/h0.webm',40000);
      const H=await openCook(stuck,context,{clock:true});page=H.page;
      await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
      await waitIndex(page,0);
      // Past Chrome's 3 s stalled: the clip on screen is only slow, so it keeps the link.
      await page.waitForFunction(()=>window.__stalls.some(entry=>!entry.warm&&entry.src.endsWith('/h0.webm')),null,{timeout:8000});
      await page.clock.runFor(20000);await sleep(300);
      assert.equal(hits('h1').length,0,'A stalled-but-loading clip on screen does not start a competing warm');
      assert.equal(await surfaceLabel(page),'Play clip','and it offers no Retry');
      // 30 s with no bytes at all: the request is dead, so the next clip may use the link.
      await page.clock.runFor(11000);
      await waitWarm(page,'h1',9000);
      assert.equal(await currentIndex(page),'0');
      for(let attempt=0;attempt<100&&!hits('h1').length;attempt++)await sleep(50);
      assert.equal(hits('h1').length,1,'The next clip started loading while the stuck clip is on screen');
      passed.push('glasses: a clip on screen that is merely slow (stalled, 20 s) keeps the link; after 30 s with no bytes the next step\'s clip warms');
      await page.close();delays.clear();
    }

    // ---------- (h1) a browser suspending a partial download does not start the warm ----------
    // Mobile/WebView Chrome often suspends a preload=auto download early. That
    // clip is still the one the cook pinches next, so the next clip may warm
    // only once the clip on screen holds its whole segment. The media element's
    // buffer and network state are stubbed so the real events drive the gate.
    {
      const partial=await makeRecipe('Next clip partial suspend',1,[{clip:'q0',timerLabel:'Wash'},{clip:'q1',timerLabel:'Chop'}]);
      delays.set('/q0.webm',60000);
      const P=await openCook(partial);page=P.page;
      await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
      await waitIndex(page,0);
      const stub=end=>page.evaluate(end=>{
        const video=document.querySelector('[data-step-video-host] video');
        for(const [name,value] of Object.entries({readyState:1,networkState:HTMLMediaElement.NETWORK_IDLE,duration:8,buffered:{length:1,start:()=>0,end:()=>end}}))Object.defineProperty(video,name,{configurable:true,get:()=>value});
        video.dispatchEvent(new Event('suspend'));video.dispatchEvent(new Event('progress'));
      },end);
      await stub(3);await sleep(600);
      assert.equal(hits('q1').length,0,'Suspended with 3 of 8 s buffered: no warm competes with the clip on screen');
      assert.equal((await media(page)).warm.length,0);
      await stub(8);
      await waitWarm(page,'q1');
      assert.equal(hits('q1').length,1,'Once the whole segment is buffered the next clip warms');
      passed.push('glasses: a clip the browser suspends part-way (3 of 8 s buffered) keeps the link; the next clip warms only once the whole segment is buffered');
      await page.close();delays.clear();
    }

    // ---------- (h2) paused-while-loading, stuck, Retry and revived clips vs the next clip's warm ----------
    {
      const status=page=>page.locator('[data-step-video-host] .video-status').innerText();
      const pinchVideo=async page=>{await page.locator('[data-step-video-host] .step-video-surface').focus();await page.keyboard.press('Enter');};
      const keepOldWarm=page=>page.evaluate(()=>{window.__oldWarm=document.querySelector('video[data-warm-clip]');return !!window.__oldWarm;});
      const oldWarmGone=page=>page.evaluate(()=>!!window.__oldWarm&&!window.__oldWarm.isConnected&&!window.__oldWarm.getAttribute('src'));
      const waitHits=async(name,count)=>{for(let attempt=0;attempt<100&&hits(name).length<count;attempt++)await sleep(50);return hits(name).length;};

      // 1. Pinch while the clip is still loading, pinch again to pause it: the
      // dead request is still watched, so the next pinch asks for it again at once.
      {
        const recipe=await makeRecipe('Next clip paused while loading',1,[{clip:'x0',timerLabel:'Wash'},{clip:'x1',timerLabel:'Chop'}]);
        delays.set('/x0.webm',60000);delays.set('/x1.webm',60000);
        const X=await openCook(recipe,context,{clock:true});page=X.page;
        await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
        await waitIndex(page,0);
        await pinchVideo(page);
        await waitLoadingNotice(page);
        // Chrome sends `stalled` once (~3 s); the pause comes after it, as on the glasses.
        await page.waitForFunction(()=>window.__stalls.some(entry=>!entry.warm&&entry.src.endsWith('/x0.webm')),null,{timeout:8000});
        await page.keyboard.press('Enter');
        assert.equal(await surfaceLabel(page),'Play clip','The second pinch pauses the loading clip');
        await page.clock.runFor(31000);
        await waitWarm(page,'x1',9000);
        assert.equal(await waitHits('x1',1),1,'While paused, 30 s with no bytes still frees the link for the next clip');
        assert.equal(hits('x0').length,1);
        assert.ok(await keepOldWarm(page));
        delays.delete('/x0.webm');
        await page.keyboard.press('Enter');
        assert.equal(await waitHits('x0',2),2,`The third pinch requests the silent clip again instead of waiting another 30 s: ${JSON.stringify(hits('x0'))}`);
        assert.equal(await oldWarmGone(page),true,'and the next clip\'s unfinished warm gives the link back');
        await waitPlaying(page);
        assert.equal(await surfaceLabel(page),'Pause clip');
        await page.keyboard.press('Enter');await waitPaused(page);
        passed.push('glasses: a clip paused while loading is still watched; after 30 s with no bytes the next pinch re-requests it at once and cancels the unfinished next-clip warm');
        await page.close();delays.clear();
      }

      // 2. A stuck clip is paused (no auto-play later) and Retry takes the link back.
      {
        const recipe=await makeRecipe('Next clip stuck retry',1,[{clip:'y0',timerLabel:'Wash'},{clip:'y1',timerLabel:'Chop'}]);
        delays.set('/y0.webm',60000);delays.set('/y1.webm',60000);
        const Y=await openCook(recipe,context,{clock:true});page=Y.page;
        await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
        await waitIndex(page,0);
        await pinchVideo(page);
        await page.clock.runFor(31000);
        await waitWarm(page,'y1',9000);
        assert.equal(await surfaceLabel(page),'Retry clip','30 s with no bytes after the pinch offers Retry');
        assert.match(await status(page),/isn.t loading/);
        assert.equal((await media(page)).player.paused,true,'A stuck clip is paused');
        assert.ok(await keepOldWarm(page));
        delays.delete('/y0.webm');
        await page.keyboard.press('Enter');
        assert.equal(await waitHits('y0',2),2,'Retry requests the clip again');
        assert.equal(await oldWarmGone(page),true,'Retry cancels the unfinished next-clip warm so the retried clip has the link');
        await waitPlaying(page);
        await page.keyboard.press('Enter');await waitPaused(page);
        passed.push('glasses: a stuck clip is paused, and Retry cancels the unfinished next-clip warm');
        await page.close();delays.clear();
      }

      // 3. The link comes back after 'isn't loading' with no pinch: the clip stays
      // paused (no sound after the cook moved on); the next pinch plays it without a new request.
      {
        const recipe=await makeRecipe('Next clip revived',1,[{clip:'z0',timerLabel:'Wash'},{clip:'z1',timerLabel:'Chop'}]);
        delays.set('/z0.webm',7000);
        const Z=await openCook(recipe,context,{clock:true});page=Z.page;
        await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
        await waitIndex(page,0);
        await pinchVideo(page);
        await page.clock.runFor(31000);
        await page.waitForFunction(()=>document.querySelector('[data-step-video-host] .step-video-surface')?.getAttribute('aria-label')==='Retry clip');
        await page.locator('[data-checklist-state="current"] .guided-actions .primary').focus();
        // The held response now arrives (real time).
        await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.readyState>=3,null,{timeout:15000});
        await sleep(1500);
        const state=await media(page);
        assert.equal(state.player.paused,true,`Data arriving later does not start the stuck clip by itself: ${JSON.stringify(state.player)}`);
        assert.equal(await page.evaluate(()=>document.body.classList.contains('video-expanded')),false);
        const requestsBefore=hits('z0').length;
        await pinchVideo(page);
        await waitPlaying(page);
        assert.equal(hits('z0').length,requestsBefore,'A pinch on a clip whose data came back plays it without starting the download over');
        assert.equal(await surfaceLabel(page),'Pause clip');
        await page.keyboard.press('Enter');await waitPaused(page);
        passed.push('glasses: a stuck clip whose data comes back stays paused until a pinch, which plays it without a new request');
        await page.close();delays.clear();
      }
    }

    // ---------- (i) six fully warmed clips in a row: requests after adoption ----------
    {
      const six=await makeRecipe('Next clip six',1,Array.from({length:6},(_,index)=>({clip:`r${index}`,timerLabel:`Step ${index+1}`})));
      const R=await openCook(six);page=R.page;
      await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
      await waitIndex(page,0);
      const after={};
      for(let index=1;index<6;index++){
        await waitWarm(page,`r${index}`);await waitWarmBuffered(page);
        await mark(page,'video[data-warm-clip]',`warm-r${index}`);
        const before=hits(`r${index}`).length;
        await pressPrimary(page);if(await currentIndex(page)===String(index-1))await pressPrimary(page);
        await waitIndex(page,index);
        assert.equal((await media(page)).player.mark,`warm-r${index}`);
        await page.locator('[data-video-action="play"]').focus();await page.keyboard.press('Enter');await waitPlaying(page);
        await sleep(600);
        after[`r${index}`]=hits(`r${index}`).length-before;
        await page.keyboard.press('Enter');await waitPaused(page);
      }
      assert.deepEqual(Object.values(after),[0,0,0,0,0],`No adopted clip was fetched again after adoption: ${JSON.stringify(after)}`);
      passed.push('glasses: across six fully warmed clips each adopted element plays with no new request (small clips; the larger-clip re-fetch seen after ~4 clips is a known limit)');
      await page.close();
    }

    // ---------- (j) throttled link: the next clip waits until the current one stops downloading ----------
    {
      const throttledContext=await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce',ignoreHTTPSErrors:true});
      throttledContext.setDefaultTimeout(20000);
      await throttledContext.addInitScript(instrument);
      throttledContext.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
      await throttledContext.route(url=>url.origin!==base&&url.origin!==throttledOrigin,route=>route.abort());
      const slowLink=await makeRecipe('Next clip throttled',1,[{clip:'t0',origin:throttledOrigin,timerLabel:'Wash'},{clip:'t1',origin:throttledOrigin,timerLabel:'Chop'}]);
      const T=await openCook(slowLink,throttledContext);page=T.page;
      await saved(page,()=>page.locator('#main [data-action="guided-begin"]').click());
      await waitIndex(page,0);
      // Played on arrival.
      await page.locator('[data-video-action="play"]').focus();await page.keyboard.press('Enter');
      await waitWarm(page,'t1',20000);
      for(let attempt=0;attempt<100&&!throttle.log.some(entry=>entry.path==='/t1.webm');attempt++)await sleep(100);
      const t0=throttle.log.filter(entry=>entry.path==='/t0.webm'),t1=throttle.log.filter(entry=>entry.path==='/t1.webm');
      assert.ok(t0.length>=1&&t1.length>=1,`Both clips reached the throttled server: ${JSON.stringify(throttle.log)}`);
      const t0Done=Math.max(...t0.map(entry=>entry.end??entry.aborted??Infinity));
      assert.ok(t1[0].start>=t0Done,`The next clip was requested only after every download of the clip on screen finished (t1 at ${t1[0].start}, t0 done at ${t0Done}): ${JSON.stringify(throttle.log)}`);
      await waitWarmBuffered(page);
      await mark(page,'video[data-warm-clip]','warm-t1');
      await pressPrimary(page);if(await currentIndex(page)==='0')await pressPrimary(page);
      await waitIndex(page,1);
      assert.equal((await media(page)).player.mark,'warm-t1','The throttled warm element is adopted');
      const t1Count=throttle.log.filter(entry=>entry.path==='/t1.webm').length;
      await page.locator('[data-video-action="play"]').focus();await page.keyboard.press('Enter');await waitPlaying(page);
      await sleep(600);
      assert.equal(throttle.log.filter(entry=>entry.path==='/t1.webm').length,t1Count,'and plays with no new request');
      passed.push('glasses (throttled shared link): the next clip is requested only after the clip on screen finished downloading, so the two never share the link; the warmed clip is then adopted with no new request');
      await page.close();await throttledContext.close();
    }

    // ---------- (c) no warming in the tour or on the dashboard ----------
    // The bundled recipes have no clips: serve the tour's recipe with synthetic ones.
    await context.route(`${base}/api/recipes/${TOUR}`,async route=>{const response=await route.fetch(),tour=await response.json();tour.steps.forEach((step,index)=>{step.video=video(`tour${index}`);});await route.fulfill({response,json:tour});});
    page=await context.newPage();failurePage=page;
    await page.goto(`${base}/glasses?preview=1&demo=1&tour=1&speed=1&recipe=${TOUR}`);
    await page.locator('#showcase-controls').waitFor();
    await page.locator('[data-checklist-state="current"] video').waitFor();
    await page.waitForFunction(()=>(document.querySelector('[data-step-video-host] video')?.readyState??0)>=4,null,{timeout:10000});
    await sleep(2500);
    {
      const state=await media(page);
      assert.equal(state.maxWarm,0,'The automated tour never warms a clip');
      assert.equal(state.maxVideos,1,'Only the clip on screen ever exists');
    }
    await page.close();
    page=await context.newPage();failurePage=page;await page.setViewportSize({width:1440,height:1000});
    await page.goto(`${base}/?recipe=${encodeURIComponent(sequential.id)}`);
    await page.locator('[data-step-video-host] video').waitFor();
    await sleep(2000);
    {
      const state=await media(page);
      assert.equal(state.maxWarm,0,'The dashboard never warms a clip');assert.equal(state.videos,1);
      assert.equal(state.player.preload,'metadata');
    }
    passed.push('tour and dashboard: no warm element is ever created; only the on-screen <video> exists');
    await page.close();

    assert.deepEqual(errors,[],'No browser JavaScript errors');
    for(const label of passed)console.log(`✓ ${label}`);
    console.log(`\n${passed.length} next-clip checks passed.`);
  }catch(error){
    if(failurePage&&!failurePage.isClosed())await failurePage.screenshot({path:path.join(outputDir,'next-clip-failure.png')}).catch(()=>{});
    for(const label of passed)console.log(`✓ ${label}`);
    console.error(error);process.exitCode=1;
  }finally{
    await browser?.close().catch(()=>{});
    clipServer?.close();clipServer?.closeAllConnections?.();
    await stopServer(main?.server);
    if(!process.env.MISE_TEST_OUTPUT&&!process.exitCode)fs.rmSync(temporary,{recursive:true,force:true});
  }
})();
