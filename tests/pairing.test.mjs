import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlassesPairing, approvalViewHTML, pairedHTML, pairWaitingHTML, pairDeclinedHTML, PAIR_ROTATE_MS } from '../web/pairing.js';
import { glassesFoodTimersHTML } from '../web/dashboard-ui.js';
import { kitchenOverview, glassesIdleHTML } from '../web/kitchen-ui.js';

// A scripted kitchen and a fake clock: every wait advances time and yields.
function harness(script, { memory } = {}) {
  let clock = 1_000_000;
  const calls = [], views = [], paired = [];
  const root = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const api = async (path, options = {}) => {
    const call = { path, method: options.method || 'GET', pair: options.headers?.['X-Mise-Pair'] || null };
    calls.push(call);
    const result = script(call, calls);
    if (result instanceof Error) throw result;
    return result;
  };
  const pairing = createGlassesPairing({
    api, root: () => root, onPaired: token => paired.push(token), onView: view => views.push(view),
    wait: ms => { clock += ms; return new Promise(resolve => setImmediate(resolve)); }, now: () => clock,
    ...(memory ? { memory } : {}),
  });
  const until = async (predicate, label) => {
    for (let i = 0; i < 2000; i++) { if (predicate()) return; await new Promise(resolve => setImmediate(resolve)); }
    throw new Error('Timed out waiting for ' + label);
  };
  return { pairing, calls, views, paired, root, until, get clock() { return clock; } };
}
const failure = (status, message = 'refused') => Object.assign(new Error(message), { status });

test('a waiting code rotates about once a minute, replacing the old one by its pairing ID', async () => {
  let codes = 0;
  const h = harness(call => {
    if (call.path === '/api/pair/start') { codes++; return { code: String(1000 + codes), pairId: 'pair-' + codes, expiresAt: 0 }; }
    return { state: 'pending' };
  });
  h.pairing.start();
  await h.until(() => h.calls.filter(call => call.path === '/api/pair/start').length === 2, 'a rotation');
  const [first, rotation] = h.calls.filter(call => call.path === '/api/pair/start');
  assert.equal(first.pair, null, 'The first code is a plain start');
  assert.equal(rotation.pair, 'pair-1', 'The rotation names the code it replaces');
  assert.ok(h.clock - 1_000_000 >= PAIR_ROTATE_MS && h.clock - 1_000_000 < PAIR_ROTATE_MS + 5000, 'About a minute later');
  await h.until(() => h.root.innerHTML.includes('1002'), 'the new code');
  // Later polls ask about the new code only.
  await h.until(() => h.calls.at(-1).path === '/api/pair/status' && h.calls.at(-1).pair === 'pair-2', 'polls of the new code');
  h.pairing.stop();
});

test('a rotation refused because a phone just entered the code keeps the code for approval', async () => {
  let claimed = false;
  const h = harness(call => {
    if (call.path === '/api/pair/start') {
      if (call.pair) { claimed = true; return failure(409, 'This code was just entered on a phone.'); }
      return { code: '4321', pairId: 'pair-a', expiresAt: 0 };
    }
    return claimed ? { state: 'claimed', phone: 'iPhone' } : { state: 'pending' };
  });
  h.pairing.start();
  await h.until(() => h.pairing.view === 'approval', 'the approval');
  assert.match(h.root.innerHTML, /Pair with this iPhone\?/);
  assert.equal(h.calls.filter(call => call.path === '/api/pair/start').length, 2, 'No third code');
  h.pairing.stop();
});

