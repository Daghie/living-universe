"use strict";
// SPEC-roaming-newcomer-joins-verdict-20261104 (CPL, FROZEN + AMENDMENT 1 FROZEN, b20): a pirate wing that lands where its faction
// group holds a C1 verdict takes it (the group re-assesses with it counted, design case d), and a pirate gang OUT of its corridor
// (pirate=false: permitsHunt is false there) that is armed by a player's faction aggression timer runs C1 as one group (fight
// together or leave together), never the bystander lock-then-nbl-flee scatter.
// Live: Sansha 1352 (b19 d07d, f1l1s1350): [LivingHostility] pirate=false anyHostile=true shouldArm=true -> ~6 s of locks -> 4 x
// nbl-flee km=10000000 c1=none to 4 points. Guristas 0830/0839 (BV-1JG / 6NJ8-V): a passing gang nbl-fled 9 s after it landed beside
// a marked player, with NO [LivingHostility] line.
//
// Real scene, real hulls, real NPC controllers and behaviour loop; the flights are ticked by the runtime's own scheduler
// (runScheduledFlights: processRoamingFlight / tickNativePhysical / missionJourneys.tick) and armed by the runtime's own hostility
// sync (machines.syncHostilityPostures), as the living tick runs them.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

if (!skip) {
  const fs = require("node:fs"), path = require("node:path");
  fs.cpSync(path.join(require("./helpers/referenceData").LIVE_DATA_DIR, "factions"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "factions"), { recursive: true });
}

function spawnGroupOfSize(npcData, size) {
  const group = npcData.listNpcSpawnGroups().find(g => Array.isArray(g.entries) && !/concord/i.test(g.spawnGroupID) &&
    g.entries.every(e => npcData.getNpcProfile(e.profileID)) &&
    g.entries.reduce((n, e) => n + Math.max(1, Number(e.count) || 1), 0) === size);
  assert.ok(group, `a spawn group of ${size} exists`);
  return group.spawnGroupID;
}

const OUT = 30002718;   // Rancer: lowsec, no Guristas corridor -> a Guristas gang there is pirate=false (BYSTANDER posture)
const IN = 30002813;    // Tama: inside the Guristas corridor -> pirate=true (PREDATOR), the control
const CORP = 1000127;   // Guristas
let stageIndex = 0;     // each stage starts two hours after the last: the hostility sync throttle and the timers are module state

const { isEntityInActiveWarp } = require("../src/space/destiny/simulation/warpPhase");
const inWarp = e => String(e.mode || "").toUpperCase() === "WARP" || Boolean(e.sessionlessWarpIngress) ||
  Boolean(require("../src/space/runtime").scenes.get(Number(e.systemID))?.hasQueuedWarpOrder(e));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const warpsOf = (lines, id, sender) => lines.filter(l => l.startsWith(`[LivingWarp] flight=${id} `) && (!sender || l.includes(` sender=${sender} `)));
const verdictLines = (lines, id) => lines.filter(l => l.startsWith(`[LivingPilot] flight=${id} `) && / state=\S*->(fight|leave) /.test(l));
const linesOf = (lines, id) => lines.filter(l => l.includes(`flight=${id} `)).join("\n");

