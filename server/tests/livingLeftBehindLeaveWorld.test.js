"use strict";
// #375 (b21.x, live 7 Nov 23:21 , police wing living_flight_0855): a wing hull left behind on the grid when its wing-mates
// flee-warped away decides LEAVE when it is shot, but its leave ended at once ('leave->left reason=left-grid') while it was
// still there: the C1 leave centre was the average of the WHOLE wing, hulls already in warp ~10,000,000 km off included,
// so the hull was > 250 km from 'its' grid on the first read. It never warped out.
// Real scene, real materialised wing (the combat wing + its added logistics hull, fixture helpers/combatGuardWorld), real
// NPC controllers on the server cadence (scene + npc.tickScene every 250 ms), the real presence wake
// (syncHostilityPostures) and the real hit hook (noteNpcIncomingAggression). ONE file, one scheduled job.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const G = require("./helpers/combatGuardWorld");

const LOGI = "lore_minmatar_police_escort_logistics_competent_scythe_v1";
const GRID_METERS = 250_000;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const inWarp = e => String(e.mode || "").toUpperCase() === "WARP" || Boolean(e.pendingWarp || e.warpState || e.sessionlessWarpIngress);

function capture(t) {
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  return lines;
}

// The live shape: a combat wing (3 hulls, role combat: the bystander posture until it decides to fight) and its added
// logistics hull, on its help-call journey at the gate, a player on the grid.
// The player flies a carrier (live: 'Tester', hostile power 10.2 against the lone logistics hull's 3.3).
// role: the wing pilots' role ("combat": a coverage combat wing, the live shape; "police": a police wing, the control).
// addedLogi: the logistics pilot is the plan pass's added wing logi (lore escort subprofile); false = a plain police pilot
// flying with the wing (no escort subprofile), which every build stamps police / responder at materialise.
function stage(t, { preyName = "Archon", role = "combat", addedLogi = true } = {}) {
  const fightRoles = require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles;
  fightRoles.reset();
  t.after(() => fightRoles.reset());
  const f = G.setup(t, { wings: [{ flightID: "guard", size: 3, logi: LOGI }], preyName, role });
  // The added logistics pilot as the plan pass saves it (livingUniversePopulationPasses applyWingLogistics): role police,
  // lore escort subprofile, whatever its wing's role.
  const logiActor = f.state.actors[f.guard.actorIDs[f.guard.actorIDs.length - 1]];
  Object.assign(logiActor, { role: "police", loreFleetRevision: 1, loreFleetRole: "police", loreFleetSubprofile: "escort" });
  if (!addedLogi) delete logiActor.loreFleetSubprofile;
  G.arrivedWithoutCall(f, { patrol: false });   // the journey stays on the flight (live: a help-call wing)
  const npc = require("../src/space/npc");
  const ids = f.guard.entityIDs.slice();
  const logiID = ids[ids.length - 1], combatIDs = ids.slice(0, -1);
  const hull = id => f.scene.getEntityByID(id);
  const lines = capture(t);
  // Server cadence: scene + NPC loop every 250 ms; the hostility pass and the flight's own tick every second.
  function advance(seconds, { arm = false, each = null } = {}) {
    for (let i = 0; i < seconds; i++) {
      for (let q = 0; q < 4; q++) {
        const now = f.clock.now + 250;
        f.clock.now = now;
        f.scene.tick(now);
        npc.tickScene(f.scene, now);
      }
      if (arm) {
        f.hostility.markHostile(f.OWNER, f.ANGELS, f.clock.now);
        f.runtime.machines.syncHostilityPostures(f.space, f.clock.now);
      }
      if (f.guard.missionJourney && f.clock.now >= f.guard.nextTransitionAtMs) f.runtime.journeys.tick(f.space, f.guard, f.clock.now);
      if (each && each(f.clock.now, i + 1) === true) return true;
    }
    return false;
  }
  const wingLines = () => lines.filter(l => l.includes("flight=guard ") && !l.includes("Retaliation")).join("\n");
  return { f, npc, ids, logiID, combatIDs, hull, lines, advance, wingLines };
}

