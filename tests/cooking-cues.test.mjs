import test from 'node:test';
import assert from 'node:assert/strict';
import {instructionCopy,stepContextHTML} from '../web/cooking-cues.js';

test('instruction copy keeps every source sentence and warning',()=>{
  const step={text:'Toast the oats in a dry pan. Set aside 1 tbsp.',checkpoint:'Take the pan off the heat at once if it smokes.'};
  assert.equal(instructionCopy(step),`${step.text} ${step.checkpoint}`);
  assert.equal(instructionCopy(step,{waiting:true}),step.checkpoint);
});

test('rendering escapes recipe content',()=>{
  const html=stepContextHTML({text:'Stir <slowly> & serve.',ingredients:['1 tbsp <sauce>'],checkpoint:null});
  assert.match(html,/1 tbsp &lt;sauce&gt;/);
  assert.match(html,/Stir &lt;slowly&gt; &amp; serve/);
  assert.doesNotMatch(html,/cue-label|current-check|<sauce>|>Use</);
});
