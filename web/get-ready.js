// Glasses only (never the automated tour): before a cook's first step, its
// clips are downloaded once (clip-cache.js) while a calm full-screen view says
// how far along that is: one wait up front instead of a pause at every step.
//
// - A cook with nothing started yet, whose clips are not all cached, shows the
//   view. Focus sits on "Start cooking now", which leaves the view at once;
//   the download carries on and clips not yet cached stream as before.
// - When every clip is cached the view says "All videos ready" and its
//   focused button becomes "Start cooking"; one pinch goes to the first step.
//   It never continues by itself: a pinch aimed at "Start cooking" as the
//   screen changed would record the first step unseen.
// - A cook already under way is never blocked: its clips download quietly.
// - Nothing here writes the kitchen session or takes a history entry, so the
//   glasses' Back behaves as it does anywhere else in Mise.
import { clipCache, formatMediaProgress, formatEta } from './clip-cache.js';
import { normalizeVideoSpec } from './step-video.js';

// Download states that end a cook's Get ready ('aborted' is not one: a
// parked download resumes as a new job).
const TERMINAL = new Set(['done', 'incomplete', 'quota']);

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// A cook's clip URLs in plan order (the first step's clip first), repeats
// removed: split steps that reuse one clip download it once. Steps a cook
// under way has already completed come last, so its download starts with the
// clips still ahead of it.
export function cookClipUrls(steps) {
  const urls = [], list = steps || [];
  const completed = step => Number.isFinite(step?.completedAt);
  for (const step of [...list.filter(step => !completed(step)), ...list.filter(completed)]) {
    const url = normalizeVideoSpec(step?.video)?.url;
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

function fraction(progress) {
  if (!progress?.total) return 1;
  if (progress.bytesTotal) return Math.max(0, Math.min(1, progress.bytesDone / progress.bytesTotal));
  return progress.done / progress.total;
}

// phase: 'loading' | 'ready' | 'incomplete' | 'quota'
function copy(progress, phase) {
  const missing = progress ? progress.total - progress.done : 0;
  if (phase === 'ready') return { heading: 'All videos ready', line: '', button: 'Start cooking', primary: true };
  if (phase === 'quota') return { heading: 'No room for more videos', line: `${progress.done} of ${progress.total} are saved on your glasses. The rest will load as you cook.`, button: 'Start cooking', primary: true };
  if (phase === 'incomplete') return { heading: 'Some videos will stream', line: `${missing} video${missing === 1 ? '' : 's'} couldn’t be saved. ${missing === 1 ? 'It' : 'They'} will load as you cook.`, button: 'Start cooking', primary: true };
  return { heading: 'Getting your videos ready', line: 'Set out your ingredients while this finishes.', button: 'Start cooking now', primary: false };
}
// Why the cook is waiting, in one short line, while loading.
export const GET_READY_WHY = 'Downloading the videos once so they play instantly while you cook';
const whyFor = phase => phase === 'loading' ? GET_READY_WHY : '';

export function getReadyHTML({ key, title, progress, phase = 'loading' }) {
  const text = copy(progress, phase), percent = Math.round(fraction(progress) * 100);
  const eta = phase === 'loading' ? formatEta(progress?.etaSeconds) : '';
  return `<section class="get-ready" data-get-ready="${esc(key)}" data-get-ready-phase="${esc(phase)}" aria-labelledby="get-ready-heading">
  <h1 id="get-ready-heading" tabindex="-1" data-get-ready-heading>${esc(text.heading)}</h1>
  <p class="get-ready-why" data-get-ready-why>${esc(whyFor(phase))}</p>
  <p class="get-ready-title">${esc(title)}</p>
  <p class="get-ready-count" data-get-ready-count>${esc(formatMediaProgress(progress))}</p>
  <div class="get-ready-bar" role="progressbar" aria-label="Videos downloaded" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" data-get-ready-bar><span style="width:${percent}%"></span></div>
  <p class="get-ready-eta" data-get-ready-eta aria-live="polite">${esc(eta)}</p>
  <p class="get-ready-line" data-get-ready-line>${esc(text.line)}</p>
  <div class="get-ready-actions">
    <button class="button ${text.primary ? 'primary' : 'quiet'} get-ready-start" data-action="get-ready-start" data-get-ready-button>${esc(text.button)}</button>
    <button class="button quiet" data-action="ingredients">Ingredients</button>
  </div>
</section>`;
}

// Updates the view in place, so focus and the screen reader's place survive.
function paintInPlace(section, { progress, phase }) {
  const text = copy(progress, phase), percent = Math.round(fraction(progress) * 100);
  const set = (selector, value) => { const node = section.querySelector(selector); if (node && node.textContent !== value) node.textContent = value; };
  section.dataset.getReadyPhase = phase;
  set('[data-get-ready-heading]', text.heading);
  set('[data-get-ready-why]', whyFor(phase));
  set('[data-get-ready-count]', formatMediaProgress(progress));
  set('[data-get-ready-eta]', phase === 'loading' ? formatEta(progress?.etaSeconds) : '');
  set('[data-get-ready-line]', text.line);
  const button = section.querySelector('[data-get-ready-button]');
  if (button) {
    if (button.textContent !== text.button) button.textContent = text.button;
    button.classList.toggle('primary', text.primary);
    button.classList.toggle('quiet', !text.primary);
  }
  const bar = section.querySelector('[data-get-ready-bar]');
  if (bar) {
    bar.setAttribute('aria-valuenow', String(percent));
    bar.firstElementChild.style.width = `${percent}%`;
  }
}

// onPaint(): the app redraws (the view, or the cook once it has continued).
// onSettled(): the download ended (all saved, or short: failed clips, no
// room); the button has become "Start cooking" and should take focus.
export function createGetReady({ cache = clipCache, onPaint = () => {}, onSettled = () => {} } = {}) {
  // mode: 'showing' | 'finishing' | 'background' | 'done'
  let active = null;

  // Runs once per cook, from whichever comes first: the job's final progress
  // (every listener gets it, including after a hidden page's download was
  // parked and resumed as a new job) or the first job's promise.
  function settle(entry, progress) {
    if (active !== entry || entry.settled) return;
    entry.progress = progress;
    if (!TERMINAL.has(progress.state)) return;
    entry.settled = true;
    const complete = progress.state === 'done' || (progress.total > 0 && progress.done === progress.total);
    if (entry.mode === 'showing') {
      if (complete) {
        // Waits for the cook's pinch on "Start cooking" (dismiss).
        entry.mode = 'finishing';
        entry.phase = 'ready';
        onPaint();
        onSettled();
      } else {
        entry.phase = progress.state === 'quota' ? 'quota' : 'incomplete';
        onPaint();
        onSettled();
      }
    } else if (complete) entry.mode = 'done';
  }

  // Called on every glasses render with the live cook (or null). Returns
  // whether the Get-ready view should be on screen.
  function track({ key = null, recipeId = null, title = '', urls = [], blocking = false } = {}) {
    if (!key) {
      if (active) { clearTimeout(active.timer); cache.stop(); active = null; }
      return false;
    }
    if (!active || active.key !== key) {
      if (active) clearTimeout(active.timer);
      const entry = { key, recipeId, title, urls, mode: 'background', phase: 'loading', progress: null, timer: null, settled: false };
      active = entry;
      if (!cache.supported || !urls.length) { entry.mode = 'done'; cache.stop(); return false; }
      if (cache.hasAll(urls)) {
        entry.mode = 'done';
        cache.stop();
        cache.touch(recipeId, urls);
        return false;
      }
      entry.mode = blocking ? 'showing' : 'background';
      const handle = cache.prepare({ key, recipeId, urls, onProgress: progress => {
        if (active !== entry || entry.settled) return;
        entry.progress = progress;
        if (TERMINAL.has(progress.state)) settle(entry, progress);
        else if (entry.mode === 'showing' && progress.state === 'running') onPaint();
      } });
      entry.progress = handle.progress;
      handle.promise.then(progress => settle(entry, progress));
    }
    // The cook got under way elsewhere (another screen): never block it.
    if (!blocking && (active.mode === 'showing' || active.mode === 'finishing')) {
      clearTimeout(active.timer);
      active.mode = active.phase === 'ready' ? 'done' : 'background';
    }
    return active.mode === 'showing' || active.mode === 'finishing';
  }

  // "Start cooking now": the view goes; the download carries on.
  function dismiss() {
    if (!active) return;
    clearTimeout(active.timer);
    if (active.mode === 'showing' || active.mode === 'finishing') active.mode = active.phase === 'ready' ? 'done' : 'background';
  }

  // Draws the view into `root`, or updates it in place when it is there.
  function paint(root) {
    if (!active || !root) return;
    const section = root.querySelector('.get-ready');
    const view = { key: active.key, title: active.title, progress: active.progress, phase: active.phase };
    if (section && section.dataset.getReady === active.key) paintInPlace(section, view);
    else root.innerHTML = getReadyHTML(view);
  }

  return {
    track, dismiss, paint,
    get showing() { return !!active && (active.mode === 'showing' || active.mode === 'finishing'); },
    get progress() { return active?.progress ?? null; },
  };
}