// The live state, from the real producers alone: the player's aggression timer wakes the wing by presence
// (syncHostilityPostures); the combat hulls (bystander posture) take their own flee warp (sender nbl-flee, 10,000,000 km);
// the logistics hull is still on the gate grid.
function leaveLogiBehind(s) {
  const { hull, combatIDs, logiID } = s;
  s.advance(20, { arm: true, each: () => combatIDs.every(id => inWarp(hull(id))) });
  const natural = s.lines.filter(l => l.startsWith("[LivingWarp] flight=guard ")).length;
  // Live: the shot came 11 s after the wing's flee warps started (the wing-mates far down their warp).
  s.advance(11);
  const postures = [...combatIDs, logiID].map(id => `${id}:${hull(id).npcRole}/${hull(id).npcEngagementPosture}`).join(" ");
  return { natural, postures, warpLines: s.lines.filter(l => l.startsWith("[LivingWarp] flight=guard ")), combatInWarp: combatIDs.filter(id => inWarp(hull(id))).length, logiOnGrid: !inWarp(hull(logiID)) };
}

test("L1 (#375): the hull left on the grid when its wing warped off, shot and judged LEAVE, really leaves: no instant " +
  "'left-grid', it warps out within 15 s and is off the grid at +40 s", { skip }, t => {
  // L1 proves the leave centre alone, so its hull is left behind the way the live one was, through actor data only: a police
  // pilot (no escort subprofile, so #375 part 2 does not remap it) flies with the combat wing and is stamped police / responder
  // at materialise on every build; nothing is written on the hull after it materialises.
  const s = stage(t, { addedLogi: false });
  const { f, hull, logiID, combatIDs } = s;
  assert.equal(`${hull(logiID).npcRole}/${hull(logiID).npcEngagementPosture}`, "police/responder",
    "precondition: the police pilot is a responder from its materialise stamp");
  const state = leaveLogiBehind(s);
  t.diagnostic(`at the shot: combat hulls in warp ${state.combatInWarp}/${combatIDs.length}, logistics hull on grid ${state.logiOnGrid}; ` +
    `flee warps by the wing's own think ${state.natural}; role/posture ${state.postures}:\n${state.warpLines.join("\n")}`);
  assert.equal(state.combatInWarp, combatIDs.length, `precondition: the combat hulls are in warp:\n${s.wingLines()}`);
  assert.ok(state.logiOnGrid, "precondition: the logistics hull is still on the grid");
  const logi = hull(logiID);
  const shotAt = { ...logi.position };
  const farthest = Math.max(...combatIDs.map(id => dist(hull(id).position, shotAt)));
  t.diagnostic(`farthest wing-mate from the logistics hull at the shot: ${Math.round(farthest / 1000)} km`);
  // The player shoots the logistics hull (the real hit hook), as at 23:21:36.
  const from = s.lines.length;
  assert.equal(s.npc.noteNpcIncomingAggression(logi, f.prey, f.clock.now).success, true);
  const leaveLine = s.lines.slice(from).find(l => l.startsWith("[LivingPilot] flight=guard ") && l.includes(`ship=${logiID} `) &&
    l.includes("->leave"));
  assert.ok(leaveLine, `the logistics hull decides LEAVE:\n${s.lines.slice(from).filter(l => l.includes("flight=guard ")).join("\n")}`);
  const leaveAt = f.clock.now;
  let warpedAfter = null, leftOnGrid = 0, offGridAt40 = false;
  const countLeftOnGrid = () => s.lines.slice(from).filter(l => l.startsWith("[LivingPilot] flight=guard ") &&
    l.includes(`ship=${logiID} `) && l.includes("leave->left")).length;
  // Read right after the hit, before any tick: the instant end of the live case.
  if (!inWarp(logi) && dist(logi.position, shotAt) <= GRID_METERS) leftOnGrid = countLeftOnGrid();
  s.advance(40, { each: (now, second) => {
    if (warpedAfter === null && inWarp(logi)) warpedAfter = (now - leaveAt) / 1000;
    if (warpedAfter === null && !inWarp(logi) && dist(logi.position, shotAt) <= GRID_METERS) leftOnGrid = countLeftOnGrid();
    if (second <= 10 && second % 2 === 0) s.npc.noteNpcIncomingAggression(logi, f.prey, now);
    if (second === 40) offGridAt40 = !inWarp(logi) && dist(logi.position, shotAt) > GRID_METERS;
  } });
  t.diagnostic(`logistics hull: warp started ${warpedAfter} s after the leave line; 'leave->left' while on the grid ${leftOnGrid}; ` +
    `off the grid at +40 s ${offGridAt40}; c1Leaving now ${logi.c1Leaving === true}`);
  assert.equal(leftOnGrid, 0, `its leave does not end while it is still on the grid it leaves:\n${s.wingLines()}`);
  assert.ok(warpedAfter !== null && warpedAfter <= 15, `it starts its leave warp within 15 s (${warpedAfter}):\n${s.wingLines()}`);
  assert.ok(offGridAt40, "it is off the grid at +40 s");
});

