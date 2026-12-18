"use strict";
// b25 draft option C (#443 product proposal 3): when the first in-time police wing is weaker than
// 1.25x the raid, try the next in-time wing(s), at most livingConflictResponseMaxCandidates wings
// in total (shipped default 3 since the owner ruling of 15 Nov; 1 = pre-b25: one wing looked at, then the
// response gives up).
const test = require("node:test");
const assert = require("node:assert/strict");
const { world } = require("./helpers/b22ConflictLine");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");

// Raid strength 2 + 2 = 4, so a wing needs 5. Wings in order of arrival: `weak` (on the raid's
// own system), then `strong`, `strong-2` one jump away.
function setup(wings = [["weak", 2, 4.9], ["strong", 1, 12]]) {
  const w = world([
    ["raider", "pirate", 2, { force: 2 }], ["raider2", "pirate", 2, { force: 2 }],
    ["hauler", "hauler", 2, { homeCorporationID: 98190102 }],
    ...wings.map(([id, systemID, force]) => [id, "police", systemID, { homeCorporationID: 98190103, force }]),
  ]);
  const { state, travel } = w;
  const destination = { systemID: 2, anchorID: 2001 };
  for (const f of Object.values(state.flights)) {
    Object.assign(state.actors[f.flightID], { flightID: f.flightID, corporationID: f.homeCorporationID,
      factionID: f.family === "pirate" ? 500012 : 500001, homeStationID: 100, survivabilityProfile: { combatPower: 0 } });
    f.operationalBaseStationID = 100;
  }
  state.corporateTerritories = { corporations: [98190102, 98190103].map(corporationID => ({
    corporationID, bases: [{ stationID: 100, systemID: 1, operatingSystemIDs: [1, 2, 3] }] })) };
  const p = createProtection({ state: () => state, actors: f => f.actorIDs.map(id => state.actors[id]),
    available: () => true, mark() {}, power: f => f.force || 0,
    system: () => ({ security: 0.3, factionID: 500001 }), journeys: travel.journeys, destination: () => destination });
  const encounter = { encounterID: "raid", phase: "active", targetSystemID: 2, targetAnchorID: 2001,
    attackerFlightID: "raider", defenderFlightID: "hauler", attackerFlightIDs: ["raider", "raider2"],
    defenderFlightIDs: ["hauler"], attackerActorIDs: ["raider", "raider2"], defenderActorIDs: ["hauler"],
    startsAtMs: 1_000, endsAtMs: 61_000, participantSnapshots: {}, victimActorIDs: [] };
  state.encounters = { raid: encounter };
  for (const id of ["raider", "raider2", "hauler"]) state.flights[id].encounterID = "raid";
  // Both reservation paths: the eager one, and the lazy one a time-checked (lowsec) response takes.
  const respond = (options = {}, lazy = false) => p.response(encounter, destination, 1_000,
    { virtual: true, ...(lazy ? { admitCandidate: () => true } : {}), ...options });
  return { state, respond };
}

for (const lazy of [false, true]) {
  const path = lazy ? "time-checked" : "plain";
  test(`C0 ${path}: unset or 1, a weak nearest wing ends the search (today)`, () => {
    assert.equal(setup().respond({}, lazy), null);
    assert.equal(setup().respond({ maxCandidates: 1 }, lazy), null);
    const f = setup();
    f.respond({ maxCandidates: 1 }, lazy);
    assert.equal(f.state.flights.strong.missionJourney, undefined, "no claim on any wing");
  });
  test(`C1 ${path}: max 2 sends the next in-time wing when the first is too weak`, () => {
    const f = setup();
    const guard = f.respond({ maxCandidates: 2 }, lazy);
    assert.equal(guard?.flightID, "strong");
    assert.equal(f.state.flights.weak.missionJourney, undefined, "the weak wing is not claimed");
    assert.equal(f.state.flights.strong.missionJourney.kind, "security_response");
  });
  test(`C2 ${path}: the search is bounded; a third wing is not looked at with max 2`, () => {
    const f = setup([["weak", 2, 4.9], ["weak-2", 2, 3], ["strong", 1, 12]]);
    assert.equal(f.respond({ maxCandidates: 2 }, lazy), null);
    assert.equal(setup([["weak", 2, 4.9], ["weak-2", 2, 3], ["strong", 1, 12]])
      .respond({ maxCandidates: 3 }, lazy)?.flightID, "strong");
  });
  test(`C3 ${path}: a strong nearest wing is sent as today whatever the setting`, () => {
    assert.equal(setup([["strong", 2, 12], ["weak", 1, 4.9]]).respond({ maxCandidates: 4 }, lazy)?.flightID, "strong");
  });
}
