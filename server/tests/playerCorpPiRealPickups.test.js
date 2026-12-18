"use strict";

require("./helpers/testEnv")();

// PI phase 6: the two-day pickup flown for real while a player is in the
// planet's system (playerCorporations/pi/piPickups onGrid stage, playerCorporations/pi/piFlight) against a
// fake scene shaped like eve.js's, with playerCorporations/salvage/hullLoss booking losses.

const assert = require("node:assert/strict");
const test = require("node:test");

const { AT_PLANET_MS, MAX_SPAWN_TRIES, WARP_OUT_MS, halfOf } = require("../src/_secondary/playerCorporations/pi/piPickups");
const { PICKUP_EVERY_MS } = require("../src/_secondary/playerCorporations/pi/colonies");
const { createPiFlight } = require("../src/_secondary/playerCorporations/pi/piFlight");
const fakes = require("./helpers/playerCorp/piFakes");
const { world, CORP, MEMBER, BARREN, SYSTEM, HULL_ITEM, PI_SHIP_TYPE, TABLE, TRIP, STEP } = require("./helpers/playerCorp/piPickupWorld");

const SETUP_AND_HOME = TRIP * 2 + 10 * 60 * 1000;

function activeTrip(w) {
  const result = w.repo.read(TABLE, `/piPickups/${CORP}`);
  return Object.values((result && result.data) || {}).find((trip) => trip && trip.tripID) || null;
}

// Ticks a minute at a time until the trip's state matches (or `max` ms pass).
async function stepUntil(w, matches, max = PICKUP_EVERY_MS) {
  const end = w.clock.now + max;
  while (w.clock.now < end) {
    w.clock.now += STEP;
    await w.pickups.tick(CORP);
    if (matches(activeTrip(w))) return activeTrip(w);
  }
  throw new Error("state not reached");
}

const onGridIn = (state) => (trip) => Boolean(trip && trip.stage === "onGrid" && trip.grid && trip.grid.state === state);

// The setup trip off grid, then the two days; the pilot's next trip starts on the next tick.
async function builtAndDue(w) {
  w.install();
  await w.run(SETUP_AND_HOME);
  await w.run(w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt + PICKUP_EVERY_MS - STEP - w.clock.now);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false, "not started yet");
}

test("halfOf: about half of each line, empty lines dropped", () => {
  assert.deepEqual(halfOf([{ typeID: 1, quantity: 9 }, { typeID: 2, quantity: 1 }, { typeID: 3, quantity: 40 }]), [{ typeID: 1, quantity: 4 }, { typeID: 3, quantity: 20 }]);
  assert.deepEqual(halfOf(null), []);
});

test("a real pickup: the ship spawns at the customs office, waits the load time, warps out and is removed; goods and tax are the off-grid ones", async () => {
  const offGrid = world({ flight: true });
  const real = world({ flight: true });
  await builtAndDue(offGrid);
  await builtAndDue(real);
  real.space.enter(SYSTEM);
  await offGrid.run(SETUP_AND_HOME);
  await real.run(SETUP_AND_HOME);

  assert.equal(offGrid.space.calls.spawns.length, 0, "nobody there: off grid");
  assert.equal(real.space.calls.spawns.length, 1);
  const spawn = real.space.calls.spawns[0];
  assert.equal(spawn.systemID, SYSTEM);
  assert.equal(spawn.options.profileID, `player_corp_pi_${PI_SHIP_TYPE}`);
  assert.equal(spawn.options.transient, true, "a restart removes it");
  assert.equal(spawn.options.corporationIDOverride, CORP);
  assert.equal(spawn.options.slimNameOverride, "Pilot One");
  assert.equal(real.space.calls.warps.length, 1);
  assert.equal(real.space.calls.despawns.length, 1);
  assert.equal(real.space.ships(SYSTEM).length, 0, "nothing left in space");

  // Exactly the off-grid outcome: same goods, same tax, same keys' shape, same colony time.
  const strip = (entries) => entries.map(({ key, items }) => ({ key: key.replace(/:\d+-\d+:/, ":T:"), items }));
  assert.deepEqual(strip(real.goods()), strip(offGrid.goods()));
  assert.equal(real.goods().length, 1);
  assert.deepEqual(real.taxCharges().map((call) => [call.amount, call.options.entryTypeID]), offGrid.taxCharges().map((call) => [call.amount, call.options.entryTypeID]));
  assert.equal(real.colonies.get(CORP, MEMBER, BARREN).lastPickupAt, offGrid.colonies.get(CORP, MEMBER, BARREN).lastPickupAt);

  // The wreck would hold about half: the cargo loaded once the goods were.
  const units = real.goods()[0].items[0].quantity;
  assert.deepEqual(real.space.calls.cargo.map((call) => call.lines), [[{ typeID: fakes.P1.REACTIVE_METALS, quantity: Math.floor(units / 2) }]]);

  const [line] = real.pickups.recent(CORP);
  assert.equal(line.stage, "done");
  assert.equal(line.real, true, "the Work card says (flown)");
  assert.equal(offGrid.pickups.recent(CORP)[0].real, false);
  assert.equal(real.pickups.isBusy(CORP, MEMBER), false);
});

