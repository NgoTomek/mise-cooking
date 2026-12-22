import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCook, startCookStep, finishCookStep, activeCookIndex,
  timingFor, cookSummary, upcomingCook, ON_TIME_GRACE_MS,
  readyCookSteps, runningCookSteps, lastUndoableCompletion, undoCookCompletion,
} from '../web/guided.js';

const recipe = (...durations) => ({
  id: 'dinner',
  totalMinutes: 20,
  steps: durations.map((timerSeconds, index) => ({
    text: `Action ${index + 1}`, timerLabel: `Food ${index + 1}`, timerSeconds,
  })),
});

test('recipe edits cannot change the running snapshot or infer untimed durations', () => {
  const source = recipe(60, null, 0, -10, '120', Infinity);
  const cook = createCook(source, 1000);
  source.steps[0].text = 'Changed';
  source.steps[0].timerSeconds = 300;
  assert.equal(cook.steps[0].text, 'Action 1');
  assert.deepEqual(cook.steps.map(step => step.plannedSeconds), [60, null, null, null, null, null]);
  assert.equal(cook.steps[0].startedAt, null);
  assert.equal(timingFor(cook.steps[0], 999999).deadline, null);
  assert.equal(activeCookIndex(cook), 0);
});

test('inline quantities, checkpoint and source clip are independent snapshots through cooking', () => {
  const source = recipe(600);
  source.steps[0].ingredients = ['200 g pasta'];
  source.steps[0].checkpoint = 'Pasta is tender with a little bite.';
  source.steps[0].video = {
    url: 'https://media.example/pasta.mp4', sourceUrl: 'https://example.com/pasta',
    credit: 'Example cook', caption: 'Check the texture', startSeconds: 12.5, endSeconds: 18.75,
  };
  const pending = createCook(source, 1000);
  source.steps[0].ingredients.push('1 tbsp oil');
  source.steps[0].video.startSeconds = 25;
  source.steps[0].video.url = 'https://media.example/new.mp4';
  source.steps[0].checkpoint = 'Changed';
  assert.deepEqual(pending.steps[0].ingredients, ['200 g pasta']);
  assert.equal(pending.steps[0].video.startSeconds, 12.5);
  assert.equal(pending.steps[0].video.url, 'https://media.example/pasta.mp4');
  assert.equal(pending.steps[0].checkpoint, 'Pasta is tender with a little bite.');
  const completed = finishCookStep(startCookStep(pending, 0, 2000), 0, 602000);
  assert.deepEqual(completed.steps[0].video, pending.steps[0].video);
  assert.deepEqual(completed.steps[0].ingredients, pending.steps[0].ingredients);
  assert.equal(completed.steps[0].plannedSeconds, 600);
  assert.equal(completed.steps[0].video.endSeconds - completed.steps[0].video.startSeconds, 6.25);
});

test('recipes without media produce compatible optional snapshot defaults', () => {
  const cook = createCook(recipe(null), 1000);
  assert.deepEqual(cook.steps[0].ingredients, []);
  assert.equal(cook.steps[0].video, null);
  assert.equal(cook.steps[0].checkpoint, null);
});

test('the first timer starts on actual confirmation, including timestamp zero', () => {
  const pending = createCook(recipe(2), 0);
  const started = startCookStep(pending, 0, 5000);
  assert.equal(pending.steps[0].startedAt, null);
  assert.deepEqual(timingFor(started.steps[0], 6000), {
    elapsedSeconds: 1, remainingSeconds: 1, overdueSeconds: 0, deadline: 7000,
  });
  const zeroStart = startCookStep(pending, 0, 0);
  assert.equal(timingFor(zeroStart.steps[0], 2000).deadline, 2000);
  assert.equal(startCookStep(zeroStart, 0, 1000), zeroStart);
});

