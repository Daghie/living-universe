"use strict";

// The corp plan held the game thread 10-32 s after each server start: the PI
// rates are worked out again, and every read of the planet table copied it
// all. Large fixture over the real eve.js planet store
// (helpers/playerCorp/piBootFixture).

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const fx = require("./helpers/playerCorp/piBootFixture");
const { createPiRates } = require("../src/_secondary/playerCorporations/pi/piRates");

const skip = fx.available ? false : "reference data missing (_local/gameStore/data)";
let seeded = null;
const seedOnce = () => {
  if (!seeded) seeded = fx.seed();
  return seeded;
};

// A fixed clock. Not t.mock: it keeps every call, and the planet maths asks
// the time millions of times (the test process ran out of memory).
function pinClock(t) {
  const real = Date.now;
  Date.now = () => fx.NOW;
  t.after(() => { Date.now = real; });
}

// The PI goods by tier: the planets' resources (P0) and what schematics make.
function piGoods() {
  const goods = new Set();
  for (const meta of fx.PLANETS) for (const id of fx.planetStaticData.getPlanetResourceTypeIDs(meta.typeID)) goods.add(Number(id));
  for (const schematic of fx.planetStaticData.getAllSchematics()) for (const output of schematic.outputs || []) goods.add(Number(output.typeID));
  return [...goods].sort((a, b) => a - b);
}

test("R1: one cold P1 rate reads the planet table at most twice", { skip }, (t) => {
  const { bytes } = seedOnce();
  const eveJs = fx.createEveJs();
  const rates = createPiRates({ eveJs });
  const planet = fx.PLANETS[0];
  const product = eveJs.tierOneGoods().find((typeID) => createPiRates({ eveJs: fx.createEveJs() })
    .rateFor({ planetID: planet.planetID, product: typeID, ccLevel: 5 }).reason === null);
  const counter = fx.countTableReads();
  let rate;
  try {
    rate = rates.rateFor({ planetID: planet.planetID, product, ccLevel: 5 });
  } finally {
    counter.restore();
  }
  t.diagnostic(`table ${bytes} bytes, ${counter.reads} whole-table reads for one cold rate`);
  assert.equal(rate.reason, null);
  assert.ok(rate.perHour > 0);
  assert.ok(counter.reads >= 1 && counter.reads <= 2, `${counter.reads} reads`);
});

test("R2: the same rates byte for byte with one read as with a read per question", { skip }, (t) => {
  seedOnce();
  pinClock(t);
  const ticks = (ms) => (BigInt(ms) * 10000n + 116444736000000000n).toString();
  // Today's path: the same eve.js adapter without the held record.
  const perQuestion = () => createPiRates({ eveJs: { ...fx.createEveJs(), withPlanetRead: undefined } });
  const planet = fx.PLANETS[0];
  const resource = fx.planetStaticData.getPlanetResourceTypeIDs(planet.typeID)[0];
  const request = { planetID: planet.planetID, product: Number(resource), ccLevel: 5 };
  const before = perQuestion().rateFor(request);
  assert.equal(before.reason, null);

  // One planet with a depletion event, as a player's own extractors leave it.
  const path = `/resourcesByPlanetID/${planet.planetID}`;
  const record = JSON.parse(JSON.stringify(fx.gameStore.read("planetRuntimeState", path).data));
  const layer = record.layersByTypeID[String(resource)];
  layer.depletionEvents = [{
    installTime: ticks(fx.NOW - 3600_000), expiryTime: ticks(fx.NOW + 2 * 86400_000), headRadius: 0.03, depletionRadius: 1.5, strength: 1,
    heads: layer.hotspots.map((spot, index) => [index, spot.latitude, spot.longitude]),
  }];
  assert.equal(fx.gameStore.write("planetRuntimeState", path, record, { force: true }).success, true);
  const depleted = perQuestion().rateFor(request);
  assert.notEqual(depleted.perHour, before.perHour, "the depletion event changes the rate");

  const held = createPiRates({ eveJs: fx.createEveJs() });
  const old = perQuestion();
  const goods = piGoods();
  let compared = 0;
  let producing = 0;
  for (const meta of fx.PLANETS) {
    for (const product of goods) {
      for (let ccLevel = 0; ccLevel <= 5; ccLevel += 1) {
        const want = JSON.stringify(old.rateFor({ planetID: meta.planetID, product, ccLevel }));
        const got = JSON.stringify(held.rateFor({ planetID: meta.planetID, product, ccLevel }));
        assert.equal(got, want, `planet ${meta.planetID} product ${product} CC ${ccLevel}`);
        compared += 1;
        if (JSON.parse(want).reason === null) producing += 1;
      }
    }
  }
  t.diagnostic(`${compared} rates compared (${goods.length} goods), ${producing} produce`);
  assert.equal(compared, fx.PLANETS.length * goods.length * 6);
  assert.ok(producing > 1000, `${producing} producing rates`);
});

