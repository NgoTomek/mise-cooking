import test from 'node:test';
import assert from 'node:assert/strict';
import {completeStep, remainingSeconds, newTimer, clockLabel} from '../web/state.js';
test('elapsed time recomputes after a suspended view, without negative counters',()=>{
  const timer=newTimer('recipe',2,'Pasta',60,1000);
  assert.equal(remainingSeconds(timer,30000),31);
  assert.equal(remainingSeconds(timer,90000),0);
  assert.equal(timer.status,'running');
  assert.equal(clockLabel(3601),'60:01');
});
test('explicit completion affects only the chosen recipe and step timer',()=>{
  const state={recipes:{a:{stepIndex:1,completed:[0],checkedIngredients:[1]}},timers:[{recipeId:'a',stepIndex:1,status:'due'},{recipeId:'a',stepIndex:2,status:'running'},{recipeId:'b',stepIndex:1,status:'running'}]};
  completeStep(state,'a',1,4);
  assert.deepEqual(state.recipes.a,{stepIndex:2,completed:[0,1],checkedIngredients:[1]});
  assert.deepEqual(state.timers.map(t=>t.status),['dismissed','running','running']);
  completeStep(state,'a',1,4);
  assert.deepEqual(state.recipes.a.completed,[0,1]);
});
