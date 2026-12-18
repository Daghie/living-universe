// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { inventorySnapshotNode } = require("./inventorySchema");
const { object, vector } = require("./inventorySpaceSchema");

const nextOperation = ["nextOperationID", "next_operation_id", "int"];

function structureDeliverySchema() {
  return nestedRecordSchema("structureDeliveryRuntime", [{
    when: "NEW.key = '_meta'",
    node: { table: "structure_delivery_metadata", fields: [nextOperation] },
  }, {
    when: "NEW.key <> '_meta'",
    node: {
      table: "structure_deliveries",
      constraints: [
        "operation_key INTEGER GENERATED ALWAYS AS (CAST(legacy_key AS INTEGER)) STORED UNIQUE",
        "CHECK (operation_key BETWEEN 1 AND 9007199254740991 AND legacy_key = CAST(operation_key AS TEXT))",
      ],
      fields: [
        ["schemaVersion", "format_version", "int"], ["operationID", "operation_id", "int"], ["operationKey", "idempotency_key", "text"],
        ["kind", "delivery_kind", "text"], ["status", "status", "text"], ["actorCharacterID", "actor_character_id", "int"],
        ["structureID", "structure_id", "int"], ["notificationStatus", "notification_status", "text"],
        ["createdAt", "created_at_iso", "text"], ["updatedAt", "updated_at_iso", "text"],
      ],
      children: [
        object("notificationContext", "structure_delivery_notifications", [
          ["recipientCharacterID", "recipient_character_id", "int"], ["senderCharacterID", "sender_character_id", "int"],
        ], [object("baseData", "structure_delivery_notification_structures", [
          ["structureID", "structure_id", "int"], ["solarsystemID", "solar_system_id", "int"], ["structureTypeID", "structure_type_id", "int"],
        ], [{
          // The wire link is one tuple, so the outer collection contains only
          // this structure's ordered string and ID components.
          property: "structureShowInfoData", kind: "array",
          node: { table: "structure_delivery_show_info", scalar: true, fields: [["value", "component", "intOrText"]] },
        }])]),
        {
          property: "legs", kind: "array",
          node: {
            table: "structure_delivery_legs",
            fields: [
              ["reason", "custody_reason", "text"], ["fuelQuantity", "fuel_quantity", "int"],
              ["idempotencyKey", "custody_idempotency_key", "text"], ["fuelIdempotencyKey", "fuel_idempotency_key", "text"],
              ["status", "custody_status", "text"], ["fuelStatus", "fuel_status", "text"], ["errorMsg", "last_error", "text"],
            ],
            children: [
              { property: "sourceItem", kind: "object", node: inventorySnapshotNode("structure_delivery_source_items") },
              object("destination", "structure_delivery_destinations", [
                ["ownerID", "owner_id", "int"], ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"],
              ]),
              object("deliveredItem", "structure_delivery_item_summaries", [["typeID", "type_id", "int"], ["quantity", "quantity", "int"]]),
            ],
          },
        },
      ],
    },
  }]);
}

