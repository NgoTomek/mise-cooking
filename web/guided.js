// A cook is a snapshot of the recipe. Times are epoch milliseconds; durations
// are seconds. Only a cook's confirmed actions change its recorded progress.
const hasTime = value => typeof value === 'number' && Number.isFinite(value);
const plannedDuration = value => hasTime(value) && value > 0 ? value : null;
const isParallel = cook => cook.flowVersion === 2;
const unfinished = step => !hasTime(step.completedAt);
const dependencies = step => [...(step.dependsOn ?? []), ...(step.afterStart ?? [])];

function validateFlow(steps) {
  const handoffTargets = new Set();
  for (const [index, step] of steps.entries()) {
    for (const name of ['dependsOn', 'afterStart']) {
      const values = step[name] ?? [];
      if (!Array.isArray(values) || new Set(values).size !== values.length || values.some(value =>
        !Number.isInteger(value) || value < 0 || value >= steps.length || value === index)) {
        throw new TypeError('Cooking dependencies must reference distinct other steps.');
      }
    }
    if (step.background && !String(step.checkpoint ?? '').trim()) {
      throw new TypeError('A background cooking step needs a readiness checkpoint.');
    }
    if (step.handoffTo != null) {
      const target = steps[step.handoffTo];
      if (!Number.isInteger(step.handoffTo) || step.handoffTo < 0 || !target || step.handoffTo === index
        || !step.background || plannedDuration(step.timerSeconds ?? step.plannedSeconds) === null
        || !Array.isArray(target.dependsOn) || !target.dependsOn.includes(index)
        || !String(target.startLabel ?? '').trim() || handoffTargets.has(step.handoffTo)) {
        throw new TypeError('A timed handoff needs a timed background source and a distinct dependent target with a start label.');
      }
      handoffTargets.add(step.handoffTo);
    }
  }
  const visiting = new Set();
  const visited = new Set();
  const visit = index => {
    if (visiting.has(index)) throw new TypeError('Cooking dependencies cannot contain a cycle.');
    if (visited.has(index)) return;
    visiting.add(index);
    dependencies(steps[index]).forEach(visit);
    visiting.delete(index);
    visited.add(index);
  };
  steps.forEach((_, index) => visit(index));
}

function requireTime(now) {
  if (!hasTime(now)) throw new TypeError('A finite timestamp is required.');
}

function stepAt(cook, index) {
  if (!Number.isInteger(index) || index < 0 || index >= cook.steps.length) {
    throw new RangeError('The cooking step does not exist.');
  }
  return cook.steps[index];
}

// servings/baseServings (optional, integers 1–12): the amounts this cook shows
// are scaled from the snapshot's own amount lines at display time. Timers,
// instructions and the stored lines never change. Cooks without them (older
// cooks, practice, the tour) show the recipe's amounts as written.
export function createCook(recipe, now = Date.now(), {servings = null, baseServings = null} = {}) {
  requireTime(now);
  const serving = value => Number.isInteger(value) && value >= 1 && value <= 12;
  if ((servings !== null || baseServings !== null) && !(serving(servings) && serving(baseServings))) {
    throw new TypeError('Servings must be whole numbers from 1 to 12.');
  }
  if (!Array.isArray(recipe?.steps) || recipe.steps.length === 0) {
    throw new TypeError('A cooking session needs at least one recipe step.');
  }
  const flowVersion = recipe.flowVersion ?? 1;
  if (![1, 2].includes(flowVersion)) throw new TypeError('Unknown cooking flow version.');
  if (recipe.steps.some(step => step.startLabel != null
    && (typeof step.startLabel !== 'string' || !step.startLabel.trim() || step.startLabel.length > 150))) {
    throw new TypeError('A start label must be a short, non-empty description of the confirmed action.');
  }
  if (flowVersion !== 2 && recipe.steps.some(step => step.handoffTo != null)) {
    throw new TypeError('Timed handoffs need an authored parallel cooking flow.');
  }
  if (flowVersion === 2) validateFlow(recipe.steps);
  return {
    id: crypto.randomUUID(),
    flowVersion,
    startedAt: now,
    finishedAt: null,
    ...(servings !== null ? {servings, baseServings} : {}),
    steps: recipe.steps.map((step, index) => ({
      index,
      text: String(step.text ?? ''),
      label: String(step.timerLabel || `Step ${index + 1}`),
      plannedSeconds: plannedDuration(step.timerSeconds),
      ingredients: structuredClone(step.ingredients ?? []),
      video: step.video ? structuredClone(step.video) : null,
      checkpoint: step.checkpoint ?? null,
      background: step.background ?? false,
      dependsOn: structuredClone(step.dependsOn ?? []),
      afterStart: structuredClone(step.afterStart ?? []),
      runningLabel: step.runningLabel ?? null,
      completionLabel: step.completionLabel ?? null,
      startLabel: step.startLabel ?? null,
      handoffTo: step.handoffTo ?? null,
      startedAt: null,
      completedAt: null,
    })),
  };
}

