"use strict";

// b26 #532: a killmail remembers which attackers were living-universe pilots, server-side only.
//
// The LU Monitor's killmail tab lists only kills between players and LU pilots (owner, 16 Nov).
// The victim side was already readable: a living pilot's loss carries its pilot as
// victimCharacterID. The attacker side was not: resolveAttackerIdentity reads pilotCharacterID,
// which a living hull leaves at zero (the pilot is npcPilotCharacterID), so an LU attacker was
// stored like a rat. These cases pin the new server-only field and its boundary: characterID is
// untouched (bounties, kill rights and standings read it), rats and crew hulls get nothing, and
// the field never reaches the client's killmail (payload and killBlob are whitelists).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { resolveAttackerIdentity } = require(path.join(repoRoot, "server/src/space/combat/killmailTracker"));
const { prepareKillmailRecord } = require(path.join(repoRoot, "server/src/services/killmail/killmailPreparationTasks"));

const LIVING_PILOT = 2_120_000_101;
const OTHER_LIVING_PILOT = 2_120_000_202;

function livingHull(overrides = {}) {
  return {
    itemID: 9_101,
    kind: "ship",
    typeID: 17_715,
    nativeNpc: true,
    npcEntityType: "npc",
    characterID: 0,
    pilotCharacterID: 0,
    livingUniverseActorID: "living_actor_0101",
    livingUniverseFlightID: "living_flight_0101",
    npcPilotCharacterID: LIVING_PILOT,
    corporationID: 1_000_127,
    ...overrides,
  };
}

test("a living pilot shooting is remembered as that pilot, and characterID stays empty", () => {
  const identity = resolveAttackerIdentity(livingHull());
  assert.equal(identity.livingPilotCharacterID, LIVING_PILOT);
  assert.equal(identity.characterID, null, "bounties, kill rights and standings keep reading an empty characterID");
  assert.equal(identity.corporationID, 1_000_127);
});

test("a rat, a crew hull and no attacker at all carry no living pilot", () => {
  const rat = livingHull();
  delete rat.livingUniverseFlightID;
  delete rat.npcPilotCharacterID;
  assert.equal(resolveAttackerIdentity(rat).livingPilotCharacterID, null);
  const crew = livingHull();
  delete crew.livingUniverseFlightID;
  assert.equal(resolveAttackerIdentity(crew).livingPilotCharacterID, null, "crew hulls are not living traffic");
  assert.equal(resolveAttackerIdentity(null).livingPilotCharacterID, null);
});

test("the prepared record keeps the field server-side; the client's killBlob never carries it", () => {
  const { record } = prepareKillmailRecord({
    killTime: "134000000000000000",
    solarSystemID: 30_000_142,
    victimCharacterID: 90_000_001,
    victimShipTypeID: 587,
    finalCorporationID: 1_000_127,
    finalShipTypeID: 17_715,
    finalLivingPilotCharacterID: LIVING_PILOT,
    attackers: [
      { corporationID: 1_000_127, shipTypeID: 17_715, damageDone: 50, livingPilotCharacterID: OTHER_LIVING_PILOT },
      { corporationID: 1_000_135, shipTypeID: 603, damageDone: 10 },
    ],
    items: [],
  }, { killID: 77 });
  assert.equal(record.finalLivingPilotCharacterID, LIVING_PILOT);
  assert.equal(record.attackers[0].livingPilotCharacterID, OTHER_LIVING_PILOT);
  assert.equal("livingPilotCharacterID" in record.attackers[1], false, "a rat row keeps today's shape");
  assert.equal(record.finalCharacterID, null);
  assert.doesNotMatch(record.killBlob, new RegExp(String(OTHER_LIVING_PILOT)));
  assert.doesNotMatch(record.killBlob, new RegExp(String(LIVING_PILOT)));
});

test("a record without living attackers is prepared exactly as before", () => {
  const { record } = prepareKillmailRecord({
    killTime: "134000000000000000", solarSystemID: 30_000_142, victimShipTypeID: 587,
    attackers: [{ characterID: 90_000_002, damageDone: 5 }], items: [],
  }, { killID: 78 });
  assert.equal("finalLivingPilotCharacterID" in record, false);
  assert.deepEqual(Object.keys(record.attackers[0]).sort(),
    ["allianceID", "characterID", "corporationID", "damageDone", "factionID", "securityStatus", "shipTypeID", "weaponTypeID"]);
});
