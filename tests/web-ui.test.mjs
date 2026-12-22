// Phone / laptop web UI logic: the status card names what the glasses show,
// in the glasses' own words (one helper, one spelling).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCook, startCookStep, finishCookStep, currentCookAction, foodConfirmation, cookInProgress, setAsidePreviousCook, cookAbandoned } from '../web/guided.js';
import { checklistHTML } from '../web/parallel-ui.js';
import { glassesNowHTML, glassesFoodTimersHTML, glassesStatusText, recipeTitle, savedCook } from '../web/dashboard-ui.js';
import { kitchenOverview, servingsStepperHTML } from '../web/kitchen-ui.js';
import { noodleBowl } from './fixtures/load.mjs';

const text = html => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const glassesHeading = (cook, now) => text(/<h2 class="guided-label">(.*?)<\/h2>/.exec(checklistHTML(cook, now, { glasses: true }))[1]);
const t0 = 1_000_000;
function doStep(cook, index, at) { return finishCookStep(startCookStep(cook, index, at), index, at + 1000); }

test('waiting on the water: the phone and the glasses name the same action and what they wait for', () => {
  let cook = createCook(noodleBowl, t0), at = t0 + 1000;
  cook = doStep(cook, 0, at); at += 5000;
  cook = startCookStep(cook, 1, at); at += 5000;         // Water heating (background)
  for (const index of [2, 3, 5]) { cook = doStep(cook, index, at); at += 5000; }
  const action = currentCookAction(cook, at);
  assert.equal(action.waiting, true);
  assert.equal(glassesHeading(cook, at), action.label);
  const line = text(glassesNowHTML(cook, at));
  assert.match(line, new RegExp(`^Now: ${action.label}`));
  assert.match(line, /Waiting: Water is boiling/);
});

test('overdue noodles: the phone says Now: Add the greens (no separate Next), and the chip says → Greens in', () => {
  let cook = createCook(noodleBowl, t0), at = t0 + 1000;
  for (const index of [0]) { cook = doStep(cook, index, at); at += 5000; }
  cook = startCookStep(cook, 1, at); at += 5000;
  for (const index of [2, 3, 5]) { cook = doStep(cook, index, at); at += 5000; }
  cook = finishCookStep(cook, 1, at); at += 1000;           // Water is boiling
  cook = startCookStep(cook, 4, at);                         // Noodles in (45 s)
  const late = at + 52_000;
  const action = currentCookAction(cook, late);
  assert.equal(action.handoffDue, true);
  assert.equal(glassesHeading(cook, late), 'Add the greens');
  // 'Greens in' is the glasses' button for this same step, so it is not a Next.
  assert.equal(text(glassesNowHTML(cook, late)), 'Now: Add the greens');
  assert.match(text(glassesFoodTimersHTML(cook, late)), /Noodles in the pot\s*0:52 \/ 0:45\s*→ Greens in/);
  assert.equal(foodConfirmation(cook, cook.steps[4]), 'Greens in');
  // Before it is due the phone mirrors the glasses' "Next: … · in 0:15".
  assert.match(text(glassesNowHTML(cook, at + 30_000)), /Next: Add the greens · in 0:15/);
});

test('status wording follows what is known: sent until a step starts, then cooking', () => {
  const cook = createCook(noodleBowl, t0);
  assert.equal(glassesStatusText(cook), 'Sent to your glasses · waiting for the first step');
  assert.equal(cookInProgress(cook, t0), false);
  const started = startCookStep(cook, 0, t0 + 1000);
  assert.equal(glassesStatusText(started), 'Cooking on your glasses');
  assert.equal(cookInProgress(started, t0 + 1000), true);
  assert.equal(cookInProgress({ ...started, abandonedAt: t0 + 2000 }, t0 + 2000), false, 'A replaced cook is not in progress');
});

test('one title spelling everywhere on phones: source casing kept, all-caps softened', () => {
  assert.equal(recipeTitle('Sheet-pan salmon with dill'), 'Sheet-pan salmon with dill');
  assert.equal(recipeTitle('TOMATO SOUP'), 'Tomato Soup');
  const overview = kitchenOverview({ id: 'g', title: 'Sheet-pan salmon', servings: '2', ingredients: ['a'], steps: [{ text: 'Mix.', timerLabel: 'Mix' }] }, { checkedIngredients: [] }, { ingredientsHTML: '', source: 'https://example.com/r' });
  assert.match(overview, /<h1 tabindex="-1">Sheet-pan salmon<\/h1>/);
  assert.doesNotMatch(overview, /Sheet-Pan/);
  // The credit sits right under the video with the Original recipe link.
  assert.match(overview, /<p class="overview-credit">.*<a class="overview-source" href="https:\/\/example.com\/r"/s);
  assert.match(overview, /class="overview-back" href="\/" data-action="dashboard-home"/);
});

test('servings stepper keeps its buttons focusable at the bounds (aria-disabled, not disabled)', () => {
  const recipe = { id: 'g', servings: '2', ingredients: [] };
  const at1 = servingsStepperHTML(recipe, { available: true, base: 2, chosen: 1, factor: .5 });
  assert.match(at1, /data-action="servings-down" data-id="g" aria-label="Fewer servings" aria-disabled="true">/);
  assert.doesNotMatch(at1, / disabled>/);
  assert.match(at1, /<output class="servings-value" data-servings-value data-id="g" tabindex="-1" aria-live="polite"/);
});

test('saved cook: newest unabandoned cook in progress, newer than the glasses cook', () => {
  const a = { id: 'a', steps: [{}] }, b = { id: 'b', steps: [{}] };
  const cook = (id, startedAt, extra = {}) => ({ id, startedAt, finishedAt: null, steps: [{ index: 0, startedAt: startedAt + 1, completedAt: null }], ...extra });
  const state = { activeRecipeId: 'b', recipes: { a: { cook: cook('ca', 10) }, b: { cook: cook('cb', 20) } } };
  assert.equal(savedCook([a, b], state, 50), null, 'Older than the glasses cook');
  state.recipes.a.cook = cook('ca', 30);
  assert.equal(savedCook([a, b], state, 50).cook.id, 'ca');
  state.recipes.a.cook = cook('ca', 30, { abandonedAt: 40 });
  assert.equal(savedCook([a, b], state, 50), null, 'Discarded');
});

test('one set-aside rule: switching the active recipe sets its unfinished cook aside, once', () => {
  const started = startCookStep(createCook(noodleBowl, t0), 0, t0 + 1000);
  const session = { activeRecipeId: 'a', recipes: { a: { cook: structuredClone(started) } } };
  setAsidePreviousCook(session, 'a', t0 + 5000);
  assert.equal(cookAbandoned(session.recipes.a.cook), false, 'Restarting the same recipe sets nothing aside');
  setAsidePreviousCook(session, 'b', t0 + 6000);
  assert.equal(session.recipes.a.cook.abandonedAt, t0 + 6000);
  setAsidePreviousCook(session, 'c', t0 + 9000);
  assert.equal(session.recipes.a.cook.abandonedAt, t0 + 6000, 'An already set-aside cook keeps its time');
  const finished = { activeRecipeId: 'a', recipes: { a: { cook: { ...started, finishedAt: t0 + 2000 } } } };
  setAsidePreviousCook(finished, 'b', t0 + 6000);
  assert.equal(cookAbandoned(finished.recipes.a.cook), false, 'A finished cook is left as it is');
  assert.doesNotThrow(() => setAsidePreviousCook({ activeRecipeId: null, recipes: {} }, 'b', t0));
});
