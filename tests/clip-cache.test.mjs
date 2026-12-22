// Get ready: clip-cache.js with a fake Cache API, fetch, storage and document.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClipCache, formatMediaProgress, formatEta, MEDIA_CACHE, MEDIA_INDEX_KEY, CLIP_RETRIES } from '../web/clip-cache.js';
import { createGetReady, cookClipUrls } from '../web/get-ready.js';
// The view never continues by itself; waits that
// used to cover its 900 ms confirmation now prove nothing happens later.
const READY_CONFIRM_MS = 900;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const URL_A = 'https://d1.cloudfront.net/video/a.mp4', URL_B = 'https://d1.cloudfront.net/video/b.mp4', URL_C = 'https://d1.cloudfront.net/video/c.mp4', URL_D = 'https://d1.cloudfront.net/video/d.mp4';

function fakeCaches({ quotaOn = () => false } = {}) {
  const store = new Map(), opened = [];
  const cache = {
    async keys() { return [...store.keys()].map(url => ({ url })); },
    async match(url) { const entry = store.get(url); return entry ? new Response(entry.bytes, { headers: { 'content-type': entry.type } }) : undefined; },
    async put(url, response) {
      if (quotaOn(url, store)) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      const bytes = new Uint8Array(await response.arrayBuffer());
      store.set(url, { bytes, type: response.headers.get('content-type') });
    },
    async delete(url) { return store.delete(url); },
  };
  return { store, opened, open: async name => { opened.push(name); return cache; } };
}

// files: url -> {size, fail: n failures first, chunkDelay}
function fakeFetch(files) {
  const calls = [];
  let inFlight = 0, maxInFlight = 0;
  const fetch = async (url, options = {}) => {
    calls.push({ url, mode: options.mode });
    const file = files[url];
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!file) return new Response('missing', { status: 404 });
    if (file.fail > 0) { file.fail -= 1; throw new TypeError('Failed to fetch'); }
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    const bytes = new Uint8Array(file.size).fill(7);
    const signal = options.signal;
    let sent = 0;
    const body = new ReadableStream({
      async pull(controller) {
        if (file.chunkDelay) await sleep(file.chunkDelay);
        if (signal?.aborted) { inFlight -= 1; controller.error(new DOMException('Aborted', 'AbortError')); return; }
        const size = Math.min(file.chunk || 64, file.size - sent);
        controller.enqueue(bytes.subarray(sent, sent + size));
        sent += size;
        if (sent >= file.size) { inFlight -= 1; controller.close(); }
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(file.size) } });
  };
  return { fetch, calls, get maxInFlight() { return maxInFlight; } };
}

function memoryStorage() {
  const data = new Map();
  return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)), removeItem: key => data.delete(key) };
}

test('downloads a cook\'s clips one at a time, once each, into mise-media-v1 with CORS', async () => {
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 300, chunkDelay: 2 }, [URL_B]: { size: 200, chunkDelay: 2 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), retryDelayMs: 1 });
  const seen = [];
  const handle = cache.prepare({ key: 'cook-1', recipeId: 'r1', urls: [URL_A, URL_B, URL_A, URL_B], onProgress: p => seen.push(p) });
  const result = await handle.promise;
  assert.equal(result.state, 'done');
  assert.deepEqual(net.calls.map(call => call.url), [URL_A, URL_B]);
  assert.ok(net.calls.every(call => call.mode === 'cors'));
  assert.equal(net.maxInFlight, 1);
  assert.equal(result.total, 2);
  assert.equal(result.done, 2);
  assert.equal(result.bytesDone, 500);
  assert.equal(result.bytesTotal, 500);
  assert.equal(result.estimated, false);
  assert.ok(caches.opened.every(name => name === MEDIA_CACHE));
  assert.equal(caches.store.get(URL_A).bytes.length, 300);
  assert.ok(cache.has(URL_A) && cache.has(URL_B));
  assert.ok(seen.some(p => p.state === 'running' && p.bytesDone > 0 && p.bytesDone < 500), 'progress reported while downloading');
  // Before the second clip's size is known, the total is an estimate.
  assert.ok(seen.some(p => p.done === 1 && p.estimated && p.bytesTotal === 600));
});

