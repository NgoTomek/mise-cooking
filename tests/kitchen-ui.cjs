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
const artifacts=path.join(appRoot,'artifacts');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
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
async function startServer(temporary,name,publicOrigin){
 const port=await availablePort(),base=`http://127.0.0.1:${port}`,env={...process.env};
 for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_)/.test(key))delete env[key];
 Object.assign(env,{MISE_DB_PATH:path.join(temporary,name+'.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
 if(publicOrigin)env.MISE_PUBLIC_ORIGIN=publicOrigin;
 const server=spawn(path.join(appRoot,'.venv/bin/python'),['server.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
 let serverError,serverLog='';server.on('error',error=>{serverError=error;});
 for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{serverLog=(serverLog+chunk.toString()).slice(-12000);});
 try{
  for(let attempt=0;attempt<100;attempt++){
   if(serverError)throw serverError;if(server.exitCode!==null)throw new Error(serverLog);
   try{if((await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok)return {server,base};}catch{}
   await sleep(100);
  }
  throw new Error('Test server did not become ready: '+serverLog);
 }catch(error){await stopServer(server);throw error;}
}
(async()=>{
 // All browsing, readiness changes and cooking use disposable databases. The
 // preview uses an isolated real-time practice cook and never opens the Meta app.
 const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-companion-ui-'));
 const servers=[],passed=[];let browser;
 const pass=label=>passed.push(label);
 try{
  const clipPath=path.join(temporary,'fixture.webm');
  const generated=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','4','-an','-c:v','libvpx','-b:v','300k','-deadline','realtime','-cpu-used','8','-threads','1','-y',clipPath],{encoding:'utf8',timeout:30000});
  assert.equal(generated.status,0,generated.error||generated.stderr);
  const clip=fs.readFileSync(clipPath),mediaOrigin='https://kitchen-video-fixture.test';
  const configured=await startServer(temporary,'configured','https://mise.example.org');servers.push(configured.server);
  const local=await startServer(temporary,'local');servers.push(local.server);
  const base=configured.base;
  browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
  const context=await browser.newContext({viewport:{width:1440,height:1000},reducedMotion:'reduce',permissions:['clipboard-read','clipboard-write']});
  context.setDefaultTimeout(15000);
  const errors=[];context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
  await context.route('**/*',route=>[base,local.base].includes(new URL(route.request().url()).origin)?route.continue():route.abort());
  await context.route(mediaOrigin+'/**',async route=>{
   const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||'');
   const headers={'access-control-allow-origin':'*','accept-ranges':'bytes','cache-control':'no-store'};
   if(range){const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),clip.length-1):clip.length-1;return route.fulfill({status:206,contentType:'video/webm',headers:{...headers,'content-range':`bytes ${start}-${end}/${clip.length}`},body:clip.subarray(start,end+1)});}
   return route.fulfill({status:200,contentType:'video/webm',headers,body:clip});
  });
  const request=context.request;
  const getSession=async(origin=base)=>{const response=await request.get(origin+'/api/session');assert.equal(response.status(),200);return response.json();};
  const imported=await request.post(base+'/api/import-text',{data:{title:'Kitchen flow practice',text:'Ingredients:\n1 test broccoli\n2 tbsp test dressing\n\nSteps:\nAdd the test broccoli to the pot.\nMix the test dressing.\nServe the test vegetables.'}});
  assert.equal(imported.status(),200);const recipe=await imported.json();recipe.flowVersion=2;
  const definitions=[
   {timerLabel:'Add broccoli',timerSeconds:4,background:true,dependsOn:[],afterStart:[],runningLabel:'Broccoli in pot',completionLabel:'Broccoli lifted out',checkpoint:'Test the broccoli; take it out when ready.'},
   {timerLabel:'Mix dressing',timerSeconds:null,background:false,dependsOn:[],afterStart:[0],checkpoint:'The dressing is combined.'},
   {timerLabel:'Serve vegetables',timerSeconds:null,background:false,dependsOn:[0,1],afterStart:[],checkpoint:'The test dish is ready.'}
  ];
  recipe.steps.forEach((step,index)=>Object.assign(step,definitions[index],index===1?{}:{video:{url:mediaOrigin+'/fixture.webm',sourceUrl:'https://example.com/original-qa-clip',posterUrl:'https://unavailable-poster.test/step.jpg',credit:'Original locally generated QA clip',caption:'Practice demonstration',startSeconds:0,endSeconds:4}}));
  const updated=await request.put(base+'/api/recipes/'+encodeURIComponent(recipe.id),{data:recipe});assert.equal(updated.status(),200,await updated.text());
  const plainImport=await request.post(base+'/api/import-text',{data:{title:'Simple cucumber bowl',text:'Ingredients:\n1 cucumber\n1 tbsp dill\n\nSteps:\nSlice the cucumber.\nFold in the dill.'}});
  assert.equal(plainImport.status(),200);const plainRecipe=await plainImport.json();
  const page=await context.newPage(),writes=[],connectionRequests=[];
  page.on('request',request=>{
   const url=new URL(request.url());
   if(request.method()==='PUT'&&url.pathname==='/api/session')writes.push(request.url());
   if(url.pathname==='/api/glasses-connection')connectionRequests.push(url);
  });
  const saveAction=async(target,action)=>{
   const saved=target.waitForResponse(response=>response.url()===base+'/api/session'&&response.request().method()==='PUT');
   await action();const response=await saved;assert.equal(response.status(),200,await response.text());
   // Phones and laptops say "Saved"; the glasses keep "Saved in your kitchen".
   await target.waitForFunction(()=>['Saved','Saved in your kitchen'].includes(document.querySelector('#connection')?.textContent));return getSession();
  };
  const noOverflow=async(target,label)=>assert.equal(await target.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,label);
  const cards=()=>page.locator('#dashboard-results [data-action="select-recipe"]');
  const card=id=>page.locator(`#dashboard-results [data-action="select-recipe"][data-id="${id}"]`);
  const filter=name=>page.locator(`.dashboard-filters [data-action="dashboard-filter"][data-filter="${name}"]`);
  const noSiteCook=async()=>{
   assert.equal(await page.locator('[data-action="guided-begin"], [data-action="guided-start"], [data-action="guided-finish"], [data-action="resume-cook"], [data-action="read-recipe"], [data-action="dashboard-resume"], [data-action="add"], #add-recipe, [data-action="mealie"]').filter({visible:true}).count(),0,'The companion does not expose browser cooking or recipe import');
   assert.equal(await page.locator('[data-action="connect-glasses"], a[href^="fb-viewapp:"]').filter({visible:true}).count(),0,'The companion does not expose glasses installation');
   assert.ok(await page.locator('[data-action="preview-glasses"]').filter({visible:true}).count()>0,'Glasses preview is available');
  };
  const baseline=await getSession();
  await page.goto(base);await page.locator('#dashboard-search').waitFor();await card(recipe.id).waitFor();
  assert.equal(await card(plainRecipe.id).count(),1,'Text-only recipes are listed too: a step video is optional');
  assert.equal(await filter('video').count(),0,'No With video filter');
  assert.equal(await filter('all').getAttribute('aria-pressed'),'true');
  const allCards=await cards().count();assert.ok(allCards>=1);
  assert.deepEqual(await getSession(),baseline);await noSiteCook();pass('dashboard lists recipes with and without step videos');
  const search=page.locator('#dashboard-search');
  await search.fill('Kitchen flow');await page.waitForFunction(()=>document.querySelectorAll('#dashboard-results [data-action="select-recipe"]').length===1);
  assert.equal(await cards().first().getAttribute('data-id'),recipe.id);
  assert.equal(await search.evaluate(node=>node===document.activeElement),true);
  await search.fill('test broccoli');await card(recipe.id).waitFor();assert.equal(await cards().count(),1);
  await search.fill('a recipe that does not exist');await page.waitForFunction(()=>document.querySelectorAll('#dashboard-results [data-action="select-recipe"]').length===0);
  assert.ok((await page.locator('#dashboard-results').innerText()).trim());
  assert.equal(await search.evaluate(node=>node===document.activeElement),true);
  await search.fill('');await card(recipe.id).waitFor();assert.equal(await cards().count(),allCards);pass('title and ingredient search retain focus and recover from empty results');
  await filter('started').click();assert.equal(await cards().count(),0);assert.equal(await filter('started').getAttribute('aria-pressed'),'true');
  await filter('all').click();await card(recipe.id).waitFor();assert.deepEqual(await getSession(),baseline);assert.equal(writes.length,0);pass('All and In progress filters are read-only');
  const failedImage=card(recipe.id).locator('.dashboard-card-image[data-image-error="true"]');await failedImage.waitFor();
  assert.equal(await failedImage.locator('img').isVisible(),false);assert.equal(await failedImage.locator('.dashboard-media-fallback').isVisible(),true);pass('failed poster keeps a usable recipe card');
  fs.mkdirSync(artifacts,{recursive:true});await noOverflow(page,'Desktop companion fits');
  await page.screenshot({path:path.join(artifacts,'companion-dashboard-desktop-test.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});await noOverflow(page,'Mobile companion fits');
  assert.ok((await search.boundingBox()).height>=44);for(const name of ['all','started'])assert.ok((await filter(name).boundingBox()).height>=44);
  await page.screenshot({path:path.join(artifacts,'companion-dashboard-mobile-test.png'),fullPage:true});pass('desktop and mobile companion layout');
  await page.setViewportSize({width:1440,height:1000});
  // Launch the generic preview in the current tab without requiring a public
  // installation URL. Returning to the companion restores the full catalogue.
  const assertPreviewUrl=(url,id)=>{
   const location=new URL(url);assert.equal(location.pathname,'/glasses');
   for(const [key,value] of Object.entries({preview:'1',demo:'1',speed:'1'}))assert.equal(location.searchParams.get(key),value);
   if(id)assert.equal(location.searchParams.get('recipe'),id);
  };
  const returnToKitchen=async(target,id)=>{
   const back=target.locator('[data-preview-kitchen]');
   const destination=new URL(await back.getAttribute('href'),base);
   assert.equal(destination.pathname,'/');assert.equal(destination.searchParams.get('recipe'),id);
   for(const key of ['preview','demo','speed'])assert.equal(destination.searchParams.has(key),false);
   await back.click();await target.locator('#main [data-action="preview-glasses"]').waitFor();
   for(const key of ['preview','demo','speed'])assert.equal(new URL(target.url()).searchParams.has(key),false);
  };
  await page.locator('.topbar [data-action="preview-glasses"]').click();
  await page.locator('.glasses-preview .guided-live').waitFor();assertPreviewUrl(page.url());
  const genericRecipe=new URL(page.url()).searchParams.get('recipe');assert.ok(genericRecipe);
  assert.match(await page.locator('.preview-title p').innerText(),/real time/);
  assert.deepEqual(await getSession(),baseline);assert.equal(writes.length,0);assert.equal(connectionRequests.length,0);
  await page.screenshot({path:path.join(artifacts,'glasses-preview-desktop-test.png'),fullPage:true});
  await returnToKitchen(page,genericRecipe);
  await page.locator('.topbar button[data-action="dashboard-home"]').click();await card(recipe.id).waitFor();
  assert.equal(await cards().count(),allCards);pass('generic glasses preview uses real-time practice and returns to the full catalogue without writes');
  await page.setViewportSize({width:390,height:844});
  await card(recipe.id).focus();await page.keyboard.press('Enter');await page.locator('#main [data-action="preview-glasses"]').waitFor();
  assert.deepEqual(await getSession(),baseline);assert.equal(writes.length,0);await noSiteCook();pass('keyboard recipe preview is presentation-only');
  await page.getByRole('button',{name:'See the steps',exact:true}).click();await page.locator('#modal[open]').waitFor();
  assert.match(await page.locator('#modal').innerText(),/test broccoli/);assert.deepEqual(await getSession(),baseline);assert.equal(writes.length,0);
  await page.locator('#modal [data-action="jump"][data-index="2"]').click();
  assert.match(await page.locator('.preview-caption-row').innerText(),/Serve vegetables/);assert.deepEqual(await getSession(),baseline);assert.equal(writes.length,0);
  await page.getByRole('button',{name:'See the steps',exact:true}).click();await page.locator('#modal [data-action="jump"][data-index="0"]').click();
  assert.deepEqual(await getSession(),baseline);assert.equal(writes.length,0);pass('step review and preview selection never start or select a cook');
  const ingredient=page.locator('#main [data-action="ingredient"][data-index="0"]');
  const readySession=await saveAction(page,()=>ingredient.click());assert.deepEqual(readySession.recipes[recipe.id].checkedIngredients,[0]);assert.equal(readySession.activeRecipeId,baseline.activeRecipeId);
  assert.equal(await ingredient.getAttribute('aria-pressed'),'true');assert.equal(await ingredient.evaluate(node=>node===document.activeElement),true);pass('ingredient readiness persists without selecting the cooking recipe');
  const player=page.locator('[data-step-video-host] video'),surface=page.locator('[data-video-action="play"]');
  await player.waitFor();await player.evaluate(video=>video.readyState>=1?undefined:new Promise(resolve=>video.addEventListener('loadedmetadata',resolve,{once:true})));
  const beforeVideo=await getSession(),videoWrites=writes.length;
  await surface.click();await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.paused===false);
  await surface.click();await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.paused===true);
  assert.deepEqual(await getSession(),beforeVideo);assert.equal(writes.length,videoWrites);pass('recipe clip preview never changes cooking progress');
  await page.screenshot({path:path.join(artifacts,'companion-overview-mobile-test.png'),fullPage:true});
  await page.setViewportSize({width:1440,height:1000});
  await page.locator('#main [data-action="preview-glasses"]').click();
  await page.locator('[data-action="guided-start"][data-index="0"]').waitFor();assertPreviewUrl(page.url(),recipe.id);
  assert.match(await page.locator('[data-checklist-state="current"] h2').innerText(),/Add broccoli/);
  const previewPlayer=page.locator('[data-step-video-host] video');
  await previewPlayer.waitFor();await previewPlayer.evaluate(video=>video.readyState>=1?undefined:new Promise(resolve=>video.addEventListener('loadedmetadata',resolve,{once:true})));
  await page.locator('[data-video-action="play"]').click();await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.paused===false);
  await page.locator('[data-video-action="play"]').click();await page.waitForFunction(()=>document.querySelector('[data-step-video-host] video')?.paused===true);
  assert.deepEqual(await getSession(),beforeVideo);assert.equal(writes.length,videoWrites);pass('selected recipe opens in the scenic preview with working video and no saved-session writes');
  await page.locator('[data-action="guided-start"][data-index="0"]').click();
  await page.locator('[data-background-step="0"]').waitFor();
  assert.equal((await page.locator('[data-background-step="0"] [data-food-target]').textContent()).trim(),'0:04');
  await page.locator('[data-action="guided-finish"][data-index="1"]').click();
  await page.locator('[data-background-step="0"].is-overdue').waitFor();
  const food=page.locator('[data-action="guided-food-done"][data-index="0"]');
  await food.click();assert.equal(await food.count(),1,'A single click does not complete a food timer');
  await food.dblclick();await page.locator('[data-action="guided-finish"][data-index="2"]').waitFor();
  assert.equal(await page.locator('[data-background-step="0"]').count(),0);
  assert.deepEqual(await getSession(),beforeVideo);assert.equal(writes.length,videoWrites);assert.equal(connectionRequests.length,0);pass('preview cooking, parallel timer expiry and double-click completion stay entirely in practice state');
  await returnToKitchen(page,recipe.id);assert.deepEqual(await getSession(),beforeVideo);
  await page.locator('.topbar button[data-action="dashboard-home"]').click();await card(recipe.id).waitFor();
  assert.equal(await cards().count(),allCards);assert.equal(writes.length,videoWrites);pass('returning from a selected preview removes practice flags and restores every recipe');
  const glasses=await context.newPage();await glasses.setViewportSize({width:600,height:600});
  await glasses.goto(base+'/glasses?recipe='+encodeURIComponent(recipe.id));await glasses.locator('[data-action="guided-begin"]').waitFor();
  let running=await saveAction(glasses,()=>glasses.locator('[data-action="guided-begin"]').click());
  assert.ok(running.recipes[recipe.id].cook.steps.every(step=>step.startedAt===null));assert.deepEqual(running.recipes[recipe.id].checkedIngredients,[0]);
  running=await saveAction(glasses,()=>glasses.locator('[data-action="guided-start"][data-index="0"]').click());
  const activeCook=structuredClone(running.recipes[recipe.id].cook);assert.ok(activeCook.steps[0].startedAt);pass('glasses route still starts explicit cooking and keeps readiness');
  await page.goto(base);await page.locator('#dashboard-search').waitFor();await noSiteCook();
  await filter('started').click();await card(recipe.id).waitFor();assert.equal(await cards().count(),1);
  const resume=page.locator(`.dashboard-resume [data-action="preview-glasses"][data-id="${recipe.id}"]`);await resume.waitFor();assert.ok((await resume.boundingBox()).height>=44);
  const resumeBaseline=await getSession(),resumeWrites=writes.length;
  await resume.click();await page.locator('[data-action="guided-start"][data-index="0"]').waitFor();assertPreviewUrl(page.url(),recipe.id);
  await returnToKitchen(page,recipe.id);await sleep(4500);
  assert.deepEqual((await getSession()).recipes[recipe.id].cook,activeCook);assert.equal(writes.length,resumeWrites);pass('saved-cook dashboard opens a separate practice preview while preserving saved timer timestamps');
  await page.goto(base+'/?recipe='+encodeURIComponent(recipe.id));await page.locator('#main [data-action="preview-glasses"]').waitFor();await noSiteCook();
  assert.deepEqual((await getSession()).recipes[recipe.id].cook,activeCook);assert.equal(writes.length,resumeWrites);pass('recipe URL stays a companion overview during an active cook');
  await glasses.reload();await glasses.locator('[data-background-step="0"].is-overdue').waitFor();assert.deepEqual((await getSession()).recipes[recipe.id].cook,activeCook);pass('glasses retains the overdue cook while the website remains a companion');
  const localPage=await context.newPage();const localBaseline=await getSession(local.base);
  await localPage.goto(local.base);await localPage.locator('.topbar [data-action="preview-glasses"]').click();
  await localPage.locator('.glasses-preview .guided-live').waitFor();assertPreviewUrl(localPage.url());
  assert.equal(await localPage.locator('#modal[open]').count(),0,'Local previews need no connection or setup dialog');
  assert.deepEqual(await getSession(local.base),localBaseline);pass('local-only servers offer glasses preview without publishing or connection setup');
  await localPage.screenshot({path:path.join(artifacts,'glasses-preview-local-test.png'),fullPage:true});
  assert.deepEqual(errors,[],'Companion and glasses journeys emit no browser exceptions');pass('no browser exceptions');
  console.log(JSON.stringify({isolatedDatabase:true,passed,screenshots:['companion-dashboard-desktop-test.png','companion-dashboard-mobile-test.png','glasses-preview-desktop-test.png','companion-overview-mobile-test.png','glasses-preview-local-test.png'],errors},null,2));
 }finally{
  try{if(browser)await browser.close();}finally{try{await Promise.all(servers.map(stopServer));}finally{fs.rmSync(temporary,{recursive:true,force:true});}}
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
