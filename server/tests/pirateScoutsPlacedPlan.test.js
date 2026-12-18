"use strict";
require("./helpers/testEnv")();
const actorNumber = require("./helpers/actorNumber");
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// Scout gap (LU Logic note 31 Oct 2026): the real population plan places pirate gangs through faction
// placement, where the legacy "every 2nd gang is a 1-hull scout" rule never ran, so a new world had 0 scouts.
// These tests build the REAL 5,000-pilot lore plan (not a `territoryPolicy: {}` fixture).
const T1 = 1_700_000_000_000;
let built = null;
function plans() {
  if (built) return built;
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  // Genesis of a new world passes both revisions; a lore world made before the fix (or a comparison plan for it) has no scoutRevision.
  const withScouts = api.plan.buildPopulationPlan(5000, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 });
  const without = api.plan.buildPopulationPlan(5000, T1, { loreFleetRevision: lore.REVISION });
  built = { withScouts, without, api, lore };
  return built;
}
const SCOUT_HULL = { 500010: "Condor", 500011: "Slasher", 500012: "Executioner", 500019: "Executioner", 500020: "Atron" };
const isScout = flight => flight.pirateRole === "scout";
const gangsByCorporation = state => {
  const out = new Map();
  for (const flight of Object.values(state.flights)) {
    if (flight.family !== "pirate" || isScout(flight)) continue;
    out.set(flight.homeCorporationID, (out.get(flight.homeCorporationID) || 0) + 1);
  }
  return out;
};

test("the real lore plan mints one pirate scout per two gangs of each pirate corporation", { skip }, () => {
  const { withScouts, without } = plans();
  assert.equal(Object.values(without.flights).filter(isScout).length, 0, "no scoutRevision (today's behaviour, and every older world) mints none");
  assert.equal(withScouts.scoutRevision, 1);
  assert.equal(Object.hasOwn(without, "scoutRevision"), false);
  const gangs = gangsByCorporation(withScouts);
  assert.ok(gangs.size >= 5, "every pirate faction fields gangs in the real plan");
  const scouts = Object.values(withScouts.flights).filter(isScout);
  assert.ok(scouts.length > 0, "scouts > 0 in the real plan");
  const perCorporation = new Map();
  for (const scout of scouts) perCorporation.set(scout.homeCorporationID, (perCorporation.get(scout.homeCorporationID) || 0) + 1);
  for (const [corporationID, count] of gangs) {
    assert.equal(perCorporation.get(corporationID) || 0, Math.floor(count / 2), `corporation ${corporationID}: ${count} gangs`);
  }
  assert.deepEqual([...perCorporation.keys()].filter(id => !gangs.has(id)), [], "no scouts for a corporation without gangs");
});

test("each placed scout is a 1-hull pirate-faction flight beyond the target, with a patrol area", { skip }, () => {
  const { withScouts, lore } = plans();
  const scouts = Object.values(withScouts.flights).filter(isScout);
  assert.ok(scouts.length > 0, "the real plan has scouts to check");
  for (const flight of scouts) {
    assert.equal(flight.family, "pirate");
    assert.equal(flight.actorIDs.length, 1, flight.flightID);
    assert.deepEqual(flight.roleSequence, ["highsec_pirate"]);
    const actor = withScouts.actors[flight.actorIDs[0]];
    assert.ok(actorNumber(actor.actorID) > 5000 + 683, "numbered after the 5,000 plan pilots and the 683 wing logistics pilots");
    assert.equal(actor.homeStationID, flight.homeStationID);
    assert.equal(flight.homeStationID, flight.operationalBaseStationID, "starts docked at its corporation's pirate base");
    assert.equal(flight.phase, "docked");
    assert.equal(actor.flightID, flight.flightID);
    assert.equal(actor.factionID, flight.homeFactionID);
    assert.equal(actor.corporationID, flight.homeCorporationID);
    // LU Industry: the faction's own entry-tier lore tackler (MWD, point, web), so stock gives it a fit and spares.
    assert.equal(actor.loreFleetRevision, 1);
    assert.equal(actor.loreFleetRole, "tackler");
    const doctrine = lore.getDoctrine(actor.doctrineID);
    assert.ok(doctrine, actor.doctrineID);
    assert.equal(doctrine.hullName, SCOUT_HULL[flight.homeFactionID], "faction " + flight.homeFactionID);
    assert.equal(doctrine.skillTier, "entry");
    assert.equal(actor.shipTypeID, doctrine.shipTypeID);
    assert.equal(actor.skillTier, "entry");
    assert.equal(flight.rung, 1);
    assert.ok(flight.operationalBaseStationID, "stationed at a legal base");
    assert.ok((flight.dynamicRouteSpec?.offensiveSystemIDs || []).length > 0, flight.flightID + " has systems to patrol");
  }
});

