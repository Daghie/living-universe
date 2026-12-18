"use strict";

// #577: gas crews (Gas Venture and Gas Barge Crews, their mine orders and their gas
// search) have their own switch, industrialHirelingGasSitesEnabled, under remote sites,
// shipped OFF. Off: no gas crew for hire (chat or LU Command), no gas mine order, no
// search pass (so no survey seeds a system's sites); standby, home and custody still work.

require("./helpers/testEnv")();
require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const hirelingDir = path.join(ROOT, "server/src/services/industrialHirelings");
const gates = require(path.join(ROOT, "server/src/config/subsystemGates"));
const { createIndustrialHirelingRuntime } = require(path.join(hirelingDir, "industrialHirelingRuntime"));
const { buildHelpText, executeIndustrialHirelingCommand } = require(path.join(hirelingDir, "industrialHirelingCommand"));
const { OWNER, createHarness, crewContract } = require("./helpers/gasCrewHarness");

const KEY = "industrialHirelingGasSitesEnabled";

function runtimeFor(h) {
  return createIndustrialHirelingRuntime({
    config: h.config,
    contractService: h.contracts,
    siteCatalog: h.siteCatalog,
    navigationTopology: h.topology,
    miningOperations: {},
    spaceRuntime: { scenes: new Map() },
    cargoCustody: {},
    physicalBudget: { getReservation: () => null, release: () => true },
    identityService: { markCrewDocked: () => ({ success: true }) },
    syncContractBookmark: () => ({ success: true }),
    wakeSystemSites: () => {},
  });
}

test("the switch is declared, ships off, and hangs under remote sites", () => {
  const schema = require(path.join(ROOT, "server/src/config/schema"));
  const entry = schema.find((row) => row.key === KEY);
  assert.ok(entry, `${KEY} is declared`);
  assert.equal(entry.domain, "xeve");
  assert.equal(entry.defaultValue, false, "ships off");
  assert.equal(gates.keyOf("industrialHirelings.gasSites"), KEY);
  const on = { livingUniverseEnabled: true, industrialHirelingsEnabled: true, industrialHirelingsRemoteSitesEnabled: true };
  assert.equal(gates.isEnabled("industrialHirelings.gasSites", on), false, "absent = off");
  assert.equal(gates.isEnabled("industrialHirelings.gasSites", { ...on, [KEY]: true }), true);
  assert.equal(gates.isEnabled("industrialHirelings.gasSites", { ...on, [KEY]: true, industrialHirelingsRemoteSitesEnabled: false }),
    false, "remote sites off turns gas crews off too");
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, "config/xeve.json"), "utf8"));
  assert.equal(shipped.industrialHirelings[KEY], false, "config/xeve.json ships it off");
});

test("off: a gas crew cannot be hired; an ore crew is not refused for it", () => {
  const h = createHarness({ config: { [KEY]: false } });
  const gas = h.contracts.hire({ crewTypeID: "gas_venture_crew", ownerCharacterID: OWNER }, 1_000);
  assert.equal(gas.success, false);
  assert.equal(gas.errorMsg, "INDUSTRIAL_HIRELING_GAS_SITES_DISABLED");
  const barge = h.contracts.hire({ crewTypeID: "gasbarge", ownerCharacterID: OWNER }, 1_000);
  assert.equal(barge.errorMsg, "INDUSTRIAL_HIRELING_GAS_SITES_DISABLED");
  // No owner named: a hire that passes the switch stops at the next check, before any write.
  const ore = h.contracts.hire({ crewTypeID: "venture_crew" }, 1_000);
  assert.equal(ore.errorMsg, "INDUSTRIAL_HIRELING_INVALID_HIRE_REQUEST", "an ore crew is past the gas switch");
  h.config[KEY] = true;
  const later = h.contracts.hire({ crewTypeID: "gas_venture_crew" }, 1_000);
  assert.equal(later.errorMsg, "INDUSTRIAL_HIRELING_INVALID_HIRE_REQUEST", "read per call: on again, the gas hire is past the switch");
});

test("off: a gas crew takes no mine order (search or named site) and nothing is saved; standby still works", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")], config: { [KEY]: false } });
  const before = h.store.getContract("c1");
  const search = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSystemID: 1 }, 5_000);
  assert.equal(search.errorMsg, "INDUSTRIAL_HIRELING_GAS_SITES_DISABLED");
  const named = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSiteID: 9100001, assignedSystemID: 0 }, 5_000);
  assert.equal(named.errorMsg, "INDUSTRIAL_HIRELING_GAS_SITES_DISABLED");
  assert.deepEqual(h.store.getContract("c1"), before, "nothing written");
  const standby = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "standby" }, 5_000);
  assert.equal(standby.success, true, standby.errorMsg);
  h.config[KEY] = true;
  const on = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSystemID: 1 }, 6_000);
  assert.equal(on.success, true, on.errorMsg);
});

test("off: the search pass does nothing (no survey) and a search waits as it was; on, it steps again", () => {
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew")] });
  const runtime = runtimeFor(h);
  const ordered = h.contracts.issueOrder({ ownerCharacterID: OWNER, contractID: "c1", order: "support_mining",
    assignedSystemID: 1 }, 5_000);
  const session = { characterID: OWNER, _space: { systemID: 1, shipID: 555 } };
  assert.equal(runtime.applyOrder(session, ordered.data, { nowMs: 5_000 }).success, true);
  const searching = h.store.getContract("c1");
  assert.ok(searching.gasSearch);
  h.config[KEY] = false;
  const pass = runtime.reconcileGasSearches({ nowMs: 100_000 });
  assert.deepEqual(pass.data, { skipped: true, reason: "gas_sites_off" });
  assert.deepEqual(h.store.getContract("c1"), searching, "the search is paused, not lost");
  const applied = runtime.applyOrder(session, searching, { nowMs: 100_000 });
  assert.equal(applied.errorMsg, "INDUSTRIAL_HIRELING_GAS_SITES_DISABLED");
  h.config[KEY] = true;
  const resumed = runtime.reconcileGasSearches({ nowMs: 100_000 });
  assert.notEqual(resumed.data && resumed.data.reason, "gas_sites_off");
});

test("chat: /hireling lists gas crews only while on, and a refused gas order is explained in words", () => {
  const base = { livingUniverseEnabled: true, industrialHirelingsEnabled: true, industrialMiningCrewsEnabled: true,
    industrialHirelingsRemoteSitesEnabled: true };
  assert.doesNotMatch(buildHelpText({ ...base, [KEY]: false }), /gas_venture_crew|gas_barge_crew/);
  assert.match(buildHelpText({ ...base, [KEY]: true }), /gas_venture_crew/);
  assert.match(buildHelpText({ ...base, [KEY]: false }), /\bventure_crew/, "ore crews stay listed");
  const h = createHarness({ contracts: [crewContract("c1", "gas_venture_crew", { serial: 1 })], config: { [KEY]: false } });
  const session = { characterID: OWNER, _space: { systemID: 1, shipID: 555 } };
  const reply = executeIndustrialHirelingCommand(session, "order 1 mine", {
    contractService: h.contracts, hirelingRuntime: runtimeFor(h), config: h.config, nowMs: 5_000,
  });
  assert.equal(reply.success, false);
  assert.match(String(reply.message), /Gas crews are switched off/);
});