test('a claimed code asks for approval; Approve delivers the device token once', async () => {
  const h = harness(call => {
    if (call.path === '/api/pair/start') return { code: '1234', pairId: 'pair-a', expiresAt: 0 };
    if (call.path === '/api/pair/status') return { state: 'claimed', phone: 'Mac' };
    if (call.path === '/api/pair/approve') return { state: 'paired', deviceToken: 'device-token' };
    throw new Error('unexpected ' + call.path);
  });
  h.pairing.start();
  await h.until(() => h.pairing.view === 'approval', 'the approval');
  assert.equal(h.views.at(-1), 'approval', 'The approval view was announced, so app.js focuses Approve');
  assert.match(h.root.innerHTML, /Pair with this Mac\?/);
  assert.match(h.root.innerHTML, /data-action="pairing-approve"[^>]*>Approve</);
  assert.match(h.root.innerHTML, />Not me</);
  assert.doesNotMatch(h.root.innerHTML, /pairing-use-key/, 'Only Approve and Not me on the approval');
  await h.pairing.approve();
  await h.pairing.approve();
  assert.deepEqual(h.paired, ['device-token']);
  const approvals = h.calls.filter(call => call.path === '/api/pair/approve');
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].pair, 'pair-a');
  assert.equal(h.pairing.active, false);
});

test('Not me declines the phone and shows a fresh code', async () => {
  let starts = 0;
  const h = harness(call => {
    if (call.path === '/api/pair/start') { starts++; return { code: starts === 1 ? '1111' : '2222', pairId: 'pair-' + starts, expiresAt: 0 }; }
    if (call.path === '/api/pair/status') return call.pair === 'pair-1' ? { state: 'claimed', phone: 'Android phone' } : { state: 'pending' };
    if (call.path === '/api/pair/decline') return { state: 'declined' };
    throw new Error('unexpected ' + call.path);
  });
  h.pairing.start();
  await h.until(() => h.pairing.view === 'approval', 'the approval');
  await h.pairing.decline();
  assert.equal(h.calls.find(call => call.path === '/api/pair/decline').pair, 'pair-1');
  await h.until(() => h.root.innerHTML.includes('2222'), 'the fresh code');
  assert.equal(h.pairing.view, 'code');
  assert.equal(h.calls.filter(call => call.path === '/api/pair/start').at(-1).pair, null, 'A fresh start, not a rotation of the declined code');
  assert.deepEqual(h.paired, []);
  h.pairing.stop();
});

test('an approval that expired returns to a new code without a token', async () => {
  let starts = 0;
  const h = harness(call => {
    if (call.path === '/api/pair/start') { starts++; return { code: String(5000 + starts), pairId: 'pair-' + starts, expiresAt: 0 }; }
    if (call.path === '/api/pair/status') return call.pair === 'pair-1' ? { state: 'claimed', phone: 'iPhone' } : { state: 'pending' };
    if (call.path === '/api/pair/approve') return failure(409);
    throw new Error('unexpected ' + call.path);
  });
  h.pairing.start();
  await h.until(() => h.pairing.view === 'approval', 'the approval');
  await h.pairing.approve();
  await h.until(() => h.root.innerHTML.includes('5002'), 'a new code');
  assert.deepEqual(h.paired, []);
  h.pairing.stop();
});

test('approval copy escapes the phone label and phone dialogs say what happens next', () => {
  assert.match(approvalViewHTML('<b>'), /Pair with this &lt;b&gt;\?/);
  assert.match(approvalViewHTML(''), /Pair with this phone or computer\?/);
  assert.match(pairWaitingHTML(), /Waiting for approval on your glasses…/);
  assert.match(pairedHTML(), /Glasses paired/);
  assert.match(pairedHTML(), /data-action="pair-choose-recipe"[^>]*>Now choose a recipe</);
  assert.match(pairDeclinedHTML(), /Declined on the glasses/);
});

