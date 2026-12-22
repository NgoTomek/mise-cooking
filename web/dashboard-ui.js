import {activeCookIndex, runningCookSteps, timingFor, currentCookAction, foodToConfirm, foodConfirmation, cookAbandoned, cookStarted, cookInProgress, cookStale, cookIdleHours} from './guided.js';
import {clockLabel} from './state.js';
import {cookServings, servingsLabel} from './scaling.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// One spelling of a recipe title on every phone and laptop screen: an
// all-caps source title is softened, anything else is kept as written.
export const recipeTitle=value=>{
  const text=String(value||'Untitled recipe');
  return text===text.toUpperCase()?text.toLowerCase().replace(/(^|[^\p{L}\p{N}])(\p{L})/gu,(_,prefix,letter)=>prefix+letter.toUpperCase()):text;
};
const servings=value=>/^\d+(?:\.\d+)?(?:\s*[-–]\s*\d+)?$/.test(String(value).trim())?`${value} ${Number(value)===1?'serving':'servings'}`:String(value||'');
const progress=(state,id)=>state?.recipes?.[id]||{};
// In progress: an unfinished cook with at least one started step that was
// not replaced or discarded, and not ended for inactivity (cookStale). A cook
// sent but never started is not.
const ongoing=(state,id,now=Date.now())=>cookInProgress(progress(state,id).cook,now);
// Any recipe with written steps can be cooked. Step videos are optional.
export const isCookable=recipe=>Array.isArray(recipe?.steps)&&recipe.steps.length>0;
const arrows=`<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const glassesIcon=`<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 11 4 7h3m14 4-1-4h-3M10 13h4M3 11h7v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4Zm11 0h7v4a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2v-4Z" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const videoIcon=`<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="2" stroke="currentColor"/><path d="m6.5 6 3 2-3 2V6Z" fill="currentColor"/></svg>`;

function safeImage(value){
  if(typeof value!=='string'||!value.trim())return '';
  try{
    const url=new URL(value,'https://mise.invalid');
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password)return '';
    return value.startsWith('/')&&!value.startsWith('//')?value:url.href;
  }catch{return '';}
}

function poster(recipe){
  return [...(recipe.steps||[])].reverse().map(step=>safeImage(step.video?.posterUrl)).find(Boolean)||'';
}

// Work authored to run during a wait (afterStart on a background step). An
// oven preheat alone is only prep while the oven heats, not cooking together.
const PREHEAT=/^oven heating$/i;
export function cooksTogether(recipe){
  const steps=recipe?.flowVersion===2&&Array.isArray(recipe.steps)?recipe.steps:[];
  return steps.some(step=>(step.afterStart||[]).some(index=>steps[index]?.background&&!PREHEAT.test(steps[index].runningLabel||'')));
}
export function recipeKindLabel(recipe){
  if(cooksTogether(recipe))return 'Cook together';
  if(recipe?.flowVersion===2&&(recipe.steps||[]).some(step=>step.background&&PREHEAT.test(step.runningLabel||'')))return 'Prep while oven heats';
  return '';
}
// A card says what differs between recipes, from the recipe's own data:
// "Cook together" (work authored to run during a wait), "Prep while oven
// heats" (only the preheat overlaps) or "Overnight prep".
function recipeKind(recipe){
  const kind=recipeKindLabel(recipe);
  if(kind)return kind;
  if((recipe.steps||[]).some(step=>/\bovernight\b/i.test(`${step.timerLabel||''} ${step.text||''}`)))return 'Overnight prep';
  return '';
}
function recipeCard(recipe,state,now=Date.now()){
  const image=poster(recipe),started=ongoing(state,recipe.id,now),steps=recipe.steps||[],kind=recipeKind(recipe);
  const metadata=[servings(recipe.servings),`${steps.length} steps`].filter(Boolean);
  return `<button class="dashboard-recipe-card ${image?'':'dashboard-text-card'}" data-action="select-recipe" data-id="${esc(recipe.id)}" aria-label="Open ${esc(recipeTitle(recipe.title))}${started?', in progress':''}">
    ${image?`<span class="dashboard-card-image"><span class="dashboard-media-fallback" aria-hidden="true">${videoIcon}</span><img src="${esc(image)}" alt="" loading="lazy" decoding="async">
      ${kind?`<span class="dashboard-video-label">${esc(kind)}</span>`:''}
      ${started?'<span class="dashboard-saved-label"><span aria-hidden="true"></span> In progress</span>':''}
    </span>`:`<span class="dashboard-text-type">${started?'In progress':esc(kind)}</span>`}
    <span class="dashboard-card-body"><span class="dashboard-card-heading"><strong>${esc(recipeTitle(recipe.title))}</strong><span class="dashboard-card-arrow">${arrows}</span></span><span class="dashboard-card-meta">${metadata.map(fact=>`<span>${esc(fact)}</span>`).join('')}</span></span>
  </button>`;
}

