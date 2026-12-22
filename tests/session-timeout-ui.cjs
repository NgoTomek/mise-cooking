// Session timeouts: a saved cook untouched for 4 h has ended; 24 h
// while it waits on a long step its recipe states (buns "Refrigerate
// overnight"). Glasses 600×600: an ended cook shows the idle "Choose a recipe
// on your phone" screen with no timers and no chime; at 3 h it is still live.
// Phone 390×844: the card says "Ended · no activity for 10 h" with Start again,
// and starting again asks nothing. Practice is unaffected.
//
// Isolation: a disposable SQLite database on a random port with an open
// kitchen. Remote clips and posters come from local fixtures; everything else
// remote is blocked. Screenshots go only to $MISE_TEST_OUTPUT (or a temp folder).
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
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const NOODLES='fixture-noodle-bowl',BUNS='fixture-overnight-buns';
const H=60*60*1000;

async function availablePort(){
  const listener=net.createServer();listener.listen(0,'127.0.0.1');await once(listener,'listening');
  const port=listener.address().port;await new Promise((resolve,reject)=>listener.close(error=>error?reject(error):resolve()));return port;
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
  Object.assign(env,{MISE_DB_PATH:path.join(temporary,'timeout.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),MISE_ACCESS_TOKEN:'test-key',MISE_OPEN_KITCHEN:'1',PYTHONUNBUFFERED:'1'});
  const server=spawn(path.join(appRoot,'.venv/bin/python'),['tests/serve_fixtures.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
  let serverError=null,log='';server.on('error',error=>{serverError=error;});
  for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{log=(log+chunk.toString()).slice(-12000);});
  for(let attempt=0;attempt<150;attempt++){
    if(serverError)throw serverError;if(server.exitCode!==null)throw new Error(`Test server exited: ${log}`);
    try{if((await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok)return {server,base};}catch{}
    await sleep(100);
  }
  await stopServer(server);throw new Error(`Test server did not become ready: ${log}`);
}

(async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-timeout-ui-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||temporary;fs.mkdirSync(outputDir,{recursive:true});
  const passed=[],errors=[];let kitchen,browser;
  const pass=label=>{passed.push(label);console.log('✓',label);};
  try{
    const clipPath=path.join(temporary,'clip.webm'),posterPath=path.join(temporary,'poster.jpg');
    let made=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','3','-an','-c:v','libvpx','-b:v','300k','-deadline','realtime','-cpu-used','8','-y',clipPath],{encoding:'utf8',timeout:30000});
    assert.equal(made.status,0,made.stderr);
    made=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=352x280:rate=1','-frames:v','1','-y',posterPath],{encoding:'utf8',timeout:30000});
    assert.equal(made.status,0,made.stderr);
    const clip=fs.readFileSync(clipPath),poster=fs.readFileSync(posterPath);
    kitchen=await startServer(temporary);const base=kitchen.base;
    const {createCook,startCookStep,finishCookStep}=await import(path.join(appRoot,'web/guided.js'));
    // Audio may start without a gesture, so a chime that should not ring
    // would be heard by the spy below.
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true,args:['--autoplay-policy=no-user-gesture-required']}));
    // While set, clip downloads hang until it resolves (Get ready stays up).
    let clipStall=null;
    const routeRemote=async context=>{
      await context.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if(url.hostname==='127.0.0.1')return route.continue();
        if(url.hostname==='media.example'){
          if(clipStall)await clipStall;
          const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||''),headers={'access-control-allow-origin':'*','accept-ranges':'bytes'};
          if(range){const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),clip.length-1):clip.length-1;return route.fulfill({status:206,contentType:'video/webm',headers:{...headers,'content-range':`bytes ${start}-${end}/${clip.length}`},body:clip.subarray(start,end+1)});}
          return route.fulfill({status:200,contentType:'video/webm',headers,body:clip});
        }
        return route.abort();
      });
    };
    const audioSpy=()=>{
      window.__audio={oscillators:0};
      const Real=window.AudioContext;
      window.AudioContext=class extends Real{createOscillator(){window.__audio.oscillators++;return super.createOscillator();}};
    };
    const newContext=async({width,height,mobile})=>{
      const context=await browser.newContext(mobile?{viewport:{width,height},deviceScaleFactor:2,isMobile:true,hasTouch:true}:{viewport:{width,height},reducedMotion:'reduce'});
      context.setDefaultTimeout(15000);await routeRemote(context);await context.addInitScript(audioSpy);
      context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));return context;
    };
    const getSession=async()=>(await fetch(base+'/api/session')).json();
    const putSession=async body=>{const response=await fetch(base+'/api/session',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const text=await response.text();assert.equal(response.status,200,text);return JSON.parse(text);};
    const recipesList=(await (await fetch(base+'/api/recipes')).json()).recipes;
    const noodles=recipesList.find(recipe=>recipe.id===NOODLES),buns=recipesList.find(recipe=>recipe.id===BUNS);
    assert.ok(noodles&&buns,'Both test recipes are seeded');
    const shot=(page,name)=>page.screenshot({path:path.join(outputDir,`timeout-${name}.png`)});
    const noOverflow=async(page,label)=>assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`${label}: no sideways scrolling`);

    // Noodles on the heat (45 s): the last activity, "Noodles in", was `ago` ms ago, so its timer is long overdue.
    const noodleCook=ago=>{
      const last=Date.now()-ago,t0=last-10*60_000;let at=t0+1000;
      let cook=createCook(noodles,t0);
      const step=index=>{cook=finishCookStep(startCookStep(cook,index,at),index,at+1000);at+=5000;};
      step(0);cook=startCookStep(cook,1,at);at+=5000;
      for(const index of [2,3,5])step(index);
      cook=finishCookStep(cook,1,at);
      return startCookStep(cook,4,last);
    };
    // Buns in the fridge ("Refrigerate overnight", step 6, untimed and
    // waiting for "Buns chilled"); steps 0–5 confirmed, the last `ago` ms ago.
    const bunCook=ago=>{
      const last=Date.now()-ago;let at=last-30*60_000;
      let cook=createCook(buns,at-1000);
      for(const index of [0,1]){cook=finishCookStep(startCookStep(cook,index,at+=1000),index,at+=1000);}
      cook=startCookStep(cook,2,at+=1000);cook=startCookStep(cook,3,at+=1000);cook=finishCookStep(cook,3,at+=1000);
      cook=finishCookStep(cook,2,at+=15*60_000);
      cook=finishCookStep(startCookStep(cook,4,at+=1000),4,at+=1000);
      cook=startCookStep(cook,5,at+1000);
      return finishCookStep(cook,5,last);
    };
    const placeCook=async(id,cook)=>{
      const saved=await getSession();
      saved.recipes[id]={...(saved.recipes[id]||{stepIndex:0,completed:[],checkedIngredients:[]}),cook,completed:cook.steps.filter(step=>step.completedAt!==null).map(step=>step.index),stepIndex:0};
      saved.activeRecipeId=id;saved.timers=[];
      return putSession(saved);
    };
    const glassesContext=await newContext({width:600,height:600,mobile:false});
    const glasses=await glassesContext.newPage();
    const glassesView=page=>page.evaluate(()=>({
      idle:document.body.classList.contains('glasses-idle'),
      heading:document.querySelector('#main h1')?.textContent.trim()||'',
      foodRows:document.querySelectorAll('#main [data-background-step], #main .food-status-button, #main [data-timer]').length,
      timerText:/(?:^|[\s+])\d+:\d\d(?:\s|$)/.test(document.querySelector('#main')?.innerText||''),// not the port in this kitchen's address
      pulses:document.querySelectorAll('.due-pulse').length,
      toast:document.querySelector('#toast')?.hidden===false?document.querySelector('#toast').textContent:'',
      oscillators:window.__audio?.oscillators??0,
      video:!!document.querySelector('#main [data-step-video-host] video'),
    }));
    const openGlasses=async()=>{await glasses.goto(base+'/glasses');await glasses.waitForFunction(()=>document.body.classList.contains('glasses-idle')||!!document.querySelector('#main [data-checklist-state="current"]'));await sleep(2600);return glassesView(glasses);};

    // ---------- Glasses: 10 h idle → idle screen, no timers, no chime ----------
    await placeCook(NOODLES,noodleCook(10*H));
    let view=await openGlasses();
    assert.equal(view.idle,true,`10 h: idle (${JSON.stringify(view)})`);
    assert.equal(view.heading,'Choose a recipe on your phone');
    assert.equal(view.foodRows,0,'No food timers');assert.equal(view.timerText,false,'No clock on screen');
    assert.equal(view.pulses,0,'No due pulse');assert.equal(view.toast,'','No due toast');
    assert.equal(view.oscillators,0,'No chime');assert.equal(view.video,false,'No clip');
    await noOverflow(glasses,'Glasses idle');
    await shot(glasses,'glasses-10h-idle');
    pass('glasses 600×600, noodles last touched 10 h ago with a food timer overdue: idle "Choose a recipe on your phone", no timers, no pulse, no toast, 0 oscillators');

    // ---------- Glasses: 3 h idle → still live (and the overdue food alerts) ----------
    await placeCook(NOODLES,noodleCook(3*H));
    view=await openGlasses();
    assert.equal(view.idle,false,`3 h: live (${JSON.stringify(view)})`);
    assert.ok(view.foodRows>0,'The noodle timer is on the rail');assert.equal(view.timerText,true);
    assert.ok(view.oscillators>0,`The overdue noodles chime (control for the spy): ${JSON.stringify(view)}`);
    await shot(glasses,'glasses-3h-live');
    pass(`glasses, noodles last touched 3 h ago: still cooking, noodles on the rail and its chime rang (${view.oscillators} oscillators)`);

    // ---------- Glasses: ends while open, at 4 h ----------
    await placeCook(NOODLES,noodleCook(4*H-4000));
    view=await openGlasses();
    if(view.idle)throw new Error('Should still be live just before 4 h');
    await glasses.waitForFunction(()=>document.body.classList.contains('glasses-idle'),null,{timeout:8000});
    view=await glassesView(glasses);
    assert.equal(view.foodRows,0);assert.equal(view.heading,'Choose a recipe on your phone');
    pass('glasses showing a cook when it reaches 4 h untouched go idle on the next tick, with no reload');

    // ---------- Buns overnight: 10 h live, 25 h idle ----------
    await placeCook(BUNS,bunCook(10*H));
    view=await openGlasses();
    assert.equal(view.idle,false,`Buns in the fridge 10 h: live (${JSON.stringify(view)})`);
    assert.match(await glasses.locator('[data-checklist-state="current"]').innerText(),/Refrigerate overnight|Buns chilled/);
    await shot(glasses,'glasses-buns-10h-live');
    await placeCook(BUNS,bunCook(25*H));
    view=await openGlasses();
    assert.equal(view.idle,true,`Buns in the fridge 25 h: idle (${JSON.stringify(view)})`);
    assert.equal(view.oscillators,0);
    await shot(glasses,'glasses-buns-25h-idle');
    pass('buns at "Refrigerate overnight": still live after 10 h (24 h allowance), idle after 25 h');

    // ---------- Phone: Ended card, Start again without the replace warning ----------
    await placeCook(NOODLES,noodleCook(10*H));
    await glasses.goto(base+'/glasses');await glasses.waitForFunction(()=>document.body.classList.contains('glasses-idle'));
    const phoneContext=await newContext({width:390,height:844,mobile:true});
    const phone=await phoneContext.newPage();
    await phone.goto(base);await phone.locator('#dashboard-search').waitFor();
    const card=phone.locator('[data-ended-cook]');await card.waitFor();
    assert.match(await card.innerText(),/Ended · no activity for 10 h/i);
    assert.match(await card.innerText(),/Your progress is saved/);
    assert.equal(await phone.locator('[data-glasses-cook]').count(),0,'No live card');
    assert.equal(await phone.locator('[data-glasses-timers] li').count(),0,'No food timers on the phone');
    await noOverflow(phone,'Phone dashboard with an ended cook');
    await shot(phone,'phone-ended-card');
    await phone.locator('.dashboard-filters [data-filter="started"]').tap();
    assert.match(await phone.locator('#dashboard-results').innerText(),/Nothing is cooking yet/,'An ended cook is not in progress');
    await phone.locator('.dashboard-filters [data-filter="all"]').tap();
    const before=(await getSession()).recipes[NOODLES].cook.id;
    await card.locator('[data-action="start-on-glasses"]').tap();
    await phone.waitForFunction(()=>/Sent to your glasses/.test(document.querySelector('[data-glasses-status]')?.textContent||''));
    assert.equal(await phone.locator('#modal[open]').count(),0,'No "Replace the cook in progress?" or "Start again from step 1?" dialog');
    // The card shows the new cook as soon as the save starts (mutate draws
    // first), so wait for the server to hold it.
    for(let attempt=0;attempt<50&&(await getSession()).recipes[NOODLES].cook.id===before;attempt++)await sleep(100);
    const fresh=(await getSession()).recipes[NOODLES].cook;
    assert.notEqual(fresh.id,before,'A fresh cook');assert.ok(fresh.steps.every(step=>step.startedAt===null),'From step 1');
    assert.ok(Number.isInteger(fresh.servings),'The servings flow still saves servings');
    await glasses.waitForFunction(()=>!document.body.classList.contains('glasses-idle'),null,{timeout:6000});
    await shot(phone,'phone-started-again');
    pass('phone 390×844: "Ended · no activity for 10 h" with Start again; one tap starts a fresh cook with no warning and the idle glasses pick it up');

    // ---------- Phone: the recipe page treats an ended cook as saved, not in progress ----------
    await placeCook(BUNS,bunCook(30*H));
    await phone.goto(`${base}/?recipe=${BUNS}&intro=1`);
    const note=phone.locator('#main [data-ended-note]');await note.waitFor();
    assert.match(await note.innerText(),/ended after no activity for 30 h\. Its progress is saved \(6 of 14 steps done\)/);
    assert.match(await phone.locator('#main .overview-heading .eyebrow').innerText(),/Ended · no activity for 30 h/i);
    const start=phone.locator('#main [data-action="start-on-glasses"]');
    assert.equal((await start.innerText()).trim(),'Start again');
    await noOverflow(phone,'Phone recipe page with an ended cook');
    await shot(phone,'phone-recipe-ended');
    await start.tap();
    await phone.locator('[data-glasses-cook]').waitFor();
    assert.equal(await phone.locator('#modal[open]').count(),0,'No warning');
    assert.equal((await getSession()).recipes[BUNS].cook.steps.filter(step=>step.completedAt!==null).length,0);
    pass('recipe page: an ended buns cook shows its saved progress (6 of 14) and "Start again" starts fresh with no dialog');

    // ---------- Discard on the Ended card: the glasses stay idle ----------
    // The Ended card offers Discard for the ACTIVE recipe's cook; the recipe
    // stays active, so the glasses must treat the discarded cook as gone too.
    await placeCook(NOODLES,noodleCook(10*H));
    view=await openGlasses();
    assert.equal(view.idle,true);
    await phone.goto(base);
    const endedCard=phone.locator('[data-ended-cook]');await endedCard.waitFor();
    await endedCard.locator('[data-action="discard-cook"]').tap();
    await phone.locator('#modal [data-action="confirm-discard-cook"]').tap();
    for(let attempt=0;attempt<50&&!Number.isFinite((await getSession()).recipes[NOODLES].cook.abandonedAt);attempt++)await sleep(100);
    const afterDiscard=await getSession();
    assert.equal(afterDiscard.activeRecipeId,NOODLES,'Discard keeps the recipe active (the case under test)');
    assert.ok(Number.isFinite(afterDiscard.recipes[NOODLES].cook.abandonedAt),'The cook is discarded');
    await sleep(5500);
    view=await glassesView(glasses);
    assert.equal(view.idle,true,`After Discard the glasses stay idle (${JSON.stringify(view)})`);
    assert.equal(view.foodRows,0);assert.equal(view.timerText,false);assert.equal(view.oscillators,0,'No chime');assert.equal(view.video,false);
    view=await openGlasses();
    assert.equal(view.idle,true,`After a reload too (${JSON.stringify(view)})`);
    assert.equal(view.foodRows,0);assert.equal(view.oscillators,0);
    pass('Ended card → Discard (recipe stays active): the glasses stay idle with no timers, no clip and 0 oscillators, also after a reload');

    // ---------- Phone recipe page open while its cook passes 4 h ----------
    await placeCook(NOODLES,noodleCook(4*H-5000));
    await phone.goto(`${base}/?recipe=${NOODLES}&intro=1`);
    await phone.locator('#main [data-action="start-on-glasses"]').waitFor();
    assert.equal(await phone.locator('#main [data-ended-note]').count(),0,'Not ended yet');
    assert.equal((await phone.locator('#main [data-action="start-on-glasses"]').innerText()).trim(),'Start again from step 1');
    await phone.locator('#main [data-ended-note]').waitFor({timeout:10000});
    assert.match(await phone.locator('#main .overview-heading .eyebrow').innerText(),/Ended · no activity for 4 h/i);
    assert.equal((await phone.locator('#main [data-action="start-on-glasses"]').innerText()).trim(),'Start again');
    assert.doesNotMatch(await phone.locator('#main').innerText(),/Food timers keep running there/);
    pass('phone recipe page left open: when the cook passes 4 h it redraws to "Ended · no activity for 4 h" with Start again, no reload');

    // ---------- Get ready on screen when a never-started cook ends ----------
    let releaseClips;clipStall=new Promise(resolve=>{releaseClips=resolve;});
    // A fresh context that downloads clips (streamingOnly turned Get ready
    // off for the others).
    const freshContext=await newContext({width:600,height:600,mobile:false});
    await freshContext.addInitScript(()=>{try{localStorage.removeItem('mise.media');}catch{/* opaque origins */}});
    const fresh600=await freshContext.newPage();
    await placeCook(NOODLES,createCook(noodles,Date.now()-4*H+25000));
    await fresh600.goto(base+'/glasses');
    await fresh600.waitForFunction(()=>document.body.classList.contains('get-ready-screen'),null,{timeout:8000});
    await fresh600.waitForFunction(()=>document.body.classList.contains('glasses-idle'),null,{timeout:35000});
    assert.equal(await fresh600.evaluate(()=>document.body.classList.contains('get-ready-screen')),false,'Get ready left with the cook');
    releaseClips();clipStall=null;
    await sleep(2500);
    const settled=await fresh600.evaluate(()=>({getReady:document.body.classList.contains('get-ready-screen'),idle:!!document.querySelector('#main .glasses-idle'),toast:document.querySelector('#toast')?.hidden===false?document.querySelector('#toast').textContent:''}));
    assert.deepEqual(settled,{getReady:false,idle:true,toast:''},'A late download settle paints nothing and toasts nothing');
    await freshContext.close();
    pass('glasses on Get ready for a never-started cook that ends at 4 h: idle, Get ready class gone, a late clip settle paints nothing and no "All videos ready" toast');

    // ---------- Practice is unaffected ----------
    await placeCook(NOODLES,noodleCook(10*H));
    const practice=await glassesContext.newPage();
    await practice.goto(`${base}/glasses?preview=1&demo=1&speed=1&recipe=${NOODLES}`);
    await practice.locator('#main [data-action="guided-begin"], #main .guided-actions .primary').first().waitFor();
    assert.equal(await practice.evaluate(()=>document.body.classList.contains('glasses-idle')),false,'Practice is never idle');
    const revision=(await getSession()).revision;
    await practice.locator('#main [data-action="guided-begin"], #main .guided-actions .primary').first().click();
    await sleep(500);
    assert.equal((await getSession()).revision,revision,'Practice writes nothing');
    await practice.close();
    pass('practice with an ended kitchen cook: cooks as before, writes nothing');

    assert.deepEqual(errors,[],'No browser exceptions');pass('no browser exceptions');
    console.log(JSON.stringify({isolatedDatabase:true,passed:passed.length,outputDir},null,2));
  }finally{
    try{if(browser)await browser.close();}finally{try{await stopServer(kitchen?.server);}finally{fs.rmSync(temporary,{recursive:true,force:true});}}
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
