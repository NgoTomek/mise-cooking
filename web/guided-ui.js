import {activeCookIndex, timingFor, cookSummary, upcomingCook} from './guided.js';
import {clockLabel} from './state.js';
import {checklistHTML, refreshParallel, refreshUpNextCountdown} from './parallel-ui.js';
import {undoButtonHTML} from './cooking-cues.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const duration=seconds=>clockLabel(seconds);
const wallTime=time=>new Date(time).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'});

export const demoRecipe={
  id:'guided-noodle-demo',title:'Sesame noodles · timing demo',servings:'1 demo',description:'A practice cook with a 10× clock. Sample timings demonstrate the controls; use your packet and recipe timings when cooking.',ingredients:['Noodles','Sesame dressing','Spring onion'],
  sourceUrl:'',steps:[
    {text:'Get the dressing and spring onion ready.',timerSeconds:null,timerLabel:'Get ready',phase:'prep',ingredients:[]},
    {text:'Put the noodles in the pot. Confirm as soon as they go in.',timerSeconds:120,timerLabel:'Noodles in the pot',phase:'cook',ingredients:[]},
    {text:'Toss the drained noodles with the dressing.',timerSeconds:30,timerLabel:'Toss with dressing',phase:'cook',ingredients:[]},
    {text:'Add the spring onion and serve.',timerSeconds:null,timerLabel:'Finish & serve',phase:'cook',ingredients:[]}
  ]
};

export function guidedIntro(recipe) {
  if(recipe.flowVersion===2)return `<section class="guided-intro"><div><div class="eyebrow">Cook together</div><h2>A clear task. Everything else in view.</h2><p>Prepare while the food cooks. Confirm each checkpoint before the next action unlocks.</p></div><div class="intro-actions"><button class="button primary" data-action="guided-begin" aria-label="Start guided cook">Start guided cook</button></div></section>`;
  const timers=recipe.steps.filter(step=>step.timerSeconds).length;
  return `<section class="guided-intro" aria-label="Guided cooking"><div><div class="eyebrow">Cook in your own rhythm</div><h2>One action. One clear clock.</h2><p>Confirm when you start. See what’s due, what’s next, and how your timing went.</p><span class="small">${timers} recipe timers · ${recipe.steps.length-timers} steps at your pace</span></div><div class="intro-actions"><button class="button primary" data-action="guided-begin" aria-label="Start guided cook">Start guided cook</button><a class="button outline" href="/?demo=1">Try the timing demo ↗</a></div></section>`;
}

const checkpointHTML=step=>step.checkpoint?`<p class="step-checkpoint"><span>Look for</span>${esc(step.checkpoint)}</p>`:'';
const amountsHTML=step=>step.ingredients?.length?`<div class="step-amounts">${step.ingredients.map(item=>`<span class="amount">${esc(item)}</span>`).join('')}</div>`:'';

const compactToolsHTML=()=>`<div class="step-tools"><button class="button quiet" data-action="ingredients">Ingredients</button><button class="button quiet hud-more" data-action="hud-more" aria-label="More cooking tools">···</button></div>`;

export function videoRecipeIntro(recipe,index=0,{glasses=false}={}) {
  const step=recipe.steps[index];
  return `<section class="video-intro" aria-label="Video recipe preview"><div class="step-heading"><span class="phase">Watch, then make it yours</span><span>${recipe.steps.length} steps · ${esc(recipe.servings)} servings</span></div><div class="guided-stage"><div data-step-video-host></div><div class="instruction-column"><div class="eyebrow">Preview · step ${index+1}</div><h2 class="guided-label">${esc(step.timerLabel||'Your first step')}</h2><p class="step-text" id="current-step">${esc(step.text)}</p>${amountsHTML(step)}${checkpointHTML(step)}<p class="preview-note">A short demonstration beside each instruction. You start the clock when you start cooking.</p>${glasses?compactToolsHTML():''}</div></div><div class="guided-actions"><button class="button primary" data-action="guided-begin" aria-label="Start guided cook">Start guided cook</button></div>${glasses?'':'<div class="step-tools"><button class="button quiet" data-action="ingredients">Ingredients</button><button class="button quiet" data-action="review">Preview all steps</button></div>'}</section>`;
}

// phoneLed: glasses whose cooks are chosen and started on the phone. Their
// summary offers no Cook again or feedback menu; it points back to the phone.
export function guidedHTML(cook, now, {glasses=false,demo=false,phoneLed=false,inlineUndo=false,deferredFoods=[]}={}) {
  if(activeCookIndex(cook)===-1)return summaryHTML(cook,now,glasses,demo,phoneLed);
  return checklistHTML(cook,now,{glasses,demo,inlineUndo,deferredFoods});
}

