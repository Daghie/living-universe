"use strict";

require("./helpers/testEnv")();

// go1q 61 / owner 5 Dec 12:43: after RALLY the squad WAITS at the rally point
// until the owner gives the order from LU Command; no auto-send to the belt.
// A called mining op rallies at its staging system, and its miner squad mines
// only on the existing go order (OrderSquad with order "mine" and a belt, the
// same one the map's right-click and the window's Belt picker send).
//   W1 the squad stays at the rally point without the order (RED on e36cdeb2c,
//      where the call sends every member to the belt and mining starts alone)
//   W2 the go order sends the squad to the belt and mining starts then
//   W3 waiting has no op time limit; the session clock it does have is shown
//   W4 an on-grid squad does not spawn before the order, and spawns on it

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createOps, CHUNK_MS, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
const { createOpSquads } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpSquads"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const CORP = 98000001;
const CEO = 140000001;
const HOME = 30000142;
const STAGING = 30000144;
const BELT = 40009001;
const OTHER_BELT = 40009002;
const VENTURE = 32880;
const MERLIN = 603;
const BADGER = 648;
const CORP_WINDOW_FILE = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "corpWindow.py");

function harness(options = {}) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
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
  const schedule = options.schedule || null;
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
  };
  const ladder = {
    miner: [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }],
    combat: [{ index: 0, hullTypeID: MERLIN, modules: [], charges: [] }],
  };
  const ladders = { getLadder: (role) => ladder[role] || [], listCareers: () => Object.keys(ladder) };
  const members = {
    listMembers: () => [...memberRows.values()],
    isMember: (corporationID, characterID) => memberRows.has(Number(characterID)),
    getMemberActor: () => ({ pilotSkills: [] }),
    publishMember: () => {},
  };
  const simulation = {
    begun: [], ended: [],
    beginOp(id, opID, atMs) { this.begun.push({ id, opID, atMs }); return { success: true }; },
    endOp(id, opID, atMs) { this.ended.push({ id, opID, atMs }); return { success: true }; },
  };
  const commits = [];
  const ops = createOps({
    store,
    members,
    ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    simulation,
    home: { dropToHangar: () => ({ success: true, data: { officeID: 284, flagID: 115 } }), releaseReceipt: () => {} },
    idleMining: {
      plan: (request) => ({ success: true, data: { systemID: request.homeSystemID, beltID: request.preferBeltID,
        allocations: [{ entityID: 1 }], windowMs: request.windowMs } }),
      commit: (pending) => { commits.push(pending.key); return { success: true, data: { ore: [] } }; },
    },
    schedule,
    neighbours: (systemID) => (systemID === STAGING ? [30000143] : systemID === 30000143 ? [STAGING, HOME] : [30000143]),
    belts: (systemID) => (systemID === STAGING
      ? [{ itemID: BELT, itemName: "Staging Belt" }, { itemID: OTHER_BELT, itemName: "Second Belt" }]
      : systemID === HOME ? [{ itemID: 40008001, itemName: "Home Belt" }] : []),
    typeVolume: () => 0.1,
    oreValue: () => 20,
    now: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return {
    ops, simulation, commits,
    advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); },
    now: () => nowMs,
    // The saved row the build before this change wrote (base defaultSquads):
    // the miner squad has a mine order with a belt and no atMs. An order the
    // CEO gives is stamped atMs by orderSquad, so this one was never given.
    makeLegacy: (opID) => {
      const row = rows.get(CORP);
      row.ops[String(opID)].squads.miner.order = { kind: "mine", beltID: BELT, targetID: null };
      rows.set(CORP, row);
    },
  };
}

const request = { corporationID: CORP, requestedByCharacterID: CEO };

function describedOp(h, opID) {
  return h.ops.describe({ corporationID: CORP, characterID: CEO }).data.ops.find((entry) => entry.opID === opID);
}

const TRAVEL = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;

test("W1 a called mining op stays at its rally point and mines nothing without the order", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(TRAVEL);
  let current = h.ops.getOp(CORP, op.opID);
  assert.equal(current.status, "running", "the rally completed");
  assert.ok(Object.values(current.attendees).every((entry) => entry.state === "staged"));
  const waiting = describedOp(h, op.opID);
  assert.equal(waiting.waitingForOrder, true, "the op card can say it waits for the order");
  assert.equal(waiting.nextChunkSeconds, null, "no ore countdown before the order");
  assert.ok((waiting.staging.belts || []).length > 0, "the window still offers the belt picker");
  h.advance(CHUNK_MS * 3);
  current = h.ops.getOp(CORP, op.opID);
  assert.equal(h.commits.length, 0, "nobody mines while the squad waits for the order");
  assert.equal(current.chunks || 0, 0, "the wait is not a mined chunk");
  assert.ok(Object.values(current.attendees).every((entry) => entry.state === "staged"), "the squad stays at the rally point");
});