// A stage: one system, one gate, one prey player (with or without the Guristas aggression timer). Gangs are added with addGang:
//   kind "roaming": a roaming kernel group camping the gate (processRoamingFlight owns its tick);
//   kind "route":   a PASSING gang on a network route, no roaming group, no journey (tickNativePhysical owns it);
//   kind "journey": a passing gang holding a mission journey at the gate (missionJourneys.tick owns it).
function stage(t, { system = OUT, gangs = [], preyName = "Apocalypse", preyTimer = true, players = [] } = {}) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const kernel = require("../src/space/npc/ambientTraffic/livingRoamingKernel");
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const native = require("../src/space/npc/nativeNpcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const npc = require("../src/space/npc/npcService");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const hostility = require("../src/services/character/factionHostilityRuntime");
  const helpers = require("./helpers/livingWorld");
  const affiliations = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
  require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles.reset();
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  runtime.combatPilots.dropGrid(system);
  runtime.fighterEscape.reset();
  stageIndex += 1;
  const now = Date.now() + stageIndex * 2 * 3_600_000;
  const scene = space.ensureScene(system);
  let simNow = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  t.mock.method(Date, "now", () => simNow);
  const gate = worldData.getStargatesForSystem(system)[0];
  const anchor = worldData.getStaticSceneForSystem(system).find(a => Number(a.itemID) === Number(gate.itemID)) || gate;
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog").getLivingProfileID("jita_pirate_standard_kestrel_v4");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const plan = runtime.createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_800_000_000_000);
  const homeStationID = Object.values(plan.actors).find(a => a.corporationID === CORP).homeStationID;
  const factionID = affiliations.getCorporationAffiliation(CORP).factionID;
  const pirate = system !== OUT;
  const roaming = kernel.createState({ seed: 42 });
  const allActors = [], flights = [], byID = new Map();
  for (const g of gangs) {
    const actors = Array.from({ length: g.hulls }, (_x, i) => helpers.actor(`${g.id}-${i}`, { ...governance, profileID,
      shipTypeID: profile.shipTypeID, role: "highsec_pirate", corporationID: CORP, homeStationID, currentSystemID: system,
      stockDrawn: true, flightID: g.id }));
    const flight = helpers.flight(g.id, actors, { family: "pirate", homeCorporationID: CORP, homeStationID, homeFactionID: factionID,
      routeID: `${g.id}-route`, operationalBaseStationID: homeStationID, spawnGroupID: spawnGroupOfSize(npcData, g.hulls),
      currentSystemID: system, currentNodeIndex: 0, direction: 1, entityIDs: [],
      // A gang staged with landed:false is not on the grid (nor due) until land() stands its hulls up.
      materialized: g.landed !== false, nextTransitionAtMs: g.landed === false ? now + 24 * 3_600_000 : now,
      // The corridor policy of a live saved assignment (permitsHunt reads it): Guristas hunt only in their corridor.
      dynamicRouteSpec: { lowsecPolicyRevision: 1 }, doctrineFactionKey: "guristas",
      ...(g.kind === "roaming"
        ? { phase: "roaming_camping", roamingGroupID: `${g.id}_group`, roamingPhase: "camping", roamingGateID: gate.itemID }
        : { phase: "gate_arrival" }) });
    if (g.kind === "roaming") {
      const { group } = kernel.upsertTaskGroup(roaming, {
        groupID: `${g.id}_group`, systemIDs: [system, Number(gate.destinationSolarSystemID || gate.destinationID || system + 1)],
        memberFlightIDs: [flight.flightID], timing: { transit: 60_000 },
      }, now - 60_000);
      Object.assign(group, {
        phase: kernel.PHASE.CAMPING, currentSystemID: system, currentGateID: gate.itemID, routeCursor: 0, direction: 1,
        nextActionAtMs: now + 30 * 60_000,
        presence: { windowID: `${g.id}-window`, kind: "gate_camp", systemID: system, gateID: gate.itemID,
          fromMs: now - 60_000, untilMs: now + 30 * 60_000, keys: [`system:${system}`] },
      });
    }
    allActors.push(...actors); flights.push(flight); byID.set(g.id, { g, flight, actors, hulls: [] });
  }
  const { state } = helpers.installUniverse({ runtime, actors: allActors, flights, roamingConflict: roaming, nowMs: now,
    corporateTerritories: plan.corporateTerritories });
  runtime._testing.setRouteDefinitionsForTest(gangs.map(g => ({ routeID: `${g.id}-route`, kind: "network", systemIDs: [system],
    endpointStationIDs: [homeStationID, homeStationID] })));
  const shipType = name => types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === name && x.published);
  const sessions = [], ships = [];
  const addPlayer = ({ name, characterID, itemID, offset = 9_000, timer = false }) => {
    const type = shipType(name);
    const ship = space._testing.buildShipEntityForTesting({ characterID, corporationID: 1000035 }, {
      itemID, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
      spaceState: { position: { x: anchor.position.x + offset, y: anchor.position.y, z: anchor.position.z }, mode: "STOP" }, radius: 30,
    }, system);
    scene.dynamicEntities.set(ship.itemID, ship);
    ship.session = { characterID, _space: { shipID: ship.itemID } };
    const key = 997000 + stageIndex * 10 + sessions.length;
    scene.sessions.set(key, ship.session);
    sessions.push(key); ships.push(ship);
    // The faction aggression timer, as factionHostilityRuntime stamps it when this player shoots a Guristas hull anywhere.
    if (timer) assert.ok(hostility.markHostile(characterID, factionID, simNow), "the Guristas aggression timer is set");
    const health = { shieldCapacity: 1e9, armorHP: 1e9, structureHP: 1e9 };
    const keep = () => { Object.assign(ship, health); ship.passiveDerivedState = { ...ship.passiveDerivedState, ...health }; };
    keep();
    return ship;
  };
  const preyCharacter = 92100000 + stageIndex;
  const prey = addPlayer({ name: preyName, characterID: preyCharacter, itemID: 9988401000000 + stageIndex, timer: preyTimer });
  const others = players.map((p, i) => addPlayer({ ...p, characterID: 92200000 + stageIndex * 10 + i,
    itemID: 9988402000000 + stageIndex * 10 + i }));
  const refresh = scene.refreshShipEntityDerivedState;
  t.mock.method(scene, "refreshShipEntityDerivedState", (entityOrID, options) => {
    const result = refresh.call(scene, entityOrID, options);
    const ship = ships.find(s => s.itemID === Number(entityOrID?.itemID || entityOrID));
    if (ship) { const health = { shieldCapacity: 1e9, armorHP: 1e9, structureHP: 1e9 }; Object.assign(ship, health);
      ship.passiveDerivedState = { ...ship.passiveDerivedState, ...health }; }
    return result;
  });
  const spawned = [];
  t.after(() => {
    for (const e of spawned) npc.destroyNpcControllerByEntityID(e.itemID);
    for (const e of spawned) scene.dynamicEntities.delete(e.itemID);
    for (const ship of ships) scene.dynamicEntities.delete(ship.itemID);
    for (const key of sessions) scene.sessions.delete(key);
    runtime.combatPilots.dropGrid(system);
    runtime.fighterEscape.reset();
  });
  // A gang's hulls appear on the gate grid (the wing landed / was stood up), as the runtime stamps them for this system.
  function land(id) {
    const entry = byID.get(id);
    entry.actors.forEach(actor => {
      const result = native.spawnNativeNpcEntityInSystem(system, { profileQuery: profileID, entityType: "npc", transient: true,
        runtimeKind: "nativeAmbient", anchorEntity: anchor, operatorKind: "livingUniverse", broadcast: false, skipInitialBehaviorTick: true,
        distanceFromSurfaceMeters: 8000, corporationIDOverride: CORP });
      assert.equal(result.success, true, result.errorMsg);
      const e = result.data.entity;
      e.livingUniversePirate = true; e.livingUniverseFlightID = id; e.npcEngagementPosture = pirate ? "predator" : "bystander";
      e.npcRole = "highsec_pirate"; e.warFactionID = factionID;
      actor.liveEntityID = e.itemID; actor.state = "physical"; entry.flight.entityIDs.push(e.itemID); entry.hulls.push(e); spawned.push(e);
    });
    entry.flight.leadEntityID = entry.flight.entityIDs[0];
    entry.flight.materialized = true;
    entry.flight.nextTransitionAtMs = simNow;
    if (entry.g.kind === "journey") {
      const assigned = runtime.journeys.assign(id, { ownerID: `${id}-owner`, kind: "conflict_attack",
        destination: { systemID: system, anchorID: gate.itemID }, holdPosition: true }, simNow);
      assert.equal(assigned.success, true, `journey assigned (${assigned.errorMsg})`);
    }
    runtime.machines.rebuildFlightSchedule(simNow, "test");
    return entry.hulls;
  }
  for (const g of gangs) if (g.landed !== false) land(g.id);
  return { runtime, space, scene, prey, others, spawned, anchor, gate, behavior, npc, state, factionID, system, hostility, land,
    flight: id => byID.get(id).flight, hulls: id => byID.get(id).hulls,
    get simNow() { return simNow; },
    // One second of the world: scene, the hulls' behaviour loop, the runtime's flight scheduler, then the hostility sync (it keeps
    // its own 5 s interval), in the living tick's order.
    tick(seconds, each = null) {
      for (let i = 0; i < seconds; i += 1) {
        simNow += 1000; scene.tick(simNow);
        const ids = spawned.filter(e => scene.dynamicEntities.has(e.itemID)).map(e => e.itemID);
        for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
        behavior.tickControllersByEntityID(scene, ids, simNow);
        runtime.machines.runScheduledFlights(space, simNow);
        runtime.machines.syncHostilityPostures(space, simNow);
        if (each) each(simNow, i + 1);
      }
    } };
}

