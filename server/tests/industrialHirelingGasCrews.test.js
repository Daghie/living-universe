"use strict";

// Gas Venture and Gas Barge Crews: the packages, their gas fits, which sites
// they may be ordered to, the plain mine order that searches from home, the
// runtime that keeps a searching crew virtual and moves a crew on when its
// gas site runs out, and that ore crews and contracts saved before gas crews
// read and order exactly as they did.

require("./helpers/testEnv")();
const referenceData = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const {
  BELT,
  OWNER,
  cloneValue,
  createHarness,
  crewContract,
  gasSite,
} = require("./helpers/gasCrewHarness");

const hirelingDir = path.join(__dirname, "..", "src", "services", "industrialHirelings");
const catalog = require(path.join(hirelingDir, "industrialMiningCrewCatalog"));
const { createContractService } = require(path.join(hirelingDir, "industrialHirelingContracts"));
const { createIndustrialHirelingRuntime } = require(path.join(hirelingDir, "industrialHirelingRuntime"));
const { formatContract, executeIndustrialHirelingCommand } = require(path.join(hirelingDir, "industrialHirelingCommand"));
const doctrines = require("../src/space/npc/governance/industrialCrewDoctrineCatalog");

test("gas crew packages: Venture and Barge numbers, gas fits, gas only; every ore crew mines ore", () => {
  const venture = catalog.resolveIndustrialMiningCrewPackage("venture_crew");
  const barge = catalog.resolveIndustrialMiningCrewPackage("barge_crew");
  const gasVenture = catalog.resolveIndustrialMiningCrewPackage(catalog.CREW_TYPE_ID.GAS_VENTURE);
  const gasBarge = catalog.resolveIndustrialMiningCrewPackage(catalog.CREW_TYPE_ID.GAS_BARGE);
  assert.equal(gasVenture.name, "Gas Venture Crew");
  assert.equal(gasBarge.name, "Gas Barge Crew");
  for (const [gas, ore] of [[gasVenture, venture], [gasBarge, barge]]) {
    assert.equal(gas.tier, ore.tier);
    assert.deepEqual(gas.pricing, ore.pricing);
    assert.deepEqual(gas.threatDoctrine, ore.threatDoctrine);
    assert.deepEqual(gas.security, ore.security);
    assert.equal(gas.catalogRevision, 2);
    assert.deepEqual(gas.resourceFamilies, ["gas"]);
    assert.ok(Object.isFrozen(gas.resourceFamilies));
    const chief = gas.memberSlots.find((slot) => slot.isCrewChief);
    assert.equal(chief.slotID, "miner-01");
  }
  assert.deepEqual(gasVenture.memberSlots.map((slot) => [slot.role, slot.profileID]), [
    ["miner", "industrial_crew_venture_gas"], ["miner", "industrial_crew_venture_gas"],
    ["miner", "industrial_crew_venture_gas"], ["hauler", "industrial_crew_miasmos"],
  ]);
  assert.deepEqual(gasBarge.memberSlots.map((slot) => [slot.role, slot.profileID]), [
    ["miner", "industrial_crew_retriever_gas"], ["miner", "industrial_crew_retriever_gas"],
    ["miner", "industrial_crew_retriever_gas"], ["mining_support", "industrial_crew_porpoise"],
    ["hauler", "industrial_crew_miasmos"],
  ]);
  for (const entry of catalog.listIndustrialMiningCrewPackages()) {
    const expected = entry.contractKind === catalog.COMBAT_CONTRACT_KIND ? []
      : String(entry.crewTypeID).startsWith("gas_") ? ["gas"] : ["ore"];
    assert.deepEqual(entry.resourceFamilies, expected, entry.crewTypeID);
  }
  assert.equal(catalog.resolveIndustrialMiningCrewPackage("gasventure").crewTypeID, "gas_venture_crew");
  assert.equal(catalog.resolveIndustrialMiningCrewPackage("GasBarge").crewTypeID, "gas_barge_crew");
  assert.equal(catalog.isGasCrew("gas_barge_crew"), true);
  assert.equal(catalog.isGasCrew({ contractKind: "mining_crew", crewTypeID: "venture_crew" }), false);
  assert.equal(catalog.isGasCrew({ role: "miner" }), false, "a legacy single miner");
  assert.deepEqual(catalog.resourceFamiliesOf("no_such_crew"), ["ore"]);
});

