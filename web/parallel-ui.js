import {orderedCookSteps, presentCookIndex, cookingHandoff, runningCookSteps, timingFor, currentCookAction, foodConfirmation, waitingOnTimer} from './guided.js';
import {clockLabel} from './state.js';
import {stepContextHTML, undoButtonHTML} from './cooking-cues.js';
import {cookServings} from './scaling.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const hasTime=value=>typeof value==='number'&&Number.isFinite(value);
const dueAt=(step,now)=>step.plannedSeconds!==null&&hasTime(step.startedAt)&&timingFor(step,now).remainingSeconds===0;

function timerValues(step,now) {
  if(step.plannedSeconds===null)return '';
  const timing=timingFor(step,now),due=dueAt(step,now);
  return `<div class="parallel-food-time" data-food-timer><span class="timer-axis">Elapsed</span><strong data-food-elapsed>${clockLabel(timing.elapsedSeconds)}</strong><div class="timer-goal">Goal <span data-food-target>${clockLabel(step.plannedSeconds)}</span></div><p class="parallel-timer-status" ${due?'':'hidden'}><span data-clock-value>${due?'+'+clockLabel(Math.max(0,timing.elapsedSeconds-step.plannedSeconds)):clockLabel(timing.remainingSeconds)}</span> <span data-clock-caption>${due?'overdue':'left'}</span></p></div>`;
}

function compactTimerValues(step,now) {
  if(step.plannedSeconds===null)return '';
  const timing=timingFor(step,now),due=dueAt(step,now);
  return `<span class="compact-food-time" data-food-timer><span class="visually-hidden">Elapsed </span><span data-food-elapsed>${clockLabel(timing.elapsedSeconds)}</span><span class="compact-timer-slash" aria-hidden="true"> / </span><span class="visually-hidden"> of goal </span><span data-food-target>${clockLabel(step.plannedSeconds)}</span><span class="parallel-timer-status visually-hidden" ${due?'':'hidden'}><span data-clock-value>+${clockLabel(Math.max(0,timing.elapsedSeconds-step.plannedSeconds))}</span> <span data-clock-caption>overdue</span></span></span>`;
}

// bigClock: the large waiting clock already shows this food's time, so its
// tile hides its own clock (one clock per food) and keeps its name and what
// confirming it records. The clock stays in the markup for a full-screen
// clip, where the rail's red overdue strip is the due signal on top.
function backgroundHTML(step,now,cook,glasses=false,bigClock=false) {
  const due=dueAt(step,now);
  const cookId=cook.id;
  const label=step.runningLabel||step.label,confirmation=foodConfirmation(cook,step);
  // The tile always names what confirming it records: '→ Oven at 220 °C' for
  // a food that hands off, '→ Salmon cooked' otherwise.
  const confirmText=`<span class="food-status-confirm"><span aria-hidden="true">→ </span>${esc(confirmation)}</span>`;
  const inner=`<span class="food-status-name">${esc(label)}</span>${compactTimerValues(step,now)}${confirmText}`;
  // One food rule: on the glasses food is confirmed only by
  // the main button, so a rail row is display only: never a focus stop, never
  // a pinch target. A laptop double-click still confirms it (optional), and
  // so does ··· → Food checks.
  if(glasses)return `<article class="background-task compact-food-task ${due?'is-overdue':''}${bigClock?' is-big-clock':''}" data-background-step="${step.index}" aria-label="${esc(label)}"><div class="food-status-button food-status-display" data-action="guided-food-done" data-index="${step.index}" data-cook-id="${esc(cookId)}" title="Double-click to confirm: ${esc(confirmation)}">${inner}</div><span class="visually-hidden">${esc(step.checkpoint||step.text)} Confirm with the main button when it’s ready: ${esc(confirmation)}.</span></article>`;
  return `<article class="background-task compact-food-task ${due?'is-overdue':''}" data-background-step="${step.index}" aria-label="${esc(label)}"><button type="button" class="food-status-button" data-action="guided-food-done" data-index="${step.index}" data-cook-id="${esc(cookId)}" aria-describedby="food-hint-${step.index}" title="Double-click to confirm: ${esc(confirmation)}">${inner}</button><span id="food-hint-${step.index}" class="visually-hidden">${esc(step.checkpoint||step.text)} <span data-food-hint-action>Press Enter or Space or double-click to confirm</span>: ${esc(confirmation)}.</span></article>`;
}