test('skips clips already cached and counts them as done', async () => {
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 100 }, [URL_B]: { size: 100 } });
  const storage = memoryStorage();
  const first = createClipCache({ caches, fetch: net.fetch, storage });
  await first.prepare({ key: 'k1', recipeId: 'r1', urls: [URL_A] }).promise;
  // A new page (fresh memory) learns what is cached from Cache Storage itself.
  const second = createClipCache({ caches, fetch: net.fetch, storage });
  assert.equal(second.has(URL_A), false);
  await second.ready();
  assert.equal(second.has(URL_A), true);
  const seen = [];
  const result = await second.prepare({ key: 'k2', recipeId: 'r1', urls: [URL_A, URL_B], onProgress: p => seen.push(p) }).promise;
  assert.deepEqual(net.calls.map(call => call.url), [URL_A, URL_B]);
  assert.equal(seen[0].done, 1, 'the cached clip counts from the start');
  assert.equal(seen[0].bytesDone, 100);
  assert.equal(result.state, 'done');
  assert.equal(second.hasAll([URL_A, URL_B]), true);
});

test(`a failed clip is retried up to ${CLIP_RETRIES} times; one that never arrives is reported and the rest continue`, async () => {
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 50, fail: 2 }, [URL_B]: { size: 50, fail: 99 }, [URL_C]: { size: 50 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), retryDelayMs: 1 });
  const result = await cache.prepare({ key: 'k', recipeId: 'r', urls: [URL_A, URL_B, URL_C] }).promise;
  assert.equal(net.calls.filter(call => call.url === URL_A).length, 3);
  assert.equal(net.calls.filter(call => call.url === URL_B).length, 1 + CLIP_RETRIES);
  assert.equal(net.calls.filter(call => call.url === URL_C).length, 1);
  assert.equal(result.state, 'incomplete');
  assert.deepEqual(result.failed, [URL_B]);
  assert.equal(result.done, 2);
  assert.ok(cache.has(URL_A) && !cache.has(URL_B) && cache.has(URL_C));
});

test('abort stops cleanly: the clip in flight is not cached, and a new cook aborts the old download', async () => {
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 4000, chunk: 100, chunkDelay: 5 }, [URL_B]: { size: 100 }, [URL_C]: { size: 100 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage() });
  const first = cache.prepare({ key: 'cook-1', recipeId: 'r1', urls: [URL_A, URL_B] });
  await sleep(30);
  first.abort();
  const aborted = await first.promise;
  assert.equal(aborted.state, 'aborted');
  assert.equal(cache.has(URL_A), false);
  assert.equal(caches.store.size, 0);
  assert.equal(aborted.bytesDone, 0, 'a part-downloaded clip no longer counts');
  // The cook changes: the running download is aborted for the new one.
  const slow = cache.prepare({ key: 'cook-2', recipeId: 'r2', urls: [URL_A] });
  await sleep(20);
  const next = cache.prepare({ key: 'cook-3', recipeId: 'r3', urls: [URL_C] });
  assert.equal((await slow.promise).state, 'aborted');
  assert.equal((await next.promise).state, 'done');
  assert.ok(cache.has(URL_C) && !cache.has(URL_A));
  // The same key again joins the running download instead of restarting it.
  const again = cache.prepare({ key: 'cook-4', recipeId: 'r4', urls: [URL_A] });
  const joined = cache.prepare({ key: 'cook-4', recipeId: 'r4', urls: [URL_A] });
  assert.equal(joined, again);
  cache.stop();
  assert.equal((await again.promise).state, 'aborted');
});

test('QuotaExceededError stops the download and keeps what is cached', async () => {
  const caches = fakeCaches({ quotaOn: (url, store) => store.size >= 2 });
  const net = fakeFetch({ [URL_A]: { size: 100 }, [URL_B]: { size: 100 }, [URL_C]: { size: 100 }, [URL_D]: { size: 100 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage() });
  const result = await cache.prepare({ key: 'k', recipeId: 'r', urls: [URL_A, URL_B, URL_C, URL_D] }).promise;
  assert.equal(result.state, 'quota');
  assert.equal(result.done, 2);
  assert.ok(cache.has(URL_A) && cache.has(URL_B) && !cache.has(URL_C));
  assert.deepEqual(net.calls.map(call => call.url), [URL_A, URL_B, URL_C], 'nothing after the quota error is fetched');
});

test('a quota error first makes room from another recipe, never the cook\'s own', async () => {
  const quota = { limit: Infinity };
  const caches = fakeCaches({ quotaOn: (url, store) => store.size >= quota.limit });
  const net = fakeFetch({ [URL_A]: { size: 100 }, [URL_B]: { size: 100 }, [URL_C]: { size: 100 } });
  let clock = 1000;
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), now: () => clock });
  await cache.prepare({ key: 'old', recipeId: 'old-recipe', urls: [URL_A] }).promise;
  clock += 1000;
  quota.limit = 2;
  const result = await cache.prepare({ key: 'new', recipeId: 'new-recipe', urls: [URL_B, URL_C] }).promise;
  assert.equal(result.state, 'done');
  assert.ok(!cache.has(URL_A) && cache.has(URL_B) && cache.has(URL_C));
});

