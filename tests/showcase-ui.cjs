const {chromium}=require('playwright');
const {streamingOnly}=require('./stream-only.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const net=require('node:net');
const {pathToFileURL}=require('node:url');
const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');
const appRoot=path.resolve(__dirname,'..');
const sleep=milliseconds=>new Promise(resolve=>setTimeout(resolve,milliseconds));
const mediaOrigin='https://showcase-video-fixture.test';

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
  // The tour observes a disposable kitchen with deliberately saved progress.
  // Source clips are replaced in the browser by original generated media.
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mise-showcase-ui-'));
  let server,browser,serverError,serverLog='';
  const passed=[];
  try{
    const fixture=path.join(temporary,'original-test-pattern.webm');
    const generated=spawnSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=640x360:rate=20','-t','4','-an','-c:v','libvpx','-b:v','300k','-deadline','realtime','-cpu-used','8','-threads','1','-y',fixture],{encoding:'utf8',timeout:30000});
    assert.equal(generated.status,0,generated.error||generated.stderr);
    const clip=fs.readFileSync(fixture),port=await availablePort(),base=`http://127.0.0.1:${port}`,env={...process.env};
    for(const key of Object.keys(env))if(/^(MISE_|MEALIE_|OPENAI_)/.test(key))delete env[key];
    Object.assign(env,{MISE_DB_PATH:path.join(temporary,'test.sqlite3'),MISE_HOST:'127.0.0.1',MISE_PORT:String(port),PYTHONUNBUFFERED:'1'});
    server=spawn(path.join(appRoot,'.venv/bin/python'),['server.py'],{cwd:appRoot,env,stdio:['ignore','pipe','pipe']});
    server.on('error',error=>{serverError=error;});
    for(const stream of [server.stdout,server.stderr])stream.on('data',chunk=>{serverLog=(serverLog+chunk.toString()).slice(-12000);});
    let ready=false;
    for(let attempt=0;attempt<100;attempt++){
      if(serverError)throw serverError;
      if(server.exitCode!==null)throw new Error(`Test server exited: ${serverLog}`);
      try{if((await fetch(base+'/api/status',{signal:AbortSignal.timeout(500)})).ok){ready=true;break;}}catch{}
      await sleep(100);
    }
    assert.ok(ready,serverLog);
    browser=streamingOnly(await chromium.launch({channel:'chrome',headless:true}));
    const context=await browser.newContext({viewport:{width:1280,height:800},reducedMotion:'reduce'});
    context.setDefaultTimeout(15000);
    const errors=[];
    context.on('page',page=>page.on('pageerror',error=>errors.push(String(error))));
    await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    await context.route(mediaOrigin+'/**',async route=>{
      const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range||'');
      const headers={'access-control-allow-origin':'*','accept-ranges':'bytes','cache-control':'no-store'};
      if(range){
        const start=Number(range[1]),end=range[2]?Math.min(Number(range[2]),clip.length-1):clip.length-1;
        return route.fulfill({status:206,contentType:'video/webm',headers:{...headers,'content-range':`bytes ${start}-${end}/${clip.length}`},body:clip.subarray(start,end+1)});
      }
      return route.fulfill({status:200,contentType:'video/webm',headers,body:clip});
    });
    const request=context.request;
    const getSession=async()=>{
      const response=await request.get(base+'/api/session');assert.equal(response.status(),200);return response.json();
    };
    const libraryResponse=await request.get(base+'/api/recipes');assert.equal(libraryResponse.status(),200);
    const library=await libraryResponse.json();
    const tourRecipe=library.recipes.find(recipe=>recipe.id==='banana-pancakes');
    const savedRecipe=library.recipes.find(recipe=>recipe.id==='tomato-soup');
    assert.ok(tourRecipe&&savedRecipe,'Both bundled recipes are available in the disposable kitchen');
    // The bundled recipes have no clips: serve these two with synthetic ones.
    for(const recipe of [tourRecipe,savedRecipe])for(const [index,step] of recipe.steps.entries()){
      step.video={url:`${mediaOrigin}/${recipe.id}/${index}.webm`,sourceUrl:'https://example.com/original-qa-clip',posterUrl:null,credit:'Locally generated QA clip',caption:`Demonstration ${index}`,startSeconds:0,endSeconds:4};
    }
    await context.route(base+'/api/recipes',route=>route.request().method()==='GET'?route.fulfill({json:library}):route.continue());
    // Glasses, practice and the tour read one recipe at a time: serve the same local-clip copies.
    await context.route(url=>url.origin===base&&url.pathname.startsWith('/api/recipes/'),route=>{
      if(route.request().method()!=='GET')return route.continue();
      const id=decodeURIComponent(new URL(route.request().url()).pathname.slice('/api/recipes/'.length));
      const recipe=library.recipes.find(item=>item.id===id);
      return recipe?route.fulfill({json:recipe}):route.continue();
    });
    const {createCook,startCookStep,finishCookStep}=await import(pathToFileURL(path.join(appRoot,'web/guided.js')).href);
    const initialTime=Date.now();
    let savedCook=createCook(savedRecipe,initialTime-120000);
    savedCook=startCookStep(savedCook,0,initialTime-110000);
    savedCook=finishCookStep(savedCook,0,initialTime-100000);
    const initial=await getSession();
    initial.activeRecipeId=savedRecipe.id;
    initial.recipes[savedRecipe.id]={stepIndex:1,completed:[0],checkedIngredients:[0],cook:savedCook};
    initial.notes[savedRecipe.id]='Saved cooking notes must survive the product demo.';
    const seeded=await request.put(base+'/api/session',{data:initial});assert.equal(seeded.status(),200,await seeded.text());
    const baseline=await getSession(),writes=[];
    context.on('request',request=>{
      if(new URL(request.url()).origin===base&&new URL(request.url()).pathname.startsWith('/api/')&&!['GET','HEAD','OPTIONS'].includes(request.method()))writes.push({url:request.url(),method:request.method()});
    });
    const page=await context.newPage();
    await page.clock.install({time:initialTime-1000});await page.clock.pauseAt(initialTime);
    await page.goto(base);

    await page.locator('[data-action="watch-demo"]').first().click();
    const dock=page.locator('#showcase-controls');await dock.waitFor();
    const initialTourURL=page.url(),tourURL=new URL(initialTourURL);
    assert.equal(tourURL.pathname,'/glasses');
    for(const name of ['preview','demo','tour','speed'])assert.equal(tourURL.searchParams.get(name),'1');
    assert.equal(tourURL.searchParams.get('recipe'),tourRecipe.id);
    assert.match(await dock.innerText(),/Guided demo · timings compressed/i);
    assert.equal(await page.locator('.preview-scene').isVisible(),true);
    const control=name=>dock.locator(`[data-action="showcase-${name}"]`);
    const position=async()=>Number(await page.locator('#showcase-position').inputValue());
    const current=()=>page.locator('[data-checklist-state="current"]');
    // While the pan heats, the large waiting clock (time left) is its one clock.
    const elapsed=()=>page.locator('[data-waiting-clock="4"] [data-clock-value]');
    const physical=()=>page.locator('#main [data-action="guided-start"], #main [data-action="guided-finish"], #main [data-action="guided-handoff"], #main [data-action="guided-food-done"], #main [data-action="guided-undo"], #main [data-action="guided-again"]');
    const assertReadOnly=async()=>{
      assert.ok(await physical().count()>0,'The tour still shows the actual cooking controls');
      assert.equal(await physical().evaluateAll(buttons=>buttons.every(button=>button.disabled)),true,'Physical cooking actions are disabled in the automated tour');
      assert.deepEqual(await getSession(),baseline);
      assert.deepEqual(writes,[]);
    };
    const ensurePlaying=async wanted=>{
      const paused=/Resume demo/i.test(await control('toggle').innerText());
      if(paused===wanted)await control('toggle').click();
      assert.match(await control('toggle').innerText(),wanted?/Pause demo/i:/Resume demo/i);
    };
    const signature=async()=>({
      chapter:await dock.getAttribute('data-current-chapter'),
      index:await current().getAttribute('data-checklist-index'),
      heading:await current().getByRole('heading').innerText(),
      complete:await page.locator('.checklist-count').innerText(),
      food:(await page.locator('#main [data-waiting-clock]').allInnerTexts()).join(' '),
    });
    const assertClip=async index=>{
      const expected=`${mediaOrigin}/${tourRecipe.id}/${index}.webm`;
      await current().locator('video').waitFor();
      for(let attempt=0;attempt<100;attempt++){
        if(await current().locator('video').evaluate(video=>video.currentSrc)===expected)return;
        await sleep(50);
      }
      assert.equal(await current().locator('video').evaluate(video=>video.currentSrc),expected);
    };
    await current().waitFor();
    const opening=await signature();
    assert.equal(opening.chapter,'0');assert.equal(await position(),0);
    assert.equal(opening.index,'3');
    await assertReadOnly();
    passed.push('Watch demo opens the scenic compressed-time tour with cooking controls disabled and saved progress intact');

    // Arrange an already-partly-watched clip without advancing the authored
    // scene. Replay must reset media even though the cook signature is equal.
    await ensurePlaying(false);await assertClip(3);
    for(let attempt=0;attempt<100&&!(await current().locator('video').evaluate(video=>video.readyState>=2));attempt++)await sleep(50);
    assert.ok(await current().locator('video').evaluate(video=>video.readyState>=2),'The generated regression clip loaded');
    await current().locator('video').evaluate(video=>{video.currentTime=2.5;});
    await control('replay').click();
    assert.equal(await position(),0);
    assert.equal(await dock.getAttribute('data-current-chapter'),'0');
    assert.ok(await current().locator('video').evaluate(video=>video.currentTime<0.75),'Replay rewinds the clip while staying in the opening scene');
    await ensurePlaying(false);
    const scrubber=page.locator('#showcase-position');
    await scrubber.focus();await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowRight');
    assert.equal(await position(),3);
    await current().locator('video').evaluate(video=>{video.currentTime=2.5;});
    await page.keyboard.press('ArrowLeft');
    assert.equal(await position(),2);
    assert.ok(await current().locator('video').evaluate(video=>video.currentTime<0.1),'Seeking backwards within a scene rewinds its clip');
    assert.equal(await current().locator('video').evaluate(video=>video.paused),true,'A paused seek does not start clip playback');
    await control('replay').click();
    await assertReadOnly();
    passed.push('Replay and seeking rewind the clip within an unchanged step, while paused seeks keep media paused');

    await control('next').click();assert.equal(await dock.getAttribute('data-current-chapter'),'1');
    assert.equal(await current().getAttribute('data-checklist-index'),'4');
    assert.match(await current().innerText(),/Start 1:30/);
    await control('next').click();assert.equal(await dock.getAttribute('data-current-chapter'),'2');
    await page.clock.fastForward(1000);assert.equal(await position(),12);
    await control('previous').click();assert.equal(await dock.getAttribute('data-current-chapter'),'1');
    assert.equal(await position(),6,'Previous scene moves to the prior chapter after playback has advanced inside the current one');
    await control('next').click();
    assert.equal(await dock.getAttribute('data-current-chapter'),'2');
    await elapsed().waitFor();assert.equal(await elapsed().textContent(),'1:30');
    assert.match(await page.locator('#main [data-up-next]').innerText(),/^Coming up · in 1:30\s+COOK$/);
    assert.equal(await page.locator('#main [data-foreground-step]').isVisible(),false,'No second, visible clock in the rail');
    await ensurePlaying(true);await page.clock.fastForward(2000);
    const beforePause={position:await position(),food:await elapsed().textContent(),chapter:await dock.getAttribute('data-current-chapter')};
    assert.ok(beforePause.position>=12&&beforePause.position<19);
    await control('toggle').click();
    await page.clock.fastForward(5000);
    assert.deepEqual({position:await position(),food:await elapsed().textContent(),chapter:await dock.getAttribute('data-current-chapter')},beforePause,'Pause freezes both the tour playhead and food time');
    passed.push('chapter controls move through the authored flow and Pause freezes the visible food clock');

    // Reading details must not skip scenes behind the dialog, and closing a
    // dialog must respect the viewer's earlier Pause choice.
    await page.getByRole('button',{name:'Step details',exact:true}).click();
    const dialog=page.getByRole('dialog');await dialog.waitFor();
    const pausedDialog=await position();
    await page.clock.fastForward(10000);
    assert.equal(await position(),pausedDialog);assert.equal(await elapsed().textContent(),beforePause.food);
    await dialog.getByRole('button',{name:'Close',exact:true}).click();
    await page.clock.fastForward(3000);
    assert.equal(await position(),pausedDialog,'Closing details preserves a manual Pause');
    assert.match(await control('toggle').innerText(),/Resume demo/);
    await ensurePlaying(true);await page.clock.fastForward(1000);
    assert.ok(await position()>pausedDialog);assert.notEqual(await elapsed().textContent(),beforePause.food);
    await page.getByRole('button',{name:'More cooking tools',exact:true}).click();
    await dialog.waitFor();
    assert.equal(await dialog.locator('[data-action="practice-feedback"], [data-action="feedback"]').count(),0,'The read-only tour does not expose feedback writes');
    const playingDialog={position:await position(),food:await elapsed().textContent()};
    await page.clock.fastForward(10000);
    assert.equal(await position(),playingDialog.position);assert.equal(await elapsed().textContent(),playingDialog.food);
    await dialog.getByRole('button',{name:'Close',exact:true}).click();
    await page.clock.fastForward(1000);
    assert.ok(await position()>playingDialog.position,'Closing a dialog resumes a previously playing tour');
    passed.push('read-only dialogs freeze the tour and restore the previous playing or paused state');

    await control('next').click();
    assert.equal(await dock.getAttribute('data-current-chapter'),'3');
    assert.equal(await current().getAttribute('data-checklist-index'),'4','A due timer does not move the cook on');
    assert.equal(await page.evaluate(()=>document.querySelector('.guided-live')?.classList.contains('is-overdue')),true);
    await assertReadOnly();
    await control('next').click();
    assert.equal(await dock.getAttribute('data-current-chapter'),'4');
    assert.equal(await current().getAttribute('data-checklist-index'),'5');
    assert.match(await current().innerText(),/COOK/);
    assert.equal(await page.locator('[data-waiting-clock="5"] [data-clock-value]').innerText(),'2:00','The next timer starts at the scripted confirmation');
    await assertReadOnly();
    await control('next').click();assert.equal(await dock.getAttribute('data-current-chapter'),'5');
    await control('next').click();
    assert.equal(await dock.getAttribute('data-current-chapter'),'6');
    assert.equal(await current().getAttribute('data-checklist-index'),'6');
    assert.equal(await page.locator('[data-waiting-clock="6"] [data-clock-value]').innerText(),'1:30');
    await control('next').click();
    assert.equal(await dock.getAttribute('data-current-chapter'),'7');
    assert.equal(await current().getAttribute('data-checklist-index'),'7');
    await assertClip(7);await assertReadOnly();
    passed.push('the scripted tour shows a due timer, the confirmation and the next timer without saving a cook');
    const artifacts=path.join(appRoot,'artifacts');fs.mkdirSync(artifacts,{recursive:true});
    await page.mouse.move(0,0);await page.screenshot({path:path.join(artifacts,'showcase-step-fixture.png'),fullPage:false});

    await page.locator('#showcase-position').focus();await page.keyboard.press('End');
    await page.getByRole('region',{name:'Cooking timing summary',exact:true}).waitFor();
    assert.equal(await position(),55);
    await assertReadOnly();
    await page.clock.fastForward(10000);assert.equal(await position(),55,'The tour stops at its declared end');
    await page.screenshot({path:path.join(artifacts,'showcase-summary-fixture.png'),fullPage:false});
    await control('replay').click();
    await current().waitFor();assert.equal(await position(),0);
    assert.deepEqual(await signature(),opening,'Replay rebuilds the same deterministic opening snapshot');
    await assertReadOnly();
    passed.push('the timeline reaches its summary and Replay restores the exact opening checkpoint');

    const deviceLink=page.locator('[data-preview-device]'),deviceURL=new URL(await deviceLink.getAttribute('href'),base);
    assert.equal(deviceURL.searchParams.get('tour'),'1');assert.equal(deviceURL.searchParams.get('demo'),'1');
    assert.equal(deviceURL.searchParams.has('preview'),false);
    await deviceLink.click();await dock.waitFor();await current().waitFor();
    assert.equal(new URL(page.url()).searchParams.get('tour'),'1');await assertReadOnly();
    await page.goto(initialTourURL);await dock.waitFor();
    const kitchenLink=page.locator('[data-preview-kitchen]');
    const kitchenURL=new URL(await kitchenLink.getAttribute('href'),base);
    for(const name of ['preview','demo','tour','speed'])assert.equal(kitchenURL.searchParams.has(name),false);
    await kitchenLink.click();
    assert.equal(new URL(page.url()).pathname,'/');
    for(const name of ['preview','demo','tour','speed'])assert.equal(new URL(page.url()).searchParams.has(name),false);
    assert.deepEqual(await getSession(),baseline);assert.deepEqual(writes,[]);
    passed.push('device view keeps tour mode and Back to kitchen removes every demonstration flag');

    await page.goto(initialTourURL);await dock.waitFor();
    await control('try').click();
    const practiceURL=new URL(page.url());
    assert.equal(practiceURL.searchParams.has('tour'),false);
    for(const name of ['preview','demo','speed'])assert.equal(practiceURL.searchParams.get(name),'1');
    assert.equal(practiceURL.searchParams.get('recipe'),tourRecipe.id);
    await page.locator('[data-action="guided-finish"][data-index="0"]').waitFor();
    assert.equal(await dock.isVisible(),false);
    const firstPracticeAction=page.locator('[data-action="guided-finish"][data-index="0"]');
    assert.equal(await firstPracticeAction.isEnabled(),true);
    await firstPracticeAction.click();
    await page.locator('[data-action="guided-finish"][data-index="1"]').waitFor();
    assert.deepEqual(await getSession(),baseline);assert.deepEqual(writes,[]);
    passed.push('Try it yourself leaves automation and enables an independent real-time practice cook');

    assert.deepEqual(await getSession(),baseline);
    assert.deepEqual(writes,[]);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({isolatedDatabase:true,syntheticMedia:true,passed,errors},null,2));
  }finally{
    try{if(browser)await browser.close();}finally{try{await stopServer(server);}finally{fs.rmSync(temporary,{recursive:true,force:true});}}
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
