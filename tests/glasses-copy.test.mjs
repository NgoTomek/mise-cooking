import test from 'node:test';
import assert from 'node:assert/strict';
import { shortcutsHTML } from '../web/kitchen-ui.js';
import { stepContextHTML } from '../web/cooking-cues.js';
import { LOAD_GIVE_UP_MS } from '../web/step-video.js';

test('Shortcuts are written for the glasses: pinch, swipe, video, food (main button only), undo, back, more', () => {
  const text = shortcutsHTML().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  for (const phrase of ['Pinch', 'Swipe', 'Back', 'Pinch the video', 'with sound', 'Pinch again to pause and leave full screen', 'Confirm it with the main button', 'one swipe left of the main button', 'Undo', 'To leave a full-screen video, pinch it', 'Ingredients, food checks and the full plan', 'Laptop preview']) {
    assert.ok(text.includes(phrase), `Shortcuts mention "${phrase}": ${text}`);
  }
  assert.doesNotMatch(text, /Pinch a food row/, 'Rail food rows are display only on the glasses');
  assert.doesNotMatch(text, /Tab to a control/, 'No keyboard-first instructions for the glasses');
  assert.doesNotMatch(text, /Back[^.]*pauses/, 'Back is the system\'s own while a clip plays (no history entry for it)');
});

test('amounts and instructions are never focus stops, on glasses or elsewhere', () => {
  const step = { text: 'Mix it.', checkpoint: 'Mixed.', ingredients: ['1 tbsp soy sauce', '½ tbsp sugar'] };
  for (const glasses of [true, false]) {
    for (const video of [null, { url: 'https://example.com/a.mp4' }]) {
      const html = stepContextHTML({ ...step, video }, { glasses });
      assert.doesNotMatch(html, /tabindex/, html);
      assert.match(html, /1 tbsp soy sauce · ½ tbsp sugar/);
    }
  }
});

test('a clip is only given up on after a long silence, never Chrome\'s 3 s stall', () => {
  assert.ok(LOAD_GIVE_UP_MS >= 25000 && LOAD_GIVE_UP_MS <= 30000, String(LOAD_GIVE_UP_MS));
});