test("gas fits, by name: the ore fit with gas modules in the mining slots, no mining laser upgrades", {
  skip: !referenceData.available && "no reference data in this tree",
}, () => {
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const name = (typeID) => registry.resolveItemByTypeID(typeID).name;
  const byID = new Map(doctrines.getIndustrialCrewDoctrines().map((row) => [row.doctrineID, row]));
  const pairs = [
    ["industrial_crew_venture_defensive_v1", "industrial_crew_venture_gas_defensive_v1", "Venture",
      { "Miner II": "Gas Cloud Scoop I" }],
    // A Mining Laser Upgrade does nothing for a gas harvester: the gas Retriever aligns faster instead.
    ["industrial_crew_retriever_defensive_v1", "industrial_crew_retriever_gas_defensive_v1", "Retriever",
      { "Strip Miner I": "Gas Cloud Harvester I", "Mining Laser Upgrade II": "Inertial Stabilizers II" }],
  ];
  for (const [oreID, gasID, hull, swaps] of pairs) {
    const ore = byID.get(oreID);
    const gas = byID.get(gasID);
    assert.ok(gas, gasID);
    assert.equal(name(gas.shipTypeID), hull);
    assert.equal(gas.miningProfile.resourceFamily, "gas");
    const fit = (row) => row.modules.map((entry) => `${name(entry.typeID)}@${JSON.stringify(entry.flagIDs || entry.quantity)}`);
    assert.deepEqual(fit(gas), fit(ore).map((entry) => {
      const [module, slots] = entry.split("@");
      return `${swaps[module] || module}@${slots}`;
    }));
    assert.ok(!fit(gas).some((entry) => /Mining Laser Upgrade|Miner/.test(entry)), `${gasID} carries no mining module`);
    assert.ok(gas.pilotSkills.some((skill) => name(skill.typeID) === "Gas Cloud Harvesting"),
      "the pilot is derived to fly the gas modules");
  }
  const profiles = new Map(doctrines.CANONICAL_PROFILE_ROWS.map((row) => [row.profileID, row]));
  assert.equal(profiles.get("industrial_crew_venture_gas").loadoutID, "industrial_crew_venture_gas_v1");
  assert.equal(profiles.get("industrial_crew_retriever_gas").loadoutID, "industrial_crew_retriever_gas_v1");
  const loadouts = doctrines.getIndustrialCrewGeneratedRows("npcLoadouts").map((row) => row.loadoutID);
  assert.ok(loadouts.includes("industrial_crew_venture_gas_v1"));
  assert.ok(loadouts.includes("industrial_crew_retriever_gas_v1"));
});

test("order rules: a gas crew to a belt, an ore crew to a gas site; both refused and nothing saved", () => {
  const h = createHarness({
    contracts: [crewContract("c1", "gas_venture_crew"), crewContract("c2", "venture_crew")],
    gasSites: [gasSite(9100002, 2)],
  });
  const before = cloneValue([...h.store.raw.values()]);
  const toBelt = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSiteID: BELT, assignedSystemID: 0 }, 5_000);
  assert.equal(toBelt.errorMsg, "INDUSTRIAL_MINING_CREW_GAS_ONLY");
  const toGas = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c2", order: "support_mining",
    assignedSiteID: 9100002, assignedSystemID: 0 }, 5_000);
  assert.equal(toGas.errorMsg, "INDUSTRIAL_MINING_CREW_CANNOT_MINE_GAS");
  assert.deepEqual([...h.store.raw.values()], before, "a refused order is never saved");

  const named = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSiteID: 9100002, assignedSystemID: 0 }, 5_000);
  assert.equal(named.success, true, named.errorMsg);
  assert.equal(named.data.assignedSystemID, 2, "a named gas site takes the crew to its system");
  h.gasSites.rows.push(gasSite(9100003, 2, { defendersPresent: true }));
  const defended = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "standby",
    assignedSiteID: 9100003, assignedSystemID: 0 }, 6_000);
  assert.equal(defended.errorMsg, "INDUSTRIAL_HIRELING_GAS_SITE_NOT_WORKABLE");
});

test("a gas crew's plain mine order is home's: the employer's system is neither assigned nor checked", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  const described = [];
  const spyCatalog = { ...h.siteCatalog, describeSystem: (id) => { described.push(Number(id)); return h.siteCatalog.describeSystem(id); } };
  const contracts = createContractService({ config: h.config, stateStore: h.store, siteCatalog: spyCatalog,
    navigationTopology: h.topology });
  const ordered = contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSystemID: 3, assignedTargetID: 555 }, 5_000);
  assert.equal(ordered.success, true, ordered.errorMsg);
  assert.equal(ordered.data.assignedSystemID, 1);
  assert.equal(ordered.data.assignedTargetID, 0);
  assert.equal(ordered.data.assignedSiteID, 0);
  assert.ok(!described.includes(3), "the employer's system is not asked about");
  // An ore crew's plain order is unchanged: its employer's system, security-checked.
  const ore = createHarness({ contracts: [crewContract("c2", "venture_crew")] });
  const oreOrder = ore.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c2", order: "support_mining",
    assignedSystemID: 1, assignedTargetID: 555 }, 5_000);
  assert.equal(oreOrder.data.assignedSystemID, 1);
  assert.equal(oreOrder.data.assignedTargetID, 555);
  assert.equal("gasSearch" in oreOrder.data, false);
});

