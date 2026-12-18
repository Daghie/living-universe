"use strict";
require("./helpers/isolatedGameStore");

// `/hireling order <contract> mine <asteroidBeltID>` sends a crew to a belt from
// anywhere; without a belt the order still binds to where the owner is.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  executeIndustrialHirelingCommand,
} = require(path.join(__dirname, "..", "src", "services", "industrialHirelings", "industrialHirelingCommand"));

function run(argumentText) {
  const issued = [];
  const contract = { contractID: "c1", serial: 7, role: "miner", state: "active" };
  const result = executeIndustrialHirelingCommand(
    { characterID: 140000001, solarsystemid2: 30002537, _space: { systemID: 30002537, shipID: 555 } },
    argumentText,
    {
      config: { industrialHirelingsOperationBookmarksEnabled: false },
      contractService: {
        listForCharacter: () => ({ success: true, data: { contracts: [contract] } }),
        issueOrder: (input) => {
          issued.push(input);
          return { success: true, data: { ...contract, order: input.order } };
        },
      },
      hirelingRuntime: { applyOrder: (_session, data) => ({ success: true, data: { contract: data } }) },
    },
  );
  return { result, issued };
}

test("a belt ID sends the order to that belt, not to the owner's system", () => {
  const { result, issued } = run("order 7 mine 40161468");
  assert.equal(result.success, true, result.message);
  assert.equal(issued.length, 1);
  assert.equal(issued[0].assignedSiteID, 40161468);
  assert.equal(issued[0].assignedSystemID, 0);
  assert.equal("assignedTargetID" in issued[0], false);
});

test("without a belt the order binds to the owner's system and ship", () => {
  const { result, issued } = run("order 7 mine");
  assert.equal(result.success, true, result.message);
  assert.equal("assignedSiteID" in issued[0], false);
  assert.equal(issued[0].assignedSystemID, 30002537);
  assert.equal(issued[0].assignedTargetID, 555);
});

test("a site that is not a number is refused before any order is issued", () => {
  const { result, issued } = run("order 7 mine belt1");
  assert.equal(result.success, false);
  assert.equal(issued.length, 0);
});
