// One food rule, inline Undo and the Coming up tag: on the glasses food is
// confirmed only by the MAIN button. A timed food gets its button when due; an
// untimed food the cook waits on shows its button at once but marked
// data-food-wait (the app never focuses it). Rail rows are display only.
// Labels are read from the recipe, not hard-coded.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createCook, startCookStep, finishCookStep, currentCookAction, foodToConfirm, waitingOnTimer, lastUndoableAction} from '../web/guided.js';
import {checklistHTML, refreshParallel, checklistKey} from '../web/parallel-ui.js';
import {undoButtonHTML} from '../web/cooking-cues.js';
import {byId, noodleBowl, overnightBuns, ricePot} from './fixtures/load.mjs';

const t0 = 1_000_000;
const doStep = (cook, index, at) => finishCookStep(startCookStep(cook, index, at), index, at + 1000);
const mainButton = html => /<button class="button primary checklist-action"[^>]*>/.exec(html)?.[0] ?? null;
const esc = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Noodle bowl up to 'Strainer ready': the water heats, nothing else to do.
function waitingOnWater() {
  let cook = createCook(noodleBowl, t0), at = t0 + 1000;
  cook = doStep(cook, 0, at); at += 5000;
  cook = startCookStep(cook, 1, at); at += 5000;
  for (const index of [2, 3, 5]) { cook = doStep(cook, index, at); at += 5000; }
  return {cook, at};
}

test('waiting on untimed water: the main button is its confirmation, marked to wait for a deliberate swipe', () => {
  const {cook, at} = waitingOnWater();
  const action = currentCookAction(cook, at);
  assert.equal(action.waiting, true);
  assert.equal(action.food.index, 1);
  assert.equal(action.foodParked, true);
  const html = checklistHTML(cook, at, {glasses: true});
  const button = mainButton(html);
  assert.ok(button, 'There is a main button while waiting on untimed food');
  assert.match(button, /data-action="guided-food-confirm"/);
  assert.match(button, /data-index="1"/);
  assert.match(button, /data-food-wait/, 'The app must not focus it');
  assert.match(html, new RegExp(`<span>${esc(noodleBowl.steps[1].completionLabel)}</span><span aria-hidden="true">✓</span>`), 'It reads "<label> ✓"');
  // The rail row is display only on the glasses.
  assert.doesNotMatch(html, /<button[^>]*food-status-button/);
  assert.match(html, /<div class="food-status-button food-status-display" data-action="guided-food-done" data-index="1"/);
  assert.doesNotMatch(html, /food-status-display[^>]*tabindex/);
});

test('a timed food has no main button before due; at due it is the main button, focused (no data-food-wait)', () => {
  const recipe = overnightBuns;
  let cook = createCook(recipe, 0);
  cook = finishCookStep(startCookStep(cook, 0, 0), 0, 1);
  cook = finishCookStep(startCookStep(cook, 1, 2), 1, 3);
  cook = startCookStep(cook, 2, 10000);                 // Rest 15:00, background, no handoff
  assert.equal(foodToConfirm(cook, 20000), null, 'Not due: nothing to confirm');
  assert.doesNotMatch(checklistHTML(cook, 20000, {glasses: true}), /guided-food-confirm/);
  const due = 10000 + recipe.steps[2].timerSeconds * 1000;
  assert.deepEqual([foodToConfirm(cook, due).step.index, foodToConfirm(cook, due).due], [2, true]);
  const button = mainButton(checklistHTML(cook, due, {glasses: true}));
  assert.match(button, /data-action="guided-food-confirm"/);
  assert.doesNotMatch(button, /data-food-wait/);
  // The key the tick compares changes exactly when the food becomes due.
  assert.notEqual(checklistKey(cook, due - 1000), checklistKey(cook, due));
  assert.equal(checklistKey(cook, due), checklistKey(cook, due + 30000));
});