function capture(t) {
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  return lines;
}

// Watches a gang for a window: when each hull first locked the prey / warped, locks after its leave line, removals from the grid.
function watch(s, id, target = s.prey) {
  const w = { lockedAt: new Map(), warpedAt: new Map(), removed: new Set(), lockedOther: new Set(), start: s.simNow };
  w.step = now => {
    for (const e of s.hulls(id)) {
      if (!w.lockedAt.has(e.itemID) && e.lockedTargets?.has?.(target.itemID)) w.lockedAt.set(e.itemID, (now - w.start) / 1000);
      for (const other of s.others) if (e.lockedTargets?.has?.(other.itemID)) w.lockedOther.add(e.itemID);
      if (!w.warpedAt.has(e.itemID) && inWarp(e)) w.warpedAt.set(e.itemID, (now - w.start) / 1000);
      if (!s.scene.dynamicEntities.has(e.itemID)) w.removed.add(e.itemID);
    }
  };
  return w;
}

// Leave together (R4 + IPL N5): the gang's hulls land within 100 km of each other, off the gate grid.
function assertLeftTogether(s, id, lines) {
  const hulls = s.hulls(id);
  assert.ok(hulls.every(e => !inWarp(e)), `landed\n${linesOf(lines, id)}`);
  assert.ok(hulls.every(e => dist(e.position, s.anchor.position) > 1_000_000), `the gang is off the gate grid\n${linesOf(lines, id)}`);
  const far = Math.max(...hulls.flatMap(a => hulls.map(b => dist(a.position, b.position))));
  assert.ok(far <= 100_000, `the hulls land within 100 km of each other (${Math.round(far / 1000)} km)\n${linesOf(lines, id)}`);
}

// ---- R2 / R2b / R2c / R3 / TO-3: the out-of-corridor gang armed by a faction aggression timer --------------------------------

