// Download everything (idle glasses): download-all.js with clip-cache.js on a
// fake Cache API, fetch, storage, document and storage estimate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClipCache, MEDIA_CAP_BYTES, MEDIA_INDEX_KEY } from '../web/clip-cache.js';
import { createDownloadAll, downloadOrder, downloadAllText } from '../web/download-all.js';
import { createGetReady, cookClipUrls } from '../web/get-ready.js';
import { createCook, orderedCookSteps } from '../web/guided.js';
import { glassesIdleHTML } from '../web/kitchen-ui.js';
import { bundled, fixtures } from './fixtures/load.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clip = name => `https://d1.cloudfront.net/video/${name}.mp4`;
const recipe = (id, names) => ({ id, steps: names.map(name => ({ video: { url: clip(name) } })) });

function fakeCaches({ quotaOn = () => false } = {}) {
  const store = new Map();
  const cache = {
    async keys() { return [...store.keys()].map(url => ({ url })); },
    async match(url) { const entry = store.get(url); return entry ? new Response(entry) : undefined; },
    async put(url, response) {
      if (quotaOn(url, store)) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      store.set(url, new Uint8Array(await response.arrayBuffer()));
    },
    async delete(url) { return store.delete(url); },
  };
  return { store, open: async () => cache };
}
// files: url -> {size, chunkDelay}; unknown URLs are 100 B.
function fakeFetch(files = {}) {
  const calls = [];
  let inFlight = 0, maxInFlight = 0;
  const fetch = async (url, { signal } = {}) => {
    calls.push(url);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const file = files[url] || { size: 100 };
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    let sent = 0, open = true;
    const close = () => { if (open) { open = false; inFlight -= 1; } };
    const body = new ReadableStream({
      async pull(controller) {
        if (file.chunkDelay) await sleep(file.chunkDelay);
        if (signal?.aborted) { close(); controller.error(new DOMException('Aborted', 'AbortError')); return; }
        const size = Math.min(file.chunk || 50, file.size - sent);
        controller.enqueue(new Uint8Array(size).fill(1));
        sent += size;
        if (sent >= file.size) { close(); controller.close(); }
      },
      cancel() { close(); },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(file.size) } });
  };
  return { fetch, calls, get maxInFlight() { return maxInFlight; } };
}
function memoryStorage() {
  const data = new Map();
  return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)) };
}
function fakeDocument() {
  const listeners = new Map();
  return {
    hidden: false,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    fire(type) { for (const fn of listeners.get(type) || []) fn(); },
  };
}
async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('Timed out waiting'); await sleep(2); }
}
function setup({ recipes, files, capBytes, estimate = async () => ({ usage: 0, quota: 1e12 }), storage = memoryStorage(), activeId = null, hiddenAbortMs = 30000, quotaOn, persist } = {}) {
  const doc = fakeDocument(), caches = fakeCaches({ quotaOn }), net = fakeFetch(files);
  const cache = createClipCache({ caches, fetch: net.fetch, storage, document: doc, estimate, retryDelayMs: 1, hiddenAbortMs, ...(capBytes ? { capBytes } : {}) });
  const texts = [], storageInfo = [];
  let reads = 0;
  const all = createDownloadAll({
    cache, document: doc, hiddenAbortMs,
    loadRecipes: async () => { reads += 1; return recipes; },
    activeId: () => activeId,
    onChange: text => texts.push(text),
    onStorage: info => storageInfo.push(info),
    storage: persist ?? { persist: async () => true, estimate },
  });
  return { doc, caches, net, cache, all, texts, storageInfo, storage, get reads() { return reads; } };
}

test('the cap is about 800 MB', () => {
  assert.equal(MEDIA_CAP_BYTES, 800 * 1024 * 1024);
});

