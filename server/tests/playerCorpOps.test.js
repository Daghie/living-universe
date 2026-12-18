"use strict";

require("./helpers/testEnv")();

// Corp ops (mining ops, squads on grid, runtime NPC rows). Ported from the LU
// Corp test of the same name that #485 (Dynamic Corp) deleted: #485 keeps
// this code, so the old assertions are run against it unchanged.
// Ported with a change:
// - "every career hull becomes an NPC profile the engine resolves, and
//   haulers carry a tractor beam" walked LU Corp's static career ladders
//   (playerCorpCareers, removed by #485). Under #485 the hulls come from each
//   corp's "[Auto Corp]" fittings, built per corp on first use
//   (playerCorpOpSquads rowsFor), so the test now feeds rowsFor two fixed
//   [Auto Corp] fits (a Venture and an industrialist's Badger) and checks the
//   same protections: every member hull profile resolves with bounty 0 (no
//   ISK from killing corp hulls) and the hauler's op fit carries a tractor
//   beam.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createOps, CHUNK_MS, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const CORP = 98000001;
const CEO = 140000001;
const HOME = 30000142;
const STAGING = 30000144;
const BELT = 40009001;
const HOME_BELT = 40008001;
const VENTURE = 32880;
const MERLIN = 603;

function harness(options = {}) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
  const reads = { ops: 0 };
  const addMember = (characterID, careerRole, typeID, extra = {}) => memberRows.set(characterID, {
    characterID,
    corporationID: CORP,
    careerRole,
    state: "active",
    homeSystemID: HOME,
    homeStationID: 60003760,
    activeHullID: `${characterID}-1`,
    hangar: [{ hullID: `${characterID}-1`, typeID, name: typeID === VENTURE ? "Venture" : "Merlin" }],
    pilot: { characterName: `Member ${characterID}` },
    ...extra,
  });
  addMember(2129000001, "miner", VENTURE);
  addMember(2129000002, "miner", VENTURE);
  addMember(2129000003, "combat", MERLIN);
  addMember(2129000004, "miner", VENTURE, { movement: { kind: "podded" } });
  const store = {
    getOps: (id) => { reads.ops += 1; return rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null; },
    saveOps: (row) => {
      if (options.refuseWrite?.(row)) return { success: false, errorMsg: "FIXTURE_REFUSED_OP_WRITE" };
      rows.set(row.corporationID, JSON.parse(JSON.stringify(row)));
      return { success: true };
    },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
    ...options.store,
  };
  const ladder = options.ladder || {
    miner: [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }],
    combat: [{ index: 0, hullTypeID: MERLIN, modules: [], charges: [] }],
  };
  const ladders = { getLadder: (role) => ladder[role] || [], listCareers: () => Object.keys(ladder) };
  const members = {
    listMembers: () => [...memberRows.values()],
    isMember: (corporationID, characterID) => memberRows.has(Number(characterID)),
    getMemberActor: () => ({ pilotSkills: options.pilotSkills || [] }),
    publishMember: () => {},
  };
  const simulation = { begun: [], ended: [], beginOp(id, opID, atMs) { this.begun.push({ id, opID, atMs }); return { success: true }; }, endOp(id, opID, atMs) { this.ended.push({ id, opID, atMs }); return { success: true }; } };
  Object.assign(simulation, options.simulation);
  const deposits = [];
  const home = {
    dropToHangar: (request) => {
      deposits.push(request);
      return options.depositResult ? options.depositResult(request, deposits.length) : { success: true, data: { officeID: 284, flagID: 115 } };
    },
    releaseReceipt: options.releaseReceipt || (() => {}),
  };
  const commits = [];
  const idleMining = {
    plan: (request) => ({ success: true, data: { systemID: request.homeSystemID, beltID: request.preferBeltID, allocations: [{ entityID: 1 }], windowMs: request.windowMs } }),
    commit: (pending) => { commits.push(pending.key); return { success: true, data: { ore: [{ typeID: 1230, quantity: Math.round(pending.windowMs / 1000) }] } }; },
  };
  const ops = createOps({
    store,
    members,
    ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    simulation,
    home,
    idleMining,
    squads: options.squads || null,
    recoverMiningCustody: options.recoverMiningCustody,
    neighbours: (systemID) => (systemID === STAGING ? [30000143] : systemID === 30000143 ? [STAGING, HOME] : [30000143]),
    belts: (systemID) => (systemID === STAGING ? [{ itemID: BELT }] : systemID === HOME ? [{ itemID: HOME_BELT }] : []),
    typeVolume: () => 0.1,
    oreValue: () => 20,
    srpAmount: options.srpAmount,
    quoteAcceptedMiningOre: options.quoteMiningOre,
    quoteConsumedAmmo: options.quoteConsumedAmmo,
    log: options.log || null,
    ...options.deps,
    now: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return {
    ops, simulation, deposits, commits, reads, memberRows, addMember,
    editSavedOp: (opID, mutate) => mutate(rows.get(CORP).ops[opID]),
    advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); },
    now: () => nowMs,
  };
}

const request = { corporationID: CORP, requestedByCharacterID: CEO };

test("new profit-share operations start at a 0% pilot share, callable at once, and the CEO can still change it", () => {
  const h = harness({ quoteMiningOre: () => null, quoteConsumedAmmo: () => null });
  for (const type of ["fleet", "mining"]) {
    const created = h.ops.create({ ...request, type, stagingSystemID: STAGING });
    assert.equal(created.success, true);
    const { opID, payoutTermsVersion, attendeeSharePercent } = created.data.op;
    assert.equal(payoutTermsVersion, 2);
    assert.equal(attendeeSharePercent, 0);
    assert.equal(h.ops.describe({ ...request, characterID: CEO }).data.ops.find((op) => op.opID === opID).requiresPilotProfitShare, undefined);
    assert.equal(h.ops.setCombatRules({ ...request, opID, attendeeSharePercent: "" }).errorMsg, "PLAYER_CORP_OP_SHARE_INVALID");
    assert.equal(h.ops.setCombatRules({ ...request, opID, attendeeSharePercent: 15 }).data.op.attendeeSharePercent, 15);
    assert.equal(h.ops.setCombatRules({ ...request, opID, attendeeSharePercent: 0 }).data.op.attendeeSharePercent, 0);
    assert.equal(h.ops.scheduleOp({ ...request, opID, atMs: h.now() + 1000 }).success, true);
    assert.equal(h.ops.getOp(CORP, opID).attendeeSharePercent, 0);
  }
  assert.deepEqual(h.simulation.begun, []);
  const explicit = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING, attendeeSharePercent: 0 }).data.op;
  const implicit = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING }).data.op;
  const strip = (op) => ({ ...op, opID: 0, serial: 0, name: 0, events: 0, createdAtMs: 0 });
  assert.deepEqual(strip(implicit), strip(explicit), "default 0 is the same saved op as an explicit 0");
  const callNow = h.ops.callOp({ ...request, opID: implicit.opID });
  assert.notEqual(callNow.errorMsg, "PLAYER_CORP_OP_SHARE_REQUIRED");
  const stock = harness();
  const legacy = stock.ops.create({ ...request, type: "fleet", stagingSystemID: STAGING }).data.op;
  assert.equal(legacy.attendeeSharePercent, 50);
  assert.equal(legacy.payoutTermsVersion, undefined);
  assert.equal(stock.ops.describe({ ...request, characterID: CEO }).data.ops[0].requiresPilotProfitShare, undefined);
});

test("a saved op whose share is unset stays unset and still waits for the CEO after load", () => {
  const h = harness({ quoteMiningOre: () => null });
  const { opID } = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING }).data.op;
  h.editSavedOp(opID, saved => { saved.attendeeSharePercent = null; });
  assert.equal(h.ops.prepare().success, true);
  assert.equal(h.ops.resume().success, true);
  assert.equal(h.ops.getOp(CORP, opID).attendeeSharePercent, null);
  assert.equal(h.ops.callOp({ ...request, opID }).errorMsg, "PLAYER_CORP_OP_SHARE_REQUIRED");
  assert.equal(h.ops.describe({ ...request, characterID: CEO }).data.ops.find((op) => op.opID === opID).requiresPilotProfitShare, true);
  assert.equal(h.ops.setCombatRules({ ...request, opID, attendeeSharePercent: 0 }).data.op.attendeeSharePercent, 0);
  assert.equal(h.ops.callOp({ ...request, opID }).success, true);
});

test("only the CEO drafts an op, staged at the system's belt", () => {
  const { ops } = harness();
  assert.equal(ops.create({ corporationID: CORP, requestedByCharacterID: 1, stagingSystemID: STAGING }).errorMsg, "PLAYER_CORP_CEO_REQUIRED");
  const created = ops.create({ ...request, stagingSystemID: STAGING });
  assert.equal(created.success, true);
  assert.equal(created.data.op.status, "draft");
  assert.equal(created.data.op.staging.beltID, BELT);
});

test("cold paid mining revalidates the saved career hold before its ship resumes", () => {
  const characterID = 2129000001;
  const order = [];
  const point = (data) => ({ success: true, found: true, data, isCurrent: () => true });
  let opID;
  let cutAtMs;
  let durable = false;
  const h = harness({
    store: {
      readCareerOpPoint(corp, id) { return point(this.getOps(corp).ops[id]); },
      readCareerSimulationPoint(id) {
        return point({ characterID: id, corporationID: CORP, settledThroughMs: cutAtMs,
          hold: { kind: "op", ref: "op:" + opID, cutAtMs } });
      },
    },
    simulation: {
      holdOf() {},
      readAdmissionCutAcknowledgement(id, op, at) {
        assert.deepEqual([id, op, at], [characterID, opID, cutAtMs]);
        order.push("career");
        return { success: true, durable };
      },
    },
    recoverMiningCustody() {
      order.push("custody");
      return { success: false, pending: true, errorMsg: "PLAYER_CORP_PAID_MINING_RECOVERY_PENDING" };
    },
  });
  ({ opID } = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING }).data.op);
  cutAtMs = h.now();
  const hullID = h.memberRows.get(characterID).activeHullID;
  h.editSavedOp(opID, (row) => {
    row.status = "running";
    row.calledAtMs = row.runningAtMs = cutAtMs;
    row.attendees[characterID] = { characterID, state: "staged", joinedAtMs: cutAtMs, hullID, shipTypeID: VENTURE,
      careerHoldAck: { opID, joinedAtMs: cutAtMs, hullID, cutAtMs } };
  });
  assert.equal(h.ops.getOp(CORP, opID).attendees[characterID].state, "travelling");
  h.ops.start();
  assert.deepEqual(order, ["custody", "career"]);
  assert.equal(h.ops.getOp(CORP, opID).attendees[characterID].state, "travelling");
  durable = true;
  h.advance(60_000);
  const restored = h.ops.getOp(CORP, opID);
  assert.deepEqual(order, ["custody", "career", "custody", "career"]);
  assert.equal(restored.attendees[characterID].state, "staged");
  assert.equal(restored.chunks, 0);
  assert.deepEqual(h.commits, []);
});

