// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

const shipField = ["shipID", "ship_id", "entityID"];
const systemField = ["systemID", "solar_system_id", "int"];
const characterField = ["characterID", "character_id", "int"];
const linkIdentity = [
  ["ownerInstanceID", "owner_instance_id", "text"], ["attachmentID", "attachment_id", "text"],
  shipField, ["clientID", "client_id", "int"],
];

function mainBankLink(property, table) {
  return object(property, table, [
    ["linkID", "link_id", "text"], characterField, ...linkIdentity,
    ["startedAt", "started_filetime", "filetimeWithLegacy"], ["completesAt", "completes_filetime", "filetimeWithLegacy"],
  ]);
}

function theftHistory(property, table) {
  return { property, kind: "array", node: { table, fields: [
    characterField, ["amount", "amount_cents", "cents"], ["linkID", "link_id", "text"],
    ["lastTheft", "last_theft_filetime", "filetimeWithLegacy"],
  ] } };
}

function essBanks() {
  return numericGroupRoots("systems", "system_key", {
    table: "ess_banks",
    fields: [
      ["solarSystemID", "solar_system_id", "int"], ["essID", "ess_item_id", "entityID"],
      ["essItemID", "legacy_ess_item_id", "entityID"], ["beaconID", "beacon_id", "entityID"],
      ["typeID", "type_id", "int"], ["currentOutput", "current_output", "real"],
      ["mainValue", "main_balance_cents", "cents"], ["reserveValue", "reserve_balance_cents", "cents"],
      ["autopayAtMs", "autopay_at_ms", "int"], ["reserveWindowID", "reserve_window_id", "text"],
      ["reserveUnlockerCharacterID", "reserve_unlocker_id", "int"], ["nextPulseAtMs", "next_pulse_at_ms", "int"],
      ["reserveBankPulsesTotal", "reserve_pulses_total", "int"], ["reserveBankPulsesRemaining", "reserve_pulses_remaining", "int"],
      ["reserveBankLastPulseInitiated", "reserve_last_pulse_filetime", "filetimeWithLegacy"],
    ],
    children: [
      mainBankLink("mainBankLink", "ess_main_bank_links"),
      scalarCollection("contributors", "ess_bank_contributors", "contribution_cents", "map"),
      scalarCollection("reserveLinkedCharacterIDs", "ess_reserve_linked_characters", "character_id"),
      { property: "reserveLinks", kind: "map", node: { table: "ess_reserve_bank_links", fields: linkIdentity } },
      theftHistory("theftHistoryMain", "ess_main_theft_history"),
      theftHistory("theftHistoryReserve", "ess_reserve_theft_history"),
      object("dbs", "dynamic_bounty_systems", [
        ["active", "active", "bool"], ["activatedAtMs", "activated_at_ms", "int"], ["activationKillID", "activation_kill_id", "int"],
        ["periodIndex", "period_index", "int"], ["nextAtMs", "next_boundary_ms", "int"],
      ], [{ property: "periods", kind: "map", node: { table: "dynamic_bounty_periods", fields: [
        ["paidCents", "paid_cents", "int"], ["lossCents", "loss_cents", "int"],
      ] } }]),
    ],
  });
}

function essFunding() {
  const [collection, records] = groupedRecordRoots("funding", {
    table: "ess_funding",
    fields: [
      ["fingerprint", "fingerprint", "text"], ["grossCents", "gross_cents", "int"],
      ["legacyFingerprint", "legacy_fingerprint", "text"],
    ],
  });
  return [collection, {
    ...records,
    fromLegacy: doc => `CASE WHEN json_type(${doc}) = 'text'
      THEN json_object('legacyFingerprint', json(${doc})) ELSE ${doc} END`,
    toLegacy: doc => `COALESCE(${doc} -> '$.legacyFingerprint', ${doc})`,
  }];
}

function essSettlements() {
  return groupedRecordRoots("settlements", {
    table: "ess_settlements",
    fields: [
      ["id", "operation_id", "text"], systemField, ["kind", "operation_kind", "text"], ["state", "state", "text"],
      ["amount", "amount_cents", "int"], ["createdAtMs", "created_at_ms", "int"],
    ],
    constraints: ["UNIQUE (operation_id)"],
    children: [
      mainBankLink("link", "ess_settlement_links"),
      { property: "payments", kind: "array", node: {
        table: "ess_settlement_payments",
        fields: [characterField, shipField, ["cents", "wallet_cents", "int"], ["amount", "bond_value_cents", "int"]],
        children: [{ property: "grants", kind: "array", node: { table: "ess_settlement_bonds", fields: [
          ["typeID", "type_id", "int"], ["quantity", "quantity", "int"],
        ] } }],
      } },
    ],
  });
}

function dynamicResourceSchema() {
  return nestedRecordSchema("dynamicResourceRuntime", [{
    when: "NEW.key = 'version'", valueProperty: "version",
    node: { table: "dynamic_resource_metadata", fields: [["version", "format_version", "int"]] },
  }, ...essBanks(), ...essFunding(), ...essSettlements(),
  ...groupedRecordRoots("unlocks", {
    table: "ess_reserve_unlocks",
    fields: [
      ["id", "operation_id", "text"], ["state", "state", "text"], characterField, systemField, shipField,
      ["itemID", "key_item_id", "entityID"], ["keyTypeID", "key_type_id", "int"], ["pulses", "pulses", "int"],
      ["startedAtMs", "started_at_ms", "int"], ["errorMsg", "error", "text"],
    ],
  }),
  ...numericGroupRoots("losses", "kill_id", {
    table: "dynamic_bounty_loss_receipts", fields: [systemField, ["cents", "loss_cents", "int"]],
  })]);
}

module.exports = { dynamicResourceSchema };
