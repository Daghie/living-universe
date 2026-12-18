"use strict";

// A gas crew's plain mine order is a search (industrialHirelingGasSearch): from
// home, ring by ring out to 5 jumps, a 40 s survey in each system, the first
// free workable gas site taken, standby at home with a count when none is
// found. Tests set state and step the search; they never wait.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  OTHER_OWNER,
  OWNER,
  createHarness,
  crewContract,
  gasSite,
} = require("./helpers/gasCrewHarness");
const { formatGasSearchStatus, describeGasSearchState } = require(
  "../src/services/industrialHirelings/industrialHirelingGasSearch",
);

const SURVEY_MS = 40_000;

function plainMine(h, contractID, nowMs, employerSystemID = 5) {
  const ordered = h.contracts.issueOrder({
    ownerCharacterID: OWNER, contractID, order: "support_mining",
    assignedSystemID: employerSystemID, assignedTargetID: 77,
  }, nowMs);
  assert.equal(ordered.success, true, ordered.errorMsg);
  const started = h.search.start(ordered.data, nowMs);
  assert.equal(started.success, true, started.errorMsg);
  return started;
}

// Survey the system the crew is in, then step once more; returns the outcome.
function surveyAndStep(h, contractID, nowMs) {
  let contract = h.store.getContract(contractID);
  if (!(contract.gasSearch && contract.gasSearch.surveyUntilMs > 0)) {
    assert.equal(h.search.step(contract, nowMs), "surveying");
    contract = h.store.getContract(contractID);
  }
  const done = contract.gasSearch.surveyUntilMs;
  assert.equal(h.search.step(contract, done - 1), "surveying", "still surveying a moment before the end");
  return h.search.step(h.store.getContract(contractID), done);
}

// Walks a search to its end, arriving at each leg; returns the systems searched in order.
function walk(h, contractID, startMs) {
  const order = [];
  let nowMs = startMs;
  for (let guard = 0; guard < 20; guard += 1) {
    let contract = h.store.getContract(contractID);
    if (!contract.gasSearch) break;
    if (contract.navigation.phase === "in_transit") contract = h.arrive(contractID, nowMs);
    order.push(contract.gasSearch.targetSystemID);
    const outcome = surveyAndStep(h, contractID, nowMs);
    nowMs += SURVEY_MS * 2;
    if (outcome === "found" || outcome === "standby") return { order, outcome, nowMs };
  }
  return { order, outcome: null, nowMs };
}

test("ring order: home first, then out ring by ring, nearest to the crew first, lower ID on a tie", () => {
  const h = createHarness({
    contracts: [crewContract("c1", "gas_venture_crew")],
    gasSites: [gasSite(9100006, 6)],
  });
  const started = plainMine(h, "c1", 10_000);
  assert.equal(started.data.message, "Searching for gas from Sys1, 9 systems within 5 jumps; scanning Sys1 first.");
  const { order, outcome } = walk(h, "c1", 10_000);
  // Ring 1 is {2, 3}: both one jump from home, so 2. Ring 2 is {4, 5}: from 3, 5 is one jump and 4 three.
  assert.deepEqual(order, [1, 2, 3, 5, 4, 6]);
  assert.equal(outcome, "found");
  const contract = h.store.getContract("c1");
  assert.equal(contract.assignedSiteID, 9100006);
  assert.equal(contract.assignedSystemID, 6);
  assert.equal(contract.gasSearch, undefined, "finding a site ends the search");
});

test("all searched: standby at home with how many systems were searched", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  plainMine(h, "c1", 10_000);
  const { order, outcome } = walk(h, "c1", 10_000);
  assert.equal(outcome, "standby");
  assert.equal(order.length, 9, "every system within 5 jumps, not system 12 at 6");
  assert.ok(!order.includes(12));
  const contract = h.store.getContract("c1");
  assert.equal(contract.order, "standby");
  assert.equal(contract.gasSearch, undefined);
  assert.equal(contract.siteNote, "no gas sites within 5 jumps of Sys1; searched 9 systems");
  assert.equal(contract.assignedSystemID, 1, "it stands by at home");
});

test("a system outside the crew's bands is flown through, never searched", () => {
  const h = createHarness({
    contracts: [crewContract("c1", "gas_venture_crew")],
    securityAllowed: (_crewTypeID, systemID) => systemID !== 3,
    gasSites: [gasSite(9100003, 3), gasSite(9100005, 5)],
  });
  const started = plainMine(h, "c1", 10_000);
  assert.equal(started.data.gasSearch.total, 8);
  const { order, outcome } = walk(h, "c1", 10_000);
  assert.deepEqual(order, [1, 2, 4, 5], "3 is skipped although it holds a site; 5 beyond it is searched");
  assert.equal(outcome, "found");
  assert.equal(h.store.getContract("c1").assignedSiteID, 9100005);
});