// R2 (RED-FIRST; Sansha 1352 shape): an out-of-corridor ROAMING gang, armed by the timer of a much stronger player on its grid, writes
// one C1 line per hull (leave) and leaves together: 0 locks after the leave line, every warp a fighter-escape warp, 0 nbl-flee.
test("R2: an out-of-corridor roaming gang armed by a stronger player's faction timer leaves as one group (C1 leave, 0 nbl-flee, 0 locks)", { skip }, t => {
  const s = stage(t, { gangs: [{ id: "rg", hulls: 2, kind: "roaming" }] });
  const lines = capture(t);
  const w = watch(s, "rg");
  s.tick(60, w.step);
  assert.deepEqual(warpsOf(lines, "rg", "nbl-flee"), [], `no bystander nbl-flee scatter\n${linesOf(lines, "rg")}`);
  const verdicts = verdictLines(lines, "rg");
  assert.equal(verdicts.length, 2, `one C1 line per hull\n${linesOf(lines, "rg")}`);
  assert.ok(verdicts.every(l => l.includes("->leave ")), `2 Kestrels against an Apocalypse leave\n${verdicts.join("\n")}`);
  assert.equal(w.lockedAt.size, 0, `no hull locks the player (hold fire from the leave line)\n${linesOf(lines, "rg")}`);
  assert.equal(new Set(warpsOf(lines, "rg", "fighter-escape").map(l => l.match(/ ship=(\d+)/)[1])).size, 2, "both hulls escape by the plan");
  assert.deepEqual([...w.removed], [], "no ball removed from the grid");
  assertLeftTogether(s, "rg", lines);
});

// R2b (RED-FIRST; AMENDMENT 1, IPL A1): the same for a PASSING gang on a network route (no roaming group): one C1 line per hull,
// leave flies through tickNativePhysical -> fighterEscape.physical, together, 0 nbl-flee, 0 locks after the leave line.
test("R2b: an out-of-corridor PASSING route gang armed by a faction timer leaves as one group (0 nbl-flee, together)", { skip }, t => {
  const s = stage(t, { gangs: [{ id: "pg", hulls: 2, kind: "route" }] });
  const lines = capture(t);
  const w = watch(s, "pg");
  s.tick(60, w.step);
  assert.deepEqual(warpsOf(lines, "pg", "nbl-flee"), [], `no nbl-flee scatter\n${linesOf(lines, "pg")}`);
  const verdicts = verdictLines(lines, "pg");
  assert.equal(verdicts.length, 2, `one C1 line per hull\n${linesOf(lines, "pg")}`);
  assert.ok(verdicts.every(l => l.includes("->leave ")), verdicts.join("\n"));
  assert.equal(w.lockedAt.size, 0, `0 locks after the leave line\n${linesOf(lines, "pg")}`);
  assertLeftTogether(s, "pg", lines);
});

// R2c (RED-FIRST; the 0830 trigger): the passing gang lands beside a marked player and is never shot. Its arm decision was already
// logged in the system it came from (flight._hostilityArmLogged stays true: logHostilityArmDecision prints only a CHANGE, and nothing
// resets it when the flight leaves a system), so the sync arms it with no [LivingHostility] line; the promotion table's bystander set
// (movementMode flee) locks the player and nbl-flees each hull to its own point 8 s later. Fixed: a C1 line or nothing, never a
// silent nbl-flee scatter.
test("R2c: a passing out-of-corridor gang landing beside a marked player (no shot, arm already logged) writes a C1 line or nothing, never a silent scatter", { skip }, t => {
  const s = stage(t, { gangs: [{ id: "pc", hulls: 3, kind: "route", landed: false }] });
  const lines = capture(t);
  s.flight("pc")._hostilityArmLogged = true;   // armed in the system it came from
  s.land("pc");
  const w = watch(s, "pc");
  s.tick(45, w.step);
  const flee = warpsOf(lines, "pc", "nbl-flee");
  assert.deepEqual(flee, [], `no nbl-flee scatter\n${linesOf(lines, "pc")}`);
  const verdicts = verdictLines(lines, "pc");
  if (w.lockedAt.size > 0 || warpsOf(lines, "pc").length > 0) {
    assert.equal(verdicts.length, 3, `whatever the gang did, it did it on a C1 line (one per hull)\n${linesOf(lines, "pc")}`);
    assert.equal(new Set(verdicts.map(l => l.match(/->(fight|leave) /)[1])).size, 1, "one verdict for the whole gang");
  }
});

// R3 (CPL pick, LU Fights point): a LONE out-of-corridor gang stronger than the timer-holding player fights it: one fight line per
// hull, it locks that player only (a second player on the grid with no timer is not attacked: corridor rule), 0 warps.
test("R3: a lone out-of-corridor gang stronger than the timer holder fights it (fight lines, locks that player only, 0 warps)", { skip }, t => {
  const s = stage(t, { gangs: [{ id: "lg", hulls: 4, kind: "roaming" }], preyName: "Rifter",
    players: [{ name: "Rifter", offset: 12_000, timer: false }] });
  const lines = capture(t);
  const w = watch(s, "lg");
  s.tick(40, w.step);
  const verdicts = verdictLines(lines, "lg");
  assert.equal(verdicts.length, 4, `one C1 line per hull\n${linesOf(lines, "lg")}`);
  assert.ok(verdicts.every(l => l.includes("->fight ")), verdicts.join("\n"));
  assert.ok(w.lockedAt.size > 0, `the gang locks the timer holder\n${linesOf(lines, "lg")}`);
  assert.deepEqual([...w.lockedOther], [], "the player with no timer is not locked (no unprovoked start out of corridor)");
  assert.deepEqual(warpsOf(lines, "lg"), [], `no hull warps\n${linesOf(lines, "lg")}`);
  assert.ok(s.hulls("lg").every(e => s.scene.dynamicEntities.has(e.itemID)), "every hull still on the grid");
});

