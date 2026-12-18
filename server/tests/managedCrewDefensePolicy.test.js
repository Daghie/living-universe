"use strict";

// The crew-defense decision, in the fast lane.
//
// verifyManagedIndustrialCrewDefense.js is the only other thing that covers this, and it
// reaches the NPC engine and the gameStore: on a machine where the game server is up it dies
// during require with `persistence owner world is active in another instance` and never
// executes an assertion. These run in milliseconds with nothing behind them, so a change to
// the engagement rules is exercised on every edit loop instead of at merge time.
//
// The numbers here are the ones the verify script pins -- two Orca/Rorqual crews of four
// hulls, 40 staged drones, doubled defense power against a 36,000 ISK Dire Guristas frigate.

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const {
  assessManagedCrewDefense,
  classifyHullSize,
  getThreatPower,
  selectManagedDefenseFlight,
} = require(path.join(
  __dirname,
  "../src/services/mining/managedCrewDefensePolicy",
));

const ORCA_DOCTRINE = { requiredCrewOvermatch: 2, maximumThreatBountyISK: 75_000 };
const RORQUAL_DOCTRINE = { requiredCrewOvermatch: 1.75, maximumThreatBountyISK: 120_000 };

// One Hobgoblin flight of five, rated against frigates. Bandwidth 5 per drone, so the power
// of a staged flight is its launch count.
function defenseFlight(launchCount = 5) {
  return {
    droneTypeID: 2454,
    launchCount,
    targetSizeClasses: ["frigate"],
  };
}

function crewMember(entityID, overrides = {}) {
  return {
    entity: {
      itemID: entityID,
      conditionState: { shieldCharge: 1, armorDamage: 0, damage: 0 },
      ...(overrides.entity || {}),
    },
    droneDoctrine: {
      bayEntries: [{ droneTypeID: 2454, quantity: 5 }],
      defenseFlights: [defenseFlight()],
      ...(overrides.droneDoctrine || {}),
    },
  };
}

function crewFleet(fleetID, doctrine, memberCount = 4, memberOverrides = []) {
  const record = { fleetID };
  return {
    record,
    doctrine,
    members: Array.from({ length: memberCount }, (unused, index) => crewMember(
      (fleetID * 1000) + index,
      memberOverrides[index] || {},
    )),
  };
}

function scenario(overrides = {}) {
  const fleets = overrides.fleets || [crewFleet(71, ORCA_DOCTRINE)];
  const input = {
    enabled: true,
    maximumActiveDronesPerFleet: 20,
    threat: {
      known: true,
      trustedDefinition: true,
      sizeClass: "frigate",
      name: "Dire Guristas Destructor retail_asteroid_guristas_frigate_23334",
      bounty: 36_000,
      ...(overrides.threat || {}),
    },
    ...(overrides.input || {}),
  };
  const calls = { participants: 0, members: 0, hostileUtility: 0, hitPoints: 0 };
  const adapters = {
    listParticipatingFleets() {
      calls.participants += 1;
      return fleets.map(({ record, doctrine }) => ({ record, doctrine }));
    },
    listFleetMembers(record) {
      calls.members += 1;
      const fleet = fleets.find((entry) => entry.record === record);
      return fleet ? fleet.members : [];
    },
    flightPower(flight) {
      calls.flightPower = (calls.flightPower || 0) + 1;
      return Math.max(0, Number(flight.launchCount) || 0);
    },
    hasHostileUtility() {
      calls.hostileUtility += 1;
      return overrides.hasHostileUtility === true;
    },
    threatHitPoints() {
      calls.hitPoints += 1;
      return overrides.hitPoints || { shieldCapacity: 0, armorHP: 0, structureHP: 0 };
    },
  };
  return { input, adapters, fleets, calls };
}

test("a crew that overmatches a known frigate engages it", () => {
  const { input, adapters } = scenario();
  const verdict = assessManagedCrewDefense(input, adapters);
  assert.equal(verdict.engage, true);
  assert.equal(verdict.reason, "KNOWN_NPC_OVERMATCH");
  assert.equal(verdict.targetSizeClass, "frigate");
  assert.equal(verdict.plannedDroneCount, 20);
  assert.equal(verdict.defensePower, 20);
  assert.equal(verdict.threatPower, 7.2);
  assert.equal(verdict.requiredOvermatch, 2);
  assert.equal(verdict.defensePlans.length, 4);
  assert.equal(verdict.participatingFleets.length, 1);
});

