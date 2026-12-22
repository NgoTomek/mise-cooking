// Glasses only (never the tour or the dashboard): while the glasses wait on
// their idle screen ("Choose a recipe on your phone") and are on screen, every
// offered recipe's clips are downloaded into the clip cache, one clip at a
// time, so a recipe started later skips Get ready and plays at once.
//
// - The recipe list (/api/recipes, about 31 KB gzip) is read only here, once
//   the glasses have no live cook, and read again at the start of each later
//   idle stretch (a failed re-read keeps the list already known), so a page
//   left open for days learns about added recipes and changed clips.
// - "Idle" is the idle screen ("Choose a recipe on your phone") and a
//   finished cook's summary, which stays on the glasses until the phone
//   starts another cook (app.js).
// - Order: recipes cooked before, most recent first; then the session's
//   active (last) recipe; then the rest, smallest first, so many finish early.
//   Recipes already cached are skipped.
// - A page hidden for HIDDEN_ABORT_MS stops (clip-cache.js); shown again, it
//   carries on. A cook that starts stops it: its own Get ready takes over (and
//   takes over the clip in flight when it is that recipe's).
// - Carrying on never waits for a redraw: a cook's download that is still
//   running (or still being stopped) when the glasses go idle is waited out
//   (clip-cache.js onIdle), and a reason to start that arrives while a run is
//   ending (shown again, a download ended) is replayed once that run ends.
// - Background downloads never evict and stop near the storage quota
//   (clip-cache.js `background`).
import { clipCache, HIDDEN_ABORT_MS } from './clip-cache.js';
import { cookClipUrls } from './get-ready.js';

// An estimate for a clip whose size is not known yet (bytes).
const DEFAULT_CLIP_BYTES = 3 * 1024 * 1024;
// A failed recipe-list read is not tried again sooner than this.
export const LIST_RETRY_MS = 30000;

// The order to download recipes in: [{id, urls}], cached ones left out.
// recipes: [{id, steps}]; lastUsed(id) > 0 for recipes cooked on this
// device; sizeOf(url) a known size or null.
export function downloadOrder({ recipes = [], activeId = null, lastUsed = () => 0, sizeOf = () => null, has = () => false, skip = new Set() } = {}) {
  const items = [];
  for (const [position, recipe] of recipes.entries()) {
    const urls = cookClipUrls(recipe?.steps);
    if (!recipe?.id || !urls.length || skip.has(recipe.id) || urls.every(has)) continue;
    const known = urls.map(sizeOf).filter(Number.isFinite);
    const average = known.length ? known.reduce((a, b) => a + b, 0) / known.length : DEFAULT_CLIP_BYTES;
    const bytes = urls.reduce((sum, url) => sum + (Number.isFinite(sizeOf(url)) ? sizeOf(url) : average), 0);
    items.push({ id: recipe.id, urls, used: lastUsed(recipe.id) || 0, bytes, position });
  }
  const rank = item => item.used > 0 ? 0 : item.id === activeId ? 1 : 2;
  items.sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? b.used - a.used : a.bytes - b.bytes) || a.position - b.position);
  return items.map(({ id, urls }) => ({ id, urls }));
}

// The idle line: '' until the list is known.
export function downloadAllText({ total = 0, ready = 0, state = 'running' } = {}) {
  if (!total) return '';
  if (ready >= total) return 'All recipes ready';
  if (state === 'full' || state === 'partial') return `${ready} of ${total} recipes ready`;
  return `Getting all recipes ready · ${ready} of ${total}`;
}

