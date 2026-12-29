"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCombatTargetAdmission, retaliating, allowsHuntOrder,
  admitsFactionPlayerTarget } = require("../src/space/npc/npcCombatTargetAdmission");
const { createCombatRelations } = require("../src/space/npc/npcCombatRelations");
const threatMemory = require("../src/space/npc/npcThreatMemory");

test("a later attacker does not revoke self defence or hunt admission for an earlier one", () => {
  const f = fixture();
  threatMemory.note(f.controller, 2, 9000, { attackerOwnerID: 22, damageDone: 100 });
  threatMemory.note(f.controller, 3, 9500, { attackerOwnerID: 23, damageDone: 1 });
  Object.assign(f.controller, { lastAggressorID: 3, lastAggressorOwnerID: 23, lastAggressedAtMs: 9500 });
  f.source.livingUniversePirate = true;
  f.setOrder({ mode: "returning" });
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  f.target.cloaked = true;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.target.cloaked = false;
  f.clocks.sim = 69001;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  assert.equal(allowsHuntOrder(f.source, { itemID: 3 }, { mode: "returning" }, 69001, f.controller), true);
});

function fixture() {
  const source = { itemID: 1, kind: "ship", actorClass: "npc",
    livingUniverseFlightID: "flight", npcEngagementPosture: "bystander" };
  const target = { itemID: 2, kind: "ship", actorClass: "player",
    session: { characterID: 22 } };
  const controller = {};
  const controllers = new Map([[1, controller], [2, {}]]);
  const relations = createCombatRelations();
  const config = {};
  const clocks = { sim: 10_000, wall: 9_000_000 };
  const factionReads = [];
  const hostility = {
    isEnabled: () => true,
    getHostilityWindowMs: () => 60_000,
    isAggressionHostile: (character, faction, now) => {
      factionReads.push(now);
      return now < 9_000_100;
    },
    isHostile: () => false,
  };
  let order = null;
  let seenAt;
  const admission = createCombatTargetAdmission({
    config, relations, factionHostilityRuntime: hostility,
    getControllerByEntityID: id => controllers.get(id),
    pirateHuntOrders: { get: (_, now) => order?.untilMs <= now ?
      { ...order, mode: "returning" } : order },
    resolveCombatActorClass: entity => entity?.actorClass,
    getEntityCharacterID: entity => entity?.session?.characterID || 0,
    isCapsuleEntity: entity => entity?.capsule === true,
    isTargetWithinEntityVisibilityScope: (_, entity) => entity?.local !== false,
    isEntityInActiveWarp: entity => entity?.warping === true,
    isEntityCloakedForCombatTargeting: entity => entity?.cloaked === true,
    isIgnoredInvulnerablePlayer: entity => entity?.invulnerable === true,
    canSee: (_, entity, now) => { seenAt = now; return entity?.visible !== false; },
    getSimTimeMs: () => clocks.sim,
    wallClock: () => clocks.wall,
  });
  return { source, target, controller, controllers, relations, config, clocks,
    hostility, factionReads, ...admission, setOrder: value => { order = value; },
    seenAt: () => seenAt };
}

test("employer faction peace outranks explicit hostility and manual hunt orders for living NPCs", () => {
  const f = fixture();
  Object.assign(f.source, { corporationID: 1000127, warFactionID: 500001, npcEngagementPosture: "predator" });
  Object.assign(f.target, { actorClass: "npc", corporationID: 1000141, warFactionID: 500012,
    npcRole: "miner", livingUniverseFlightID: "other" });
  f.controller.combatGroupID = "raid";
  f.controllers.get(2).combatGroupID = "crew";
  f.relations.set("raid", "crew", "hostile");
  f.controller.manualOrder = { type: "attack", targetID: 2 };
  f.setOrder({ mode: "committed", targetID: 2 });
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true);
  assert.equal(f.isDeclaredHostileNpcPair(f.source, f.target), false);
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.target.corporationID = 1000134;
  assert.equal(f.isDeclaredHostileNpcPair(f.source, f.target), true);
  assert.equal(f.isValidCombatTarget(f.source, f.target), true, "other pirate factions remain opponents");
});

