// The save the engine keeps (node --test): js/session.js's checksummed
// profile document through a localStorage shim, as native/platform.ts holds
// it. Signed-in paths cannot run here, so their logic is covered on the
// documents: the browser build's cloud slot (the JS SDK's saveJSON of the
// wrapped document, shown to the engine as a foreign save's text) parses and
// merges; native/platform.ts wrap() seals as saveProfile does; a conflict's
// merge keeps the better of both devices.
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
// native/platform.ts wrap(): the payload and its checksum.
const wrap = (p) => { const payload = JSON.stringify(p); return { sum: R.hashString(payload).toString(36), payload }; };

test('saveProfile writes the wrapped document platform.ts seals', () => {
  const p = S.defaultProfile();
  p.journey['journey-1'] = { stars: 2, bestTick: 200 };
  S.saveProfile(p);
  assert.deepEqual(JSON.parse(store.get(S.PROFILE_KEY)), wrap(p));
  assert.deepEqual(S.loadProfile().journey, p.journey);
});

test("the browser build's cloud slot text parses as a profile", () => {
  const old = S.defaultProfile();
  old.displayName = 'Old Hand';
  old.lessons['learn-1'] = true;
  old.settings = { theme: 'glacier', captions: false, volMusic: 0.2 };
  const slotText = JSON.stringify(wrap(old)); // SDK saveJSON(JSON.parse(wrapped))
  const p = S.loadProfileRaw(slotText);
  assert.equal(p.displayName, 'Old Hand');
  assert.equal(p.lessons['learn-1'], true);
  assert.equal(p.settings.theme, 'glacier');
});

test('a tampered or foreign document is refused', () => {
  const w = wrap(S.defaultProfile());
  w.payload = w.payload.replace('Guest', 'Ghost');
  assert.equal(S.loadProfileRaw(JSON.stringify(w)), null);
  assert.equal(S.loadProfileRaw('not json'), null);
});

test('merging two devices keeps the better of each record', () => {
  const a = S.defaultProfile(), b = S.defaultProfile();
  a.journey['journey-1'] = { stars: 3, bestTick: 250 };
  b.journey['journey-1'] = { stars: 2, bestTick: 180 };
  b.journey['journey-2'] = { stars: 1, bestTick: 400 };
  a.daily['2026-10-27'] = { score: 5000, won: false };
  b.daily['2026-10-27'] = { score: 3000, won: true };
  a.practice.miner = 100; b.practice.miner = 900;
  a.achievements.first_completion = 20; b.achievements.first_completion = 10;
  a.mastery.xp = 400; b.mastery.xp = 60;
  a.stats.runsPlayed = 9; b.stats.runsPlayed = 4;
  b.settings = { theme: 'ashen' };
  const m = S.mergeProfiles(a, b);
  assert.deepEqual(m.journey['journey-1'], { stars: 3, bestTick: 180 });
  assert.deepEqual(m.journey['journey-2'], { stars: 1, bestTick: 400 });
  assert.deepEqual(m.daily['2026-10-27'], { score: 5000, won: true });
  assert.equal(m.practice.miner, 900);
  assert.equal(m.achievements.first_completion, 10);
  assert.equal(m.mastery.xp, 400);
  assert.equal(m.mastery.level, S.masteryLevelFor(400).level);
  assert.equal(m.stats.runsPlayed, 9);
  assert.equal(m.settings.theme, 'ashen', "this device's settings stay");
});

test('a saved practice shift resumes with capped away time', () => {
  const C = require('../js/content.js');
  const content = { id: 'practice-miner', name: 'Practice — Miner', seed: 7, overrides: {}, goals: null, limits: null, parSec: 0, endless: true };
  const run = S.createRun(content, 'practice', { buildState: C.buildState });
  S.tick(run, 5000);
  assert.ok(S.saveRun(run));
  const data = S.loadSavedRun();
  data.savedAt -= 3600 * 1000; // an hour away
  const r = S.resumeRun(data, 1800);
  assert.equal(r.away.seconds, 1800);
  assert.equal(r.away.capped, true);
  assert.ok(r.away.earned > 0);
  S.clearSavedRun();
  assert.equal(S.loadSavedRun(), null);
});

