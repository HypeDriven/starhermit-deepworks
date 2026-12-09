/**
 * Deepworks — rules engine.
 * Pure, deterministic, rendering-independent game rules.
 *
 * Contract (spec §2):
 *  - legal-action queries independent of rendering
 *  - deterministic resolution with a monotonically increasing tick
 *  - serializable state (JSON-safe, integers for score and simulation units)
 *  - terminal-state reason
 *  - seeded, inspectable randomness (rules stream kept in state)
 *
 * Fixed point conventions:
 *  - ore is stored in milli-ore (1 ore = 1000 milli-ore)
 *  - currency ("credits") is stored in milli-credits
 *  - time advances in integer milliseconds; state.tick is whole seconds
 *
 * UMD: exposes `DWRules` in the browser, module.exports in Node.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DWRules = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = 1;
  var ORE_SCALE = 1000;          // milli-ore per ore
  var COIN_SCALE = 1000;         // milli-credits per credit
  var STEP_MS = 100;             // fixed simulation step
  var POCKET_COLUMNS = 3;
  var POCKET_COUNT = 6;
  var FIRST_POCKET_LAYER = 2;
  var SHAFT_TRAITS = ['plain', 'wet', 'narrow', 'rich', 'wet', 'rich'];
  var WASHER_COST = 60 * COIN_SCALE;
  var WASHER_RATE = ORE_SCALE;
  var WASHER_CAPACITY = 2 * ORE_SCALE;
  var WASHER_PREMIUM_PERCENT = 50;
  var PIPE_COST = 25 * COIN_SCALE;
  var PIPE_REPAIR_COST = 12 * COIN_SCALE;
  var PIPE_REQUIRED_PRESSURE = 2;
  var PIPE_BOOST_PRESSURE = 3;
  var PIPE_STRAIN_LIMIT_MS = 8000;
  var PIPE_STEADY_RATE = 700;
  var BELT_COST = 55 * COIN_SCALE;
  var BELT_RATE = 1800;
  var RESEARCH_PROJECTS = { washer: 5000, conveyor: 6500, depth: 8000 };
  var RESEARCH_SEATS = 2;
  // Tailings (practice only): mining makes waste; a pile past the safe limit slows the crew.
  var TAILINGS_PERCENT = 30;      // milli-tailings made per 100 milli-ore mined
  var TAILINGS_FILTERED_PERCENT = 10;
  var TAILINGS_SAFE = 30000;      // milli-tailings the crew tolerates
  var TAILINGS_MAX = 90000;       // the pile stops growing here (slowest pace)
  var TAILINGS_MIN_PACE = 40;     // slowest crew pace, percent
  var DUMP_MAX = 3;
  var DUMP_DRAIN = 500;           // milli-tailings carted away per second, per dump
  var DUMP_COST = 40 * COIN_SCALE;
  // Ramp Works (practice only): ramps make trucks reach a seam faster; pits block it until filled.
  var RAMP_COST = 45 * COIN_SCALE;
  var RAMP_BONUS_PERCENT = 30;    // extra output of a rammed layer
  var PIT_FILL_COST = 18 * COIN_SCALE;
  var PIT_INTERVAL_MS = 45000;    // a pit opens on a rammed (or belt) layer this often
  var STAMP_PERCENT = 70;         // a stamp costs this share of buying the same fit-out by hand
  // Contract Shift (practice only): a surface buyer wants washed ore by a deadline.
  var CONTRACT_GAP_MS = 20000;    // quiet time before the next offer
  var CONTRACT_OFFER_MS = 25000;  // an offer waits this long
  var CONTRACT_WINDOW_MS = 60000; // time to deliver once accepted
  var CONTRACT_QTY = 12000;       // milli-ore of washed ore asked for
  var CONTRACT_BONUS_PERCENT = 150; // paid on top of the open sale, as a share of raw value
  var FILTER_COST = 70 * COIN_SCALE;

  // ---------------------------------------------------------------- RNG ---
  // mulberry32 with explicit, serializable state.
  function rngNext(s) {
    s = (s + 0x6D2B79F5) | 0;
    var t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return { state: s, value: ((t ^ (t >>> 14)) >>> 0) / 4294967296 };
  }
  function rngInt(s, lo, hi) { // inclusive [lo, hi]
    var r = rngNext(s);
    return { state: r.state, value: lo + Math.floor(r.value * (hi - lo + 1)) };
  }
  function hashString(str) { // FNV-1a 32-bit
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  // ------------------------------------------------------- default tuning ---
  function defaultRuleset() {
    return {
      name: 'standard',
      layerCount: 6,                 // total seams that exist in the mine
      startUnlocked: 1,
      startWorkers: 2,
      startCoins: 50 * COIN_SCALE,
      workerCapPerLayer: 5,
      // per-layer base extraction richness (milli-ore / worker / second)
      layerRich: [1200, 2200, 3800, 6200, 9800, 15000],
      // per-layer ore value (milli-credits per ore)
      layerValue: [1000, 1600, 2600, 4200, 6800, 11000],
      // per-layer bin capacity in milli-ore
      binCap: [40000, 60000, 90000, 130000, 190000, 270000],
      // lift: capacity (milli-ore per trip), cycle time (ms)
      liftCapBase: 8000,
      liftCapGrowth: 1.65,
      liftCycleBase: 4000,
      liftCycleGrowth: 0.86,
      // shaft upgrade: multiplies layer rate and bin cap
      shaftRateMult: 1.30,
      shaftBinMult: 1.45,
      // costs in milli-credits
      hireBase: 40 * COIN_SCALE,
      hireGrowth: 1.35,
      shaftBase: 60 * COIN_SCALE,
      shaftGrowth: 1.75,
      liftCapCostBase: 80 * COIN_SCALE,
      liftCapCostGrowth: 1.8,
      liftSpeedCostBase: 70 * COIN_SCALE,
      liftSpeedCostGrowth: 1.85,
      unlockBase: 150 * COIN_SCALE,
      unlockGrowth: 2.6,
      foremanCost: 900 * COIN_SCALE,
      // seams flares (active-play bonus events)
      flareEveryMinSec: 35,
      flareEveryMaxSec: 70,
      flareDurationSec: 14,
      flareBonusMult: 30,            // bonus = layer 1-sec rate * mult
      // automation
      foremanIntervalSec: 2,
      // session shape
      goals: null,                   // {type:'earn'|'depth'|'rate', amount}
      limits: null,                  // {timeSec?, moves?}
      parSec: 600,
      awayCapSec: 8 * 3600,
      endless: true,
      mechanics: { flares: true, foreman: true, lift: true, shaftUpgrades: true }
    };
  }

  function mergeRuleset(overrides) {
    var r = defaultRuleset();
    if (!overrides) return r;
    for (var k in overrides) {
      if (k === 'mechanics' && overrides.mechanics) {
        for (var m in overrides.mechanics) r.mechanics[m] = overrides.mechanics[m];
      } else if (k === 'goals' && overrides.goals) {
        r.goals = {}; for (var g in overrides.goals) r.goals[g] = overrides.goals[g];
      } else if (k === 'limits' && overrides.limits) {
        r.limits = {}; for (var l in overrides.limits) r.limits[l] = overrides.limits[l];
      } else {
        r[k] = overrides[k];
      }
    }
    return r;
  }

  // ------------------------------------------------------------- creation ---
  function createState(seed, rulesetOverrides) {
    var rs = mergeRuleset(rulesetOverrides);
    var layers = [];
    for (var i = 0; i < rs.layerCount; i++) {
      layers.push({
        unlocked: i < rs.startUnlocked,
        workers: 0,
        shaftLevel: 0,
        milliOre: 0,
        carry: 0,          // sub-milli-ore extraction remainder (milli-ore*ms)
        haulCarry: 0       // sub-milli-ore transport remainder
      });
      if (rs.geology) {
        layers[i].trait = SHAFT_TRAITS[i] || 'plain';
        if (i >= FIRST_POCKET_LAYER) {
          layers[i].ground = {
            vein: POCKET_COLUMNS + hashString('deepworks.vein.' + (seed >>> 0) + '.' + i) % POCKET_COLUMNS,
            surveyed: false, dug: 0, active: null, oreValue: 0, saleCarry: 0
          };
        }
      }
    }
    var state = {
      version: VERSION,
      seed: seed >>> 0,
      rngState: (seed ^ 0x9e3779b9) >>> 0,
      ruleset: rs,
      tick: 0,                     // whole seconds, monotonically increasing
      tickMs: 0,                   // sub-second accumulator [0,1000)
      coins: rs.startCoins,
      lifetimeEarned: 0,           // milli-credits ever earned from sales
      flareEarned: 0,              // milli-credits from claimed flares
      workers: { total: rs.startWorkers, idle: rs.startWorkers },
      layers: layers,
      lift: { capLevel: 0, speedLevel: 0, transitMilliOre: 0 },
      foreman: { unlocked: false, enabled: false, cooldownMs: 0 },
      flare: { active: null, nextAt: 0, counter: 0 },
      hires: 0,
      stats: {
        soldMilliOre: 0,
        flaresClaimed: 0,
        invalidActions: 0,
        playerCommands: 0,
        maxRateMilliOreSec: 0
      },
      terminal: null               // {reason, tick, won}
    };
    if (rs.processing) {
      state.processing = { washer: false, milliOre: 0, oreValue: 0, saleCarry: 0, washedMilliOre: 0 };
      if (rs.pipes) {
        state.processing.pipe = { installed: false, pressure: 1, strainMs: 0, broken: false };
      }
    }
    if (rs.conveyor) state.conveyor = { built: false, layer: null, soldMilliOre: 0 };
    if (rs.ramps || rs.stamps) {
      var rampList = [], pitList = [];
      for (var rl = 0; rl < layers.length; rl++) { rampList.push(false); pitList.push(false); }
      state.ramps = { ramp: rampList, pit: pitList, nextPitMs: PIT_INTERVAL_MS, pitCount: 0 };
    }
    if (rs.stamps) state.stamps = { saved: null };
    if (rs.contracts) state.contracts = { offer: null, active: null, nextOfferMs: CONTRACT_GAP_MS, counter: 0, done: 0, failed: 0, earned: 0 };
    if (rs.tailings) state.waste = { pile: 0, carry: 0, dumps: 0, filter: false };
    if (rs.research) {
      state.research = { project: null, crew: [], workMs: { washer: 0, conveyor: 0, depth: 0 } };
    }
    var startingCrew = rs.startCrew || [rs.startWorkers];
    for (var slot = 0; slot < Math.min(startingCrew.length, Math.max(1, rs.startUnlocked), layers.length); slot++) {
      var workers = Math.min(startingCrew[slot], state.workers.idle);
      layers[slot].workers = workers;
      state.workers.idle -= workers;
    }
    scheduleNextFlare(state, true);
    return state;
  }

  // --------------------------------------------------------- derived rates ---
  function shaftMult(state, i) {
    return Math.pow(state.ruleset.shaftRateMult, state.layers[i].shaftLevel);
  }
  function workerCap(state, i) {
    var cap = state.ruleset.workerCapPerLayer;
    var layer = state.layers[i];
    return layer.trait === 'narrow' ? Math.min(cap, 2 + layer.shaftLevel) : cap;
  }
  function workerRate(state, i) {
    var layer = state.layers[i];
    if (!layer.unlocked || layer.ground && layer.ground.active === null) return 0;
    var drainage = layer.trait === 'wet' && layer.shaftLevel === 0 ? 0.66 : 1;
    return state.ruleset.layerRich[i] * shaftMult(state, i) * drainage;
  }
  function binCapMilli(state, i) {
    return Math.floor(state.ruleset.binCap[i] * Math.pow(state.ruleset.shaftBinMult, state.layers[i].shaftLevel));
  }
  // Crew pace in percent: 100 until the tailings pile passes the safe limit, then it falls to the floor.
  function crewPace(state) {
    var waste = state.waste;
    if (!waste || waste.pile <= TAILINGS_SAFE) return 100;
    return Math.max(TAILINGS_MIN_PACE, 100 - Math.floor((waste.pile - TAILINGS_SAFE) * (100 - TAILINGS_MIN_PACE) / (TAILINGS_MAX - TAILINGS_SAFE)));
  }
  function layerRate(state, i) { // milli-ore per second
    var L = state.layers[i];
    var rate;
    // Keep multiplication order on archived runs: their state hashes are pinned.
    if (!state.ruleset.geology) rate = L.unlocked ? Math.floor(L.workers * state.ruleset.layerRich[i] * shaftMult(state, i)) : 0;
    else rate = Math.floor(L.workers * workerRate(state, i));
    if (state.waste) rate = Math.floor(rate * crewPace(state) / 100);
    if (state.ramps) {
      if (state.ramps.pit[i]) return 0;
      if (state.ramps.ramp[i]) rate = Math.floor(rate * (100 + RAMP_BONUS_PERCENT) / 100);
    }
    return rate;
  }
  // Modes whose transport and clocks run on fixed boundaries (replays coalesce frame advances).
  function fixedStep(state) {
    return !!(state.processing || state.conveyor || state.research || state.waste || state.ramps || state.contracts);
  }
  function stampCost(state, layer) {
    var saved = state.stamps && state.stamps.saved;
    var L = state.layers[layer];
    if (!saved || !L) return 0;
    var total = 0;
    for (var lv = L.shaftLevel; lv < saved.shaft; lv++) {
      total += Math.floor(state.ruleset.shaftBase * (layer + 1) * Math.pow(state.ruleset.shaftGrowth, lv));
    }
    if (saved.ramp && !state.ramps.ramp[layer]) total += RAMP_COST;
    return Math.floor(total * STAMP_PERCENT / 100);
  }
  function orePrice(state, i, pocket) {
    var layer = state.layers[i], price = state.ruleset.layerValue[i];
    if (layer.trait === 'rich') price = Math.floor(price * 1.25);
    if (!layer.ground || pocket === null || pocket === undefined) return price;
    var grade = 100 + (pocket >= POCKET_COLUMNS ? 35 : 0) + (pocket === layer.ground.vein ? 65 : 0);
    return Math.floor(price * grade / 100);
  }
  function layerValuePerMilliOre(state, i) { // milli-credits per milli-ore
    var ground = state.layers[i].ground;
    return orePrice(state, i, ground && ground.active) / ORE_SCALE;
  }
  function liftCapacity(state) { // milli-ore per trip
    return Math.floor(state.ruleset.liftCapBase * Math.pow(state.ruleset.liftCapGrowth, state.lift.capLevel));
  }
  function liftCycleMs(state) {
    return Math.max(600, Math.floor(state.ruleset.liftCycleBase * Math.pow(state.ruleset.liftCycleGrowth, state.lift.speedLevel)));
  }
  function liftRate(state) { // milli-ore per second transport capacity
    return (liftCapacity(state) * 1000) / liftCycleMs(state);
  }
  // Milli-credits per second one more purchase would add to income (shown on its button):
  // zero when something else is the bottleneck.
  function upgradeGain(state, type, layer) {
    var before = incomeRate(state);
    var after = before;
    var tryOne = function (target, key) {
      target[key]++;
      after = Math.max(after, incomeRate(state));
      target[key]--;
    };
    if (type === 'hire') {
      // With a worker already idle and a seam free, another hire adds nothing until that one is placed.
      if (state.workers.idle > 0 && state.layers.some(function (L, n) { return L.unlocked && L.workers < workerCap(state, n); })) return 0;
      for (var i = 0; i < state.layers.length; i++) {
        if (state.layers[i].unlocked && state.layers[i].workers < workerCap(state, i)) tryOne(state.layers[i], 'workers');
      }
    } else if (type === 'upgrade_shaft') tryOne(state.layers[layer], 'shaftLevel');
    else tryOne(state.lift, type === 'upgrade_lift_cap' ? 'capLevel' : 'speedLevel');
    return after - before;
  }
  function totalExtractionRate(state) {
    var t = 0;
    for (var i = 0; i < state.layers.length; i++) t += layerRate(state, i);
    return t;
  }
  // effective income rate in milli-credits/sec if nothing is bin-blocked
  function incomeRate(state, beltLayer) {
    if (beltLayer === undefined) beltLayer = state.conveyor ? state.conveyor.layer : null;
    var income = beltLayer === null ? 0
      : Math.min(BELT_RATE, layerRate(state, beltLayer)) * layerValuePerMilliOre(state, beltLayer);
    var haulLeft = liftRate(state);
    var washLeft = washerRate(state);
    for (var i = state.layers.length - 1; i >= 0; i--) {
      if (i === beltLayer) continue;
      var r = layerRate(state, i);
      if (r <= 0) continue;
      var hauled = Math.min(r, haulLeft);
      haulLeft -= hauled;
      income += hauled * layerValuePerMilliOre(state, i);
      if (washLeft > 0) {
        var washed = Math.min(washLeft, hauled);
        income += washed * layerValuePerMilliOre(state, i) * WASHER_PREMIUM_PERCENT / 100;
        washLeft -= washed;
      }
    }
    return Math.floor(income);
  }

  // ---------------------------------------------------------------- costs ---
  function hireCost(state) {
    return Math.floor(state.ruleset.hireBase * Math.pow(state.ruleset.hireGrowth, state.hires));
  }
  function shaftCost(state, i) {
    var L = state.layers[i];
    return Math.floor(state.ruleset.shaftBase * (i + 1) * Math.pow(state.ruleset.shaftGrowth, L.shaftLevel));
  }
  function liftCapCost(state) {
    return Math.floor(state.ruleset.liftCapCostBase * Math.pow(state.ruleset.liftCapCostGrowth, state.lift.capLevel));
  }
  function liftSpeedCost(state) {
    return Math.floor(state.ruleset.liftSpeedCostBase * Math.pow(state.ruleset.liftSpeedCostGrowth, state.lift.speedLevel));
  }
  function unlockCost(state) {
    var idx = nextLockedLayer(state);
    if (idx < 0) return Infinity;
    return Math.floor(state.ruleset.unlockBase * Math.pow(state.ruleset.unlockGrowth, idx - state.ruleset.startUnlocked));
  }
  function nextLockedLayer(state) {
    for (var i = 0; i < state.layers.length; i++) if (!state.layers[i].unlocked) return i;
    return -1;
  }
  function surveyCost(i) { return (16 + i * 6) * COIN_SCALE; }
  function digCost(i, pocket) {
    return (22 + (i - FIRST_POCKET_LAYER) * 10 + (pocket >= POCKET_COLUMNS ? 28 : 0)) * COIN_SCALE;
  }
  function reachablePocket(ground, pocket) {
    return pocket < POCKET_COLUMNS || (ground.dug & (1 << (pocket - POCKET_COLUMNS))) !== 0;
  }

  // ---------------------------------------------------------------- flares ---
  function scheduleNextFlare(state, initial) {
    if (!state.ruleset.mechanics.flares) { state.flare.nextAt = Infinity; return; }
    var r = rngInt(state.rngState, state.ruleset.flareEveryMinSec, state.ruleset.flareEveryMaxSec);
    state.rngState = r.state;
    state.flare.nextAt = state.tick + r.value;
    if (initial) state.flare.nextAt = Math.max(8, r.value >> 1);
  }
  function flareBonus(state, layerIdx) {
    var base = Math.max(state.ruleset.layerRich[layerIdx], layerRate(state, layerIdx));
    return base * state.ruleset.flareBonusMult; // milli-ore
  }

  // ------------------------------------------------------------- legality ---
  // Every reason is a stable string code; UI and tutorials consume this list.
  var REASONS = {
    OK: 'ok',
    TERMINAL: 'run-ended',
    NO_IDLE_WORKER: 'no-idle-worker',
    LAYER_LOCKED: 'layer-locked',
    WORKER_CAP: 'worker-cap-reached',
    NO_WORKERS: 'no-workers-assigned',
    INSUFFICIENT_FUNDS: 'insufficient-credits',
    ALL_UNLOCKED: 'all-layers-unlocked',
    NO_FLARE: 'no-active-flare',
    FLARE_MISMATCH: 'flare-elsewhere',
    MECHANIC_DISABLED: 'mechanic-unavailable',
    ALREADY_OWNED: 'already-owned',
    ALREADY_SURVEYED: 'already-surveyed',
    NOT_NEXT_LAYER: 'not-next-layer',
    POCKET_UNREACHABLE: 'pocket-unreachable',
    ACTIVE_POCKET: 'active-pocket',
    PRESSURE_UNCHANGED: 'pressure-unchanged',
    PIPE_INTACT: 'pipe-intact',
    PIPE_BROKEN: 'pipe-broken',
    SAME_BELT_ROUTE: 'same-belt-route',
    RESEARCH_REQUIRED: 'research-required',
    RESEARCH_FULL: 'research-full',
    NOT_ENDLESS: 'run-has-objective',
    NO_PIT: 'no-pit',
    NO_OFFER: 'no-contract-offer',
    CONTRACT_BUSY: 'contract-in-progress',
    NO_STAMP: 'no-stamp-saved',
    STAMP_BLOCKED: 'space-blocked',
    NOTHING_TO_STAMP: 'nothing-to-stamp'
  };

  function can(state, cmd) {
    if (state.terminal) return { ok: false, reason: REASONS.TERMINAL };
    var m = state.ruleset.mechanics;
    switch (cmd.type) {
      case 'assign': {
        var L = state.layers[cmd.layer];
        if (!L || !L.unlocked) return { ok: false, reason: REASONS.LAYER_LOCKED };
        if (state.workers.idle <= 0) return { ok: false, reason: REASONS.NO_IDLE_WORKER };
        if (L.workers >= workerCap(state, cmd.layer)) return { ok: false, reason: REASONS.WORKER_CAP };
        return { ok: true, reason: REASONS.OK };
      }
      case 'unassign': {
        var L2 = state.layers[cmd.layer];
        if (!L2 || !L2.unlocked) return { ok: false, reason: REASONS.LAYER_LOCKED };
        if (L2.workers <= 0) return { ok: false, reason: REASONS.NO_WORKERS };
        return { ok: true, reason: REASONS.OK };
      }
      case 'hire':
        if (state.coins < hireCost(state)) return { ok: false, reason: REASONS.INSUFFICIENT_FUNDS, cost: hireCost(state) };
        return { ok: true, reason: REASONS.OK, cost: hireCost(state) };
      case 'upgrade_shaft': {
        if (!m.shaftUpgrades) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        var L3 = state.layers[cmd.layer];
        if (!L3 || !L3.unlocked) return { ok: false, reason: REASONS.LAYER_LOCKED };
        var c = shaftCost(state, cmd.layer);
        if (state.coins < c) return { ok: false, reason: REASONS.INSUFFICIENT_FUNDS, cost: c };
        return { ok: true, reason: REASONS.OK, cost: c };
      }
      case 'upgrade_lift_cap': {
        if (!m.lift) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        var c2 = liftCapCost(state);
        if (state.coins < c2) return { ok: false, reason: REASONS.INSUFFICIENT_FUNDS, cost: c2 };
        return { ok: true, reason: REASONS.OK, cost: c2 };
      }
      case 'upgrade_lift_speed': {
        if (!m.lift) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        var c3 = liftSpeedCost(state);
        if (state.coins < c3) return { ok: false, reason: REASONS.INSUFFICIENT_FUNDS, cost: c3 };
        return { ok: true, reason: REASONS.OK, cost: c3 };
      }
      case 'unlock_layer': {
        var idx = nextLockedLayer(state);
        if (idx < 0) return { ok: false, reason: REASONS.ALL_UNLOCKED };
        if (!researchUnlocked(state, 'depth')) return { ok: false, reason: REASONS.RESEARCH_REQUIRED };
        var c4 = unlockCost(state);
        if (state.coins < c4) return { ok: false, reason: REASONS.INSUFFICIENT_FUNDS, cost: c4 };
        return { ok: true, reason: REASONS.OK, cost: c4, layer: idx };
      }
      case 'survey_layer': {
        var surveyLayer = state.layers[cmd.layer];
        if (!surveyLayer || !surveyLayer.ground) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        if (surveyLayer.ground.surveyed) return { ok: false, reason: REASONS.ALREADY_SURVEYED };
        if (surveyLayer.unlocked || cmd.layer !== nextLockedLayer(state)) return { ok: false, reason: REASONS.NOT_NEXT_LAYER };
        var surveyPrice = surveyCost(cmd.layer);
        return state.coins < surveyPrice
          ? { ok: false, reason: REASONS.INSUFFICIENT_FUNDS, cost: surveyPrice }
          : { ok: true, reason: REASONS.OK, cost: surveyPrice };
      }
      case 'dig_pocket': {
        var digLayer = state.layers[cmd.layer], pocket = cmd.pocket;
        if (!digLayer || !digLayer.ground || !Number.isInteger(cmd.layer) ||
          !Number.isInteger(pocket) || pocket < 0 || pocket >= POCKET_COUNT) {
          return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        }
        if (!digLayer.unlocked) return { ok: false, reason: REASONS.LAYER_LOCKED };
        if (digLayer.ground.active === pocket) return { ok: false, reason: REASONS.ACTIVE_POCKET };
        if (!reachablePocket(digLayer.ground, pocket)) return { ok: false, reason: REASONS.POCKET_UNREACHABLE };
        var digPrice = digLayer.ground.dug & (1 << pocket) ? 0 : digCost(cmd.layer, pocket);
        return state.coins < digPrice
          ? { ok: false, reason: REASONS.INSUFFICIENT_FUNDS, cost: digPrice }
          : { ok: true, reason: REASONS.OK, cost: digPrice };
      }
      case 'claim_flare': {
        if (!m.flares) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        var f = state.flare.active;
        if (!f || f.expiresTick <= state.tick) return { ok: false, reason: REASONS.NO_FLARE };
        if (f.layer !== cmd.layer || f.id !== cmd.id) return { ok: false, reason: REASONS.FLARE_MISMATCH };
        return { ok: true, reason: REASONS.OK };
      }
      case 'buy_foreman': {
        if (!m.foreman) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        if (state.foreman.unlocked) return { ok: false, reason: REASONS.ALREADY_OWNED };
        var c5 = state.ruleset.foremanCost;
        if (state.coins < c5) return { ok: false, reason: REASONS.INSUFFICIENT_FUNDS, cost: c5 };
        return { ok: true, reason: REASONS.OK, cost: c5 };
      }
      case 'buy_washer':
        if (!state.processing || !m.lift) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        if (!researchUnlocked(state, 'washer')) return { ok: false, reason: REASONS.RESEARCH_REQUIRED };
        if (state.processing.washer) return { ok: false, reason: REASONS.ALREADY_OWNED };
        return purchaseCheck(state, WASHER_COST);
      case 'install_pipe':
      case 'set_pipe_pressure':
      case 'repair_pipe':
        return canWorkOnPipe(state, cmd);
      case 'route_belt':
        if (!state.conveyor) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        if (!researchUnlocked(state, 'conveyor')) return { ok: false, reason: REASONS.RESEARCH_REQUIRED };
        if (!Number.isInteger(cmd.layer) || !state.layers[cmd.layer] || !state.layers[cmd.layer].unlocked) {
          return { ok: false, reason: REASONS.LAYER_LOCKED };
        }
        if (state.conveyor.layer === cmd.layer) return { ok: false, reason: REASONS.SAME_BELT_ROUTE };
        return state.conveyor.built ? { ok: true, reason: REASONS.OK } : purchaseCheck(state, BELT_COST);
      case 'build_dump':
        if (!state.waste) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        if (state.waste.dumps >= DUMP_MAX) return { ok: false, reason: REASONS.ALREADY_OWNED };
        return purchaseCheck(state, DUMP_COST);
      case 'build_filter':
        if (!state.waste) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        if (state.waste.filter) return { ok: false, reason: REASONS.ALREADY_OWNED };
        return purchaseCheck(state, FILTER_COST);
      case 'dig_ramp': {
        if (!state.ramps) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        var rampLayer = state.layers[cmd.layer];
        if (!rampLayer || !rampLayer.unlocked) return { ok: false, reason: REASONS.LAYER_LOCKED };
        if (state.ramps.ramp[cmd.layer]) return { ok: false, reason: REASONS.ALREADY_OWNED };
        return purchaseCheck(state, RAMP_COST);
      }
      case 'fill_pit':
        if (!state.ramps) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        if (!state.layers[cmd.layer] || !state.ramps.pit[cmd.layer]) return { ok: false, reason: REASONS.NO_PIT };
        return purchaseCheck(state, PIT_FILL_COST);
      case 'accept_contract':
        if (!state.contracts) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        if (state.contracts.active) return { ok: false, reason: REASONS.CONTRACT_BUSY };
        return state.contracts.offer ? { ok: true, reason: REASONS.OK } : { ok: false, reason: REASONS.NO_OFFER };
      case 'save_stamp': {
        if (!state.stamps) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        var saveLayer = state.layers[cmd.layer];
        return saveLayer && saveLayer.unlocked ? { ok: true, reason: REASONS.OK } : { ok: false, reason: REASONS.LAYER_LOCKED };
      }
      case 'stamp_layer': {
        if (!state.stamps) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        var stampLayer = state.layers[cmd.layer];
        if (!stampLayer || !stampLayer.unlocked) return { ok: false, reason: REASONS.LAYER_LOCKED };
        if (!state.stamps.saved) return { ok: false, reason: REASONS.NO_STAMP };
        if (state.ramps.pit[cmd.layer]) return { ok: false, reason: REASONS.STAMP_BLOCKED };
        var stampPrice = stampCost(state, cmd.layer);
        if (stampPrice <= 0) return { ok: false, reason: REASONS.NOTHING_TO_STAMP };
        return purchaseCheck(state, stampPrice);
      }
      case 'pause_belt':
        return state.conveyor && state.conveyor.layer !== null
          ? { ok: true, reason: REASONS.OK }
          : { ok: false, reason: REASONS.MECHANIC_DISABLED };
      case 'choose_research':
      case 'staff_research':
      case 'recall_research':
        return canRunResearch(state, cmd);
      case 'toggle_foreman':
        if (!state.foreman.unlocked) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
        return { ok: true, reason: REASONS.OK };
      case 'end_run':
        return { ok: true, reason: REASONS.OK };
      default:
        return { ok: false, reason: 'unknown-command' };
    }
  }

  function researchUnlocked(state, project) {
    return !state.research || state.research.workMs[project] >= RESEARCH_PROJECTS[project];
  }

  function canRunResearch(state, cmd) {
    var research = state.research;
    if (!research) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
    if (cmd.type === 'choose_research') {
      if (typeof cmd.project !== 'string' || !Object.prototype.hasOwnProperty.call(RESEARCH_PROJECTS, cmd.project) || research.project === cmd.project) {
        return { ok: false, reason: REASONS.MECHANIC_DISABLED };
      }
      if (researchUnlocked(state, cmd.project)) return { ok: false, reason: REASONS.ALREADY_OWNED };
      return { ok: true, reason: REASONS.OK };
    }
    if (cmd.type === 'recall_research') {
      return research.crew.length > 0 ? { ok: true, reason: REASONS.OK } : { ok: false, reason: REASONS.NO_WORKERS };
    }
    if (research.project === null) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
    if (research.crew.length >= RESEARCH_SEATS) return { ok: false, reason: REASONS.RESEARCH_FULL };
    if (cmd.layer === undefined) {
      return state.workers.idle > 0 ? { ok: true, reason: REASONS.OK } : { ok: false, reason: REASONS.NO_IDLE_WORKER };
    }
    var layer = state.layers[cmd.layer];
    if (!Number.isInteger(cmd.layer) || !layer || !layer.unlocked) return { ok: false, reason: REASONS.LAYER_LOCKED };
    return layer.workers > 0 ? { ok: true, reason: REASONS.OK } : { ok: false, reason: REASONS.NO_WORKERS };
  }

  function canWorkOnPipe(state, cmd) {
    var washer = state.processing;
    var pipe = washer && washer.pipe;
    if (!pipe || !washer.washer) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
    if (cmd.type === 'install_pipe') {
      if (pipe.installed) return { ok: false, reason: REASONS.ALREADY_OWNED };
      return purchaseCheck(state, PIPE_COST);
    }
    if (!pipe.installed) return { ok: false, reason: REASONS.MECHANIC_DISABLED };
    if (cmd.type === 'repair_pipe') {
      return pipe.broken ? purchaseCheck(state, PIPE_REPAIR_COST) : { ok: false, reason: REASONS.PIPE_INTACT };
    }
    if (pipe.broken) return { ok: false, reason: REASONS.PIPE_BROKEN };
    if (!Number.isInteger(cmd.pressure) || cmd.pressure < 1 || cmd.pressure > PIPE_BOOST_PRESSURE) {
      return { ok: false, reason: REASONS.MECHANIC_DISABLED };
    }
    return cmd.pressure === pipe.pressure
      ? { ok: false, reason: REASONS.PRESSURE_UNCHANGED }
      : { ok: true, reason: REASONS.OK };
  }

  function purchaseCheck(state, cost) {
    return state.coins < cost
      ? { ok: false, reason: REASONS.INSUFFICIENT_FUNDS, cost: cost }
      : { ok: true, reason: REASONS.OK, cost: cost };
  }

  // Full legal-action list for UI, hints and tutorials. One entry per action
  // family, with enabled flag, reason code and cost where relevant.
  function legalActions(state) {
    var list = [];
    var families = ['hire', 'upgrade_lift_cap', 'upgrade_lift_speed', 'unlock_layer', 'buy_foreman', 'toggle_foreman', 'end_run'];
    for (var i = 0; i < state.layers.length; i++) {
      list.push(withCmd(state, { type: 'assign', layer: i }));
      list.push(withCmd(state, { type: 'unassign', layer: i }));
      list.push(withCmd(state, { type: 'upgrade_shaft', layer: i }));
      if (state.conveyor) list.push(withCmd(state, { type: 'route_belt', layer: i }));
      if (state.ramps) {
        list.push(withCmd(state, { type: 'dig_ramp', layer: i }));
        list.push(withCmd(state, { type: 'fill_pit', layer: i }));
      }
      if (state.stamps) {
        list.push(withCmd(state, { type: 'save_stamp', layer: i }));
        list.push(withCmd(state, { type: 'stamp_layer', layer: i }));
      }
      if (state.research) list.push(withCmd(state, { type: 'staff_research', layer: i }));
      if (state.layers[i].ground) {
        list.push(withCmd(state, { type: 'survey_layer', layer: i }));
        for (var p = 0; p < POCKET_COUNT; p++) list.push(withCmd(state, { type: 'dig_pocket', layer: i, pocket: p }));
      }
      if (state.flare.active && state.flare.active.layer === i && state.flare.active.expiresTick > state.tick) {
        list.push(withCmd(state, { type: 'claim_flare', layer: i, id: state.flare.active.id }));
      }
    }
    for (var f = 0; f < families.length; f++) list.push(withCmd(state, { type: families[f] }));
    if (state.processing) list.push(withCmd(state, { type: 'buy_washer' }));
    if (state.conveyor) list.push(withCmd(state, { type: 'pause_belt' }));
    if (state.contracts) list.push(withCmd(state, { type: 'accept_contract' }));
    if (state.waste) {
      list.push(withCmd(state, { type: 'build_dump' }));
      list.push(withCmd(state, { type: 'build_filter' }));
    }
    if (state.research) {
      Object.keys(RESEARCH_PROJECTS).forEach(function (project) {
        list.push(withCmd(state, { type: 'choose_research', project: project }));
      });
      list.push(withCmd(state, { type: 'staff_research' }));
      list.push(withCmd(state, { type: 'recall_research' }));
    }
    if (state.processing && state.processing.pipe) {
      list.push(withCmd(state, { type: 'install_pipe' }));
      for (var pressure = 1; pressure <= PIPE_BOOST_PRESSURE; pressure++) {
        list.push(withCmd(state, { type: 'set_pipe_pressure', pressure: pressure }));
      }
      list.push(withCmd(state, { type: 'repair_pipe' }));
    }
    return list;
  }
  function withCmd(state, cmd) {
    var r = can(state, cmd);
    var out = { type: cmd.type, enabled: r.ok, reason: r.reason };
    if (cmd.layer !== undefined) out.layer = cmd.layer;
    if (cmd.pocket !== undefined) out.pocket = cmd.pocket;
    if (cmd.pressure !== undefined) out.pressure = cmd.pressure;
    if (cmd.project !== undefined) out.project = cmd.project;
    if (cmd.id !== undefined) out.id = cmd.id;
    if (r.cost !== undefined) out.cost = r.cost;
    if (r.layer !== undefined) out.layer = r.layer;
    return out;
  }

  // --------------------------------------------------------------- commands ---
  // Mutates state in place (session clones before dispatch for undo/replay).
  // Returns {ok, reason, events?}. Never throws on bad input.
  function applyCommand(state, cmd) {
    if (!cmd || typeof cmd.type !== 'string') {
      state.stats.invalidActions++;
      return { ok: false, reason: 'malformed-command' };
    }
    var check = can(state, cmd);
    if (!check.ok) {
      state.stats.invalidActions++;
      return { ok: false, reason: check.reason };
    }
    state.stats.playerCommands++;
    var events = [];
    switch (cmd.type) {
      case 'assign':
        state.layers[cmd.layer].workers++;
        state.workers.idle--;
        events.push({ type: 'assign', layer: cmd.layer });
        break;
      case 'unassign':
        state.layers[cmd.layer].workers--;
        state.workers.idle++;
        events.push({ type: 'unassign', layer: cmd.layer });
        break;
      case 'hire':
        state.coins -= hireCost(state);
        state.hires++;
        state.workers.total++;
        state.workers.idle++;
        events.push({ type: 'hire' });
        break;
      case 'upgrade_shaft':
        state.coins -= shaftCost(state, cmd.layer);
        state.layers[cmd.layer].shaftLevel++;
        events.push({ type: 'upgrade_shaft', layer: cmd.layer });
        break;
      case 'upgrade_lift_cap':
        state.coins -= liftCapCost(state);
        state.lift.capLevel++;
        events.push({ type: 'upgrade_lift_cap' });
        break;
      case 'upgrade_lift_speed':
        state.coins -= liftSpeedCost(state);
        state.lift.speedLevel++;
        events.push({ type: 'upgrade_lift_speed' });
        break;
      case 'unlock_layer': {
        var idx = nextLockedLayer(state);
        state.coins -= unlockCost(state);
        state.layers[idx].unlocked = true;
        events.push({ type: 'unlock_layer', layer: idx });
        break;
      }
      case 'survey_layer':
        state.coins -= check.cost;
        state.layers[cmd.layer].ground.surveyed = true;
        events.push({ type: 'survey_layer', layer: cmd.layer, pocket: state.layers[cmd.layer].ground.vein });
        break;
      case 'dig_pocket': {
        var ground = state.layers[cmd.layer].ground;
        state.coins -= check.cost;
        ground.dug |= 1 << cmd.pocket;
        ground.active = cmd.pocket;
        events.push({ type: 'dig_pocket', layer: cmd.layer, pocket: cmd.pocket });
        break;
      }
      case 'claim_flare': {
        var f = state.flare.active;
        var bonus = flareBonus(state, f.layer);
        var credits = Math.floor(bonus * layerValuePerMilliOre(state, f.layer));
        state.coins += credits;
        state.flareEarned += credits;
        state.lifetimeEarned += credits;
        state.stats.flaresClaimed++;
        state.layers[f.layer].flaresClaimed = (state.layers[f.layer].flaresClaimed || 0) + 1;
        events.push({ type: 'claim_flare', layer: f.layer, credits: credits, id: f.id });
        state.flare.active = null;
        scheduleNextFlare(state, false);
        break;
      }
      case 'buy_foreman':
        state.coins -= state.ruleset.foremanCost;
        state.foreman.unlocked = true;
        state.foreman.enabled = true;
        events.push({ type: 'buy_foreman' });
        break;
      case 'buy_washer':
        state.coins -= check.cost;
        state.processing.washer = true;
        events.push({ type: 'buy_washer' });
        break;
      case 'install_pipe':
        state.coins -= check.cost;
        state.processing.pipe.installed = true;
        events.push({ type: 'install_pipe' });
        break;
      case 'set_pipe_pressure':
        state.processing.pipe.pressure = cmd.pressure;
        events.push({ type: 'set_pipe_pressure' });
        break;
      case 'repair_pipe':
        state.coins -= check.cost;
        state.processing.pipe.broken = false;
        state.processing.pipe.strainMs = 0;
        state.processing.pipe.pressure = PIPE_REQUIRED_PRESSURE;
        events.push({ type: 'repair_pipe' });
        break;
      case 'route_belt':
        state.coins -= check.cost || 0;
        state.conveyor.built = true;
        state.conveyor.layer = cmd.layer;
        events.push({ type: 'route_belt', layer: cmd.layer });
        break;
      case 'build_dump':
        state.coins -= check.cost;
        state.waste.dumps++;
        events.push({ type: 'build_dump' });
        break;
      case 'dig_ramp':
        state.coins -= check.cost;
        state.ramps.ramp[cmd.layer] = true;
        events.push({ type: 'dig_ramp', layer: cmd.layer });
        break;
      case 'fill_pit':
        state.coins -= check.cost;
        state.ramps.pit[cmd.layer] = false;
        events.push({ type: 'fill_pit', layer: cmd.layer });
        break;
      case 'accept_contract':
        state.contracts.active = {
          id: state.contracts.offer.id, qty: state.contracts.offer.qty, pay: state.contracts.offer.pay,
          leftMs: CONTRACT_WINDOW_MS, base: state.processing.washedMilliOre
        };
        state.contracts.offer = null;
        events.push({ type: 'accept_contract' });
        break;
      case 'save_stamp':
        state.stamps.saved = { shaft: state.layers[cmd.layer].shaftLevel, ramp: !!state.ramps.ramp[cmd.layer], from: cmd.layer };
        events.push({ type: 'save_stamp', layer: cmd.layer });
        break;
      case 'stamp_layer':
        state.coins -= check.cost;
        state.layers[cmd.layer].shaftLevel = Math.max(state.layers[cmd.layer].shaftLevel, state.stamps.saved.shaft);
        if (state.stamps.saved.ramp) state.ramps.ramp[cmd.layer] = true;
        events.push({ type: 'stamp_layer', layer: cmd.layer });
        break;
      case 'build_filter':
        state.coins -= check.cost;
        state.waste.filter = true;
        events.push({ type: 'build_filter' });
        break;
      case 'pause_belt':
        state.conveyor.layer = null;
        events.push({ type: 'pause_belt' });
        break;
      case 'choose_research':
        state.research.project = cmd.project;
        events.push({ type: 'choose_research', project: cmd.project });
        break;
      case 'staff_research':
        if (cmd.layer === undefined) state.workers.idle--;
        else state.layers[cmd.layer].workers--;
        state.research.crew.push(cmd.layer === undefined ? null : cmd.layer);
        events.push({ type: 'staff_research', layer: cmd.layer });
        break;
      case 'recall_research':
        returnResearchWorker(state);
        events.push({ type: 'recall_research' });
        break;
      case 'toggle_foreman':
        state.foreman.enabled = !state.foreman.enabled;
        events.push({ type: 'toggle_foreman', enabled: state.foreman.enabled });
        break;
      case 'end_run':
        // quitting counts as a win only in objective-free (endless) runs
        state.terminal = { reason: 'player-ended', tick: state.tick, won: !state.ruleset.goals };
        events.push({ type: 'terminal', reason: 'player-ended' });
        break;
    }
    checkTerminal(state, events);
    return { ok: true, reason: REASONS.OK, events: events };
  }

  // -------------------------------------------------------------- advance ---
  // Advance simulation by whole milliseconds (quantized by session to STEP_MS).
  function advance(state, ms) {
    if (state.terminal || ms <= 0) return [];
    var events = [];
    var remaining = ms;
    while (remaining > 0 && !state.terminal) {
      var step = Math.min(remaining, STEP_MS - (state.tickMs % STEP_MS) || STEP_MS);
      step = Math.min(step, remaining);
      simulateStep(state, step, events);
      remaining -= step;
    }
    return events;
  }

  function cargoValue(ore, value, take) {
    return take === ore ? value : Math.floor(value / ore * take);
  }

  function washerRate(state) {
    var washer = state.processing;
    if (!washer || !washer.washer) return 0;
    var pipe = washer.pipe;
    if (!pipe) return WASHER_RATE;
    if (!pipe.installed || pipe.broken || pipe.pressure < PIPE_REQUIRED_PRESSURE) return 0;
    return pipe.pressure === PIPE_BOOST_PRESSURE ? WASHER_RATE : PIPE_STEADY_RATE;
  }

  function updatePipe(pipe, dtMs, events) {
    if (!pipe || !pipe.installed || pipe.broken) return;
    if (pipe.pressure < PIPE_BOOST_PRESSURE) {
      pipe.strainMs = Math.max(0, pipe.strainMs - dtMs);
      return;
    }
    pipe.strainMs += dtMs;
    if (pipe.strainMs >= PIPE_STRAIN_LIMIT_MS) {
      pipe.broken = true;
      events.push({ type: 'pipe_broken' });
    }
  }

  function washOre(state, dtMs, rate) {
    var washer = state.processing;
    var washed = Math.min(washer.milliOre, rate * dtMs / 1000);
    if (washed === 0) return;
    var value = cargoValue(washer.milliOre, washer.oreValue, washed);
    var divisor = 100 * ORE_SCALE;
    var payout = value * (100 + WASHER_PREMIUM_PERCENT) + washer.saleCarry;
    var credits = Math.floor(payout / divisor);
    washer.milliOre -= washed;
    washer.oreValue -= value;
    washer.saleCarry = payout % divisor;
    washer.washedMilliOre += washed;
    state.coins += credits;
    state.lifetimeEarned += credits;
    state.stats.soldMilliOre += washed;
  }

  function unloadOre(state, layerIndex, take, washer) {
    var layer = state.layers[layerIndex];
    var intake = washer ? Math.min(take, WASHER_CAPACITY - washer.milliOre) : 0;
    var raw = take - intake;
    var credits;
    if (layer.ground) {
      // Unloading carries its own value. Selecting another pocket never reprices stored ore.
      var value = cargoValue(layer.milliOre, layer.ground.oreValue, take);
      var toWash = cargoValue(take, value, intake);
      layer.ground.oreValue -= value;
      if (intake) washer.oreValue += toWash;
      var payout = value - toWash + layer.ground.saleCarry;
      credits = Math.floor(payout / ORE_SCALE);
      layer.ground.saleCarry = payout % ORE_SCALE;
    } else {
      if (intake) washer.oreValue += intake * orePrice(state, layerIndex);
      credits = Math.floor(raw * layerValuePerMilliOre(state, layerIndex));
    }
    if (intake) washer.milliOre += intake;
    layer.milliOre -= take;
    state.coins += credits;
    state.lifetimeEarned += credits;
    state.stats.soldMilliOre += raw;
  }

  function returnResearchWorker(state) {
    var layer = state.research.crew.pop();
    if (layer !== null && state.layers[layer].workers < workerCap(state, layer)) state.layers[layer].workers++;
    else state.workers.idle++;
  }

  function advanceResearch(state, dtMs, events) {
    var research = state.research;
    if (!research || research.project === null || research.crew.length === 0) return;
    var project = research.project;
    var needed = RESEARCH_PROJECTS[project];
    research.workMs[project] = Math.min(needed, research.workMs[project] + research.crew.length * dtMs);
    if (research.workMs[project] < needed) return;
    research.project = null;
    while (research.crew.length > 0) returnResearchWorker(state);
    events.push({ type: 'research_complete', project: project });
  }

  function makeTailings(state, milliOre) {
    var waste = state.waste;
    var total = milliOre * (waste.filter ? TAILINGS_FILTERED_PERCENT : TAILINGS_PERCENT) + waste.carry;
    waste.carry = total % 100;
    waste.pile = Math.min(TAILINGS_MAX, waste.pile + Math.floor(total / 100));
  }

  function advancePits(state, dtMs, events) {
    var ramps = state.ramps;
    ramps.nextPitMs -= dtMs;
    if (ramps.nextPitMs > 0) return;
    ramps.nextPitMs += PIT_INTERVAL_MS;
    var beltLayer = state.conveyor ? state.conveyor.layer : null;
    var open = [];
    for (var i = 0; i < state.layers.length; i++) {
      if (state.layers[i].unlocked && !ramps.pit[i] && (ramps.ramp[i] || i === beltLayer)) open.push(i);
    }
    if (!open.length) return;
    var target = open[ramps.pitCount % open.length];
    ramps.pitCount++;
    ramps.pit[target] = true;
    events.push({ type: 'pit_opened', layer: target });
  }

  function advanceContracts(state, dtMs, events) {
    var c = state.contracts;
    if (c.active) {
      var delivered = state.processing.washedMilliOre - c.active.base;
      if (delivered >= c.active.qty) {
        state.coins += c.active.pay;
        state.lifetimeEarned += c.active.pay;
        c.earned += c.active.pay;
        c.done++;
        events.push({ type: 'contract_done', credits: c.active.pay });
        c.active = null;
        c.nextOfferMs = CONTRACT_GAP_MS;
      } else {
        c.active.leftMs -= dtMs;
        if (c.active.leftMs <= 0) {
          c.failed++;
          events.push({ type: 'contract_failed' });
          c.active = null;
          c.nextOfferMs = CONTRACT_GAP_MS;
        }
      }
      return;
    }
    if (c.offer) {
      c.offer.leftMs -= dtMs;
      if (c.offer.leftMs <= 0) { c.offer = null; c.nextOfferMs = CONTRACT_GAP_MS; }
      return;
    }
    c.nextOfferMs -= dtMs;
    if (c.nextOfferMs > 0) return;
    c.counter++;
    var best = 0;
    for (var i = 0; i < state.layers.length; i++) if (state.layers[i].unlocked) best = Math.max(best, state.ruleset.layerValue[i]);
    var qty = CONTRACT_QTY + 4000 * (c.counter % 3);
    var pay = Math.floor(qty / ORE_SCALE * best * (100 + CONTRACT_BONUS_PERCENT) / 100);
    c.offer = { id: c.counter, qty: qty, pay: pay, leftMs: CONTRACT_OFFER_MS };
    events.push({ type: 'contract_offered' });
  }

  function simulateStep(state, dtMs, events) {
    state.tickMs += dtMs;
    while (state.tickMs >= 1000) { state.tickMs -= 1000; state.tick++; }
    if (fixedStep(state)) {
      // Transport runs on fixed boundaries so a replay can coalesce frame advances.
      if (state.tickMs % STEP_MS !== 0) return;
      dtMs = STEP_MS;
    }

    var rs = state.ruleset;

    // 1. extraction
    for (var i = 0; i < state.layers.length; i++) {
      var L = state.layers[i];
      if (!L.unlocked || L.workers <= 0) continue;
      var rate = layerRate(state, i); // milli-ore/sec
      var produced = rate * dtMs + L.carry;
      L.carry = produced % 1000;
      var cap = binCapMilli(state, i);
      var added = Math.min(Math.floor(produced / 1000), cap - L.milliOre);
      L.milliOre += added;
      if (L.ground) L.ground.oreValue += added * orePrice(state, i, L.ground.active);
      if (state.waste) makeTailings(state, added);
    }
    if (state.waste) state.waste.pile = Math.max(0, state.waste.pile - state.waste.dumps * DUMP_DRAIN * dtMs / 1000);

    // 2. Wash previous loads, haul the dedicated layer, then serve the others deepest-first.
    if (state.processing) updatePipe(state.processing.pipe, dtMs, events);
    var washRate = washerRate(state);
    var washer = washRate > 0 ? state.processing : null;
    if (washer) washOre(state, dtMs, washRate);
    var beltLayer = state.conveyor ? state.conveyor.layer : null;
    if (beltLayer !== null && !(state.ramps && state.ramps.pit[beltLayer])) {
      var onBelt = Math.min(state.layers[beltLayer].milliOre, BELT_RATE * dtMs / 1000);
      if (onBelt > 0) {
        unloadOre(state, beltLayer, onBelt, null);
        state.conveyor.soldMilliOre += onBelt;
      }
    }
    if (rs.mechanics.lift) {
      var haulBudget = liftRate(state) * dtMs; // milli-ore*ms scaled: rate is milli-ore/sec
      for (var j = state.layers.length - 1; j >= 0; j--) {
        if (haulBudget <= 0) break;
        var Lj = state.layers[j];
        if (j === beltLayer || !Lj.unlocked || Lj.milliOre <= 0) continue;
        var want = haulBudget + Lj.haulCarry;
        var take = Math.min(Lj.milliOre, Math.floor(want / 1000));
        Lj.haulCarry = want % 1000;
        if (take > 0) {
          unloadOre(state, j, take, washer);
          state.lift.transitMilliOre = take; // cosmetic hint for renderer
          haulBudget -= take * 1000;
        }
      }
    }

    if (state.ramps) advancePits(state, dtMs, events);
    if (state.contracts) advanceContracts(state, dtMs, events);

    // 3. flare schedule
    if (rs.mechanics.flares) {
      if (state.flare.active && state.flare.active.expiresTick <= state.tick) {
        events.push({ type: 'flare_expired', layer: state.flare.active.layer, id: state.flare.active.id });
        state.flare.active = null;
        scheduleNextFlare(state, false);
      }
      if (!state.flare.active && state.tick >= state.flare.nextAt) {
        var unlockedIdxs = [];
        for (var u = 0; u < state.layers.length; u++) {
          var layer = state.layers[u];
          if (layer.unlocked && (!layer.ground || layer.ground.active !== null)) unlockedIdxs.push(u);
        }
        if (unlockedIdxs.length) {
          var r = rngInt(state.rngState, 0, unlockedIdxs.length - 1);
          state.rngState = r.state;
          state.flare.counter++;
          state.flare.active = {
            layer: unlockedIdxs[r.value],
            id: state.flare.counter,
            expiresTick: state.tick + rs.flareDurationSec
          };
          events.push({ type: 'flare_started', layer: state.flare.active.layer, id: state.flare.counter });
        } else {
          scheduleNextFlare(state, false);
        }
      }
    }

    // 4. foreman automation
    if (state.foreman.unlocked && state.foreman.enabled) {
      state.foreman.cooldownMs -= dtMs;
      if (state.foreman.cooldownMs <= 0) {
        state.foreman.cooldownMs += Math.floor(rs.foremanIntervalSec * 1000);
        foremanAct(state, events);
      }
    }

    // 5. research, stats and terminal
    advanceResearch(state, dtMs, events);
    var rate = totalExtractionRate(state);
    if (rate > state.stats.maxRateMilliOreSec) state.stats.maxRateMilliOreSec = rate;
    checkTerminal(state, events);
  }

  // A bin counts as blocked at 98% full: transport skims a little each step,
  // so the equilibrium sits a hair under the hard cap.
  function isBlocked(state, i) {
    return state.layers[i].milliOre >= binCapMilli(state, i) * 0.98;
  }

  // Deterministic automation: assign idle workers to the highest-value
  // non-blocked layer, then buy the most pressing upgrade if affordable.
  function foremanAct(state, events) {
    // assign idle workers
    while (state.workers.idle > 0) {
      var best = -1, bestScore = 0;
      for (var i = 0; i < state.layers.length; i++) {
        var L = state.layers[i];
        if (!L.unlocked || L.workers >= workerCap(state, i)) continue;
        // skip bins at/past the blocked threshold: a worker there would only
        // produce ore that is instantly clamped at the cap (see comment above).
        if (isBlocked(state, i)) continue;
        var score = state.ruleset.geology
          ? workerRate(state, i) * layerValuePerMilliOre(state, i)
          : state.ruleset.layerRich[i] * shaftMult(state, i) * state.ruleset.layerValue[i];
        if (score > bestScore) { bestScore = score; best = i; }
      }
      if (best < 0) break;
      state.layers[best].workers++;
      state.workers.idle--;
      events.push({ type: 'assign', layer: best, auto: true });
    }
    // bottleneck logic: if any bin is blocked, upgrade lift; else hire/work deeper
    var anyBlocked = false;
    for (var b = 0; b < state.layers.length; b++) {
      if (state.layers[b].unlocked && isBlocked(state, b)) { anyBlocked = true; break; }
    }
    var tries = [anyBlocked ? { type: 'upgrade_lift_cap' } : { type: 'hire' }];
    var next = state.layers[nextLockedLayer(state)];
    if (anyBlocked) tries.push({ type: 'upgrade_lift_speed' });
    // Opening deep ground is a player choice because it closes the survey window.
    else if (!next || !next.ground) tries.push({ type: 'unlock_layer' });
    tries.push({ type: 'hire' });
    for (var t = 0; t < tries.length; t++) {
      var c = can(state, tries[t]);
      if (c.ok) {
        applyCommand(state, tries[t]);
        events.push({ type: 'foreman_buy', action: tries[t].type });
        break;
      }
    }
  }

  // -------------------------------------------------------------- terminal ---
  function checkTerminal(state, events) {
    if (state.terminal) return;
    var g = state.ruleset.goals;
    var lim = state.ruleset.limits;
    if (g) {
      var done = false;
      if (g.type === 'earn') done = state.lifetimeEarned >= g.amount;
      else if (g.type === 'depth') done = nextLockedLayer(state) === -1 || unlockedCount(state) >= g.amount;
      else if (g.type === 'rate') done = totalExtractionRate(state) >= g.amount;
      if (done) {
        state.terminal = { reason: 'goal-complete', tick: state.tick, won: true };
        events.push({ type: 'terminal', reason: 'goal-complete' });
        return;
      }
    }
    if (lim) {
      if (lim.timeSec && state.tick >= lim.timeSec) {
        state.terminal = { reason: 'time-up', tick: state.tick, won: !g };
        events.push({ type: 'terminal', reason: 'time-up' });
        return;
      }
      if (lim.moves && state.stats.playerCommands >= lim.moves && !state.terminal) {
        state.terminal = { reason: 'moves-exhausted', tick: state.tick, won: !g };
        events.push({ type: 'terminal', reason: 'moves-exhausted' });
      }
    }
  }
  function unlockedCount(state) {
    var n = 0;
    for (var i = 0; i < state.layers.length; i++) if (state.layers[i].unlocked) n++;
    return n;
  }

  // --------------------------------------------------------------- scoring ---
  // Transparent component breakdown (spec §2). All integers.
  function score(state) {
    var earned = state.lifetimeEarned;                       // milli-credits
    var depthBonus = unlockedCount(state) * 250 * COIN_SCALE;
    var flareBonus = state.flareEarned;
    var par = state.ruleset.parSec || 0;
    var timeBonus = 0;
    if (state.terminal && state.terminal.won && state.ruleset.goals && par > 0 && state.tick < par) {
      timeBonus = Math.floor((par - state.tick) * 50 * (COIN_SCALE / 10)); // 5 credits/sec under par
    }
    var efficiency = 0;
    if (state.tick > 0 && state.stats.soldMilliOre > 0) {
      // share of extracted ore that actually sold (never below 0)
      var extracted = state.stats.soldMilliOre;
      for (var i = 0; i < state.layers.length; i++) extracted += state.layers[i].milliOre;
      efficiency = extracted > 0 ? Math.floor((state.stats.soldMilliOre * 1000) / extracted) : 0;
    }
    var total = earned + depthBonus + flareBonus + timeBonus;
    return {
      total: total,
      components: {
        earned: earned,
        flares: flareBonus,
        depthBonus: depthBonus,
        timeBonus: timeBonus,
        efficiencyPermille: efficiency
      }
    };
  }

  // Tie-break comparison (spec §2): primary completion, fewer invalid actions,
  // lower elapsed time, then stable session id. Returns <0 if a ranks higher.
  function compareRuns(a, b) {
    if (!!a.terminal !== !!b.terminal) return a.terminal ? -1 : 1;
    if (a.terminal && b.terminal && a.terminal.won !== b.terminal.won) return a.terminal.won ? -1 : 1;
    var sa = score(a).total, sb = score(b).total;
    if (sa !== sb) return sb - sa;
    if (a.stats.invalidActions !== b.stats.invalidActions) return a.stats.invalidActions - b.stats.invalidActions;
    if (a.tick !== b.tick) return a.tick - b.tick;
    return 0;
  }

  // -------------------------------------------------------- serialization ---
  function serialize(state) { return JSON.stringify(state); }
  function deserialize(json) {
    var s = JSON.parse(json);
    if (typeof s !== 'object' || s === null || typeof s.version !== 'number') throw new Error('bad-state');
    return migrate(s);
  }
  // Versioned migrations. v1 is current; kept as an explicit chain for tests.
  function migrate(s) {
    while (s.version < VERSION) {
      // future migrations go here, one step at a time
      s.version++;
    }
    return s;
  }

  function canonical(v) { // deterministic stringify with sorted keys
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    var keys = Object.keys(v).sort();
    var parts = [];
    for (var i = 0; i < keys.length; i++) parts.push(JSON.stringify(keys[i]) + ':' + canonical(v[keys[i]]));
    return '{' + parts.join(',') + '}';
  }
  function hashState(state) { return hashString(canonical(state)) >>> 0; }
  function clone(state) { return JSON.parse(JSON.stringify(state)); }

  // ------------------------------------------------------------- inspection ---
  // Concise board model for screen readers / debug views (spec §3).
  // tr: the UI's translator (js/i18n.js); plain US English with {vars} filled otherwise.
  function describeState(state, tr) {
    tr = tr || function (k, v) { return String(k).replace(/\{(\w+)\}/g, function (m, x) { return v && v[x] != null ? String(v[x]) : m; }); };
    var lines = [];
    lines.push(tr('Credits: {credits}, income about {income} per second.', { credits: formatCoins(state.coins), income: formatCoins(incomeRate(state)) }));
    lines.push(tr('Workers: {total} total, {idle} idle.', { total: state.workers.total, idle: state.workers.idle }));
    for (var i = 0; i < state.layers.length; i++) {
      var L = state.layers[i];
      if (!L.unlocked) { lines.push(tr('Layer {n}: sealed.', { n: i + 1 })); continue; }
      var blocked = isBlocked(state, i);
      var vars = { n: i + 1, workers: L.workers, level: L.shaftLevel, bin: Math.floor((L.milliOre * 100) / binCapMilli(state, i)) };
      lines.push(tr('Layer {n}: {workers} workers, shaft level {level}, bin {bin}% full', vars) +
        (blocked ? tr(' (blocked — upgrade transport)') : '') +
        (state.flare.active && state.flare.active.layer === i ? tr(', seam flare active') : '') + '.');
    }
    lines.push(tr('Lift: capacity level {cap}, speed level {speed}, moves {rate} milli-ore per second.', { cap: state.lift.capLevel, speed: state.lift.speedLevel, rate: Math.floor(liftRate(state)) }));
    if (state.terminal) lines.push(tr('Run ended: {reason}.', { reason: state.terminal.reason }));
    return lines.join('\n');
  }

  // Presentation helpers (formatting lives here so all UIs agree)
  function formatCoins(milli) {
    var c = Math.floor(milli / COIN_SCALE);
    if (c >= 1e6) return (c / 1e6).toFixed(2) + 'M';
    if (c >= 1e4) return (c / 1e3).toFixed(1) + 'k';
    return c.toLocaleString('en-US');
  }
  function formatOre(milli) { return (milli / ORE_SCALE).toFixed(1); }
  function formatRate(milliPerSec) { return (milliPerSec / ORE_SCALE).toFixed(1) + '/s'; }

  return {
    VERSION: VERSION,
    ORE_SCALE: ORE_SCALE,
    COIN_SCALE: COIN_SCALE,
    STEP_MS: STEP_MS,
    REASONS: REASONS,
    rngNext: rngNext,
    rngInt: rngInt,
    hashString: hashString,
    defaultRuleset: defaultRuleset,
    mergeRuleset: mergeRuleset,
    createState: createState,
    can: can,
    legalActions: legalActions,
    applyCommand: applyCommand,
    advance: advance,
    score: score,
    compareRuns: compareRuns,
    serialize: serialize,
    deserialize: deserialize,
    migrate: migrate,
    hashState: hashState,
    clone: clone,
    isBlocked: isBlocked,
    layerRate: layerRate,
    layerValuePerMilliOre: layerValuePerMilliOre,
    workerCap: workerCap,
    POCKET_COLUMNS: POCKET_COLUMNS,
    POCKET_COUNT: POCKET_COUNT,
    WASHER_CAPACITY: WASHER_CAPACITY,
    WASHER_RATE: WASHER_RATE,
    WASHER_PREMIUM_PERCENT: WASHER_PREMIUM_PERCENT,
    PIPE_REQUIRED_PRESSURE: PIPE_REQUIRED_PRESSURE,
    PIPE_BOOST_PRESSURE: PIPE_BOOST_PRESSURE,
    PIPE_STRAIN_LIMIT_MS: PIPE_STRAIN_LIMIT_MS,
    PIPE_STEADY_RATE: PIPE_STEADY_RATE,
    washerRate: washerRate,
    BELT_RATE: BELT_RATE,
    TAILINGS_SAFE: TAILINGS_SAFE,
    TAILINGS_MAX: TAILINGS_MAX,
    DUMP_MAX: DUMP_MAX,
    DUMP_DRAIN: DUMP_DRAIN,
    crewPace: crewPace,
    RAMP_COST: RAMP_COST,
    RAMP_BONUS_PERCENT: RAMP_BONUS_PERCENT,
    PIT_FILL_COST: PIT_FILL_COST,
    PIT_INTERVAL_MS: PIT_INTERVAL_MS,
    CONTRACT_WINDOW_MS: CONTRACT_WINDOW_MS,
    CONTRACT_OFFER_MS: CONTRACT_OFFER_MS,
    stampCost: stampCost,
    upgradeGain: upgradeGain,
    fixedStep: fixedStep,
    RESEARCH_PROJECTS: RESEARCH_PROJECTS,
    RESEARCH_SEATS: RESEARCH_SEATS,
    researchUnlocked: researchUnlocked,
    liftRate: liftRate,
    liftCapacity: liftCapacity,
    liftCycleMs: liftCycleMs,
    binCapMilli: binCapMilli,
    totalExtractionRate: totalExtractionRate,
    incomeRate: incomeRate,
    hireCost: hireCost,
    shaftCost: shaftCost,
    liftCapCost: liftCapCost,
    liftSpeedCost: liftSpeedCost,
    unlockCost: unlockCost,
    nextLockedLayer: nextLockedLayer,
    unlockedCount: unlockedCount,
    flareBonus: flareBonus,
    describeState: describeState,
    formatCoins: formatCoins,
    formatOre: formatOre,
    formatRate: formatRate
  };
});
