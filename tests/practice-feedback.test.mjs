import test from 'node:test';
import assert from 'node:assert/strict';
import {snapshotPracticeFeedback,practiceFeedbackFormHTML,practiceFeedbackReviewHTML,savePracticeFeedback} from '../web/practice-feedback.js';

const sampleCook=()=>({
  id:'practice-cook',flowVersion:2,startedAt:1000,finishedAt:null,
  steps:[
    {index:0,label:'Broccoli',runningLabel:'Broccoli in pot',background:true,plannedSeconds:45,startedAt:1000,completedAt:null},
    {index:1,label:'Add peas',background:true,plannedSeconds:10,startedAt:null,completedAt:null},
    {index:2,label:'Get bowl ready',background:false,plannedSeconds:null,startedAt:1000,completedAt:null},
    {index:3,label:'Toast seeds',background:false,plannedSeconds:10,startedAt:1000,completedAt:11000},
    {index:4,label:'Water',runningLabel:'Water heating',background:true,plannedSeconds:null,startedAt:0,completedAt:null},
  ],
});
const snapshot=()=>snapshotPracticeFeedback({recipe:{id:'noodles',title:'Noodle bowl'},cook:sampleCook(),stepIndex:1,
  realNow:1500,cookingNow:51000,speed:10});
const session=()=>({revision:7,activeRecipeId:'dinner',recipes:{dinner:{stepIndex:2,completed:[0,1],checkedIngredients:[0],cook:{id:'real-cook',startedAt:1}}},
  timers:[{id:'real-food',deadline:90000,status:'running'}],notes:{dinner:'Keep the broth'},feedback:[{kind:'helpful',note:'Old note'}]});

test('captures the displayed handoff and open-time food clocks independently of demo progress',()=>{
  const cook=sampleCook(),before=structuredClone(cook);
  const report=snapshotPracticeFeedback({recipe:{id:'noodles',title:'Noodle bowl'},cook,stepIndex:1,realNow:1500,cookingNow:51000,speed:10});
  assert.deepEqual(cook,before);
  assert.equal(report.stepIndex,1);
  assert.equal(report.stepLabel,'Add peas');
  assert.equal(report.at,1500);
  assert.equal(report.simulatedAt,51000);
  assert.equal(report.speed,10);
  assert.deepEqual(report.runningFoodTimers,[
    {stepIndex:0,label:'Broccoli in pot',startedAt:1000,plannedSeconds:45,elapsedSeconds:50,remainingSeconds:0,overdueSeconds:5,deadline:46000},
    {stepIndex:4,label:'Water heating',startedAt:0,plannedSeconds:null,elapsedSeconds:51,remainingSeconds:null,overdueSeconds:0,deadline:null},
  ]);
  cook.steps[0].startedAt=999999;cook.steps[1].label='Changed later';
  assert.equal(report.runningFoodTimers[0].startedAt,1000);
  assert.equal(report.stepLabel,'Add peas');
});

test('summary feedback has no invented active step and rejects stale displayed indices',()=>{
  const report=snapshotPracticeFeedback({recipe:{id:'noodles'},cook:sampleCook(),stepIndex:null,realNow:20});
  assert.equal(report.stepIndex,null);assert.equal(report.stepLabel,'Cooking summary');
  assert.throws(()=>snapshotPracticeFeedback({recipe:{id:'noodles'},cook:sampleCook(),stepIndex:99}),/checkpoint does not exist/);
});

test('feedback form escapes captured labels and offers required categories and a bounded optional note',()=>{
  const html=practiceFeedbackFormHTML({...snapshot(),stepLabel:'<img src=x onerror=alert(1)>'});
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img'));
  assert.equal((html.match(/name="category"/g)||[]).length,3);
  assert.equal((html.match(/required/g)||[]).length,3);
  assert.ok(html.includes('name="note" maxlength="2000"'));
  assert.ok(html.includes('10× practice clock'));
});

test('saves only feedback on a freshly read real session and leaves every cooking field unchanged',async()=>{
  const original=session(),before=structuredClone(original),report=snapshot(),reportBefore=structuredClone(report);
  const calls=[];
  const result=await savePracticeFeedback(async(path,options)=>{
    calls.push([path,options]);
    if(!options)return original;
    const sent=JSON.parse(options.body);
    assert.deepEqual({...sent,feedback:before.feedback},before);
    return {...sent,revision:8};
  },report,{category:'awkward-timing',note:'  Prep the bowl earlier  '});
  assert.deepEqual(original,before);assert.deepEqual(report,reportBefore);
  assert.equal(calls.length,2);assert.equal(calls[1][1].method,'PUT');
  assert.equal(result.feedback.note,'Prep the bowl earlier');
  assert.equal(result.session.feedback.at(-1).cookId,'practice-cook');
  assert.equal(result.alreadySaved,false);
});