test('over the cap, whole recipes not used most recently are evicted; shared clips and the current recipe stay', async () => {
  const caches = fakeCaches(), storage = memoryStorage();
  const net = fakeFetch({ [URL_A]: { size: 100 }, [URL_B]: { size: 100 }, [URL_C]: { size: 100 }, [URL_D]: { size: 100 } });
  let clock = 1000;
  const cache = createClipCache({ caches, fetch: net.fetch, storage, now: () => clock, capBytes: 300 });
  await cache.prepare({ key: 'k1', recipeId: 'oldest', urls: [URL_A, URL_B] }).promise;
  clock += 10;
  await cache.prepare({ key: 'k2', recipeId: 'middle', urls: [URL_B] }).promise;
  clock += 10;
  await cache.prepare({ key: 'k3', recipeId: 'newest', urls: [URL_C, URL_D] }).promise;
  // 400 B > 300 B: 'oldest' goes. URL_B is still listed by 'middle', so only URL_A is deleted.
  assert.ok(!cache.has(URL_A), 'the least recently used recipe\'s own clip is evicted');
  assert.ok(cache.has(URL_B) && cache.has(URL_C) && cache.has(URL_D));
  assert.equal(caches.store.has(URL_A), false);
  assert.equal(cache.totalBytes(), 300);
  const index = JSON.parse(storage.getItem(MEDIA_INDEX_KEY));
  assert.deepEqual(Object.keys(index.recipes).sort(), ['middle', 'newest']);
  assert.equal(index.sizes[URL_A], undefined);
  assert.equal(index.sizes[URL_C], 100);
});

test('storage that throws (private mode) still downloads and plays', async () => {
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 100 } });
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  const cache = createClipCache({ caches, fetch: net.fetch, storage: broken });
  assert.equal((await cache.prepare({ key: 'k', recipeId: 'r', urls: [URL_A] }).promise).state, 'done');
  const url = await cache.objectUrl(URL_A);
  assert.match(url, /^blob:/);
  URL.revokeObjectURL(url);
});

test('objectUrl reads the cached copy; a missing copy returns null and is forgotten', async () => {
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 120 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage() });
  assert.equal(await cache.objectUrl(URL_A), null);
  await cache.prepare({ key: 'k', recipeId: 'r', urls: [URL_A] }).promise;
  const url = await cache.objectUrl(URL_A);
  const blob = await (await fetch(url)).blob();
  assert.equal(blob.size, 120);
  assert.equal(blob.type, 'video/mp4');
  URL.revokeObjectURL(url);
  caches.store.delete(URL_A); // evicted by the browser
  assert.equal(await cache.objectUrl(URL_A), null);
  assert.equal(cache.has(URL_A), false);
});

test('no Cache API: nothing is downloaded and nothing claims to be cached', async () => {
  const net = fakeFetch({ [URL_A]: { size: 100 } });
  const cache = createClipCache({ caches: undefined, fetch: net.fetch, storage: memoryStorage() });
  assert.equal(cache.supported, false);
  assert.equal((await cache.prepare({ key: 'k', urls: [URL_A] }).promise).state, 'unsupported');
  assert.equal(net.calls.length, 0);
  assert.equal(await cache.objectUrl(URL_A), null);
});