function summaryHTML(cook,now,glasses,demo,phoneLed=false) {
  const summary=cookSummary(cook,now);
  return `<section class="timing-summary" aria-label="Cooking timing summary"><div class="summary-recovery">${undoButtonHTML(cook)}</div><div class="eyebrow">${demo?'Practice complete':'Cook complete'}</div><h2 tabindex="-1">Your cook, timed.</h2>${phoneLed?'<p class="summary-next" role="status">Choose your next recipe on your phone</p>':''}<p class="summary-copy">${!summary.timedCount?'This recipe used visual checkpoints, without fixed timers.':[summary.overdueCount?`${summary.overdueCount} of ${summary.timedCount} timed steps finished after their timer.`:'',summary.earlyCount?`${summary.earlyCount} of ${summary.timedCount} ${summary.earlyCount===1?'was':'were'} confirmed before ${summary.earlyCount===1?'its':'their'} timer ended.`:'',!summary.overdueCount&&!summary.earlyCount?'Every timed step finished on time.':''].filter(Boolean).join(' ')} Here’s what happened.</p><div class="summary-stats"><div><strong>${duration(summary.elapsedSeconds)}</strong><span>Session time</span></div><div><strong>${summary.overdueCount}<small> / ${summary.timedCount}</small></strong><span>Overdue checks</span></div><div><strong>+${duration(summary.totalOverdueSeconds)}</strong><span>Time past timers</span></div></div><div class="summary-table"${glasses?' tabindex="0" role="group" aria-label="Step timings"':''}><div class="summary-row table-heading"><span>Step</span><span>Planned</span><span>Actual</span><span>Timing</span></div>${summary.rows.map(row=>`<div class="summary-row ${row.overdueSeconds?'late-row':''}"><span>${row.index+1}. ${esc(row.label)}</span><span>${row.plannedSeconds!==null?duration(row.plannedSeconds):'—'}</span><span>${row.plannedSeconds!==null?duration(row.actualSeconds):'—'}</span><strong>${row.plannedSeconds===null?'At your pace':row.overdueSeconds?'+'+duration(row.overdueSeconds):row.early?'Early':'On time'}</strong></div>`).join('')}</div><p class="form-help">Timing feedback only. Untimed steps have no target; this does not assess doneness or cooking quality.</p>${phoneLed?'':`<div class="step-actions"><button class="button primary" data-action="guided-again">${demo?'Try again':'Cook again'}</button>${demo?'<button class="button outline" data-action="practice-feedback">Leave feedback</button><a class="button quiet" href="/">Back to recipes</a>':'<button class="button outline" data-action="feedback" data-kind="guided">Leave feedback</button>'}</div>`}</section>`;
}

export function refreshGuided(root,cook,now) {
  if(cook.flowVersion===2)return refreshParallel(root,cook,now);
  const index=activeCookIndex(cook);if(index<0)return false;
  const step=cook.steps[index];if(step.startedAt===null)return false;
  const timing=timingFor(step,now),due=step.plannedSeconds!==null&&timing.remainingSeconds===0;
  // Re-render only on the due transition, preserving focused band controls between ticks.
  if(root.querySelector('.guided-live')?.classList.contains('is-overdue')!==due)return true;
  // Every copy of this step's clock: the rail and, while waiting, the large one.
  for(const clock of root.querySelectorAll('[data-clock-value]'))clock.textContent=due?'+'+duration(Math.max(0,timing.elapsedSeconds-step.plannedSeconds)):duration(timing.remainingSeconds);
  for(const elapsed of root.querySelectorAll('[data-food-elapsed]'))elapsed.textContent=duration(timing.elapsedSeconds);
  refreshUpNextCountdown(root,cook,now);
  for(const item of upcomingCook(cook,now)) {
    const el=root.querySelector(`[data-upcoming-index="${item.index}"]`);
    if(el)el.innerHTML=(item.earliestStartAt===null?'Your pace':wallTime(item.earliestStartAt))+(item.plannedSeconds!==null?`<small>${duration(item.plannedSeconds)} timer</small>`:'');
  }
  return false;
}

// On glasses the bar is a label only: Jump +30 sec and Open real kitchen are
// in ···, so neither is an extra focus stop in the cooking view.
export const demoBar=({speed=10,glasses=false}={})=>`<div class="demo-bar"><div><strong>Practice mode · ${speed===1?'real time':'10× speed'}</strong><span>Your real kitchen stays separate. Reload to restart.</span></div>${glasses?'':'<button class="button outline" data-action="demo-advance">Jump +30 sec</button><a href="/" class="button quiet">Exit demo</a>'}</div>`;