test("a second crew on the grid joins in, and the doctrines combine at their maximums", () => {
  const fleets = [crewFleet(71, ORCA_DOCTRINE), crewFleet(72, RORQUAL_DOCTRINE)];
  const { input, adapters } = scenario({ fleets });
  const verdict = assessManagedCrewDefense(input, adapters);
  assert.equal(verdict.engage, true);
  // The verify script's numbers: eight hulls, five drones each, capped at 20 per fleet.
  assert.equal(verdict.plannedDroneCount, 40);
  assert.equal(verdict.defensePower, 40);
  // The most permissive bounty ceiling and the strictest overmatch both apply.
  assert.equal(verdict.requiredOvermatch, 2);
  assert.deepEqual(
    verdict.participatingFleets.map((record) => record.fleetID),
    [71, 72],
  );
  const alone = scenario();
  const single = assessManagedCrewDefense(alone.input, alone.adapters);
  assert.equal(verdict.defensePower, single.defensePower * 2);
});

test("the per-fleet drone cap is a ceiling, and it can split a flight", () => {
  const fleets = [crewFleet(71, ORCA_DOCTRINE, 5)];
  const capped = assessManagedCrewDefense(
    { ...scenario({ fleets }).input, maximumActiveDronesPerFleet: 20 },
    scenario({ fleets }).adapters,
  );
  // Five hulls want 25 drones; the fifth is refused outright, not trimmed to nothing.
  assert.equal(capped.plannedDroneCount, 20);
  assert.equal(capped.defensePlans.length, 4);

  const split = assessManagedCrewDefense(
    { ...scenario({ fleets }).input, maximumActiveDronesPerFleet: 22 },
    scenario({ fleets }).adapters,
  );
  assert.equal(split.plannedDroneCount, 22);
  assert.equal(split.defensePlans.length, 5);
  assert.equal(split.defensePlans[4].selectedFlight.launchCount, 2);
  // Staging must not mutate the authored doctrine flight.
  assert.equal(fleets[0].members[4].droneDoctrine.defenseFlights[0].launchCount, 5);
});

test("one damaged hull anywhere in the group calls the whole engagement off", () => {
  const fleets = [crewFleet(71, ORCA_DOCTRINE, 4, [
    {},
    {},
    { entity: { conditionState: { shieldCharge: 0.9, armorDamage: 0, damage: 0 } } },
  ])];
  const { input, adapters } = scenario({ fleets });
  const verdict = assessManagedCrewDefense(input, adapters);
  assert.equal(verdict.engage, false);
  assert.equal(verdict.reason, "CREW_NOT_PRISTINE");
  assert.equal(verdict.targetSizeClass, "frigate");
});

test("every refusal that protects the crew, and each says which one it was", () => {
  const cases = [
    ["DEFENSE_DISABLED", { input: { enabled: false } }],
    ["THREAT_NOT_KNOWN_NPC", { threat: { known: false } }],
    ["THREAT_DEFINITION_UNTRUSTED", { threat: { trustedDefinition: false } }],
    ["THREAT_HULL_TOO_LARGE", { threat: { sizeClass: "cruiser" } }],
    ["THREAT_HULL_TOO_LARGE", { threat: { sizeClass: "unknown" } }],
    ["THREAT_VARIANT_REJECTED", { threat: { name: "Dire Guristas Commander" } }],
    ["THREAT_BOUNTY_OUT_OF_POLICY", { threat: { bounty: 0 } }],
    ["THREAT_BOUNTY_OUT_OF_POLICY", { threat: { bounty: 80_000 } }],
    ["THREAT_HAS_CONTROL_MODULES", { hasHostileUtility: true }],
  ];
  for (const [reason, overrides] of cases) {
    const { input, adapters } = scenario(overrides);
    const verdict = assessManagedCrewDefense(input, adapters);
    assert.equal(verdict.engage, false, `${reason} should refuse`);
    assert.equal(verdict.reason, reason);
  }
});