test('a page hidden for long stops downloading and carries on when shown again', async () => {
  const listeners = {}, doc = { hidden: false, addEventListener: (type, fn) => { listeners[type] = fn; } };
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 3000, chunk: 100, chunkDelay: 5 }, [URL_B]: { size: 100 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), document: doc, hiddenAbortMs: 20 });
  const seen = [];
  const handle = cache.prepare({ key: 'k', recipeId: 'r', urls: [URL_A, URL_B], onProgress: p => seen.push(p) });
  await sleep(15);
  doc.hidden = true; listeners.visibilitychange();
  assert.equal((await handle.promise).state, 'aborted');
  doc.hidden = false; listeners.visibilitychange();
  const resumed = cache.current;
  assert.notEqual(resumed, handle);
  assert.equal((await resumed.promise).state, 'done');
  assert.ok(seen.some(p => p.state === 'done'), 'the original listener hears the resumed download');
  assert.ok(cache.hasAll([URL_A, URL_B]));
});

test('progress words: counts, megabytes and the time left', () => {
  assert.equal(formatMediaProgress({ done: 4, total: 11, bytesDone: 18 * 1048576, bytesTotal: 46 * 1048576, estimated: false }), '4 of 11 videos · 18 / 46 MB');
  assert.equal(formatMediaProgress({ done: 1, total: 11, bytesDone: 4.5 * 1048576, bytesTotal: 49 * 1048576, estimated: true }), '1 of 11 videos · 4.5 / ~49 MB');
  assert.equal(formatMediaProgress({ done: 0, total: 1, bytesDone: 0, bytesTotal: 0 }), '0 of 1 video');
  assert.equal(formatEta(70), 'about 1 min left');
  assert.equal(formatEta(170), 'about 3 min left');
  assert.equal(formatEta(20), 'less than a minute left');
  assert.equal(formatEta(null), '');
});

test('cookClipUrls: plan order, HTTPS only, split steps reuse one download', () => {
  const steps = [{ video: { url: URL_B } }, { video: { url: URL_A, startSeconds: 0, endSeconds: 4 } }, { video: { url: URL_A, startSeconds: 4 } }, { video: null }, { video: { url: 'http://insecure.test/x.mp4' } }];
  assert.deepEqual(cookClipUrls(steps), [URL_B, URL_A]);
});

function fakeCacheForView({ cachedUrls = [] } = {}) {
  const cached = new Set(cachedUrls);
  let resolve, listener;
  const api = {
    supported: true, stops: 0, prepared: [],
    has: url => cached.has(url), hasAll: urls => urls.every(url => cached.has(url)), touch() {}, stop() { api.stops += 1; },
    prepare({ key, urls, onProgress }) {
      api.prepared.push(key); listener = onProgress;
      const promise = new Promise(r => { resolve = r; });
      return { progress: { state: 'running', total: urls.length, done: 0, failed: [], bytesDone: 0, bytesTotal: 0 }, promise };
    },
    progress: p => listener(p),
    finish: p => { for (const url of p.urls || []) cached.add(url); resolve(p); },
  };
  return api;
}

test('Get ready view: shown for a cook not started and not cached; once all are cached it waits for Start cooking', async () => {
  const cache = fakeCacheForView(), events = [];
  const view = createGetReady({ cache, onPaint: () => events.push('paint'), onContinue: () => events.push('continue'), onSettled: () => events.push('settled') });
  assert.equal(view.track({ key: 'c1', recipeId: 'r', urls: [URL_A, URL_B], blocking: true }), true);
  assert.equal(view.track({ key: 'c1', recipeId: 'r', urls: [URL_A, URL_B], blocking: true }), true, 'still showing on the next render');
  assert.deepEqual(cache.prepared, ['c1']);
  cache.progress({ state: 'running', total: 2, done: 1, failed: [], bytesDone: 10, bytesTotal: 20 });
  assert.equal(events.at(-1), 'paint');
  cache.finish({ state: 'done', total: 2, done: 2, failed: [], bytesDone: 20, bytesTotal: 20, urls: [URL_A, URL_B] });
  await sleep(5);
  assert.equal(view.track({ key: 'c1', recipeId: 'r', urls: [URL_A, URL_B], blocking: true }), true, '"All videos ready" stays');
  assert.equal(events.at(-1), 'settled', '"Start cooking" takes focus');
  await sleep(READY_CONFIRM_MS + 50);
  assert.ok(!events.includes('continue'));
  assert.equal(view.track({ key: 'c1', recipeId: 'r', urls: [URL_A, URL_B], blocking: true }), true, 'it never continues by itself');
  view.dismiss();
  assert.equal(view.track({ key: 'c1', recipeId: 'r', urls: [URL_A, URL_B], blocking: true }), false, 'the pinch on Start cooking continues');
});

