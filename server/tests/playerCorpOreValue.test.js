"use strict";

require("./helpers/testEnv")();

// C31 (1.0.2): corp miners and valuable ore. A site with rare ore (the owner's
// Asteroid Belt Remnants ores) is taken over a nearer ordinary site or belt,
// within the base's own radius and security floor. Ordinary ore does not move:
// a corp with no rare site in range mines what it mined before.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createIdleMining, rareOreScore, MAX_BELT_LOOKS } = require("../src/_secondary/playerCorporations/playerCorpIdleMining");
const { createOreAnomalySites } = require("../src/_secondary/playerCorporations/mining/oreAnomalySites");
const { systemsInArea } = require("../src/_secondary/playerCorporations/centers/workArea");
const { isUsableOreAnomaly } = require("../src/_secondary/oreAnomalyMining");
const { createSimulation } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

// C36 rows run the real yield service on real type data: the crystal rule reads
// the client type lists, so copy that small table into the throwaway store first.
const reference = require("./helpers/referenceData");
const linked = reference.linkReferenceData();
if (linked.available) {
  fs.cpSync(path.join(__dirname, "../../_local/gameStore/data/clientTypeLists"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "clientTypeLists"), { recursive: true });
}

const [VELD, PLAG, ARK, BIS, MERC] = [1230, 18, 22, 1223, 11396];
const MOON = 45494; // Cobaltite (R8)
const VALUE = { [VELD]: 220, [PLAG]: 200, [ARK]: 1918, [BIS]: 1308, [MERC]: 4342, [MOON]: 12 };
const GROUP = { [VELD]: 462, [PLAG]: 458, [ARK]: 450, [BIS]: 451, [MERC]: 468, [MOON]: 1920 };
// rareOreScore is absent on the pre-change tree, so the rows fail on their asserts there.
const scoreOf = () => rareOreScore && rareOreScore({ typeIDs: [ARK, BIS, MERC, MOON], groupOf: (id) => GROUP[id], valuePerM3: (id) => VALUE[id] });
const CORP = 98000001;
const MIN = 60 * 1000;

// A line of systems 1 - 2 - 3 - ... (home 1).
const neighbours = (id) => [id - 1, id + 1].filter((other) => other >= 1 && other <= 9);

const rock = (itemID, typeID, quantity) => ({
  itemID, miningYieldTypeID: typeID, miningUnitVolume: 1, miningRemainingQuantity: quantity,
});
function site(siteID, ...ores) {
  return {
    anchor: { itemID: siteID, signalTrackerAnomalySite: true, signalTrackerAnomalySiteFamily: "ore", itemName: `Site ${siteID}` },
    instanceID: siteID + 1_000_000,
    defendersPresent: false,
    rocks: ores.map(([typeID, quantity], index) => rock(siteID * 100 + index, typeID, quantity)),
  };
}

// sites: { systemID: [site] }; belts: { systemID: { beltID: typeID | [typeIDs] } };
// spent: { systemID: { rockID: row } } rows already persisted.
function world({ sites = {}, belts = {}, spent = {}, percent = 100, ranked = true, score = null, occupied = [], deepCore = true, log = null,
  ready = () => true, staleList = false, accept = 1, highSec = [], price = VALUE } = {}) {
  const rows = {};
  const calls = { lists: [], listed: [], seededBelts: [], surveyed: [], reads: 0 };
  const rowsOf = (systemID) => {
    if (!rows[systemID]) {
      rows[systemID] = { ...(spent[systemID] || {}) };
      for (const [beltID, types] of Object.entries(belts[systemID] || {})) {
        [types].flat().forEach((typeID, index) => {
          const entityID = Number(beltID) + index * 100_000;
          rows[systemID][entityID] = { entityID, beltID: Number(beltID), yieldKind: "ore", yieldTypeID: typeID, unitVolume: 1, remainingQuantity: 100_000 };
        });
      }
    }
    return rows[systemID];
  };
  const idle = createIdleMining({
    offGrid: {
      buildOffGridYieldSnapshots: () => [{}],
      compatible: (_snapshot, mineable) => deepCore || mineable.yieldTypeID !== MERC,
      listOffGridMineables: ({ systemID, beltID }) => {
        calls.listed.push(`${systemID}:${beltID}`);
        return Object.values(rowsOf(systemID)).filter((row) => row.beltID === beltID && row.remainingQuantity > 0);
      },
      runOffGridMiningCycles: ({ mineables }) => ({
        cyclesRun: 1,
        allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: mineables[0].yieldTypeID, unitVolume: 1 }],
      }),
    },
    miningState: {
      readPersistedSystemEntities: (systemID) => {
        calls.reads += 1;
        // staleList: what an anomaly list remembers while the rocks go on being mined.
        return staleList ? { ...rowsOf(systemID) } : rowsOf(systemID);
      },
      surveyBeltOre: (systemID, beltID) => {
        calls.surveyed.push(`${systemID}:${beltID}`);
        return { success: true, data: { saved: Object.values(rowsOf(systemID)).filter((row) => row.beltID === beltID), unsaved: [] } };
      },
      applyPersistedMiningBatch: ({ systemID, allocations }) => ({
        success: true,
        data: { results: allocations.map((entry) => {
          const row = rowsOf(systemID)[entry.entityID];
          const acceptedQuantity = Math.min(row.remainingQuantity, Math.floor(entry.requestedQuantity * accept));
          rowsOf(systemID)[entry.entityID] = { ...row, remainingQuantity: row.remainingQuantity - acceptedQuantity };
          return { entityID: entry.entityID, acceptedQuantity };
        }) },
      }),
      ensurePersistedAsteroidBaselines: (systemID, options) => {
        calls.seededBelts.push(...options.beltIDs.map(() => systemID));
        return { success: true, data: { seededCount: 0 } };
      },
    },
    belts: (systemID) => Object.keys(belts[systemID] || {}).map((itemID) => ({ itemID: Number(itemID) })),
    neighbours,
    getScene: (systemID) => (occupied.includes(systemID) ? { sessions: new Map([[1, {}]]) } : null),
    skillMap: () => new Map(),
    holdCapacityM3: () => 5000,
    isResourceAvailable: ready,
    oreAnomalies: createOreAnomalySites({
      listSites: (systemID) => {
        calls.lists.push(systemID);
        return sites[systemID] || [];
      },
      seedSite: (systemID, chosen) => {
        for (const item of chosen.rocks) {
          rowsOf(systemID)[item.itemID] = rowsOf(systemID)[item.itemID] || {
            entityID: item.itemID, beltID: chosen.anchor.itemID, yieldKind: "ore", yieldTypeID: item.miningYieldTypeID,
            unitVolume: 1, remainingQuantity: item.miningRemainingQuantity,
          };
        }
      },
      isHomeBackup: () => false,
      percent: () => percent,
    }),
    ...(ranked ? { scoreOf: score || scoreOf() } : {}),
    isHighSec: (systemID) => highSec.includes(systemID),
    oreValue: (typeID) => price[typeID],
    log,
  });
  return { idle, calls, rowsOf };
}