test('several actionable foods: the most overdue first, then untimed', () => {
  const steps = [
    {text: 'Water.', timerSeconds: null, background: true, checkpoint: 'Boiling.', completionLabel: 'Water boiling'},
    {text: 'Roast A.', timerSeconds: 60, background: true, checkpoint: 'Done.', completionLabel: 'A roasted'},
    {text: 'Roast B.', timerSeconds: 30, background: true, checkpoint: 'Done.', completionLabel: 'B roasted'},
    {text: 'Serve.', timerSeconds: null, dependsOn: [0, 1, 2]},
  ];
  let cook = createCook({flowVersion: 2, steps}, 0);
  cook = startCookStep(cook, 0, 1000); cook = startCookStep(cook, 1, 2000); cook = startCookStep(cook, 2, 3000);
  assert.deepEqual([foodToConfirm(cook, 4000).step.index, foodToConfirm(cook, 4000).due], [0, false], 'Before any timer, the untimed food');
  assert.deepEqual([foodToConfirm(cook, 34000).step.index, foodToConfirm(cook, 34000).due], [2, true], 'B (deadline 33 s) is due first');
  assert.equal(foodToConfirm(cook, 70000).step.index, 2, 'Both due: the earlier deadline (most overdue) first');
  cook = finishCookStep(cook, 2, 70000);
  assert.equal(foodToConfirm(cook, 70001).step.index, 1);
});

test('a handoff source is never offered as food: its handoff is the action', () => {
  let {cook, at} = waitingOnWater();
  cook = finishCookStep(cook, 1, at); at += 1000;
  cook = startCookStep(cook, 4, at);                     // Noodles in (45 s, hands off to the greens)
  assert.equal(foodToConfirm(cook, at + 50_000), null);
  const html = checklistHTML(cook, at + 50_000, {glasses: true});
  assert.match(mainButton(html), /data-action="guided-handoff"/);
  assert.match(html, new RegExp(`<span>${esc(noodleBowl.steps[6].startLabel)}</span><span aria-hidden="true">▶</span>`));
});

test('Coming up tag: with the handoff countdown, and plain when there is none', () => {
  let {cook, at} = waitingOnWater();
  cook = finishCookStep(cook, 1, at); at += 1000;
  cook = startCookStep(cook, 4, at);
  const html = checklistHTML(cook, at + 15_000, {glasses: true});
  const tag = /<span class="up-next-tag">(.*?)<\/span> <span class="up-next-name">(.*?)<\/span>/.exec(html);
  assert.ok(tag, html);
  assert.equal(tag[1].replace(/<[^>]+>/g, ''), 'Coming up · in 0:30');
  assert.equal(tag[2], noodleBowl.steps[6].timerLabel);
  // A timed wait whose next step comes after it (not a handoff): the timer's
  // own countdown.
  const soup = createCook({flowVersion: 2, steps: [
    {text: 'Simmer.', timerSeconds: 600, background: true, checkpoint: 'Simmered.'},
    {text: 'Blend.', timerSeconds: null, dependsOn: [0], video: {url: 'https://example.com/b.mp4'}},
  ]}, 0);
  const simmering = startCookStep(soup, 0, 1000);
  assert.ok(waitingOnTimer(simmering, 2000));
  const timed = /<span class="up-next-tag">(.*?)<\/span> <span class="up-next-name">/.exec(checklistHTML(simmering, 2000, {glasses: true}));
  assert.equal(timed[1].replace(/<[^>]+>/g, ''), 'Coming up · in 9:59');
  // The next step waits on something else (the untimed oven): plain.
  const oven = createCook({flowVersion: 2, steps: [
    {text: 'Heat oven.', timerSeconds: null, background: true, checkpoint: 'Hot.'},
    {text: 'Simmer.', timerSeconds: 600, background: true, checkpoint: 'Simmered.'},
    {text: 'Bake.', timerSeconds: null, dependsOn: [0], video: {url: 'https://example.com/b.mp4'}},
    {text: 'Serve.', timerSeconds: null, dependsOn: [1, 2]},
  ]}, 0);
  const both = startCookStep(startCookStep(oven, 0, 1000), 1, 1000);
  assert.equal(waitingOnTimer(both, 2000).next.index, 2);
  const plain = /<span class="up-next-tag">(.*?)<\/span> <span class="up-next-name">/.exec(checklistHTML(both, 2000, {glasses: true}));
  assert.equal(plain[1], 'Coming up');
  // Once the simmer is due, its own button replaces the Coming up preview.
  const due = checklistHTML(simmering, 1000 + 600_000, {glasses: true});
  assert.doesNotMatch(due, /up-next-tag/);
  assert.match(mainButton(due), /guided-food-confirm/);
});