test('downloadOrder: cooked recipes most recent first, then the active recipe, then the rest smallest first; cached ones skipped', () => {
  const recipes = [recipe('big', ['b1', 'b2', 'b3', 'b4']), recipe('small', ['s1']), recipe('mid', ['m1', 'm2']), recipe('active', ['a1', 'a2', 'a3']),
    recipe('cooked-old', ['o1', 'o2', 'o3', 'o4', 'o5']), recipe('cooked-new', ['n1', 'n2', 'n3', 'n4', 'n5', 'n6']), recipe('cached', ['c1']), { id: 'no-video', steps: [{}] }];
  const used = { 'cooked-old': 100, 'cooked-new': 200 };
  const order = downloadOrder({ recipes, activeId: 'active', lastUsed: id => used[id] || 0, has: url => url === clip('c1') });
  assert.deepEqual(order.map(item => item.id), ['cooked-new', 'cooked-old', 'active', 'small', 'mid', 'big']);
  assert.deepEqual(order.find(item => item.id === 'mid').urls, [clip('m1'), clip('m2')]);
  // Known sizes beat clip counts: one 50 MB clip is bigger than three small ones.
  const sized = downloadOrder({ recipes: [recipe('one-huge', ['h']), recipe('three-small', ['x', 'y', 'z'])], sizeOf: url => url === clip('h') ? 50e6 : null });
  assert.deepEqual(sized.map(item => item.id), ['three-small', 'one-huge']);
  // A partly cached recipe is still in the list; a failed one can be skipped.
  assert.deepEqual(downloadOrder({ recipes: [recipe('p', ['p1', 'p2'])], has: url => url === clip('p1') }).map(item => item.id), ['p']);
  assert.deepEqual(downloadOrder({ recipes: [recipe('p', ['p1'])], skip: new Set(['p']) }), []);
});

test('downloadAllText: progress, done, and stopped short', () => {
  assert.equal(downloadAllText({ total: 0 }), '');
  assert.equal(downloadAllText({ total: 20, ready: 6 }), 'Getting all recipes ready · 6 of 20');
  assert.equal(downloadAllText({ total: 20, ready: 20 }), 'All recipes ready');
  assert.equal(downloadAllText({ total: 20, ready: 12, state: 'full' }), '12 of 20 recipes ready');
});

test('the idle screen line is text only, with no focus stop', () => {
  const html = glassesIdleHTML({ ready: 'Getting all recipes ready · 6 of 20' });
  assert.match(html, /<p class="glasses-idle-ready" data-download-all>Getting all recipes ready · 6 of 20<\/p>/);
  assert.doesNotMatch(html, /<button|<a |tabindex="0"/);
  assert.match(glassesIdleHTML(), /data-download-all><\/p>/);
});

test('a recipe\'s clips are the same set as its cook\'s; the bundled recipes have none', () => {
  for (const item of [...bundled, ...fixtures]) {
    const fromRecipe = new Set(cookClipUrls(item.steps)), fromCook = new Set(cookClipUrls(orderedCookSteps(createCook(item, Date.now()))));
    assert.deepEqual([...fromCook].sort(), [...fromRecipe].sort(), item.id);
    assert.equal(fromRecipe.size > 0, fixtures.includes(item), item.id);
  }
});

test('idle: downloads every recipe one clip at a time, skipping cached clips, reading the list once; the line counts whole recipes', async () => {
  const recipes = [recipe('r1', ['a', 'b']), recipe('r2', ['c']), recipe('r3', ['b', 'd', 'e'])];
  const t = setup({ recipes, files: { [clip('a')]: { size: 300, chunkDelay: 1 } } });
  await t.cache.prepare({ key: 'cook', recipeId: 'r2', urls: [clip('c')] }).promise; // cooked before
  const before = t.net.calls.length;
  t.all.setIdle(true);
  t.all.setIdle(true); // every idle render calls it; one run
  await until(() => t.all.text === 'All recipes ready');
  assert.equal(t.reads, 1, 'the list is read once');
  assert.equal(t.net.maxInFlight, 1, 'one clip at a time');
  assert.deepEqual(t.net.calls.slice(before), [clip('a'), clip('b'), clip('d'), clip('e')], 'cached c is skipped; b (shared) once; smallest recipe first');
  assert.equal(t.texts[0], 'Getting all recipes ready · 1 of 3');
  assert.ok(t.texts.includes('Getting all recipes ready · 2 of 3'));
  assert.equal(t.texts.at(-1), 'All recipes ready');
  assert.deepEqual(t.storageInfo, [{ persist: 'granted', usage: 0, quota: 1e12 }], 'persist() asked once');
  // Background downloads do not mark recipes used; the cook's recipe keeps its use.
  const index = JSON.parse(t.storage.getItem(MEDIA_INDEX_KEY));
  assert.equal(index.recipes.r1.lastUsed, 0);
  assert.ok(index.recipes.r2.lastUsed > 0);
  assert.deepEqual(index.recipes.r3.urls.sort(), [clip('b'), clip('d'), clip('e')]);
  // Leaving idle and coming back starts a new pass that finds nothing to do.
  t.all.setIdle(false); t.all.setIdle(true);
  await sleep(20);
  assert.equal(t.net.calls.length, before + 4);
  assert.equal(t.reads, 2, 'a new idle stretch reads the list again');
});