test('expiry remains an active checkpoint after suspension and never completes a step', () => {
  const cook = startCookStep(createCook(recipe(2, 10), 0), 0, 0);
  assert.deepEqual(timingFor(cook.steps[0], 2000), {
    elapsedSeconds: 2, remainingSeconds: 0, overdueSeconds: 0, deadline: 2000,
  });
  assert.equal(timingFor(cook.steps[0], 2001).overdueSeconds, 1);
  assert.equal(timingFor(cook.steps[0], 6500).overdueSeconds, 5);
  assert.equal(activeCookIndex(cook), 0);
  assert.equal(cook.steps[0].completedAt, null);
  assert.equal(cook.steps[1].startedAt, null);
  assert.equal(cook.finishedAt, null);
});

test('completion advances but the next timer still needs confirmation', () => {
  const started = startCookStep(createCook(recipe(2, 4), 1000), 0, 2000);
  const completed = finishCookStep(started, 0, 5000);
  assert.equal(started.steps[0].completedAt, null);
  assert.equal(activeCookIndex(completed), 1);
  assert.equal(completed.steps[1].startedAt, null);
  assert.equal(completed.finishedAt, null);
  const next = startCookStep(completed, 1, 9000);
  assert.equal(timingFor(next.steps[1], 10000).deadline, 13000);
  assert.equal(finishCookStep(next, 0, 11000), next);
  assert.equal(startCookStep(next, 0, 11000), next);
});

test('future starts move after delay without moving an active timer deadline', () => {
  const cook = startCookStep(createCook(recipe(2, 3, 4), 0), 0, 1000);
  assert.deepEqual(upcomingCook(cook, 2000).map(row => row.earliestStartAt), [3000, 6000]);
  assert.deepEqual(upcomingCook(cook, 4500).map(row => row.earliestStartAt), [4500, 7500]);
  assert.equal(timingFor(cook.steps[0], 4500).deadline, 3000);
  assert.equal(cook.steps[0].startedAt, 1000);
  assert.equal(cook.steps[1].startedAt, null);
});

test('untimed work keeps downstream start estimates unknown until it is finished', () => {
  let cook = createCook(recipe(2, null, 3, 4), 0);
  assert.deepEqual(upcomingCook(cook, 1000).map(row => row.earliestStartAt), [1000, 3000, null, null]);
  cook = startCookStep(cook, 0, 1000);
  cook = finishCookStep(cook, 0, 3000);
  cook = startCookStep(cook, 1, 4000);
  assert.deepEqual(timingFor(cook.steps[1], 12000), {
    elapsedSeconds: 8, remainingSeconds: null, overdueSeconds: 0, deadline: null,
  });
  assert.deepEqual(upcomingCook(cook, 12000).map(row => row.earliestStartAt), [null, null]);
  cook = finishCookStep(cook, 1, 12000);
  assert.deepEqual(upcomingCook(cook, 13000).map(row => row.earliestStartAt), [13000, 16000]);
});

test('early completion shortens future estimates and records actual duration', () => {
  let cook = startCookStep(createCook(recipe(10, 5), 0), 0, 1000);
  cook = finishCookStep(cook, 0, 4000);
  assert.equal(upcomingCook(cook, 4000)[0].earliestStartAt, 4000);
  assert.equal(cookSummary(cook, 9000).rows[0].actualSeconds, 3);
  assert.equal(cookSummary(cook, 9000).rows[0].overdueSeconds, 0);
  assert.equal(cookSummary(cook, 9000).rows[1].actualSeconds, null);
});