function jumpBridgeSettlementSchema() {
  return nestedRecordSchema("jumpBridgeSettlements", [{
    when: "NEW.key = '_meta'",
    node: { table: "jump_bridge_settlement_metadata", fields: [["version", "format_version", "int"], nextOperation] },
  }, ...numericGroupRoots("byCharacter", "character_key", {
    table: "jump_bridge_settlements",
    fields: [
      ["operationID", "operation_id", "text"], ["operationSequence", "operation_sequence", "int"],
      ["characterID", "character_id", "int"], ["shipID", "ship_id", "int"],
      ["sourceStructureID", "source_structure_id", "int"], ["destinationStructureID", "destination_structure_id", "int"],
      ["sourceSolarSystemID", "source_solar_system_id", "int"], ["destinationSolarSystemID", "destination_solar_system_id", "int"],
      ["liquidOzoneRequired", "liquid_ozone_required", "int"], ["capacitorCostGJ", "capacitor_cost_gj", "real"],
      ["capacitorSpent", "capacitor_spent", "bool"], ["capacitorRefunded", "capacitor_refunded", "bool"],
      ["activationFee", "activation_fee_cents", "cents"], ["ownerCorpID", "owner_corporation_id", "int"],
      ["starbaseCyno", "starbase_cyno", "bool"], ["legacyFuel", "legacy_fuel", "bool"],
      ["legacyFuelStaged", "legacy_fuel_staged", "bool"], ["legacyFuelReturned", "legacy_fuel_returned", "bool"],
      ["legacyFuelCommitted", "legacy_fuel_committed", "bool"],
      ["debitCommandID", "debit_command_id", "text"], ["creditCommandID", "credit_command_id", "text"],
      ["creditReversalCommandID", "credit_reversal_command_id", "text"], ["debitRefundCommandID", "debit_refund_command_id", "text"],
      ["debitApplied", "debited", "bool"], ["creditApplied", "credited", "bool"], ["creditReversed", "credit_reversed", "bool"],
      ["debitRefunded", "debit_refunded", "bool"], ["transitioned", "transitioned", "bool"], ["jumpTimersApplied", "jump_timers_applied", "bool"],
      ["compensating", "compensating", "bool"], ["compensationReason", "compensation_reason", "text"], ["createdAt", "created_at_iso", "text"],
    ],
    constraints: ["UNIQUE (operation_id)"],
    children: [
      object("arrivalSpawnState", "jump_bridge_arrival_state", [
        ["anchorType", "anchor_type", "text"], ["anchorID", "anchor_id", "int"], ["anchorName", "anchor_name", "text"],
      ], [vector("direction", "jump_bridge_arrival_directions"), vector("position", "jump_bridge_arrival_positions")]),
      object("starbaseJumpTimers", "jump_bridge_starbase_jump_timers", [
        ["distanceLy", "distance_ly", "real"], ["nowMs", "now_unix_ms", "int"], ["jumpFatigueMultiplier", "jump_fatigue_multiplier", "real"],
      ]),
      { property: "fuelLegs", kind: "array", node: {
        table: "jump_bridge_fuel_legs",
        fields: [
          ["legID", "leg_key", "text"], ["itemID", "item_id", "int"], ["ownerID", "owner_id", "int"], ["quantity", "quantity", "int"],
          ["sourceFlagID", "source_flag_id", "int"], ["escrowLocationID", "escrow_location_id", "int"], ["escrowItemID", "escrow_item_id", "int"],
          ["stageKey", "stage_key", "text"], ["returnKey", "return_key", "text"], ["commitKey", "commit_key", "text"],
          ["staged", "staged", "bool"], ["returned", "returned", "bool"], ["committed", "committed", "bool"],
        ],
      } },
    ],
  })]);
}

function reprocessingFacilitySchema() {
  return nestedRecordSchema("reprocessingFacilityState", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "reprocessing_facility_metadata",
      fields: [["version", "format_version", "int"], ["generatedAt", "generated_at_iso", "text"], ["lastUpdatedAt", "updated_at_iso", "text"]],
    },
  }, ...numericGroupRoots("facilities", "facility_key", {
    table: "reprocessing_facilities",
    fields: [["facilityID", "facility_id", "int"], ["updatedAt", "updated_at_iso", "text"]],
    children: [{ property: "rigTypeIDs", kind: "array",
      node: { table: "reprocessing_facility_rigs", scalar: true, fields: [["value", "rig_type_id", "int"]] } }],
  })]);
}

function structurePaintworkSchema() {
  const priceFields = [
    ["durationSeconds", "duration_seconds", "int"], ["priceAmount", "price_lp", "int"],
    ["associatedCorporationID", "issuer_corporation_id", "int"],
  ];
  const slots = ["first", "second", "third", "fourth", "primary", "secondary", "detailing"];
  return nestedRecordSchema("structurePaintwork", [{
    when: "NEW.key = 'meta'",
    node: {
      table: "structure_paint_metadata",
      fields: [["version", "format_version", "int"], ["description", "description", "text"], ["updatedAt", "updated_at_iso", "text"]],
    },
  }, ...numericGroupRoots("catalogueByTypeID", "type_key", {
    table: "structure_paint_catalogue",
    fields: [],
    children: [{ property: "offers", kind: "array", node: { table: "structure_paint_offers", fields: priceFields } }],
  }, "offers"), ...groupedRecordRoots("licensesByID", {
    table: "structure_paint_licenses",
    fields: [
      ["licenseID", "license_id", "text"], ["corporationID", "corporation_id", "int"],
      ["activatorCharacterID", "activator_character_id", "int"], ["issuedAtMs", "issued_unix_ms", "int"],
      ["structureID", "structure_id", "int"], ["structureTypeID", "structure_type_id", "int"],
      ["solarSystemID", "solar_system_id", "int"], ...priceFields,
    ],
    children: [object("paintwork", "structure_paintwork_selections", [], slots.map(slot =>
      object(slot, `structure_paintwork_${slot}`, [["paint", "paint_id", "int"], ["empty", "empty", "bool"]])
    ))],
  }), ...numericGroupRoots("structureAssignments", "structure_key", {
    table: "structure_paint_assignments", fields: [["licenseID", "license_id", "text"]],
  }, "licenseID")]);
}

module.exports = {
  structureOperationSchemas: {
    structureDeliveryRuntime: structureDeliverySchema,
    jumpBridgeSettlements: jumpBridgeSettlementSchema,
    reprocessingFacilityState: reprocessingFacilitySchema,
    structurePaintwork: structurePaintworkSchema,
  },
};
