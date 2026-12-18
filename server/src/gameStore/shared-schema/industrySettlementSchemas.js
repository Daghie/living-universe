// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");
const { inventoryChangeNode, inventorySnapshotNode } = require("./inventorySchema");
const { jobNode } = require("./industryJobSchema");
const { walletAdjustmentResult } = require("./walletSchema");
const { customsResultNode } = require("./planetColonyNodes");

function array(property, table, fields, children = []) {
  return { property, kind: "array", node: { table, fields, children } };
}

function inventoryChanges(property, prefix) {
  return { property, kind: "array", node: inventoryChangeNode(prefix) };
}

const typeField = ["typeID", "type_id", "int"];
const itemField = ["itemID", "item_id", "int"];
const ownerField = ["ownerID", "owner_id", "int"];
const locationField = ["locationID", "location_id", "int"];
const flagField = ["flagID", "flag_id", "int"];
const quantityField = ["quantity", "quantity", "int"];
const legField = ["legID", "leg_id", "int"];
const escrowItemField = ["escrowItemID", "escrow_item_id", "int"];
const activityField = ["activityID", "activity_id", "int"];
const systemField = ["solarSystemID", "solar_system_id", "int"];
const costField = ["totalCost", "total_cost_cents", "cents"];
const jobField = ["jobID", "job_id", "int"];
const characterField = ["characterID", "character_id", "int"];
const taxField = ["tax", "tax_cents", "cents"];
const locationFields = [ownerField, locationField, flagField];
const payerFields = [["payerOwnerID", "payer_owner_id", "int"], ["payerKind", "payer_kind", "text"]];
const operationFields = [
  ["operationID", "operation_id", "text"], ["operationSequence", "operation_sequence", "int"],
  ["requestFingerprint", "request_fingerprint", "text"], characterField,
  ["rejectionError", "rejection_error", "text"], ["createdAt", "created_at_iso", "text"],
];
const debitRefundFields = [
  ["walletDescription", "wallet_description", "text"], ["debitCommandID", "debit_command_id", "text"],
  ["refundCommandID", "refund_command_id", "text"],
];

const stagedSourceFields = [
  itemField, typeField, ownerField, quantityField,
  ["sourceLocationID", "source_location_id", "int"], ["sourceFlagID", "source_flag_id", "int"],
  ["stageKey", "stage_key", "text"], ["returnKey", "return_key", "text"],
  ["staged", "staged", "bool"], ["returned", "returned", "bool"], escrowItemField,
];
const stageCommitFields = [["committed", "committed", "bool"], ["commitKey", "commit_key", "text"]];
const commodityInputFields = [legField, ...stagedSourceFields, ...stageCommitFields, ["commitError", "commit_error", "text"]];
const commodityOutputFields = [
  legField, typeField, quantityField, ownerField, escrowItemField,
  ["destinationLocationID", "destination_location_id", "int"], ["destinationFlagID", "destination_flag_id", "int"],
  ["grantKey", "grant_key", "text"], ["deliverKey", "deliver_key", "text"], ["revokeKey", "revoke_key", "text"],
  ["granted", "granted", "bool"], ["delivered", "delivered", "bool"], ["revoked", "revoked", "bool"],
];

function blueprintDefinition() {
  const definitionFields = [
    ["blueprintTypeID", "blueprint_type_id", "int"], ["blueprintName", "blueprint_name", "text"],
    ["blueprintGroupID", "blueprint_group_id", "int"], ["blueprintGroupName", "blueprint_group_name", "text"],
    ["blueprintCategoryID", "blueprint_category_id", "int"], ["blueprintCategoryName", "blueprint_category_name", "text"],
    ["productTypeID", "product_type_id", "int"], ["productName", "product_name", "text"],
    ["productGroupID", "product_group_id", "int"], ["productGroupName", "product_group_name", "text"],
    ["productCategoryID", "product_category_id", "int"], ["productCategoryName", "product_category_name", "text"],
    ["maxProductionLimit", "max_production_limit", "int"], ["published", "published", "bool"],
  ];
  return object("definition", "industry_quote_blueprint_definitions", definitionFields, [{
    property: "activities", kind: "map",
    node: {
      table: "industry_quote_blueprint_activities",
      fields: [["time", "duration_seconds", "real"]],
      children: [
        array("materials", "industry_quote_blueprint_materials", [typeField, ["quantity", "quantity", "real"]]),
        array("products", "industry_quote_blueprint_products", [typeField, ["quantity", "quantity", "real"], ["probability", "probability", "real"]]),
        array("skills", "industry_quote_blueprint_skills", [typeField, ["level", "skill_level", "int"]]),
      ],
    },
  }]);
}

