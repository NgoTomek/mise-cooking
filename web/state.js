export const clone = value => structuredClone(value);
// The address the phone opens for this kitchen, as shown on the glasses.
export const kitchenAddress = () => globalThis.location?.host || 'your Mise address';
export function progressFor(state, id) {
  return state.recipes[id] || {stepIndex: 0, completed: [], checkedIngredients: []};
}
export function remainingSeconds(timer, now=Date.now()) {
  return Math.max(0, Math.ceil((timer.deadline-now)/1000));
}
export function clockLabel(seconds) {
  const s=Math.max(0,Math.ceil(seconds));
  return `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`;
}
export function completeStep(state, recipeId, stepIndex, stepCount) {
  const p=state.recipes[recipeId] ||= {stepIndex:0,completed:[],checkedIngredients:[]};
  p.completed=[...new Set([...p.completed,stepIndex])];
  p.stepIndex=Math.min(stepIndex+1,stepCount-1);
  state.timers.forEach(t=>{if(t.recipeId===recipeId && t.stepIndex===stepIndex)t.status='dismissed';});
}
export function newTimer(recipeId,stepIndex,label,seconds,now=Date.now()) {
  return {id:crypto.randomUUID(),recipeId,stepIndex,label,deadline:now+seconds*1000,status:'running'};
}
