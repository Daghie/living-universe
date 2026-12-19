"use strict";

require("./helpers/testEnv")();

// b33 corp mining in view: idle squads (design addendum section 6 of
// STUDY-corp-pilot-presence-20261122.md). Idle squads are op-shaped records
// fed to createOpSquads through deps.idle = { enabled(), listIdleOps(),
// creditOre(corporationID, opID, byCharacter) }; squads.wake() starts the poll.
// RED until slice 3/4 exist: written 23 Nov before any run (no TO slot yet).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createOpSquads } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpSquads"));

const CORP = 98000001;
const CEO = 140000001;
const SYSTEM = 30000144;
const BELT = 40009001;
const VENTURE = 32880;
const MINER = 2129000001;
const IDLE_KIND = "player_corp_idle";

function harness({ enabled = true, realOpGuards = false } = {}) {
  const entities = new Map([[BELT, { itemID: BELT, kind: "asteroidBelt", position: { x: 0, y: 0, z: 0 } }]]);
  const scene = { systemID: SYSTEM, sessions: new Map(), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  const calls = { spawn: [], collect: [], destroy: [], reserve: [], release: [], idleCredited: [], opCredited: [], timers: 0, cleared: 0,
    sequence: [], orders: [], dangerPoll: [] };
  const state = { held: new Set() };
  let nextEntity = 9_000_001;
  const fleets = new Map();
  const miningOps = {
    spawnManagedIndustrialMiningCrew(sceneArg, options) {
      calls.spawn.push(options);
      const fleetID = 77 + calls.spawn.length;
      const memberBindings = options.roster.map((member) => {
        const entityID = nextEntity++;
        entities.set(entityID, { itemID: entityID, kind: "ship", position: { x: 0, y: 0, z: 0 } });
        return { memberID: member.memberID, entityID, role: member.role };
      });
      fleets.set(fleetID, memberBindings.map((binding) => binding.entityID));
      return { success: true, data: { fleetRecord: { fleetID }, memberBindings } };
    },
    setManagedCrewShipOrders: () => ({ success: true, data: { entityIDs: [], skippedIDs: [] } }),
    collectManagedFleetOre(sceneArg, fleetID, options) {
      calls.collect.push({ fleetID, options });
      calls.sequence.push(["collect", fleetID]);
      return { success: true, data: { holds: [], jetcans: [{ minerEntityID: fleets.get(fleetID)[0], lines: [{ typeID: 1230, units: 50 }] }] } };
    },
    destroyManagedMiningFleetsByOwner(owner) {
      calls.destroy.push(owner);
      for (const ids of fleets.values()) for (const id of ids) entities.delete(id);
      fleets.clear();
      return { success: true };
    },
  };
  const idleOp = {
    opID: `${CORP}-idle-${SYSTEM}`,
    corporationID: CORP,
    status: "running",
    staging: { solarSystemID: SYSTEM, beltID: BELT },
    squads: { miner: { squadID: "miner", order: null } },
    attendees: { [MINER]: { characterID: MINER, name: "Idle Miner", shipTypeID: VENTURE, state: "staged", squadID: "miner" } },
  };
  const index = { ops: [idleOp] };
  const opsCalled = { listCalledOps: () => [], creditLiveOre: (...args) => { calls.opCredited.push(args); return { success: true }; }, markLost: () => ({ success: true }) };
  if (realOpGuards) {
    calls.handoffs = []; calls.cursors = []; calls.handoffPending = true;
    calls.paidRecoveryChecks = [];
    miningOps.hasPendingCorpHandoff = (opID) => {
      calls.paidRecoveryChecks.push(["handoff", opID]);
      return false;
    };
    miningOps.readPriorCorpMining = (opID) => {
      calls.paidRecoveryChecks.push(["prior", opID]);
      return opID.includes("-idle-")
        ? { success: false, errorMsg: "PAID_MINING_OWNER_INVALID" }
        : { success: true, data: [] };
    };
    miningOps.requestManagedMiningFleetHandoff = (sceneArg, fleetID, owner) => {
      calls.handoffs.push({ fleetID, owner });
      return { success: true, data: { pending: calls.handoffPending } };
    };
    opsCalled.completeMiningObservationHandoff = (corporationID, opID, atMs) => {
      calls.cursors.push({ corporationID, opID, atMs });
      return opID.includes("-idle-") ? { success: false, errorMsg: "PLAYER_CORP_MINING_HANDOFF_WRONG_OWNER" } : { success: true, durable: true };
    };
  }
  const squads = createOpSquads({
    ladders: {
      isAvailable: () => true,
      listHullDoctrines: () => [{ doctrine: { doctrineID: "venture_v1", shipTypeID: VENTURE, hullName: "Venture", role: "miner", modules: [], charges: [] }, careerRole: "miner" }],
    },
    miningOps,
    getScene: (systemID) => (systemID === SYSTEM ? scene : null),
    registry: { registerRuntimeNpcRowSource: () => ({ success: true }) },
    physicalBudget: { reserve: (request) => { calls.reserve.push(request); return { success: true }; }, release: (id) => calls.release.push(id) },
    getCorporationRecord: () => ({ allianceID: 0, ceoID: CEO }),
    idle: {
      enabled: () => enabled,
      listIdleOps: () => index.ops.map((op) => JSON.parse(JSON.stringify(op))),
      creditOre: (corporationID, opID, byCharacter) => { calls.idleCredited.push({ corporationID, opID, byCharacter }); return { success: true }; },
    },
    ops: opsCalled,
    // 73: the danger seam (held members are not restaged) and the hulls' npc
    // orders (a warned idle hull warps off after its fleet hold is collected).
    danger: { isHeld: (characterID) => state.held.has(Number(characterID)) },
    dangerPoll: (systemID) => calls.dangerPoll.push(systemID),
    npc: {
      issueManualOrder: (entityID, order) => {
        calls.orders.push({ entityID, order });
        calls.sequence.push(["warp", entityID, order && order.type]);
      },
    },
    setRepeating: () => { calls.timers += 1; return { fake: true }; },
    clearRepeating: () => { calls.cleared += 1; },
    now: () => 1_000_000,
  });
  return { squads, scene, calls, index, idleOp, opsCalled, state, miningOps };
}

test("idle squad: no hull with nobody in the system, the member's own hull for an observer", () => {
  const s = harness();
  s.squads.wake();
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 0, "nobody watching: the member works virtually");
  s.scene.sessions.set(1, {});
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 1);
  const spawned = s.calls.spawn[0];
  assert.equal(spawned.operatorKind, IDLE_KIND);
  assert.equal(spawned.operatorID, s.idleOp.opID);
  assert.equal(spawned.targetShipID, BELT);
  assert.deepEqual(spawned.roster.map((member) => [member.memberID, member.role]), [[String(MINER), "miner"]]);
  assert.equal(spawned.roster[0].pilotIdentity.corporationID, CORP);
  assert.ok(!spawned.roster[0].livingUniverseActorID);
  assert.equal(s.calls.reserve.length, 1, "one physical-budget reservation");
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 1, "a bound member is not spawned twice");
});