// The active step may be waiting for the cook to press Started. Completion
// advances the guide but never starts a timer or completes another step.
export function activeCookIndex(cook) {
  if (!isParallel(cook)) return cook.steps.findIndex(unfinished);
  const foreground = runningCookSteps(cook).find(step => !step.background);
  const active = foreground ?? readyCookSteps(cook)[0] ?? runningCookSteps(cook)[0];
  // A valid authored DAG cannot deadlock. Keep an incomplete corrupted session
  // visible rather than incorrectly showing a completed summary.
  return active?.index ?? cook.steps.findIndex(unfinished);
}

export function runningCookSteps(cook) {
  return cook.steps.filter(step => hasTime(step.startedAt) && unfinished(step));
}

export function readyCookSteps(cook) {
  if (hasTime(cook.finishedAt)) return [];
  if (!isParallel(cook)) {
    const step = cook.steps[activeCookIndex(cook)];
    return step && !hasTime(step.startedAt) ? [step] : [];
  }
  const foregroundRunning = runningCookSteps(cook).some(step => !step.background);
  return cook.steps.filter(step => !hasTime(step.startedAt) && unfinished(step)
    && (!foregroundRunning || step.background)
    && (step.dependsOn ?? []).every(index => hasTime(cook.steps[index]?.completedAt))
    && (step.afterStart ?? []).every(index => hasTime(cook.steps[index]?.startedAt)));
}

// Authored dependency order is a presentation concern: never reorder the
// stored snapshot or change indices used by confirmations, media and feedback.
export function orderedCookSteps(cook) {
  const remaining = [...cook.steps];
  if (!isParallel(cook)) return remaining;
  const ordered = [], visited = new Set();
  while (remaining.length) {
    const next = remaining.findIndex(step => dependencies(step).every(index => visited.has(index)));
    // A corrupt old snapshot should remain inspectable instead of hanging.
    if (next === -1) return [...ordered, ...remaining];
    const [step] = remaining.splice(next, 1);
    ordered.push(step);
    visited.add(step.index);
  }
  return ordered;
}

// A handoff is a suggested physical action, never an automatic transition.
// It remains available before or after its target time, provided that every
// prerequisite except the source's confirmation is already true.
function availableCookHandoffs(cook, now) {
  if (!isParallel(cook) || hasTime(cook.finishedAt)) return [];
  const foregroundRunning = runningCookSteps(cook).some(step => !step.background);
  return runningCookSteps(cook).flatMap(source => {
    const target = Number.isInteger(source.handoffTo) ? cook.steps[source.handoffTo] : null;
    if (!source.background || plannedDuration(source.plannedSeconds) === null || !target
      || hasTime(target.startedAt) || !unfinished(target)
      || (!target.background && foregroundRunning)
      || !(target.dependsOn ?? []).includes(source.index)
      || !(target.dependsOn ?? []).every(index => index === source.index || hasTime(cook.steps[index]?.completedAt))
      || !(target.afterStart ?? []).every(index => hasTime(cook.steps[index]?.startedAt))) return [];
    const timing = timingFor(source, now);
    return [{fromIndex: source.index, toIndex: target.index, due: now >= timing.deadline,
      remainingSeconds: timing.remainingSeconds, deadline: timing.deadline}];
  }).sort((a, b) => a.deadline - b.deadline || a.fromIndex - b.fromIndex);
}

export function cookingHandoff(cook, now = Date.now()) {
  requireTime(now);
  const handoff = availableCookHandoffs(cook, now)[0];
  if (!handoff) return null;
  const {deadline, ...result} = handoff;
  return result;
}

// The clock may promote an authored action on screen, but this read has no
// effect on the saved cook, its progress or any food timer.
export function presentCookIndex(cook, now = Date.now()) {
  const handoff = cookingHandoff(cook, now);
  return handoff?.due ? handoff.toIndex : activeCookIndex(cook);
}

