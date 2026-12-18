"use strict";

require("./helpers/testEnv")();

// Item 18 / 19 round 2 (Opus FINAL 44d3da1f findings):
// B  a system with >= 8 belts still offers its ore anomaly; staging and the CEO's system are never capped
// C  a busy (occupied) anomaly is BELTS_OCCUPIED, not SITE_GONE; the 'gone' note repeats after a new mine order
// 19 reinforce / moveOp refuse while a recall is pending; the crew card says 'recall pending'

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { createOps, CHUNK_MS, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
const { createIdleMining } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpIdleMining"));
const { createOreAnomalySites } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "mining", "oreAnomalySites"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const CORP = 98000001;
const CEO = 140000001;
const STAGING = 30000144;
const OTHER = 30000143;
const BELT = 40009001;
const ANOMALY = 700001;
const VENTURE = 32880;
const request = { corporationID: CORP, requestedByCharacterID: CEO };

function harness({ planResult, belts, anomalies } = {}) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
  for (const id of [2129000001, 2129000002]) {
    memberRows.set(id, { characterID: id, corporationID: CORP, careerRole: "miner", state: "active", homeSystemID: 30000142,
      homeStationID: 60003760, activeHullID: `${id}-1`, hangar: [{ hullID: `${id}-1`, typeID: VENTURE, name: "Venture" }],
      pilot: { characterName: `Member ${id}` } });
  }
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
  };
  const ladders = { getLadder: () => [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }], listCareers: () => ["miner"] };
  const members = { listMembers: () => [...memberRows.values()], getMember: (id) => memberRows.get(id) || null, isMember: (c, id) => memberRows.has(Number(id)),
    getMemberActor: () => ({ pilotSkills: [] }), publishMember: () => {} };
  const warnings = [];
  const ops = createOps({
    store, members, ladders,
    simulation: { beginOp: () => ({ success: true }), endOp: () => ({ success: true }) },
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    home: { dropToHangar: () => ({ success: true, data: { officeID: 1, flagID: 1 } }), releaseReceipt: () => {} },
    idleMining: { plan: (req) => (planResult ? planResult(req) : { success: false }), commit: () => ({ success: true, data: { ore: [] } }) },
    log: { warn: (line) => warnings.push(String(line)), info: () => {} },
    neighbours: (id) => (id === STAGING ? [OTHER] : id === OTHER ? [STAGING, 30000142] : [OTHER]),
    belts: belts || ((id) => (id === STAGING ? [{ itemID: BELT, itemName: "Staging Belt" }] : [])),
    oreAnomalies: { list: (id) => (anomalies ? anomalies(id) : []), seed: () => true },
    systemName: (id) => `Sys${id}`,
    typeVolume: () => 0.1, oreValue: () => 20,
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
  });
  return { ops, rows, warnings, advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); } };
}

const many = (base, count) => Array.from({ length: count }, (_, index) => ({ itemID: base + index, itemName: `B${base + index}` }));
const anomalyAt = (siteID) => [{ siteID, site: { anchor: { itemID: siteID, itemName: "Hidden Ore Cache", position: { x: 1, y: 2, z: 3 } } } }];

function runningMiningOp(h) {
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  return op;
}
function setPending(h, opID) {
  const row = h.rows.get(CORP);
  row.ops[String(opID)].returnAfterCondition = { why: "Recalled", retryAtMs: 1_000_000 + 600_000 };
  h.rows.set(CORP, row);
}

test("B1 a system with 9 belts still offers its ore anomaly (belts are capped, the anomaly is not)", () => {
  const h = harness({ belts: (id) => (id === OTHER ? many(41000000, 9) : id === STAGING ? many(42000000, 9) : []),
    anomalies: (id) => (id === OTHER ? anomalyAt(ANOMALY) : []) });
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, waitAtHome: true }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  const sites = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.ops.find((entry) => entry.opID === op.opID).staging.sites;
  assert.ok(sites.some((site) => site.systemID === OTHER && site.kind === "anomaly"), "the anomaly of a 9-belt system is offered");
  assert.ok(sites.filter((site) => site.systemID === OTHER && site.kind === "belt").length <= 8, "guard: belts of a far system stay capped");
});

test("B2 the staging system and the CEO's system list every belt and anomaly (no cap)", () => {
  const h = harness({ belts: (id) => (id === OTHER ? many(41000000, 12) : id === STAGING ? many(42000000, 12) : []),
    anomalies: (id) => (id === OTHER || id === STAGING ? anomalyAt(id + 1) : []) });
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, waitAtHome: true }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  const sites = h.ops.describe({ corporationID: CORP, characterID: CEO, ceoSystemID: OTHER }).data.ops.find((entry) => entry.opID === op.opID).staging.sites;
  for (const systemID of [STAGING, OTHER]) {
    assert.equal(sites.filter((site) => site.systemID === systemID).length, 13, `all 12 belts + the anomaly of ${systemID}`);
  }
});

