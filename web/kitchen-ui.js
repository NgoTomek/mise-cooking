import {scaleAmount, textHasNumbers, servingsLabel, leadingQuantity, SERVINGS_MIN, SERVINGS_MAX, REASON_TEXT} from './scaling.js';
import {prepPlan} from './prep.js';
import {recipeTitle, idleWords} from './dashboard-ui.js';
import {kitchenAddress} from './state.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const yieldText=value=>/^\d+(?:\.\d+)?(?:\s*[-–]\s*\d+)?$/.test(String(value).trim())?`${value} servings`:String(value||'');

// ---- Servings (phone) ----
// servings: {available, base, chosen, factor, note, reason} from the app, or
// null (practice and demo keep the recipe's own amounts).
export const TIMES_UNCHANGED='Cooking times are unchanged — larger batches may need longer; check the food.';
export function scaledIngredient(text,servings){
  const scaling=servings?.available&&servings.factor!==1;
  if(!scaling)return {text,tag:'',title:''};
  const result=scaleAmount(text,servings.factor);
  // A line whose numbers might not belong to the batch stays as written: say
  // which servings its numbers are for, so it is not read as scaled.
  if(!result.scaled)return {text,tag:result.reason==='other-numbers'&&servings.base?`as written · for ${servings.base}`:'as written',title:`Not scaled: ${REASON_TEXT[result.reason]||'kept as written'}`};
  return {text:result.text,tag:result.rounded?'rounded':'',title:result.rounded?'Rounded to a kitchen-friendly amount':''};
}
export const ingredientTagHTML=item=>item.tag?` <span class="amount-tag" title="${esc(item.title)}">${esc(item.tag)}</span>`:'';
// Eggs are counted whole and rounded up; in a batter or dough that changes the
// mix. Say so, and name the servings where the eggs stay whole. Nothing here
// suggests a part of an egg.
const EGG=/\beggs?\b|\begg whites?\b|\byolks?\b/i;
export function eggRounding(recipe,servings){
  if(!servings?.available||servings.factor===1)return null;
  const lines=(recipe?.ingredients||[]).filter(line=>EGG.test(line)).map(line=>({line,result:scaleAmount(line,servings.factor),count:leadingQuantity(line)}))
    .filter(item=>item.result.scaled&&item.result.count&&item.count&&Number.isInteger(item.count.value));
  const rounded=lines.filter(item=>item.result.rounded);
  if(!rounded.length)return null;
  const whole=[];
  for(let count=SERVINGS_MIN;count<=SERVINGS_MAX;count++)if(lines.every(item=>Number.isInteger(Math.round(item.count.value*count/servings.base*1e6)/1e6)))whole.push(count);
  return {changes:rounded.map(item=>`${item.line.split(',')[0]} → ${item.result.text.split(',')[0]}`),whole};
}
const listWords=items=>items.length<2?items.join(''):`${items.slice(0,-1).join(', ')} or ${items[items.length-1]}`;
// notes:false leaves the notes to the caller (the recipe page shows them
// once, under its Start bar).
export function servingsStepperHTML(recipe,servings,{notes=true}={}){
  if(!servings)return '';
  if(!servings.available)return `<p class="servings-unavailable" data-servings-unavailable>${esc(servings.reason)} Amounts are shown as written.</p>`;
  const id=esc(recipe.id);
  return `<div class="servings-control"><div class="servings-stepper" role="group" aria-labelledby="servings-label-${id}"><span class="servings-label" id="servings-label-${id}">Servings</span><button type="button" class="servings-step" data-action="servings-down" data-id="${id}" aria-label="Fewer servings" ${servings.chosen<=SERVINGS_MIN?'aria-disabled="true"':''}>−</button><output class="servings-value" data-servings-value data-id="${id}" tabindex="-1" aria-live="polite" aria-label="${servingsLabel(servings.chosen)}">${servings.chosen}</output><button type="button" class="servings-step" data-action="servings-up" data-id="${id}" aria-label="More servings" ${servings.chosen>=SERVINGS_MAX?'aria-disabled="true"':''}>+</button></div>${notes?servingsNotesHTML(recipe,servings):''}</div>`;
}
function servingsNotesHTML(recipe,servings){
  const eggs=eggRounding(recipe,servings);
  // cookServings: the unfinished cook's servings, so a second phone or the
  // laptop says what the glasses are showing.
  const cooking=Number.isInteger(servings.cookServings)?(servings.cookServings===servings.chosen?`Your cook in progress is for ${servingsLabel(servings.cookServings)}.`:`Your cook in progress is for ${servingsLabel(servings.cookServings)}. Starting again begins a new cook for ${servings.chosen}.`):null;
  const notes=[cooking,servings.note,servings.factor!==1?`Amounts for ${servingsLabel(servings.chosen)} (the recipe makes ${servings.base}).`:null,servings.factor!==1?TIMES_UNCHANGED:null,
    eggs?`Eggs are rounded up to whole eggs (${eggs.changes.join('; ')}), so a batter or mix will not match the recipe’s proportions.${eggs.whole.length?` Eggs stay whole at ${listWords(eggs.whole.map(String))} servings.`:''}`:null].filter(Boolean);
  return notes.length?`<div class="servings-notes" data-servings-notes>${notes.map(note=>`<p>${esc(note)}</p>`).join('')}</div>`:'';
}

