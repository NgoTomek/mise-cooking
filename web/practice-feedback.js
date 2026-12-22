import {timingFor} from './guided.js';
import {clockLabel} from './state.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const hasTime=value=>typeof value==='number'&&Number.isFinite(value);
const categories=Object.freeze({
  'unclear-instruction':'Unclear instruction',
  'clip-did-not-help':'Clip didn’t help',
  'awkward-timing':'Awkward timing',
});

// Capture at the moment feedback is opened, before the user spends time
// typing. The supplied index is the displayed step, which can differ from
// the scheduler's active step when a timed handoff is on screen.
export function snapshotPracticeFeedback({recipe,cook,stepIndex,stepLabel,realNow=Date.now(),cookingNow=realNow,speed=1}) {
  if(!recipe?.id||!cook?.id||!Array.isArray(cook.steps))throw new TypeError('Open a practice cook before leaving feedback.');
  if(!hasTime(realNow)||!hasTime(cookingNow)||!hasTime(speed)||speed<=0)throw new TypeError('Feedback needs valid clock readings.');
  const step=stepIndex===null?null:cook.steps.find(value=>value.index===stepIndex);
  if(stepIndex!==null&&!step)throw new RangeError('The feedback checkpoint does not exist.');
  return {
    id:crypto.randomUUID(),type:'practice-feedback',version:1,
    recipeId:recipe.id,recipeTitle:String(recipe.title||''),cookId:cook.id,
    flowVersion:cook.flowVersion??1,stepIndex:step?.index??null,
    stepLabel:String(stepLabel??step?.label??'Cooking summary'),
    at:realNow,simulatedAt:cookingNow,speed,
    runningFoodTimers:cook.steps.filter(value=>hasTime(value.startedAt)&&!hasTime(value.completedAt)
      &&(value.background||(hasTime(value.plannedSeconds)&&value.plannedSeconds>0))).map(value=>({
        stepIndex:value.index,label:String(value.runningLabel||value.label||''),
        startedAt:value.startedAt,plannedSeconds:value.plannedSeconds??null,
        ...timingFor(value,cookingNow),
      })),
  };
}

export function practiceFeedbackFormHTML(snapshot) {
  const checkpoint=snapshot.stepIndex===null?snapshot.stepLabel:`Step ${snapshot.stepIndex+1} · ${snapshot.stepLabel}`;
  return `<form id="practice-feedback-form" class="form-stack">
    <p class="practice-feedback-context">${esc(checkpoint)}</p>
    <fieldset class="practice-feedback-categories"><legend>What got in the way?</legend>${Object.entries(categories).map(([value,label])=>`<label><input type="radio" name="category" value="${value}" required> <span>${label}</span></label>`).join('')}</fieldset>
    <label>Anything else? <span class="form-help">Optional</span><textarea name="note" maxlength="2000" placeholder="What would make this step easier?"></textarea></label>
    <p class="form-help">Includes this checkpoint and its timer readings${snapshot.speed===1?'':` (${esc(snapshot.speed)}× practice clock)`}.</p>
    <p class="practice-feedback-status form-help" role="status" aria-live="polite"></p>
    <button class="button primary" type="submit">Save feedback</button>
  </form>`;
}

