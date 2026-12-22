// Glasses load time: the glasses never download the whole recipe library.
//
// Phone-led /glasses waits idle with no recipe request; "Start on glasses"
// (and replacing that cook) makes the glasses fetch just the started recipe
// from /api/recipes/{id}. The saved ?recipe= route, practice and the guided
// tour read only their recipe; the glasses' Recipes menu reads the library on
// demand. The phone dashboard still loads the full, gzip-compressed library.
// ?debug=input pins a "loaded in … · N requests · … KB" line.
//
// Download everything: idle phone-led glasses with a clip cache
// read /api/recipes once, after the idle screen is drawn, to download every
// recipe's clips (tests/download-all-ui.cjs). This suite runs the streaming
// path (stream-only.cjs: no clip cache), so that read never happens here and
// the startup guarantees below (no library read to show the idle screen or
// a started recipe; ?recipe=, practice and the tour read only their recipe)
// are unchanged.
//
// Isolation: a disposable SQLite database on a random port without a key
// (local kitchen); every remote request (including clips) is blocked.
// Screenshots go only to $MISE_TEST_OUTPUT.
const {chromium}=require('playwright');
const {streamingOnly}=require('./stream-only.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const {spawn}=require('node:child_process');
const {once}=require('node:events');

const appRoot=path.resolve(__dirname,'..');
const sleep=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
const NOODLES='fixture-noodle-bowl',DEMO='banana-pancakes';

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
  Object.assign(env,{MISE_DB_PATH:path.join(temporary,'fastload.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
  const server=spawn(path.join(appRoot,'.venv/bin/python'),['tests/serve_fixtures.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
  let serverError=null,log='';
  server.on('error',error=>{serverError=error;});
  for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{log=(log+chunk.toString()).slice(-12000);});
  for(let attempt=0;attempt<150;attempt++){
    if(serverError)throw serverError;
    if(server.exitCode!==null)throw new Error(`Test server exited: ${log}`);
    try{if((await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok)return {server,base};}catch{}
    await sleep(100);
  }
  await stopServer(server);
  throw new Error(`Test server did not become ready: ${log}`);
}

(async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-fastload-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||temporary;
  let kitchen,browser,failurePage=null;
  const passed=[],observed={},errors=[];
  try{
    kitchen=await startServer(temporary);
    const base=kitchen.base;
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
    const shot=async(page,name)=>{if(process.env.MISE_TEST_OUTPUT){fs.mkdirSync(outputDir,{recursive:true});await page.screenshot({path:path.join(outputDir,name)});}};
    // Every same-origin /api/ response a page receives, with its wire size.
    const record=page=>{
      const seen=[];
      page.on('pageerror',error=>errors.push(String(error)));
      page.on('requestfinished',async request=>{
        const url=new URL(request.url());
        if(url.origin!==base||!url.pathname.startsWith('/api/'))return;
        const response=await request.response();
        let bytes=null;try{bytes=(await request.sizes()).responseBodySize;}catch{}
        seen.push({method:request.method(),path:decodeURIComponent(url.pathname),encoding:response?.headers()['content-encoding']||'identity',bytes});
      });
      return seen;
    };
    const library=seen=>seen.filter(entry=>entry.method==='GET'&&entry.path==='/api/recipes');
    const single=seen=>seen.filter(entry=>entry.method==='GET'&&entry.path.startsWith('/api/recipes/')).map(entry=>entry.path.slice('/api/recipes/'.length));
    const newContext=async options=>{
      const context=await browser.newContext(options);
      context.setDefaultTimeout(15000);
      await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
      return context;
    };
    const glassesContext=await newContext({viewport:{width:600,height:600},reducedMotion:'reduce'});
    const phoneContext=await newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const loaded=page=>page.waitForFunction(()=>!!document.body.dataset.loadedAt);
    const mainButton='#main .guided-actions .primary';

    // ---------- phone-led glasses: idle with no recipe request ----------
    const glasses=await glassesContext.newPage();failurePage=glasses;
    const glassesSeen=record(glasses);
    await glasses.goto(base+'/glasses');
    await glasses.locator('#main .glasses-idle').waitFor();
    await sleep(2000); // at least one idle poll
    assert.deepEqual(library(glassesSeen),[],'Idle glasses never read the library');
    assert.deepEqual(single(glassesSeen),[],'Idle glasses read no recipe at all');
    assert.ok(glassesSeen.some(entry=>entry.path==='/api/session'),'They read the session');
    passed.push('phone-led /glasses waits idle after reading only /api/status and /api/session');

    // ---------- the dashboard still loads the whole library, compressed ----------
    const phone=await phoneContext.newPage();
    const phoneSeen=record(phone);
    await phone.goto(base+'/');
    const cards=phone.locator('#dashboard-results [data-action="select-recipe"]');
    await cards.first().waitFor();
    await sleep(200);
    const phoneLibrary=library(phoneSeen);
    assert.equal(phoneLibrary.length,1,'The dashboard loads the library once');
    assert.equal(phoneLibrary[0].encoding,'gzip','The library arrives gzip-compressed');
    observed.dashboardLibraryWireBytes=phoneLibrary[0].bytes;
    assert.ok(await cards.count()>=10,'The dashboard lists the catalogue');
    passed.push(`the phone dashboard loads the full library (gzip, ${phoneLibrary[0].bytes} bytes on the wire)`);

    // ---------- Start on glasses: the glasses fetch just that recipe ----------
    const start=async(index,{replace=false}={})=>{
      await phone.locator('.topbar [data-action="dashboard-home"]').first().click();
      const card=cards.nth(index),id=await card.getAttribute('data-id');
      await card.click();
      await phone.locator('#main [data-action="start-on-glasses"]').click();
      // A replace waits for its save: the first start's identical toast can still be showing.
      if(replace){const put=phone.waitForResponse(r=>new URL(r.url()).pathname==='/api/session'&&r.request().method()==='PUT');await phone.locator('#modal-content [data-action="confirm-start-on-glasses"]').click();assert.equal((await put).status(),200);}
      await phone.locator('#toast').filter({hasText:'Starting on your glasses…'}).waitFor();
      return id;
    };
    const firstId=await start(0);
    let sentAt=Date.now();
    await glasses.locator(mainButton).waitFor({timeout:4000});
    observed.firstSwitchMs=Date.now()-sentAt;
    await sleep(150);
    assert.ok(await glasses.evaluate(()=>document.activeElement?.matches('#main .guided-actions .primary')),'Focus is on the main button');
    assert.deepEqual(single(glassesSeen),[firstId],'The glasses fetched only the started recipe');
    assert.deepEqual(library(glassesSeen),[]);
    await shot(glasses,'fastload-glasses-started.png');
    // One pinch starts the first step; the glasses' own save fetches nothing more.
    const pinch=glasses.waitForResponse(response=>new URL(response.url()).pathname==='/api/session'&&response.request().method()==='PUT');
    await glasses.keyboard.press('Enter');
    assert.equal((await pinch).status(),200);
    await sleep(4500); // a cooking poll
    assert.deepEqual(single(glassesSeen),[firstId],'Polling during the cook fetches no recipe again');
    passed.push(`Start on glasses: the glasses switched in ${observed.firstSwitchMs} ms fetching only /api/recipes/${firstId}, focus on the main button`);

    const secondId=await start(1,{replace:true});
    sentAt=Date.now();
    const saved=await (await fetch(base+'/api/session')).json();
    assert.equal(saved.activeRecipeId,secondId);
    // During a cook the glasses poll every 4 s.
    await glasses.waitForFunction(label=>{
      const current=document.querySelector('[data-checklist-state="current"]');
      return !!current&&current.textContent.includes(label)&&document.activeElement?.matches('#main .guided-actions .primary');
    },saved.recipes[secondId].cook.steps[0].label,{timeout:7000});
    observed.replaceSwitchMs=Date.now()-sentAt;
    const secondSeen=single(glassesSeen);
    assert.deepEqual(secondSeen,[firstId,secondId],'Replacing the cook fetched just the new recipe');
    assert.deepEqual(library(glassesSeen),[],'Still no library read on the glasses');
    observed.glassesApiResponses=glassesSeen.length;
    observed.glassesRecipeWireBytes=glassesSeen.filter(entry=>entry.path.startsWith('/api/recipes/')).map(entry=>({id:entry.path.slice(13),bytes:entry.bytes,encoding:entry.encoding}));
    passed.push(`replacing the cook from the phone makes the glasses fetch just the new recipe (${observed.replaceSwitchMs} ms)`);

    // ---------- saved ?recipe= route, practice and tour ----------
    for(const [label,route,expect,id=NOODLES] of [
      ['saved route',`/glasses?recipe=${NOODLES}`,'#main [data-action="guided-begin"], #main .guided-actions .primary'],
      ['practice',`/glasses?demo=1&speed=1&recipe=${NOODLES}`,mainButton],
      ['guided tour',`/glasses?preview=1&demo=1&tour=1&speed=1&recipe=${DEMO}`,'#main',DEMO],
    ]){
      const page=await glassesContext.newPage();failurePage=page;
      const seen=record(page);
      await page.goto(base+route);
      await loaded(page);
      await page.locator(expect).first().waitFor();
      await sleep(300);
      assert.deepEqual(library(seen),[],`${label}: no library read`);
      assert.deepEqual(single(seen),[id],`${label}: only its recipe`);
      const text=await page.locator('#main').innerText();
      assert.doesNotMatch(text,/No video recipes/,`${label}: a recipe is shown`);
      assert.match(text,id===DEMO?/HEAT/:/noodle|bowls/i,`${label}: shows its recipe`);
      passed.push(`${label}: fetched only /api/recipes/${id}`);
      await page.close();
    }

    // ---------- a ?recipe= link to another recipe; Recipes reads the library on demand ----------
    {
      const SOUP='tomato-soup';
      const page=await glassesContext.newPage();failurePage=page;
      const seen=record(page);
      await page.goto(`${base}/glasses?recipe=${SOUP}`);
      await loaded(page);
      await page.locator('#main [data-action="guided-begin"]').waitFor();
      await sleep(300);
      // The link replaces the active recipe at once, so the glasses no longer
      // fetch the one it replaces.
      assert.deepEqual(single(seen),[SOUP],'Just the link\'s recipe, not the active one it replaces');
      assert.deepEqual(library(seen),[],'No library read');
      assert.equal((await (await fetch(base+'/api/session')).json()).activeRecipeId,SOUP,'The link made its recipe active, as before');
      await page.locator('#choose-recipe').click();
      await page.locator('#modal-content [data-action="select-recipe"]').first().waitFor();
      assert.ok(await page.locator('#modal-content [data-action="select-recipe"]').count()>=10,'The Recipes menu lists the library');
      assert.equal(library(seen).length,1,'Recipes reads the library once, on demand');
      await shot(page,'fastload-recipes-menu.png');
      await page.locator('#close-modal').click();
      passed.push(`?recipe=${SOUP} while ${NOODLES} is active fetches just ${SOUP}; the Recipes menu reads the library on demand`);

      // A catalogue edit reaches the glasses with the next session revision,
      // as the library re-read did: via a 409 conflict and via a poll.
      const editRecipe=async(title,stepText)=>{
        const recipe=await (await fetch(`${base}/api/recipes/${SOUP}`)).json();
        recipe.title=title;recipe.steps[0].text=stepText;
        assert.equal((await fetch(`${base}/api/recipes/${SOUP}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(recipe)})).status,200);
      };
      const touchSession=async ingredient=>{
        const current=await (await fetch(base+'/api/session')).json();
        current.recipes[SOUP].checkedIngredients=[ingredient];
        assert.equal((await fetch(base+'/api/session',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(current)})).status,200);
      };
      const heading=()=>page.locator('#main h1').first().innerText();
      // 1. Polls are held back, so the glasses' own save meets a 409.
      const holdPolls=route=>route.request().method()==='GET'?route.abort():route.continue();
      await page.route('**/api/session',holdPolls);
      await editRecipe('Conflict Edited Title','CONFLICT EDITED STEP ZERO');
      await touchSession(0);
      const conflict=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/session'&&response.request().method()==='PUT');
      await page.locator('#main [data-action="guided-begin"]').click();
      assert.equal((await conflict).status(),409);
      await page.waitForFunction(()=>/conflict edited title/i.test(document.querySelector('#main h1')?.textContent||''),null,{timeout:4000});
      await page.unroute('**/api/session',holdPolls);
      // 2. A cook started on the glasses copies the edited recipe.
      const begin=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/session'&&response.request().method()==='PUT');
      await page.locator('#main [data-action="guided-begin"]').click();
      assert.equal((await begin).status(),200);
      let cook=(await (await fetch(base+'/api/session')).json()).recipes[SOUP].cook;
      assert.equal(cook?.steps?.[0]?.text,'CONFLICT EDITED STEP ZERO','The glasses cook copies the edited recipe');
      // 3. During that cook, an edit plus another screen's change reaches the heading by poll.
      await editRecipe('Poll Edited Title','POLL EDITED STEP ZERO');
      await touchSession(1);
      await page.waitForFunction(()=>/poll edited title/i.test(document.querySelector('#main h1')?.textContent||''),null,{timeout:7000});
      observed.editedHeading=await heading();
      await shot(page,'fastload-edited-recipe.png');
      passed.push('a recipe edit reaches the glasses on the next revision (409 and poll), and a glasses-started cook copies the edited steps');
      await page.close();
    }

    // ---------- ?debug=input: load time, requests, bytes ----------
    {
      const page=await glassesContext.newPage();failurePage=page;
      await page.goto(`${base}/glasses?debug=input&recipe=${NOODLES}`);
      await loaded(page);
      await page.waitForFunction(()=>/loaded in/.test(document.querySelector('.input-debug')?.textContent||''));
      const line=(await page.locator('.input-debug').textContent()).split('\n')[0];
      assert.match(line,/^loaded in \d+\.\d s · \d+ requests · \d+ KB/);
      observed.debugLine=line;
      await page.locator('#main [data-action="guided-begin"], #main .guided-actions .primary').first().focus();
      await page.keyboard.press('Tab');
      await sleep(100);
      assert.equal((await page.locator('.input-debug').textContent()).split('\n')[0],line,'The load line stays pinned above the event log');
      await shot(page,'fastload-debug-line.png');
      passed.push(`?debug=input pins "${line}"`);
      await page.close();
    }

    assert.deepEqual(errors,[],'No page errors');
    console.log(JSON.stringify({isolatedDatabase:true,passed,observed,errors},null,2));
    console.log(`${passed.length} fast-load checks passed`);
  }catch(error){
    if(failurePage&&!failurePage.isClosed()){try{fs.mkdirSync(outputDir,{recursive:true});await failurePage.screenshot({path:path.join(outputDir,'fastload-failure.png')});console.error('Failure screenshot:',path.join(outputDir,'fastload-failure.png'));}catch{}}
    console.error(JSON.stringify({passed,observed,errors},null,2));
    throw error;
  }finally{
    try{if(browser)await browser.close();}finally{try{await stopServer(kitchen?.server);}finally{if(!process.env.MISE_TEST_OUTPUT)fs.rmSync(temporary,{recursive:true,force:true});}}
  }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