test("a crew with no rated flight, or an empty bay, does not launch anything", () => {
  const noFlight = [crewFleet(71, ORCA_DOCTRINE, 2, [
    { droneDoctrine: { defenseFlights: [{ ...defenseFlight(), targetSizeClasses: ["cruiser"] }] } },
    { droneDoctrine: { bayEntries: [] } },
  ])];
  const { input, adapters } = scenario({ fleets: noFlight });
  const verdict = assessManagedCrewDefense(input, adapters);
  assert.equal(verdict.engage, false);
  assert.equal(verdict.reason, "NO_LEGAL_DEFENSE_FLIGHT");
});

test("a crew that cannot beat the threat by its doctrine's margin stands down", () => {
  // One hull, five drones, against a hull worth 120,000 ISK: power 5 against 24 x 2.
  const fleets = [crewFleet(71, ORCA_DOCTRINE, 1)];
  const { input, adapters } = scenario({ fleets, threat: { bounty: 70_000 } });
  const verdict = assessManagedCrewDefense(input, adapters);
  assert.equal(verdict.engage, false);
  assert.equal(verdict.reason, "INSUFFICIENT_ZERO_LOSS_MARGIN");
  assert.equal(verdict.defensePower, 5);
  assert.equal(verdict.threatPower, 14);
  assert.equal(verdict.requiredOvermatch, 2);
});

test("hit points beat bounty when the hull is tougher than it is worth", () => {
  const fleets = [crewFleet(71, ORCA_DOCTRINE)];
  const { input, adapters } = scenario({
    fleets,
    hitPoints: { shieldCapacity: 40_000, armorHP: 20_000, structureHP: 20_000 },
  });
  const verdict = assessManagedCrewDefense(input, adapters);
  assert.equal(verdict.threatPower, 40);
  assert.equal(verdict.engage, false);
  assert.equal(verdict.reason, "INSUFFICIENT_ZERO_LOSS_MARGIN");
});

test("the expensive adapters are not called on a refusal that precedes them", () => {
  const { input, adapters, calls } = scenario({ threat: { sizeClass: "battleship" } });
  assessManagedCrewDefense(input, adapters);
  // This runs in the tick for every threat in scan range, so an early refusal must not pay
  // for the module sweep, the fleet walk or the hull attributes.
  assert.equal(calls.participants, 0);
  assert.equal(calls.members, 0);
  assert.equal(calls.hostileUtility, 0);
  assert.equal(calls.hitPoints, 0);
});

test("hull class comes from the group name, then from the radius", () => {
  assert.equal(classifyHullSize({ groupName: "Frigate" }), "frigate");
  assert.equal(classifyHullSize({ groupName: "Mining Barge", radius: 250 }), "cruiser");
  assert.equal(classifyHullSize({ groupName: "", radius: 60 }), "frigate");
  assert.equal(classifyHullSize({ groupName: "", radius: 61 }), "destroyer");
  assert.equal(classifyHullSize({ groupName: "", radius: 900 }), "unknown");
  assert.equal(classifyHullSize({}), "unknown");
  // A rat whose type will not resolve must never read as something a crew can take on.
  assert.equal(classifyHullSize({ groupName: "", radius: 0 }), "unknown");
});

test("flight selection needs a real drone, a real count, and the right target class", () => {
  assert.equal(selectManagedDefenseFlight([], "frigate"), null);
  assert.equal(selectManagedDefenseFlight(null, "frigate"), null);
  assert.equal(
    selectManagedDefenseFlight([{ droneTypeID: 0, launchCount: 5 }], "frigate"),
    null,
  );
  assert.equal(
    selectManagedDefenseFlight([{ droneTypeID: 2454, launchCount: 0 }], "frigate"),
    null,
  );
  // No declared classes means the flight is rated for anything.
  assert.equal(
    selectManagedDefenseFlight([{ droneTypeID: 2454, launchCount: 5 }], "destroyer").launchCount,
    5,
  );
  // quantity and typeID are the older spelling of the same two fields.
  assert.equal(
    selectManagedDefenseFlight([{ typeID: 2454, quantity: 3 }], "frigate").quantity,
    3,
  );
});

test("threat power never reads as zero", () => {
  assert.equal(getThreatPower(0, {}), 1);
  assert.equal(getThreatPower(-5, { armorHP: -100 }), 1);
  assert.equal(getThreatPower(36_000, {}), 7.2);
});