// Waiting on a timer with nothing else to do (glasses only): the clock large,
// and "Up next" with that step's clip in the player as a preview. Playing it
// starts and confirms nothing; the step's own controls appear when it is due.
function waitingClockHTML(step,now,current) {
  const timing=timingFor(step,now),due=dueAt(step,now);
  const name=step.index===current?'':`<span class="waiting-clock-name">${esc(step.runningLabel||step.label)}</span> `;
  return `<p class="waiting-clock ${due?'is-overdue':''}" data-waiting-clock="${step.index}">${name}<strong data-clock-value>${due?'+'+clockLabel(Math.max(0,timing.elapsedSeconds-step.plannedSeconds)):clockLabel(timing.remainingSeconds)}</strong> <span data-clock-caption>${due?'overdue':'left'}</span></p>`;
}

// 'Coming up · in m:ss': a pending handoff's countdown, else the waited-on
// timer's when the next step comes after it. Plain 'Coming up' otherwise.
function upNextCountdownHTML(cook,now,waitingOn,handoff){
  const next=waitingOn?.next;if(!next)return '';
  if(handoff&&handoff.toIndex===next.index)return `<span class="handoff-next" data-from-index="${handoff.fromIndex}"> · <span data-handoff-countdown>in ${clockLabel(handoff.remainingSeconds)}</span></span>`;
  const timer=waitingOn.timer;
  if(cook.flowVersion===2&&!(next.dependsOn||[]).includes(timer.index))return '';
  // Once the waited-on timer is due its own button is the task, so the tag
  // drops the countdown instead of saying "now".
  const timing=timingFor(timer,now);if(!timing.remainingSeconds)return '';
  return `<span class="handoff-next"> · <span data-up-next-countdown="${timer.index}">in ${clockLabel(timing.remainingSeconds)}</span></span>`;
}

function pendingRow(step,cook,showDependency,handoff) {
  // Only surface exceptional food-check dependencies. Ordinary sequential
  // preparation is already explained by its place in the checklist.
  // Only a food already on the heat: one not started yet is explained by its
  // place in the checklist too.
  const needed=showDependency&&(step.dependsOn||[]).map(index=>cook.steps[index]).find(item=>item.background&&hasTime(item.startedAt)&&!hasTime(item.completedAt)&&!Number.isInteger(item.handoffTo));
  const condition=needed?.completionLabel||needed?.label;
  const next=handoff&&!handoff.due&&handoff.toIndex===step.index;
  return `<li class="checklist-row future-checklist-row" data-checklist-state="upcoming" data-checklist-index="${step.index}"><span class="checklist-mark" aria-hidden="true"></span><div><span class="checklist-label">${next?'Next: ':''}${esc(step.label)}</span>${next?` <span class="handoff-next" data-handoff-next data-from-index="${handoff.fromIndex}">· <span data-handoff-countdown>in ${clockLabel(handoff.remainingSeconds)}</span></span>`:''}${condition?`<span class="checklist-dependency" aria-label="Waiting for: ${esc(condition)}"><span aria-hidden="true">↳</span> After: ${esc(condition)}</span>`:''}</div></li>`;
}

// One presentation for both scheduling models. Existing sequential attempts
// retain their explicit Start/Done behavior and saved timer timestamps.
// What the current row is built from. A redraw is needed only when this
// changes (refreshParallel), so ordinary ticks keep focus and the clip alone.
// deferred: [[food index, until]] the cook answered "Still cooking" for; until
// then a due food does not take the main button (app.js).
// A started timed step on the main column (for example a 10:00
// simmer) is a wait like a timed food (one food rule): its
// finish button shows while the timer runs, but focus parks elsewhere (Up
// next preview or Details) until it is due; then the chime moves focus to it.
// Finishing early stays possible with a deliberate swipe.
function finishWaits(cook,action,now){
  if(!action||action.food||action.handoffDue)return false;
  const step=action.step;
  if(step.plannedSeconds===null||!hasTime(step.startedAt)||hasTime(step.completedAt)||dueAt(step,now))return false;
  return cook.flowVersion===2?!step.background:true;
}
const skipped=(deferred,now)=>(deferred||[]).filter(([,until])=>now<until).map(([index])=>index);
function mainView(cook,now,glasses,deferred=[]) {
  const action=currentCookAction(cook,now,{skipFood:skipped(deferred,now)});
  // A due food is the task now, not a wait: its button replaces Up next.
  const waitingOn=glasses&&!(action.food&&!action.foodParked)?waitingOnTimer(cook,now):null;
  const finishParked=finishWaits(cook,action,now);
  return {action,waitingOn,finishParked,key:[action.index,action.handoffDue,action.food?.index??null,action.foodParked,waitingOn?.timer.index??null,waitingOn?.next?.index??null,finishParked].join('|')};
}