// Food on the heat in the glasses' cook: elapsed / target, red once due.
// A due food names what confirming it records on the glasses ('→ Peas in'),
// as the glasses' own timer rail does.
// Read-only: the phone follows the cook, the glasses confirm the food.
export function glassesFoodTimersHTML(cook,now=Date.now()){
  const foods=cook?runningCookSteps(cook).filter(step=>step.plannedSeconds!==null):[];
  return foods.map(step=>{
    const timing=timingFor(step,now),due=timing.remainingSeconds===0;
    return `<li class="${due?'is-overdue':''}"><span>${esc(step.runningLabel||step.label)}</span><strong>${clockLabel(timing.elapsedSeconds)} / ${clockLabel(step.plannedSeconds)}</strong>${due?`<span class="dashboard-food-confirm"><span aria-hidden="true">→ </span>${esc(foodConfirmation(cook,step))}</span>`:''}</li>`;
  }).join('');
}

// What the glasses show now, in the glasses' own words (currentCookAction):
// the current action, and what comes next or what the cook is waiting for.
export function glassesNowHTML(cook,now=Date.now()){
  const action=currentCookAction(cook,now);
  if(!action)return '';
  const {label,handoff,handoffDue,waiting,running}=action;
  const pending=handoff&&!handoff.due?`${cook.steps[handoff.toIndex]?.label||''} · in ${clockLabel(handoff.remainingSeconds)}`:'';
  if(waiting&&!pending){
    // The food the glasses wait on, chosen as the glasses choose it
    // (foodToConfirm: earliest due deadline, else the untimed one), else the
    // first food on the heat. The glasses' "Still cooking" minute is
    // screen-only and not reflected here.
    const foods=running.filter(item=>item.background);
    const food=foodToConfirm(cook,now)?.step||foods[0];
    return `<span class="dashboard-now-line">Now: ${esc(label)}</span>${food?` <span class="dashboard-next-line">Waiting: ${esc(foodConfirmation(cook,food))}</span>`:''}`;
  }
  // A handoff not yet due is the glasses' "Next: Add the snap peas · in 0:15".
  // A due one is the current action itself: its confirmation ('Peas in') is
  // the button on the glasses and the overdue chip's '→ Peas in', not a step
  // after it, so no "Next:" line.
  const next=handoffDue?'':pending;
  return `<span class="dashboard-now-line">Now: ${esc(label)}</span>${next?` <span class="dashboard-next-line">Next: ${esc(next)}</span>`:''}`;
}

// The card's state line says only what is known: sent until the glasses start
// a step, then cooking.
export function glassesStatusText(cook){return cookStarted(cook)?'Cooking on your glasses':'Sent to your glasses · waiting for the first step';}

function progressHTML(done,total){
  const percent=total?Math.round(done/total*100):0;
  return `<div class="dashboard-resume-progress" data-glasses-progress><span>${done} <span>of ${total} steps done</span></span><div class="dashboard-progress-track" role="progressbar" aria-label="Cooking progress" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}"><span style="width:${percent}%"></span></div></div>`;
}
const servingsFact=cook=>{const scale=cookServings(cook);return scale?` <span class="dashboard-cook-servings">for ${esc(servingsLabel(scale.servings))}</span>`:'';};
// The card title opens that recipe's page (live note, ingredients, Shop & prep).
const titleLink=recipe=>`<a class="dashboard-resume-title" href="/?recipe=${encodeURIComponent(recipe.id)}&amp;intro=1" data-action="select-recipe" data-id="${esc(recipe.id)}">${esc(recipeTitle(recipe.title))}</a>`;

// A cook the glasses just finished stays on the phone this long.
export const FINISHED_CARD_MS=15*60*1000;
function finishedCard(recipe,cook){
  const image=poster(recipe),steps=cook.steps||[];
  return `<section class="dashboard-resume dashboard-finished ${image?'':'dashboard-resume-no-image'}" data-glasses-finished="${esc(cook.id)}" aria-label="Finished on your glasses">
    ${image?`<div class="dashboard-resume-image"><span class="dashboard-media-fallback" aria-hidden="true">${videoIcon}</span><img src="${esc(image)}" alt="" decoding="async"></div>`:''}
    <div class="dashboard-resume-copy"><span class="dashboard-eyebrow"><span class="dashboard-status-dot" aria-hidden="true"></span> Finished on your glasses</span><h2>${titleLink(recipe)}${servingsFact(cook)}</h2><p>Choose your next recipe below.</p></div>
    ${progressHTML(steps.length,steps.length)}
  </section>`;
}