// loadRecipes(): the offered recipes ([{id, steps}]); activeId(): the
// session's active recipe; onChange(text): the idle line changed;
// onStorage(info): the one navigator.storage.persist() answer (?debug=input).
export function createDownloadAll({
  cache = clipCache,
  loadRecipes,
  activeId = () => null,
  onChange = () => {},
  onStorage = () => {},
  storage = globalThis.navigator?.storage,
  document: doc = globalThis.document,
  hiddenAbortMs = HIDDEN_ABORT_MS,
  now = () => Date.now(),
} = {}) {
  let idle = false, running = false, again = false, finished = false, generation = 0, recipes = null, persistAsked = false, refreshList = false;
  let hiddenSince = doc?.hidden ? now() : null, text = '', state = 'running', listFailedAt = -Infinity;
  const failed = new Set();

  const stale = g => g !== generation || !idle;
  const hiddenTooLong = () => hiddenSince !== null && now() - hiddenSince >= hiddenAbortMs;
  const readyCount = () => (recipes || []).filter(recipe => { const urls = cookClipUrls(recipe.steps); return urls.length && cache.hasAll(urls); }).length;
  function update() {
    const next = downloadAllText({ total: recipes?.length || 0, ready: readyCount(), state });
    if (next === text) return;
    text = next;
    try { onChange(text); } catch { /* the caller's own failure */ }
  }

  async function askPersist() {
    let result = 'unsupported';
    try {
      if (typeof storage?.persisted === 'function' && await storage.persisted()) result = 'already';
      else if (typeof storage?.persist === 'function') result = (await storage.persist()) ? 'granted' : 'denied';
    } catch { result = 'failed'; }
    let estimate = null;
    try { estimate = await storage?.estimate?.() ?? null; } catch { /* no estimate */ }
    try { onStorage({ persist: result, usage: estimate?.usage ?? null, quota: estimate?.quota ?? null }); } catch { /* the caller's own failure */ }
  }

  async function run(g) {
    // A Cache Storage that cannot be opened saves nothing: downloading the
    // whole catalogue into it would only spend the owner's data.
    if (!(await cache.ready()) || stale(g)) return;
    if (!persistAsked) { persistAsked = true; askPersist(); }
    if (!recipes) {
      let list;
      // A failed read is tried again on a later idle render, at most every
      // LIST_RETRY_MS (the idle screen redraws on every poll).
      if (now() - listFailedAt < LIST_RETRY_MS) return;
      try { list = await loadRecipes(); } catch { list = null; }
      if (!Array.isArray(list)) { listFailedAt = now(); return; }
      recipes = list.filter(recipe => recipe?.id && cookClipUrls(recipe.steps).length);
      refreshList = false;
    } else if (refreshList) {
      // A new idle stretch: read the list again; on failure keep the old one.
      refreshList = false;
      let list;
      try { list = await loadRecipes(); } catch { list = null; }
      if (stale(g)) return;
      if (Array.isArray(list)) recipes = list.filter(recipe => recipe?.id && cookClipUrls(recipe.steps).length);
    }
    if (stale(g)) return;
    state = 'running';
    update();
    for (;;) {
      if (stale(g) || hiddenTooLong()) return;
      // A cook's own download (still running, or still being stopped after
      // the cook ended) comes first. Its end starts this again (onIdle below),
      // with no redraw needed.
      if (cache.downloading && !cache.backgroundRunning) return;
      const [next] = downloadOrder({ recipes, activeId: activeId(), lastUsed: cache.lastUsed, sizeOf: cache.sizeOf, has: cache.has, skip: failed });
      if (!next) {
        finished = true;
        state = failed.size ? 'partial' : 'done';
        update();
        return;
      }
      const handle = cache.prepare({ key: `all:${next.id}`, recipeId: next.id, urls: next.urls, background: true });
      const result = await handle.promise;
      update();
      if (stale(g)) return;
      if (result.state === 'quota') { finished = true; state = 'full'; update(); return; }
      // Stopped (hidden too long, or another download took over): carry on
      // when shown again or on the next idle screen.
      if (result.state === 'aborted') return;
      if (result.state !== 'done') failed.add(next.id);
    }
  }

  // Starts a run when idle, shown and not done. A kick while a run is under
  // way is remembered and tried once when that run ends: the run may be on
  // its way out (a download that just stopped, a page shown again) and would
  // otherwise wait for the next redraw or visibility change.
  function kick() {
    if (running) { again = true; return; }
    again = false;
    if (!idle || finished || !cache.supported || typeof loadRecipes !== 'function' || doc?.hidden) return;
    running = true;
    const g = generation;
    run(g).catch(() => {}).finally(() => { running = false; if (again || g !== generation) kick(); });
  }

  // Any download ending (a cook's Get ready finished or stopped, or one of
  // ours) is a chance to carry on. kick() is a no-op unless idle, shown, not
  // done and not already running, so this never competes with a live cook.
  cache.onIdle?.(() => kick());

  // Called on every glasses render: true on the idle screen or a finished
  // cook's summary, false while a cook is live.
  function setIdle(on) {
    if (on) {
      if (!idle) { idle = true; finished = false; failed.clear(); generation += 1; if (recipes) refreshList = true; }
      kick();
      return;
    }
    if (!idle) return;
    idle = false;
    generation += 1;
    // A cook that started took over or replaced the download already; stop
    // one that is still a background download.
    if (cache.backgroundRunning) cache.stop();
  }

  if (doc?.addEventListener) {
    doc.addEventListener('visibilitychange', () => {
      if (doc.hidden) { hiddenSince ??= now(); return; }
      hiddenSince = null;
      kick();
    });
  }

  return {
    setIdle,
    get text() { return text; },
    get running() { return running; },
  };
}