function facilityModifiers(property, suffix) {
  return { property, kind: "array", node: {
    table: `industry_quote_facility_${suffix}_modifiers`, tuple: true,
    fields: [
      ["factor", "factor", "real"], ["categoryID", "category_id", "int"], ["groupID", "group_id", "int"],
      typeField, ["reference", "reference_kind", "int"],
    ],
  } };
}

function facilitySnapshot() {
  return object("facility", "industry_quote_facilities", [
    ["facilityID", "facility_id", "int"], typeField, ownerField, systemField,
    ["online", "online", "bool"], ["tax", "tax_rate", "real"], ["sccTaxModifier", "scc_tax_modifier", "real"],
    ["starbaseTowerID", "starbase_tower_id", "int"],
  ], [
    scalarCollection("serviceAccess", "industry_quote_service_tax_rates", "tax_rate", "map", "real"),
    scalarCollection("legacyServiceAccess", "industry_quote_legacy_service_tax_rates", "tax_rate", "array", "real"),
    { property: "rigModifiers", kind: "map", valueProperty: "activityIDs", node: {
      table: "industry_quote_rigs", fields: [],
      children: [scalarCollection("activityIDs", "industry_quote_rig_activities", "activity_id")],
    } },
    scalarCollection("legacyRigModifiers", "industry_quote_legacy_rigs", "rig_type_id"),
    object("globalModifiers", "industry_quote_global_modifiers", [["faction", "faction_factor", "real"]], [
      scalarCollection("system", "industry_quote_global_system_modifiers", "system_factor", "map", "real"),
    ]),
    { property: "activities", kind: "map", node: {
      table: "industry_quote_facility_activities", fields: [], tuple: true,
      children: [
        facilityModifiers("time", "time"), facilityModifiers("materials", "material"), facilityModifiers("cost", "cost"),
        scalarCollection("categoryIDs", "industry_quote_facility_categories", "category_id"),
        scalarCollection("groupIDs", "industry_quote_facility_groups", "group_id"),
        scalarCollection("typeIDs", "industry_quote_facility_types", "type_id"),
      ],
    } },
  ]);
}

function quoteLocation(property, table) {
  return object(property, table, [
    itemField, ownerField, flagField, typeField, systemField, ["inventoryLocationID", "inventory_location_id", "int"],
    ["canView", "can_view", "bool"], ["canTake", "can_take", "bool"],
  ]);
}

function quoteSnapshot() {
  const efficiencyFields = [["materialEfficiency", "material_efficiency", "int"], ["timeEfficiency", "time_efficiency", "int"]];
  return object("quote", "industry_install_quotes", [
    activityField, ownerField, ...payerFields, ["runs", "runs", "int"], ["licensedRuns", "licensed_runs", "int"],
    ["slotUsage", "used_slots", "int"], ["slotLimit", "slot_limit", "int"], ["baseCost", "base_cost_cents", "cents"],
    ["systemCostIndex", "system_cost_index", "real"], ["cost", "cost_cents", "cents"], taxField,
    ["sccSurcharge", "scc_surcharge_cents", "cents"], ["industrySecurityTax", "security_tax_cents", "cents"],
    costField, ["timeInSeconds", "duration_seconds", "int"], ["productTypeID", "product_type_id", "int"],
    ["optionalTypeID", "optional_type_id", "int"], ["probability", "probability", "real"],
  ], [
    scalarCollection("account", "industry_quote_account", "owner_or_division_id"),
    object("blueprint", "industry_quote_blueprints", [
      itemField, typeField, ownerField, locationField, flagField, systemField, jobField, ...efficiencyFields,
      ["locationTypeID", "location_type_id", "int"], ["locationFlagID", "location_flag_id", "int"],
      ["inventoryLocationID", "inventory_location_id", "int"], ["facilityID", "facility_id", "int"],
      ["original", "original", "bool"], ["runs", "runs_remaining", "int"], quantityField, ["isImpounded", "impounded", "bool"],
    ]),
    blueprintDefinition(), facilitySnapshot(),
    quoteLocation("inputLocation", "industry_quote_input_locations"),
    quoteLocation("outputLocation", "industry_quote_output_locations"),
    array("materials", "industry_quote_materials", [typeField, quantityField]),
    scalarCollection("materialMap", "industry_quote_material_quantities", "quantity", "map"),
    scalarCollection("availableMaterials", "industry_quote_available_materials", "quantity", "map"),
    object("state", "industry_quote_blueprint_states", [
      itemField, typeField, jobField, ...efficiencyFields, ["original", "original", "bool"], ["relic", "relic", "bool"],
      ["runsRemaining", "runs_remaining", "int"], ["updatedAt", "updated_unix_ms", "int"],
      ["lastCompletedJobID", "last_completed_job_id", "int"], ["lastCancelledJobID", "last_cancelled_job_id", "int"],
    ]),
  ]);
}

