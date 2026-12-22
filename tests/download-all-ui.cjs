// Download everything: idle phone-led glasses download every offered recipe's
// clips in the background, so a recipe started later from the phone skips Get
// ready and plays at once.
//
// Isolation: a disposable SQLite database on a random port. Four test recipes
// use locally generated H.264+AAC MP4s (about 1 MB each) served by a local
// HTTPS server that d1test.cloudfront.net resolves to (--host-resolver-rules),
// with `access-control-allow-origin: *`, so its request log proves what
// crossed the network. The glasses' library read (/api/recipes) is narrowed to
// those four recipes; every other remote request is blocked (posters are local
// fixtures). The glasses are 600x600 and throttled with CDP. Screenshots go
// only to $MISE_TEST_OUTPUT (or the OS temp directory).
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
  for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_|K_SERVICE)/.test(key))delete env[key];
  Object.assign(env,{MISE_DB_PATH:path.join(temporary,'download-all.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
  const server=spawn(path.join(appRoot,'.venv/bin/python'),['server.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
  let log='';for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{log=(log+chunk.toString()).slice(-12000);});
  for(let attempt=0;attempt<150;attempt++){
    if(server.exitCode!==null)throw new Error(`Test server exited: ${log}`);
    try{if((await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok)return {server,base};}catch{}
    await sleep(100);
  }
  await stopServer(server);throw new Error(`Test server did not become ready: ${log}`);
}

// Runs before the app: whether Get ready ever appeared, pinch → playing, and
// the storage persist answer.
function instrument(){
  window.__sawGetReady=false;
  new MutationObserver(()=>{if(document.querySelector('.get-ready'))window.__sawGetReady=true;}).observe(document,{childList:true,subtree:true});
  document.addEventListener('keydown',event=>{if(event.key==='Enter')window.__pinchAt=performance.now();},true);
  document.addEventListener('playing',event=>{if(event.target.closest?.('[data-step-video-host]'))window.__playingAt=performance.now();},true);
  document.addEventListener('mise:storage',event=>{window.__storage=event.detail;});
}

(async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-download-all-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||temporary;fs.mkdirSync(outputDir,{recursive:true});
  let main,browser,mediaServer,failurePage=null;const passed=[],observed={};
  try{
    // ---- fixtures: seven different clips, about 1 MB each ----
    const clips={};
    for(const [name,pattern] of [['a','testsrc2'],['b','smptebars'],['c','rgbtestsrc'],['d','testsrc'],['e','pal75bars'],['f','yuvtestsrc'],['g','smptehdbars']]){
      const file=path.join(temporary,`${name}.mp4`);
      const made=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i',`${pattern}=size=640x360:rate=24`,'-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','6',
        '-vf','noise=alls=30:allf=t+u','-c:v','libx264','-preset','veryfast','-b:v','1200k','-maxrate','1200k','-bufsize','2400k','-pix_fmt','yuv420p','-c:a','aac','-b:a','64k','-movflags','+faststart','-y',file],{encoding:'utf8',timeout:60000});
      assert.equal(made.status,0,`ffmpeg could not create clip ${name}: ${made.error||made.stderr}`);
      clips[name]=fs.readFileSync(file);
    }
    observed.fixtureBytes=Object.fromEntries(Object.entries(clips).map(([name,clip])=>[name,clip.length]));
    const posterPng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');

    // ---- the CloudFront stand-in: HTTPS, CORS, every request logged with its end ----
    const keyFile=path.join(temporary,'key.pem'),certFile=path.join(temporary,'cert.pem');
    const certificate=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyFile,'-out',certFile,'-days','1','-subj',`/CN=${MEDIA_HOST}`],{encoding:'utf8',timeout:30000});
    assert.equal(certificate.status,0,`openssl could not create the test certificate: ${certificate.error||certificate.stderr}`);
    const served=[];
    mediaServer=https.createServer({key:fs.readFileSync(keyFile),cert:fs.readFileSync(certFile)},(req,res)=>{
      const name=/^\/video\/([a-g])\.mp4$/.exec(new URL(req.url,`https://${MEDIA_HOST}`).pathname)?.[1];
      const entry={path:req.url,method:req.method,range:req.headers.range||null,at:Date.now(),end:null,complete:false};served.push(entry);
      const cors={'access-control-allow-origin':'*','access-control-allow-methods':'GET, HEAD'};
      if(req.method==='OPTIONS'){res.writeHead(204,cors);return res.end();}
      if(!name){res.writeHead(404,cors);return res.end();}
      const body=clips[name];
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
      const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(Number(range[2]),body.length-1):body.length-1;
      const headers={...cors,'content-type':'video/mp4','accept-ranges':'bytes','cache-control':'public, max-age=31536000','etag':`"${name}"`,'content-length':String(end-start+1)};
      if(range)res.writeHead(206,{...headers,'content-range':`bytes ${start}-${end}/${body.length}`});else res.writeHead(200,headers);
      res.on('finish',()=>{entry.end=Date.now();entry.complete=true;});
      res.on('close',()=>{entry.end??=Date.now();});
      res.end(body.subarray(start,end+1));
    });
    mediaServer.listen(0,'127.0.0.1');await once(mediaServer,'listening');
    const clipRequests=(since=0)=>served.filter(entry=>entry.path.startsWith('/video/')&&entry.method==='GET'&&entry.at>=since);

    main=await startServer(temporary);const base=main.base;
    browser=await chromium.launch({channel:'chrome',headless:true,args:[`--host-resolver-rules=MAP ${MEDIA_HOST} 127.0.0.1:${mediaServer.address().port}`,'--ignore-certificate-errors','--autoplay-policy=no-user-gesture-required']});
    const api=(await browser.newContext()).request;

    // ---- four recipes: R2 one clip (smallest), the others two each ----
    const clipUrl=name=>`https://${MEDIA_HOST}/video/${name}.mp4`;
    const video=name=>({url:clipUrl(name),posterUrl:`https://images.example.com/${name}-poster.png`,sourceUrl:'https://example.com/original-qa-clip',credit:'Locally generated QA clip',caption:`Demonstration ${name}`,startSeconds:0,endSeconds:null});
    const ids={};
    for(const [key,title,names] of [['R1','Download all one',['a','b']],['R2','Download all two',['c']],['R3','Download all three',['d','e']],['R4','Download all four',['f','g']]]){
      const text=`Ingredients:\n1 test pea\n\nSteps:\n${names.map((_,i)=>`Do test step ${i+1}.`).join('\n')}`;
      const imported=await api.post(base+'/api/import-text',{data:{title,text}});assert.equal(imported.status(),200,await imported.text());
      const recipe=await imported.json();recipe.flowVersion=1;
      recipe.steps.forEach((step,index)=>Object.assign(step,{timerLabel:`Step ${index+1}`,timerSeconds:null,video:video(names[index])}));
      assert.equal((await api.put(base+'/api/recipes/'+encodeURIComponent(recipe.id),{data:recipe})).status(),200);
      ids[key]=recipe.id;
    }
    const testIds=new Set(Object.values(ids));
    const getSession=async()=>(await api.get(base+'/api/session')).json();
    // A kitchen with no cook and the given active recipe (the glasses go idle).
    const resetSession=async activeRecipeId=>{
      const session=await getSession();
      for(const progress of Object.values(session.recipes||{}))delete progress.cook;
      session.activeRecipeId=activeRecipeId;session.timers=[];
      const saved=await api.put(base+'/api/session',{data:session});assert.equal(saved.status(),200,await saved.text());
    };

    // ---- contexts ----
    const contexts=[];
    const newGlasses=async({rate})=>{
      const context=await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce'});
      contexts.push(context);context.setDefaultTimeout(30000);
      await context.addInitScript(instrument);
      const apiLog=[],errors=[],media=[],entries=new Map();
      // The browser's own view of each clip request (the server finishes
      // writing long before a throttled browser has read it).
      context.on('request',req=>{const url=new URL(req.url());if(url.hostname===MEDIA_HOST){const entry={path:url.pathname,type:req.resourceType(),at:Date.now(),end:null,failed:false};entries.set(req,entry);media.push(entry);}});
      context.on('requestfinished',req=>{const entry=entries.get(req);if(entry)entry.end=Date.now();});
      context.on('requestfailed',req=>{const entry=entries.get(req);if(entry){entry.end=Date.now();entry.failed=true;}});
      context.on('request',req=>{const url=new URL(req.url());if(url.origin===base&&url.pathname.startsWith('/api/recipes'))apiLog.push({method:req.method(),path:decodeURIComponent(url.pathname)});});
      // The library read is narrowed to the four test recipes.
      await context.route(url=>url.origin===base&&url.pathname==='/api/recipes',async route=>{
        const response=await route.fetch();const body=await response.json();
        body.recipes=body.recipes.filter(recipe=>testIds.has(recipe.id));
        await route.fulfill({response,json:body});
      });
      await context.route(url=>url.origin!==base&&url.hostname!==MEDIA_HOST,route=>{
        if(new URL(route.request().url()).hostname==='images.example.com')return route.fulfill({status:200,contentType:'image/png',headers:{'access-control-allow-origin':'*'},body:posterPng});
        return route.abort();
      });
      context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
      const page=await context.newPage();failurePage=page;
      const cdp=await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:40,downloadThroughput:rate,uploadThroughput:rate});
      return {context,page,apiLog,errors,media};
    };
    const phoneContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    contexts.push(phoneContext);phoneContext.setDefaultTimeout(15000);
    await phoneContext.route(url=>url.origin!==base,route=>route.abort());
    const phone=await phoneContext.newPage();
    const startOnPhone=async id=>{
      await phone.goto(base+'/');
      const card=phone.locator(`#dashboard-results [data-action="select-recipe"][data-id="${id}"]`);
      await card.first().click();
      await phone.locator('#main [data-action="start-on-glasses"]').click();
      await phone.locator('#toast').filter({hasText:'Starting on your glasses…'}).waitFor();
      return Date.now();
    };
    const line=page=>page.locator('#main [data-download-all]').textContent();
    const shot=(page,name)=>page.screenshot({path:path.join(outputDir,`download-all-${name}.png`)});
    const mainButton='#main .guided-actions .primary';
    const noOverlap=list=>{
      const sorted=[...list].sort((x,y)=>x.at-y.at);
      for(let i=1;i<sorted.length;i++)assert.ok(sorted[i].at>=sorted[i-1].end-50,`One clip at a time: ${JSON.stringify(sorted.map(e=>[e.path,e.at,e.end]))}`);
    };

    // ---------- (1) idle: everything downloads in the background ----------
    await resetSession(null);
    let G=await newGlasses({rate:500000});// about 4 Mbps
    let page=G.page;
    const openedAt=Date.now();
    await page.goto(base+'/glasses?debug=input');
    await page.locator('#glasses-idle-heading').waitFor();
    await page.waitForFunction(()=>/^Getting all recipes ready · \d of 4$/.test(document.querySelector('#main [data-download-all]')?.textContent||''));
    observed.firstLine=await line(page);
    {
      // Text only: the idle screen has no focus stop besides its heading, and fits.
      const layout=await page.evaluate(()=>({
        focusable:[...document.querySelectorAll('#main .glasses-idle a, #main .glasses-idle button, #main .glasses-idle [tabindex]')].map(n=>`${n.tagName}:${n.getAttribute('tabindex')}`),
        scrollH:document.documentElement.scrollHeight,scrollW:document.documentElement.scrollWidth,
        lineBottom:document.querySelector('#main [data-download-all]').getBoundingClientRect().bottom,
      }));
      assert.deepEqual(layout.focusable,['H1:-1'],'Nothing new to focus on the idle screen');
      assert.ok(layout.scrollH<=600&&layout.scrollW<=600&&layout.lineBottom<=600,`Fits 600x600: ${JSON.stringify(layout)}`);
      await shot(page,'1-progress');
    }
    await page.waitForFunction(()=>/· 1 of 4$/.test(document.querySelector('#main [data-download-all]')?.textContent||''),null,{timeout:30000});
    await page.waitForFunction(()=>document.querySelector('#main [data-download-all]')?.textContent==='All recipes ready',null,{timeout:60000});
    observed.allReadyMs=Date.now()-openedAt;
    await shot(page,'2-all-ready');
    {
      const requests=clipRequests(openedAt);
      assert.deepEqual(requests.map(entry=>entry.path),['/video/c.mp4','/video/a.mp4','/video/b.mp4','/video/d.mp4','/video/e.mp4','/video/f.mp4','/video/g.mp4'],'Each clip once, the one-clip recipe first, then list order');
      const fetched=G.media.filter(entry=>entry.type==='fetch');
      assert.equal(fetched.length,7);
      assert.ok(fetched.every(entry=>entry.end!==null&&!entry.failed),'Every download completed');
      noOverlap(fetched);
      assert.deepEqual(G.apiLog,[{method:'GET',path:'/api/recipes'}],'The library is read once, and no single recipe while idle');
      const storage=await page.evaluate(()=>window.__storage);
      assert.match(storage?.persist||'',/^(granted|denied|already|unsupported|failed)$/);
      assert.match(await page.locator('.input-debug').textContent(),/storage persist (granted|denied|already|unsupported|failed) · \d+ of \d+ MB used/);
      observed.persist=storage.persist;
      const cached=await page.evaluate(async()=>(await (await caches.open('mise-media-v1')).keys()).length);
      assert.equal(cached,7);
      passed.push(`idle glasses (600x600, ~4 Mbps): "${observed.firstLine}" → "All recipes ready" in ${(observed.allReadyMs/1000).toFixed(1)} s; 7 clips once each, one at a time, smallest recipe first; /api/recipes read once; persist() ${storage.persist} (logged in ?debug=input); the line is text only and fits`);
    }

    // ---------- (2) Start on glasses from the phone: cached, so no Get ready and instant play ----------
    {
      const mark=Date.now(),apiMark=G.apiLog.length;
      const sentAt=await startOnPhone(ids.R1);
      await page.waitForFunction(selector=>document.activeElement?.matches?.(selector),mainButton,{timeout:6000});
      observed.startToFirstStepMs=Date.now()-sentAt;
      assert.equal(await page.evaluate(()=>window.__sawGetReady),false,'Get ready never appeared');
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.dataset.clipSource==='cache');
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.readyState>=3);
      assert.match(await page.evaluate(()=>document.querySelector('[data-step-video-host] video').getAttribute('src')),/^blob:/);
      await page.evaluate(()=>{window.__playingAt=null;});
      await page.locator('[data-step-video-host] .step-video-surface').focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(()=>window.__playingAt!==null);
      const latency=await page.evaluate(()=>window.__playingAt-window.__pinchAt);
      observed.pinchToPlayingMs=Math.round(latency);
      assert.ok(latency<=300,`Playing within 300 ms of the pinch: ${latency.toFixed(0)} ms`);
      await sleep(500);
      assert.deepEqual(clipRequests(mark).map(entry=>entry.path),[],'No clip request after the start');
      assert.deepEqual(G.apiLog.slice(apiMark),[{method:'GET',path:`/api/recipes/${ids.R1}`}],'The started recipe is read on its own, as before');
      assert.equal(await page.locator('#main [data-download-all]').count(),0,'The idle line is gone while cooking');
      await shot(page,'3-cached-start');
      assert.deepEqual(G.errors,[]);
      passed.push(`Start on glasses (phone) for a recipe downloaded in the background: no Get ready, first step in ${observed.startToFirstStepMs} ms after the phone's send, clip from cache, pinch → playing ${observed.pinchToPlayingMs} ms, no clip requests`);
    }
    await G.context.close();

    // ---------- (3) a cook started mid-download: that recipe first, its clip in flight kept ----------
    {
      await resetSession(ids.R3);// the last recipe goes first among never-cooked ones
      G=await newGlasses({rate:125000});// about 1 Mbps: about 8 s per clip
      page=G.page;
      const openedAt3=Date.now();
      await page.goto(base+'/glasses');
      await page.locator('#glasses-idle-heading').waitFor();
      // Wait until R3's first clip is on its way.
      const until=Date.now()+20000;
      while(!clipRequests(openedAt3).some(entry=>entry.path==='/video/d.mp4')){if(Date.now()>until)throw new Error(`d never requested: ${JSON.stringify(clipRequests(openedAt3))}`);await sleep(100);}
      assert.deepEqual(clipRequests(openedAt3).map(entry=>entry.path),['/video/d.mp4'],'The active recipe is downloaded first');
      await sleep(1000);
      const cachedNow=()=>page.evaluate(async()=>(await caches.has('mise-media-v1'))?(await (await caches.open('mise-media-v1')).keys()).map(r=>new URL(r.url).pathname).sort():[]);
      assert.deepEqual(await cachedNow(),[],'d is still in flight when the cook starts');
      const sentAt=await startOnPhone(ids.R3);
      await page.locator('#main .get-ready').waitFor({timeout:6000});
      assert.deepEqual(await cachedNow(),[],'The cook arrived while d was still downloading');
      observed.midStartToViewMs=Date.now()-sentAt;
      await shot(page,'4-get-ready-mid-download');
      await page.locator('.get-ready[data-get-ready-phase="ready"]').waitFor({timeout:40000});
      const requests=clipRequests(openedAt3);
      assert.deepEqual(requests.map(entry=>entry.path),['/video/d.mp4','/video/e.mp4'],`The cook's recipe took over: d kept (not restarted), e next, nothing else: ${JSON.stringify(requests)}`);
      const fetched=G.media.filter(entry=>entry.type==='fetch');
      assert.deepEqual(fetched.map(entry=>[entry.path,entry.failed]),[['/video/d.mp4',false],['/video/e.mp4',false]],'d was never aborted');
      noOverlap(fetched);
      await page.waitForFunction(()=>document.activeElement?.dataset?.action==='get-ready-start');
      await page.keyboard.press('Enter');
      await page.locator('#main .get-ready').waitFor({state:'detached'});
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.dataset.clipSource==='cache');
      await sleep(2000);
      assert.deepEqual(clipRequests(openedAt3).map(entry=>entry.path),['/video/d.mp4','/video/e.mp4'],'Cooking stops the background download');
      assert.deepEqual(G.errors,[]);
      passed.push(`a cook started mid-download (~1 Mbps): Get ready for that recipe in ${observed.midStartToViewMs} ms; its clip in flight carried on (requested once) and its other clip followed, nothing else; the cook then plays from cache and nothing more downloads while cooking`);

      // Back to idle (the cook is replaced by none): the rest carries on.
      // The mark is taken BEFORE the session changes: nothing was requested
      // while cooking (checked just above), so every clip request after it
      // is the resumed download. (A mark taken after the idle screen was
      // seen could land after c's request: the idle screen starts c within
      // a few tens of ms, and locator polling notices it later than that.)
      const resumeMark=Date.now();
      await resetSession(null);
      await page.locator('#glasses-idle-heading').waitFor({timeout:6000});
      await page.waitForFunction(()=>/· 1 of 4$/.test(document.querySelector('#main [data-download-all]')?.textContent||''),null,{timeout:6000});
      await page.waitForFunction(()=>{const text=document.querySelector('#main [data-download-all]')?.textContent||'';return /· 2 of 4$/.test(text);},null,{timeout:30000});
      assert.deepEqual(clipRequests(resumeMark).map(entry=>entry.path).slice(0,1),['/video/c.mp4'],`Idle again: the next recipe (smallest) carries on: ${JSON.stringify(clipRequests(resumeMark))}`);
      passed.push('idle again: the line reads "· 1 of 4" (R3 counted) and the background download carries on with the next recipe');
      await G.context.close();
    }

    // ---------- (4) a finished cook's summary: it downloads too, so the next recipe skips Get ready ----------
    // The usual last state is a finished cook: its summary stays on
    // the glasses until the phone starts another (even after a reload or the
    // next day). Before the fix nothing downloaded there.
    {
      const {createCook,startCookStep,finishCookStep}=await import(require('node:url').pathToFileURL(path.join(appRoot,'web/guided.js')).href);
      const full=await (await api.get(base+'/api/recipes/'+encodeURIComponent(ids.R4))).json();
      const fullRecipe=full.recipe||full;
      const t0=Date.now()-20*60000;
      let cook=createCook(fullRecipe,t0);
      fullRecipe.steps.forEach((_,index)=>{cook=startCookStep(cook,index,t0+index*60000+1000);cook=finishCookStep(cook,index,t0+index*60000+30000);});
      assert.equal(typeof cook.finishedAt,'number');
      await resetSession(ids.R4);
      const session=await getSession();
      session.recipes[ids.R4]={...(session.recipes[ids.R4]||{}),cook,completed:fullRecipe.steps.map((_,index)=>index),stepIndex:fullRecipe.steps.length-1};
      const saved=await api.put(base+'/api/session',{data:session});assert.equal(saved.status(),200,await saved.text());
      G=await newGlasses({rate:500000});
      page=G.page;
      const openedAt4=Date.now();
      await page.goto(base+'/glasses');
      const summary=page.getByRole('region',{name:'Cooking timing summary',exact:true});
      await summary.waitFor();
      assert.equal(await page.locator('#glasses-idle-heading').count(),0,'The summary, not the idle screen');
      await shot(page,'5-summary-downloading');
      // Every other recipe's clips arrive while the summary stays on screen.
      const want=['/video/a.mp4','/video/b.mp4','/video/c.mp4','/video/d.mp4','/video/e.mp4'];
      const end4=Date.now()+60000;
      const cachedPaths=()=>page.evaluate(async()=>(await caches.has('mise-media-v1'))?(await (await caches.open('mise-media-v1')).keys()).map(r=>new URL(r.url).pathname).sort():[]);
      while(!want.every(name=>clipRequests(openedAt4).some(entry=>entry.path===name&&entry.complete))){if(Date.now()>end4)throw new Error(`The summary never downloaded: ${JSON.stringify(clipRequests(openedAt4))}`);await sleep(200);}
      // The browser stores a clip after the server has sent it.
      let cachedNow4=await cachedPaths();
      while(cachedNow4.length<7&&Date.now()<end4+30000){await sleep(200);cachedNow4=await cachedPaths();}
      assert.deepEqual(cachedNow4,['/video/a.mp4','/video/b.mp4','/video/c.mp4','/video/d.mp4','/video/e.mp4','/video/f.mp4','/video/g.mp4']);
      noOverlap(G.media.filter(entry=>entry.type==='fetch'));
      assert.ok(await summary.isVisible(),'The summary stayed on screen');
      // The cook picks another recipe on the phone: no Get ready, plays from the cache.
      const mark=Date.now();
      await startOnPhone(ids.R2);
      await page.waitForFunction(selector=>document.activeElement?.matches?.(selector),mainButton,{timeout:6000});
      assert.equal(await page.evaluate(()=>window.__sawGetReady),false,'Get ready never appeared after the summary');
      await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.dataset.clipSource==='cache');
      await sleep(500);
      assert.deepEqual(clipRequests(mark).map(entry=>entry.path),[],'No clip request after the start');
      assert.deepEqual(G.errors,[]);
      await shot(page,'6-after-summary-cached-start');
      passed.push('a finished cook\'s summary (reloaded page): the other recipes download in the background while the summary stays; the phone then starts another recipe with no Get ready, from the cache, with no clip requests');
      await G.context.close();
    }

    // ---------- (5) the cook ends while its Get ready is still downloading: the background download carries on by itself ----------
    // The glasses redraw the idle screen only when the session changes, so
    // carrying on must not wait for another redraw: after the one idle
    // render below nothing else changes in the session.
    {
      await resetSession(ids.R4);
      G=await newGlasses({rate:125000});// about 1 Mbps: about 8 s per clip
      page=G.page;
      const openedAt5=Date.now();
      await page.goto(base+'/glasses');
      await page.locator('#glasses-idle-heading').waitFor();
      const until5=Date.now()+20000;
      while(!clipRequests(openedAt5).some(entry=>entry.path==='/video/f.mp4')){if(Date.now()>until5)throw new Error(`f never requested: ${JSON.stringify(clipRequests(openedAt5))}`);await sleep(100);}
      // The phone starts R1 (not the recipe being downloaded): its Get ready downloads a.
      await startOnPhone(ids.R1);
      await page.locator('#main .get-ready').waitFor({timeout:6000});
      while(!clipRequests(openedAt5).some(entry=>entry.path==='/video/a.mp4')){if(Date.now()>until5+10000)throw new Error(`a never requested: ${JSON.stringify(clipRequests(openedAt5))}`);await sleep(100);}
      // The cook ends (replaced by none) while a is still on its way.
      const idleMark=Date.now();
      await resetSession(null);
      const revision=(await getSession()).revision;
      await page.locator('#glasses-idle-heading').waitFor({timeout:8000});
      // The browser's own record (the server finishes writing long before a
      // throttled browser has read it): the cook's fetch of a ended early.
      const cookFetch=G.media.find(entry=>entry.type==='fetch'&&entry.path==='/video/a.mp4');
      assert.ok(cookFetch&&cookFetch.failed&&cookFetch.end>=idleMark,`a was still downloading when the cook ended, and was stopped: ${JSON.stringify(cookFetch)}`);
      // R1 was cooked here, so it goes first: a again (its Get ready copy was dropped), then b.
      await page.waitForFunction(()=>/· 1 of 4$/.test(document.querySelector('#main [data-download-all]')?.textContent||''),null,{timeout:40000});
      assert.equal((await getSession()).revision,revision,'no session change (so no redraw) was needed to carry on');
      const resumed=clipRequests(idleMark).map(entry=>entry.path);
      assert.deepEqual(resumed.slice(0,2),['/video/a.mp4','/video/b.mp4'],`Carried on with the cooked recipe: ${JSON.stringify(resumed)}`);
      // One at a time once idle (the two stopped requests before it end when the browser reports them).
      noOverlap(G.media.filter(entry=>entry.type==='fetch'&&entry.at>=idleMark));
      assert.deepEqual(G.errors,[]);
      observed.resumeAfterCookMs=clipRequests(idleMark).find(entry=>entry.path==='/video/a.mp4').at-idleMark;
      passed.push(`a cook ended while its Get ready was still downloading (~1 Mbps): back on the idle screen the background download carried on by itself (a again ${observed.resumeAfterCookMs} ms after the phone's change, then b), with no further session change, one clip at a time`);
      await G.context.close();
    }

    console.log(passed.map(text=>`✓ ${text}`).join('\n'));
    console.log(JSON.stringify({observed,screenshots:fs.readdirSync(outputDir).filter(name=>name.startsWith('download-all-'))},null,2));
    console.log(`\n${passed.length} download-all checks passed.`);
  }catch(error){
    if(failurePage&&!failurePage.isClosed())await failurePage.screenshot({path:path.join(outputDir,'download-all-failure.png')}).catch(()=>{});
    console.error(error);console.error(JSON.stringify({passed,observed},null,2));process.exitCode=1;
  }finally{
    await browser?.close().catch(()=>{});
    mediaServer?.close();
    await stopServer(main?.server);
    fs.rmSync(temporary,{recursive:true,force:true});
  }
})();
