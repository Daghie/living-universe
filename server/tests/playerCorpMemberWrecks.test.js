"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { createMemberWrecks } = require("../src/_secondary/playerCorporations/salvage/memberWrecks");
const { createCombatSquads } = require("../src/_secondary/playerCorporations/playerCorpCombatSquads");
const { createOpSquads } = require("../src/_secondary/playerCorporations/playerCorpOpSquads");

const CORP = 98000001;
const ALLIANCE = 99000001;
const GURISTAS = 1000127;
const MEMBER = 2129000113;
const OTHER_MEMBER = 2129000114;
const SYSTEM = 30000142;
const WRECK = 980350000001;

// A rat-killed member hull's wreck, as eve.js builds it: the member owns it
// (the hull's pilot) but the corp and loot rights are the rat's.
function ratKilledWreck(extra = {}) {
  return {
    wreckID: WRECK, systemID: SYSTEM, ownerID: MEMBER, corporationID: GURISTAS, allianceID: 0,
    warFactionID: 500010, lootRightCorpID: GURISTAS, lootRightFleetID: null, lootRightsSnapshotVersion: 1,
    transient: true, ...extra,
  };
}

function world(wreck, { corporation = { allianceID: ALLIANCE } } = {}) {
  const rows = new Map(wreck ? [[wreck.wreckID, { ...wreck }]] : []);
  const calls = { upserts: [], transfers: [], refreshes: [], flushes: 0 };
  const memberWrecks = createMemberWrecks({
    store: {
      getNativeWreck: (wreckID) => rows.get(wreckID) || null,
      upsertNativeWreck: (record, options) => {
        calls.upserts.push({ record, options });
        rows.set(record.wreckID, { ...record });
        return { success: true };
      },
      flushWrecks: () => {
        calls.flushes += 1;
        return { success: true };
      },
    },
    service: {
      transferNativeWreckOwnership: (wreckID, owner, options) => {
        calls.transfers.push({ wreckID, owner, options });
        rows.set(wreckID, { ...rows.get(wreckID), ownerID: owner.ownerID, corporationID: owner.corporationID, lootRightCorpID: owner.corporationID });
        return { success: true, changed: true };
      },
      refreshNativeWreckRuntimeEntity: (systemID, wreckID, options) => {
        calls.refreshes.push({ systemID, wreckID, options });
        return { success: true };
      },
    },
    getCorporationRecord: (corporationID) => (corporationID === CORP ? corporation : null),
    log: { warn: () => {} },
  });
  return { memberWrecks, rows, calls };
}

test("a rat-killed member's wreck goes back to the member's corp, loot rights included", () => {
  const { memberWrecks, rows, calls } = world(ratKilledWreck());
  const scene = { sceneDescriptor: {} };
  const result = memberWrecks.claim({ wreckID: WRECK, characterID: MEMBER, corporationID: CORP, scene });
  assert.deepEqual(result, { success: true, changed: true });
  const row = rows.get(WRECK);
  assert.equal(row.ownerID, MEMBER);
  assert.equal(row.corporationID, CORP);
  assert.equal(row.lootRightCorpID, CORP);
  assert.equal(row.allianceID, ALLIANCE);
  assert.equal(row.warFactionID, 0);
  assert.equal(row.lootRightFleetID, null);
  assert.equal(row.lootRightsSnapshotVersion, 2);
  // As eve.js's owner transfer: the attacker-derived security is not kept.
  assert.equal(row.securityStatus, 0);
  assert.deepEqual(calls.upserts[0].options, { transient: true });
  // A transient wreck is not flushed.
  assert.equal(calls.flushes, 0);
  assert.equal(calls.transfers.length, 0);
  // Clients get the new slim item.
  assert.deepEqual(calls.refreshes, [{ systemID: SYSTEM, wreckID: WRECK, options: { scene, broadcast: true } }]);
});

test("without a scene eve.js is not handed an empty scene option", () => {
  const { memberWrecks, calls } = world(ratKilledWreck());
  memberWrecks.claim({ wreckID: WRECK, characterID: MEMBER, corporationID: CORP });
  assert.equal(Object.prototype.hasOwnProperty.call(calls.refreshes[0].options, "scene"), false);
});