test("the ship is lost after loading: the loss is booked once, the goods are lost, the tax stays paid", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  const waiting = await stepUntil(w, onGridIn("waiting"));
  assert.equal(w.pickups.describe(CORP).active[0].real, true);
  const warping = await stepUntil(w, onGridIn("warping"));
  const pickedAt = w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt;
  w.space.kill(waiting.grid.entityID);
  await w.run(5 * STEP);
  await w.run(SETUP_AND_HOME, { restarts: true });

  assert.equal(w.goods().length, 0, "nothing reaches the corp hangar");
  assert.equal(w.taxCharges().length, 1, "the export tax was paid once and stays paid");
  assert.equal(w.space.calls.losses.length, 1);
  const loss = w.space.calls.losses[0];
  assert.equal(loss.key, `pi-loss:${CORP}:${warping.tripID}`);
  assert.equal(loss.hullItemID, HULL_ITEM, "the PI ship itself is lost (and ordered again)");
  assert.equal(loss.characterID, MEMBER);
  assert.equal(loss.solarSystemID, SYSTEM);
  assert.equal(w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt, pickedAt, "the colony was picked up");
  const [line] = w.pickups.recent(CORP);
  assert.equal(line.stage, "lost");
  assert.equal(line.real, true);
  assert.deepEqual(line.goods, []);
  assert.deepEqual(line.lostGoods, warping.goods);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), false);
  assert.equal(w.space.calls.despawns.length, 0, "a dead ship is not removed again");
});

test("the ship is lost while it loads: nothing was picked up, no tax, the loss is booked", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  const before = w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt;
  w.space.enter(SYSTEM);
  const waiting = await stepUntil(w, onGridIn("waiting"));
  w.space.kill(waiting.grid.entityID);
  await w.run(5 * STEP);
  assert.equal(w.taxCharges().length, 0);
  assert.equal(w.goods().length, 0);
  assert.equal(w.space.calls.cargo.length, 0, "it had loaded nothing yet");
  assert.equal(w.space.calls.losses.length, 1);
  assert.equal(w.colonies.get(CORP, MEMBER, BARREN).lastPickupAt, before, "the colony keeps its goods");
  assert.equal(w.pickups.recent(CORP)[0].stage, "lost");
});

test("a restart at every tick while the trip flies on grid: goods and tax once, no loss", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  await w.run(SETUP_AND_HOME, { restarts: true });
  assert.ok(w.space.calls.spawns.length >= 1, "it was on grid");
  assert.equal(w.goods().length, 1);
  assert.equal(w.taxCharges().length, 1);
  assert.equal(new Set(w.wallet.charges().map(([key]) => key)).size, w.wallet.charges().length);
  assert.equal(w.space.calls.losses.length, 0, "a ship gone with a restart is not a loss");
  assert.equal(w.pickups.recent(CORP)[0].stage, "done");
});

test("a restart in each on-grid state carries on off grid with the same outcome", async () => {
  for (const state of ["waiting", "warping"]) {
    const w = world({ flight: true });
    await builtAndDue(w);
    w.space.enter(SYSTEM);
    await stepUntil(w, onGridIn(state));
    w.restart();
    await w.run(SETUP_AND_HOME);
    assert.equal(w.goods().length, 1, state);
    assert.equal(w.taxCharges().length, 1, state);
    assert.equal(w.space.calls.losses.length, 0, state);
  }
});

