"use strict";
// #377 (b21.y fix 1): a Guristas Production hauler kept a live danger report in 30001269 while it sat in station with no
// freight; every ~10 s it made a new traffic_escort help call and each call took a different patrol wing (owner log
// server.2026-11-07_21.log, 0697/0699/0702, 23:12-23:41 ). One live report must give one call, not one call per sweep.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

function setup(t, clientPhase, clientCount = 1) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./helpers/livingWorld");
  const data = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const space = require("../src/space/runtime");
  const NOW = 1_800_000_000_000, SYSTEM = 30001269, STATION = 60012568;
  const POLICE = 1000127, PRODUCTION = 1000141, GURISTAS = 500010;
  t.mock.method(Date, "now", () => NOW);
  const productionStation = data.getStations().find(s => Number(s.corporationID || s.ownerID) === PRODUCTION);
  const gate = data.getStargatesForSystem(SYSTEM)[0], nextID = gate.destinationSolarSystemID;
  const returnGate = data.getStargatesForSystem(nextID).find(g => g.destinationSolarSystemID === SYSTEM);
  const route = { routeID: "guristas-ordinary-route", kind: "network", systemIDs: [SYSTEM, nextID],
    endpointStationIDs: [STATION, data.getStationsForSystem(nextID)[0]?.itemID || STATION],
    edges: [{ sourceSystemID: SYSTEM, destinationSystemID: nextID,
      sourceGateID: gate.itemID, destinationGateID: returnGate.itemID }] };
  function actor(id, flightID, profileName, corporationID) {
    const profileID = catalog.getLivingProfileID(profileName), profile = npcData.getNpcProfile(profileID);
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    return world.actor(id, { ...governance, actorID: id, flightID,
      profileID, shipTypeID: profile.shipTypeID, corporationID, factionID: GURISTAS,
      homeStationID: corporationID === PRODUCTION ? productionStation.stationID || productionStation.itemID : STATION,
      currentSystemID: SYSTEM, skillTier: "specialist" });
  }
  const clientActors = Array.from({ length: clientCount }, (_, i) =>
    actor(i ? `hauler-${i}` : "hauler", i ? `client-${i}` : "client", "jita_hauler_standard_tayra_v1", PRODUCTION));
  const clientActor = clientActors[0];
  // Three patrol wings of the Guristas police: the owner log shows the call rotating through 10+ wings.
  const wingIDs = ["wing-a", "wing-b", "wing-c"];
  const wingActors = wingIDs.map(id => actor(`${id}-pilot`, id, "jita_police_standard_caracal_v1", POLICE));
  const clients = clientActors.map(a => world.flight(a.flightID, [a], { family: "hauler", routeID: route.routeID,
    homeCorporationID: PRODUCTION, operationalBaseStationID: a.homeStationID,
    homeSystemID: productionStation.solarSystemID, currentSystemID: SYSTEM, currentNodeIndex: 0, direction: 1,
    phase: clientPhase, materialized: false, entityIDs: [], nextTransitionAtMs: NOW }));
  const client = clients[0];
  const wings = wingActors.map(a => world.flight(a.flightID, [a], { family: "police", routeID: route.routeID,
    homeCorporationID: POLICE, operationalBaseStationID: STATION, homeSystemID: SYSTEM,
    currentSystemID: SYSTEM, currentNodeIndex: 0, direction: 1, phase: "virtual_transit", entityIDs: [],
    nextTransitionAtMs: NOW + 20_000 }));
  const { state } = world.installUniverse({ nowMs: NOW, actors: [...clientActors, ...wingActors], flights: [...clients, ...wings],
    corporateTerritories: { rules: { empireTerritoryRevision: 1 },
      corporations: [POLICE, PRODUCTION].map(corporationID => ({ corporationID,
        bases: [{ stationID: corporationID === PRODUCTION ? clientActor.homeStationID : STATION,
          systemID: corporationID === PRODUCTION ? productionStation.solarSystemID : SYSTEM,
          operatingSystemIDs: [SYSTEM, nextID] }] })) } });
  runtime._testing.setRouteDefinitionsForTest([route]);
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, NOW).issued, clientActors.length + wingActors.length);
  const scene = { systemID: SYSTEM, sessions: new Map(), getEntityByID: () => null, getSortedPendingTargetLocks: () => [] };
  const previousScene = space.scenes.get(SYSTEM); space.scenes.set(SYSTEM, scene);
  t.mock.method(space, "ensureScene", () => scene);
  t.after(() => { if (previousScene) space.scenes.set(SYSTEM, previousScene); else space.scenes.delete(SYSTEM); });
  return { runtime, space, state, client, clients, wings, SYSTEM, NOW };
}

// The production producer of an attacker-less danger report: a hauler that left a fight files a distress row
// (livingCombatPilotsRuntime distress -> reportDistress -> protection.report). It lives 30 min: longer than the run.
function fileDistress({ runtime, client, SYSTEM, NOW }, at = NOW, lifetimeMs = undefined) {
  assert.equal(runtime.protection.report(client, { id: `distress:${client.flightID}:${SYSTEM}:${at}`, source: "distress",
    systemID: SYSTEM, strength: 0.5, ...(lifetimeMs ? { lifetimeMs } : {}) }, at), true);
}

