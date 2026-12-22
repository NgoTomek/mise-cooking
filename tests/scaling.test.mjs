import test from 'node:test';
import assert from 'node:assert/strict';
import {scaleAmount, parseServings, cookServings, textHasNumbers, leadingQuantity, clampServings, REASON_TEXT} from '../web/scaling.js';
import {createCook} from '../web/guided.js';
import {stepContextHTML, amountLineHTML} from '../web/cooking-cues.js';
import {bundled, fixtures, byId} from './fixtures/load.mjs';

const recipes=[...bundled,...fixtures];
const amountStrings=[...new Set(recipes.flatMap(recipe=>[...recipe.ingredients,...recipe.steps.flatMap(step=>step.ingredients||[])]))];
const FACTORS=[.5,.75,1.25,1.5,2,2.5,3];
const TEMPERATURE_OR_TIME=/°|\bdegrees?\b|\b\d+(?:\s*[–-]\s*\d+)?\s*(?:secs?|seconds?|mins?|minutes?|hrs?|hours?)\b/i;

test('every amount string in the catalogue scales or stays verbatim, at 0.5x–3x and every servings choice',()=>{
  let checks=0;
  for(const recipe of recipes){
    const base=parseServings(recipe.servings);
    const factors=[...FACTORS,...(base.available?Array.from({length:12},(_,i)=>(i+1)/base.base):[])];
    const lines=[...recipe.ingredients,...recipe.steps.flatMap(step=>step.ingredients||[])];
    for(const line of lines)for(const factor of factors){
      const result=scaleAmount(line,factor);checks++;
      assert.equal(result.original,line);
      if(Math.abs(factor-1)<1e-9){assert.equal(result.text,line);assert.equal(result.scaled,false);continue;}
      if(!result.scaled){
        assert.equal(result.text,line,`verbatim means unchanged: ${line}`);
        assert.ok(REASON_TEXT[result.reason],`a verbatim line gives a reason: ${line}`);
        continue;
      }
      assert.equal(result.reason,null);
      const before=leadingQuantity(line),after=leadingQuantity(result.text);
      assert.ok(before&&after,`the scaled line still starts with a quantity: ${line} → ${result.text}`);
      assert.equal(after.base,before.base,`same kind of unit: ${line} → ${result.text}`);
      const exact=before.value*factor;
      if(['count','count-unit'].includes(before.base)&&Number.isInteger(before.value)){
        // Whole things are rounded UP to whole things, and flagged when changed.
        assert.ok(Number.isInteger(after.value)&&after.value>=exact-1e-9&&after.value<exact+1,`${line} ×${factor} → ${result.text}`);
        const changed=Math.abs(after.value-exact)>1e-9||(before.high!==null&&Math.abs((after.high??after.value)-before.high*factor)>1e-9);
        assert.equal(result.rounded,changed,`rounded flag: ${line} ×${factor}`);
      }else{
        // Grams and ml: half the rounding step. Cups and tablespoons within 10%
        // (else shown one unit down); teaspoons on ⅛ ¼ ½ ¾ (up to ⅓ off below
        // 1 tsp); parts of a thing round UP to the next kitchen fraction.
        const off=Math.abs(after.value-exact)/exact;
        if(after.base==='metric')assert.ok(Math.abs(after.value-exact)<=(exact<10?.25:exact<100?.5:2.5)+1e-9,`${line} ×${factor} → ${result.text}`);
        else if(after.base==='count')assert.ok(after.value>=exact-1e-9&&after.value-exact<=.25+1e-9,`${line} ×${factor} → ${result.text}`);
        else if(after.base==='tsp')assert.ok(off<=(after.unit!=='tsp'?.1:exact<1?.34:.15)+1e-9||after.value===1/8,`${line} ×${factor} → ${result.text} (${after.value} vs ${exact})`);
        else assert.ok(off<=.26,`${line} ×${factor} → ${result.text} (${after.value} vs ${exact})`);
      }
    }
  }
  assert.ok(checks>1500,`${checks} scalings checked`);
});