// startLabel: the Start button's words for this recipe (see app.js
// startButtonLabel). live: {state:'glasses'|'saved'|'ended'} for a cook of this
// recipe ('ended': no activity for idleHours, done of total steps saved),
// or null. sending: Start on glasses is sending this recipe now.
export const startButtonHTML=(recipe,{label='Start on glasses',sending=false,className='button primary'}={})=>`<button class="${className}" data-action="start-on-glasses" data-id="${esc(recipe.id)}"${sending?' disabled aria-busy="true"':''}>${sending?'Sending to your glasses…':esc(label)}</button>`;
export function kitchenOverview(recipe,progress,{ingredientsHTML,source,index=0,demo=false,startOnGlasses=!demo,servings=null,startLabel='Start on glasses',live=null,sending=false}={}) {
  const step=recipe.steps[index]||recipe.steps[0];
  const hasVideo=!!step?.video;
  const videoCount=recipe.steps.filter(s=>s.video).length;
  const checked=(progress.checkedIngredients||[]).filter(i=>i>=0&&i<recipe.ingredients.length).length;
  const done=progress.cook&&progress.cook.finishedAt!==null;
  const eyebrow=live?.state==='glasses'?(live.started?'Cooking on your glasses':'Sent to your glasses'):live?.state==='saved'?'Saved cook · not on your glasses':live?.state==='ended'?`Ended · no activity for ${idleWords(live.idleHours)}`:done?'Back for another?':'Make something good';
  const credit=step?.video?.credit;
  return `<section class="recipe-overview ${hasVideo?'video-intro':''}" aria-label="Recipe overview">
    <a class="overview-back" href="/" data-action="dashboard-home"><span aria-hidden="true">←</span> All recipes</a>
    <div class="overview-heading"><div class="eyebrow">${esc(eyebrow)}</div>
      <h1 tabindex="-1">${esc(recipeTitle(recipe.title))}</h1>
      <div class="recipe-facts">${recipe.servings?`<span>${esc(yieldText(recipe.servings))}</span>`:''}<span>${recipe.steps.length} steps</span>${videoCount?`<span>${videoCount} step clips</span>`:''}</div>
      ${recipe.description?`<p class="overview-summary">${esc(recipe.description)}</p>`:''}
    </div>
    <div class="overview-grid"><div class="overview-main">
      <div class="overview-stage"><div class="overview-media">
      <div class="overview-preview">${hasVideo?'<div data-step-video-host></div>':`<div class="recipe-text-preview"><span>First up</span><h2>${esc(step?.timerLabel||'Get ready')}</h2><p>${esc(step?.text||'Review your recipe before you begin.')}</p></div>`}</div>
      <div class="preview-caption-row"><span>${hasVideo?`${esc(step.timerLabel||'First step')} <span class="caption-dot">·</span> <span class="caption-pointer">Click or tap the video to play / pause</span><span class="caption-touch">Tap the video to play / pause</span>`:'One step at a time. Your pace.'}</span></div>
      ${source||credit?`<p class="overview-credit">${credit?`<span>${esc(credit)}</span>`:''}${source?`<a class="overview-source" href="${esc(source)}" target="_blank" rel="noopener noreferrer">Original recipe <span aria-hidden="true">↗</span></a>`:''}</p>`:''}
      </div>
      <div class="overview-controls">
      ${startOnGlasses?`<div class="overview-start" data-overview-start>${servings?.available?servingsStepperHTML(recipe,servings,{notes:false}):''}${startButtonHTML(recipe,{label:startLabel,sending})}</div>`:''}
      ${startOnGlasses&&servings?`<div class="overview-servings-notes">${servings.available?servingsNotesHTML(recipe,servings):servingsStepperHTML(recipe,servings)}</div>`:''}
      <div class="overview-before" role="group" aria-label="Before you cook"><span class="overview-before-title" aria-hidden="true">Before you cook</span><div class="overview-actions">${startOnGlasses?`<button class="button outline" data-action="shop-prep" data-id="${esc(recipe.id)}">Shop &amp; prep</button>`:`<button class="button primary" data-action="preview-glasses" data-id="${esc(recipe.id)}">Glasses preview</button>`}<button class="button outline" data-action="review">See the steps</button></div></div>
      ${startOnGlasses?`<p class="overview-device-note">Start sends this recipe to your glasses. <button class="overview-text-link" data-action="preview-glasses" data-id="${esc(recipe.id)}">Glasses preview</button> is a practice run on this screen.</p>`:'<p class="overview-device-note">Try the cooking view before you start.</p>'}
      </div></div>
    </div><aside class="ingredient-preflight" aria-label="Ingredients to get ready"><div class="preflight-heading"><div><span class="eyebrow">Before you start</span><h2>Ingredients${servings?.available&&servings.factor!==1?` <span class="ingredients-for">for ${servings.chosen}</span>`:''}</h2></div><span class="ingredient-progress" aria-label="${checked} of ${recipe.ingredients.length} ingredients ready">${checked}/${recipe.ingredients.length}</span></div><p>Tick off what you have ready.</p>${ingredientsHTML}
      <p class="ingredient-footnote">${checked===recipe.ingredients.length?'Everything checked. You’re ready when you are.':'Your ticks are saved in your kitchen.'}</p>
      ${live?.state==='glasses'?`<div class="running-note">${live.started?'This recipe is cooking on your glasses. Food timers keep running there.':'This recipe is on your glasses, waiting for the first step.'}</div>`:live?.state==='saved'?`<div class="running-note">Saved cook · not on your glasses. ${esc(startLabel)} replaces it.</div>`:live?.state==='ended'?`<div class="running-note" data-ended-note>Your last cook ended after no activity for ${esc(idleWords(live.idleHours))}. Its progress is saved (${live.done} of ${live.total} steps done); your glasses no longer show it. ${esc(startLabel)} begins a fresh cook.</div>`:''}
    </aside></div>
  </section>`;
}