// The inline ↶ Undo keeps its word when the row has room; where a long
// confirmation label needs the space it shows only ↶ (same name for screen
// readers), so the row never wraps or pushes the page into a scroll.
export function fitInlineUndo(root) {
  const row=root?.querySelector?.('.guided-actions'),undo=row?.querySelector('[data-inline-undo]');
  if(!undo)return;
  undo.classList.remove('is-compact');row.classList.remove('is-tight','is-tighter');
  if(row.scrollWidth>row.clientWidth+1)undo.classList.add('is-compact');
  // Still too wide: slightly tighter gaps and padding for those seconds.
  if(row.scrollWidth>row.clientWidth+1)row.classList.add('is-tight');
  if(row.scrollWidth>row.clientWidth+1)row.classList.add('is-tighter');
}

// The tour's redraw signature uses the same key as the live glasses.
export const checklistKey=(cook,now,glasses=true,deferred=[])=>mainView(cook,now,glasses,deferred).key;

// inlineUndo (glasses): show ↶ Undo beside the main button for a few seconds
// after the cook's last recorded action (app.js decides when). It is never
// focused for the cook; it sits one swipe from the main button.
export function checklistHTML(cook,now,{glasses=false,inlineUndo=false,deferredFoods=[]}={}) {
  const parallel=cook.flowVersion===2;
  // The phone's status card reads the same action (currentCookAction).
  const {action:current,waitingOn,finishParked,key}=mainView(cook,now,glasses,deferredFoods);
  const {index,step,handoff,handoffDue,waiting,running,label:currentLabel,food,foodParked}=current;
  // The food the large waiting clock shows keeps no second clock in the rail
  // (one clock per food): its tile hides its clock and a foreground row is
  // hidden (both reappear as the red strip over a full-screen clip).
  const bigClock=waitingOn?.timer.index??null;
  const background=parallel?running.filter(item=>item.background):[];
  const completed=cook.steps.filter(item=>hasTime(item.completedAt));
  const previous=[...completed].sort((a,b)=>b.completedAt-a.completedAt||b.index-a.index)[0];
  const upNext=waitingOn?.next??null;
  const future=orderedCookSteps(cook).filter(item=>item.index!==index&&item.index!==upNext?.index&&!hasTime(item.startedAt)&&!hasTime(item.completedAt)).slice(0,glasses?2:4);
  const started=hasTime(step.startedAt),timed=step.plannedSeconds!==null;
  const mainAction=food?'guided-food-confirm':handoffDue?'guided-handoff':parallel?(step.background?'guided-start':timed&&!started?'guided-start':'guided-finish'):(started||!timed?'guided-finish':'guided-start');
  const actionLabel=mainAction==='guided-start'?(timed?`Start ${clockLabel(step.plannedSeconds)} timer`:'Start & continue'):step.completionLabel||'Done & next';
  // Finishing names what the cook confirms ('Salmon cooked ✓') when the recipe
  // says so. Its check is in Details only (no extra lines).
  const buttonText=food?foodConfirmation(cook,food):handoffDue?step.startLabel||'Started':mainAction==='guided-start'?(step.startLabel||(timed?`Start ${clockLabel(step.plannedSeconds)}`:'Start')):step.completionLabel||'Done';
  const buttonName=food?`Done — ${buttonText}`:handoffDue||step.startLabel&&mainAction==='guided-start'?buttonText:parallel||!started&&!timed?(mainAction==='guided-start'?`${buttonText}${timed?' timer':''}`:step.completionLabel?`Done — ${step.completionLabel}`:actionLabel):started?(step.completionLabel?`Done — ${step.completionLabel}`:dueAt(step,now)?'Checked & done':timed?'Finished this step':'Done & next'):timed?`Start ${clockLabel(step.plannedSeconds)} timer`:'Start this step';
  // A due handoff starts the next food ('Peas in ▶'), so it carries the start
  // icon like Start; only finishing confirmations carry ✓.
  const foregroundTimer=!food&&timed&&(!parallel||!step.background&&started);
  // A due handoff can take the main column while other timed foreground food
  // is still cooking. Keep that food's clock in view until it is confirmed.
  const otherForeground=parallel?running.filter(item=>!item.background&&item.plannedSeconds!==null&&item.index!==index):[];
  const foregroundRows=[...(foregroundTimer?[step]:[]),...otherForeground];
  // Rows the layout counts: a foreground row the large clock shows is hidden.
  const shownForeground=foregroundRows.filter(item=>item.index!==bigClock);
  const hasRail=background.length>0||shownForeground.length>0;
  const anyRail=hasRail||foregroundRows.length>0;
  return `<section class="parallel-cook checklist-cook video-first-cook guided-live ${waiting?'is-waiting':''} ${waitingOn?'has-up-next':''} ${!parallel&&dueAt(step,now)?'is-overdue':''}" ${parallel?'data-parallel-cook':''} data-main-key="${esc(key)}" data-glasses="${glasses?1:0}"${deferredFoods.length?` data-deferred="${esc(JSON.stringify(deferredFoods))}"`:''} aria-label="Guided cooking step">
    <div class="checklist-toolbar"><span class="checklist-count" aria-label="${completed.length} of ${cook.steps.length} steps complete">${completed.length} / ${cook.steps.length}</span><div class="checklist-toolbar-actions">${undoButtonHTML(cook)}<button class="button quiet" data-action="hud-more" aria-label="More cooking tools">···</button></div></div>
    <div class="checklist-workspace ${hasRail?'has-timers':''} ${background.length+shownForeground.length>1?'has-multiple':''}">
      <ol class="cook-checklist" aria-label="Cooking checklist">
        ${previous?`<li class="checklist-row completed-row" data-checklist-state="complete" data-checklist-index="${previous.index}"><span class="checklist-mark" aria-hidden="true">✓</span><span class="checklist-label">${esc(previous.label)}</span><span class="visually-hidden">Completed</span></li>`:''}
        <li class="checklist-row current-row" data-checklist-state="current" data-checklist-index="${index}" aria-current="step" ${waiting?'data-waiting-checkpoint':''}>
          <div class="checklist-current-heading ${handoffDue?'handoff-due':''}"><span class="checklist-mark ${waiting?'waiting-mark':'current-mark'}" aria-hidden="true">${waiting?'◷':handoffDue?'→':''}</span><h2 class="guided-label">${esc(currentLabel)}</h2>${handoffDue?'<span class="handoff-now">Now</span>':''}</div>
          ${waitingOn?`${waitingClockHTML(waitingOn.timer,now,index)}${upNext?`<p class="up-next-label" data-up-next="${upNext.index}"><span class="up-next-tag">Coming up${upNextCountdownHTML(cook,now,waitingOn,handoff)}</span> <span class="up-next-name">${esc(upNext.label)}</span></p>`:''}<div class="checklist-detail up-next-detail ${upNext?.video?'with-video':''}" ${upNext?.video?`data-up-next-preview="${upNext.index}"`:''}>${upNext?.video?'<div data-step-video-host></div>':''}</div>`
          :`<div class="checklist-detail ${step.video?'with-video':''}">${step.video?'<div data-step-video-host></div>':''}${stepContextHTML(step,{glasses,waiting:waiting||!!food,servings:cookServings(cook)})}</div>`}
          <div class="guided-actions current-controls">${inlineUndo&&!(waiting&&!food)&&!foodParked&&!finishParked?undoButtonHTML(cook,{inline:true}):''}${waiting&&!food?'':`<button class="button primary checklist-action" data-action="${mainAction}" data-index="${index}"${handoffDue?` data-from-index="${handoff.fromIndex}" data-cook-id="${esc(cook.id)}"`:''}${food?` data-cook-id="${esc(cook.id)}"`:''}${foodParked||finishParked?' data-food-wait':''} aria-label="${esc(buttonName)}"><span>${esc(buttonText)}</span><span aria-hidden="true">${mainAction==='guided-start'||handoffDue?'▶':'✓'}</span></button>`}<button class="button quiet step-details-button" data-action="guided-details" aria-label="Step details">Details</button></div>
        </li>
        ${future.map((item,position)=>pendingRow(item,cook,position===0,handoff)).join('')}
      </ol>
      ${anyRail?`<aside class="background-rail ${background.length+shownForeground.length>1?'has-multiple':''}${hasRail?'':' only-big-clock'}" aria-label="Food timers"><div class="background-cards">${background.map(item=>backgroundHTML(item,now,cook,glasses,item.index===bigClock)).join('')}${foregroundRows.map(item=>`<article class="background-task compact-food-task foreground-timer ${dueAt(item,now)?'is-overdue':''}${item.index===bigClock?' is-big-clock':''}" data-foreground-step="${item.index}"><span class="food-status-name">${esc(item.runningLabel||item.label)}</span>${compactTimerValues(item,now)}</article>`).join('')}</div></aside>`:''}
    </div>
  </section>`;
}