test('temperatures, times, sizes, percentages, pinches and to-taste lines are never scaled',()=>{
  for(const line of amountStrings.filter(text=>TEMPERATURE_OR_TIME.test(text)))for(const factor of FACTORS)
    assert.equal(scaleAmount(line,factor).scaled,false,line);
  const never={
    'Preheat to 200°C':'temperature','180 °C oil':'temperature','Bake 20 minutes':'time','2 min on each side':'time',
    '9 cm long':'size','23 cm cake tin':'size','1 in Ginger, fresh':'size','20% fat mince':'percentage',
    '1 pinch salt':'pinch-dash','2 dashes bitters':'pinch-dash','Salt, to taste':'to-taste','Crusty bread, to serve':'to-taste',
    'Oil for frying, as needed':'as-needed','Vegetable oil, as needed (at least 3 tbsp)':'as-needed',
    'Juice of 1 lemon':'no-leading-quantity','Just under 1 tbsp batter':'per-portion','1/3 cup batter per pancake':'per-portion',
    '3 × 400 g cans beans: keep the liquid from two; rinse one':'other-numbers',
  };
  for(const [line,reason] of Object.entries(never))for(const factor of FACTORS){
    const result=scaleAmount(line,factor);
    assert.deepEqual([result.scaled,result.text,result.reason],[false,line,reason],line);
  }
});

test('leading quantity forms: integers, decimals, unicode and ascii fractions, mixed numbers, ranges, multipliers',()=>{
  const cases=[
    ['2 tbsp oil',2,'¼ cup oil'],['2 tbsp oil',1.5,'3 tbsp oil'],['0.5 kg flour',2,'1 kg flour'],['2.5 g yeast',2,'5 g yeast'],
    ['½ cup milk',2,'1 cup milk'],['1½ tbsp oil',2,'3 tbsp oil'],['1 1/2 cups water',2,'3 cups water'],['¼ tsp salt',2,'½ tsp salt'],
    ['2-3 cloves garlic',2,'4-6 cloves garlic'],['2–3 spring onions',2,'4–6 spring onions'],['2 to 3 eggs',.5,'1 to 2 eggs'],
    ['3 × 15 oz cans tomatoes',2,'6 × 15 oz cans tomatoes'],['2 x 400 g tins chickpeas',1.5,'3 x 400 g tins chickpeas'],
    ['1 can (400 g) coconut milk',2,'2 cans (400 g) coconut milk'],['450 g rice (2 1/2 cups)',2,'900 g rice (5 cups)'],
    ['125 ml mirin, plus 1 tbsp for brushing',2,'250 ml mirin, plus 2 tbsp for brushing'],['1 1/4 cups 2% milk',2,'2½ cups 2% milk'],
    ['1 egg, lightly beaten',2,'2 eggs, lightly beaten'],['8 basil leaves, chopped',1/8,'1 basil leaf, chopped'],['3 Tomatoes',1/3,'1 Tomato'],
    ['16 strawberries',1/16,'1 strawberry'],['1 bunch radishes',2,'2 bunches radishes'],['2 lbs potatoes',.5,'1 lb potatoes'],
  ];
  for(const [line,factor,expected] of cases)assert.equal(scaleAmount(line,factor).text,expected,`${line} ×${factor}`);
});

test('friendly rounding: kitchen fractions for spoons and cups, sensible grams and ml, whole counts rounded up',()=>{
  assert.equal(scaleAmount('1/3 cup rice vinegar',.5).text,'2½ tbsp rice vinegar','a small cup amount reads in tablespoons');
  assert.equal(scaleAmount('1/2 tbsp sugar',.5).text,'¾ tsp sugar','a small tablespoon amount reads in teaspoons');
  assert.equal(scaleAmount('1 1/2 tsp salt',1.5).text,'2¼ tsp salt');
  assert.equal(scaleAmount('3 g baking soda',1.5).text,'4.5 g baking soda','under 10 g: nearest 0.5');
  assert.equal(scaleAmount('15 g sugar',1.5).text,'23 g sugar','under 100 g: nearest 1');
  assert.equal(scaleAmount('125 ml mirin',.5).text,'63 ml mirin');
  assert.equal(scaleAmount('450 g short-grain rice',1.5).text,'675 g short-grain rice','100 g and over: nearest 5');
  const eggs=scaleAmount('3 large eggs',.5);
  assert.deepEqual([eggs.text,eggs.rounded],['2 large eggs',true],'1.5 eggs round up to 2, flagged');
  const exact=scaleAmount('4 large eggs',.5);
  assert.deepEqual([exact.text,exact.rounded],['2 large eggs',false]);
  assert.equal(scaleAmount('1/2 medium onion',3).text,'1½ medium onions','a fractional count stays a kitchen fraction');
  assert.equal(scaleAmount('1 1/4 cups water',.5).rounded,true,'⅝ cup is shown as ⅔ and flagged');
});