test('completed session freezes timing, including idle gaps, and has no next step', () => {
  let cook = createCook(recipe(2, null, 10), 0);
  cook = startCookStep(cook, 0, 1000);
  cook = finishCookStep(cook, 0, 8000);
  cook = startCookStep(cook, 1, 8500);
  cook = finishCookStep(cook, 1, 10000);
  cook = startCookStep(cook, 2, 12000);
  cook = finishCookStep(cook, 2, 14000);
  const summary = cookSummary(cook, 999999);
  assert.equal(summary.elapsedSeconds, 14);
  assert.equal(summary.timedCount, 2);
  assert.equal(summary.overdueCount, 1);
  assert.equal(summary.totalOverdueSeconds, 5);
  assert.deepEqual(summary.rows.map(row => row.actualSeconds), [7, 2, 2]);
  assert.equal(summary.rows[0].actualSeconds-summary.rows[0].plannedSeconds,summary.rows[0].overdueSeconds);
  assert.equal(cook.finishedAt, 14000);
  assert.equal(activeCookIndex(cook), -1);
  assert.deepEqual(upcomingCook(cook, 999999), []);
  assert.equal(finishCookStep(cook, 2, 999999), cook);
});

test('out-of-order and impossible actions are rejected without corrupting progress', () => {
  const cook = createCook(recipe(2, 3), 1000);
  assert.throws(() => startCookStep(cook, 1, 2000), /current cooking step/);
  assert.throws(() => finishCookStep(cook, 0, 2000), /Start the current/);
  assert.throws(() => startCookStep(cook, -1, 2000), RangeError);
  assert.throws(() => startCookStep(cook, 0, 500), RangeError);
  const started = startCookStep(cook, 0, 2000);
  assert.throws(() => finishCookStep(started, 0, 1500), RangeError);
  assert.throws(() => finishCookStep(started, 1, 2500), /current/);
  assert.equal(cook.steps[0].startedAt, null);
  assert.equal(started.steps[0].completedAt, null);
});

const parallelRecipe = () => ({id: 'parallel-pasta', flowVersion: 2, steps: [
  {text: 'Heat water.', timerLabel: 'Water', background: true, checkpoint: 'A rolling boil.',
    runningLabel: 'Water heating', completionLabel: 'Water is boiling'},
  {text: 'Chop vegetables.', afterStart: [0], checkpoint: 'Even pieces.'},
  {text: 'Add noodles and simmer.', timerLabel: 'Noodles in the pot', timerSeconds: 120,
    background: true, dependsOn: [0, 1], checkpoint: 'Noodles are tender.'},
  {text: 'Mix dressing.', afterStart: [2]},
  {text: 'Combine and serve.', dependsOn: [2, 3]},
]});

test('authored flow works on preparation while a real cooking checkpoint remains running', () => {
  let cook = createCook(parallelRecipe(), 1000);
  assert.deepEqual(readyCookSteps(cook).map(step => step.index), [0]);
  cook = startCookStep(cook, 0, 2000);
  assert.equal(activeCookIndex(cook), 1);
  assert.equal(timingFor(cook.steps[0], 10000).deadline, null);
  cook = startCookStep(cook, 1, 3000);
  assert.deepEqual(runningCookSteps(cook).map(step => step.index), [0, 1]);
  assert.equal(activeCookIndex(cook), 1);
  cook = finishCookStep(cook, 1, 8000);
  assert.equal(activeCookIndex(cook), 0);
  assert.deepEqual(readyCookSteps(cook), []);
  assert.throws(() => startCookStep(cook, 2, 8500), /current cooking step/);
  cook = finishCookStep(cook, 0, 9000);
  assert.equal(activeCookIndex(cook), 2);
  cook = startCookStep(cook, 2, 10000);
  assert.equal(activeCookIndex(cook), 3);
  cook = startCookStep(cook, 3, 11000);
  assert.equal(timingFor(cook.steps[2], 70000).remainingSeconds, 60);
  cook = finishCookStep(cook, 3, 80000);
  assert.equal(activeCookIndex(cook), 2);
  assert.equal(timingFor(cook.steps[2], 135000).overdueSeconds, 5);
  assert.equal(timingFor(cook.steps[2], 135000).deadline, 130000);
  assert.deepEqual(readyCookSteps(cook), []);
  assert.equal(cook.steps[2].completedAt, null);
  cook = finishCookStep(cook, 2, 135000);
  cook = finishCookStep(startCookStep(cook, 4, 136000), 4, 140000);
  assert.equal(cook.finishedAt, 140000);
  assert.equal(activeCookIndex(cook), -1);
  assert.deepEqual(readyCookSteps(cook), []);
  assert.deepEqual(runningCookSteps(cook), []);
  assert.equal(cookSummary(cook, 999999).totalOverdueSeconds, 5);
});