test('the phone status card lists running food timers as elapsed / target, red when due', () => {
  const now = 1_000_000;
  const cook = { finishedAt: null, flowVersion: 2, steps: [
    { index: 0, label: 'Add broccoli', runningLabel: 'Broccoli in pot', plannedSeconds: 45, startedAt: now - 50_000, completedAt: null, background: true },
    { index: 1, label: 'Heat water', plannedSeconds: 120, startedAt: now - 30_000, completedAt: null, background: true },
    { index: 2, label: 'Chop', plannedSeconds: null, startedAt: now - 10_000, completedAt: null },
    { index: 3, label: 'Done food', plannedSeconds: 30, startedAt: now - 60_000, completedAt: now - 20_000 },
  ] };
  const html = glassesFoodTimersHTML(cook, now);
  // A due food names what confirming it records, as the glasses rail does.
  assert.match(html, /<li class="is-overdue"><span>Broccoli in pot<\/span><strong>0:50 \/ 0:45<\/strong><span class="dashboard-food-confirm"><span aria-hidden="true">→ <\/span>Ready<\/span><\/li>/);
  assert.match(html, /<li class=""><span>Heat water<\/span><strong>0:30 \/ 2:00<\/strong><\/li>/);
  assert.doesNotMatch(html, /Chop|Done food/, 'Untimed and finished steps are not food timers');
  assert.equal(glassesFoodTimersHTML(null, now), '');
});