// The newest cook worth offering again: unfinished, started, not replaced or
// discarded, and newer than the cook on the glasses (so a cook finished later
// never brings an older one back).
export function savedCook(recipes,state,now=Date.now()){
  const active=state?.recipes?.[state?.activeRecipeId]?.cook;
  const after=Number.isFinite(active?.startedAt)?active.startedAt:-Infinity;
  return recipes.filter(recipe=>recipe.id!==state?.activeRecipeId)
    .map(recipe=>({recipe,cook:progress(state,recipe.id).cook}))
    .filter(({cook})=>cookInProgress(cook,now)&&cook.startedAt>after)
    .sort((a,b)=>b.cook.startedAt-a.cook.startedAt)[0]||null;
}

// The card follows the active cook: live while it runs, "Finished on your
// glasses" for a while after it ends. A cook of another recipe that is still
// in progress (not replaced through Start on glasses, e.g. from an older
// session) is a saved cook: the glasses no longer show it, so it offers a
// fresh start or Discard.
// sending: the recipe id Start on glasses is sending right now.
// "no activity for 10 h"; "for 3 days" from two days on.
export const idleWords=hours=>hours>=48?`${Math.floor(hours/24)} days`:`${Math.max(1,hours)} h`;
// The glasses' cook ended for inactivity (cookStale): the glasses are idle.
// Its progress stays saved; Start again begins a fresh cook with no warning,
// since nothing is in progress any more.
function endedCard(recipe,cook,{now,sending}){
  const steps=cook.steps||[],image=poster(recipe);
  const complete=steps.filter(step=>Number.isFinite(step.completedAt)).length;
  const stopped=cookStarted(cook)?steps[activeCookIndex(cook)]:null;
  return `<section class="dashboard-resume dashboard-ended ${image?'':'dashboard-resume-no-image'}" data-ended-cook="${esc(cook.id)}" aria-label="Your cook ended">
    ${image?`<div class="dashboard-resume-image"><span class="dashboard-media-fallback" aria-hidden="true">${videoIcon}</span><img src="${esc(image)}" alt="" decoding="async"></div>`:''}
    <div class="dashboard-resume-copy"><span class="dashboard-eyebrow" data-ended-status><span class="dashboard-status-dot" aria-hidden="true"></span> Ended · no activity for ${esc(idleWords(cookIdleHours(cook,now)))}</span><h2>${titleLink(recipe)}${servingsFact(cook)}</h2>
      <p>${stopped?`Stopped at: ${esc(stopped.label||`Step ${stopped.index+1}`)}. Your progress is saved; your glasses no longer show it.`:'Sent but never started. Your glasses no longer show it.'}</p></div>
    ${progressHTML(complete,steps.length)}
    <div class="dashboard-saved-actions"><button class="dashboard-button dashboard-continue" data-action="start-on-glasses" data-id="${esc(recipe.id)}"${sending===recipe.id?' disabled aria-busy="true"':''}>${sending===recipe.id?'Sending to your glasses…':`Start again ${arrows}`}</button><button class="dashboard-text-link" data-action="discard-cook" data-id="${esc(recipe.id)}" data-cook-id="${esc(cook.id)}">Discard</button></div>
  </section>`;
}
function resumeCard(recipes,state,{now=Date.now(),sending=null}={}){
  const active=recipes.find(r=>r.id===state?.activeRecipeId),activeCook=active&&progress(state,active.id).cook;
  if(activeCook&&Number.isFinite(activeCook.finishedAt)&&now-activeCook.finishedAt<FINISHED_CARD_MS)return finishedCard(active,activeCook);
  if(activeCook&&cookStale(activeCook,now)&&!savedCook(recipes,state,now))return endedCard(active,activeCook,{now,sending});
  const live=activeCook&&activeCook.finishedAt===null&&!cookAbandoned(activeCook)&&!cookStale(activeCook,now);
  const saved=live?null:savedCook(recipes,state,now);
  if(!live&&!saved)return '';
  const recipe=live?active:saved.recipe,cook=live?activeCook:saved.cook;
  const steps=cook.steps||[];
  const complete=steps.filter(step=>Number.isFinite(step.completedAt)).length;
  const image=poster(recipe);
  const next=!live&&steps[activeCookIndex(cook)];
  return `<section class="dashboard-resume ${image?'':'dashboard-resume-no-image'}" ${live?`data-glasses-cook="${esc(cook.id)}" tabindex="-1"`:`data-saved-cook="${esc(cook.id)}"`} aria-label="${live?'Your cook on your glasses':'Your saved cook'}">
    ${image?`<div class="dashboard-resume-image"><span class="dashboard-media-fallback" aria-hidden="true">${videoIcon}</span><img src="${esc(image)}" alt="" decoding="async"></div>`:''}
    <div class="dashboard-resume-copy"><span class="dashboard-eyebrow" data-glasses-status><span class="dashboard-status-dot" aria-hidden="true"></span> ${live?glassesStatusText(cook):'Saved cook · not on your glasses'}</span><h2>${titleLink(recipe)}${servingsFact(cook)}</h2>
      ${live?`<p class="dashboard-now" data-glasses-now>${glassesNowHTML(cook,now)}</p><ul class="dashboard-food-timers" data-glasses-timers aria-label="Food timers on your glasses">${glassesFoodTimersHTML(cook,now)}</ul>`
        :`<p>${next?`Stopped at: ${esc(next.label||`Step ${next.index+1}`)}`:'Your cooking session is saved.'}</p>`}</div>
    ${progressHTML(complete,steps.length)}
    ${live
      // Live status: the practice run is a quiet link, never the card's main control.
      ?`<button class="dashboard-text-link" data-action="preview-glasses" data-id="${esc(recipe.id)}">Glasses preview</button>`
      :`<div class="dashboard-saved-actions"><button class="dashboard-button dashboard-continue" data-action="start-on-glasses" data-id="${esc(recipe.id)}"${sending===recipe.id?' disabled aria-busy="true"':''}>${sending===recipe.id?'Sending to your glasses…':`Start again from step 1 ${arrows}`}</button><button class="dashboard-text-link" data-action="discard-cook" data-id="${esc(recipe.id)}" data-cook-id="${esc(cook.id)}">Discard</button></div>`}
  </section>`;
}