test("a ship that will not spawn: tried a few times, then the trip finishes off grid", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  w.space.state.spawnFails = 99;
  await w.run(SETUP_AND_HOME);
  assert.equal(w.space.calls.spawns.length, MAX_SPAWN_TRIES);
  assert.equal(w.goods().length, 1);
  assert.equal(w.taxCharges().length, 1);
  const [line] = w.pickups.recent(CORP);
  assert.equal(line.stage, "done");
  assert.equal(line.real, false, "not flown");
  assert.match(line.note, /not flown on grid/);
});

test("a ship removed without a wreck is no loss: the goods come home", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  const waiting = await stepUntil(w, onGridIn("waiting"));
  w.space.vanish(waiting.grid.entityID);
  await w.run(SETUP_AND_HOME);
  assert.equal(w.space.calls.losses.length, 0);
  assert.equal(w.goods().length, 1);
  assert.equal(w.taxCharges().length, 1);
});

test("tickFlights removes a warped-out ship without waiting for the corp pass", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  await stepUntil(w, onGridIn("warping"));
  w.clock.now += WARP_OUT_MS + 1000;
  await w.pickups.tickFlights();
  assert.equal(w.space.calls.despawns.length, 1);
  assert.equal(activeTrip(w).stage, "inbound");
});

test("the setup trip is flown too when a player is there; a busy system no longer holds the trip back", async () => {
  const w = world({ flight: true });
  w.install();
  w.space.enter(SYSTEM);
  await w.pickups.tick(CORP);
  assert.equal(w.pickups.isBusy(CORP, MEMBER), true, "the trip starts with a player there");
  const waiting = await stepUntil(w, onGridIn("waiting"));
  assert.ok(waiting.grid.leaveAtMs - waiting.grid.spawnedAtMs === AT_PLANET_MS);
  await w.run(SETUP_AND_HOME);
  assert.equal(w.colonies.get(CORP, MEMBER, BARREN).setupPaid, true);
  assert.equal(w.space.calls.cargo.length, 0, "a setup trip carries nothing");
  assert.equal(w.pickups.recent(CORP)[0].setup, true);
  assert.equal(w.pickups.recent(CORP)[0].real, true);
});

test("a pilot who cannot pay the tax on grid: the ship leaves empty and the trip is given up", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  await stepUntil(w, onGridIn("waiting"));
  w.wallet.state.balance = 0;
  await w.run(SETUP_AND_HOME);
  assert.equal(w.space.calls.despawns.length, 1);
  assert.equal(w.space.ships(SYSTEM).length, 0);
  assert.equal(w.goods().length, 0);
  assert.equal(w.pickups.recent(CORP)[0].stage, "failed");
});

test("piFlight: spawns at the customs office when the scene has it, else off the planet; status reads a wreck as a loss", () => {
  const scenes = new Map();
  const scene = { sessions: new Map(), dynamicEntities: new Map() };
  scene.getEntityByID = (id) => scene.dynamicEntities.get(id) || null;
  scenes.set(SYSTEM, scene);
  scene.dynamicEntities.set(777, { itemID: 777, position: { x: 1000, y: 2, z: 3 }, radius: 500 });
  const spawned = [];
  let next = 1;
  const flight = createPiFlight({
    getScene: (id) => scenes.get(id) || null,
    npc: {
      spawnNpcBatchInSystem: (systemID, options) => {
        const entityID = next++;
        spawned.push(options.position);
        scene.dynamicEntities.set(entityID, { itemID: entityID, position: options.position });
        return { success: true, data: { spawnedEntityIDs: [entityID] } };
      },
      destroyNpcControllerByEntityID: () => ({ success: true }),
    },
    warpToPoint: () => ({ success: true }),
    profileFor: () => "profile",
    hullLost: () => ({ booked: true }),
    planetMeta: () => ({ position: { x: 1e9, y: 0, z: 0 }, radius: 1e6, itemName: "Test I" }),
    memberName: () => "Pilot One",
  });
  const atOffice = flight.spawn({ corporationID: CORP, characterID: MEMBER, hullTypeID: PI_SHIP_TYPE, solarSystemID: SYSTEM, planetID: BARREN, officeID: 777 });
  assert.equal(atOffice.success, true);
  assert.deepEqual(spawned[0], { x: 1000 + 500 + 5000, y: 2, z: 3 });
  assert.equal(scene.dynamicEntities.get(atOffice.entityID).pilotCharacterID, MEMBER, "the member flies it");
  flight.spawn({ corporationID: CORP, characterID: MEMBER, hullTypeID: PI_SHIP_TYPE, solarSystemID: SYSTEM, planetID: BARREN, officeID: 0 });
  assert.deepEqual(spawned[1], { x: 1e9 + 1e6 + 50000, y: 0, z: 0 });
  assert.equal(flight.status({ solarSystemID: SYSTEM, entityID: atOffice.entityID }), "alive");
  scene.dynamicEntities.delete(atOffice.entityID);
  assert.equal(flight.status({ solarSystemID: SYSTEM, entityID: atOffice.entityID }), "gone");
  scene.dynamicEntities.set(99, { itemID: 99, kind: "wreck", launcherID: atOffice.entityID });
  assert.equal(flight.status({ solarSystemID: SYSTEM, entityID: atOffice.entityID }), "lost");
  assert.equal(flight.spawn({ solarSystemID: 1, planetID: BARREN }).errorMsg, "PI_FLIGHT_NO_SCENE");
});