test("a wreck another member owns (friendly fire did the most damage) moves by eve.js's owner transfer", () => {
  const { memberWrecks, rows, calls } = world(ratKilledWreck({ ownerID: OTHER_MEMBER, corporationID: CORP, lootRightCorpID: CORP }));
  const result = memberWrecks.claim({ wreckID: WRECK, characterID: MEMBER, corporationID: CORP });
  assert.equal(result.success, true);
  assert.equal(calls.upserts.length, 0);
  assert.equal(calls.transfers.length, 1);
  assert.equal(calls.transfers[0].owner.ownerID, MEMBER);
  assert.equal(calls.transfers[0].owner.corporationID, CORP);
  assert.equal(calls.transfers[0].options.actorID, MEMBER);
  assert.match(calls.transfers[0].options.operationID, /^dc-member-wreck:/);
  assert.equal(rows.get(WRECK).ownerID, MEMBER);
});

test("a wreck already the corp's is left alone", () => {
  const { memberWrecks, calls } = world(ratKilledWreck({ corporationID: CORP, lootRightCorpID: CORP }));
  assert.deepEqual(memberWrecks.claim({ wreckID: WRECK, characterID: MEMBER, corporationID: CORP }), { success: true, changed: false });
  assert.equal(calls.upserts.length + calls.transfers.length + calls.refreshes.length, 0);
});

test("a wreck eve.js no longer has is reported, not invented", () => {
  const { memberWrecks } = world(null);
  assert.deepEqual(memberWrecks.claim({ wreckID: WRECK, characterID: MEMBER, corporationID: CORP }), { success: false, errorMsg: "WRECK_NOT_FOUND" });
});

test("a store that throws is a refusal, not an exception in the op's loss check", () => {
  const warnings = [];
  const memberWrecks = createMemberWrecks({
    store: {
      getNativeWreck: () => ratKilledWreck(),
      upsertNativeWreck: () => { throw new Error("disk full"); },
    },
    service: { transferNativeWreckOwnership: () => ({ success: true }), refreshNativeWreckRuntimeEntity: () => ({ success: true }) },
    log: { warn: (line) => warnings.push(line) },
  });
  const result = memberWrecks.claim({ wreckID: WRECK, characterID: MEMBER, corporationID: CORP });
  assert.deepEqual(result, { success: false, errorMsg: "disk full" });
  assert.equal(warnings.length, 1);
});

test("a wreck row claimed but not republished is reported: eve.js checks loot rights on the live ball", () => {
  const warnings = [];
  const memberWrecks = createMemberWrecks({
    store: { getNativeWreck: () => ratKilledWreck(), upsertNativeWreck: () => ({ success: true }) },
    service: {
      transferNativeWreckOwnership: () => ({ success: true }),
      refreshNativeWreckRuntimeEntity: () => ({ success: false, errorMsg: "WRECK_NOT_FOUND" }),
    },
    log: { warn: (line) => warnings.push(line) },
  });
  const result = memberWrecks.claim({ wreckID: WRECK, characterID: MEMBER, corporationID: CORP });
  assert.equal(result.success, false);
  assert.match(result.errorMsg, /publish failed: WRECK_NOT_FOUND/);
  assert.equal(warnings.length, 1);
});

// A system with an observer in space, so op hulls go on grid.
function gridScene() {
  const entities = new Map([[1, { itemID: 1, kind: "ship", position: { x: 0, y: 0, z: 0 } }]]);
  return {
    entities,
    sessions: new Map([[1, { _space: { shipID: 1 } }]]),
    dynamicEntities: entities,
    getEntityByID: (id) => entities.get(id) || null,
  };
}

// The rat kill: the hull goes, its wreck (launcherID = hull) stays.
function killHull(scene, hullID) {
  scene.entities.delete(hullID);
  scene.entities.set(WRECK, { itemID: WRECK, kind: "wreck", launcherID: hullID, ownerID: MEMBER, corporationID: GURISTAS });
}

const claimBrokeLine = new RegExp(`wreck ${WRECK} of ${MEMBER} not claimed: claim broke`);