// TO-3 (Test Orch gate row): an out-of-corridor gang, roaming AND passing, armed by the faction mark on a player grid -> exactly one
// C1 verdict for the gang (every hull the same verdict, no flip), never lock-then-nbl-flee to separate points.
for (const kind of ["roaming", "route"]) {
  for (const preyName of ["Rifter", "Apocalypse"]) {
    test(`TO-3 (${kind}, vs ${preyName}): exactly one C1 verdict for the out-of-corridor gang, no lock-then-scatter`, { skip }, t => {
      const s = stage(t, { gangs: [{ id: "tg", hulls: 3, kind }], preyName });
      const lines = capture(t);
      const w = watch(s, "tg");
      s.tick(45, w.step);
      const verdicts = verdictLines(lines, "tg");
      assert.equal(verdicts.length, 3, `one C1 line per hull, no re-judge flip\n${linesOf(lines, "tg")}`);
      const kinds = new Set(verdicts.map(l => l.match(/->(fight|leave) /)[1]));
      assert.equal(kinds.size, 1, `one verdict for the whole gang\n${verdicts.join("\n")}`);
      assert.deepEqual(warpsOf(lines, "tg", "nbl-flee"), [], `0 nbl-flee\n${linesOf(lines, "tg")}`);
      if (kinds.has("leave")) {
        assert.equal(w.lockedAt.size, 0, "leave: 0 locks");
        assertLeftTogether(s, "tg", lines);
      } else {
        assert.ok(w.lockedAt.size > 0, "fight: the gang locks the timer holder");
        assert.deepEqual(warpsOf(lines, "tg"), [], "fight: no warp");
      }
    });
  }
}

// Journey gang (LU Fights AMENDMENT 1 change 1, IPL A2; runs because journey-leave-holds-fire is in the base): an out-of-corridor gang
// holding a mission journey, armed by a stronger player's timer, holds fire and leaves to ONE shared point (journey-leave), together.
test("R2-journey: an out-of-corridor JOURNEY gang armed by a faction timer leaves to one shared point, holding fire", { skip }, t => {
  const s = stage(t, { gangs: [{ id: "jg", hulls: 2, kind: "journey" }] });
  const lines = capture(t);
  const w = watch(s, "jg");
  s.tick(60, w.step);
  const verdicts = verdictLines(lines, "jg");
  assert.equal(verdicts.length, 2, `one C1 line per hull\n${linesOf(lines, "jg")}`);
  assert.ok(verdicts.every(l => l.includes("->leave ")), verdicts.join("\n"));
  assert.equal(w.lockedAt.size, 0, `0 locks after the leave line\n${linesOf(lines, "jg")}`);
  // A journey leave warps with the loop's flee sender (journey-leave-holds-fire), but every hull to the wing's ONE shared point:
  // one warp per hull, and they land together (the scatter sent each hull to its own point, hundreds of km apart or more).
  const warps = warpsOf(lines, "jg");
  assert.equal(new Set(warps.map(l => l.match(/ ship=(\d+)/)[1])).size, 2, `every hull warps out\n${linesOf(lines, "jg")}`);
  assert.equal(warps.length, 2, `one warp per hull\n${linesOf(lines, "jg")}`);
  assertLeftTogether(s, "jg", lines);
});

// ---- R1 / C3 / C5 / W: a wing lands on a grid where its faction group holds a verdict -------------------------------------------

// The group A (4 Kestrels, roaming) is shot by a Rifter and FIGHTS; the Rifter keeps shooting A.
function fightingGroup(t, { bHulls = 2, bKind = "roaming", preyName = "Rifter", aHulls = 4 } = {}) {
  const s = stage(t, { gangs: [{ id: "ga", hulls: aHulls, kind: "roaming" }, { id: "gb", hulls: bHulls, kind: bKind, landed: false }],
    preyName, preyTimer: false });
  const lines = capture(t);
  s.tick(2);
  assert.equal(s.npc.noteNpcIncomingAggression(s.hulls("ga")[0], s.prey, s.simNow).success, true);
  return { s, lines };
}

// R1 (RED-FIRST): gang A holds a FIGHT verdict against a player; gang B (same faction) lands -> B joins: every B hull locks the attacker,
// a C1 line for B, 0 nbl-flee, 0 removals of B during the fight (IPL N3: held like a pinned wing until hot).
test("R1: a pirate wing landing where its group FIGHTS joins the fight (B locks the attacker, a C1 line, 0 nbl-flee, 0 removals)", { skip }, t => {
  const { s, lines } = fightingGroup(t);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(s.system, s.factionID), "fight", "precondition: A fights");
  s.tick(3, now => s.npc.noteNpcIncomingAggression(s.hulls("ga")[0], s.prey, now));
  s.land("gb");
  s.runtime.combatPilots.landing(s.system);   // the landing event (noteArrival -> livingFlightArrived)
  const w = watch(s, "gb");
  s.tick(40, (now, second) => {
    if (second % 3 === 0) s.npc.noteNpcIncomingAggression(s.hulls("ga")[0], s.prey, now);   // the fight goes on
    w.step(now);
  });
  assert.equal(verdictLines(lines, "gb").filter(l => l.includes("->fight ")).length, 2, `a fight line per B hull\n${linesOf(lines, "gb")}`);
  assert.equal(w.lockedAt.size, 2, `every B hull locks the attacker\n${linesOf(lines, "gb")}`);
  assert.deepEqual(warpsOf(lines, "gb", "nbl-flee"), [], "0 nbl-flee");
  assert.deepEqual([...w.removed], [], "0 removals of B during the fight");
  assert.ok(s.hulls("gb").every(e => !inWarp(e)), "B stays on the grid");
});

