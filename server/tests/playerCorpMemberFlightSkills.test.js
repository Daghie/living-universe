"use strict";

require("./helpers/testEnv")();

// Combat op hulls fly on their member's trained skills (playerCorporations/careers/memberFlightSkills),
// not on the all-V skills their profile is authored with.

const assert = require("node:assert/strict");
const test = require("node:test");

const { createMemberFlightSkills } = require("../src/_secondary/playerCorporations/careers/memberFlightSkills");
const { createCombatSquads } = require("../src/_secondary/playerCorporations/playerCorpCombatSquads");
const { createOpSquads } = require("../src/_secondary/playerCorporations/playerCorpOpSquads");

const CORP = 98000001;
const MEMBER = 90000011;
const SYSTEM = 30000142;
const MERLIN = 603;
const VENTURE = 32880;
const GUNNERY = 3300;
const SURGICAL = 3315;

// The shape fittedShipProfile.buildSkillMap builds (it needs the server to load).
function buildSkillMap(pilotSkills) {
  return new Map(pilotSkills.map(({ typeID, level }) => [typeID, {
    typeID, effectiveSkillLevel: level, trainedSkillLevel: level, skillLevel: level,
  }]));
}

function flight({ skills, fits = null, warnings = [] } = {}) {
  let current = skills;
  let clock = 1_000_000;
  const calls = { actor: 0, fits: 0 };
  const service = createMemberFlightSkills({
    getMemberActor: (characterID) => {
      calls.actor += 1;
      return characterID === MEMBER && current ? { pilotSkills: current } : null;
    },
    buildSkillMap,
    fitsOnGrid: fits ? (...args) => { calls.fits += 1; return fits(...args); } : null,
    now: () => clock,
    log: { warn: (line) => warnings.push(line) },
  });
  return {
    service, calls, warnings,
    setSkills: (next) => { current = next; },
    advance: (ms) => { clock += ms; },
  };
}

const REQUEST = { characterID: MEMBER, corporationID: CORP, shipTypeID: MERLIN };

function hull(extra = {}) {
  return { itemID: 501, kind: "ship", skillMap: "authored", ...extra };
}

function sceneWithRefresh() {
  const refreshed = [];
  return { refreshed, refreshShipEntityDerivedState: (entity, options) => { refreshed.push([entity.itemID, options]); return { success: true }; } };
}

test("the member's trained levels become the skill map the server reads", () => {
  const { service } = flight({ skills: [{ typeID: GUNNERY, level: 3 }, { typeID: SURGICAL, level: 0 }] });
  const map = service.skillMapFor(REQUEST);
  assert.ok(map instanceof Map);
  assert.deepEqual([...map.keys()], [GUNNERY]);
  assert.deepEqual(map.get(GUNNERY), { typeID: GUNNERY, skillLevel: 3, trainedSkillLevel: 3, effectiveSkillLevel: 3 });
});

test("the same map is handed back until the member trains, then a new one", () => {
  const { service, setSkills } = flight({ skills: [{ typeID: GUNNERY, level: 3 }] });
  const first = service.skillMapFor(REQUEST);
  assert.equal(service.skillMapFor(REQUEST), first);
  setSkills([{ typeID: GUNNERY, level: 4 }]);
  const second = service.skillMapFor(REQUEST);
  assert.notEqual(second, first);
  assert.equal(second.get(GUNNERY).skillLevel, 4);
});

test("an unknown member or one with no trained skills keeps the authored skills", () => {
  const { service } = flight({ skills: [] });
  assert.equal(service.skillMapFor(REQUEST), null);
  assert.equal(service.skillMapFor({ ...REQUEST, characterID: 1 }), null);
  const entity = hull();
  assert.equal(service.apply(entity, { ...REQUEST, characterID: 1 }), false);
  assert.equal(entity.skillMap, "authored");
});

test("polling a hull is cheap: the member is looked up once a minute, not on every poll", () => {
  const { service, calls, advance } = flight({ skills: [{ typeID: GUNNERY, level: 3 }], fits: () => ({ ok: true }) });
  const entity = hull();
  service.apply(entity, REQUEST);
  for (let poll = 0; poll < 20; poll += 1) { advance(1000); service.apply(entity, REQUEST); }
  assert.equal(calls.actor, 1);
  assert.equal(calls.fits, 1);
  advance(60_000);
  service.apply(entity, REQUEST);
  assert.equal(calls.actor, 2);
});

test("a ladder change makes every hull decide again on its next poll", () => {
  const { service, calls } = flight({ skills: [{ typeID: GUNNERY, level: 3 }], fits: () => ({ ok: true }) });
  const entity = hull();
  service.apply(entity, REQUEST);
  service.apply(entity, REQUEST);
  assert.equal(calls.actor, 1);
  service.invalidate();
  service.apply(entity, REQUEST);
  assert.equal(calls.actor, 2);
});

