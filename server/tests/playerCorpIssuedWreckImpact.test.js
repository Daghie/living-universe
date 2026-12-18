"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");
const { confirmIssuedWreckImpact, confirmIssuedImpactOrWreck } = require("../src/_secondary/playerCorporations/wiring");

const hull = { itemID: 11 };
const scope = {
  kind: "turret",
  targetID: 31,
  systemID: 30000144,
  sceneKey: "solar-system:30000144",
  nativeBirth: 12345,
  targetTypeID: 16981,
};
const marker = {
  token: "first-hit",
  opID: "98000001-4",
  characterID: 21,
  dispatch: { scope, shot: { hit: true } },
};
const wreck = {
  wreckID: 41,
  sourceEntityID: scope.targetID,
  systemID: scope.systemID,
  sceneKey: scope.sceneKey,
  issuedImpactHistory: {
    birth: scope.nativeBirth,
    typeID: scope.targetTypeID,
    hits: {
      "first-hit": { hullItemID: 11, opID: marker.opID, characterID: 21 },
      "second-hit": { hullItemID: 12, opID: marker.opID, characterID: 22 },
    },
  },
};

function source(cached = [wreck], persisted = { success: true, data: wreck }) {
  return {
    listWrecks: matches => cached.filter(matches),
    readWreck: id => {
      assert.equal(id, wreck.wreckID);
      return persisted;
    },
  };
}

test("an ordinary NPC wreck acknowledges an exact paid turret hit from the other hull", () => {
  assert.equal(confirmIssuedWreckImpact(hull, marker, source()), true);
  assert.equal(confirmIssuedWreckImpact(hull, { ...marker, token: "second-hit" }, source()), false);
  assert.equal(confirmIssuedWreckImpact(hull, { ...marker, token: "missing" }, source()), false);

  const poisoned = structuredClone(wreck);
  poisoned.issuedImpactHistory.hits.undefined = poisoned.issuedImpactHistory.hits["first-hit"];
  assert.equal(confirmIssuedWreckImpact(hull, { ...marker, token: undefined },
    source([poisoned], { success: true, data: poisoned })), false);
  assert.equal(confirmIssuedWreckImpact({ itemID: 12 }, marker, source()), false);
  assert.equal(confirmIssuedWreckImpact(hull, { ...marker, opID: "another-op" }, source()), false);
  assert.equal(confirmIssuedWreckImpact(hull, { ...marker, characterID: 22 }, source()), false);
});

test("ordinary wreck proof requires a unique cached match and the same durable recipient", () => {
  for (const [field, value] of Object.entries({
    targetID: 32, systemID: 30000145, sceneKey: "solar-system:30000145", nativeBirth: 12346, targetTypeID: 16982,
  })) {
    const dispatch = { ...marker.dispatch, scope: { ...scope, [field]: value } };
    assert.equal(confirmIssuedWreckImpact(hull, { ...marker, dispatch }, source()), false, field);
  }
  assert.equal(confirmIssuedWreckImpact(hull, marker, source([wreck, { ...wreck, wreckID: 42 }])), false);
  assert.equal(confirmIssuedWreckImpact(hull, marker, source([wreck], { success: false })), false);
  assert.equal(confirmIssuedWreckImpact(hull, marker,
    source([wreck], { success: true, data: { ...wreck, sourceEntityID: 32 } })), false);
});

test("the missile fallback still accepts exact proof and dedicated turret paths stay separate", () => {
  const missile = { ...marker, dispatch: { scope: { ...scope, kind: "missile" }, flight: {} } };
  assert.equal(confirmIssuedWreckImpact(hull, missile, source()), true);
  assert.equal(confirmIssuedWreckImpact(hull, { ...missile, token: "second-hit" }, source()), false);
  for (const flag of ["authored", "retainedActor"]) {
    const dispatch = { ...marker.dispatch, scope: { ...scope, [flag]: true } };
    assert.equal(confirmIssuedWreckImpact(hull, { ...marker, dispatch }, source()), false);
  }
});

test("the delivery check sends an unapplied turret hit to the wreck fallback, as it does a missile", () => {
  const missile = { ...marker, dispatch: { scope: { ...scope, kind: "missile" }, flight: {} } };
  for (const m of [marker, missile]) {
    assert.equal(confirmIssuedImpactOrWreck(hull, m, false, source()), true, m.dispatch.scope.kind);
    assert.equal(confirmIssuedImpactOrWreck(hull, { ...m, token: "missing" }, false, source()), false);
  }
  assert.equal(confirmIssuedImpactOrWreck(hull, marker, true, source([])), true);
});