// R1 with a timer: the attacker shooting A holds the Guristas timer, so the hostility sync also arms B (the 1352 shape: B landed
// beside the fight, [LivingHostility] pirate=false shouldArm=true, ~6 s of locks, then 4 x nbl-flee). B joins the fight instead.
test("R1-timer: the hostility sync arming the newcomer does not scatter it: B joins A's fight (0 nbl-flee)", { skip }, t => {
  const { s, lines } = fightingGroup(t);
  assert.ok(s.hostility.isAggressionHostile(s.prey.session.characterID, s.factionID), "precondition: shooting A gave the timer");
  s.tick(3, now => s.npc.noteNpcIncomingAggression(s.hulls("ga")[0], s.prey, now));
  s.land("gb");
  const w = watch(s, "gb");
  s.tick(40, (now, second) => {
    if (second % 3 === 0) s.npc.noteNpcIncomingAggression(s.hulls("ga")[0], s.prey, now);
    w.step(now);
  });
  assert.deepEqual(warpsOf(lines, "gb", "nbl-flee"), [], `0 nbl-flee\n${linesOf(lines, "gb")}`);
  assert.equal(verdictLines(lines, "gb").filter(l => l.includes("->fight ")).length, 2, `a fight line per B hull\n${linesOf(lines, "gb")}`);
  assert.equal(w.lockedAt.size, 2, "every B hull locks the attacker");
  assert.deepEqual([...w.removed], [], "0 removals");
});

// W (LU Perf, binding): B on a FIGHT grid for 30 s -> fightHull once per hull (one rearm each), 0 assess beyond the one landing
// assess, c1Fight changes <= 1 per hull.
test("W: B joining a fight costs one landing assess, one fight rearm per hull, c1Fight set once", { skip }, t => {
  const { s, lines } = fightingGroup(t);
  s.tick(3);
  const transition = require("../src/space/npc/livingCombatTransition");
  const rearms = new Map();
  const realRearm = transition.rearm;
  t.mock.method(transition, "rearm", args => {
    const id = Number(args?.entity?.itemID) || 0;
    rearms.set(id, (rearms.get(id) || 0) + 1);
    return realRearm.call(transition, args);
  });
  s.land("gb");
  const flips = new Map();
  for (const e of s.hulls("gb")) {
    let value = e.c1Fight;
    Object.defineProperty(e, "c1Fight", { configurable: true, enumerable: true, get: () => value,
      set: v => { if (Boolean(v) !== Boolean(value)) flips.set(e.itemID, (flips.get(e.itemID) || 0) + 1); value = v; } });
  }
  const before = s.runtime.combatPilots.brain.counters.assess;
  s.runtime.combatPilots.landing(s.system);
  s.tick(30);
  assert.equal(s.runtime.combatPilots.brain.counters.assess - before, 1, `one assess (the landing's)\n${linesOf(lines, "gb")}`);
  for (const e of s.hulls("gb")) {
    assert.equal(rearms.get(e.itemID) || 0, 1, `one fight rearm for B hull ${e.itemID}`);
    assert.ok((flips.get(e.itemID) || 0) <= 1, `c1Fight changed at most once on ${e.itemID}`);
    assert.equal(e.c1Fight, true, "B carries the fight flag");
  }
});

// R1 hold (IPL N3): a joined wing is held like a pinned one until it is hot. With no aggression stamp left on its hulls and no lock
// yet, the roaming tick keeps the fight flag (and skips projection / cleanup) while its group fights and the attacker is on its grid.
test("R1-hold: a joined roaming wing keeps its fight flag on the roaming tick before it is hot (held like a pinned wing)", { skip }, t => {
  const { s } = fightingGroup(t);
  s.tick(3, now => s.npc.noteNpcIncomingAggression(s.hulls("ga")[0], s.prey, now));
  s.land("gb");
  s.runtime.combatPilots.landing(s.system);
  assert.ok(s.hulls("gb").every(e => e.c1Fight === true), "B joined");
  for (const e of s.hulls("gb")) { const c = s.npc.getControllerByEntityID(e.itemID); c.lastAggressedAtMs = 0; }
  s.flight("gb").nextTransitionAtMs = s.simNow;
  s.runtime.machines.rebuildFlightSchedule(s.simNow, "test");
  s.runtime.machines.runScheduledFlights(s.space, s.simNow + 1);
  assert.ok(s.hulls("gb").every(e => e.c1Fight === true), "the roaming tick keeps B's fight flag while its group fights");
  assert.ok(s.hulls("gb").every(e => s.scene.dynamicEntities.has(e.itemID)), "B stays on the grid");
});