test("a ladder change re-decides only that corp's hulls", () => {
  const OTHER_CORP = 98000002;
  const OTHER_MEMBER = 90000012;
  const asked = [];
  const service = createMemberFlightSkills({
    getMemberActor: (characterID) => { asked.push(characterID); return { pilotSkills: [{ typeID: GUNNERY, level: 3 }] }; },
    buildSkillMap,
    now: () => 1_000_000,
  });
  const mine = hull();
  const theirs = hull({ itemID: 502 });
  const mineRequest = { characterID: MEMBER, corporationID: CORP, shipTypeID: MERLIN };
  const theirRequest = { characterID: OTHER_MEMBER, corporationID: OTHER_CORP, shipTypeID: MERLIN };
  service.apply(mine, mineRequest);
  service.apply(theirs, theirRequest);
  assert.deepEqual(asked, [MEMBER, OTHER_MEMBER]);
  service.invalidate(CORP);
  service.apply(mine, mineRequest);
  service.apply(theirs, theirRequest);
  assert.deepEqual(asked, [MEMBER, OTHER_MEMBER, MEMBER], "only the changed corp's hull looked its member up again");
  service.invalidate();
  service.apply(mine, mineRequest);
  service.apply(theirs, theirRequest);
  assert.deepEqual(asked, [MEMBER, OTHER_MEMBER, MEMBER, MEMBER, OTHER_MEMBER], "no corp: every hull decides again");
});

test("a hull is refreshed once when its map is set and again only when it changes", () => {
  const { service, setSkills, advance } = flight({ skills: [{ typeID: GUNNERY, level: 3 }] });
  const scene = sceneWithRefresh();
  const entity = hull();
  assert.equal(service.apply(entity, { ...REQUEST, scene }), true);
  assert.equal(scene.refreshed.length, 1);
  assert.equal(scene.refreshed[0][1].broadcast, true);
  advance(61_000);
  service.apply(entity, { ...REQUEST, scene });
  assert.equal(scene.refreshed.length, 1, "nothing changed");
  setSkills([{ typeID: GUNNERY, level: 4 }]);
  advance(61_000);
  service.apply(entity, { ...REQUEST, scene });
  assert.equal(scene.refreshed.length, 2);
  assert.equal(entity.skillMap.get(GUNNERY).skillLevel, 4);
});

test("a member who stops onlining the fit gets the authored skills back, logged once per member and hull", () => {
  const warnings = [];
  let ok = true;
  const { service, setSkills, advance } = flight({ skills: [{ typeID: GUNNERY, level: 3 }], warnings, fits: () => ({ ok, reason: "NOT_ENOUGH_POWER" }) });
  const scene = sceneWithRefresh();
  const entity = hull();
  assert.equal(service.apply(entity, { ...REQUEST, scene }), true);
  assert.notEqual(entity.skillMap, "authored");
  // The CEO edits the fit: the member's skills no longer online it.
  ok = false;
  service.invalidate();
  assert.equal(service.apply(entity, { ...REQUEST, scene }), false);
  assert.equal(entity.skillMap, "authored", "the authored map is restored, not the earlier member map");
  assert.equal(scene.refreshed.length, 2);
  // Unrelated level changes and rechecks do not log again.
  for (const level of [4, 5]) {
    setSkills([{ typeID: GUNNERY, level }]);
    advance(61_000);
    service.apply(entity, { ...REQUEST, scene });
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /member 90000011 flies hull 603 on its authored skills.*NOT_ENOUGH_POWER/);
  // It passes again, then fails again: that is news.
  ok = true;
  advance(61_000);
  assert.equal(service.apply(entity, { ...REQUEST, scene }), true);
  ok = false;
  advance(61_000);
  service.apply(entity, { ...REQUEST, scene });
  assert.equal(warnings.length, 2);
});

test("old entries are dropped: a member unused for ten minutes is logged afresh", () => {
  const warnings = [];
  const { service, advance } = flight({ skills: [{ typeID: GUNNERY, level: 1 }], warnings, fits: () => ({ ok: false, reason: "NOT_ENOUGH_CPU" }) });
  service.apply(hull(), REQUEST);
  advance(11 * 60_000);
  service.apply(hull({ itemID: 502 }), REQUEST);
  assert.equal(warnings.length, 2);
});

test("a fit that cannot be told about, or that onlines, flies on the member's skills", () => {
  for (const verdict of [null, { ok: true }]) {
    const { service } = flight({ skills: [{ typeID: GUNNERY, level: 2 }], fits: () => verdict });
    const entity = hull();
    assert.equal(service.apply(entity, REQUEST), true);
    assert.equal(entity.skillMap.get(GUNNERY).skillLevel, 2);
  }
});

test("wiring: the real flightSkills reads the member service and the ladders, and a ladder change re-decides", () => {
  const { buildFlightSkills } = require("../src/_secondary/playerCorporations/wiring");
  let listener = null;
  const asked = [];
  const service = { getMemberActor: (characterID) => { asked.push(characterID); return { pilotSkills: [{ typeID: GUNNERY, level: 2 }] }; } };
  const ladders = {
    fitsOnGrid: (corporationID, shipTypeID, levels) => ({ ok: levels.get(GUNNERY) === 2 && corporationID === CORP && shipTypeID === MERLIN }),
    onChange: (fn) => { listener = fn; },
  };
  const flying = buildFlightSkills({ service, ladders, log: null, buildSkillMap });
  const entity = hull();
  assert.equal(flying.apply(entity, REQUEST), true);
  assert.equal(entity.skillMap.get(GUNNERY).skillLevel, 2);
  flying.apply(entity, REQUEST);
  assert.equal(asked.length, 1);
  listener(CORP);
  flying.apply(entity, REQUEST);
  assert.equal(asked.length, 2);
});

