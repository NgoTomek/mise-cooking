// One reusable media node survives the app's full-screen renders. This module
// deliberately has no access to the recipe, timers, or cooking progress.
import { clipCache } from './clip-cache.js';
let current = null;
// Glasses: a clip downloaded by Get ready plays from its local copy through an
// object URL. Only the player's own node (and a node it keeps for the next
// step showing the same clip) ever holds one; it is revoked when released.
const objectUrls = new WeakMap();
function releaseObjectUrl(video) {
  const url = objectUrls.get(video);
  if (!url) return;
  objectUrls.delete(video);
  try { URL.revokeObjectURL(url); } catch { /* already released */ }
}
// ?debug=input logs where each clip came from ('clip from cache' / network).
function announceSource(video, source, url) {
  video.dataset.clipSource = source;
  try { document.dispatchEvent(new CustomEvent('mise:clip-source', { detail: { source, url } })); } catch { /* no listeners */ }
}
// Glasses only: at most one hidden, muted <video> buffers the clip app.js
// predicts comes next (warmStepVideo). It starts only once the clip on screen
// is buffered to the end of its segment (or has failed), and becomes the
// player's own node when that clip arrives.
let warm = null;
let warmWanted = null;
// When Get ready's download ends (or stops), the next-clip warm may start.
clipCache.onIdle(() => startWarm());

// A clip is only given up on when NOTHING has arrived for this long. Chrome
// fires `stalled` after ~3 s without bytes, which on the glasses' link is
// routine. The browser keeps receiving bytes (progress fires every ~350 ms)
// whenever the link is merely slow, so a
// 30 s silence is a dead request rather than a slow one. 30 s also covers a
// radio wake-up or a brief Wi-Fi handover, and is still short enough that a
// cook who asked for the clip is offered Retry before they give up on it.
export const LOAD_GIVE_UP_MS = 30000;
// A 'Sound blocked' notice is shown briefly, then the status clears.
const NOTICE_MS = 4000;
// 'Loading clip…' appears only once the clip has been waiting this long.
// Brief rebuffering on a slow link is normal and the frame simply holds; a
// status flashing on every micro-stall reads as the app freezing.
export const LOADING_NOTICE_DELAY_MS = 1500;

function httpsUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\s\\\u0000-\u001f]/u.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.port !== '0' ? url.href : null;
  } catch {
    return null;
  }
}

export function normalizeVideoSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const startSeconds = Number.isFinite(spec.startSeconds) && spec.startSeconds >= 0 ? spec.startSeconds : 0;
  return {
    url: httpsUrl(spec.url),
    sourceUrl: httpsUrl(spec.sourceUrl),
    posterUrl: httpsUrl(spec.posterUrl),
    credit: typeof spec.credit === 'string' ? spec.credit : '',
    caption: typeof spec.caption === 'string' ? spec.caption : '',
    startSeconds,
    endSeconds: Number.isFinite(spec.endSeconds) ? spec.endSeconds : null,
  };
}

