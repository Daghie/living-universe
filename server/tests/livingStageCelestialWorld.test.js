"use strict";
// /population stage ... celestial against REAL scenes (own file: the command module is cached with the
// stub it was first loaded with).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// /population stage ... celestial against REAL scenes: real stargates, stations, planets, belts and
// moons (real shapes and distances), a real ship moved by the real teleport.
test("celestial finds a point away from every real gate and station in real systems, and the caller lands 15 km from it", { skip }, (t) => {
  const runtime = require("../src/space/runtime");
  const placement = require("../src/_secondary/stageCelestialPlacement");
  const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const realRuntime = require(runtimePath);
  let picked = null;
  const fakeRuntime = Object.create(realRuntime, {
    stageFlightsForPresence: { value: (space, systemID) => {
      const scene = space.ensureScene(systemID);
      const spot = placement.pickCelestialPoint(scene.staticEntities, []);
      picked = spot; 
      const out = ["f1"];
      Object.defineProperty(out, "rejected", { value: {} });
      Object.defineProperty(out, "launchedFromDock", { value: [] });
      Object.defineProperty(out, "placements", { value: spot ? [{ flightID: "f1", systemID, point: spot.point, anchorID: spot.anchorID,
        anchorKind: spot.anchorKind, nearestGate: spot.nearestGate, nearestStation: spot.nearestStation }] : [] });
      return out;
    } },
  });
  require.cache[runtimePath].exports = fakeRuntime;
  const { handleLivingUniverseCommand } = require("../src/services/chat/commands/livingUniverse");
  require.cache[runtimePath].exports = realRuntime;
  const chat = { sendSystemMessage() {}, sendChatMessage() {} };
  // Jita (stations at moons, 7 gates), Tanoo (belts) and a null/low sample from the scene list.
  for (const systemID of [30000142, 30000001]) {
    const session = { clientID: `stage-celestial-${systemID}`, characterID: 0, solarsystemid: systemID, solarsystemid2: systemID };
    runtime.attachSession(session,
      { itemID: 900009200 + (systemID % 100), typeID: 670, spaceState: { position: { x: 0, y: 0, z: 0 } } },
      { systemID, reconcileUniverseSites: false, broadcast: false });
    t.after(() => runtime.detachSession && runtime.detachSession(session, { broadcast: false }));
    const scene = runtime.ensureScene(systemID);
    const answer = handleLivingUniverseCommand(session, "stage gate 1 120 celestial", chat, { emitChatFeedback: false });
    assert.equal(answer.success, true, JSON.stringify(answer));
    assert.ok(picked, `a point exists in ${systemID}`);
    const d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
    for (const e of scene.staticEntities) {
      if (e.kind === "stargate") assert.ok(d(picked.point, e.position) >= 20_000, `gate ${e.itemID} >= 20 km`);
      if (e.kind === "station") assert.ok(d(picked.point, e.position) >= 15_000, `station ${e.itemID} >= 15 km`);
    }
    const ship = scene.getShipEntityForSession(session);
    const meters = d(ship.position, picked.point);
    assert.ok(meters > 14_000 && meters < 16_000, `the caller is 15 km from the flight (${meters})`);
    assert.match(answer.message, /Flight f1 sits beside/);
  }
});
