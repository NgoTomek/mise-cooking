import test from 'node:test';
import assert from 'node:assert/strict';
import {createCook, startCookStep, finishCookStep, waitingOnTimer, confirmCookHandoff, cookingHandoff} from '../web/guided.js';
import {checklistHTML, refreshUpNextCountdown} from '../web/parallel-ui.js';
import {byId, noodleBowl, ricePot} from './fixtures/load.mjs';

// The bundled tomato soup is sequential, with a 10:00 simmer.
const soup = byId['tomato-soup'], SIMMER = 'SIMMER';
const t0 = 1_700_000_000_000;

// Walks a sequential cook up to (and including) starting step `upTo`.
function sequentialTo(recipe, upTo) {
  let cook = createCook(recipe, t0), now = t0;
  for (let index = 0; index < upTo; index += 1) {
    cook = startCookStep(cook, index, now += 1000);
    cook = finishCookStep(cook, index, now += 1000);
  }
  return {cook: startCookStep(cook, upTo, now += 1000), now};
}

test('a sequential simmer with nothing to do shows its clock and the next step', () => {
  const simmer = soup.steps.findIndex(step => step.timerLabel === SIMMER);
  const {cook, now} = sequentialTo(soup, simmer);
  const waiting = waitingOnTimer(cook, now + 5000);
  assert.equal(waiting.timer.index, simmer);
  assert.equal(waiting.next.index, simmer + 1);
  // Not yet started: the cook has something to do, so no Up next.
  const notStarted = startCookStep(createCook(soup, t0), 0, t0 + 1);
  assert.equal(waitingOnTimer(notStarted, t0 + 2), null);
  // Overdue still waits; it never confirms anything.
  const late = waitingOnTimer(cook, now + 3_600_000);
  assert.equal(late.timer.index, simmer);
  assert.equal(late.timer.completedAt, null);
});

test('the read never changes the cook', () => {
  const {cook, now} = sequentialTo(soup, 5);
  const before = structuredClone(cook);
  waitingOnTimer(cook, now + 1000);
  checklistHTML(cook, now + 1000, {glasses: true});
  assert.deepEqual(cook, before);
});

test('an untimed step in progress is not a wait', () => {
  const {cook, now} = sequentialTo(soup, 0);
  assert.equal(waitingOnTimer(cook, now + 1000), null);
});

test('flow v2: work available meanwhile hides Up next; it appears once only the timer is left', () => {
  let cook = createCook(ricePot, t0), now = t0;
  for (let index = 0; index <= 5; index += 1) {
    cook = startCookStep(cook, index, now += 1000);
    if (index === 4) assert.equal(waitingOnTimer(cook, now + 10).next.index, 5, 'The soak shows Up next: cook the rice');
    cook = finishCookStep(cook, index, now += 1000);
  }
  cook = startCookStep(cook, 6, now += 1000);
  assert.equal(waitingOnTimer(cook, now + 10), null, 'Wet the tub is available while the rice stands');
  const html = checklistHTML(cook, now + 10, {glasses: true});
  assert.doesNotMatch(html, /data-up-next/);
  cook = startCookStep(cook, 7, now += 1000);
  const waiting = waitingOnTimer(cook, now + 10);
  assert.equal(waiting.timer.index, 7, 'The soonest timer (the tub, 2 min) is shown');
  assert.equal(waiting.next.index, 8);
  cook = finishCookStep(cook, 7, now += 1000);
  const release = waitingOnTimer(cook, now + 10);
  assert.equal(release.timer.index, 6);
  assert.equal(release.next.index, 8);
  const shown = checklistHTML(cook, now + 10, {glasses: true});
  assert.match(shown, /data-waiting-clock="6"/);
  assert.match(shown, /data-up-next="8"/);
  assert.match(shown, /data-up-next-preview="8"/);
  assert.doesNotMatch(shown, /class="step-text"/, 'No paragraphs while waiting');
  assert.doesNotMatch(checklistHTML(cook, now + 10, {glasses: false}), /data-up-next/, 'The phone layout is unchanged');
});

test('a pending handoff names its target as Up next, and a due one is the action', () => {
  let cook = createCook(noodleBowl, t0), now = t0;
  const done = index => { cook = startCookStep(cook, index, now += 1000); cook = finishCookStep(cook, index, now += 1000); };
  done(0);
  cook = startCookStep(cook, 1, now += 1000);
  done(2); done(3); done(5);
  cook = finishCookStep(cook, 1, now += 1000);
  cook = startCookStep(cook, 4, now += 1000);
  const waiting = waitingOnTimer(cook, now + 1000);
  assert.equal(waiting.timer.index, 4);
  assert.equal(waiting.next.index, 6, 'The greens are next');
  assert.match(checklistHTML(cook, now + 1000, {glasses: true}), /data-handoff-countdown>in 0:44</);
  assert.equal(cookingHandoff(cook, now + 46000).due, true);
  assert.equal(waitingOnTimer(cook, now + 46000), null, 'A due handoff is something to do');
  cook = confirmCookHandoff(cook, 4, 6, now += 46000);
  assert.equal(waitingOnTimer(cook, now + 1000).next.index, 7);
});

test('the last timed step has a clock and no Up next', () => {
  const recipe = {steps: [{text: 'Mix', timerLabel: 'Mix'}, {text: 'Bake', timerLabel: 'Bake', timerSeconds: 600}]};
  let cook = createCook(recipe, t0);
  cook = finishCookStep(startCookStep(cook, 0, t0 + 1), 0, t0 + 2);
  cook = startCookStep(cook, 1, t0 + 3);
  const waiting = waitingOnTimer(cook, t0 + 4);
  assert.equal(waiting.timer.index, 1);
  assert.equal(waiting.next, null);
  const html = checklistHTML(cook, t0 + 4, {glasses: true});
  assert.match(html, /data-waiting-clock="1"/);
  assert.doesNotMatch(html, /data-up-next/);
});

// Once a wait is overdue its due finish button is the task, so the tag is a
// plain "Coming up", never "Coming up · now".
test('an overdue wait keeps a plain Coming up tag, never "now"', () => {
  const simmer = soup.steps.findIndex(step => step.timerLabel === SIMMER);
  const {cook, now} = sequentialTo(soup, simmer);
  const tag = at => /<span class="up-next-tag">(.*?)<\/span> <span class="up-next-name">/.exec(checklistHTML(cook, at, {glasses: true}))?.[1].replace(/<[^>]+>/g, '');
  assert.match(tag(now + 1000), /^Coming up · in \d+:\d\d$/);
  const late = now + soup.steps[simmer].timerSeconds * 1000 + 90_000;
  assert.equal(tag(late), 'Coming up');
  // The in-place tick drops a countdown that reaches zero rather than
  // writing "now" into it.
  let removed = 0;
  const node = {dataset: {upNextCountdown: String(simmer)}, textContent: 'in 0:01', closest: selector => selector === '.handoff-next' ? {remove: () => { removed += 1; }} : null};
  refreshUpNextCountdown({querySelectorAll: () => [node]}, cook, late);
  assert.equal(removed, 1);
  assert.equal(node.textContent, 'in 0:01');
});