export function clipBounds(spec, duration) {
  const knownDuration = Number.isFinite(duration) && duration >= 0 ? duration : null;
  const start = spec.startSeconds;
  const end = spec.endSeconds === null
    ? knownDuration
    : knownDuration === null ? spec.endSeconds : Math.min(spec.endSeconds, knownDuration);
  return { start, end, valid: end === null || end > start };
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function stopWatch(state) {
  if (state.frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.frame);
  state.frame = null;
}

function setStatus(state, message) {
  state.status.textContent = message;
  state.status.dataset.important = String(/unavailable|retry|invalid|loading|buffering|could not|cannot|failed|blocked|isn.t/i.test(message));
}

// 'Loading clip… 40%' while the cook waits for enough data to start. The
// percentage is how much of this step's segment is buffered from its start.
function loadingMessage(state) {
  const video = state.video;
  const { start, end } = clipBounds(state.spec, video.duration);
  const from = state.hasStarted ? Math.max(start, video.currentTime || 0) : start;
  let percent = null;
  try {
    for (let i = 0; i < video.buffered.length; i += 1) {
      if (video.buffered.start(i) <= from + 0.25 && video.buffered.end(i) > from) {
        const span = end !== null && end > start ? end - start : null;
        if (span) percent = Math.max(0, Math.min(99, Math.floor(((video.buffered.end(i) - start) / span) * 100)));
        break;
      }
    }
  } catch {}
  return percent !== null && percent > 0 ? `Loading clip… ${percent}%` : 'Loading clip…';
}

function stillWaiting(state) {
  return !state.disposed && !state.suspended && state.intentPlaying && !state.error && !state.stuck && !playingSmoothly(state);
}

// The cook is waiting for data. The message follows once the wait has lasted
// LOADING_NOTICE_DELAY_MS, and only if playback has still not resumed by then;
// meanwhile a stale 'Clip paused.' or 'Ready' line is cleared (a 'Reloading
// clip…' stays). A render that detaches the clip mid-wait keeps the wait's start.
function showLoading(state) {
  if (state.loadingShown) return setStatus(state, loadingMessage(state));
  if (!state.waitingSince) state.waitingSince = Date.now();
  if (state.loadingTimer) return;
  if (!/reloading/i.test(state.status.textContent)) setStatus(state, '');
  state.loadingTimer = setTimeout(() => {
    state.loadingTimer = null;
    if (!stillWaiting(state)) return;
    state.loadingShown = true;
    setStatus(state, loadingMessage(state));
  }, Math.max(0, LOADING_NOTICE_DELAY_MS - (Date.now() - state.waitingSince)));
}

function cancelLoading(state) {
  clearTimeout(state.loadingTimer);
  state.loadingTimer = null;
  state.waitingSince = 0;
  state.loadingShown = false;
}

// The status once playback is under way: empty, or a brief sound notice.
function showPlaying(state) {
  cancelLoading(state);
  if (!state.soundBlocked) return setStatus(state, '');
  setStatus(state, 'Sound blocked — playing muted');
  clearTimeout(state.noticeTimer);
  state.noticeTimer = setTimeout(() => {
    state.noticeTimer = null;
    state.soundBlocked = false;
    if (!state.disposed && /blocked/.test(state.status.textContent)) setStatus(state, '');
  }, NOTICE_MS);
}

// Something arrived (bytes, metadata, a frame): the request is alive.
function noteData(state) {
  const wasSilent = state.starved || state.stuck;
  state.lastDataAt = Date.now();
  state.starved = false;
  if (state.stuck && state.intentPlaying) {
    state.stuck = false;
    showLoading(state);
    updateControls(state);
  } else if (state.loadingShown && state.intentPlaying && !state.error) {
    setStatus(state, loadingMessage(state));
  }
  // The link came back for this clip: a warm started in the silence yields it.
  if (wasSilent && !state.starved && !state.stuck) dropBusyWarm(state);
}

function playingSmoothly(state) {
  return !state.video.paused && state.video.readyState >= 3;
}

// One timer watches a loading clip. `starved` (no bytes for LOAD_GIVE_UP_MS)
// only frees the link for the next clip's warm; `stuck` (the same silence
// while the cook wants it playing, counted from their pinch) offers Retry.
function checkLoad(state) {
  clearTimeout(state.loadTimer);
  state.loadTimer = null;
  if (state.disposed || state.error || !state.spec.url) return;
  const now = Date.now();
  const video = state.video;
  const fetching = video.networkState === HTMLMediaElement.NETWORK_LOADING;
  const waitingToPlay = state.intentPlaying && !state.suspended && !state.stuck && !playingSmoothly(state);
  let next = Infinity;
  if (fetching && !state.starved) {
    const starveAt = state.lastDataAt + LOAD_GIVE_UP_MS;
    if (now >= starveAt) {
      state.starved = true;
      if (state === current) startWarm();
    } else next = starveAt;
  }
  if (waitingToPlay) {
    const stuckAt = Math.max(state.lastDataAt, state.intentAt) + LOAD_GIVE_UP_MS;
    // markStuck pauses, and pause re-runs this check itself.
    if (now >= stuckAt) return markStuck(state);
    else next = Math.min(next, stuckAt);
  }
  if (next !== Infinity) state.loadTimer = setTimeout(() => checkLoad(state), Math.max(0, next - now));
}

// A stuck clip is paused and the cook's intent dropped, so data arriving later
// never starts it (with sound) after they have moved on: only a pinch does.
function markStuck(state) {
  state.stuck = true;
  state.stuckSince = Date.now();
  pause(state, state.compact
    ? 'Clip isn\u2019t loading. Pinch the video to retry, or keep cooking.'
    : 'Clip isn\u2019t loading. Retry, keep cooking, or open the original source.');
  if (state === current) startWarm();
}

// Glasses only (never the dashboard or the automated tour): a clip the cook
// plays fills the display width. Expansion starts from the play itself
// (a pinch, which is Enter on the focused surface, or a pointer click) and
// never from focus or hover landing on the clip. It ends when the clip is
// paused (the next pinch), ends, fails or gets stuck, when the step changes,
// or when the cook swipes focus to another control: that control would be
// hidden under the clip, so the clip returns to normal size and keeps playing
// until the next play. A clip that is still loading stays expanded (poster
// and 'Loading clip…'). A dialog opened over it (focus moves into the dialog)
// leaves it expanded. Expansion never touches browser history: the glasses
// host caps same-document history entries, and a pushState/back pair per
// play made the glasses leave Mise.
// `focusShrunk` survives a detach/reattach render; only a live panel updates it.
function focusLeftClip(state) {
  const active = document.activeElement;
  return !!active && active !== document.body && !state.panel.contains(active) && !active.closest?.('dialog');
}
function syncExpanded(state) {
  const playable = state.compact && !state.disposed && !state.suspended && state.intentPlaying &&
    !state.ended && !state.error && !state.stuck && !document.body.classList.contains('showcase-active');
  if (!state.suspended) {
    if (!playable) state.focusShrunk = false;
    else if (state.panel.isConnected && focusLeftClip(state)) state.focusShrunk = true;
  }
  const expanded = playable && !state.focusShrunk;
  state.panel.classList.toggle('is-expanded', expanded);
  document.body.classList.toggle('video-expanded', expanded);
}

export function stepVideoExpanded() {
  return !!current && !current.disposed && !current.suspended && current.panel.classList.contains('is-expanded');
}
// Escape (a keyboard's Back) pauses a full-screen clip, which returns it to
// normal size with focus kept on it. Returns whether it acted. The glasses'
// own Back is left to the system: Mise keeps no history entry for the clip.
export function pauseExpandedStepVideo() {
  if (!stepVideoExpanded()) return false;
  pause(current);
  return true;
}
// Focus landing on another control re-evaluates the expansion.
if (typeof document !== 'undefined') {
  const resync = () => { if (current && !current.disposed && !current.suspended) syncExpanded(current); };
  document.addEventListener('focusin', resync);
  document.addEventListener('close', resync, true);
}

// A food-due chime is briefly louder than the clip's own sound: the playing
// clip's volume dips for `ms`, then returns to what it was unless something
// else changed it meanwhile. Muted or paused clips are left alone.
const DUCK_VOLUME = 0.25;
let duck = null;
export function duckStepVideo(ms = 1200) {
  const video = current && !current.disposed ? current.video : null;
  if (!video || video.muted || video.paused) return false;
  if (!duck || duck.video !== video) {
    if (duck) restoreDuck();
    duck = { video, volume: video.volume, timer: null };
  }
  clearTimeout(duck.timer);
  try { video.volume = Math.min(duck.volume, DUCK_VOLUME); } catch { return false; }
  duck.timer = setTimeout(restoreDuck, ms);
  return true;
}
function restoreDuck() {
  if (!duck) return;
  clearTimeout(duck.timer);
  const {video, volume} = duck;
  duck = null;
  try { if (Math.abs(video.volume - Math.min(volume, DUCK_VOLUME)) < 0.001) video.volume = volume; } catch { /* nothing to restore */ }
}

function updateControls(state) {
  const playing = state.intentPlaying && !state.ended;
  const retryAvailable = (state.error || state.stuck) && !!state.spec.url;
  state.buttons.play.setAttribute('aria-label', retryAvailable ? 'Retry clip' : playing ? 'Pause clip' : 'Play clip');
  state.buttons.loop.textContent = state.repeat ? 'Repeat on' : 'Repeat off';
  state.buttons.loop.setAttribute('aria-pressed', String(state.repeat));
  state.buttons.mute.textContent = state.video.muted ? 'Unmute' : 'Mute';
  state.buttons.mute.setAttribute('aria-label', state.video.muted ? 'Unmute clip' : 'Mute clip');
  state.buttons.speed.textContent = state.video.playbackRate === 0.75 ? 'Speed 0.75×' : 'Speed 1×';
  state.buttons.speed.setAttribute('aria-label', state.video.playbackRate === 0.75 ? 'Use normal speed' : 'Use slower speed');
  for (const name of ['play', 'replay', 'loop', 'mute', 'speed']) {
    state.buttons[name].disabled = !!state.error && !(name === 'play' && retryAvailable);
  }
  state.buttons.retry.hidden = state.compact || !retryAvailable;
  state.panel.dataset.videoError = String(state.error || state.stuck);
  if (state.source) state.source.hidden = state.compact && !(state.error || state.stuck);
  if (state.buttons.play) syncExpanded(state);
}

function pause(state, message = 'Clip paused.') {
  state.intentPlaying = false;
  state.resumeOnAttach = false;
  state.playRequest += 1;
  state.playPending = false;
  cancelLoading(state);
  stopWatch(state);
  state.video.pause();
  if (message) setStatus(state, message);
  updateControls(state);
  // A paused clip is still downloading: keep watching it for a dead request,
  // so the link is freed and the next pinch knows to request it again.
  checkLoad(state);
}

function fail(state, message) {
  if (state.disposed) return;
  state.error = true;
  pause(state, message);
}

function retry(state, resume = false) {
  if (state.disposed || !state.spec.url) return;
  state.error = false;
  state.stuck = false;
  state.starved = false;
  state.lastDataAt = Date.now();
  pause(state, 'Reloading clip…');
  // The cook asked for this clip again: it gets the link to itself.
  dropBusyWarm(state);
  state.ready = false;
  state.hasStarted = false;
  state.ended = false;
  updateControls(state);
  if (objectUrls.has(state.video)) {
    // The local copy could not play: drop it and stream the clip instead.
    releaseObjectUrl(state.video);
    clipCache.forget(state.spec.url);
    state.video.src = state.spec.url;
    announceSource(state.video, 'network', state.spec.url);
  } else state.video.load();
  if (state === current) syncCacheForeground();
  if (resume) play(state);
}

function seek(state, time) {
  try {
    state.video.currentTime = time;
    return true;
  } catch {
    fail(state, 'This part of the clip is unavailable. Retry or open the original source.');
    return false;
  }
}

function finishSegment(state) {
  const bounds = clipBounds(state.spec, state.video.duration);
  if (!bounds.valid) return fail(state, 'This clip has an invalid time range. Open the original source.');
  if (state.repeat && state.intentPlaying) {
    if (!seek(state, bounds.start)) return;
    state.ended = false;
    if (state.video.paused || state.video.ended) play(state, false);
    return;
  }
  state.ended = true;
  pause(state, 'Clip finished. Replay whenever you need.');
  if (bounds.end !== null) seek(state, bounds.end);
}

function checkBoundary(state) {
  if (state.disposed || state.suspended || state.error || state.ended) return;
  const { start, end, valid } = clipBounds(state.spec, state.video.duration);
  if (!valid) return fail(state, 'This clip has an invalid time range. Open the original source.');
  if (state.hasStarted && state.video.currentTime < start) seek(state, start);
  if (state.hasStarted && end !== null && state.video.currentTime >= end) finishSegment(state);
}

function watch(state) {
  stopWatch(state);
  if (typeof requestAnimationFrame !== 'function') return;
  const tick = () => {
    state.frame = null;
    checkBoundary(state);
    if (!state.disposed && !state.suspended && state.intentPlaying && !state.video.paused) {
      state.frame = requestAnimationFrame(tick);
    }
  };
  state.frame = requestAnimationFrame(tick);
}

function play(state, replay = false) {
  if (state.disposed || state.suspended || state.error) return;
  const bounds = clipBounds(state.spec, state.video.duration);
  if (!bounds.valid) return fail(state, 'This clip has an invalid time range. Open the original source.');
  if (!state.intentPlaying) state.intentAt = Date.now();
  state.intentPlaying = true;
  if (!state.ready && state.video.readyState < 1) {
    state.replayOnReady = replay;
    showLoading(state);
    updateControls(state);
    checkLoad(state);
    return;
  }
  if (replay || !state.hasStarted || state.ended || state.video.currentTime < bounds.start ||
      (bounds.end !== null && state.video.currentTime >= bounds.end)) {
    if (!seek(state, bounds.start)) return;
  }
  state.hasStarted = true;
  state.ended = false;
  state.playPending = true;
  const request = ++state.playRequest;
  if (state.video.readyState >= 3) setStatus(state, '');
  else showLoading(state);
  updateControls(state);
  checkLoad(state);
  let promise;
  try {
    promise = state.video.play();
  } catch (error) {
    promise = Promise.reject(error);
  }
  Promise.resolve(promise).then(() => {
    if (state.disposed || state.suspended || !state.intentPlaying) {
      state.video.pause();
      return;
    }
    if (request !== state.playRequest) return;
    state.playPending = false;
    showPlaying(state);
    updateControls(state);
    watch(state);
  }).catch(error => {
    if (state.disposed || state.suspended || request !== state.playRequest) return;
    state.playPending = false;
    if (error?.name === 'NotAllowedError' && !state.video.muted) {
      // The browser refused sound: play muted rather than not at all.
      state.video.muted = true;
      state.soundBlocked = true;
      play(state);
    } else if (error?.name === 'NotAllowedError') {
      pause(state, 'Tap the video to continue. Your browser paused playback.');
    } else if (error?.name !== 'AbortError') {
      fail(state, 'This clip could not play. Retry or open the original source.');
    } else {
      pause(state, 'Clip paused. Tap the video to continue.');
    }
  });
}

// The automated tour and the dashboard keep a fresh node per step.
function reusesMedia() {
  return document.body.classList.contains('glasses') && !document.body.classList.contains('showcase-active');
}

function clearWarm() {
  if (!warm) return;
  const { video, listeners } = warm;
  warm = null;
  for (const [event, handler] of listeners) video.removeEventListener(event, handler);
  // Removing the source and reloading aborts the download.
  video.removeAttribute('src');
  video.load();
  video.remove();
  syncCacheForeground();
}

// A warm clip that is still downloading gives the link back to the clip on
// screen once that clip is wanted or receiving again. A finished warm stays.
function dropBusyWarm(state) {
  if (state === current && warm && warm.video.networkState === HTMLMediaElement.NETWORK_LOADING) clearWarm();
}

// Hands the warm node to the player when it holds this clip and has not
// failed. A stalled node is still fetching (Chrome fires `stalled` after ~3 s
// without bytes), so it is kept as simply loading: a new request would start over.
function takeWarm(spec) {
  if (!warm || warm.url !== spec.url) return null;
  const usable = reusesMedia() && !warm.video.error && warm.video.networkState !== HTMLMediaElement.NETWORK_NO_SOURCE;
  if (!usable) {
    clearWarm();
    return null;
  }
  const { video, listeners, lastDataAt } = warm;
  warm = null;
  for (const [event, handler] of listeners) video.removeEventListener(event, handler);
  return { video, lastDataAt };
}

// Whether the clip on screen holds every byte of its segment: one buffered
// range covers it from where playback starts (the step's start, or the
// current position once playing) to the segment's end (0.25 s tolerance).
export function segmentBuffered(video, spec) {
  const { start, end } = clipBounds(spec, video.duration);
  if (end === null || !(video.readyState >= 1)) return false;
  const from = Math.max(start, Math.min(video.currentTime || 0, end));
  try {
    for (let i = 0; i < video.buffered.length; i += 1) {
      if (video.buffered.start(i) <= from + 0.25 && video.buffered.end(i) >= end - 0.25) return true;
    }
  } catch {}
  return false;
}

// The clip on screen no longer needs the link: it has none, failed, has had
// no bytes for LOAD_GIVE_UP_MS (stuck/starved), or is buffered to the end of
// its segment. A browser merely SUSPENDING a partial download (mobile Chrome
// often does with preload=auto) is not enough: the cook will pinch that clip
// next and it must have the link to itself. canplaythrough is only Chrome's
// guess that it can start, so it never counts either.
function currentIsQuiet() {
  if (!current || !current.spec.url || current.error || current.stuck || current.starved || current.video.error) return true;
  return segmentBuffered(current.video, current.spec);
}

// Get ready's download (clip-cache.js) never shares the link with the clip on
// screen either: while that clip streams from the network and still needs
// bytes (or a warm clip is downloading), the download waits, and the clip
// streaming on screen is downloaded last. A browser that has suspended the
// clip's fetch (NETWORK_IDLE) is not using the link.
function syncCacheForeground() {
  const state = current && !current.disposed && !current.suspended && reusesMedia() ? current : null;
  const streaming = !!state && !!state.spec.url && !objectUrls.has(state.video) &&
    state.video.dataset.clipSource !== 'cache-pending';
  const busy = (streaming && !currentIsQuiet() && state.video.networkState !== HTMLMediaElement.NETWORK_IDLE) ||
    (!!warm && warm.video.networkState === HTMLMediaElement.NETWORK_LOADING);
  clipCache.setForeground({ url: streaming ? state.spec.url : null, busy });
}

// Warm the wanted clip only once the clip on screen is fully buffered (or has
// failed), so the two never share the link.
function startWarm() {
  syncCacheForeground();
  // A clip already downloaded by Get ready needs no warming: it plays from
  // its local copy, and warming it would only fetch it again. While Get
  // ready's download runs it fetches the cook's clips itself, one at a time.
  const spec = warmWanted && reusesMedia() && !clipCache.has(warmWanted.url) && !clipCache.downloading &&
    !(current && current.spec.url === warmWanted.url) ? warmWanted : null;
  if (warm && (!spec || warm.url !== spec.url)) clearWarm();
  if (!spec) return;
  if (warm) {
    warm.startSeconds = spec.startSeconds;
    return;
  }
  if (!currentIsQuiet()) return;
  const video = document.createElement('video');
  video.muted = true;
  video.defaultMuted = true;
  video.autoplay = false;
  video.loop = false;
  video.controls = false;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.preload = 'auto';
  video.tabIndex = -1;
  video.setAttribute('aria-hidden', 'true');
  video.dataset.warmClip = '';
  // Off-screen rather than display:none, so the browser still buffers it.
  video.style.cssText = 'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  const entry = { url: spec.url, startSeconds: spec.startSeconds, video, lastDataAt: Date.now(), listeners: [] };
  const on = (event, handler) => {
    video.addEventListener(event, handler);
    entry.listeners.push([event, handler]);
  };
  // Buffer from the step's authored start, where the player will seek.
  on('loadedmetadata', () => {
    if (entry.startSeconds > 0 && entry.startSeconds < video.duration) {
      try { video.currentTime = entry.startSeconds; } catch {}
    }
  });
  for (const event of ['progress', 'loadedmetadata', 'loadeddata']) on(event, () => { entry.lastDataAt = Date.now(); });
  // A warm clip that has finished (or paused) its fetch gives the link back.
  for (const event of ['suspend', 'error', 'abort']) on(event, () => { if (warm === entry) syncCacheForeground(); });
  warm = entry;
  document.body.append(video);
  video.src = spec.url;
  syncCacheForeground();
}

// Glasses only. Pass the predicted next step's video spec, or null to drop the
// warm clip (leaving the cook, the tour). Never plays, never touches progress.
export function warmStepVideo(videoSpec) {
  const spec = normalizeVideoSpec(videoSpec);
  warmWanted = spec?.url ? spec : null;
  startWarm();
}

// `adopted` is an existing node that already holds this clip (the warm node or
// the previous step's): it keeps its buffered data instead of reloading.
// `adoptedDataAt` is when that node last received anything.
function createPanel(spec, key, fingerprint, adopted = null, adoptedDataAt = null) {
  const compact = document.body.classList.contains('glasses');
  const panel = element('section', `step-video-panel${compact ? ' is-compact' : ''}`);
  panel.dataset.videoMode = compact ? 'compact' : 'full';
  panel.setAttribute('aria-label', 'Step demonstration');
  const frame = element('div', 'step-video-frame');
  const video = adopted || element('video', 'step-video-media');
  if (adopted) {
    video.className = 'step-video-media';
    video.removeAttribute('style');
    video.removeAttribute('tabindex');
    video.removeAttribute('aria-hidden');
    video.removeAttribute('poster');
    delete video.dataset.warmClip;
    video.playbackRate = 1;
  }
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  // Glasses buffer the step's clip as soon as the step appears, so a pinch
  // plays at once. Nothing autoplays; the dashboard keeps metadata only.
  video.preload = compact ? 'auto' : 'metadata';
  video.muted = true;
  video.defaultMuted = true;
  video.autoplay = false;
  video.loop = false;
  video.controls = false;
  // A clip with a local copy (Get ready) shows its first frame within a few
  // milliseconds, so it needs no poster download competing for the link.
  const fromCache = compact && !!spec.url && clipCache.has(spec.url);
  const posterUrl = fromCache ? null : spec.posterUrl;
  if (posterUrl) {
    video.poster = posterUrl;
    // Glasses: the poster stays behind the clip until its first frame, even
    // after the seek to the step's start (which hides a <video>'s own poster).
    if (compact) frame.style.backgroundImage = `url("${posterUrl}")`;
  }
  frame.dataset.hasFrame = String(!!adopted && video.readyState >= 2);
  video.setAttribute('aria-label', spec.caption || 'Cooking step demonstration');
  const controls = element('div', 'step-video-controls');
  controls.hidden = compact;
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', 'Clip controls');
  const status = element('p', 'video-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const caption = element('p', 'video-caption', spec.caption);
  caption.hidden = !spec.caption;
  const state = {
    key, fingerprint, spec, compact, panel, frameEl: frame, video, controls, status, buttons: {}, listeners: [], source: null,
    intentPlaying: false, resumeOnAttach: false, suspended: false, disposed: false,
    ready: false, hasStarted: false, ended: false, repeat: false, error: false,
    // stuck: nothing arrived for LOAD_GIVE_UP_MS while wanted (offers Retry);
    // starved: the same silence while only preloading (frees the link).
    stuck: false, stuckSince: 0, starved: false, lastDataAt: adoptedDataAt ?? Date.now(), intentAt: 0, loadTimer: null,
    loadingShown: false, soundBlocked: false, noticeTimer: null,
    focusAction: null, focusShrunk: false, loadingTimer: null, waitingSince: 0,
    replayOnReady: false, playPending: false, playRequest: 0, frame: null,
  };
  const actions = {
    // An explicit play on glasses has sound; warm nodes, the tour and the
    // dashboard stay muted (the dashboard keeps its own Mute control).
    play: () => {
      if (!(state.error || state.stuck) && state.intentPlaying) return pause(state);
      if (state.compact && !document.body.classList.contains('showcase-active')) {
        video.muted = false;
        video.volume = 1;
        state.soundBlocked = false;
        // Activation and focus always agree: a click that did not move focus
        // (a pointer, or a host that activates without focusing) still leaves
        // the next pinch on this clip, and the clip expands.
        if (document.activeElement !== state.buttons.play && !document.querySelector('dialog[open]')) {
          state.buttons.play.focus({ preventScroll: true });
        }
      }
      // The cook asked for this clip: unless it already holds its whole
      // segment, a next-clip warm still downloading gives the link back to it.
      if (!segmentBuffered(video, spec)) dropBusyWarm(state);
      // A clip with no bytes for LOAD_GIVE_UP_MS gets a fresh request. The
      // silence is measured here, not only from the cached flag, so a clip
      // paused while loading is not given another 30 s. A stuck clip whose
      // data came back since just plays: a new request would start over.
      const silent = state.starved || (video.networkState === HTMLMediaElement.NETWORK_LOADING &&
        Date.now() - state.lastDataAt >= LOAD_GIVE_UP_MS);
      const revived = state.stuck && state.lastDataAt > state.stuckSince;
      if (state.error || (state.stuck && !revived) || (!state.stuck && silent && video.readyState < 3)) retry(state, true);
      else {
        if (revived) state.stuck = false;
        play(state);
      }
    },
    replay: () => play(state, true),
    loop: () => { state.repeat = !state.repeat; updateControls(state); },
    mute: () => { video.muted = !video.muted; updateControls(state); },
    speed: () => { video.playbackRate = video.playbackRate === 0.75 ? 1 : 0.75; updateControls(state); },
    retry: () => retry(state),
  };
  frame.append(video);
  for (const [action, handler] of Object.entries(actions)) {
    const button = element('button', action === 'play' ? 'step-video-surface' : 'button', action === 'replay' ? 'Replay' : action === 'retry' ? 'Retry clip' : '');
    button.type = 'button';
    button.hidden = compact && action !== 'play';
    button.dataset.videoAction = action;
    button.addEventListener('click', handler);
    if (action === 'play') for (const event of ['focus', 'blur']) button.addEventListener(event, () => syncExpanded(state));
    state.buttons[action] = button;
    (action === 'play' ? frame : controls).append(button);
  }
  const on = (event, handler) => {
    const guarded = () => { if (!state.disposed) handler(); };
    video.addEventListener(event, guarded);
    state.listeners.push([event, guarded]);
  };
  const metadataReady = () => {
    state.ready = true;
    updateControls(state);
    if (!clipBounds(spec, video.duration).valid) return fail(state, 'This clip has an invalid time range. Open the original source.');
    if (!state.hasStarted && !seek(state, spec.startSeconds)) return;
    if (state.intentPlaying && !state.suspended) play(state, state.replayOnReady);
    else if (!state.error) setStatus(state, 'Ready when you are.');
    state.replayOnReady = false;
  };
  on('loadedmetadata', metadataReady);
  on('playing', () => {
    if (state.suspended || !state.intentPlaying) return video.pause();
    noteData(state);
    state.stuck = false;
    showPlaying(state);
    updateControls(state);
    watch(state);
  });
  on('pause', () => {
    // A detach/pause event may arrive after reattachment has already resumed.
    if (!video.paused) return;
    stopWatch(state);
    // The browser pauses before firing `ended`; keep intent for optional repeat.
    if (video.ended) return;
    if (!state.suspended && !state.playPending && video.paused && state.intentPlaying) {
      state.intentPlaying = false;
      setStatus(state, 'Clip paused.');
      updateControls(state);
    }
  });
  on('timeupdate', () => {
    if (!video.paused) noteData(state);
    checkBoundary(state);
  });
  on('seeked', () => checkBoundary(state));
  on('ended', () => {
    const { end } = clipBounds(spec, video.duration);
    // Ignore an old queued end event if Replay has already sought to the start.
    if (!state.suspended && (video.ended || (end !== null && video.currentTime >= end))) finishSegment(state);
  });
  on('volumechange', () => updateControls(state));
  for (const event of ['progress', 'loadedmetadata', 'canplay']) on(event, () => noteData(state));
  on('loadeddata', () => { frame.dataset.hasFrame = 'true'; noteData(state); });
  on('emptied', () => { frame.dataset.hasFrame = 'false'; });
  // Running out of data mid-clip is loading, never a failure.
  on('waiting', () => {
    if (state.intentPlaying && !state.error && !state.stuck) {
      showLoading(state);
      dropBusyWarm(state);
    }
    checkLoad(state);
  });
  // Chrome's `stalled` means ~3 s without bytes: routine on a slow link. The
  // clip keeps loading, keeps the cook's intent and plays once data arrives;
  // checkLoad offers Retry only after LOAD_GIVE_UP_MS of silence.
  on('stalled', () => {
    if (state.intentPlaying && !state.error && !state.stuck && !playingSmoothly(state)) showLoading(state);
    checkLoad(state);
  });
  on('error', () => {
    // A local copy that cannot play is dropped; the clip streams instead.
    if (objectUrls.has(video)) return retry(state, state.intentPlaying);
    fail(state, 'This clip is unavailable. Retry or open the original source.');
    if (state === current) startWarm();
  });
  // The next step's clip warms once this one holds its whole segment.
  if (compact) for (const event of ['suspend', 'progress', 'canplaythrough']) on(event, () => { if (state === current) startWarm(); });
  // The clip's own fetch starting or resuming takes the link from Get ready.
  if (compact) for (const event of ['loadstart', 'play', 'waiting', 'stalled', 'emptied']) on(event, () => { if (state === current) syncCacheForeground(); });
  // Wanted but never started (a pinch before metadata) is watched from here.
  if (compact) on('loadstart', () => checkLoad(state));
  panel.append(frame, controls, caption, status);
  const sourceUrl = spec.sourceUrl || spec.url;
  if (sourceUrl) {
    const credit = spec.credit ? `Original source · ${spec.credit}` : 'Original source';
    const source = element('a', 'video-credit');
    source.append(element('span', 'video-credit-short', 'Clip source ↗'), element('span', 'video-credit-full', credit));
    source.setAttribute('aria-label', credit);
    source.title = credit;
    source.href = sourceUrl;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    // Glasses: attribution stays readable but is never a focus stop (it is
    // also in ··· and Details); a pinch should not leave the app.
    if (compact) source.tabIndex = -1;
    state.source = source;
    panel.append(source);
  } else if (spec.credit) {
    panel.append(element('p', 'video-credit', spec.credit));
  }
  if (spec.url) {
    if (!adopted) setClipSource(state, fromCache);
    // A kept or warmed node: from its copy (blob) or streamed (warm nodes stream).
    else announceSource(video, objectUrls.has(video) ? 'cache' : 'network', spec.url);
    setStatus(state, 'Tap the video to play or pause.');
    // An adopted node already has metadata, so that event will not come again.
    if (adopted && video.readyState >= 1) metadataReady();
    // Preloading is watched too, so a dead request frees the link for the warm.
    checkLoad(state);
  } else {
    fail(state, 'A valid HTTPS clip URL is required. Open the original source if available.');
  }
  updateControls(state);
  return state;
}

// The step's clip from its local copy when Get ready downloaded it, else
// from the network as before. Reading the copy takes a few milliseconds; a
// pinch meanwhile is simply 'wanted' and plays when the metadata arrives.
// An unreadable copy is forgotten and the clip streams.
function setClipSource(state, fromCache) {
  const { video, spec } = state;
  if (!fromCache) {
    video.src = spec.url;
    announceSource(video, 'network', spec.url);
    return;
  }
  video.dataset.clipSource = 'cache-pending';
  clipCache.objectUrl(spec.url).then(url => {
    if (state.disposed) {
      if (url) URL.revokeObjectURL(url);
      return;
    }
    if (url) {
      objectUrls.set(video, url);
      video.src = url;
      announceSource(video, 'cache', spec.url);
    } else {
      clipCache.forget(spec.url);
      video.src = spec.url;
      announceSource(video, 'network', spec.url);
    }
    if (state === current) syncCacheForeground();
    checkLoad(state);
  });
}

// `keepMedia` leaves the node's source and buffer intact for the next panel.
function dispose(state, keepMedia = false) {
  state.disposed = true;
  state.intentPlaying = false;
  state.playRequest += 1;
  stopWatch(state);
  clearTimeout(state.loadTimer);
  clearTimeout(state.noticeTimer);
  clearTimeout(state.loadingTimer);
  for (const [event, handler] of state.listeners) state.video.removeEventListener(event, handler);
  state.video.pause();
  // A step left behind releases its poster, so an image still downloading
  // for it stops competing with the next clip for the link.
  state.video.removeAttribute('poster');
  state.frameEl.style.backgroundImage = '';
  if (!keepMedia) {
    state.video.removeAttribute('src');
    state.video.load();
    releaseObjectUrl(state.video);
    delete state.video.dataset.clipSource;
  }
  state.panel.classList.remove('is-expanded');
  document.body.classList.remove('video-expanded');
  state.focusShrunk = false;
  state.panel.remove();
}

// Call before replacing the page's innerHTML. Pause intentionally while detached
// so the browser cannot silently lose the user's playback intent.
export function detachStepVideo() {
  if (!current || current.disposed || current.suspended) return;
  current.resumeOnAttach = current.intentPlaying && !current.ended && !current.error;
  const focused = document.activeElement;
  current.focusAction = focused && current.panel.contains(focused) ? focused.dataset.videoAction || null : null;
  current.suspended = true;
  current.playRequest += 1;
  current.playPending = false;
  stopWatch(current);
  clearTimeout(current.loadTimer);
  current.loadTimer = null;
  clearTimeout(current.loadingTimer);
  current.loadingTimer = null;
  current.video.pause();
  syncExpanded(current);
  current.panel.remove();
  syncCacheForeground();
}

export function renderStepVideo(host, videoSpec, key) {
  const spec = normalizeVideoSpec(videoSpec);
  if (!host || !spec || key === null || key === undefined) {
    if (current) dispose(current);
    current = null;
    syncCacheForeground();
    return;
  }
  const fingerprint = JSON.stringify(spec);
  if (!current || current.key !== key || current.fingerprint !== fingerprint) {
    // A new step showing the same healthy clip (another segment, or the first
    // step after Begin) keeps the node; otherwise the warm node may fit.
    let adopted = null;
    if (current) {
      const keep = reusesMedia() && !!spec.url && current.spec.url === spec.url && !current.error
        && !current.stuck && !current.starved && !current.video.error
        && current.video.dataset.clipSource !== 'cache-pending';
      const lastDataAt = current.lastDataAt;
      dispose(current, keep);
      if (keep) adopted = { video: current.video, lastDataAt };
    }
    adopted ||= spec.url ? takeWarm(spec) : null;
    current = createPanel(spec, key, fingerprint, adopted?.video || null, adopted?.lastDataAt ?? null);
  }
  const state = current;
  const resume = state.resumeOnAttach || state.intentPlaying;
  state.suspended = false;
  state.resumeOnAttach = false;
  if (state.panel.parentNode !== host) host.append(state.panel);
  if (resume && state.video.paused && !state.error && !state.ended) play(state);
  else checkLoad(state);
  if (state.focusAction && state.buttons[state.focusAction]) {
    state.buttons[state.focusAction].focus({ preventScroll: true });
    state.focusAction = null;
  }
  syncExpanded(state);
  syncCacheForeground();
  return state.panel;
}


// Preview-only transport control. This never advances a cooking checkpoint.
export function setStepVideoPlayback(playing,{restart=false}={}) {
  if(!current||current.disposed)return;
  if(restart){
    pause(current);
    current.hasStarted=false;
    current.ended=false;
    current.replayOnReady=true;
    // Metadata may still be loading. loadedmetadata will seek to the authored
    // start when hasStarted is false, without starting a paused walkthrough.
    if(current.ready||current.video.readyState>=1)seek(current,current.spec.startSeconds);
  }
  if(playing){current.video.muted=true;play(current,restart);}
  else pause(current);
}