test("W2 the go order sends the squad to the belt, and ore starts only then", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(TRAVEL);
  h.advance(CHUNK_MS * 3);
  assert.equal(h.commits.length, 0);
  // The existing LU Command action: OrderSquad, miner squad, mine, belt.
  const sent = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT });
  assert.equal(sent.success, true);
  assert.equal(describedOp(h, op.opID).waitingForOrder, false);
  assert.equal(describedOp(h, op.opID).nextChunkSeconds, 600, "the ore clock starts at the order");
  h.advance(CHUNK_MS);
  assert.equal(h.commits.length, 2, "one chunk for each of the two miners");
  assert.equal(h.ops.getOp(CORP, op.opID).chunks, 1);
  // No retroactive ore for the time the squad spent waiting.
  assert.equal(describedOp(h, op.opID).waitingForOrder, false);
});

test("W3 waiting has no op time limit; the session-end clock is described when there is one", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(TRAVEL);
  let waiting = describedOp(h, op.opID);
  assert.equal(waiting.holdLimit, null, "a mining op has no hold limit");
  assert.equal(waiting.waitingTimeoutSeconds, null, "no session clock without member schedules");
  // Advance most of a day: the op is still open and still waiting.
  h.advance(12 * 60 * 60 * 1000);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running");
  assert.equal(describedOp(h, op.opID).waitingForOrder, true);

  // With member schedules on, the session's overtime cap is the clock the card shows.
  // The harness starts at 1,000,000 ms and a normal session has a 2 h overtime cap.
  const schedule = {
    enabled: () => true,
    stateAt: (characterID, atMs) => (atMs < 8_200_000
      ? { online: true, sessionEndsAtMs: 1_000_000, pool: "normal" }
      : { online: false, sessionEndsAtMs: 1_000_000, pool: "normal" }),
  };
  const s = harness({ schedule });
  const timed = s.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  s.ops.callOp({ ...request, opID: timed.opID });
  s.advance(TRAVEL);
  waiting = describedOp(s, timed.opID);
  assert.equal(waiting.waitingForOrder, true);
  assert.ok(waiting.waitingTimeoutSeconds > 6900 && waiting.waitingTimeoutSeconds <= 7200,
    `the card shows the overtime clock, got ${waiting.waitingTimeoutSeconds}`);
  // Past it the members go home (the op returns), so the wait is never silent.
  s.advance(2 * 60 * 60 * 1000 + 60 * 1000);
  assert.equal(s.ops.getOp(CORP, timed.opID).status, "returning");
});

