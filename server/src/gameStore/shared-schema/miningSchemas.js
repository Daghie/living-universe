// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { digestPlan, groupedRecordRoots, nestedRecordSchema } = require("./nestedRecordSql");
const { object, vector } = require("./inventorySpaceSchema");
const { npcCargoNode } = require("./npcCargoSchemas");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");

// LU seam (port 261126.2, R23 scope ruling): LU writes extra flat keys on mining records (system: moonBelts,
// virtualMiningTransactions; rock: revision, siteInstanceID, resourceSource, resourceGeneration, resourcePolicyRevision).
// Stock refuses unknown keys; the node `extensions` fragment keeps them losslessly and projects them back flat.
const miningExtension = { table: "mining_state_documents", values: "mining_state_values", view: "miningStateDocumentJson" };

const resourceFields = [
  ["version", "format_version", "int"], ["entityID", "entity_id", "int"], ["visualTypeID", "visual_type_id", "int"],
  ["beltID", "belt_id", "int"], ["fieldStyleID", "field_style_id", "text"], ["yieldTypeID", "yield_type_id", "int"],
  ["yieldKind", "yield_kind", "text"], ["unitVolume", "unit_volume", "real"], ["originalQuantity", "original_quantity", "int"],
  ["remainingQuantity", "remaining_quantity", "int"], ["originalRadius", "original_radius", "real"],
  ["updatedAtMs", "updated_unix_ms", "real"], ["lastCargoCommit", "last_cargo_commit", "text"],
];

// LU seam (port 261126.2, nested census): the cargo commit record carries a clone of the rock state (miningCargoCommits.js:117:
// previousState/state) with the LU rock keys (revision, siteInstanceID, resourceSource, resourceGeneration, resourcePolicyRevision).
// Own fragment tables: miningRuntimeState installs miningExtension's.
const miningCargoExtension = { table: "mining_cargo_state_documents", values: "mining_cargo_state_values", view: "miningCargoStateDocumentJson" };

const PAID_MINING_OPERATION_TABLE = "mining_cargo_paid_operations";

function miningCargoCommitSchema() {
  const previous = object("previousState", "mining_cargo_prior_resources", resourceFields);
  const next = object("state", "mining_cargo_next_resources", resourceFields);
  previous.node.extensions = miningCargoExtension; next.node.extensions = miningCargoExtension;
  return typedStateDocumentSchema(miningCargoExtension) + nestedRecordSchema("miningCargoCommits", [{
    // The top-level storage row holds one operation's slots keyed by issued
    // module item ID. Project the entire map under its original key.
    when: "substr(NEW.key, 1, 10) = 'paid-corp:'",
    valueProperty: "slots",
    node: {
      table: PAID_MINING_OPERATION_TABLE,
      fields: [["slots", "slots_json", "json"]],
      constraints: ["CHECK (json_type(slots_json) IS 'object')"],
    },
  }, {
    when: "substr(NEW.key, 1, 10) <> 'paid-corp:'",
    node: {
      table: "mining_cargo_commits",
      fields: [
        ["status", "status", "text"], ["commandID", "command_id", "text"], ["actorID", "actor_id", "int"],
        ["resourceID", "resource_id", "int"], ["systemID", "system_id", "int"], ["cycleMs", "cycle_sim_ms", "real"],
        ["transferred", "transferred_quantity", "int"], ["mined", "mined_quantity", "int"],
        ["wasted", "wasted_quantity", "int"], ["critical", "critical_quantity", "int"],
      ],
      // Keep old field-presence bits stable in existing shared-schema v35 saves.
      trailingFields: [
        ["custodyVersion", "custody_version", "int"],
        ["producerKey", "producer_key", "text"],
        ["custodyOwner", "custody_owner_json", "json"],
        ["nativeOwnerInstanceID", "native_owner_instance_id", "text"],
        ["extractionFingerprint", "extraction_fingerprint", "text"],
        ["custodyAcknowledged", "custody_acknowledged", "bool"],
      ],
      children: [
        previous, next,
        object("player", "mining_cargo_player_grants", [
          ["characterID", "character_id", "int"], ["shipID", "ship_id", "int"], ["flagID", "flag_id", "int"],
          ["typeID", "type_id", "int"], ["quantity", "quantity", "int"], ["receiptKey", "receipt_key", "text"],
        ]),
        object("cargo", "mining_cargo_npc_grants", [
          ["commandID", "command_id", "text"], ["cargoID", "cargo_id", "int"],
          ["expectedRevision", "expected_revision", "int"], ["transient", "transient", "bool"],
        ], [
          { property: "previous", kind: "object", node: npcCargoNode("mining_cargo_prior_npc_manifest") },
          { property: "next", kind: "object", node: npcCargoNode("mining_cargo_next_npc_manifest") },
        ]),
      ],
    },
  }]);
}