// Ordinary ticks only update clocks. An authored handoff changes the primary
// instruction once it becomes due; no recorded cooking state changes here.
export function refreshParallel(root,cook,now) {
  for(const step of runningCookSteps(cook)) {
    if(step.plannedSeconds===null)continue;
    for(const card of root.querySelectorAll(`[data-background-step="${step.index}"], [data-foreground-step="${step.index}"], [data-checkpoint-step="${step.index}"], [data-waiting-clock="${step.index}"]`)){
      const timing=timingFor(step,now),due=dueAt(step,now);
      card.classList.toggle('is-overdue',due);
      const elapsed=card.querySelector('[data-food-elapsed]'),value=card.querySelector('[data-clock-value]');
      if(elapsed)elapsed.textContent=clockLabel(timing.elapsedSeconds);
      if(value)value.textContent=due?'+'+clockLabel(Math.max(0,timing.elapsedSeconds-step.plannedSeconds)):clockLabel(timing.remainingSeconds);
      const caption=card.querySelector('[data-clock-caption]');if(caption)caption.textContent=due?'overdue':'left';
      const status=card.querySelector('.parallel-timer-status');if(status)status.hidden=!due;
      const button=card.querySelector('[data-action="guided-check"]');if(button)button.textContent=due?'Check now':'Check';
    }
  }
  refreshUpNextCountdown(root,cook,now);
  const handoff=cookingHandoff(cook,now),countdown=root.querySelector('[data-handoff-countdown]');
  if(countdown&&handoff)countdown.textContent=handoff.due?'now':'in '+clockLabel(handoff.remainingSeconds);
  const section=root.querySelector('[data-main-key]');
  if(section){
    let deferred=[];try{deferred=JSON.parse(section.dataset.deferred||'[]');}catch{}
    return section.dataset.mainKey!==mainView(cook,now,section.dataset.glasses==='1',deferred).key;
  }
  const current=root.querySelector('[data-checklist-state="current"]');
  return !!current&&Number(current.dataset.checklistIndex)!==presentCookIndex(cook,now);
}

export function refreshUpNextCountdown(root,cook,now){
  for(const node of root.querySelectorAll('[data-up-next-countdown]')){
    const step=cook.steps[Number(node.dataset.upNextCountdown)];if(!step)continue;
    const left=timingFor(step,now).remainingSeconds;
    if(!left){node.closest('.handoff-next')?.remove();continue;}
    const text='in '+clockLabel(left);if(node.textContent!==text)node.textContent=text;
  }
}

// The optional ··· → Food checks dialog for one cooking food. It is never the
// default path: the main button confirms food (one food rule).
export function checkpointHTML(step,now) {
  const due=dueAt(step,now);
  return `<div data-checkpoint-step="${step.index}" class="checkpoint-dialog ${due?'is-overdue':''}"><p class="checkpoint-condition">${esc(step.checkpoint||step.text)}</p>${timerValues(step,now)}<div class="checkpoint-actions"><button class="button primary" data-action="guided-confirm-check" data-index="${step.index}">${esc(step.completionLabel||'Checked & ready')}</button><button class="button outline" data-action="guided-keep-cooking" data-index="${step.index}">Still cooking</button></div></div>`;
}