test('a saved washer keeps its queued ore and replays the capped away sales', () => {
  const C = require('../js/content.js');
  const entry = C.PRACTICE_DIFFICULTIES.find(({ id }) => id === 'ore-processing');
  const content = { id: 'practice-ore-processing', seed: 1729, overrides: entry.overrides };
  const options = { buildState: C.buildState };
  const run = S.createRun(content, 'practice', options);
  S.tick(run, 17);
  assert.ok(S.dispatch(run, { type: 'buy_washer' }).ok);
  S.tick(run, 291);
  assert.ok(S.saveRun(run));
  const data = S.loadSavedRun();
  assert.ok(R.deserialize(data.state).processing.milliOre > 0);
  data.savedAt -= 40000;
  const resumed = S.resumeRun(data, 10);
  assert.ok(resumed.away.capped);
  assert.ok(resumed.state.processing.washedMilliOre > run.state.processing.washedMilliOre);
  assert.equal(S.replay(content, resumed.log, options).hash, R.hashState(resumed.state));
  S.clearSavedRun();
});

test('Pipeworks pressure gates washing, and a burst can be saved and repaired', () => {
  const C = require('../js/content.js');
  const entry = C.PRACTICE_DIFFICULTIES.find(({ id }) => id === 'pipeworks');
  const content = { id: 'practice-pipeworks', seed: 1729, overrides: entry.overrides };
  const options = { buildState: C.buildState };
  const run = S.createRun(content, 'practice', options);
  const install = { type: 'install_pipe' };
  const repair = { type: 'repair_pipe' };
  const pressure = (level) => ({ type: 'set_pipe_pressure', pressure: level });
  const washer = run.state.processing;

  assert.equal(R.can(run.state, install).ok, false, 'installation needs a washer');
  assert.equal(R.can(R.createState(1729, { processing: true }), install).ok, false);
  assert.ok(S.dispatch(run, { type: 'buy_washer' }).ok);
  S.tick(run, 1000);
  assert.equal(washer.washedMilliOre, 0, 'an unpiped washer is idle');
  assert.ok(S.dispatch(run, install).ok);
  S.tick(run, 1000);
  assert.equal(washer.washedMilliOre, 0, 'low pressure cannot feed the washer');
  assert.equal(R.can(run.state, pressure(99)).ok, false);
  assert.ok(S.dispatch(run, pressure(R.PIPE_REQUIRED_PRESSURE)).ok);
  S.tick(run, 2000);
  assert.ok(washer.washedMilliOre > R.PIPE_STEADY_RATE);

  assert.ok(S.dispatch(run, pressure(R.PIPE_BOOST_PRESSURE)).ok);
  const steady = washer.washedMilliOre;
  S.tick(run, 1000);
  assert.equal(washer.washedMilliOre - steady, R.WASHER_RATE, 'boost washes faster');
  assert.ok(washer.pipe.strainMs > 0);
  assert.ok(S.dispatch(run, pressure(R.PIPE_REQUIRED_PRESSURE)).ok);
  S.tick(run, 1000);
  assert.equal(washer.pipe.strainMs, 0, 'steady pressure relieves strain');

  assert.ok(S.dispatch(run, pressure(R.PIPE_BOOST_PRESSURE)).ok);
  const events = S.tick(run, R.PIPE_STRAIN_LIMIT_MS + 100);
  assert.equal(events.filter((event) => event.type === 'pipe_broken').length, 1);
  assert.ok(washer.pipe.broken);
  assert.equal(R.can(run.state, pressure(R.PIPE_REQUIRED_PRESSURE)).reason, R.REASONS.PIPE_BROKEN);
  const stopped = washer.washedMilliOre;
  const queued = washer.milliOre;
  const sold = run.state.stats.soldMilliOre;
  S.tick(run, 1000);
  assert.equal(washer.washedMilliOre, stopped);
  assert.equal(washer.milliOre, queued, 'queued ore survives the break');
  assert.ok(run.state.stats.soldMilliOre > sold, 'new ore still sells raw');
  assert.ok(S.saveRun(run));

  const data = S.loadSavedRun();
  data.savedAt -= 4000;
  const resumed = S.resumeRun(data, 2);
  assert.ok(resumed.state.processing.pipe.broken);
  assert.equal(resumed.state.processing.washedMilliOre, stopped);
  assert.equal(S.replay(content, resumed.log, options).hash, R.hashState(resumed.state));
  S.clearSavedRun();

  const coins = run.state.coins;
  const cost = R.can(run.state, repair).cost;
  assert.ok(S.dispatch(run, repair).ok);
  assert.equal(run.state.coins, coins - cost);
  assert.equal(washer.pipe.pressure, R.PIPE_REQUIRED_PRESSURE);
  S.tick(run, 1000);
  assert.ok(washer.washedMilliOre > stopped, 'repair gets the washer running again');
  S.dispatch(run, { type: 'end_run' });
  assert.equal(S.replay(content, run.log, options).hash, R.hashState(run.state));
});