// ---- on grid ----

function gridScene() {
  const entities = new Map([[1, { itemID: 1, kind: "ship", position: { x: 0, y: 0, z: 0 } }]]);
  return {
    entities,
    sessions: new Map([[1, { _space: { shipID: 1 } }]]),
    dynamicEntities: entities,
    getEntityByID: (id) => entities.get(id) || null,
  };
}

test("a combat op's hull is spawned on its member's skills and follows its training", () => {
  const scene = Object.assign(gridScene(), sceneWithRefresh());
  let nextID = 500;
  const noop = () => {};
  const { service, calls, setSkills, advance } = flight({ skills: [{ typeID: GUNNERY, level: 3 }] });
  const squads = createCombatSquads({
    getScene: () => scene,
    npc: {
      spawnNpcBatchInSystem: (systemID, request) => {
        const id = (nextID += 1);
        scene.entities.set(id, { itemID: id, typeID: MERLIN, kind: "ship", position: request.position, skillMap: new Map() });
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
    flightSkills: service,
    setRepeating: () => 0,
    clearRepeating: noop,
    log: { warn: noop, info: noop },
  });
  const op = {
    opID: `${CORP}-10`,
    corporationID: CORP,
    type: "fleet",
    status: "running",
    staging: { solarSystemID: SYSTEM },
    target: { kind: "hold" },
    attendees: { [MEMBER]: { characterID: MEMBER, name: "Member", shipTypeID: MERLIN, state: "staged" } },
  };
  squads.pollOne(op, 1000);
  const entity = scene.getEntityByID(501);
  assert.equal(entity.skillMap.get(GUNNERY).skillLevel, 3, "spawned on the member's skills");
  assert.equal(scene.refreshed.length, 1, "derived state refreshed before it fights");
  const flying = entity.skillMap;
  // eve.js resets the pilot when it presents a native NPC again; the poll puts it back.
  entity.pilotCharacterID = 0;
  squads.pollOne(op, 2000);
  assert.equal(entity.pilotCharacterID, MEMBER);
  assert.equal(entity.skillMap, flying, "polls inside the minute leave the map alone");
  assert.equal(calls.actor, 1, "and do not look the member up again");
  // The member trains: the next decision after the minute puts the new levels on.
  setSkills([{ typeID: GUNNERY, level: 4 }]);
  advance(61_000);
  squads.pollOne(op, 63_000);
  assert.equal(entity.skillMap.get(GUNNERY).skillLevel, 4);
  assert.equal(scene.refreshed.length, 2, "refreshed at spawn and when the levels changed");
});

test("a mining op's hull keeps the skills it was spawned with: luFleetCore's yield ignores them", () => {
  const scene = gridScene();
  const BELT = 40000001;
  scene.entities.set(BELT, { itemID: BELT, kind: "asteroidBelt", position: { x: 1, y: 0, z: 0 } });
  const noop = () => {};
  const { service } = flight({ skills: [{ typeID: GUNNERY, level: 2 }] });
  const authored = new Map();
  const op = {
    opID: `${CORP}-12`,
    corporationID: CORP,
    type: "mining",
    status: "running",
    staging: { solarSystemID: SYSTEM, beltID: BELT },
    squads: { miner: { squadID: "miner", label: "Miners", slot: "miner", order: { kind: "mine", beltID: BELT } } },
    attendees: { [MEMBER]: { characterID: MEMBER, name: "Member", shipTypeID: VENTURE, state: "staged" } },
  };
  const squads = createOpSquads({
    ladders: {
      isAvailable: () => true,
      listHullDoctrines: () => [{ careerRole: "miner", doctrine: { doctrineID: "venture_1", shipTypeID: VENTURE, hullName: "Venture", role: "mining", modules: [] } }],
    },
    miningOps: {
      spawnManagedIndustrialMiningCrew: (sceneArg, request) => {
        scene.entities.set(701, { itemID: 701, typeID: VENTURE, kind: "ship", position: { x: 2, y: 0, z: 0 }, skillMap: authored });
        return { success: true, data: { fleetRecord: { fleetID: 9 }, memberBindings: request.roster.map((member) => ({ memberID: member.memberID, entityID: 701, role: member.role })) } };
      },
      destroyManagedMiningFleetsByOwner: noop,
    },
    getScene: () => scene,
    flightSkills: service,
    setRepeating: () => 0,
    clearRepeating: noop,
    log: { warn: noop, info: noop },
  });
  squads.attach({ listCalledOps: () => [op], markLost: noop, creditLiveOre: () => ({ success: true }) });
  squads.poll();
  squads.poll();
  assert.equal(scene.getEntityByID(701).skillMap, authored);
});