// The clip the cook most likely needs next, so the glasses can buffer it
// while the current step is on screen. A guess that only reads the cook: a
// pending handoff's target first, otherwise the first step in plan order that
// has not started and shows a different clip from the one on screen.
export function nextCookClip(cook, now = Date.now()) {
  requireTime(now);
  if (!cook || hasTime(cook.finishedAt)) return null;
  const present = presentCookIndex(cook, now);
  const onScreen = cook.steps[present]?.video?.url ?? null;
  const upcoming = step => !!step && step.index !== present && !hasTime(step.startedAt) && unfinished(step)
    && typeof step.video?.url === 'string' && step.video.url !== onScreen;
  const handoff = cookingHandoff(cook, now);
  if (handoff && upcoming(cook.steps[handoff.toIndex])) return cook.steps[handoff.toIndex].video;
  return orderedCookSteps(cook).find(upcoming)?.video ?? null;
}

export function confirmCookHandoff(cook, fromIndex, toIndex, now = Date.now()) {
  requireTime(now);
  const handoff = availableCookHandoffs(cook, now).find(value =>
    value.fromIndex === fromIndex && value.toIndex === toIndex);
  // A queued double-click or a confirmation from an old screen must never
  // move the next phase's start time or confirm an unrelated action.
  if (!handoff) return cook;
  return startCookStep(finishCookStep(cook, fromIndex, now), toIndex, now);
}

export function startCookStep(cook, index, now = Date.now()) {
  requireTime(now);
  const step = stepAt(cook, index);
  if (hasTime(step.startedAt)) return cook;
  if (!(isParallel(cook) ? readyCookSteps(cook).includes(step) : index === activeCookIndex(cook)) || hasTime(cook.finishedAt)) {
    throw new Error('Finish the current cooking step before starting another.');
  }
  const earliest = isParallel(cook)
    ? Math.max(cook.startedAt,
      ...(step.dependsOn ?? []).map(dependency => cook.steps[dependency].completedAt),
      ...(step.afterStart ?? []).map(dependency => cook.steps[dependency].startedAt),
      ...(!step.background ? cook.steps.filter(value => !value.background && hasTime(value.completedAt)).map(value => value.completedAt) : []))
    : index === 0 ? cook.startedAt : cook.steps[index - 1].completedAt;
  if (now < earliest) throw new RangeError('A step cannot start before the preceding action.');
  return {
    ...cook,
    steps: cook.steps.map((value, position) => position === index
      ? {...value, startedAt: now}
      : value),
  };
}

export function finishCookStep(cook, index, now = Date.now()) {
  requireTime(now);
  const step = stepAt(cook, index);
  if (hasTime(step.completedAt)) return cook;
  if ((!isParallel(cook) && index !== activeCookIndex(cook)) || !hasTime(step.startedAt)) {
    throw new Error('Start the current cooking step before finishing it.');
  }
  if (now < step.startedAt) throw new RangeError('A step cannot finish before it starts.');
  const steps = cook.steps.map((value, position) => position === index
    ? {...value, completedAt: now}
    : value);
  return {...cook, steps,
    finishedAt: steps.every(value => hasTime(value.completedAt))
      ? Math.max(...steps.map(value => value.completedAt)) : null};
}

// Only the single latest recorded action can be reversed, and only while
// nothing was started or confirmed after it. That action is a completion, a
// start, or a handoff (its source's confirmation and its target's start are
// saved together at one timestamp). Undo never moves a surviving timestamp,
// so every clock resumes from its original start.
export function lastUndoableAction(cook) {
  if (!Array.isArray(cook?.steps)) return null;
  const events = cook.steps.flatMap(step => [
    ...(hasTime(step.startedAt) ? [{step, field: 'startedAt', at: step.startedAt}] : []),
    ...(hasTime(step.completedAt) ? [{step, field: 'completedAt', at: step.completedAt}] : []),
  ]);
  if (!events.length) return null;
  const at = Math.max(...events.map(event => event.at));
  const latest = events.filter(event => event.at === at);
  const completions = latest.filter(event => event.field === 'completedAt');
  const starts = latest.filter(event => event.field === 'startedAt');
  // Millisecond timestamps cannot tell which action came last in any other tie.
  if (completions.length === 1 && starts.every(event => event.step === completions[0].step)) {
    return completionUndoable(cook, completions[0].step) ? {kind: 'completion', index: completions[0].step.index, at} : null;
  }
  if (completions.length === 1 && starts.length === 1 && isParallel(cook)) {
    const source = completions[0].step, target = starts[0].step;
    return source.handoffTo === target.index && unfinished(target)
      ? {kind: 'handoff', fromIndex: source.index, index: target.index, at} : null;
  }
  if (completions.length || starts.length !== 1) return null;
  const step = starts[0].step;
  // A parallel untimed foreground task is started and finished by one Done;
  // its lone start only remains after that completion was undone.
  if (isParallel(cook) && !step.background && plannedDuration(step.plannedSeconds) === null) return null;
  return {kind: 'start', index: step.index, at};
}

