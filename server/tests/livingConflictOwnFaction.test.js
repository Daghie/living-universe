"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");
const affiliations = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
const { canHuntReport } = require("../src/space/npc/ambientTraffic/livingConflictFactions");
const { createHunterIntel } = require("../src/space/npc/hunterIntel");
const campaign = require("../src/space/npc/ambientTraffic/livingConflictCampaignCatalog").CAMPAIGNS[0];

const BLOOD = 1000134;
const GURISTAS = 1000127;
const CALDARI = 1000035;
const NOW = 1_800_000_000_000;
const config = { livingConflictEnabled: true, livingConflictCampaignsEnabled: true,
  livingUniverseOffGridActivityTimeMultiplier: 1 };

function fixture(rows) {
  const state = { createdAtMs: NOW - 1000, flights: {}, actors: {} };
  for (const [flightID, family, corporationID] of rows) {
    state.actors[flightID] = { actorID: flightID, flightID, corporationID, role: family };
    state.flights[flightID] = { flightID, family, homeCorporationID: corporationID,
      homeFactionID: 500001, actorIDs: [flightID], currentSystemID: 1,
      phase: "gate_dwell", nextTransitionAtMs: NOW + 7777, campaignID: campaign.campaignID };
  }
  conflict._testing.ensureState(state, NOW, config);
  state.nextConflictAtMs = Number.MAX_SAFE_INTEGER;
  return state;
}

const adapters = { config, allowLegacyScheduling: false, gateGraph: new Map([[1, []]]),
  isLegacyAttacker: () => true, isWingSupplied: () => true, permitsTarget: () => true };
const schedule = (state, options = {}) => conflict.scheduleEncounter(state, NOW, adapters, options);
const faction = flight => affiliations.getCorporationAffiliation(flight.homeCorporationID).factionID;

function assertOpposingSides(state, encounter) {
  assert.ok(encounter, "a foreign opponent must still form an encounter");
  const attackers = new Set(encounter.attackerFlightIDs.map(id => faction(state.flights[id])));
  for (const id of encounter.defenderFlightIDs) assert.equal(attackers.has(faction(state.flights[id])), false, id);
}

for (const [label, options] of [
  ["ordinary pairing", {}],
  ["campaign engagement", { campaignID: campaign.campaignID, forceMajor: true }],
  ["legacy interdiction", { legacy: true, preferCivilianDefender: true }],
  ["explicit operation contact", { attackerFlightIDs: ["raid"], defenderFlightIDs: ["police"],
    sourceOperationID: "contact", contactKind: "route_crossing" }],
]) test(`Blood Raiders-only ${label} creates no encounter`, () => {
  const state = fixture([["raid", "pirate", BLOOD], ["police", "police", BLOOD],
    ["miner", "miner", BLOOD], ["hauler", "hauler", BLOOD], ["convoy", "convoy", BLOOD]]);
  const before = JSON.stringify(state);
  assert.equal(schedule(state, options), null);
  assert.equal(JSON.stringify(state), before, "rejection must not reserve or move flights or consume encounter IDs");
});

test("an operator cannot force an own-faction engagement", () => {
  const state = fixture([["raid", "pirate", BLOOD], ["police", "police", BLOOD]]);
  assert.equal(conflict.forceEncounter(state, NOW, 1, adapters), null);
});

for (const family of ["police", "miner", "hauler", "convoy"])
  test(`pirates still raid foreign ${family} flights, including other pirate factions`, () => {
    for (const corporationID of [GURISTAS, CALDARI]) {
      const state = fixture([["raid", "pirate", BLOOD], ["own", family, BLOOD], ["foreign", family, corporationID]]);
      const encounter = schedule(state);
      assertOpposingSides(state, encounter);
      assert.equal(encounter.defenderFlightID, "foreign");
      assert.equal(state.flights.own.encounterID, undefined);
    }
  });

test("mixed attacker and defender wings have disjoint employer factions", () => {
  const state = fixture([["blood", "pirate", BLOOD], ["guristas", "pirate", GURISTAS],
    ["blood-patrol", "police", BLOOD], ["guristas-patrol", "police", GURISTAS], ["empire", "police", CALDARI]]);
  const encounter = schedule(state, { attackerFlightIDs: ["blood", "guristas"],
    defenderFlightIDs: ["empire", "blood-patrol", "guristas-patrol"], forceMajor: true });
  assertOpposingSides(state, encounter);
  assert.deepEqual(encounter.attackerFlightIDs, ["blood", "guristas"]);
  assert.deepEqual(encounter.defenderFlightIDs, ["empire"]);
});

