// Regression tests for servings and Shop & prep.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {scaleAmount, parseServings, leadingQuantity} from '../web/scaling.js';
import {amountLineHTML, stepContextHTML} from '../web/cooking-cues.js';
import {shopPrepHTML, servingsStepperHTML, scaledIngredient} from '../web/kitchen-ui.js';
import {prepPlan} from '../web/prep.js';
import {bundled, fixtures, overnightBuns, noodleBowl} from './fixtures/load.mjs';

const offered=[...bundled,...fixtures].filter(recipe=>parseServings(recipe.servings).available);
// Synthetic recipe pages: one with a whole egg and per-portion lines, one with notes.
const waffles={id:'fixture-waffles',title:'Waffles',servings:'6',description:'',ingredients:['1 egg','200 g plain flour','1 1/2 tbsp batter'],steps:[{text:'Mix the batter.',timerLabel:'Mix'}]};
const meringues={id:'fixture-meringues',title:'Meringues',servings:'8',description:'',ingredients:['4 large egg whites','200 g sugar'],steps:[{text:'Whisk the egg whites.',timerLabel:'Whisk'}]};
const wraps={id:'fixture-wraps',title:'Wraps',servings:'4',flowVersion:2,description:'Have a stick blender ready. Requires a lined baking tray. There is no step for warming the wraps.',ingredients:['4 wraps'],steps:[
  {text:'Heat the oven.',timerLabel:'Preheat',background:true,checkpoint:'Hot.',startLabel:'Oven on'},
  {text:'Slice 2 peppers.',timerLabel:'Prepare the vegetables',dependsOn:[]},
  {text:'Mix the filling.',timerLabel:'Mix the filling',dependsOn:[1]},
  {text:'Bake the filling.',timerLabel:'Bake',timerSeconds:600,dependsOn:[0,2]}]};
const show=result=>result.scaled?result.text+(result.rounded?' ≈':''):`= ${result.reason}`;
const cook=(servings,base)=>({servings,base,factor:servings/base,scaled:servings!==base});
const choice=(chosen,base,extra={})=>({available:true,base,chosen,factor:chosen/base,note:null,...extra});

test('glasses: a line with a number kept as written says so; "(for N)" only when a line on the step was scaled',()=>{
  // At 3 of 6 servings: the line is per-portion, nothing was scaled.
  const batter=amountLineHTML({ingredients:['1 1/2 tbsp batter']},cook(3,6));
  assert.doesNotMatch(batter,/for 3/,'no servings hint when nothing on the step was scaled');
  assert.match(batter,/1 1\/2 tbsp batter <span class="amount-as-written">as written<\/span>/);
  // At 12 of 8 servings: juice of 1 lemon beside scaled strawberries.
  const mixed=amountLineHTML({ingredients:['16 strawberries','Juice of 1 lemon','Salt, to taste']},cook(12,8));
  assert.match(mixed,/^24 strawberries · Juice of 1 lemon <span class="amount-as-written">as written<\/span> · Salt, to taste <span class="amount-servings-hint">\(for 12\)<\/span>$/);
  const step=stepContextHTML({ingredients:['1 filling strip (50 g)'],video:{url:'https://example.com/a.mp4'}},{servings:cook(3,6)});
  assert.match(step,/aria-label="Amounts for this step"/,'no "for N servings" label when nothing was scaled');
});

test('reserved dressing is a batch amount and scales with the dressing',()=>{
  assert.equal(show(scaleAmount('2 tbsp reserved dressing',3)),'6 tbsp reserved dressing');
  for(const line of ['1/3 cup batter per pancake','1 1/2 tbsp batter','1 filling strip (50 g)','Just under 1 tbsp batter'])
    assert.equal(scaleAmount(line,3).reason,'per-portion',line);
});

