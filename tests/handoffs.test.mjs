import test from 'node:test';
import assert from 'node:assert/strict';
import {createCook, startCookStep, finishCookStep, readyCookSteps, timingFor,
  activeCookIndex, cookingHandoff, presentCookIndex, confirmCookHandoff, orderedCookSteps} from '../web/guided.js';
import {noodleBowl} from './fixtures/load.mjs';

const recipe = () => ({flowVersion: 2, steps: [
  {text: 'Put broccoli in.', timerLabel: 'Broccoli', background: true, timerSeconds: 45,
    checkpoint: 'Add peas after 45 seconds.', handoffTo: 1, startLabel: 'Broccoli in'},
  {text: 'Add peas.', timerLabel: 'Peas', background: true, timerSeconds: 10,
    checkpoint: 'Lift out after 10–15 seconds.', dependsOn: [0], handoffTo: 2, startLabel: 'Peas in'},
  {text: 'Lift out and cool.', timerLabel: 'Lift out', dependsOn: [1], startLabel: 'Vegetables out'},
  {text: 'Simmer another pot.', background: true, timerSeconds: 300, checkpoint: 'Check texture.'},
]});

test('due handoff changes presentation only and keeps every food clock running', () => {
  const cook = startCookStep(createCook(recipe(), 0), 0, 1000);
  const before = structuredClone(cook);
  assert.deepEqual(cookingHandoff(cook, 45999), {fromIndex: 0, toIndex: 1, due: false, remainingSeconds: 1});
  assert.equal(presentCookIndex(cook, 45999), activeCookIndex(cook));
  assert.deepEqual(cookingHandoff(cook, 46000), {fromIndex: 0, toIndex: 1, due: true, remainingSeconds: 0});
  assert.equal(presentCookIndex(cook, 46000), 1);
  assert.equal(presentCookIndex(cook, 90000), 1);
  assert.equal(timingFor(cook.steps[0], 90000).deadline, 46000);
  assert.equal(cook.steps[1].startedAt, null);
  assert.deepEqual(cook, before);
});

test('late physical confirmation closes the old phase and starts the next timer now', () => {
  let cook = startCookStep(createCook(recipe(), 0), 0, 1000);
  cook = startCookStep(cook, 3, 2000);
  const before = structuredClone(cook);
  const next = confirmCookHandoff(cook, 0, 1, 90000);
  assert.equal(next.steps[0].completedAt, 90000);
  assert.equal(next.steps[1].startedAt, 90000);
  assert.equal(next.steps[1].completedAt, null);
  assert.equal(timingFor(next.steps[1], 90000).deadline, 100000);
  assert.equal(timingFor(next.steps[0], 90000).overdueSeconds, 44);
  assert.equal(next.steps[3], cook.steps[3]);
  assert.equal(timingFor(next.steps[3], 90000).deadline, 302000);
  assert.deepEqual(cook, before);
  assert.equal(confirmCookHandoff(next, 0, 1, 95000), next);
  assert.equal(confirmCookHandoff(next, 0, 2, 95000), next);
  assert.equal(confirmCookHandoff(next, -1, 1, 95000), next);
});

test('early confirmations record actual actions without claiming food is cooled', () => {
  let cook = startCookStep(createCook(recipe(), 0), 0, 1000);
  cook = confirmCookHandoff(cook, 0, 1, 31000);
  assert.equal(timingFor(cook.steps[1], 31000).deadline, 41000);
  cook = confirmCookHandoff(cook, 1, 2, 39000);
  assert.equal(cook.steps[1].completedAt, 39000);
  assert.equal(cook.steps[2].startedAt, 39000);
  assert.equal(cook.steps[2].completedAt, null);
  assert.equal(presentCookIndex(cook, 50000), 2);
  assert.equal(cookingHandoff(cook, 50000), null);
  assert.equal(finishCookStep(cook, 2, 55000).steps[2].completedAt, 55000);
});

test('handoffs respect other preparation dependencies and foreground work', () => {
  const source = recipe();
  source.steps.push({text: 'Ready bowl.'});
  source.steps[1].dependsOn.push(4);
  let cook = startCookStep(createCook(source, 0), 0, 1000);
  assert.equal(cookingHandoff(cook, 50000), null);
  assert.equal(confirmCookHandoff(cook, 0, 1, 50000), cook);
  cook = finishCookStep(startCookStep(cook, 4, 51000), 4, 52000);
  assert.equal(cookingHandoff(cook, 52000).due, true);
  cook = confirmCookHandoff(cook, 0, 1, 53000);
  const busy = {...cook, steps: [...cook.steps, {index: 5, text: 'Unrelated prep', startedAt: 54000, completedAt: null}]};
  assert.equal(cookingHandoff(busy, 65000), null);
  assert.equal(confirmCookHandoff(busy, 1, 2, 65000), busy);
  assert.equal(presentCookIndex(busy, 65000), 5);
});

test('background handoff can be confirmed while an unrelated foreground task continues', () => {
  const source = recipe();
  source.steps.push({text: 'Mix dressing.'});
  let cook = startCookStep(createCook(source, 0), 0, 1000);
  cook = startCookStep(cook, 4, 2000);
  assert.equal(presentCookIndex(cook, 45000), 4);
  assert.equal(presentCookIndex(cook, 46000), 1);
  const next = confirmCookHandoff(cook, 0, 1, 47000);
  assert.equal(next.steps[4], cook.steps[4]);
  assert.equal(next.steps[4].completedAt, null);
  assert.equal(presentCookIndex(next, 47000), 4);
});

