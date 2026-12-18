"use strict";
// b21 item 1 (logi movement anchor) and #354 (a released escort wing is not left pinned by its own locks), on a real grid:
// real scene, real materialised wings, real NPC controllers (fixture: helpers/combatGuardWorld, the Utopia gate scene).
// SPEC-b21-item1-logi-anchor-on-cab73846-20261107.md. ONE file, ONE scheduled job (owner rule 06 Nov 21:25).
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const G = require("./helpers/combatGuardWorld");
const { isEntityInActiveWarp } = require("../src/space/destiny/simulation/warpPhase");
const damageModel = require("../src/space/combat/damage");
const { applyWeaponDamageToTarget } = require("../src/space/runtime/targetDamageApplication");

const LOGI = "lore_minmatar_police_escort_logistics_competent_scythe_v1";
const FULL = () => ({ damage: 0, armorDamage: 0, shieldCharge: 1, charge: 1 });
const dist = (a, b) => Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z);
const surface = (a, b) => dist(a, b) - Number(a.radius || 0) - Number(b.radius || 0);
const hp = e => { const l = damageModel.getEntityCurrentHealthLayers(e); return l.shield + l.armor + l.structure; };
// Soft checks: every row of a case runs and reports, so one failing row never hides the others.
const softChecks = () => {
  const failed = [];
  return { failed, check: (ok, message) => { if (!ok) failed.push(message); } };
};

// The fixture's one-wing call (report strength 3) is answered by the first wing alone. A heavier report makes the protection call
// BOTH real wings, through the same ownerHitsHauler -> protection.report -> flyToGate path; everything else is arrivedWithoutCall.
function arriveStrong(f, strength = 4.5) {
  const npc = require("../src/space/npc/npcService");
  f.hostility.markHostile(f.OWNER, f.ANGELS);
  f.runtime.protection.report(f.client, { id: `aggression:${f.client.flightID}:${f.UTOPIA}`, source: "witness",
    systemID: f.UTOPIA, anchorID: f.gate.itemID, strength, attackerEntityIDs: [f.prey.itemID], replace: true,
    lifetimeMs: 15 * 60_000 }, f.NOW);
  f.runtime.protection.tick(f.NOW + 500);
  G.flyToGate(f);
  for (const g of f.guards) assert.equal(g.materialized, true, `${g.flightID} materialised`);
  f.hostility._reset();
  f.client.securityAssignment = null;
  for (const g of f.guards) for (const id of g.entityIDs) npc.getControllerByEntityID(id).manualOrder = null;
  for (const g of f.guards) { g.missionJourney = null; g.phase = "gate_dwell"; g.currentNodeIndex = 1; }
}