test('Get ready view: never for a cached cook, a cook under way, or after Start cooking now', async () => {
  const cached = fakeCacheForView({ cachedUrls: [URL_A] });
  const a = createGetReady({ cache: cached });
  assert.equal(a.track({ key: 'c', urls: [URL_A], blocking: true }), false);
  assert.deepEqual(cached.prepared, [], 'nothing to download');

  const underWay = fakeCacheForView();
  const b = createGetReady({ cache: underWay });
  assert.equal(b.track({ key: 'c', urls: [URL_A], blocking: false }), false);
  assert.deepEqual(underWay.prepared, ['c'], 'downloads quietly in the background');

  const later = fakeCacheForView(), events = [];
  const c = createGetReady({ cache: later, onContinue: () => events.push('continue'), onSettled: () => events.push('settled') });
  assert.equal(c.track({ key: 'c', urls: [URL_A], blocking: true }), true);
  c.dismiss();
  assert.equal(c.track({ key: 'c', urls: [URL_A], blocking: true }), false);
  later.finish({ state: 'done', total: 1, done: 1, failed: [], urls: [URL_A] });
  await sleep(READY_CONFIRM_MS + 50);
  assert.deepEqual(events, [], 'a dismissed view never jumps the cook later');

  // A cook that leaves (null) stops its download.
  c.track({});
  assert.equal(later.stops, 1);
});

test('Get ready view: a download that ends short keeps the view with a Start cooking button', async () => {
  const cache = fakeCacheForView(), events = [];
  const view = createGetReady({ cache, onPaint: () => events.push('paint'), onContinue: () => events.push('continue'), onSettled: () => events.push('settled') });
  view.track({ key: 'c', urls: [URL_A, URL_B], blocking: true });
  cache.finish({ state: 'quota', total: 2, done: 1, failed: [], bytesDone: 5, bytesTotal: 10 });
  await sleep(READY_CONFIRM_MS + 50);
  assert.deepEqual(events.slice(-2), ['paint', 'settled']);
  assert.equal(view.track({ key: 'c', urls: [URL_A, URL_B], blocking: true }), true);
  assert.ok(!events.includes('continue'));
});

test('cookClipUrls: a cook under way downloads the clips still ahead first, completed steps last', () => {
  const steps = [
    { video: { url: URL_A }, completedAt: 1000 },
    { video: { url: URL_B }, completedAt: 2000 },
    { video: { url: URL_C }, completedAt: null },
    { video: { url: URL_A }, completedAt: null },
    { video: { url: URL_D } },
  ];
  // A clip a completed step shares with a step still ahead stays in its later place.
  assert.deepEqual(cookClipUrls(steps), [URL_C, URL_A, URL_D, URL_B]);
});

// A download parked while the page was hidden resumes as a NEW job;
// the view must still reach "All videos ready" (and wait for Start cooking).
test('Get ready view: after the page was hidden past the limit and shown again, the resumed download still reaches All videos ready', async () => {
  const listeners = {}, doc = { hidden: false, addEventListener: (type, fn) => { listeners[type] = fn; } };
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 400, chunkDelay: 3 }, [URL_B]: { size: 400, chunkDelay: 3 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), retryDelayMs: 1, hiddenAbortMs: 10, document: doc });
  const events = [];
  const view = createGetReady({ cache, onPaint: () => events.push('paint'), onContinue: () => events.push('continue'), onSettled: () => events.push('settled') });
  assert.equal(view.track({ key: 'k', recipeId: 'r', title: 't', urls: [URL_A, URL_B], blocking: true }), true);
  const first = cache.current;
  await sleep(20);
  doc.hidden = true; listeners.visibilitychange();
  assert.equal((await first.promise).state, 'aborted');
  doc.hidden = false; listeners.visibilitychange();
  assert.notEqual(cache.current, first, 'the download resumed as a new job');
  assert.equal((await cache.current.promise).state, 'done');
  await sleep(10);
  assert.equal(view.progress.state, 'done', 'the view follows the resumed job');
  assert.ok(events.includes('paint'));
  await sleep(READY_CONFIRM_MS + 100);
  assert.deepEqual(events.filter(event => event !== 'paint'), ['settled'], 'settles exactly once');
  assert.equal(view.showing, true, 'waits for Start cooking');
});

