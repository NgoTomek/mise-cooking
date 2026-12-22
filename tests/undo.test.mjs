import test from 'node:test';
import assert from 'node:assert/strict';
import {createCook, startCookStep, finishCookStep, confirmCookHandoff, cookingHandoff, readyCookSteps,
  runningCookSteps, activeCookIndex, timingFor, lastUndoableAction, lastUndoableCompletion, undoCookAction,
  undoCookCompletion} from '../web/guided.js';
import {undoButtonHTML, undoDescription} from '../web/cooking-cues.js';
import {noodleBowl} from './fixtures/load.mjs';

// A double pinch can start food or confirm a handoff; Undo must restore the
// exact earlier cook, timestamps included, and nothing else.
const handoffs = () => ({flowVersion: 2, steps: [
  {text: 'Put broccoli in.', timerLabel: 'Broccoli', background: true, timerSeconds: 45,
    checkpoint: 'Add peas after 45 seconds.', handoffTo: 1, startLabel: 'Broccoli in', runningLabel: 'Broccoli in pot'},
  {text: 'Add peas.', timerLabel: 'Peas', background: true, timerSeconds: 10,
    checkpoint: 'Lift out after 10–15 seconds.', dependsOn: [0], handoffTo: 2, startLabel: 'Peas in'},
  {text: 'Lift out and cool.', timerLabel: 'Lift out', dependsOn: [1], startLabel: 'Vegetables out'},
  {text: 'Simmer another pot.', timerLabel: 'Sauce', background: true, timerSeconds: 300, checkpoint: 'Check texture.'},
]});
const sequential = (...durations) => ({steps: durations.map((timerSeconds, index) => ({text: `Action ${index + 1}`, timerLabel: `Food ${index + 1}`, timerSeconds}))});

test('undoing a food start restores the unstarted step exactly and leaves other clocks alone', () => {
  let cook = createCook(handoffs(), 0);
  cook = startCookStep(cook, 3, 1000);
  const before = cook;
  cook = startCookStep(cook, 0, 5000);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'start', index: 0, at: 5000});
  assert.equal(lastUndoableCompletion(cook), null, 'A start is not a completion');
  const undone = undoCookAction(cook, {kind: 'start', index: 0, at: 5000});
  assert.deepEqual(undone, before);
  assert.equal(undone.steps[3], cook.steps[3], 'The unrelated simmer keeps its object and start');
  assert.deepEqual(readyCookSteps(undone).map(step => step.index), [0]);
  assert.deepEqual(lastUndoableAction(undone), {kind: 'start', index: 3, at: 1000}, 'The previous start becomes the latest action');
});

test('undoing a handoff reopens the source with its original clock and unstarts the target', () => {
  let cook = startCookStep(startCookStep(createCook(handoffs(), 0), 3, 500), 0, 1000);
  const before = cook;
  cook = confirmCookHandoff(cook, 0, 1, 57000);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'handoff', fromIndex: 0, index: 1, at: 57000});
  const undone = undoCookAction(cook, lastUndoableAction(cook));
  assert.deepEqual(undone, before);
  assert.equal(undone.steps[0].startedAt, 1000);
  assert.deepEqual(timingFor(undone.steps[0], 60000), {elapsedSeconds: 59, remainingSeconds: 0, overdueSeconds: 14, deadline: 46000});
  assert.deepEqual(cookingHandoff(undone, 60000), {fromIndex: 0, toIndex: 1, due: true, remainingSeconds: 0});
  assert.deepEqual(runningCookSteps(undone).map(step => step.index), [0, 3]);
  // Confirming again records the new moment; nothing else moved.
  const again = confirmCookHandoff(undone, 0, 1, 61000);
  assert.equal(again.steps[0].completedAt, 61000);
  assert.equal(again.steps[1].startedAt, 61000);
  assert.equal(again.steps[3], cook.steps[3]);
});

test('the earlier action is no longer undoable once a later action happened', () => {
  let cook = createCook(handoffs(), 0);
  cook = startCookStep(cook, 0, 1000);
  const broccoliStart = lastUndoableAction(cook);
  cook = startCookStep(cook, 3, 2000);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'start', index: 3, at: 2000});
  assert.equal(undoCookAction(cook, broccoliStart), cook, 'A stale request is an immutable no-op');
  cook = confirmCookHandoff(cook, 0, 1, 46000);
  const peasIn = lastUndoableAction(cook);
  cook = finishCookStep(cook, 3, 50000);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'completion', index: 3, at: 50000});
  assert.equal(undoCookAction(cook, peasIn), cook);
  assert.equal(undoCookAction(cook, {...lastUndoableAction(cook), at: 49999}), cook, 'Kind, index and time must all match');
  assert.equal(undoCookAction(cook, {...lastUndoableAction(cook), kind: 'start'}), cook);
  assert.equal(undoCookAction(cook, null), cook);
});

test('a second pinch after a handoff finishing the target is undone one action at a time', () => {
  let cook = startCookStep(createCook(handoffs(), 0), 0, 1000);
  cook = confirmCookHandoff(cook, 0, 1, 46000);
  const afterPeas = cook;
  cook = confirmCookHandoff(cook, 1, 2, 56000);
  const afterOut = cook;
  cook = finishCookStep(cook, 2, 57000);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'completion', index: 2, at: 57000});
  cook = undoCookCompletion(cook, 2);
  assert.deepEqual(cook, afterOut);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'handoff', fromIndex: 1, index: 2, at: 56000});
  cook = undoCookAction(cook, lastUndoableAction(cook));
  assert.deepEqual(cook, afterPeas);
});

