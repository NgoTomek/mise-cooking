import {createCook, startCookStep, finishCookStep} from './guided.js';

// This is an authored product walkthrough, not an elapsed-time cooking plan.
// The caller owns playback. A fixed elapsed value always returns the same cook;
// no timer, storage, network request or real cooking session is touched here.
export const SHOWCASE_DURATION_SECONDS = 55;
export const SHOWCASE_RECIPE_ID = 'banana-pancakes';
const EPOCH = 1700000000000;

export const SHOWCASE_CHAPTERS = Object.freeze([
  {at: 0, title: 'One step at a time',
    caption: 'The demo starts after whisking and mashing. The glasses show only what to do now.'},
  {at: 6, title: 'You start each timer',
    caption: 'The batter is ready. The 1:30 pan timer waits until you confirm the heat is on.'},
  {at: 11, title: 'See what is coming next',
    caption: 'Demo confirmation: the pan is heating. The next step is already in view; this timer runs faster here.'},
  {at: 19, title: 'A timer never moves you on',
    caption: 'The pan is due. The clock keeps counting until you confirm.'},
  {at: 24, title: 'Start when the food goes in',
    caption: 'Demo confirmation: batter is in the pan. Its 2:00 timer starts from this moment and runs faster here.'},
  {at: 32, title: 'Time to look at the food',
    caption: 'The first side is due. Check for bubbles; the timer is a prompt, not proof that food is done.'},
  {at: 37, title: 'Each side gets its own clock',
    caption: 'Demo confirmation: pancakes are flipped. The second side starts a new 1:30 timer.'},
  {at: 45, title: 'Finish the dish',
    caption: 'Both sides are done. Plate, then add the banana and maple syrup.'},
  {at: 50, title: 'Review the timing',
    caption: 'Illustrative results from the demo. In a real cook, every confirmation comes from you.'},
].map(chapter => Object.freeze(chapter)));

// Alias kept deliberately small for a caller building a chapter selector.
export const chapters = SHOWCASE_CHAPTERS;

// Piecewise simulated time preserves the recipe's actual 90-, 120- and
// 90-second targets. The first two due phases each wait 5 s for a scripted cue.
const CLOCK = [
  [0, 0], [11, 11], [19, 101], [24, 106], [32, 226], [37, 231], [45, 321], [55, 331],
];

function simulatedNow(elapsed) {
  const end = CLOCK.findIndex(([at]) => at >= elapsed);
  if (end === 0) return EPOCH;
  const [wallEnd, simEnd] = CLOCK[end];
  const [wallStart, simStart] = CLOCK[end - 1];
  const progress = (elapsed - wallStart) / (wallEnd - wallStart);
  return EPOCH + Math.round((simStart + progress * (simEnd - simStart)) * 1000);
}

function validateRecipe(recipe) {
  const steps = recipe?.steps;
  if (recipe?.id !== SHOWCASE_RECIPE_ID || (recipe.flowVersion ?? 1) !== 1 || !Array.isArray(steps)
    || steps.length !== 8 || steps[4]?.timerSeconds !== 90 || steps[5]?.timerSeconds !== 120
    || steps[6]?.timerSeconds !== 90) {
    throw new TypeError('The guided demo needs the bundled banana pancakes recipe.');
  }
}

/**
 * Rebuild a disposable showcase frame from elapsed playback seconds.
 * Scripted confirmations belong only to this demo. Passing the returned cook
 * into a saved cooking session would turn illustrative actions into false data.
 * Invalid or incompatible recipe data is rejected so the UI can show an
 * unavailable state instead of silently demonstrating the wrong instructions.
 */
export function showcaseFrame(recipe, elapsedSeconds = 0, id = 'mise-showcase') {
  validateRecipe(recipe);
  if (typeof elapsedSeconds !== 'number' || !Number.isFinite(elapsedSeconds)) {
    throw new TypeError('The guided demo needs finite elapsed playback seconds.');
  }
  if (typeof id !== 'string' || !id.trim()) {
    throw new TypeError('The guided demo needs a non-empty session id.');
  }
  const elapsed = Math.min(SHOWCASE_DURATION_SECONDS, Math.max(0, elapsedSeconds));
  // createCook validates and snapshots the same recipe as practice. Its
  // generated id is replaced so seeking/replaying remains deterministic.
  let cook = {...createCook(recipe, EPOCH), id};
  const start = (index, at) => { cook = startCookStep(cook, index, simulatedNow(at)); };
  const finish = (index, at) => { cook = finishCookStep(cook, index, simulatedNow(at)); };

  // The walkthrough opens on the last untimed step, after the preparation.
  for (const index of [0, 1, 2]) { start(index, 0); finish(index, 0); }
  if (elapsed >= 6) { start(3, 6); finish(3, 6); }
  if (elapsed >= 11) start(4, 11);
  // Expiry alone has no mutation. Only these authored demo cues confirm food.
  if (elapsed >= 24) { finish(4, 24); start(5, 24); }
  if (elapsed >= 37) { finish(5, 37); start(6, 37); }
  if (elapsed >= 45) finish(6, 45);
  if (elapsed >= 50) { start(7, 50); finish(7, 50); }

  const chapterIndex = SHOWCASE_CHAPTERS.findLastIndex(chapter => elapsed >= chapter.at);
  const chapter = SHOWCASE_CHAPTERS[chapterIndex];
  return {
    cook,
    now: simulatedNow(elapsed),
    chapterIndex,
    chapterTitle: chapter.title,
    caption: chapter.caption,
    nextChapterAt: SHOWCASE_CHAPTERS[chapterIndex + 1]?.at ?? SHOWCASE_DURATION_SECONDS,
    ended: elapsed >= SHOWCASE_DURATION_SECONDS,
  };
}