const CLAIMS = {
  claimed: () => ({ success: true, changed: true }),
  refused: () => ({ success: false, errorMsg: "WRECK_NOT_FOUND" }),
  threw: () => { throw new Error("claim broke"); },
};

for (const [outcome, answer] of Object.entries(CLAIMS)) {
  test(`a combat op's lost hull is booked and its wreck claimed for the corp (claim ${outcome})`, () => {
    const scene = gridScene();
    let nextID = 500;
    const spawned = [];
    const claims = [];
    const booked = [];
    const warnings = [];
    const noop = () => {};
    const squads = createCombatSquads({
      getScene: () => scene,
      npc: {
        spawnNpcBatchInSystem: (systemID, request) => {
          const id = (nextID += 1);
          spawned.push(id);
          scene.entities.set(id, { itemID: id, kind: "ship", position: request.position });
          return { success: true, data: { spawnedEntityIDs: [id] } };
        },
        getControllerByEntityID: () => null,
        clearManualOrder: noop,
        setBehaviorOverrides: noop,
        wakeNpcController: noop,
      },
      fc: {
        PHASE: { ENGAGED: "engaged", FORMING: "forming" },
        FORMATION_RANGE_STEP_METERS: 1000,
        FC_TICK_MS: 1000,
        buildFleetRecord: (record) => ({ ...record, phase: "forming" }),
        ensureFleetLeader: noop,
        enterForming: noop,
        superviseFleet: noop,
      },
      profileFor: () => ({ profileID: "dc_member_merlin" }),
      ops: { markLostLive: (corporationID, opID, characterID) => { booked.push(characterID); return { success: true }; } },
      memberWrecks: { claim: (request) => { claims.push(request); return answer(); } },
      setRepeating: () => 0,
      clearRepeating: noop,
      log: { warn: (line) => warnings.push(line), info: noop },
    });
    const op = {
      opID: `${CORP}-10`,
      corporationID: CORP,
      type: "fleet",
      status: "running",
      staging: { solarSystemID: SYSTEM },
      target: { kind: "hold" },
      attendees: { [MEMBER]: { characterID: MEMBER, name: "Member", shipTypeID: 603, state: "staged" } },
    };
    squads.pollOne(op, 1000);
    assert.equal(spawned.length, 1, "the member's hull is on grid");
    killHull(scene, spawned[0]);
    squads.pollOne(op, 2000);
    assert.deepEqual(booked, [MEMBER], "the loss is booked whatever the claim did");
    assert.equal(op.attendees[MEMBER].state, "lost");
    assert.deepEqual(claims.map(({ wreckID, characterID, corporationID }) => ({ wreckID, characterID, corporationID })),
      [{ wreckID: WRECK, characterID: MEMBER, corporationID: CORP }]);
    assert.equal(claims[0].scene, scene);
    // The dead member's hull is not respawned.
    squads.pollOne(op, 60_000);
    assert.equal(spawned.length, 1);
    if (outcome === "threw") assert.ok(warnings.some((line) => claimBrokeLine.test(line)));
  });

  test(`a mining op's lost hull is booked and its wreck claimed for the corp (claim ${outcome})`, () => {
    const world = miningLoss({ claim: answer });
    const { scene, op, squads, spawned, claims, booked, losses, warnings } = world;
    squads.poll();
    assert.equal(spawned.length, 1, "the member's hull is on grid");
    killHull(scene, spawned[0]);
    squads.poll();
    assert.deepEqual(booked, [MEMBER], "the loss is booked whatever the claim did");
    assert.deepEqual(losses, [MEMBER]);
    assert.equal(op.attendees[MEMBER].state, "lost");
    assert.deepEqual(claims.map(({ wreckID, characterID, corporationID }) => ({ wreckID, characterID, corporationID })),
      [{ wreckID: WRECK, characterID: MEMBER, corporationID: CORP }]);
    assert.equal(claims[0].scene, scene);
    squads.poll();
    assert.equal(spawned.length, 1, "the dead member's hull is not respawned");
    assert.equal(warnings.some((line) => /squad poll failed/.test(line)), false);
    if (outcome === "threw") assert.ok(warnings.some((line) => claimBrokeLine.test(line)));
  });
}