test("belt rats admit miners while ordinary NPC pairs and visibility rules stay protected", () => {
  const f = fixture();
  f.target.actorClass = "npc";
  f.target.npcRole = "miner";
  delete f.source.livingUniverseFlightID;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.controller.operatorKind = "asteroidBeltRat";
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  f.target.cloaked = true;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.target.cloaked = false;
  f.target.npcRole = "hauler";
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
});

// The LU monitor sandbox and `/npc` spawn authored pool definitions, which
// carry no operator kind and no living-universe pirate flag -- only the
// profile's faction. Keying predation on the operator kind alone left a
// sandbox-spawned Guristas gang reading as a friend of the crew it landed on.
test("an authored pirate is admitted against a crew on its profile faction alone", () => {
  const f = fixture();
  delete f.source.livingUniverseFlightID;
  Object.assign(f.target, { actorClass: "npc", npcRole: "miner" });
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.source.warFactionID = 500010;
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  assert.equal(f.isDeclaredHostileNpcPair(f.source, f.target), true);
  // Predation is mutual: the crew may shoot back without a manual order.
  assert.equal(f.isDeclaredHostileNpcPair(f.target, f.source), true);
});

test("a pirate faction does not set two pirates, or a pirate's own crew, against each other", () => {
  const f = fixture();
  delete f.source.livingUniverseFlightID;
  f.source.warFactionID = 500010;
  Object.assign(f.target, { actorClass: "npc", warFactionID: 500011 });
  assert.equal(f.isDeclaredHostileNpcPair(f.source, f.target), false);
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  // A crew employed by a pirate faction inherits its employer's faction. The
  // working role has to outrank it, or the crew would prey on itself.
  f.target.npcRole = "miner";
  f.source.npcRole = "miner";
  assert.equal(f.isDeclaredHostileNpcPair(f.source, f.target), false);
});

test("an explicitly declared hostile group is admitted without a predation role", () => {
  const f = fixture();
  delete f.source.livingUniverseFlightID;
  f.target.actorClass = "npc";
  f.controller.combatGroupID = "raiders";
  f.controllers.get(2).combatGroupID = "wardens";
  assert.equal(f.isDeclaredHostileNpcPair(f.source, f.target), false);
  f.relations.set("raiders", "wardens", "hostile");
  assert.equal(f.isDeclaredHostileNpcPair(f.source, f.target), true);
});

// One window, the threat memory's, rather than the faction hostility window here and sixty
// seconds in `retaliating`: self defence and retaliation now end on the same millisecond.
test("self defence follows simulation time while wall time races ahead", () => {
  const f = fixture();
  Object.assign(f.controller, { lastAggressorID: 2, lastAggressedAtMs: 9_000 });
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  f.clocks.wall += 1_000_000;
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  f.clocks.sim = 69_000;
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  f.clocks.sim = 69_001;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.clocks.sim = 8_999;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
});

test("the pilot of an attacking drone is admitted, unrelated pilots are not", () => {
  const f = fixture();
  Object.assign(f.controller, { lastAggressorID: 99, lastAggressorOwnerID: 22,
    lastAggressedAtMs: 9_000 });
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  f.target.session.characterID = 23;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
});

test("faction admission and posture promotion retain wall-clock expiry", () => {
  const f = fixture();
  f.source.warFactionID = 5;
  for (const wall of [9_000_000, 9_000_100]) {
    f.clocks.wall = wall;
    const expected = wall === 9_000_000;
    assert.equal(f.isValidCombatTarget(f.source, f.target), expected);
    assert.equal(admitsFactionPlayerTarget("responder", 0, 22, 5,
      f.hostility, wall), expected);
  }
  assert.deepEqual(f.factionReads, [9_000_000, 9_000_000, 9_000_100, 9_000_100]);
});

