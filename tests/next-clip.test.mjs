import test from 'node:test';
import assert from 'node:assert/strict';
import {createCook, startCookStep, finishCookStep, confirmCookHandoff, nextCookClip, presentCookIndex} from '../web/guided.js';

const done = (cook, index, at) => finishCookStep(startCookStep(cook, index, at), index, at + 1);
const clip = name => ({url: `https://example.com/${name}.mp4`, startSeconds: 0, endSeconds: null});

test('sequential: the next unstarted step with a clip is predicted, never the one on screen', () => {
  let cook = createCook({steps: [
    {text: 'Wash.', video: clip('a')},
    {text: 'Chop.', video: clip('a')},
    {text: 'Rest.'},
    {text: 'Fry.', video: clip('c')},
  ]}, 0);
  const before = structuredClone(cook);
  assert.equal(nextCookClip(cook, 10).url, 'https://example.com/c.mp4', 'Same clip and no clip are skipped');
  assert.deepEqual(cook, before, 'Predicting never changes the cook');
  cook = done(done(done(cook, 0, 10), 1, 20), 2, 30);
  assert.equal(nextCookClip(cook, 40), null, 'Nothing is left to warm on the last clip');
  cook = done(cook, 3, 50);
  assert.equal(nextCookClip(cook, 60), null, 'A finished cook warms nothing');
  assert.equal(nextCookClip(null, 60), null);
});

const parallel = () => ({flowVersion: 2, steps: [
  {text: 'Broccoli in.', timerLabel: 'Broccoli', background: true, timerSeconds: 45, checkpoint: 'Add peas.',
    handoffTo: 2, startLabel: 'Broccoli in', video: clip('broccoli')},
  {text: 'Mix dressing.', afterStart: [0], video: clip('dressing')},
  {text: 'Add peas.', timerLabel: 'Peas', background: true, timerSeconds: 10, checkpoint: 'Lift out.',
    dependsOn: [0], startLabel: 'Peas in', video: clip('peas')},
  {text: 'Serve.', dependsOn: [1, 2], video: clip('serve')},
]});

test('parallel: a pending handoff target comes first; once it is on screen the next plan step follows', () => {
  let cook = startCookStep(createCook(parallel(), 0), 0, 1000);
  assert.equal(presentCookIndex(cook, 2000), 1);
  assert.equal(nextCookClip(cook, 2000).url, 'https://example.com/peas.mp4', 'The handoff target is warmed before it is due');
  assert.equal(presentCookIndex(cook, 46000), 2);
  assert.equal(nextCookClip(cook, 46000).url, 'https://example.com/dressing.mp4', 'Due, the handoff is on screen; the next unstarted step is warmed');
  cook = confirmCookHandoff(cook, 0, 2, 47000);
  assert.equal(nextCookClip(cook, 47000).url, 'https://example.com/serve.mp4', 'Started food is never predicted');
});

test('the prediction ignores steps that already started or finished and only reads the cook', () => {
  let cook = createCook(parallel(), 0);
  cook = finishCookStep(startCookStep(cook, 0, 10), 0, 20);
  const before = structuredClone(cook);
  const predicted = nextCookClip(cook, 30);
  assert.notEqual(predicted.url, 'https://example.com/broccoli.mp4');
  assert.deepEqual(cook, before);
  assert.throws(() => nextCookClip(cook, NaN), TypeError);
});