test("home outside the bands: the search starts at the nearest system it may work", () => {
  const h = createHarness({
    contracts: [crewContract("c1", "gas_venture_crew")],
    securityAllowed: (_crewTypeID, systemID) => systemID !== 1,
  });
  const started = plainMine(h, "c1", 10_000);
  assert.equal(started.data.message, "Searching for gas from Sys1, 8 systems within 5 jumps; flying to Sys2 to scan.");
  const contract = h.store.getContract("c1");
  assert.equal(contract.navigation.phase, "in_transit");
  assert.equal(contract.navigation.destinationSystemID, 2);
});

test("the order reply says where the search starts: home, or flying there when the crew is away", () => {
  const away = createHarness({
    contracts: [crewContract("c1", "gas_venture_crew", {
      currentSystemID: 6,
      navigation: { phase: "arrived", currentSystemID: 6, destinationSystemID: 6, routeSystemIDs: [6], legIndex: 0 },
    })],
  });
  const started = plainMine(away, "c1", 10_000, 6);
  assert.equal(started.data.message, "Searching for gas from Sys1, 9 systems within 5 jumps; flying to Sys1 to scan.");
  const contract = away.store.getContract("c1");
  assert.equal(contract.assignedSystemID, 1, "the plain order is home's, not the employer's system");
  assert.equal(contract.navigation.destinationSystemID, 1);
  assert.equal(formatGasSearchStatus(describeGasSearchState(contract, 10_000), 10_000),
    "searching: flying to Sys1 to scan · 0 of 9 searched");
  const arrived = away.arrive("c1", 100_000);
  assert.equal(away.search.step(arrived, 100_000), "surveying");
  assert.equal(formatGasSearchStatus(describeGasSearchState(away.store.getContract("c1"), 110_000), 110_000),
    "searching: scanning Sys1, 30s left · 0 of 9 searched");
});

test("a restart carries on: the search is on the contract, and a new process steps it", () => {
  const h = createHarness({
    contracts: [crewContract("c1", "gas_venture_crew")],
    gasSites: [gasSite(9100004, 4)],
  });
  plainMine(h, "c1", 10_000);
  assert.equal(surveyAndStep(h, "c1", 10_000), "next");
  const saved = h.store.getContract("c1");
  assert.deepEqual(saved.gasSearch.visited, [1]);
  assert.equal(saved.gasSearch.targetSystemID, 2);
  // A fresh search service (as after a restart) over the same contracts.
  const restarted = createHarness({ contracts: [saved], gasSites: [gasSite(9100004, 4)] });
  const { order, outcome } = walk(restarted, "c1", 200_000);
  assert.deepEqual(order, [2, 3, 5, 4]);
  assert.equal(outcome, "found");
});

test("any other order ends the search, and the note of the last one", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  plainMine(h, "c1", 10_000);
  assert.ok(h.store.getContract("c1").gasSearch);
  const ordered = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "standby" }, 20_000);
  assert.equal(ordered.success, true);
  assert.equal(ordered.data.gasSearch, undefined);
  assert.equal(h.search.step(h.store.getContract("c1"), 100_000), null, "nothing left to step");
  const noted = createHarness({ contracts: [crewContract("c2", "gas_venture_crew", { siteNote: "no gas sites" })] });
  const home = noted.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c2", order: "return_home" }, 1);
  assert.equal(home.data.siteNote, undefined);
});

test("two owners never share a gas site: a held one is passed over", () => {
  const held = crewContract("c9", "gas_venture_crew", {
    ownerCharacterID: OTHER_OWNER, order: "support_mining", assignedSystemID: 1, assignedSiteID: 9100001,
  });
  const h = createHarness({
    contracts: [crewContract("c1", "gas_venture_crew"), held],
    gasSites: [gasSite(9100001, 1), gasSite(9100002, 2)],
  });
  plainMine(h, "c1", 10_000);
  const { order, outcome } = walk(h, "c1", 10_000);
  assert.deepEqual(order, [1, 2]);
  assert.equal(outcome, "found");
  assert.equal(h.store.getContract("c1").assignedSiteID, 9100002);
  assert.equal(h.store.getContract("c9").assignedSiteID, 9100001, "the other employer's crew keeps its site");
  // Named directly, the held site is refused.
  const refused = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSiteID: 9100001, assignedSystemID: 0 }, 900_000);
  assert.equal(refused.errorMsg, "INDUSTRIAL_HIRELING_GAS_SITE_TAKEN");
});