test("hunt commitment, owner retaliation and its exact expiry share one rule", () => {
  const f = fixture();
  Object.assign(f.source, { livingUniversePirate: true,
    npcEngagementPosture: "predator", systemID: 31_000_005 });
  f.setOrder({ mode: "stalking" });
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.setOrder({ mode: "committed", targetID: 2 });
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  assert.equal(f.seenAt(), f.clocks.sim);
  // Stalking is the mode that still holds a hull off an unnamed target, so it is
  // the one that exposes the retaliation window: the 60-second memory is
  // inclusive at its edge and `retaliating` and `allowsHuntOrder` read the same
  // edge on the same clock.
  f.setOrder({ mode: "stalking" });
  Object.assign(f.controller, { lastAggressorID: 99, lastAggressorOwnerID: 22,
    lastAggressedAtMs: 9_000 });
  for (const [now, expected] of [[8_999, false], [69_000, true], [69_001, false]]) {
    assert.equal(retaliating(f.controller, now), expected);
    assert.equal(allowsHuntOrder(f.source, f.target, { mode: "stalking" }, now,
      f.controller), expected);
    assert.equal(f.isValidCombatTarget(f.source, f.target, { nowMs: now }), expected);
  }
});

// A HULL DECLINING A HUNT IS NOT A HULL DECLINING A FIGHT.
//
// `pirateHuntOrders.get` answers `{mode: "staging"}` for every living pirate
// whose flight has no order, which is most of them most of the time, and
// refusing the target here took the guns, the EWAR lane, the orbit band and the
// drone wing with it. Only the two modes that mean "somebody else's target" --
// stalking a mark, or committed to a named one -- still refuse.
test("staging and retreating hulls engage what is already on their grid", () => {
  const f = fixture();
  Object.assign(f.source, { livingUniversePirate: true,
    npcEngagementPosture: "predator", systemID: 31_000_005 });
  for (const mode of ["staging", "returning", "regrouping"]) {
    f.setOrder({ mode });
    assert.equal(f.isValidCombatTarget(f.source, f.target), true, mode);
  }
  f.setOrder({ mode: "stalking" });
  assert.equal(f.isValidCombatTarget(f.source, f.target), false,
    "a scout's cover is the job, so it still holds off");
  f.setOrder({ mode: "committed", targetID: 3 });
  assert.equal(f.isValidCombatTarget(f.source, f.target), false,
    "a commitment names one hull and this is not it");
});

test("native hunt orders and hull retaliation both read scene time after LU issue converts the deadline", () => {
  const f = fixture();
  Object.assign(f.source, { livingUniversePirate: true,
    npcEngagementPosture: "predator", systemID: 31_000_005 });
  // Committed to somebody else is the order that refuses this target; when it
  // expires the gang is `returning`, which engages what is in front of it. So
  // the flip is observable. The LU writer has already rebased the deadline to
  // scene time; wall time cannot expire the native store early.
  f.setOrder({ mode: "committed", targetID: 3, untilMs: f.clocks.sim + 100 });
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.clocks.wall += 100;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.clocks.sim += 100;
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  // Retaliation remains on the same hull clock and admits this attacker even
  // while a live commitment still names somebody else.
  f.clocks.sim -= 100;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  Object.assign(f.controller, { lastAggressorID: 2, lastAggressedAtMs: f.clocks.sim - 1 });
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
});

test("declared NPC enemies need no operator handshake; allies and neutrals hold fire", () => {
  const f = fixture();
  f.target.actorClass = "npc";
  f.controller.combatGroupID = "corporation:a";
  f.controllers.get(2).combatGroupID = "corporation:b";
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.relations.set("corporation:a", "corporation:b", "hostile");
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  assert.equal(f.isFriendlyCombatTarget(f.target, f.source), false);
  for (const relation of ["friendly", "neutral", null]) {
    f.relations.set("corporation:a", "corporation:b", relation);
    assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  }
  f.controllers.get(2).combatGroupID = "corporation:a";
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.source.npcEngagementPosture = "predator";
  f.source.corporationID = 1;
  f.target.corporationID = 2;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false,
    "a hunter cannot ignore its declared group to attack another corporation");
});

