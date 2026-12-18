"use strict";

require("./helpers/testEnv")();

// Ops 15-16 release (18 Dec 2026): the ops layer rows. See miningPaidClosePrior.test.js for the journal rows.
// Red on 09c04a9c1: releaseStuckOps / the wait lines do not exist, and the returning op never leaves the custody wait.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createOps, RELEASE_ALLOWLIST, CHUNK_MS, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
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
  if (options.seedSerial) rows.set(CORP, { corporationID: CORP, nextSerial: options.seedSerial, ops: {}, reports: [] });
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
    officeFor: options.officeFor,
    readDropState: options.readDropState,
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
    ops, rows, simulation, deposits, commits, reads, memberRows, addMember,
    editSavedOp: (opID, mutate) => mutate(rows.get(CORP).ops[opID]),
    advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); },
    now: () => nowMs,
  };
}


const request = { corporationID: CORP, requestedByCharacterID: CEO };
const OP15 = `${CORP}-15`;
const OP16 = `${CORP}-16`;

// Both ops mined, were recalled, and then a prior-boot paid slot holds their custody for ever (the 17 Dec state).
function stuckWorld(extra = {}) {
  const lines = [];
  const closeCalls = [];
  const closedOps = new Set();
  let stuck = false;
  let quoteImpl = () => null;
  const reports = [];
  const h = harness({
    seedSerial: 15,
    quoteMiningOre: extra.appraised ? (op, lines) => quoteImpl(op, lines) : undefined,
    store: { flushWallets: () => ({ success: true }) },
    depositResult: (req) => ({ success: true, data: { officeID: req.officeID || 284, stationID: req.officeID === 777 ? 60000777 : 60000284, flagID: 114 + (req.division || 1) } }),
    log: { info: (line) => lines.push(line), warn: (line) => lines.push("WARN " + line), error() {} },
    officeFor: (corporationID, options = {}) => (options.nearSystemID ? { officeID: 111, stationID: 60000111 } : { officeID: 777, stationID: 60000777 }),
    readDropState: extra.readDropState || (() => ({ record: null, unreadable: false })),
    recoverMiningCustody: (corporationID, opID) => (stuck && !closedOps.has(opID)
      ? { success: false, pending: true, errorMsg: "PLAYER_CORP_PAID_MINING_RECOVERY_PENDING" } : { success: true, completed: 0 }),
    deps: {
      industryDivision: () => 3,
      onReport: (report) => reports.push(report.opID),
      closePaidMining: (corporationID, opID) => {
        if (extra.closeImpl) return extra.closeImpl(h, corporationID, opID, closeCalls);
        closeCalls.push(opID);
        closedOps.add(opID);
        // the cold handoff credits the retained hull ore of the all-dropped hold ONCE into the op
        h.editSavedOp(opID, (row) => { row.ore[1230] = (row.ore[1230] || 0) + 50; });
        return { success: true, closed: [{ characterID: 2129000001, issuedHullID: 1, issuedModuleID: 2, systemID: STAGING, targetID: 3 }],
          holds: [{ characterID: 2129000001, issuedHullItemID: 1, rows: [{ typeID: 1230, quantity: 50 }] }] };
      },
      ...extra.deps,
    },
  });
  h.addMember(2129000005, "miner", VENTURE);
  h.addMember(2129000006, "miner", VENTURE);
  for (let i = 0; i < 2; i += 1) {
    const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
    if (i === 0) assert.equal(h.ops.setSlots({ ...request, opID: op.opID, slots: { miner: 3, hauler: 0, escort: 0 } }).success, true);
    const called = h.ops.callOp({ ...request, opID: op.opID });
    assert.equal(called.success, true, JSON.stringify(called));
  }
  assert.deepEqual(Object.keys(h.rows.get(CORP).ops).sort(), [OP15, OP16]);
  const travel = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;
  h.advance(travel);
  if (extra.appraised) {
    // appraisal terms (the quote is wired): no real mining here, the ore is put on the op row
    for (const opID of [OP15, OP16]) h.editSavedOp(opID, (row) => { row.ore = { 1230: 3600 }; });
  } else {
    for (const opID of [OP15, OP16]) {
      const ordered = h.ops.orderSquad({ ...request, opID, squadID: "miner", order: "mine", beltID: BELT });
      assert.equal(ordered.success, true, JSON.stringify(ordered) + JSON.stringify(h.ops.getOp(CORP, opID)));
    }
    h.advance(CHUNK_MS * 2);
  }
  for (const opID of [OP15, OP16]) assert.equal(h.ops.recall({ ...request, opID }).success, true);
  stuck = true;
  return { h, lines, closeCalls, reports, travel, setQuote: (fn) => { quoteImpl = fn; }, oreOf: (opID) => h.ops.getOp(CORP, opID)?.ore?.[1230] };
}

