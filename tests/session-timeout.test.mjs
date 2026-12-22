import test from 'node:test';
import assert from 'node:assert/strict';
import {createCook, startCookStep, finishCookStep, confirmCookHandoff, lastUndoableAction, undoCookAction,
  cookStale, cookLastActivityAt, cookStaleAfterMs, cookIdleHours, cookInProgress, cookOpen, longWaitStep,
  STALE_AFTER_MS, LONG_WAIT_STALE_MS, LONG_WAIT_TIMER_SECONDS, presentCookIndex} from '../web/guided.js';
import {kitchenDashboard, savedCook} from '../web/dashboard-ui.js';
import {kitchenOverview} from '../web/kitchen-ui.js';
import {bundled, overnightBuns} from './fixtures/load.mjs';

// Session timeouts: a cook untouched for 4 h has ended; 24 h while the cook
// waits on a long step its recipe states. Derived from timestamps only.
const H = 60 * 60 * 1000;
const t0 = Date.UTC(2026, 9, 1, 8);
const handoffs = () => ({flowVersion: 2, steps: [
  {text: 'Put broccoli in.', timerLabel: 'Broccoli', background: true, timerSeconds: 45,
    checkpoint: 'Add peas after 45 seconds.', handoffTo: 1, startLabel: 'Broccoli in'},
  {text: 'Add peas.', timerLabel: 'Peas', background: true, timerSeconds: 10,
    checkpoint: 'Lift out.', dependsOn: [0], startLabel: 'Peas in'},
]});
const simple = () => ({steps: [{text: 'Chop.', timerLabel: 'Chop'}, {text: 'Fry.', timerLabel: 'Fry', timerSeconds: 300}]});

test('constants: 4 h, 24 h for a long wait, and a long timer is 2 h or more', () => {
  assert.equal(STALE_AFTER_MS, 4 * H);
  assert.equal(LONG_WAIT_STALE_MS, 24 * H);
  assert.equal(LONG_WAIT_TIMER_SECONDS, 7200);
});

test('last activity: creation, then the latest start or confirmation', () => {
  let cook = createCook(simple(), t0);
  assert.equal(cookLastActivityAt(cook), t0, 'A cook nobody started counts from its creation');
  cook = startCookStep(cook, 0, t0 + H);
  assert.equal(cookLastActivityAt(cook), t0 + H);
  cook = finishCookStep(cook, 0, t0 + 2 * H);
  assert.equal(cookLastActivityAt(cook), t0 + 2 * H);
  assert.equal(cookLastActivityAt(null), null);
});

test('boundary: live just before 4 h, ended at exactly 4 h and after', () => {
  const cook = finishCookStep(startCookStep(createCook(simple(), t0), 0, t0), 0, t0 + 1000);
  const last = t0 + 1000;
  assert.equal(cookStale(cook, last + 3 * H), false, '3 h: still live');
  assert.equal(cookStale(cook, last + 4 * H - 1), false, '1 ms before 4 h: still live');
  assert.equal(cookStale(cook, last + 4 * H), true, 'Exactly 4 h: ended');
  assert.equal(cookStale(cook, last + 10 * H), true, '10 h: ended');
  assert.equal(cookIdleHours(cook, last + 10 * H + 59 * 60 * 1000), 10);
  assert.equal(cookInProgress(cook, last + 3 * H), true);
  assert.equal(cookInProgress(cook, last + 10 * H), false, 'An ended cook is not in progress');
  assert.equal(cookOpen(cook, last + 10 * H), false);
});

test('a cook sent but never started ends 4 h after it was created', () => {
  const cook = createCook(simple(), t0);
  assert.equal(cookStale(cook, t0 + 4 * H - 1), false);
  assert.equal(cookStale(cook, t0 + 4 * H), true);
});

test('a handoff counts as activity', () => {
  let cook = startCookStep(createCook(handoffs(), t0), 0, t0);
  cook = confirmCookHandoff(cook, 0, 1, t0 + 3 * H);
  assert.equal(cookLastActivityAt(cook), t0 + 3 * H);
  assert.equal(cookStale(cook, t0 + 6 * H), false, 'The handoff three hours in keeps it live');
  assert.equal(cookStale(cook, t0 + 7 * H), true);
});