test('ambiguous ties that are not one recorded action offer no undo', () => {
  let cook = createCook(handoffs(), 0);
  cook = startCookStep(startCookStep(cook, 0, 1000), 3, 1000);
  assert.equal(lastUndoableAction(cook), null, 'Two starts at one millisecond');
  let tied = startCookStep(createCook(handoffs(), 0), 3, 1000);
  tied = finishCookStep(startCookStep(tied, 0, 2000), 3, 2000);
  assert.equal(lastUndoableAction(tied), null, 'A completion tied with another step start');
});

test('undo of a completion keeps today\'s rules and its own zero-length start', () => {
  let cook = createCook({flowVersion: 2, steps: [{text: 'Prep A'}, {text: 'Prep B'}]}, 0);
  cook = finishCookStep(startCookStep(cook, 0, 1000), 0, 1000);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'completion', index: 0, at: 1000});
  const undone = undoCookCompletion(cook, 0);
  assert.equal(undone.steps[0].startedAt, 1000);
  assert.equal(activeCookIndex(undone), 0);
  // One Done both starts and finishes untimed parallel preparation, so the
  // start left behind is not a separate action the cook could undo.
  assert.equal(lastUndoableAction(undone), null);
});

test('sequential timed Start can be undone; its completion first, then the start', () => {
  let cook = createCook(sequential(null, 120), 0);
  cook = finishCookStep(startCookStep(cook, 0, 1000), 0, 2000);
  const beforeStart = cook;
  cook = startCookStep(cook, 1, 3000);
  const started = cook;
  cook = finishCookStep(cook, 1, 3200);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'completion', index: 1, at: 3200});
  cook = undoCookCompletion(cook, 1);
  assert.deepEqual(cook, started);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'start', index: 1, at: 3000});
  cook = undoCookAction(cook, lastUndoableAction(cook));
  assert.deepEqual(cook, beforeStart);
  assert.equal(activeCookIndex(cook), 1);
  assert.deepEqual(lastUndoableAction(cook), {kind: 'completion', index: 0, at: 2000});
  for (const legacy of [started]) {
    const old = structuredClone(legacy);delete old.flowVersion;
    assert.deepEqual(lastUndoableAction(old), {kind: 'start', index: 1, at: 3000}, 'Legacy cooks behave as sequential');
  }
});

test('every double-pinch outcome is reversible to the exact previous cook', () => {
  let cook = createCook(noodleBowl, 0), t = 0;
  const history = [];
  const act = change => {history.push(cook);cook = change(cook, t += 1000);};
  act((c, now) => finishCookStep(startCookStep(c, 0, now), 0, now));
  act((c, now) => startCookStep(c, 1, now));              // water start (background)
  for (const index of [2, 3, 5]) act((c, now) => finishCookStep(startCookStep(c, index, now), index, now));
  act((c, now) => finishCookStep(c, 1, now));             // water is boiling (rail)
  act((c, now) => startCookStep(c, 4, now));              // Noodles in
  act((c, now) => confirmCookHandoff(c, 4, 6, now));      // Greens in (early, from the rail)
  const kinds = [];
  while (history.length) {
    const action = lastUndoableAction(cook);
    assert.ok(action, `An undo is offered after ${history.length} actions`);
    kinds.push(`${action.kind}:${action.index}`);
    cook = undoCookAction(cook, action);
    const previous = history.pop();
    // Undoing a one-press Done keeps its start, as completions always have.
    const kept = action.kind === 'completion' && previous.steps[action.index].startedAt === null;
    assert.deepEqual(cook, kept ? {...previous, steps: previous.steps.map(step => step.index === action.index
      ? {...step, startedAt: step.startedAt ?? cook.steps[action.index].startedAt} : step)} : previous);
    // The residual start of undone untimed preparation stops the walk back.
    if (!lastUndoableAction(cook)) break;
  }
  assert.deepEqual(kinds, ['handoff:6', 'start:4', 'completion:1', 'completion:5']);
});

test('the Undo control names the reversed action and carries a stale-proof identity', () => {
  let cook = startCookStep(createCook(handoffs(), 0), 0, 1000);
  let html = undoButtonHTML(cook);
  assert.match(html, /data-kind="start" data-index="0" data-at="1000"/);
  assert.match(html, /aria-label="Undo last start"/);
  assert.match(html, /title="Undo: Broccoli in"/);
  cook = confirmCookHandoff(cook, 0, 1, 46000);
  html = undoButtonHTML(cook);
  assert.match(html, /data-kind="handoff" data-index="1" data-at="46000"/);
  assert.match(html, /aria-label="Undo last handoff"/);
  assert.equal(undoDescription(cook, lastUndoableAction(cook)), 'Peas in');
  cook = finishCookStep(startCookStep(createCook(sequential(60), 0), 0, 10), 0, 20);
  assert.match(undoButtonHTML(cook), /aria-label="Undo last completion"/);
  assert.equal(undoButtonHTML(createCook(sequential(60), 0)), '');
  const unstarted = startCookStep(createCook(sequential(60), 0), 0, 10);
  assert.equal(undoDescription(unstarted, lastUndoableAction(unstarted)), 'Start Food 1');
});