test('shopping list lines and the matching step lines agree at 3×',()=>{
  const at=(line,factor=3)=>show(scaleAmount(line,factor));
  assert.equal(at('3 tbsp olive oil for the marinade; 1 tbsp for pasta'),'9 tbsp olive oil for the marinade; 3 tbsp for pasta');
  assert.deepEqual([at('3 tbsp olive oil'),at('1 tbsp olive oil')],['9 tbsp olive oil','3 tbsp olive oil']);
  assert.equal(at('1 lemon: 1 tsp juice and 1 tsp zest'),'3 lemons: 1 tbsp juice and 1 tbsp zest');
  assert.deepEqual([at('1 tsp lemon juice'),at('1 tsp lemon zest')],['1 tbsp lemon juice','1 tbsp lemon zest']);
  // The ratio note stays; list and step say the same.
  assert.equal(at('1 bunch spring onions (note: 3 per 4 servings)'),'3 bunches spring onions (note: 3 per 4 servings)');
  assert.equal(at('1 bunch spring onions'),'3 bunches spring onions');
  assert.equal(at('1 bunch spring onions (note: 3 per 4 servings)',1/4),'1 bunch spring onions (note: 3 per 4 servings) ≈');
  assert.equal(at('1 bunch spring onions',5/4),'2 bunches spring onions ≈');
  assert.equal(at('1 bunch spring onions (note: 3 per 4 servings)',5/4),'2 bunches spring onions (note: 3 per 4 servings) ≈');
  assert.equal(at('1 1/2 tsp salt (1 tsp pasta water + 1/2 tsp sauce)'),'1½ tbsp salt (1 tbsp pasta water + 1½ tsp sauce)');
  assert.deepEqual([at('1 tsp salt'),at('1/2 tsp salt')],['1 tbsp salt','1½ tsp salt']);
  assert.equal(at('1 lemon (2 tsp juice and 1 tsp zest)'),'3 lemons (2 tbsp juice and 1 tbsp zest)');
  assert.equal(at('2 tsp lemon juice'),'2 tbsp lemon juice');
  // One cauliflower, so its weight is the whole amount.
  assert.equal(at('1 small cauliflower (12 oz)',1.5),'2 small cauliflowers (18 oz) ≈');
  assert.equal(at('1 small cauliflower (12 oz)',.5),'1 small cauliflower (6 oz) ≈');
  // A weight after MORE than one thing could be each or all: kept.
  assert.equal(scaleAmount('2 chicken breasts (400 g)',2).reason,'other-numbers');
  // Number words ("two", "one") keep the line, and Shop & prep says it is for the recipe's servings.
  assert.equal(scaleAmount('3 × 400 g cans beans: keep the liquid from two; rinse one',2).reason,'other-numbers');
  const beans=scaledIngredient('3 × 400 g cans beans: keep the liquid from two; rinse one',choice(12,6));
  assert.equal(beans.tag,'as written · for 6');
  assert.equal(scaledIngredient('Salt, to taste',choice(12,6)).tag,'as written');
});

test('coarse fractions: a scaled spoon or pound amount moves the right way and never snaps back to the recipe amount while a finer unit exists',()=>{
  const cases=[
    ['1/3 cup grated Parmesan',10/8,'6½ tbsp grated Parmesan ≈'],
    ['1/3 cup rice vinegar',10/8,'6½ tbsp rice vinegar ≈'],
    ['1/3 cup rice vinegar',7/8,'4½ tbsp rice vinegar ≈'],
    ['1/4 cup tomato purée',10/6,'6½ tbsp tomato purée ≈'],
    ['1 lb short pasta',7/8,'14 oz short pasta'],
    ['1 tbsp olive oil',7/8,'2½ tsp olive oil ≈'],
    ['1 1/4 lb mushrooms, thinly sliced',.5,'10 oz mushrooms, thinly sliced'],
  ];
  for(const [line,factor,expected] of cases)assert.equal(show(scaleAmount(line,factor)),expected,`${line} ×${factor}`);
  // Across every recipe: cups and tablespoons within 10%, pounds within 10%, and never the base amount.
  for(const recipe of offered){
    const base=parseServings(recipe.servings).base;
    for(const line of [...recipe.ingredients,...recipe.steps.flatMap(step=>step.ingredients||[])])for(let servings=1;servings<=12;servings++){
      if(servings===base)continue;
      const factor=servings/base,result=scaleAmount(line,factor);if(!result.scaled)continue;
      const before=leadingQuantity(line),after=leadingQuantity(result.text);
      if(!['tsp','ounce'].includes(before.base)||before.high!==null)continue;
      const exact=before.value*factor,error=Math.abs(after.value-exact)/exact;
      if(after.base==='tsp'&&after.unit!=='tsp')assert.ok(error<=.1+1e-9,`${line} ×${factor} → ${result.text}`);
      if(after.base==='tsp'&&after.unit!=='tsp'||/\blbs?\b/.test(line))assert.notEqual(after.value,before.value,`${line} ×${factor} → ${result.text} is the recipe amount`);
    }
  }
});