// Written for the glasses and the Neural Band: pinch is Enter on the
// highlighted control, swipes move the highlight, Back is the system Back.
export const shortcutsHTML=()=>`<div class="shortcut-list">
  <div><span class="shortcut-symbol" aria-hidden="true">●</span><div><h3>Pinch</h3><p>Press the highlighted button. One pinch per step: the highlight then moves to the next main button.</p></div></div>
  <div><span class="shortcut-symbol" aria-hidden="true">↔</span><div><h3>Swipe</h3><p>Move the highlight.</p></div></div>
  <div><span class="shortcut-symbol" aria-hidden="true">▶</span><div><h3>Pinch the video</h3><p>Plays it full screen, with sound. Pinch again to pause and leave full screen.</p></div></div>
  <div><span class="shortcut-symbol" aria-hidden="true">✓</span><div><h3>Food</h3><p>Confirm it with the main button. A timer chimes and brings you there; for water or an oven, swipe to it, or open Details and swipe down.</p></div></div>
  <div><span class="shortcut-symbol" aria-hidden="true">↶</span><div><h3>Undo</h3><p>Reverses your last step. Right after one, it is also one swipe left of the main button.</p></div></div>
  <div><span class="shortcut-symbol" aria-hidden="true">←</span><div><h3>Back</h3><p>Closes a panel. To leave a full-screen video, pinch it.</p></div></div>
  <div><span class="shortcut-symbol" aria-hidden="true">···</span><div><h3>More</h3><p>Ingredients, food checks and the full plan.</p></div></div>
  <p class="form-help">Laptop preview: click or Enter presses, double-click a food row to confirm it, Esc closes a panel.</p>
</div>`;

// The glasses between cooks: the phone chooses and starts the recipe, so there
// is nothing to pick or press here. A started cook replaces this screen.
// ready: the 'download everything' line ('Getting all recipes ready · 6 of
// 20', then 'All recipes ready'); text only, never a focus stop.
export const glassesIdleHTML=({ready=''}={})=>`<section class="glasses-idle" aria-labelledby="glasses-idle-heading">
  <h1 id="glasses-idle-heading" tabindex="-1">Choose a recipe on your phone</h1>
  <p class="glasses-idle-ready" data-download-all>${esc(ready)}</p>
  <p class="glasses-idle-site">${esc(kitchenAddress())}</p>
</section>`;