// Reviewed representative table (×2 and ×0.5). "≈" marks a rounded amount;
// "= reason" marks a line kept exactly as written.
const SNAPSHOT=[
  ['1/3 cup sesame seeds','⅔ cup sesame seeds','2½ tbsp sesame seeds ≈'],
  ['1 2/3 cups broccoli','3⅓ cups broccoli','¾ cup broccoli ≈'],
  ['1 can (125 g) tuna in oil','2 cans (125 g) tuna in oil','1 can (125 g) tuna in oil ≈'],
  ['3.5 oz tofu','7 oz tofu','1¾ oz tofu'],
  ['1/2 medium onion','1 medium onion','¼ medium onion'],
  ['450 g short-grain rice (2 1/2 cups)','900 g short-grain rice (5 cups)','225 g short-grain rice (1¼ cups)'],
  ['540 g water for the rice','1080 g water for the rice','270 g water for the rice'],
  ['10.5 oz silken tofu, drained','21 oz silken tofu, drained','5¼ oz silken tofu, drained'],
  ['2–3 spring onions','4–6 spring onions','1–2 spring onions ≈'],
  ['2/3 cup (100 g) daikon, sliced','1⅓ cups (200 g) daikon, sliced','⅓ cup (50 g) daikon, sliced'],
  ['125 ml mirin, plus 1 tbsp for brushing','250 ml mirin, plus 2 tbsp for brushing','63 ml mirin, plus ½ tbsp for brushing ≈'],
  ['4 snow peas','8 snow peas','2 snow peas'],
  ['3 hard-boiled eggs (optional)','6 hard-boiled eggs (optional)','2 hard-boiled eggs (optional) ≈'],
  ['3 garlic cloves, minced','6 garlic cloves, minced','2 garlic cloves, minced ≈'],
  ['3 × 400 g cans beans: keep the liquid from two; rinse one','= other-numbers','= other-numbers'],
  ['1 small cauliflower (12 oz)','2 small cauliflowers (1½ lb)','1 small cauliflower (6 oz) ≈'],
  ['1 lb short pasta','2 lb short pasta','½ lb short pasta'],
  ['1 1/2 tsp kosher salt, plus extra to taste','1 tbsp kosher salt, plus extra to taste','¾ tsp kosher salt, plus extra to taste'],
  ['3 tbsp olive oil for the marinade; 1 tbsp for pasta','6 tbsp olive oil for the marinade; 2 tbsp for pasta','1½ tbsp olive oil for the marinade; ½ tbsp for pasta'],
  ['8 basil leaves, chopped','16 basil leaves, chopped','4 basil leaves, chopped'],
  ['1 1/4 cups 2% milk','2½ cups 2% milk','⅔ cup 2% milk ≈'],
  ['1/3 cup batter per pancake','= per-portion','= per-portion'],
  ['1 bunch spring onions (note: 3 per 4 servings)','2 bunches spring onions (note: 3 per 4 servings)','1 bunch spring onions (note: 3 per 4 servings) ≈'],
  ['1 1/4 lb mushrooms, thinly sliced','2½ lb mushrooms, thinly sliced','10 oz mushrooms, thinly sliced'],
  ['15 g sugar','30 g sugar','7.5 g sugar'],
  ['3 g baking soda','6 g baking soda','1.5 g baking soda'],
  ['1 pinch salt','= pinch-dash','= pinch-dash'],
  ['1 1/2 tbsp batter','= per-portion','= per-portion'],
  ['1 cup double/heavy cream','2 cups double/heavy cream','½ cup double/heavy cream'],
  ['2 cloves garlic, minced','4 cloves garlic, minced','1 clove garlic, minced'],
  ['Salt, to taste','= to-taste','= to-taste'],
  ['Vegetable oil, as needed (at least 3 tbsp)','= as-needed','= as-needed'],
  ['Juice of 1 lemon','= no-leading-quantity','= no-leading-quantity'],
  ['1/2 tbsp sugar','1 tbsp sugar','¾ tsp sugar'],
  ['2 (6 oz) Salmon fillets, skin-on','4 (6 oz) Salmon fillets, skin-on','1 (6 oz) Salmon fillet, skin-on'],
  ['1 in Ginger, fresh','= size','= size'],
];
test('representative scaling table',()=>{
  const show=result=>result.scaled?result.text+(result.rounded?' ≈':''):`= ${result.reason}`;
  assert.deepEqual(SNAPSHOT.map(([line])=>[line,show(scaleAmount(line,2)),show(scaleAmount(line,.5))]),SNAPSHOT);
});

