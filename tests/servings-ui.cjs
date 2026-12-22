// Servings and Shop & prep: phone (390x844) and glasses (600x600) on one
// disposable kitchen.
//
// The phone's servings stepper updates the ingredient list live; Start on
// glasses at 4 servings saves the servings in the new cook; the glasses'
// amount line and Details show scaled amounts with "(for 4)" and the note
// that numbers in the instruction are for 2 servings; timers are unchanged.
// A cook saved without servings (an older cook) shows its amounts exactly as
// before. Shop & prep ticks survive a reload, are the same ingredient ticks as
// the overview checklist, and never change the cook. Practice ignores the
// phone's servings choice.
//
// Isolation: a disposable SQLite database on a random port, no kitchen key;
// every non-local request (the remote recipe clips) is blocked. Screenshots go
// only to $MISE_TEST_OUTPUT.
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
  Object.assign(env,{MISE_DB_PATH:path.join(temporary,'servings.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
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
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-servings-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||'';
  let kitchen,browser,failurePage=null;
  const passed=[],errors=[];
  const pass=name=>{passed.push(name);console.error('  ✓ '+name);};
  try{
    kitchen=await startServer(temporary);
    const base=kitchen.base;
    const session=async()=>(await fetch(base+'/api/session')).json();
    // Waits (from Node) until the kitchen has a newer revision: ticks are sent
    // about 300 ms after the last tap, so the session is read only once saved.
    const savedAfter=async previous=>{for(let attempt=0;attempt<100;attempt++){if((await session()).revision>previous)return;await sleep(50);}throw new Error('No save after revision '+previous);};
    const putSession=async state=>{const response=await fetch(base+'/api/session',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(state)});const body=await response.text();assert.equal(response.status,200,body);return JSON.parse(body);};
    const library=(await (await fetch(base+'/api/recipes')).json()).recipes;
    const noodles=library.find(recipe=>recipe.id==='fixture-noodle-bowl'),soup=library.find(recipe=>recipe.id==='fixture-lentil-soup');
    assert.ok(noodles&&soup,'test recipes present');
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
    const isolate=async context=>{
      context.setDefaultTimeout(15000);
      context.on('page',page=>{page.on('pageerror',error=>errors.push(String(error)));});
      await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
      return context;
    };
    const phoneContext=await isolate(await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:2}));
    const glassesContext=await isolate(await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce'}));
    const shot=async(page,name)=>{if(outputDir){fs.mkdirSync(outputDir,{recursive:true});await page.screenshot({path:path.join(outputDir,name),fullPage:true});}};
    const noSideways=async(page,label)=>assert.ok(await page.evaluate(()=>document.scrollingElement.scrollWidth<=innerWidth),`${label}: no sideways scroll`);
    const amountLine='#main [data-checklist-state="current"] .step-amount-line';

    // ---------- an older cook (no servings) looks exactly as before ----------
    const glasses=await glassesContext.newPage();failurePage=glasses;
    await glasses.goto(base+'/glasses');
    await glasses.locator('#main .glasses-idle').waitFor();
    const phone=await phoneContext.newPage();failurePage=phone;
    await phone.goto(base+'/');
    await phone.locator('#main .dashboard').waitFor();
    // A cook made the way every cook was made before this change.
    const legacyCook=await phone.evaluate(async id=>{const {createCook}=await import('/guided.js');const recipe=(await (await fetch('/api/recipes')).json()).recipes.find(item=>item.id===id);return createCook(recipe,Date.now());},soup.id);
    assert.equal('servings' in legacyCook,false);
    let state=await session();
    state.activeRecipeId=soup.id;state.recipes[soup.id]={stepIndex:0,completed:[],checkedIngredients:[],cook:legacyCook};
    state=await putSession(state);
    assert.deepEqual(state.recipes[soup.id].cook,legacyCook,'the older cook is stored unchanged');
    await glasses.locator(amountLine).waitFor();
    assert.equal((await glasses.locator(amountLine).innerText()).trim(),soup.steps[0].ingredients.join(' · '),'amounts exactly as written');
    assert.equal(await glasses.locator('.amount-servings-hint').count(),0);
    await glasses.locator('#main [data-action="guided-details"]').click();
    await glasses.locator('#modal[open] .details-amounts').waitFor();
    assert.equal((await glasses.locator('#modal .details-amounts').innerText()).trim(),soup.steps[0].ingredients.join(' · '));
    assert.equal(await glasses.locator('#modal .details-servings-note').count(),0,'no servings note for an older cook');
    await glasses.keyboard.press('Escape');await glasses.locator('#modal[open]').waitFor({state:'detached'}).catch(()=>{});
    pass('a cook saved without servings shows its amounts and Details exactly as before');

    // ---------- phone: the stepper updates the ingredient list live ----------
    await phone.goto(base+`/?recipe=${noodles.id}&intro=1`);
    const stepper=phone.locator('#main .servings-stepper');
    await stepper.waitFor();
    const value=phone.locator('#main [data-servings-value]');
    assert.equal(await value.innerText(),'2');
    const firstIngredient=phone.locator('#main .ingredient-preflight .ingredient-text').first();
    assert.equal(await firstIngredient.innerText(),'120 g dried noodles');
    assert.equal(await phone.locator('#main [data-servings-notes]').count(),0,'no notes at the recipe servings');
    // The stepper sits with Start on glasses and every control is thumb-sized.
    for(const control of await phone.locator('#main .servings-step').all()){const box=await control.boundingBox();assert.ok(box.width>=44&&box.height>=44,'stepper buttons ≥ 44 px');}
    const up=phone.locator('#main [data-action="servings-up"]');
    await up.click();assert.equal(await value.innerText(),'3');
    await up.click();assert.equal(await value.innerText(),'4');
    assert.equal(await firstIngredient.innerText(),'240 g dried noodles','ingredient list follows the stepper');
    assert.match(await phone.locator('#main .ingredient-preflight h2').innerText(),/for 4/);
    const notes=await phone.locator('#main [data-servings-notes]').innerText();
    assert.match(notes,/Amounts for 4 servings \(the recipe makes 2\)\./);
    assert.match(notes,/Cooking times are unchanged — larger batches may need longer; check the food\./);
    assert.equal(await phone.evaluate(()=>document.activeElement?.dataset?.action),'servings-up','focus stays on the stepper');
    const stepperBox=await stepper.boundingBox(),startBox=await phone.locator('#main [data-action="start-on-glasses"]').boundingBox();
    // On a phone the stepper and Start share the bar fixed to the bottom of the screen.
    assert.ok(Math.abs(startBox.y-stepperBox.y)<200&&startBox.y+startBox.height<=844&&stepperBox.y+stepperBox.height<=844,'stepper beside Start on glasses, both on screen');
    await noSideways(phone,'overview with stepper');
    await shot(phone,'servings-phone-overview.png');
    // Bounds: 1–12.
    const down=phone.locator('#main [data-action="servings-down"]');
    // At a bound the button stays focusable (aria-disabled) and presses change nothing.
    const atBound=button=>button.getAttribute('aria-disabled').then(value=>value==='true');
    for(let i=0;i<5;i++)if(!(await atBound(down)))await down.click();
    assert.equal(await value.innerText(),'1');assert.equal(await down.getAttribute('aria-disabled'),'true');
    await down.click({force:true});assert.equal(await value.innerText(),'1','a press at 1 changes nothing');
    for(let i=0;i<13;i++)if(!(await atBound(up)))await up.click();
    assert.equal(await value.innerText(),'12');assert.equal(await up.getAttribute('aria-disabled'),'true');
    for(let i=0;i<8;i++)await down.click();
    assert.equal(await value.innerText(),'4');
    pass('phone stepper (1–12) updates the ingredient list live, with the times note, at 390x844');

    // ---------- Start on glasses at 4 servings ----------
    const writesBefore=(await session()).revision;
    await phone.locator('#main [data-action="start-on-glasses"]').click();
    // The soup cook in progress has no started step, so no replace dialog.
    await phone.locator('#main [data-glasses-cook]').waitFor();
    state=await session();
    const cook=state.recipes[noodles.id].cook;
    assert.equal(state.activeRecipeId,noodles.id);
    assert.deepEqual([cook.servings,cook.baseServings],[4,2],'servings saved in the new cook');
    assert.deepEqual(cook.steps.map(step=>step.plannedSeconds),noodles.steps.map(step=>step.timerSeconds||null),'timers unchanged');
    assert.deepEqual(cook.steps.map(step=>step.ingredients),noodles.steps.map(step=>step.ingredients||[]),'the snapshot keeps the recipe lines');
    assert.equal(state.revision,writesBefore+1,'one save');
    // The replaced cook keeps everything it had and is marked set aside
    // (abandonedAt), so it no longer counts as in progress.
    const {abandonedAt,...replacedCook}=state.recipes[soup.id].cook;
    assert.deepEqual(replacedCook,legacyCook,'the other cook keeps its record');
    assert.ok(Number.isFinite(abandonedAt)&&abandonedAt>=legacyCook.startedAt,'the replaced cook is set aside');
    pass('Start on glasses at 4 servings stores servings 4 / base 2 in the new cook; timers and lines unchanged');

    // ---------- a laptop (its own servings choice) follows the cook in progress ----------
    const laptopContext=await isolate(await browser.newContext({viewport:{width:1280,height:800}}));
    const laptop=await laptopContext.newPage();
    await laptop.goto(base+`/?recipe=${noodles.id}&intro=1`);
    await laptop.locator('#main .servings-stepper').waitFor();
    assert.equal(await laptop.locator('#main [data-servings-value]').innerText(),'4','the laptop shows the cook’s servings, not its own default');
    assert.equal(await laptop.locator('#main .ingredient-preflight .ingredient-text').first().innerText(),'240 g dried noodles');
    assert.match(await laptop.locator('#main [data-servings-notes]').innerText(),/Your cook in progress is for 4 servings\./);
    await laptop.locator('#main [data-action="shop-prep"]').click();
    await laptop.locator('#main .shop-prep').waitFor();
    assert.match(await laptop.locator('#main .shop-section').innerText(),/240 g dried noodles/);
    await laptop.locator('#main [data-action="servings-down"]').click();
    assert.equal(await laptop.locator('#main [data-servings-value]').innerText(),'3');
    assert.match(await laptop.locator('#main [data-servings-notes]').innerText(),/Your cook in progress is for 4 servings\. Starting again begins a new cook for 3\./);
    await laptop.reload();await laptop.locator('#main .shop-prep').waitFor();
    assert.equal(await laptop.locator('#main [data-servings-value]').innerText(),'3','the laptop’s own change survives a reload');
    await laptopContext.close();
    pass('another device shows the cook in progress’s servings and says so; its own change is labelled');

    // ---------- glasses: scaled amount line and Details ----------
    await glasses.waitForFunction(()=>/\(for 4\)/.test(document.querySelector('#main [data-checklist-state="current"] .step-amount-line')?.textContent||''),null,{timeout:10000});
    assert.equal((await glasses.locator(amountLine).innerText()).trim(),'4 bowls (for 4)');
    const hint=await glasses.locator(`${amountLine} .amount-servings-hint`).evaluate(el=>({size:parseFloat(getComputedStyle(el).fontSize),line:parseFloat(getComputedStyle(el.parentElement).fontSize)}));
    assert.ok(hint.size<hint.line,'the (for 4) hint is smaller than the amounts');
    const fits=await glasses.evaluate(()=>({scroll:document.scrollingElement.scrollHeight,width:document.scrollingElement.scrollWidth}));
    assert.ok(fits.scroll<=600&&fits.width<=600,`glasses view fits 600x600 (${JSON.stringify(fits)})`);
    assert.equal(await glasses.locator('#main [data-action="ingredients"]').count(),0,'no permanent Ingredients button during cooking');
    await shot(glasses,'servings-glasses-amount.png');
    await glasses.locator('#main [data-action="guided-details"]').click();
    await glasses.locator('#modal[open] .details-amounts').waitFor();
    assert.equal((await glasses.locator('#modal .details-amounts').innerText()).trim(),'4 bowls (for 4)');
    assert.equal((await glasses.locator('#modal .answer').innerText()).trim(),noodles.steps[0].text,'instruction text is not rewritten');
    assert.equal((await glasses.locator('#modal .details-servings-note').innerText()).trim(),'Numbers in this text are for 2 servings.');
    await shot(glasses,'servings-glasses-details.png');
    await glasses.keyboard.press('Escape');
    // Go on to a step whose text has no numbers: no note there.
    await glasses.locator('#modal[open]').waitFor({state:'detached'}).catch(()=>{});
    pass('glasses amount line and Details show scaled amounts with (for 4); Details says the text is for 2 servings');

    // ---------- Shop & prep: ticks persist across reload, never touch the cook ----------
    await phone.goto(base+`/?recipe=${soup.id}&intro=1`);
    await phone.locator('#main .servings-stepper').waitFor();
    await phone.locator('#main [data-action="servings-up"]').click();
    await phone.locator('#main [data-action="servings-up"]').click();
    assert.equal(await phone.locator('#main [data-servings-value]').innerText(),'6');
    await phone.locator('#main [data-action="shop-prep"]').click();
    await phone.locator('#main .shop-prep').waitFor();
    assert.equal(await phone.evaluate(()=>document.activeElement?.id),'shop-prep-title');
    assert.equal(new URL(phone.url()).searchParams.get('shop'),'1');
    const shopping=phone.getByRole('list',{name:'Shopping list'}).getByRole('checkbox');
    assert.equal(await shopping.count(),soup.ingredients.length);
    assert.match(await phone.locator('#main .shop-section').innerText(),/300 g red lentils/);
    assert.match(await phone.locator('#main .shop-section').innerText(),/1\.5 l vegetable stock/);
    const prep=phone.getByRole('list',{name:'Preparation'}).getByRole('checkbox');
    assert.equal(await prep.count(),1,'Rinse the lentils');
    assert.match(await phone.locator('#main .prep-section').innerText(),/300 g red lentils/);
    for(const row of await phone.locator('#main .shop-item').all()){const box=await row.boundingBox();assert.ok(box.height>=44,'each row is a ≥ 44 px target');}
    const startButtons=phone.locator('#main .shop-prep-start [data-action="start-on-glasses"]');
    assert.equal(await startButtons.count(),1);
    assert.match(await startButtons.innerText(),/Start on glasses · 6 servings/);
    await noSideways(phone,'Shop & prep');
    await shot(phone,'shop-prep-phone.png');
    const cooksBefore=JSON.stringify(Object.fromEntries(Object.entries((await session()).recipes).map(([id,progress])=>[id,progress.cook])));
    const carrots=phone.getByRole('checkbox',{name:/carrots/});
    let revision=(await session()).revision;
    await carrots.check();
    await savedAfter(revision);
    revision=(await session()).revision;
    await phone.getByRole('checkbox',{name:/Rinse the lentils/}).check();
    await savedAfter(revision);
    state=await session();
    assert.deepEqual(state.recipes[soup.id].checkedIngredients,[1]);
    assert.deepEqual(state.recipes[soup.id].prepChecked,['s0']);
    assert.equal(JSON.stringify(Object.fromEntries(Object.entries(state.recipes).map(([id,progress])=>[id,progress.cook]))),cooksBefore,'ticks never change a cook');
    await phone.reload();
    await phone.locator('#main .shop-prep').waitFor();
    assert.equal(await phone.getByRole('checkbox',{name:/carrots/}).isChecked(),true,'ingredient tick after reload');
    assert.equal(await phone.getByRole('checkbox',{name:/Rinse the lentils/}).isChecked(),true,'prep tick after reload');
    assert.equal(await phone.getByRole('checkbox',{name:/red lentils/}).first().isChecked(),false);
    assert.equal(await phone.locator('#main [data-servings-value]').innerText(),'6','servings choice kept on this phone');
    // Untick with the keyboard (Space on a focused box).
    await phone.getByRole('checkbox',{name:/Rinse the lentils/}).focus();
    revision=(await session()).revision;
    await phone.keyboard.press('Space');
    await savedAfter(revision);
    assert.deepEqual((await session()).recipes[soup.id].prepChecked,[]);
    assert.equal(await phone.evaluate(()=>document.activeElement?.dataset?.index),'s0','focus stays on the ticked box');
    // Back on the overview the same ingredient is ticked.
    await phone.locator('#main [data-action="shop-close"]').click();
    await phone.locator('#main .ingredient-preflight').waitFor();
    assert.equal(await phone.locator('#main .ingredient-preflight [data-action="ingredient"][data-index="1"]').getAttribute('aria-pressed'),'true');
    assert.equal(new URL(phone.url()).searchParams.get('shop'),null);
    pass('Shop & prep: scaled shopping list and prep, ticks persist across reload, shared with the checklist, cook untouched');

    // ---------- practice ignores the phone's servings choice ----------
    await phone.goto(base+`/glasses?preview=1&demo=1&speed=1&recipe=${noodles.id}`);
    await phone.locator(amountLine).waitFor();
    assert.equal((await phone.locator(amountLine).innerText()).trim(),noodles.steps[0].ingredients.join(' · '),'practice keeps the recipe amounts');
    assert.equal(await phone.evaluate(()=>JSON.parse(localStorage.getItem('mise.servings')||'{}')['fixture-noodle-bowl']),4,'even with 4 chosen on this phone');
    pass('practice uses the recipe servings');

    assert.deepEqual(errors,[],'no page errors');
    console.log(JSON.stringify({isolatedDatabase:true,passed,errors},null,2));
  }catch(error){
    if(failurePage&&outputDir){try{fs.mkdirSync(outputDir,{recursive:true});await failurePage.screenshot({path:path.join(outputDir,'servings-failure.png'),fullPage:true});}catch{}}
    console.error(error);process.exitCode=1;
  }finally{
    await browser?.close();await stopServer(kitchen?.server);
    fs.rmSync(temporary,{recursive:true,force:true});
  }
})();