test('persist(): unsupported or denied is fine and is reported once', async () => {
  const t = setup({ recipes: [recipe('r1', ['a'])], persist: { persist: async () => false } });
  t.all.setIdle(true);
  await until(() => t.all.text === 'All recipes ready');
  assert.deepEqual(t.storageInfo, [{ persist: 'denied', usage: null, quota: null }]);
  const u = setup({ recipes: [recipe('r1', ['a'])], persist: {} });
  u.all.setIdle(true);
  await until(() => u.all.text === 'All recipes ready');
  assert.equal(u.storageInfo[0].persist, 'unsupported');
});

test('not idle, or hidden, or no Cache API: nothing is read or downloaded', async () => {
  const t = setup({ recipes: [recipe('r1', ['a'])] });
  await sleep(10);
  assert.equal(t.reads, 0);
  t.doc.hidden = true;
  t.all.setIdle(true);
  await sleep(10);
  assert.equal(t.reads, 0, 'a hidden page starts nothing');
  t.doc.hidden = false; t.doc.fire('visibilitychange');
  await until(() => t.all.text === 'All recipes ready');
  const net = fakeFetch(), reads = [];
  const all = createDownloadAll({ cache: createClipCache({ caches: null, fetch: net.fetch, storage: memoryStorage() }), loadRecipes: async () => { reads.push(1); return []; }, document: fakeDocument() });
  all.setIdle(true);
  await sleep(10);
  assert.deepEqual(reads, []);
  assert.equal(net.calls.length, 0);
});

test('a cook that starts stops the background download; idle again, it carries on, skipping what is cached', async () => {
  const slow = { size: 2000, chunk: 50, chunkDelay: 2 };
  const recipes = [recipe('r1', ['a', 'b']), recipe('r2', ['c', 'd'])];
  const t = setup({ recipes, files: { [clip('a')]: slow, [clip('b')]: slow, [clip('c')]: slow, [clip('d')]: slow } });
  t.all.setIdle(true);
  await until(() => t.cache.has(clip('a')));
  t.all.setIdle(false); // another screen (a cook of something else, with nothing to download)
  await until(() => !t.cache.downloading);
  const stoppedAt = t.net.calls.length;
  await sleep(30);
  assert.equal(t.net.calls.length, stoppedAt, 'nothing more while not idle');
  assert.ok(!t.cache.has(clip('b')), 'the clip in flight was dropped');
  t.all.setIdle(true);
  await until(() => t.all.text === 'All recipes ready', 10000);
  assert.equal(t.net.calls.filter(url => url === clip('a')).length, 1, 'a is not downloaded again');
});