test("today: a returning mining op behind a prior-boot paid slot never finishes, and now says why", () => {
  const { h, lines, travel } = stuckWorld();
  for (let i = 0; i < 6; i += 1) h.advance(travel);
  assert.ok(h.ops.getOp(CORP, OP15) && h.ops.getOp(CORP, OP16), "both ops stay open: the custody wait never ends");
  assert.equal(h.deposits.length, 0, "no ore reaches the hangar");
  const waits = lines.filter((line) => line.includes(`${OP15} waits: mining custody: PLAYER_CORP_PAID_MINING_RECOVERY_PENDING`));
  assert.equal(waits.length, 1, `G2: one line, not one per minute: ${JSON.stringify(lines)}`);
});

test("no request, no release: the ops stay as they are and nothing is logged about a release", () => {
  const { h, lines, closeCalls, travel } = stuckWorld();
  h.advance(travel);
  assert.deepEqual(closeCalls, []);
  assert.equal(lines.some((line) => line.includes("release")), false);
});

test("the release closes the slots, credits the hull ore once and finishes both ops at the HQ office industry division", () => {
  const { h, lines, closeCalls, reports, travel, oreOf } = stuckWorld();
  const before = { 15: oreOf(OP15), 16: oreOf(OP16) };
  let settled = null;
  const answer = h.ops.releaseStuckOps(undefined, { onSettled: (result) => { settled = result; } });
  assert.equal(answer.success, true);
  assert.deepEqual(closeCalls.sort(), [OP15, OP16]);
  assert.equal(oreOf(OP15), before[15] + 50, "the retained hull ore is credited once");
  for (let i = 0; i < 4; i += 1) h.advance(travel);
  assert.equal(h.ops.getOp(CORP, OP15), null, "op 15 Finished");
  assert.equal(h.ops.getOp(CORP, OP16), null, "op 16 Finished");
  assert.equal(h.deposits.length, 2, "one deposit per op");
  for (const deposit of h.deposits) {
    assert.equal(deposit.officeID, 777, "pinned to the HQ office, not the office nearest to the staging system");
    assert.equal(deposit.division, 3, "the corp's industry role division");
  }
  assert.deepEqual(h.deposits.map((deposit) => deposit.key).sort(), [`pco:${OP15}:ore`, `pco:${OP16}:ore`]);
  assert.deepEqual(h.deposits.map((deposit) => deposit.items[0].quantity).sort((a, b) => a - b),
    [before[15] + 50, before[16] + 50].sort((a, b) => a - b), "everything mined, plus the hull ore, lands once");
  assert.deepEqual(reports.sort(), [OP15, OP16], "the CEO mail hook ran once per op");
  assert.ok(settled && settled.ok === true, JSON.stringify(settled));
  assert.equal(settled.expected, settled.deposited);
  assert.equal(settled.expected, before[15] + before[16] + 100);
  const text = lines.join("\n");
  assert.match(text, new RegExp(`release ${OP15} FINISHED: ore .* -> office 777 station 60000777 division 3`));
  assert.match(text, new RegExp(`release ${OP16} FINISHED`));
  assert.match(text, /release summary: .*FINISHED.*FINISHED; ore expected \d+ = deposited \d+/);
  assert.doesNotMatch(text, /ORE MISMATCH/);
  assert.match(text, new RegExp(`release ${OP15}: waits on|release ${OP15}: released`));
});

