import test from 'node:test';
import assert from 'node:assert/strict';
import { clipBounds, normalizeVideoSpec } from '../web/step-video.js';

const spec = (startSeconds = 0, endSeconds = null) => normalizeVideoSpec({
  url: 'https://example.com/clip.mp4',
  sourceUrl: 'https://example.com/recipe',
  startSeconds, endSeconds,
});

test('only HTTPS media and attribution links are accepted', () => {
  for (const url of ['http://example.com/clip', 'javascript:alert(1)', 'data:video/mp4;base64,AA', '/clip.mp4', 'https://user:pass@example.com/clip']) {
    const value = normalizeVideoSpec({ url, sourceUrl: url, posterUrl: url });
    assert.equal(value.url, null);
    assert.equal(value.sourceUrl, null);
    assert.equal(value.posterUrl, null);
  }
  assert.equal(normalizeVideoSpec(null), null);
  assert.equal(spec().url, 'https://example.com/clip.mp4');
  assert.equal(spec().sourceUrl, 'https://example.com/recipe');
  assert.equal(normalizeVideoSpec({ posterUrl: 'https://example.com/poster.jpg' }).posterUrl, 'https://example.com/poster.jpg');
});

test('segment end is clamped to media duration without moving the requested start', () => {
  assert.deepEqual(clipBounds(spec(3, 12), 8), { start: 3, end: 8, valid: true });
  assert.deepEqual(clipBounds(spec(3, 7), 8), { start: 3, end: 7, valid: true });
});

test('an unbounded clip ends at media end once metadata is known', () => {
  assert.deepEqual(clipBounds(spec(0), NaN), { start: 0, end: null, valid: true });
  assert.deepEqual(clipBounds(spec(2), 6), { start: 2, end: 6, valid: true });
  assert.deepEqual(clipBounds(spec(2, 5), NaN), { start: 2, end: 5, valid: true });
});

test('empty, reversed, or unreachable ranges cannot silently play the whole source', () => {
  assert.equal(clipBounds(spec(3, 3), 10).valid, false);
  assert.equal(clipBounds(spec(3, 1), 10).valid, false);
  assert.equal(clipBounds(spec(3), 3).valid, false);
  assert.equal(clipBounds(spec(5, 8), 4).valid, false);
  assert.equal(clipBounds(spec(0, -2), 5).valid, false);
});

test('normalization snapshots media data without mutating the source', () => {
  const original = { url: 'https://example.com/clip.mp4', caption: 'Stir slowly', startSeconds: 1, endSeconds: 3 };
  const result = normalizeVideoSpec(original);
  original.caption = 'Changed later';
  assert.equal(result.caption, 'Stir slowly');
  assert.equal(result.startSeconds, 1);
  assert.equal(result.endSeconds, 3);
  assert.equal(normalizeVideoSpec({ url: original.url, startSeconds: Infinity }).startSeconds, 0);
});
