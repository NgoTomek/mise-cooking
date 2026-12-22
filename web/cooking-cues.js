import {lastUndoableAction} from './guided.js';
import {scaleAmount, textHasNumbers} from './scaling.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export function instructionCopy(step,{waiting=false}={}) {
  if(waiting)return step.checkpoint||step.text;
  // Every original sentence is kept, including any additional warning or
  // readiness condition. No automatic summarisation.
  return [step.text,step.checkpoint&&step.checkpoint!==step.text?step.checkpoint:null].filter(Boolean).join(' ');
}

// Video demonstrates the action; detailed wording stays one tap away in Details.
// Recipes without a clip retain their instruction as the primary guidance.
// Text is never a focus stop on glasses: every swipe lands on something a
// pinch can use.
// servings: cookServings(cook) for a cook started at a chosen number of
// servings. Its amount lines are scaled for display (≈ marks a rounded
// amount). A line with a number that cannot be scaled safely stays as written
// and says so ("as written": it is still the recipe's own amount), and the
// small "(for N)" hint appears only when at least one line on the step was
// actually scaled. A cook without servings shows the recipe's lines unchanged.
export function amountLines(step,servings=null){
  const lines=step.ingredients||[];
  if(!servings?.scaled)return lines.map(text=>({text,rounded:false,asWritten:false,scaled:false}));
  return lines.map(line=>{const result=scaleAmount(line,servings.factor);return {text:result.text,rounded:result.rounded,scaled:result.scaled,asWritten:!result.scaled&&textHasNumbers(line)};});
}
export function amountLineHTML(step,servings=null){
  const lines=amountLines(step,servings);
  return lines.map(line=>`${line.rounded?'≈':''}${esc(line.text)}${line.asWritten?' <span class="amount-as-written">as written</span>':''}`).join(' · ')
    +(lines.some(line=>line.scaled)?` <span class="amount-servings-hint">(for ${servings.servings})</span>`:'');
}
// A step with a clip shows only its amounts under it; its readiness check
// lives in Details. Steps without a clip still show their instruction.
export function stepContextHTML(step,{waiting=false,servings=null}={}) {
  const amounts=!waiting&&step.ingredients?.length;
  const showInstruction=!step.video;
  if(!amounts&&!showInstruction)return '';
  return `<div class="step-context">
    ${amounts?`<p class="step-amount-line" aria-label="Amounts for this step${amountLines(step,servings).some(line=>line.scaled)?`, for ${servings.servings} servings`:''}">${amountLineHTML(step,servings)}</p>`:''}
    ${showInstruction?`<p class="step-text" id="current-step">${esc(instructionCopy(step,{waiting}))}</p>`:''}
  </div>`;
}

// What an undo reverses, in the words the cook pressed: a handoff names its
// start label ('Peas in'); a start names its timer or start label.
export function undoDescription(cook,action) {
  const step=cook.steps[action.index];
  return action.kind==='completion'?step.completionLabel||step.label
    :step.startLabel||(action.kind==='start'?`Start ${step.label}`:step.label);
}

// inline: the short-lived copy beside the main button on the glasses (a few
// seconds after an action; app.js). It undoes exactly what the top one does.
export function undoButtonHTML(cook,{inline=false}={}) {
  const action=lastUndoableAction(cook);
  if(!action)return '';
  const name={completion:'Undo last completion',start:'Undo last start',handoff:'Undo last handoff'}[action.kind];
  return `<button class="button quiet cook-undo${inline?' inline-undo':''}" data-action="${inline?'guided-undo-inline':'guided-undo'}"${inline?' data-inline-undo':''} data-cook-id="${esc(cook.id)}" data-kind="${action.kind}" data-index="${action.index}" data-at="${action.at}" aria-label="${name}" title="Undo: ${esc(undoDescription(cook,action))}"><span aria-hidden="true">↶</span>${inline?'<span class="inline-undo-text"> Undo</span>':' Undo'}</button>`;
}
