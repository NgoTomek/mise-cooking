// Get ready: a cook's step clips are downloaded once, ONE AT A TIME, into
// Cache Storage in the viewer's own browser, so every step then plays from
// the local copy with no network at all. Nothing is rehosted or transcoded:
// the bytes are the recipe's own clips exactly as served, so the clip host
// must send `access-control-allow-origin` for a CORS fetch to read them.
//
// Posters are NOT stored: without a CORS header they could only be cached as
// opaque responses that a page cannot read back (and Chrome pads each opaque
// entry by megabytes of quota).
// A clip played from the local copy shows its first frame within a few
// milliseconds, so the player simply skips the poster for it.
//
// Meta's storage guidance applies: Cache Storage can be evicted and writes can
// fail with QuotaExceededError. Correctness never depends on this cache: a clip
// that is not cached (or whose copy cannot be read) streams as before.

export const MEDIA_CACHE = 'mise-media-v1';
// Whole recipes not used most recently are evicted past this total. 800 MB
// holds a library of about twenty recipes with clips,
// so the idle 'download everything' (download-all.js) can keep them all.
export const MEDIA_CAP_BYTES = 800 * 1024 * 1024;
// A background download (prepare({background: true})) stops once the
// browser's storage estimate reaches this share of its quota. It never evicts:
// only a cook's own Get ready makes room.
export const QUOTA_FRACTION = 0.9;
// Sizes and last use, per viewer, so eviction can pick whole recipes.
export const MEDIA_INDEX_KEY = 'mise.mediaIndex.v1';
// A failed clip is tried again this many times (three attempts in all).
export const CLIP_RETRIES = 2;
export const RETRY_DELAY_MS = 1000;
// A page hidden this long stops downloading; it resumes when shown again.
export const HIDDEN_ABORT_MS = 30000;
// The clip on screen streaming from the network has the link to itself
// (setForeground). Once it no longer needs it, the download carries on after
// this pause, so a browser briefly resuming the clip's fetch does not start
// and drop a download over and over.
export const FOREGROUND_RELEASE_MS = 1000;

const isAbort = error => error?.name === 'AbortError';
const isQuota = error => error?.name === 'QuotaExceededError' || error?.code === 22;
const noRoom = () => new DOMException('No room for background downloads', 'QuotaExceededError');
function defaultEstimate() {
  try { return globalThis.navigator?.storage?.estimate?.() ?? null; } catch { return null; }
}

function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => { signal?.removeEventListener?.('abort', stop); resolve(); }, ms);
    function stop() { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }
    signal?.addEventListener?.('abort', stop, { once: true });
  });
}

// '4 of 11 videos · 18 / 46 MB' ('~46' while the total is still an estimate).
// Exported so a phone status card could show the same words later, if the
// glasses ever report their progress (the phone cannot see their cache).
export function formatMediaProgress(progress) {
  if (!progress) return '';
  const mb = bytes => (bytes / 1048576).toFixed(bytes >= 10 * 1048576 ? 0 : 1).replace(/\.0$/, '');
  const count = `${progress.done} of ${progress.total} video${progress.total === 1 ? '' : 's'}`;
  if (!progress.bytesTotal) return progress.bytesDone ? `${count} · ${mb(progress.bytesDone)} MB` : count;
  return `${count} · ${mb(Math.min(progress.bytesDone, progress.bytesTotal))} / ${progress.estimated ? '~' : ''}${mb(progress.bytesTotal)} MB`;
}

// 'about 1 min left' once the speed is known.
export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 45) return 'less than a minute left';
  return `about ${Math.max(1, Math.round(seconds / 60))} min left`;
}