test('parallel snapshots resume all cooking tasks without altering deadlines or recipe metadata', () => {
  const source = parallelRecipe();
  let cook = createCook(source, 1000);
  source.steps[1].afterStart.push(4);
  source.steps[0].runningLabel = 'Changed';
  source.flowVersion = 1;
  assert.deepEqual(cook.steps[1].afterStart, [0]);
  assert.equal(cook.steps[0].runningLabel, 'Water heating');
  assert.equal(cook.steps[0].completionLabel, 'Water is boiling');
  cook = startCookStep(cook, 0, 2000);
  cook = finishCookStep(startCookStep(cook, 1, 3000), 1, 4000);
  cook = finishCookStep(cook, 0, 5000);
  cook = startCookStep(cook, 2, 6000);
  cook = startCookStep(cook, 3, 7000);
  const resumed = JSON.parse(JSON.stringify(cook));
  assert.equal(resumed.flowVersion, 2);
  assert.deepEqual(runningCookSteps(resumed).map(step => step.index), [2, 3]);
  assert.equal(timingFor(resumed.steps[2], 200000).deadline, 126000);
  assert.equal(activeCookIndex(resumed), 3);
  assert.equal(startCookStep(resumed, 2, 200000), resumed);
  assert.deepEqual(upcomingCook(resumed, 200000).map(step => [step.index, step.earliestStartAt]), [[4, null]]);
});

test('parallel readiness uses confirmed dependencies and never fabricates blocked start times', () => {
  let cook = createCook(parallelRecipe(), 1000);
  assert.deepEqual(upcomingCook(cook, 2000).map(step => step.earliestStartAt), [2000, null, null, null, null]);
  cook = startCookStep(cook, 0, 3000);
  assert.throws(() => startCookStep(cook, 1, 2999), RangeError);
  assert.equal(upcomingCook(cook, 4000)[0].earliestStartAt, 4000);
  cook = finishCookStep(startCookStep(cook, 1, 4000), 1, 7000);
  cook = finishCookStep(cook, 0, 8000);
  assert.throws(() => startCookStep(cook, 2, 7999), RangeError);
  assert.throws(() => finishCookStep(cook, 2, 9000), /Start/);
});

test('only one foreground step runs, while independent background tasks can overlap', () => {
  const source = {flowVersion: 2, steps: [
    {text: 'Prepare A'}, {text: 'Prepare B'},
    {text: 'Simmer', background: true, timerSeconds: 30, checkpoint: 'Check texture.'},
  ]};
  let cook = startCookStep(createCook(source, 0), 0, 1000);
  assert.deepEqual(readyCookSteps(cook).map(step => step.index), [2]);
  assert.throws(() => startCookStep(cook, 1, 2000), /current/);
  cook = startCookStep(cook, 2, 2000);
  assert.equal(activeCookIndex(cook), 0);
  cook = finishCookStep(cook, 0, 4000);
  assert.throws(() => startCookStep(cook, 1, 3000), RangeError);
  cook = finishCookStep(startCookStep(cook, 1, 5000), 1, 6000);
  assert.equal(cook.finishedAt, null);
  cook = finishCookStep(cook, 2, 32000);
  assert.equal(cook.finishedAt, 32000);
});

test('a background checkpoint can finish last regardless of recipe array position', () => {
  const source = {flowVersion: 2, steps: [
    {text: 'Simmer', background: true, timerSeconds: 30, checkpoint: 'Check texture.'},
    {text: 'Prep', afterStart: [0]},
  ]};
  let cook = startCookStep(createCook(source, 0), 0, 1000);
  cook = finishCookStep(startCookStep(cook, 1, 2000), 1, 5000);
  assert.equal(cook.finishedAt, null);
  cook = finishCookStep(cook, 0, 32000);
  assert.equal(cook.finishedAt, 32000);
  assert.equal(activeCookIndex(cook), -1);
});

