// Tailings Shift (node --test): mining makes waste, a pile past the safe limit
// slows the crew, and dumps and a filter bring it back. Other modes carry no
// waste state at all, so their saves and pinned hashes are unchanged.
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

test('only Tailings Shift tracks waste', () => {
  for (const entry of C.PRACTICE_DIFFICULTIES) {
    const state = C.buildState({ id: 'practice-' + entry.id, seed: 1729, overrides: entry.overrides });
    assert.equal(Boolean(state.waste), entry.id === 'tailings-shift', entry.id);
  }
  const plain = R.createState(1729, {});
  assert.equal(R.crewPace(plain), 100);
  assert.equal(R.can(plain, { type: 'build_dump' }).reason, R.REASONS.MECHANIC_DISABLED);
  assert.equal(R.can(plain, { type: 'build_filter' }).reason, R.REASONS.MECHANIC_DISABLED);
});

test('ignored tailings slow the crew; a dump and a filter recover it; saves and replay agree', () => {
  const entry = C.PRACTICE_DIFFICULTIES.find(({ id }) => id === 'tailings-shift');
  const content = { id: 'practice-tailings-shift', seed: 1729, overrides: { ...entry.overrides, startCoins: 600e3 } };
  const options = { buildState: C.buildState };
  const run = S.createRun(content, 'practice', options);
  const { state } = run;
  const fresh = R.totalExtractionRate(state);

  assert.equal(state.waste.pile, 0);
  assert.equal(R.crewPace(state), 100);
  S.tick(run, 1000);
  assert.ok(state.waste.pile > 0, 'mining makes tailings');
  assert.ok(state.waste.pile < R.TAILINGS_SAFE);
  assert.equal(R.totalExtractionRate(state), fresh, 'a small pile does not slow anyone');

  S.tick(run, 59000);
  const piled = state.waste.pile;
  assert.ok(piled > R.TAILINGS_SAFE, 'an ignored pile passes the safe limit');
  assert.ok(R.crewPace(state) < 100);
  assert.ok(R.totalExtractionRate(state) < fresh, 'the slowed crew mines less');
  assert.ok(piled <= R.TAILINGS_MAX);
  const slowPace = R.crewPace(state);

  const coins = state.coins;
  assert.ok(S.dispatch(run, { type: 'build_dump' }).ok);
  assert.ok(S.dispatch(run, { type: 'build_filter' }).ok);
  assert.ok(state.coins < coins);
  assert.equal(R.can(state, { type: 'build_filter' }).reason, R.REASONS.ALREADY_OWNED);
  for (let i = state.waste.dumps; i < R.DUMP_MAX; i++) assert.ok(S.dispatch(run, { type: 'build_dump' }).ok);
  assert.equal(R.can(state, { type: 'build_dump' }).reason, R.REASONS.ALREADY_OWNED);

  S.tick(run, 60000);
  assert.ok(state.waste.pile < piled, 'dumps cart the pile away faster than it grows');
  assert.ok(R.crewPace(state) > slowPace, 'the crew speeds back up');

  assert.ok(S.saveRun(run));
  const data = S.loadSavedRun();
  data.savedAt -= 8000;
  const resumed = S.resumeRun(data, 8);
  assert.equal(resumed.state.waste.dumps, R.DUMP_MAX);
  assert.equal(resumed.state.waste.filter, true);
  assert.equal(S.replay(content, resumed.log, options).hash, R.hashState(resumed.state));
  S.clearSavedRun();

  S.dispatch(run, { type: 'end_run' });
  assert.equal(S.replay(content, run.log, options).hash, R.hashState(state));
});

test('an unaffordable build is refused', () => {
  const state = R.createState(1729, { tailings: true, startCoins: 0 });
  assert.equal(R.can(state, { type: 'build_dump' }).reason, R.REASONS.INSUFFICIENT_FUNDS);
  assert.equal(R.can(state, { type: 'build_filter' }).reason, R.REASONS.INSUFFICIENT_FUNDS);
});