test('inline Undo: rendered beside (before) the main button only when asked, with the top Undo kept', () => {
  // After 'Bowls warmed': the main button starts the water (focused).
  const at = t0 + 5000, cook = doStep(createCook(noodleBowl, t0), 0, t0 + 1000);
  const plain = checklistHTML(cook, at, {glasses: true});
  assert.doesNotMatch(plain, /data-inline-undo/);
  const html = checklistHTML(cook, at, {glasses: true, inlineUndo: true});
  const actions = /<div class="guided-actions current-controls">(.*?)<\/div>/s.exec(html)[1];
  assert.ok(actions.indexOf('data-inline-undo') < actions.indexOf('checklist-action'), 'Undo sits one swipe left of the main button');
  assert.match(actions, /data-action="guided-undo-inline"/);
  assert.match(html, /data-action="guided-undo" /, 'The top Undo stays');
  const action = lastUndoableAction(cook);
  assert.match(undoButtonHTML(cook, {inline: true}), new RegExp(`data-kind="${action.kind}" data-index="${action.index}" data-at="${action.at}"`), 'Same identity as the top Undo');
  assert.doesNotMatch(undoButtonHTML(cook, {inline: true}), /primary/, 'Never the primary (focused) button');
});

// On a waiting screen an inline Undo would sit where the main button usually
// is, so the usual Down swipe from the preview and a pinch would undo the
// food's start. It shows only beside a main button the app focuses.
test('inline Undo: never on a waiting screen without a main button, nor beside a parked one', () => {
  const water = waitingOnWater();
  assert.doesNotMatch(checklistHTML(water.cook, water.at, {glasses: true, inlineUndo: true}), /data-inline-undo/, 'Parked untimed food');
  let {cook, at} = water;
  cook = finishCookStep(cook, 1, at); at += 1000;
  cook = startCookStep(cook, 4, at);                     // Noodles in: nothing to do but wait
  const html = checklistHTML(cook, at + 5000, {glasses: true, inlineUndo: true});
  assert.equal(mainButton(html), null, 'No main button while the noodles cook');
  assert.doesNotMatch(html, /data-inline-undo/);
  assert.match(html, /data-action="guided-undo" /, 'The top Undo stays');
});

