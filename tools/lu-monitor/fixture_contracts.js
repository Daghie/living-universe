"use strict";

/**
 * Fixture generator for LU-Monitor (Tier 0, docs/LU-MONITOR.md).
 *
 * Writes a realistic `industrialHirelingContracts` table object to the JSON
 * file named on the command line. Every record is produced by Living
 * Universe's own contract service -- hire(), issueOrder(), pause(),
 * recordHullLoss() -- and its cargo custody service (a lone hauler's delivery is
 * settled there: deliverManifest()) against an in-memory repo, so the
 * panel is written against the real record shape rather than a guess at it.
 *
 * No database is opened and no native module is loaded, so this runs under any
 * Node version regardless of what better-sqlite3 was built against.
 *
 *   node fixture_contracts.js table.json
 *
 * The output goes to a file rather than stdout because requiring the contract
 * service transitively loads SpaceWorld, which logs its startup banner to
 * stdout and would corrupt a piped JSON stream.
 */

const fs = require("fs");
const path = require("path");

const HIRELINGS = path.join(__dirname, "..", "..", "server", "src", "services", "industrialHirelings");

const { createStateStore } = require(path.join(HIRELINGS, "industrialHirelingState"));
const { createContractService } = require(path.join(HIRELINGS, "industrialHirelingContracts"));
const { createCargoCustodyService } = require(path.join(HIRELINGS, "industrialHirelingCargoCustody"));

const TABLE = "industrialHirelingContracts";
const HOUR_MS = 60 * 60 * 1000;
const HAUL_MANIFEST_ID = "fixture-haul-1";

// Every gate the contract service consults, held open. These mirror the keys
// read in getFeatureState()/getMiningCrewFeatureState(); this is not a server
// config file and never reads one.
const CONFIG = {
  livingUniverseEnabled: true,
  industrialHirelingsEnabled: true,
  industrialMiningCrewsEnabled: true,
  industrialHirelingsMiningEnabled: true,
  industrialHirelingsHaulingEnabled: true,
  industrialMiningCrewsLegacyHiringEnabled: true,
  industrialHirelingsDefaultContractHours: 24,
  industrialHirelingsNavigationLegSeconds: 30,
  industrialHirelingsMaxActivePerCharacter: 99,
  industrialHirelingsRemoteSitesEnabled: true,
};

/**
 * In-memory stand-in for gameStore's ownership-aware repository. Same surface
 * the real tableRepository exposes to industrialHirelingState: read/write/
 * remove over slash-delimited paths, plus the table helpers.
 */
function createMemoryRepo() {
  const tables = Object.create(null);

  function segments(pathArg) {
    return String(pathArg || "").split("/").filter((segment) => segment !== "");
  }

  function root(table) {
    if (!tables[table]) tables[table] = {};
    return tables[table];
  }

  return {
    domain: "memory",
    dump(table) {
      return JSON.parse(JSON.stringify(root(table)));
    },
    tableExists: (table) => Boolean(tables[table]),
    ensureTable: (table) => ({ success: true, data: root(table) }),
    read(table, pathArg) {
      let node = root(table);
      for (const segment of segments(pathArg)) {
        if (node == null || typeof node !== "object") {
          return { success: false, errorMsg: "NOT_FOUND" };
        }
        node = node[segment];
      }
      return node === undefined
        ? { success: false, errorMsg: "NOT_FOUND" }
        : { success: true, data: node };
    },
    write(table, pathArg, value) {
      const parts = segments(pathArg);
      if (parts.length === 0) {
        tables[table] = value;
        return { success: true, data: value };
      }
      let node = root(table);
      for (const segment of parts.slice(0, -1)) {
        if (node[segment] == null || typeof node[segment] !== "object") {
          node[segment] = {};
        }
        node = node[segment];
      }
      node[parts[parts.length - 1]] = value;
      return { success: true, data: value };
    },
    remove(table, pathArg) {
      const parts = segments(pathArg);
      if (parts.length === 0) {
        delete tables[table];
        return { success: true };
      }
      let node = root(table);
      for (const segment of parts.slice(0, -1)) {
        if (node[segment] == null || typeof node[segment] !== "object") {
          return { success: true };
        }
        node = node[segment];
      }
      delete node[parts[parts.length - 1]];
      return { success: true };
    },
  };
}

function must(label, result) {
  if (!result || result.success !== true) {
    const reason = result && result.errorMsg ? result.errorMsg : "unknown error";
    throw new Error(label + " failed: " + reason);
  }
  return result.data;
}

// Attempt a service call, but do not abort the fixture if this particular
// transition is unreachable offline. Reported on stderr so a silently thinner
// fixture is never mistaken for a complete one.
function tryStep(label, run) {
  try {
    const result = run();
    if (!result || result.success !== true) {
      const reason = result && result.errorMsg ? result.errorMsg : "unknown error";
      process.stderr.write("  - skipped " + label + ": " + reason + "\n");
      return null;
    }
    return result.data;
  } catch (error) {
    process.stderr.write("  - skipped " + label + ": " + error.message + "\n");
    return null;
  }
}

