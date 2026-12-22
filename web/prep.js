// What can be done before cooking starts, taken only from the recipe's own
// words. Nothing here is written into a cook; the phone keeps its own ticks
// (progress.prepChecked) beside the ingredient ticks.
//
// Rules, deliberately conservative:
// - Advance notes: description sentences that name equipment, something to
//   have ready, or time needed beforehand ("Requires a lined baking tray.",
//   "Have a strainer ready before the noodles go in.", "marinate overnight").
//   Shown verbatim.
// - Steps: untimed, not background, no heat in the wording, and starting with
//   a preparation verb (cut, slice, mix, whisk, rinse, shape …), or marked
//   phase 'prep' by the recipe author.
//   * One step at a time (flowVersion 1): only the run of such steps at the
//     start, stopping at the first step that is timed, uses heat, or is
//     anything else. An oven preheat is skipped over (it makes no food).
//   * Cook together (flowVersion 2): such a step qualifies only when every
//     step it needs finished first (dependsOn) qualifies too, or is a
//     preheat; so nothing that needs cooked food first is listed. afterStart
//     ("do this once the tofu is draining") only orders the plan and does not
//     block. A step the author marked phase 'prep' (untimed, not background)
//     is listed whatever it waits for, even if it mentions the pot.

const PREP_VERBS=new Set(['cut','slice','dice','chop','mince','grate','trim','rinse','wash','halve','peel','mix','whisk','combine','beat','measure','shape','descale','season','prepare','toss','coat','brush','zest','juice','drain','cover','wrap','blend','dissolve']);
const HEAT=/°|\b(?:heat|heated|heats|preheat|preheated|oven|boil|boiling|simmer|simmering|fry|frying|fried|toast|toasted|roast|roasting|grill|grilling|pan|skillet|pot|stove|hob|melt|melted|warm|warmed|cook|cooking|cooker|pressure|microwave|sear|saut[eé]|blanch|steam|scramble)\b|\bbak(?:e|es|ing)\b(?!\s+(?:soda|powder))/i;
const PREHEAT=/^(?:pre-?heat|set (?:the )?oven)\b/i;
// A note is something to DO or HAVE before cooking (tickable) only when it
// says so: ready, requires, before starting, beforehand, ahead, chilled.
// Other matching sentences ("Includes an overnight chill.", "Cooking time
// depends on the pasta; …") are shown as plain information, not ticks.
const TASK=/\b(?:ready|requires?|before starting|beforehand|ahead|chilled)\b/i;
const NOTE=/\b(?:requires?|ready|before starting|beforehand|ahead|overnight|chill|chilled|no step)\b|blender|baking dish|baking trays?|lined (?:baking )?trays?|skillet|parchment|spatula|bamboo mat|grill pan|taiyaki pan|pressure[- ]cooker|mortar|ladle/i;

const firstWord=value=>String(value||'').trim().split(/[\s,;:.]+/)[0].toLowerCase();
const timed=step=>typeof step.timerSeconds==='number'&&step.timerSeconds>0;
const isPreheat=step=>PREHEAT.test(String(step.text||'').trim())||/^(?:pre-?)?heat (?:the )?oven\b/i.test(String(step.timerLabel||'').trim());
const setUp=value=>/^(?:set up|get ready)\b/i.test(String(value||'').trim());
function prepLike(step){
  if(timed(step)||step.background)return false;
  // The author's own 'prep' mark is trusted ("Set a ladle beside the pot").
  if(step.phase==='prep')return true;
  if(HEAT.test(step.text||''))return false;
  return PREP_VERBS.has(firstWord(step.timerLabel))||PREP_VERBS.has(firstWord(step.text))||setUp(step.timerLabel)||setUp(step.text);
}

export function descriptionSentences(description){
  return String(description||'').trim().split(/(?<=[.!?])\s+(?=[A-Z(“"])/).map(text=>text.trim()).filter(Boolean);
}

export function prepPlan(recipe){
  const steps=Array.isArray(recipe?.steps)?recipe.steps:[];
  const notes=descriptionSentences(recipe?.description).map((text,index)=>({key:`d${index}`,text,task:TASK.test(text)})).filter(note=>NOTE.test(note.text));
  const chosen=new Set();
  if(recipe?.flowVersion===2){
    // Steps are authored in a valid order (dependencies earlier); one pass
    // in order sees every dependency's verdict first.
    const ok=new Set(),transparent=new Set();
    steps.forEach((step,index)=>{
      if(isPreheat(step)&&!timed(step)&&!step.background){transparent.add(index);return;}
      if(!prepLike(step))return;
      // afterStart only orders the glasses' plan ("start draining the tofu,
      // then cut while it drains"); it needs nothing from that step.
      const waitsFor=step.dependsOn||[];
      if(step.phase==='prep'||waitsFor.every(dependency=>ok.has(dependency)||transparent.has(dependency))){ok.add(index);chosen.add(index);}
    });
  }else{
    for(const [index,step] of steps.entries()){
      if(isPreheat(step)&&!timed(step))continue;
      if(!prepLike(step))break;
      chosen.add(index);
    }
  }
  // An overnight step: everything up to it happens before the overnight
  // rest. Said with the recipe's own step numbers and labels, nothing more.
  const overnightIndex=steps.findIndex(step=>/\bovernight\b/i.test(`${step.timerLabel||''} ${step.text||''}`));
  const overnight=overnightIndex>0?{first:1,last:overnightIndex+1,firstLabel:String(steps[0].timerLabel||'Step 1'),lastLabel:String(steps[overnightIndex].timerLabel||`Step ${overnightIndex+1}`)}:null;
  return {
    notes,
    overnight,
    steps:[...chosen].sort((a,b)=>a-b).map(index=>({key:`s${index}`,index,label:String(steps[index].timerLabel||`Step ${index+1}`),text:String(steps[index].text||''),ingredients:steps[index].ingredients||[]})),
    rule:recipe?.flowVersion===2?'together':'sequential',
  };
}

// Kept in the saved session: at most this many ticks per recipe.
export const PREP_KEY=/^[sd]\d{1,3}$/;
export const MAX_PREP_CHECKED=60;