test("idle squad: observer leaves -> jetcans collected, hulls removed, budget released, ore goes to the corp window not to an op", () => {
  const s = harness();
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  s.scene.sessions.clear();
  s.squads.poll();
  assert.equal(s.calls.collect.length, 1);
  assert.equal(s.calls.destroy.length, 1);
  assert.equal(s.calls.destroy[0].operatorKind, IDLE_KIND);
  assert.deepEqual(s.calls.release, [s.calls.reserve[0].reservationID]);
  assert.deepEqual(s.calls.idleCredited.map((entry) => [entry.corporationID, entry.opID, entry.byCharacter]),
    [[CORP, s.idleOp.opID, { [MINER]: { ore: [{ typeID: 1230, quantity: 50 }] } }]],
    "ownership of the ore stays in the corp ledger path (idle.creditOre)");
  assert.equal(s.calls.opCredited.length, 0, "never credited to a called op, never to LU stock");
});

test("idle squad: delivered ore on grid is credited once, to the idle window", () => {
  const s = harness();
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  const entityID = 9_000_001;
  s.calls.spawn[0].onOreDelivered({ sourceEntityID: entityID, lines: [{ typeID: 1230, units: 400 }] });
  s.squads.poll();
  assert.deepEqual(s.calls.idleCredited[0].byCharacter, { [MINER]: { ore: [{ typeID: 1230, quantity: 400 }] } });
  s.squads.poll();
  assert.equal(s.calls.idleCredited.length, 1, "drained, not credited twice");
});