test('Get ready view: the final progress and the job promise settle the view only once', async () => {
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 100 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), retryDelayMs: 1, document: null });
  const events = [];
  const view = createGetReady({ cache, onContinue: () => events.push('continue'), onSettled: () => events.push('settled') });
  view.track({ key: 'k1', recipeId: 'r', title: 't', urls: [URL_A], blocking: true });
  await cache.current.promise;
  await sleep(READY_CONFIRM_MS + 100);
  assert.deepEqual(events, ['settled']);
});

// The background download never shares the link with the clip
// streaming on screen, and downloads that clip last.
test('setForeground: while the clip on screen streams, the download in flight yields (uncounted) and waits; that clip goes last', async () => {
  const caches = fakeCaches();
  const net = fakeFetch({ [URL_A]: { size: 2000, chunk: 100, chunkDelay: 4 }, [URL_B]: { size: 300, chunk: 100, chunkDelay: 2 }, [URL_C]: { size: 300, chunk: 100, chunkDelay: 2 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), retryDelayMs: 1, releaseMs: 20, document: null });
  const seen = [];
  const handle = cache.prepare({ key: 'k', recipeId: 'r', urls: [URL_A, URL_B, URL_C], onProgress: p => seen.push(p) });
  await sleep(30);
  assert.equal(net.calls.length, 1);
  // "Start cooking now": step 1's clip (A) starts streaming on screen.
  cache.setForeground({ url: URL_A, busy: true });
  assert.equal(cache.downloading, true, 'the job still counts as under way (no next-clip warm)');
  await sleep(60);
  assert.equal(net.calls.length, 1, 'nothing new is fetched while the clip on screen streams');
  assert.equal(net.maxInFlight, 1);
  assert.equal(cache.current.progress.bytesDone, 0, 'the dropped attempt\'s bytes no longer count');
  assert.ok(handle.running);
  // The clip on screen is buffered: after the release pause the download carries on.
  cache.setForeground({ url: URL_A, busy: false });
  const result = await handle.promise;
  assert.equal(result.state, 'done');
  assert.deepEqual(result.failed, [], 'yielding is not a failure');
  assert.deepEqual(net.calls.map(call => call.url), [URL_A, URL_B, URL_C, URL_A], 'the streaming clip is downloaded last');
  assert.ok(cache.hasAll([URL_A, URL_B, URL_C]));
  assert.equal(result.bytesDone, 2600);
});

test('setForeground: a hold before the next clip starts delays it; busy again within the release pause keeps holding', async () => {
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 100 }, [URL_B]: { size: 100 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), retryDelayMs: 1, releaseMs: 30, document: null });
  cache.setForeground({ url: URL_D, busy: true });
  const handle = cache.prepare({ key: 'k', recipeId: 'r', urls: [URL_A, URL_B] });
  await sleep(40);
  assert.equal(net.calls.length, 0);
  cache.setForeground({ url: URL_D, busy: false });
  await sleep(10);
  cache.setForeground({ url: URL_D, busy: true });// the browser resumed the clip's fetch
  await sleep(50);
  assert.equal(net.calls.length, 0, 'still held');
  cache.setForeground({ url: null, busy: false });
  assert.equal((await handle.promise).state, 'done');
  assert.deepEqual(net.calls.map(call => call.url), [URL_A, URL_B]);
});

test('setForeground: stop() while held ends the job; onIdle hears every end', async () => {
  const caches = fakeCaches(), net = fakeFetch({ [URL_A]: { size: 100 } });
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), retryDelayMs: 1, document: null });
  let idle = 0;
  cache.onIdle(() => { idle += 1; });
  cache.setForeground({ url: URL_B, busy: true });
  const handle = cache.prepare({ key: 'k', recipeId: 'r', urls: [URL_A] });
  await sleep(20);
  cache.stop();
  assert.equal((await handle.promise).state, 'aborted');
  assert.equal(cache.downloading, false);
  assert.equal(idle, 1);
  cache.setForeground({ url: null, busy: false });
  assert.equal((await cache.prepare({ key: 'k2', recipeId: 'r', urls: [URL_A] }).promise).state, 'done');
  assert.equal(idle, 2);
});
