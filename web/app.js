/* Cooking flow and recipe collection adapted from L+R Cooking HUD (MIT).
 * See THIRD_PARTY_NOTICES.md. Native browser focus owns glasses input. */
import {clone, progressFor, remainingSeconds, clockLabel, completeStep, newTimer} from './state.js';
import {createCook, startCookStep, finishCookStep, activeCookIndex, orderedCookSteps, presentCookIndex, cookingHandoff, confirmCookHandoff, runningCookSteps, readyCookSteps, timingFor, lastUndoableAction, undoCookAction, nextCookClip, currentCookAction, cookStarted, cookAbandoned, setAsidePreviousCook, cookStale, cookOpen, cookIdleHours} from './guided.js';
import {checkpointHTML, checklistKey, fitInlineUndo} from './parallel-ui.js';
import {undoDescription, amountLineHTML} from './cooking-cues.js';
import {parseServings, clampServings, cookServings, textHasNumbers, servingsLabel} from './scaling.js';
import {PREP_KEY, MAX_PREP_CHECKED} from './prep.js';
import {guidedHTML, guidedIntro, videoRecipeIntro, refreshGuided, demoRecipe, demoBar} from './guided-ui.js';
import {detachStepVideo, renderStepVideo, setStepVideoPlayback, warmStepVideo, pauseExpandedStepVideo, duckStepVideo, stepVideoExpanded} from './step-video.js';
import {kitchenOverview, shortcutsHTML, glassesIdleHTML, shopPrepHTML, scaledIngredient, ingredientTagHTML} from './kitchen-ui.js';
import {kitchenDashboard, dashboardResults, isCookable, glassesFoodTimersHTML, glassesNowHTML, glassesStatusText, recipeTitle, cooksTogether, recipeKindLabel} from './dashboard-ui.js';
import {glassesConnectionHTML} from './glasses-connect.js';
import {snapshotPracticeFeedback, practiceFeedbackFormHTML, practiceFeedbackReviewHTML, savePracticeFeedback} from './practice-feedback.js';
import {createShowcaseController} from './showcase-ui.js';
import {clipCache} from './clip-cache.js';
import {createGetReady,cookClipUrls} from './get-ready.js';
import {createDownloadAll} from './download-all.js';
import {SHOWCASE_RECIPE_ID} from './showcase.js';
import {readDeviceToken, rememberDeviceToken, createGlassesPairing, pairDialogHTML, pairWaitingHTML, pairedHTML, pairDeclinedHTML, pairExpiredHTML, devicesHTML, forgottenHTML, PAIR_CODE_DIGITS, PAIR_POLL_MS} from './pairing.js';
const $=selector=>document.querySelector(selector);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const yieldLabel=value=>/^\d+(?:\.\d+)?(?:\s*[-–]\s*\d+)?$/.test(String(value).trim())?`${value} servings`:String(value||'');
const pretty=value=>String(value||'').toLowerCase().replace(/(^|[^\p{L}\p{N}])(\p{L})/gu,(_,prefix,letter)=>prefix+letter.toUpperCase());
const glasses=document.body.classList.contains('glasses');
// One spelling of a recipe title on phones and laptops (the dashboard's);
// the glasses keep their existing casing.
const shownTitle=value=>glasses?pretty(value):recipeTitle(value);
const tour=glasses&&new URLSearchParams(location.search).get('tour')==='1';
const demo=tour||new URLSearchParams(location.search).get('demo')==='1';
let showcaseController=null,showcaseNow=null,showcaseSignature=null;
const demoSpeed=new URLSearchParams(location.search).get('speed')==='1'?1:10;
let requestedRecipe=tour?SHOWCASE_RECIPE_ID:new URLSearchParams(location.search).get('recipe');
const introRequested=new URLSearchParams(location.search).get('intro')==='1';
// Phone / laptop: the Shop & prep view of the browsed recipe (?shop=1).
let shopView=!glasses&&!demo&&new URLSearchParams(location.search).get('shop')==='1';
// The servings chosen on this phone, per recipe. A per-viewer convenience:
// only a cook started on the glasses records its servings (in its snapshot).
const SERVINGS_STORE='mise.servings';
const servingsChoices=new Map();
try{for(const [id,value] of Object.entries(JSON.parse(localStorage.getItem(SERVINGS_STORE)||'{}')))if(Number.isInteger(value))servingsChoices.set(id,value);}catch{/* storage is optional */}
function rememberServings(){try{localStorage.setItem(SERVINGS_STORE,JSON.stringify(Object.fromEntries(servingsChoices)));}catch{/* kept for this visit */}}
// {available, base, chosen, factor, note} or {available:false, reason}.
function servingsFor(recipe){
  const parsed=parseServings(recipe?.servings);
  if(!parsed.available)return {...parsed,chosen:null,factor:1};
  const chosen=clampServings(servingsChoices.get(recipe.id)??parsed.base);
  return {...parsed,chosen,factor:chosen/parsed.base};
}
// What the recipe pages show. While a cook is unfinished, amounts follow that
// cook (what the glasses show), on every phone and laptop, until this page
// changes the stepper; the note then says the cook in progress differs.
// Kept with the servings choice on this phone, so a reload keeps it.
const SERVINGS_TOUCHED_STORE='mise.servingsTouched';
const servingsTouched=new Set();
try{for(const id of JSON.parse(localStorage.getItem(SERVINGS_TOUCHED_STORE)||'[]'))if(typeof id==='string')servingsTouched.add(id);}catch{/* storage is optional */}
function touchServings(cookId){servingsTouched.add(cookId);try{localStorage.setItem(SERVINGS_TOUCHED_STORE,JSON.stringify([...servingsTouched].slice(-20)));}catch{/* kept for this visit */}}
function displayServings(recipe,p){
  const choice=servingsFor(recipe),cook=p?.cook;
  // A replaced or discarded cook no longer sets the amounts shown.
  if(!choice.available||!cookOpen(cook))return choice;
  const scale=cookServings(cook),cookFor=scale?scale.servings:choice.base,cookBase=scale?scale.base:choice.base;
  if(servingsTouched.has(cook.id))return {...choice,cookServings:cookFor};
  return {...choice,base:cookBase,chosen:cookFor,factor:cookFor/cookBase,cookServings:cookFor};
}
// The glasses launch URL (/glasses, no recipe) is phone-led: the phone chooses
// and starts each cook and the glasses follow, idle in between. An explicit
// ?recipe= link (developer and setup-invitation routes) keeps the recipe intro
// with its own Start guided cook; practice, demo and the tour are unchanged.
const phoneLed=glasses&&!demo&&!new URLSearchParams(location.search).has('recipe');
// Phone side: the recipe Start on glasses is sending now (its button shows
// "Sending to your glasses…" and cannot be pressed again), or null.
let sendingRecipeId=null;
let recipeOverviewId=null,readRecipeId=null;
let dashboardVisible=!glasses&&!requestedRecipe&&!introRequested&&!demo;
let dashboardQuery='',dashboardFilter='all';
let browsedRecipeId=null,glassesConnection=null,connectionRequest=0;
const previewSteps=new Map();
let demoOffset=0;const demoEpoch=Date.now();
// A finish pinch this soon after its timed step's Start is a stray double pinch.
const FINISH_SETTLE_MS=1500;
// When the clock changes what the main button records (a food became due and
// took it, a 'Still cooking' minute ended), a pinch already on its way was
// meant for the old button: the new one ignores pinches for FINISH_SETTLE_MS.
let mainSwappedAt=-Infinity;
const mainIdentity=()=>{const el=$('#main .guided-actions .primary');return el?[el.dataset.action,el.dataset.index,el.dataset.fromIndex??'',el.hasAttribute('data-food-wait')].join('|'):'';};
// ↶ Undo beside the main button (glasses): for INLINE_UNDO_MS
// after each recorded action (start, finish, handoff, food confirmation) a
// second Undo sits one swipe left of the main button. It never takes focus,
// and it goes away by itself; the top ↶ Undo stays. It only ever undoes the
// action it appeared for (its key), exactly like the top one.
const INLINE_UNDO_MS=8000;
let inlineUndo=null,inlineUndoTimer=null;
const undoKey=(cook,action)=>cook&&action?`${cook.id}:${action.kind}:${action.index}:${action.at}`:null;
function inlineUndoShown(cook){
  return !!(glasses&&!tour&&inlineUndo&&cook&&cook.finishedAt===null&&inlineUndo.key===undoKey(cook,lastUndoableAction(cook))&&(inlineUndo.held||performance.now()<inlineUndo.until));
}
// "Still cooking" on a due food (··· → Food checks): its button gives the main
// column back to the cook's work for FOOD_DEFER_MS, then returns. Screen-only;
// nothing is saved. Keyed by cook id and step index.
const FOOD_DEFER_MS=60000;
let foodDeferrals={cookId:null,list:[]};
const deferredFoodsFor=cook=>cook&&foodDeferrals.cookId===cook.id?foodDeferrals.list.filter(([,until])=>cookingNow()<until):[];
function deferFood(cook,index){
  const step=cook?.steps?.[index];
  if(!step||step.plannedSeconds===null||step.startedAt===null||step.completedAt!==null||Number.isInteger(step.handoffTo))return;
  if(timingFor(step,cookingNow()).remainingSeconds!==0)return;
  const list=deferredFoodsFor(cook).filter(([i])=>i!==index);
  foodDeferrals={cookId:cook.id,list:[...list,[index,cookingNow()+FOOD_DEFER_MS*(demo?demoSpeed:1)]]};
}
// Called with the cook before and after a change: a NEW latest action (never
// an undo, which leaves an older one latest) shows the inline Undo.
function armInlineUndo(before,after){
  if(!glasses||tour||!after)return;
  const latest=lastUndoableAction(after);if(!latest)return;
  const previous=before&&before.id===after.id?lastUndoableAction(before):null;
  if(previous&&(undoKey(before,previous)===undoKey(after,latest)||latest.at<previous.at))return;
  inlineUndo={key:undoKey(after,latest),until:performance.now()+INLINE_UNDO_MS,held:false};
  clearTimeout(inlineUndoTimer);inlineUndoTimer=setTimeout(expireInlineUndo,INLINE_UNDO_MS);
}
// A cook who swiped onto it keeps it until they move off it. The check is
// delegated (focusout below), so a redraw that replaces the button while it
// is held cannot leave it on screen for good.
function expireInlineUndo(){
  const button=$('#main [data-inline-undo]');
  if(button&&document.activeElement===button&&inlineUndo){inlineUndo.held=true;return;}
  inlineUndo=null;button?.remove();
}
document.addEventListener('focusout',event=>{
  if(!inlineUndo?.held||!event.target?.matches?.('[data-inline-undo]'))return;
  // A redraw restores focus to the new copy right away; only a real move off
  // it ends the hold.
  setTimeout(()=>{
    if(!inlineUndo?.held||document.activeElement?.matches?.('#main [data-inline-undo]'))return;
    inlineUndo=null;$('#main [data-inline-undo]')?.remove();
  },0);
});
const cookingNow=()=>tour&&showcaseNow!==null?showcaseNow:demo?demoEpoch+(Date.now()-demoEpoch)*demoSpeed+demoOffset:Date.now();
// Session timeouts (guided.js cookStale): a saved cook nobody touched for 4 h
// (24 h on a long wait the recipe states) has ended. The glasses stop showing
// it, with no timers or chimes: phone-led glasses go idle, a ?recipe= link
// offers a fresh start. Read on the wall clock; practice, the demo and the
// tour never time out.
// A discarded cook (abandonedAt) is gone from the glasses the same way: the
// phone's Ended card offers Discard for the ACTIVE recipe's cook, which stays
// the active recipe, and the glasses must not bring it back with its overdue
// timers and chimes.
const endedForInactivity=cook=>!demo&&!tour&&!!cook&&(cookAbandoned(cook)||cookStale(cook,Date.now()));
// The cook the glasses last drew (null when idle or none), so the tick can
// redraw once when it ends for inactivity.
let renderedCookId=null;
// What the phone recipe page last drew about its cook (overviewCookKey; null
// elsewhere), so the tick can redraw it once when the cook passes the limit
// while the page is open.
let renderedOverviewEnded=null;
let recipes=[], state={activeRecipeId:null,recipes:{},timers:[],notes:{},feedback:[],revision:0};
// Glasses (not practice) load only the recipes the session needs: the active
// one, a ?recipe= link and any legacy timer's, instead of the whole library
// (about 225 KB before compression). A small cache by id holds them; null
// marks a missing recipe. The dashboard keeps the full library.
const lazyRecipes=glasses&&!demo;
const recipeCache=new Map();
let config={}, busy=false, audioContext, toastTimeout, pollBusy=false, initialized=false;
let stateEpoch=0;
const noteDrafts=new Map();
let token='';
// Phones and laptops remember the key on that device, so pairing glasses or
// opening a new tab doesn't ask again. The glasses use a paired device pass.
const keyStore=()=>glasses?sessionStorage:localStorage;
try{token=keyStore().getItem('mise.access')||sessionStorage.getItem('mise.access')||'';}catch{/* A restricted browser can keep the key in memory for this visit. */}
// credentialKind: 'key' (the kitchen key), 'device' (a paired glasses token,
// kept in localStorage so it survives a glasses restart) or '' (none yet, or
// a key being tried in the sign-in dialog).
let credentialKind=token?'key':'';
if(!token&&glasses){token=readDeviceToken();if(token)credentialKind='device';}
function rememberToken(value){try{sessionStorage.removeItem('mise.access');if(value)keyStore().setItem('mise.access',value);else keyStore().removeItem('mise.access');}catch{/* Storage is optional; connecting the kitchen is not. */}}
function clearCredential(){token='';credentialKind='';rememberToken('');if(glasses)rememberDeviceToken('');}
const announcedTimers=new Set();
// Plain words for a kitchen that cannot be reached or failed inside, instead
// of the browser's "Failed to fetch" or a bare "Internal Server Error".
const OFFLINE_MESSAGE='No connection to your kitchen.';
const SERVER_TROUBLE='Your kitchen couldn’t complete that just now.';
let recipesVersion=null;
const api=async(path, options={})=>{
  let response;
  try{response=await fetch(path,{...options,headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`} : {}),...options.headers},signal:AbortSignal.timeout(20000)});}
  catch{const error=new Error(OFFLINE_MESSAGE);error.status=0;error.offline=true;throw error;}
  // A stored glasses credential that stops working (forgotten or rotated)
  // returns the glasses to pairing instead of leaving a dead kitchen.
  if(response.status===401&&glasses&&credentialKind)setTimeout(credentialRevoked,0);
  const payload=await response.json().catch(()=>({detail:'The kitchen did not return a valid response.'}));
  if(!response.ok){
    const detail=typeof payload.detail==='string'?payload.detail:(payload.detail?.message||'This action could not be completed.');
    const error=new Error(response.status>=500&&(!payload.detail||/^(Internal Server Error|The kitchen did not return a valid response\.)$/.test(detail))?SERVER_TROUBLE:detail);
    error.status=response.status;error.payload=payload;error.offline=response.status>=502&&response.status<=504;throw error;
  }
  return payload;
};
const currentRecipe=()=>recipes.find(r=>r.id===(!glasses&&browsedRecipeId||state.activeRecipeId))||recipes[0];
const connection=(message='',isError=false)=>{$('#connection').textContent=message;$('#connection').classList.toggle('error',isError);};
// The same message again while it is still showing is not repeated.
function toast(message){if(!$('#toast').hidden&&$('#toast').textContent===message)return;clearTimeout(toastTimeout);$('#toast').textContent=message;$('#toast').hidden=false;toastTimeout=setTimeout(()=>$('#toast').hidden=true,4200);}
// Phone and laptop connection line: plain words. The glasses keep theirs.
const CONNECTED='Connected',OFFLINE_LINE='Offline · changes can’t be saved until you’re back online';
const unsavedMessage=error=>error?.offline||error?.status===0?`${OFFLINE_MESSAGE} Your change wasn’t saved — try again when you’re back online.`:`Your change wasn’t saved. ${error?.message||''}`.trim();
// Food due: a two-tone kitchen chime (about 1 s, soft attack, bell-like
// decay; synthesized, no audio files), repeated once 2 s later while the food
// is still due, plus a 2 s red pulse on that food's timer. The pulse comes
// first and needs no audio, so a blocked or suspended AudioContext still shows
// it. A playing clip is ducked, not paused, under each chime: media never
// changes the cook, a pause would need another pinch to resume, and a chime
// merely played over a loud clip could be masked.
const CHIME_REPEAT_MS=2000,CHIME_DUCK_MS=1200,DUE_PULSE_MS=2000;
// A chime rings for about 1 s; any second chime inside this window is merged
// into the first, so foods due close together never ring back to back.
const CHIME_GAP_MS=1500;
const duePulses=new Map(),pendingRepeatChecks=new Map();
let lastChimeAt=-Infinity,repeatTimer=null;
// Plays only on a context that is running now. A context left suspended (no
// pinch since a reload, or the webview withholding audio) is asked to resume,
// but nothing is queued on it: queued tones would all play at once, late, at
// the cook's next pinch. The pulse, the toast and the red timer carry the cue.
function chime(){
  if(performance.now()-lastChimeAt<CHIME_GAP_MS)return;
  try{audioContext ||= new (window.AudioContext||window.webkitAudioContext)();}catch{return;}
  if(audioContext.state!=='running'){
    const asked=performance.now();
    try{audioContext.resume?.()?.then?.(()=>{if(performance.now()-asked<250&&!tour)chime();},()=>{});}catch{}
    return;
  }
  lastChimeAt=performance.now();
  try{
    const start=audioContext.currentTime+.02;
    // E6 then C6; a quiet octave partial gives it a bell colour without edge.
    [[1318.5,0],[1046.5,.42]].forEach(([frequency,delay])=>[[1,.3],[2,.05]].forEach(([multiple,peak])=>{
      const osc=audioContext.createOscillator(),gain=audioContext.createGain(),at=start+delay;
      osc.type='sine';osc.frequency.value=frequency*multiple;osc.connect(gain);gain.connect(audioContext.destination);
      gain.gain.setValueAtTime(.0001,at);gain.gain.linearRampToValueAtTime(peak,at+.015);gain.gain.exponentialRampToValueAtTime(.001,at+.55);
      osc.start(at);osc.stop(at+.57);
    }));
    duckStepVideo(CHIME_DUCK_MS);
  }catch{/* The pulse and the red timer remain the cue. */}
}
// One repeat serves every food that went due while it was pending; it rings
// if any of them is still due.
function alertFoodDue(key,selector,stillDue=()=>true){
  duePulses.set(key,{selector,at:Date.now()});
  applyDuePulses();setTimeout(applyDuePulses,DUE_PULSE_MS+50);
  chime();
  pendingRepeatChecks.set(key,stillDue);
  if(repeatTimer!==null)return;
  repeatTimer=setTimeout(()=>{
    repeatTimer=null;
    const checks=[...pendingRepeatChecks.values()];pendingRepeatChecks.clear();
    if(!tour&&checks.some(check=>check()))chime();
  },CHIME_REPEAT_MS);
}
// Renders replace the timer rows, so the pulse is re-applied to the new ones,
// offset by the time already shown (the CSS animation takes a negative delay).
function applyDuePulses(){
  const now=Date.now(),active=new Set();
  for(const [key,pulse] of duePulses){
    const age=now-pulse.at;
    if(age>=DUE_PULSE_MS){duePulses.delete(key);continue;}
    for(const el of document.querySelectorAll(pulse.selector)){
      active.add(el);
      if(!el.classList.contains('due-pulse')){el.style.setProperty('--due-pulse-offset',`${-age}ms`);el.classList.add('due-pulse');}
    }
  }
  for(const el of document.querySelectorAll('.due-pulse'))if(!active.has(el)){el.classList.remove('due-pulse');el.style.removeProperty('--due-pulse-offset');}
}
const stepPulseSelector=index=>['data-background-step','data-foreground-step','data-checkpoint-step','data-waiting-clock'].map(name=>`#main [${name}="${index}"]`).join(', ');
// Keeps trying on each click or key press until the context runs, so a pinch
// after a reload unlocks sound for the next chime.
function unlockAudio(){try{audioContext ||= new(window.AudioContext||window.webkitAudioContext)();if(audioContext.state==='running'){document.removeEventListener('click',unlockAudio);document.removeEventListener('keydown',unlockAudio);}else audioContext.resume()?.catch?.(()=>{});}catch{}}
document.addEventListener('click',unlockAudio);document.addEventListener('keydown',unlockAudio);
// A held key must not activate whatever control the first press revealed,
// such as a dialog's Close button. Text fields keep ordinary key repeat.
document.addEventListener('keydown',event=>{
  if(!event.repeat||!['Enter',' '].includes(event.key))return;
  if(glasses?!event.target.closest?.('input, textarea, select, [contenteditable]'):event.target.closest?.('[data-action^="guided-"], [data-action="hud-more"]'))event.preventDefault();
},true);
// The glasses shell turns Back into history.back() while an entry exists, and
// otherwise opens its system menu. One reusable guard entry lets Back close a
// dialog instead; the sign-in dialog never takes one.
// A dialog closed another way drops its entry again, so the next Back still
// reaches the system menu.
// Phones and laptops: a dialog takes one guard entry too, so Back (Android's
// system Back, a browser's Back) closes the dialog and stays on the screen
// under it. A screen change made from inside a dialog takes over that entry.
// A full-screen clip takes NO entry: on the glasses, one made playing a clip
// leave the app. The host keeps at most five entries per page and then
// replaces the current one, so a pushState on every play and a scripted
// history.back() on every pause could leave Mise. A pinch pauses the clip and
// returns it to normal size; Escape does the same on a keyboard.
const backClosesDialogs=glasses?!tour:!demo;
let modalUsesBack=false,closingByBack=false,droppingGuard=false;
// Set while a popstate only closed a dialog or dropped its guard, so the
// phone's screen navigation (below) leaves the screen as it is.
let dialogPopstate=false;
// A reload keeps history.state; a guard left from before is not ours to pop.
if(backClosesDialogs&&history.state?.miseDialog)history.replaceState({...history.state,miseDialog:false},'');
// The host keeps at most five entries per page (Meta's web app docs) and then
// turns pushState into a replace, which would put the guard on Mise's own
// entry and let a later history.back() leave Mise. At that limit no guard is
// taken; Back then reaches the system menu, as it does without a dialog.
function historyFull(){if(!glasses)return false;try{return (window.navigation?.entries?.().length??history.length)>=5;}catch{return false;}}
function guardDialogBack(){if(backClosesDialogs&&!history.state?.miseDialog&&!historyFull())history.pushState({...history.state,miseDialog:true},'');}
window.addEventListener('popstate',()=>{
  dialogPopstate=false;
  if(droppingGuard){droppingGuard=false;dialogPopstate=true;if($('#modal').open&&modalUsesBack)guardDialogBack();return;}
  if(backClosesDialogs&&modalUsesBack&&$('#modal').open){dialogPopstate=true;closingByBack=true;$('#modal').close();}
});
$('#modal').addEventListener('close',()=>{
  // 'close' is queued; a dialog reopened meanwhile keeps its guard.
  if($('#modal').open){closingByBack=false;return;}
  const byBack=closingByBack;closingByBack=false;modalUsesBack=false;
  if(!byBack&&backClosesDialogs&&history.state?.miseDialog){droppingGuard=true;history.back();}
  // A save inside the dialog re-renders the opener, leaving nothing to restore.
  if(glasses&&!tour)setTimeout(focusFirstCookingAction,0);
  // A phone that closes the sign-in dialog without a key gets a way back to
  // it, instead of "Getting your recipes ready…" that never finishes.
  if(!glasses&&!demo&&!initialized&&$('#login-form'))needsKeyScreen();
});
function needsKeyScreen(){
  connection('Not connected · your kitchen needs its key',true);
  $('#main').innerHTML='<section class="kitchen-unavailable"><h1 tabindex="-1">Your kitchen needs its key</h1><p class="empty">Enter your kitchen key to see your recipes.</p><button class="button primary" data-action="sign-in">Enter key</button></section>';
  $('#main [data-action="sign-in"]')?.focus({preventScroll:true});
}
if(glasses&&!tour)document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!$('#modal').open&&pauseExpandedStepVideo())event.preventDefault();
});
function openModal(title,html,{back=true}={}){$('#modal-title').textContent=title;$('#modal-content').innerHTML=html;if(tour)for(const button of $('#modal-content').querySelectorAll('[data-action=ingredient],[data-action^=guided-confirm],[data-action=demo-advance]'))button.disabled=true;if(!$('#modal').open){modalUsesBack=back&&backClosesDialogs;if(modalUsesBack)guardDialogBack();$('#modal').showModal();}
  // Swapping an open dialog's content removes the focused control with it.
  // Close is the one safe landing: the new first control may confirm food.
  else if(glasses&&!$('#modal').contains(document.activeElement))$('#close-modal').focus({preventScroll:true});}
$('#close-modal').addEventListener('click',()=>$('#modal').close());
$('#modal').addEventListener('close',()=>tick());
$('#modal').addEventListener('click',event=>{if(event.target===$('#modal')){const r=$('#modal').getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)$('#modal').close();}});
// The parts of a session an action on the cook depends on: which recipe is
// active, every cook and its recorded progress, the legacy timers and the
// catalogue version (a recipe edited meanwhile must be re-read before a new
// cook copies it). Ticks, prep ticks, notes and feedback are not part of it.
function stableJSON(value){return Array.isArray(value)?`[${value.map(stableJSON).join(',')}]`:value&&typeof value==='object'?`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${stableJSON(value[key])}`).join(',')}}`:JSON.stringify(value??null);}
function cookingSignature(saved){return stableJSON([saved?.recipesVersion??null,saved?.activeRecipeId??null,saved?.timers??[],Object.fromEntries(Object.entries(saved?.recipes||{}).map(([id,pr])=>[id,[pr?.cook??null,pr?.completed??[],pr?.stepIndex??0]]))]);}
async function mutate(change){
  if(tour)return false;
  // A queued tick being saved finishes first instead of refusing this change.
  if(tickFlight)await tickFlight;
  if(busy){toast('Saving the last change. Try again in a moment.');return false;}
  busy=true;stateEpoch++;const before=clone(state);const next=clone(state);
  try{change(next);}catch(error){busy=false;toast(error.message);return false;}
  {const id=currentRecipe()?.id;if(id)armInlineUndo(before.recipes?.[id]?.cook,next.recipes?.[id]?.cook);}
  // A recorded action means the cook acted on what is on screen now.
  mainSwappedAt=-Infinity;
  state=next;render();
  if(demo){state.revision++;busy=false;connection(`Practice kitchen · ${demoSpeed}× clock · not saved to your real kitchen`);render();return true;}
  try{state=withPendingTicks(await api('/api/session',{method:'PUT',body:JSON.stringify(next)}));connection(glasses?'Saved in your kitchen':'Saved');return true;}
  catch(caught){let error=caught;
    // Another screen saved first but changed nothing the cook depends on (a
    // tick or a prep tick on the phone): the same action still means the same
    // thing, so it is applied once to that newer session instead of refused.
    const newer=error.status===409?error.payload?.detail?.current:null;
    if(newer&&cookingSignature(newer)===cookingSignature(before)){
      let retry=null;try{retry=clone(newer);change(retry);}catch{retry=null;}
      if(retry){
        try{state=withPendingTicks(await api('/api/session',{method:'PUT',body:JSON.stringify(retry)}));connection(glasses?'Saved in your kitchen':'Saved');return true;}
        catch(again){error=again;}
      }
    }
    if(error.status===409 && error.payload?.detail?.current){state=withPendingTicks(error.payload.detail.current);if(lazyRecipes){await loadNeededRecipes(state,{refresh:true}).catch(()=>{});recipes=cachedRecipes();}toast('Your other screen changed this session. Check the latest step and try again.');}
    else if(glasses){state=before;toast(`Change not saved. ${error.message}`);connection('Connection lost. Your last saved place is intact.',true);}
    else{state=before;toast(unsavedMessage(error));if(error.offline)connection(OFFLINE_LINE,true);}
    return false;
  }finally{busy=false;render();
    // A refused or failed save re-renders without the pressed control; keep a
    // pinch target (callers focus the main action only after a save).
    focusFirstCookingAction();}
}
// ---- Ingredient and prep ticks (phone / laptop) ----
// A tick is an intent to SET that item ticked or unticked (never a flip), so
// it can be queued, sent with others and re-applied on top of a newer session
// another screen saved. The box shows the intent at once and keeps it while
// the save is pending; quick taps go out together about 300 ms after the last.
const TICK_DELAY_MS=300,TICK_RETRIES=2;
const pendingTicks=new Map();
let tickTimer=null,tickFlight=null;
function applyTick(saved,tick){
  const pr=saved.recipes[tick.id] ||= {stepIndex:0,completed:[],checkedIngredients:[]};
  if(tick.kind==='ingredient'){const list=(pr.checkedIngredients||[]).filter(item=>item!==tick.key);pr.checkedIngredients=tick.checked?[...list,tick.key]:list;}
  else{const list=(pr.prepChecked||[]).filter(item=>item!==tick.key);pr.prepChecked=(tick.checked?[...list,tick.key]:list).slice(-MAX_PREP_CHECKED);}
}
function withPendingTicks(saved){if(!pendingTicks.size)return saved;const next=clone(saved);for(const tick of pendingTicks.values())applyTick(next,tick);return next;}
function queueTick(kind,id,key,label){
  const pr=progressFor(state,id);
  const on=kind==='ingredient'?(pr.checkedIngredients||[]).includes(key):(pr.prepChecked||[]).includes(key);
  const tick={kind,id,key,checked:!on,label:String(label||'').trim().replace(/\s+/g,' ')};
  pendingTicks.set(`${kind}\u0000${id}\u0000${key}`,tick);
  const next=clone(state);applyTick(next,tick);state=next;render();
  clearTimeout(tickTimer);tickTimer=setTimeout(flushTicks,TICK_DELAY_MS);
}
const tickName=tick=>{const text=tick.label||'this item';return `‘${text.length>48?text.slice(0,47)+'…':text}’`;};
async function flushTicks(){
  tickTimer=null;
  if(!pendingTicks.size)return;
  if(tickFlight||busy){tickTimer=setTimeout(flushTicks,TICK_DELAY_MS);return;}
  const sending=new Map(pendingTicks);
  let finish;tickFlight=new Promise(resolve=>{finish=resolve;});
  try{
    let base=state,failure=null;
    for(let attempt=0;attempt<=TICK_RETRIES;attempt++){
      const body=clone(base);for(const tick of sending.values())applyTick(body,tick);
      try{
        const saved=await api('/api/session',{method:'PUT',body:JSON.stringify(body)});
        for(const [key,tick] of sending)if(pendingTicks.get(key)===tick)pendingTicks.delete(key);
        stateEpoch++;state=withPendingTicks(saved);connection('Saved');failure=null;break;
      }catch(error){
        // Another screen saved first: put the same ticks on its newer session.
        if(error.status===409&&error.payload?.detail?.current){base=error.payload.detail.current;failure=error;continue;}
        failure=error;break;
      }
    }
    if(failure){
      // Undo exactly the ticks that failed; later taps stay queued.
      const latest=failure.status===409&&failure.payload?.detail?.current?failure.payload.detail.current:null;
      for(const [key,tick] of sending)if(pendingTicks.get(key)===tick)pendingTicks.delete(key);
      stateEpoch++;
      if(latest)state=withPendingTicks(latest);
      else{const next=clone(state);for(const tick of sending.values())applyTick(next,{...tick,checked:!tick.checked});state=next;}
      const first=[...sending.values()][0],more=sending.size>1?` and ${sending.size-1} more`:'';
      toast(failure.offline||failure.status===0?`${OFFLINE_MESSAGE} Your tick on ${tickName(first)}${more} wasn’t saved — tap it again when you’re back online.`:`Couldn’t save your tick on ${tickName(first)}${more}. Tap it again.`);
      if(failure.offline)connection(OFFLINE_LINE,true);
    }
  }finally{
    tickFlight=null;finish();render();
    if(pendingTicks.size&&!tickTimer)tickTimer=setTimeout(flushTicks,TICK_DELAY_MS);
  }
}
// Leaving or reloading within the 300 ms window still sends queued ticks.
if(!glasses&&!demo)window.addEventListener('pagehide',()=>{
  if(!pendingTicks.size||tickFlight)return;
  try{fetch('/api/session',{method:'PUT',keepalive:true,headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},body:JSON.stringify(withPendingTicks(state))}).catch(()=>{});}catch{/* best effort */}
});
function selectRecipe(id){
  if(!recipes.some(recipe=>recipe.id===id))return Promise.resolve(false);
  if(!glasses){rememberScroll();dashboardVisible=false;browsedRecipeId=id;render();return Promise.resolve(true);}
  return mutate(s=>{s.activeRecipeId=id;s.recipes[id] ||= {stepIndex:0,completed:[],checkedIngredients:[]};});
}
async function showGlassesConnection(recipeId){
  const requestId=++connectionRequest;
  const recipe=recipes.find(item=>item.id===recipeId);
  glassesConnection=null;
  openModal('Connect your glasses','<p class="form-help" role="status">Getting your setup link…</p>');
  try{
    const result=await api('/api/glasses-connection'+(recipe?'?recipeId='+encodeURIComponent(recipe.id):''));
    if(requestId!==connectionRequest||!$('#modal').open||$('#modal-title').textContent!=='Connect your glasses')return;
    glassesConnection=result;
    $('#modal-content').innerHTML=glassesConnectionHTML(result,{recipeTitle:recipe?.title,authRequired:config.authRequired});
  }catch(error){
    if(requestId!==connectionRequest||!$('#modal').open||$('#modal-title').textContent!=='Connect your glasses')return;
    $('#modal-content').innerHTML='<p class="form-error">'+esc(error.message)+'</p><button class="button outline" data-action="connect-glasses"'+(recipe?' data-id="'+esc(recipe.id)+'"':'')+'>Try again</button>';
  }
}
// ---- Phone / laptop navigation ----
// The dashboard, a recipe and its Shop & prep are each a browser history
// entry, so Back and Forward move between them as in an app. Servings, search
// and filters only change the current entry. /glasses keeps its own history
// rules (the host's five-entry limit, above) and never gets here.
let historyReady=false,lastRenderedView=null;
if(!glasses&&'scrollRestoration' in history)history.scrollRestoration='manual';
function viewKeyFor(view,id){return view==='dashboard'?'dashboard':`${view==='overview'&&shopView?'shop':'overview'}:${id}`;}
function currentViewKey(){return dashboardVisible?'dashboard':`${shopView?'shop':'overview'}:${currentRecipe()?.id||''}`;}
// Where this screen was scrolled, so Back returns to the same place.
function rememberScroll(){if(!glasses&&history.state?.miseView)try{history.replaceState({...history.state,scrollY:window.scrollY},'');}catch{/* history is optional */}}
function syncKitchenLocation(view,id){
  if(glasses)return;
  const url=new URL(location.href);
  if(view==='dashboard'){url.searchParams.delete('recipe');url.searchParams.delete('intro');}
  else{url.searchParams.set('recipe',id);if(view==='overview')url.searchParams.set('intro','1');else url.searchParams.delete('intro');}
  if(view==='overview'&&shopView)url.searchParams.set('shop','1');else url.searchParams.delete('shop');
  const key=viewKeyFor(view,id),current=history.state?.miseView,target=url.pathname+url.search+url.hash;
  // A screen change from inside a dialog (Replace and start) takes over the
  // dialog's guard entry instead of adding one, so the dialog's own close
  // does not step Back afterwards.
  if(historyReady&&!demo&&current&&current!==key){if(history.state?.miseDialog)history.replaceState({miseView:key,from:current},'',target);else history.pushState({miseView:key,from:current},'',target);}
  else if(url.href!==location.href||current!==key)history.replaceState({...(history.state||{}),miseView:key},'',target);
}
// The screen a phone or laptop address names. An unknown recipe shows the
// dashboard (never another recipe); the caller says so once, at load.
function applyLocation(){
  const params=new URLSearchParams(location.search),id=params.get('recipe');
  recipeOverviewId=null;readRecipeId=null;
  if(id&&recipes.some(recipe=>recipe.id===id)){dashboardVisible=false;browsedRecipeId=id;shopView=params.get('shop')==='1';return true;}
  if(!id&&params.get('intro')==='1'&&recipes.some(recipe=>recipe.id===state.activeRecipeId)){dashboardVisible=false;browsedRecipeId=state.activeRecipeId;shopView=params.get('shop')==='1';return true;}
  dashboardVisible=true;shopView=false;browsedRecipeId=null;
  return !id;
}
function focusScreenHeading(){const heading=shopView&&!dashboardVisible?$('#shop-prep-title'):$('#main h1');heading?.focus({preventScroll:true});}
if(!glasses&&!demo)window.addEventListener('popstate',event=>{
  if(dialogPopstate){dialogPopstate=false;return;}
  if(!initialized)return;
  if($('#modal').open)$('#modal').close();
  applyLocation();render();
  window.scrollTo?.(0,Number(event.state?.scrollY)||0);
  focusScreenHeading();
});
// A glasses pinch is Enter on the focused control, so after every action focus
// lands on the main button and one pinch is the next step, including food
// starts and handoffs. A quick second pinch is recovered with ↶ Undo (top, and
// for a few seconds one swipe left of the main button), which reverses the
// latest start, handoff or completion.
// One food rule: food is confirmed only by the MAIN button.
// Rail food rows are display only on the glasses (no focus, no pinch). A
// timed food's button appears when it is due (the chime) and focus moves to
// it: a due handoff ('Peas in ▶') or the food's own confirmation ('Salmon
// cooked ✓'). An untimed food the cook waits on ('Water heating') shows its
// button ('Water is boiling ✓') at once, but focus parks elsewhere: on the
// Up next preview clip when the waiting screen shows one (a pinch only plays
// or pauses it; it saves nothing), else on Details. A deliberate swipe to the
// button and a pinch confirm it. A timed food that is not due yet has no
// button at all, so a stray pinch can never confirm it early. ··· → Food
// checks and a laptop double-click on a rail row stay optional ways to confirm.
// The finished summary's Cook again replaces the recorded cook: it is never
// pre-focused, so the summary heading takes focus instead.
// avoidFood skips a main button that confirms that food index.
// The Up next preview clip focusCookingAction parked on. A cook who swipes
// away clears it; one who swipes to a clip on purpose is watching it, and a
// clock tick then never moves focus off it (see tick).
let parkedPreview=null;
document.addEventListener('focusin',event=>{if(event.target!==parkedPreview)parkedPreview=null;});
// The main button the app may focus: not an untimed food's (it waits to be
// chosen on purpose).
const MAIN_TARGET='#main .guided-actions .primary:not([data-food-wait])';
function focusCookingAction({avoidFood=null}={}){
  // Get ready: while it downloads, focus starts on its heading, so a stray
  // pinch cannot skip it ("Start cooking now" is one deliberate swipe
  // down). Once settled, "Start cooking" (primary) is focused.
  if(document.body.classList.contains('get-ready-screen')){const start=$('#main [data-action="get-ready-start"]');(start?.classList.contains('primary')?start:$('#get-ready-heading')||start)?.focus({preventScroll:true});return;}
  if(glassesPairing.active){($('#main [data-action="pairing-approve"]:not(:disabled)')||$('#pairing-heading'))?.focus({preventScroll:true});return;}
  if(document.body.classList.contains('glasses-idle')){$('#glasses-idle-heading')?.focus({preventScroll:true});return;}
  const confirms=el=>avoidFood!==null&&[el.dataset.index,el.dataset.fromIndex].includes(String(avoidFood))&&['guided-food-confirm','guided-handoff'].includes(el.dataset.action);
  const target=[...document.querySelectorAll(`${MAIN_TARGET}, #main [data-action="guided-begin"]`),
    ...document.querySelectorAll('#main .timing-summary h2'),
    ...['#main [data-up-next-preview] .step-video-surface','#main .step-details-button','#main [data-step-video-host] .step-video-surface','#main [data-action="hud-more"]'].map(selector=>document.querySelector(selector))]
    .find(el=>el&&!el.disabled&&!confirms(el));
  parkedPreview=target?.matches?.('#main [data-up-next-preview] .step-video-surface')?target:null;
  target?.focus({preventScroll:true});
}
// The step the glasses' current row shows (a due or waited-on food included).
function shownCookIndex(cook){return currentCookAction(cook,cookingNow(),{skipFood:glasses?deferredFoodsFor(cook).map(([index])=>index):[]})?.index??presentCookIndex(cook,cookingNow());}
// ··· → Food checks opens this optional check; it is never the default path.
function openFoodCheck(cook,target){
  const next=Number.isInteger(target.handoffTo)?cook.steps[target.handoffTo]:null;
  openModal(next?.label||`Check ${target.label}`,checkpointHTML(next?{...target,checkpoint:next.text,completionLabel:next.startLabel||'Started'}:target,cookingNow()));
}
function confirmedHandoff(cook,fromIndex,toIndex,now){
  const next=confirmCookHandoff(cook,fromIndex,toIndex,now);
  if(next===cook)throw new Error('This handoff is no longer available. Check the current cooking step.');
  return next;
}
// Focus starts on <body> after load, so the first swipe would go to whatever
// sits nearest. Give the glasses a deliberate starting point instead.
function focusFirstCookingAction(){const current=document.activeElement;if(glasses&&!tour&&!$('#modal').open&&(!current||current===document.body||$('#modal').contains(current)))focusCookingAction();}
async function completeFoodCheckpoint(button){
  if(tour)return;
  const recipe=currentRecipe(),cook=recipe&&progressFor(state,recipe.id).cook,index=Number(button.dataset.index);
  const target=Number.isInteger(index)&&cook?.steps[index];
  // Ignore stale/detached controls and repeated activation before issuing any
  // write. Double-click confirms only this named, already-running food task.
  if(cook?.flowVersion!==2||cook.id!==button.dataset.cookId||!target?.background||target.startedAt===null||target.completedAt!==null)return;
  if(await mutate(s=>{
    const pr=s.recipes[recipe.id];
    pr.cook=Number.isInteger(target.handoffTo)
      ?confirmedHandoff(pr.cook,index,target.handoffTo,cookingNow())
      :finishCookStep(pr.cook,index,cookingNow());
    pr.completed=pr.cook.steps.filter(step=>step.completedAt!==null).map(step=>step.index);
    pr.stepIndex=Math.max(0,activeCookIndex(pr.cook));
  }))focusCookingAction();
}
// Clip attribution lives in Details and ··· (the clip's own source link is
// not a focus stop on glasses).
function detailsCredit(step){const source=safeSource(step?.video?.sourceUrl||step?.video?.url);if(!step?.video||!(source||step.video.credit))return '';return `<p class="form-help details-credit">${esc(step.video.credit||'Step demonstration')}${source?`<br><a href="${esc(source)}" target="_blank" rel="noopener noreferrer">Original step demonstration ↗</a>`:''}</p>`;}
function safeSource(url){try{const u=new URL(url);return ['https:','http:'].includes(u.protocol)?u.href:null;}catch{return null;}}
function recipeCards(){if(!glasses)return '';return [...recipes].sort((a,b)=>(Number(cooksTogether(b))-Number(cooksTogether(a)))||Number(b.steps.some(s=>s.video))-Number(a.steps.some(s=>s.video))).map(r=>{const p=progressFor(state,r.id);const done=p.completed.length;return `<button class="recipe-card ${currentRecipe()?.id===r.id?'active':''}" data-action="select-recipe" data-id="${esc(r.id)}" ${currentRecipe()?.id===r.id?'aria-current="true"':''}><strong>${esc(pretty(r.title))}</strong><span>${done===r.steps.length?'Completed':done?`${done} of ${r.steps.length} steps done`:r.servings?`${esc(yieldLabel(r.servings))} · ${r.steps.length} steps`:`${r.steps.length} steps`}${recipeKindLabel(r)?' · '+recipeKindLabel(r):r.steps.some(s=>s.video)?' · Step videos':''}</span></button>`;}).join('');}
// servings: the phone's choice ({available, factor, …}) or a cook's scale
// (cookServings); amounts are scaled for display only, ticks stay by index.
function ingredientsHTML(recipe,p,servings=null){
  const scale=servings&&('servings' in servings)?{available:servings.scaled,factor:servings.factor}:servings;
  return `<ul class="ingredient-list">${recipe.ingredients.map((text,i)=>{const item=scaledIngredient(text,scale);return `<li><button class="ingredient-check ${(p.checkedIngredients||[]).includes(i)?'checked':''}" aria-pressed="${(p.checkedIngredients||[]).includes(i)}" data-action="ingredient" data-index="${i}" data-id="${esc(recipe.id)}"><span class="check-box" aria-hidden="true">${(p.checkedIngredients||[]).includes(i)?'✓':''}</span><span class="ingredient-text">${esc(item.text)}${ingredientTagHTML(item)}</span></button></li>`;}).join('')}</ul>`;
}
function timersHTML(){return state.timers.filter(t=>t.status!=='dismissed').map(t=>{const due=remainingSeconds(t)===0;const recipe=recipes.find(r=>r.id===t.recipeId);return `<article class="timer ${due?'due':''}" data-timer="${esc(t.id)}"><div class="timer-top"><span class="timer-label">${esc(t.label)}</span><strong class="timer-time" data-deadline="${t.deadline}">${due?'Check now':clockLabel(remainingSeconds(t))}</strong></div><div class="timer-recipe">${esc(pretty(recipe?.title||'Cooking timer'))}</div><div class="timer-actions">${due?`<button class="button" data-action="timer-done" data-id="${esc(t.id)}">Done</button>`:''}<button class="button" data-action="extend-timer" data-id="${esc(t.id)}">+1 min</button><button class="button" data-action="stop-timer" data-id="${esc(t.id)}">Stop</button></div></article>`;}).join('');}
// ---- Get ready (glasses cooking, practice included; never the tour) ----
// A cook whose clips are not all downloaded yet, with nothing started, shows
// "Getting your videos ready" (get-ready.js); a cook under way downloads
// quietly. The view never writes the kitchen session.
const getReady=createGetReady({
  onPaint:()=>{if(document.body.classList.contains('get-ready-screen'))getReady.paint($('#main'));},
  onSettled:()=>{if(document.body.classList.contains('get-ready-screen')&&!$('#modal').open)$('#main [data-action="get-ready-start"]')?.focus({preventScroll:true});},
});
// ---- Download everything (phone-led glasses with no live cook: the idle screen or a finished summary) ----
// While the glasses wait for the phone, every offered recipe's clips are
// downloaded in the background (download-all.js), so a recipe started later
// skips Get ready. Reads /api/recipes once, only for this, after the idle
// screen is drawn. localStorage 'mise.downloadAll' = 'off' turns it off on
// this device (the Get-ready suite uses it to test a cold cache).
const downloadAllOff=(()=>{try{return localStorage.getItem('mise.downloadAll')==='off';}catch{return false;}})();
const downloadAll=phoneLed&&!tour&&!downloadAllOff?createDownloadAll({
  loadRecipes:async()=>(await api('/api/recipes')).recipes.filter(isCookable),
  activeId:()=>state.activeRecipeId??null,
  onChange:text=>{const line=$('#main [data-download-all]');if(line&&line.textContent!==text)line.textContent=text;},
  onStorage:detail=>{try{document.dispatchEvent(new CustomEvent('mise:storage',{detail}));}catch{/* no listeners */}},
}):null;
function getReadyShown(recipe,p){
  const cook=p.cook,live=!!cook&&cook.finishedAt===null&&!cookAbandoned(cook)&&!endedForInactivity(cook);
  const showing=getReady.track(live?{key:cook.id,recipeId:recipe.id,title:pretty(recipe.title),urls:cookClipUrls(orderedCookSteps(cook)),blocking:!cookStarted(cook)}:{});
  const was=document.body.classList.contains('get-ready-screen');
  document.body.classList.toggle('get-ready-screen',showing);
  if(!showing)return false;
  for(const name of ['guided-active','parallel-active','checklist-active','video-recipe'])document.body.classList.remove(name);
  document.body.classList.toggle('demo-mode',demo);
  if(!was)detachStepVideo();
  renderStepVideo(null,null,null);warmStepVideo(null);
  getReady.paint($('#main'));
  return true;
}
function render(){
  if(!initialized)return;
  const focus=document.activeElement;
  const noteSelection=focus?.id==='recipe-note'?{start:focus.selectionStart,end:focus.selectionEnd}:null;
  const focusIdentity=focus?.dataset?.action?{action:focus.dataset.action,id:focus.dataset.id,index:focus.dataset.index,filter:focus.dataset.filter}:null;
  // A poll redraw keeps the search box, its text and its caret.
  const searchSelection=focus?.id==='dashboard-search'?{start:focus.selectionStart,end:focus.selectionEnd}:null;
  // A new screen starts from its heading; focus is restored only on a redraw
  // of the same screen (a tick, a poll, a servings change).
  const viewBefore=lastRenderedView;
  if(!glasses)lastRenderedView=currentViewKey();
  const sameView=glasses||viewBefore===lastRenderedView;
  const recipe=currentRecipe();
  document.body.classList.toggle('dashboard-screen',!glasses&&dashboardVisible);
  document.body.classList.toggle('shop-screen',!glasses&&!dashboardVisible&&shopView&&!demo);
  document.querySelectorAll('[data-action="dashboard-home"]').forEach(control=>control.setAttribute('aria-current',dashboardVisible?'page':'false'));
  if(!glasses&&dashboardVisible){
    for(const name of ['recipe-screen','reading-screen','cooking-screen','guided-active','parallel-active','checklist-active','video-recipe'])document.body.classList.remove(name);
    renderStepVideo(null,null,null);
    if($('#recipe-list'))$('#recipe-list').innerHTML='';
    if($('#recipe-count'))$('#recipe-count').textContent=recipes.length;
    $('#main').innerHTML=kitchenDashboard(recipes,state,{query:dashboardQuery,filter:dashboardFilter,now:Date.now(),sending:sendingRecipeId});
    document.title='Mise — Your kitchen';
    syncKitchenLocation('dashboard');
    if(recipe)updateKitchenLinks(recipe);
    if(searchSelection&&sameView&&!$('#modal').open&&$('#dashboard-search')){$('#dashboard-search').focus({preventScroll:true});try{$('#dashboard-search').setSelectionRange(searchSelection.start,searchSelection.end);}catch{/* search inputs may refuse a selection */}}
    else if(focusIdentity&&sameView&&!$('#modal').open)restoreActionFocus(focusIdentity);
    return;
  }
  if($('#recipe-list'))$('#recipe-list').innerHTML=recipeCards();
  if($('#recipe-count'))$('#recipe-count').textContent=recipes.length;
  // Phone-led glasses with no cook for the active recipe wait for the phone.
  // A finished cook keeps its summary until the phone starts another. They
  // load no recipe until the phone starts one, so no recipe is idle too.
  // A cook that ended for inactivity is idle too.
  const idle=phoneLed&&(!recipe||!state.activeRecipeId||!progressFor(state,recipe.id).cook||endedForInactivity(progressFor(state,recipe.id).cook));
  document.body.classList.toggle('glasses-idle',idle);
  if(idle){
    renderedCookId=null;
    // Leaving Get ready too: stop the old cook's clip downloads, so no late
    // settle paints it or toasts "All videos ready" over the idle screen.
    getReady.track({});
    for(const name of ['guided-active','parallel-active','checklist-active','video-recipe','demo-mode','get-ready-screen'])document.body.classList.remove(name);
    renderStepVideo(null,null,null);warmStepVideo(null);
    if(!$('#main .glasses-idle'))$('#main').innerHTML=glassesIdleHTML({ready:downloadAll?.text||''});
    downloadAll?.setIdle(true);
    return;
  }
  if(!recipe){renderStepVideo(null,null,null);warmStepVideo(null);$('#main').innerHTML='<h1>No recipes yet.</h1><p>Recipes added to this kitchen will appear here.</p>';return;}
  let p=progressFor(state,recipe.id);
  // A ?recipe= link on the glasses shows an ended cook's recipe as unstarted.
  if(glasses&&endedForInactivity(p.cook))p={...p,cook:null};
  renderedCookId=glasses?p.cook?.id??null:null;
  const index=Math.max(0,Math.min((!glasses?previewSteps.get(recipe.id):null)??p.stepIndex,recipe.steps.length-1));const step=recipe.steps[index];
  const getReadyOnScreen=glasses&&!tour&&getReadyShown(recipe,p);
  // A live cook ends the idle downloading; a cook's Get ready, decided just
  // above, has already taken over its recipe's download. A finished cook's
  // summary stays until the phone starts another cook (often the next day),
  // so it downloads like the idle screen: the next recipe skips Get ready.
  downloadAll?.setIdle(!!p.cook&&p.cook.finishedAt!==null&&p.cook.finishedAt!==undefined);
  if(getReadyOnScreen)return;
  const overview=!glasses;
  if(!glasses){syncKitchenLocation(overview?'overview':'cook',recipe.id);document.title=`${shownTitle(recipe.title)} · Mise`;}
  document.body.classList.toggle('checklist-active',!overview&&!!p.cook&&p.cook.finishedAt===null);
  document.body.classList.toggle('recipe-screen',overview);
  document.body.classList.toggle('reading-screen',!glasses&&!overview&&!p.cook);
  document.body.classList.toggle('cooking-screen',!glasses&&!overview&&!!p.cook);
  document.body.classList.toggle('guided-active',!overview&&!!p.cook);
  document.body.classList.toggle('parallel-active',!overview&&p.cook?.flowVersion===2&&p.cook.finishedAt===null);
  if(overview){
    renderedOverviewEnded=overviewCookKey(recipe.id);
    detachStepVideo();
    const servings=demo?null:displayServings(recipe,p);
    const keptServings=keepServingsOutput(recipe.id);
    const startLabel=startButtonLabel(recipe.id),sending=sendingRecipeId===recipe.id;
    if(shopView&&!demo){
      renderStepVideo(null,null,null);
      $('#main').innerHTML=shopPrepHTML(recipe,p,{servings,startLabel,sending});
      document.title=`Shop & prep · ${shownTitle(recipe.title)} · Mise`;
      keptServings();
      updateKitchenLinks(recipe);
      if(focusIdentity&&sameView&&!$('#modal').open)restoreActionFocus(focusIdentity);
      return;
    }
    $('#main').innerHTML=kitchenOverview(recipe,p,{ingredientsHTML:ingredientsHTML(recipe,p,servings),source:safeSource(recipe.sourceUrl),index,startOnGlasses:!demo,servings,startLabel,live:demo?null:liveCookOf(recipe.id),sending});
    keptServings();
    renderStepVideo($('[data-step-video-host]'),step?.video,`${recipe.id}:overview:${index}`);
    updateKitchenLinks(recipe);
    if(focusIdentity&&sameView&&!$('#modal').open)restoreActionFocus(focusIdentity);
    return;
  }
  const finished=recipe.steps.length>0&&p.completed.length===recipe.steps.length;
  const activeTimer=state.timers.find(t=>t.recipeId===recipe.id&&t.stepIndex===index&&t.status!=='dismissed');
  const source=safeSource(recipe.sourceUrl);
  detachStepVideo();
  $('#main').innerHTML=`
    <label class="recipe-select-mobile">Your recipe<select id="mobile-recipe">${recipes.map(r=>`<option value="${esc(r.id)}" ${r.id===recipe.id?'selected':''}>${esc(pretty(r.title))}</option>`).join('')}</select></label>
    <div class="recipe-header"><div><div class="eyebrow">${finished?'Made by you':'Your place in the kitchen'}</div><h1>${esc(pretty(recipe.title))}</h1><p class="recipe-description">${esc(recipe.description||(recipe.servings?`${yieldLabel(recipe.servings)}. `:''))}${recipe.description?'':'Everything you need, one step at a time.'}</p>${source?`<a class="source-link" href="${esc(source)}" target="_blank" rel="noopener noreferrer">Original recipe ↗</a>`:''}</div><span class="recipe-number" aria-hidden="true">${String(index+1).padStart(2,'0')}</span></div>
    <div class="timer-rail" aria-label="Cooking timers">${timersHTML()}</div>
    <div class="cooking-grid"><section class="step-card ${finished?'complete-card':''}" aria-label="Current cooking step">
    <div class="step-heading"><span class="phase">${finished?'Finished':step?.phase==='prep'?'Preparation':'Cooking'}</span><span>${p.completed.length} / ${recipe.steps.length} done</span></div>
    <div class="step-progress" aria-label="${p.completed.length} of ${recipe.steps.length} steps complete">${recipe.steps.map((_,i)=>`<span class="${p.completed.includes(i)?'done':i===index?'current':''}"></span>`).join('')}</div>
    ${finished?`<p class="step-text">You made it.</p><p class="recipe-description">Keep a note for next time, or tell us how cooking felt.</p><div class="feedback-actions"><button class="button primary" data-action="feedback" data-kind="helpful">This helped</button><button class="button outline" data-action="feedback" data-kind="unclear">Something was unclear</button></div><div class="step-tools"><button class="button quiet" data-action="restart">Cook again</button><button class="button quiet" data-action="review">Review steps</button></div>`:`
    <p class="step-text" id="current-step">${esc(step?.text||'This recipe needs cooking instructions.')}</p>
    ${(step?.ingredients||[]).length?`<div class="step-amounts">${step.ingredients.map(item=>`<span class="amount">${esc(item)}</span>`).join('')}</div>`:''}
    ${step?.timerSeconds?`<div class="timer-start"><span>${activeTimer?'Timer is on the rail above':`Suggested timer · ${clockLabel(step.timerSeconds)}`}</span>${activeTimer?'':`<button class="button accent" data-action="start-timer">Start timer</button>`}</div>`:''}
    <div class="step-actions"><button class="button outline" data-action="previous" ${index===0?'disabled':''}>Back</button><button class="button primary" data-action="done">${p.completed.includes(index)?'Done · next':'Done & next'}</button><button class="button outline" data-action="next" ${index>=recipe.steps.length-1?'disabled':''}>Next</button></div>
    <div class="step-tools"><button class="button quiet" data-action="ingredients">Ingredients</button><button class="button quiet" data-action="help">Recipe help</button><button class="button quiet" data-action="review">All steps</button>${p.completed.includes(index)?'<button class="button quiet" data-action="undo-step">Undo done</button>':''}</div>`}
    </section><aside class="ingredients"><h2>Ingredients</h2><span class="small">Tick off what you have ready.</span>${ingredientsHTML(recipe,p)}<div class="notes-panel"><h3>For next time</h3><textarea id="recipe-note" aria-label="Recipe notes" maxlength="10000" placeholder="A tweak worth remembering…">${esc(noteDrafts.get(recipe.id)??state.notes[recipe.id]??'')}</textarea><button class="button outline" data-action="save-note">Save note</button></div></aside></div>`;
  document.body.classList.toggle('guided-active',!!p.cook);
  document.body.classList.toggle('parallel-active',p.cook?.flowVersion===2&&p.cook.finishedAt===null);
  document.body.classList.toggle('demo-mode',demo);
  const videoRecipe=(p.cook?.steps||recipe.steps).some(s=>s.video);
  document.body.classList.toggle('video-recipe',videoRecipe);
  if(p.cook){
    $('.step-card').innerHTML=guidedHTML(p.cook,cookingNow(),{glasses,demo,phoneLed,inlineUndo:inlineUndoShown(p.cook),deferredFoods:glasses?deferredFoodsFor(p.cook):[]});
    $('.step-card').classList.add('guided-card');
    $('.step-card').classList.remove('complete-card');
    fitInlineUndo($('.step-card'));
    $('.recipe-header .eyebrow').textContent=p.cook.finishedAt!==null?'Made by you':'Your guided cook';
    $('.recipe-number').textContent=p.cook.finishedAt!==null?'✓':String(activeCookIndex(p.cook)+1).padStart(2,'0');
  }else if(videoRecipe){
    $('.step-card').innerHTML=videoRecipeIntro(recipe,index,{glasses});
    $('.step-card').classList.add('guided-card');
    $('.step-card').classList.remove('complete-card');
  }else $('.cooking-grid').insertAdjacentHTML('beforebegin',guidedIntro(recipe));
  // Waiting on a timer with nothing else to do, the glasses' player holds the
  // Up next step's clip as a preview (parallel-ui renders its host). Its key is
  // that step's own, so the clip carries on when the step comes up.
  const upNextIndex=glasses&&p.cook?Number($('#main [data-up-next-preview]')?.dataset.upNextPreview??NaN):NaN;
  const videoIndex=Number.isInteger(upNextIndex)?upNextIndex:p.cook?shownCookIndex(p.cook):index;
  const videoStep=videoIndex>=0?(p.cook?.steps||recipe.steps)[videoIndex]:null;
  renderStepVideo($('[data-step-video-host]'),videoStep?.video,`${p.cook?.id||recipe.id}:${videoIndex}`);
  // Glasses cooking only (practice and the scenic preview included, never the
  // tour): quietly buffer the likely next clip so it is ready when its step is.
  const warmClip=glasses&&!tour&&p.cook?.finishedAt===null?nextCookClip(p.cook,cookingNow()):null;
  warmStepVideo(warmClip&&warmClip.url!==videoStep?.video?.url?warmClip:null);
  if(demo&&!tour)$('#main').insertAdjacentHTML('afterbegin',demoBar({speed:demoSpeed,glasses}));
  const previewCaption=document.querySelector('.preview-title p');
  if(previewCaption)previewCaption.textContent=tour?'Guided demo · timings compressed':demo?`Practice session · ${demoSpeed===1?'real time':'10× speed'}`:'Illustrative see-through view';
  if(demo){$('#add-recipe').hidden=true;if($('#mealie'))$('#mealie').hidden=true;const previewUrl=new URL('/glasses?preview=1&demo=1',location.origin);for(const name of ['recipe','speed']){const value=new URLSearchParams(location.search).get(name);if(value)previewUrl.searchParams.set(name,value);}document.querySelector('.topbar a[href^="/glasses"]')?.setAttribute('href',previewUrl.pathname+previewUrl.search);}
  $('#mobile-recipe')?.addEventListener('change',event=>selectRecipe(event.target.value));
  $('#recipe-note')?.addEventListener('input',event=>noteDrafts.set(recipe.id,event.target.value));
  if(noteSelection&&!$('#modal').open&&$('#recipe-note')){$('#recipe-note').focus({preventScroll:true});$('#recipe-note').setSelectionRange(noteSelection.start,noteSelection.end);}
  if(focusIdentity && !$('#modal').open)restoreActionFocus(focusIdentity);
  updateKitchenLinks(recipe);
  if(duePulses.size)applyDuePulses();
  if(tour){
    for(const button of $('#main').querySelectorAll('[data-action^=guided-]:not([data-action=guided-details]),[data-action=practice-feedback],[data-action=feedback]'))button.disabled=true;
    $('#main .timing-summary .step-actions')?.remove();
  }
}
function restoreActionFocus(identity){[...document.querySelectorAll('[data-action]')].find(el=>el.dataset.action===identity.action&&el.dataset.id===identity.id&&el.dataset.index===identity.index&&el.dataset.filter===identity.filter)?.focus({preventScroll:true});}
function updateKitchenLinks(recipe){
  if(glasses)return;
  const url=new URL('/glasses?preview=1',location.origin);url.searchParams.set('recipe',recipe.id);
  if(demo){url.searchParams.set('demo','1');url.searchParams.set('speed',String(demoSpeed));$('#add-recipe').hidden=true;if($('#mealie'))$('#mealie').hidden=true;}
  document.querySelector('.topbar a[href^="/glasses"]')?.setAttribute('href',url.pathname+url.search);
}
// While the cook waits on food with nothing the app may focus (no main button,
// or only an untimed food's that waits to be chosen), focus parks on the Up
// next preview clip or on Details. A clock moves focus only from there, to a
// main button that appeared because a food became due (a handoff such as
// 'Oven at 220 °C', or 'Salmon cooked ✓'). It never moves focus from a
// control the cook chose, so a pinch never lands on a food they did not see.
// The Up next preview clip the app parked on is a parking spot too (a pinch
// only plays or pauses it); a clip the cook chose is not.
function parkedWhileWaiting(el){return (!!el?.matches?.('#main .step-details-button')||!!el&&el===parkedPreview&&el.isConnected)&&!$(MAIN_TARGET);}
// Flow v1: a due move to the finish button that waited for a full-screen
// preview (its step key), applied on a later tick once the clip is paused or
// has ended, while focus is still on that preview (or Details, or nowhere).
// A swipe anywhere else is the cook choosing, and cancels it.
let dueFocusPending=null;
const DUE_PARKING='#main [data-up-next-preview] .step-video-surface, #main .step-details-button';
function onDueParkingSpot(el){return !el||el===document.body||!!el.matches?.(DUE_PARKING);}
document.addEventListener('focusin',event=>{if(dueFocusPending&&!$('#modal').contains(event.target)&&!onDueParkingSpot(event.target))dueFocusPending=null;});
// An open phone recipe page whose cook just ended for inactivity redraws once,
// so it stops saying "Cooking on your glasses" (refreshGlassesStatus does the
// same for the dashboard card).
function refreshEndedOverview(){
  if(dashboardVisible||!renderedOverviewEnded||$('#modal').open)return;
  const recipe=currentRecipe();
  if(recipe&&overviewCookKey(recipe.id)!==renderedOverviewEnded)render();
}
async function tick(){
  if(tour)return;
  if(!glasses){refreshGlassesStatus();refreshEndedOverview();return;}
  if(duePulses.size)applyDuePulses();
  let becameDue=false;
  document.querySelectorAll('[data-timer]').forEach(el=>{const timer=state.timers.find(t=>t.id===el.dataset.timer);if(!timer)return;const seconds=remainingSeconds(timer);el.querySelector('[data-deadline]').textContent=seconds?clockLabel(seconds):'Check now';if(!seconds&&!el.classList.contains('due'))becameDue=true;
    if(!seconds&&!announcedTimers.has(timer.id)){announcedTimers.add(timer.id);alertFoodDue(timer.id,`[data-timer="${CSS.escape(timer.id)}"]`,()=>{const t=state.timers.find(t=>t.id===timer.id);return !!t&&t.status!=='dismissed'&&!remainingSeconds(t);});toast(`${timer.label}: check now. Choose Done or More time.`);}});
  if(becameDue)render();
  const cook=progressFor(state,currentRecipe()?.id).cook;
  // Ended for inactivity: no clocks, no alerts; redraw once to leave it.
  if(endedForInactivity(cook)){if(renderedCookId===cook.id)render();return;}
  if(cook?.flowVersion===2){
    // A full-screen clip is never swapped by the clock: the due food shows on
    // top of it (red rail strip, chime) and takes the main column once the
    // clip is paused or ends.
    if(refreshGuided(document,cook,cookingNow())&&!$('#modal').open&&!stepVideoExpanded()){
      const focused=document.activeElement,wasInCook=$('#main').contains(focused),wasVideo=!!focused?.closest('[data-step-video-host]');
      const wasParked=parkedWhileWaiting(focused),mainBefore=mainIdentity();
      render();
      if(mainIdentity()!==mainBefore)mainSwappedAt=performance.now();
      // Keep focus on the same surviving control. A clock tick is not a user
      // action: a viewer on the clip keeps the clip (their next pinch pauses
      // it, never confirms food), falling back to the neutral ··· button. If
      // the clock replaced another control (for example a due handoff took
      // the main column), the new main action is next; Undo reverses it.
      // Focus parked while waiting (Details, or the Up next preview clip):
      // a due handoff's main action is next ('Peas in' at 0:45). From a food
      // row, only when the handoff continues that same food.
      if(wasParked&&$(MAIN_TARGET))focusCookingAction();
      else if(wasInCook&&wasVideo&&!$('#main [data-step-video-host]')?.contains(document.activeElement))
        ($('#main [data-step-video-host] .step-video-surface')||$('#main [data-action="hud-more"]'))?.focus({preventScroll:true});
      else if(wasInCook&&!wasVideo&&!focused.isConnected&&document.activeElement===document.body)focusCookingAction();
    }
    for(const step of runningCookSteps(cook)){
      const key=`${cook.id}:${step.index}`;
      if(step.plannedSeconds!==null&&timingFor(step,cookingNow()).remainingSeconds===0&&!announcedTimers.has(key)){
        announcedTimers.add(key);
        // A due handoff source (Broccoli in → Add the snap peas) alerts here too.
        const cookId=cook.id,index=step.index;
        // Focus parked while waiting moves to the food's button now due.
        if(step.background&&!$('#modal').open&&parkedWhileWaiting(document.activeElement)&&$(MAIN_TARGET))focusCookingAction();
        alertFoodDue(key,stepPulseSelector(index),()=>{const now=progressFor(state,currentRecipe()?.id).cook;const same=now?.id===cookId&&now.steps[index];return !!same&&same.startedAt!==null&&same.completedAt===null&&timingFor(same,cookingNow()).remainingSeconds===0;});
      }
    }
  }else if(cook&&refreshGuided($('#main'),cook,cookingNow())){
    const key=`${cook.id}:${activeCookIndex(cook)}`;
    const index=activeCookIndex(cook),cookId=cook.id;
    const wasParked=!$('#modal').open&&parkedWhileWaiting(document.activeElement),mainBefore=mainIdentity();
    render();
    if(mainIdentity()!==mainBefore)mainSwappedAt=performance.now();
    // The timer is due: focus parked while it ran moves to its finish button
    // (never out of a full-screen clip the cook is watching). A parked
    // preview playing full screen at due keeps focus until it is paused or
    // ends, then the move happens (as flow v2 does).
    if(wasParked&&$(MAIN_TARGET)){if(stepVideoExpanded())dueFocusPending=key;else focusCookingAction();}
    if(!announcedTimers.has(key)){announcedTimers.add(key);alertFoodDue(key,stepPulseSelector(index),()=>{const now=progressFor(state,currentRecipe()?.id).cook;const same=now?.id===cookId&&activeCookIndex(now)===index&&now.steps[index];return !!same&&same.startedAt!==null&&same.completedAt===null&&same.plannedSeconds!==null&&timingFor(same,cookingNow()).remainingSeconds===0;});toast('Timer reached. Check your food, then confirm when done.');}
  }else if(cook&&dueFocusPending){
    if(dueFocusPending!==`${cook.id}:${activeCookIndex(cook)}`)dueFocusPending=null;
    else if(!$('#modal').open&&!stepVideoExpanded()&&$(MAIN_TARGET)&&onDueParkingSpot(document.activeElement)){dueFocusPending=null;focusCookingAction();}
  }
}
function showIngredients(){
  const r=currentRecipe(),p=progressFor(state,r.id);
  // During a cook the list follows the cook's servings; elsewhere the phone's choice.
  const servings=p.cook?cookServings(p.cook):demo?null:servingsFor(r);
  const heading=servings?.scaled?`<p class="form-help">For ${servingsLabel(servings.servings)}.</p>`:'';
  openModal('Ingredients',heading+ingredientsHTML(r,p,servings));
}
function showReview(){const r=currentRecipe(),p=progressFor(state,r.id);openModal('Recipe steps',`<p class="form-help">Preview the steps before cooking on your glasses.</p><div>${orderedCookSteps({flowVersion:r.flowVersion,steps:r.steps.map((step,index)=>({...step,index}))}).map((step,order)=>{const i=step.index;return `<button class="recipe-card" data-action="jump" data-index="${i}"><strong>${p.completed.includes(i)?'✓ ':''}${order+1}. ${esc(step.text)}</strong><span>${step.phase==='prep'?'Preparation':'Cooking'}${step.timerSeconds?` · ${clockLabel(step.timerSeconds)} suggested timer`:''}</span></button>`;}).join('')}</div>`);}
function showHelp(){const r=currentRecipe();openModal('A little help',`<div class="help-options"><button class="button outline" data-action="quick-help" data-question="What ingredients do I need?">Ingredients</button><button class="button outline" data-action="quick-help" data-question="What is the next step?">What’s next?</button><button class="button outline" data-action="quick-help" data-question="Explain this step">Explain this step</button></div><form id="help-form" class="form-stack"><label>Your question<input id="help-question" name="question" required maxlength="1000" placeholder="How much of an ingredient?" autocomplete="off"></label><button class="button primary" type="submit">Ask about this recipe</button></form><div id="help-answer" class="answer" aria-live="polite"></div><p class="form-help" style="margin-top:18px">${config.aiConfigured?'AI answers use this recipe and your current step.':'Recipe lookup is available. AI explanations are not connected in this kitchen yet.'}</p>`);$('#help-form').addEventListener('submit',event=>{event.preventDefault();askHelp($('#help-question').value);});}
async function askHelp(question){const r=currentRecipe(),p=progressFor(state,r.id);const answer=$('#help-answer');if(!answer)return;answer.textContent='Checking the recipe…';try{const result=await api('/api/help',{method:'POST',body:JSON.stringify({recipeId:r.id,stepIndex:p.stepIndex,question})});if(answer.isConnected)answer.innerHTML=`<p class="answer">${esc(result.answer)}</p><div class="answer-source">${result.source==='ai'?'AI · using your recipe':'From your recipe'}</div>`;}catch(error){if(answer.isConnected)answer.textContent=error.message;}}
function showAdd(mode='url'){
  openModal('Bring your recipe',`<div class="dialog-tabs"><button class="button" data-action="import-tab" data-mode="url" aria-pressed="${mode==='url'}">Recipe link</button><button class="button" data-action="import-tab" data-mode="text" aria-pressed="${mode==='text'}">Paste a recipe</button></div><form id="import-form" class="form-stack">${mode==='url'?`<label>Recipe URL<input id="import-url" name="url" type="url" required placeholder="https://…" autocomplete="url"></label><p class="form-help">Import ingredients and instructions from supported recipe websites. You can review and correct them before cooking.</p>`:`<label>Recipe name<input id="import-title" name="title" required maxlength="200" placeholder="Your favourite dinner"></label><label>Ingredients and steps<textarea id="import-text" name="text" required rows="10" placeholder="Ingredients:\n200 g pasta\n2 tbsp olive oil\n\nSteps:\nBring water to the boil.\nCook pasta according to its packet.\nDrain and toss with olive oil."></textarea></label><p class="form-help">Use the headings Ingredients: and Steps:. Put one ingredient or step on each line.</p>`}<div class="form-error" id="import-error" role="alert"></div><button class="button primary" type="submit">Import recipe</button></form>`);
  $('#import-form').addEventListener('submit',async event=>{event.preventDefault();const form=event.currentTarget,submit=form.querySelector('[type=submit]');submit.disabled=true;submit.textContent='Importing…';$('#import-error').textContent='';try{const payload=mode==='url'?{url:$('#import-url').value}:{title:$('#import-title').value,text:$('#import-text').value};const recipe=await api(mode==='url'?'/api/import':'/api/import-text',{method:'POST',body:JSON.stringify(payload)});await loadKitchen();$('#modal').close();await selectRecipe(recipe.id);showReview();toast('Recipe imported. Review the steps before cooking.');}catch(error){$('#import-error').textContent=error.message;}finally{if(submit.isConnected){submit.disabled=false;submit.textContent='Import recipe';}}});
}
function showEdit(){
  const r=currentRecipe();openModal('Edit recipe',`<form id="edit-form" class="form-stack"><label>Recipe name<input id="edit-title" value="${esc(r.title)}" required maxlength="200"></label><label>Ingredients · one per line<textarea id="edit-ingredients" rows="5" required>${esc(r.ingredients.join('\n'))}</textarea></label><div><label>Cooking steps</label>${r.steps.map((step,i)=>`<label class="small" style="margin-top:16px">Step ${i+1}<textarea data-edit-step="${i}" rows="2" required>${esc(step.text)}</textarea><input data-edit-time="${i}" type="number" min="0" max="1440" step="0.1" value="${step.timerSeconds?step.timerSeconds/60:0}" aria-label="Step ${i+1} timer in minutes"><span class="form-help">Timer in minutes · 0 for none</span></label>`).join('')}</div><div id="edit-error" class="form-error" role="alert"></div><button class="button primary" type="submit">Save changes</button></form>`);
  $('#edit-form').addEventListener('submit',async event=>{event.preventDefault();const submit=event.currentTarget.querySelector('[type=submit]');submit.disabled=true;const edited=clone(r);edited.title=$('#edit-title').value;edited.ingredients=$('#edit-ingredients').value.split('\n').map(v=>v.trim()).filter(Boolean);edited.steps=edited.steps.map((step,i)=>({...step,text:document.querySelector(`[data-edit-step="${i}"]`).value,timerSeconds:Math.round(Number(document.querySelector(`[data-edit-time="${i}"]`).value)*60)||null}));try{await api(`/api/recipes/${encodeURIComponent(r.id)}`,{method:'PUT',body:JSON.stringify(edited)});await loadKitchen();$('#modal').close();render();toast('Recipe updated. Existing running timers keep their end times.');}catch(error){$('#edit-error').textContent=error.message;submit.disabled=false;}});
}
async function showMealie(){
  if(!config.mealieConfigured){openModal('Your Mealie library','<p class="answer">This kitchen is not connected to Mealie yet.</p><p class="form-help">Once the kitchen owner connects their Mealie server, you can bring recipes here without copying them by hand. Recipe links and pasted recipes work now.</p><button class="button primary" data-action="add">Add a recipe instead</button>');return;}
  openModal('Your Mealie library','<p class="form-help">Loading your recipes…</p>');try{const result=await api('/api/mealie/recipes');$('#modal-content').innerHTML=result.recipes.length?result.recipes.map(r=>`<button class="recipe-card" data-action="mealie-import" data-slug="${esc(r.slug)}"><strong>${esc(r.name)}</strong><span>Bring into Mise</span></button>`).join(''):'<p class="empty">No recipes were found in this Mealie library.</p>';}catch(error){$('#modal-content').innerHTML=`<p class="form-error">${esc(error.message)}</p>`;}
}
// then: an action that needs the kitchen key itself (pairing glasses), even
// when an open kitchen lets cooking load without it. The key is checked on a
// key-only route before it is kept.
function showLogin(message='',{then=null}={}){
  // With pairing available the glasses get their own pass from a short code,
  // so the key is never something to type on the glasses first.
  const help=then?'Enter the kitchen key to pair glasses.'
    :config.pairingAvailable?(glasses?'Only if you cannot pair from your phone. Your key is visible while entering it.':'Enter your kitchen key. Then use Pair glasses to connect your glasses with a short code.')
    :`Use the same key on your phone and glasses to share cooking progress.${glasses?' Your key is visible while entering it.':''}`;
  openModal('Open your kitchen',`<form id="login-form" class="form-stack"><label>Kitchen access key<input id="access-key" name="mise-kitchen-key" type="${glasses?'text':'password'}" required autocomplete="off" data-lpignore="true" data-1p-ignore autocapitalize="none" autocorrect="off" spellcheck="false"></label>${glasses?'':'<button type="button" class="button quiet key-show" data-key-show aria-pressed="false">Show key</button>'}<p class="form-help">${help}</p><div class="form-error" role="alert">${esc(message)}</div><button class="button primary" type="submit">Connect</button></form>`,{back:false});
  $('#login-form').addEventListener('submit',async event=>{event.preventDefault();const previous=token,previousKind=credentialKind;token=$('#access-key').value.trim();credentialKind='';try{
      if(then){await api('/api/devices');if(!initialized)await loadKitchen();}
      else{leaveGlassesPairing();if(demo)await loadPractice();else await loadKitchen();}
      rememberToken(token);credentialKind='key';$('#modal').close();if(then)then();else focusFirstCookingAction();}
    catch(error){token=then?previous:'';credentialKind=then?previousKind:'';
      // A refused key on the glasses keeps the pairing code running behind the dialog.
      if(!then&&pairingOnGlasses()&&!glassesPairing.active){initialized=false;startGlassesPairing();}
      showLogin(error.status===401?'That key did not open the kitchen.':'Could not reach the kitchen. Check the connection and try again.',{then});}});
}
// Show the key being entered, so a pasted or autofilled value can be checked.
document.addEventListener('click',event=>{const toggle=event.target.closest?.('[data-key-show]');const input=$('#access-key');if(!toggle||!input)return;const show=input.type==='password';input.type=show?'text':'password';toggle.setAttribute('aria-pressed',String(show));toggle.textContent=show?'Hide key':'Show key';input.focus();});
// ---- Glasses pairing (glasses side) ----
const glassesPairing=createGlassesPairing({api,root:()=>$('#main'),
  // Each view replaces the focused control: Approve takes focus so one pinch
  // pairs; a code view parks focus on its heading, never on the key fallback.
  onView:view=>{if($('#modal').open)return;(view==='approval'?$('#main [data-action="pairing-approve"]'):$('#pairing-heading'))?.focus({preventScroll:true});},
  onPaired:async deviceToken=>{
  token=deviceToken;credentialKind='device';rememberDeviceToken(deviceToken);
  leaveGlassesPairing();
  if($('#modal').open)$('#modal').close();
  $('#main').innerHTML='<div class="loading">Getting your recipe ready…</div>';
  try{if(demo)await loadPractice();else await loadKitchen();focusFirstCookingAction();}
  catch(error){if(error.status!==401){connection('Could not open the kitchen. Reload to try again.',true);$('#main').innerHTML=`<h1>Kitchen unavailable</h1><p class="empty">${esc(error.message)}</p>`;}}
}});
// Open kitchen (MISE_OPEN_KITCHEN): cooking needs no key and no pairing, so the glasses never show a
// pairing code; with the kitchen open they go straight to cooking.
const pairingOnGlasses=()=>glasses&&!!config.pairingAvailable&&!config.openKitchen;
// Glasses already showing a code when the kitchen is opened notice it on
// their next status check and open the kitchen without a code.
const OPEN_KITCHEN_CHECK_MS=5000;
let openKitchenWatch=null;
function watchForOpenKitchen(){
  clearInterval(openKitchenWatch);
  openKitchenWatch=setInterval(async()=>{
    if(!glassesPairing.active){clearInterval(openKitchenWatch);openKitchenWatch=null;return;}
    try{
      const latest=await api('/api/status');
      if(!latest.openKitchen||!glassesPairing.active)return;
      config={...config,...latest};
      leaveGlassesPairing();
      if($('#modal').open)$('#modal').close();
      $('#main').innerHTML='<div class="loading">Opening your kitchen…</div>';
      if(demo)await loadPractice();else await loadKitchen();
      focusFirstCookingAction();
    }catch{/* keep pairing; the next check tries again */}
  },OPEN_KITCHEN_CHECK_MS);
}
function startGlassesPairing(){
  if(glassesPairing.active)return;
  if(!pairingOnGlasses()){showLogin();return;}
  initialized=false;stateEpoch++;
  document.body.classList.add('pairing-screen');
  for(const name of ['guided-active','parallel-active','checklist-active','video-recipe','demo-mode','glasses-idle'])document.body.classList.remove(name);
  renderStepVideo(null,null,null);warmStepVideo(null);
  connection('');
  glassesPairing.start();
  watchForOpenKitchen();
  $('#pairing-heading')?.focus({preventScroll:true});
}
function leaveGlassesPairing(){clearInterval(openKitchenWatch);openKitchenWatch=null;glassesPairing.stop();document.body.classList.remove('pairing-screen');}
// Glasses with a key configured pair with a code; everything else signs in.
async function askForCredential(message=''){
  if(glasses&&config.pairingAvailable===undefined){try{config={...config,...await api('/api/status')};}catch{/* fall back to the key */}}
  if(pairingOnGlasses())startGlassesPairing();
  else showLogin(message);
}
function credentialRevoked(){
  if(!credentialKind||glassesPairing.active)return;
  clearCredential();
  // Cooking needs no credential in an open kitchen: carry on without it.
  if(config.openKitchen)return;
  recipes=[];recipeCache.clear();state={activeRecipeId:null,recipes:{},timers:[],notes:{},feedback:[],revision:0};
  if($('#modal').open)$('#modal').close();
  askForCredential();
}
// ---- Glasses pairing (phone / laptop side) ----
function showPairGlasses(){
  if(!token||credentialKind!=='key'){showLogin('',{then:showPairGlasses});return;}
  openModal('Pair glasses',pairDialogHTML());
  const form=$('#pair-form'),input=$('#pair-code'),error=$('#pair-error');
  input.addEventListener('input',()=>{const digits=input.value.replace(/\D/g,'').slice(0,PAIR_CODE_DIGITS);if(digits!==input.value)input.value=digits;});
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    const code=input.value.replace(/\D/g,''),submit=form.querySelector('[type=submit]');
    if(code.length!==PAIR_CODE_DIGITS){error.textContent=`Enter the ${PAIR_CODE_DIGITS}-digit code from your glasses.`;input.focus();return;}
    if(submit.disabled)return;
    submit.disabled=true;error.textContent='';
    try{
      const claimed=await api('/api/pair/claim',{method:'POST',body:JSON.stringify({code})});
      if(form.isConnected){$('#modal-content').innerHTML=pairWaitingHTML();followClaim(claimed.claimId);}
    }catch(failure){
      if(!form.isConnected)return;
      if(failure.status===401){token='';credentialKind='';rememberToken('');showLogin('That key did not open the kitchen.',{then:showPairGlasses});return;}
      error.textContent=failure.status===404?'That code did not match. Check the code on your glasses and try again.':failure.message;
      submit.disabled=false;input.select();
    }
  });
  input.focus();
}
// The phone waits for the glasses to approve or decline. The claim ID stays
// in a header and in this closure only. Cancel, or closing the dialog while
// waiting, withdraws the claim at once, so a later Approve on the glasses is
// refused and pairs nothing.
async function followClaim(claimId){
  const waiting=()=>$('#modal').open&&$('#modal-title').textContent==='Pair glasses'&&!!$('#modal-content .pair-waiting');
  let settled=false;
  const settle=()=>{settled=true;$('#modal').removeEventListener('close',withdraw);};
  function withdraw(){
    if(settled)return;settle();
    api('/api/pair/claim-cancel',{method:'POST',headers:{'X-Mise-Claim':claimId},keepalive:true})
      .then(result=>{if(result.state==='paired')toast('Your glasses were already paired.');})
      .catch(()=>{/* the claim then expires unapproved */});
  }
  $('#modal').addEventListener('close',withdraw);
  let failures=0;
  while(waiting()){
    await new Promise(resolve=>setTimeout(resolve,PAIR_POLL_MS));
    if(!waiting())break;
    let result;
    try{result=await api('/api/pair/claim-status',{headers:{'X-Mise-Claim':claimId}});failures=0;}
    catch(failure){
      if(!waiting())break;
      if(failure.status===401||failure.status===403||++failures>=8){withdraw();$('#modal-content').innerHTML=`<p class="form-error">${esc(failure.message)}</p><button class="button primary" data-action="pair-glasses">Try again</button>`;return;}
      continue;
    }
    if(!waiting())break;
    const next={paired:pairedHTML,declined:pairDeclinedHTML,expired:pairExpiredHTML,cancelled:pairExpiredHTML}[result.state];
    if(next){settle();$('#modal-content').innerHTML=next();$('#modal-content .button.primary')?.focus();return;}
  }
  // The dialog was closed or replaced before an answer arrived.
  withdraw();
}
async function showForgetGlasses(){
  if(!token||credentialKind!=='key'){showLogin('',{then:showForgetGlasses});return;}
  openModal('Paired glasses','<p class="form-help" role="status">Loading paired glasses…</p>');
  const stillOpen=()=>$('#modal').open&&$('#modal-title').textContent==='Paired glasses';
  try{const result=await api('/api/devices');if(stillOpen())$('#modal-content').innerHTML=devicesHTML(result.devices);}
  catch(failure){
    if(!stillOpen())return;
    if(failure.status===401){token='';credentialKind='';rememberToken('');showLogin('That key did not open the kitchen.',{then:showForgetGlasses});return;}
    $('#modal-content').innerHTML=`<p class="form-error">${esc(failure.message)}</p>`;
  }
}
async function forgetGlasses(button){
  button.disabled=true;
  try{await api('/api/devices',{method:'DELETE'});if($('#modal').open){$('#modal-content').innerHTML=forgottenHTML();$('#modal-content [data-action="close-dialog"]')?.focus();}}
  catch(failure){button.disabled=false;toast(failure.message);}
}
// ---- Start on glasses (phone / laptop side) ----
// The saved session is the channel: the phone writes a fresh cook for the
// recipe (as the glasses' own Start guided cook does) and makes it active; the
// paired glasses pick it up on their next poll.
function cookInProgress(saved){
  const id=saved.activeRecipeId,cook=id?saved.recipes?.[id]?.cook:null;
  return cookOpen(cook)&&cookStarted(cook)?{id,cook}:null;
}
// This recipe's own unfinished cook with progress (on the glasses or saved):
// starting again replaces it, so Start asks first and says so. A cook that was
// replaced or discarded is set aside: nothing offers it, so Start just starts.
// So is a cook that ended for inactivity (cookStale): its progress stays saved.
function savedProgressOf(id,saved=state){
  const cook=saved.recipes?.[id]?.cook;
  if(!cookOpen(cook)||!cookStarted(cook))return null;
  return {cook,done:cook.steps.filter(step=>Number.isFinite(step.completedAt)).length,total:cook.steps.length};
}
const startButtonLabel=id=>savedProgressOf(id)?'Start again from step 1':endedCookOf(id)?'Start again':'Start on glasses';
// This recipe's started cook that ended for inactivity, with its saved
// progress, or null. Starting again needs no warning: nothing is in progress.
function endedCookOf(id,now=Date.now()){
  const cook=state.recipes?.[id]?.cook;
  if(!cook||!cookStarted(cook)||!cookStale(cook,now))return null;
  return {cook,idleHours:cookIdleHours(cook,now),done:cook.steps.filter(step=>Number.isFinite(step.completedAt)).length,total:cook.steps.length};
}
// Everything the overview says that the clock alone can change: the cook's
// state (glasses, saved, ended), its idle hours and the Start label.
function overviewCookKey(id){const live=liveCookOf(id);return [id,live?.state??'none',live?.idleHours??'',startButtonLabel(id)].join(':');}
// The overview's note about this recipe's cook: on the glasses now, or saved.
function liveCookOf(id){
  const cook=state.recipes?.[id]?.cook;
  const ended=endedCookOf(id);
  if(ended)return {state:'ended',...ended};
  if(!cookOpen(cook))return null;
  if(state.activeRecipeId===id)return {state:'glasses',started:cookStarted(cook)};
  return cookStarted(cook)?{state:'saved'}:null;
}
// Keeps the servings value element across a redraw of the same recipe, so a
// screen reader hears one live value change and focus never lands on a new
// node. Call before replacing #main; call the result after.
function keepServingsOutput(id){
  const kept=[...document.querySelectorAll('#main [data-servings-value]')].find(node=>node.dataset.id===id);
  return ()=>{
    const fresh=kept&&[...document.querySelectorAll('#main [data-servings-value]')].find(node=>node.dataset.id===id);
    if(!fresh||fresh===kept)return;
    const focused=document.activeElement===kept;
    if(kept.textContent!==fresh.textContent)kept.textContent=fresh.textContent;
    for(const name of ['aria-label','aria-live','tabindex','class'])if(kept.getAttribute(name)!==fresh.getAttribute(name))kept.setAttribute(name,fresh.getAttribute(name));
    fresh.replaceWith(kept);if(focused)kept.focus({preventScroll:true});
  };
}
// Keeps the status card's state line, current action, progress and food
// timers current between polls. Text only: a search being typed keeps focus.
function refreshGlassesStatus(){
  const card=$('#main [data-glasses-cook]');if(!card)return;
  const cook=state.recipes?.[state.activeRecipeId]?.cook;
  if(!cook||cook.id!==card.dataset.glassesCook||cook.finishedAt!==null)return;
  const now=Date.now();
  // The cook just ended for inactivity: the card becomes "Ended".
  if(cookStale(cook,now)){render();return;}
  const update=(selector,html)=>{const node=card.querySelector(selector);if(node&&node.innerHTML!==html)node.innerHTML=html;};
  update('[data-glasses-timers]',glassesFoodTimersHTML(cook,now));
  update('[data-glasses-now]',glassesNowHTML(cook,now));
  const label=card.querySelector('[data-glasses-status]');
  if(label?.lastChild&&label.lastChild.textContent!==' '+glassesStatusText(cook))label.lastChild.textContent=' '+glassesStatusText(cook);
}
// "5 of 11 steps done", or "started, no steps done yet".
const progressWords=({done,total})=>done?`${done} of ${total} steps done`:'started, no steps done yet';
// The confirm button names the cooks the dialog described, so a cook that
// changes while it is open is asked about again instead of replaced unseen.
const runningKey=running=>running?`${running.id}:${running.cook.id}`:'';
function confirmStartHTML(recipe,{running,own,servings}){
  const title=shownTitle(recipe.title),forServings=servings?.available?` for ${servingsLabel(servings.chosen)}`:'';
  const ownLine=own?`<p class="answer">This starts ${esc(title)} from step 1${esc(forServings)}. Your progress (${esc(progressWords(own))}) will be replaced.</p>`:'';
  const confirm=label=>`<button class="button primary" data-action="confirm-start-on-glasses" data-id="${esc(recipe.id)}" data-running="${esc(runningKey(running))}" data-own="${esc(own?.cook.id||'')}">${label}</button>`;
  if(running&&running.id!==recipe.id){
    const runningRecipe=recipes.find(item=>item.id===running.id),runningTitle=shownTitle(runningRecipe?.title||'A recipe');
    const now=currentCookAction(running.cook,Date.now())?.label||'';
    const runningDone=running.cook.steps.filter(step=>Number.isFinite(step.completedAt)).length;
    return {title:'Replace the cook in progress?',html:`<p class="answer">Your glasses are cooking ${esc(runningTitle)}${now?` (now: ${esc(now)})`:''}.</p><p class="form-help">Starting ${esc(title)}${esc(forServings)} switches your glasses to it. ${esc(runningTitle)} stops where it is (${esc(progressWords({done:runningDone,total:running.cook.steps.length}))}) and its food timers leave your glasses; starting it again later begins at step 1.</p>${ownLine}<div class="form-stack">${confirm('Replace and start')}<button class="button quiet" data-action="close-dialog">Keep cooking</button></div>`};
  }
  const onGlasses=running?.id===recipe.id;
  return {title:'Start again from step 1?',html:`${ownLine}<p class="form-help">${onGlasses?'Your glasses are cooking it now; they switch to the fresh start.':'This saved cook is not on your glasses.'}</p><div class="form-stack">${confirm('Start again from step 1')}<button class="button quiet" data-action="close-dialog">${onGlasses?'Keep cooking':'Cancel'}</button></div>`};
}
// expected: {running, own} from the confirm button (what the dialog showed).
async function startOnGlasses(id,{confirmed=false,expected=null}={}){
  const recipe=recipes.find(item=>item.id===id);
  if(!recipe){toast('That recipe isn’t available.');return;}
  // One start at a time, from the first tap: the check below and the save.
  if(sendingRecipeId)return;
  if(tickFlight)await tickFlight;
  if(busy){toast('Saving the last change. Try again in a moment.');return;}
  sendingRecipeId=id;render();
  try{
    // Ask about what the glasses are doing now, not what this page last saw.
    try{const latest=await api('/api/session');if(latest.revision>=state.revision)state=withPendingTicks(latest);}
    catch(error){toast(error.offline?`${OFFLINE_MESSAGE} Nothing was sent to your glasses — try again when you’re back online.`:`Nothing was sent to your glasses. ${error.message}`);if(error.offline)connection(OFFLINE_LINE,true);return;}
    const running=cookInProgress(state),own=savedProgressOf(id);
    // Confirmed in a dialog that no longer describes the kitchen (another
    // screen started or changed a cook meanwhile): ask again, with what is true now.
    const changed=confirmed&&!!expected&&(expected.running!==runningKey(running)||expected.own!==(own?.cook.id||''));
    if((running||own)&&(!confirmed||changed)){
      const dialog=confirmStartHTML(recipe,{running,own,servings:displayServings(recipe,progressFor(state,id))});
      sendingRecipeId=null;render();
      openModal(dialog.title,dialog.html);
      if(changed)$('#modal-content').insertAdjacentHTML('afterbegin','<p class="form-error" role="alert">Your kitchen changed while this was open. Nothing was replaced; check again.</p>');
      $('#modal-content [data-action="close-dialog"]')?.focus();
      return;
    }
    let cookId=null;
    const saved=await mutate(next=>{
      // The cook this replaces keeps its record but is no longer in progress.
      setAsidePreviousCook(next,id,Date.now());
      next.activeRecipeId=id;
      const pr=next.recipes[id] ||= {stepIndex:0,completed:[],checkedIngredients:[]};
      // The servings shown on this screen go into the new cook's snapshot; a
      // recipe without a usable serving count starts exactly as before.
      const servings=displayServings(recipe,pr);
      pr.cook=createCook(recipe,Date.now(),servings.available?{servings:servings.chosen,baseServings:servings.base}:{});cookId=pr.cook.id;pr.completed=[];pr.stepIndex=0;
      next.timers=next.timers.filter(timer=>timer.recipeId!==id);
    });
    if($('#modal').open)$('#modal').close();
    if(!saved)return;
    sendingRecipeId=null;
    toast('Starting on your glasses…');
    rememberScroll();
    shopView=false;dashboardVisible=true;recipeOverviewId=null;readRecipeId=null;render();
    window.scrollTo?.(0,0);
    const card=$('#main [data-glasses-cook]');card?.scrollIntoView({block:'nearest'});card?.focus({preventScroll:true});
  }finally{
    if(sendingRecipeId===id){sendingRecipeId=null;render();}
  }
}
// Discard asks first (it cannot be brought back), as Start again does.
function confirmDiscard(id,cookId){
  const recipe=recipes.find(item=>item.id===id),cook=state.recipes?.[id]?.cook;
  if(!recipe||!cook||cook.id!==cookId)return;
  const done=cook.steps.filter(step=>Number.isFinite(step.completedAt)).length;
  openModal('Discard this saved cook?',`<p class="answer">${esc(shownTitle(recipe.title))} (${esc(progressWords({done,total:cook.steps.length}))}) leaves your dashboard. It can’t be brought back; the recipe stays and can be started again from step 1.</p><div class="form-stack"><button class="button primary" data-action="confirm-discard-cook" data-id="${esc(id)}" data-cook-id="${esc(cookId)}">Discard</button><button class="button quiet" data-action="close-dialog">Cancel</button></div>`);
  $('#modal-content [data-action="close-dialog"]')?.focus();
}
// Discard: the saved cook stays in the kitchen record but is no longer in
// progress or offered on the dashboard. One save; nothing on the glasses.
async function discardSavedCook(id,cookId){
  const saved=await mutate(next=>{const cook=next.recipes[id]?.cook;if(!cook||cook.id!==cookId||cook.finishedAt!==null)throw new Error('That saved cook has already changed.');cook.abandonedAt=Math.max(Date.now(),cook.startedAt);});
  if($('#modal').open)$('#modal').close();
  if(!saved)return;
  toast('Saved cook discarded.');
  $('#main h1')?.focus({preventScroll:true});
}
// An open kitchen lets the glasses cook without any pass, so they never show
// a code: offering "Pair glasses" there would lead to a dead end.
const pairingOffered=()=>!glasses&&!!config.pairingAvailable&&!config.openKitchen;
function showPairingControls(){for(const el of document.querySelectorAll('[data-pairing-control]'))el.hidden=!pairingOffered();}
$('#add-recipe').addEventListener('click',()=>showAdd());
$('#mealie')?.addEventListener('click',showMealie);
$('#choose-recipe')?.addEventListener('click',async()=>{
  // Glasses start with only their own recipe; the full list is read on demand.
  if(lazyRecipes){try{await loadGlassesLibrary();}catch(error){toast(error.message);return;}}
  openModal('Your recipes',recipeCards());
});
document.addEventListener('error',event=>{
  const image=event.target;
  if(!(image instanceof HTMLImageElement)||!image.matches('.dashboard-card-image img, .dashboard-resume-image img'))return;
  image.hidden=true;image.parentElement.dataset.imageError='true';
},true);
document.addEventListener('input',event=>{
  if(event.target.id!=='dashboard-search')return;
  lastSearchKeyAt=performance.now();
  dashboardQuery=event.target.value;
  const results=$('#dashboard-results');
  if(results)results.innerHTML=dashboardResults(recipes,state,{query:dashboardQuery,filter:dashboardFilter});
});
document.addEventListener('dblclick',event=>{
  const button=event.target.closest('[data-action="guided-food-done"]');
  if(button&&!button.disabled)completeFoodCheckpoint(button);
});
document.addEventListener('click',async event=>{
  const el=event.target.closest('[data-action]');if(!el||el.disabled)return;
  // Links that stand in for in-app navigation (so they can open in a new tab).
  if(el.tagName==='A'&&!glasses&&['select-recipe','dashboard-home'].includes(el.dataset.action)&&!(event.metaKey||event.ctrlKey||event.shiftKey||event.button===1))event.preventDefault();
  else if(el.tagName==='A'&&!glasses&&['select-recipe','dashboard-home'].includes(el.dataset.action))return;
  const action=el.dataset.action,recipe=currentRecipe(),p=recipe?progressFor(state,recipe.id):null,index=p?.stepIndex;
  if(action==='pair-glasses'){showPairGlasses();return;}
  if(action==='forget-glasses'){showForgetGlasses();return;}
  if(action==='confirm-forget-glasses'){await forgetGlasses(el);return;}
  if(action==='close-dialog'){$('#modal').close();return;}
  if(action==='pairing-use-key'){showLogin();return;}
  if(action==='pairing-approve'){await glassesPairing.approve();return;}
  if(action==='pairing-decline'){await glassesPairing.decline();return;}
  if(action==='pair-choose-recipe'){
    $('#modal').close();shopView=false;dashboardVisible=true;recipeOverviewId=null;readRecipeId=null;render();
    const heading=$('#dashboard-library-title');heading?.scrollIntoView({block:'start'});
    if(heading){heading.tabIndex=-1;heading.focus({preventScroll:true});}
    return;
  }
  if(action==='start-on-glasses'){if(!glasses&&!demo)await startOnGlasses(el.dataset.id);return;}
  if(action==='servings-down'||action==='servings-up'){
    // At 1 or 12 the button stays focusable (aria-disabled), so repeated
    // presses stay on it and change nothing.
    const target=recipes.find(item=>item.id===el.dataset.id);if(!target||glasses||demo||el.getAttribute('aria-disabled')==='true')return;
    const progress=progressFor(state,target.id),servings=displayServings(target,progress);if(!servings.available)return;
    servingsChoices.set(target.id,clampServings(servings.chosen+(action==='servings-up'?1:-1)));rememberServings();
    if(progress.cook&&progress.cook.finishedAt===null)touchServings(progress.cook.id);
    render();
    // Keep focus on the pressed button (redrawn with the same action and id).
    if(document.activeElement===document.body)$(`#main .servings-stepper [data-action="${action}"]`)?.focus({preventScroll:true});
    return;
  }
  if(action==='shop-prep'){if(glasses||demo)return;rememberScroll();shopView=true;dashboardVisible=false;browsedRecipeId=el.dataset.id||browsedRecipeId;render();window.scrollTo?.(0,0);$('#shop-prep-title')?.focus({preventScroll:true});return;}
  if(action==='shop-close'){
    // "← Recipe" is Back when Shop & prep was opened from that recipe, so the
    // recipe page returns where it was scrolled; a Shop & prep link opened
    // directly replaces itself with the recipe page.
    const overview=viewKeyFor('overview',browsedRecipeId||recipe?.id);
    if(history.state?.from===overview){history.back();return;}
    shopView=false;historyReady=false;render();historyReady=true;window.scrollTo?.(0,0);$('#main [data-action="shop-prep"]')?.focus({preventScroll:true});return;
  }
  if(action==='prep-item'){
    const id=el.dataset.id,key=el.dataset.index;
    if(glasses||demo||!PREP_KEY.test(key||'')||!recipes.some(item=>item.id===id))return;
    // Planning only: kept beside the ingredient ticks, never in the cook.
    queueTick('prep',id,key,el.closest('.shop-item')?.querySelector('.shop-text')?.textContent);
    return;
  }
  if(action==='discard-cook'){if(!glasses&&!demo)confirmDiscard(el.dataset.id,el.dataset.cookId);return;}
  if(action==='confirm-discard-cook'){if(!glasses&&!demo){el.disabled=true;await discardSavedCook(el.dataset.id,el.dataset.cookId);}return;}
  if(action==='sign-in'){showLogin();return;}
  if(action==='confirm-start-on-glasses'){if(!glasses&&!demo){el.disabled=true;el.setAttribute('aria-busy','true');el.textContent='Sending to your glasses…';await startOnGlasses(el.dataset.id,{confirmed:true,expected:{running:el.dataset.running||'',own:el.dataset.own||''}});}return;}
  if(action==='watch-demo'){location.assign('/glasses?preview=1&demo=1&tour=1&speed=1&recipe='+encodeURIComponent(SHOWCASE_RECIPE_ID));return;}
  if(action==='preview-glasses'){
    const chosen=recipes.find(r=>r.id===el.dataset.id)||(!dashboardVisible&&currentRecipe())||recipes.find(r=>r.id===state.activeRecipeId)||recipes.find(r=>r.id===SHOWCASE_RECIPE_ID)||recipes.find(r=>r.flowVersion===2)||recipes[0];
    if(!chosen){toast('Choose a recipe to preview.');return;}
    const url=new URL('/glasses',location.origin);
    url.search=new URLSearchParams({preview:'1',demo:'1',speed:'1',recipe:chosen.id}).toString();
    location.assign(url.pathname+url.search);return;
  }
  if(action==='connect-glasses'){await showGlassesConnection(el.dataset.id);return;}
  if(action==='copy-glasses-link'||action==='copy-glasses-url'){
    const value=action==='copy-glasses-link'?glassesConnection?.installUrl:glassesConnection?.launchUrl;
    if(!value)return;
    try{await navigator.clipboard.writeText(value);toast('Copied.');}
    catch{openModal('Copy setup link',`<label>Setup link<input id="setup-copy-value" readonly value="${esc(value)}"></label><p class="form-help">Select and copy this link.</p>`);$('#setup-copy-value').select();}
    return;
  }
  if(['add','import-tab','mealie','mealie-import','edit-recipe'].includes(action))return;
  if(!glasses&&['guided-begin','guided-again','guided-start','guided-finish','guided-confirm-check','guided-undo','guided-undo-inline','guided-food-done','guided-food-confirm','done','undo-step','previous','next','restart','confirm-restart','start-timer','extend-timer','stop-timer','timer-done','resume-cook','read-recipe'].includes(action)){
    await showGlassesConnection(recipe?.id);return;
  }
  if(action==='review-practice-feedback'){
    openModal('Practice feedback','<p class="form-help" role="status">Loading feedback…</p>');
    try{
      const saved=await api('/api/session');
      if($('#modal').open&&$('#modal-title').textContent==='Practice feedback')$('#modal-content').innerHTML=practiceFeedbackReviewHTML(saved.feedback);
    }catch(error){if($('#modal').open&&$('#modal-title').textContent==='Practice feedback')$('#modal-content').innerHTML=`<p class="form-error">${esc(error.message)}</p>`;}
    return;
  }
  if(action==='dashboard-home'){
    event.preventDefault();
    // "← All recipes" is Back when the recipe was opened from the dashboard.
    if(!glasses&&el.classList.contains('overview-back')&&history.state?.from==='dashboard'&&!shopView){history.back();return;}
    const wasDashboard=dashboardVisible;rememberScroll();
    shopView=false;dashboardVisible=true;recipeOverviewId=null;readRecipeId=null;render();if(!wasDashboard)window.scrollTo?.(0,0);$('#main h1')?.focus({preventScroll:true});return;
  }
  if(action==='dashboard-filter'){
    dashboardFilter=['all','started'].includes(el.dataset.filter)?el.dataset.filter:'all';render();return;
  }
  if(action==='dashboard-clear'){
    dashboardQuery='';dashboardFilter='all';render();$('#dashboard-search')?.focus({preventScroll:true});return;
  }
  if(action==='dashboard-resume'){
    await showGlassesConnection(el.dataset.id);return;
  }
  if(action==='kitchen-tools'){
    openModal('Your kitchen',`<div class="form-stack"><button class="button quiet" data-action="shortcuts">Shortcuts</button><button class="button quiet" data-action="mealie">Mealie library</button>${pairingOffered()?'<button class="button quiet" data-action="pair-glasses">Pair glasses</button>':''}${config.pairingAvailable&&!config.openKitchen&&!glasses?'<button class="button quiet" data-action="forget-glasses">Forget paired glasses</button>':''}</div>`);return;
  }
  if(action==='mealie'){showMealie();return;}
  if(action==='shortcuts'){openModal('A few simple shortcuts',shortcutsHTML());return;}
  if(action==='recipe-overview'){dashboardVisible=false;recipeOverviewId=recipe.id;readRecipeId=null;render();$('#main h1')?.focus({preventScroll:true});return;}
  if(action==='read-recipe'){readRecipeId=recipe.id;recipeOverviewId=null;render();return;}
  if(action==='resume-cook'){recipeOverviewId=null;readRecipeId=null;render();focusCookingAction();return;}
  if(action==='guided-undo'||action==='guided-undo-inline'){
    // Undo only what the button showed: a later action on any screen
    // changes the latest action and makes this press a refused no-op.
    const target=lastUndoableAction(p?.cook);
    if(!target||p.cook.id!==el.dataset.cookId||target.kind!==el.dataset.kind||target.index!==Number(el.dataset.index)||target.at!==Number(el.dataset.at)){
      toast('Your cook has changed. That action can no longer be undone.');return;
    }
    const step=p.cook.steps[target.index],source=target.kind==='handoff'?p.cook.steps[target.fromIndex]:null,what=undoDescription(p.cook,target);
    if(await mutate(s=>{
      const pr=s.recipes[recipe.id];
      const restored=undoCookAction(pr.cook,target,cookingNow());
      if(restored===pr.cook)throw new Error('That action can no longer be undone.');
      pr.cook=restored;
      pr.completed=restored.steps.filter(step=>step.completedAt!==null).map(step=>step.index);
      pr.stepIndex=Math.max(0,activeCookIndex(restored));
    })){
      // A start undone clears its clock, so a restart must announce again.
      // A handoff source resumes its original clock and keeps its record.
      if(target.kind!=='completion')announcedTimers.delete(`${p.cook.id}:${target.index}`);
      $('#modal').close();focusCookingAction();
      toast(target.kind==='completion'?`${step.label} reopened.${step.plannedSeconds!==null?' Original timer restored.':''}`
        :target.kind==='handoff'?`${what} undone. ${source.runningLabel||source.label} reopened; its timer continues from the original start.`
        :`${step.startLabel||step.label} undone. ${step.plannedSeconds!==null?'Its timer is cleared.':'Not started yet.'}`);
    }
    return;
  }
  // The clock just changed what the main button records: a pinch this soon
  // was aimed at the button it replaced.
  if(glasses&&['guided-food-confirm','guided-handoff','guided-finish','guided-start'].includes(action)&&!$('#modal').contains(el)&&el.matches('#main .guided-actions .primary')&&performance.now()-mainSwappedAt<FINISH_SETTLE_MS){
    toast(`Now: ${el.textContent.replace(/[✓▶]/g,'').trim()}. Pinch again when it’s ready.`);return;
  }
  // A rail food row is display only on the glasses (one food rule): its
  // clicks confirm nothing. A laptop double-click confirms it (the dblclick
  // listener above).
  if(action==='guided-food-done')return;
  // The main button for a food: due timed food, or the untimed food waited on.
  if(action==='guided-food-confirm'){
    if(tour)return;
    if($('#modal').contains(el))$('#modal').close();
    await completeFoodCheckpoint(el);
    return;
  }
  if(action==='guided-handoff'){
    if(p.cook?.id!==el.dataset.cookId)return;
    if(await mutate(s=>{
      const pr=s.recipes[recipe.id];
      pr.cook=confirmedHandoff(pr.cook,Number(el.dataset.fromIndex),Number(el.dataset.index),cookingNow());
      pr.completed=pr.cook.steps.filter(step=>step.completedAt!==null).map(step=>step.index);
      pr.stepIndex=Math.max(0,activeCookIndex(pr.cook));
    }))focusCookingAction();
    return;
  }
  if(action==='get-ready-start'){getReady.dismiss();render();focusCookingAction();return;}
  if(action==='demo-advance'){demoOffset+=30000;$('#modal').close();tick();return;}
  if(action==='guided-begin'||action==='guided-again'){
    // Phone-led glasses never start a cook themselves; the phone does.
    if(phoneLed)return;
    dashboardVisible=false;recipeOverviewId=null;readRecipeId=null;
    if(await mutate(s=>{setAsidePreviousCook(s,recipe.id,cookingNow());s.activeRecipeId=recipe.id;const pr=s.recipes[recipe.id] ||= {stepIndex:0,completed:[],checkedIngredients:[]};pr.cook=createCook(recipe,cookingNow());pr.completed=[];pr.stepIndex=0;s.timers=s.timers.filter(t=>t.recipeId!==recipe.id);}))focusCookingAction();
    return;
  }
  if(action==='guided-start'||action==='guided-finish'||action==='guided-confirm-check'){
    // Start on a timed step puts focus on its finish button, so a nervous
    // second pinch right after Start is ignored for a moment. Later, one pinch confirms, due or
    // not, as before.
    if(action==='guided-finish'&&p?.cook){
      const i=el.dataset.index===undefined?activeCookIndex(p.cook):Number(el.dataset.index),target=p.cook.steps?.[i];
      if(target&&target.plannedSeconds!==null&&target.startedAt!==null&&target.completedAt===null&&(cookingNow()-target.startedAt)/(demo?demoSpeed:1)<FINISH_SETTLE_MS){toast('Just started. Confirm it when it’s ready.');return;}
    }
    if(await mutate(s=>{
      const pr=s.recipes[recipe.id],i=el.dataset.index===undefined?activeCookIndex(pr.cook):Number(el.dataset.index),now=cookingNow();
      const target=pr.cook.steps[i];
      if(action==='guided-confirm-check'&&(!target?.background||target.startedAt===null))throw new Error('Start this cooking task before checking it.');
      if(pr.cook.flowVersion===2&&action==='guided-finish'&&target?.background)throw new Error('Use the cooking checkpoint to confirm this task.');
      // An untimed step finishes with one pinch (both flows): its start and
      // finish are saved together.
      if(action==='guided-finish'&&target.startedAt===null&&target.plannedSeconds===null)pr.cook=startCookStep(pr.cook,i,now);
      pr.cook=action==='guided-start'?startCookStep(pr.cook,i,now):action==='guided-confirm-check'&&Number.isInteger(target.handoffTo)?confirmedHandoff(pr.cook,i,target.handoffTo,now):finishCookStep(pr.cook,i,now);
      pr.completed=pr.cook.steps.filter(step=>step.completedAt!==null).map(step=>step.index);pr.stepIndex=Math.max(0,activeCookIndex(pr.cook));
    })){
      if(action==='guided-confirm-check'||$('#modal').contains(el))$('#modal').close();
      focusCookingAction();
    }
    return;
  }
  if(action==='guided-details'){
    const target=p.cook?.steps[shownCookIndex(p.cook)];if(!target)return;
    // Title Details with the row the cook is looking at, e.g. "Broccoli + peas in pot".
    const shown=document.querySelector('#main [data-checklist-state="current"] .guided-label')?.textContent||target.label;
    // A cook started at other servings shows scaled amounts; the instruction
    // text keeps the recipe's own numbers, and says whose they are.
    const servings=cookServings(p.cook);
    const numbersNote=servings?.scaled&&(textHasNumbers(target.text)||textHasNumbers(target.checkpoint))?`<p class="form-help details-servings-note">Numbers in this text are for ${servingsLabel(servings.base)}.</p>`:'';
    // A parked confirmation ('Water is boiling ✓' while the water heats, or a
    // timed step's finish before its timer ends) is offered here as well, so
    // a cook who only pinches can still reach it. Focus starts on Close, so
    // confirming stays deliberate; one line says how.
    const parked=$('#main .guided-actions .primary[data-food-wait]');
    const confirm=parked?parked.outerHTML.replace(' data-food-wait','').replace('checklist-action','checklist-action details-confirm'):'';
    openModal(shown,`<p class="answer">${esc(target.text)}</p>${target.ingredients?.length?`<p class="form-help details-amounts">${amountLineHTML(target,servings)}</p>`:''}${target.checkpoint?`<p class="checkpoint-condition">${esc(target.checkpoint)}</p>`:''}${numbersNote}${confirm?`${glasses?'<p class="form-help details-confirm-hint">Ready? Swipe down, then pinch.</p>':''}<div class="details-confirm-row">${confirm}</div>`:''}${detailsCredit(target)}`);
    if(glasses&&confirm)$('#close-modal').focus({preventScroll:true});
    return;
  }
  if(action==='guided-check'){
    const target=p.cook?.steps[Number(el.dataset.index)];
    if(!target?.background||target.startedAt===null||target.completedAt!==null)return;
    openFoodCheck(p.cook,target);return;
  }
  if(action==='guided-checks'){
    const tasks=p.cook?.flowVersion===2?runningCookSteps(p.cook).filter(step=>step.background):[];
    openModal('Food checks',`<div class="form-stack">${tasks.map(step=>`<button class="button quiet" data-action="guided-check" data-index="${step.index}">${esc(step.runningLabel||step.label)}</button>`).join('')||'<p>No food cooking yet.</p>'}</div>`);return;
  }
  if(action==='guided-keep-cooking'){
    // A due food goes back to the rail for a minute: the main button returns
    // to the cook's work. Never hand focus to the food confirmation just declined.
    if(glasses&&p?.cook){deferFood(p.cook,Number(el.dataset.index));render();}
    $('#modal').close();focusCookingAction({avoidFood:Number(el.dataset.index)});return;
  }
  if(action==='guided-plan'&&p.cook?.flowVersion===2){
    const ready=new Set(readyCookSteps(p.cook).map(step=>step.index));
    openModal('Your cooking plan',`<p class="form-help">Work on the ready task while cooking checks stay on the side. Each checkpoint unlocks only the steps that depend on it.</p>${orderedCookSteps(p.cook).map(step=>{
      const status=step.completedAt!==null?'Complete':step.startedAt!==null?(step.background?'Still cooking':'In progress'):ready.has(step.index)?'Ready':'Waiting';
      const needs=(step.dependsOn||[]).filter(i=>p.cook.steps[i].completedAt===null).map(i=>p.cook.steps[i].label);
      return `<div class="parallel-plan-row"><span>${step.index+1}</span><div><strong>${esc(step.label)}</strong><p>${esc(step.checkpoint||step.text)}</p>${needs.length?`<p>After: ${needs.map(esc).join(' · ')}</p>`:''}</div><span>${status}</span></div>`;
    }).join('')}`);return;
  }
  if(action==='guided-plan'){
    openModal('Your cooking plan',`<p class="form-help">Each step starts with your confirmation. Steps without a recipe duration stay at your pace.</p>${p.cook.steps.map(step=>`<div class="plan-row"><span>${step.index+1}</span><div><strong>${esc(step.label)}</strong><p>${esc(step.text)}</p></div><span>${step.plannedSeconds?clockLabel(step.plannedSeconds):'Your pace'}</span></div>`).join('')}<p class="form-help">This session keeps the recipe instructions and timings you started with.</p>`);return;
  }
  if(action==='hud-more'){
    const step=p.cook?.steps[shownCookIndex(p.cook)]||recipe.steps[index],source=safeSource(step?.video?.sourceUrl);
    openModal('Cooking tools',`<div class="form-stack"><button class="button quiet" data-action="shortcuts">Shortcuts</button><button class="button quiet" data-action="ingredients">Ingredients</button>${p.cook?'<button class="button quiet" data-action="guided-details">Step details</button>':''}${p.cook?.flowVersion===2?'<button class="button quiet" data-action="guided-checks">Food checks</button>':''}${demo&&!tour?'<button class="button quiet" data-action="demo-advance">Jump +30 sec</button>':''}${!demo?'<button class="button quiet" data-action="help">Recipe help</button>':''}<button class="button quiet" data-action="${p.cook?'guided-plan':'review'}">${p.cook?'Full plan':'Preview all steps'}</button>${demo?`${tour?'':'<button class="button quiet" data-action="practice-feedback">Leave feedback</button>'}<a class="button quiet" href="/?recipe=${encodeURIComponent(recipe.id)}">Open real kitchen</a>`:'<button class="button quiet" data-action="feedback" data-kind="guided">Leave feedback</button>'}</div>${source?`<p class="form-help" style="margin-top:24px">${esc(step.video.credit)}<br><a href="${esc(source)}" target="_blank" rel="noopener noreferrer">Original step demonstration ↗</a></p>`:''}`);return;
  }
  if(action==='add'){showAdd();return;}
  if(action==='import-tab'){showAdd(el.dataset.mode);return;}
  if(action==='select-recipe'){
    if(!glasses){recipeOverviewId=el.dataset.id;readRecipeId=null;shopView=false;}
    if(await selectRecipe(el.dataset.id)){$('#modal').close();
      // A recipe opens at its top with focus on its title, wherever the card was.
      if(!glasses){window.scrollTo?.(0,0);$('#main h1')?.focus({preventScroll:true});}}
    return;
  }
  if(action==='previous'||action==='next'||action==='jump'){
    const target=action==='jump'?Number(el.dataset.index):index+(action==='next'?1:-1);
    if(action==='jump'&&!glasses){previewSteps.set(recipe.id,Math.max(0,Math.min(target,recipe.steps.length-1)));render();$('#modal').close();return;}
    if(await mutate(s=>{s.activeRecipeId=recipe.id;const pr=s.recipes[recipe.id] ||= {stepIndex:0,completed:[],checkedIngredients:[]};pr.stepIndex=Math.max(0,Math.min(target,recipe.steps.length-1));})) {if(action==='jump')$('#modal').close();}return;
  }
  if(action==='done'){await mutate(s=>completeStep(s,recipe.id,index,recipe.steps.length));return;}
  if(action==='undo-step'){await mutate(s=>{s.recipes[recipe.id].completed=s.recipes[recipe.id].completed.filter(i=>i!==index);});return;}
  if(action==='restart'){openModal('Cook this again?','<p class="answer">Start with a fresh checklist and clear this recipe’s timers. Your notes will stay.</p><button class="button primary" data-action="confirm-restart">Start again</button>');return;}
  if(action==='confirm-restart'){if(await mutate(s=>{s.recipes[recipe.id]={stepIndex:0,completed:[],checkedIngredients:[]};s.timers=s.timers.filter(t=>t.recipeId!==recipe.id);}))$('#modal').close();return;}
  if(action==='start-timer'){
    if(state.timers.some(t=>t.recipeId===recipe.id&&t.stepIndex===index&&t.status!=='dismissed'))return;
    const step=recipe.steps[index];await mutate(s=>{s.activeRecipeId=recipe.id;s.timers=s.timers.filter(t=>t.status!=='dismissed');s.timers.push(newTimer(recipe.id,index,step.timerLabel||`Step ${index+1}`,step.timerSeconds));});return;
  }
  if(['extend-timer','stop-timer','timer-done'].includes(action)){
    await mutate(s=>{const timer=s.timers.find(t=>t.id===el.dataset.id);if(!timer)return;if(action==='extend-timer'){timer.deadline=Math.max(Date.now(),timer.deadline)+60000;timer.status='running';announcedTimers.delete(timer.id);}else if(action==='stop-timer')timer.status='dismissed';else{const r=recipes.find(r=>r.id===timer.recipeId);if(r){const oldIndex=s.recipes[r.id]?.stepIndex??0;completeStep(s,r.id,timer.stepIndex,r.steps.length);if(oldIndex!==timer.stepIndex)s.recipes[r.id].stepIndex=oldIndex;}}});return;
  }
  if(action==='ingredient'&&!glasses&&!demo){
    const id=el.dataset.id,ingredientIndex=Number(el.dataset.index),target=recipes.find(item=>item.id===id);
    if(!target||!Number.isInteger(ingredientIndex)||ingredientIndex<0||ingredientIndex>=target.ingredients.length)return;
    queueTick('ingredient',id,ingredientIndex,target.ingredients[ingredientIndex]);
    if($('#modal').open){showIngredients();[...$('#modal-content').querySelectorAll('[data-action=ingredient]')].find(button=>button.dataset.id===id&&Number(button.dataset.index)===ingredientIndex)?.focus({preventScroll:true});}
    return;
  }
  if(action==='ingredient'){
    const id=el.dataset.id,ingredientIndex=Number(el.dataset.index);const modalOpen=$('#modal').open;
    const saved=await mutate(s=>{const pr=s.recipes[id] ||= {stepIndex:0,completed:[],checkedIngredients:[]};pr.checkedIngredients ||= [];pr.checkedIngredients=pr.checkedIngredients.includes(ingredientIndex)?pr.checkedIngredients.filter(i=>i!==ingredientIndex):[...pr.checkedIngredients,ingredientIndex];});
    // A native checkbox (Shop & prep) has already toggled itself; a refused
    // change must show the saved state again.
    if(!saved&&el.type==='checkbox')render();
    if(modalOpen){showIngredients();[...$('#modal-content').querySelectorAll('[data-action=ingredient]')].find(button=>button.dataset.id===id&&Number(button.dataset.index)===ingredientIndex)?.focus({preventScroll:true});}return;
  }
  if(action==='ingredients'){showIngredients();return;}
  if(action==='review'){showReview();return;}
  if(action==='edit-recipe'){showEdit();return;}
  if(action==='help'){showHelp();return;}
  if(action==='quick-help'){await askHelp(el.dataset.question);return;}
  if(action==='save-note'){const note=$('#recipe-note').value;if(await mutate(s=>{s.notes[recipe.id]=note;})){if(noteDrafts.get(recipe.id)===note)noteDrafts.delete(recipe.id);toast('Saved for next time.');}return;}
  if(action==='practice-feedback'){
    if(!demo||!p.cook)return;
    const displayed=document.querySelector('[data-checklist-state="current"]');
    const snapshot=snapshotPracticeFeedback({recipe,cook:p.cook,stepIndex:displayed?Number(displayed.dataset.checklistIndex):null,realNow:Date.now(),cookingNow:cookingNow(),speed:demoSpeed});
    openModal('Help improve this cook',practiceFeedbackFormHTML(snapshot));
    const form=$('#practice-feedback-form');
    form.addEventListener('submit',async event=>{
      event.preventDefault();const submit=form.querySelector('[type="submit"]'),status=form.querySelector('.practice-feedback-status');
      if(submit.disabled)return;
      const data=new FormData(form);submit.disabled=true;status.textContent='Saving feedback…';
      try{
        await savePracticeFeedback(api,snapshot,{category:data.get('category'),note:data.get('note')||''});
        if(form.isConnected)$('#modal').close();
        toast('Feedback saved. Thank you.');
      }catch(error){status.textContent=`Could not confirm the save. ${error.message} You can try again.`;}
      finally{submit.disabled=false;}
    });return;
  }
  if(action==='feedback'){
    const kind=el.dataset.kind;openModal('How was cooking?',`<form id="feedback-form" class="form-stack"><label>What should we keep or improve?<textarea id="feedback-note" maxlength="2000" placeholder="A moment that helped, or got in the way…"></textarea></label><button class="button primary" type="submit">Save feedback</button></form>`);
    $('#feedback-form').addEventListener('submit',async event=>{event.preventDefault();const note=$('#feedback-note').value;if(await mutate(s=>{s.feedback.push({recipeId:recipe.id,kind,note,at:Date.now()});s.feedback=s.feedback.slice(-200);})){$('#modal').close();toast('Feedback saved in this kitchen. Thank you.');}});return;
  }
  if(action==='mealie-import'){
    el.disabled=true;try{const imported=await api('/api/mealie/import',{method:'POST',body:JSON.stringify({slug:el.dataset.slug})});await loadKitchen();await selectRecipe(imported.id);showReview();}catch(error){toast(error.message);el.disabled=false;}return;
  }
});
// Glasses (not practice) read the session first and then only the recipes it
// needs (see lazyRecipes) instead of the whole library.
const cachedRecipes=()=>[...recipeCache.values()].filter(Boolean);
async function fetchRecipe(id){
  try{const recipe=await api(`/api/recipes/${encodeURIComponent(id)}`);recipeCache.set(id,isCookable(recipe)?recipe:null);}
  catch(error){if(error.status===404)recipeCache.set(id,null);else throw error;}
}
// A ?recipe= route opens that recipe (loadKitchen makes it the active one), so
// on that first load the session's other active recipe is not needed: it is
// fetched only if the route's recipe turns out unusable (routeFirst).
function neededRecipeIds(saved,{routeFirst=false}={}){return [...new Set([requestedRecipe,routeFirst&&requestedRecipe?null:saved.activeRecipeId,...(saved.timers||[]).filter(t=>t.status!=='dismissed').map(t=>t.recipeId)].filter(Boolean))];}
async function loadNeededRecipes(saved,{refresh=[],routeFirst=false}={}){
  await Promise.all(neededRecipeIds(saved,{routeFirst}).filter(id=>refresh===true||refresh.includes(id)||!recipeCache.has(id)).map(fetchRecipe));
  if(routeFirst&&requestedRecipe&&!recipeCache.get(requestedRecipe)&&saved.activeRecipeId&&!recipeCache.has(saved.activeRecipeId))await fetchRecipe(saved.activeRecipeId);
}
async function loadGlassesLibrary(){
  const list=(await api('/api/recipes')).recipes;
  recipeCache.clear();for(const recipe of list)recipeCache.set(recipe.id,isCookable(recipe)?recipe:null);
  recipes=cachedRecipes();
}
async function loadKitchenData(){
  // The session names the catalogue version the recipe list belongs to, so a
  // poll re-reads the list only when the catalogue changed.
  if(!lazyRecipes){const [list,saved]=await Promise.all([api('/api/recipes'),api('/api/session')]);recipesVersion=saved.recipesVersion??null;return [list.recipes.filter(isCookable),saved];}
  const saved=await api('/api/session');
  await loadNeededRecipes(saved,{refresh:true,routeFirst:!initialized});
  // A ?recipe= route with nothing usable falls back to the library as before
  // (it showed the first recipe); phone-led glasses just wait for the phone.
  if(!phoneLed&&!cachedRecipes().length)await loadGlassesLibrary();
  return [cachedRecipes(),saved];
}
async function loadKitchen(){stateEpoch++;[recipes,state]=await loadKitchenData();state=withPendingTicks(state);
  // Phones and laptops open the screen the address names; an unknown recipe
  // opens the dashboard and says so, never another recipe.
  let unknownRecipe=false;
  if(!glasses&&!demo){if(!initialized)unknownRecipe=!applyLocation();requestedRecipe=null;}
  else if(introRequested&&!initialized)recipeOverviewId=requestedRecipe||state.activeRecipeId;
  initialized=true;render();
  if(!glasses)historyReady=true;
  if(unknownRecipe)toast('That recipe isn’t available. Choose one below.');
  connection(glasses?(config.openKitchen?'Connected to your kitchen · open for testing':config.authRequired?'Connected to your kitchen':'Local kitchen · progress saved on this computer'):CONNECTED);
  if(requestedRecipe){const id=requestedRecipe;requestedRecipe=null;if(recipes.some(r=>r.id===id)&&state.activeRecipeId!==id)await selectRecipe(id);}focusFirstCookingAction();markLoaded();}