// A wing of `size` damage/tackle Merlins plus its added logistics hull, fighting a player on the Utopia gate grid.
// `otherWing`: a REAL second wing (same faction, its own flight, materialised through the same path) of that many hulls stands on
// the grid: friendly to the logistics hull, but not its wing-mates.
function stage(t, { size = 3, otherWing = 0 } = {}) {
  const fightRoles = require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles;
  fightRoles.reset();                      // entity ids repeat from case to case
  t.after(() => fightRoles.reset());
  const wings = [{ flightID: "guard", size, logi: LOGI }];
  if (otherWing) wings.push({ flightID: "friend", size: otherWing });
  const f = G.setup(t, { wings });
  try { otherWing ? arriveStrong(f) : G.arrivedWithoutCall(f); } catch (error) {
    t.diagnostic("second wing did not materialise: " + f.guards.map(g => `${g.flightID} materialized=${g.materialized} phase=${g.phase} journey=${g.missionJourney && g.missionJourney.status} err=${g.lastError}`).join(" | "));
    throw error;
  }
  const npc = require("../src/space/npc/npcService");
  const wingIDs = f.guard.entityIDs.slice();
  const strangers = otherWing ? f.guards[1].entityIDs.slice() : [];
  const ids = [...wingIDs, ...strangers];
  const hull = id => f.scene.getEntityByID(id);
  const logi = wingIDs[wingIDs.length - 1], friends = wingIDs.slice(0, -1);
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
  const equipment = require("../src/space/npc/npcEquipment");
  // Every movement command any hull is given (by native tick), and what the logistics hull is held on.
  const log = { issued: [], held: 0, samples: 0, cycles: [] };
  for (const kind of ["followBall", "orbit"]) {
    const real = port[kind].bind(port);
    t.mock.method(port, kind, (entity, targetID, ...rest) => {
      if (entity && ids.includes(entity.itemID)) log.issued.push({ id: entity.itemID, kind, targetID, at: f.clock.now });
      return real(entity, targetID, ...rest);
    });
  }
  // Applied repair HP: the HP the logistics hull's own remote-repair cycle really added to its target (native cycle).
  const assistance = require("../src/space/modules/assistanceModuleRuntime");
  const cycle = assistance.executeAssistanceModuleCycle;
  t.mock.method(assistance, "executeAssistanceModuleCycle", args => {
    const target = args && args.scene && args.effectState ? args.scene.getEntityByID(Number(args.effectState.targetID)) : null;
    const before = target ? hp(target) : 0;
    const result = cycle(args);
    if (args && args.entity && args.entity.itemID === logi && target) {
      log.cycles.push({ at: f.clock.now, targetID: target.itemID, hp: hp(target) - before, ok: Boolean(result && result.success) });
    }
    return result;
  });
  for (const id of ids) for (const effect of port.effects(hull(id))) {
    if (effect && !/Afterburner|Microwarp/i.test(String(effect.effectName))) {
      port.deactivateGenericModule(hull(id), effect.moduleID, { reason: "npc", deferUntilCycle: false });
    }
  }
  const place = (id, ofEntity, meters, axis = 1) => {
    const e = hull(id), gap = meters + Number(e.radius || 0) + Number(ofEntity.radius || 0);
    e.position = { x: ofEntity.position.x + gap * axis, y: ofEntity.position.y, z: ofEntity.position.z };
    e.velocity = { x: 0, y: 0, z: 0 };
  };
  const module = () => equipment.getNpcAssistanceModules(hull(logi))
    .find(m => ["remoteShield", "remoteArmor"].includes(m.definition.family));
  const repRange = () => Number(equipment.estimateNpcAssistanceEffectiveRange(hull(logi), module().moduleItem));
  // Player damage on a friend through the real damage path (the player is the attacker). Returns the HP removed.
  const hurt = (id, amount) => {
    const before = hp(hull(id));
    applyWeaponDamageToTarget(f.scene, f.prey, hull(id), { em: 0, thermal: 0, kinetic: amount, explosive: 0 }, f.clock.now);
    return before - hp(hull(id));
  };
  const maxHpOf = id => (l => l.shield + l.armor + l.structure)(damageModel.getEntityMaxHealthLayers(hull(id)));
  const held = () => {
    const e = hull(logi);
    return (e.mode === "ORBIT" || e.mode === "FOLLOW") && e.targetEntityID === f.prey.itemID;
  };
  const issuedTo = (id, targetID) => log.issued.filter(c => c.id === id && c.targetID === targetID);
  const verdict = () => f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS);
  f.prey.conditionState = FULL();
  return { f, npc, ids, strangers, logi, friends, hull, port, equipment, log, place, hurt, maxHpOf, held, issuedTo, verdict,
    repRange, module, fightRoles,
    // Native ticks (scene tick + the wing's thinks), sampled for the player-anchor counters.
    tick(seconds = 1, each = null) {
      return G.tickHulls(f, ids, seconds, { each: now => { log.samples += 1; if (held()) log.held += 1; if (each) each(now); } });
    } };
}