test('an undo counts as activity, though it clears a timestamp', () => {
  let cook = createCook(simple(), t0);
  cook = startCookStep(cook, 0, t0 + 1000);
  const action = lastUndoableAction(cook);
  const undone = undoCookAction(cook, action, t0 + 3 * H);
  assert.equal(undone.steps[0].startedAt, null);
  assert.equal(undone.undoneAt, t0 + 3 * H);
  assert.equal(cookLastActivityAt(undone), t0 + 3 * H);
  assert.equal(cookStale(undone, t0 + 6 * H), false, 'Without undoneAt this would read as 6 h idle');
  assert.equal(cookStale(undone, t0 + 7 * H), true);
  // Without a time (older callers) the undo is unchanged and records nothing.
  assert.equal('undoneAt' in undoCookAction(cook, action), false);
  // A clock behind the cook's start never saves an undo before it.
  assert.equal(undoCookAction(cook, action, t0 - H).undoneAt, t0);
});

test('clock skew: activity in this screen\'s future is live, never stale', () => {
  const cook = startCookStep(createCook(simple(), t0), 0, t0 + 10 * 60 * 1000);
  assert.equal(cookStale(cook, t0), false, 'The other screen\'s clock runs 10 min ahead');
  assert.equal(cookIdleHours(cook, t0), 0);
  assert.equal(cookStale(cook, t0 + 10 * 60 * 1000 + 4 * H), true, 'Still ends 4 h after that activity');
});

test('finished, set-aside and missing cooks are never stale', () => {
  const done = finishCookStep(startCookStep(createCook({steps: [{text: 'Eat.'}]}, t0), 0, t0), 0, t0 + 1);
  assert.equal(cookStale(done, t0 + 100 * H), false);
  const started = startCookStep(createCook(simple(), t0), 0, t0);
  assert.equal(cookStale({...started, abandonedAt: t0 + 1}, t0 + 100 * H), false);
  assert.equal(cookStale(null, t0), false);
  assert.equal(cookStale(started, Number.NaN), false);
});

test('long waits: only steps whose recipe states one (catalogue scan)', () => {
  const qualifying = [...bundled, overnightBuns].flatMap(recipe => recipe.steps.map((step, index) => ({recipe: recipe.id, index, step})))
    .filter(({step}) => longWaitStep(step)).map(({recipe, index, step}) => `${recipe}#${index} ${step.timerLabel || step.text}`);
  assert.deepEqual(qualifying, ['oats#6 Refrigerate at least 4 hours, or overnight.', 'fixture-overnight-buns#6 Refrigerate overnight']);
  assert.equal(longWaitStep({text: 'Braise.', plannedSeconds: 7200}), true, 'A 2 h timer');
  assert.equal(longWaitStep({text: 'Braise.', plannedSeconds: 3600}), false, 'A 1 h braise is not');
  assert.equal(longWaitStep({text: 'Leave to prove overnight.'}), true);
  assert.equal(longWaitStep({text: 'Chop.', label: 'Chop'}), false);
});

// Buns to "Refrigerate overnight" (step 6): steps 0–5 confirmed. The untimed
// step is the one on screen, waiting for its confirmation.
function bunsAtFridge() {
  let cook = createCook(overnightBuns, t0);
  let now = t0;
  for (const index of [0, 1]) { cook = finishCookStep(startCookStep(cook, index, now += 1000), index, now += 1000); }
  cook = startCookStep(cook, 2, now += 1000); // rest 15 min in the background
  cook = startCookStep(cook, 3, now += 1000);
  cook = finishCookStep(cook, 3, now += 1000);
  cook = finishCookStep(cook, 2, now += 15 * 60 * 1000);
  for (const index of [4, 5]) { cook = finishCookStep(startCookStep(cook, index, now += 1000), index, now += 1000); }
  return {cook, last: now};
}