export function dashboardResults(recipes,state,{query='',filter='all',now=Date.now()}={}){
  const normalized=String(query).trim().toLocaleLowerCase();
  const available=recipes.filter(isCookable);
  const filtered=available.filter(recipe=>{
    if(filter==='started'&&!ongoing(state,recipe.id,now))return false;
    return !normalized||[recipe.title,...(recipe.ingredients||[])].join(' ').toLocaleLowerCase().includes(normalized);
  }).sort((a,b)=>Number(cooksTogether(b))-Number(cooksTogether(a)));
  if(!filtered.length){
    const emptyLibrary=available.length===0;
    return `<div class="dashboard-empty"><h3>${emptyLibrary?'No recipes yet.':'No recipes found.'}</h3><p>${emptyLibrary?'Recipes added to this kitchen will appear here.':normalized?'Try another recipe name or ingredient.':filter==='started'?'Nothing is cooking yet. A recipe shows here once your glasses start its first step.':'Explore your recipes.'}</p>${emptyLibrary?'':`<button class="dashboard-button" data-action="${normalized?'dashboard-clear':'dashboard-filter'}"${!normalized?' data-filter="all"':''}>${normalized?'Clear search':'See all recipes'}</button>`}</div><span class="dashboard-visually-hidden" role="status">0 recipes found</span>`;
  }
  return `<p class="dashboard-result-count" role="status">${filtered.length} ${filtered.length===1?'recipe':'recipes'}${normalized?` matching “${esc(String(query).trim())}”`:''}</p><div class="dashboard-recipe-grid">${filtered.map(recipe=>recipeCard(recipe,state,now)).join('')}</div>`;
}

export function kitchenDashboard(recipes,state,{query='',filter='all',now=Date.now(),sending=null}={}){
  const available=recipes.filter(isCookable);
  return `<section class="dashboard" id="dashboard" aria-label="Your kitchen dashboard">
    <div class="dashboard-heading"><div><h1 tabindex="-1">What sounds good?</h1><p class="dashboard-intro">Mise shows each cooking step on your Meta Ray-Ban Display glasses. Pick a recipe here and send it to your glasses.</p></div><div class="dashboard-demo"><button class="dashboard-button" data-action="watch-demo"><span aria-hidden="true">▷</span> Watch demo</button><span>55 seconds · no cooking needed</span></div></div>
    ${resumeCard(available,state,{now,sending})}
    <section class="dashboard-library" aria-labelledby="dashboard-library-title"><div class="dashboard-library-heading"><h2 id="dashboard-library-title">Your recipes</h2></div>
      <div class="dashboard-toolbar"><div class="dashboard-filters" role="group" aria-label="Filter recipes">${[['all','All recipes'],['started','In progress']].map(([id,label])=>`<button data-action="dashboard-filter" data-filter="${id}" aria-pressed="${filter===id}">${label}</button>`).join('')}</div><label class="dashboard-search"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" stroke="currentColor" stroke-width="1.4"/><path d="m13 13 4 4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg><input id="dashboard-search" type="search" value="${esc(query)}" placeholder="Find a recipe or ingredient" aria-label="Search recipes" autocomplete="off"></label></div>
      <div id="dashboard-results">${dashboardResults(available,state,{query,filter,now})}</div>
    </section>
    <footer class="dashboard-footer"><span>One step at a time.</span><span>Mise</span></footer>
  </section>`;
}