// L2 (#375 part 2): the wing's added logistics hull flies with its wing. Woken by the player's presence (aggression timer), the
// coverage combat wing (role combat: the bystander posture until it decides to fight) takes its flee warp; the logistics hull
// (saved as role police) was a responder and stayed on the grid alone. It must take its flee warp with them.
// The 15 s bound: every hull of the wing is woken by the same hostility pass (HOSTILITY_POSTURE_SYNC_INTERVAL_MS 5 s,
// livingUniverseRuntime) and warps after the bystander flee align (NPC_FLEE_WARP_DELAY_MS 8 s, npcBehaviorLoop); even one
// pass late that is 8 + 5 = 13 s behind the first wing-mate. 15 s is the journey-leave bound (livingJourneyLeaveWorld R1/R2).
test("L2 (#375): on the presence wake the wing's logistics hull flees with its combat wing: it warps within 15 s of the first " +
  "wing-mate, nobody of the wing is left on the grid at +30 s", { skip }, t => {
  const s = stage(t);
  const { f, hull, ids, logiID } = s;
  const gate = { ...f.gate.position };
  const warpedAt = new Map();
  let onGridAt30 = -1;
  const start = f.clock.now;
  s.advance(30, { arm: true, each: (now, second) => {
    for (const id of ids) if (!warpedAt.has(id) && inWarp(hull(id))) warpedAt.set(id, (now - start) / 1000);
    if (second === 30) onGridAt30 = ids.filter(id => !inWarp(hull(id)) && dist(hull(id).position, gate) <= GRID_METERS).length;
  } });
  const postures = ids.map(id => `${id}:${hull(id).npcRole}/${hull(id).npcEngagementPosture}`).join(" ");
  t.diagnostic(`warp start (s after the wake): ${JSON.stringify([...warpedAt])}; on the grid at +30 s ${onGridAt30}; ${postures}`);
  const first = Math.min(...[...warpedAt.values()]);
  assert.ok(warpedAt.size >= ids.length - 1 && Number.isFinite(first), `precondition: the combat wing flees:\n${s.wingLines()}`);
  assert.ok(warpedAt.has(logiID) && warpedAt.get(logiID) - first <= 15,
    `the logistics hull warps with its wing (${warpedAt.get(logiID)} vs first ${first}):\n${s.wingLines()}`);
  assert.equal(onGridAt30, 0, "no hull of the wing is left on the grid at +30 s");
});

// L3 (#375 control): a real POLICE wing (role police: responders) keeps its added logistics hull a responder (no remap), like its
// wing-mates; on the presence wake nobody of the wing takes the flee warp.
test("L3 (#375 control): a police wing's added logistics hull stays police / responder like its wing-mates; on the presence " +
  "wake none of the wing flee-warps", { skip }, t => {
  const s = stage(t, { role: "police" });
  const { hull, ids, logiID } = s;
  const roles = ids.map(id => `${id}:${hull(id).npcRole}/${hull(id).npcEngagementPosture}`).join(" ");
  t.diagnostic(`role/posture at materialise: ${roles}`);
  assert.equal(hull(logiID).npcRole, "police", "the logistics hull keeps role police");
  assert.equal(hull(logiID).npcEngagementPosture, "responder", "the logistics hull is a responder");
  assert.ok(ids.every(id => hull(id).npcEngagementPosture === "responder"), `the whole police wing is responder: ${roles}`);
  let warped = 0;
  s.advance(30, { arm: true, each: () => { warped = ids.filter(id => inWarp(hull(id))).length; } });
  assert.equal(s.lines.filter(l => l.startsWith("[LivingWarp] flight=guard ") && l.includes(" sender=nbl-flee ")).length, 0,
    `no flee warp in the police wing:\n${s.wingLines()}`);
  assert.equal(warped, 0, "no hull of the police wing in warp at +30 s");
});