test('buns refrigerating overnight: live at 10 h, ended at 24 h and after', () => {
  const {cook, last} = bunsAtFridge();
  assert.equal(presentCookIndex(cook, last), 6);
  assert.equal(cookStaleAfterMs(cook, last), LONG_WAIT_STALE_MS);
  assert.equal(cookStale(cook, last + 10 * H), false, 'Overnight in the fridge: still live');
  assert.equal(cookStale(cook, last + 24 * H - 1), false);
  assert.equal(cookStale(cook, last + 24 * H), true);
  assert.equal(cookStale(cook, last + 25 * H), true);
  // Once chilled, the rest of the cook has the usual 4 h.
  const chilled = finishCookStep(startCookStep(cook, 6, last + 12 * H), 6, last + 12 * H);
  assert.equal(cookStaleAfterMs(chilled, last + 12 * H), STALE_AFTER_MS);
  assert.equal(cookStale(chilled, last + 16 * H), true);
});

test('buns before the fridge step ends at the usual 4 h', () => {
  const cook = finishCookStep(startCookStep(createCook(overnightBuns, t0), 0, t0), 0, t0 + 1000);
  assert.equal(cookStaleAfterMs(cook, t0 + 1000), STALE_AFTER_MS);
  assert.equal(cookStale(cook, t0 + 1000 + 10 * H), true);
});

const recipeA = {id: 'a', title: 'Noodle bowl', servings: '2', ingredients: ['x'], steps: [{text: 'Chop.', timerLabel: 'Chop', video: {url: 'https://example.com/a.mp4'}}, {text: 'Fry.', timerLabel: 'Fry', timerSeconds: 300, video: {url: 'https://example.com/b.mp4'}}]};

test('phone card: an ended glasses cook says so and offers Start again and Discard', () => {
  const cook = finishCookStep(startCookStep(createCook(recipeA, t0), 0, t0), 0, t0 + 1000);
  const state = {activeRecipeId: 'a', recipes: {a: {cook}}};
  const live = kitchenDashboard([recipeA], state, {now: t0 + 1000 + 3 * H}).split('dashboard-library')[0];
  assert.match(live, /data-glasses-cook=/);
  assert.match(live, /Cooking on your glasses/);
  const ended = kitchenDashboard([recipeA], state, {now: t0 + 1000 + 10 * H}).split('dashboard-library')[0];
  assert.match(ended, /data-ended-cook=/);
  assert.match(ended, /Ended · no activity for 10 h/);
  assert.match(ended, /data-action="start-on-glasses" data-id="a"[^>]*>Start again/);
  assert.match(ended, /data-action="discard-cook"/);
  assert.match(ended, /1 <span>of 2 steps done/, 'Progress stays shown as saved');
  assert.doesNotMatch(ended, /data-glasses-cook=|Food timers on your glasses/, 'No live timers');
  const days = kitchenDashboard([recipeA], state, {now: t0 + 1000 + 72 * H});
  assert.match(days, /no activity for 3 days/);
  // Not counted as in progress in the library either.
  assert.doesNotMatch(kitchenDashboard([recipeA], state, {now: t0 + 10 * H}).split('dashboard-library')[1], /In progress<\/span>/);
});

test('saved cooks that ended are no longer offered', () => {
  const b = {...recipeA, id: 'b'};
  const old = startCookStep(createCook(recipeA, t0), 0, t0);
  const state = {activeRecipeId: 'b', recipes: {a: {cook: old}, b: {}}};
  assert.equal(savedCook([recipeA, b], state, t0 + H).cook.id, old.id);
  assert.equal(savedCook([recipeA, b], state, t0 + 5 * H), null);
});

test('recipe page: an ended cook reads as saved progress with a fresh start', () => {
  const html = kitchenOverview(recipeA, {checkedIngredients: []}, {ingredientsHTML: '', source: '', startLabel: 'Start again',
    live: {state: 'ended', idleHours: 10, done: 1, total: 2}});
  assert.match(html, /Ended · no activity for 10 h/);
  assert.match(html, /Its progress is saved \(1 of 2 steps done\)/);
  assert.match(html, /data-action="start-on-glasses" data-id="a">Start again</);
});