test('a cook of the recipe being downloaded takes the download over: the clip in flight carries on, then its plan order', async () => {
  const slow = { size: 1000, chunk: 50, chunkDelay: 2 };
  const recipes = [recipe('r1', ['a', 'b', 'c']), recipe('r2', ['x', 'y', 'z', 'w'])];
  const t = setup({ recipes, files: { [clip('a')]: slow, [clip('b')]: slow, [clip('c')]: slow } });
  t.all.setIdle(true);
  await until(() => t.cache.has(clip('a')) && t.net.calls.includes(clip('b')));
  // The phone starts r1: Get ready tracks the cook (plan order c, b, a) before the scheduler hears it.
  const shown = [];
  const getReady = createGetReady({ cache: t.cache, onPaint: () => shown.push('paint') });
  const blocking = getReady.track({ key: 'cook-r1', recipeId: 'r1', title: 'R1', urls: [clip('c'), clip('b'), clip('a')], blocking: true });
  t.all.setIdle(false);
  assert.equal(blocking, true, 'not all cached yet, so Get ready shows');
  assert.equal(t.cache.current.key, 'cook-r1');
  assert.equal(t.cache.backgroundRunning, false);
  const progress = getReady.progress;
  assert.equal(progress.total, 3);
  assert.equal(progress.done, 1, 'a already counts');
  await until(() => getReady.progress?.state === 'done', 10000);
  assert.deepEqual(t.net.calls, [clip('a'), clip('b'), clip('c')], 'b was not restarted; c followed; nothing of r2');
  const index = JSON.parse(t.storage.getItem(MEDIA_INDEX_KEY));
  assert.ok(index.recipes.r1.lastUsed > 0, 'the cook marks its recipe used');
});

test('a cook of a fully cached recipe skips Get ready and stops the background download', async () => {
  const slow = { size: 3000, chunk: 50, chunkDelay: 2 };
  const recipes = [recipe('r1', ['a']), recipe('r2', ['x', 'y'])];
  const t = setup({ recipes, files: { [clip('x')]: slow } });
  t.all.setIdle(true);
  await until(() => t.cache.has(clip('a')) && t.cache.backgroundRunning);
  const getReady = createGetReady({ cache: t.cache });
  assert.equal(getReady.track({ key: 'cook-r1', recipeId: 'r1', title: 'R1', urls: [clip('a')], blocking: true }), false, 'no Get ready');
  t.all.setIdle(false);
  await until(() => !t.cache.downloading);
  assert.ok(!t.cache.has(clip('x')));
});

test('background downloads stop at 90% of the storage quota and at the cap, and never evict', async () => {
  const recipes = [recipe('r1', ['a']), recipe('r2', ['b']), recipe('r3', ['c'])];
  // The browser's usage: 650 B of other data plus the clips; 90% of 1000 B is 900 B.
  let cacheRef = null;
  const t = setup({ recipes, estimate: async () => ({ usage: 650 + (cacheRef?.totalBytes() || 0), quota: 1000 }) });
  cacheRef = t.cache;
  // Cooked earlier (100 B): a background download must never evict it.
  await t.cache.prepare({ key: 'old', recipeId: 'old', urls: [clip('old')] }).promise;
  t.all.setIdle(true);
  await until(() => !t.all.running && /recipes ready$/.test(t.all.text));
  assert.equal(t.all.text, '1 of 3 recipes ready', 'stopped short and says so');
  assert.ok(t.cache.has(clip('a')) && !t.cache.has(clip('b')) && !t.cache.has(clip('c')), 'r1 fit (850 B); r2 would reach 950 B');
  assert.ok(t.cache.has(clip('old')), 'nothing evicted');
  assert.ok(!t.net.calls.includes(clip('c')), 'nothing after the first no-room');
  // Idle again later: still no room, so nothing more is fetched.
  const calls = t.net.calls.length;
  t.all.setIdle(false); t.all.setIdle(true);
  await until(() => !t.all.running);
  assert.ok(t.net.calls.length <= calls + 1 && !t.cache.has(clip('b')));

  // The cap: 250 B holds two 100 B clips; the third would pass it.
  const u = setup({ recipes, capBytes: 250 });
  u.all.setIdle(true);
  await until(() => !u.all.running && /recipes ready$/.test(u.all.text));
  assert.equal(u.all.text, '2 of 3 recipes ready');
  assert.equal(u.cache.totalBytes(), 200);

  // A real QuotaExceededError on a background put: stop, no eviction.
  const v = setup({ recipes, quotaOn: (url, store) => store.size >= 2 });
  await v.cache.prepare({ key: 'cook', recipeId: 'cooked', urls: [clip('k')] }).promise;
  v.all.setIdle(true);
  await until(() => !v.all.running && /recipes ready$/.test(v.all.text));
  assert.equal(v.all.text, '1 of 3 recipes ready');
  assert.ok(v.cache.has(clip('k')), 'the cooked recipe was not evicted to make room');
  assert.ok(!v.net.calls.includes(clip('c')));
});

