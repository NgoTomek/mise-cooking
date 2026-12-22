import test from 'node:test';
import assert from 'node:assert/strict';
import {prepPlan, descriptionSentences} from '../web/prep.js';
import {shopPrepHTML, kitchenOverview, servingsStepperHTML} from '../web/kitchen-ui.js';
import {bundled, fixtures, byId} from './fixtures/load.mjs';

const recipes=[...bundled,...fixtures];
const HEAT=/\b(?:boil|simmer|fry|roast|bake|grill|oven|skillet|melt|toast)\b|°/i;

// Reviewed: what each recipe lists before cooking ([notes, steps]).
const EXPECTED={
  'carbonara':[[],['s0','s1','s2','s3','s4']],
  'salmon':[[],['s1','s2','s3','s4']],
  'stirfry':[[],['s0','s1','s2','s3','s4','s5']],
  'oats':[[],['s0','s1','s2']],
  'tomato-soup':[[],['s0','s1','s2','s3']],
  'greek-salad':[[],['s0','s1','s2','s3']],
  'beef-tacos':[[],['s0','s1','s2']],
  'banana-pancakes':[[],['s0','s1','s2','s3']],
  'cookies':[[],['s1','s2','s3']],
  'radish-slaw':[[],['s0','s1','s2','s3','s4']],
  'fixture-noodle-bowl':[['d1'],['s5']],
  'fixture-overnight-buns':[['d1','d2'],[]],
  'fixture-rice-pot':[['d1'],['s0','s1','s2']],
  'fixture-lentil-soup':[[],['s0']],
  'fixture-tray-bake':[[],['s0']],
};

test('prep plan for every bundled recipe and fixture',()=>{
  assert.equal(bundled.length,10);
  for(const recipe of recipes){
    const plan=prepPlan(recipe);
    assert.deepEqual([plan.notes.map(note=>note.key),plan.steps.map(step=>step.key)],EXPECTED[recipe.id],recipe.id);
  }
});

test('prep only restates the recipe: verbatim description sentences and untimed, non-background steps',()=>{
  for(const recipe of recipes){
    const plan=prepPlan(recipe),sentences=descriptionSentences(recipe.description);
    for(const note of plan.notes){
      assert.ok(recipe.description.includes(note.text),`${recipe.id}: note is verbatim`);
      assert.equal(sentences[Number(note.key.slice(1))],note.text);
    }
    for(const item of plan.steps){
      const step=recipe.steps[item.index];
      assert.equal(item.label,step.timerLabel||`Step ${item.index+1}`);assert.equal(item.text,step.text);assert.deepEqual(item.ingredients,step.ingredients||[]);
      assert.ok(!step.timerSeconds,`${recipe.id} ${item.key} is untimed`);assert.ok(!step.background,`${recipe.id} ${item.key} is not background food`);
      if(step.phase!=='prep')assert.doesNotMatch(step.text,HEAT,`${recipe.id} ${item.key} uses no heat`);
    }
    const chosen=new Set(plan.steps.map(step=>step.index));
    if(recipe.flowVersion===2){
      // Nothing listed needs another step finished first unless that step is listed too (or preheats).
      for(const index of chosen){
        if(recipe.steps[index].phase==='prep')continue;
        for(const dependency of recipe.steps[index].dependsOn||[])
          assert.ok(chosen.has(dependency)||/^(?:pre-?heat|set (?:the )?oven)/i.test(recipe.steps[dependency].text),`${recipe.id}: s${index} waits for s${dependency}`);
      }
    }else{
      // One step at a time: only the leading run (an oven preheat may sit inside it).
      const indices=[...chosen].sort((a,b)=>a-b);
      indices.forEach((index,position)=>{
        const previous=position?indices[position-1]:-1;
        for(let skipped=previous+1;skipped<index;skipped++)assert.match(recipe.steps[skipped].text,/^(?:pre-?heat|set (?:the )?oven)/i,`${recipe.id}: only a preheat is skipped`);
      });
    }
  }
});

const servings=(chosen,base=2)=>({available:true,base,chosen,factor:chosen/base,note:null});