test("LA1 world: in a real fight the logistics hull anchors on its damaged friend, never the player; reps land; damage hulls unchanged", { skip }, t => {
  const s = stage(t);
  const { f, logi } = s;
  const { failed, check } = softChecks();
  const [tackler, a, b] = s.friends;
  const R = s.repRange();
  assert.ok(R > 0, "the logistics hull has a rep reach");
  // The friends already fight near the player; the logistics hull starts 25 km from its patient `a`, inside rep reach and lock range (the
  // approach from beyond reach is LA2 P0).
  s.place(tackler, f.prey, 4000, -1); s.place(a, f.prey, 2500); s.place(b, f.prey, 2500, -1);
  s.place(logi, s.hull(a), 25_000, 1);
  t.diagnostic(`rep reach ${Math.round(R)} m; logi starts ${Math.round(surface(s.hull(logi), s.hull(a)))} m from patient a`);
  // Real player damage on `a`: the hit starts the fight and `a` needs repairs.
  const dealt = s.hurt(a, s.maxHpOf(a) * 0.25);
  assert.ok(dealt > 0, `real player damage landed on the patient: ${dealt}`);
  let ticks = 0;
  while (s.verdict() !== "fight" && ticks < 10) { s.tick(1); ticks += 1; }
  assert.equal(s.verdict(), "fight", "the wing is in a real FIGHT verdict");
  // From FIGHT: 10 native scene ticks. The player keeps hurting `a` (every other tick).
  let playerHp = 0, minGap = Infinity;
  const playerCommandsBefore = s.issuedTo(logi, f.prey.itemID).length, heldBefore = s.log.held, cyclesBefore = s.log.cycles.length;
  for (let i = 0; i < 10; i += 1) {
    if (i % 2 === 0) playerHp += s.hurt(a, s.maxHpOf(a) * 0.03);
    s.tick(1);
    minGap = Math.min(minGap, surface(s.hull(logi), s.hull(a)));
  }
  const repairedHp = s.log.cycles.slice(cyclesBefore).filter(c => c.targetID === a && c.ok).reduce((n, c) => n + c.hp, 0);
  const playerCommands = s.issuedTo(logi, f.prey.itemID).length - playerCommandsBefore, heldSamples = s.log.held - heldBefore;
  t.diagnostic(`FIGHT+10: repaired HP ${Math.round(repairedHp)}, player HP ${Math.round(playerHp)}, min gap ${Math.round(minGap)} m, ` +
    `player-anchored commands ${playerCommands}, held samples ${heldSamples}`);
  check(playerHp > 0, "real player damage was applied during the window");
  check(minGap <= R, `the logistics hull reached rep range of its patient: ${Math.round(minGap)} <= ${Math.round(R)}`);
  check(repairedHp > 0, `repair HP was applied on the patient (${repairedHp})`);
  check(playerCommands === 0, `ORBIT/FOLLOW issued against the player: ${playerCommands}`);
  check(heldSamples === 0, `ORBIT/FOLLOW held on the player for ${heldSamples} native ticks`);
  // Control: the damage hulls are not logistics; they keep flying against the player exactly as before.
  check([tackler, a, b].some(id => s.issuedTo(id, f.prey.itemID).length > 0), "damage/tackle hulls still receive their orders against the player");
  assert.deepEqual(failed, []);
});