// A mining op with one staged member over a belt, on a grid somebody watches.
function miningLoss({ claim, markLost = () => ({ success: true }) }) {
  const scene = gridScene();
  const BELT = 40000001;
  scene.entities.set(BELT, { itemID: BELT, kind: "asteroidBelt", position: { x: 1, y: 0, z: 0 } });
  let nextID = 700;
  const spawned = [];
  const claims = [];
  const booked = [];
  const losses = [];
  const warnings = [];
  const noop = () => {};
  const op = {
    opID: `${CORP}-12`,
    corporationID: CORP,
    type: "mining",
    status: "running",
    staging: { solarSystemID: SYSTEM, beltID: BELT },
    squads: { miner: { squadID: "miner", label: "Miners", slot: "miner", order: { kind: "mine", beltID: BELT } } },
    attendees: { [MEMBER]: { characterID: MEMBER, name: "Member", shipTypeID: 32880, state: "staged" } },
  };
  const squads = createOpSquads({
    ladders: {
      isAvailable: () => true,
      listHullDoctrines: () => [{ careerRole: "miner", doctrine: { doctrineID: "venture_1", shipTypeID: 32880, hullName: "Venture", role: "mining", modules: [] } }],
    },
    miningOps: {
      spawnManagedIndustrialMiningCrew: (sceneArg, request) => {
        const id = (nextID += 1);
        spawned.push(id);
        scene.entities.set(id, { itemID: id, kind: "ship", position: { x: 2, y: 0, z: 0 } });
        return { success: true, data: { fleetRecord: { fleetID: 9 }, memberBindings: request.roster.map((member) => ({ memberID: member.memberID, entityID: id, role: member.role })) } };
      },
      destroyManagedMiningFleetsByOwner: noop,
    },
    getScene: () => scene,
    recordLoss: (request) => losses.push(request.characterID),
    memberWrecks: { claim: (request) => { claims.push(request); return claim(); } },
    setRepeating: () => 0,
    clearRepeating: noop,
    log: { warn: (line) => warnings.push(line), info: noop },
  });
  squads.attach({
    listCalledOps: () => [op],
    markLost: (corporationID, opID, characterID) => { booked.push(characterID); return markLost(); },
    creditLiveOre: () => ({ success: true }),
  });
  return { scene, op, squads, spawned, claims, booked, losses, warnings };
}

test("a lost hull's wreck is still claimed when booking the loss throws", () => {
  const { scene, squads, spawned, claims, booked, warnings } = miningLoss({
    claim: CLAIMS.claimed,
    markLost: () => { throw new Error("store broke"); },
  });
  squads.poll();
  killHull(scene, spawned[0]);
  squads.poll();
  assert.deepEqual(booked, [MEMBER]);
  // No later poll sees the hull again, so this was the only chance.
  assert.deepEqual(claims.map(({ wreckID }) => wreckID), [WRECK]);
  assert.ok(warnings.some((line) => /squad poll failed: store broke/.test(line)));
});

test("a refused mining loss booking is logged", () => {
  const { scene, squads, spawned, warnings } = miningLoss({
    claim: CLAIMS.claimed,
    markLost: () => ({ success: false, errorMsg: "PLAYER_CORP_OP_NOT_FOUND" }),
  });
  squads.poll();
  killHull(scene, spawned[0]);
  squads.poll();
  assert.ok(warnings.some((line) => new RegExp(`loss of ${MEMBER} not booked: PLAYER_CORP_OP_NOT_FOUND`).test(line)));
});

test("a durable wreck row is flushed, as eve.js's owner transfer does", () => {
  const { memberWrecks, calls } = world(ratKilledWreck({ transient: false }));
  assert.equal(memberWrecks.claim({ wreckID: WRECK, characterID: MEMBER, corporationID: CORP }).success, true);
  assert.deepEqual(calls.upserts[0].options, { transient: false });
  assert.equal(calls.flushes, 1);
});

test("a faction warfare corp's wreck keeps its militia faction", () => {
  const { memberWrecks, rows } = world(ratKilledWreck(), { corporation: { allianceID: 0, factionID: 500001 } });
  memberWrecks.claim({ wreckID: WRECK, characterID: MEMBER, corporationID: CORP });
  assert.equal(rows.get(WRECK).warFactionID, 500001);
});