test('legacy snapshots remain sequential even if a recipe now has authored concurrency', () => {
  const source = parallelRecipe();
  delete source.flowVersion;
  let cook = createCook(source, 0);
  delete cook.flowVersion;
  cook = startCookStep(cook, 0, 1000);
  assert.equal(activeCookIndex(cook), 0);
  assert.deepEqual(readyCookSteps(cook), []);
  assert.throws(() => startCookStep(cook, 1, 2000), /current/);
});

test('invalid authored graphs and missing wait checkpoints are rejected before cooking', () => {
  for (const mutate of [
    source => source.steps[1].afterStart = [1],
    source => source.steps[1].afterStart = [20],
    source => source.steps[1].afterStart = [-1],
    source => source.steps[1].afterStart = [0, 0],
    source => source.steps[1].afterStart = ['0'],
    source => source.steps[1].afterStart = true,
    source => source.steps[0].dependsOn = [4],
    source => source.steps[0].checkpoint = '   ',
  ]) {
    const source = parallelRecipe();
    mutate(source);
    assert.throws(() => createCook(source, 0), TypeError);
  }
});

test('undo reopens preparation while an independent food clock keeps its original deadline', () => {
  let cook = createCook({flowVersion: 2, steps: [
    {text: 'Simmer noodles', background: true, timerSeconds: 120, checkpoint: 'Tender with bite'},
    {text: 'Mix dressing', afterStart: [0]},
    {text: 'Chop herbs', dependsOn: [1]},
  ]}, 0);
  cook = startCookStep(cook, 0, 1000);
  cook = finishCookStep(startCookStep(cook, 1, 2000), 1, 5000);
  const before = structuredClone(cook);
  assert.equal(lastUndoableCompletion(cook), cook.steps[1]);
  const undone = undoCookCompletion(cook, 1);
  assert.notEqual(undone, cook);
  assert.notEqual(undone.steps, cook.steps);
  assert.deepEqual(cook, before);
  assert.deepEqual(undone.steps[1], {...cook.steps[1], completedAt: null});
  assert.equal(undone.steps[0], cook.steps[0]);
  assert.equal(undone.steps[2], cook.steps[2]);
  assert.equal(timingFor(undone.steps[0], 90000).deadline, 121000);
  assert.equal(activeCookIndex(undone), 1);
  assert.deepEqual(readyCookSteps(undone), []);
  assert.equal(undone.finishedAt, null);
});

test('undoing a food confirmation reinstates its original overdue timer alongside preparation', () => {
  let cook = createCook({flowVersion: 2, steps: [
    {text: 'Simmer', background: true, timerSeconds: 2, checkpoint: 'Tender'},
    {text: 'Mix', afterStart: [0]},
  ]}, 0);
  cook = startCookStep(cook, 0, 1000);
  cook = startCookStep(cook, 1, 2000);
  cook = finishCookStep(cook, 0, 5000);
  const undone = undoCookCompletion(cook, 0);
  assert.equal(undone.steps[0].startedAt, 1000);
  assert.equal(undone.steps[0].completedAt, null);
  assert.deepEqual(timingFor(undone.steps[0], 7000), {
    elapsedSeconds: 6, remainingSeconds: 0, overdueSeconds: 4, deadline: 3000,
  });
  assert.equal(undone.steps[1], cook.steps[1]);
  assert.deepEqual(runningCookSteps(undone).map(step => step.index), [0, 1]);
  assert.equal(activeCookIndex(undone), 1);
});