// ---- F2: the rates in slices before the plan ----

const fs = require("node:fs");
const nodePath = require("node:path");
const { createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { createPacer } = require("../src/_secondary/playerCorporations/pace");

const PLAN_DEPS = () => ({
  listGoals: () => [],
  corpStock: { read: () => ({ items: {}, blueprints: [], stationID: 1, note: null }) },
  staticData: { getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null, getBlueprintForProduct: () => null },
  getCorporationRecord: (id) => ({ corporationID: id, corporationName: "Boot", ceoID: 1, stationID: 1 }),
  listCorporationIDs: () => [fx.CORP],
  now: () => fx.NOW,
  refreshMs: 60_000,
});

const copyRepo = (repo) => {
  const copy = require("./helpers/playerCorp/piFakes").memoryRepo();
  Object.assign(copy.root, JSON.parse(JSON.stringify(repo.root)));
  return copy;
};

// A planner over a cold PI side, warmed before its plan or not.
function bootPlanner({ warm = true, pace, onFinish = null, seededRepo = null, planning = null } = {}) {
  const { repo, members } = seedOnce();
  const rows = seededRepo || copyRepo(repo);
  const pi = fx.coldPi(rows);
  const planner = createPlanning({
    ...PLAN_DEPS(),
    readMembers: () => members,
    ...(pace ? { pace } : {}),
    pi: { begin: (...args) => {
      const ctx = pi.planning.begin(...args);
      if (!onFinish) return ctx;
      return { ...ctx, finish: (input) => onFinish(() => ctx.finish(input), pi) };
    } },
    ...(warm ? { beforeRefresh: (corpID) => pi.planning.warm(corpID, () => members, pace || createPacer()) } : {}),
    ...(planning || {}),
  });
  return { planner, pi, rows, members };
}

// Counts the turns of the event loop and notes the one each cold rate ran in.
function watchTurns(pi) {
  let turn = 0;
  let stopped = false;
  const tick = () => { turn += 1; if (!stopped) setImmediate(tick); };
  setImmediate(tick);
  const turns = [];
  pi.rateCalls.onCold = () => turns.push(turn);
  return { turns, stop: () => { stopped = true; } };
}

const mostPerTurn = (turns) => Math.max(0, ...turns.map((turn) => turns.filter((other) => other === turn).length));

test("R3: large corp, the cold rates run one per turn before the plan and none inside finish", { skip }, async (t) => {
  // The real pacer with no budget: every pace() after the first gives the thread back.
  let finishCold = null;
  const { planner, pi } = bootPlanner({
    pace: createPacer({ budgetMs: 0 }),
    onFinish: (run, side) => {
      const before = side.rateCalls.cold;
      const out = run();
      finishCold = side.rateCalls.cold - before;
      return out;
    },
  });
  const watch = watchTurns(pi);
  let plans;
  try {
    plans = await planner.refreshAsync(fx.CORP);
  } finally {
    watch.stop();
  }
  t.diagnostic(`${watch.turns.length} cold rates, most in one turn ${mostPerTurn(watch.turns)}, ${finishCold} inside finish`);
  assert.equal(plans.pi.planets.length, fx.COLONIES);
  assert.ok(watch.turns.length >= 40, `${watch.turns.length} cold rates`);
  assert.equal(finishCold, 0);
  assert.equal(mostPerTurn(watch.turns), 1);

  // The times, with the server's own 50 ms budget (printed, not asserted).
  for (const warm of [false, true]) {
    let longest = 0;
    let at = performance.now();
    let done = false;
    const beat = () => { const now = performance.now(); longest = Math.max(longest, now - at); at = now; if (!done) setImmediate(beat); };
    setImmediate(beat);
    const side = bootPlanner({ warm });
    await side.planner.refreshAsync(fx.CORP);
    done = true;
    t.diagnostic(`${warm ? "warmed" : "not warmed"}: longest turn ${longest.toFixed(0)} ms`);
  }

  // The server's planner is built with that warm step.
  const wiring = fs.readFileSync(nodePath.join(__dirname, "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  const start = wiring.indexOf("beforeRefresh: async (corporationID)");
  assert.ok(start > 0, "beforeRefresh is set");
  assert.ok(wiring.slice(start, start + 300).includes("pi.planning.warm(corporationID, () => readMembers(corporationID), pace)"));
});

test("R4: the same plan, board, colonies and picks with and without the warm step, which writes nothing", { skip }, async (t) => {
  pinClock(t);
  const results = [];
  for (const warm of [false, true]) {
    const { planner, rows } = bootPlanner({ warm });
    const plans = await planner.refreshAsync(fx.CORP);
    results.push({ plans: JSON.stringify(plans), board: JSON.stringify(planner.getBoard(fx.CORP)), rows: JSON.stringify(rows.root) });
  }
  const [plain, warmed] = results;
  assert.equal(warmed.plans, plain.plans);
  assert.equal(warmed.board, plain.board);
  assert.equal(warmed.rows, plain.rows);
  assert.ok(plain.rows.includes("piPicks"), "the pick saved its dates");

  // The warm step alone, with a changed setup waiting and no saved picks.
  const { repo, members } = seedOnce();
  const rows = copyRepo(repo);
  const before = JSON.stringify(rows.root);
  const writes = [];
  for (const method of ["write", "remove"]) {
    const original = rows[method].bind(rows);
    rows[method] = (...args) => { writes.push([method, args[1]]); return original(...args); };
  }
  const pi = fx.coldPi(rows);
  await pi.planning.warm(fx.CORP, members, createPacer());
  assert.ok(pi.rateCalls.cold >= 40);
  assert.deepEqual(writes, []);
  assert.equal(JSON.stringify(rows.root), before);
});

test("R5: during the warm step the old plan stays up, a direct refresh works and stop + start runs no second pass", { skip }, async () => {
  let release = null;
  let warms = 0;
  let gate = null;
  const timers = [];
  const { planner } = bootPlanner({
    warm: false,
    planning: {
      beforeRefresh: () => { warms += 1; return gate || Promise.resolve(); },
      setTimer: (fn) => { timers.push(fn); return timers.length; },
      clearTimer: () => {},
    },
  });
  await planner.refreshAsync(fx.CORP);
  const old = planner.describe(fx.CORP);
  gate = new Promise((resolve) => { release = resolve; });
  warms = 0;
  planner.start();
  assert.equal(timers.length, 1);
  timers[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warms, 1);
  assert.equal(planner.describe(fx.CORP), old, "the old plan is shown");
  assert.equal(planner.refresh(fx.CORP).pi.planets.length, fx.COLONIES);
  planner.stop();
  planner.start();
  assert.equal(timers.length, 1, "no second pass is armed while one runs");
  assert.equal(warms, 1);
  release();
  await planner.refreshAsync(fx.CORP);
  planner.stop();
});

test("R6: a warm step that throws leaves a warning and the plan is still built", { skip }, async () => {
  const { repo, members } = seedOnce();
  const rows = copyRepo(repo);
  const warnings = [];
  const eveJs = fx.createEveJs();
  const rates = require("../src/_secondary/playerCorporations/pi/piRates").createPiRates({ eveJs });
  let broken = true;
  const failing = { rateFor: (request) => { if (broken) throw new Error("boom"); return rates.rateFor(request); } };
  const colonies = require("../src/_secondary/playerCorporations/pi/colonies").createPiColonies({ repo: rows, table: fx.TABLE, eveJs, rates: failing, now: () => fx.NOW });
  const pi = require("../src/_secondary/playerCorporations/pi/piPlanning").createPiPlanning({
    eveJs, rates: failing, colonies, repo: rows, table: fx.TABLE, now: () => fx.NOW, log: { warn: (line) => warnings.push(line) },
  });
  const planner = createPlanning({
    ...PLAN_DEPS(),
    readMembers: () => members,
    pi,
    beforeRefresh: async (corpID) => {
      await pi.warm(corpID, members, createPacer());
      broken = false;
    },
  });
  const plans = await planner.refreshAsync(fx.CORP);
  assert.equal(warnings.filter((line) => line.includes("rates not warmed") && line.includes("boom")).length, 1, warnings.join("\n"));
  assert.ok(plans.pi.targets !== undefined && plans.notice === null, plans.notice);
});