// ---- Shop & prep (phone / laptop, never the glasses) ----
// Shopping reuses the saved ingredient ticks (progress.checkedIngredients), so
// a tick here is the same tick as on the overview. Prep ticks live in
// progress.prepChecked and are never written into a cook.
export function shopPrepHTML(recipe,progress,{servings=null,startLabel='Start on glasses',sending=false}={}){
  const id=esc(recipe.id),checked=new Set(progress.checkedIngredients||[]),prepChecked=new Set(progress.prepChecked||[]);
  const plan=prepPlan(recipe),scaling=servings?.available&&servings.factor!==1;
  const items=recipe.ingredients.map((text,index)=>({index,...scaledIngredient(text,servings)}));
  const ticked=items.filter(item=>checked.has(item.index)).length;
  const taskNotes=plan.notes.filter(note=>note.task),infoNotes=plan.notes.filter(note=>!note.task);
  const prepCount=taskNotes.length+plan.steps.length,prepTicked=[...taskNotes,...plan.steps].filter(item=>prepChecked.has(item.key)).length;
  const numbersNote=scaling&&[...plan.notes.map(note=>note.text),...plan.steps.map(step=>step.text)].some(textHasNumbers)
    ?`<p class="form-help shop-numbers-note">Numbers in the recipe text are for ${servingsLabel(servings.base)}.</p>`:'';
  const check=(action,key,on,label,body)=>`<li><label class="shop-item ${on?'is-checked':''}"><input type="checkbox" data-action="${action}" data-id="${id}" data-index="${esc(key)}" ${on?'checked':''}><span class="shop-box" aria-hidden="true"></span><span class="shop-body">${body}</span></label></li>`;
  const scaledLines=step=>(step.ingredients||[]).map(line=>scaledIngredient(line,servings));
  return `<section class="shop-prep" aria-labelledby="shop-prep-title">
    <div class="shop-prep-head"><button class="button quiet shop-back" data-action="shop-close" data-id="${id}"><span aria-hidden="true">←</span> Recipe</button>
      <span class="eyebrow">Shop &amp; prep</span><h1 id="shop-prep-title" tabindex="-1">${esc(recipeTitle(recipe.title))}</h1>
      ${servingsStepperHTML(recipe,servings)}</div>
    <section class="shop-section" aria-labelledby="shop-heading"><div class="shop-section-heading"><h2 id="shop-heading">Shopping</h2><span class="shop-count" aria-label="${ticked} of ${items.length} ingredients ticked">${ticked}/${items.length}</span></div>
      <p class="form-help">${scaling?`For ${servingsLabel(servings.chosen)}. `:''}Tick what you have. These ticks are the same as your ingredient checklist.</p>
      <ul class="shop-list" aria-label="Shopping list">${items.map(item=>check('ingredient',item.index,checked.has(item.index),item.text,`<span class="shop-text">${esc(item.text)}</span>${ingredientTagHTML(item)}`)).join('')}</ul>
    </section>
    <section class="prep-section" aria-labelledby="prep-heading"><div class="shop-section-heading"><h2 id="prep-heading">Prep</h2>${prepCount?`<span class="shop-count" aria-label="${prepTicked} of ${prepCount} prep items ticked">${prepTicked}/${prepCount}</span>`:''}</div>
      <p class="form-help prep-intro">Things to have ready from the recipe notes, and early recipe steps that need no heat or timer. Ticks here help you plan; they are not recorded in your cook, so the glasses still show these steps: press Done when you reach them.</p>
      ${numbersNote}
      ${plan.overnight?`<p class="prep-overnight">Steps ${plan.overnight.first}–${plan.overnight.last} (${esc(plan.overnight.firstLabel)} … ${esc(plan.overnight.lastLabel)}) lead up to the overnight rest.</p>`:''}
      ${infoNotes.length?`<ul class="prep-info" aria-label="Recipe notes">${infoNotes.map(note=>`<li>${esc(note.text)}</li>`).join('')}</ul>`:''}
      ${prepCount?`<ul class="shop-list prep-list" aria-label="Preparation">${taskNotes.map(note=>check('prep-item',note.key,prepChecked.has(note.key),note.text,`<span class="shop-text">${esc(note.text)}</span><span class="prep-source">From the recipe notes</span>`)).join('')}${plan.steps.map(step=>{const lines=scaledLines(step);return check('prep-item',step.key,prepChecked.has(step.key),step.label,`<span class="shop-text"><strong>${esc(step.label)}</strong> <span class="prep-source">Recipe step ${step.index+1}</span></span>${lines.length?`<span class="prep-amounts">${lines.map(line=>`${esc(line.text)}${ingredientTagHTML(line)}`).join(' · ')}</span>`:''}<span class="prep-text">${esc(step.text)}</span>`);}).join('')}</ul>`
        :'<p class="shop-empty">Mise found no steps it can safely list ahead for this recipe. See the steps for details.</p>'}
    </section>
    <div class="shop-prep-start">${startButtonHTML(recipe,{label:`${startLabel}${scaling?` · ${servingsLabel(servings.chosen)}`:''}`,sending})}</div>
  </section>`;
}