// Startup is complete once the first kitchen or practice screen is drawn;
// ?debug=input reads this to report load time, requests and bytes.
function markLoaded(){if(document.body.dataset.loadedAt)return;document.body.dataset.loadedAt=String(performance.now());document.dispatchEvent(new CustomEvent('mise:loaded'));}
async function loadPractice(){
  let practice=clone(demoRecipe);
  if(requestedRecipe){
    // Practice and the tour read only their own recipe.
    let found;
    try{found=await api(`/api/recipes/${encodeURIComponent(requestedRecipe)}`);}
    catch(error){if(error.status===404)throw new Error('That practice recipe is unavailable.');throw error;}
    practice=clone(found);
  }
  recipes=[practice];
  state={activeRecipeId:practice.id,recipes:{[practice.id]:{stepIndex:0,completed:[],checkedIngredients:[],...(introRequested&&!glasses?{}:{cook:createCook(practice,cookingNow())})}},timers:[],notes:{},feedback:[],revision:0};
  initialized=true;
  if(tour){
    showcaseController?.dispose();showcaseSignature=null;
    document.body.classList.add('showcase-active');
    showcaseController=createShowcaseController({recipe:practice,root:$('#showcase-controls'),modal:$('#modal'),onPlayback:setStepVideoPlayback,onFrame(frame,{playing}){
      showcaseNow=frame.now;
      const pr=state.recipes[practice.id];pr.cook=frame.cook;pr.completed=frame.cook.steps.filter(step=>step.completedAt!==null).map(step=>step.index);pr.stepIndex=Math.max(0,activeCookIndex(frame.cook));
      const signature=JSON.stringify([frame.cook.finishedAt===null?checklistKey(frame.cook,frame.now):-1,frame.cook.steps.map(step=>[step.startedAt,step.completedAt])]);
      if(signature!==showcaseSignature){showcaseSignature=signature;render();setStepVideoPlayback(playing);}
      else refreshGuided(document,frame.cook,frame.now);
    }});
    connection('Guided demo · simulated cooking actions · no saved progress');
  }else{render();focusFirstCookingAction();connection(`Practice kitchen · ${demoSpeed}× clock · not saved to your real kitchen`);}
  markLoaded();
}
async function initialize(){
  // Glasses: know which clips are already downloaded before the first screen,
  // so a cached cook never flashes the Get-ready view (bounded wait).
  if(glasses&&!tour)await Promise.race([clipCache.ready(),new Promise(resolve=>setTimeout(resolve,1500))]);
  if(demo){
    try{await loadPractice();}
    catch(error){
      if(error.status===401){clearCredential();await askForCredential();}
      else{connection(error.message,true);$('#main').innerHTML='<h1>Practice recipe unavailable</h1><p>Open the kitchen and choose an available recipe.</p><a class="button outline" href="/">Back to recipes</a>';}
    }
    return;
  }
  try{config=await api('/api/status');showPairingControls();if(config.authRequired&&!token){await askForCredential();return;}await loadKitchen();}
  catch(error){if(error.status===401){clearCredential();await askForCredential();}
    else if(glasses){connection('Could not open the kitchen. Reload to try again.',true);$('#main').innerHTML=`<h1>Kitchen unavailable</h1><p class="empty">${esc(error.message)}</p><button class="button primary" data-action="retry">Try again</button>`;document.querySelector('[data-action=retry]')?.addEventListener('click',initialize);}
    else{
      // One plain message and one way forward, with focus on the heading.
      connection(OFFLINE_LINE,true);
      $('#main').innerHTML=`<section class="kitchen-unavailable"><h1 tabindex="-1">Your kitchen isn’t available</h1><p class="empty">${esc(error.offline||error.status===0?`${OFFLINE_MESSAGE} Check your internet connection, then try again.`:`${error.message} Try again in a moment.`)}</p><button class="button primary" data-action="retry">Try again</button></section>`;
      $('#main h1')?.focus({preventScroll:true});
      document.querySelector('[data-action=retry]')?.addEventListener('click',event=>{event.currentTarget.disabled=true;event.currentTarget.textContent='Trying again…';initialize();});
    }}
}
// The search box is typed in while the kitchen changes: a poll waits only
// while a key was pressed in the last 2 s, and a redraw keeps its text/caret.
const SEARCH_QUIET_MS=2000;let lastSearchKeyAt=-Infinity;
function typingPausesPoll(){
  const focused=document.activeElement;
  if(focused?.id==='dashboard-search')return performance.now()-lastSearchKeyAt<SEARCH_QUIET_MS;
  // Other typing pauses polling; a focused tick box (Shop & prep) does not.
  return !!focused?.matches?.('textarea, select, input:not([type="checkbox"])');
}
async function poll(){
  if(demo||!initialized||busy||tickFlight||pollBusy||document.hidden||$('#modal').open||typingPausesPoll())return;
  const epoch=stateEpoch;
  pollBusy=true;try{const latest=await api('/api/session');
    // Back online: the first good check clears the connection warning.
    if(!glasses&&$('#connection').classList.contains('error'))connection('Back online · your kitchen is up to date');
    if(latest.revision>state.revision){
    // Glasses re-read just the recipes the newer session needs (about 2 KB
    // gzip each), so a catalogue edit reaches them on the next revision as the
    // library re-read did. The dashboard re-reads the library only when the
    // session says the catalogue changed (recipesVersion), not on every pinch.
    let list=null;const version=latest.recipesVersion??null;
    if(lazyRecipes)await loadNeededRecipes(latest,{refresh:true});
    else if(version!==recipesVersion)list=await api('/api/recipes');
    if(busy||tickFlight||epoch!==stateEpoch||latest.revision<=state.revision)return;
    const before=activeCookKey();state=withPendingTicks(latest);if(lazyRecipes)recipes=cachedRecipes();else if(list){recipes=list.recipes.filter(isCookable);recipesVersion=version;}
    if(!glasses&&!dashboardVisible&&!recipes.some(recipe=>recipe.id===currentRecipe()?.id)){dashboardVisible=true;shopView=false;}
    render();
    // A cook started (or replaced) from the phone: the glasses show it at once
    // with focus on its main button, so the next pinch is its first step.
    if(glasses&&!demo&&activeCookKey()!==before)focusCookingAction();else focusFirstCookingAction();
    connection('Updated from your other screen');}}catch(error){if(epoch===stateEpoch)connection(glasses?'Kitchen connection interrupted. Changes need a connection.':OFFLINE_LINE,true);}finally{pollBusy=false;}
}
function activeCookKey(saved=state){const id=saved.activeRecipeId;return `${id||''}:${(id&&saved.recipes?.[id]?.cook?.id)||''}`;}
// Idle glasses (no unfinished cook) check every 1.5 s, so a cook started on the
// phone appears within about 2 s; while cooking, changes come from the glasses
// themselves and the 4 s cadence is kept. Each poll is one session read (one
// Firestore document); recipes are fetched only when the revision changed.
const IDLE_POLL_MS=1500,POLL_MS=4000;
function pollDelay(){
  if(!glasses||demo)return POLL_MS;
  // Before the kitchen has loaded a poll does nothing, so the first real one
  // comes soon after loading or pairing.
  if(!initialized)return IDLE_POLL_MS;
  const cook=state.activeRecipeId?state.recipes?.[state.activeRecipeId]?.cook:null;
  return cook&&cook.finishedAt===null&&!endedForInactivity(cook)?POLL_MS:IDLE_POLL_MS;
}
function schedulePoll(){setTimeout(async()=>{try{await poll();}finally{schedulePoll();}},pollDelay());}
setInterval(tick,1000);schedulePoll();
document.body.classList.toggle('phone-led',phoneLed);
document.addEventListener('visibilitychange',()=>{if(!document.hidden){tick();poll();}});
initialize();