test("move-on: another free site in the system, else search again from here, never back to the old site", () => {
  const atSite = () => crewContract("c1", "gas_venture_crew", {
    order: "support_mining", assignedSystemID: 4, assignedSiteID: 9100041, currentSystemID: 4,
    navigation: { phase: "arrived", currentSystemID: 4, destinationSystemID: 4, routeSystemIDs: [4], legIndex: 0 },
  });
  const nextDoor = createHarness({
    contracts: [atSite()],
    gasSites: [gasSite(9100041, 4, { totalRemainingQuantity: 0 }), gasSite(9100042, 4)],
  });
  const moved = nextDoor.search.moveOn(nextDoor.store.getContract("c1"), 9100041, 50_000);
  assert.equal(moved.success, true, moved.errorMsg);
  assert.equal(nextDoor.store.getContract("c1").assignedSiteID, 9100042);

  const empty = createHarness({ contracts: [atSite()], gasSites: [gasSite(9100041, 4, { totalRemainingQuantity: 0 }), gasSite(9100007, 6)] });
  const restarted = empty.search.moveOn(empty.store.getContract("c1"), 9100041, 50_000);
  assert.equal(restarted.success, true, restarted.errorMsg);
  let contract = empty.store.getContract("c1");
  assert.equal(contract.assignedSiteID, 0);
  assert.deepEqual(contract.gasSearch.visited, [4], "the system it left counts as searched");
  assert.equal(contract.gasSearch.leftSiteID, 9100041);
  assert.equal(contract.gasSearch.targetSystemID, 1, "then outward from home");
  const { order, outcome } = walk(empty, "c1", 50_000);
  // 4 is already searched; ring 3 from 5 is 7 (one jump) before 6.
  assert.deepEqual(order, [1, 2, 3, 5, 7, 6]);
  assert.equal(outcome, "found");
  contract = empty.store.getContract("c1");
  assert.equal(contract.assignedSiteID, 9100007);
});

test("Mine again while searching keeps the search, its assignment and its route", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  plainMine(h, "c1", 10_000);
  assert.equal(surveyAndStep(h, "c1", 10_000), "next");
  h.arrive("c1", 100_000);
  assert.equal(surveyAndStep(h, "c1", 100_000), "next");
  const before = h.store.getContract("c1");
  assert.deepEqual(before.gasSearch.visited, [1, 2], "two systems searched, away from home");
  assert.equal(before.navigation.phase, "in_transit");
  const again = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSystemID: 5, assignedTargetID: 77 }, 500_000);
  assert.equal(again.success, true, again.errorMsg);
  assert.equal(again.unchanged, true);
  assert.deepEqual(h.store.getContract("c1"), before, "nothing written: search, assignment and navigation as they were");
});

test("the search reads as searching only for an active, siteless mine order", () => {
  const search = { originSystemID: 1, maxJumps: 5, visited: [1], total: 9, targetSystemID: 2, targetName: "Sys2",
    surveyUntilMs: 50_000, leftSiteID: 0, startedAtMs: 1 };
  const base = crewContract("c1", "gas_venture_crew", { order: "support_mining", gasSearch: search,
    navigation: { phase: "arrived", currentSystemID: 2, destinationSystemID: 2, routeSystemIDs: [2], legIndex: 0 } });
  assert.ok(describeGasSearchState(base, 20_000));
  for (const change of [{ state: "paused" }, { state: "expired" }, { state: "dismissed" }, { order: "standby" },
    { assignedSiteID: 9100002 }]) {
    assert.equal(describeGasSearchState({ ...base, ...change }, 20_000), null, JSON.stringify(change));
  }
});

test("arrived at the system it searches, the status says scanning there, with seconds by the server's clock", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  plainMine(h, "c1", 10_000);
  // Arrived, the survey not yet started (between arrival and the next pass).
  const contract = h.store.getContract("c1");
  const arrived = { ...contract, gasSearch: { ...contract.gasSearch, surveyUntilMs: 0 } };
  const view = describeGasSearchState(arrived, 11_000);
  assert.equal(view.atTarget, true);
  assert.equal(view.scanning, false);
  assert.equal(formatGasSearchStatus(view, 11_000), "searching: scanning Sys1 · 0 of 9 searched");
  const scanning = describeGasSearchState(contract, 20_000);
  assert.equal(scanning.scanSecondsLeft, 30);
  // The survey over, before the next step: still at the system, not "flying to" it.
  const over = describeGasSearchState(contract, 60_000);
  assert.equal(over.atTarget, true);
  assert.equal(formatGasSearchStatus(over, 60_000), "searching: scanning Sys1 · 0 of 9 searched");
});

