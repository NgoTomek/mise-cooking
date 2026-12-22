// Get ready: a cook's clips are downloaded before its first step, then every
// step plays from the local copy with no network.
//
// Isolation: a disposable SQLite database on a random port. Clips are locally
// generated H.264+AAC MP4s (about 1.4 MB each) served by a local HTTPS server
// that d1test.cloudfront.net resolves to (--host-resolver-rules), with
// `access-control-allow-origin: *` and `cache-control: no-store`, so the
// server's own request log proves what crossed the network. The glasses page
// is throttled with CDP to about 2 Mbps. Posters and other
// CloudFront hosts are answered by Playwright routes (with CORS headers);
// every other remote request is blocked. Screenshots go only to
// $MISE_TEST_OUTPUT (or the OS temp directory).
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const https=require('node:https');
const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');

const appRoot=path.resolve(__dirname,'..');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const MEDIA_HOST='d1test.cloudfront.net';
const RATE=250000;// bytes per second: about 2 Mbps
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
  Object.assign(env,{MISE_DB_PATH:path.join(temporary,'get-ready.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
  const server=spawn(path.join(appRoot,'.venv/bin/python'),['server.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
  let log='';for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{log=(log+chunk.toString()).slice(-12000);});
  for(let attempt=0;attempt<150;attempt++){
    if(server.exitCode!==null)throw new Error(`Test server exited: ${log}`);
    try{if((await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok)return {server,base};}catch{}
    await sleep(100);
  }
  await stopServer(server);throw new Error(`Test server did not become ready: ${log}`);
}

// Runs before the app: did the Get-ready view ever appear on this page, and
// when did a pinch and the clip's 'playing' happen.
function instrument(){
  window.__sawGetReady=false;
  new MutationObserver(()=>{if(document.querySelector('.get-ready'))window.__sawGetReady=true;}).observe(document,{childList:true,subtree:true});
  document.addEventListener('keydown',event=>{if(event.key==='Enter')window.__pinchAt=performance.now();},true);
  document.addEventListener('playing',event=>{if(event.target.closest?.('[data-step-video-host]'))window.__playingAt=performance.now();},true);
  // Quota: window.__quotaAfter puts succeed, then QuotaExceededError.
  if(typeof Cache!=='undefined'){
    const put=Cache.prototype.put;
    window.__puts=0;
    Cache.prototype.put=function(...args){
      const limit=Number(localStorage.getItem('test.quotaAfter'));
      if(Number.isFinite(limit)&&localStorage.getItem('test.quotaAfter')!==null&&window.__puts>=limit)return Promise.reject(new DOMException('Quota exceeded','QuotaExceededError'));
      window.__puts+=1;return put.apply(this,args);
    };
  }
}

(async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-get-ready-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||temporary;fs.mkdirSync(outputDir,{recursive:true});
  let main,browser,mediaServer,failurePage=null;const passed=[],timings={};
  try{
    // ---- fixtures: three different H.264+AAC clips, 8 s each ----
    const clips={};
    for(const [name,pattern] of [['a','testsrc2'],['b','smptebars'],['c','rgbtestsrc']]){
      const file=path.join(temporary,`${name}.mp4`);
      const made=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i',`${pattern}=size=640x360:rate=24`,'-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','8',
        '-vf','noise=alls=30:allf=t+u','-c:v','libx264','-preset','veryfast','-b:v','1300k','-maxrate','1300k','-bufsize','2600k','-pix_fmt','yuv420p','-c:a','aac','-b:a','64k','-movflags','+faststart','-y',file],{encoding:'utf8',timeout:60000});
      assert.equal(made.status,0,`ffmpeg could not create clip ${name}: ${made.error||made.stderr}`);
      clips[name]=fs.readFileSync(file);
    }
    const posterPng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
    const totalBytes=Object.values(clips).reduce((sum,clip)=>sum+clip.length,0);
    timings.fixtureBytes=Object.fromEntries(Object.entries(clips).map(([name,clip])=>[name,clip.length]));

    // ---- the CloudFront stand-in: HTTPS, CORS, ranges, every request logged ----
    const keyFile=path.join(temporary,'key.pem'),certFile=path.join(temporary,'cert.pem');
    const certificate=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyFile,'-out',certFile,'-days','1','-subj',`/CN=${MEDIA_HOST}`],{encoding:'utf8',timeout:30000});
    assert.equal(certificate.status,0,`openssl could not create the test certificate: ${certificate.error||certificate.stderr}`);
    const served=[];
    mediaServer=https.createServer({key:fs.readFileSync(keyFile),cert:fs.readFileSync(certFile)},(req,res)=>{
      const name=/^\/video\/([abc])\.mp4$/.exec(new URL(req.url,`https://${MEDIA_HOST}`).pathname)?.[1];
      served.push({path:req.url,range:req.headers.range||null,at:Date.now()});
      const cors={'access-control-allow-origin':'*','access-control-allow-methods':'GET, HEAD'};
      if(req.method==='OPTIONS'){res.writeHead(204,cors);return res.end();}
      if(!name){res.writeHead(404,cors);return res.end();}
      const body=clips[name];
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
      const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(Number(range[2]),body.length-1):body.length-1;
      const headers={...cors,'content-type':'video/mp4','accept-ranges':'bytes','cache-control':'no-store','etag':`"${name}"`,'content-length':String(end-start+1)};
      if(range)res.writeHead(206,{...headers,'content-range':`bytes ${start}-${end}/${body.length}`});else res.writeHead(200,headers);
      res.end(body.subarray(start,end+1));
    });
    mediaServer.listen(0,'127.0.0.1');await once(mediaServer,'listening');
    const servedClips=()=>served.filter(entry=>entry.path.startsWith('/video/'));

    main=await startServer(temporary);const base=main.base;
    browser=await chromium.launch({channel:'chrome',headless:true,args:[`--host-resolver-rules=MAP ${MEDIA_HOST} 127.0.0.1:${mediaServer.address().port}`,'--ignore-certificate-errors','--autoplay-policy=no-user-gesture-required','--enable-spatial-navigation']});

    // ---- a recipe: a clip split over two steps (one download), segments, a step with no clip ----
    const request=(await browser.newContext()).request;
    const clipUrl=name=>`https://${MEDIA_HOST}/video/${name}.mp4`;
    const poster=name=>`https://images.example.com/${name}-poster.png`;
    const video=(name,startSeconds=0,endSeconds=null)=>({url:clipUrl(name),posterUrl:poster(name),sourceUrl:'https://example.com/original-qa-clip',credit:'Locally generated QA clip',caption:`Demonstration ${name}`,startSeconds,endSeconds});
    const definitions=[
      {label:'Wash',video:video('a',0,3)},
      {label:'Chop',video:video('a',3,6)},
      {label:'Mix',video:video('b')},
      {label:'Rest',video:null},
      {label:'Serve',video:video('c',2,5)},
    ];
    const text=`Ingredients:\n1 test broccoli\n2 test peas\n\nSteps:\n${definitions.map((_,i)=>`Do test step ${i+1}.`).join('\n')}`;
    const imported=await request.post(base+'/api/import-text',{data:{title:'Get ready test',text}});assert.equal(imported.status(),200,await imported.text());
    const recipe=await imported.json();recipe.flowVersion=1;
    recipe.steps.forEach((step,index)=>Object.assign(step,{timerLabel:definitions[index].label,timerSeconds:null,video:definitions[index].video}));
    const savedRecipe=await request.put(base+'/api/recipes/'+encodeURIComponent(recipe.id),{data:recipe});assert.equal(savedRecipe.status(),200,await savedRecipe.text());
    const getSession=async()=>(await request.get(base+'/api/session')).json();

    // ---- contexts ----
    const contexts=[];
    const newGlassesContext=async()=>{
      const context=await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce'});
      contexts.push(context);context.setDefaultTimeout(20000);
      await context.addInitScript(instrument);
      const log=[];
      const entries=new Map();
      context.on('request',req=>{const url=new URL(req.url());if(url.origin!==base){const entry={host:url.hostname,path:url.pathname,type:req.resourceType(),at:Date.now(),end:null};entries.set(req,entry);log.push(entry);}});
      for(const event of ['requestfinished','requestfailed'])context.on(event,req=>{const entry=entries.get(req);if(entry&&entry.end===null)entry.end=Date.now();});
      // Posters and any other clip host: local fixtures with CORS.
      await context.route(url=>url.origin!==base&&url.hostname!==MEDIA_HOST,async route=>{
        const url=new URL(route.request().url());
        if(url.hostname==='images.example.com')return route.fulfill({status:200,contentType:'image/png',headers:{'access-control-allow-origin':'*'},body:posterPng});
        if(url.hostname.endsWith('cloudfront.net'))return route.fulfill({status:200,contentType:'video/mp4',headers:{'access-control-allow-origin':'*','accept-ranges':'bytes'},body:clips.a});
        return route.abort();
      });
      const errors=[];context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
      return {context,log,errors};
    };
    const throttle=async page=>{
      const cdp=await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:40,downloadThroughput:RATE,uploadThroughput:RATE});
      return cdp;
    };
    const practiceUrl=(extra='')=>`${base}/glasses?demo=1&speed=1&recipe=${encodeURIComponent(recipe.id)}${extra}`;
    const shot=(page,name)=>page.screenshot({path:path.join(outputDir,`get-ready-${name}.png`)});
    const focusedAction=page=>page.evaluate(()=>document.activeElement?.dataset?.action||document.activeElement?.className||null);
    const currentIndex=page=>page.evaluate(()=>document.querySelector('[data-checklist-state="current"]')?.dataset.checklistIndex??null);
    const advance=async page=>{
      const before=await currentIndex(page);
      for(let attempt=0;attempt<3&&await currentIndex(page)===before;attempt++){
        await page.locator('#main [data-checklist-state="current"] .guided-actions .primary').focus();
        await page.keyboard.press('Enter');await sleep(250);
      }
      assert.notEqual(await currentIndex(page),before,'The step advanced');
    };
    const player=page=>page.evaluate(()=>{const v=document.querySelector('[data-step-video-host] video');return v&&{src:v.getAttribute('src'),source:v.dataset.clipSource||null,currentTime:v.currentTime,paused:v.paused,readyState:v.readyState,poster:v.getAttribute('poster'),status:document.querySelector('[data-step-video-host] .video-status')?.textContent};});
    const cacheEntries=page=>page.evaluate(async()=>(await caches.has('mise-media-v1'))?(await (await caches.open('mise-media-v1')).keys()).map(r=>r.url).sort():[]);
    const waitCached=async(page,count,timeout)=>{
      const until=Date.now()+timeout;
      while((await cacheEntries(page)).length!==count){if(Date.now()>until)throw new Error(`The media cache never held ${count} clips: ${JSON.stringify(await cacheEntries(page))}`);await sleep(250);}
    };

    // ---------- (1) practice, throttled: the view, its progress, auto-continue ----------
    let G=await newGlassesContext();
    let page=await G.context.newPage();failurePage=page;
    await throttle(page);
    const historyBefore={};
    const openedAt=Date.now();
    await page.goto(practiceUrl('&debug=input'));
    await page.locator('#main .get-ready').waitFor();
    historyBefore.length=await page.evaluate(()=>history.length);
    {
      assert.equal(await page.locator('#get-ready-heading').textContent(),'Getting your videos ready');
      assert.equal(await page.locator('.get-ready-title').textContent(),'Get Ready Test');
      assert.match(await page.locator('[data-get-ready-count]').textContent(),/^0 of 3 videos/);
      assert.equal(await page.locator('.get-ready-line').textContent(),'Set out your ingredients while this finishes.');
      // One short line says why the cook is waiting.
      assert.equal(await page.locator('[data-get-ready-why]').textContent(),'Downloading the videos once so they play instantly while you cook');
      assert.equal(await page.locator('[data-get-ready-why]').isVisible(),true);
      // With focus on "Start cooking now" a stray pinch would skip Get ready
      // and the clips would stream over the slow link. Focus starts on the
      // heading: a pinch does nothing.
      assert.equal(await page.evaluate(()=>document.activeElement?.id),'get-ready-heading','Focus starts on the heading while downloading');
      assert.equal(await page.locator('[data-action="get-ready-start"]').textContent(),'Start cooking now');
      assert.equal(await page.locator('[data-step-video-host] video').count(),0,'No player (and no network clip) under the view');
      assert.equal(await page.locator('#choose-recipe').isVisible(),false,'Recipes is not a focus stop while waiting');
      const layout=await page.evaluate(()=>{const r=document.querySelector('.get-ready').getBoundingClientRect();const buttons=[...document.querySelectorAll('.get-ready .button')].map(b=>b.getBoundingClientRect());
        return {bottom:r.bottom,right:r.right,scrollH:document.documentElement.scrollHeight,scrollW:document.documentElement.scrollWidth,buttons:buttons.map(b=>({top:b.top,bottom:b.bottom,left:b.left,right:b.right,height:b.height}))};});
      assert.ok(layout.scrollH<=600&&layout.scrollW<=600,`No page scroll at 600x600: ${JSON.stringify(layout)}`);
      assert.ok(layout.buttons.every(b=>b.bottom<=600&&b.right<=600&&b.left>=0&&b.height>=48),`Both buttons fit and are pinch-sized: ${JSON.stringify(layout.buttons)}`);
      await shot(page,'1-loading');
      passed.push('practice (600x600, ~2 Mbps): a fresh cook opens on "Getting your videos ready" with the recipe title, "0 of 3 videos", the ingredients line and focus on the heading (Start cooking now one swipe down); no player, no page scroll');
    }
    // Back (Escape on a keyboard) does nothing harmful: no history entry, still waiting.
    {
      await page.keyboard.press('Escape');await sleep(100);
      assert.equal(await page.locator('#main .get-ready').count(),1);
      assert.equal(await page.evaluate(()=>history.length),historyBefore.length,'The view takes no history entry');
      passed.push('Back/Escape on the view changes nothing and the view takes no history entry, so the glasses\' Back keeps its usual meaning');
    }
    // Progress with megabytes, then an estimate once the speed is known.
    {
      await page.waitForFunction(()=>/·\s[\d.]+ \/ ~?[\d.]+ MB/.test(document.querySelector('[data-get-ready-count]')?.textContent||''));
      await page.waitForFunction(()=>/left$/.test(document.querySelector('[data-get-ready-eta]')?.textContent||''),null,{timeout:20000});
      timings.firstEta={text:await page.locator('[data-get-ready-eta]').textContent(),count:await page.locator('[data-get-ready-count]').textContent(),atMs:Date.now()-openedAt};
      await page.waitForFunction(()=>/^1 of 3 videos/.test(document.querySelector('[data-get-ready-count]')?.textContent||''),null,{timeout:30000});
      timings.oneOfThree=await page.locator('[data-get-ready-count]').textContent();
      const bar=Number(await page.locator('[data-get-ready-bar]').getAttribute('aria-valuenow'));
      assert.ok(bar>0&&bar<100,`The bar shows partial progress: ${bar}`);
      await shot(page,'2-progress');
      passed.push(`progress shows videos and megabytes ("${timings.oneOfThree}") and, once the speed is known, the time left ("${timings.firstEta.text}")`);
    }
    // Done: "All videos ready" with "Start cooking" focused; it waits for the
    // pinch (an automatic continue could turn a pinch aimed at Start cooking
    // into step 1 recorded unseen). One pinch: the first step.
    {
      await page.locator('.get-ready[data-get-ready-phase="ready"]').waitFor({timeout:40000});
      const readyAt=Date.now();timings.downloadMs=readyAt-openedAt;
      assert.equal(await page.locator('#get-ready-heading').textContent(),'All videos ready');
      await page.waitForFunction(()=>document.activeElement?.dataset?.action==='get-ready-start');
      assert.equal((await page.locator('#main [data-action="get-ready-start"]').textContent()).trim(),'Start cooking');
      await shot(page,'3-ready');
      await sleep(2500);
      assert.equal(await page.locator('#main .get-ready').count(),1,'It does not continue by itself');
      timings.confirmationMs=Date.now()-readyAt;
      await page.keyboard.press('Enter');// the pinch on Start cooking
      await page.locator('#main .get-ready').waitFor({state:'detached',timeout:5000});
      await page.waitForFunction(()=>document.activeElement?.matches?.('#main .guided-actions .primary'));
      assert.equal(await currentIndex(page),'0');
      const cookNow=(await getSession()).recipes[recipe.id]?.cook;
      assert.ok(!cookNow||cookNow.steps.every(step=>step.startedAt===null),'The pinch on Start cooking records no step');
      const fetched=G.log.filter(entry=>entry.host===MEDIA_HOST&&entry.type==='fetch').map(entry=>entry.path);
      assert.deepEqual([...fetched].sort(),['/video/a.mp4','/video/b.mp4','/video/c.mp4'],`Each clip was downloaded once (the split clip too): ${JSON.stringify(fetched)}`);
      assert.deepEqual(fetched,['/video/a.mp4','/video/b.mp4','/video/c.mp4'],'One at a time, in plan order');
      assert.equal(G.log.filter(entry=>entry.host===MEDIA_HOST&&entry.type==='media').length,0,'Nothing streamed while getting ready');
      const expectedMs=totalBytes/RATE*1000;
      assert.ok(timings.downloadMs>=expectedMs*0.8,`The throttle held: ${timings.downloadMs} ms for ${totalBytes} B (expected at least ${Math.round(expectedMs*0.8)} ms)`);
      assert.deepEqual(await cacheEntries(page),[clipUrl('a'),clipUrl('b'),clipUrl('c')]);
      await shot(page,'4-first-step');
      passed.push(`download complete (${(totalBytes/1048576).toFixed(1)} MB in ${(timings.downloadMs/1000).toFixed(1)} s at ~2 Mbps): "All videos ready" with "Start cooking" focused, still there after ${timings.confirmationMs} ms; one pinch opens the first step with focus on its main button and records nothing; each clip fetched once, in order, nothing streamed`);
    }
    // Every step plays from the local copy: no network, instant, right segments.
    {
      const mark=servedClips().length,logMark=G.log.length;
      const results=[],debugLines=[];
      for(const expected of [{index:0,start:0,end:3},{index:1,start:3,end:6},{index:2,start:0,end:null},{index:3,clip:false},{index:4,start:2,end:5}]){
        assert.equal(await currentIndex(page),String(expected.index));
        if(expected.clip===false){
          assert.equal(await page.locator('[data-step-video-host] video').count(),0,'A step with no clip has no player');
          await advance(page);continue;
        }
        const renderedAt=Date.now();
        await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.dataset.clipSource==='cache');
        await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.readyState>=3);
        const readyMs=Date.now()-renderedAt;
        // The debug panel keeps the last five events: read it as the clip arrives.
        debugLines.push(await page.locator('.input-debug').textContent());
        const before=await player(page);
        assert.match(before.src,/^blob:/,'The player uses the downloaded copy');
        assert.equal(before.poster,null,'No poster is fetched for a clip played from its copy');
        assert.equal(before.paused,true,'Nothing autoplays');
        await page.evaluate(()=>{window.__playingAt=null;});
        await page.locator('[data-step-video-host] .step-video-surface').focus();
        await page.keyboard.press('Enter');
        await page.waitForFunction(()=>window.__playingAt!==null);
        const latency=await page.evaluate(()=>window.__playingAt-window.__pinchAt);
        const playing=await player(page);
        assert.ok(latency<=300,`Playing within 300 ms of the pinch: ${latency.toFixed(0)} ms`);
        assert.ok(playing.currentTime>=expected.start-0.05,`Starts at the step's segment (${expected.start} s): ${playing.currentTime}`);
        if(expected.end!==null){
          await page.waitForFunction(()=>/Clip finished/.test(document.querySelector('[data-step-video-host] .video-status')?.textContent||''),null,{timeout:(expected.end-expected.start+3)*1000});
          const ended=await player(page);
          assert.ok(Math.abs(ended.currentTime-expected.end)<0.35,`Ends at the segment end (${expected.end} s): ${ended.currentTime}`);
        }else{
          await sleep(600);
          const later=await player(page);
          assert.ok(later.currentTime>playing.currentTime,'The clip advances');
          await page.keyboard.press('Enter');// pause
        }
        results.push({step:expected.index,pinchToPlayingMs:Math.round(latency),stepToReadyMs:readyMs});
        await advance(page);
      }
      timings.cachedPlayback=results;
      await sleep(300);
      assert.equal(servedClips().length,mark,`No clip request reached the media server after Get ready: ${JSON.stringify(servedClips().slice(mark))}`);
      const after=G.log.slice(logMark).filter(entry=>entry.host.endsWith('cloudfront.net')||entry.host==='images.example.com');
      assert.deepEqual(after,[],`No clip or poster request at all while cooking: ${JSON.stringify(after)}`);
      assert.ok(debugLines.every(text=>/clip from cache/.test(text)),`?debug=input logs each clip played from the cache: ${JSON.stringify(debugLines)}`);
      assert.ok(debugLines.every(text=>!/clip from network/.test(text)));
      assert.deepEqual(G.errors,[]);
      passed.push(`after Get ready every step's clip plays from its local copy with ZERO clip or poster requests (media-server log and browser log): pinch→playing ${results.map(r=>r.pinchToPlayingMs+' ms').join(', ')}; segments 0–3, 3–6 (same clip, one download), whole clip, 2–5 correct; ?debug=input says "clip from cache"`);
    }

    // ---------- (2) reload: already cached, so no view at all ----------
    {
      const mark=servedClips().length;
      const started=Date.now();
      await page.reload();
      await page.waitForFunction(()=>document.activeElement?.matches?.('#main .guided-actions .primary'));
      timings.reloadToFirstStepMs=Date.now()-started;
      assert.equal(await page.evaluate(()=>window.__sawGetReady),false,'The Get-ready view never appeared');
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.dataset.clipSource==='cache');
      await sleep(500);
      assert.equal(servedClips().length,mark,'Nothing downloaded again');
      passed.push(`reload with everything cached: straight to the first step (${timings.reloadToFirstStepMs} ms, throttled), no view, nothing re-downloaded, clip from cache`);
    }

    // ---------- (3) cache cleared: the view returns; Start cooking now ----------
    {
      await page.evaluate(()=>caches.delete('mise-media-v1'));
      await page.reload();
      await page.locator('#main .get-ready').waitFor();
      await page.waitForFunction(()=>document.activeElement?.id==='get-ready-heading');
      await page.keyboard.press('Enter');await sleep(300);// a stray pinch
      assert.equal(await page.locator('#main .get-ready').count(),1,'A pinch on the heading does not skip Get ready');
      await page.keyboard.press('ArrowDown');// one deliberate swipe
      assert.equal(await focusedAction(page),'get-ready-start','One swipe down reaches Start cooking now');
      const startedAt=Date.now();
      await page.keyboard.press('Enter');// the pinch
      await page.locator('#main .get-ready').waitFor({state:'detached'});
      await page.waitForFunction(()=>document.activeElement?.matches?.('#main .guided-actions .primary'));
      timings.startNowMs=Date.now()-startedAt;
      // Clips not yet downloaded stream as before.
      await page.waitForFunction(()=>['network','cache'].includes(document.querySelector('[data-step-video-host] video')?.dataset.clipSource));
      assert.equal((await player(page)).source,'network','The first clip was not downloaded yet, so it streams');
      // When the step's segment (0–3 s) is buffered, the clip on screen has what it needs.
      await page.waitForFunction(()=>{const v=document.querySelector('[data-step-video-host] video');try{return !!v&&v.buffered.length>0&&v.buffered.start(0)<=0.25&&v.buffered.end(0)>=2.75;}catch{return false;}},null,{polling:100,timeout:30000});
      const segmentBufferedAt=Date.now();
      // The download carries on in the background, never alongside the clip
      // streaming on screen: it waits until that clip is
      // buffered, and fetches that clip last.
      await waitCached(page,3,60000);
      const media=G.log.filter(entry=>entry.host===MEDIA_HOST&&entry.type==='media'&&entry.at>=startedAt);
      const fetches=G.log.filter(entry=>entry.host===MEDIA_HOST&&entry.type==='fetch'&&(entry.end===null||entry.end>=startedAt));
      assert.ok(media.length>0,'The first clip streamed');
      // From the clip's first request until its segment is buffered, no
      // background download is in flight (750 ms for the in-flight one to stop).
      const streamAt=Math.min(...media.map(m=>m.at));
      const overlapMs=Math.max(0,...fetches.map(f=>Math.min(segmentBufferedAt,f.end??Date.now())-Math.max(streamAt,f.at)));
      timings.startNowOverlapMs=overlapMs;timings.startNowSegmentBufferedMs=segmentBufferedAt-streamAt;
      assert.ok(overlapMs<=750,`The background download yielded the link to the streaming clip until its segment was buffered (overlap ${overlapMs} ms): ${JSON.stringify({segmentBufferedAt,media,fetches})}`);
      const completedFetches=fetches.filter(entry=>entry.end!==null&&entry.at>=Math.max(...media.map(m=>m.at)));
      assert.equal(completedFetches.at(-1)?.path,'/video/a.mp4',`The clip on screen was downloaded last: ${JSON.stringify(fetches.map(f=>f.path))}`);
      assert.equal(await page.locator('#main .get-ready').count(),0,'Finishing in the background never brings the view back or jumps the cook');
      assert.equal(await currentIndex(page),'0');
      await shot(page,'5-start-now');
      passed.push(`cache cleared → the view returns with focus on its heading (a stray pinch does nothing); one swipe down and "Start cooking now" (one pinch) goes to the first step in ${timings.startNowMs} ms, that clip streams with the link to itself (background overlap ${timings.startNowOverlapMs} ms), and the download finishes in the background, that clip last, without interrupting`);
    }
    await page.close();

    // ---------- (4) quota: stop, keep what is cached, say so ----------
    {
      G=await newGlassesContext();
      await G.context.addInitScript(()=>{try{localStorage.setItem('test.quotaAfter','1');}catch{}});
      page=await G.context.newPage();failurePage=page;
      await page.goto(practiceUrl());
      await page.locator('.get-ready[data-get-ready-phase="quota"]').waitFor({timeout:20000});
      assert.equal(await page.locator('#get-ready-heading').textContent(),'No room for more videos');
      assert.match(await page.locator('[data-get-ready-line]').textContent(),/^1 of 3 are saved/);
      assert.equal(await page.locator('[data-get-ready-why]').isVisible(),false,'The why line is only for the download itself');
      assert.equal(await page.locator('[data-action="get-ready-start"]').textContent(),'Start cooking');
      await page.waitForFunction(()=>document.activeElement?.dataset?.action==='get-ready-start');
      const fetched=G.log.filter(entry=>entry.host===MEDIA_HOST&&entry.type==='fetch').map(entry=>entry.path);
      assert.deepEqual(fetched,['/video/a.mp4','/video/b.mp4'],'Nothing after the quota error is fetched');
      assert.deepEqual(await cacheEntries(page),[clipUrl('a')],'What was cached is kept');
      await shot(page,'6-quota');
      await page.keyboard.press('Enter');
      await page.waitForFunction(()=>document.activeElement?.matches?.('#main .guided-actions .primary'));
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.dataset.clipSource==='cache');
      await advance(page);await advance(page);
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.dataset.clipSource==='network');
      assert.deepEqual(G.errors,[]);
      passed.push('quota error: the view says "No room for more videos · 1 of 3 are saved", stops fetching, keeps the saved clip, and "Start cooking" (focused) cooks with that clip from cache and the rest streaming');
      await G.context.close();
    }

    // ---------- (5) the kitchen route: Begin on the glasses, then a cook already under way ----------
    {
      G=await newGlassesContext();
      page=await G.context.newPage();failurePage=page;
      const puts=[];page.on('request',req=>{if(req.method()==='PUT'&&new URL(req.url()).pathname==='/api/session')puts.push(req.url());});
      await page.goto(`${base}/glasses?recipe=${encodeURIComponent(recipe.id)}`);
      await page.locator('#main [data-action="guided-begin"]').waitFor();
      await sleep(500);
      const putsBeforeBegin=puts.length;// opening a ?recipe= link selects it (one save)
      await page.locator('#main [data-action="guided-begin"]').click();
      await page.locator('#main .get-ready').waitFor();
      await page.locator('.get-ready[data-get-ready-phase="ready"]').waitFor({timeout:20000});
      await page.waitForFunction(()=>document.activeElement?.dataset?.action==='get-ready-start');
      await page.keyboard.press('Enter');
      await page.locator('#main .get-ready').waitFor({state:'detached',timeout:20000});
      await page.waitForFunction(()=>document.activeElement?.matches?.('#main .guided-actions .primary'));
      assert.equal(puts.length-putsBeforeBegin,1,'Only Begin saved; Get ready writes nothing to the kitchen');
      const session=await getSession();
      assert.ok(session.recipes[recipe.id].cook.steps.every(step=>step.startedAt===null),'Getting ready started no step');
      // Complete the two steps that use clip a (now on step 3, clip b), clear
      // the cache, reload: the cook is under way, so no view, and the clips
      // download quietly, the ones still ahead first.
      await advance(page);await advance(page);
      assert.equal(await currentIndex(page),'2');
      await page.evaluate(()=>caches.delete('mise-media-v1'));
      const mark=G.log.length;
      await page.reload();
      await page.waitForFunction(()=>document.querySelector('[data-checklist-state="current"]'));
      await waitCached(page,3,20000);
      assert.equal(await page.evaluate(()=>window.__sawGetReady),false,'A cook under way is never blocked');
      const background=G.log.slice(mark).filter(entry=>entry.host===MEDIA_HOST&&entry.type==='fetch').map(entry=>entry.path);
      assert.deepEqual(background,['/video/c.mp4','/video/a.mp4','/video/b.mp4'],`Its clips downloaded in the background, once each: the clip ahead (c) first, the completed steps' clip (a) next, the clip streaming on screen (b) last: ${JSON.stringify(G.log.slice(mark))}`);
      assert.deepEqual(G.errors,[]);
      passed.push('kitchen route: Begin on the glasses shows the view and continues by itself, writing nothing to the session; a cook already under way (two steps done) is never blocked and its clips download quietly, once each: the clip still ahead first, completed steps\' clip next, the clip on screen last');
      await G.context.close();
    }

    // ---------- (5b) phone-led glasses: a cook started on the phone arrives ----------
    {
      const {createCook}=await import(require('node:url').pathToFileURL(path.join(appRoot,'web/guided.js')).href);
      G=await newGlassesContext();
      // Idle glasses now download every recipe in the background
      // (download-all.js; tests/download-all-ui.cjs), which would cache this
      // recipe before the phone starts it and skip the view this check is
      // about. It is turned off on this device to keep the cache cold.
      await G.context.addInitScript(()=>{try{localStorage.setItem('mise.downloadAll','off');}catch{}});
      page=await G.context.newPage();failurePage=page;
      const idle=await getSession();idle.activeRecipeId=null;
      assert.equal((await request.put(base+'/api/session',{data:idle})).status(),200);
      await page.goto(`${base}/glasses`);
      await page.locator('#glasses-idle-heading').waitFor();
      // What the phone's Start on glasses writes: a fresh cook, made active.
      const library=await (await request.get(base+'/api/recipes/'+encodeURIComponent(recipe.id))).json();
      const session=await getSession();
      session.activeRecipeId=recipe.id;
      session.recipes[recipe.id]={...(session.recipes[recipe.id]||{}),stepIndex:0,completed:[],checkedIngredients:[],cook:createCook(library,Date.now())};
      const started=Date.now();
      assert.equal((await request.put(base+'/api/session',{data:session})).status(),200);
      await page.locator('#main .get-ready').waitFor({timeout:10000});
      timings.phoneStartToViewMs=Date.now()-started;
      await page.waitForFunction(()=>document.activeElement?.id==='get-ready-heading'||document.querySelector('.get-ready')?.dataset.getReadyPhase==='ready');
      await page.locator('.get-ready[data-get-ready-phase="ready"]').waitFor({timeout:20000});
      await page.waitForFunction(()=>document.activeElement?.dataset?.action==='get-ready-start');
      await page.keyboard.press('Enter');
      await page.locator('#main .get-ready').waitFor({state:'detached',timeout:20000});
      await page.waitForFunction(()=>document.activeElement?.matches?.('#main .guided-actions .primary'));
      assert.deepEqual(G.errors,[]);
      passed.push(`phone-led glasses: a cook started on the phone shows the view (${timings.phoneStartToViewMs} ms after the save) with focus on its heading; once ready, one pinch continues to its first step`);
      await G.context.close();
    }

    // ---------- (6) the tour and the dashboard are unchanged ----------
    {
      G=await newGlassesContext();
      // The bundled recipes have no clips: serve the tour's recipe with synthetic ones.
      await G.context.route(`${base}/api/recipes/${TOUR}`,async route=>{const response=await route.fetch(),tour=await response.json();tour.steps.forEach(step=>{step.video=video('a');});await route.fulfill({response,json:tour});});
      page=await G.context.newPage();failurePage=page;
      await page.goto(`${base}/glasses?preview=1&demo=1&tour=1&speed=1&recipe=${TOUR}`);
      await page.locator('#main [data-step-video-host]').waitFor();
      await sleep(1500);
      assert.equal(await page.evaluate(()=>window.__sawGetReady),false,'The tour never shows Get ready');
      assert.equal(G.log.filter(entry=>entry.type==='fetch'&&entry.host.endsWith('cloudfront.net')).length,0,'The tour downloads nothing');
      assert.equal(await page.evaluate(async()=>(await caches.keys()).length),0,'The tour creates no media cache');
      const dashboard=await (await browser.newContext({viewport:{width:1280,height:900}})).newPage();
      contexts.push(dashboard.context());
      const dashLog=[];dashboard.context().on('request',req=>{const url=new URL(req.url());if(url.origin!==base)dashLog.push({host:url.hostname,type:req.resourceType()});});
      await dashboard.context().route(url=>url.origin!==base,route=>route.abort());
      await dashboard.goto(base+'/');
      await dashboard.locator('#main h1, #main h2').first().waitFor();
      await sleep(800);
      assert.equal(await dashboard.locator('.get-ready').count(),0);
      assert.equal(dashLog.filter(entry=>entry.type==='fetch').length,0,'The dashboard downloads nothing');
      passed.push('the automated tour and the dashboard never show Get ready and download nothing');
      await G.context.close();
    }

    console.log(passed.map(line=>`✓ ${line}`).join('\n'));
    console.log(JSON.stringify({timings,servedClipRequests:servedClips().length,screenshots:fs.readdirSync(outputDir).filter(name=>name.startsWith('get-ready-'))},null,2));
    console.log(`\n${passed.length} get-ready checks passed.`);
  }catch(error){
    if(failurePage&&!failurePage.isClosed())await failurePage.screenshot({path:path.join(outputDir,'get-ready-failure.png')}).catch(()=>{});
    console.error(error);process.exitCode=1;
  }finally{
    await browser?.close().catch(()=>{});
    mediaServer?.close();
    await stopServer(main?.server);
    fs.rmSync(temporary,{recursive:true,force:true});
  }
})();