test("a career admission that waits logs its reason once and shows it in the op view", () => {
  const characterID = 2129000001;
  const lines = [];
  const point = (data) => ({ success: true, found: true, data, isCurrent: () => true });
  let opID;
  let cutAtMs;
  const h = harness({
    log: { info: (line) => lines.push(line), warn() {}, error() {} },
    store: {
      readCareerOpPoint(corp, id) { return point(this.getOps(corp).ops[id]); },
      readCareerSimulationPoint(id) {
        return point({ characterID: id, corporationID: CORP, settledThroughMs: cutAtMs,
          hold: { kind: "op", ref: "op:" + opID + ":" + id, cutAtMs } });
      },
    },
    simulation: { holdOf() {}, readAdmissionCutAcknowledgement: () => ({ success: true, durable: true }) },
  });
  ({ opID } = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING }).data.op);
  cutAtMs = h.now();
  const hullID = h.memberRows.get(characterID).activeHullID;
  h.editSavedOp(opID, (row) => {
    row.status = "rallying";
    row.calledAtMs = cutAtMs;
    row.attendees[characterID] = { characterID, state: "travelling", joinedAtMs: cutAtMs, hullID, shipTypeID: VENTURE };
  });
  h.ops.start();
  for (let i = 0; i < 4; i += 1) h.advance(60_000);
  const waits = lines.filter((line) => line.includes("career admission waits"));
  assert.equal(waits.length, 1, `logged once, not every 60 s: ${JSON.stringify(lines)}`);
  assert.match(waits[0], /another or ended simulation hold owns the member|ledger claim|persistence pending/);
  const shown = h.ops.describe({ ...request, characterID: CEO }).data.ops.find((op) => op.opID === opID);
  assert.equal(shown.careerAdmission.pending, true);
  assert.ok(shown.careerAdmission.reason && waits[0].endsWith(shown.careerAdmission.reason), "the op view carries the logged reason");
});

test("a career release that waits logs its reason once (the op stays Returning, not silent)", () => {
  const characterID = 2129000001;
  const lines = [];
  let calls = 0;
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info: (line) => lines.push(line), warn() {}, error() {} },
    simulation: { holdOf() {}, finishAcceptedOpHold() { calls += 1; return { success: false, pending: true, errorMsg: "OP_RELEASE_DIFFERENT_HOLD" }; } },
  });
  const { opID } = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING }).data.op;
  const at = h.now();
  const hullID = h.memberRows.get(characterID).activeHullID;
  h.editSavedOp(opID, (row) => {
    row.status = "returning";
    row.payoutTermsVersion = 2;
    row.calledAtMs = at;
    row.returnArrivesAtMs = at;
    row.attendees[characterID] = { characterID, state: "home", joinedAtMs: at, homeAtMs: at, hullID, shipTypeID: VENTURE,
      returnFlightReleased: true };
  });
  h.ops.start();
  for (let i = 0; i < 4; i += 1) h.advance(60_000);
  assert.ok(calls >= 1, "the release was attempted");
  const waits = lines.filter((line) => line.includes("career release waits"));
  assert.equal(waits.length, 1, `logged once: ${JSON.stringify(lines)}`);
  assert.match(waits[0], /OP_RELEASE_DIFFERENT_HOLD/);
});

// Item 26c: op 15 on 261217.1 stayed 'Returning' for days: the issued-hull home repair was refused for ever
// (custody compared against the base the op saved before 26b) and nothing was logged.
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function stuckReturningOp(h, homeRepair, ageMs) {
  const characterID = 2129000001;
  const { opID } = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING }).data.op;
  const at = h.now() - ageMs;
  const hullID = h.memberRows.get(characterID).activeHullID;
  h.editSavedOp(opID, (row) => {
    row.status = "returning";
    row.payoutTermsVersion = 2;
    row.calledAtMs = at;
    row.returnArrivesAtMs = at;
    row.attendees[characterID] = { characterID, state: "returning", joinedAtMs: at, returnArrivesAtMs: at, hullID, shipTypeID: VENTURE,
      issuedHullItemID: 9001, homeStationID: 60003760, ...(homeRepair ? { homeRepair } : {}) };
  });
  return { opID, characterID };
}

test("a returning op whose home repair is refused logs the reason once, shows it, and keeps waiting while young", async () => {
  const lines = [];
  let calls = 0;
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info() {}, warn: (line) => lines.push(line), error() {} },
    deps: { repairIssuedShip: () => { calls += 1; return { success: false, pending: true, errorMsg: "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING",
      detail: { hullLocationID: 60000001, homeStationID: 60003760, opHomeStationID: 60003760 } }; },
    acknowledgeIssuedRepair: () => ({ success: true, durable: true }), moneyFlowEnabled: () => true },
  });
  const { opID, characterID } = stuckReturningOp(h, null, 60_000);
  h.ops.start();
  for (let i = 0; i < 5; i += 1) { h.advance(60_000); await settle(); }
  assert.ok(calls >= 2, "the repair was retried");
  const waits = lines.filter((line) => line.includes("home repair of") && line.includes("waits"));
  assert.equal(waits.length, 1, `logged once: ${JSON.stringify(lines)}`);
  assert.match(waits[0], /CUSTODY_PENDING.*hull at 60000001, home 60003760/);
  assert.equal(h.ops.getOp(CORP, opID).attendees[characterID].state, "returning");
  const shown = h.ops.describe({ ...request, characterID: CEO }).data.ops.find((op) => op.opID === opID);
  assert.equal(shown.returnWait, "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING");
});

test("an op saved days ago with a home repair refused on custody gives up 30 min after the FIRST refusal on this boot, once, no charge", async () => {
  const lines = [];
  let charges = 0;
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info() {}, warn: (line) => lines.push(line), error() {} },
    deps: {
      repairIssuedShip: () => ({ success: false, pending: true, errorMsg: "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING" }),
      acknowledgeIssuedRepair: () => { charges += 1; return { success: true, durable: true }; },
      moneyFlowEnabled: () => true,
    },
  });
  const threeDays = 3 * 24 * 3_600_000;
  // The saved shape: a repair care that only ever got retryAtMs + waitReason (no waitSinceMs).
  const { opID, characterID } = stuckReturningOp(h, { retryAtMs: h.now() - threeDays + 60_000, waitReason: "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING" }, threeDays);
  h.ops.start();
  for (let i = 0; i < 20; i += 1) { h.advance(60_000); await settle(); }
  assert.equal(h.ops.getOp(CORP, opID).attendees[characterID].state, "returning", "20 min after the first refusal it still waits");
  for (let i = 0; i < 16; i += 1) { h.advance(60_000); await settle(); }
  const attendee = h.ops.getOp(CORP, opID).attendees[characterID];
  assert.equal(attendee.state, "home", "the member is booked home " + JSON.stringify({ lines, attendee }));
  assert.equal(attendee.homeRepair.skipped, true);
  assert.equal(attendee.homeRepair.skipReason, "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING");
  assert.equal(attendee.homeRepair.receipt.chargedAmount, 0, "no repair is charged");
  assert.equal(charges, 0, "no repair receipt was acknowledged or charged");
  assert.equal(lines.filter((line) => line.includes("gave up")).length, 1, JSON.stringify(lines));
  assert.equal(lines.filter((line) => line.includes("home repair of") && line.includes("waits")).length, 1, JSON.stringify(lines));
  assert.ok(attendee.careerResumeAtMs > 0, "the member resumes its career");
});

test("money flow off never gives the home repair up: it logs once and keeps waiting", async () => {
  const lines = [];
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info() {}, warn: (line) => lines.push(line), error() {} },
    deps: { repairIssuedShip: () => { throw new Error("must not be asked"); }, acknowledgeIssuedRepair: () => ({ success: true, durable: true }),
      moneyFlowEnabled: () => false },
  });
  const days = 3 * 24 * 3_600_000;
  const { opID, characterID } = stuckReturningOp(h, { retryAtMs: 0, waitReason: "PLAYER_CORP_MONEY_FLOW_STOPPED", waitSinceMs: 1 }, days);
  h.ops.start();
  for (let i = 0; i < 40; i += 1) { h.advance(60_000); await settle(); }
  const attendee = h.ops.getOp(CORP, opID).attendees[characterID];
  assert.equal(attendee.state, "returning");
  assert.equal(attendee.homeRepair.skipped, undefined);
  assert.equal(lines.filter((line) => line.includes("gave up")).length, 0);
  assert.equal(lines.filter((line) => line.includes("MONEY_FLOW_STOPPED")).length, 1, JSON.stringify(lines));
});

test("a repair the runtime already answered (debit, then a pending write) is never given up, even if custody refuses later", async () => {
  const lines = [];
  let calls = 0;
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info() {}, warn: (line) => lines.push(line), error() {} },
    deps: { repairIssuedShip: () => { calls += 1; return calls <= 3
        ? { success: false, pending: true, errorMsg: "ASSIGNED_REPAIR_ITEM_WRITE_PENDING" }
        : { success: false, pending: true, errorMsg: "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING" }; },
      acknowledgeIssuedRepair: () => ({ success: true, durable: true }), moneyFlowEnabled: () => true },
  });
  const days = 3 * 24 * 3_600_000;
  const { opID, characterID } = stuckReturningOp(h, { retryAtMs: 0 }, days);
  h.ops.start();
  for (let i = 0; i < 80; i += 1) { h.advance(60_000); await settle(); }
  const attendee = h.ops.getOp(CORP, opID).attendees[characterID];
  assert.ok(calls > 40, "custody kept refusing for over 30 min");
  assert.equal(attendee.state, "returning", JSON.stringify(lines));
  assert.equal(attendee.homeRepair.skipped, undefined);
  assert.equal(attendee.homeRepair.reachedRuntime, true);
  assert.equal(lines.filter((line) => line.includes("gave up")).length, 0);
});

