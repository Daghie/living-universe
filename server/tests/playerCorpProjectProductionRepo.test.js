"use strict";

// The server wires projectProgress with the LU Corp table adapter
// (adapters/tableRepo), not a raw table repository. Manufacturing v2 needs the
// adapter to pass selected reads, the table revision and the budgeted flush
// through; without them every delivered corp manufacturing job kept its claim.
require("./helpers/testEnv")();
const { test } = require("node:test"), assert = require("node:assert/strict");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { createTableRepo } = require("../src/_secondary/playerCorporations/adapters/tableRepo");
const { createProjectProgress } = require("../src/_secondary/playerCorporations/jobs/projectProgress");

const TABLE = "playerCorpPlanning";

test("a store without native persisted reads cannot advertise durable dismissal returns", () => {
  const memory = {
    ensureTable() {},
    read: () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND" }),
    write: () => ({ success: true }),
    remove: () => ({ success: true }),
  };
  const repo = createTableRepo(memory);
  const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
  assert.equal(createPlayerCorpMemberStore({ repo }).supportsDismissalReturns(), false);
  for (const name of ["readPersisted", "getTableMutationRevision", "flushTableAsync"]) {
    assert.equal(repo[name], undefined, `unsupported ${name} must stay absent`);
  }
});

test("the production planning adapter exposes what manufacturing v2 reads", () => {
  const repo = createTableRepo(createTableRepository("service:playerCorporations", { strict: true }), { table: TABLE });
  for (const name of ["readPersisted", "getTableMutationRevision", "flushTableAsync"]) {
    assert.equal(typeof repo[name], "function", `adapter lacks ${name}`);
  }
  assert.throws(() => repo.readPersisted("playerCorpMembers", "/"), /only serves/);
});

test("a delivered sale job through the production adapter is released, not held", () => {
  const repo = createTableRepo(createTableRepository("service:playerCorporations", { strict: true }), { table: TABLE });
  const progress = createProjectProgress({
    goals: () => ({}), notices: () => ({}), deliveries: () => ({}), funding: () => ({}), itemStore: () => ({}),
    listProjectGoals: () => [], getOffice: () => null, divisionFlags: () => [115],
    manufacturedEvidence: () => assert.fail("a sale job needs no project evidence"),
    repo, table: TABLE, now: () => 1000,
  });
  const result = progress.handoffManufactured({ corporationID: 98000001, characterID: 90000001,
    job: { key: "sale/1001", nodeKey: "sale/1001", typeID: 587, jobID: 4242 } });
  assert.equal(result.status, "irrelevant", JSON.stringify(result));
});