// Read the captured clock values, never re-calculate old reports using today.
export function practiceFeedbackReviewHTML(records) {
  const reports=[...records].sort((a,b)=>(hasTime(b.at)?b.at:0)-(hasTime(a.at)?a.at:0));
  if(!reports.length)return '<p class="form-help">No practice feedback yet. Reports saved during a glasses preview will appear here.</p>';
  return `<section class="practice-feedback-review" aria-label="Practice feedback">${reports.map(report=>{
    const date=new Date(hasTime(report.at)?report.at:NaN),validDate=hasTime(date.getTime());
    const checkpoint=Number.isInteger(report.stepIndex)&&report.stepIndex>=0?`Step ${report.stepIndex+1} · ${report.stepLabel||''}`:report.stepLabel||'Cooking summary';
    const category=Object.hasOwn(categories,report.category)?categories[report.category]:report.category||'Feedback';
    const timers=(Array.isArray(report.runningFoodTimers)?report.runningFoodTimers:[]).map(timer=>{
      const elapsed=hasTime(timer.elapsedSeconds)?clockLabel(timer.elapsedSeconds):'Unknown';
      const goal=hasTime(timer.plannedSeconds)&&timer.plannedSeconds>0?` / ${clockLabel(timer.plannedSeconds)} goal`:' elapsed';
      const overdue=hasTime(timer.overdueSeconds)&&timer.overdueSeconds>0?` · ${clockLabel(timer.overdueSeconds)} overdue`:'';
      return `<li><span>${esc(timer.label)}</span><span>${esc(elapsed+goal+overdue)}</span></li>`;
    }).join('');
    return `<article class="practice-feedback-card">
      <header><h3>${esc(report.recipeTitle||report.recipeId||'Recipe')}</h3><span class="practice-feedback-category">${esc(category)}</span></header>
      <p class="practice-feedback-context">${esc(checkpoint)}</p>
      <p class="form-help">${validDate?`<time datetime="${date.toISOString()}">${esc(date.toLocaleString('en-GB',{day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}))}</time>`:'Time unavailable'} · ${hasTime(report.speed)&&report.speed!==1?`${esc(report.speed)}× practice clock`:'Real-time practice'}</p>
      ${report.note?`<p class="practice-feedback-note">${esc(report.note).replace(/\r?\n/g,'<br>')}</p>`:''}
      ${timers?`<div class="practice-feedback-timers"><p class="form-help">Food timers when reported</p><ul>${timers}</ul></div>`:''}
    </article>`;
  }).join('')}</section>`;
}

// Match the server's conservative JSON budget, including its default spaces
// and ASCII escapes. Refuse a full store instead of deleting older reports.
function feedbackFits(records) {
  const ascii=JSON.stringify(records).replace(/[\u007f-\uffff]/g,char=>'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0'));
  return records.length<=200&&ascii.length+(ascii.match(/[,:]/g)?.length??0)<=100000;
}

// This intentionally reads and saves the real session rather than accepting
// the disposable practice state. A conflict gets a fresh read, so concurrent
// cooking actions, notes and other feedback survive. Reusing the captured ID
// also makes an explicit retry safe if a previous response was lost.
export async function savePracticeFeedback(api,snapshot,{category,note='',maxAttempts=3}={}) {
  if(!Object.hasOwn(categories,category))throw new TypeError('Choose what got in the way.');
  if(typeof note!=='string'||note.length>2000)throw new TypeError('Keep your feedback to 2,000 characters.');
  if(snapshot?.type!=='practice-feedback'||!snapshot.id)throw new TypeError('Open the feedback form again before saving.');
  if(!Number.isInteger(maxAttempts)||maxAttempts<1||maxAttempts>5)throw new RangeError('Feedback retries must be between one and five attempts.');
  const feedback={...structuredClone(snapshot),category,note:note.trim()};
  for(let attempt=0;attempt<maxAttempts;attempt++) {
    const current=await api('/api/session');
    if(!current||!Number.isInteger(current.revision)||!Array.isArray(current.feedback))throw new Error('Feedback was not saved: the kitchen returned an invalid session.');
    const existing=current.feedback.find(value=>value.id===feedback.id);
    if(existing)return {feedback:structuredClone(existing),session:current,alreadySaved:true};
    const next=structuredClone(current);
    next.feedback.push(feedback);
    if(!feedbackFits(next.feedback))throw new Error('Feedback storage is full. Your report has not been saved; keep this note for the test organiser.');
    try {
      const session=await api('/api/session',{method:'PUT',body:JSON.stringify(next)});
      return {feedback,session,alreadySaved:false};
    } catch(error) {
      if(error.status!==409)throw error;
      if(attempt===maxAttempts-1)throw new Error('Feedback could not be saved because the kitchen kept changing. Try saving again.');
    }
  }
}