test("legacy NPC handshake and same-team protection remain available", () => {
  const f = fixture();
  f.target.actorClass = "npc";
  for (const controller of f.controllers.values()) {
    controller.operatorKind = "encounter";
    controller.behaviorOverrides = { allowFriendlyNpcTargets: true };
  }
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  for (const controller of f.controllers.values()) controller.combatTeamID = "wing";
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.controller.manualOrder = { type: "attack", targetID: 2 };
  assert.equal(f.isValidCombatTarget(f.source, f.target), true,
    "an ungrouped operator order still overrides the legacy team rule");
});

test("retaliation does not bypass visibility, warp, cloak, invulnerability or pod rules", () => {
  const f = fixture();
  Object.assign(f.controller, { lastAggressorID: 2, lastAggressedAtMs: 9_000 });
  for (const [field, value] of [["local", false], ["warping", true],
    ["cloaked", true], ["invulnerable", true], ["capsule", true]]) {
    f.target[field] = value;
    assert.equal(f.isValidCombatTarget(f.source, f.target), false, field);
    delete f.target[field];
  }
  f.target.capsule = true;
  f.target.ownerID = 22;
  assert.equal(f.isValidCombatTarget(f.source, f.target,
    { allowPodKill: true, allowedCapsuleOwnerID: 22 }), false, "owner #295 forbids NPC capsule attacks even with an old opt-in");
  assert.equal(f.isValidCombatTarget(f.source, f.target,
    { allowPodKill: true, allowedCapsuleOwnerID: 23 }), false);
});

// Owner 23 Dec 2026: Abyssal enemies and Drifters may target pods where stock lets them; all others never.
function podFixture(mark) {
  const f = fixture();
  delete f.source.livingUniverseFlightID;
  Object.assign(f.source, mark);
  f.target.ownerID = 22;
  assert.equal(f.isValidCombatTarget(f.source, f.target), true, "control: the same target in a ship is valid");
  f.target.capsule = true;
  return (options) => f.isValidCombatTarget(f.source, f.target, options);
}

test("Abyssal enemies and Drifters may target a pod where stock lets them", () => {
  const TRIGLAVIAN = 500026, DRIFTERS = 500024;
  for (const [who, mark] of [["Abyssal rogue drone", { evejsAbyssalInstanceID: 7 }],
    ["Abyssal Triglavian", { evejsAbyssalInstanceID: 7, warFactionID: TRIGLAVIAN }], ["Drifter", { warFactionID: DRIFTERS }]]) {
    const pod = podFixture(mark);
    assert.equal(pod({ allowPodKill: true }), true, who);
    assert.equal(pod({ allowPodKill: true, allowedCapsuleOwnerID: 22 }), true, `${who}: the pod of the pilot it is after`);
    assert.equal(pod({ allowPodKill: true, allowedCapsuleOwnerID: 23 }), false, `${who}: another pilot's pod`);
    assert.equal(pod({ allowPodKill: false }), false, `${who}: stock did not allow it`);
    assert.equal(pod({}), false, `${who}: nobody allowed it`);
  }
});