function settlementMetadata(prefix) {
  return [{
    when: "NEW.key = 'version'", valueProperty: "value",
    node: { table: `${prefix}_metadata`, fields: [["value", "format_version", "int"]] },
  }, {
    when: "NEW.key = 'nextOperationID'", valueProperty: "value",
    node: { table: `${prefix}_allocator`, fields: [["value", "next_operation_id", "int"]] },
  }];
}

function renameFacilityArrays(doc, sourceFields, destinationFields) {
  const location = "$.quote.facility";
  return sourceFields.reduce((input, source, index) => {
    const oldPath = `'${location}.${source}'`;
    const newPath = `'${location}.${destinationFields[index]}'`;
    return `(SELECT CASE WHEN json_type(payload.doc, ${oldPath}) = 'array'
      THEN json_set(json_remove(payload.doc, ${oldPath}), ${newPath}, json(payload.doc -> ${oldPath}))
      ELSE payload.doc END FROM (SELECT ${input} AS doc) AS payload)`;
  }, doc);
}

function industryInstallSchema() {
  const [collection, operation] = numericGroupRoots("byCharacter", "character_key", {
    table: "industry_install_settlements",
    constraints: ["UNIQUE (operation_id)"],
    fields: [
      ...operationFields, costField, ...debitRefundFields, ownerField, ["ownerKind", "owner_kind", "text"], ...payerFields,
      ["accountKey", "wallet_division", "int"], jobField, ["clientRequestFingerprint", "client_request_fingerprint", "text"],
      ["walletApplied", "wallet_applied", "bool"], ["walletRefunded", "wallet_refunded", "bool"],
      ["materialEscrowLocationID", "material_escrow_location_id", "int"], ["blueprintEscrowLocationID", "blueprint_escrow_location_id", "int"],
      ["installationPrepared", "installation_prepared", "bool"], ["installationFinalized", "installation_finalized", "bool"],
    ],
    children: [
      { property: "jobRecord", kind: "object", node: jobNode("industry_install_prepared_jobs") },
      quoteSnapshot(), walletAdjustmentResult("walletResult", "industry_install"),
      array("materialLegs", "industry_install_material_legs", [legField, ...stagedSourceFields, ...stageCommitFields]),
      object("blueprintLeg", "industry_install_blueprint_legs", [
        ...stagedSourceFields, ["installKey", "install_key", "text"], ["installed", "installed", "bool"],
      ], [{ property: "sourceSnapshot", kind: "object", node: inventorySnapshotNode("industry_blueprint_source_items") }]),
      inventoryChanges("materialChanges", "industry_install_material"),
      inventoryChanges("blueprintChanges", "industry_install_blueprint"),
    ],
  });
  // POS facilities return empty arrays for these maps. Keep the saved
  // container kind while sharing the rest of the quote mapping.
  const mapNames = ["serviceAccess", "rigModifiers"];
  const arrayNames = ["legacyServiceAccess", "legacyRigModifiers"];
  operation.fromLegacy = (doc) => renameFacilityArrays(doc, mapNames, arrayNames);
  operation.toLegacy = (doc) => renameFacilityArrays(doc, arrayNames, mapNames);
  return nestedRecordSchema("industryInstallSettlements", [...settlementMetadata("industry_install"), collection, operation]);
}