test("LA2 world: approach from beyond reach, patient switch, removal, healed-centre, lone hold; a wrong-wing casualty is never the anchor", { skip }, t => {
  const s = stage(t, { size: 2, otherWing: 3 });
  const { f, logi } = s;
  const { failed, check } = softChecks();
  const [a, b] = s.friends;               // the logistics hull's wing-mates
  const [x, x2, x3] = s.strangers;        // a REAL second wing: friendly, but another flight
  assert.notEqual(s.hull(x).livingUniverseFlightID, s.hull(logi).livingUniverseFlightID);
  const R = s.repRange();
  s.place(a, f.prey, 2500); s.place(b, f.prey, 2500, -1);
  s.place(x, f.prey, 6000, 1); s.place(x2, f.prey, 6500, 1); s.place(x3, f.prey, 7000, 1);   // nearer to the logistics hull than its own wing-mates
  s.place(logi, s.hull(a), R * 1.2, 1);   // beyond rep reach of every wounded friend
  assert.ok(s.hurt(a, s.maxHpOf(a) * 0.05) > 0, "real player damage starts the fight");
  let started = 0;
  while (s.verdict() !== "fight" && started < 10) { s.tick(1); started += 1; }
  assert.equal(s.verdict(), "fight", "the wing is in a real FIGHT verdict");
  // Scripted wounds (re-applied every tick so the logistics hull's own reps do not heal the scenario away).
  const hurtTo = (id, need) => { if (s.hull(id)) s.hull(id).conditionState = { damage: 0, armorDamage: need, shieldCharge: 1 - need, charge: 1 }; };
  const otherWingWounds = { [x]: 0.95, [x2]: 0.9, [x3]: 0.9 };   // the other wing is the worst off of all
  let wounds = {};
  const script = () => { for (const id of s.ids) hurtTo(id, wounds[id] || 0); };
  const settle = (seconds = 4) => s.tick(seconds, script);
  const anchorOf = () => { const e = s.hull(logi); return e.mode === "FOLLOW" ? e.targetEntityID : 0; };
  const noPlayerAnchor = phase => {
    check(s.issuedTo(logi, f.prey.itemID).length === 0, `${phase}: ORBIT/FOLLOW issued against the player`);
    check(s.log.held === 0, `${phase}: ORBIT/FOLLOW held on the player (${s.log.held} ticks)`);
  };
  // P0: only a is wounded and it is beyond rep reach: still the movement candidate; the hull closes the gap.
  wounds = { [a]: 0.3 };
  const gap0 = surface(s.hull(logi), s.hull(a));
  settle(3);
  check(anchorOf() === a, `P0: beyond rep reach the wounded wing-mate is still the anchor (${a}), got ${anchorOf()}`);
  check(surface(s.hull(logi), s.hull(a)) < gap0, "P0: the hull is closing on its patient");
  noPlayerAnchor("P0");
  // P1: a, b wounded (b worse); x (other flight) is the worst of all and the nearest.
  wounds = { [a]: 0.3, [b]: 0.6, ...otherWingWounds };
  settle();
  check(anchorOf() === b, `P1: anchored on the worst-off wing-mate b (${b}), got ${anchorOf()}`);
  noPlayerAnchor("P1");
  // P2: b healed: the anchor switches to a at the next normal thinks.
  wounds = { [a]: 0.3, ...otherWingWounds };
  settle();
  check(anchorOf() === a, `P2: switched to ${a} once b was healed, got ${anchorOf()}`);
  noPlayerAnchor("P2");
  // P3: a removed from the grid while wounded: no stale anchor; nobody in the wing needs repairs -> the wing's centre (b).
  f.scene.removeDynamicEntity(a);
  wounds = { ...otherWingWounds };
  settle();
  const mode3 = s.hull(logi).mode;
  check(anchorOf() !== a && s.hull(logi).targetEntityID !== a, "P3: no anchor on the departed patient");
  check(anchorOf() === 0, `P3: with nobody to repair it is not following anyone (anchor ${anchorOf()}, mode ${mode3})`);
  check(["GOTO", "STOP"].includes(mode3), `P3: flies to / holds the wing's centre (mode ${mode3})`);
  noPlayerAnchor("P3");
  // P4: the rest of the wing is gone: alone it holds (the other flight's casualty x is still not its anchor).
  f.scene.removeDynamicEntity(b);
  settle();
  check(s.hull(logi).mode === "STOP", `P4: alone it holds position (mode ${s.hull(logi).mode})`);
  check(anchorOf() === 0, `P4: not following the other flight's casualty (anchor ${anchorOf()})`);
  noPlayerAnchor("P4");
  assert.deepEqual(failed, []);
});