test("idle squad switch OFF: no hull, no timer, byte-for-byte today's behaviour", () => {
  const s = harness({ enabled: false });
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 0);
  assert.equal(s.calls.reserve.length, 0);
  assert.equal(s.calls.timers, 0, "the poll does not even start");
});

test("idle squad poll runs only while the index has work, and stops at zero", () => {
  const s = harness();
  s.squads.wake();
  assert.equal(s.calls.timers, 1);
  s.index.ops = [];
  s.squads.poll();
  assert.equal(s.calls.cleared, 1, "empty index and nothing live: the timer is stopped");
});

test("idle squad: a member held (op called, kit, trip) is virtualized and credited at once, so it never has two hulls", () => {
  const s = harness();
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 1);
  s.squads.releaseMember(MINER);
  assert.equal(s.calls.destroy.length, 1, "the idle hull comes off grid before the op squad can spawn the member");
  assert.deepEqual(s.calls.idleCredited.map((entry) => entry.byCharacter), [{ [MINER]: { ore: [{ typeID: 1230, quantity: 50 }] } }],
    "its ore is credited at once (the window is cut at the call)");
  s.index.ops = [];
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 1, "and no idle hull comes back");
});

test("idle squad: hasIdleHull is true only while the member's hull flies", () => {
  const s = harness();
  s.squads.wake();
  assert.equal(s.squads.hasIdleHull(MINER), false);
  s.scene.sessions.set(1, {});
  s.squads.poll();
  assert.equal(s.squads.hasIdleHull(MINER), true);
  s.scene.sessions.clear();
  s.squads.poll();
  assert.equal(s.squads.hasIdleHull(MINER), false);
});

test("idle squad: 25 hulls a fleet and 50 in all; members over the cap stay virtual (no hull, so no time counted)", () => {
  const s = harness();
  const op = (corp, firstMember) => ({
    ...s.idleOp,
    opID: `${corp}-idle-${SYSTEM}`,
    corporationID: corp,
    attendees: Object.fromEntries(Array.from({ length: 30 }, (_, index) => {
      const characterID = firstMember + index;
      return [characterID, { characterID, name: `M${characterID}`, shipTypeID: VENTURE, state: "staged", squadID: "miner" }];
    })),
  });
  s.index.ops = [op(CORP, 2129100000), op(CORP + 1, 2129200000), op(CORP + 2, 2129300000)];
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  const sizes = s.calls.spawn.map((call) => call.roster.length);
  assert.deepEqual(sizes, [25, 25], "a fleet holds 25, the third group finds the 50 taken");
  assert.equal(s.squads.hasIdleHull(2129100000), true);
  assert.equal(s.squads.hasIdleHull(2129300000), false, "over the cap: no hull");
});

test("idle observers never ask the called-op recovery, drain or durable cursor", () => {
  const s = harness({ realOpGuards: true });
  s.scene.sessions.set(1, {}); s.squads.poll();
  assert.equal(s.squads.hasIdleHull(MINER), true);
  s.scene.sessions.clear(); s.squads.poll();
  assert.deepEqual(s.calls.paidRecoveryChecks, []);
  assert.equal(s.calls.handoffs.length, 0); assert.equal(s.calls.cursors.length, 0);
  assert.equal(s.calls.destroy.length, 1); assert.equal(s.calls.release.length, 1);
  assert.equal(s.calls.idleCredited.length, 1); assert.equal(s.calls.opCredited.length, 0);
});

