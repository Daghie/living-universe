"use strict";

require("./helpers/testEnv")();

// Item 23, F1/F2 of the Opus final: the REAL wiring policy (_secondary/playerCorporations/wiring.js
// buildForeignCans / buildCharacterName over loadForeignCanEngine(), the same loader buildRuntime's engine
// uses) with the real item store, the real character state and the real type registry: no stubs. It
// names a real pilot's can of the op's corp, and nothing else (a hired crew's can, a stranger, a
// squad member, a can of another corp).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const reference = require("./helpers/referenceData").linkReferenceData();

const repoRoot = path.join(__dirname, "..", "..");
const wiring = require(path.join(repoRoot, "server/src/_secondary/playerCorporations/wiring"));
const itemStore = require(path.join(repoRoot, "server/src/services/inventory/itemStore"));
const characters = require(path.join(repoRoot, "server/src/services/character/characterState"));
const { resolveItemByName } = require(path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"));

const CORP = 98_000_001;
const OWNER = 140_000_501;
const STRANGER = 140_000_502;
const MEMBER = 140_000_503; // a corp member pilot of the op's squad (store member)
const SYSTEM = 30_000_142;
const NOW = Date.now();

function seed(characterID, name, corporationID) {
  const written = characters.writeCharacterRecord(characterID, {
    characterID, characterName: name, corporationID, stationID: 60_003_760, homeStationID: 60_003_760, solarSystemID: SYSTEM, balance: 0,
  });
  assert.equal(written && written.success, true, name);
}

function can(owner, customInfo) {
  const container = resolveItemByName("Cargo Container").match;
  const created = itemStore.createSpaceItemForOwner(owner, SYSTEM, container, {
    position: { x: 1, y: 0, z: 0 }, createdAtMs: NOW, expiresAtMs: NOW + 7_200_000, ...(customInfo ? { customInfo } : {}),
  });
  assert.equal(created.success, true, JSON.stringify(created));
  return { itemID: Number(created.data.itemID) };
}

test("setup", () => {
  assert.ok(reference);
  seed(OWNER, "Owner Pilot", CORP);
  seed(STRANGER, "Stranger", 98_000_099);
  seed(MEMBER, "Squad Member", CORP);
});

test("the wiring's engine names resolve and the policy names only the op corp's real pilot's can", () => {
  const engine = wiring.loadEngineModules(); // would throw on a missing engine module/symbol
  const policy = wiring.buildForeignCans(engine, { getMember: (id) => (id === MEMBER ? { characterID: id } : null) });
  assert.equal(policy.ownerOf(can(OWNER), CORP), OWNER, "his can is taken");
  assert.equal(policy.ownerOf(can(OWNER), 98_000_777), 0, "not for another corp's op");
  assert.equal(policy.ownerOf(can(STRANGER), CORP), 0, "a pilot of another corp");
  assert.equal(policy.ownerOf(can(MEMBER), CORP), 0, "a squad member's own can");
  assert.equal(policy.ownerOf(can(2_129_000_777), CORP), 0, "an NPC pilot");
  assert.equal(policy.ownerOf({ itemID: 1 }, CORP), 0);
  assert.equal(policy.isOre(1_230), true, "Veldspar is ore");
  assert.equal(policy.isOre(34), false, "Tritanium is not");
});

test("F2: a hired crew's can (owned by the paying player, tagged evejsNpcMining) is never taken", () => {
  const engine = wiring.loadEngineModules();
  const policy = wiring.buildForeignCans(engine, { getMember: () => null });
  const tagged = JSON.stringify({ evejsNpcMining: { fleetID: 77, minerEntityID: 5 }, evejsLoot: { corporationID: CORP } });
  assert.equal(policy.ownerOf(can(OWNER, tagged), CORP), 0, "hireling can owned by the player");
  assert.equal(policy.ownerOf(can(OWNER, "{not json"), CORP), 0, "an unreadable tag leaves the can alone");
  assert.equal(policy.ownerOf(can(OWNER, JSON.stringify({ other: 1 })), CORP), OWNER, "an untagged can of his is still his");
});

test("the report names the pilot through the real character state", () => {
  const name = wiring.buildCharacterName(wiring.loadEngineModules());
  assert.equal(name(OWNER), "Owner Pilot");
  assert.equal(name(999_999_999), null);
});