test("piFlight: the hull is owned by the member and carries the corp, its alliance read now and no NPC bounty", () => {
  const scene = { sessions: new Map(), dynamicEntities: new Map() };
  scene.getEntityByID = (id) => scene.dynamicEntities.get(id) || null;
  const requests = [];
  let alliance = 99000002;
  const flight = createPiFlight({
    getScene: () => scene,
    npc: {
      spawnNpcBatchInSystem: (systemID, options) => {
        requests.push(options);
        scene.dynamicEntities.set(41, { itemID: 41, position: options.position });
        return { success: true, data: { spawnedEntityIDs: [41] } };
      },
      destroyNpcControllerByEntityID: () => ({ success: true }),
    },
    warpToPoint: () => ({ success: true }),
    profileFor: () => "profile",
    hullLost: () => ({ booked: true }),
    planetMeta: () => ({ position: { x: 1e9, y: 0, z: 0 }, radius: 1e6, itemName: "Test I" }),
    memberName: () => "Pilot One",
    getCorporationRecord: () => ({ allianceID: alliance }),
  });
  const request = { corporationID: CORP, characterID: MEMBER, hullTypeID: PI_SHIP_TYPE, solarSystemID: SYSTEM, planetID: BARREN, officeID: 0 };
  assert.equal(flight.spawn(request).success, true);
  alliance = 0;
  scene.dynamicEntities.delete(41);
  flight.spawn(request);
  assert.equal(requests[0].ownerIDOverride, MEMBER);
  assert.equal(requests[0].corporationIDOverride, CORP);
  assert.equal(requests[0].allianceIDOverride, 99000002);
  assert.equal(requests[1].allianceIDOverride, 0, "a hull drawn after the alliance left carries none");
  assert.equal(requests[0].bountyOverride, 0);
  assert.equal(Object.hasOwn(requests[0], "characterID"), false);
  assert.equal(scene.dynamicEntities.get(41).characterID, undefined);
});

test("a restart between seeing the ship killed and booking the loss still books it once", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  const waiting = await stepUntil(w, onGridIn("waiting"));
  // Saved as lost, then the server stopped before booking; the wreck is gone after the restart.
  const lost = { ...waiting, grid: { ...waiting.grid, state: "lost", lostAtMs: w.clock.now } };
  w.repo.write(TABLE, `/piPickups/${CORP}/${waiting.tripID}`, lost);
  w.space.kill(waiting.grid.entityID);
  for (const scene of w.space.scenes.values()) scene.dynamicEntities.clear();
  w.restart();
  await w.run(5 * STEP);
  assert.equal(w.space.calls.losses.length, 1);
  assert.equal(w.space.calls.losses[0].key, `pi-loss:${CORP}:${waiting.tripID}`);
  assert.equal(w.pickups.recent(CORP)[0].stage, "lost");
  await w.run(5 * STEP, { restarts: true });
  assert.equal(w.space.calls.losses.length, 1, "booked once");
});

test("a ship the server will not remove at once is removed on a later pass, never left in space", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  await stepUntil(w, onGridIn("warping"));
  const destroy = w.space.npc.destroyNpcControllerByEntityID;
  let refusals = 2;
  w.space.npc.destroyNpcControllerByEntityID = (entityID, options) => {
    if (refusals > 0) {
      refusals -= 1;
      w.space.calls.despawns.push(entityID);
      return { success: false, errorMsg: "BUSY" };
    }
    return destroy(entityID, options);
  };
  w.clock.now += WARP_OUT_MS + 1000;
  await w.pickups.tickFlights();
  assert.equal(activeTrip(w).stage, "onGrid", "still warping: tried again");
  assert.equal(w.space.ships(SYSTEM).length, 1);
  w.clock.now += 5000;
  await w.pickups.tickFlights();
  w.clock.now += 5000;
  await w.pickups.tickFlights();
  assert.equal(w.space.ships(SYSTEM).length, 0);
  assert.equal(activeTrip(w).stage, "inbound");
  await w.run(SETUP_AND_HOME);
  assert.equal(w.goods().length, 1);
});