test('a revision conflict re-reads and preserves concurrent cook progress, notes and feedback',async()=>{
  let latest=session(),reads=0,writes=0;
  const report=snapshot();
  const result=await savePracticeFeedback(async(path,options)=>{
    if(!options){reads++;return structuredClone(latest);}
    writes++;
    if(writes===1){
      latest={...latest,revision:8,notes:{dinner:'New note'},recipes:{dinner:{stepIndex:3}},feedback:[...latest.feedback,{id:'other-tester',note:'Second report'}]};
      throw Object.assign(new Error('Conflict'),{status:409});
    }
    const next=JSON.parse(options.body);
    assert.equal(next.revision,8);
    assert.deepEqual({...next,feedback:latest.feedback},latest);
    assert.equal(next.feedback.at(-1).id,report.id);
    assert.equal(next.feedback.at(-1).simulatedAt,51000);
    latest={...next,revision:9};return latest;
  },report,{category:'clip-did-not-help'});
  assert.equal(reads,2);assert.equal(writes,2);
  assert.equal(result.session.feedback.length,3);
});

test('retry after a lost success response recognises its UUID and does not append twice',async()=>{
  let latest=session(),writes=0;const report=snapshot();
  const api=async(path,options)=>{
    if(!options)return structuredClone(latest);
    writes++;latest={...JSON.parse(options.body),revision:8};
    throw new Error('Connection interrupted');
  };
  await assert.rejects(savePracticeFeedback(api,report,{category:'unclear-instruction',note:'Which pot?'}),/Connection interrupted/);
  const result=await savePracticeFeedback(api,report,{category:'unclear-instruction',note:'Which pot?'});
  assert.equal(result.alreadySaved,true);assert.equal(writes,1);
  assert.equal(latest.feedback.filter(value=>value.id===report.id).length,1);
});

test('simultaneous submission of the same report is deduplicated after a conflict',async()=>{
  let latest=session(),writes=0;const report=snapshot();
  const result=await savePracticeFeedback(async(path,options)=>{
    if(!options)return structuredClone(latest);
    writes++;latest={...JSON.parse(options.body),revision:8};
    throw Object.assign(new Error('Conflict'),{status:409});
  },report,{category:'awkward-timing'});
  assert.equal(writes,1);assert.equal(result.alreadySaved,true);
});

test('persistent conflicts are bounded and failures never masquerade as a saved report',async()=>{
  let reads=0,writes=0;
  await assert.rejects(savePracticeFeedback(async(path,options)=>{
    if(!options){reads++;return session();}
    writes++;throw Object.assign(new Error('Conflict'),{status:409});
  },snapshot(),{category:'awkward-timing'}),/could not be saved.*kept changing/);
  assert.equal(reads,3);assert.equal(writes,3);
  let calls=0;
  await assert.rejects(savePracticeFeedback(async()=>{calls++;throw new Error('Offline');},snapshot(),{category:'awkward-timing'}),/Offline/);
  assert.equal(calls,1);
});

test('invalid input is rejected before contacting the saved kitchen',async()=>{
  const api=async()=>assert.fail('Should not contact session');
  await assert.rejects(savePracticeFeedback(api,snapshot(),{category:'other'}),/Choose what got in the way/);
  await assert.rejects(savePracticeFeedback(api,snapshot(),{category:'awkward-timing',note:'a'.repeat(2001)}),/2,000/);
});

test('capacity limits refuse new feedback without removing earlier reports',async()=>{
  for(const feedback of [Array.from({length:200},(_,index)=>({id:String(index)})),[{note:'あ'.repeat(17000)}]]) {
    const current={...session(),feedback},before=structuredClone(current);
    await assert.rejects(savePracticeFeedback(async(path,options)=>{
      assert.equal(options,undefined,'A full feedback store must not be written');return current;
    },snapshot(),{category:'awkward-timing'}),/storage is full/);
    assert.deepEqual(current,before);
  }
});

test('review shows newest reports first and their recorded food clocks without changing records',()=>{
  const records=[{...snapshot(),recipeTitle:'Earlier report',at:1000,category:'awkward-timing',note:'Get the bowl first'},
    {...snapshot(),recipeTitle:'Latest report',at:2000,category:'clip-did-not-help',note:'Show the texture'}];
  const before=structuredClone(records),html=practiceFeedbackReviewHTML(records);
  assert.ok(html.indexOf('Latest report')<html.indexOf('Earlier report'));
  assert.ok(html.includes('Step 2 · Add peas'));
  assert.ok(html.includes('Clip didn’t help'));
  assert.ok(html.includes('datetime="1970-01-01T00:00:02.000Z"'));
  assert.ok(html.includes('0:50 / 0:45 goal · 0:05 overdue'));
  assert.ok(html.includes('0:51 elapsed'));
  assert.ok(html.includes('10× practice clock'));
  assert.deepEqual(records,before);
});

test('review escapes every report field and handles empty or older incomplete reports',()=>{
  const malicious='<img src=x onerror="alert(1)">';
  const html=practiceFeedbackReviewHTML([{...snapshot(),recipeTitle:malicious,stepLabel:malicious,
    category:malicious,note:malicious+'\nSecond line',runningFoodTimers:[{label:malicious,elapsedSeconds:10,plannedSeconds:null}]}]);
  assert.ok(!html.includes('<img'));
  assert.equal((html.match(/&lt;img/g)||[]).length,5);
  assert.ok(html.includes('<br>Second line'));
  assert.ok(practiceFeedbackReviewHTML([]).includes('No practice feedback yet'));
  const older=practiceFeedbackReviewHTML([{recipeId:'noodles',stepIndex:null,at:'invalid'}]);
  assert.ok(older.includes('Cooking summary'));
  assert.ok(older.includes('Time unavailable'));
  assert.ok(!older.includes('NaN'));
});