test('undo returns from the final summary to the last confirmed action without resetting the cook', () => {
  let cook = createCook(recipe(2, null), 0);
  cook = finishCookStep(startCookStep(cook, 0, 1000), 0, 4000);
  cook = finishCookStep(startCookStep(cook, 1, 5000), 1, 8000);
  const undone = undoCookCompletion(cook, 1);
  assert.equal(undone.id, cook.id);
  assert.equal(undone.startedAt, 0);
  assert.equal(undone.finishedAt, null);
  assert.equal(undone.steps[1].startedAt, 5000);
  assert.equal(activeCookIndex(undone), 1);
  assert.equal(undone.steps[0], cook.steps[0]);
  const completedAgain = finishCookStep(undone, 1, 10000);
  assert.equal(completedAgain.finishedAt, 10000);
  assert.equal(cookSummary(completedAgain).rows[1].actualSeconds, 5);
});

test('the last completed background task can be undone from a summary regardless of array position', () => {
  let cook = createCook({flowVersion: 2, steps: [
    {text: 'Simmer', background: true, timerSeconds: 2, checkpoint: 'Tender'},
    {text: 'Mix', afterStart: [0]},
  ]}, 0);
  cook = startCookStep(cook, 0, 1000);
  cook = finishCookStep(startCookStep(cook, 1, 2000), 1, 4000);
  cook = finishCookStep(cook, 0, 5000);
  assert.equal(cook.finishedAt, 5000);
  assert.equal(lastUndoableCompletion(cook), cook.steps[0]);
  const undone = undoCookCompletion(cook, 0);
  assert.equal(undone.finishedAt, null);
  assert.equal(activeCookIndex(undone), 0);
  assert.equal(undone.steps[1], cook.steps[1]);
});

test('undo is blocked once a dependent has started using the completion', () => {
  for (const background of [false, true]) {
    let cook = createCook({flowVersion: 2, steps: [
      {text: 'Bring to a boil', background: true, checkpoint: 'Rolling boil'},
      {text: 'Cook noodles', dependsOn: [0], background, checkpoint: 'Tender'},
    ]}, 0);
    cook = finishCookStep(startCookStep(cook, 0, 1000), 0, 2000);
    cook = startCookStep(cook, 1, 3000);
    assert.equal(lastUndoableCompletion(cook), null);
    assert.equal(undoCookCompletion(cook, 0), cook);
  }
});

test('undo cannot reopen a preceding foreground task after another has started', () => {
  let cook = createCook({flowVersion: 2, steps: [{text: 'Prep A'}, {text: 'Prep B'}]}, 0);
  cook = finishCookStep(startCookStep(cook, 0, 1000), 0, 2000);
  cook = startCookStep(cook, 1, 2000);
  assert.equal(lastUndoableCompletion(cook), null);
  assert.equal(undoCookCompletion(cook, 0), cook);
});

test('undo preserves the historical ordering of zero-duration foreground actions', () => {
  let cook = createCook({flowVersion: 2, steps: [{text: 'Prep A'}, {text: 'Prep B'}]}, 0);
  cook = finishCookStep(startCookStep(cook, 0, 1000), 0, 1000);
  cook = finishCookStep(startCookStep(cook, 1, 1000), 1, 2000);
  assert.equal(lastUndoableCompletion(cook), cook.steps[1]);
  const undone = undoCookCompletion(cook, 1);
  assert.equal(activeCookIndex(undone), 1);
  assert.equal(lastUndoableCompletion(undone), null);
  assert.equal(undoCookCompletion(undone, 0), undone);
});

test('sequential and legacy cooks cannot undo a completion after the following step starts', () => {
  for (const legacy of [false, true]) {
    let cook = createCook(recipe(2, 3), 0);
    if (legacy) delete cook.flowVersion;
    cook = finishCookStep(startCookStep(cook, 0, 1000), 0, 2000);
    cook = startCookStep(cook, 1, 3000);
    assert.equal(lastUndoableCompletion(cook), null);
    assert.equal(undoCookCompletion(cook, 0), cook);
  }
});

