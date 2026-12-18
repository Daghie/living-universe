"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { covers, EXCLUDED, DEFERRED } = require("../src/_secondary/capsuleerRecovery/scope");
const owners = require("../src/_secondary/capsuleerRecovery/nativeOwners");
test("only LU faction pilots enter capsuleer recovery; the alliance war is not LU", () => {
  assert.equal(covers("livingUniverse"), true); assert.equal(covers("allianceAi"), false);
  for (const kind of [...EXCLUDED, ...DEFERRED, "", "nativeCombat"]) assert.equal(covers(kind), false, kind);
  assert.deepEqual(EXCLUDED, ["beltRat", "mission", "site", "dungeon", "ambientMining", "triglavian", "drifter", "imperialProcession"]);
  assert.deepEqual(DEFERRED, ["industrialHirelings"]);
});
test("excluded owners keep their destruction path even when an entity carries a stale pilot tag", () => {
  const entity = { itemID: 7, livingUniverseActorID: "a", capsuleerIssueToken: "fit" }, owner = {};
  assert.equal(owners.register(entity, owner), true); assert.equal(owners.get(entity), owner);
  for (const kind of [...EXCLUDED, ...DEFERRED]) {
    entity.capsuleerOwnerKind = kind;
    assert.equal(owners.register(entity, {}), false); assert.equal(owners.get(entity), null);
  }
  owners.forget(entity.itemID);
});