const request = (extra = {}) => ({
  corporationID: CORP, homeSystemID: 1, jumpRange: 2, shipTypeID: 17478, modules: [{ typeID: 482 }],
  windowMs: 60 * MIN, nowMs: 1_000_000, spread: 0, random: () => 0.5, ...extra,
});
const where = (planned) => (planned.success ? [planned.data.systemID, planned.data.beltID] : planned.errorMsg);
const HOME_VELD = { 1: [site(700, [VELD, 10_000])] };

test("R0 the high-sec Remnant site is not refused for its rats", () => {
  const real = require("./helpers/realDungeonBase");
  assert.equal(real.skipReason(), false, "needs the linked reference data");
  const belt = require("../src/_secondary/beltRemnantSite");
  const template = belt.patchTemplate(structuredClone(real.mergedPack("evejs-ore-anomalies-1.3.1.json").templates[belt.TEMPLATE_ID]));
  const service = require("../src/services/dungeon/dungeonUniverseSiteService");
  const defendersPresent = service.oreSiteDefendersPresent({ spawnState: {} }, template.populationHints);
  assert.equal(defendersPresent, false);
  assert.equal(isUsableOreAnomaly({ ...site(1, [ARK, 1]), defendersPresent }), true);
});

test("R1 a Veldspar anomaly at home, Arkonor two jumps out: the plan takes the Arkonor", () => {
  const { idle } = world({ sites: { ...HOME_VELD, 3: [site(900, [ARK, 2000])] } });
  const planned = idle.plan(request());
  assert.deepEqual(where(planned), [3, 900]);
  assert.equal(planned.data.siteKind, "anomaly");
});

test("R2 a belt window takes the rare anomaly over the home belt", () => {
  const { idle } = world({ sites: { 3: [site(900, [ARK, 2000])] }, belts: { 1: { 11: VELD } }, percent: 1 });
  assert.deepEqual(where(idle.plan(request())), [3, 900]);
});

test("R3 radius 1 never reaches the site two jumps out", () => {
  const { idle } = world({ sites: { ...HOME_VELD, 3: [site(900, [ARK, 2000])] } });
  assert.deepEqual(where(idle.plan(request({ jumpRange: 1 }))), [1, 700]);
});

test("R4 the security floor holds: a mining frigate leaves a 0.6 system's rare site, a barge takes it", () => {
  const security = { 1: 0.65, 2: 0.6, 3: 0.55 };
  const range = (home, radius) => [...Array(radius + 1).keys()].map((jumps) => ({ systemID: home + jumps, jumps }));
  const at = (floor) => {
    const allowed = new Set(systemsInArea({ solarSystemID: 1, radius: 2, floor }, range, (id) => security[id]).map((e) => e.systemID));
    const { idle } = world({ sites: { ...HOME_VELD, 2: [site(800, [ARK, 2000])] } });
    return where(idle.plan(request({ allowSystem: (id) => allowed.has(id) })));
  };
  assert.deepEqual(at(0.7), [1, 700], "a 0.7 floor closes the 0.6 system; 0.65 shows 0.7");
  assert.deepEqual(at(0.0), [2, 800]);
});

test("R5 a player in the rare system: the next best; percent 0: belts only; a richer belt wins", () => {
  const sites = { ...HOME_VELD, 2: [site(800, [BIS, 2000])], 3: [site(900, [ARK, 2000])] };
  assert.deepEqual(where(world({ sites, occupied: [3] }).idle.plan(request())), [2, 800]);
  const beltsOnly = world({ sites, belts: { 1: { 11: VELD } }, percent: 0 });
  assert.deepEqual(where(beltsOnly.idle.plan(request())), [1, 11]);
  assert.deepEqual(beltsOnly.calls.lists, [], "percent 0 reads no anomaly list");
  for (const percent of [100, 1]) {
    const { idle } = world({ sites: { 3: [site(900, [BIS, 2000])] }, belts: { 1: { 11: ARK } }, percent });
    assert.deepEqual(where(idle.plan(request())), [1, 11], `percent ${percent}`);
  }
  // The rare site is taken by a player: the rare belt is next, not the plain anomaly.
  const next = world({ sites: { ...HOME_VELD, 3: [site(900, [MERC, 2000])] }, belts: { 2: { 21: ARK } }, occupied: [3] });
  assert.deepEqual(where(next.idle.plan(request())), [2, 21]);
});

