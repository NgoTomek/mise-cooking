// Glasses pairing and phone-led cooking: two browser contexts on one
// disposable kitchen.
//
// The glasses (600x600) show a 4-digit code that rotates about once a minute;
// the phone (390x844) enters the kitchen key, then the code, and waits; the
// glasses ask "Pair with this iPhone?" with Approve focused, one pinch pairs,
// and they wait idle ("Choose a recipe on your phone"). The phone starts a
// recipe with "Start on glasses" and the glasses switch to it with focus on
// the main button; replacing a cook in progress asks first. Reloads stay
// paired. A reload replaces the code on show; a code entered just after it
// rotated still reaches the same glasses; Cancel on the phone withdraws the
// claim. "Not me" declines, forgetting sends the glasses back to a code, a
// wrong or used code is refused and an expired code is replaced.
//
// Isolation: a disposable SQLite database on a random port WITH a kitchen key
// and WITHOUT the open-kitchen switch; every remote request is blocked. The
// key, pairing IDs and device tokens are never printed. Screenshots go only to
// $MISE_TEST_OUTPUT (or the OS temp directory on failure).
const {chromium}=require('playwright');
const {streamingOnly}=require('./stream-only.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const crypto=require('node:crypto');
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
async function startServer(temporary,extraEnv,fixedPort=null){
  const port=fixedPort??await availablePort(),base=`http://127.0.0.1:${port}`,env={...process.env};
  for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_|K_SERVICE)/.test(key))delete env[key];
  Object.assign(env,{MISE_DB_PATH:path.join(temporary,'pairing.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'},extraEnv);
  const server=spawn(path.join(appRoot,'.venv/bin/python'),['server.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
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
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-pairing-'));
  const outputDir=process.env.MISE_TEST_OUTPUT||temporary;
  const accessKey='pairing-ui-'+crypto.randomBytes(18).toString('hex');
  let kitchen,browser,failurePage=null;
  const passed=[],observed={},errors=[],urls=[],consoleText=[],secrets=new Set([accessKey]);
  try{
    kitchen=await startServer(temporary,{MISE_ACCESS_TOKEN:accessKey});
    const base=kitchen.base;
    const status=await (await fetch(base+'/api/status')).json();
    assert.equal(status.authRequired,true);assert.equal(status.openKitchen,false);assert.equal(status.pairingAvailable,true);
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
    const watch=context=>{
      context.setDefaultTimeout(15000);
      context.on('page',page=>{
        page.on('pageerror',error=>errors.push(String(error)));
        page.on('console',message=>consoleText.push(message.text()));
        page.on('request',request=>urls.push(request.url()));
        page.on('response',async response=>{
          const url=new URL(response.url());
          if(url.pathname==='/api/pair/start'&&response.ok()){try{secrets.add((await response.json()).pairId);}catch{}}
          if(['/api/pair/status','/api/pair/approve'].includes(url.pathname)&&response.ok()){try{const body=await response.json();if(body.deviceToken)secrets.add(body.deviceToken);}catch{}}
          if(url.pathname==='/api/pair/claim'&&response.ok()){try{secrets.add((await response.json()).claimId);}catch{}}
        });
      });
      return context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    };
    const glassesContext=await browser.newContext({viewport:{width:600,height:600},reducedMotion:'reduce'});
    const phoneContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:2,userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'});
    await watch(glassesContext);await watch(phoneContext);
    const shot=async(page,name)=>{if(process.env.MISE_TEST_OUTPUT){fs.mkdirSync(outputDir,{recursive:true});await page.screenshot({path:path.join(outputDir,name)});}};

    const codeLocator=glasses=>glasses.locator('[data-pairing-code]');
    const fourDigits=()=>/^\d{4}$/.test(document.querySelector('[data-pairing-code]')?.textContent||'');
    const fits600=async(page,label)=>{
      const fits=await page.evaluate(()=>({scroll:document.scrollingElement.scrollHeight,width:document.scrollingElement.scrollWidth}));
      assert.ok(fits.scroll<=600&&fits.width<=600,`${label} fits 600x600 (${JSON.stringify(fits)})`);
    };
    const focusedAction=page=>page.evaluate(()=>({action:document.activeElement?.dataset?.action||null,id:document.activeElement?.id||null,tag:document.activeElement?.tagName,text:(document.activeElement?.textContent||'').trim().slice(0,40)}));
    const idle='#main .glasses-idle';
    const mainButton='#main .guided-actions .primary';

    // ---------- glasses: a code instead of the key dialog ----------
    const glasses=await glassesContext.newPage();failurePage=glasses;
    const starts=[];glasses.on('request',request=>{if(new URL(request.url()).pathname==='/api/pair/start')starts.push({at:Date.now(),rotation:!!request.headers()['x-mise-pair']});});
    await glasses.clock.install();
    await glasses.goto(base+'/glasses');
    await glasses.waitForFunction(fourDigits);
    // A reload replaces the code on show (by its remembered pairing ID) instead
    // of leaving it claimable for minutes.
    const codeBeforeReload=await codeLocator(glasses).innerText(),startsBeforeGlassesReload=starts.length;
    await glasses.reload();
    await glasses.waitForFunction(fourDigits);
    assert.equal(starts.length,startsBeforeGlassesReload+1,'One start after the reload');
    assert.equal(starts.at(-1).rotation,true,'The first start after a reload replaces the code that was on show');
    passed.push(`a reload replaces the code on show instead of leaving it claimable (${codeBeforeReload} → ${await codeLocator(glasses).innerText()})`);
    const firstCode=await codeLocator(glasses).innerText();
    assert.equal(await glasses.locator('#modal').isVisible(),false,'No key dialog on the glasses');
    assert.equal(await glasses.evaluate(()=>document.body.classList.contains('pairing-screen')),true);
    assert.match(await glasses.locator('.pairing-instruction').innerText(),new RegExp(`On your phone, open ${new URL(base).host.replaceAll('.','\\.')} → Pair glasses`));
    assert.equal(await glasses.locator('[data-action="pairing-use-key"]').isVisible(),true,'The kitchen key stays available as a fallback');
    const codeSize=await codeLocator(glasses).evaluate(el=>parseFloat(getComputedStyle(el).fontSize));
    assert.ok(codeSize>=96,`The code is very large (${codeSize}px)`);
    await fits600(glasses,'The pairing view');
    assert.equal(await glasses.evaluate(()=>document.activeElement?.id),'pairing-heading','A stray pinch lands on the heading, not the key fallback');
    await shot(glasses,'pairing-glasses.png');
    await glasses.locator('[data-action="pairing-use-key"]').click();
    const glassesHelp=await glasses.locator('#login-form .form-help').innerText();
    assert.match(glassesHelp,/Only if you cannot pair from your phone/);
    assert.doesNotMatch(glassesHelp,/same key on your phone and glasses/);
    await glasses.locator('#close-modal').click();
    await glasses.locator('#modal').waitFor({state:'hidden'});
    assert.equal(await codeLocator(glasses).innerText(),firstCode,'The code keeps running behind the key fallback');
    passed.push('glasses show a large 4-digit code with the phone instruction and a key fallback, no key dialog, fitting 600x600');

    // ---------- the code rotates about once a minute ----------
    const startsBeforeRotation=starts.length;
    await glasses.clock.fastForward(61000);
    await glasses.waitForFunction(previous=>{const text=document.querySelector('[data-pairing-code]')?.textContent||'';return /^\d{4}$/.test(text)&&text!==previous;},firstCode,{timeout:8000});
    const rotatedCode=await codeLocator(glasses).innerText();
    assert.ok(starts.slice(startsBeforeRotation).some(start=>start.rotation),'The new code replaced the old one by its pairing ID');
    passed.push(`the waiting code rotates after a minute (${firstCode} → ${rotatedCode})`);

    // ---------- phone: key first, then the retired code, a wrong code, then the right code ----------
    const phone=await phoneContext.newPage();
    await phone.goto(base+'/');
    await phone.locator('#login-form').waitFor();
    const phoneHelp=await phone.locator('#login-form .form-help').innerText();
    assert.match(phoneHelp,/Then use Pair glasses to connect your glasses with a short code/);
    assert.doesNotMatch(phoneHelp,/same key on your phone and glasses/);
    passed.push('the key help text points to pairing, on the phone and in the glasses fallback');
    await phone.locator('#access-key').fill(accessKey);
    await phone.locator('#access-key').press('Enter');
    await phone.locator('#modal').waitFor({state:'hidden'});
    const pairButton=phone.locator('.topbar [data-action="pair-glasses"]');
    await pairButton.waitFor();
    assert.ok(await phone.evaluate(()=>document.scrollingElement.scrollWidth<=innerWidth),'The phone header does not scroll sideways');
    await shot(phone,'pairing-phone-header.png');
    await pairButton.click();
    const input=phone.locator('#pair-code');
    await input.waitFor();
    assert.equal(await input.getAttribute('inputmode'),'numeric');
    assert.equal(await input.getAttribute('autocomplete'),'one-time-code');
    await shot(phone,'pairing-phone-dialog.png');
    const submitCode=async code=>{await phone.locator('#pair-code').fill(code);await phone.locator('#pair-form [type=submit]').click();};
    // The owner read the code just before it changed and submits it after the
    // rotation: it still reaches these glasses, which ask for approval.
    await submitCode(firstCode);
    await phone.locator('.pair-waiting').filter({hasText:'Waiting for approval on your glasses…'}).waitFor();
    await glasses.locator('#main [data-action="pairing-approve"]').waitFor({timeout:4000});
    passed.push(`a code entered just after it rotated (${firstCode}, now ${rotatedCode}) still reaches the same glasses for approval`);

    // Cancel on the phone withdraws the claim: the glasses stop asking, show a
    // fresh code, and nothing is paired.
    const deviceCount=async()=>(await (await fetch(base+'/api/devices',{headers:{Authorization:`Bearer ${accessKey}`}})).json()).devices.length;
    await phone.locator('#modal-content [data-action="close-dialog"]').click();
    await phone.locator('#modal').waitFor({state:'hidden'});
    await glasses.waitForFunction(fourDigits,null,{timeout:6000});
    assert.match(await glasses.locator('[data-pairing-status]').innerText(),/The phone cancelled/);
    assert.equal(await glasses.locator('#main [data-action="pairing-approve"]').count(),0,'No approval left to pinch');
    assert.equal(await deviceCount(),0,'Nothing was paired');
    await shot(phone,'pairing-phone-cancelled.png');
    passed.push('Cancel on the phone withdraws the claim: the glasses show "The phone cancelled" with a fresh code, and no device is paired');
    const currentCode=await codeLocator(glasses).innerText();
    await pairButton.click();
    await input.waitFor();
    if(currentCode!==firstCode){
      await submitCode(firstCode);
      await phone.locator('#pair-error').filter({hasText:'That code did not match'}).waitFor();
      passed.push('a used rotated-out code is dead');
    }
    await submitCode(String((Number(currentCode)+1)%10000).padStart(4,'0'));
    await phone.locator('#pair-error').filter({hasText:'That code did not match'}).waitFor();
    await submitCode('12');
    await phone.locator('#pair-error').filter({hasText:'Enter the 4-digit code'}).waitFor();
    assert.equal(await codeLocator(glasses).innerText(),currentCode,'The glasses still wait on the same code');
    passed.push('a wrong code is refused with a plain message');
    await submitCode(currentCode);
    await phone.locator('.pair-waiting').filter({hasText:'Waiting for approval on your glasses…'}).waitFor();
    await shot(phone,'pairing-phone-waiting.png');

    // ---------- glasses ask for approval; one pinch approves ----------
    const approve=glasses.locator('#main [data-action="pairing-approve"]');
    await approve.waitFor({timeout:4000});
    assert.equal(await glasses.locator('#pairing-heading').innerText(),'Pair with this iPhone?');
    assert.equal(await glasses.locator('#main [data-action="pairing-decline"]').innerText(),'Not me');
    assert.equal(await glasses.locator('[data-pairing-code]').count(),0,'No code while asking');
    await fits600(glasses,'The approval view');
    const approveSize=await approve.boundingBox();assert.ok(approveSize.height>=56&&approveSize.width>=300,`Approve is a large target (${JSON.stringify(approveSize)})`);
    await sleep(100);
    assert.equal((await focusedAction(glasses)).action,'pairing-approve','Approve is focused: one pinch approves');
    assert.equal(await glasses.evaluate(()=>!!localStorage.getItem('mise.device')),false,'No token before approval');
    await shot(glasses,'pairing-glasses-approve.png');
    const approvedAt=Date.now();
    await glasses.keyboard.press('Enter');
    await glasses.locator(idle).waitFor({timeout:5000});
    observed.glassesIdleAfterApproveMs=Date.now()-approvedAt;
    await phone.locator('.pair-success').filter({hasText:'Glasses paired'}).waitFor({timeout:5000});
    observed.phonePairedAfterApproveMs=Date.now()-approvedAt;
    assert.equal(await glasses.evaluate(()=>document.body.classList.contains('pairing-screen')),false);
    const stored=await glasses.evaluate(()=>{const value=localStorage.getItem('mise.device')||'';return {length:value.length,session:!!sessionStorage.getItem('mise.access')};});
    assert.ok(stored.length>=43,'The device token is kept in localStorage');
    assert.equal(stored.session,false,'The kitchen key never reached the glasses');
    passed.push(`the glasses show "Pair with this iPhone?" with Approve focused; one pinch pairs; the phone shows Glasses paired ${observed.phonePairedAfterApproveMs} ms later`);

    // ---------- idle glasses: choose on the phone ----------
    assert.equal(await glasses.locator('#glasses-idle-heading').innerText(),'Choose a recipe on your phone');
    assert.match(await glasses.locator(idle).innerText(),new RegExp(new URL(base).host.replaceAll('.','\\.')));
    assert.equal(await glasses.locator('#main button, #main a, #main video').count(),0,'Nothing to press on the idle glasses');
    assert.equal(await glasses.locator('#choose-recipe').isVisible(),false,'No recipe menu on the glasses');
    assert.equal((await focusedAction(glasses)).id,'glasses-idle-heading','A stray pinch lands on the idle heading');
    await fits600(glasses,'The idle view');
    await shot(glasses,'pairing-glasses-idle.png');
    passed.push('paired glasses with no cook show "Choose a recipe on your phone" + the address of this kitchen and nothing to press');

    // ---------- the phone leads straight to the recipes ----------
    assert.equal(await phone.locator('#modal-content [data-action="pair-choose-recipe"]').innerText(),'Now choose a recipe');
    await phone.locator('#modal-content [data-action="pair-choose-recipe"]').click();
    await phone.locator('#modal').waitFor({state:'hidden'});
    assert.equal(await phone.evaluate(()=>document.activeElement?.id),'dashboard-library-title','Focus lands on the recipe list');
    const recipeCards=phone.locator('#dashboard-results [data-action="select-recipe"]');
    assert.ok(await recipeCards.count()>=2,'The recipes are listed');
    passed.push('Glasses paired → "Now choose a recipe" lands on the recipe list');

    // ---------- a reload stays paired ----------
    const startsBeforeReload=starts.length;
    await glasses.reload();
    await glasses.locator(idle).waitFor();
    await sleep(500);
    assert.equal(starts.length,startsBeforeReload,'No new pairing code after a reload');
    assert.equal(await glasses.locator('[data-pairing-code]').count(),0);
    passed.push('reloading the glasses keeps them paired (localStorage) and idle, no new code');

    // ---------- Start on glasses ----------
    const getSession=async()=>(await fetch(base+'/api/session',{headers:{Authorization:`Bearer ${accessKey}`}})).json();
    const openRecipe=async index=>{
      await phone.locator('.topbar [data-action="dashboard-home"]').first().click();
      const card=recipeCards.nth(index),id=await card.getAttribute('data-id');
      await card.click();await phone.locator('#main [data-action="start-on-glasses"]').waitFor();
      return id;
    };
    const firstId=await openRecipe(0);
    const startButton=phone.locator('#main [data-action="start-on-glasses"]');
    assert.equal(await startButton.innerText(),'Start on glasses');
    assert.match(await startButton.getAttribute('class'),/primary/);
    assert.match(await phone.locator('#main [data-action="preview-glasses"]').getAttribute('class'),/overview-text-link/,'Glasses preview is a quiet secondary link');
    assert.ok(await phone.evaluate(()=>document.scrollingElement.scrollWidth<=innerWidth),'The overview does not scroll sideways');
    await shot(phone,'start-phone-overview.png');
    let sentAt=Date.now();
    await startButton.click();
    await phone.locator('#toast').filter({hasText:'Starting on your glasses…'}).waitFor();
    const statusCard=phone.locator('.dashboard-resume[data-glasses-cook]');
    await statusCard.waitFor();
    // Until the glasses start a step the card says only what is known.
    assert.match(await statusCard.textContent(),/Sent to your glasses · waiting for the first step/);
    let saved=await getSession();
    assert.equal(saved.activeRecipeId,firstId);
    const firstCook=saved.recipes[firstId].cook;
    assert.ok(firstCook&&firstCook.finishedAt===null&&firstCook.steps.every(step=>step.startedAt===null),'A fresh saved cook');
    assert.equal(await statusCard.getAttribute('data-glasses-cook'),firstCook.id);
    assert.match(await statusCard.textContent(),new RegExp('Now: '+firstCook.steps[0].label.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
    await glasses.locator(mainButton).waitFor({timeout:3500});
    observed.glassesSwitchMs=Date.now()-sentAt;
    assert.ok(observed.glassesSwitchMs<=3500,`The glasses switch within about 3 s (${observed.glassesSwitchMs} ms)`);
    await sleep(150);
    const firstFocus=await focusedAction(glasses);
    assert.ok(await glasses.evaluate(()=>document.activeElement?.matches('#main .guided-actions .primary')),`Focus is on the main button (${JSON.stringify(firstFocus)})`);
    await shot(glasses,'start-glasses-cook.png');
    await shot(phone,'start-phone-status.png');
    passed.push(`"Start on glasses" saves a fresh cook; the glasses switch in ${observed.glassesSwitchMs} ms with focus on ${firstFocus.action}`);
    // One pinch starts the first step on the glasses.
    const pinchPut=glasses.waitForResponse(response=>new URL(response.url()).pathname==='/api/session'&&response.request().method()==='PUT');
    await glasses.keyboard.press('Enter');
    assert.equal((await pinchPut).status(),200);
    saved=await getSession();
    assert.ok(saved.recipes[firstId].cook.steps.some(step=>step.startedAt!==null),'The glasses started the first step');
    await phone.waitForFunction(()=>/Cooking on your glasses/.test(document.querySelector('[data-glasses-status]')?.textContent||''),null,{timeout:6000});
    passed.push('the phone status card follows: "Sent to your glasses · waiting for the first step", then "Cooking on your glasses" once a step starts');

    // ---------- replacing a cook in progress asks first ----------
    const secondId=await openRecipe(1);
    const writesBefore=[];phone.on('request',request=>{if(request.method()==='PUT'&&new URL(request.url()).pathname==='/api/session')writesBefore.push(1);});
    await startButton.click();
    await phone.locator('#modal-title').filter({hasText:'Replace the cook in progress?'}).waitFor();
    assert.match(await phone.locator('#modal-content').innerText(),/Your glasses are cooking/);
    assert.equal((await focusedAction(phone)).action,'close-dialog','Keep cooking is the safe default');
    await shot(phone,'start-phone-replace.png');
    await phone.locator('#modal-content [data-action="close-dialog"]').click();
    await phone.locator('#modal').waitFor({state:'hidden'});
    assert.equal(writesBefore.length,0,'Keep cooking writes nothing');
    assert.equal((await getSession()).activeRecipeId,firstId);
    await startButton.click();
    // Wait for the replacing save itself: the first start's identical toast
    // can still be showing (4.2 s), so the toast alone is no signal.
    const replacePut=phone.waitForResponse(response=>new URL(response.url()).pathname==='/api/session'&&response.request().method()==='PUT');
    await phone.locator('#modal-content [data-action="confirm-start-on-glasses"]').click();
    sentAt=Date.now();
    assert.equal((await replacePut).status(),200);
    await phone.locator('#toast').filter({hasText:'Starting on your glasses…'}).waitFor();
    saved=await getSession();
    assert.equal(saved.activeRecipeId,secondId);
    assert.ok(saved.recipes[firstId].cook.steps.some(step=>step.startedAt!==null),'The replaced cook stays saved');
    // During a cook the glasses poll every 4 s, so the switch can take up to about 4.5 s.
    const secondCook=saved.recipes[secondId].cook;
    await glasses.waitForFunction(label=>{
      const current=document.querySelector('[data-checklist-state="current"]');
      return !!current&&current.textContent.includes(label)&&document.activeElement?.matches('#main .guided-actions .primary');
    },secondCook.steps[0].label,{timeout:6000});
    observed.replaceSwitchMs=Date.now()-sentAt;
    passed.push(`replacing a cook in progress asks "Replace the cook in progress?"; Keep cooking writes nothing; Replace switches the glasses (${observed.replaceSwitchMs} ms)`);

    // ---------- glasses keep working after a reload ----------
    await glasses.reload();
    await glasses.locator(mainButton).waitFor();
    await sleep(300);
    assert.ok(await glasses.evaluate(()=>document.activeElement?.matches('#main .guided-actions .primary')),'Reloaded glasses focus the main button');
    const reloadPut=glasses.waitForResponse(response=>new URL(response.url()).pathname==='/api/session'&&response.request().method()==='PUT');
    await glasses.keyboard.press('Enter');
    assert.equal((await reloadPut).status(),200,'A paired device can still save after a reload');
    passed.push('reloaded glasses keep the phone-started cook, focus its main button and still save');

    // ---------- forget on the phone returns the glasses to pairing ----------
    await phone.locator('.topbar [data-action="pair-glasses"]').click();
    await phone.locator('#pair-form').waitFor();
    await phone.locator('[data-action="forget-glasses"]').click();
    await phone.locator('.paired-devices li').first().waitFor();
    assert.equal(await phone.locator('.paired-devices li').count(),1);
    const listed=await phone.locator('#modal-content').innerText();
    for(const secret of secrets)assert.ok(!listed.includes(secret),'The device list shows no token');
    await phone.locator('[data-action="confirm-forget-glasses"]').click();
    await phone.locator('#modal-content').filter({hasText:'Paired glasses forgotten'}).waitFor();
    assert.equal(await phone.evaluate(()=>document.activeElement?.dataset?.action||document.activeElement?.tagName),'close-dialog','Focus lands on Done after forgetting');
    await glasses.waitForFunction(fourDigits,null,{timeout:12000});
    assert.equal(await glasses.evaluate(()=>localStorage.getItem('mise.device')),null,'A revoked token is cleared');
    passed.push('forgetting paired glasses on the phone sends the glasses back to a new code and clears their token');

    // ---------- Not me: the phone is declined and the glasses show a fresh code ----------
    const declinedCode=await codeLocator(glasses).innerText();
    await phone.locator('#modal-content [data-action="close-dialog"]').click();
    await pairButton.click();
    await submitCode(declinedCode);
    await phone.locator('.pair-waiting').waitFor();
    await approve.waitFor({timeout:4000});
    await glasses.locator('#main [data-action="pairing-decline"]').click();
    await glasses.waitForFunction(previous=>{const text=document.querySelector('[data-pairing-code]')?.textContent||'';return /^\d{4}$/.test(text)&&text!==previous;},declinedCode,{timeout:8000});
    assert.match(await glasses.locator('[data-pairing-status]').innerText(),/Declined/);
    await phone.locator('.pair-declined').filter({hasText:'Declined on the glasses'}).waitFor({timeout:5000});
    assert.equal(await glasses.evaluate(()=>localStorage.getItem('mise.device')),null,'Declining delivers no token');
    await phone.locator('#modal-content [data-action="pair-glasses"]').click();
    await submitCode(declinedCode);
    await phone.locator('#pair-error').filter({hasText:'That code did not match'}).waitFor();
    await shot(glasses,'pairing-glasses-declined.png');
    passed.push('"Not me" declines: the phone shows "Declined on the glasses", the glasses show a fresh code and the declined code is dead');

    // ---------- an expired code is replaced automatically ----------
    const codeBefore=await codeLocator(glasses).innerText();
    let expiredOnce=false;
    await glasses.route('**/api/pair/status',route=>{
      if(expiredOnce)return route.continue();
      expiredOnce=true;
      return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({state:'expired'})});
    });
    const startsBeforeExpiry=starts.length;
    await glasses.waitForFunction(previous=>{const text=document.querySelector('[data-pairing-code]')?.textContent||'';return /^\d{4}$/.test(text)&&text!==previous;},codeBefore,{timeout:8000});
    assert.ok(starts.length>startsBeforeExpiry,'A new code was requested');
    await glasses.unroute('**/api/pair/status');
    passed.push('an expired code is replaced by a new one without any action');

    // ...and the new code still pairs (approved with a pinch).
    const newCode=await codeLocator(glasses).innerText();
    await submitCode(newCode);
    await phone.locator('.pair-waiting').waitFor();
    await approve.waitFor({timeout:4000});
    await sleep(100);
    await glasses.keyboard.press('Enter');
    await phone.locator('.pair-success').waitFor({timeout:5000});
    // The phone-started cook is still active, so the glasses open it.
    await glasses.locator(mainButton).waitFor({timeout:5000});
    passed.push('the refreshed code pairs the glasses again and they reopen the active cook');

    // ---------- secrets stay out of URLs and the console ----------
    for(const url of urls)for(const secret of secrets)assert.ok(!url.includes(secret),'No key, pairing ID, claim ID or device token in a request URL');
    for(const text of consoleText)for(const secret of secrets)assert.ok(!text.includes(secret),'No secret in the console');
    assert.ok(secrets.size>=8,`The suite saw the pairing IDs, claim IDs and device tokens it checks for (${secrets.size})`);
    passed.push(`no key, pairing ID, claim ID or device token in ${urls.length} request URLs or the console`);

    // ---------- open kitchen: no pairing dead end; the phone starts without a key ----------
    const openKitchen=await startServer(fs.mkdtempSync(path.join(os.tmpdir(),'mise-pairing-open-')),{MISE_ACCESS_TOKEN:accessKey,MISE_OPEN_KITCHEN:'1'});
    try{
      const openContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
      openContext.setDefaultTimeout(15000);
      await openContext.route('**/*',route=>new URL(route.request().url()).origin===openKitchen.base?route.continue():route.abort());
      const openPhone=await openContext.newPage();
      openPhone.on('pageerror',error=>errors.push(String(error)));
      await openPhone.goto(openKitchen.base+'/');
      await openPhone.locator('.topbar [data-action="preview-glasses"]').waitFor();
      await openPhone.locator('#dashboard-results [data-action="select-recipe"]').first().waitFor();
      assert.equal(await openPhone.locator('#modal[open]').count(),0,'No key dialog while the kitchen is open');
      assert.equal(await openPhone.locator('.topbar [data-action="pair-glasses"]').isVisible(),false,'No Pair glasses button while the kitchen is open');
      // The kitchen-tools menu has no visible opener today; a temporary one exercises its handler.
      await openPhone.evaluate(()=>{const opener=document.createElement('button');opener.dataset.action='kitchen-tools';opener.hidden=true;document.body.append(opener);opener.click();opener.remove();});
      await openPhone.locator('#modal[open]').waitFor();
      assert.equal(await openPhone.locator('#modal [data-action="pair-glasses"], #modal [data-action="forget-glasses"]').count(),0,'The kitchen menu offers neither Pair nor Forget glasses while the kitchen is open');
      await openPhone.locator('#close-modal').click();await openPhone.locator('#modal').waitFor({state:'hidden'});
      const openGlassesContext=await browser.newContext({viewport:{width:600,height:600}});
      await openGlassesContext.route('**/*',route=>new URL(route.request().url()).origin===openKitchen.base?route.continue():route.abort());
      const openGlasses=await openGlassesContext.newPage();
      openGlasses.on('pageerror',error=>errors.push(String(error)));
      await openGlasses.goto(openKitchen.base+'/glasses');
      await openGlasses.locator(idle).waitFor();
      assert.equal(await openGlasses.locator('[data-pairing-code]').count(),0,'Open-kitchen glasses need no code');
      await openPhone.locator('#dashboard-results [data-action="select-recipe"]').first().click();
      await openPhone.locator('#main [data-action="start-on-glasses"]').click();
      const openSent=Date.now();
      await openPhone.locator('.dashboard-resume[data-glasses-cook]').waitFor();
      await openGlasses.locator(mainButton).waitFor({timeout:3500});
      observed.openKitchenSwitchMs=Date.now()-openSent;
      // Glasses and a phone still holding a revoked device token or a wrong key
      // from earlier testing: cooking carries on, no pairing, no key dialog.
      const staleGlassesContext=await browser.newContext({viewport:{width:600,height:600}});
      await staleGlassesContext.route('**/*',route=>new URL(route.request().url()).origin===openKitchen.base?route.continue():route.abort());
      await staleGlassesContext.addInitScript(()=>{try{localStorage.setItem('mise.device','revoked-device-token-from-earlier');}catch{}});
      const staleGlasses=await staleGlassesContext.newPage();
      staleGlasses.on('pageerror',error=>errors.push(String(error)));
      await staleGlasses.goto(openKitchen.base+'/glasses');
      await staleGlasses.locator(mainButton).waitFor();await sleep(2000);
      assert.equal(await staleGlasses.locator('[data-pairing-code]').count(),0,'A stale device token never brings back pairing while the kitchen is open');
      assert.equal(await staleGlasses.locator('#modal[open]').count(),0,'…nor a key dialog');
      const stalePhoneContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
      await stalePhoneContext.route('**/*',route=>new URL(route.request().url()).origin===openKitchen.base?route.continue():route.abort());
      await stalePhoneContext.addInitScript(()=>{try{localStorage.setItem('mise.access','not-the-kitchen-key');}catch{}});
      const stalePhone=await stalePhoneContext.newPage();
      stalePhone.on('pageerror',error=>errors.push(String(error)));
      await stalePhone.goto(openKitchen.base+'/');
      await stalePhone.locator('#dashboard-results [data-action="select-recipe"]').first().click();
      await stalePhone.locator('#main [data-action="start-on-glasses"]').click();
      await stalePhone.locator('#modal[open]').waitFor({timeout:3000}).catch(()=>{});
      if(await stalePhone.locator('#modal [data-action="confirm-start-on-glasses"]').count())await stalePhone.locator('#modal [data-action="confirm-start-on-glasses"]').click();
      await stalePhone.locator('.dashboard-resume[data-glasses-cook]').waitFor();
      assert.equal(await stalePhone.locator('#access-key').count(),0,'A phone with a wrong stored key starts on glasses without being asked for the key');
      await openContext.close();await openGlassesContext.close();await staleGlassesContext.close();await stalePhoneContext.close();
    }finally{await stopServer(openKitchen.server);}
    passed.push(`with the kitchen open the phone offers no Pair or Forget glasses, the glasses wait idle without a code, Start on glasses works without a key (${observed.openKitchenSwitchMs} ms), and a stale device token or wrong stored key changes none of that`);

    // ---------- the kitchen is opened while glasses show a pairing code ----------
    {
      const switchDir=fs.mkdtempSync(path.join(os.tmpdir(),'mise-pairing-switch-'));
      let closed=await startServer(switchDir,{MISE_ACCESS_TOKEN:accessKey});
      const port=Number(new URL(closed.base).port);
      let reopened=null;
      try{
        const switchContext=await browser.newContext({viewport:{width:600,height:600}});
        await switchContext.route('**/*',route=>new URL(route.request().url()).origin===closed.base?route.continue():route.abort());
        const switchGlasses=await switchContext.newPage();
        switchGlasses.on('pageerror',error=>errors.push(String(error)));
        await switchGlasses.goto(closed.base+'/glasses');
        await switchGlasses.locator('[data-pairing-code]').waitFor();
        await stopServer(closed.server);
        reopened=await startServer(switchDir,{MISE_ACCESS_TOKEN:accessKey,MISE_OPEN_KITCHEN:'1'},port);
        const opened=Date.now();
        await switchGlasses.locator(idle).waitFor({timeout:15000});
        observed.openedWhilePairingMs=Date.now()-opened;
        assert.equal(await switchGlasses.locator('[data-pairing-code]').count(),0,'The pairing code is gone once the kitchen is open');
        await switchContext.close();
      }finally{await stopServer(reopened?.server);await stopServer(closed.server);}
      passed.push(`glasses showing a pairing code leave it for the idle screen within ${observed.openedWhilePairingMs} ms of the kitchen being opened, without a reload`);
    }

    assert.deepEqual(errors,[],'No page errors');
    console.log(JSON.stringify({isolatedDatabase:true,passed,observed,errors},null,2));
    console.log(`${passed.length} pairing checks passed`);
  }catch(error){
    if(failurePage&&!failurePage.isClosed()){try{fs.mkdirSync(outputDir,{recursive:true});await failurePage.screenshot({path:path.join(outputDir,'pairing-failure.png')});console.error('Failure screenshot:',path.join(outputDir,'pairing-failure.png'));}catch{}}
    console.error(JSON.stringify({passed,observed,errors},null,2));
    throw error;
  }finally{
    try{if(browser)await browser.close();}finally{try{await stopServer(kitchen?.server);}finally{if(!process.env.MISE_TEST_OUTPUT)fs.rmSync(temporary,{recursive:true,force:true});}}
  }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