// ---- #354: a wing released from combat is not left pinned by its own locks ------------------------------------------------
// The wing fights a player on the gate grid; its escort job ends (client gone) and releaseCombat hands it back to ambient
// flight. The release must reach the wing through a REAL caller (never a direct releaseCombat call): the escort client-gone
// path (escortClientGone, as livingProtection calls it) or the expedition escort tick. The player stays on the grid.
const RELEASE_PATHS = {
  "escort client-gone": f => f.runtime.combatPilots.escortClientGone([f.guard], f.client, f.clock.now),
  "expedition escort": f => {
    f.guard.lowsecExpedition = { minerFlightID: "b21-354-miner-gone", ownerID: "b21-354-owner", status: "active" };
    try { return f.runtime.combatPilots.expeditionEscortTick(f.guard); } finally { delete f.guard.lowsecExpedition; }
  },
};
// The same journey order, given the same way, to the same wing that never fought (no locks): seconds from the order to its real
// warp start. The #354 window below is this normal journey time (align included) plus 10 native seconds, fixed before any release.
// The journey goes to the far planet of the gate's system (as the M2 journey row does), so it needs a real warp from the gate grid.
const journeyOrder = (f) => {
  const gate = f.gate.position;
  const planet = f.scene.staticEntities.filter(e => e.kind === "planet")
    .sort((p, q) => Math.hypot(q.position.x - gate.x, q.position.z - gate.z) - Math.hypot(p.position.x - gate.x, p.position.z - gate.z))[0];
  assert.ok(planet, "the system has a planet");
  return f.runtime.journeys.assign(f.guard.flightID, { ownerID: "b21-354-trip", kind: "traffic_escort",
    destination: { systemID: G.UTOPIA, anchorID: planet.itemID } }, f.clock.now);
};
let controlJourneySeconds = null;
test("B354 control: the same wing, never in a fight, is ordered on its journey and really warps; this fixes the normal journey time", { skip }, t => {
  const fightRoles = require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles;
  fightRoles.reset(); t.after(() => fightRoles.reset());
  const f = G.setup(t, { preyName: "Rifter", wings: [{ flightID: "guard", size: 4 }] });
  G.arrivedWithoutCall(f);
  const ids = [...f.guard.entityIDs];
  assert.equal(journeyOrder(f).success, true, "the journey order is accepted for a wing that is not pinned");
  let seconds = null;
  for (let second = 1; second <= 120 && seconds === null; second += 1) {
    f.clock.now += 1000;
    f.scene.tick(f.clock.now);
    f.runtime.journeys.tick(f.space, f.guard, f.clock.now);
    if (ids.some(id => f.scene.getEntityByID(id) && isEntityInActiveWarp(f.scene.getEntityByID(id)))) seconds = second;
  }
  t.diagnostic(`normal journey time (order to real warp start): ${seconds} s`);
  assert.ok(seconds !== null, "the unfought wing really warps");
  controlJourneySeconds = seconds;
});