test("R6 a site is scored by what the crew can mine, and travel counts", () => {
  const sites = { 1: [site(700, [MERC, 5000], [VELD, 5000])], 2: [site(800, [ARK, 5000])] };
  assert.deepEqual(where(world({ sites }).idle.plan(request())), [1, 700], "with deep core");
  assert.deepEqual(where(world({ sites, deepCore: false }).idle.plan(request())), [2, 800], "without");
  // Mercoxit the crew cannot mine must not lift its site's rank.
  const mixed = { 1: [site(700, [MERC, 5000], [BIS, 5000])], 3: [site(900, [ARK, 5000])] };
  assert.deepEqual(where(world({ sites: mixed, deepCore: false }).idle.plan(request())), [3, 900]);
  // 12 minutes: 9 to mine at home, 1 two jumps out.
  const far = { 1: [site(700, [BIS, 5000])], 3: [site(900, [ARK, 5000])] };
  assert.deepEqual(where(world({ sites: far }).idle.plan(request({ windowMs: 12 * MIN }))), [1, 700]);
  assert.deepEqual(where(world({ sites: far }).idle.plan(request())), [3, 900], "a long window pays the trip");
});

test("R6 spent rare rocks do not rank a site", () => {
  const rare = site(900, [ARK, 2000], [VELD, 100]);
  const spent = { 3: { [rare.rocks[0].itemID]: { siteInstanceID: rare.instanceID, beltID: 900, yieldKind: "ore", yieldTypeID: ARK, remainingQuantity: 0 } } };
  const { idle } = world({ sites: { ...HOME_VELD, 3: [rare] }, spent });
  assert.deepEqual(where(idle.plan(request())), [1, 700]);
});

test("R7 one INFO line per new pick, naming corp, site, jumps, score and why the better one was passed", () => {
  const lines = [];
  const log = { info: (line) => lines.push(line), warn: () => {} };
  const { idle } = world({ sites: { ...HOME_VELD, 2: [site(800, [BIS, 2000])], 3: [site(900, [ARK, 2000])] }, occupied: [3], log });
  for (let window = 0; window < 3; window += 1) idle.plan(request({ nowMs: 1_000_000 + window * MIN, allowSystem: (id) => id !== 1 }));
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /rare ore taken: corp 98000001 hull 17478, system 2 site Site 800 \(800\) jumps 1 score \d+/);
  assert.match(lines[0], /rejected system 3 site Site 900 \(900\) jumps 2 score \d+: occupied; 1 system\(s\) in radius 2 closed/);
  const quiet = [];
  world({ sites: HOME_VELD, log: { info: (line) => quiet.push(line), warn: () => {} } }).idle.plan(request());
  assert.deepEqual(quiet, []);
});

test("R8 a hundred miners read each system in range once a minute", (t) => {
  const sites = Object.fromEntries([1, 2, 3, 4, 5, 6].map((id) => [id, [site(id * 100 + 50, [id === 6 ? ARK : VELD, 100_000])]]));
  const { idle, calls } = world({ sites, percent: 50 });
  const started = process.hrtime.bigint();
  for (let miner = 0; miner < 100; miner += 1) idle.plan(request({ jumpRange: 5, spread: miner }));
  t.diagnostic(`100 plans, radius 5: ${calls.lists.length} list calls, ${Number(process.hrtime.bigint() - started) / 1e6} ms`);
  assert.deepEqual([...calls.lists].sort(), [1, 2, 3, 4, 5, 6]);
});

test("a corp with no rare site in range picks what it picked before (fixed seeds)", () => {
  const sites = { 1: [site(700, [VELD, 9000]), site(701, [PLAG, 9000])], 2: [site(800, [PLAG, 9000])], 3: [site(900, [VELD, 90_000])] };
  const belts = { 1: { 11: PLAG, 12: VELD }, 2: { 21: VELD } };
  const picks = [];
  const { idle, calls } = world({ sites, belts, percent: 50 });
  for (let spread = 0; spread < 16; spread += 1) picks.push(where(idle.plan(request({ spread }))).join(":"));
  // Captured on LU 1.0.1, before the ranking.
  assert.equal(picks.join(" "), "1:11 1:701 1:11 1:12 1:11 1:12 1:700 1:701 1:11 1:701 1:11 1:12 1:11 1:701 1:11 1:701");
  assert.ok(calls.listed.length === 16, "one site or belt listed a window, no extra reads");
});