export function createClipCache({
  caches: cacheStorage = globalThis.caches,
  fetch: fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null,
  storage = defaultStorage(),
  now = () => Date.now(),
  capBytes = MEDIA_CAP_BYTES,
  retryDelayMs = RETRY_DELAY_MS,
  hiddenAbortMs = HIDDEN_ABORT_MS,
  releaseMs = FOREGROUND_RELEASE_MS,
  document: doc = globalThis.document,
  estimate = defaultEstimate,
  quotaFraction = QUOTA_FRACTION,
} = {}) {
  const supported = !!cacheStorage && typeof cacheStorage.open === 'function' && typeof fetchImpl === 'function';
  const cached = new Set();
  let loaded = false, readyPromise = null, job = null, parked = null, hiddenTimer = null;
  // What the player says about the clip on screen (setForeground): `url` is
  // streaming from the network (downloaded last); `busy` while it is still
  // fetching it, when nothing here downloads.
  const foreground = { url: null, busy: false };
  let releaseTimer = null;
  const linkWaiters = new Set(), idleListeners = new Set();

  // ---- The per-viewer index: {sizes: {url: bytes}, recipes: {id: {urls, lastUsed}}} ----
  let index = { sizes: {}, recipes: {} };
  try {
    const raw = JSON.parse(storage?.getItem(MEDIA_INDEX_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      for (const [url, bytes] of Object.entries(raw.sizes || {})) if (Number.isFinite(bytes) && bytes >= 0) index.sizes[url] = bytes;
      for (const [id, entry] of Object.entries(raw.recipes || {})) {
        if (Array.isArray(entry?.urls) && Number.isFinite(entry.lastUsed)) index.recipes[id] = { urls: entry.urls.filter(u => typeof u === 'string'), lastUsed: entry.lastUsed };
      }
    }
  } catch { /* storage is optional; sizes are re-learnt */ }
  function saveIndex() {
    try { storage?.setItem(MEDIA_INDEX_KEY, JSON.stringify(index)); } catch { /* kept in memory for this visit */ }
  }

  function ready() {
    if (!supported) return Promise.resolve(false);
    readyPromise ||= (async () => {
      try {
        const cache = await cacheStorage.open(MEDIA_CACHE);
        for (const request of await cache.keys()) cached.add(typeof request === 'string' ? request : request.url);
        // Sizes of entries the browser evicted are forgotten.
        for (const url of Object.keys(index.sizes)) if (!cached.has(url)) delete index.sizes[url];
        saveIndex();
        return true;
      } catch { return false; } finally { loaded = true; }
    })();
    return readyPromise;
  }

  const has = url => cached.has(url);
  const totalBytes = () => [...cached].reduce((sum, url) => sum + (index.sizes[url] || 0), 0);

  // A background download lists its recipe's clips (so eviction treats them
  // as a whole recipe) without marking the recipe used: recipes nobody has
  // cooked stay the first to go when a cook's Get ready needs room.
  function register(recipeId, urls) {
    if (!recipeId) return;
    const entry = index.recipes[recipeId] || { urls: [], lastUsed: 0 };
    entry.urls = [...new Set([...entry.urls, ...urls])];
    index.recipes[recipeId] = entry;
    saveIndex();
  }
  const lastUsed = recipeId => index.recipes[recipeId]?.lastUsed || 0;
  const sizeOf = url => index.sizes[url] ?? null;

  // Background only: whether `expected` more bytes fit under the cap and
  // under QUOTA_FRACTION of the browser's quota (when it gives an estimate).
  async function roomFor(expected = 0) {
    if (totalBytes() + expected > capBytes) return false;
    try {
      const found = await estimate?.();
      if (found && Number(found.quota) > 0 && (Number(found.usage) || 0) + expected >= found.quota * quotaFraction) return false;
    } catch { /* no estimate: the cap alone applies */ }
    return true;
  }

  function touch(recipeId, urls = null) {
    if (!recipeId) return;
    const entry = index.recipes[recipeId] || { urls: [], lastUsed: 0 };
    if (urls) entry.urls = [...new Set(urls)];
    entry.lastUsed = now();
    index.recipes[recipeId] = entry;
    saveIndex();
  }

  async function remove(urls) {
    let cache = null;
    try { cache = await cacheStorage.open(MEDIA_CACHE); } catch { /* nothing to delete from */ }
    for (const url of urls) {
      cached.delete(url);
      delete index.sizes[url];
      try { await cache?.delete(url); } catch { /* already gone */ }
    }
    saveIndex();
  }

  // Drop a copy that turned out unreadable or unplayable; it streams instead.
  const forget = url => remove([url]);

  // Frees space for `need` more bytes under the cap: entries no recipe lists
  // first, then whole recipes, least recently used first, never `keepId`'s
  // clips. Returns the bytes freed.
  async function evict(keepId, need = 0, { force = false } = {}) {
    const before = totalBytes();
    const freed = () => before - totalBytes();
    // After a quota error the browser's own limit is below the cap: free at
    // least `need` bytes. Otherwise stay under the cap.
    const over = () => force ? freed() < need : totalBytes() + need > capBytes;
    const keep = new Set(index.recipes[keepId]?.urls || []);
    const listed = new Set(Object.values(index.recipes).flatMap(entry => entry.urls));
    const orphans = [...cached].filter(url => !listed.has(url) && !keep.has(url));
    if (orphans.length && over()) await remove(orphans);
    const victims = Object.entries(index.recipes).filter(([id]) => id !== keepId).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [id, entry] of victims) {
      if (!over()) break;
      delete index.recipes[id];
      const stillListed = new Set([...keep, ...Object.values(index.recipes).flatMap(other => other.urls)]);
      await remove(entry.urls.filter(url => cached.has(url) && !stillListed.has(url)));
    }
    saveIndex();
    return freed();
  }

  // An object URL for a cached clip, or null (not cached, unreadable).
  // The caller owns it and must revoke it.
  async function objectUrl(url) {
    if (!supported || !cached.has(url)) return null;
    try {
      const cache = await cacheStorage.open(MEDIA_CACHE);
      const response = await cache.match(url);
      if (!response) { cached.delete(url); return null; }
      const blob = await response.blob();
      if (!blob.size) { forget(url); return null; }
      return URL.createObjectURL(blob);
    } catch { return null; }
  }

  async function readBody(response, onBytes, signal) {
    const type = response.headers.get('content-type') || '';
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader(), chunks = [];
      try {
        for (;;) {
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          onBytes(value.byteLength);
        }
      } catch (error) {
        try { reader.cancel().catch(() => {}); } catch { /* already closed */ }
        throw error;
      }
      return new Blob(chunks, { type });
    }
    const blob = await response.blob();
    onBytes(blob.size);
    return blob;
  }

  function snapshot(j) { return { ...j.progress, failed: [...j.progress.failed] }; }
  function emit(j, force = false) {
    const t = now();
    if (!force && t - j.emittedAt < 200) return;
    j.emittedAt = t;
    const p = j.progress;
    // Speed from this run's own downloaded bytes, once there is a second of it.
    const elapsed = j.firstByteAt ? (t - j.firstByteAt) / 1000 : 0;
    p.speedBps = elapsed >= 1 && j.received > 0 ? j.received / elapsed : null;
    // The total: known sizes, the clip in flight, and the average for the rest.
    const known = j.urls.map(url => index.sizes[url] ?? (j.inflight?.url === url && j.inflight.expected ? j.inflight.expected : null));
    const sizes = known.filter(value => value !== null);
    const unknown = known.length - sizes.length;
    const average = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : null;
    p.bytesTotal = average === null ? 0 : Math.round(sizes.reduce((a, b) => a + b, 0) + unknown * average);
    p.estimated = unknown > 0;
    p.etaSeconds = p.speedBps && p.bytesTotal ? Math.max(0, (p.bytesTotal - p.bytesDone) / p.speedBps) : null;
    const view = snapshot(j);
    for (const listener of j.listeners) { try { listener(view); } catch { /* a listener's own failure */ } }
  }

  async function putWithQuota(j, url, blob, type) {
    const cache = await cacheStorage.open(MEDIA_CACHE);
    const response = () => new Response(blob, { status: 200, headers: { 'content-type': type || blob.type || 'video/mp4', 'content-length': String(blob.size) } });
    try {
      await cache.put(url, response());
    } catch (error) {
      if (!isQuota(error)) throw error;
      // A background download never makes room; it just stops.
      if (j.background) throw error;
      // Make room from other recipes once, then give up for this run.
      const freed = await evict(j.recipeId, blob.size, { force: true });
      if (!freed) throw error;
      await cache.put(url, response());
    }
  }

  async function downloadOne(j, url) {
    // Its own controller, so the clip on screen can take the link back from
    // this one download (setForeground) without ending the job.
    const download = new AbortController();
    j.yielded = false;
    const follow = () => download.abort();
    j.controller.signal.addEventListener('abort', follow, { once: true });
    j.download = download;
    try { await fetchAndStore(j, url, download.signal); } finally {
      j.download = null;
      j.controller.signal.removeEventListener('abort', follow);
    }
  }

  async function fetchAndStore(j, url, signal) {
    if (j.background && !(await roomFor())) throw noRoom();
    const response = await fetchImpl(url, { mode: 'cors', credentials: 'omit', signal });
    if (!response || response.status !== 200) throw new Error(`HTTP ${response?.status}`);
    const type = response.headers.get('content-type') || '';
    if (/^text\//i.test(type)) throw new Error('Not a video');
    const expected = Number(response.headers.get('content-length')) || 0;
    if (j.background && expected && !(await roomFor(expected))) {
      try { response.body?.cancel?.().catch?.(() => {}); } catch { /* already closed */ }
      throw noRoom();
    }
    j.inflight = { url, expected, received: 0 };
    emit(j, true);
    const blob = await readBody(response, bytes => {
      j.firstByteAt ||= now();
      j.inflight.received += bytes;
      j.received += bytes;
      j.progress.bytesDone += bytes;
      emit(j);
    }, signal);
    if (expected && !response.headers.get('content-encoding') && blob.size !== expected) throw new Error('Incomplete download');
    await putWithQuota(j, url, blob, type);
    cached.add(url);
    index.sizes[url] = blob.size;
    j.inflight = null;
    saveIndex();
    // Over the cap: older recipes go, never this one (a background download
    // checked for room first and never evicts).
    if (!j.background && totalBytes() > capBytes) await evict(j.recipeId);
  }

  async function run(j) {
    await ready();
    const p = j.progress;
    p.done = j.urls.filter(has).length;
    p.bytesDone = j.urls.filter(has).reduce((sum, url) => sum + (index.sizes[url] || 0), 0);
    emit(j, true);
    const attempts = new Map(), failed = new Set();
    try {
      for (;;) {
        // Never alongside the clip on screen while it is still streaming.
        await waitForLink(j);
        const pending = j.urls.filter(url => !has(url) && !failed.has(url));
        if (!pending.length) break;
        // In plan order, except the clip streaming on screen goes last.
        const url = pending.find(candidate => candidate !== foreground.url) ?? pending[0];
        try {
          p.current = url;
          await downloadOne(j, url);
          p.done += 1;
        } catch (error) {
          // A part-downloaded attempt's bytes no longer count.
          if (j.inflight?.url === url) { p.bytesDone -= j.inflight.received; j.received -= j.inflight.received; j.inflight = null; }
          if (j.controller.signal.aborted) throw error;
          // The clip on screen took the link: tried again later, not a failure.
          if (j.yielded) { j.yielded = false; continue; }
          if (isAbort(error)) throw error;
          if (isQuota(error)) { p.state = 'quota'; return; }
          const attempt = attempts.get(url) ?? 0;
          if (attempt >= CLIP_RETRIES) { p.failed.push(url); failed.add(url); continue; }
          attempts.set(url, attempt + 1);
          await abortableSleep(retryDelayMs * (attempt + 1), j.controller.signal);
        }
        finally { emit(j, true); }
      }
      p.state = p.done === p.total ? 'done' : 'incomplete';
    } catch (error) {
      p.state = isAbort(error) || j.controller.signal.aborted ? 'aborted' : 'incomplete';
    } finally {
      p.current = null;
      j.running = false;
      if (job === j && !j.background) touch(j.recipeId);
      emit(j, true);
      if (job === j) for (const listener of idleListeners) { try { listener(); } catch { /* a listener's own failure */ } }
    }
  }

  function waitForLink(j) {
    const signal = j.controller.signal;
    if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    if (!foreground.busy) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const go = () => { signal.removeEventListener('abort', stop); resolve(); };
      function stop() { linkWaiters.delete(go); reject(new DOMException('Aborted', 'AbortError')); }
      linkWaiters.add(go);
      signal.addEventListener('abort', stop, { once: true });
    });
  }

  // The player reports the clip on screen: `url` when it streams from the
  // network (null for a local copy or no clip), `busy` while that stream
  // still needs the link. While busy nothing downloads: a download in flight
  // is dropped (its bytes no longer count) and tried again afterwards.
  function setForeground({ url = null, busy = false } = {}) {
    foreground.url = url || null;
    if (busy) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
      if (foreground.busy) return;
      foreground.busy = true;
      if (job?.running && job.download) {
        job.yielded = true;
        job.download.abort();
      }
    } else if (foreground.busy && !releaseTimer) {
      releaseTimer = setTimeout(() => {
        releaseTimer = null;
        foreground.busy = false;
        const waiting = [...linkWaiters];
        linkWaiters.clear();
        for (const go of waiting) go();
      }, releaseMs);
    }
  }

  // Downloads `urls` (repeats ignored) for a cook. The same key while running
  // returns the running download (adding the listener); another key aborts it.
  // `background` (download-all.js, idle glasses): never evicts, stops at the
  // cap or QUOTA_FRACTION of the quota, is not resumed by this module after
  // the page was hidden, and does not mark the recipe used. A cook's download
  // for the recipe a background download is fetching takes that download
  // over, so the clip in flight carries on and the rest follow in plan order.
  function prepare({ key, recipeId = null, urls = [], onProgress = null, background = false } = {}) {
    if (job && job.key === key && job.running) {
      if (onProgress) job.listeners.add(onProgress);
      emit(job, true);
      return job.handle;
    }
    const list = [...new Set(urls.filter(url => typeof url === 'string' && url))];
    if (job?.running && job.background && !background && recipeId && job.recipeId === recipeId) return adopt(job, { key, list, onProgress });
    if (job?.running) job.controller.abort();
    parked = null;
    const j = {
      key, recipeId, urls: list, background, controller: new AbortController(), listeners: new Set(onProgress ? [onProgress] : []),
      running: true, emittedAt: 0, firstByteAt: 0, received: 0, inflight: null, download: null, yielded: false,
      progress: { key, recipeId, state: supported ? 'running' : 'unsupported', total: list.length, done: 0, failed: [],
        bytesDone: 0, bytesTotal: 0, estimated: true, speedBps: null, etaSeconds: null, current: null },
    };
    j.handle = {
      key,
      get progress() { return snapshot(j); },
      get running() { return j.running; },
      abort: () => j.controller.abort(),
      promise: null,
    };
    job = j;
    if (!supported) {
      j.running = false;
      j.handle.promise = Promise.resolve(snapshot(j));
      return j.handle;
    }
    if (background) register(recipeId, list); else touch(recipeId, list);
    j.handle.promise = run(j).then(() => snapshot(j));
    return j.handle;
  }

  // A cook's download takes over the background download of its recipe: the
  // same run carries on with the cook's list, counted afresh.
  function adopt(j, { key, list, onProgress }) {
    parked = null;
    j.background = false;
    j.key = key;
    j.urls = list;
    j.handle.key = key;
    if (onProgress) j.listeners.add(onProgress);
    const p = j.progress, inList = new Set(list);
    p.key = key;
    p.total = list.length;
    p.done = list.filter(has).length;
    p.failed = p.failed.filter(url => inList.has(url));
    p.bytesDone = list.filter(has).reduce((sum, url) => sum + (index.sizes[url] || 0), 0)
      + (j.inflight && inList.has(j.inflight.url) ? j.inflight.received : 0);
    touch(j.recipeId, list);
    emit(j, true);
    return j.handle;
  }

  // Stops any download (the cook changed or ended). Cached clips stay.
  function stop() {
    parked = null;
    if (job?.running) job.controller.abort();
  }

  // A page hidden for a while stops; shown again, it carries on (skipping
  // what is already cached).
  if (supported && doc?.addEventListener) {
    doc.addEventListener('visibilitychange', () => {
      clearTimeout(hiddenTimer);
      if (doc.hidden) {
        hiddenTimer = setTimeout(() => {
          if (!job?.running) return;
          // download-all.js starts its own downloads again when shown.
          if (job.background) { job.controller.abort(); return; }
          parked = { key: job.key, recipeId: job.recipeId, urls: job.urls, listeners: [...job.listeners] };
          job.controller.abort();
        }, hiddenAbortMs);
      } else if (parked && !job?.running) {
        const { listeners, ...params } = parked;
        parked = null;
        prepare(params);
        for (const listener of listeners) job.listeners.add(listener);
        emit(job, true);
      }
    });
  }

  return {
    supported, ready, has, objectUrl, forget, touch, prepare, stop, evict, setForeground, lastUsed, sizeOf,
    get loaded() { return loaded; },
    // Whether a cook's download is under way (held for the clip on screen or
    // not): the player's next-clip warm leaves the prefetching to it.
    get downloading() { return !!job?.running; },
    // Whether the download under way is a background one (download-all.js).
    get backgroundRunning() { return !!job?.running && !!job.background; },
    // fn() runs whenever a download ends (finished, short, or stopped).
    onIdle(fn) { idleListeners.add(fn); return () => idleListeners.delete(fn); },
    get current() { return job?.handle ?? null; },
    totalBytes,
    // Whether every listed URL is cached (unknown before ready()).
    hasAll: urls => urls.every(has),
  };
}

// Streaming only, as before Get ready: /glasses?media=stream, or
// localStorage 'mise.media' = 'stream' (the streaming-path browser suites set
// it). Nothing is downloaded, the view never shows and clips stream.
export const MEDIA_MODE_KEY = 'mise.media';
function streamingOnly() {
  try { if (new URLSearchParams(globalThis.location?.search || '').get('media') === 'stream') return true; } catch { /* no address */ }
  try { return globalThis.localStorage?.getItem(MEDIA_MODE_KEY) === 'stream'; } catch { return false; }
}

// The app's one cache.
export const clipCache = createClipCache(streamingOnly() ? { caches: null } : {});
