"use strict";

// b26 #532 review MUST-FIX: two LU pilots in the same corporation, hull and weapon share one
// attacker ledger row (the client-visible key is unchanged on purpose). When the SECOND one lands
// the kill, the record's finalLivingPilotCharacterID must name it, not the pilot who opened the row.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const srcRoot = path.join(__dirname, "..", "src");

// Capture the record instead of committing it: the post-commit pipeline is the tracker's only
// writer on the deferred path.
const captured = [];
const pipelinePath = require.resolve(path.join(srcRoot, "services/killmail/killmailPostCommitPipeline"));
require.cache[pipelinePath] = { id: pipelinePath, filename: pipelinePath, loaded: true, exports: {
  recoverPending() {},
  enqueue(record) { captured.push(record); return { success: true }; },
} };

const tracker = require(path.join(srcRoot, "space/combat/killmailTracker"));

const FIRST_PILOT = 2_120_000_301;
const SECOND_PILOT = 2_120_000_302;

function livingHull(itemID, pilotID, overrides = {}) {
  return { itemID, kind: "ship", typeID: 17715, nativeNpc: true, npcEntityType: "npc", characterID: 0, pilotCharacterID: 0,
    livingUniverseActorID: `living_actor_${itemID}`, livingUniverseFlightID: `living_flight_${itemID}`,
    npcPilotCharacterID: pilotID, corporationID: 1_000_127, ...overrides };
}

test("the pilot who lands the kill is the final blow, even when an earlier same-hull LU pilot opened the row", () => {
  const victim = livingHull(9_501, 2_120_000_999, { corporationID: 1_000_135, systemID: 30_000_142 });
  const first = livingHull(9_502, FIRST_PILOT);
  const second = livingHull(9_503, SECOND_PILOT);
  tracker.noteDamage(first, victim, 400, { weaponTypeID: 3001, whenMs: 1_000 });
  tracker.noteDamage(second, victim, 300, { weaponTypeID: 3001, whenMs: 2_000 });
  tracker.enqueueKillmailFromDestruction(victim, { success: true, data: { lootOutcome: { items: [] } } },
    { attackerEntity: second, weaponTypeID: 3001, whenMs: 3_000 });
  assert.equal(captured.length, 1, "one killmail record");
  const record = captured[0];
  assert.equal(record.finalLivingPilotCharacterID, SECOND_PILOT, "the killer, not the row's first pilot");
  assert.equal(record.finalCharacterID, null, "characterID stays empty for a living hull");
});