// C6 (IPL N2): the fight flag is kept only while the group fights and its attacker is on the grid: once the attacker is gone the
// roaming tick clears it as before (after the aggression grace that pins any shot wing).
test("C6: a joined roaming wing's fight flag clears on the roaming tick once the attacker has left the grid", { skip }, t => {
  const { s } = fightingGroup(t);
  s.tick(3, now => s.npc.noteNpcIncomingAggression(s.hulls("ga")[0], s.prey, now));
  s.land("gb");
  s.runtime.combatPilots.landing(s.system);
  assert.ok(s.hulls("gb").every(e => e.c1Fight === true), "B joined");
  s.prey.position = { x: s.prey.position.x + 50_000_000, y: s.prey.position.y, z: s.prey.position.z };   // warped off the grid
  for (const e of s.hulls("gb")) { const c = s.npc.getControllerByEntityID(e.itemID); c.lastAggressedAtMs = 0; }
  for (const e of [...s.hulls("gb"), ...s.hulls("ga")]) { e.lockedTargets?.clear?.(); }
  s.tick(20);
  assert.ok(s.hulls("gb").every(e => e.c1Fight !== true), "B's fight flag is cleared");
});

// W-timer (LU Perf condition 5): a timer-armed gang on a FIGHT grid for 30 s costs ONE answer (one landing / hit call from the
// hostility sync), even when a hull of it stays dormant (here: knocked back to dormant after it joined), and <= 1 assessment
// beyond the landing's own.
test("W-timer: a timer-armed newcomer on a FIGHT grid for 30 s is answered once (1 landing/hit call, <= 1 extra assess)", { skip }, t => {
  const { s } = fightingGroup(t);
  assert.ok(s.hostility.isAggressionHostile(s.prey.session.characterID, s.factionID), "precondition: the attacker holds the timer");
  s.tick(3, now => s.npc.noteNpcIncomingAggression(s.hulls("ga")[0], s.prey, now));
  const brain = s.runtime.combatPilots.brain;
  let fromSync = 0, inSync = false;
  const sync = s.runtime.machines.syncHostilityPostures;
  t.mock.method(s.runtime.machines, "syncHostilityPostures", (...args) => { inSync = true; try { return sync(...args); } finally { inSync = false; } });
  for (const name of ["landing", "hit"]) {
    const real = brain[name];
    t.mock.method(brain, name, (...args) => { if (inSync) fromSync += 1; return real.apply(brain, args); });
  }
  s.land("gb");
  const before = brain.counters.assess;
  s.tick(30, (now, second) => {
    if (second === 6) for (const e of s.hulls("gb")) { const c = s.npc.getControllerByEntityID(e.itemID); if (c) c.runtimeKind = "nativeAmbient"; }
  });
  assert.equal(fromSync, 1, "one answer from the hostility sync for the whole window");
  assert.ok(brain.counters.assess - before <= 2, `<= 1 assessment beyond the landing's (${brain.counters.assess - before})`);
});

// W-timer-leave (CPL + LU Perf): the same count where the group LEAVES (a newcomer holding fire may stay nativeAmbient):
// one answer from the hostility sync over 30 s, <= 2 assessments.
test("W-timer-leave: a timer-armed newcomer where its group LEAVES is answered once (1 landing/hit call, <= 2 assess)", { skip }, t => {
  const { s, lines } = fightingGroup(t, { aHulls: 2, bHulls: 1, preyName: "Apocalypse" });
  assert.equal(s.runtime.combatPilots.brain.verdictOf(s.system, s.factionID), "leave", "precondition: A leaves");
  assert.ok(s.hostility.isAggressionHostile(s.prey.session.characterID, s.factionID), "precondition: the attacker holds the timer");
  s.tick(2);
  const brain = s.runtime.combatPilots.brain;
  let fromSync = 0, inSync = false;
  const sync = s.runtime.machines.syncHostilityPostures;
  t.mock.method(s.runtime.machines, "syncHostilityPostures", (...args) => { inSync = true; try { return sync(...args); } finally { inSync = false; } });
  for (const name of ["landing", "hit"]) {
    const real = brain[name];
    t.mock.method(brain, name, (...args) => { if (inSync) fromSync += 1; return real.apply(brain, args); });
  }
  s.land("gb");
  const before = brain.counters.assess;
  s.tick(30);
  assert.equal(fromSync, 1, `one answer from the hostility sync for the whole window\n${linesOf(lines, "gb")}`);
  assert.ok(brain.counters.assess - before <= 2, `<= 2 assessments (${brain.counters.assess - before})`);
  assert.equal(verdictLines(lines, "gb").filter(l => l.includes("->leave ")).length, 1, `B takes the leave\n${linesOf(lines, "gb")}`);
});