test("an op saved by the live version with a runtime answer as its wait reason (no reachedRuntime flag) is never given up", async () => {
  const lines = [];
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info() {}, warn: (line) => lines.push(line), error() {} },
    deps: { repairIssuedShip: () => ({ success: false, pending: true, errorMsg: "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING" }),
      acknowledgeIssuedRepair: () => ({ success: true, durable: true }), moneyFlowEnabled: () => true },
  });
  const days = 3 * 24 * 3_600_000;
  const { opID, characterID } = stuckReturningOp(h, { retryAtMs: 0, waitReason: "ASSIGNED_REPAIR_ITEM_WRITE_PENDING", waitSinceMs: 1 }, days);
  h.ops.start();
  for (let i = 0; i < 40; i += 1) { h.advance(60_000); await settle(); }
  const attendee = h.ops.getOp(CORP, opID).attendees[characterID];
  assert.equal(attendee.state, "returning", JSON.stringify(lines));
  assert.equal(attendee.homeRepair.skipped, undefined);
  assert.equal(lines.filter((line) => line.includes("gave up")).length, 0);
});

test("the issued hull may be repaired at the member's current base or at the base the op saved, nowhere else", () => {
  const { repairStationFor } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
  assert.equal(repairStationFor({ locationID: 60000002 }, 60000002, 60000001), 60000002, "current base");
  assert.equal(repairStationFor({ locationID: 60000001 }, 60000002, 60000001), 60000001, "op's saved base (busy hull stayed)");
  assert.equal(repairStationFor({ locationID: 60000009 }, 60000002, 60000001), 0, "elsewhere");
  assert.equal(repairStationFor(null, 60000002, 60000001), 0, "no route");
  assert.equal(repairStationFor({ locationID: 0 }, 0, 0), 0, "no base is not a match");
});

test("a home repair that already charged (receipt pending) is never given up", async () => {
  let acks = 0;
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    deps: { repairIssuedShip: () => { throw new Error("must not charge again"); },
      acknowledgeIssuedRepair: () => { acks += 1; return { success: false, pending: true, errorMsg: "PLAYER_CORP_HOME_REPAIR_CUSTODY_PENDING" }; },
      moneyFlowEnabled: () => true },
  });
  const days = 3 * 24 * 3_600_000;
  const receipt = { itemID: 9001, operationID: "assigned-repair:x:2129000001", chargedAmount: 12.5 };
  const { opID, characterID } = stuckReturningOp(h, { receipt, retryAtMs: 0 }, days);
  h.ops.start();
  for (let i = 0; i < 40; i += 1) { h.advance(60_000); await settle(); }
  const attendee = h.ops.getOp(CORP, opID).attendees[characterID];
  assert.ok(acks >= 1);
  assert.equal(attendee.state, "returning");
  assert.equal(attendee.homeRepair.skipped, undefined);
  assert.deepEqual(attendee.homeRepair.receipt, receipt);
});

test("a pre-fix legacy emergency hold (op_emergency, op:<opID>:<char>) is the op's own hold for career admission", () => {
  const characterID = 2129000001;
  const lines = [];
  const point = (data) => ({ success: true, found: true, data, isCurrent: () => true });
  let opID;
  let cutAtMs;
  const h = harness({
    log: { info: (line) => lines.push(line), warn() {}, error() {} },
    store: {
      readCareerOpPoint(corp, id) { return point(this.getOps(corp).ops[id]); },
      readCareerSimulationPoint(id) {
        return point({ characterID: id, corporationID: CORP, settledThroughMs: cutAtMs,
          hold: { kind: "op_emergency", ref: "op:" + opID + ":" + id, cutAtMs } });
      },
    },
    simulation: { holdOf() {}, readAdmissionCutAcknowledgement: () => ({ success: true, durable: true }) },
  });
  ({ opID } = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING }).data.op);
  cutAtMs = h.now();
  const hullID = h.memberRows.get(characterID).activeHullID;
  h.editSavedOp(opID, (row) => {
    row.status = "rallying";
    row.calledAtMs = cutAtMs;
    row.attendees[characterID] = { characterID, state: "travelling", joinedAtMs: cutAtMs, hullID, shipTypeID: VENTURE };
  });
  h.ops.start();
  for (let i = 0; i < 2; i += 1) h.advance(60_000);
  assert.equal(lines.some((line) => line.includes("another or ended simulation hold owns the member")), false, JSON.stringify(lines));
});

test("calling pulls every eligible member, cuts its idle window, and refuses the rest with a reason", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, slots: { miner: 1, escort: 1 } }).data.op;
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(called.success, true);
  assert.equal(called.data.op.status, "rallying");
  assert.equal(called.data.attending, 2);
  const reasons = Object.fromEntries(called.data.refused.map((entry) => [entry.characterID, entry.reason]));
  assert.match(reasons[2129000002], /slots full/);
  assert.equal(reasons[2129000004], "in its pod");
  assert.deepEqual(h.simulation.begun.map((entry) => entry.id).sort(), [2129000001, 2129000003]);
  assert.ok(h.simulation.begun.every((entry) => entry.atMs === h.now()));
  assert.equal(called.data.op.attendees[2129000003].fleetRole, "dps");
  // Busy members cannot join a second op.
  const second = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  const preview = h.ops.eligibility(CORP, second.opID);
  assert.ok(preview.refused.some((entry) => entry.characterID === 2129000001 && entry.reason === "on another op"));
});

test("members out of jump range stay home", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, jumpRange: 1 }).data.op;
  const preview = h.ops.eligibility(CORP, op.opID);
  assert.equal(preview.attending.length, 0);
  assert.ok(preview.refused.some((entry) => /more than 1 jumps/.test(entry.reason)));
});

test("fleet loss reports exclude corp-supplied hulls from cash SRP", () => {
  const quoted = [];
  const h = harness({ srpAmount(corporationID, typeID) {
    quoted.push({ corporationID, typeID });
    return 4500000;
  } });
  const supplied = [2129000001, 2129000002];
  const own = 2129000005;
  supplied.forEach((id, index) => h.addMember(id, "miner", VENTURE, {
    hangar: [{ hullID: id + "-1", typeID: VENTURE, name: "Venture",
      ...(index === 0 ? { source: "issued", itemID: 1990000001 } : { source: "corp" }) }],
  }));
  h.addMember(own, "miner", VENTURE);
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, slots: { miner: 3, escort: 1 } }).data.op;
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).success, true);
  const travel = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;
  h.advance(travel);
  for (const id of [...supplied, own]) assert.equal(h.ops.markLost(CORP, op.opID, id).success, true);
  assert.equal(h.ops.recall({ ...request, opID: op.opID }).success, true);
  h.advance(travel);
  const report = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports[0];
  assert.equal(report.opID, op.opID);
  const owed = Object.fromEntries(report.losses.map(loss => [loss.characterID, loss.srpOwed]));
  assert.deepEqual(owed, { [supplied[0]]: 0, [supplied[1]]: 0, [own]: 4500000 });
  assert.equal(report.srpOwed, 4500000);
  assert.deepEqual(quoted, [{ corporationID: CORP, typeID: VENTURE }]);
});

test("a scheduled draft with an unset profit rate retries a refused unschedule", () => {
  let refuse = false, refusals = 0;
  const h = harness({ quoteConsumedAmmo: () => null, refuseWrite(row) {
    if (!refuse || !Object.values(row.ops).some(op => op.status === "draft")) return false;
    refuse = false;
    refusals++;
    return true;
  } });
  const op = h.ops.create({ ...request, type: "fleet", stagingSystemID: STAGING, attendeeSharePercent: 25 }).data.op;
  assert.equal(h.ops.scheduleOp({ ...request, opID: op.opID, atMs: h.now() + 1000 }).success, true);
  h.editSavedOp(op.opID, saved => { saved.attendeeSharePercent = null; });
  refuse = true;
  assert.deepEqual(h.advance(1000), []);
  assert.equal(refusals, 1);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "scheduled");
  assert.deepEqual(h.advance(59000), []);
  h.advance(1000);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "draft");
  assert.deepEqual(h.simulation.begun, []);
});

test("a legacy mining escort uses its exact saved loss provenance for the report", () => {
  const h = harness({ srpAmount: () => 4500000 });
  const escort = 2129000003;
  h.addMember(escort, "combat", MERLIN, {
    hangar: [{ hullID: escort + "-1", typeID: MERLIN, name: "Merlin", source: "issued", itemID: 1990000004 }],
  });
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, slots: { miner: 2, escort: 1 } }).data.op;
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).success, true);
  const travel = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;
  h.advance(travel);
  h.editSavedOp(op.opID, saved => {
    delete saved.attendees[escort].corpSuppliedHull;
    delete saved.attendees[escort].issuedHullItemID;
  });
  h.memberRows.get(escort).lastLoss = { key: "op:" + op.opID + ":" + escort, typeID: MERLIN, source: "issued" };
  assert.equal(h.ops.markLost(CORP, op.opID, escort).success, true);
  assert.equal(h.ops.recall({ ...request, opID: op.opID }).success, true);
  h.advance(travel);
  const row = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports[0];
  assert.equal(row.opID, op.opID);
  assert.equal(row.losses.length, 1);
  assert.equal(row.losses[0].srpOwed, 0);
});

test("a mining op rallies, runs, mines in chunks, returns and lands its ore in the corp hangar with a report", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  const travel = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;
  h.advance(travel);
  let current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.status, "running");
  assert.ok(Object.values(current.attendees).every((entry) => entry.state === "staged"));
  // After the rally the squad waits for the CEO's order: no ore until it comes.
  const waiting = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.ops
    .find((entry) => entry.opID === op.opID);
  assert.equal(waiting.waitingForOrder, true);
  assert.equal(waiting.nextChunkSeconds, null, "no ore countdown while the squad waits");
  h.advance(CHUNK_MS * 2);
  assert.equal(h.commits.length, 0, "nobody mines while the squad waits for its order");
  assert.equal(h.ops.getOp(CORP, op.opID).chunks || 0, 0);
  const go = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT });
  assert.equal(go.success, true, "the existing squad order is the go order");
  h.advance(CHUNK_MS * 2);
  current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.chunks, 2);
  // Two miners, two chunks: four roid transactions, each keyed once.
  assert.equal(new Set(h.commits).size, 4);
  assert.ok(current.ore[1230] > 0);
  const recalled = h.ops.recall({ ...request, opID: op.opID });
  assert.equal(recalled.success, true);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "returning");
  const closed = h.advance(travel);
  assert.deepEqual(closed, [op.opID]);
  assert.equal(h.ops.getOp(CORP, op.opID), null);
  assert.equal(h.deposits.length, 1);
  assert.equal(h.deposits[0].key, `pco:${op.opID}:ore`);
  assert.equal(h.deposits[0].division, 1);
  const report = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports[0];
  assert.equal(report.opID, op.opID);
  assert.equal(report.attendance.length, 3);
  assert.equal(report.deposit.delivered, true);
  assert.equal(report.ore[0].quantity, current.ore[1230]);
  // Everyone's idle windows resume from its arrival home.
  assert.equal(h.simulation.ended.length, 3);
});