function runtimeFor(h, extra = {}) {
  const bookmarks = [];
  const runtime = createIndustrialHirelingRuntime({
    config: h.config,
    contractService: h.contracts,
    siteCatalog: h.siteCatalog,
    navigationTopology: h.topology,
    miningOperations: {},
    spaceRuntime: { scenes: new Map() },
    cargoCustody: {},
    physicalBudget: { getReservation: () => null, release: () => true },
    identityService: { markCrewDocked: () => ({ success: true }) },
    syncContractBookmark: (contract) => { bookmarks.push(contract.assignedSiteID); return { success: true }; },
    wakeSystemSites: () => {},
    ...extra,
  });
  return { runtime, bookmarks };
}

test("runtime: the plain order starts the search, and a searching crew never deploys beside its employer", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  const { runtime } = runtimeFor(h);
  const ordered = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSystemID: 1, assignedTargetID: 555 }, 5_000);
  const session = { characterID: OWNER, _space: { systemID: 1, shipID: 555 } };
  const applied = runtime.applyOrder(session, ordered.data, { nowMs: 5_000 });
  assert.equal(applied.success, true, applied.errorMsg);
  assert.equal(applied.data.deferred, true);
  assert.equal(applied.data.message, "Searching for gas from Sys1, 9 systems within 5 jumps; scanning Sys1 first.");
  const searching = h.store.getContract("c1");
  assert.ok(searching.gasSearch);
  const materialized = runtime.materializeMiningCrew(session, searching, { nowMs: 6_000 });
  assert.equal(materialized.data.reason, "gas_search", "no hull appears on the employer's grid");
  // Applied again (a status call, another reconcile), the search is not restarted.
  const again = runtime.applyOrder(session, searching, { nowMs: 7_000 });
  assert.equal(again.success, true);
  assert.deepEqual(h.store.getContract("c1").gasSearch, searching.gasSearch);
  assert.deepEqual(runtime.describeGasSearch(searching, 10_000), {
    atTarget: true, scanning: true, scanUntilMs: 45_000, scanSecondsLeft: 35, targetSystemID: 1, targetName: "Sys1", searched: 0, total: 9, originSystemID: 1,
  });
});

test("runtime pass: steps searches, finds a site, and moves a crew on whose site ran out", () => {
  const h = createHarness({
    contracts: [
      crewContract("c1", "gas_venture_crew"),
      crewContract("c2", "gas_venture_crew", {
        order: "support_mining", assignedSystemID: 2, assignedSiteID: 9100021, currentSystemID: 2,
        navigation: { phase: "arrived", currentSystemID: 2, destinationSystemID: 2, routeSystemIDs: [2], legIndex: 0 },
      }),
    ],
    gasSites: [gasSite(9100011, 1), gasSite(9100021, 2, { totalRemainingQuantity: 0 }), gasSite(9100022, 2)],
  });
  const { runtime, bookmarks } = runtimeFor(h);
  const ordered = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining" }, 5_000);
  runtime.applyOrder(null, ordered.data, { nowMs: 5_000 });
  const first = runtime.reconcileGasSearches({ nowMs: 10_000 });
  assert.equal(first.success, true);
  assert.equal(first.data.movedCount, 1, "c2 moves on to the other site in its system");
  assert.equal(h.store.getContract("c2").assignedSiteID, 9100022);
  assert.deepEqual(runtime.reconcileGasSearches({ nowMs: 12_000 }).data, { skipped: true, reason: "not_due" });
  const second = runtime.reconcileGasSearches({ nowMs: 60_000 });
  assert.deepEqual(second.data.steps, { found: 1 });
  assert.equal(h.store.getContract("c1").assignedSiteID, 9100011);
  assert.deepEqual(bookmarks.sort(), [9100011, 9100022], "each crew's bookmark follows its new site");
});