function reprocessingSettlementSchema() {
  return nestedRecordSchema("reprocessingSettlements", [
    ...settlementMetadata("reprocessing_settlement"),
    ...numericGroupRoots("byCharacter", "character_key", {
      table: "reprocessing_settlements",
      constraints: ["UNIQUE (operation_id)"],
      fields: [
        ...operationFields, costField, ...debitRefundFields, ["escrowLocationID", "escrow_location_id", "int"], ["ownerCorporationID", "owner_corporation_id", "int"],
        ["facilityLocationID", "facility_location_id", "int"], ["ownerCreditCommandID", "owner_credit_command_id", "text"],
        ["ownerCreditReversalCommandID", "owner_credit_reversal_command_id", "text"], ["debitApplied", "debit_applied", "bool"],
        ["debitRefunded", "debit_refunded", "bool"], ["ownerCreditApplied", "owner_credit_applied", "bool"],
        ["ownerCreditReversed", "owner_credit_reversed", "bool"], ["ownerCreditError", "owner_credit_error", "text"],
        ["deliveryStarted", "delivery_started", "bool"],
      ],
      children: [
        object("outputTarget", "reprocessing_output_targets", locationFields),
        array("inputLegs", "reprocessing_input_legs", commodityInputFields,
          [inventoryChanges("changes", "reprocessing_input_leg")]),
        array("outputLegs", "reprocessing_output_legs", commodityOutputFields, [inventoryChanges("changes", "reprocessing_output_leg")]),
        scalarCollection("processedItemIDs", "reprocessing_processed_items", "item_id"),
        scalarCollection("outputByTypeID", "reprocessing_output_totals", "quantity", "map"),
        array("reprocessedEvents", "reprocessing_activity_events", [
          characterField, systemField, ["dockedKind", "docked_kind", "text"], ["dockedLocationID", "docked_location_id", "int"],
          ["inputTypeID", "input_type_id", "int"], quantityField,
        ], [array("outputs", "reprocessing_activity_event_outputs", [["outputTypeID", "output_type_id", "int"], quantityField])]),
        inventoryChanges("inputChanges", "reprocessing_input"),
        inventoryChanges("outputChanges", "reprocessing_output"),
      ],
    }),
  ]);
}

function planetaryCustomsSchema() {
  return nestedRecordSchema("planetaryCustomsSettlements", [
    ...settlementMetadata("planetary_customs"),
    ...numericGroupRoots("byCharacter", "character_key", {
      table: "planetary_customs_settlements",
      constraints: ["UNIQUE (operation_id)"],
      fields: [
        ...operationFields, ["planetID", "planet_id", "int"], ["spaceportPinID", "spaceport_pin_id", "int"],
        ["customsOfficeID", "customs_office_id", "int"], ["customsOfficeOwnerID", "customs_office_owner_id", "int"],
        ["importEscrowLocationID", "import_escrow_location_id", "int"], ["exportEscrowLocationID", "export_escrow_location_id", "int"],
        ["escrowLocationID", "legacy_shared_escrow_location_id", "int"],
        ["planetCommandID", "planet_command_id", "text"], ["planetApplied", "planet_applied", "bool"],
      ],
      children: [
        scalarCollection("importCommodities", "planetary_customs_import_manifest", "quantity", "map"),
        scalarCollection("exportCommodities", "planetary_customs_export_manifest", "quantity", "map"),
        array("importLegs", "planetary_customs_import_legs", commodityInputFields),
        array("exportLegs", "planetary_customs_export_legs", commodityOutputFields),
        array("walletLegs", "planetary_customs_wallet_legs", [
          legField, ["amount", "amount_cents", "cents"], ["entryTypeID", "entry_type_id", "int"],
          ["referenceID", "reference_id", "int"], ["description", "description", "text"],
          ["debitCommandID", "debit_command_id", "text"], ["refundCommandID", "refund_command_id", "text"],
          ["applied", "applied", "bool"], ["refunded", "refunded", "bool"], ["ownerCredited", "owner_credited", "bool"],
        ], [walletAdjustmentResult("result", "planetary_customs_tax")]),
        { property: "planetResult", kind: "object", node: customsResultNode("planetary_customs_results") },
        inventoryChanges("importChanges", "planetary_customs_import"),
        inventoryChanges("exportChanges", "planetary_customs_export"),
      ],
    }),
  ]);
}

module.exports = {
  industrySettlementSchemas: {
    industryInstallSettlements: industryInstallSchema,
    reprocessingSettlements: reprocessingSettlementSchema,
    planetaryCustomsSettlements: planetaryCustomsSchema,
  },
};