test("campaign selection retains its foreign opponent after excluding unrelated raiders", () => {
  for (let seed = 0; seed < 32; seed++) {
    const state = fixture([["blood", "pirate", BLOOD], ["outside", "pirate", GURISTAS],
      ["own", "police", BLOOD], ["foreign", "police", CALDARI]]);
    state.createdAtMs += seed;
    state.flights.outside.campaignID = "another-campaign";
    const encounter = schedule(state, { campaignID: campaign.campaignID, forceMajor: true });
    assertOpposingSides(state, encounter);
    assert.equal(encounter.campaignID, campaign.campaignID);
    assert.equal(encounter.defenderFlightID, "foreign");
  }
});

test("an explicit illegal primary pair never falls back to another requested target", () => {
  const state = fixture([["raid", "pirate", BLOOD], ["own", "police", BLOOD], ["foreign", "police", CALDARI]]);
  assert.equal(schedule(state, { attackerFlightIDs: ["raid"], defenderFlightIDs: ["own", "foreign"] }), null);
});

for (const options of [{ legacy: true }, { forceMajor: true, campaignID: campaign.campaignID }])
  test(`automatic ${options.legacy ? "legacy" : "campaign"} wings exclude every opposing faction`, () => {
    const state = fixture([["blood", "pirate", BLOOD], ["guristas", "pirate", GURISTAS],
      ["blood-patrol", "police", BLOOD], ["guristas-patrol", "police", GURISTAS],
      ["empire", "police", CALDARI], ["cargo", "hauler", CALDARI]]);
    assertOpposingSides(state, schedule(state, { ...options, wingFlightCount: 4 }));
  });

test("a legacy defender needs a reachable foreign raider, even if an own-faction raider is nearer", () => {
  const state = fixture([["blood", "pirate", BLOOD], ["guristas", "pirate", GURISTAS], ["own", "miner", BLOOD]]);
  state.flights.guristas.currentSystemID = 2;
  const ports = { ...adapters, gateGraph: new Map([[1, []], [2, []]]) };
  assert.equal(conflict.scheduleEncounter(state, NOW, ports, { legacy: true }), null);
});

test("unresolved employers cannot authorize a new encounter", () => {
  const state = fixture([["raid", "pirate", BLOOD], ["unknown", "miner", 0]]);
  state.flights.unknown.homeFactionID = 500001;
  assert.equal(schedule(state), null);
});

test("employment changes are visible on the next admission", () => {
  const state = fixture([["raid", "pirate", BLOOD], ["own", "miner", BLOOD]]);
  assert.equal(schedule(state), null);
  state.flights.own.homeCorporationID = CALDARI;
  assertOpposingSides(state, schedule(state));
});

test("foreign hired crews outside the LU actor table remain huntable after a witnessed departure", () => {
  const state = fixture([["raid", "pirate", BLOOD]]);
  const observer = { itemID: 1, kind: "ship", corporationID: BLOOD,
    position: { x: 0, y: 0, z: 0 } };
  const crew = { itemID: 2, kind: "ship", corporationID: CALDARI,
    npcEntityType: "npc", livingUniverseActorID: "external-hired-crew",
    position: { x: 1000, y: 0, z: 0 } };
  const scene = { systemID: 1, dynamicEntities: new Map([[1, observer], [2, crew]]) };
  const controller = {}, intel = createHunterIntel();
  intel.register(scene, observer, controller, NOW);
  intel.witnessGate(scene, crew, { itemID: 9, position: crew.position,
    destinationSolarSystemID: 2 }, NOW + 1);
  const report = intel.latest(controller, NOW + 1);
  assert.equal(report.targetActorID, "external-hired-crew");
  assert.equal(report.targetFlightID, null);
  assert.equal(canHuntReport(state, state.flights.raid, report), true,
    "a dated foreign NPC report must survive removal from the observer's scene");
  assert.equal(report.targetNpcCorporationID, CALDARI);
  crew.corporationID = BLOOD;
  assert.equal(canHuntReport(state, state.flights.raid, report, undefined, crew), false,
    "current visible employment outranks the older report");
  const own = intel.sight(scene, observer, controller, crew, NOW + 5000);
  assert.equal(canHuntReport(state, state.flights.raid, own), false);
  assert.equal(canHuntReport(state, state.flights.raid, {
    ...report, virtual: true, targetFlightID: "missing-flight" }), false,
  "a missing virtual flight cannot be authorized by snapshot employment");
});