// Reopen a completion only while the recorded work that followed it can
// remain true. In particular, an undo must never reset a simmer's clock or
// erase work on another dish.
function completionUndoable(cook, step) {
  if (!hasTime(step.startedAt)) return false;
  const acted = value => hasTime(value.startedAt) || hasTime(value.completedAt);
  if (!isParallel(cook)) return !cook.steps.some(value => value.index > step.index && acted(value));
  if (cook.steps.some(value => acted(value) && (value.dependsOn ?? []).includes(step.index))) return false;
  // afterStart dependencies remain satisfied: the original start is retained.
  // Validate the hypothetical foreground history in the same order as the
  // server, including two actions recorded at the same millisecond.
  if (!step.background) {
    const foreground = cook.steps.filter(value => !value.background && hasTime(value.startedAt))
      .map(value => value === step ? {...value, completedAt: null} : value)
      .sort((a, b) => a.startedAt - b.startedAt
        || (hasTime(a.completedAt) ? a.completedAt : Infinity) - (hasTime(b.completedAt) ? b.completedAt : Infinity));
    for (let index = 1; index < foreground.length; index += 1) {
      const previous = foreground[index - 1];
      if (!hasTime(previous.completedAt) || foreground[index].startedAt < previous.completedAt) return false;
    }
  }
  return true;
}

export function lastUndoableCompletion(cook) {
  const action = lastUndoableAction(cook);
  return action?.kind === 'completion' ? cook.steps[action.index] : null;
}

// A stale request (another screen acted, or a later action happened) is an
// immutable no-op: kind, index and timestamp must all still match.
// now (optional): when the undo happened, saved as undoneAt so the undo counts
// as activity (cookLastActivityAt) even though it clears a timestamp.
export function undoCookAction(cook, request, now = null) {
  const action = lastUndoableAction(cook);
  if (!action || action.kind !== request?.kind || action.index !== request.index || action.at !== request.at) return cook;
  const change = {completion: {[action.index]: {completedAt: null}}, start: {[action.index]: {startedAt: null}},
    handoff: {[action.fromIndex]: {completedAt: null}, [action.index]: {startedAt: null}}}[action.kind];
  return {
    ...cook,
    ...(hasTime(now) ? {undoneAt: Math.max(now, cook.startedAt, hasTime(cook.undoneAt) ? cook.undoneAt : -Infinity)} : {}),
    finishedAt: null,
    steps: cook.steps.map(value => change[value.index] ? {...value, ...change[value.index]} : value),
  };
}

export function undoCookCompletion(cook, index) {
  const action = lastUndoableAction(cook);
  return action?.kind === 'completion' && action.index === index ? undoCookAction(cook, action) : cook;
}

export function timingFor(step, now = Date.now()) {
  requireTime(now);
  const plannedSeconds = plannedDuration(step.plannedSeconds);
  if (!hasTime(step.startedAt)) {
    return {elapsedSeconds: 0, remainingSeconds: plannedSeconds, overdueSeconds: 0, deadline: null};
  }
  // A finished step's measurements stay frozen. Clamping handles a wall clock
  // briefly moving backward without inventing negative elapsed time.
  const end = Math.max(step.startedAt, hasTime(step.completedAt) ? step.completedAt : now);
  const deadline = plannedSeconds === null ? null : step.startedAt + plannedSeconds * 1000;
  return {
    elapsedSeconds: Math.floor((end - step.startedAt) / 1000),
    remainingSeconds: deadline === null ? null : Math.max(0, Math.ceil((deadline - end) / 1000)),
    overdueSeconds: deadline === null ? 0 : Math.max(0, Math.ceil((end - deadline) / 1000)),
    deadline,
  };
}