test('catalogue coverage: how many bundled amount lines scale and which stay as written',()=>{
  const lines=[...new Set(bundled.flatMap(recipe=>recipe.ingredients))];
  const verbatim=lines.filter(line=>!scaleAmount(line,2).scaled);
  const byReason={};for(const line of verbatim)(byReason[scaleAmount(line,2).reason] ||= []).push(line);
  assert.equal(lines.length,80);
  assert.deepEqual(byReason,{'size':['1 in Ginger, fresh'],'to-taste':['To serve Maple syrup']});
});

test('base servings: plain numbers, ranges use the lower bound and say so, anything else is unavailable',()=>{
  assert.deepEqual(parseServings('2'),{available:true,base:2,note:null});
  assert.deepEqual(parseServings(4),{available:true,base:4,note:null});
  assert.deepEqual(parseServings('2-3'),{available:true,base:2,note:'Based on 2 servings (the recipe says 2–3).'});
  assert.equal(parseServings('2–3 servings').base,2);
  for(const value of ['','1 demo','a crowd',null,'0','24'])assert.equal(parseServings(value).available,false,String(value));
  assert.match(parseServings('24').reason,/up to 12/);
  assert.match(parseServings('1 demo').reason,/not a plain number/);
  for(const recipe of recipes)assert.equal(parseServings(recipe.servings).available,recipe.id!=='cookies',`${recipe.id}: only the 24 cookies are above the 12-serving limit`);
  assert.deepEqual([clampServings(0),clampServings(13),clampServings(4)],[1,12,4]);
});

test('a cook snapshots its servings; older cooks and cooks without servings are unchanged',()=>{
  const recipe=byId['stirfry'];
  const plain=createCook(recipe,1000),scaled=createCook(recipe,1000,{servings:4,baseServings:2});
  assert.equal('servings' in plain,false);assert.equal('baseServings' in plain,false);
  assert.deepEqual([scaled.servings,scaled.baseServings],[4,2]);
  assert.deepEqual(scaled.steps,plain.steps.map((step,index)=>({...step})),'the step snapshot itself is not rewritten');
  assert.deepEqual(scaled.steps.map(step=>step.plannedSeconds),recipe.steps.map(step=>step.timerSeconds||null),'timers never change');
  assert.equal(cookServings(plain),null);
  assert.deepEqual(cookServings(scaled),{servings:4,base:2,factor:2,scaled:true});
  assert.equal(cookServings({...scaled,servings:2}).scaled,false);
  for(const bad of [{servings:0,baseServings:2},{servings:13,baseServings:2},{servings:2.5,baseServings:2},{servings:4}])
    assert.throws(()=>createCook(recipe,1000,bad),/Servings/);
});

test('glasses amount line: scaled with a small (for N) hint only when the scale is not 1',()=>{
  const step={index:0,text:'Toast.',video:{url:'https://example.com/a.mp4'},ingredients:['1/3 cup sesame seeds','Salt, to taste']};
  const plain=stepContextHTML(step);
  assert.match(plain,/1\/3 cup sesame seeds · Salt, to taste<\/p>/);
  assert.doesNotMatch(plain,/for \d/);
  assert.equal(stepContextHTML(step,{servings:null}),plain);
  assert.equal(stepContextHTML(step,{servings:{servings:2,base:2,factor:1,scaled:false}}),plain,'same servings: exactly as before');
  const four=stepContextHTML(step,{servings:{servings:4,base:2,factor:2,scaled:true}});
  assert.match(four,/⅔ cup sesame seeds · Salt, to taste <span class="amount-servings-hint">\(for 4\)<\/span>/);
  assert.match(amountLineHTML({ingredients:['3 garlic cloves']},{servings:3,base:2,factor:1.5,scaled:true}),/^≈5 garlic cloves/);
});

test('instruction text is never scaled; numbers in it are detectable for the Details note',()=>{
  assert.equal(textHasNumbers('Toast the oats. Reserve 1 tbsp.'),true);
  assert.equal(textHasNumbers('Toss with the vegetables.'),false);
  assert.equal(textHasNumbers('Spread 1½ tbsp filling.'),true);
});