test('measuring spoons: teaspoons use ⅛ ¼ ½ ¾, tablespoons whole or ½; no ⅓ tsp, ⅔ tsp or ¾ tbsp',()=>{
  assert.equal(show(scaleAmount('1/4 tsp black pepper',12/8)),'½ tsp black pepper ≈');
  assert.equal(show(scaleAmount('1/2 tsp salt',3/4)),'¼ tsp salt ≈');
  assert.equal(show(scaleAmount('1/2 tsp salt',5/4)),'¾ tsp salt ≈');
  assert.equal(show(scaleAmount('1/2 tsp salt',11/4)),'1½ tsp salt ≈');
  assert.equal(show(scaleAmount('1 tbsp olive oil',3/4)),'2¼ tsp olive oil');
  for(const recipe of offered){
    const base=parseServings(recipe.servings).base;
    for(const line of [...recipe.ingredients,...recipe.steps.flatMap(step=>step.ingredients||[])])for(let servings=1;servings<=12;servings++){
      const result=scaleAmount(line,servings/base);if(!result.scaled)continue;
      assert.doesNotMatch(result.text,/[⅓⅔]\s*(?:tsp|teaspoons?)\b|[¼¾⅓⅔⅛]\s*(?:tbsp|tablespoons?)\b/,`${line} at ${servings} → ${result.text}`);
    }
  }
});

test('grams and ml: nearest 1 from 10 to 100, nearest 5 from 100, and any rounding is marked',()=>{
  const cases=[
    ['15 g sugar',5/6,'13 g sugar ≈'],['15 g sugar',7/6,'18 g sugar ≈'],['80 g milk',1/6,'13 g milk ≈'],
    ['50 ml rice vinegar',1/4,'13 ml rice vinegar ≈'],['250 g raw salmon',.5,'125 g raw salmon'],['125 ml mirin',.5,'63 ml mirin ≈'],
    ['450 g rice (2 1/2 cups)',.5,'225 g rice (1¼ cups)'],['500 g plain yogurt',1/3,'165 g plain yogurt ≈'],['125 ml mirin',1/3,'42 ml mirin ≈'],
  ];
  for(const [line,factor,expected] of cases)assert.equal(show(scaleAmount(line,factor)),expected,`${line} ×${factor}`);
});

test('parts of a thing (⅓ cucumber) round UP to a kitchen fraction, like whole things',()=>{
  assert.equal(show(scaleAmount('1/3 zucchini',.5)),'¼ zucchini ≈');
  assert.equal(show(scaleAmount('1/4 eggplant',7/2)),'1 eggplant ≈');
  assert.equal(show(scaleAmount('1/3 cucumber',1/4)),'⅛ cucumber ≈');
  assert.equal(show(scaleAmount('1/3 cucumber',5/4)),'½ cucumber ≈');
  assert.equal(show(scaleAmount('1/2 red onion',7/8)),'½ red onion ≈');
  for(const [line,factor] of [['1/3 zucchini',.5],['1/3 cucumber',.25],['1/2 red onion',.875],['1/4 eggplant',3.5]])
    assert.ok(leadingQuantity(scaleAmount(line,factor).text).value>=leadingQuantity(line).value*factor-1e-9,line);
});

test('exact steps up to a larger unit',()=>{
  const cases=[['4 tbsp plain flour',3,'¾ cup plain flour'],['5 tbsp soy sauce',3,'15 tbsp soy sauce'],['2 tsp salt',3,'2 tbsp salt'],
    ['16 oz asparagus',3,'3 lb asparagus'],['900 g rice',3,'2.7 kg rice'],['540 g water',2,'1080 g water']];
  for(const [line,factor,expected] of cases)assert.equal(show(scaleAmount(line,factor)),expected,`${line} ×${factor}`);
});