test('Conveyor Run hauls two seams, supports meaningful rerouting, and resumes exactly', () => {
  const C = require('../js/content.js');
  const entry = C.PRACTICE_DIFFICULTIES.find(({ id }) => id === 'conveyor-run');
  const content = { id: 'practice-conveyor-run', seed: 1729, overrides: entry.overrides };
  const options = { buildState: C.buildState };
  const run = S.createRun(content, 'practice', options);
  const { state } = run;
  const belt = state.conveyor;
  const route = (layer) => ({ type: 'route_belt', layer });

  assert.ok(R.incomeRate(state, 1) > R.incomeRate(state, 0), 'shallow bottleneck makes wet Layer 2 the first choice');
  assert.equal(R.can(R.createState(1729), route(0)).ok, false);
  assert.equal(R.can(state, route(3)).reason, R.REASONS.LAYER_LOCKED);
  assert.equal(R.can(state, route(0.5)).ok, false);
  const initialCoins = state.coins;
  const cost = R.can(state, route(1)).cost;
  assert.equal(R.can(R.createState(1729, { conveyor: true, startCoins: 0 }), route(0)).reason, R.REASONS.INSUFFICIENT_FUNDS);
  assert.ok(S.dispatch(run, route(1)).ok);
  assert.equal(state.coins, initialCoins - cost);
  assert.equal(R.can(state, route(1)).reason, R.REASONS.SAME_BELT_ROUTE);
  S.tick(run, 1000);
  assert.equal(belt.soldMilliOre, R.layerRate(state, 1));
  assert.equal(state.stats.soldMilliOre - belt.soldMilliOre, R.liftRate(state), 'lift continues on Layer 1');

  assert.ok(S.dispatch(run, { type: 'upgrade_shaft', layer: 1 }).ok);
  assert.ok(R.incomeRate(state, 0) > R.incomeRate(state, 1), 'draining Layer 2 makes Layer 1 the better belt route');
  const credits = state.coins;
  assert.ok(S.dispatch(run, route(0)).ok);
  assert.equal(state.coins, credits, 'rerouting is included in the original purchase');
  const beforeSwitch = belt.soldMilliOre;
  S.tick(run, 17);
  S.tick(run, 983);
  assert.equal(belt.soldMilliOre - beforeSwitch, R.BELT_RATE);
  const savedOre = belt.soldMilliOre;
  assert.ok(S.dispatch(run, { type: 'pause_belt' }).ok);
  S.tick(run, 1000);
  assert.equal(belt.soldMilliOre, savedOre, 'a paused belt leaves hauling to the lift');
  assert.ok(S.dispatch(run, route(0)).ok);
  S.tick(run, 239);
  assert.ok(S.saveRun(run));

  const data = S.loadSavedRun();
  data.savedAt -= 30000;
  const resumed = S.resumeRun(data, 8);
  assert.equal(resumed.state.conveyor.layer, 0);
  assert.equal(resumed.state.conveyor.soldMilliOre - belt.soldMilliOre, R.BELT_RATE * 8);
  assert.equal(S.replay(content, resumed.log, options).hash, R.hashState(resumed.state));
  S.clearSavedRun();
});