test('Shop & prep: ingredients at the chosen servings as tickable items that reuse the ingredient ticks',()=>{
  const recipe=byId['stirfry'];
  const html=shopPrepHTML(recipe,{checkedIngredients:[0,3],prepChecked:['s1']},{servings:servings(4)});
  const boxes=[...html.matchAll(/<input type="checkbox" data-action="(ingredient|prep-item)" data-id="([^"]+)" data-index="([^"]+)"\s*(checked)?>/g)];
  const ingredients=boxes.filter(box=>box[1]==='ingredient');
  assert.equal(ingredients.length,recipe.ingredients.length);
  assert.deepEqual(ingredients.filter(box=>box[4]).map(box=>Number(box[3])),[0,3],'saved ingredient ticks shown');
  assert.deepEqual(boxes.filter(box=>box[1]==='prep-item').map(box=>[box[3],!!box[4]]),[['s0',false],['s1',true],['s2',false],['s3',false],['s4',false],['s5',false]]);
  assert.match(html,/2 lb Chicken thigh, boneless/);assert.match(html,/4 cups Mixed vegetables/);
  assert.match(html,/For 4 servings\./);
  assert.match(html,/Numbers in the recipe text are for 2 servings\./,'the prep text keeps its numbers');
  assert.equal((html.match(/Cooking times are unchanged — larger batches may need longer; check the food\./g)||[]).length,1,'the times note shows once');
  assert.match(html,/data-action="start-on-glasses" data-id="stirfry">Start on glasses · 4 servings</);
  assert.match(html,/not recorded in your cook/);
  // Each checkbox sits inside its own label: the whole row is the target.
  assert.equal((html.match(/<label class="shop-item/g)||[]).length,boxes.length);
});

// Synthetic lines: a line with two measured parts, one whose other numbers
// keep it as written, and one to taste; no step that can be listed ahead.
const lines={id:'fixture-lines',title:'Lines',servings:'4',description:'',ingredients:['3 tbsp olive oil for marinade; 1 tbsp for pasta','3 × 400 g cans beans: keep the liquid from two; rinse one','Black pepper, to taste'],
  steps:[{text:'Heat the oil in a pan.',timerLabel:'Heat the oil'},{text:'Slice 2 peppers.',timerLabel:'Slice'}]};
test('Shop & prep labels lines that are not scaled, and shows nothing extra at the recipe servings',()=>{
  const scaled=shopPrepHTML(lines,{checkedIngredients:[]},{servings:servings(8,4)});
  assert.match(scaled,/6 tbsp olive oil for marinade; 2 tbsp for pasta<\/span><\/span>/,'every measured part of the line scales');
  assert.match(scaled,/rinse one<\/span> <span class="amount-tag" title="Not scaled: other numbers in this line">as written · for 4<\/span>/);
  assert.match(scaled,/Black pepper, to taste<\/span> <span class="amount-tag" title="Not scaled: to taste">as written/);
  const same=shopPrepHTML(lines,{checkedIngredients:[]},{servings:servings(4,4)});
  assert.doesNotMatch(same,/amount-tag|Cooking times are unchanged|Numbers in the recipe text/);
  assert.match(same,/>Start on glasses<\/button>/);
  assert.match(same,/found no steps it can safely list ahead/);
});

test('servings stepper: bounds 1–12, and a clear reason when a recipe cannot scale',()=>{
  const recipe=byId['stirfry'];
  assert.match(servingsStepperHTML(recipe,servings(1)),/data-action="servings-down" data-id="stirfry" aria-label="Fewer servings" aria-disabled="true"/,"at 1 the button stays focusable so keyboard presses stay on it");
  assert.match(servingsStepperHTML(recipe,servings(12)),/data-action="servings-up" data-id="stirfry" aria-label="More servings" aria-disabled="true"/);
  assert.doesNotMatch(servingsStepperHTML(recipe,servings(2)),/disabled|servings-notes/);
  const unavailable=servingsStepperHTML(recipe,{available:false,reason:'This recipe’s servings (“1 demo”) are not a plain number.',chosen:null,factor:1});
  assert.match(unavailable,/not a plain number\. Amounts are shown as written\./);
  assert.doesNotMatch(unavailable,/servings-step/);
  const ranged=servingsStepperHTML(recipe,{...servings(2),note:'Based on 2 servings (the recipe says 2–3).'});
  assert.match(ranged,/the recipe says 2–3/);
  assert.equal(servingsStepperHTML(recipe,null),'','practice and demo show no stepper');
});

test('recipe overview puts the stepper beside Start on glasses and offers Shop & prep',()=>{
  const recipe=byId['stirfry'];
  const html=kitchenOverview(recipe,{checkedIngredients:[]},{ingredientsHTML:'<ul></ul>',source:'https://example.com',servings:servings(4)});
  assert.ok(html.indexOf('servings-stepper')<html.indexOf('data-action="start-on-glasses"'));
  assert.match(html,/data-action="shop-prep"/);
  assert.match(html,/Ingredients <span class="ingredients-for">for 4<\/span>/);
  const demo=kitchenOverview(recipe,{checkedIngredients:[]},{ingredientsHTML:'',demo:true,servings:null});
  assert.doesNotMatch(demo,/servings-stepper|shop-prep/);
});