test('ambiguous simultaneous completions offer no undo instead of guessing their order', () => {
  let cook = createCook({flowVersion: 2, steps: [
    {text: 'Simmer', background: true, checkpoint: 'Tender'},
    {text: 'Mix'},
  ]}, 0);
  cook = startCookStep(cook, 0, 1000);
  cook = startCookStep(cook, 1, 2000);
  cook = finishCookStep(cook, 0, 3000);
  cook = finishCookStep(cook, 1, 3000);
  assert.equal(lastUndoableCompletion(cook), null);
  assert.equal(undoCookCompletion(cook, 0), cook);
  assert.equal(undoCookCompletion(cook, 1), cook);
});

test('missing completions, stale calls and wrong indices are immutable no-ops', () => {
  const pending = createCook(recipe(2, 3), 0);
  assert.equal(lastUndoableCompletion(null), null);
  assert.equal(lastUndoableCompletion(pending), null);
  assert.equal(undoCookCompletion(pending, 0), pending);
  const finished = finishCookStep(startCookStep(pending, 0, 0), 0, 0);
  assert.equal(lastUndoableCompletion(finished), finished.steps[0]);
  for (const index of [-1, 1, 99, '0', null, undefined]) {
    assert.equal(undoCookCompletion(finished, index), finished);
  }
  const undone = undoCookCompletion(finished, 0);
  assert.equal(undoCookCompletion(undone, 0), undone);
  assert.equal(undone.steps[0].startedAt, 0);
  assert.equal(undone.steps[0].completedAt, null);
  assert.equal(finished.steps[0].completedAt, 0);
});

test('summary: a confirmation within the on-time grace of the deadline is on time', () => {
  // Confirming as soon as each food is due (45.5 s of 45, 11.1 s of 10) must
  // not read '2 of 2 overdue'.
  let cook = createCook(recipe(45, 10, 10), 0);
  cook = finishCookStep(startCookStep(cook, 0, 1000), 0, 46500);
  cook = finishCookStep(startCookStep(cook, 1, 47000), 1, 58100);
  cook = finishCookStep(startCookStep(cook, 2, 60000), 2, 60000 + 10000 + ON_TIME_GRACE_MS);
  let summary = cookSummary(cook, 999999);
  assert.equal(summary.overdueCount, 0);
  assert.equal(summary.totalOverdueSeconds, 0);
  assert.deepEqual(summary.rows.map(row => row.overdueSeconds), [0, 0, 0]);
  // Live clocks are unchanged: they still count from the deadline.
  assert.equal(timingFor(cook.steps[1]).overdueSeconds, 2);
  // Past the grace the full lateness counts, from the deadline.
  cook = createCook(recipe(10), 0);
  cook = finishCookStep(startCookStep(cook, 0, 0), 0, 10000 + ON_TIME_GRACE_MS + 1);
  summary = cookSummary(cook, 999999);
  assert.equal(summary.overdueCount, 1);
  assert.equal(summary.totalOverdueSeconds, Math.ceil((ON_TIME_GRACE_MS + 1) / 1000));
});

// The clock tick, the 1.5 s settle and a reaction take up to about 4.5 s. The
// showcase's illustrative 5 s lateness still counts (tests/showcase.test.mjs).
test('summary grace covers the glasses path to a due button, not a slow cook', () => {
  assert.equal(ON_TIME_GRACE_MS, 4500);
  const timed = createCook({flowVersion: 1, steps: [{text: 'Simmer.', timerSeconds: 10}, {text: 'Rest.', timerSeconds: 10}]}, 0);
  let cook = finishCookStep(startCookStep(timed, 0, 0), 0, 10000 + 4400);
  cook = finishCookStep(startCookStep(cook, 1, 20000), 1, 30000 + 5000);
  const summary = cookSummary(cook, 40000);
  assert.deepEqual(summary.rows.map(row => row.overdueSeconds), [0, 5]);
  assert.equal(summary.overdueCount, 1);
});
