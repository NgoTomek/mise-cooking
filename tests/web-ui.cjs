// Phone / laptop web UI journeys.
//
// Covers the core journey on a phone (390×844) and a laptop
// (1440×900): tap counts, no sideways scrolling, Start on glasses visible
// without scrolling, app-like Back/Forward, the status card following the
// glasses in the glasses' own words, starting a cook never wiping progress
// silently, reliable ticks, honest polling and keyboard use.
//
// Isolation: a disposable SQLite database on a random port with an open
// kitchen (MISE_ACCESS_TOKEN=test-key, MISE_OPEN_KITCHEN=1). Remote clips and
// posters are served from local fixtures by hostname; everything else remote
// is blocked. Screenshots go only to $MISE_TEST_OUTPUT (or a temp folder).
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
const NOODLES='fixture-noodle-bowl';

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
async function startServer(temporary,{open=true,name='web-ui'}={}){
  const port=await availablePort(),base=`http://127.0.0.1:${port}`,env={...process.env};
  for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_|K_SERVICE)/.test(key))delete env[key];
  Object.assign(env,{MISE_DB_PATH:path.join(temporary,`${name}.sqlite3`),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),MISE_ACCESS_TOKEN:'test-key',PYTHONUNBUFFERED:'1'},open?{MISE_OPEN_KITCHEN:'1'}:{});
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
// WCAG relative luminance and contrast.
const channel=value=>{const c=value/255;return c<=.03928?c/12.92:((c+.055)/1.055)**2.4;};
const luminance=([r,g,b])=>.2126*channel(r)+.7152*channel(g)+.0722*channel(b);
const contrast=(a,b)=>{const [x,y]=[luminance(a),luminance(b)].sort((m,n)=>n-m);return (x+.05)/(y+.05);};

