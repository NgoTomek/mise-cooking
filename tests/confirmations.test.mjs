// Behaviour the glasses depend on that can be checked without a browser: the
// next-clip warming gate, confirmation labels, and work during a timed wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {segmentBuffered} from '../web/step-video.js';
import {createCook, startCookStep, finishCookStep, confirmCookHandoff, readyCookSteps, cookingHandoff} from '../web/guided.js';
import {checklistHTML} from '../web/parallel-ui.js';
import {fixtures, overnightBuns, ricePot} from './fixtures/load.mjs';

const fakeVideo = ({duration = 20, readyState = 4, currentTime = 0, ranges = []} = {}) => ({
  duration, readyState, currentTime,
  buffered: {length: ranges.length, start: i => ranges[i][0], end: i => ranges[i][1]},
});
const spec = (startSeconds = 0, endSeconds = null) => ({startSeconds, endSeconds});

test('warming gate: the clip on screen must hold its whole segment first', () => {
  assert.equal(segmentBuffered(fakeVideo({ranges: [[0, 20]]}), spec()), true, 'Fully buffered');
  assert.equal(segmentBuffered(fakeVideo({ranges: [[0, 19.9]]}), spec()), true, 'Within the 0.25 s tolerance');
  assert.equal(segmentBuffered(fakeVideo({ranges: [[0, 8]]}), spec()), false, 'A browser that suspended a partial download is not enough');
  assert.equal(segmentBuffered(fakeVideo({ranges: [[0, 8], [10, 20]]}), spec()), false, 'A gap in the middle is not enough');
  assert.equal(segmentBuffered(fakeVideo({ranges: [[4, 12]]}), spec(5, 12)), true, 'Only the step\'s segment counts');
  assert.equal(segmentBuffered(fakeVideo({ranges: [[4, 12]], currentTime: 8}), spec(5, 12)), true);
  assert.equal(segmentBuffered(fakeVideo({ranges: [[7, 20]], currentTime: 8}), spec(5, 12)), true, 'Once playing, only what is left to play counts');
  assert.equal(segmentBuffered(fakeVideo({readyState: 0, duration: NaN, ranges: []}), spec()), false, 'No metadata yet');
  assert.equal(segmentBuffered(fakeVideo({ranges: []}), spec()), false);
});

test('a started timed step shows its confirmation on the button and no Look for line under the clip', () => {
  let cook = createCook(ricePot, 0);
  for (let i = 0; i < 3; i += 1) cook = finishCookStep(startCookStep(cook, i, 1000 * i), i, 1000 * i + 500);
  const before = checklistHTML(cook, 5000, {glasses: true});
  assert.match(before, /<span>Start 5:00<\/span>/);
  assert.doesNotMatch(before, /data-look-for|Look for/, 'Before Start there is no Look for line');
  cook = startCookStep(cook, 3, 6000);
  const html = checklistHTML(cook, 7000, {glasses: true});
  assert.match(html, /<span>Rice drained<\/span><span aria-hidden="true">✓<\/span>/, 'The finish button names the confirmation');
  assert.match(html, /aria-label="Done — Rice drained"/);
  // No 'Look for' line under the clip; the check stays in Details.
  assert.doesNotMatch(html, /data-look-for|step-look-for|Look for/, 'No Look for line on the cooking screen');
  const plain = createCook({flowVersion: 2, steps: [{text: 'Fry.', timerSeconds: 60, video: {url: 'https://example.com/a.mp4'}}]}, 0);
  assert.match(checklistHTML(startCookStep(plain, 0, 0), 1000, {glasses: true}), /<span>Done<\/span>/, 'Without a label it is still Done');
});

test('a background food always names what its tile confirms, due or not', () => {
  let cook = createCook(overnightBuns, 0);
  cook = finishCookStep(startCookStep(cook, 0, 0), 0, 1);
  cook = finishCookStep(startCookStep(cook, 1, 2), 1, 3);
  cook = startCookStep(cook, 2, 10000);
  const early = checklistHTML(cook, 20000, {glasses: true});
  assert.match(early, /<span class="food-status-confirm"><span aria-hidden="true">→ <\/span>Dough rested<\/span>/, 'Named while resting');
  // One food rule: on the glasses the row is display only and
  // the main button confirms food; before due there is no button for it.
  assert.doesNotMatch(early, /<button[^>]*data-action="guided-food-done"/, 'The glasses rail row is not a button');
  assert.doesNotMatch(early, /data-action="guided-food-confirm"/, 'A timed food that is not due has no main button');
  assert.match(early, /Confirm with the main button when it’s ready: Dough rested\./);
  assert.doesNotMatch(early, /check it/);
  const due = checklistHTML(cook, 10000 + 900 * 1000, {glasses: true});
  assert.match(due, /<span class="food-status-confirm"><span aria-hidden="true">→ <\/span>Dough rested<\/span>/, 'Named once due');
  assert.match(due, /<button class="button primary checklist-action" data-action="guided-food-confirm" data-index="2" data-cook-id="[^"]+" aria-label="Done — Dough rested"><span>Dough rested<\/span><span aria-hidden="true">✓<\/span>/, 'Once due, the main button confirms it');
  assert.doesNotMatch(due, /data-food-wait/, 'A due food is focused for the cook');
  // A laptop (not glasses) keeps the button row and its hint.
  assert.match(checklistHTML(cook, 20000), /Press Enter or Space or double-click to confirm<\/span>: Dough rested\./);
});