test("everything else in the plan is untouched: existing flights and pilots are identical, scouts only append", { skip }, () => {
  const { withScouts, without } = plans();
  const keep = state => Object.fromEntries(Object.entries(state.flights).filter(([, f]) => !isScout(f)));
  assert.deepEqual(keep(withScouts), without.flights, "flights");
  const scoutActors = new Set(Object.values(withScouts.flights).filter(isScout).flatMap(f => f.actorIDs));
  const actors = Object.fromEntries(Object.entries(withScouts.actors).filter(([id]) => !scoutActors.has(id)));
  assert.deepEqual(actors, without.actors, "actors");
  assert.equal(Object.keys(withScouts.actors).length, Object.keys(without.actors).length + scoutActors.size);
});

test("the scout allowance counts the scouts, so a saved scout world is not re-planned for being over target", { skip }, () => {
  const { withScouts, without } = plans();
  const { wingLogisticsAllowance } = require("../src/space/npc/ambientTraffic/livingUniversePopulationPasses")
    .createPopulationPasses({ resolveProfileID: () => 1 });
  const scouts = Object.values(withScouts.flights).filter(isScout).length;
  assert.equal(wingLogisticsAllowance(withScouts), wingLogisticsAllowance(without) + scouts);
  assert.equal(Object.keys(withScouts.actors).length - wingLogisticsAllowance(withScouts), 5000);
});

test("the hunt scout code can pick the placed scouts", { skip }, () => {
  const { withScouts } = plans();
  const pirateScouts = require("../src/_secondary/pirateScouts");
  const flights = Object.values(withScouts.flights).filter(f => f.family === "pirate");
  const scouts = flights.filter(pirateScouts.isScout);
  assert.ok(scouts.length > 0 && scouts.length < flights.length, "the hunt tick discovers with scouts, not all pirate flights");
  const claims = [];
  const d = { contact: () => false, pinned: () => false, safe: () => true,
    path: (from, to) => [from, to], anchor: systemID => ({ systemID, anchorID: systemID * 10 }), mark() {},
    claim(f, spec) { claims.push({ flightID: f.flightID, systemID: spec.destination.systemID }); f.missionJourney = { ...spec, status: "outbound" }; return { success: true }; },
    journeys: { divert() { return { success: true }; } } };
  const mine = scouts.map(f => ({ ...f, currentSystemID: f.homeSystemID }));
  pirateScouts.patrolScouts(mine, 1, d);
  assert.ok(claims.length > 0, "patrolScouts sends the real scouts out");
  const byID = new Map(scouts.map(f => [f.flightID, f]));
  for (const claim of claims) {
    assert.ok(byID.get(claim.flightID).dynamicRouteSpec.offensiveSystemIDs.includes(claim.systemID), "patrols its own work area");
  }
});

test("with every placed scout present, one hunt pass stays inside the existing discovery caps", { skip }, () => {
  const { withScouts } = plans();
  const { createVirtualHunterIntel, LIMITS } = require("../src/space/npc/ambientTraffic/virtualHunterIntel");
  const real = Object.values(withScouts.flights).filter(isScout).map(f => ({ ...f, currentSystemID: 1, anchorID: 7 }));
  assert.ok(real.length > 0);
  const prey = Array.from({ length: 2000 }, (_, i) => ({ flightID: "prey" + i, currentSystemID: 1, anchorID: 7, family: "hauler" }));
  let locations = 0;
  const run = scouts => {
    const intel = createVirtualHunterIntel({ safe: () => true, location: f => { locations += 1; return { anchorID: f.anchorID, position: { x: 0, y: 0, z: 0 } }; },
      supplied: () => true, friendly: () => true, actor: f => ({ actorID: f.flightID, shipTypeID: 42 }), affiliation: () => ({}), publish() {} });
    locations = 0;
    return { comparisons: intel.tick(prey, scouts, 100).comparisons, locations };
  };
  const ours = run(real);
  assert.ok(ours.comparisons <= LIMITS.comparisons && ours.comparisons <= LIMITS.scouts * LIMITS.contacts, "bounded comparisons");
  assert.ok(ours.locations <= LIMITS.scouts + LIMITS.comparisons, "bounded location lookups");
  // The cap does not grow with the scout count: five times as many scouts cost the same pass.
  const many = Array.from({ length: real.length * 5 }, (_, i) => ({ ...real[i % real.length], flightID: "x" + i }));
  const bigger = run(many);
  assert.ok(bigger.comparisons <= LIMITS.comparisons, "comparisons stay capped");
  assert.ok(bigger.locations <= ours.locations || bigger.locations <= LIMITS.scouts + LIMITS.comparisons, "lookups stay capped");
});

test("the same seed gives the same scouts: IDs, homes, routes and work areas", { skip }, () => {
  const { withScouts, api, lore } = plans();
  const again = api.plan.buildPopulationPlan(5000, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 });
  const pick = state => Object.values(state.flights).filter(isScout).map(f => ({ ...f, actors: f.actorIDs.map(id => state.actors[id]) }));
  assert.ok(pick(withScouts).length > 0, "the real plan has scouts");
  assert.deepEqual(pick(again), pick(withScouts));
});