test("an ore crew's move-on never takes a gas crew to a belt or an ore anomaly", () => {
  const gasCrew = crewContract("c1", "gas_venture_crew", {
    order: "support_mining", assignedSystemID: 1, assignedSiteID: 9100011, currentSystemID: 1,
    navigation: { phase: "arrived", currentSystemID: 1, destinationSystemID: 1, routeSystemIDs: [1], legIndex: 0 },
  });
  const h = createHarness({ contracts: [gasCrew], gasSites: [] });
  const assigned = [];
  const { runtime } = runtimeFor(h, {
    contractService: {
      ...h.contracts,
      listForAssignedSystem: () => ({ success: true, data: { contracts: [h.store.getContract("c1")] } }),
      assignSite: (input) => { assigned.push(input); return { success: true, data: {} }; },
    },
  });
  runtime.reconcileForObservedScene({ systemID: 1, sessions: new Map([[1, { characterID: OWNER }]]), getEntityByID: () => null }, {});
  runtime.reconcileFinishedOreAnomalies({ nowMs: 1 });
  assert.deepEqual(assigned, []);
});

test("/hireling status: what a search is doing, the note a finished one left; ore crews unchanged", () => {
  const nowMs = 20_000;
  const searching = crewContract("c1", "gas_venture_crew", {
    order: "support_mining", assignedSystemID: 1,
    gasSearch: { originSystemID: 1, maxJumps: 5, visited: [1, 2], total: 9, targetSystemID: 3, targetName: "Sys3",
      surveyUntilMs: 50_000, leftSiteID: 0, startedAtMs: 1 },
    navigation: { phase: "arrived", currentSystemID: 3, destinationSystemID: 3, routeSystemIDs: [3], legIndex: 0 },
  });
  const line = formatContract(searching, nowMs);
  assert.match(line, /searching: scanning Sys3, 30s left · 2 of 9 searched/);
  assert.doesNotMatch(line, /awaiting deployment/);
  const noted = formatContract(crewContract("c2", "gas_barge_crew", { siteNote: "no gas sites within 5 jumps of Sys1; searched 9 systems" }), nowMs);
  assert.match(noted, /note=no gas sites within 5 jumps of Sys1; searched 9 systems/);
  const ore = formatContract(crewContract("c3", "venture_crew"), nowMs);
  assert.doesNotMatch(ore, /searching|note=/);
});

test("the order command explains a refused gas order in words", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew", { serial: 1 })] });
  const session = { characterID: OWNER, _space: { systemID: 1, shipID: 555 } };
  const result = executeIndustrialHirelingCommand(session, `order 1 mine ${BELT}`, {
    contractService: h.contracts, hirelingRuntime: runtimeFor(h).runtime, config: h.config, nowMs: 5_000,
  });
  assert.equal(result.success, false);
  assert.match(result.message, /A gas crew mines gas sites only/);
});

test("a contract saved before gas crews (no families, no search fields) orders as it did", () => {
  const legacy = crewContract("c1", "venture_crew", { order: "support_mining", assignedSystemID: 1, assignedSiteID: BELT });
  delete legacy.gasSearch;
  delete legacy.siteNote;
  const h = createHarness({ contracts: [legacy] });
  const ordered = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining" }, 5_000);
  assert.equal(ordered.success, true, ordered.errorMsg);
  assert.equal(ordered.data.assignedSiteID, BELT, "a plain order keeps its belt, as before");
  assert.deepEqual(Object.keys(ordered.data).sort(), Object.keys(legacy).sort(), "no new fields written");
  const { runtime } = runtimeFor(h);
  assert.equal(runtime.describeGasSearch(ordered.data, 1), null);
});

test("runtime: Mine while searching replies that it is already searching, and changes nothing", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  const { runtime } = runtimeFor(h);
  const first = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining" }, 5_000);
  runtime.applyOrder(null, first.data, { nowMs: 5_000 });
  const searching = h.store.getContract("c1");
  const writes = h.store.getContractWriteCount();
  const again = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining" }, 9_000);
  const applied = runtime.applyOrder(null, again.data, { nowMs: 9_000 });
  assert.equal(applied.success, true);
  assert.equal(applied.data.message, "Already searching for gas (scanning Sys1, 36s left · 0 of 9 searched).");
  assert.deepEqual(h.store.getContract("c1"), searching);
  assert.equal(h.store.getContractWriteCount(), writes, "the order and its runtime write nothing");
});

test("runtime pass: a siteless gas mine order whose search was never saved is started; one with a note waits", () => {
  const stuck = crewContract("c1", "gas_venture_crew", { order: "support_mining", assignedSystemID: 1 });
  const ended = crewContract("c2", "gas_venture_crew", { order: "support_mining", assignedSystemID: 1, siteNote: "no gas sites" });
  const h = createHarness({ contracts: [stuck, ended] });
  const { runtime } = runtimeFor(h);
  const result = runtime.reconcileGasSearches({ nowMs: 10_000 });
  assert.equal(result.success, true);
  assert.equal(result.data.steps.started, 1);
  assert.ok(h.store.getContract("c1").gasSearch, "c1 searches now");
  assert.equal(h.store.getContract("c2").gasSearch, undefined, "c2 is left for its employer's next order");
});