// The cook can only act once the screen shows a food is due (the clock moves
// focus at the deadline), so a confirmation within a few seconds of it is on
// time in the summary. Live clocks still count overdue from the deadline.
// 4.5 s is the glasses' own path to a pinchable due button (up to 1 s for the
// clock tick, then the 1.5 s clock-swap settle) plus about 2 s to react. The
// guided demo's illustrative 5 s stays late.
export const ON_TIME_GRACE_MS = 4500;

export function cookSummary(cook, now = Date.now()) {
  requireTime(now);
  const rows = cook.steps.map(step => {
    const timing = timingFor(step, now);
    const late = timing.deadline === null ? 0 : Math.max(step.startedAt, hasTime(step.completedAt) ? step.completedAt : now) - timing.deadline;
    return {
      index: step.index,
      text: step.text,
      label: step.label,
      plannedSeconds: plannedDuration(step.plannedSeconds),
      // Match the rounding used by the overdue counter in the final report.
      actualSeconds: hasTime(step.startedAt) ? Math.ceil((Math.max(step.startedAt,hasTime(step.completedAt)?step.completedAt:now)-step.startedAt)/1000) : null,
      overdueSeconds: late > ON_TIME_GRACE_MS ? timing.overdueSeconds : 0,
      // Confirmed before its timer ended (by more than the grace): said in
      // the summary rather than counted as on time.
      early: timing.deadline !== null && hasTime(step.completedAt) && timing.deadline - step.completedAt > ON_TIME_GRACE_MS,
      startedAt: step.startedAt,
      completedAt: step.completedAt,
    };
  });
  const end = hasTime(cook.finishedAt) ? cook.finishedAt : now;
  return {
    elapsedSeconds: Math.max(0, Math.floor((end - cook.startedAt) / 1000)),
    timedCount: rows.filter(row => row.plannedSeconds !== null).length,
    overdueCount: rows.filter(row => row.overdueSeconds > 0).length,
    earlyCount: rows.filter(row => row.early).length,
    totalOverdueSeconds: rows.reduce((total, row) => total + row.overdueSeconds, 0),
    rows,
  };
}

// These are earliest possible starts, conditional on promptly confirming each
// action. Unknown preparation duration makes later estimates unknown as well.
// Reading a projected schedule never moves any recorded start or deadline.
export function upcomingCook(cook, now = Date.now()) {
  requireTime(now);
  if (isParallel(cook)) {
    const ready = new Set(readyCookSteps(cook));
    return cook.steps.filter(step => !hasTime(step.startedAt) && unfinished(step)).map(step => ({
      index: step.index, text: step.text, label: step.label,
      plannedSeconds: plannedDuration(step.plannedSeconds),
      earliestStartAt: ready.has(step) ? Math.max(now, cook.startedAt) : null,
      ready: ready.has(step),
    }));
  }
  const activeIndex = activeCookIndex(cook);
  if (activeIndex === -1) return [];
  const current = cook.steps[activeIndex];
  let nextStart = Math.max(now, cook.startedAt);
  let firstPending = activeIndex;
  if (hasTime(current.startedAt)) {
    const deadline = timingFor(current, now).deadline;
    nextStart = deadline === null ? null : Math.max(now, deadline);
    firstPending += 1;
  } else if (activeIndex > 0) {
    nextStart = Math.max(nextStart, cook.steps[activeIndex - 1].completedAt);
  }
  return cook.steps.slice(firstPending).map(step => {
    const plannedSeconds = plannedDuration(step.plannedSeconds);
    const row = {
      index: step.index,
      text: step.text,
      label: step.label,
      plannedSeconds,
      earliestStartAt: nextStart,
    };
    nextStart = nextStart === null || plannedSeconds === null
      ? null
      : nextStart + plannedSeconds * 1000;
    return row;
  });
}