test("a mining handoff starts the next virtual interval at its observed boundary", () => {
  const h = harness();
  const { opID } = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  assert.equal(h.ops.callOp({ ...request, opID }).success, true);
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  // The squad waits for the go order; that order starts the ore clock.
  assert.equal(h.ops.orderSquad({ ...request, opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  h.advance(15_000);
  const boundary = h.now();
  assert.equal(h.ops.completeMiningObservationHandoff(CORP, opID, boundary).durable, true);
  assert.equal(h.ops.getOp(CORP, opID).chunkedThroughMs, boundary);
  h.advance(CHUNK_MS - 1);
  assert.equal(h.commits.length, 0);
  h.advance(1);
  assert.equal(h.commits.length, 2);
  h.advance(0);
  assert.equal(h.commits.length, 2);
});

test("a mining op drafted to wait at home keeps its members docked until it is sent to a belt", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: HOME, waitAtHome: true }).data.op;
  assert.equal(op.staging.beltID, null);
  const called = h.ops.callOp({ ...request, opID: op.opID }).data.op;
  assert.equal(called.status, "rallying");
  assert.ok(Object.values(called.attendees).every((entry) => entry.state === "docked"));
  assert.deepEqual(h.ops.presenceOf(2129000001), { opID: op.opID, state: "docked", solarSystemID: HOME });

  h.advance(CHUNK_MS * 3);
  let current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.status, "rallying", "nobody flies anywhere on their own");
  assert.equal(h.commits.length, 0);
  assert.ok(Object.values(current.attendees).every((entry) => entry.state === "docked"));

  // A belt two jumps out: everyone undocks and flies there.
  const sent = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT, solarSystemID: STAGING });
  assert.equal(sent.success, true);
  current = h.ops.getOp(CORP, op.opID);
  assert.deepEqual(current.staging, { solarSystemID: STAGING, beltID: BELT });
  assert.equal(current.squads.miner.order.beltID, BELT);
  const travel = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;
  for (const entry of Object.values(current.attendees)) {
    assert.equal(entry.state, "travelling");
    assert.equal(entry.arrivesAtMs, h.now() + travel);
    assert.equal(entry.jumps, 2);
  }
  h.advance(travel);
  current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.status, "running");
  h.advance(CHUNK_MS);
  assert.ok(h.commits.length > 0, "the miners mine once they are there");
});

test("an op's trips out and home are timed into legs the map can follow", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: HOME, waitAtHome: true }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  const tripOf = () => h.ops.describe({ corporationID: CORP, characterID: CEO }).data.ops
    .find((entry) => entry.opID === op.opID).attendees.find((entry) => entry.characterID === 2129000001).trip;
  assert.equal(tripOf(), null, "docked, nowhere to go");

  h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT, solarSystemID: STAGING });
  assert.deepEqual(tripOf(), { departAtMs: h.now(), legs: [
    { kind: "dock", ms: UNDOCK_MS, stationID: 60003760 },
    { kind: "jump", ms: JUMP_MS, fromSystemID: HOME, toSystemID: 30000143 },
    { kind: "jump", ms: JUMP_MS, fromSystemID: 30000143, toSystemID: STAGING },
    { kind: "warp", ms: WARP_MS, systemID: STAGING, from: { gateTo: 30000143 }, to: { itemID: BELT } },
  ] }, "undock, the gates, and a warp in from the last gate onto the belt");
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  assert.equal(tripOf(), null, "there: the trip is over");

  const recalledAt = h.now();
  h.ops.recall({ ...request, opID: op.opID });
  assert.deepEqual(tripOf(), { departAtMs: recalledAt, legs: [
    { kind: "warp", ms: WARP_MS, systemID: STAGING, from: { itemID: BELT }, to: { gateTo: 30000143 } },
    { kind: "jump", ms: JUMP_MS, fromSystemID: STAGING, toSystemID: 30000143 },
    { kind: "jump", ms: JUMP_MS, fromSystemID: 30000143, toSystemID: HOME },
    { kind: "dock", ms: UNDOCK_MS, stationID: 60003760 },
  ] }, "home: off the belt to the gate, the jumps, then docking");
});

test("a waiting op's belt order is checked against the system it names", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: HOME, waitAtHome: true }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  const order = (extra) => h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", ...extra });
  assert.equal(order({ beltID: BELT }).errorMsg, "PLAYER_CORP_OP_STAGING_INVALID", "BELT is not in the waiting op's system");
  assert.equal(order({ beltID: HOME_BELT, solarSystemID: STAGING }).errorMsg, "PLAYER_CORP_OP_STAGING_INVALID");
  // Standby, haul and escort keep them docked.
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "standby" }).success, true);
  assert.ok(Object.values(h.ops.getOp(CORP, op.opID).attendees).every((entry) => entry.state === "docked"));
  // A belt in the home system: undock and warp, no jumps.
  assert.equal(order({ beltID: HOME_BELT }).success, true);
  const current = h.ops.getOp(CORP, op.opID);
  assert.ok(Object.values(current.attendees).every((entry) => entry.arrivesAtMs === h.now() + UNDOCK_MS + WARP_MS));
});

test("a running mining op sent to a belt in another system flies there and mines there", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running");
  const moved = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: HOME_BELT, solarSystemID: HOME });
  assert.equal(moved.success, true);
  let current = h.ops.getOp(CORP, op.opID);
  assert.deepEqual(current.staging, { solarSystemID: HOME, beltID: HOME_BELT });
  const leg = 2 * JUMP_MS + WARP_MS;
  for (const entry of Object.values(current.attendees)) {
    assert.equal(entry.state, "travelling");
    assert.equal(entry.arrivesAtMs, h.now() + leg);
    assert.equal(entry.jumps, 0, "home is where they now are");
  }
  h.advance(leg);
  current = h.ops.getOp(CORP, op.opID);
  assert.ok(Object.values(current.attendees).every((entry) => entry.state === "staged"));
});

test("recalling a waiting op closes it at once: nobody left the station", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: HOME, waitAtHome: true }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.ops.recall({ ...request, opID: op.opID });
  assert.equal(h.ops.getOp(CORP, op.opID), null);
  assert.equal(h.simulation.ended.length, 3);
});

test("members sent home from a waiting op leave it at once", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: HOME, waitAtHome: true }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  const sent = h.ops.sendHome({ ...request, opID: op.opID, characterIDs: [2129000001] });
  assert.equal(sent.success, true);
  h.advance(0);
  assert.equal(h.ops.opOf(2129000001), null);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "rallying", "the rest still wait");
});

test("squad orders are saved on the op and forwarded to live squads", () => {
  const sent = [];
  const squads = { isLive: () => true, orderSquad: (op, squadID, order) => { sent.push({ squadID, order }); return { success: true, data: { applied: 1 } }; } };
  const h = harness({ squads });
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  const ordered = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", targetID: 777 });
  assert.equal(ordered.success, true);
  assert.equal(sent[0].order.targetID, 777);
  assert.equal(h.ops.getOp(CORP, op.opID).squads.miner.order.targetID, 777);
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "dance" }).errorMsg, "PLAYER_CORP_OP_ORDER_INVALID");
});

test("a restart rebuilds the attendee index and queue from the rows", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.ops.stop();
  const started = h.ops.start();
  assert.equal(started.data.open, 1);
  assert.equal(started.data.attending, 3);
  assert.equal(h.ops.opOf(2129000001).opID, op.opID);
});

test("work count: one pass over a due op reads only that corp's row", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.reads.ops = 0;
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  assert.ok(h.reads.ops <= 3, `read ${h.reads.ops} ops rows`);
});

test("members who land home before the others are released at their own arrival, each once the op closes", () => {
  const h = harness();
  // Lives at staging: no jumps out or back.
  h.addMember(2129000005, "miner", VENTURE, { homeSystemID: STAGING });
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  // The member who lives at staging is docked at the rally point until the go
  // order; the rest of the squad has already staged.
  assert.equal(h.ops.getOp(CORP, op.opID).status, "rallying");
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  h.advance(UNDOCK_MS + WARP_MS);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running");
  h.ops.recall({ ...request, opID: op.opID });
  const recalledAt = h.now();

  h.advance(UNDOCK_MS + WARP_MS);
  const early = h.simulation.ended.filter((entry) => entry.id === 2129000005);
  assert.equal(early.length, 1, "the local member is released as soon as it docks");
  assert.equal(early[0].atMs, recalledAt + UNDOCK_MS + WARP_MS);
  assert.equal(h.ops.opOf(2129000005), null);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "returning", "the others are still on their way");
  assert.ok(!h.simulation.ended.some((entry) => entry.id === 2129000001));

  h.advance(2 * JUMP_MS);
  assert.equal(h.ops.getOp(CORP, op.opID), null, "closed once everyone is home");
  const released = new Set(h.simulation.ended.map((entry) => entry.id));
  assert.deepEqual([...released].sort(), [2129000001, 2129000002, 2129000003, 2129000005]);
  for (const id of released) assert.equal(h.ops.opOf(id), null);
  // A later op can take them again.
  const next = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  assert.equal(h.ops.eligibility(CORP, next.opID).attending.length, 4);
});