test("a tax not settled on grid is tried again a minute later, not every 5 second pass", async () => {
  const w = world({ flight: true });
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  const waiting = await stepUntil(w, onGridIn("waiting"));
  w.clock.now = waiting.grid.leaveAtMs;
  w.wallet.state.throwNext = true;
  for (let i = 0; i < 10; i += 1) {
    await w.pickups.tickFlights();
    w.clock.now += 5000;
  }
  assert.equal(w.taxCharges().length, 1, "one try in that minute");
  assert.equal(activeTrip(w).grid.state, "waiting");
  w.clock.now += 15000;
  await w.pickups.tickFlights();
  assert.equal(activeTrip(w).grid.state, "warping");
  assert.equal(new Set(w.wallet.charges().map(([key]) => key)).size, w.wallet.charges().length);
});

test("a ship whose state cannot be read is looked at again, then removed and the trip goes on off grid", async () => {
  const w = world({ flight: true });
  let broken = false;
  const real = w.space.flight;
  w.options.flight = { ...real, status: (request) => { if (broken) throw new Error("scene busy"); return real.status(request); } };
  w.restart();
  await builtAndDue(w);
  w.space.enter(SYSTEM);
  await stepUntil(w, onGridIn("waiting"));
  broken = true;
  await w.pickups.tickFlights();
  assert.equal(activeTrip(w).stage, "onGrid", "not given up on one bad look");
  for (let i = 0; i < 20; i += 1) await w.pickups.tickFlights();
  assert.equal(activeTrip(w).stage, "atPlanet");
  assert.equal(w.space.ships(SYSTEM).length, 0, "removed, not left in space");
  broken = false;
  await w.run(SETUP_AND_HOME);
  assert.equal(w.goods().length, 1);
  assert.equal(w.space.calls.losses.length, 0);
});

test("piFlight: a ship spawned outside the scene it was asked for is removed; despawn of a ship already gone succeeds", () => {
  const scene = { sessions: new Map(), dynamicEntities: new Map() };
  scene.getEntityByID = (id) => scene.dynamicEntities.get(id) || null;
  const destroyed = [];
  const flight = createPiFlight({
    getScene: () => scene,
    npc: {
      spawnNpcBatchInSystem: () => ({ success: true, data: { spawnedEntityIDs: [4242] } }),
      destroyNpcControllerByEntityID: (entityID) => {
        destroyed.push(entityID);
        return { success: false, errorMsg: "NPC_NOT_FOUND" };
      },
    },
    warpToPoint: () => ({ success: true }),
    profileFor: () => "profile",
    hullLost: () => ({ booked: true }),
    planetMeta: () => ({ position: { x: 1e9, y: 0, z: 0 }, radius: 1e6, itemName: "Test I" }),
  });
  const spawned = flight.spawn({ corporationID: CORP, characterID: MEMBER, hullTypeID: PI_SHIP_TYPE, solarSystemID: SYSTEM, planetID: BARREN });
  assert.equal(spawned.success, false);
  assert.deepEqual(destroyed, [4242]);
  assert.equal(flight.despawn({ entityID: 4242 }).success, true);
});

test("hullLoss: a loss whose wreck was already seen is booked without it, with no claim", () => {
  const { createHullLossBooker } = require("../src/_secondary/playerCorporations/salvage/hullLoss");
  const booked = [];
  const claims = [];
  const book = createHullLossBooker({ recordLoss: (request) => { booked.push(request); return { success: true }; }, memberWrecks: { claim: (request) => claims.push(request) } });
  assert.deepEqual(book({ scene: null, entityID: 5, characterID: MEMBER, corporationID: CORP, systemID: SYSTEM, key: "k" }), { booked: false, reason: "no wreck" });
  assert.deepEqual(book({ scene: null, entityID: 5, characterID: MEMBER, corporationID: CORP, systemID: SYSTEM, key: "k", wreckSeen: true }), { booked: true });
  assert.equal(booked.length, 1);
  assert.equal(claims.length, 0);
});