function busyWorld(occupied) {
  const SYSTEM = 1; const SITE = 700;
  const rows = { [SYSTEM]: {} };
  const site = { anchor: { itemID: SITE, signalTrackerAnomalySite: true, signalTrackerAnomalySiteFamily: "ore", signalTrackerSiteTemplateID: "dungeon:test:ore-anomaly" },
    instanceID: 1, defendersPresent: false, rocks: [{ itemID: 5000, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, miningRemainingQuantity: 9000, remainingQuantity: 9000 }] };
  const oreAnomalies = createOreAnomalySites({
    listSites: () => [site],
    seedSite: (systemID) => { rows[systemID]["5000"] = { entityID: 5000, beltID: SITE, yieldKind: "ore", yieldTypeID: 1230, unitVolume: 0.1, remainingQuantity: 9000 }; },
    percent: () => 0, isHomeBackup: () => false,
  });
  const idle = createIdleMining({
    offGrid: {
      buildOffGridYieldSnapshots: () => [{ miningAmountM3: 100 }],
      runOffGridMiningCycles: ({ mineables }) => ({ cyclesRun: 1, stopReason: "elapsed", allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 1230, unitVolume: 0.1 }] }),
      listOffGridMineables: ({ beltID }) => Object.values(rows[SYSTEM]).filter((row) => row.beltID === beltID && row.remainingQuantity > 0),
    },
    miningState: { readPersistedSystemEntities: (id) => rows[id] || {}, ensurePersistedAsteroidBaselines: () => ({ success: true, data: { seededCount: 0 } }),
      applyPersistedMiningBatch: () => ({ success: true, data: { results: [] } }) },
    belts: () => [{ itemID: 11 }], neighbours: () => [],
    getScene: () => (occupied ? { sessions: new Map([[1, {}]]) } : null),
    skillMap: () => new Map(), holdCapacityM3: () => 5000, oreAnomalies,
  });
  return idle.plan({ homeSystemID: SYSTEM, shipTypeID: 32880, modules: [{ typeID: 483, quantity: 1 }], windowMs: 3_600_000,
    nowMs: 1_000_000, spread: 0, random: () => 0.5, jumpRange: 0, onSite: true, preferBeltID: SITE });
}

test("C1 an intact anomaly in a loaded scene is BUSY (BELTS_OCCUPIED), never 'gone'; unloaded it mines", () => {
  const busy = busyWorld(true);
  assert.equal(busy.success, false);
  assert.equal(busy.errorMsg, "BELTS_OCCUPIED");
  const free = busyWorld(false);
  assert.equal(free.success, true, free.errorMsg);
});

test("C2 a BUSY plan writes no 'gone or mined out' event or log line", () => {
  const h = harness({ planResult: () => ({ success: false, errorMsg: "BELTS_OCCUPIED", data: {} }) });
  const op = runningMiningOp(h);
  h.advance(CHUNK_MS * 3);
  const saved = h.ops.getOp(CORP, op.opID);
  assert.equal((saved.events || []).filter((entry) => /gone or mined out/.test(entry.text)).length, 0);
  assert.equal(h.warnings.filter((line) => /gone or mined out/.test(line)).length, 0);
});

test("C3 after a new mine order a second 'gone' logs and events again", () => {
  const h = harness({ planResult: () => ({ success: false, errorMsg: "SITE_GONE", data: {} }) });
  const op = runningMiningOp(h);
  h.advance(CHUNK_MS * 3);
  const gone = () => (h.ops.getOp(CORP, op.opID).events || []).filter((entry) => /gone or mined out/.test(entry.text)).length;
  assert.equal(gone(), 1);
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  h.advance(CHUNK_MS * 3);
  assert.equal(gone(), 2, "the re-sent order's own 'gone' is reported");
  assert.equal(h.warnings.filter((line) => /gone or mined out/.test(line)).length, 2);
});

test("D3 reinforce and moveOp refuse with 'recall pending' while a recall waits; without it reinforce works", () => {
  const h = harness({ planResult: () => ({ success: false }) });
  const op = runningMiningOp(h);
  assert.equal(h.ops.reinforce({ ...request, opID: op.opID }).success, true, "guard: normal reinforce works");
  setPending(h, op.opID);
  assert.equal(h.ops.reinforce({ ...request, opID: op.opID }).errorMsg, "PLAYER_CORP_OP_RECALL_PENDING");
  assert.equal(h.ops.moveOp({ ...request, opID: op.opID, solarSystemID: OTHER }).errorMsg, "PLAYER_CORP_OP_RECALL_PENDING");
});

test("D4 a combat-credit recall is 'pending' too, in the recall's data and in the same refusal", () => {
  const h = harness();
  const op = runningMiningOp(h);
  const row = h.rows.get(CORP);
  row.ops[String(op.opID)].pendingLiveCombat = { since: 1 };
  h.rows.set(CORP, row);
  const result = h.ops.recall({ ...request, opID: op.opID });
  assert.equal(result.success, true);
  assert.equal(result.data.pending, true, "the caller can say 'recall pending'");
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "standby" }).errorMsg, "PLAYER_CORP_OP_RECALL_PENDING");
});

test("D5 the crew card chip says 'Recall pending', not 'Running'", () => {
  const code = "import sys; sys.path.insert(0, sys.argv[1]); import window, json; " +
    "m = [{'opName': 'x', 'opStatus': 'running', 'kind': 'op_squad'%s}]; print(json.dumps(window.group_status(m)))";
  const dir = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
  const run = (extra) => {
    const r = spawnSync("python3", ["-I", "-c", code.replace("%s", extra), dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").pop());
  };
  assert.equal(run("")[0], "Running", "guard: a normal running op is unchanged");
  assert.equal(run(", 'recallPending': True")[0], "Recall pending");
});