test('work authored during a timed bake is ready while it runs, and the last step waits for both', () => {
  const recipe = overnightBuns, bake = recipe.steps[9], finish = recipe.steps[10];
  assert.equal(bake.background, true);assert.equal(bake.handoffTo, 10);
  assert.equal(finish.background, true);assert.equal(finish.startLabel, 'Oven at 160 °C');
  let cook = createCook(recipe, 0), t = 0;
  const done = index => {cook = finishCookStep(startCookStep(cook, index, t), index, t + 1);t += 2000;};
  done(0);done(1);cook = startCookStep(cook, 2, t);t += 1000;done(3);
  t += 900 * 1000;cook = finishCookStep(cook, 2, t);t += 1000;
  for (const index of [4, 5, 6, 7]) done(index);
  assert.deepEqual(readyCookSteps(cook).map(step => step.index), [8], 'Load the oven comes next; the bowl waits for the bake');
  done(8);
  cook = startCookStep(cook, 9, t);t += 1000;
  assert.ok(readyCookSteps(cook).some(step => step.index === 11), 'Wash the bowl is ready while the buns bake');
  done(11);done(12);
  assert.deepEqual(readyCookSteps(cook).map(step => step.index), [], 'Serve waits for the buns');
  t = cook.steps[9].startedAt + bake.timerSeconds * 1000;
  const handoff = cookingHandoff(cook, t);
  assert.equal(handoff.due, true);assert.equal(handoff.toIndex, 10);
  assert.match(checklistHTML(cook, t, {glasses: true}), /<span>Oven at 160 °C<\/span>/, 'Lowering the heat is the main action when due');
  cook = confirmCookHandoff(cook, 9, 10, t);
  const waiting = checklistHTML(cook, t + 60 * 1000, {glasses: true});
  assert.doesNotMatch(waiting, /data-look-for|Look for/, 'While it finishes, no Look for line; the check is in Details');
  assert.match(waiting, /food-status-confirm"><span aria-hidden="true">→ <\/span>Buns baked<\/span>/, 'Before due the tile already says what it confirms');
  t += finish.timerSeconds * 1000;
  assert.match(checklistHTML(cook, t, {glasses: true}), /food-status-confirm"><span aria-hidden="true">→ <\/span>Buns baked<\/span>/);
  cook = finishCookStep(cook, 10, t);
  assert.deepEqual(readyCookSteps(cook).map(step => step.index), [13], 'Serve follows the buns and the rack');
});

test('no step with a clip shows a Look for line under it, started or waiting', () => {
  for (const recipe of fixtures) {
    for (const [index, step] of recipe.steps.entries()) {
      if (step.timerSeconds == null || step.background || !step.video) continue;
      let cook = createCook({...recipe, steps: recipe.steps.map(item => ({...item, dependsOn: undefined, afterStart: undefined, handoffTo: undefined, background: false}))}, 0);
      for (let i = 0; i < index; i += 1) cook = finishCookStep(startCookStep(cook, i, i), i, i);
      cook = startCookStep(cook, index, 1000);
      const html = checklistHTML(cook, 2000, {glasses: true});
      assert.doesNotMatch(html, /data-look-for|step-look-for|Look for/, `${recipe.id}[${index}] shows no Look for line`);
    }
  }
});

test('the optional Food checks dialog keeps its own confirmation; no finish path opens it', async () => {
  const {checkpointHTML} = await import('../web/parallel-ui.js');
  let cook = createCook(ricePot, 0);
  for (let i = 0; i < 4; i += 1) cook = finishCookStep(startCookStep(cook, i, i), i, i);
  cook = startCookStep(cook, 4, 1000);
  const html = checkpointHTML(cook.steps[4], 2000);
  assert.match(html, /data-action="guided-confirm-check" data-index="4">Soak done</);
  assert.match(html, /data-action="guided-keep-cooking" data-index="4">Still cooking</);
  assert.doesNotMatch(html, /data-checked/);
  // The main finish button confirms with one pinch.
  const app = fs.readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /earlyTimedStep|confirmAction:'guided-finish'/, 'No early-confirm check path remains');
  const live = checklistHTML(cook, 2000, {glasses: true});
  assert.match(live, /data-action="guided-finish" data-index="4"/, 'The started step offers its finish directly');
});