// What the glasses' current row shows: the step, its heading and whether the
// cook is waiting on food. The glasses checklist and the phone status card
// both read this, so they always name the same action in the same words.
export function currentCookAction(cook, now = Date.now(), {skipFood = []} = {}) {
  requireTime(now);
  if (!cook?.steps?.length || hasTime(cook.finishedAt)) return null;
  const index = presentCookIndex(cook, now), step = cook.steps[index];
  if (!step) return null;
  const handoff = cookingHandoff(cook, now);
  const handoffDue = !!(handoff?.due && handoff.toIndex === index);
  const running = runningCookSteps(cook);
  const waiting = !handoffDue && isParallel(cook) && !running.some(item => !item.background) && readyCookSteps(cook).length === 0;
  // One food rule: food is confirmed by the main button only.
  // A due timed food takes the main column (as a due handoff does); an
  // untimed food takes it only while the cook has nothing else to do, and
  // then the glasses park focus elsewhere (foodParked).
  const candidate = handoffDue ? null : foodToConfirm(cook, now, {skip: skipFood});
  const food = candidate && (candidate.due || waiting) ? candidate.step : null;
  if (food) {
    return {index: food.index, step: food, label: food.runningLabel || food.label, handoff, handoffDue, waiting, running,
      food, foodParked: !candidate.due};
  }
  const started = hasTime(step.startedAt);
  const label = waiting || (started && step.startLabel) ? (step.runningLabel || step.label) : step.label;
  return {index, step, label, handoff, handoffDue, waiting, running, food: null, foodParked: false};
}

// The food on the heat whose own confirmation the main button would record:
// a due timed food first (earliest deadline), else an untimed one (started
// first). Foods that hand off are confirmed by their handoff ('Peas in'),
// never here, and a timed food that is not due yet is never offered. A read
// only. due: whether its timer has been reached (false for untimed food).
// skip: food indices the cook said are still cooking (the glasses' "Still
// cooking", for a short while), so the main button goes back to their work.
export function foodToConfirm(cook, now = Date.now(), {skip = []} = {}) {
  requireTime(now);
  if (!cook?.steps?.length || !isParallel(cook) || hasTime(cook.finishedAt)) return null;
  const foods = runningCookSteps(cook).filter(step => step.background && !Number.isInteger(step.handoffTo) && !skip.includes(step.index));
  const due = foods.filter(step => plannedDuration(step.plannedSeconds) !== null && now >= timingFor(step, now).deadline)
    .sort((a, b) => timingFor(a, now).deadline - timingFor(b, now).deadline || a.index - b.index)[0];
  if (due) return {step: due, due: true};
  const untimed = foods.filter(step => plannedDuration(step.plannedSeconds) === null)
    .sort((a, b) => a.startedAt - b.startedAt || a.index - b.index)[0];
  return untimed ? {step: untimed, due: false} : null;
}

// ---- Waiting on a timer: "Up next" ----
// While the only thing left to do is wait for a timed food (nothing can be
// started, no handoff is due), the glasses show that food's clock large and
// the step that comes after it, so the cook can watch its clip ahead of time.
// A read only: it never starts, finishes or reorders anything. Returns null
// when the cook has something to do, or when no timed food is running.
// timer: the running timed step to show (the soonest deadline); next: the
// step that follows (a pending handoff's target first), or null at the end.
export function waitingOnTimer(cook, now = Date.now()) {
  requireTime(now);
  if (!cook?.steps?.length || hasTime(cook.finishedAt)) return null;
  const handoff = cookingHandoff(cook, now);
  if (handoff?.due) return null;
  let timer;
  if (isParallel(cook)) {
    if (readyCookSteps(cook).length) return null;
    // An untimed foreground task in progress is work, not a wait.
    const running = runningCookSteps(cook);
    if (running.some(step => !step.background && plannedDuration(step.plannedSeconds) === null)) return null;
    timer = running.filter(step => plannedDuration(step.plannedSeconds) !== null)
      .sort((a, b) => timingFor(a, now).deadline - timingFor(b, now).deadline || a.index - b.index)[0];
  } else {
    const current = cook.steps[activeCookIndex(cook)];
    timer = current && hasTime(current.startedAt) && plannedDuration(current.plannedSeconds) !== null ? current : null;
  }
  if (!timer) return null;
  const pending = step => !!step && !hasTime(step.startedAt) && unfinished(step);
  const target = handoff ? cook.steps[handoff.toIndex] : null;
  const next = pending(target) ? target : orderedCookSteps(cook).find(pending) ?? null;
  return {timer, next};
}

// What confirming a food on the heat records: the handoff's start label
// ('Peas in') or the food's own completion ('Water is boiling').
export function foodConfirmation(cook, step) {
  const target = Number.isInteger(step?.handoffTo) ? cook.steps[step.handoffTo] : null;
  return target?.startLabel || step?.completionLabel || 'Ready';
}

