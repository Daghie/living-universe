"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const runtime = require("../src/space/runtime");
const war = require("../src/services/corporation/warRuntimeState");

test("space initialization prepares corporation and war indexes before the first killmail query", t => {
  runtime.initializeRuntime();
  let corporationCopies = 0;
  const stringify = JSON.stringify;
  const mock = t.mock.method(JSON, "stringify", function(value, ...args) {
    if (value?.corporations && value?.wars) corporationCopies++;
    return stringify.call(this, value, ...args);
  });
  war.listAllWars();
  mock.mock.restore();
  console.log("COLD_KILLMAIL_CORPORATION_COPIES=" + corporationCopies);
  assert.equal(corporationCopies, 0);
});

test("warmed war indexes still invalidate after production writers and keep time boundaries", () => {
  const character = require("../src/services/character/characterState");
  for (const [id, corporationID] of [[140000051, 1000009], [140000052, 1000020]]) {
    assert.equal(character.writeCharacterRecord(id, { characterID: id, corporationID }).success, true);
  }
  const record = war.createWarRecord({ declaredByID: 1000009, againstID: 1000044, mutual: true,
    timeDeclared: "100", timeStarted: "200", timeFinished: "400" });
  assert.ok(record);
  assert.ok(war.listWarsForOwner(1000009).some(row => row.warID === record.warID));
  assert.equal(war.updateWarRecord(record.warID, row => ({ ...row, againstID: 1000020 })).againstID, 1000020);
  assert.ok(war.listWarsForOwner(1000020).some(row => row.warID === record.warID));
  assert.equal(war.listWarsForOwner(1000044).some(row => row.warID === record.warID), false);
  const find = nowFiletime => war.findActiveWarBetweenCharacters(140000051, 140000052, { nowFiletime });
  assert.equal(find("199"), null);
  assert.equal(find("200")?.warID, record.warID);
  assert.equal(find("399")?.warID, record.warID);
  assert.equal(find("400"), null);
  const snapshot = war.listWarsForOwner(1000020);
  snapshot[0].againstID = 99;
  assert.equal(war.getWarRecord(record.warID).againstID, 1000020);
});