test("same-faction player sightings retain their existing admission rules", () => {
  const state = fixture([["raid", "pirate", BLOOD]]);
  const observer = { itemID: 1, kind: "ship", corporationID: BLOOD,
    position: { x: 0, y: 0, z: 0 } };
  const player = { itemID: 2, kind: "ship", corporationID: BLOOD,
    session: { characterID: 44 }, position: { x: 1000, y: 0, z: 0 } };
  const scene = { systemID: 1, dynamicEntities: new Map([[1, observer], [2, player]]) };
  const report = createHunterIntel().sight(scene, observer, {}, player, NOW);
  assert.equal(report.targetNpcCorporationID, 0);
  assert.equal(canHuntReport(state, state.flights.raid, report), true);
});

test("a saved mixed wing or response sharing any attacker faction cancels before combat", () => {
  for (const response of [false, true]) {
    const state = fixture([["raid", "pirate", BLOOD], ["foreign", "police", CALDARI], ["own", "police", BLOOD]]);
    const encounter = schedule(state, { attackerFlightIDs: ["raid"], defenderFlightIDs: ["foreign"] });
    assert.ok(encounter);
    if (response) encounter.response = { status: "enroute", flightID: "own" };
    else encounter.defenderFlightIDs.push("own");
    const calls = [];
    conflict.tick(state, NOW + 1000, { ...adapters, finalizeEncounter: (record, victims) => calls.push(victims) });
    assert.equal(encounter.calledOffReason, "same-faction");
    assert.deepEqual(calls, [[]]);
  }
});

test("explicit contacts resolve only named flights, with authority reads shared per employer", t => {
  const state = fixture([["raid", "pirate", BLOOD], ["wing", "pirate", BLOOD], ["foreign", "police", CALDARI]]);
  let authorityReads = 0;
  const authority = t.mock.method(affiliations, "getCorporationAffiliation", id => {
    authorityReads++;
    return { factionID: id === BLOOD ? 500012 : 500001 };
  });
  for (let i = 0; i < 5000; i++) Object.defineProperty(state.flights, `unrelated-${i}`, {
    enumerable: true, get() { throw Error("unrelated flight read"); },
  });
  state.flights = new Proxy(state.flights, { ownKeys() { throw Error("whole population scan"); } });
  assert.ok(schedule(state, { attackerFlightIDs: ["raid", "wing"], defenderFlightIDs: ["foreign"] }));
  assert.equal(authorityReads, 2, "one authority read per employer in this admission");
  authority.mock.restore();
});

for (const phase of ["staging", "active"]) test(`saved ${phase} own-faction encounter cancels before combat on its next pass`, () => {
  const initial = fixture([["raid", "pirate", BLOOD], ["foreign", "miner", CALDARI]]);
  const encounter = schedule(initial);
  assert.ok(encounter);
  encounter.phase = phase;
  encounter.materialized = phase === "active";
  initial.flights.foreign.homeCorporationID = BLOOD;
  initial.actors.foreign.corporationID = BLOOD;
  const state = JSON.parse(JSON.stringify(initial));
  const victims = [];
  const ports = { ...adapters,
    materializeEncounter() { assert.fail("illegal encounter materialized"); },
    collectLiveLosses() { assert.fail("illegal encounter collected casualties"); },
    applyPhysicalOutcome() { assert.fail("illegal encounter applied casualties"); },
    finalizeEncounter(record, losses) {
      victims.push(...losses);
      for (const id of [...record.attackerFlightIDs, ...record.defenderFlightIDs]) state.flights[id].encounterID = null;
    },
  };
  assert.equal(conflict.tick(state, NOW + 1000, ports).active, 0);
  const saved = state.encounters[encounter.encounterID];
  assert.equal(saved.calledOffReason, "same-faction");
  assert.equal(saved.resolutionReason, "called-off");
  assert.deepEqual(victims, []);
  assert.equal(state.flights.raid.encounterID, null);
  assert.equal(state.flights.foreign.encounterID, null);
  assert.equal(state.metrics.encountersCalledOff, 1);
  conflict.tick(state, NOW + 2000, ports);
  assert.equal(state.metrics.encountersCalledOff, 1, "cancellation is idempotent");
});