test("an ambiguous corp hangar grant retries on the same receipt and deposits the ore once", () => {
  const h = harness({
    depositResult: (_request, count) => (count === 1
      ? { success: false, ambiguous: true, errorMsg: "ITEM_GRANT_AMBIGUOUS" }
      : { success: true, data: { officeID: 284, flagID: 115 } }),
  });
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  // The squad waits for the go order; that order starts the ore clock.
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  h.advance(CHUNK_MS);
  h.ops.recall({ ...request, opID: op.opID });
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  const waiting = h.ops.getOp(CORP, op.opID);
  assert.equal(waiting.status, "returning");
  assert.equal(waiting.deposit.done, false);
  assert.equal(h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports.length, 0);

  h.advance(60 * 1000);
  assert.equal(h.ops.getOp(CORP, op.opID), null);
  assert.equal(h.deposits.length, 2);
  assert.equal(h.deposits[0].key, h.deposits[1].key, "the retry reuses the drop key");
  const report = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports[0];
  assert.equal(report.deposit.delivered, true);
  h.advance(10 * 60 * 1000);
  assert.equal(h.deposits.length, 2, "nothing deposits twice");
});

test("cold all-home mining waits for the next deadline when the final report write is refused", () => {
  const attempts = [];
  const released = [];
  const rejectReport = row => {
    if (row.reports.length === 0) return false;
    attempts.push(h.now());
    return attempts.length <= 2;
  };
  const h = harness({ refuseWrite: rejectReport, releaseReceipt: key => released.push(key) });
  const { op } = h.ops.create({ ...request, stagingSystemID: STAGING }).data;
  const command = { ...request, opID: op.opID };
  const key = `pco:${op.opID}:ore`;
  const travel = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;
  const minute = 60 * 1000;
  assert.equal(h.ops.callOp(command).success, true);
  h.advance(travel);
  // The squad waits for the go order; that order starts the ore clock.
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  h.advance(CHUNK_MS);
  assert.equal(h.ops.recall(command).success, true);

  // Before the crash the ore and payout had already settled and everyone was home.
  const readyAt = h.now();
  const ready = h.ops.getOp(CORP, op.opID);
  const [pilot] = Object.values(ready.attendees);
  const units = ready.ore[1230];
  assert.ok(units > 0);
  const valueCents = units * 2000;
  const gross = valueCents / 100;
  const cut = gross / 4;
  const paid = { termsVersion: 2, proceedsKind: "ore_appraisal", done: true, total: gross,
    operatingCosts: 0, profit: gross, sharePercent: 25, pilotPool: cut,
    memberShares: { [pilot.characterID]: cut }, membersPaid: [String(pilot.characterID)] };
  h.editSavedOp(op.opID, saved => {
    for (const attendee of Object.values(saved.attendees)) {
      attendee.state = "home";
      attendee.homeAtMs = readyAt;
    }
    saved.payoutTermsVersion = 2;
    saved.oreAppraisalTerms = 1;
    saved.oreAppraisal = { totalCents: valueCents, byType: { 1230: { quantity: units, valueCents } } };
    saved.deposit = { done: true, delivered: true, officeID: 284, flagID: 115, receiptKey: key };
    saved.payment = paid;
  });
  assert.equal(h.ops.prepare().success, true);
  assert.equal(h.ops.resume().success, true);
  assert.deepEqual(attempts, [readyAt], "startup yields after the first refusal");
  assert.equal(h.ops.getOp(CORP, op.opID).deposit.receiptKey, key);
  assert.deepEqual(h.ops.getOp(CORP, op.opID).payment, paid);
  assert.deepEqual(released, []);

  h.advance(minute - 1);
  assert.deepEqual(attempts, [readyAt]);
  h.advance(1);
  assert.deepEqual(attempts, [readyAt, readyAt + minute]);
  assert.deepEqual(released, [], "a second refusal still retains the receipt");
  h.advance(minute);
  assert.deepEqual(attempts, [readyAt, readyAt + minute, readyAt + 2 * minute]);
  h.advance(5 * minute);
  assert.equal(h.ops.getOp(CORP, op.opID), null);
  const reports = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports;
  assert.equal(reports.length, 1);
  assert.equal(reports[0].opID, op.opID);
  assert.equal(reports[0].ore[0].quantity, units);
  assert.deepEqual(reports[0].payment.memberShares, paid.memberShares);
  assert.deepEqual(released, [key]);
  assert.equal(h.deposits.length, 0, "the acknowledged drop is reused without another call");
});

test("ordinary mining recall retries its refused report with the original drop key", () => {
  const attempts = [];
  const released = [];
  const grants = new Set();
  const dropKey = drop => drop.key ?? drop.receiptKey;
  const h = harness({
    refuseWrite(row) {
      if (row.reports.length === 0) return false;
      attempts.push(h.now());
      return attempts.length === 1;
    },
    depositResult(drop) {
      grants.add(dropKey(drop));
      return { success: true, data: { officeID: 284, flagID: 115 } };
    },
    releaseReceipt: key => released.push(key),
  });
  const { op } = h.ops.create({ ...request, stagingSystemID: STAGING }).data;
  const command = { ...request, opID: op.opID };
  const key = `pco:${op.opID}:ore`;
  const travel = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;
  assert.equal(h.ops.callOp(command).success, true);
  h.advance(travel);
  // The squad waits for the go order; that order starts the ore clock.
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  h.advance(CHUNK_MS);
  const ore = h.ops.getOp(CORP, op.opID).ore[1230];
  assert.ok(ore > 0);
  assert.equal(h.ops.recall(command).success, true);
  h.advance(travel);
  const readyAt = h.now();
  assert.deepEqual(attempts, [readyAt]);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "returning");
  assert.deepEqual(released, []);
  h.advance(60 * 1000 - 1);
  assert.deepEqual(attempts, [readyAt]);
  h.advance(1);
  assert.deepEqual(attempts, [readyAt, readyAt + 60 * 1000]);
  assert.deepEqual(h.deposits.map(dropKey), [key, key]);
  assert.deepEqual([...grants], [key]);
  assert.deepEqual(released, [key]);
  const [report] = h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports;
  assert.equal(report.ore[0].quantity, ore);
  assert.equal(h.ops.getOp(CORP, op.opID), null);
});

test("a draft is cancelled outright; a called op closing goes home first", () => {
  const h = harness();
  const draft = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  const cancelled = h.ops.closeOp({ ...request, opID: draft.opID });
  assert.equal(cancelled.data.op.status, "cancelled");
  assert.equal(h.ops.getOp(CORP, draft.opID), null);
  assert.equal(h.simulation.begun.length, 0);

  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(UNDOCK_MS);
  assert.equal(h.ops.closeOp({ ...request, opID: op.opID }).data.op.status, "returning");
  assert.equal(h.ops.closeOp({ ...request, opID: op.opID }).data.closing, true);
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).errorMsg, "PLAYER_CORP_OP_WRONG_STATUS");
});

test("a scheduled op calls itself when its time comes", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  assert.equal(h.ops.scheduleOp({ ...request, opID: op.opID, atMs: h.now() - 1 }).errorMsg, "PLAYER_CORP_OP_TIME_INVALID");
  h.ops.scheduleOp({ ...request, opID: op.opID, atMs: h.now() + 30 * 60 * 1000 });
  h.advance(29 * 60 * 1000);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "scheduled");
  h.advance(60 * 1000);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "rallying");
  assert.equal(h.simulation.begun.length, 3);
});

test("the player moves a member to another slot, within the slot's size", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, slots: { miner: 5, hauler: 1, escort: 0 } }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2129000001, fleetRole: "dance" }).errorMsg, "PLAYER_CORP_OP_ROLE_INVALID");
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2129000001, fleetRole: "dps" }).errorMsg, "PLAYER_CORP_OP_SLOT_FULL");
  const moved = h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2129000001, fleetRole: "hauler" });
  assert.equal(moved.success, true);
  assert.equal(moved.data.op.attendees[2129000001].squadID, "hauler");
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2129000002, fleetRole: "hauler" }).errorMsg, "PLAYER_CORP_OP_SLOT_FULL");
});

test("a member who leaves the corporation leaves its op, and a squad moves only between staging belts", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.ops.onMemberDeparted({ characterID: 2129000002 });
  assert.equal(h.ops.getOp(CORP, op.opID).attendees[2129000002].state, "left");
  assert.equal(h.ops.opOf(2129000002), null);
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: 40009999 }).errorMsg, "PLAYER_CORP_OP_STAGING_INVALID");
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "standby" }).success, true);
  assert.equal(h.ops.orderSquad({ ...request, requestedByCharacterID: 1, opID: op.opID, squadID: "miner", order: "mine" }).errorMsg, "PLAYER_CORP_CEO_REQUIRED");
});

test("/corpmember op drives the same ops", () => {
  const { executeOpsCommand } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpsCommand"));
  const h = harness();
  const context = { ops: h.ops, corporationID: CORP, characterID: CEO, systemID: STAGING };
  const created = executeOpsCommand(["create", "here", "Veld", "run"], context);
  assert.equal(created.success, true, created.message);
  assert.match(created.message, /Drafted 98000001-1 "Veld run"/);
  assert.match(executeOpsCommand(["who", "1"], context).message, /attends: Member 2129000001/);
  assert.match(executeOpsCommand(["call", "1"], context).message, /rallying\. 3 member\(s\) answered/);
  assert.match(executeOpsCommand(["squad", "1", "miner", "standby"], context).message, /rallying/);
  h.advance(UNDOCK_MS);
  assert.match(executeOpsCommand(["recall", "1"], context).message, /returning/);
  // Closing a draft cancels it.
  const quick = executeOpsCommand(["create", "here"], context);
  assert.equal(quick.success, true);
  assert.match(executeOpsCommand(["close", "2"], context).message, /^98000001-2 is cancelled/);
  assert.equal(executeOpsCommand(["call", "9"], context).success, false);
});

// ---- the squads adapter (playerCorpOpSquads.js) over a fake engine ----

const { createOpSquads, OPERATOR_KIND, ROW_SOURCE_KEY } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpSquads"));

const BADGER = 648;
const ROCK = 500001;
const OTHER_BELT = 40009002;