// A started timed step on the main column would keep focus on its finish
// button, so a stray pinch could record it early. It is parked like a timed
// food until due; then the key changes so the tick redraws and moves focus.
test('a started foreground timer parks its finish button until due', () => {
  let cook = createCook(ricePot, 0), at = 1000;
  for (const index of [0, 1, 2]) { cook = doStep(cook, index, at); at += 5000; }
  cook = startCookStep(cook, 3, at);                     // Drain the rice 5:00
  const running = checklistHTML(cook, at + 10_000, {glasses: true, inlineUndo: true});
  assert.match(mainButton(running), /data-action="guided-finish"[^>]*data-food-wait/);
  assert.doesNotMatch(running, /data-inline-undo/);
  assert.match(running, /foreground-timer  is-big-clock" data-foreground-step="3"/, 'One clock: the rail row is marked hidden (shown only over a full-screen clip)');
  assert.match(running, /background-rail  only-big-clock/, 'and the rail takes no layout space');
  const due = at + 300_000;
  assert.notEqual(checklistKey(cook, due - 1000), checklistKey(cook, due), 'The redraw at due');
  assert.doesNotMatch(mainButton(checklistHTML(cook, due, {glasses: true})), /data-food-wait/);
  // Sequential recipes too (the bundled tomato soup: HEAT 2:00).
  let v1 = createCook(byId['tomato-soup'], 0);
  for (const index of [0, 1, 2, 3]) v1 = doStep(v1, index, 1000 * (index + 1));
  v1 = startCookStep(v1, 4, 5000);
  assert.match(mainButton(checklistHTML(v1, 10_000, {glasses: true})), /data-food-wait/);
  assert.doesNotMatch(mainButton(checklistHTML(v1, 5000 + 120_000, {glasses: true})), /data-food-wait/);
});

test('sequential recipes: an untimed step is one finish button; a timed one starts first', () => {
  const soup = {steps: [
    {text: 'Stir in the onion and garlic.', timerLabel: 'Onion in', completionLabel: 'Onion & garlic in'},
    {text: 'Soften the onion.', timerLabel: 'Soften the onion', timerSeconds: 120},
  ]};
  const cook = createCook(soup, 0);
  const first = mainButton(checklistHTML(cook, 1000, {glasses: true}));
  assert.match(first, /data-action="guided-finish"/);
  assert.match(checklistHTML(cook, 1000, {glasses: true}), new RegExp(`<span>${esc(soup.steps[0].completionLabel.replace(/&/g, "&amp;"))}</span><span aria-hidden="true">✓</span>`));
  const next = doStep(cook, 0, 1000);
  assert.match(mainButton(checklistHTML(next, 3000, {glasses: true})), /data-action="guided-start"/);
});

// A wait on the heat is never a foreground step whose focused button confirms
// it with one pinch.
test('untimed waits on the heat are untimed background foods with a start and a running label', () => {
  for (const [recipe, index] of [[noodleBowl, 1], [overnightBuns, 7], [ricePot, 5]]) {
    const step = recipe.steps[index];
    assert.equal(step.background, true, `${recipe.id} ${index}`);
    assert.equal(step.timerSeconds, null);
    assert.ok(step.startLabel && step.startLabel.length <= 18 && step.runningLabel && step.checkpoint, `${recipe.id} ${index}`);
  }
  // Rice pot: after the soak, 'Cooker on ▶'; then the cycle's button is parked.
  let cook = createCook(ricePot, 0), at = 1000;
  for (const index of [0, 1, 2, 3, 4]) { cook = doStep(cook, index, at); at += 5000; }
  assert.match(checklistHTML(cook, at, {glasses: true}), /<span>Cooker on<\/span><span aria-hidden="true">▶<\/span>/);
  cook = startCookStep(cook, 5, at);
  const html = checklistHTML(cook, at + 1000, {glasses: true});
  assert.match(mainButton(html), /data-action="guided-food-confirm"[^>]*data-index="5"[^>]*data-food-wait/);
  assert.match(html, /<h2 class="guided-label">Rice cooking<\/h2>/);
});

test('refreshParallel asks for a redraw only when the main view changes', () => {
  const recipe = overnightBuns;
  let cook = createCook(recipe, 0);
  cook = finishCookStep(startCookStep(cook, 0, 0), 0, 1);
  cook = finishCookStep(startCookStep(cook, 1, 2), 1, 3);
  cook = startCookStep(cook, 2, 10000);
  const key = checklistKey(cook, 20000);
  const root = {querySelector: selector => selector === '[data-main-key]' ? {dataset: {mainKey: key, glasses: '1'}} : null, querySelectorAll: () => []};
  assert.equal(refreshParallel(root, cook, 30000), false);
  assert.equal(refreshParallel(root, cook, 10000 + 900_000), true);
});

// A run of early finishes is not "Every timed step finished within its timer".
test('summary: early finishes are counted and said, not called on time', async () => {
  const {cookSummary} = await import('../web/guided.js');
  const {guidedHTML} = await import('../web/guided-ui.js');
  let cook = createCook({flowVersion: 1, steps: [
    {text: 'Simmer.', timerSeconds: 120, timerLabel: 'Simmer'},
    {text: 'Rest.', timerSeconds: 60, timerLabel: 'Rest'},
  ]}, 0);
  cook = finishCookStep(startCookStep(cook, 0, 0), 0, 3000);            // 1:57 early
  cook = finishCookStep(startCookStep(cook, 1, 3000), 1, 3000 + 60_000 + 2000); // within grace
  const summary = cookSummary(cook, 70_000);
  assert.equal(summary.earlyCount, 1);
  assert.equal(summary.overdueCount, 0);
  const html = guidedHTML(cook, 70_000, {glasses: true});
  assert.match(html, /1 of 2 was confirmed before its timer ended\./);
  assert.doesNotMatch(html, /Every timed step/);
  assert.match(html, /class="summary-table" tabindex="0"/, 'A swipe from the heading reaches the rows');
});

// Both screens pick the earliest deadline, not the first in running order.
test('phone status card names the same waited-on food as the glasses', async () => {
  const {glassesNowHTML} = await import('../web/dashboard-ui.js');
  const steps = [
    {text: 'Roast A.', timerSeconds: 60, background: true, checkpoint: 'Done.', completionLabel: 'A roasted'},
    {text: 'Roast B.', timerSeconds: 30, background: true, checkpoint: 'Done.', completionLabel: 'B roasted'},
    {text: 'Serve.', timerSeconds: null, dependsOn: [0, 1]},
  ];
  let cook = createCook({flowVersion: 2, steps}, 0);
  cook = startCookStep(startCookStep(cook, 0, 1000), 1, 2000);
  const now = 70_000;                       // both due; B's deadline (32 s) is earlier
  assert.equal(foodToConfirm(cook, now).step.index, 1);
  assert.match(glassesNowHTML(cook, now), /Waiting: B roasted/);
});
