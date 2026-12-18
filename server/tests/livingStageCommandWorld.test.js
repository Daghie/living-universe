"use strict";
// /population stage ... busiest against a REAL scene: a real stargate static entity and a real
// ship entity, with only the flight selection stubbed.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

test("busiest moves a real ship beside a real stargate and a throw becomes a failed reply", { skip }, (t) => {
  const runtime = require("../src/space/runtime");
  const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const realRuntime = require(runtimePath);
  let gateID = 0;
  const fakeRuntime = Object.create(realRuntime, {
    stageFlightsForPresence: { value: () => {
      const out = ["f1"];
      Object.defineProperty(out, "gateID", { value: gateID });
      Object.defineProperty(out, "rejected", { value: {} });
      Object.defineProperty(out, "launchedFromDock", { value: [] });
      return out;
    } },
  });
  require.cache[runtimePath].exports = fakeRuntime;
  const { handleLivingUniverseCommand } = require("../src/services/chat/commands/livingUniverse");
  require.cache[runtimePath].exports = realRuntime;

  const systemID = 30000142;
  const session = { clientID: "stage-world", characterID: 0, solarsystemid: systemID, solarsystemid2: systemID };
  runtime.attachSession(session,
    { itemID: 900009120, typeID: 670, spaceState: { position: { x: 0, y: 0, z: 0 } } },
    { systemID, reconcileUniverseSites: false, broadcast: false });
  t.after(() => runtime.detachSession && runtime.detachSession(session, { broadcast: false }));
  const scene = runtime.ensureScene(systemID);
  const gate = scene.staticEntities.find((entity) => entity.kind === "stargate");
  assert.ok(gate, "the real scene has stargates");
  gateID = gate.itemID;
  const chat = { sendSystemMessage() {}, sendChatMessage() {} };
  const answer = handleLivingUniverseCommand(session, "stage gate 1 20 busiest", chat, { emitChatFeedback: false });
  const ship = scene.getShipEntityForSession(session);
  const meters = Math.hypot(ship.position.x - gate.position.x, ship.position.y - gate.position.y,
    ship.position.z - gate.position.z);
  const surface = meters - (Number(gate.radius) || 0);
  assert.ok(surface > 500 && surface < 2500, `ship is off the gate surface, inside jump reach (${surface} m): ${JSON.stringify(answer)}`);
  assert.equal(answer.success, true, JSON.stringify(answer));

  // Any throw inside the staging becomes a failed reply that names the error.
  const bad = handleLivingUniverseCommand(
    { get solarsystemid2() { throw new Error("session exploded"); } }, "stage gate 1 20 busiest", chat, { emitChatFeedback: false });
  assert.equal(bad.success, false);
  assert.match(bad.message, /stage failed: session exploded/);
});