function squadHarness() {
  const entities = new Map([
    [BELT, { itemID: BELT, kind: "asteroidBelt", position: { x: 0, y: 0, z: 0 } }],
    [OTHER_BELT, { itemID: OTHER_BELT, kind: "asteroidBelt", position: { x: 9e9, y: 0, z: 0 } }],
    [ROCK, { itemID: ROCK, kind: "asteroid", position: { x: 1000, y: 0, z: 0 } }],
  ]);
  const scene = { systemID: STAGING, sessions: new Map(), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  const calls = { spawn: [], orders: [], collect: [], destroy: [], reserve: [], release: [], credited: [], lost: [], losses: [], registered: [] };
  const clock = { ms: 1_000_000 };
  let nextEntity = 9_000_001;
  let nextFleet = 77;
  const fleets = new Map();
  const miningOps = {
    spawnManagedIndustrialMiningCrew(sceneArg, options) {
      calls.spawn.push(options);
      const fleetID = nextFleet++;
      const memberBindings = options.roster.map((member) => {
        const entityID = nextEntity++;
        entities.set(entityID, { itemID: entityID, kind: "ship", position: { x: 0, y: 0, z: 0 } });
        return { memberID: member.memberID, entityID, role: member.role };
      });
      fleets.set(fleetID, { options, entityIDs: memberBindings.map((binding) => binding.entityID) });
      return { success: true, data: { fleetRecord: { fleetID }, memberBindings } };
    },
    setManagedCrewShipOrders(fleetID, entityIDs, order, owner) {
      calls.orders.push({ fleetID, entityIDs, order, owner });
      return { success: true, data: { kind: order.kind, entityIDs, skippedIDs: [] } };
    },
    collectManagedFleetOre(sceneArg, fleetID, options) {
      calls.collect.push({ fleetID, options });
      const fleet = fleets.get(fleetID);
      return { success: true, data: { holds: [], jetcans: [{ minerEntityID: fleet.entityIDs[0], lines: [{ typeID: 1230, units: 50 }] }] } };
    },
    destroyManagedMiningFleetsByOwner(owner) {
      calls.destroy.push(owner);
      for (const fleet of fleets.values()) for (const id of fleet.entityIDs) entities.delete(id);
      fleets.clear();
      return { success: true };
    },
  };
  const op = {
    opID: `${CORP}-1`,
    corporationID: CORP,
    status: "running",
    staging: { solarSystemID: STAGING, beltID: BELT },
    squads: {
      miner: { squadID: "miner", order: { kind: "mine", beltID: BELT } },
      hauler: { squadID: "hauler", order: { kind: "haul" } },
    },
    attendees: {
      2129000001: { characterID: 2129000001, name: "Miner", shipTypeID: VENTURE, state: "staged", squadID: "miner" },
      2129000002: { characterID: 2129000002, name: "Hauler", shipTypeID: BADGER, state: "staged", squadID: "hauler" },
    },
  };
  const ops = {
    listCalledOps: () => [JSON.parse(JSON.stringify(op))],
    creditLiveOre: (corporationID, opID, byCharacter) => { calls.credited.push({ corporationID, opID, byCharacter }); return { success: true }; },
    markLost: (corporationID, opID, characterID) => { calls.lost.push(characterID); op.attendees[characterID].state = "lost"; return { success: true }; },
  };
  const doctrine = (doctrineID, shipTypeID, hullName) => ({ doctrineID, shipTypeID, hullName, role: "miner", modules: [], charges: [] });
  const squads = createOpSquads({
    ladders: {
      isAvailable: () => true,
      listHullDoctrines: () => [
        { doctrine: doctrine("venture_v1", VENTURE, "Venture"), careerRole: "miner" },
        { doctrine: doctrine("badger_v1", BADGER, "Badger"), careerRole: "hauler" },
      ],
    },
    miningOps,
    getScene: (systemID) => (systemID === STAGING ? scene : null),
    registry: { registerRuntimeNpcRowSource: (source) => { calls.registered.push(source); return { success: true }; } },
    physicalBudget: {
      reserve: (request) => { calls.reserve.push(request); return { success: true, reason: "RESERVED" }; },
      release: (reservationID) => calls.release.push(reservationID),
    },
    getCorporationRecord: () => ({ allianceID: 0, ceoID: CEO }),
    recordLoss: (request) => calls.losses.push(request),
    setRepeating: () => ({ fake: true }),
    clearRepeating: () => {},
    now: () => clock.ms,
  });
  return { squads, ops, op, scene, entities, calls, clock };
}

test("op squads come on grid only for an observer, as the members themselves, with one budget reservation", () => {
  const s = squadHarness();
  s.squads.attach(s.ops);
  assert.equal(s.calls.registered.length, 1);
  assert.equal(s.calls.registered[0].key, ROW_SOURCE_KEY);
  const profiles = s.calls.registered[0].getRows("npcProfiles");
  assert.deepEqual(profiles.map((row) => row.miningRole), ["miner", "hauler"]);
  assert.ok(s.calls.registered[0].getRows("npcLoadouts").every((row) => row.governance.enabled === true));

  s.squads.poll();
  assert.equal(s.calls.spawn.length, 0, "nobody watching: the op stays virtual");

  s.scene.sessions.set(1, {});
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 1);
  const spawned = s.calls.spawn[0];
  assert.equal(spawned.operatorKind, OPERATOR_KIND);
  assert.equal(spawned.operatorID, s.op.opID);
  assert.equal(spawned.targetShipID, BELT);
  assert.deepEqual(spawned.roster.map((member) => [member.memberID, member.role]), [["2129000001", "miner"], ["2129000002", "hauler"]]);
  assert.ok(spawned.roster.every((member) => member.pilotIdentity.corporationID === CORP));
  assert.ok(spawned.roster.every((member) => !member.livingUniverseActorID), "no capsuleer-recovery actor: it would refuse the stand-down");
  assert.equal(spawned.roster[0].pilotIdentity.characterID, 2129000001);
  assert.equal(s.calls.reserve.length, 1);
  assert.equal(s.calls.reserve[0].shipCount, 2);
  assert.equal(s.squads.isLive(s.op), true);
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 1, "bound members are not spawned twice");
});

// The engine keeps a crew on its belt while its employer's own ship is on grid,
// and finds the employer by createdByCharacterID. Without it the corporation ID
// stands in, nobody matches, and a belt rat in scan range parks the op at its
// warp origin for good.
test("op squads answer to the CEO, so the CEO on grid holds them on the belt", () => {
  const s = squadHarness();
  s.squads.attach(s.ops);
  s.scene.sessions.set(1, {});
  s.squads.poll();
  assert.equal(s.calls.spawn[0].createdByCharacterID, CEO);
});

test("an op with no belt yet stays off grid", () => {
  const s = squadHarness();
  s.squads.attach(s.ops);
  s.scene.sessions.set(1, {});
  s.op.staging.beltID = null;
  s.op.squads.miner.order = { kind: "mine", beltID: null };
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 0);
  assert.equal(s.squads.describe(s.op).error || null, null, "no belt is not a spawn failure");
});

test("a squad takes a rock, delivered ore reaches the op, and the hulls stand down with their jetcans when the observer leaves", () => {
  const s = squadHarness();
  s.squads.attach(s.ops);
  s.scene.sessions.set(1, {});
  s.squads.poll();
  const live = s.squads.describe(s.op);
  const minerEntity = live.ships.find((ship) => ship.characterID === 2129000001).entityID;
  const haulerEntity = live.ships.find((ship) => ship.characterID === 2129000002).entityID;

  const ordered = s.squads.orderSquad(s.op, "miner", { kind: "mine", targetID: ROCK });
  assert.equal(ordered.success, true);
  assert.equal(ordered.data.applied, 1);
  assert.deepEqual(s.calls.orders[0].entityIDs, [minerEntity]);
  assert.deepEqual(s.calls.orders[0].order, { kind: "mine", targetID: ROCK });
  assert.deepEqual(s.calls.orders[0].owner.operatorKind, OPERATOR_KIND);
  assert.equal(s.squads.orderSquad(s.op, "miner", { kind: "mine", targetID: BELT }).errorMsg, "PLAYER_CORP_OP_TARGET_NOT_ROCK");
  const perShip = s.squads.shipOrder(s.op, { ships: [minerEntity, 123], order: "stop" });
  assert.deepEqual(perShip.data.entityIDs, [minerEntity], "only the op's own hulls take a ship order");
  assert.equal(s.squads.shipOrder(s.op, { ships: [123], order: "stop" }).errorMsg, "PLAYER_CORP_OP_SHIPS_NOT_FOUND");

  // The hauler's delivery goes to the op, not to LU stock.
  s.calls.spawn[0].onOreDelivered({ sourceEntityID: haulerEntity, lines: [{ typeID: 1230, units: 400 }] });
  s.squads.poll();
  assert.deepEqual(s.calls.credited[0].byCharacter, { 2129000002: { ore: [{ typeID: 1230, quantity: 400 }] } });

  s.scene.sessions.clear();
  s.squads.poll();
  assert.equal(s.calls.collect.length, 1);
  assert.equal(s.calls.destroy.length, 1);
  assert.equal(s.calls.destroy[0].operatorID, s.op.opID);
  assert.deepEqual(s.calls.release, [s.calls.reserve[0].reservationID]);
  assert.equal(s.squads.isLive(s.op), false);
  assert.deepEqual(s.calls.credited[1].byCharacter, { 2129000001: { ore: [{ typeID: 1230, quantity: 50 }] } }, "the miner's jetcan is credited to it");
});

test("a queued mining recall prevents fresh materialization after the paid cohort returns its ore", () => {
  const h = squadHarness();
  h.squads.attach(h.ops);
  h.scene.sessions.set(1, {});
  h.squads.poll();
  assert.equal(h.calls.spawn.length, 1);

  h.op.returnAfterCondition = { why: "Recalled", retryAtMs: h.clock.ms + 60000 };
  h.squads.standDown(h.op);
  assert.equal(h.squads.isLive(h.op), false);
  h.squads.poll();
  assert.equal(h.calls.spawn.length, 1);
});

test("a member hull profile is passive, whatever its role", () => {
  const s = squadHarness();
  s.squads.attach(s.ops);
  const profiles = s.calls.registered[0].getRows("npcProfiles");
  assert.ok(profiles.every((row) => row.behaviorProfileID === "npc_passive_idle"));
});

test("a hull that leaves the scene without a wreck is restaged, not lost, and comes back after the retry delay", () => {
  const s = squadHarness();
  s.squads.attach(s.ops);
  s.scene.sessions.set(1, {});
  s.squads.poll();
  const minerEntity = s.squads.describe(s.op).ships.find((ship) => ship.characterID === 2129000001).entityID;
  s.entities.delete(minerEntity);
  s.squads.poll();
  assert.deepEqual(s.calls.lost, []);
  assert.deepEqual(s.calls.losses, []);
  assert.equal(s.calls.spawn.length, 1, "no respawn inside the retry delay");
  s.clock.ms += 31 * 1000;
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 2);
  assert.deepEqual(s.calls.spawn[1].roster.map((member) => member.memberID), ["2129000001"]);
});