// C3: the group's verdict is LEAVE (A weaker, already leaving) and B lands, A+B still weaker -> B holds fire and leaves with the group.
test("C3: B landing where its group LEAVES (still weaker with B) holds fire and leaves too", { skip }, t => {
  const { s, lines } = fightingGroup(t, { aHulls: 2, bHulls: 1, preyName: "Apocalypse" });
  assert.equal(s.runtime.combatPilots.brain.verdictOf(s.system, s.factionID), "leave", "precondition: A leaves");
  s.tick(2);
  s.land("gb");
  s.runtime.combatPilots.landing(s.system);
  const w = watch(s, "gb");
  s.tick(60, w.step);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(s.system, s.factionID), "leave", "A+B still weaker: the group still leaves");
  assert.equal(verdictLines(lines, "gb").filter(l => l.includes("->leave ")).length, 1, `a leave line for B\n${linesOf(lines, "gb")}`);
  assert.equal(w.lockedAt.size, 0, "B locks nothing");
  assert.deepEqual(warpsOf(lines, "gb", "nbl-flee"), [], "0 nbl-flee");
  assert.ok(warpsOf(lines, "gb", "fighter-escape").length >= 1, `B leaves by its escape plan\n${linesOf(lines, "gb")}`);
  assertLeftTogether(s, "gb", lines);
});

// C5 (LU Fights alignment + IPL N6): A holds LEAVE and its hull is still ALIGNING on the grid (escape warp ordered, not started); B
// lands and (A + B) >= hostile -> one fight line for the group, A's escape is cancelled and its pending warp stopped at the flip:
// A never leaves the grid, B and A fight together.
test("C5: B landing while its group is still ALIGNING to leave turns the group to FIGHT: the aligning A hull stays and fights", { skip }, t => {
  const { s, lines } = fightingGroup(t, { aHulls: 1, bHulls: 4, preyName: "Thorax" });
  assert.equal(s.runtime.combatPilots.brain.verdictOf(s.system, s.factionID), "leave", "precondition: one Kestrel leaves a Thorax");
  const a = s.hulls("ga")[0];
  for (let i = 0; i < 5 && !inWarp(a); i += 1) s.tick(1);   // A's escape plan orders its warp: A aligns
  assert.ok(inWarp(a) && !isEntityInActiveWarp(a), "precondition: A is aligning its escape warp, not in warp yet");
  s.land("gb");
  s.runtime.combatPilots.landing(s.system);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(s.system, s.factionID), "fight", "A + B is strong enough: the group fights");
  assert.equal(s.runtime.fighterEscape.active("ga"), false, "A's escape is cancelled");
  const w = watch(s, "gb");
  let aOff = false;
  const observe = now => { w.step(now); if (dist(a.position, s.anchor.position) > 1_000_000) aOff = true; };
  s.tick(1, observe);   // Apply the real queued Stop inside the original 30-second window.
  assert.ok(!inWarp(a), "A's queued or aligning escape warp is stopped at the flip (IPL N6)");
  s.tick(29, observe);
  assert.equal(aOff, false, `A never leaves the grid after the fight line\n${linesOf(lines, "ga")}`);
  assert.ok(verdictLines(lines, "ga").some(l => l.includes("leave->fight ")), `A's fight line\n${linesOf(lines, "ga")}`);
  assert.ok(w.lockedAt.size > 0, "B locks the attacker");
});

// ---- controls ----------------------------------------------------------------------------------------------------------

// C1: a gang lands alone, no verdict on the grid and no timer anywhere -> unchanged: nothing starts, no C1 line, hulls stay dormant.
// C2 (corridor rule): out of corridor, the player has NO timer against Guristas -> the gang starts nothing.
test("C1 + C2: an out-of-corridor gang beside a player with no Guristas timer starts nothing (no C1 line, no lock, dormant)", { skip }, t => {
  const s = stage(t, { gangs: [{ id: "cg", hulls: 4, kind: "roaming" }], preyName: "Rifter", preyTimer: false });
  const lines = capture(t);
  const w = watch(s, "cg");
  s.tick(30, w.step);
  assert.deepEqual(verdictLines(lines, "cg"), [], "no C1 line");
  assert.equal(w.lockedAt.size, 0, "no lock");
  assert.deepEqual(warpsOf(lines, "cg"), [], "no warp");
  assert.ok(s.hulls("cg").every(e => s.npc.getControllerByEntityID(e.itemID)?.runtimeKind === "nativeAmbient"), "the hulls stay dormant");
});

// C4: an IN-corridor gang (pirate=true) with the same timer is armed by the pirate path, unchanged: [LivingHostility] pirate=true,
// its hulls woken without the promotion table's bystander run, and no C1 line from the arming itself.
test("C4: an in-corridor gang armed by the timer keeps the pirate arming path (pirate=true, no bystander run, no timer C1 line)", { skip }, t => {
  const s = stage(t, { system: IN, gangs: [{ id: "ig", hulls: 2, kind: "roaming" }] });
  const lines = capture(t);
  s.tick(6);
  assert.ok(lines.some(l => l.startsWith("[LivingHostility] flight=ig ") && l.includes(" pirate=true ") && l.includes(" shouldArm=true")),
    linesOf(lines, "ig"));
  for (const e of s.hulls("ig")) {
    const c = s.npc.getControllerByEntityID(e.itemID);
    assert.equal(c.runtimeKind, "nativeCombat", "woken");
    assert.notEqual(c.behaviorOverrides?.movementMode, "flee", "not the bystander run");
  }
  assert.ok(!lines.some(l => l.startsWith("[LivingPilot] flight=ig ") && l.includes(" reason=timer")), "no timer answer in corridor");
});
