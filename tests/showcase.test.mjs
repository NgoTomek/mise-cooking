import test from 'node:test';
import assert from 'node:assert/strict';
import {SHOWCASE_CHAPTERS, SHOWCASE_DURATION_SECONDS, showcaseFrame} from '../web/showcase.js';
import {presentCookIndex, waitingOnTimer, timingFor, cookSummary} from '../web/guided.js';
import {byId} from './fixtures/load.mjs';

const recipe = () => structuredClone(byId['banana-pancakes']);

test('scrubbing and replay rebuild identical snapshots without changing the recipe', () => {
  const source = recipe(), before = structuredClone(source);
  const first = showcaseFrame(source, 26.25);
  showcaseFrame(source, 55);
  showcaseFrame(source, 0);
  assert.deepEqual(showcaseFrame(source, 26.25), first);
  assert.deepEqual(source, before);
  assert.equal(first.cook.id, 'mise-showcase');
  assert.equal(showcaseFrame(source, 26.25, 'another-tour').cook.id, 'another-tour');
  first.cook.steps[0].text = 'Changed by a caller';
  assert.notEqual(showcaseFrame(source, 26.25).cook.steps[0].text, first.cook.steps[0].text);
});

test('playback gives each chapter time to read and has monotonic simulated timestamps', () => {
  const source = recipe();
  let previous = 0;
  for (let elapsed = 0; elapsed <= SHOWCASE_DURATION_SECONDS; elapsed += 0.125) {
    const frame = showcaseFrame(source, elapsed);
    assert.ok(frame.now >= previous);
    assert.ok(frame.cook.steps.every(step => step.startedAt === null || step.startedAt <= frame.now));
    assert.ok(frame.cook.steps.every(step => step.completedAt === null || step.completedAt <= frame.now));
    previous = frame.now;
  }
  SHOWCASE_CHAPTERS.forEach((chapter, index) => {
    const frame = showcaseFrame(source, chapter.at);
    assert.equal(frame.chapterIndex, index);
    assert.equal(frame.chapterTitle, chapter.title);
    assert.equal(frame.caption, chapter.caption);
    const duration = frame.nextChapterAt - chapter.at;
    assert.ok(duration >= 4 && duration <= 10);
  });
});

test('the demo opens after preparation and no timer starts by itself', () => {
  const source = recipe();
  const initial = showcaseFrame(source, 0);
  assert.equal(presentCookIndex(initial.cook, initial.now), 3);
  assert.deepEqual(initial.cook.steps.filter(step => step.completedAt !== null).map(step => step.index), [0, 1, 2]);
  const ready = showcaseFrame(source, 6);
  assert.equal(presentCookIndex(ready.cook, ready.now), 4);
  assert.equal(ready.cook.steps[3].completedAt, ready.now);
  assert.equal(ready.cook.steps[4].startedAt, null);
  assert.equal(showcaseFrame(source, 10.99).cook.steps[4].startedAt, null);
});

test('the 90-second pan timer shows what is next, and expiry does not confirm it', () => {
  const source = recipe();
  const started = showcaseFrame(source, 11);
  assert.equal(started.cook.steps[4].startedAt, started.now);
  assert.equal(timingFor(started.cook.steps[4], started.now).remainingSeconds, 90);
  const waiting = waitingOnTimer(started.cook, started.now);
  assert.deepEqual([waiting.timer.index, waiting.next.index], [4, 5]);
  const due = showcaseFrame(source, 19);
  assert.equal(timingFor(due.cook.steps[4], due.now).remainingSeconds, 0);
  assert.equal(due.cook.steps[4].completedAt, null);
  const late = showcaseFrame(source, 23);
  assert.equal(late.cook.steps[4].completedAt, null);
  assert.equal(late.cook.steps[5].startedAt, null);
  assert.equal(timingFor(late.cook.steps[4], late.now).overdueSeconds, 4);
});

test('each scripted confirmation starts the next real target at that moment', () => {
  const source = recipe();
  const batter = showcaseFrame(source, 24);
  assert.equal(batter.cook.steps[4].completedAt, batter.now);
  assert.equal(batter.cook.steps[5].startedAt, batter.now);
  assert.equal(timingFor(batter.cook.steps[5], batter.now).remainingSeconds, 120);
  const due = showcaseFrame(source, 32);
  assert.equal(timingFor(due.cook.steps[5], due.now).elapsedSeconds, 120);
  assert.equal(due.cook.steps[5].completedAt, null);
  const flipped = showcaseFrame(source, 37);
  assert.equal(flipped.cook.steps[5].completedAt, flipped.now);
  assert.equal(flipped.cook.steps[6].startedAt, flipped.now);
  assert.equal(timingFor(flipped.cook.steps[6], flipped.now).remainingSeconds, 90);
  assert.equal(showcaseFrame(source, 44.99).cook.steps[6].completedAt, null);
  const plate = showcaseFrame(source, 45);
  assert.equal(presentCookIndex(plate.cook, plate.now), 7);
  assert.equal(plate.cook.steps[7].startedAt, null);
});

test('the complete summary preserves the recipe targets and shows illustrative lateness', () => {
  const source = recipe();
  const finish = showcaseFrame(source, 50);
  assert.equal(finish.cook.finishedAt, finish.now);
  assert.ok(finish.cook.steps.every(step => step.completedAt !== null));
  assert.equal(presentCookIndex(finish.cook, finish.now), -1);
  const summary = cookSummary(finish.cook, finish.now);
  assert.equal(summary.timedCount, 3);
  assert.equal(summary.overdueCount, 2);
  assert.equal(summary.totalOverdueSeconds, 10);
  assert.deepEqual([4, 5, 6].map(index => [summary.rows[index].plannedSeconds, summary.rows[index].actualSeconds]), [[90, 95], [120, 125], [90, 90]]);
  assert.equal(finish.ended, false);
  assert.equal(showcaseFrame(source, SHOWCASE_DURATION_SECONDS).ended, true);
});

test('playback boundaries clamp and malformed recipes or timestamps fail explicitly', () => {
  const source = recipe();
  assert.deepEqual(showcaseFrame(source, -20), showcaseFrame(source, 0));
  assert.deepEqual(showcaseFrame(source, 200), showcaseFrame(source, 55));
  for (const invalid of [null, {}, {...source, id: 'different'}, {...source, flowVersion: 2}]) {
    assert.throws(() => showcaseFrame(invalid, 0), /guided demo needs/);
  }
  for (const invalid of [NaN, Infinity, '10', null]) {
    assert.throws(() => showcaseFrame(source, invalid), /finite elapsed/);
  }
  const changed = recipe();
  changed.steps[4].timerSeconds = 45;
  assert.throws(() => showcaseFrame(changed, 0), /banana pancakes recipe/);
  assert.throws(() => showcaseFrame(source, 0, ''), /session id/);
});