test('a cook\'s own Get ready still evicts older recipes past the cap; background-only recipes go first', async () => {
  let clock = 1000;
  const doc = fakeDocument(), caches = fakeCaches(), net = fakeFetch();
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), document: doc, capBytes: 300, now: () => clock, estimate: async () => null });
  await cache.prepare({ key: 'cooked', recipeId: 'cooked', urls: [clip('k')] }).promise;
  clock += 10;
  await cache.prepare({ key: 'all:bg', recipeId: 'bg', urls: [clip('g')], background: true }).promise;
  clock += 10;
  await cache.prepare({ key: 'cook-new', recipeId: 'new', urls: [clip('n1'), clip('n2')] }).promise;
  assert.ok(!cache.has(clip('g')), 'the never-cooked background recipe was evicted first');
  assert.ok(cache.has(clip('k')) && cache.has(clip('n1')) && cache.has(clip('n2')));
});

test('hidden past the limit: the background download stops, and carries on when shown', async () => {
  const slow = { size: 4000, chunk: 50, chunkDelay: 2 };
  const recipes = [recipe('r1', ['a', 'b'])];
  const t = setup({ recipes, hiddenAbortMs: 20, files: { [clip('a')]: slow, [clip('b')]: slow } });
  t.all.setIdle(true);
  await until(() => t.cache.backgroundRunning);
  t.doc.hidden = true; t.doc.fire('visibilitychange');
  await until(() => !t.cache.downloading && !t.all.running);
  const stoppedAt = t.net.calls.length;
  await sleep(40);
  assert.equal(t.net.calls.length, stoppedAt, 'nothing while hidden');
  assert.equal(t.cache.current?.progress.state, 'aborted');
  t.doc.hidden = false; t.doc.fire('visibilitychange');
  await until(() => t.all.text === 'All recipes ready', 10000);
});

// The point is recipes started after a cook, so carrying on
// must not wait for a redraw or a visibility change (none comes on a still
// idle screen: it redraws only when the session changes).
test('a cook\'s download still running when the glasses go idle: the background download starts as soon as it ends, with no redraw', async () => {
  const slow = { size: 2000, chunk: 50, chunkDelay: 2 };
  const recipes = [recipe('r1', ['a', 'b']), recipe('r2', ['c'])];
  const t = setup({ recipes, files: { [clip('a')]: slow, [clip('b')]: slow } });
  // A cook's own download of r1 is under way when the idle screen appears.
  const cook = t.cache.prepare({ key: 'cook-r1', recipeId: 'r1', urls: [clip('a'), clip('b')] });
  await until(() => t.net.calls.length === 1);
  t.all.setIdle(true); // the one idle render: nothing redraws after this
  await until(() => !t.all.running);
  assert.equal(t.cache.backgroundRunning, false, 'it never competes with the cook\'s download');
  assert.deepEqual(t.net.calls, [clip('a')]);
  await cook.promise;
  await until(() => t.all.text === 'All recipes ready', 3000);
  assert.deepEqual(t.net.calls, [clip('a'), clip('b'), clip('c')], 'each clip once: r1 by the cook, then r2');
});