test("a late hauler with no miner to fly with brings the op back on grid as one batch, with its ore", () => {
  const s = squadHarness();
  s.squads.attach(s.ops);
  s.scene.sessions.set(1, {});
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 1);
  s.op.attendees[2129000003] = { characterID: 2129000003, name: "Late", shipTypeID: BADGER, state: "staged", squadID: "hauler" };
  s.squads.poll();
  assert.equal(s.calls.destroy.length, 1, "the first batch comes off grid");
  assert.equal(s.calls.collect.length, 1, "with its jetcans");
  assert.equal(s.calls.spawn.length, 2);
  assert.deepEqual(s.calls.spawn[1].roster.map((member) => member.memberID), ["2129000001", "2129000002", "2129000003"]);
  assert.deepEqual(s.calls.credited[0].byCharacter, { 2129000001: { ore: [{ typeID: 1230, quantity: 50 }] } });
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 2, "then it holds");
});

test("a mine order on another belt moves the op there, and a hull destroyed with a wreck is a loss on the op", () => {
  const s = squadHarness();
  s.squads.attach(s.ops);
  s.scene.sessions.set(1, {});
  s.squads.poll();
  const moved = s.squads.orderSquad(s.op, "miner", { kind: "mine", beltID: OTHER_BELT });
  assert.equal(moved.data.movedToBelt, OTHER_BELT);
  assert.equal(s.calls.destroy.length, 1);
  s.op.squads.miner.order = { kind: "mine", beltID: OTHER_BELT };
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 2);
  assert.equal(s.calls.spawn[1].targetShipID, OTHER_BELT);

  const minerEntity = s.squads.describe(s.op).ships.find((ship) => ship.characterID === 2129000001).entityID;
  s.entities.delete(minerEntity);
  s.entities.set(9_500_001, { itemID: 9_500_001, kind: "wreck", launcherID: minerEntity, position: { x: 0, y: 0, z: 0 } });
  s.squads.poll();
  assert.deepEqual(s.calls.lost, [2129000001]);
  assert.deepEqual(s.calls.losses, [{ characterID: 2129000001, solarSystemID: STAGING, key: `op:${s.op.opID}:2129000001` }]);
  assert.equal(s.calls.spawn.length, 2, "a lost member is not respawned");
});

// ---- runtime NPC row sources (npcCatalogRegistry) ----

const reference = require("./helpers/referenceData").linkReferenceData();

test("a runtime NPC row source bumps the revision and cannot take a static key", () => {
  const registry = require(path.join(__dirname, "..", "src", "space", "npc", "governance", "npcCatalogRegistry"));
  const before = registry.getRuntimeRowSourceRevision();
  const staticKey = registry.NPC_ROW_SOURCES[0].key;
  assert.equal(registry.registerRuntimeNpcRowSource({ key: staticKey, getRows: () => [] }).errorMsg, "NPC_ROW_SOURCE_KEY_TAKEN");
  assert.equal(registry.registerRuntimeNpcRowSource({ key: "x" }).errorMsg, "NPC_ROW_SOURCE_INVALID");
  assert.equal(registry.registerRuntimeNpcRowSource({ key: "testRuntimeRows", getRows: () => [] }).success, true);
  assert.equal(registry.getRuntimeRowSourceRevision(), before + 1);
  assert.equal(registry.unregisterRuntimeNpcRowSource("testRuntimeRows"), true);
  assert.equal(registry.getRuntimeRowSourceRevision(), before + 2);
  assert.equal(registry.unregisterRuntimeNpcRowSource("testRuntimeRows"), false);
  assert.equal(registry.getRuntimeRowSourceRevision(), before + 2);
});

// collectNpcRows reads every static source, and those author hulls by item name.
test("a runtime NPC row source joins after the static sources and leaves when unregistered", { skip: reference.available ? false : reference.reason }, () => {
  const registry = require(path.join(__dirname, "..", "src", "space", "npc", "governance", "npcCatalogRegistry"));
  const row = { profileID: "test_runtime_profile" };
  registry.registerRuntimeNpcRowSource({ key: "testRuntimeRows", getRows: (table) => (table === "npcProfiles" ? [row] : []) });
  try {
    const sources = registry.collectNpcRows("npcProfiles");
    assert.equal(sources[sources.length - 1].key, "testRuntimeRows");
    assert.deepEqual(sources[sources.length - 1].rows, [row]);
  } finally {
    registry.unregisterRuntimeNpcRowSource("testRuntimeRows");
  }
  assert.ok(!registry.collectNpcRows("npcProfiles").some((source) => source.key === "testRuntimeRows"));
});

test("a corp's [Auto Corp] hulls become NPC profiles the engine resolves with no bounty, and its haulers carry a tractor beam on ops", { skip: reference.available ? false : reference.reason }, () => {
  // #485: was "every career hull becomes an NPC profile ..."; the hulls are
  // the corp's own fits now, so two fixed [Auto Corp] fits stand in.
  const doctrineAuthoring = require(path.join(__dirname, "..", "src", "space", "npc", "governance", "doctrineAuthoring"));
  const registry = require(path.join(__dirname, "..", "src", "space", "npc", "governance", "npcCatalogRegistry"));
  const npcData = require(path.join(__dirname, "..", "src", "space", "npc", "npcData"));
  const { buildNpcEntityIdentity } = require(path.join(__dirname, "..", "src", "space", "npc", "npcPresentation"));
  // As careers/corpLadders defines a rung's fit: player_corp_career_<corp>_<key>_<step>_f<fittingID>.
  const fits = [
    { careerRole: "miner", doctrine: doctrineAuthoring.defineDoctrine({
      doctrineID: `player_corp_career_${CORP}_miner_1_f901`, role: "miner", equipmentBand: "standard",
      hull: "Venture", modules: ["Miner I x2"],
    }) },
    { careerRole: "industrialist", doctrine: doctrineAuthoring.defineDoctrine({
      doctrineID: `player_corp_career_${CORP}_industrialist_1_f902`, role: "hauler", equipmentBand: "standard",
      hull: "Badger", modules: ["Expanded Cargohold I x2"],
    }) },
  ];
  const asked = [];
  const ladders = {
    isAvailable: () => true,
    listHullDoctrines: (corporationID) => { asked.push(corporationID); return corporationID === CORP ? fits : []; },
  };
  const squads = createOpSquads({
    members: {},
    ladders,
    miningOps: {},
    getScene: () => null,
    doctrineAuthoring,
    registry,
    ops: { listCalledOps: () => [{ corporationID: CORP, opID: `${CORP}-1` }] },
  });
  try {
    const registered = squads.registerProfiles();
    assert.equal(registered.success, true, registered.errorMsg);
    assert.equal(registered.data.profiles, 2);
    assert.deepEqual(asked, [CORP], "rows are built for the corp with a called op");
    const tractor = doctrineAuthoring.itemTypeIDByName("Small Tractor Beam I", "test");
    for (const entry of fits) {
      const profile = npcData.getNpcProfile(`player_corp_member_${entry.doctrine.doctrineID}`);
      assert.ok(profile, `${entry.doctrine.hullName} has no profile`);
      assert.equal(profile.shipTypeID, entry.doctrine.shipTypeID);
      assert.equal(profile.bounty, 0);
      assert.equal(buildNpcEntityIdentity({ profile }).bounty, 0, `${entry.doctrine.hullName} would carry a bounty`);
      assert.equal(profile.miningRole, entry.careerRole === "miner" ? "miner" : "hauler");
      const loadout = npcData.getNpcLoadout(profile.loadoutID);
      assert.equal(loadout.governance.enabled, true);
      const hasTractor = loadout.modules.some((module) => module.typeID === tractor);
      assert.equal(hasTractor, entry.careerRole === "industrialist",
        `${entry.doctrine.hullName}: only the hauler flies ops with a tractor beam`);
    }
  } finally {
    registry.unregisterRuntimeNpcRowSource(ROW_SOURCE_KEY);
  }
});

test("calling an op judges a member by its ship's fit skills, not the plans' skills", () => {
  const planSkill = { typeID: 9999, level: 1 };
  const fitSkill = { typeID: 3386, level: 3 };
  const rungWith = (fitRequirements) => ({ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [],
    fit: { fittingID: 1, name: "f" }, requirements: [planSkill, ...fitRequirements], fitRequirements });
  const refusedFor = (fitRequirements, pilotSkills) => {
    const h = harness({ ladder: { miner: [rungWith(fitRequirements)], combat: [] }, pilotSkills });
    const op = h.ops.create({ ...request, stagingSystemID: STAGING, slots: { miner: 2 } }).data.op;
    const refused = h.ops.eligibility(CORP, op.opID).refused;
    return refused.filter((entry) => /cannot fly/.test(entry.reason)).map((entry) => entry.characterID);
  };
  // A plan skill is missing but the fit's are held: nobody is refused.
  assert.deepEqual(refusedFor([fitSkill], [{ typeID: 3386, level: 3 }]), []);
  // The fit's own skills are missing: its miners are refused.
  assert.deepEqual(refusedFor([fitSkill], []).sort(), [2129000001, 2129000002]);
  // A fit that needs no skills is flown by a pilot with none.
  assert.deepEqual(refusedFor([], []), []);
});

// ---- P5 ops fixes (17 Dec): B1 bound, B2 hung repair, B3 gate line. Owner rule: never give up after a charge. ----
const FIVE_DAYS = 5 * 24 * 3_600_000;
const MIN = 60_000;

test("P5 B3: a returning op where nobody is due logs ONE line naming the gate (departureRetryAtMs)", async () => {
  const lines = [];
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error() {} },
    deps: { repairIssuedShip: () => { throw new Error("must not be asked"); }, acknowledgeIssuedRepair: () => ({ success: true, durable: true }), moneyFlowEnabled: () => true },
  });
  const { opID, characterID } = stuckReturningOp(h, null, 5 * MIN);
  h.editSavedOp(opID, (row) => { row.attendees[characterID].departureRetryAtMs = h.now() + FIVE_DAYS; });
  h.ops.start();
  for (let i = 0; i < 4; i += 1) { h.advance(MIN); await settle(); }
  const gateLines = lines.filter((line) => line.includes("returning and nobody is due"));
  assert.equal(gateLines.length, 1, `one line, once: ${JSON.stringify(lines)}`);
  assert.match(gateLines[0], new RegExp(`${opID}.*${characterID} waits on departureRetryAtMs`));
});

