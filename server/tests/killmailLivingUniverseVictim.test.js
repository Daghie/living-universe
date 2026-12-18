"use strict";

// Killing a living-universe pilot produces a killmail somebody can read.
//
// Dhaginator, 2026-09-03: "Upon destroying it, no killmail was awarded. There was no
// notification via the notification feed, or a killmail visible in Character Sheet >
// Interactions > Combat Log."
//
// The record was written. It was filed under nobody. `resolveVictimIdentity` forces
// `victimCharacterID: null` for every NPC victim — correct for a rat, wrong for a living
// pilot — and two downstream gates read that field as the whole test of whether a kill belongs
// in a log at all:
//
//   - `applyKillmailProjection` (killmailState.js) only inserts a record into
//     `recordsByCharacter`, which is what the combat log reads, when the victim has one;
//   - `isOwnerKillLogVictim` (killmailPreparationTasks.js) refuses the final-blow
//     notification on the same test.
//
// So these cases pin the boundary from both sides: a living pilot resolves to the character
// flying the hull, and everything else that is not a capsuleer still resolves to null.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { resolveVictimIdentity } = require(path.join(
  repoRoot,
  "server/src/space/combat/killmailTracker",
))._testing;
const { isOwnerKillLogVictim } = require(path.join(
  repoRoot,
  "server/src/services/killmail/killmailPreparationTasks",
));

const LIVING_PILOT_CHARACTER_ID = 3_000_101;
const GURISTAS = 500_010;

// A living-universe hull as adoptSpawnedFlight leaves it: npcPilotCharacterID is the simulated
// capsuleer flying it, livingUniverseFlightID is the marker exclusive to living traffic.
function buildLivingTrafficShip(overrides = {}) {
  return {
    itemID: 9_001,
    kind: "ship",
    typeID: 17_715,
    nativeNpc: true,
    npcEntityType: "npc",
    livingUniverseActorID: "living_actor_0007",
    livingUniverseFlightID: "living_flight_0002",
    npcPilotCharacterID: LIVING_PILOT_CHARACTER_ID,
    corporationID: 1_000_127,
    warFactionID: GURISTAS,
    ...overrides,
  };
}

test("a living-universe pilot's loss is filed under the pilot flying it", () => {
  const identity = resolveVictimIdentity(buildLivingTrafficShip());

  assert.equal(
    identity.victimCharacterID,
    LIVING_PILOT_CHARACTER_ID,
    "without this the record is indexed under nobody and never reaches a combat log",
  );
  assert.equal(
    isOwnerKillLogVictim({ victimCharacterID: identity.victimCharacterID }),
    true,
    "and the killer's final-blow notification is gated on the same field",
  );
});

test("an ordinary rat is still nobody's loss", () => {
  const rat = buildLivingTrafficShip({ itemID: 9_002 });
  delete rat.livingUniverseFlightID;
  delete rat.npcPilotCharacterID;

  assert.equal(resolveVictimIdentity(rat).victimCharacterID, null);
});

// Industrial and mining crew hulls reuse livingUniverseActorID but never carry a flight ID.
// They are hired staff rather than traffic, and their losses are not a player's kill to claim —
// the same boundary the aggression and kill-credit paths draw.
test("a crew hull with an actor ID but no flight ID stays out of the kill log", () => {
  const crew = buildLivingTrafficShip({ itemID: 9_003 });
  delete crew.livingUniverseFlightID;

  assert.equal(resolveVictimIdentity(crew).victimCharacterID, null);
});

test("a living hull whose pilot has no character ID resolves to nobody rather than to zero", () => {
  const unpiloted = buildLivingTrafficShip({ itemID: 9_004, npcPilotCharacterID: 0 });

  assert.equal(resolveVictimIdentity(unpiloted).victimCharacterID, null);
});

test("the victim's corporation and faction still come off the hull", () => {
  const identity = resolveVictimIdentity(buildLivingTrafficShip());

  assert.equal(identity.victimCorporationID, 1_000_127);
  assert.equal(identity.victimFactionID, GURISTAS);
  assert.equal(identity.victimShipTypeID, 17_715);
});