test('parser: a container after a bracketed size is the counted word; a range takes its plural from its upper end',()=>{
  assert.equal(scaleAmount('1 (14 oz) can tomatoes',2).text,'2 (14 oz) cans tomatoes');
  assert.equal(scaleAmount('1 1/2-2 cups stock',.5).text,'¾-1 cup stock');
  assert.equal(scaleAmount('1-2 eggs',2).text,'2-4 eggs');
});

test('eggs rounded up in a mix: the servings notes say so and name where eggs stay whole',()=>{
  const html=servingsStepperHTML(waffles,choice(7,6));
  assert.match(html,/Eggs are rounded up to whole eggs \(1 egg → 2 eggs\), so a batter or mix will not match the recipe’s proportions\. Eggs stay whole at 6 or 12 servings\./);
  assert.doesNotMatch(servingsStepperHTML(waffles,choice(12,6)),/Eggs are rounded/,'exact at 12');
  assert.match(servingsStepperHTML(meringues,choice(1,8)),/4 large egg whites → 1 large egg white\).*Eggs stay whole at 2, 4, 6, 8, 10 or 12 servings/);
  assert.doesNotMatch(servingsStepperHTML(noodleBowl,choice(3,2)),/Eggs/);
});

test('recipe pages during a cook in progress say who the amounts are for',()=>{
  const same=servingsStepperHTML(waffles,choice(3,6,{cookServings:3}));
  assert.match(same,/Your cook in progress is for 3 servings\./);
  const other=servingsStepperHTML(waffles,choice(5,6,{cookServings:3}));
  assert.match(other,/Your cook in progress is for 3 servings\. Starting again begins a new cook for 5\./);
});

test('Prep wording is true: notes vs early steps, informational notes are not ticks, overnight work is named',()=>{
  const html=shopPrepHTML(wraps,{checkedIngredients:[]},{servings:choice(4,4)});
  assert.match(html,/early recipe steps that need no heat or timer/);
  assert.match(html,/the glasses still show these steps: press Done when you reach them/);
  assert.match(html,/<ul class="prep-info" aria-label="Recipe notes"><li>There is no step for warming the wraps\.<\/li><\/ul>/);
  assert.doesNotMatch(html,/data-index="d2"/,'information is not a tick');
  assert.match(html,/data-index="d0"/);assert.match(html,/data-index="d1"/);
  assert.match(html,/<strong>Prepare the vegetables<\/strong> <span class="prep-source">Recipe step 2<\/span>/);
  assert.match(html,/aria-label="0 of 4 prep items ticked"/);
  assert.equal(prepPlan(overnightBuns).notes.find(note=>note.text==='Includes an overnight chill.')?.task,false);
  assert.match(shopPrepHTML(overnightBuns,{checkedIngredients:[]},{servings:choice(6,6)}),/Steps 1–7 \(Weigh the flour … Refrigerate overnight\) lead up to the overnight rest\./);
  const none=shopPrepHTML({...wraps,description:'',steps:[{text:'Heat the oil in a pan.',timerLabel:'Heat the oil'}]},{checkedIngredients:[]},{servings:choice(4,4)});
  assert.match(none,/Mise found no steps it can safely list ahead for this recipe\. See the steps for details\./);
});

test('phone text sizes: notes and prep text at least 14 px, tags at least 12 px',()=>{
  const css=readFileSync(new URL('../web/kitchen.css',import.meta.url),'utf8');
  const size=selector=>{const rule=css.split('}').find(part=>part.split('{')[0].split(',').map(item=>item.trim()).includes(selector));if(!rule)return null;const match=rule.match(/font-size:(\d*\.?\d+)(px|rem)/);return match?Number(match[1])*(match[2]==='rem'?16:1):null;};
  for(const selector of ['.servings-notes p','.shop-prep .form-help','.prep-text','.prep-source'])assert.ok(size(selector)>=14,`${selector}: ${size(selector)}px`);
  assert.ok(size('.amount-tag')>=12,`.amount-tag: ${size('.amount-tag')}px`);
});
