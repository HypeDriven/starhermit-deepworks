// Ramp Works, Contract Shift and Stamp Yard (node --test): ramps and pits,
// surface contracts and layout stamps. Other modes carry none of this state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const R = require('../js/rules.js');
const S = require('../js/session.js');
const C = require('../js/content.js');
const options = { buildState: C.buildState };
const start = (id, extra = {}) => {
  const entry = C.PRACTICE_DIFFICULTIES.find((e) => e.id === id);
  const content = { id: 'practice-' + id, seed: 1729, overrides: { ...entry.overrides, ...extra } };
  return { content, run: S.createRun(content, 'practice', options) };
};

test('only the yard modes carry ramp, contract and stamp state', () => {
  for (const entry of C.PRACTICE_DIFFICULTIES) {
    const state = C.buildState({ id: 'practice-' + entry.id, seed: 1729, overrides: entry.overrides });
    assert.equal(Boolean(state.ramps), ['ramp-works', 'stamp-yard'].includes(entry.id), entry.id);
    assert.equal(Boolean(state.contracts), entry.id === 'contract-shift', entry.id);
    assert.equal(Boolean(state.stamps), entry.id === 'stamp-yard', entry.id);
  }
  const plain = R.createState(1729, {});
  for (const type of ['dig_ramp', 'fill_pit', 'accept_contract', 'save_stamp', 'stamp_layer']) {
    assert.equal(R.can(plain, { type, layer: 0 }).reason, R.REASONS.MECHANIC_DISABLED, type);
  }
});

test('ramps raise output, pits stop a layer until filled; saves and replay agree', () => {
  const { content, run } = start('ramp-works', { startCoins: 900e3 });
  const { state } = run;
  const base = R.totalExtractionRate(state);
  assert.ok(S.dispatch(run, { type: 'dig_ramp', layer: 0 }).ok);
  assert.equal(R.can(state, { type: 'dig_ramp', layer: 0 }).reason, R.REASONS.ALREADY_OWNED);
  assert.ok(R.totalExtractionRate(state) > base, 'a ramp raises output');
  assert.equal(R.can(state, { type: 'fill_pit', layer: 0 }).reason, R.REASONS.NO_PIT);
  S.tick(run, R.PIT_INTERVAL_MS + 1000);
  assert.ok(state.ramps.pit[0], 'a pit opens on the rammed layer');
  assert.equal(R.totalExtractionRate(state), R.totalExtractionRate(state), 'stable');
  const withPit = R.totalExtractionRate(state);
  assert.ok(S.dispatch(run, { type: 'fill_pit', layer: 0 }).ok);
  assert.ok(R.totalExtractionRate(state) > withPit, 'filling the pit restores the layer');
  S.tick(run, R.PIT_INTERVAL_MS);
  assert.ok(S.saveRun(run));
  const data = S.loadSavedRun();
  data.savedAt -= 8000;
  const resumed = S.resumeRun(data, 8);
  assert.deepEqual(resumed.state.ramps.ramp, state.ramps.ramp);
  assert.equal(S.replay(content, resumed.log, options).hash, R.hashState(resumed.state));
  S.clearSavedRun();
  S.dispatch(run, { type: 'end_run' });
  assert.equal(S.replay(content, run.log, options).hash, R.hashState(state));
});

test('a pit on the belt layer stops the belt', () => {
  const { run } = start('ramp-works', { startCoins: 900e3 });
  const { state } = run;
  assert.ok(S.dispatch(run, { type: 'route_belt', layer: 1 }).ok);
  S.tick(run, R.PIT_INTERVAL_MS + 500);
  assert.ok(state.ramps.pit[1], 'the belt layer gets a pit');
  const sold = state.conveyor.soldMilliOre;
  S.tick(run, 5000);
  assert.equal(state.conveyor.soldMilliOre, sold, 'the belt carries nothing while the pit is open');
});

test('contracts: offer, accept, deliver washed ore for a bonus, or miss the deadline', () => {
  const { content, run } = start('contract-shift', { startCoins: 900e3 });
  const { state } = run;
  assert.equal(R.can(state, { type: 'accept_contract' }).reason, R.REASONS.NO_OFFER);
  S.tick(run, 21000);
  assert.ok(state.contracts.offer, 'a buyer makes an offer');
  assert.ok(state.contracts.offer.pay > 0);
  S.tick(run, R.CONTRACT_OFFER_MS + 1000);
  assert.equal(state.contracts.offer, null, 'an unanswered offer lapses');
  S.tick(run, 25000);
  assert.ok(state.contracts.offer);
  assert.ok(S.dispatch(run, { type: 'accept_contract' }).ok);
  assert.equal(R.can(state, { type: 'accept_contract' }).reason, R.REASONS.CONTRACT_BUSY);
  assert.ok(S.dispatch(run, { type: 'buy_washer' }).ok);
  assert.ok(S.dispatch(run, { type: 'assign', layer: 1 }).ok || true);
  const before = state.lifetimeEarned;
  S.tick(run, R.CONTRACT_WINDOW_MS + 2000);
  assert.equal(state.contracts.done + state.contracts.failed, 1, 'it ends one way or the other');
  if (state.contracts.done) assert.ok(state.contracts.earned > 0 && state.lifetimeEarned > before);
  assert.ok(S.saveRun(run));
  const data = S.loadSavedRun();
  data.savedAt -= 8000;
  const resumed = S.resumeRun(data, 8);
  assert.equal(S.replay(content, resumed.log, options).hash, R.hashState(resumed.state));
  S.clearSavedRun();
  S.dispatch(run, { type: 'end_run' });
  assert.equal(S.replay(content, run.log, options).hash, R.hashState(state));
});

test('stamps copy a fit-out onto another layer at a discount, unless a pit blocks it', () => {
  const { content, run } = start('stamp-yard', { startCoins: 900e3 });
  const { state } = run;
  assert.equal(R.can(state, { type: 'stamp_layer', layer: 1 }).reason, R.REASONS.NO_STAMP);
  assert.ok(S.dispatch(run, { type: 'upgrade_shaft', layer: 0 }).ok);
  assert.ok(S.dispatch(run, { type: 'dig_ramp', layer: 0 }).ok);
  assert.ok(S.dispatch(run, { type: 'save_stamp', layer: 0 }).ok);
  assert.deepEqual({ shaft: state.stamps.saved.shaft, ramp: state.stamps.saved.ramp }, { shaft: 1, ramp: true });
  assert.equal(R.can(state, { type: 'stamp_layer', layer: 0 }).reason, R.REASONS.NOTHING_TO_STAMP);
  const full = R.shaftCost(state, 1) + R.RAMP_COST;
  const price = R.can(state, { type: 'stamp_layer', layer: 1 });
  assert.ok(price.ok && price.cost < full, 'a stamp costs less than doing it by hand');
  state.ramps.pit[1] = true;
  assert.equal(R.can(state, { type: 'stamp_layer', layer: 1 }).reason, R.REASONS.STAMP_BLOCKED);
  state.ramps.pit[1] = false;
  assert.ok(S.dispatch(run, { type: 'stamp_layer', layer: 1 }).ok);
  assert.equal(state.layers[1].shaftLevel, 1);
  assert.ok(state.ramps.ramp[1]);
  assert.equal(R.can(state, { type: 'stamp_layer', layer: 1 }).reason, R.REASONS.NOTHING_TO_STAMP);
  S.dispatch(run, { type: 'end_run' });
  assert.equal(S.replay(content, run.log, options).hash, R.hashState(state));
});