for (const [pathName, release] of Object.entries(RELEASE_PATHS)) {
  test(`B354 world: ${pathName} releases the wing; it clears its own locks and really warps off while the player stays`, { skip }, t => {
    const fightRoles = require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles;
    fightRoles.reset(); t.after(() => fightRoles.reset());
    const f = G.setup(t, { preyName: "Rifter", wings: [{ flightID: "guard", size: 4 }] });   // 4 Merlins out-weigh a Rifter in C1: the wing fights
    const npc = G.arrivedWithoutCall(f);
    const ids = [...f.guard.entityIDs];
    const hull = id => f.scene.getEntityByID(id);
    const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(f.scene);
    f.prey.conditionState = FULL();
    // An unrelated second player also holds a lock on the first guard hull: incoming locks must survive the release.
    const bystander = f.addPlayer("Rifter", G.OWNER + 5, { offset: 15000 });
    bystander.conditionState = FULL();
    assert.equal(npc.noteNpcIncomingAggression(hull(ids[0]), f.prey, f.clock.now).success, true);
    G.tickHulls(f, ids, 12, { each: () => { f.prey.conditionState = FULL(); } });
    for (const id of ids) {
      assert.equal(npc.getControllerByEntityID(id).runtimeKind, "nativeCombat", "precondition: the wing is in a real fight");
    }
    t.diagnostic(`verdict=${f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS)} ` + ids.map(id => `${id}:${npc.getControllerByEntityID(id).runtimeKind} locks=${[...hull(id).lockedTargets.keys()]} pend=${port.pendingLocks(hull(id)).length} eff=${port.effects(hull(id)).length} d=${Math.round(dist(hull(id), f.prey))} leave=${hull(id).combatEscape}`).join(" | "));
    assert.ok(ids.some(id => hull(id).lockedTargets.has(f.prey.itemID)), "precondition: the wing holds its own lock on the player");
    const incoming = port.finalizeLock(f.prey, hull(ids[0]), { nowMs: port.simTime() });
    const incomingB = port.finalizeLock(bystander, hull(ids[1]), { nowMs: port.simTime() });
    t.diagnostic(`incoming locks: player=${incoming && incoming.success} bystander=${incomingB && incomingB.success}`);
    assert.ok(f.prey.lockedTargets.has(ids[0]) && bystander.lockedTargets.has(ids[1]), "precondition: players lock the wing");
    const alignSeconds = Math.max(...ids.map(id => Number(hull(id).alignTime) || 0));
    assert.ok(alignSeconds > 0, "the fitted flight has a normal align time");
    assert.ok(controlJourneySeconds >= Math.ceil(alignSeconds), "the control journey time includes the fitted align time");
    const WINDOW_SECONDS = controlJourneySeconds + 10;   // bound fixed by the control above; unchanged between RED and GREEN
    // The real caller releases the wing.
    // Soft checks: every row of this case runs and reports even when an earlier one fails.
    const { failed, check } = softChecks();
    const released = release(f);
    check(released === ids.length, `the real caller released every hull (released ${released} of ${ids.length})`);
    for (const id of ids) {
      check(npc.getControllerByEntityID(id).runtimeKind === "nativeAmbient", `hull ${id} released to ambient flight`);
      check(hull(id).lockedTargets.size === 0, `hull ${id} still holds ${hull(id).lockedTargets.size} of its own locks after the release`);
      check(port.pendingLocks(hull(id)).length === 0, `hull ${id} still has a pending lock`);
    }
    check(f.prey.lockedTargets.has(ids[0]), "the player\x27s incoming lock on the wing survives");
    check(bystander.lockedTargets.has(ids[1]), "the bystander\x27s incoming lock survives");
    check(release(f) === 0, "idempotent: a repeat release does nothing");
    check(f.prey.lockedTargets.has(ids[0]), "the incoming lock still stands after the repeat");
    // Its journey begins (the player stays on the grid); the wing must really warp within the fixed window.
    // The escort caller retries its journey order on every protection tick until the flight accepts it.
    let assigned = null, refused = null, warpAt = null;
    for (let second = 1; second <= WINDOW_SECONDS && warpAt === null; second += 1) {
      f.clock.now += 1000;
      f.scene.tick(f.clock.now);
      if (assigned === null) {
        const order = journeyOrder(f);
        if (order.success) assigned = second; else refused = order.errorMsg;
      }
      if (assigned !== null) f.runtime.journeys.tick(f.space, f.guard, f.clock.now);
      if (ids.some(id => hull(id) && isEntityInActiveWarp(hull(id)))) warpAt = second;
    }
    t.diagnostic(`journey order accepted at second ${assigned}; last refusal ${refused}`);
    t.diagnostic(`${pathName}: align ${alignSeconds.toFixed(1)} s, window ${WINDOW_SECONDS} s from release; real warp start at ${warpAt}`);
    check(warpAt !== null, `no real warp (WARP mode, effectStamp >= 0) started within ${WINDOW_SECONDS} s of the release`);
    check(f.scene.getEntityByID(f.prey.itemID) && f.scene.sessions.size > 0, "the player stayed on the grid");
    assert.deepEqual(failed, []);
  });
}