test("P5 B1: 60 min past its return time, a member held only by a stale gate (no repair/ammo step ever started) is booked home with a WARN, once, nothing charged", async () => {
  const lines = [];
  let asked = 0;
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info() {}, warn: (line) => lines.push(line), error() {} },
    deps: { repairIssuedShip: () => { asked += 1; return { success: true }; }, acknowledgeIssuedRepair: () => { asked += 1; return { success: true, durable: true }; }, moneyFlowEnabled: () => true },
  });
  h.advance(3 * 3_600_000); // the fixture clock starts at 1_000_000: make room for a 2 h old return time
  const { opID, characterID } = stuckReturningOp(h, null, 2 * 3_600_000);
  h.editSavedOp(opID, (row) => { row.attendees[characterID].departureRetryAtMs = h.now() + FIVE_DAYS; });
  h.ops.start();
  for (let i = 0; i < 3; i += 1) { h.advance(MIN); await settle(); }
  const after = h.ops.getOp(CORP, opID);
  assert.ok(!after || after.status !== "returning", "the member was booked home, so the op is no longer returning: " + JSON.stringify({ status: after && after.status, lines }));
  assert.equal(asked, 0, "the repair runtime was never asked, so nothing can have been charged or moved");
  assert.equal(lines.filter((line) => line.includes("booked home, nothing was charged or moved")).length, 1, JSON.stringify(lines));
});

test("P5 B2: a repair promise that never settles is dropped after 10 min with a WARN and asked again under the SAME operation key (no second charge key)", async () => {
  const lines = [];
  const asks = [];
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info() {}, warn: (line) => lines.push(line), error() {} },
    deps: { repairIssuedShip: (op, attendee) => { asks.push(`${op.opID}:${attendee.characterID}`); return new Promise(() => {}); },
      acknowledgeIssuedRepair: () => ({ success: true, durable: true }), moneyFlowEnabled: () => true },
  });
  const { opID, characterID } = stuckReturningOp(h, null, MIN);
  h.ops.start();
  for (let i = 0; i < 5; i += 1) { h.advance(MIN); await settle(); }
  assert.equal(asks.length, 1, "asked once; the hung run holds the slot");
  for (let i = 0; i < 8; i += 1) { h.advance(MIN); await settle(); }
  assert.ok(asks.length >= 2, `the slot was dropped and the repair asked again: ${asks.length} ${JSON.stringify(lines)}`);
  assert.equal(new Set(asks).size, 1, "every ask carries the same op/character, i.e. the same repair operation id (the runtime keys its debit on it)");
  assert.equal(lines.filter((line) => line.includes("did not answer")).length, asks.length - 1, JSON.stringify(lines));
  assert.equal(h.ops.getOp(CORP, opID).attendees[characterID].state, "returning", "a started repair is never skipped");
});

test("P5 B1/B2: after the bound a member whose repair STARTED keeps its custody: WARN naming the gate, never booked home, never charged by the op", async () => {
  const lines = [];
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info() {}, warn: (line) => lines.push(line), error() {} },
    deps: { repairIssuedShip: () => new Promise(() => {}), acknowledgeIssuedRepair: () => ({ success: true, durable: true }), moneyFlowEnabled: () => true },
  });
  const { opID, characterID } = stuckReturningOp(h, null, MIN);
  h.ops.start();
  for (let i = 0; i < 75; i += 1) { h.advance(MIN); await settle(); }
  const attendee = h.ops.getOp(CORP, opID).attendees[characterID];
  assert.equal(attendee.state, "returning", "not booked home while a repair step started");
  assert.ok(attendee.homeRepair, "its repair row is untouched");
  assert.equal(attendee.homeRepair.skipped, undefined, "not skipped");
  const warns = lines.filter((line) => line.includes("a repair/ammo step already started"));
  assert.equal(warns.length, 1, JSON.stringify(lines));
  assert.match(warns[0], /custody is kept/);
});

// P7 (17 Dec): Local lists a corp member in the system of its LAST presence publish. The travelling -> staged flip
// changed the presence (presenceOf: staged = the op's system) without any publish, so op pilots stayed listed in
// their home systems' Local until the op ended. RED on dfdac5fbc: 0 publishMember calls after the flip.
test("P7: an attendee that flips travelling -> staged is republished to Local (once, no persistence)", () => {
  const published = [];
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    deps: { members: {
      listMembers: () => [], isMember: () => true, getMemberActor: () => ({ pilotSkills: [] }),
      publishMember: (characterID) => published.push(characterID),
    } },
  });
  const characterID = 2129000001;
  const { opID } = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING }).data.op;
  const at = h.now();
  const hullID = h.memberRows.get(characterID).activeHullID;
  h.editSavedOp(opID, (row) => {
    row.status = "rallying";
    row.calledAtMs = at;
    row.attendees[characterID] = { characterID, state: "travelling", joinedAtMs: at, arrivesAtMs: at + 1000, hullID, shipTypeID: VENTURE };
  });
  h.ops.start();
  published.length = 0;
  h.advance(5000);
  assert.equal(h.ops.getOp(CORP, opID).attendees[characterID].state, "staged", "the attendee arrived");
  assert.deepEqual(published, [characterID], "its Local presence is republished once, after the flip");
  h.advance(5000);
  assert.deepEqual(published, [characterID], "no flip, no republish");
});

// ---- P5 fix round 2 (Opus final 8f2fc247): F1 owner-rule guard, ammo terms, F2 log storm ----
test("P5 F1: two members whose repairs reached the runtime (post-debit wait answers) are never booked home, 75 min", async () => {
  const lines = [];
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info() {}, warn: (line) => lines.push(line), error() {} },
    deps: { repairIssuedShip: () => ({ success: false, pending: true, errorMsg: "ASSIGNED_REPAIR_ITEM_WRITE_PENDING" }),
      acknowledgeIssuedRepair: () => ({ success: true, durable: true }), moneyFlowEnabled: () => true },
  });
  const { opID, characterID } = stuckReturningOp(h, null, MIN);
  const second = 2129000002;
  const at2 = h.now() - 30_000;
  const hull2 = h.memberRows.get(second).activeHullID;
  h.editSavedOp(opID, (row) => {
    row.attendees[second] = { characterID: second, state: "returning", joinedAtMs: at2, returnArrivesAtMs: at2, hullID: hull2,
      shipTypeID: VENTURE, issuedHullItemID: 9002, homeStationID: 60003760 };
  });
  h.ops.start();
  for (let i = 0; i < 150; i += 1) { h.advance(30_000); await settle(); }
  const op = h.ops.getOp(CORP, opID);
  const states = [characterID, second].map((id) => op && op.attendees[id] && op.attendees[id].state);
  assert.deepEqual(states, ["returning", "returning"], JSON.stringify(lines.filter((l) => l.includes("booked home, nothing was charged"))));
});

for (const [name, fields] of [
  ["issuedAmmoUse saved", { issuedAmmoUse: { itemID: 9001 }, departureRetryAtMs: "FAR" }],
  ["ammoUseRetryAtMs set", { ammoUseRetryAtMs: "FAR" }],
]) {
  test(`P5 F3: a member with an ammo step started (${name}) is never booked home by the stuck bound`, async () => {
    const lines = [];
    const h = harness({
      quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
      log: { info() {}, warn: (line) => lines.push(line), error() {} },
      deps: { repairIssuedShip: () => { throw new Error("must not be asked"); }, acknowledgeIssuedRepair: () => ({ success: true, durable: true }), moneyFlowEnabled: () => true },
    });
    h.advance(3 * 3_600_000);
    const { opID, characterID } = stuckReturningOp(h, null, 2 * 3_600_000);
    h.editSavedOp(opID, (row) => {
      const far = h.now() + FIVE_DAYS;
      const patch = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v === "FAR" ? far : v]));
      Object.assign(row.attendees[characterID], patch);
      row.attendees[characterID].departureRetryAtMs ??= far;
    });
    h.ops.start();
    for (let i = 0; i < 5; i += 1) { h.advance(MIN); await settle(); }
    const attendee = h.ops.getOp(CORP, opID)?.attendees[characterID];
    assert.equal(attendee && attendee.state, "returning", JSON.stringify(lines));
    assert.equal(lines.filter((l) => l.includes("booked home, nothing was charged")).length, 0);
  });
}

test("P5 F2: a repair that keeps waiting makes ONE returning-gate line per op, not one per minute", async () => {
  const lines = [];
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    log: { info: (line) => lines.push(line), warn() {}, error() {} },
    deps: { repairIssuedShip: () => ({ success: false, pending: true, errorMsg: "ASSIGNED_REPAIR_ITEM_WRITE_PENDING" }),
      acknowledgeIssuedRepair: () => ({ success: true, durable: true }), moneyFlowEnabled: () => true },
  });
  stuckReturningOp(h, null, MIN);
  h.ops.start();
  for (let i = 0; i < 20; i += 1) { h.advance(MIN); await settle(); }
  assert.ok(lines.filter((l) => l.includes("returning and nobody is due")).length <= 1, JSON.stringify(lines));
});

// P7 cap fix (17 Dec): ops hold more than 14 members (25 per fleet batch); every flipped attendee is republished.
// RED on c249534f6: 14 publishMember calls for 20 attendees.
test("P7: 20 attendees flipping travelling -> staged in one advance are all republished", () => {
  const published = [];
  const h = harness({
    quoteMiningOre: () => null, quoteConsumedAmmo: () => null,
    deps: { members: {
      listMembers: () => [], isMember: () => true, getMemberActor: () => ({ pilotSkills: [] }),
      publishMember: (characterID) => published.push(characterID),
    } },
  });
  const ids = Array.from({ length: 20 }, (_, i) => 2129000001 + i);
  const { opID } = h.ops.create({ ...request, type: "mining", stagingSystemID: STAGING }).data.op;
  const at = h.now();
  h.editSavedOp(opID, (row) => {
    row.status = "rallying";
    row.calledAtMs = at;
    for (const characterID of ids) {
      const hullID = h.memberRows.get(characterID)?.activeHullID ?? h.memberRows.get(2129000001).activeHullID;
      row.attendees[characterID] = { characterID, state: "travelling", joinedAtMs: at, arrivesAtMs: at + 1000, hullID, shipTypeID: VENTURE };
    }
  });
  h.ops.start();
  published.length = 0;
  h.advance(5000);
  assert.equal(published.length, 20, JSON.stringify(published));
});