test('Research Shift trades crew output for three unlocks and keeps partial work through a save', () => {
  const C = require('../js/content.js');
  const entry = C.PRACTICE_DIFFICULTIES.find(({ id }) => id === 'research-shift');
  const content = { id: 'practice-research-shift', seed: 1729, overrides: entry.overrides };
  const options = { buildState: C.buildState };
  const run = S.createRun(content, 'practice', options);
  const { state } = run;
  const choose = (project) => ({ type: 'choose_research', project });
  const staff = (layer) => ({ type: 'staff_research', layer });
  const buildWasher = { type: 'buy_washer' };
  const routeBelt = { type: 'route_belt', layer: 0 };
  const openLayer = { type: 'unlock_layer' };

  for (const action of [buildWasher, routeBelt, openLayer]) {
    assert.equal(R.can(state, action).reason, R.REASONS.RESEARCH_REQUIRED);
  }
  assert.equal(R.can(state, choose('__proto__')).ok, false);
  assert.equal(R.can(state, staff(0)).ok, false);
  const intake = R.totalExtractionRate(state);
  assert.ok(S.dispatch(run, choose('washer')).ok);
  assert.ok(S.dispatch(run, staff(1)).ok);
  assert.ok(R.totalExtractionRate(state) < intake, 'researcher leaves the productive seam');
  S.tick(run, 1000);
  assert.equal(state.research.workMs.washer, 1000);
  assert.equal(state.layers[1].workers, 0);
  assert.ok(S.dispatch(run, staff(0)).ok);
  assert.equal(R.can(state, staff(0)).reason, R.REASONS.RESEARCH_FULL);
  S.tick(run, 2000);
  assert.equal(state.research.project, null);
  assert.equal(state.research.crew.length, 0);
  assert.equal(R.totalExtractionRate(state), intake, 'project completion restores both source crews');
  assert.ok(R.can(state, buildWasher).ok);
  assert.equal(R.can(state, routeBelt).reason, R.REASONS.RESEARCH_REQUIRED);
  assert.equal(R.can(state, choose('washer')).reason, R.REASONS.ALREADY_OWNED);

  assert.ok(S.dispatch(run, choose('depth')).ok);
  assert.ok(S.dispatch(run, staff(0)).ok);
  S.tick(run, 1000);
  assert.ok(S.dispatch(run, choose('conveyor')).ok);
  S.tick(run, 389);
  assert.equal(state.research.workMs.depth, 1000, 'paused project keeps its work');
  assert.ok(S.saveRun(run));
  const data = S.loadSavedRun();
  data.savedAt -= 40000;
  const resumed = S.resumeRun(data, 8);
  assert.ok(R.researchUnlocked(resumed.state, 'conveyor'));
  assert.equal(resumed.state.research.workMs.depth, 1000);
  assert.ok(R.can(resumed.state, routeBelt).ok);
  assert.equal(R.can(resumed.state, openLayer).reason, R.REASONS.RESEARCH_REQUIRED);
  assert.equal(S.replay(content, resumed.log, options).hash, R.hashState(resumed.state));
  S.clearSavedRun();

  assert.ok(S.dispatch(run, choose('depth')).ok);
  assert.ok(S.dispatch(run, { type: 'recall_research' }).ok);
  S.tick(run, 500);
  assert.equal(state.research.workMs.depth, 1000);
  assert.ok(S.dispatch(run, { type: 'hire' }).ok);
  assert.ok(S.dispatch(run, staff()).ok);
  assert.ok(S.dispatch(run, staff(1)).ok);
  S.tick(run, 3500);
  assert.ok(R.can(state, openLayer).ok);
  assert.equal(state.workers.idle, 1);
  assert.equal(state.layers[1].workers, 1);
  S.dispatch(run, { type: 'end_run' });
  assert.equal(S.replay(content, run.log, options).hash, R.hashState(state));
});