test("nobody else ever targets a pod, whatever the opt-in says", () => {
  for (const [who, mark] of [["belt rat", { operatorKind: "asteroidBeltRat", warFactionID: 500010 }],
    ["mission rat", { dungeonEncounterKey: "mission:1", warFactionID: 500019 }], ["CONCORD", { actorClass: "concord", warFactionID: 500006 }],
    ["Triglavian in known space", { warFactionID: 500026 }]]) {
    assert.equal(podFixture(mark)({ allowPodKill: true }), false, who);
  }
  const lu = fixture();
  Object.assign(lu.controller, { lastAggressorID: 2, lastAggressedAtMs: 9_000 });
  assert.equal(lu.isValidCombatTarget(lu.source, lu.target, { allowPodKill: true }), true, "control: an LU pilot answers the ship");
  lu.target.capsule = true;
  assert.equal(lu.isValidCombatTarget(lu.source, lu.target, { allowPodKill: true }), false, "LU pilot");
  lu.source.warFactionID = 500024;
  assert.equal(lu.isValidCombatTarget(lu.source, lu.target, { allowPodKill: true }), false, "LU pilot, whatever its faction");
});

test("a null-sec gank still takes the pod only once its unlock time has passed", () => {
  // The fixture's scene clock stands at 10,000.
  assert.equal(podFixture({ gankPodUnlockSimMs: 10_001 })({ allowPodKill: true }), false);
  assert.equal(podFixture({ gankPodUnlockSimMs: 10_000 })({}), true);
});

test("drone targeting configuration and signature floor still apply", () => {
  const f = fixture();
  f.target.actorClass = "drone";
  f.target.signatureRadius = 10;
  assert.equal(f.isValidCombatTarget(f.source, f.target), true);
  f.config.npcPlayerDronesTargetable = false;
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  f.config.npcPlayerDronesTargetable = true;
  assert.equal(f.isValidCombatTarget(f.source, f.target,
    { ignoreDronesBelowSignatureRadius: 11 }), false);
});

// SPEC-pirate-friendship-ongrid-20261103 row F2 (owner rule of 02 Nov 2026): when either side is an LU
// flight, the Angel / Guristas / Serpentis trio leave each other alone; Blood Raiders and Sansha fight all.
const CORP = { angel: 1000133, guristas: 1000127, serpentis: 1000135, bloodRaiders: 1000134, sansha: 1000162 };
function luPair(gangCorporationID, targetCorporationID, targetRole = "miner") {
  const f = fixture();
  Object.assign(f.source, { corporationID: gangCorporationID, npcEngagementPosture: "predator",
    livingUniverseFlightID: "gang" });
  Object.assign(f.target, { actorClass: "npc", corporationID: targetCorporationID, livingUniverseFlightID: "crew",
    ...(targetRole === "miner" ? { npcRole: "miner" } : { npcEngagementPosture: "predator" }) });
  return f;
}

test("F2: an LU Guristas gang and an LU Angel miner are friends both ways", () => {
  const f = luPair(CORP.guristas, CORP.angel);
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true);
  assert.equal(f.isFriendlyCombatTarget(f.target, f.source), true);
  assert.equal(f.isDeclaredHostileNpcPair(f.source, f.target), false);
  assert.equal(f.isDeclaredHostileNpcPair(f.target, f.source), false);
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
});

test("F2: two LU predator gangs, Angel and Serpentis, are friends both ways", () => {
  const f = luPair(CORP.angel, CORP.serpentis, "gang");
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true);
  assert.equal(f.isFriendlyCombatTarget(f.target, f.source), true);
  assert.equal(f.isDeclaredHostileNpcPair(f.source, f.target), false);
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
  assert.equal(f.isValidCombatTarget(f.target, f.source), false);
});

test("F2 control: Blood Raiders and Sansha stay valid targets for and against every pirate", () => {
  for (const [gang, target, role] of [[CORP.bloodRaiders, CORP.angel, "miner"],
    [CORP.sansha, CORP.bloodRaiders, "miner"], [CORP.guristas, CORP.sansha, "gang"]]) {
    const f = luPair(gang, target, role);
    assert.equal(f.isFriendlyCombatTarget(f.source, f.target), false, `${gang} vs ${target}`);
    assert.equal(f.isValidCombatTarget(f.source, f.target), true, `${gang} vs ${target}`);
  }
});