test("idle member hold releases synchronously even with a paid-op handoff adapter", () => {
  const s = harness({ realOpGuards: true }); s.scene.sessions.set(1, {}); s.squads.poll();
  assert.equal(s.squads.hasIdleHull(MINER), true); s.squads.releaseMember(MINER);
  assert.equal(s.squads.hasIdleHull(MINER), false); assert.equal(s.calls.destroy.length, 1);
  assert.equal(s.calls.handoffs.length, 0); assert.equal(s.calls.cursors.length, 0);
  assert.equal(s.calls.idleCredited.length, 1);
});

test("73 danger: a warned idle hull has its fleet hold collected BEFORE it warps off, is held off the grid, and comes back when clear", () => {
  const s = harness();
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  assert.equal(s.squads.hasIdleHull(MINER), true);
  s.state.held.add(MINER);   // playerCorpDanger set the hold, then asks the hull to leave
  // On the base squads there is no shelter seam: the row must fail as an
  // assertion about the hull, not as a TypeError.
  const result = typeof s.squads.shelterIdle === "function" ? s.squads.shelterIdle(MINER) : { success: false };
  assert.equal(result.success, true);
  assert.deepEqual(s.calls.sequence, [["collect", 78], ["warp", 9_000_001, "warpOff"]],
    "the ore is collected first, the hull is told to warp off second");
  assert.equal(s.calls.destroy.length, 0, "the hull is not destroyed: it leaves by warp");
  s.squads.poll();
  assert.deepEqual(s.calls.idleCredited[0].byCharacter, { [MINER]: { ore: [{ typeID: 1230, quantity: 50 }] } },
    "the collected ore is paid to the member's window");
  // The engine takes the hull off the grid; held: no no-wreck restage.
  s.scene.dynamicEntities.delete(9_000_001);
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 1, "no restage while held");
  assert.equal(s.squads.hasIdleHull(MINER), false);
  // Clear: the member comes back on grid.
  s.state.held.delete(MINER);
  s.squads.wake();
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 2, "rematerialized when the hold lifts");
  assert.equal(s.squads.hasIdleHull(MINER), true);
});

test("73 danger: a held member is not spawned even while the idle record still lists it", () => {
  const s = harness();
  s.state.held.add(MINER);
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  assert.equal(s.calls.spawn.length, 0, "held: nobody goes on grid");
  assert.equal(s.squads.hasIdleHull(MINER), false);
});

test("73 danger: a pending fleet hold defers the warp-off (the danger watch retries, nothing is lost)", () => {
  const s = harness();
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  s.miningOps.collectManagedFleetOre = () => ({ pending: true });
  const result = typeof s.squads.shelterIdle === "function" ? s.squads.shelterIdle(MINER) : { success: false, pending: true };
  assert.equal(result.success, false);
  assert.equal(result.pending, true);
  assert.equal(s.calls.orders.length, 0, "no warp while the hold is being handed off");
});

test("73 danger: the squad poll watches the system it draws in for danger", () => {
  const s = harness();
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  s.squads.poll();   // the second watch runs with the fleet bound (state exists)
  assert.ok(s.calls.dangerPoll.includes(SYSTEM), "the danger watch ran in the same 5 s poll");
});