test('a cook\'s download being stopped as the glasses go idle (Get ready left): the background download carries on once it has stopped', async () => {
  const slow = { size: 4000, chunk: 50, chunkDelay: 2 };
  const recipes = [recipe('r1', ['a']), recipe('r2', ['c'])];
  // r2 (the session's active recipe) downloads first in the background.
  const t = setup({ recipes, activeId: 'r2', files: { [clip('a')]: slow, [clip('c')]: slow } });
  t.all.setIdle(true);
  await until(() => t.cache.backgroundRunning && t.net.calls.length === 1);
  // The phone starts r1, as app.js renders it: Get ready, then not idle.
  const getReady = createGetReady({ cache: t.cache });
  getReady.track({ key: 'cook-r1', recipeId: 'r1', title: 'R1', urls: [clip('a')], blocking: true });
  t.all.setIdle(false);
  await until(() => t.net.calls.includes(clip('a')));
  // app.js on the idle render: Get ready is left (its download is aborted,
  // still unwinding), then the download-all job is told it is idle.
  getReady.track({});
  t.all.setIdle(true); // the one idle render: nothing redraws after this
  await until(() => t.all.text === 'All recipes ready', 3000);
  assert.ok(t.cache.has(clip('a')) && t.cache.has(clip('c')));
  // Each clip was dropped once part-way (c by the cook, a with its Get ready)
  // and fetched again once.
  assert.equal(t.net.calls.filter(url => url === clip('a')).length, 2);
  assert.equal(t.net.calls.filter(url => url === clip('c')).length, 2);
});

test('shown again while the stopped run is still ending: it carries on without another visibility change', async () => {
  const slow = { size: 4000, chunk: 50, chunkDelay: 2 };
  const recipes = [recipe('r1', ['a', 'b'])];
  const t = setup({ recipes, hiddenAbortMs: 20, files: { [clip('a')]: slow, [clip('b')]: slow } });
  t.all.setIdle(true);
  await until(() => t.cache.backgroundRunning);
  // The page is shown again just as the hidden-too-long stop lands, before
  // the run has noticed it stopped.
  let shown = false;
  t.cache.onIdle(() => { if (shown || !t.doc.hidden) return; shown = true; t.doc.hidden = false; t.doc.fire('visibilitychange'); });
  t.doc.hidden = true; t.doc.fire('visibilitychange');
  await until(() => shown);
  await until(() => t.all.text === 'All recipes ready', 3000);
});

test('a Cache Storage that cannot be opened: nothing is read or downloaded (no catalogue fetched three times for nothing)', async () => {
  const net = fakeFetch(), reads = [];
  const caches = { open: async () => { throw new DOMException('denied', 'SecurityError'); } };
  const cache = createClipCache({ caches, fetch: net.fetch, storage: memoryStorage(), document: fakeDocument(), retryDelayMs: 1 });
  assert.equal(cache.supported, true, 'the API exists; opening it fails');
  const all = createDownloadAll({ cache, document: fakeDocument(), loadRecipes: async () => { reads.push(1); return [recipe('r1', ['a', 'b']), recipe('r2', ['c'])]; }, storage: {} });
  all.setIdle(true);
  await until(() => !all.running);
  await sleep(20);
  assert.deepEqual(net.calls, [], 'no clip is fetched');
  assert.deepEqual(reads, [], 'the list is not even read');
});

test('the list is read again at the start of each later idle stretch (not on every idle render); a failed re-read keeps the old list', async () => {
  let recipes = [recipe('r1', ['a'])];
  let failNext = false;
  const t = setup({ recipes });
  // setup's loadRecipes returns the array it was given; swap it per stretch.
  const doc = fakeDocument(), reads = [];
  const all = createDownloadAll({
    cache: t.cache, document: doc, storage: {},
    loadRecipes: async () => { reads.push(1); if (failNext) throw new Error('offline'); return recipes; },
  });
  all.setIdle(true);
  await until(() => all.text === 'All recipes ready');
  all.setIdle(true); all.setIdle(true);
  await sleep(10);
  assert.equal(reads.length, 1, 'idle renders in one stretch read it once');
  // A cook, then idle again, with a recipe added meanwhile.
  all.setIdle(false);
  recipes = [recipe('r1', ['a']), recipe('r2', ['b'])];
  all.setIdle(true);
  await until(() => all.text === 'All recipes ready' && t.cache.has(clip('b')));
  assert.equal(reads.length, 2, 'a new idle stretch reads it again');
  // The next stretch's read fails: the known list stays and nothing breaks.
  all.setIdle(false);
  failNext = true;
  all.setIdle(true);
  await until(() => reads.length === 3 && !all.running);
  assert.equal(all.text, 'All recipes ready');
});
