"use strict";
// ADDENDUM 1 to BRIEF-b19-roaming-escape-20261104 (coordinator d5f57be4, 04 Nov; LU Fights a6610551 + CPL ad81019e), row R-S2: a
// scrammed POLICE wing whose C1 verdict is LEAVE keeps fighting through repeated hits. combatPilots.onHit used to put every hull of a
// leaving wing back on the BYSTANDER posture with the leave rearm (and combatEscape) on each hit, also while its escape plan was
// 'staying' because it is scrammed; escapeChanged('staying') fires once, so from the next hit on the hull stopped fighting.
// Real scene, real hulls (the combat-guard world: an Angels police patrol wing at the Utopia gate), the flight ticked through
// tickPhysical (tickNativePhysical -> fighterEscape.physical), the hulls by the behaviour loop.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const G = require("./helpers/combatGuardWorld");

function stage(t) {
  const f = G.setup(t, { preyName: "Rifter", wings: [{ flightID: "guard", size: 2 }] });
  const npc = G.arrivedWithoutCall(f);
  const ids = [...f.guard.entityIDs];
  const hull = id => f.scene.getEntityByID(id);
  const lines = [];
  const logger = require("../src/utils/logger"), info = logger.info;
  t.mock.method(logger, "info", (line, ...args) => { lines.push(String(line)); return info.call(logger, line, ...args); });
  const hostile = require("../src/space/modules/hostileModuleRuntime");
  t.mock.method(hostile, "getEntityWarpScrambleStatus", entity => ids.includes(Number(entity?.itemID)) ? 2 : 0);
  assert.equal(npc.noteNpcIncomingAggression(hull(ids[0]), f.prey, f.clock.now).success, true);
  // A second, stronger hostile lands: the real C1 landing event turns the fight into leave.
  const stronger = f.addPlayer("Apocalypse", G.OWNER + 77);
  f.hostility.markHostile(G.OWNER + 77, G.ANGELS);
  f.clock.now += 2000;
  require("../src/space/liveEvents/livingPilotEvents").emitPlayerEvent("playerLandedOnGrid", stronger, G.UTOPIA, f.clock.now);
  assert.equal(f.runtime.combatPilots.brain.verdictOf(G.UTOPIA, G.ANGELS), "leave");
  const tick = (seconds, each) => G.tickHulls(f, ids, seconds, { each: now => {
    f.runtime.machines.tickPhysical(f.space, f.patrol, f.guard, now);
    if (each) each(now);
  } });
  return { f, npc, ids, hull, lines, tick };
}

test("R-S2: a scrammed police wing judged LEAVE keeps its lock and keeps fighting through repeated hits", { skip }, t => {
  const w = stage(t);
  let second = 0, hits = 0, flagged = 0, locked = 0;
  w.tick(40, now => {
    second += 1;
    if (second % 3 === 0) { w.npc.noteNpcIncomingAggression(w.hull(w.ids[second % 2]), w.f.prey, now); hits += 1; }
    if (second >= 15) {
      for (const id of w.ids) {
        const e = w.hull(id);
        if (e.combatEscape === true) flagged += 1;
        if (e.lockedTargets instanceof Map && e.lockedTargets.size > 0) locked += 1;
      }
    }
  });
  assert.ok(hits >= 3, `hit ${hits} times`);
  assert.ok(w.lines.some(l => l.startsWith("[LivingPilot] flight=guard ") && l.includes("escape_stay")),
    `the stay line:\n${w.lines.filter(l => l.includes("flight=guard ") && !l.includes("Retaliation")).join("\n")}`);
  assert.equal(flagged, 0, "no hull is flagged to leave while scrammed");
  assert.ok(locked > 0, "the scrammed wing keeps a lock (it fights)");
  assert.ok(w.ids.every(id => w.hull(id).lockedTargets?.size > 0), "every hull still locked at the end");
  assert.deepEqual(w.lines.filter(l => l.startsWith("[LivingWarp] flight=guard ")), [], "no warp while scrammed");
});