test("W4 an on-grid squad does not spawn before the order, and spawns on it", () => {
  const entities = new Map([[BELT, { itemID: BELT, kind: "asteroidBelt", position: { x: 0, y: 0, z: 0 } }]]);
  const scene = { systemID: STAGING, sessions: new Map(), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  const spawns = [];
  let nextEntity = 9_000_001;
  let nextFleet = 77;
  const miningOps = {
    spawnManagedIndustrialMiningCrew(sceneArg, options) {
      spawns.push(options);
      const fleetID = nextFleet++;
      const memberBindings = options.roster.map((member) => {
        const entityID = nextEntity++;
        entities.set(entityID, { itemID: entityID, kind: "ship", position: { x: 0, y: 0, z: 0 } });
        return { memberID: member.memberID, entityID, role: member.role };
      });
      return { success: true, data: { fleetRecord: { fleetID }, memberBindings } };
    },
    setManagedCrewShipOrders: () => ({ success: true, data: { entityIDs: [], skippedIDs: [] } }),
    collectManagedFleetOre: () => ({ success: true, data: { holds: [], jetcans: [] } }),
    destroyManagedMiningFleetsByOwner: () => ({ success: true }),
  };
  const doctrine = (doctrineID, shipTypeID, hullName, role) => ({ doctrineID, shipTypeID, hullName, role, modules: [], charges: [] });
  const squads = createOpSquads({
    ladders: {
      isAvailable: () => true,
      listHullDoctrines: () => [
        { doctrine: doctrine("venture_v1", VENTURE, "Venture", "miner"), careerRole: "miner" },
        { doctrine: doctrine("badger_v1", BADGER, "Badger", "hauler"), careerRole: "hauler" },
      ],
    },
    miningOps,
    getScene: (systemID) => (systemID === STAGING ? scene : null),
    registry: { registerRuntimeNpcRowSource: () => ({ success: true }) },
    physicalBudget: { reserve: () => ({ success: true, reason: "RESERVED" }), release: () => {} },
    getCorporationRecord: () => ({ allianceID: 0, ceoID: CEO }),
    recordLoss: () => {},
    setRepeating: () => ({}),
    clearRepeating: () => {},
    now: () => 1_000_000,
  });
  const op = {
    opID: `${CORP}-1`,
    corporationID: CORP,
    status: "running",
    staging: { solarSystemID: STAGING, beltID: BELT },
    squads: {
      miner: { squadID: "miner", label: "Miners", slot: "miner", order: { kind: "standby" } },
      hauler: { squadID: "hauler", label: "Haulers", slot: "hauler", order: { kind: "haul" } },
    },
    attendees: {
      2129000001: { characterID: 2129000001, name: "Miner", shipTypeID: VENTURE, state: "staged", squadID: "miner" },
      2129000002: { characterID: 2129000002, name: "Hauler", shipTypeID: BADGER, state: "staged", squadID: "hauler" },
    },
  };
  squads.attach({ listCalledOps: () => [JSON.parse(JSON.stringify(op))] });
  scene.sessions.set(1, {});
  squads.poll();
  assert.equal(spawns.length, 0, "a staged squad with a belt but no order stays off grid");
  // The go order: the same squad order the map and the window send.
  op.squads.miner.order = { kind: "mine", beltID: BELT };
  squads.poll();
  assert.equal(spawns.length, 1, "the ordered squad flies to the belt");
  assert.equal(spawns[0].targetShipID, BELT);
});

test("W5 the op card says it waits for the order, and the window offers the existing go order", () => {
  const text = fs.readFileSync(CORP_WINDOW_FILE, "utf8");
  for (const phrase of ["Waiting for your order", "Send the squad below", "Sessions end",
    "That is the order the squad waits for"]) {
    assert.ok(text.includes(phrase), `the window says ${JSON.stringify(phrase)}`);
  }
  assert.match(text, /'OrderSquad', \{'opID': opID, 'squadID': 'miner', 'order': 'mine', 'beltID': value\}/,
    "the picker sends the existing squad order with a belt");
});

test("W6 a mining op drafted or scheduled before the change waits when called after it", () => {
  // Ops saved by the build before this change carry the old miner order (mine
  // with a belt, never given: no atMs). Called or fired after the update they
  // must wait like a new op, not mine with no go order.
  const draft = harness();
  const legacyDraft = draft.ops.create({ ...request, stagingSystemID: STAGING, stagingBeltID: BELT }).data.op;
  draft.makeLegacy(legacyDraft.opID);
  assert.equal(draft.ops.callOp({ ...request, opID: legacyDraft.opID }).success, true);
  draft.advance(TRAVEL);
  assert.equal(draft.ops.getOp(CORP, legacyDraft.opID).status, "running");
  assert.equal(describedOp(draft, legacyDraft.opID).waitingForOrder, true, "a legacy draft called now waits");
  draft.advance(CHUNK_MS * 3);
  assert.equal(draft.commits.length, 0, "nobody mines a called legacy draft before the go order");
  assert.equal(draft.ops.getOp(CORP, legacyDraft.opID).chunks || 0, 0);

  const fired = harness();
  const legacyScheduled = fired.ops.create({ ...request, stagingSystemID: STAGING, stagingBeltID: BELT }).data.op;
  fired.makeLegacy(legacyScheduled.opID);
  assert.equal(fired.ops.scheduleOp({ ...request, opID: legacyScheduled.opID, atMs: fired.now() + 60_000 }).success, true);
  fired.advance(60_000);
  fired.advance(TRAVEL);
  assert.equal(fired.ops.getOp(CORP, legacyScheduled.opID).status, "running");
  assert.equal(describedOp(fired, legacyScheduled.opID).waitingForOrder, true, "a legacy scheduled op waits when it fires");
  fired.advance(CHUNK_MS * 3);
  assert.equal(fired.commits.length, 0, "nobody mines a fired legacy schedule before the go order");
  assert.equal(fired.ops.getOp(CORP, legacyScheduled.opID).chunks || 0, 0);
  // The existing go order then works as it does for a new op.
  assert.equal(fired.ops.orderSquad({ ...request, opID: legacyScheduled.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  assert.equal(describedOp(fired, legacyScheduled.opID).waitingForOrder, false);
  fired.advance(CHUNK_MS);
  assert.equal(fired.commits.length, 2, "one chunk for each of the two miners after the order");
});