// A cook replaced by another recipe's cook (or discarded on the phone) stays
// saved but is no longer in progress. Older sessions have no such field.
export const cookAbandoned = cook => hasTime(cook?.abandonedAt);
export const cookStarted = cook => !!cook?.steps?.some(step => hasTime(step.startedAt));

// ---- Session timeouts ----
// A saved cook nobody has touched for STALE_AFTER_MS has ENDED (stale): the
// glasses go idle and drop its timers and chimes, and the phone shows it as
// "Ended · no activity for 10 h" with Start again. A cook waiting on a long
// step its recipe states (LONG_WAIT_STALE_MS: "Refrigerate overnight", a timer
// of 2 h or more) is given longer. Stale is derived from the cook's own
// timestamps on every screen, at every read: no background job, no write,
// nothing deleted. Practice, the demo and the tour never ask.
export const STALE_AFTER_MS = 4 * 60 * 60 * 1000;
export const LONG_WAIT_STALE_MS = 24 * 60 * 60 * 1000;
// A step counts as a long wait when its own timer is at least this long, or
// its text or name says "overnight".
export const LONG_WAIT_TIMER_SECONDS = 2 * 60 * 60;
const OVERNIGHT = /\bovernight\b/i;

export function longWaitStep(step) {
  if (!step) return false;
  if ((plannedDuration(step.plannedSeconds ?? step.timerSeconds) ?? 0) >= LONG_WAIT_TIMER_SECONDS) return true;
  return OVERNIGHT.test([step.text, step.label, step.timerLabel, step.runningLabel].filter(value => typeof value === 'string').join(' '));
}

// The latest thing anyone did: the cook's creation, any step's start or
// confirmation (a handoff saves both at once) and the latest undo.
export function cookLastActivityAt(cook) {
  if (!cook) return null;
  const times = [cook.startedAt, cook.undoneAt,
    ...(cook.steps ?? []).flatMap(step => [step.startedAt, step.completedAt])].filter(hasTime);
  return times.length ? Math.max(...times) : null;
}

// How long this cook may sit untouched: longer while the step on screen, or
// a step still running, is a long wait the recipe states.
export function cookStaleAfterMs(cook, now = Date.now()) {
  if (!cook?.steps?.length || hasTime(cook.finishedAt)) return STALE_AFTER_MS;
  const current = cook.steps[presentCookIndex(cook, now)];
  return [current, ...runningCookSteps(cook)].some(longWaitStep) ? LONG_WAIT_STALE_MS : STALE_AFTER_MS;
}

// Untouched for its whole allowance (exactly 4 h counts as ended). Clock skew
// between screens: activity stamped in this screen's future (another device's
// clock runs ahead) counts as just now, never as stale.
export function cookStale(cook, now = Date.now()) {
  if (!cook || hasTime(cook.finishedAt) || cookAbandoned(cook) || !hasTime(now)) return false;
  const last = cookLastActivityAt(cook);
  if (last === null) return false;
  return Math.max(0, now - last) >= cookStaleAfterMs(cook, now);
}

// Whole hours since the last activity, for "no activity for 10 h".
export const cookIdleHours = (cook, now = Date.now()) =>
  Math.floor(Math.max(0, now - (cookLastActivityAt(cook) ?? now)) / 3600000);

// Unfinished, not replaced or discarded, and not ended for inactivity.
export const cookOpen = (cook, now = Date.now()) => !!cook && !hasTime(cook.finishedAt) && !cookAbandoned(cook) && !cookStale(cook, now);
export const cookInProgress = (cook, now = Date.now()) => cookOpen(cook, now) && cookStarted(cook);

// Making another recipe active sets the previous active recipe's unfinished
// cook aside (abandonedAt), so it is no longer in progress anywhere. One rule
// for every route that switches the active cook: the phone's Start on glasses
// and the glasses' own Start guided cook. Mutates the session in place.
export function setAsidePreviousCook(session, nextRecipeId, now = Date.now()) {
  requireTime(now);
  const previousId = session?.activeRecipeId;
  if (!previousId || previousId === nextRecipeId) return session;
  const previous = session.recipes?.[previousId]?.cook;
  if (previous && !hasTime(previous.finishedAt) && !cookAbandoned(previous)) {
    previous.abandonedAt = Math.max(now, hasTime(previous.startedAt) ? previous.startedAt : now);
  }
  return session;
}