test("a second release is a no-op: absent, no second close, no second deposit", () => {
  const { h, lines, closeCalls, travel } = stuckWorld();
  h.ops.releaseStuckOps();
  for (let i = 0; i < 4; i += 1) h.advance(travel);
  assert.equal(h.deposits.length, 2);
  let settled = null;
  const again = h.ops.releaseStuckOps(undefined, { onSettled: (result) => { settled = result; } });
  assert.deepEqual(again.data.results.map((entry) => entry.state), ["absent", "absent"]);
  assert.equal(closeCalls.length, 2, "the paid slots are not closed again");
  h.advance(travel);
  assert.equal(h.deposits.length, 2, "nothing deposits twice");
  assert.ok(settled.ok === true);
  assert.match(lines.join("\n"), new RegExp(`release ${OP15}: absent \\(already finished\\)`));
});

test("an op id that is not on the allowlist is refused and its custody wait is left alone", () => {
  assert.deepEqual([...RELEASE_ALLOWLIST], [OP15, OP16]);
  const { h, lines, closeCalls, travel } = stuckWorld();
  const answer = h.ops.releaseStuckOps([`${CORP}-17`, `${CORP}-1`, "98000002-15", "garbage"]);
  assert.deepEqual(answer.data.results.map((entry) => entry.state), ["refused", "refused", "refused", "refused"]);
  assert.deepEqual(closeCalls, []);
  for (let i = 0; i < 3; i += 1) h.advance(travel);
  assert.ok(h.ops.getOp(CORP, OP15) && h.ops.getOp(CORP, OP16), "the allowlisted ops were not released by a refused request");
  assert.match(lines.join("\n"), /release 98000001-17 refused: not on the one-time allowlist/);
});

test("a refused paid-mining close holds the op: no deposit, a HELD summary and the request is kept", () => {
  const { h, lines, travel } = stuckWorld({ deps: { closePaidMining: () => ({ success: false, errorMsg: "CORP_MINING_HOLD_MISMATCH" }) } });
  let settled = null;
  h.ops.releaseStuckOps(undefined, { onSettled: (result) => { settled = result; } });
  for (let i = 0; i < 3; i += 1) h.advance(travel);
  assert.ok(h.ops.getOp(CORP, OP15));
  assert.equal(h.deposits.length, 0);
  assert.equal(settled.ok, false);
  assert.match(lines.join("\n"), /release 98000001-15 HELD: paid-mining close refused \(CORP_MINING_HOLD_MISMATCH\)/);
});

test("the ore is pinned to the HQ only when nothing was dropped yet; an earlier drop is never moved", () => {
  const { h, lines, travel } = stuckWorld({ readDropState: () => ({ record: { officeID: 555, stationID: 60000555 }, unreadable: false }) });
  h.ops.releaseStuckOps();
  for (let i = 0; i < 4; i += 1) h.advance(travel);
  assert.equal(h.deposits.length, 2);
  for (const deposit of h.deposits) assert.notEqual(deposit.officeID, 777, "no HQ pin over a drop that already happened");
  assert.match(lines.join("\n"), /already dropped at office 555 station 60000555; it is never moved/);
});

test("an unreadable drop record holds the release instead of guessing", () => {
  const { h, lines, closeCalls } = stuckWorld({ readDropState: () => ({ record: null, unreadable: true }) });
  const answer = h.ops.releaseStuckOps();
  assert.deepEqual(answer.data.results.map((entry) => entry.state), ["held", "held"]);
  assert.deepEqual(closeCalls, []);
  assert.match(lines.join("\n"), /HELD: the ore drop record cannot be read/);
});

const fs = require("node:fs");
const os = require("node:os");
const { runReleaseRequest, REQUEST_NAME } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpsRelease"));
const scratch = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "ops1516-"));