function main() {
  const outputPath = process.argv[2];
  if (!outputPath) {
    process.stderr.write("usage: node fixture_contracts.js <output.json>\n");
    process.exit(2);
  }

  const repo = createMemoryRepo();
  const stateStore = createStateStore({ repo });
  const service = createContractService({ config: CONFIG, stateStore });
  // A lone hauler's trips are settled by the cargo custody service, not the contract service (the contract
  // service's own recordOreDeliveries leaves a lone hauler alone): the delivery below goes through it.
  const cargoCustody = createCargoCustodyService({ config: CONFIG, stateStore });

  const nowMs = Date.now();
  const OWNER = 90000001;
  const SECOND_OWNER = 90000002;
  const JITA_IV_MOON_4 = 60003760;
  const AMARR_VIII_ORIS = 60008494;
  const JITA = 30000142;
  const PERIMETER = 30000144;

  const scenarios = [
    {
      // A tier-2 crew actually working a belt.
      label: "barge crew, mining",
      hire: {
        crewTypeID: "barge_crew",
        homeStationID: JITA_IV_MOON_4,
        ownerCharacterID: OWNER,
        ownerCorporationID: 98000001,
      },
      after: (contract) => {
        tryStep("issueOrder support_mining", () => service.issueOrder({
          contractID: contract.contractID,
          ownerCharacterID: OWNER,
          order: "support_mining",
          assignedSystemID: JITA,
        }, nowMs));
      },
    },
    {
      // Top tier on standby, contract nearly out of time: ~11 minutes left of 24h.
      label: "rorqual division, standby, expiring",
      hire: {
        crewTypeID: "rorqual_industrial_division",
        homeStationID: AMARR_VIII_ORIS,
        ownerCharacterID: OWNER,
        ownerCorporationID: 98000001,
      },
      hireAtMs: nowMs - (23 * HOUR_MS) - (49 * 60 * 1000),
    },
    {
      // Entry tier that has taken a hull loss and been paused.
      label: "venture crew, paused after a loss",
      hire: {
        crewTypeID: "venture_crew",
        homeStationID: JITA_IV_MOON_4,
        ownerCharacterID: OWNER,
      },
      after: (contract) => {
        const casualty = (contract.members || []).find((member) => !member.isCrewChief);
        if (casualty) {
          tryStep("recordHullLoss", () => service.recordHullLoss({
            contractID: contract.contractID,
            ownerCharacterID: OWNER,
            slotID: casualty.slotID,
          }, nowMs));
        }
        tryStep("pause", () => service.pause({
          contractID: contract.contractID,
          ownerCharacterID: OWNER,
        }, nowMs));
      },
    },
    {
      // A second owner, so owner grouping in the panel is exercised.
      label: "exhumer security crew, second owner, returning home",
      hire: {
        crewTypeID: "exhumer_security_crew",
        homeStationID: AMARR_VIII_ORIS,
        ownerCharacterID: SECOND_OWNER,
        ownerCorporationID: 98000002,
      },
      after: (contract) => {
        tryStep("issueOrder return_home", () => service.issueOrder({
          contractID: contract.contractID,
          ownerCharacterID: SECOND_OWNER,
          order: "return_home",
        }, nowMs));
      },
    },
    {
      // Legacy schemaVersion 1 record: no members[], no payroll, no cargoState.
      // The panel must not assume the crew shape.
      label: "legacy individual hauler",
      hire: {
        role: "hauler",
        homeStationID: JITA_IV_MOON_4,
        ownerCharacterID: OWNER,
      },
      after: (contract) => {
        // One finished trip: a delivered manifest, settled by the custody service the way the scheduler does
        // (contract statistics, last delivery, archive). No items move: the manifest lists none.
        tryStep("saveManifest", () => stateStore.saveManifest({
          manifestID: HAUL_MANIFEST_ID,
          contractID: contract.contractID,
          ownerCharacterID: OWNER,
          schemaVersion: 2,
          status: "delivered",
          deliveredAtMs: nowMs,
          destinationStationID: JITA_IV_MOON_4,
          totalVolumeM3: 8200,
          itemIDs: [],
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          revision: 1,
        }));
        tryStep("deliverManifest", () => cargoCustody.deliverManifest(HAUL_MANIFEST_ID, nowMs));
        tryStep("issueOrder haul_operation", () => service.issueOrder({
          contractID: contract.contractID,
          ownerCharacterID: OWNER,
          order: "haul_operation",
          assignedSystemID: PERIMETER,
        }, nowMs));
      },
    },
  ];

  for (const scenario of scenarios) {
    process.stderr.write("* " + scenario.label + "\n");
    const contract = must(
      "hire (" + scenario.label + ")",
      service.hire(scenario.hire, scenario.hireAtMs || nowMs),
    );
    if (scenario.after) scenario.after(contract);
  }

  fs.writeFileSync(outputPath, JSON.stringify(repo.dump(TABLE), null, 2), "utf8");
  process.stderr.write("wrote " + outputPath + "\n");
}

main();