test('recipe overview leads with Start on glasses; practice keeps Glasses preview first', () => {
  const recipe = { id: 'r1', title: 'Noodle bowl', servings: '2', ingredients: ['a'], steps: [{ text: 'Mix.', timerLabel: 'Mix' }] };
  const html = kitchenOverview(recipe, { checkedIngredients: [] }, { ingredientsHTML: '', source: null });
  // Start comes first with its servings; Shop & prep and See the steps are
  // grouped under "Before you cook"; Glasses preview is a quiet text link.
  assert.match(html, /<button class="button primary" data-action="start-on-glasses" data-id="r1">Start on glasses<\/button><\/div>\s*<div class="overview-before"[^>]*>.*data-action="shop-prep".*data-action="review"/s);
  assert.match(html, /class="overview-text-link" data-action="preview-glasses" data-id="r1">Glasses preview</);
  assert.ok(html.indexOf('start-on-glasses') < html.indexOf('shop-prep'), 'Start comes before Shop & prep');
  const again = kitchenOverview(recipe, { checkedIngredients: [] }, { ingredientsHTML: '', source: null, startLabel: 'Start again from step 1' });
  assert.match(again, />Start again from step 1<\/button>/);
  const sending = kitchenOverview(recipe, { checkedIngredients: [] }, { ingredientsHTML: '', source: null, sending: true });
  assert.match(sending, /data-action="start-on-glasses" data-id="r1" disabled aria-busy="true">Sending to your glasses…<\/button>/);
  const practice = kitchenOverview(recipe, { checkedIngredients: [] }, { ingredientsHTML: '', source: null, demo: true });
  assert.doesNotMatch(practice, /start-on-glasses/);
  assert.match(practice, /button primary" data-action="preview-glasses"/);
});

test('idle glasses say where to choose a recipe and offer nothing to press', () => {
  const html = glassesIdleHTML();
  assert.match(html, /Choose a recipe on your phone/);
  assert.match(html, /your Mise address/, 'The page shows its own host; there is none outside a browser');
  assert.doesNotMatch(html, /<button|<a /);
});

const memoryWith = value => { const memory = { value, read: () => memory.value, write: next => { memory.value = next; } }; return memory; };

test('after a reload the remembered code is replaced, not left claimable', async () => {
  const memory = memoryWith('pair-before-reload');
  const h = harness(call => {
    if (call.path === '/api/pair/start') return { code: '2468', pairId: 'pair-after', expiresAt: 0 };
    return { state: 'pending' };
  }, { memory });
  h.pairing.start();
  await h.until(() => h.root.innerHTML.includes('2468'), 'the new code');
  assert.equal(h.calls[0].path, '/api/pair/start');
  assert.equal(h.calls[0].pair, 'pair-before-reload', 'The first start after a reload names the old code');
  assert.equal(memory.value, 'pair-after', 'The new pairing ID is remembered for the next reload');
  h.pairing.stop();
});

test('a reload during an approval resumes it', async () => {
  const memory = memoryWith('pair-claimed');
  const h = harness(call => {
    if (call.path === '/api/pair/start') return call.pair ? failure(409, 'This code was just entered on a phone.') : { code: '1111', pairId: 'other', expiresAt: 0 };
    return call.pair === 'pair-claimed' ? { state: 'claimed', phone: 'iPhone' } : { state: 'pending' };
  }, { memory });
  h.pairing.start();
  await h.until(() => h.pairing.view === 'approval', 'the approval');
  assert.match(h.root.innerHTML, /Pair with this iPhone\?/);
  h.pairing.stop();
});

test('leaving pairing retires the code on show', async () => {
  const memory = memoryWith('');
  const h = harness(call => {
    if (call.path === '/api/pair/start') return { code: '3579', pairId: 'pair-shown', expiresAt: 0 };
    return { state: 'pending' };
  }, { memory });
  h.pairing.start();
  await h.until(() => h.root.innerHTML.includes('3579'), 'the code');
  h.pairing.stop();
  const cancel = h.calls.find(call => call.path === '/api/pair/cancel');
  assert.ok(cancel, 'stop() cancels the waiting code');
  assert.equal(cancel.method, 'POST');
  assert.equal(cancel.pair, 'pair-shown');
  assert.equal(memory.value, '', 'Nothing is remembered after leaving');
});

test('a phone that cancels sends the glasses back to a fresh code', async () => {
  let starts = 0;
  const h = harness(call => {
    if (call.path === '/api/pair/start') { starts++; return { code: String(5000 + starts), pairId: 'pair-' + starts, expiresAt: 0 }; }
    if (call.pair === 'pair-1') return h.calls.filter(c => c.path === '/api/pair/status').length < 2 ? { state: 'claimed', phone: 'iPhone' } : { state: 'cancelled' };
    return { state: 'pending' };
  });
  h.pairing.start();
  await h.until(() => h.pairing.view === 'approval', 'the approval');
  await h.until(() => h.root.innerHTML.includes('5002'), 'a fresh code');
  assert.equal(h.pairing.view, 'code');
  h.pairing.stop();
});

// ---- After a cook: phone-led glasses and the phone's status card ----
const { createCook, startCookStep, finishCookStep } = await import('../web/guided.js');
const { guidedHTML } = await import('../web/guided-ui.js');
const { kitchenDashboard } = await import('../web/dashboard-ui.js');
const videoRecipe = (id, title) => ({ id, title, servings: '2', ingredients: ['a'],
  steps: [{ text: 'Mix.', timerLabel: 'Mix', video: { url: 'https://videos.example/' + id + '.mp4' } }] });
const finished = (recipe, at) => finishCookStep(startCookStep(createCook(recipe, at), 0, at), 0, at + 1000);

test('phone-led glasses end a cook pointing back to the phone, with no Cook again or feedback menu', () => {
  const recipe = videoRecipe('r1', 'Noodle bowl'), cook = finished(recipe, 1_000_000);
  const led = guidedHTML(cook, 1_002_000, { glasses: true, phoneLed: true });
  assert.match(led, /Cook complete/);
  assert.match(led, /Choose your next recipe on your phone/);
  assert.doesNotMatch(led, /data-action="guided-again"/);
  assert.doesNotMatch(led, /Leave feedback/);
  assert.match(led, /data-action="guided-undo"/, 'Undo stays available');
  // Explicit ?recipe= glasses routes keep their own Cook again.
  assert.match(guidedHTML(cook, 1_002_000, { glasses: true }), /data-action="guided-again"/);
});

test('the phone shows a finished cook as finished; a cook finished later never brings back an older one', () => {
  const a = videoRecipe('a', 'Tomato soup'), b = videoRecipe('b', 'Noodle bowl'), now = 5_000_000;
  const older = startCookStep(createCook(a, now - 60_000), 0, now - 60_000);
  const state = { activeRecipeId: 'b', recipes: { a: { cook: older }, b: { cook: finished(b, now - 30_000) } }, timers: [] };
  const done = kitchenDashboard([a, b], state, { now });
  assert.match(done, /Finished on your glasses/);
  assert.doesNotMatch(done.split('dashboard-library')[0], /data-action="(preview-glasses|start-on-glasses)"/);
  // Later the finished card goes; the older cook does not come back.
  const later = kitchenDashboard([a, b], state, { now: now + 16 * 60 * 1000 });
  assert.doesNotMatch(later, /Saved cook/);
  assert.doesNotMatch(later.split('dashboard-library')[0], /data-action="start-on-glasses"/);
});

test('a saved cook newer than the glasses cook offers Start again and Discard; a replaced one does not', () => {
  const a = videoRecipe('a', 'Tomato soup'), b = videoRecipe('b', 'Noodle bowl'), now = 5_000_000;
  const newer = { ...startCookStep(createCook(a, now - 10_000), 0, now - 10_000), servings: 4, baseServings: 2 };
  const state = { activeRecipeId: 'b', recipes: { a: { cook: newer }, b: { cook: finished(b, now - 30 * 60_000) } }, timers: [] };
  const card = kitchenDashboard([a, b], state, { now }).split('dashboard-library')[0];
  assert.match(card, /Saved cook · not on your glasses/);
  assert.match(card, /for 4 servings/);
  assert.match(card, /data-action="start-on-glasses" data-id="a">Start again from step 1/);
  assert.match(card, new RegExp(`data-action="discard-cook" data-id="a" data-cook-id="${newer.id}">Discard`));
  assert.doesNotMatch(card, /timers keep running/i);
  // Replaced (abandonedAt) or discarded: kept, but no longer offered or In progress.
  const replaced = { ...state, recipes: { ...state.recipes, a: { cook: { ...newer, abandonedAt: now } } } };
  const after = kitchenDashboard([a, b], replaced, { now });
  assert.doesNotMatch(after.split('dashboard-library')[0], /Saved cook/);
  assert.doesNotMatch(after, /In progress<\/span>\s*<\/span>/);
  assert.doesNotMatch(kitchenDashboard([a, b], replaced, { now, filter: 'started' }), /data-action="select-recipe"/);
});

test('In progress needs a started step: a cook sent but never started is not in progress', () => {
  const a = videoRecipe('a', 'Noodle bowl'), now = 5_000_000;
  const sent = { activeRecipeId: 'a', recipes: { a: { cook: createCook(a, now) } }, timers: [] };
  const html = kitchenDashboard([a], sent, { now, filter: 'started' }).split('dashboard-library')[1];
  assert.doesNotMatch(html, /data-action="select-recipe" data-id="a"/);
  // The live card says only what is known: sent, waiting for the first step.
  const card = kitchenDashboard([a], sent, { now }).split('dashboard-library')[0];
  assert.match(card, /Sent to your glasses · waiting for the first step/);
  assert.doesNotMatch(card, /Cooking on your glasses/);
});

test('the live status card: title opens the recipe, servings shown, Glasses preview is a quiet text link', () => {
  const a = videoRecipe('a', 'Noodle bowl'), now = 5_000_000;
  const cook = { ...startCookStep(createCook(a, now), 0, now), servings: 3, baseServings: 2 };
  const state = { activeRecipeId: 'a', recipes: { a: { cook } }, timers: [] };
  const card = kitchenDashboard([a], state, { now }).split('dashboard-library')[0];
  assert.match(card, /Cooking on your glasses/);
  assert.match(card, /<a class="dashboard-resume-title" href="\/\?recipe=a&amp;intro=1" data-action="select-recipe" data-id="a">Noodle bowl<\/a>/);
  assert.match(card, /for 3 servings/);
  assert.match(card, /class="dashboard-text-link" data-action="preview-glasses" data-id="a">Glasses preview<\/button>/);
  assert.doesNotMatch(card, /Practice preview|↗/);
  assert.match(card, /0 <span>of 1 steps done/);
});