test("a real called mining op still drains paid work before its durable cursor and teardown", () => {
  // A called mining op flies only on the CEO's go order (ops-wait model): the
  // order is what makes it a live fleet whose paid work must drain first.
  const s = harness({ realOpGuards: true });
  const op = { ...s.idleOp, opID: `${CORP}-777`, type: "mining",
    squads: { miner: { squadID: "miner", order: { kind: "mine", beltID: BELT, atMs: 1 } } } };
  s.index.ops = []; s.opsCalled.listCalledOps = () => [op];
  s.scene.sessions.set(1, {}); s.squads.poll();
  assert.deepEqual(s.calls.paidRecoveryChecks, [["handoff", op.opID], ["prior", op.opID]]);
  s.scene.sessions.clear(); s.squads.poll();
  assert.equal(s.calls.handoffs.length, 1); assert.equal(s.calls.cursors.length, 0);
  assert.equal(s.calls.destroy.length, 0); assert.equal(s.squads.isLive(op), true);
  s.calls.handoffPending = false; s.squads.poll();
  assert.equal(s.calls.handoffs.length, 2); assert.equal(s.calls.cursors.length, 1);
  assert.equal(s.calls.cursors[0].opID, op.opID); assert.equal(s.calls.destroy.length, 1);
  assert.equal(s.calls.idleCredited.length, 0);
});

test("idle squad: the jetcan of a miner whose hull died is still that miner's ore when the squad stands down", () => {
  const s = harness();
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  const hullID = 9_000_001;
  // The hull is destroyed: it leaves the scene and a wreck of it stays.
  s.scene.dynamicEntities.delete(hullID);
  s.scene.dynamicEntities.set(9_100_001, { itemID: 9_100_001, kind: "wreck", launcherID: hullID, position: { x: 0, y: 0, z: 0 } });
  s.idleOp.attendees[MINER].state = "lost";
  s.squads.poll();
  s.scene.sessions.clear();
  s.squads.poll();
  assert.equal(s.calls.collect.length, 1, "the jetcan is collected");
  assert.deepEqual(s.calls.idleCredited.map((entry) => entry.byCharacter), [{ [MINER]: { ore: [{ typeID: 1230, quantity: 50 }] } }],
    "credited to its miner, not to character 0");
});

test("73 danger: the jetcan of a dead miner collected while its fleet mate is sheltered is still the dead miner's ore", () => {
  const MATE = 2129000002;
  const s = harness();
  s.idleOp.attendees[MATE] = { characterID: MATE, name: "Idle Mate", shipTypeID: VENTURE, state: "staged", squadID: "miner" };
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  const deadHull = 9_000_001;
  s.scene.dynamicEntities.delete(deadHull);
  s.scene.dynamicEntities.set(9_100_001, { itemID: 9_100_001, kind: "wreck", launcherID: deadHull, position: { x: 0, y: 0, z: 0 } });
  s.idleOp.attendees[MINER].state = "lost";
  s.squads.poll();
  assert.equal(s.squads.hasIdleHull(MATE), true);
  s.squads.shelterIdle(MATE);
  s.squads.poll();
  assert.deepEqual(s.calls.idleCredited.map((entry) => entry.byCharacter), [{ [MINER]: { ore: [{ typeID: 1230, quantity: 50 }] } }],
    "the dead miner's can is credited to the dead miner, not to character 0");
});

test("ore a hauler delivers from the can of a dead miner is credited to that miner", () => {
  const s = harness();
  s.squads.wake();
  s.scene.sessions.set(1, {});
  s.squads.poll();
  const deadHull = 9_000_001;
  s.scene.dynamicEntities.delete(deadHull);
  s.scene.dynamicEntities.set(9_100_001, { itemID: 9_100_001, kind: "wreck", launcherID: deadHull, position: { x: 0, y: 0, z: 0 } });
  s.idleOp.attendees[MINER].state = "lost";
  s.squads.poll();
  s.calls.spawn[0].onOreDelivered({ sourceEntityID: deadHull, lines: [{ typeID: 1230, units: 70 }] });
  s.squads.poll();
  assert.deepEqual(s.calls.idleCredited.map((entry) => entry.byCharacter), [{ [MINER]: { ore: [{ typeID: 1230, quantity: 70 }] } }]);
});