// L4 (#375 fight side): the remapped added logistics hull of a combat wing that decides FIGHT fights with it: it takes the
// fight posture with its wing-mates (C1 fightHull), takes no flee warp, and its own remote-repair cycles land on the wing-mate
// the player damages (real damage path, real assistance cycle). The LA / M2 fixtures fly a logi without the escort
// subprofile, so this row is the one that runs the remapped hull through a fight.
test("L4 (#375 fight side): a combat wing that decides FIGHT keeps its remapped logistics hull: responder, no flee warp, " +
  "its repairs land on the damaged wing-mate", { skip }, t => {
  const s = stage(t, { preyName: "Muninn" });
  const { f, hull, ids, logiID, combatIDs } = s;
  const damageModel = require("../src/space/combat/damage");
  const { applyWeaponDamageToTarget } = require("../src/space/runtime/targetDamageApplication");
  const assistance = require("../src/space/modules/assistanceModuleRuntime");
  const hp = e => { const l = damageModel.getEntityCurrentHealthLayers(e); return l.shield + l.armor + l.structure; };
  const maxHp = e => { const l = damageModel.getEntityMaxHealthLayers(e); return l.shield + l.armor + l.structure; };
  let repaired = 0;
  const cycle = assistance.executeAssistanceModuleCycle;
  t.mock.method(assistance, "executeAssistanceModuleCycle", args => {
    const target = args && args.scene && args.effectState ? args.scene.getEntityByID(Number(args.effectState.targetID)) : null;
    const before = target ? hp(target) : 0;
    const result = cycle(args);
    if (args && args.entity && args.entity.itemID === logiID && target) repaired += Math.max(0, hp(target) - before);
    return result;
  });
  const materialised = `${hull(logiID).npcRole}/${hull(logiID).npcEngagementPosture}`;
  const patient = hull(combatIDs[0]);
  const hurt = amount => applyWeaponDamageToTarget(f.scene, f.prey, patient, { em: 0, thermal: 0, kinetic: amount, explosive: 0 }, f.clock.now);
  hurt(maxHp(patient) * 0.3);
  assert.equal(s.npc.noteNpcIncomingAggression(patient, f.prey, f.clock.now).success, true);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "fight", `the wing decides FIGHT:\n${s.wingLines()}`);
  let warped = 0;
  s.advance(30, { each: (now, second) => {
    if (second % 3 === 0) { hurt(maxHp(patient) * 0.05); s.npc.noteNpcIncomingAggression(patient, f.prey, now); }
    warped = Math.max(warped, ids.filter(id => inWarp(hull(id))).length);
  } });
  const roles = ids.map(id => `${id}:${hull(id).npcRole}/${hull(id).npcEngagementPosture}`).join(" ");
  t.diagnostic(`logi at materialise ${materialised}; after the fight verdict ${roles}; repaired HP ${Math.round(repaired)}; ` +
    `hulls in warp (max) ${warped}`);
  assert.equal(hull(logiID).npcEngagementPosture, "responder", `the logistics hull fights with its wing: ${roles}`);
  assert.equal(s.lines.filter(l => l.startsWith("[LivingWarp] flight=guard ") && l.includes(" sender=nbl-flee ")).length, 0,
    `no flee warp in the fighting wing:\n${s.wingLines()}`);
  assert.ok(repaired > 0, `the logistics hull's own repair cycles land on the damaged wing-mate (${repaired} HP):\n${s.wingLines()}`);
});