// Native sweeps 10 s apart: the protection tick, the client's own hold, and each wing's journey tick.
function sweep(f, n, start = f.NOW) {
  const { runtime, space, client, clients, wings } = f;
  const byClient = new Map(clients.map(c => [c.flightID, []]));
  const calls = byClient.get(client.flightID), wingsUsed = new Set(), statuses = [];
  let now = start;
  for (let i = 0; i < n; i++) {
    now = start + 10_000 * (i + 1);
    Date.now.mock.mockImplementation(() => now);
    runtime.protection.tick(now);
    for (const c of clients) {
      const order = c.securityAssignment, seen = byClient.get(c.flightID);
      if (order && !seen.includes(order.ownerID)) {
        seen.push(order.ownerID);
        if (c === client) order.flightIDs.forEach(id => wingsUsed.add(id));
      }
      runtime.protection.hold(c, now);
    }
    for (const wing of wings) if (wing.missionJourney) runtime.journeys.tick(space, wing, Math.max(now, wing.nextTransitionAtMs || now));
    statuses.push(client.securityStatus || "-");
  }
  return { calls, byClient, wingsUsed: [...wingsUsed], statuses, now };
}

test("#377 a docked, idle pirate hauler with one live danger report makes no help call loop (no call per sweep)", { skip }, t => {
  const f = setup(t, "docked");
  fileDistress(f);
  const { calls, wingsUsed, statuses } = sweep(f, 6);
  // Docking ends a patrol's call on an idle pirate hauler (livingProtection cover: 'docking ends the call'), so the
  // demand pass must not open one either. On d29c2356 each sweep opened a new call with a new wing.
  assert.equal(calls.length, 0, `help calls over 6 sweeps: ${calls.length} (wings ${wingsUsed.join(",")}; status ${statuses.join(" > ")})`);
  assert.equal(f.wings.filter(w => w.missionJourney && !["returning", "returned"].includes(w.missionJourney.status)).length, 0,
    "no wing is sent out for it");
});

test("#377 the same hauler out in space keeps exactly one help call and one wing over the sweeps", { skip }, t => {
  const f = setup(t, "virtual_transit");
  fileDistress(f);
  const { calls, wingsUsed, statuses } = sweep(f, 6);
  assert.equal(calls.length, 1, `help calls over 6 sweeps: ${calls.length} (wings ${wingsUsed.join(",")}; status ${statuses.join(" > ")})`);
  assert.equal(wingsUsed.length, 1, "one wing, kept while it travels");
  assert.equal(f.client.securityAssignment?.ownerID, calls[0], "the call is still the first one");
  const wing = f.state.flights[wingsUsed[0]];
  assert.equal(wing.missionJourney?.ownerID, calls[0], "the wing still works for that call");
});

// Criteria H2: the call is not stuck. When its report ends it is released, and a later report gets a NEW call.
test("#377 H2 the call is released when its report ends, and a new report gets a new call", { skip }, t => {
  const f = setup(t, "virtual_transit");
  fileDistress(f, f.NOW, 25_000);
  const first = sweep(f, 2);
  assert.equal(first.calls.length, 1, "one call while the report lives");
  const wingID = first.wingsUsed[0];
  const after = sweep(f, 2, first.now);
  assert.equal(f.client.securityAssignment ?? null, null, `released after the report expired (status ${after.statuses.join(" > ")})`);
  // The order sweep withdraws it first (no report left); the hold path would say threat-report-expired. Either ends it.
  assert.ok(["protection-withdrawn", "threat-report-expired"].includes(f.client.securityStatus), f.client.securityStatus);
  const wing = f.state.flights[wingID];
  assert.ok(!wing.missionJourney || wing.missionJourney.status === "returning" || wing.missionJourney.pending?.returning === true ||
    wing.missionJourney.ownerID !== first.calls[0], "its wing is let go");
  fileDistress(f, after.now);
  const again = sweep(f, 1, after.now);
  assert.equal(again.calls.length, 1, "a new report makes a new call");
  assert.notEqual(again.calls[0], first.calls[0]);
});

// Criteria H3: rate bound. Two clients with live reports over a 5-minute window: at most one call each (owner log: 172).
test("#377 H3 two clients with live reports make at most one call each in five minutes", { skip }, t => {
  for (const phase of ["docked", "virtual_transit"]) {
    t.mock.restoreAll();
    const f = setup(t, phase, 2);
    for (const c of f.clients) fileDistress({ ...f, client: c });
    const { byClient } = sweep(f, 30);
    for (const [id, calls] of byClient) assert.ok(calls.length <= 1, `${phase} ${id}: ${calls.length} calls in 5 min`);
    if (phase === "virtual_transit") for (const [id, calls] of byClient) assert.equal(calls.length, 1, `${id} out in space is answered`);
  }
});

// CPL CONTROL 1: a WARRANTED docked hauler (it carries freight) still gets its escort, and keeps the same wing.
test("#377 control: a docked hauler carrying freight still gets one escort call and keeps its wing", { skip }, t => {
  const f = setup(t, "docked");
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").getDefaultLivingEconomyRuntime();
  // The economy's own reader says this hauler holds cargo for its freight job (the fixture's freight seam).
  t.mock.method(economy, "getFlightCargo", flight => flight === f.client ? [{ typeID: 34, quantity: 1000 }] : []);
  f.client.freightJobID = "freight-377";
  fileDistress(f);
  const { calls, wingsUsed, statuses } = sweep(f, 6);
  assert.equal(calls.length, 1, `help calls over 6 sweeps: ${calls.length} (wings ${wingsUsed.join(",")}; status ${statuses.join(" > ")})`);
  assert.equal(wingsUsed.length, 1);
  assert.equal(f.client.securityAssignment?.ownerID, calls[0], "the escort call is kept while the hauler waits");
});