test("the corp's score is the rare site's ore groups, every grade, at their value", () => {
  assert.equal(linked.available, true);
  const { buildOreScore } = require("../src/_secondary/playerCorporations/wiring");
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const score = buildOreScore({ itemTypeRegistry: registry }, require("../src/space/npc/ambientTraffic/livingMiningValue"));
  const id = (name) => registry.resolveItemByName(name).match.typeID;
  for (const name of ["Arkonor", "Arkonor II-Grade", "Bistot", "Mercoxit", "Carnotite", "Loparite", "Zeolites", "Glistening Zeolites", "Cobaltite", "Otavite"]) {
    assert.ok(score(id(name)) > 0, name);
  }
  for (const name of ["Veldspar", "Plagioclase", "Kernite", "Hedbergite"]) assert.equal(score(id(name)), 0, name);
  const source = fs.readFileSync(path.join(__dirname, "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  assert.match(source, /createIdleMining\(\{[^]*?scoreOf: buildOreScore\(engine, miningValue\),/);
});

test("R9 the ore path tells idle mining whose miner it plans", async () => {
  const MINER = {
    characterID: 2129000200, corporationID: CORP, careerRole: "miner", state: "active", actorNumber: 9000200,
    homeStationID: 60000001, homeSystemID: 1, skills: {}, pilot: { characterName: "Mina" },
    hangar: [{ hullID: "m-1", typeID: 17478, name: "Retriever", source: "issued", itemID: 1, rungID: "miner_2" }],
    activeHullID: "m-1",
  };
  const rows = new Map();
  const asked = [];
  let nowMs = 1_000_000;
  const simulation = createSimulation({
    store: {
      getMember: () => MINER, getSimulation: (id) => rows.get(id) || null,
      saveSimulation: (row) => { rows.set(row.characterID, structuredClone(row)); return { success: true }; },
      getSimulationSettings: () => ({}), saveSimulationSettings: () => ({ success: true }),
    },
    members: { settleMember: () => {}, getMemberActor: () => ({ pilotSkills: [] }), reviewShip: async () => {}, recordLoss: () => ({ success: true }) },
    ladders: { getLadder: () => [{ rungID: "miner_2", step: 2, index: 1, hullTypeID: 17478, requirements: [], modules: [{ typeID: 482, quantity: 2 }] }], listCareers: () => ["miner"] },
    idleMining: {
      plan: (asking) => { asked.push(asking); return { success: false, errorMsg: "NO_ORE_IN_RANGE" }; },
      commit: () => ({ success: true, data: { ore: [] } }),
    },
    oreMarket: { price: async () => ({ success: true, data: { sales: [] } }), deliver: async () => ({ success: true }) },
    wallets: { post: () => ({ success: true }) },
    corpWallet: { adjust: async () => ({ success: true }) },
    treasury: { recordWindow: () => ({ success: true }), recordSkipped: () => {} },
    getCorporationRecord: () => ({ corporationID: CORP, taxRate: 0 }),
    DeadlineQueue,
    createRandom: () => () => 0.5,
    systemName: (id) => `System ${id}`,
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
  });
  simulation.track(MINER.characterID);
  nowMs += 31 * MIN;
  await simulation.kick();
  assert.equal(asked[0].corporationID, CORP);
});

// ---- C36: rare ore in ordinary belts, and every rock of a site -----------

test("C36 a moon-ore belt one jump out beats the plain home belt and a plain anomaly, share 0 too", () => {
  const belts = { 1: { 11: VELD }, 2: { 21: [VELD, MOON] } };
  for (const percent of [0, 1, 100]) {
    const planned = world({ sites: HOME_VELD, belts, percent }).idle.plan(request());
    assert.deepEqual(where(planned), [2, 21], `percent ${percent}`);
    assert.equal(planned.data.allocations[0].yieldTypeID, MOON, "the moon rock first, though plain ore is worth more");
  }
});

test("C36 a site with only Mercoxit left is no candidate without deep core", () => {
  const sites = { 1: [site(700, [MERC, 5000])] };
  const blind = world({ sites, belts: { 1: { 11: VELD } }, deepCore: false });
  assert.deepEqual(where(blind.idle.plan(request())), [1, 11]);
  assert.deepEqual(blind.calls.listed, [`1:11`], "the anomaly is not even looked at");
  assert.deepEqual(where(world({ sites, belts: { 1: { 11: VELD } } }).idle.plan(request())), [1, 700]);
});

test("C36 equal rocks and equal belts are spread over the corp's miners", () => {
  const sites = { 1: [site(700, [ARK, 100], [ARK, 100], [ARK, 100], [ARK, 100])] };
  const rocks = new Set();
  const inSite = world({ sites }).idle;
  for (let spread = 0; spread < 20; spread += 1) rocks.add(inSite.plan(request({ spread })).data.allocations[0].entityID);
  assert.equal(rocks.size, 4);
  const inBelts = world({ belts: { 1: { 11: ARK, 12: ARK, 13: VELD } } }).idle;
  const picks = new Set();
  for (let spread = 0; spread < 20; spread += 1) picks.add(where(inBelts.plan(request({ spread })))[1]);
  assert.deepEqual([...picks].sort(), [11, 12]);
});

test("C31 F1 a plan summarises a few belts, seeds none, and learns a wide radius over windows", (t) => {
  const belts = Object.fromEntries([1, 2, 3, 4, 5, 6].map((system) => [system,
    Object.fromEntries([...Array(10).keys()].map((n) => [system * 1000 + n, system === 6 && n === 0 ? ARK : VELD]))]));
  for (const radius of [1, 5]) {
    const { idle, calls } = world({ belts, percent: 0 });
    const first = idle.plan(request({ jumpRange: radius }));
    assert.equal(calls.surveyed.length, 3, "a few new belts a plan");
    assert.equal(first.data.systemID, 1, "a belt not summarised yet does not compete");
    let planned = null;
    for (let miner = 1; miner < 100; miner += 1) planned = idle.plan(request({ jumpRange: radius, spread: miner }));
    t.diagnostic(`100 plans, radius ${radius}, 10 belts a system: ${calls.surveyed.length} belts summarised`);
    assert.equal(calls.surveyed.length, (radius + 1) * 10, "each belt summarised once, shared by every miner");
    assert.deepEqual(calls.seededBelts, [], "ranking seeds no belt");
    assert.equal(planned.data.systemID, radius === 5 ? 6 : 1);
    idle.plan(request({ jumpRange: radius, nowMs: 1_000_000 + 61 * MIN }));
    assert.equal(calls.surveyed.length, (radius + 1) * 10 + 3, "made again after an hour, for renewed moon rocks");
  }
});

test("C31 F1 one miner still learns every belt in range: never-summarised belts first, then the oldest", () => {
  const belts = { 1: Object.fromEntries([...Array(8).keys()].map((n) => [11 + n, VELD])), 2: { 21: MOON } };
  const { idle, calls } = world({ belts, percent: 0 });
  // One plan an hour and a bit: every summary made before is due again each time.
  for (let window = 0; window < 3; window += 1) idle.plan(request({ nowMs: 1_000_000 + window * 61 * MIN }));
  assert.equal(new Set(calls.surveyed).size, 9);
  calls.surveyed.length = 0;
  idle.plan(request({ nowMs: 1_000_000 + 3 * 61 * MIN }));
  // 1:11, the belt the miner works, was read again in the second window: newer than 1:12 and 1:13.
  assert.deepEqual(calls.surveyed, ["1:12", "1:13", "1:11"], "then the oldest");
});

test("C31 the belt summaries stop at 8192: one more drops one, the oldest", () => {
  // 2731 systems of 3 belts: 8193 summaries, one more than are kept.
  const belts = {};
  for (let systemID = 1; systemID <= 2731; systemID += 1) {
    belts[systemID] = { [systemID * 10 + 1]: VELD, [systemID * 10 + 2]: VELD, [systemID * 10 + 3]: VELD };
  }
  const { idle, calls } = world({ belts, percent: 0 });
  const look = (homeSystemID) => idle.plan(request({ homeSystemID, jumpRange: 0 }));
  for (let systemID = 1; systemID <= 2731; systemID += 1) look(systemID);
  assert.equal(calls.surveyed.length, 8193);
  calls.surveyed.length = 0;
  look(2);
  assert.deepEqual(calls.surveyed, [], "a summary that is still kept is not made again");
  look(1);
  // 1:11 was listed by its miner, so 1:12 was the oldest when the last belt came in.
  assert.deepEqual(calls.surveyed, ["1:12"], "the oldest was dropped, and only it");
});

test("C31 four ranked belts emptied since do not leave the plan without a site", () => {
  const w = world({ belts: { 1: { 11: VELD }, 2: { 21: MOON, 22: MOON, 23: MOON, 24: MOON } }, percent: 0 });
  for (let window = 0; window < 2; window += 1) w.idle.plan(request());
  for (const id of [21, 22, 23, 24]) w.rowsOf(2)[id].remainingQuantity = 0;
  const plan = w.idle.plan(request({ nowMs: 1_000_000 + 10_000 }));
  assert.equal(plan.success, true, plan.errorMsg);
  assert.deepEqual(where(plan), [1, 11]);
});

test("C31 a rare belt past the half-time reach does not beat a nearer plain anomaly", () => {
  // 21 minutes: the reach is 1 jump. The belt in reach is emptied after it was learned.
  const w = world({ belts: { 1: { 11: VELD }, 2: { 21: MOON }, 4: { 41: MOON } }, sites: { 2: [site(900, [VELD, 100_000])] } });
  w.rowsOf(1)[11].remainingQuantity = 0;
  const window = (nowMs) => request({ jumpRange: 3, windowMs: 21 * MIN, nowMs });
  assert.deepEqual(where(w.idle.plan(window(1_000_000))), [2, 21]);
  w.rowsOf(2)[21].remainingQuantity = 0;
  assert.deepEqual(where(w.idle.plan(window(1_000_000 + 10_000))), [2, 900]);
});

test("C31 F1 mining a belt refreshes its summary", () => {
  const w = world({ belts: { 1: { 11: VELD }, 2: { 21: [VELD, MOON] } }, percent: 0 });
  const first = w.idle.plan(request());
  assert.deepEqual(where(first), [2, 21]);
  w.rowsOf(2)[first.data.allocations[0].entityID].remainingQuantity = 5;
  w.idle.commit({ ...first.data, key: "w1" }, 1_000_000);
  w.calls.listed.length = 0;
  assert.deepEqual(where(w.idle.plan(request({ nowMs: 1_000_000 + 10_000 }))), [1, 11]);
  assert.deepEqual(w.calls.listed, ["1:11"], "the mined-out moon belt no longer ranks");
});

test("C31 F2 an op's miners keep the belt's rock order: no shared rare rock first", () => {
  const { idle } = world({ belts: { 1: { 11: [VELD, MOON] } } });
  const planned = idle.plan(request({ jumpRange: 0, preferBeltID: 11, onSite: true, windowMs: 10 * MIN }));
  assert.equal(planned.data.allocations[0].yieldTypeID, VELD);
});

test("C31 F3 a rare site with under half the nearest site's mining time is never looked at", () => {
  // Trip: 3 minutes, plus 4 a jump. 19 minutes: 16 to mine at home, 8 two jumps out.
  const belts = { 1: { 11: VELD }, 3: { 31: MOON } };
  const at = (minutes) => {
    const w = world({ belts, percent: 0 });
    return [where(w.idle.plan(request({ windowMs: minutes * MIN }))), w.calls.surveyed.includes("3:31")];
  };
  assert.deepEqual(at(19), [[3, 31], true], "exactly half counts");
  assert.deepEqual(at(18), [[1, 11], false]);
  assert.deepEqual(at(12), [[1, 11], false], "one minute to mine");
  // Home closed (floor or danger): the nearest legal belt is a jump out, so two jumps count again.
  const closed = world({ belts: { 1: { 11: VELD }, 2: { 21: VELD }, 3: { 31: MOON } }, percent: 0 });
  assert.deepEqual(where(closed.idle.plan(request({ windowMs: 18 * MIN, allowSystem: (id) => id !== 1 }))), [3, 31]);
});

test("C31 F3 a rare anomaly too far for the window is not taken over the home belt", () => {
  const sites = { 3: [site(900, [ARK, 5000])] };
  const w = () => world({ sites, belts: { 1: { 11: VELD } }, percent: 1 }).idle;
  assert.deepEqual(where(w().plan(request({ windowMs: 12 * MIN }))), [1, 11]);
  assert.deepEqual(where(w().plan(request({ windowMs: 19 * MIN }))), [3, 900]);
  // An anomaly window (share 100) still tries nearest first: a too-far rare site does not jump the queue.
  const drawn = world({ sites: { ...HOME_VELD, ...sites }, percent: 100 }).idle;
  assert.deepEqual(where(drawn.plan(request({ windowMs: 12 * MIN }))), [1, 700]);
});

test("C31 F4 no rare ore left in the rocks just read: the usual home choice, for this miner and the next", () => {
  const belts = { 1: { 11: VELD }, 2: { 21: [VELD, MOON], 22: [VELD, MOON] }, 3: { 31: [VELD, MOON], 32: [VELD, MOON] } };
  const w = world({ belts, percent: 0 });
  for (let spread = 0; spread < 3; spread += 1) w.idle.plan(request({ spread }));
  for (const system of [2, 3]) {
    for (const row of Object.values(w.rowsOf(system))) if (row.yieldTypeID === MOON) row.remainingQuantity = 0;
  }
  w.calls.listed.length = 0;
  assert.deepEqual(where(w.idle.plan(request())), [1, 11]);
  assert.equal(w.calls.listed.length, 2, "one stale belt looked at, then home");
  const stale = w.calls.listed[0];
  w.calls.listed.length = 0;
  w.idle.plan(request());
  assert.notEqual(w.calls.listed[0], stale, "the belt just read is summarised from that read");
});

test("C31 F5 an anomaly whose rare rocks went since the list was read is not taken", () => {
  const rare = site(900, [ARK, 2000], [VELD, 5000]);
  const w = world({ sites: { 3: [rare] }, belts: { 1: { 11: VELD } }, percent: 1, staleList: true });
  assert.deepEqual(where(w.idle.plan(request())), [3, 900]);
  w.rowsOf(3)[rare.rocks[0].itemID].remainingQuantity = 0;
  assert.deepEqual(where(w.idle.plan(request({ nowMs: 1_000_000 + 10_000 }))), [1, 11]);
});

test("C31 F5 a moon rock that is not ready does not rank its belt", () => {
  const w = world({ belts: { 1: { 11: VELD }, 2: { 21: [VELD, MOON] } }, percent: 0, ready: (_systemID, row) => row.yieldTypeID !== MOON });
  assert.deepEqual(where(w.idle.plan(request())), [1, 11]);
  assert.deepEqual(w.calls.listed, ["1:11"]);
});

test("C31 F5 a member watched mining on grid is not sent to another site", () => {
  const w = world({ sites: { 3: [site(900, [ARK, 5000])] }, belts: { 1: { 11: VELD }, 2: { 21: [VELD, MOON] } }, percent: 1 });
  const planned = w.idle.plan(request({ onGridMs: 5 * MIN, preferBeltID: 11 }));
  assert.deepEqual(where(planned), [1, 11]);
});

test("C31 F5 the hold gets only the ore the rock table accepted", () => {
  const w = world({ belts: { 1: { 11: VELD } }, accept: 0.4 });
  const planned = w.idle.plan(request());
  assert.equal(planned.data.allocations[0].requestedQuantity, 5);
  assert.deepEqual(w.idle.commit({ ...planned.data, key: "w1" }, 1_000_000).data.ore, [{ typeID: VELD, quantity: 2 }]);
});

// A remnant site from the real template's ore mix and type data, mined by real fits.
function remnant() {
  const belt = require("../src/_secondary/beltRemnantSite");
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const idOf = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName;
  const rocks = belt.MIX.flatMap((row) => Array.from({ length: row.count }, () => row)).map((row, index) => ({
    itemID: 90_000 + index, miningYieldTypeID: row.typeID,
    miningUnitVolume: registry.resolveItemByTypeID(row.typeID).volume, miningRemainingQuantity: row.quantity,
  }));
  const chosen = { ...site(900), rocks };
  const rows = {};
  const left = () => rocks.map((item) => (rows[item.itemID] ? rows[item.itemID].remainingQuantity : item.miningRemainingQuantity));
  const miningState = {
    readPersistedSystemEntities: () => rows,
    applyPersistedMiningBatch: ({ allocations }) => ({
      success: true,
      data: { results: allocations.map((entry) => {
        const row = rows[entry.entityID];
        const acceptedQuantity = Math.min(row.remainingQuantity, entry.requestedQuantity);
        row.remainingQuantity -= acceptedQuantity;
        return { entityID: entry.entityID, acceptedQuantity };
      }) },
    }),
  };
  const offGrid = require("../src/services/mining/miningOffGridCycle").createMiningOffGridCycleService({
    buildMiningModuleSnapshot: require("../src/services/mining/miningDogma").buildMiningModuleSnapshot,
    resolveItemByTypeID: (typeID) => registry.resolveItemByTypeID(typeID),
    readPersistedSystemEntities: () => rows,
    oreGate: (moduleTypeID, oreTypeID) => require("../src/_secondary/deepCoreOreGate").getDeepCoreOreGate().mayMine(moduleTypeID, oreTypeID),
    crystalForOre: require("../src/_secondary/miningCrystalForOre").getMiningCrystalForOre(),
  });
  const fitted = require("../src/space/npc/governance/fittedShipProfile");
  const { buildOreScore } = require("../src/_secondary/playerCorporations/wiring");
  const idle = createIdleMining({
    offGrid,
    miningState,
    belts: () => [],
    neighbours: () => [],
    skillMap: (skills) => fitted.buildSkillMap(skills),
    holdCapacityM3: () => 8000,
    scoreOf: buildOreScore({ itemTypeRegistry: registry }, require("../src/space/npc/ambientTraffic/livingMiningValue")),
    oreAnomalies: createOreAnomalySites({
      listSites: () => (left().some((quantity) => quantity > 0) ? [chosen] : []),
      seedSite: () => {
        for (const item of rocks) {
          rows[item.itemID] = rows[item.itemID] || { entityID: item.itemID, beltID: 900, yieldKind: "ore",
            yieldTypeID: item.miningYieldTypeID, unitVolume: item.miningUnitVolume, remainingQuantity: item.miningRemainingQuantity };
        }
      },
      isHomeBackup: () => false,
      percent: () => 100,
    }),
  });
  // Mine window after window until the plan finds nothing.
  const mineOut = (hull, module) => {
    const mined = new Set();
    for (let window = 0; window < 400; window += 1) {
      const nowMs = 1_000_000 + window * 61 * MIN;
      const planned = idle.plan(request({ shipTypeID: idOf(hull), modules: [{ typeID: idOf(module), quantity: 2 }], jumpRange: 0, nowMs }));
      if (!planned.success) return { mined, windows: window, errorMsg: planned.errorMsg };
      const commit = idle.commit({ ...planned.data, key: `w${window}` }, nowMs);
      for (const ore of commit.data.ore) mined.add(ore.typeID);
    }
    return { mined, windows: 400 };
  };
  return { mineOut, left, rocks };
}

for (const [hull, module] of [["Venture", "Miner I"], ["Retriever", "Strip Miner I"], ["Hulk", "Strip Miner I"]]) {
  test(`C36 a ${hull} with ${module} mines every remnant rock but Mercoxit, then drops the site`, () => {
    assert.equal(linked.available, true);
    const { mineOut, left, rocks } = remnant();
    const result = mineOut(hull, module);
    assert.ok(result.windows > 0 && result.windows < 400, `windows ${result.windows}`);
    assert.equal(result.errorMsg, "NO_ORE_IN_RANGE");
    const belt = require("../src/_secondary/beltRemnantSite");
    assert.deepEqual([...result.mined].sort(), belt.MIX.map((row) => row.typeID).filter((id) => id !== MERC).sort(), "moon ore included");
    left().forEach((quantity, index) => {
      assert.equal(quantity, rocks[index].miningYieldTypeID === MERC ? rocks[index].miningRemainingQuantity : 0, `rock ${index}`);
    });
  });
}

test("C36 on the real price table a richer grade never scores below its base ore, plain ore stays 0", () => {
  assert.equal(linked.available, true);
  const { buildOreScore } = require("../src/_secondary/playerCorporations/wiring");
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const value = require("../src/space/npc/ambientTraffic/livingMiningValue");
  const policy = require("../src/services/mining/lowsecResourcePolicy");
  const moon = require("../src/_secondary/moonBeltPolicy");
  const real = buildOreScore({ itemTypeRegistry: registry }, value);
  const families = [
    ...["Arkonor", "Bistot", "Mercoxit"].map((name) => policy.FAMILIES[name].typeIDs.slice(0, policy.BELT_VARIANT_COUNT)),
    ...moon.BASE_TYPE_IDS.map((base) => moon.ORES.filter((row) => row.family === moon.ore(base).family).map((row) => row.typeID)),
  ];
  assert.equal(families.length, 23);
  for (const [base, ...grades] of families) {
    assert.ok(value.valuePerM3(base) > 0 && real(base) >= value.valuePerM3(base), `base ${base}`);
    for (const grade of grades) assert.ok(real(grade) >= real(base), `grade ${grade} of ${base}`);
  }
  for (const name of ["Veldspar", "Scordite", "Kernite", "Crokite"]) {
    for (const typeID of policy.FAMILIES[name].typeIDs) assert.equal(real(typeID), 0, `${name} ${typeID}`);
  }
  // The planner with that score: a Shining Monazite belt is as good as a plain one, and is mined before the plain rocks.
  const id = (name) => require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName(name);
  const [plain, shining, carnotite] = ["Monazite", "Shining Monazite", "Carnotite"].map(id);
  assert.ok(real(shining) >= real(plain) && real(plain) > real(carnotite));
  const belts = { 1: { 11: [VELD, carnotite] }, 2: { 21: [VELD, shining] } };
  const planned = world({ belts, score: real }).idle.plan(request());
  assert.deepEqual(where(planned), [2, 21]);
  assert.equal(planned.data.allocations[0].yieldTypeID, shining);
});

// Owner 22 Dec: in high-sec rare ore goes first only when it is worth at least
// the plain ore the miner would mine otherwise. Cobaltite (12) is cheap
// against Veldspar (220), Arkonor (1918) is not.
const first = (planned) => planned.data.allocations[0].yieldTypeID;
const NEAR_MOON = { 1: { 11: VELD }, 2: { 21: MOON } };
const scoreAt = (moonValue) => rareOreScore({ typeIDs: [ARK, BIS, MERC, MOON], groupOf: (id) => GROUP[id],
  valuePerM3: (id) => (id === MOON ? moonValue : VALUE[id]) });

test("C31 high-sec: cheap moon ore pulls nobody and gets no first place in the rock order", () => {
  for (const percent of [0, 100]) {
    const { idle } = world({ belts: NEAR_MOON, highSec: [1, 2], percent });
    assert.deepEqual(where(idle.plan(request())), [1, 11], `percent ${percent}`);
  }
  const shared = world({ belts: { 1: { 11: [VELD, MOON] } }, highSec: [1] });
  assert.equal(first(shared.idle.plan(request())), VELD);
  // A cheap moon anomaly in a belt window, before any belt was looked at.
  const field = world({ sites: { 2: [site(800, [MOON, 2000])] }, belts: { 1: { 11: VELD } }, highSec: [1, 2], percent: 1 });
  assert.deepEqual(where(field.idle.plan(request())), [1, 11]);
  // Less plain ore than a hold is worth what it is a m3, not less.
  const little = world({ belts: NEAR_MOON, highSec: [1, 2], score: scoreAt(100) });
  little.rowsOf(1)[11].remainingQuantity = 1000;
  assert.deepEqual(where(little.idle.plan(request())), [1, 11]);
});

test("C31 high-sec: rare ore worth at least the plain ore still pulls and goes first", () => {
  const richer = world({ belts: { 1: { 11: VELD }, 2: { 21: ARK } }, highSec: [1, 2] });
  assert.deepEqual(where(richer.idle.plan(request())), [2, 21]);
  assert.deepEqual(richer.calls.listed, ["2:21"], "the home belt is only summarised, never listed for the price");
  const shared = world({ belts: { 1: { 11: [VELD, ARK] } }, highSec: [1] });
  assert.equal(first(shared.idle.plan(request())), ARK);
  const equal = world({ belts: NEAR_MOON, highSec: [1, 2], score: scoreAt(VALUE[VELD]) });
  assert.deepEqual(where(equal.idle.plan(request())), [2, 21], "exactly as much counts");
});

test("C31 low-sec and null-sec: cheap moon ore still goes first, as before", () => {
  const near = world({ belts: NEAR_MOON });
  assert.deepEqual(where(near.idle.plan(request())), [2, 21]);
  const shared = world({ belts: { 1: { 11: [VELD, MOON] } } });
  assert.equal(first(shared.idle.plan(request())), MOON);
});

test("C31 a base with high-sec and low-sec systems: the site's security decides, not the home's", () => {
  const belts = { 1: { 11: VELD }, 2: { 21: MOON }, 3: { 31: MOON } };
  assert.deepEqual(where(world({ belts, highSec: [1, 2] }).idle.plan(request())), [3, 31], "the low-sec one");
  assert.deepEqual(where(world({ belts: NEAR_MOON, highSec: [2] }).idle.plan(request())), [1, 11]);
});

test("C31 high-sec: a corp mining op keeps its rock order", () => {
  for (const highSec of [[1], []]) {
    const { idle } = world({ belts: { 1: { 11: [VELD, ARK, MOON] } }, highSec });
    assert.equal(first(idle.plan(request({ onSite: true, preferBeltID: 11, jumpRange: 0 }))), VELD);
  }
});

test("C31 high-sec: cheap rare ore is still mined when it is what the miner has", () => {
  assert.deepEqual(where(world({ belts: { 1: { 11: MOON } }, highSec: [1] }).idle.plan(request())), [1, 11]);
  // A player arrives in the home system: the moon belt next door is still a site.
  const occupied = [];
  const { idle } = world({ belts: NEAR_MOON, highSec: [1, 2], occupied });
  assert.deepEqual(where(idle.plan(request())), [1, 11]);
  occupied.push(1);
  assert.deepEqual(where(idle.plan(request())), [2, 21]);
});

test("C31 high-sec: the plain ore is that of this window's own pick, anomaly or belt", () => {
  const price = { ...VALUE, [PLAG]: 10 };
  const setup = (percent) => world({ sites: { 1: [site(700, [PLAG, 10_000])] }, belts: NEAR_MOON, highSec: [1, 2], price, percent,
    score: scoreAt(100) });
  assert.deepEqual(where(setup(100).idle.plan(request())), [2, 21], "an anomaly window: 100 beats 10");
  assert.deepEqual(where(setup(1).idle.plan(request())), [1, 11], "a belt window: 100 is under 220");
});

test("C31 high-sec: finding the plain ore looks at a few belts at most", () => {
  const moonOnly = Object.fromEntries([...Array(20).keys()].map((index) => [100 + index, MOON]));
  const { idle, calls } = world({ belts: { 1: moonOnly }, highSec: [1] });
  assert.equal(idle.plan(request()).success, true);
  assert.equal(calls.surveyed.length, 3 + MAX_BELT_LOOKS);
});