function scalarList(property, kind, table, column) {
  return { property, kind, node: { table, scalar: true, fields: [["value", column, "int"]] } };
}

function miningRuntimeRoots() {
  return [...groupedRecordRoots("systems", {
    table: "mining_systems",
    extensions: miningExtension,
    fields: [],
    constraints: [
      "system_id INTEGER GENERATED ALWAYS AS (CAST(substr(legacy_key, 9) AS INTEGER)) STORED UNIQUE",
      "CHECK (system_id > 0 AND legacy_key = 'systems' || char(31) || system_id)",
    ],
    children: [{
      property: "entities", kind: "map",
      node: {
        table: "mining_resources",
        extensions: miningExtension,
        fields: resourceFields,
        constraints: ["CHECK (entity_id IS NULL OR member_key = CAST(entity_id AS TEXT))"],
      },
    }, {
      // LU seam (blocker 12, change-aware receipts): the per-system receipt history (virtualMiningTransactions, capped at 1,024 by
      // virtualMiningTransactions.js) is a MAP CHILD with member digests, so a save writes only the new / changed receipts instead of
      // re-inserting the whole history as one extension fragment (~0.4-0.5 s per MB). MINIMAL typing (R27 D1): a receipt member is its
      // member_key (= transactionID) plus the extension fragment that holds the receipt JSON verbatim (results inside) - no typed column or
      // array child can refuse a row on a type variant, and no reader needs one.
      property: "virtualMiningTransactions", kind: "map",
      node: {
        table: "mining_transactions",
        extensions: miningExtension,
        fields: [],
      },
    }, {
      property: "belts", kind: "map",
      node: {
        table: "mining_belt_generations",
        extensions: miningExtension,
        fields: [
          ["version", "format_version", "int"], ["source", "composition_source", "text"],
          ["sourceSha256", "composition_source_sha256", "text"], ["fieldSeed", "field_seed", "int"],
          ["fieldStyleID", "field_style_id", "text"], ["geometryRngSkip", "geometry_rng_skip", "int"],
        ],
        children: [
          scalarList("typeIDs", "array", "mining_belt_asteroid_types", "type_id"),
          vector("fieldOrigin", "mining_belt_origins"),
          object("fieldProfile", "mining_belt_geometry", [
            ["count", "count", "int"], ["authoredCount", "authored_count", "int"], ["multiBeltOrbit", "multi_belt_orbit", "bool"],
            ["axisSpanMeters", "axis_span_m", "real"], ["ribbonWidthMeters", "ribbon_width_m", "real"],
            ["visualRibbonWidthMeters", "visual_ribbon_width_m", "real"], ["bowMeters", "bow_m", "real"],
            ["verticalSpreadMeters", "vertical_spread_m", "real"], ["alongJitterMeters", "along_jitter_m", "real"],
            ["crossJitterMeters", "cross_jitter_m", "real"], ["laneCount", "lane_count", "int"],
            ["laneSpacingMeters", "lane_spacing_m", "real"], ["laneJitterMeters", "lane_jitter_m", "real"],
            ["sideOffsetMeters", "side_offset_m", "real"], ["seed", "seed", "int"],
          ], [
            vector("axisDirection", "mining_belt_axes"), vector("crossDirection", "mining_belt_cross_directions"),
            vector("upDirection", "mining_belt_up_directions"), vector("start", "mining_belt_curve_starts"),
            vector("control", "mining_belt_curve_controls"), vector("end", "mining_belt_curve_ends"),
          ]),
        ],
      },
    }],
  }), {
    // LU #608 marker row (miningRuntimeState.js BELT_GENERATIONS_KEPT_MARKER = "/beltGenerationsKept").
    when: "NEW.key = 'beltGenerationsKept'",
    node: { table: "mining_belt_generations_kept", fields: [["version", "format_version", "int"], ["sinceMs", "since_unix_ms", "int"]] },
  }, {
    // LU moon belts (_secondary/moonBeltDeposits.js:68,88,137): /moonBeltClock = { revision, onlineMs }. G1-A batch named it.
    when: "NEW.key = 'moonBeltClock'",
    node: { table: "mining_moon_belt_clock", fields: [["revision", "revision", "int"], ["onlineMs", "online_ms", "real"]] },
  }];
}