test('multiple handoffs select the nearest deadline without preventing explicit choice', () => {
  const source = recipe();
  source.steps[3].timerSeconds = 5;
  source.steps[3].handoffTo = 4;
  source.steps.push({text: 'Remove other pot.', startLabel: 'Pot off', background: true,
    checkpoint: 'Removed.', dependsOn: [3]});
  let cook = startCookStep(createCook(source, 0), 0, 1000);
  cook = startCookStep(cook, 3, 2000);
  assert.equal(cookingHandoff(cook, 3000).fromIndex, 3);
  const next = confirmCookHandoff(cook, 0, 1, 4000);
  assert.equal(next.steps[1].startedAt, 4000);
  assert.equal(next.steps[3], cook.steps[3]);
});

test('handoff snapshots survive recipe edits and legacy cooks retain their original behavior', () => {
  const source = recipe();
  const cook = createCook(source, 0);
  source.steps[0].handoffTo = 2;
  source.steps[1].startLabel = 'Changed';
  const resumed = JSON.parse(JSON.stringify(startCookStep(cook, 0, 1000)));
  assert.equal(resumed.steps[0].handoffTo, 1);
  assert.equal(resumed.steps[1].startLabel, 'Peas in');
  assert.equal(presentCookIndex(resumed, 46000), 1);
  resumed.steps.forEach(step => {delete step.handoffTo; delete step.startLabel;});
  assert.equal(cookingHandoff(resumed, 46000), null);
  assert.equal(presentCookIndex(resumed, 46000), activeCookIndex(resumed));
  assert.equal(confirmCookHandoff(resumed, 0, 1, 46000), resumed);
});

test('impossible handoff timestamps never partially complete their source', () => {
  const cook = startCookStep(createCook(recipe(), 0), 0, 1000);
  assert.throws(() => confirmCookHandoff(cook, 0, 1, 999), RangeError);
  assert.equal(cook.steps[0].completedAt, null);
  assert.equal(cook.steps[1].startedAt, null);
});

test('invalid handoff metadata is rejected before a cook starts', () => {
  for (const mutate of [
    r => r.flowVersion = 1,
    r => r.steps[0].handoffTo = 20,
    r => r.steps[0].handoffTo = 0,
    r => r.steps[0].handoffTo = '1',
    r => r.steps[0].handoffTo = -1,
    r => r.steps[0].handoffTo = true,
    r => r.steps[0].background = false,
    r => r.steps[0].timerSeconds = null,
    r => r.steps[1].dependsOn = [],
    r => r.steps[1].startLabel = null,
    r => r.steps[1].startLabel = '  ',
    r => r.steps[1].startLabel = 5,
    r => r.steps[1].startLabel = 'x'.repeat(151),
    r => {r.steps[3].handoffTo = 1; r.steps[1].dependsOn.push(3);},
  ]) {
    const source = recipe();
    mutate(source);
    assert.throws(() => createCook(source, 0), TypeError);
  }
});

test('equipment is ready before the noodles start and both food handoffs remain explicit', () => {
  const source = structuredClone(noodleBowl);
  let cook = createCook(source, 0);
  for (const [index, started, completed] of [[0, 1000, 2000], [1, 3000, 8000], [2, 4000, 5000], [3, 6000, 7000]]) {
    // Water can finish before/after preparation: its actual completion time is independent.
    cook = finishCookStep(startCookStep(cook, index, started), index, completed);
  }
  assert.deepEqual(readyCookSteps(cook).map(step => step.index), [5]);
  assert.throws(() => startCookStep(cook, 4, 9000), /current cooking/);
  cook = finishCookStep(startCookStep(cook, 5, 9000), 5, 10000);
  cook = startCookStep(cook, 4, 11000);
  assert.equal(cookingHandoff(cook, 55000).remainingSeconds, 1);
  assert.equal(presentCookIndex(cook, 56000), 6);
  cook = confirmCookHandoff(cook, 4, 6, 60000);
  assert.equal(cook.steps[6].startedAt, 60000);
  assert.equal(presentCookIndex(cook, 70000), 7);
  cook = confirmCookHandoff(cook, 6, 7, 74000);
  assert.equal(cook.steps[7].startedAt, 74000);
  assert.equal(cook.steps[7].completedAt, null);
  assert.equal(cook.steps[6].completedAt, 74000);
});

test('lookahead and full plan show equipment before the noodles without changing saved indices', () => {
  const source = structuredClone(noodleBowl);
  const cook = createCook(source, 0), before = structuredClone(cook);
  const ordered = orderedCookSteps(cook);
  assert.deepEqual(ordered.map(step => step.index), [0, 1, 2, 3, 5, 4, 6, 7, 8, 9, 10]);
  assert.deepEqual(ordered.filter(step => ![0, 1, 2].includes(step.index)).slice(0, 3).map(step => step.index), [3, 5, 4]);
  assert.deepEqual(cook, before);
  assert.equal(ordered[4], cook.steps[5]);
  assert.equal(ordered[5], cook.steps[4]);
});

test('display order leaves legacy snapshots sequential and tolerates an invalid saved graph', () => {
  const cook = createCook(recipe(), 0);
  const legacy = {...cook, flowVersion: 1};
  assert.deepEqual(orderedCookSteps(legacy), legacy.steps);
  assert.notEqual(orderedCookSteps(legacy), legacy.steps);
  const broken = structuredClone(cook);
  broken.steps[0].dependsOn = [2];
  assert.deepEqual(orderedCookSteps(broken).map(step => step.index), [3, 0, 1, 2]);
});
