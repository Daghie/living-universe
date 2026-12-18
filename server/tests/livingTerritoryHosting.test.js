"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { forAudit } = require("../src/space/npc/ambientTraffic/livingTerritories");

test("hosting requires the exact corporation, station, owner and a reason", () => {
  const permission = { corporationID: 1, stationID: 2, ownerCorporationID: 3, reason: "authorized" };
  const audit = { corporations: [], rules: { hosting: [permission] } };
  const plan = forAudit(audit);
  assert.equal(plan.hosts("1", "2", "3"), true);
  for (const ids of [[9, 2, 3], [1, 9, 3], [1, 2, 9]]) assert.equal(plan.hosts(...ids), false);
  permission.reason = "   ";
  assert.equal(plan.hosts(1, 2, 3), false, "revocation applies even through the same accessor");
  permission.reason = "authorized again";
  assert.equal(plan.hosts(1, 2, 3), true);
  audit.rules.hosting = [];
  assert.equal(plan.hosts(1, 2, 3), false);
  assert.equal(forAudit({ corporations: [] }).hosts(1, 2, 3), false);
});

test("a hosting query reads reasons only for matching permissions", () => {
  let unrelatedReasons = 0;
  const hosting = Array.from({ length: 11000 }, (_, i) => ({
    corporationID: 100 + i, stationID: i, ownerCorporationID: i,
    get reason() { unrelatedReasons++; return "authorized"; },
  }));
  hosting.push({ corporationID: 1, stationID: 2, ownerCorporationID: 3, reason: "" });
  hosting.push({ corporationID: 1, stationID: 2, ownerCorporationID: 3, reason: "authorized" });
  const plan = forAudit({ corporations: [], rules: { hosting } });
  assert.equal(plan.hosts(1, 2, 3), true, "an empty duplicate cannot hide valid permission");
  assert.equal(unrelatedReasons, 0);
});