// LU seam (port 261126.2): the system row is change-aware and its two map children (rocks, belt generations)
// save member by member (nestedRecordSql memberDigests), so one mined rock rewrites that rock's rows only.
// Built once: the schema generator and the digest plan (subtreeDigests.js) must read the same node.
let roots = null;
function systemRoots() {
  if (!roots) {
    roots = miningRuntimeRoots();
    const system = roots[1];
    for (const child of system.node.children) if (child.kind === "map") child.memberDigests = true;
    system.changeAware = true;
    system.node.extensionDigest = true;   // blocker 12: an unchanged receipt/moonBelts fragment is not rewritten by every upsert
  }
  return roots;
}

function miningRuntimeSchema() {
  return typedStateDocumentSchema(miningExtension) + nestedRecordSchema("miningRuntimeState", systemRoots());
}

// What the store hashes for a system row (see subtreeDigests.js).
function miningSystemDigestPlan() {
  return { keyPrefix: "systems\u001f", plan: digestPlan(systemRoots()[1].node) };
}

const extractionFields = [
  ["entryID", "entry_id", "int"], ["eventDate", "event_filetime", "filetimeWithLegacy"],
  ["characterID", "character_id", "int"], ["corporationID", "corporation_id", "int"],
  ["solarSystemID", "solar_system_id", "int"], ["typeID", "type_id", "int"], ["quantity", "quantity", "int"],
  ["quantityWasted", "wasted_quantity", "int"], ["quantityCritical", "critical_quantity", "int"],
  ["shipTypeID", "ship_type_id", "int"], ["moduleTypeID", "module_type_id", "int"], ["yieldKind", "yield_kind", "text"],
  ["observerItemID", "observer_item_id", "int"],
  ["characterVisibleAfter", "visible_to_character_filetime", "filetimeWithLegacy"],
  ["observerVisibleAfter", "visible_to_observer_filetime", "filetimeWithLegacy"],
];

function miningHistory(group, table, fields) {
  return groupedRecordRoots(group, {
    table,
    fields,
    children: [{ property: "entries", kind: "array", node: { table: `${table}_entries`, fields: extractionFields } }],
  });
}

// Ledger format 2 keeps one row per extraction and a small header per observer,
// so a new extraction never rewrites a pilot's whole history. These roots were
// added after schema 35 shipped; upgrades.js adds them to an older save.
const ledgerEventRoots = [
  () => groupedRecordRoots("events", { table: "mining_ledger_events", fields: extractionFields }),
  () => groupedRecordRoots("observerHeaders", {
    table: "mining_observer_headers",
    fields: [
      ["itemID", "observer_item_id", "int"], ["corporationID", "corporation_id", "int"],
      ["solarSystemID", "solar_system_id", "int"], ["itemName", "item_name", "text"],
    ],
  }),
];

function miningLedgerSchema() {
  return nestedRecordSchema("miningLedger", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "mining_ledger_metadata",
      fields: [
        ["version", "format_version", "int"], ["nextEntryID", "next_entry_id", "int"],
        ["lastPrunedAtFiletime", "last_pruned_filetime", "filetimeWithLegacy"],
      ],
    },
  }, ...miningHistory("characters", "mining_character_ledger", [
    ["characterID", "character_id", "int"], ["corporationID", "corporation_id", "int"],
  ]), ...miningHistory("observers", "mining_observer_ledger", [
    ["itemID", "observer_item_id", "int"], ["corporationID", "corporation_id", "int"],
    ["solarSystemID", "solar_system_id", "int"], ["itemName", "item_name", "text"],
  ]), ...ledgerEventRoots.flatMap(roots => roots())]);
}

module.exports = { ledgerEventRoots, miningSystemDigestPlan, PAID_MINING_OPERATION_TABLE, resourceFields, miningSchemas: {
  miningCargoCommits: miningCargoCommitSchema, miningRuntimeState: miningRuntimeSchema, miningLedger: miningLedgerSchema,
} };