(async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-web-ui-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||temporary;fs.mkdirSync(outputDir,{recursive:true});
  const passed=[],observed={},errors=[];let kitchen,browser;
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
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
    const routeRemote=async context=>{
      await context.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if(url.hostname==='127.0.0.1')return route.continue();// the test kitchens
        if(url.hostname==='media.example'){
          const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||''),headers={'access-control-allow-origin':'*','accept-ranges':'bytes'};
          if(range){const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),clip.length-1):clip.length-1;return route.fulfill({status:206,contentType:'video/webm',headers:{...headers,'content-range':`bytes ${start}-${end}/${clip.length}`},body:clip.subarray(start,end+1)});}
          return route.fulfill({status:200,contentType:'video/webm',headers,body:clip});
        }
        return route.abort();
      });
    };
    const newContext=async({width,height,mobile})=>{
      const context=await browser.newContext(mobile?{viewport:{width,height},deviceScaleFactor:2,isMobile:true,hasTouch:true}:{viewport:{width,height},reducedMotion:'reduce'});
      context.setDefaultTimeout(15000);await routeRemote(context);
      context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));return context;
    };
    const getSession=async()=>(await fetch(base+'/api/session')).json();
    const putSession=async body=>{const response=await fetch(base+'/api/session',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const text=await response.text();assert.equal(response.status,200,text);return JSON.parse(text);};
    const recipesList=(await (await fetch(base+'/api/recipes')).json()).recipes;
    const noodles=recipesList.find(recipe=>recipe.id===NOODLES);assert.ok(noodles,'The parallel test recipe is seeded');
    const shot=(page,name)=>page.screenshot({path:path.join(outputDir,`web-ui-${name}.png`)});
    const noOverflow=async(page,label)=>assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`${label}: no sideways scrolling`);
    const inViewport=async(locator,label)=>{const box=await locator.boundingBox();const size=locator.page().viewportSize();assert.ok(box&&box.y>=0&&box.y+box.height<=size.height&&box.x>=0&&box.x+box.width<=size.width,`${label} is visible without scrolling (${JSON.stringify(box)})`);};
    const tooSmall=page=>page.evaluate(()=>[...document.querySelectorAll('#main *, .topbar *')].filter(el=>{const r=el.getBoundingClientRect();if(!r.width||!r.height)return false;const cs=getComputedStyle(el);if(cs.visibility==='hidden'||el.closest('[hidden],.visually-hidden,.dashboard-visually-hidden,.skip-link'))return false;return [...el.childNodes].some(n=>n.nodeType===3&&n.textContent.trim())&&parseFloat(cs.fontSize)<12;}).map(el=>`${el.textContent.trim().slice(0,30)} ${getComputedStyle(el).fontSize}`));
    const countRequests=page=>{const seen=[];page.on('request',request=>{const url=new URL(request.url());if(url.origin===base&&url.pathname.startsWith('/api/'))seen.push(`${request.method()} ${url.pathname}`);});return seen;};
    const count=(seen,entry)=>seen.filter(item=>item===entry).length;
    let saved;
    // A noodle bowl cook in a known place, saved as the glasses would save it.
    // noodlesAgo: seconds since "Noodles in" (45 s food timer).
    const noodleCook=({noodlesAgo=null,waitingOnWater=false}={})=>{
      const now=Date.now(),t0=now-10*60_000;let at=t0+1000;
      let cook=createCook(noodles,t0);
      const step=index=>{cook=finishCookStep(startCookStep(cook,index,at),index,at+1000);at+=5000;};
      step(0);cook=startCookStep(cook,1,at);at+=5000;
      for(const index of [2,3,5])step(index);
      if(waitingOnWater)return cook;
      cook=finishCookStep(cook,1,at);at+=1000;
      if(noodlesAgo!==null)cook=startCookStep(cook,4,now-noodlesAgo*1000);
      return cook;
    };
    const placeCook=async(cook,{active=true}={})=>{
      const saved=await getSession();
      saved.recipes[NOODLES]={...(saved.recipes[NOODLES]||{stepIndex:0,completed:[],checkedIngredients:[]}),cook,completed:cook.steps.filter(step=>step.completedAt!==null).map(step=>step.index),stepIndex:0};
      if(active)saved.activeRecipeId=NOODLES;
      return putSession(saved);
    };

    // ---------- Phone: the core journey ----------
    const phoneContext=await newContext({width:390,height:844,mobile:true});
    const phone=await phoneContext.newPage();const phoneRequests=countRequests(phone);
    await phone.goto(base);await phone.locator('#dashboard-search').waitFor();
    assert.match(await phone.locator('.dashboard-intro').innerText(),/Meta Ray-Ban Display/);
    await noOverflow(phone,'Phone dashboard');assert.deepEqual(await tooSmall(phone),[],'No text under 12 px on the phone dashboard');
    assert.equal(await phone.locator('.dashboard-video-label').filter({hasText:'Step videos'}).count(),0,'No uniform "Step videos" badge');
    const headerRows=await phone.evaluate(()=>new Set([...document.querySelectorAll('.topbar .brand, .topbar nav .button:not([hidden])')].map(el=>Math.round(el.getBoundingClientRect().top))).size);
    assert.equal(headerRows,1,'The header stays on one row');
    await shot(phone,'phone-dashboard');
    const historyStart=await phone.evaluate(()=>history.length);
    let taps=0;
    await phone.locator(`#dashboard-results [data-action="select-recipe"][data-id="${NOODLES}"]`).tap();taps++;
    await phone.locator('#main [data-action="start-on-glasses"]').waitFor();
    assert.equal(await phone.evaluate(()=>scrollY),0);
    assert.equal(await phone.evaluate(()=>document.activeElement?.matches('#main h1')),true,'Focus is on the recipe heading');
    const start=phone.locator('#main [data-action="start-on-glasses"]');
    await inViewport(start,'Phone: Start on glasses');await inViewport(phone.locator('#main .servings-stepper'),'Phone: servings');
    await noOverflow(phone,'Phone recipe page');assert.deepEqual(await tooSmall(phone),[],'No text under 12 px on the phone recipe page');
    assert.equal(await phone.locator('#recipe-list .recipe-card').count(),0,'No recipe strip on the recipe page');
    assert.match(await phone.locator('.overview-credit').innerText(),/Test fixture/);
    assert.equal(await phone.locator('#main h1').innerText(),noodles.title,'The recipe page uses the dashboard title');
    await shot(phone,'phone-overview');
    pass(`phone: dashboard → recipe in 1 tap; Start and servings visible at 390×844 without scrolling; heading focused at the top`);
    // Shop & prep and Back/Forward.
    await phone.locator('#main').evaluate(()=>scrollTo(0,300));
    await phone.locator('#main [data-action="shop-prep"]').tap();await phone.locator('#shop-prep-title').waitFor();
    assert.equal(await phone.evaluate(()=>history.length),historyStart+2,'Dashboard → recipe → Shop & prep adds two history entries');
    await noOverflow(phone,'Phone Shop & prep');
    await inViewport(phone.locator('#main .shop-prep-start [data-action="start-on-glasses"]'),'Phone Shop & prep: Start on glasses');
    await phone.goBack();await phone.locator('#main [data-action="shop-prep"]').waitFor();
    assert.equal(new URL(phone.url()).searchParams.has('shop'),false);
    assert.ok(Math.abs(await phone.evaluate(()=>scrollY)-300)<=2,'Back from Shop & prep returns to the same place on the recipe page');
    await phone.goBack();await phone.locator('#dashboard-search').waitFor();
    assert.equal(new URL(phone.url()).searchParams.has('recipe'),false);
    await phone.goForward();await phone.locator('#main [data-action="shop-prep"]').waitFor();
    assert.equal(new URL(phone.url()).searchParams.get('recipe'),NOODLES);
    await phone.reload();await phone.locator('#main [data-action="shop-prep"]').waitFor();
    pass('phone: Back goes Shop & prep → recipe (same scroll) → dashboard; Forward and refresh restore the view');
    // Back with a dialog open closes only the dialog (Android's system Back).
    await phone.locator('#main [data-action="review"]').tap();await phone.locator('#modal').waitFor();
    assert.equal(await phone.evaluate(()=>history.state?.miseDialog),true,'A dialog takes one history entry');
    await phone.goBack();await phone.locator('#modal').waitFor({state:'hidden'});
    assert.equal(new URL(phone.url()).searchParams.get('recipe'),NOODLES,'Back closed the dialog and stayed on the recipe');
    assert.equal(await phone.locator('#main [data-action="shop-prep"]').isVisible(),true);
    // Closed with its own button: the entry is dropped, so the next Back leaves the recipe.
    await phone.locator('#main [data-action="review"]').tap();await phone.locator('#modal').waitFor();
    await phone.locator('#close-modal').tap();await phone.locator('#modal').waitFor({state:'hidden'});
    // Closing drops the dialog's history entry with an asynchronous history.back().
    await phone.waitForFunction(()=>!history.state?.miseDialog);await sleep(200);
    assert.equal(new URL(phone.url()).searchParams.get('recipe'),NOODLES);
    await phone.goBack();await phone.locator('#dashboard-search').waitFor();
    await phone.goForward();await phone.locator('#main [data-action="shop-prep"]').waitFor();
    pass('phone: Back with "See the steps" open closes the dialog and stays on the recipe; Close drops the entry');
    // The inline Glasses preview link keeps the note's line spacing.
    const note=await phone.locator('.overview-device-note').evaluate(el=>{const lh=parseFloat(getComputedStyle(el).lineHeight);const range=document.createRange();range.selectNodeContents(el);const lines=new Set([...range.getClientRects()].map(r=>Math.round(r.bottom))).size;return {height:el.getBoundingClientRect().height,lh,lines};});
    assert.ok(note.height<=note.lines*note.lh+2,`Device note keeps even line spacing (${JSON.stringify(note)})`);
    // Start on glasses: one tap, one save, then the truthful status card.
    const putsBefore=count(phoneRequests,'PUT /api/session');
    await start.tap();taps++;
    const card=phone.locator('.dashboard-resume[data-glasses-cook]');await card.waitFor();
    assert.equal(count(phoneRequests,'PUT /api/session')-putsBefore,1,'Start saves once');
    assert.match(await card.textContent(),/Sent to your glasses · waiting for the first step/);
    assert.doesNotMatch(await card.textContent(),/Cooking on your glasses/);
    await sleep(4600);assert.doesNotMatch(await card.textContent(),/Cooking on your glasses/,'No blind flip to Cooking without the glasses');
    assert.match(await card.textContent(),/0\s*of 11 steps done/);await inViewport(card.locator('[data-glasses-progress]'),'Phone: cook progress');
    observed.phoneTapsDashboardToStart=taps;
    pass(`phone: dashboard → Start on glasses in ${taps} taps (no scrolling); the card says "Sent to your glasses · waiting for the first step" until a step starts`);
    await shot(phone,'phone-status-sent');
    await phone.locator('.dashboard-filters [data-filter="started"]').tap();
    assert.match(await phone.locator('#dashboard-results').innerText(),/Nothing is cooking yet\. A recipe shows here once your glasses start its first step\./);
    await phone.locator('.dashboard-filters [data-filter="all"]').tap();

    // ---------- The glasses cook; the phone follows while search is focused ----------
    const glassesContext=await newContext({width:600,height:600,mobile:false});
    const glasses=await glassesContext.newPage();
    await glasses.goto(base+'/glasses');await glasses.locator('#main .guided-actions .primary').waitFor();
    await glasses.waitForFunction(()=>document.activeElement?.matches('#main .guided-actions .primary'));
    const search=phone.locator('#dashboard-search');await search.tap();await search.type('sesa');
    await sleep(2100);// no keystroke for 2 s: polling continues while search keeps focus
    const recipeGets=count(phoneRequests,'GET /api/recipes');
    // Five pinches reach the wait for the water; a sixth would only open
    // Details there (one food rule: the water button waits to be chosen).
    for(let pinch=0;pinch<5;pinch++){
      const saved=glasses.waitForResponse(response=>new URL(response.url()).pathname==='/api/session'&&response.request().method()==='PUT');
      await glasses.keyboard.press('Enter');assert.equal((await saved).status(),200);await sleep(250);
    }
    await phone.waitForFunction(()=>/Cooking on your glasses/.test(document.querySelector('[data-glasses-status]')?.textContent||''),null,{timeout:6000});
    const glassesHeading=(await glasses.locator('[data-checklist-state="current"] .guided-label').innerText()).trim();
    await phone.waitForFunction(label=>(document.querySelector('[data-glasses-now]')?.textContent||'').includes('Now: '+label),glassesHeading,{timeout:6000});
    assert.equal(await search.inputValue(),'sesa','Search text kept');
    assert.equal(await search.evaluate(node=>node===document.activeElement),true,'Search keeps focus through the update');
    assert.equal(count(phoneRequests,'GET /api/recipes')-recipeGets,0,'Five glasses pinches cause no recipe-list downloads');
    pass(`status card follows the glasses within one poll while search is focused ("Now: ${glassesHeading}"); 5 pinches → 0 GET /api/recipes`);
    await phone.locator('#dashboard-search').fill('');

    // ---------- The glasses' words on the phone: waiting, then overdue ----------
    await placeCook(noodleCook({waitingOnWater:true}));
    await glasses.reload();await glasses.locator('[data-checklist-state="current"]').waitFor();
    await phone.waitForFunction(()=>/Waiting: Water is boiling/.test(document.querySelector('[data-glasses-now]')?.textContent||''),null,{timeout:6000});
    assert.match(await card.textContent(),/Now: Water heating/);
    assert.equal((await glasses.locator('[data-checklist-state="current"] .guided-label').innerText()).trim(),'Water heating');
    assert.match(await glasses.locator('.food-status-confirm').first().innerText(),/Water is boiling/);
    pass('waiting on the water: phone "Now: Water heating · Waiting: Water is boiling" matches the glasses heading and rail');
    await placeCook(noodleCook({noodlesAgo:20}));
    await phone.waitForFunction(()=>/Next: Add the greens · in 0:/.test(document.querySelector('[data-glasses-now]')?.textContent||''),null,{timeout:6000});
    // Timer chip contrast: sample the chip's own pixels behind its text.
    const chip=card.locator('.dashboard-food-timers li').first();await chip.waitFor();
    const chipPixels=await phone.evaluate(async b64=>{const img=new Image();img.src='data:image/png;base64,'+b64;await img.decode();const canvas=document.createElement('canvas');canvas.width=img.width;canvas.height=img.height;const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);const data=ctx.getImageData(0,0,canvas.width,canvas.height).data;const counts=new Map();for(let i=0;i<data.length;i+=4){const key=[data[i]>>2,data[i+1]>>2,data[i+2]>>2].join(',');counts.set(key,(counts.get(key)||0)+1);}return [...counts.entries()].sort((a,b)=>b[1]-a[1])[0][0].split(',').map(v=>Number(v)*4+2);},(await chip.screenshot()).toString('base64'));
    const chipText=(await chip.evaluate(el=>getComputedStyle(el).color)).match(/\d+/g).slice(0,3).map(Number);
    observed.timerChipContrast=Number(contrast(chipText,chipPixels).toFixed(2));
    assert.ok(observed.timerChipContrast>=4.5,`Timer chip contrast ${observed.timerChipContrast}:1 is at least 4.5:1`);
    assert.ok(parseFloat(await chip.evaluate(el=>getComputedStyle(el).fontSize))>=15,'Timer chip text is at least 15 px');
    assert.ok(parseFloat(await card.locator('.dashboard-now-line').evaluate(el=>getComputedStyle(el).fontSize))>=15,'"Now:" is at least 15 px');
    pass(`food timer chip contrast ${observed.timerChipContrast}:1 (≥ 4.5), 15 px+`);
    await placeCook(noodleCook({noodlesAgo:52}));
    await glasses.reload();await glasses.locator('[data-checklist-state="current"]').waitFor();
    await phone.waitForFunction(()=>!!document.querySelector('.dashboard-food-timers li.is-overdue')&&/Now: Add the greens/.test(document.querySelector('[data-glasses-now]')?.textContent||''),null,{timeout:6000});
    assert.doesNotMatch(await card.locator('[data-glasses-now]').innerText(),/Next:/,'A due handoff is the current action, not a Next');
    assert.equal((await glasses.locator('[data-checklist-state="current"] .guided-label').innerText()).trim(),'Add the greens');
    assert.match(await card.locator('[data-glasses-now]').innerText(),/Now: Add the greens/);
    assert.match(await card.locator('.dashboard-food-timers li.is-overdue').innerText(),/Noodles in the pot[\s\S]*→ Greens in/);
    assert.match(await card.textContent(),/5\s*of 11 steps done/);
    await shot(phone,'phone-status-overdue');await shot(glasses,'glasses-overdue');
    pass('overdue noodles: phone "Now: Add the greens", chip "→ Greens in" (once) — the same words as the glasses');
    // A tick from the phone a moment before a pinch: the glasses apply the
    // pinch on top of the newer session instead of refusing it.
    await glasses.waitForFunction(()=>document.activeElement?.matches('#main .guided-actions .primary'));
    const pinchStatuses=[];const onPinch=response=>{if(new URL(response.url()).pathname==='/api/session'&&response.request().method()==='PUT')pinchStatuses.push(response.status());};
    glasses.on('response',onPinch);
    {const current=await getSession();current.recipes[NOODLES].checkedIngredients=[0];await putSession(current);}
    await glasses.keyboard.press('Enter');
    for(let wait=0;wait<40&&!pinchStatuses.includes(200);wait++)await sleep(100);
    glasses.off('response',onPinch);observed.pinchAfterTickStatuses=pinchStatuses;
    assert.deepEqual(pinchStatuses,[409,200],'The refused pinch is applied once on the newer session');
    saved=await getSession();
    assert.equal(saved.recipes[NOODLES].cook.steps[4].completedAt!==null,true,'The pinch (Greens in) is saved');
    assert.deepEqual(saved.recipes[NOODLES].checkedIngredients,[0],'The phone tick is kept');
    assert.doesNotMatch(await glasses.locator('#toast').innerText(),/other screen/,'No conflict message');
    pass('a phone tick just before a pinch: the glasses save the pinch on the newer session (409 → 200), tick kept, no conflict toast');
    await placeCook(noodleCook({noodlesAgo:52}));
    {const current=await getSession();current.recipes[NOODLES].checkedIngredients=[];await putSession(current);}
    await phone.waitForFunction(()=>/5\s*of 11 steps done/.test(document.querySelector('[data-glasses-progress]')?.textContent||''),null,{timeout:6000});
    // The card title opens the recipe; Glasses preview is a quiet link.
    assert.equal(await card.locator('[data-action="preview-glasses"]').innerText(),'Glasses preview');
    await card.locator('.dashboard-resume-title').tap();await phone.locator('#main [data-action="start-on-glasses"]').waitFor();
    assert.equal(new URL(phone.url()).searchParams.get('recipe'),NOODLES);assert.equal(new URL(phone.url()).searchParams.get('intro'),'1');
    assert.equal(await phone.locator('#main [data-action="start-on-glasses"]').innerText(),'Start again from step 1');
    assert.match(await phone.locator('.overview-heading .eyebrow').innerText(),/cooking on your glasses/i);
    pass('card title opens the recipe page; its Start reads "Start again from step 1"');

    // ---------- Starting never wipes progress silently ----------
    let beforeCook=(await getSession()).recipes[NOODLES].cook;
    const putsKeep=count(phoneRequests,'PUT /api/session');
    await phone.locator('#main [data-action="start-on-glasses"]').tap();
    await phone.locator('#modal-title').filter({hasText:'Start again from step 1?'}).waitFor();
    assert.match(await phone.locator('#modal-content').innerText(),/Your progress \(5 of 11 steps done\) will be replaced/);
    assert.equal(await phone.evaluate(()=>document.activeElement?.dataset.action),'close-dialog','The safe choice has focus');
    await phone.locator('#modal-content [data-action="close-dialog"]').tap();await phone.locator('#modal').waitFor({state:'hidden'});
    // Closing drops the dialog's history entry (a same-page Back); let it land.
    await phone.waitForFunction(()=>!history.state?.miseDialog);
    assert.equal(new URL(phone.url()).searchParams.get('recipe'),NOODLES,'Keep stays on the recipe');
    assert.equal(count(phoneRequests,'PUT /api/session'),putsKeep,'Keep writes nothing');
    assert.deepEqual((await getSession()).recipes[NOODLES].cook,beforeCook,'Keep leaves the cook as it was');
    const afterKeep=phone.locator('#main [data-action="start-on-glasses"]');
    assert.equal(await afterKeep.isEnabled(),true,'Start is usable again after Keep');assert.equal(await afterKeep.innerText(),'Start again from step 1');
    pass('Start over a cook with progress asks first; Keep writes nothing');
    // Replace from another recipe: the replaced cook stays saved but is no longer in progress.
    const other=recipesList.find(recipe=>recipe.id!==NOODLES&&recipe.steps.some(step=>step.video)&&recipe.flowVersion!==2);
    await phone.goto(base+'/?recipe='+encodeURIComponent(other.id)+'&intro=1');await phone.locator('#main [data-action="start-on-glasses"]').waitFor();
    await phone.locator('#main [data-action="start-on-glasses"]').tap();
    await phone.locator('#modal-title').filter({hasText:'Replace the cook in progress?'}).waitFor();
    assert.match(await phone.locator('#modal-content').innerText(),/now: Add the greens/,'The replace dialog names the glasses action in the same words');
    assert.match(await phone.locator('#modal-content').innerText(),/stops where it is \(5 of 11 steps done\)[\s\S]*begins at step 1/);
    assert.doesNotMatch(await phone.locator('#modal-content').innerText(),/stays saved/,'No promise of a cook that cannot be resumed');
    const putsReplace=count(phoneRequests,'PUT /api/session');
    await phone.locator('#modal-content [data-action="confirm-start-on-glasses"]').tap();
    await phone.locator('.dashboard-resume[data-glasses-cook]').waitFor();
    assert.equal(count(phoneRequests,'PUT /api/session')-putsReplace,1,'Replace saves once');
    saved=await getSession();
    assert.equal(saved.activeRecipeId,other.id);
    assert.ok(Number.isFinite(saved.recipes[NOODLES].cook.abandonedAt),'The replaced cook is marked set aside');
    assert.equal(saved.recipes[NOODLES].cook.steps.filter(step=>step.completedAt!==null).length,5,'…and keeps its progress');
    assert.equal(await phone.locator('.dashboard-resume[data-saved-cook]').count(),0,'No saved-cook card for a replaced cook');
    await phone.locator('.dashboard-filters [data-filter="started"]').tap();
    assert.equal(await phone.locator(`#dashboard-results [data-id="${NOODLES}"]`).count(),0,'A replaced cook is not In progress');
    await phone.locator('.dashboard-filters [data-filter="all"]').tap();
    pass('replacing a cook keeps its record (abandonedAt) and it stops showing as In progress');
    // The replaced recipe is not offered as saved anywhere: its page reads as
    // a fresh recipe and Start just starts (no "saved progress" dialog).
    await phone.goto(base+'/?recipe='+NOODLES+'&intro=1');await phone.locator('#main [data-action="start-on-glasses"]').waitFor();
    assert.equal(await phone.evaluate(()=>document.activeElement===document.body),true,'Opening an address directly moves no focus (no outline on the title)');
    assert.doesNotMatch(await phone.locator('#main').innerText(),/Saved cook|keep running/i);
    assert.equal(await phone.locator('#main [data-action="start-on-glasses"]').innerText(),'Start on glasses');
    const putsRestart=count(phoneRequests,'PUT /api/session');
    await phone.locator('#main [data-action="start-on-glasses"]').tap();
    await phone.locator('.dashboard-resume[data-glasses-cook]').waitFor();
    assert.equal(await phone.locator('#modal').isVisible(),false,'No dialog for a set-aside cook');
    assert.equal(count(phoneRequests,'PUT /api/session')-putsRestart,1);
    saved=await getSession();assert.equal(saved.activeRecipeId,NOODLES);assert.equal(saved.recipes[NOODLES].cook.steps.filter(step=>step.completedAt!==null).length,0);
    pass('a replaced cook is not called saved: its page says "Start on glasses" and Start begins at step 1 with no dialog');
    // Pending state: at 1.2 s latency a second tap sends nothing extra.
    const fresh=recipesList.find(recipe=>![NOODLES,other.id].includes(recipe.id)&&recipe.steps.some(step=>step.video));
    await phone.goto(base+'/?recipe='+encodeURIComponent(fresh.id)+'&intro=1');await phone.locator('#main [data-action="start-on-glasses"]').waitFor();
    await phone.route(base+'/api/session',async route=>{await sleep(1200);await route.continue();});
    const beforeSlow=[...phoneRequests].length;
    const freshStart=phone.locator('#main [data-action="start-on-glasses"]');
    await freshStart.tap();
    await phone.waitForFunction(()=>{const button=document.querySelector('#main [data-action="start-on-glasses"]');return !!button&&button.disabled&&/Sending to your glasses/.test(button.textContent);},null,{timeout:100});
    await phone.locator('#main [data-action="start-on-glasses"]').evaluate(button=>button.click());
    await phone.locator('.dashboard-resume[data-glasses-cook]').waitFor({timeout:8000});
    const slowRequests=phoneRequests.slice(beforeSlow);
    assert.equal(count(slowRequests,'GET /api/session'),1,'One check');assert.equal(count(slowRequests,'PUT /api/session'),1,'One save');
    assert.doesNotMatch(await phone.locator('#toast').innerText(),/Saving the last change/);
    await phone.unroute(base+'/api/session');
    assert.equal((await getSession()).activeRecipeId,fresh.id);
    pass('Start shows "Sending to your glasses…" within 100 ms; a second tap at 1.2 s latency sends nothing extra (1 GET, 1 PUT)');
    // A replace dialog left open while another screen starts a different cook:
    // confirming asks again with the cook that is on the glasses now.
    await placeCook(noodleCook({noodlesAgo:52}));
    await phone.goto(base+'/?recipe='+encodeURIComponent(other.id)+'&intro=1');await phone.locator('#main [data-action="start-on-glasses"]').waitFor();
    await phone.locator('#main [data-action="start-on-glasses"]').tap();
    await phone.locator('#modal-title').filter({hasText:'Replace the cook in progress?'}).waitFor();
    assert.match(await phone.locator('#modal-content').innerText(),new RegExp(noodles.title.slice(0,8)));
    {const now=Date.now(),current=await getSession();const freshCook=startCookStep(createCook(fresh,now),0,now+100);
      current.recipes[NOODLES].cook.abandonedAt=now;current.activeRecipeId=fresh.id;current.recipes[fresh.id]={...(current.recipes[fresh.id]||{stepIndex:0,completed:[],checkedIngredients:[]}),cook:freshCook,completed:[],stepIndex:0};await putSession(current);}
    const putsStale=count(phoneRequests,'PUT /api/session');
    await phone.locator('#modal-content [data-action="confirm-start-on-glasses"]').tap();
    await phone.locator('#modal-content .form-error').filter({hasText:'Your kitchen changed while this was open'}).waitFor();
    assert.equal(count(phoneRequests,'PUT /api/session'),putsStale,'Nothing was saved');
    const modalText=(await phone.locator('#modal-content').innerText()).toLowerCase();
    assert.ok(modalText.includes(`cooking ${fresh.title.slice(0,6).toLowerCase()}`),`The dialog now names the cook on the glasses (${modalText.slice(0,120)})`);
    assert.equal((await getSession()).activeRecipeId,fresh.id,'The newer cook is untouched');
    await phone.locator('#modal-content [data-action="close-dialog"]').tap();await phone.locator('#modal').waitFor({state:'hidden'});
    {const current=await getSession();current.recipes[fresh.id].cook.abandonedAt=Date.now();await putSession(current);}
    pass('a replace dialog that went stale (another screen started a cook) asks again with the current cook; nothing is replaced unseen');
    // A saved cook with no live cook on the glasses (e.g. from an older
    // session): the card offers Start again and a quiet Discard (one save,
    // survives reload).
    const now=Date.now();
    await placeCook(startCookStep(createCook(noodles,now),0,now+500),{active:false});
    {const current=await getSession();current.activeRecipeId=null;await putSession(current);}
    await phone.goto(base);const savedCard=phone.locator('.dashboard-resume[data-saved-cook]');await savedCard.waitFor();
    assert.match(await savedCard.textContent(),/Saved cook · not on your glasses/);
    assert.match(await savedCard.textContent(),/Start again from step 1/);
    const putsDiscard=count(phoneRequests,'PUT /api/session');
    const discarded=phone.waitForResponse(response=>new URL(response.url()).pathname==='/api/session'&&response.request().method()==='PUT');
    await savedCard.locator('[data-action="discard-cook"]').tap();
    await phone.locator('#modal-title').filter({hasText:'Discard this saved cook?'}).waitFor();
    assert.equal(await phone.evaluate(()=>document.activeElement?.textContent),'Cancel','Cancel has focus');
    assert.equal(count(phoneRequests,'PUT /api/session'),putsDiscard,'Opening Discard writes nothing');
    await phone.locator('#modal-content [data-action="confirm-discard-cook"]').tap();assert.equal((await discarded).status(),200);await savedCard.waitFor({state:'detached'});
    assert.equal(count(phoneRequests,'PUT /api/session')-putsDiscard,1,'Discard saves once');
    assert.ok(Number.isFinite((await getSession()).recipes[NOODLES].cook.abandonedAt));
    // The closed dialog drops its history entry with an asynchronous
    // history.back(); a reload before that lands is aborted by it.
    await phone.waitForFunction(()=>!history.state?.miseDialog);await sleep(200);
    await phone.reload();await phone.locator('#dashboard-search').waitFor();
    assert.equal(await phone.locator('.dashboard-resume[data-saved-cook]').count(),0,'Discard survives a reload');
    pass('a saved cook with no live cook on the glasses offers Start again and Discard; Discard asks first, is one save and survives reload');

    // ---------- Ticks save reliably ----------
    await phone.goto(base+'/?recipe='+encodeURIComponent(other.id)+'&intro=1');await phone.locator('#main [data-action="ingredient"]').first().waitFor();
    await phone.route(base+'/api/session',async route=>{if(route.request().method()==='PUT')await sleep(700);await route.continue();});
    const ingredient=index=>phone.locator(`#main [data-action="ingredient"][data-index="${index}"]`);
    for(const index of [0,1,2]){await ingredient(index).tap();assert.equal(await ingredient(index).getAttribute('aria-pressed'),'true');await sleep(150);}
    for(let wait=0;wait<40&&JSON.stringify((await getSession()).recipes[other.id]?.checkedIngredients)!=='[0,1,2]';wait++)await sleep(100);
    assert.deepEqual((await getSession()).recipes[other.id].checkedIngredients,[0,1,2],'All three quick ticks are saved');
    for(const index of [0,1,2])assert.equal(await ingredient(index).getAttribute('aria-pressed'),'true','Ticks never revert');
    await phone.unroute(base+'/api/session');
    // Another screen saves first; the same tick is re-applied on the newer session.
    const bumped=await getSession();await putSession({...bumped,notes:{...bumped.notes,[other.id]:'other screen'}});
    await ingredient(3).tap();
    for(let wait=0;wait<30&&!(await getSession()).recipes[other.id].checkedIngredients.includes(3);wait++)await sleep(100);
    saved=await getSession();
    assert.deepEqual(saved.recipes[other.id].checkedIngredients,[0,1,2,3]);assert.equal(saved.notes[other.id],'other screen','The other screen’s save is kept');
    assert.equal(await phone.locator('#toast').isVisible(),false,'No error for a tick retried after another screen’s save');
    pass('ticks: 3 quick taps at 700 ms latency all save and never revert; a tick after another screen’s save is retried with no error');
    // Offline: one plain message that names the item; the tick reverts.
    await phone.route(base+'/api/session',route=>route.request().method()==='PUT'?route.abort():route.continue());
    await ingredient(4).tap();
    await phone.locator('#toast').filter({hasText:'wasn’t saved'}).waitFor();
    const offlineToast=await phone.locator('#toast').innerText();
    assert.doesNotMatch(offlineToast,/Failed to fetch/);assert.match(offlineToast,new RegExp(other.ingredients[4].slice(0,12).replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
    assert.equal(await ingredient(4).getAttribute('aria-pressed'),'false','The failed tick reverts');
    await phone.unroute(base+'/api/session');
    pass(`offline tick: one plain toast naming the item ("${offlineToast.slice(0,60)}…"), no "Failed to fetch"`);
    // Polling recovers: the first good check clears the warning.
    await phone.goto(base);await phone.locator('#dashboard-search').waitFor();
    await phone.route(base+'/api/session',route=>route.abort());
    await phone.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await phone.locator('#connection.error').waitFor({timeout:6000});
    await phone.unroute(base+'/api/session');
    await phone.waitForFunction(()=>!document.querySelector('#connection').classList.contains('error'),null,{timeout:6000});
    assert.match(await phone.locator('#connection').textContent(),/Back online/);
    pass('connection warning clears on the first good check, with no write');
    // Opening a lower card lands at the top with focus on the heading.
    const lowCard=phone.locator('#dashboard-results [data-action="select-recipe"]').last();
    await lowCard.scrollIntoViewIfNeeded();assert.ok(await phone.evaluate(()=>scrollY)>800);
    await lowCard.tap();await phone.locator('#main [data-action="start-on-glasses"]').waitFor();
    assert.equal(await phone.evaluate(()=>scrollY),0);assert.equal(await phone.evaluate(()=>document.activeElement?.matches('#main h1')),true);
    pass('the last card opens its recipe at the top with focus on the heading');
    await phoneContext.close();

    // ---------- 320 px: no sideways scrolling ----------
    const narrowContext=await newContext({width:320,height:568,mobile:true});const narrow=await narrowContext.newPage();
    for(const url of [base,base+'/?recipe='+NOODLES+'&intro=1',base+'/?recipe='+NOODLES+'&intro=1&shop=1']){
      await narrow.goto(url);await narrow.locator('#main h1').waitFor();await sleep(300);
      await noOverflow(narrow,`320 px ${url}`);
    }
    await narrow.goto(base+'/?recipe='+NOODLES+'&intro=1');await narrow.locator('#main [data-action="start-on-glasses"]').waitFor();
    await inViewport(narrow.locator('#main [data-action="start-on-glasses"]'),'320×568: Start on glasses');
    await shot(narrow,'phone-320-overview');
    await narrowContext.close();pass('320×568: dashboard, recipe and Shop & prep fit without sideways scrolling; Start stays on screen');

    // ---------- Laptop 1440×900 (and 1280×720): keyboard, first screen ----------
    for(const [width,height] of [[1280,720],[1440,900]]){
      const context=await newContext({width,height,mobile:false});const page=await context.newPage();
      await page.goto(base+'/?recipe='+NOODLES+'&intro=1');await page.locator('#main [data-action="start-on-glasses"]').waitFor();await sleep(300);
      await inViewport(page.locator('#main [data-action="start-on-glasses"]'),`${width}×${height}: Start on glasses`);
      await inViewport(page.locator('.overview-credit'),`${width}×${height}: source credit`);
      await noOverflow(page,`${width} recipe page`);
      if(width===1440){
        await shot(page,'laptop-overview');
        // Tab from the heading to Start.
        await page.locator('#main h1').focus();let tabs=0;
        while(tabs<15){await page.keyboard.press('Tab');tabs++;if(await page.evaluate(()=>document.activeElement?.dataset.action==='start-on-glasses'))break;}
        observed.tabsHeadingToStart=tabs;assert.ok(tabs<=6,`Tab from the heading reaches Start in ${tabs} presses (≤ 6)`);
        // Servings keyboard: from 2, Fewer ×3 ends at 1; from 3, More ×14 ends at 12.
        const value=()=>page.locator('#main [data-servings-value]').innerText();
        const output=await page.locator('#main [data-servings-value]').elementHandle();
        await page.locator('#main [data-action="servings-down"]').focus();
        for(let press=0;press<3;press++)await page.keyboard.press('Enter');
        assert.equal(await value(),'1');
        assert.equal(await output.evaluate(node=>node.isConnected&&node===document.querySelector('#main [data-servings-value]')),true,'The servings value is the same element after presses');
        await page.locator('#main [data-action="servings-up"]').focus();
        await page.keyboard.press('Enter');await page.keyboard.press('Enter');assert.equal(await value(),'3');
        for(let press=0;press<14;press++)await page.keyboard.press('Enter');
        assert.equal(await value(),'12');
        assert.equal(await page.evaluate(()=>document.activeElement?.dataset.action),'servings-up','Focus stays on More at 12');
        pass(`laptop keyboard: heading → Start in ${tabs} Tab presses; servings Enter ×3 from 2 → 1, ×14 from 3 → 12`);
        // The caption speaks to a mouse on a laptop.
        assert.equal(await page.locator('.caption-pointer').isVisible(),true);
        // Skip link.
        await page.goto(base);await page.locator('#dashboard-search').waitFor();await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(()=>document.activeElement?.className),'skip-link');
        await page.keyboard.press('Enter');assert.equal(await page.evaluate(()=>document.activeElement?.id),'main');
        pass('skip link is the first Tab stop and moves focus to the main content');
        // An unknown recipe address shows the dashboard and says so.
        await page.goto(base+'/?recipe=does-not-exist&intro=1');await page.locator('#dashboard-search').waitFor();
        await page.locator('#toast').filter({hasText:'That recipe isn’t available'}).waitFor();
        assert.equal(new URL(page.url()).searchParams.has('recipe'),false);
        pass('unknown recipe address: dashboard, "That recipe isn’t available", no other recipe opened');
        // A kitchen that fails: one "Try again", focus on the heading.
        await page.route(base+'/api/recipes',route=>route.fulfill({status:500,contentType:'text/plain',body:'Internal Server Error'}));
        await page.goto(base);await page.locator('#main h1').filter({hasText:'Your kitchen isn’t available'}).waitFor();
        assert.equal(await page.locator('[data-action="retry"]').count(),1);
        assert.equal(await page.evaluate(()=>document.activeElement?.matches('#main h1')),true);
        assert.doesNotMatch(await page.locator('#main').innerText(),/Internal Server Error|Failed to fetch/);
        await page.unroute(base+'/api/recipes');
        await page.locator('[data-action="retry"]').click();await page.locator('#dashboard-search').waitFor();
        pass('failed kitchen: plain words, one "Try again" (which works), focus on the heading');
      }
      await context.close();
    }
    // ---------- Closed kitchen: closing sign-in without a key ----------
    {
      const closed=await startServer(temporary,{open:false,name:'closed'});
      try{
        const context=await newContext({width:390,height:844,mobile:true});const page=await context.newPage();
        await page.goto(closed.base);await page.locator('#login-form').waitFor();
        await page.locator('#close-modal').tap();await page.locator('#modal').waitFor({state:'hidden'});
        await page.locator('#main h1').filter({hasText:'Your kitchen needs its key'}).waitFor();
        assert.doesNotMatch(await page.locator('#main').innerText(),/Getting your recipes ready/);
        await page.locator('#main [data-action="sign-in"]').tap();await page.locator('#access-key').fill('test-key');
        await page.locator('#login-form [type="submit"]').tap();await page.locator('#dashboard-search').waitFor();
        await context.close();
        pass('closed kitchen: closing sign-in without a key shows "Your kitchen needs its key" with Enter key, which opens the kitchen');
      }finally{await stopServer(closed.server);}
    }
    assert.deepEqual(errors,[],'No browser exceptions');pass('no browser exceptions');
    console.log(JSON.stringify({isolatedDatabase:true,passed:passed.length,observed,outputDir},null,2));
  }finally{
    try{if(browser)await browser.close();}finally{try{await stopServer(kitchen?.server);}finally{fs.rmSync(temporary,{recursive:true,force:true});}}
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