test("request file: none = nothing happens; a file runs the release once and is renamed .done when it ends well", () => {
  const dir = scratch();
  try {
    const calls = [];
    const ops = { releaseStuckOps: (ids, options) => { calls.push(ids); options.onSettled({ ok: true }); return { success: true }; } };
    assert.deepEqual(runReleaseRequest({ ops, dataRoot: dir }), { ran: false });
    assert.deepEqual(calls, []);
    fs.writeFileSync(path.join(dir, REQUEST_NAME), "98000001-15 98000001-16\n");
    assert.equal(runReleaseRequest({ ops, dataRoot: dir }).ran, true);
    assert.deepEqual(calls, [[OP15, OP16]]);
    assert.equal(fs.existsSync(path.join(dir, REQUEST_NAME)), false);
    assert.equal(fs.existsSync(path.join(dir, REQUEST_NAME + ".done")), true);
    assert.deepEqual(runReleaseRequest({ ops, dataRoot: dir }), { ran: false }, "the second boot finds no request");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("request file: a held release keeps the file for the next boot", () => {
  const dir = scratch();
  try {
    fs.writeFileSync(path.join(dir, REQUEST_NAME), "");
    const ops = { releaseStuckOps: (ids, options) => { options.onSettled({ ok: false }); return { success: true }; } };
    assert.equal(runReleaseRequest({ ops, dataRoot: dir }).ran, true);
    assert.equal(fs.existsSync(path.join(dir, REQUEST_NAME)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// F2 (Opus review 18 Dec): ops carry oreAppraisalTerms 1 and the REAL creditMiningDelivery answers PENDING on its first call
// (the quote is asynchronous). The release must pin HQ/industry BEFORE the close and treat PENDING as 'in flight'.
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("F2: with ore appraisal terms the real credit is pending first; the HQ pin comes first, the ops wait, and both finish at the HQ", async () => {
  const credits = [];
  const resumeAt = new Map(); // the saved delivery keeps its observationResumeAtMs: a retry is the same fingerprint
  const world = stuckWorld({
    appraised: true,
    closeImpl: (h, corporationID, opID) => {
      const op = h.ops.getOp(CORP, opID);
      const characterID = Number(Object.keys(op.attendees)[0]);
      const credited = h.ops.creditMiningDelivery({ corpOp: { corporationID, opID, characterID, issuedHullItemID: 5_000_000 + characterID },
        manifestID: `corp-mining:test:${opID}`, lines: [{ typeID: 1230, units: 50 }], trigger: "paid_mining_cold_handoff", observationResumeAtMs: resumeAt.get(opID) ?? (resumeAt.set(opID, h.now()), h.now()) });
      credits.push(`${opID}:${credited.success ? "ok" : credited.errorMsg}`);
      if (!credited.success) return { success: false, pending: true, errorMsg: credited.errorMsg };
      return { success: true, closed: [], holds: [{ characterID, issuedHullItemID: 5_000_000 + characterID, rows: [{ typeID: 1230, quantity: 50 }] }] };
    },
  });
  const { h, lines, travel, setQuote, oreOf } = world;
  const quoted = [];
  setQuote((op, rows) => (quoted.push(op.opID), rows).map((row) => ({ typeID: row.typeID, quantity: row.quantity, unitPrice: 10, source: "history" })));
  for (const opID of [OP15, OP16]) {
    h.editSavedOp(opID, (row) => {
      row.oreAppraisalTerms = 1;
      const [id] = Object.keys(row.attendees);
      row.attendees[id].issuedHullItemID = 5_000_000 + Number(id);
    });
  }
  const before = oreOf(OP15) + oreOf(OP16);
  let settled = null;
  h.ops.releaseStuckOps(undefined, { onSettled: (result) => { settled = result; } });
  assert.deepEqual(credits.slice(0, 2).map((entry) => entry.split(":")[1]), ["PLAYER_CORP_ORE_APPRAISAL_PENDING", "PLAYER_CORP_ORE_APPRAISAL_PENDING"],
    "the real credit is pending on its first call");
  for (const opID of [OP15, OP16]) {
    assert.equal(h.ops.getOp(CORP, opID).deposit.officeID, 777, "pinned to the HQ before the close, not after");
    assert.equal(h.ops.getOp(CORP, opID).deposit.division, 3);
  }
  assert.doesNotMatch(lines.join("\n"), /HELD/, "pending is in flight, not HELD");
  for (let i = 0; i < 6; i += 1) { await tick(); h.advance(travel); }
  assert.deepEqual(credits.filter((entry) => entry.endsWith(":ok")).sort(), [`${OP15}:ok`, `${OP16}:ok`], "the credit lands once the quote is back: quoted=" + JSON.stringify(quoted) + JSON.stringify(credits.slice(0,3)) + lines.join("\n"));
  const text = lines.join("\n");
  assert.match(text, new RegExp(`release ${OP15}: paid-mining close done`));
  assert.match(text, new RegExp(`release ${OP16}: paid-mining close done`));
  assert.doesNotMatch(text, /HELD|ORE MISMATCH/);
  for (const opID of [OP15, OP16]) {
    const deposit = h.ops.getOp(CORP, opID)?.deposit;
    assert.ok(deposit === undefined || deposit.officeID === 777, "never at the nearest office");
  }
  void before; void settled;
});

test("a close that is refused hard freezes the op: it never finishes ahead of its hold ore", async () => {
  const { h, lines, travel, closeCalls } = stuckWorld({ closeImpl: (hh, corporationID, opID, calls) => { calls.push(opID); return { success: false, errorMsg: "CORP_MINING_HOLD_MISMATCH" }; } });
  let settled = null;
  h.ops.releaseStuckOps(undefined, { onSettled: (result) => { settled = result; } });
  for (let i = 0; i < 4; i += 1) { await tick(); h.advance(travel); }
  assert.ok(h.ops.getOp(CORP, OP15) && h.ops.getOp(CORP, OP16), "both ops stay open");
  assert.equal(h.deposits.length, 0);
  assert.equal(closeCalls.length, 2, "a hard refusal is not retried every minute");
  assert.equal(settled.ok, false);
  assert.match(lines.join("\n"), /release 98000001-15 HELD: paid-mining close refused \(CORP_MINING_HOLD_MISMATCH\)/);
});

test("F5: a missing request file leaves one info line, nothing else", () => {
  const dir = scratch();
  try {
    const lines = [];
    assert.deepEqual(runReleaseRequest({ ops: { releaseStuckOps() { throw new Error("must not run"); } }, dataRoot: dir, log: { info: (l) => lines.push(l), warn: (l) => lines.push(l) } }), { ran: false });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /release request: none at /);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Op 16 custody credit (18 Dec 2026, owner option B) ----

test("custody credit: ONLY op 98000001-16 asks for it; op 15 and every other op get no option", () => {
  const seen = [];
  const { h, travel } = stuckWorld({ deps: { closePaidMining: (corporationID, opID, at, credit, options) => {
    seen.push([opID, options]);
    return { success: true, closed: [], holds: [] };
  } } });
  h.ops.releaseStuckOps();
  for (let i = 0; i < 2; i += 1) h.advance(travel);
  const byOp = Object.fromEntries(seen.map(([opID, options]) => [opID, options]));
  assert.deepEqual(byOp[OP16], { custodyExcess: "credit" });
  assert.deepEqual(byOp[OP15], {}, "op 15 never gets the custody credit");
});

test("custody credit: the credited custody figure is what the release logs and expects (rows 30 + excess)", () => {
  const { h, lines, travel, oreOf } = stuckWorld({ closeImpl: (hh, corporationID, opID, calls) => {
    calls.push(opID);
    const credited = opID === OP16 ? 150 : 50;
    hh.editSavedOp(opID, (row) => { row.ore[1230] = (row.ore[1230] || 0) + credited; });
    return { success: true, closed: [], holds: [{ characterID: 2129000001, issuedHullItemID: 1, rows: opID === OP16
      ? [{ typeID: 1230, quantity: 100 }, { typeID: 1228, quantity: 50 }] : [{ typeID: 1230, quantity: 50 }] }] };
  } });
  const before = oreOf(OP16);
  let settled = null;
  h.ops.releaseStuckOps(undefined, { onSettled: (result) => { settled = result; } });
  for (let i = 0; i < 4; i += 1) h.advance(travel);
  const text = lines.join("\n");
  assert.match(text, new RegExp(`release ${OP16}: retained hull ore of 2129000001 credited once: .*100`));
  assert.match(text, new RegExp(`release ${OP16}: paid-mining close done; op ore ${before + 150} \\(before ${before} \\+ hull ore 150\\)`), text);
  void settled; // the custody wait of this stub never clears (closeImpl bypasses the closed-op set): the finish is the NEXT BLOCKER row
});

test("NEXT BLOCKER: op 16 is 'running' with returnAfterCondition - after the close it goes returning and then finishes at the HQ", () => {
  const { h, lines, travel, closeCalls } = stuckWorld();
  // the real op-16 shape (17 Dec): the recall was deferred, the op row still says running
  h.editSavedOp(OP16, (row) => {
    row.status = "running";
    row.returnAfterCondition = { why: "PLAYER_CORP_MINING_CYCLE_PENDING", retryAtMs: 0 };
  });
  h.ops.releaseStuckOps();
  const seenStatus = new Set();
  for (let i = 0; i < 4 * Math.ceil(travel / 5000); i += 1) {
    h.advance(5000);
    const op = h.ops.getOp(CORP, OP16);
    if (op) seenStatus.add(op.status);
  }
  assert.ok(closeCalls.includes(OP16), "the close ran for op 16");
  assert.equal(h.ops.getOp(CORP, OP16), null, `op 16 finished: ${[...seenStatus]} ${lines.slice(-8).join(" | ")}`);
  assert.ok(seenStatus.has("returning"), `it passed through returning: ${[...seenStatus]}`);
  assert.equal(h.deposits.filter((deposit) => deposit.key === `pco:${OP16}:ore`).length, 1, "one deposit");
  assert.match(lines.join("\n"), new RegExp(`release ${OP16} FINISHED`));
});

// Review round 1 B1 / design r7: the REAL creditMiningDelivery (no stub) must accept the custody-credit delivery.
// Red on 865580af2 (trigger paid_mining_custody_credit -> PLAYER_CORP_ORE_DELIVERY_INVALID after the rows were debited).
test("r7 custody credit through the REAL op credit: op 16 ore +100/+50 once, holding and rows gone, a second run adds nothing", () => {
  const { world: custodyWorld, A: ORE_A, HULL: HULL_ID } = require("./helpers/custodyWorld");
  const results = [];
  let custody = null;
  const { h, lines, oreOf } = stuckWorld({ closeImpl: (hh, corporationID, opID, calls) => {
    calls.push(opID);
    if (opID !== OP16) return { success: true, closed: [], holds: [] };
    const characterID = Number(Object.keys(hh.ops.getOp(CORP, opID).attendees)[0]);
    hh.editSavedOp(opID, (row) => { row.attendees[characterID].issuedHullItemID = HULL_ID; });
    if (!custody) {
      custody = custodyWorld({ holdings: { [ORE_A]: 100, 1228: 50 },
        rows: [{ cargoID: 1, entityID: 9_400_001, ownerID: characterID, typeID: ORE_A, quantity: 30, miningRevision: 3, corpMiningHold: "h", moduleID: 0 }],
        creditFn: (delivery) => hh.ops.creditMiningDelivery(delivery) });
    }
    const hold = custody.holdFor();
    hold.corpOp = { corporationID, opID, characterID, issuedHullItemID: HULL_ID };
    const result = custody.service.recoverCompletedCorpHold(hold, hh.now(), custody.credit, { custodyExcess: "credit" });
    results.push(result);
    return result.success ? { success: true, closed: [], holds: [{ characterID, issuedHullItemID: HULL_ID, rows: result.credited || [] }] } : result;
  } });
  const before = oreOf(OP16);
  h.ops.releaseStuckOps();
  assert.equal(results[0].success, true, JSON.stringify(results[0]) + lines.slice(-4).join(" | "));
  assert.equal(oreOf(OP16), before + 100, "custody 100 of type 1230 (rows were 30), once");
  assert.equal(h.ops.getOp(CORP, OP16).ore[1228], 50, "custody 50 of type 1228 that no row had, once");
  assert.deepEqual(custody.service.getEntityHoldings(HULL_ID), {}, "the holding is gone");
  assert.deepEqual(custody.debited, [1], "the retained row was debited");
  const again = custody.service.recoverCompletedCorpHold({ ...custody.holdFor(), corpOp: { corporationID: CORP, opID: OP16, characterID: 1, issuedHullItemID: HULL_ID } },
    h.now(), custody.credit, { custodyExcess: "credit" });
  assert.equal(again.success, true);
  assert.equal(oreOf(OP16), before + 100, "a second run adds nothing");
  assert.equal(h.ops.getOp(CORP, OP16).ore[1228], 50);
});