test("a search that finds nothing stands by without the home security check, and a refused standby ends it", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  plainMine(h, "c1", 10_000);
  const described = [];
  const { createContractService } = require("../src/services/industrialHirelings/industrialHirelingContracts");
  const spied = createContractService({ config: h.config, stateStore: h.store, navigationTopology: h.topology,
    siteCatalog: { ...h.siteCatalog, describeSystem: (id) => { described.push(Number(id)); return h.siteCatalog.describeSystem(id); } } });
  const standby = spied.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "standby",
    assignedSystemID: 1, siteNote: "n", gasSearchStandby: true }, 20_000);
  assert.equal(standby.success, true);
  assert.deepEqual(described, [], "home's security is not asked");

  // A standby that is refused anyway still ends the search, so no pass retries it.
  const refusing = createHarness({ contracts: [crewContract("c2", "gas_venture_crew")] });
  plainMine(refusing, "c2", 10_000);
  const { createGasSearch } = require("../src/services/industrialHirelings/industrialHirelingGasSearch");
  const contracts = { ...refusing.contracts,
    issueOrder: (input, nowMs) => (input.order === "standby" ? { success: false, errorMsg: "REFUSED" } : refusing.contracts.issueOrder(input, nowMs)) };
  const search = createGasSearch({ contracts, siteCatalog: refusing.siteCatalog, topology: refusing.topology,
    securityAllowed: (_crewTypeID, systemID) => systemID === 1, systemName: (id) => `Sys${id}` });
  const contract = refusing.store.getContract("c2");
  const done = contract.gasSearch.surveyUntilMs;
  search.step(contract, done);
  const ended = refusing.store.getContract("c2");
  assert.equal(ended.gasSearch, undefined);
  assert.equal(ended.siteNote, "no gas sites within 5 jumps of Sys1; searched 1 system");
  assert.equal(search.step(ended, done + 10_000), null, "nothing left to step: no loop");
});

test("choosing between systems of a ring walks only as far as those systems", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  let calls = 0;
  const topology = { ...h.topology, getNeighborSystemIDs: (id) => { calls += 1; return h.topology.getNeighborSystemIDs(id); } };
  const { createGasSearch } = require("../src/services/industrialHirelings/industrialHirelingGasSearch");
  const search = createGasSearch({ contracts: h.contracts, siteCatalog: h.siteCatalog, topology,
    securityAllowed: () => true, systemName: (id) => `Sys${id}` });
  const area = search.areaOf(1, "gas_venture_crew");
  calls = 0;
  assert.equal(search.chooseNext(area, [1], 1).systemID, 2);
  assert.equal(calls, 1, "ring 1 is one jump from home: one system's gates read");
  calls = 0;
  assert.equal(search.chooseNext(area, [1, 2, 3], 3).systemID, 5);
  assert.ok(calls <= 4, `stopped once 4 and 5 were found (${calls} reads)`);
});

test("a survey wakes its system first: a site seeded only on entry is found, in the system surveyed", () => {
  // LU seeds a system's gas sites once something enters it. Here system 2's
  // site exists only after the search wakes system 2.
  const rows = [];
  const woken = [];
  const h = createHarness({
    contracts: [crewContract("c1", "gas_venture_crew")],
    gasSites: rows,
    searchOptions: {
      wakeSystem(systemID) {
        woken.push(systemID);
        if (systemID === 2 && !rows.some((row) => row.systemID === 2)) rows.push(gasSite(9100002, 2));
      },
    },
  });
  plainMine(h, "c1", 10_000);
  const { order, outcome } = walk(h, "c1", 10_000);
  assert.deepEqual(order, [1, 2]);
  assert.equal(outcome, "found");
  assert.deepEqual(woken, [1, 2], "each system woken once, when its survey ends");
  assert.equal(h.store.getContract("c1").assignedSiteID, 9100002);
});

test("a system that cannot be woken is still read: the search carries on", () => {
  const h = createHarness({
    contracts: [crewContract("c1", "gas_venture_crew")],
    gasSites: [gasSite(9100001, 1)],
    searchOptions: { wakeSystem() { throw new Error("no runtime"); } },
  });
  plainMine(h, "c1", 10_000);
  assert.equal(surveyAndStep(h, "c1", 10_000), "found");
  assert.ok(h.logs.some((line) => line.includes("could not wake system=1")));
});