// Port 261115.2: upstream deleted airCombatPolicy.isBattleShot (the AIR fleet battle is gone) and
// put a flashpoint encounter rule in its place. LU's admission called isBattleShot on every target
// check; these pin that a check no longer throws and that LU's police, escort and pirate answers
// are what they were. Only an entity carrying `flashpointKey` (upstream's observatory flashpoint
// NPCs) reaches the new rule; no LU hull carries one.
test("261115.2: a target check runs without the removed AIR battle rule", () => {
  const f = luPair(CORP.guristas, CORP.angel);
  // The fields the old isBattleShot rule read; harmless now.
  f.source.airEncounterSlot = "hostile:1";
  f.target.airEncounterSlot = "companion:1";
  assert.doesNotThrow(() => f.isFriendlyCombatTarget(f.source, f.target));
  assert.doesNotThrow(() => f.isValidCombatTarget(f.source, f.target));
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true, "F2 friends stay friends");
  assert.equal(f.isValidCombatTarget(f.source, f.target), false);
});

test("261115.2: pirates still prey on a Blood Raiders target and leave F2 friends alone", () => {
  const prey = luPair(CORP.bloodRaiders, CORP.angel, "miner");
  assert.equal(prey.isFriendlyCombatTarget(prey.source, prey.target), false);
  assert.equal(prey.isValidCombatTarget(prey.source, prey.target), true);
  const friends = luPair(CORP.angel, CORP.serpentis, "gang");
  assert.equal(friends.isValidCombatTarget(friends.source, friends.target), false);
});

test("261115.2: an escort under an attack order may shoot the NPC it was ordered on, not others", () => {
  const f = fixture();
  delete f.source.livingUniverseFlightID;
  Object.assign(f.target, { actorClass: "npc" });
  delete f.target.session;
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true, "two NPCs are friends by default");
  f.controller.manualOrder = { type: "attack", targetID: 2 };
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), false, "the ordered target is fair game");
  f.controller.manualOrder = { type: "attack", targetID: 3 };
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true, "an order on another hull changes nothing");
});

test("261115.2: CONCORD keeps its crimewatch answers", () => {
  const criminalTimer = require("../src/space/liveEvents/livingCriminalTimer");
  criminalTimer.resetForTests();
  try {
    const f = fixture();
    Object.assign(f.source, { actorClass: "concord" });
    delete f.source.livingUniverseFlightID;
    Object.assign(f.target, { actorClass: "npc", livingUniverseFlightID: "lu" });
    delete f.target.session;
    criminalTimer.note(f.target, f.clocks.sim);
    assert.equal(f.isFriendlyCombatTarget(f.source, f.target), false, "a criminal LU hull is CONCORD's to fight");
    f.target.actorClass = "concord";
    delete f.target.livingUniverseFlightID;
    assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true, "CONCORD does not fight CONCORD");
  } finally {
    criminalTimer.resetForTests();
  }
});

test("261115.2: the flashpoint rule decides only for flashpoint NPCs", () => {
  const f = fixture();
  delete f.source.livingUniverseFlightID;
  Object.assign(f.target, { actorClass: "npc", nativeNpc: true });
  delete f.target.session;
  // An LU or ordinary NPC with no flashpointKey: the old answer.
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true);
  Object.assign(f.source, { flashpointKey: "fp", flashpointInstanceID: 7, flashpointRole: "lobbyFriendly" });
  Object.assign(f.target, { flashpointKey: "fp", flashpointInstanceID: 7, flashpointRole: "lobbyFriendly" });
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true, "same site, same side");
  f.target.flashpointRole = "attacker";
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), false, "same site, other side");
  f.target.flashpointInstanceID = 8;
  // Upstream: crossfire belongs to its own encounter, so another site's ships are left alone.
  assert.equal(f.isFriendlyCombatTarget(f.source, f.target), true, "another site is not this fight");
});
