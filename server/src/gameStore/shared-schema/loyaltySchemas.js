// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");
const { inventoryChangeNode } = require("./inventorySchema");

function loyaltyWalletOwners(group, table) {
  return numericGroupRoots(group, "owner_id", {
    table,
    fields: [],
    children: [{
      property: "balances", kind: "map",
      node: {
        table: `${table}_balances`,
        scalar: true,
        fields: [["value", "loyalty_points", "int"]],
        constraints: [
          "issuer_corporation_id INTEGER GENERATED ALWAYS AS (CAST(member_key AS INTEGER)) STORED",
          "CHECK (issuer_corporation_id BETWEEN 1 AND 9007199254740991 AND member_key = CAST(issuer_corporation_id AS TEXT))",
        ],
      },
    }],
  }, "balances");
}

function lpWalletSchema() {
  const receipts = "operationReceipts";
  return nestedRecordSchema("lpWallets", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "loyalty_wallet_metadata",
      fields: [["generatedAt", "generated_at_iso", "text"], ["lastUpdatedAt", "last_updated_at_iso", "text"]],
    },
  }, ...loyaltyWalletOwners("characterWallets", "character_loyalty_wallets"),
  ...loyaltyWalletOwners("corporationWallets", "corporation_loyalty_wallets"),
  ...groupedRecordRoots(receipts, {
    table: "loyalty_operation_receipts",
    fields: [["fingerprint", "request_fingerprint", "text"], ["createdAt", "created_at_iso", "text"]],
    constraints: [`receipt_key TEXT GENERATED ALWAYS AS (substr(legacy_key, ${receipts.length + 2})) STORED UNIQUE`],
    children: [object("result", "loyalty_operation_results", [], [
      object("data", "loyalty_operation_balance_changes", [
        ["ownerID", "owner_id", "int"], ["issuerCorpID", "issuer_corporation_id", "int"],
        ["previousAmount", "previous_points", "int"], ["amount", "resulting_points", "int"], ["delta", "delta_points", "int"],
      ]),
    ])],
  })]);
}

const entitlementFields = [
  ["characterID", "character_id", "int"], ["entitlementType", "entitlement_type", "int"],
  ["cosmeticType", "cosmetic_type", "int"], ["shipTypeID", "ship_type_id", "int"],
  ["licenseID", "license_id", "int"], ["fsdTypeID", "fsd_type_id", "int"],
  ["grantedAtMs", "granted_unix_ms", "int"], ["source", "source", "text"],
  ["offerID", "offer_id", "int"], ["operationID", "operation_id", "text"],
];

function evermarkEntitlementSchema() {
  return nestedRecordSchema("evermarkEntitlements", [{
    when: "NEW.key = 'meta'",
    node: {
      table: "evermark_entitlement_metadata",
      fields: [["version", "format_version", "int"], ["description", "description", "text"], ["updatedAt", "updated_at_iso", "text"]],
    },
  }, ...numericGroupRoots("characters", "character_id", {
    table: "evermark_entitlement_owners",
    fields: [],
    children: [{
      property: "shipLogosByKey", kind: "map",
      node: { table: "evermark_ship_logo_entitlements", fields: entitlementFields },
    }],
  })]);
}

const commonPurchaseFields = [
  ["operationID", "operation_id", "text"], ["characterID", "recorded_character_id", "int"],
  ["requestFingerprint", "request_fingerprint", "text"], ["createdAt", "created_at_iso", "text"],
  ["lpDebitKey", "lp_debit_key", "text"], ["lpRefundKey", "lp_refund_key", "text"],
  ["iskDebitCommandID", "isk_debit_command_id", "text"], ["iskRefundCommandID", "isk_refund_command_id", "text"],
  ["lpApplied", "lp_debited", "bool"], ["iskApplied", "isk_debited", "bool"],
  ["lpRefundApplied", "lp_refunded", "bool"], ["iskRefundApplied", "isk_refunded", "bool"],
];

const offerFields = [
  ["offerID", "offer_id", "int"], ["corpID", "issuer_corporation_id", "int"],
  ["typeID", "type_id", "int"], ["qty", "quantity_per_offer", "int"],
  ["lpCost", "lp_cost", "int"], ["iskCost", "isk_cost_cents", "cents"],
];

function versionRoot(table) {
  return {
    when: "NEW.key = 'version'", valueProperty: "value",
    node: { table, fields: [["value", "format_version", "int"]] },
  };
}

function evermarkPurchaseSchema() {
  return nestedRecordSchema("evermarkPurchases", [
    versionRoot("evermark_purchase_metadata"),
    ...numericGroupRoots("byCharacter", "character_id", {
      table: "evermark_purchase_operations",
      fields: [...commonPurchaseFields, ["entitlementApplied", "entitlement_applied", "bool"]],
      constraints: ["UNIQUE (operation_id)"],
      children: [
        object("offer", "evermark_purchase_offers", offerFields),
        object("entitlement", "evermark_purchase_grants", entitlementFields),
      ],
    }),
  ]);
}

function requirementPairs(property, table) {
  return {
    property, kind: "array",
    node: {
      table, tuple: true, fields: [["typeID", "type_id", "int"], ["quantity", "quantity", "int"]],
    },
  };
}

function lpStorePurchaseSchema() {
  return nestedRecordSchema("lpStorePurchases", [
    versionRoot("loyalty_purchase_metadata"),
    ...numericGroupRoots("byCharacter", "character_id", {
      table: "loyalty_purchase_operations",
      fields: [
        ...commonPurchaseFields, ["payerCorporationID", "payer_corporation_id", "int"], ["accountKey", "payer_wallet_division", "int"],
        ["corpID", "issuer_corporation_id", "int"], ["locationID", "delivery_location_id", "int"],
        ["rewardGrantKey", "reward_grant_key", "text"], ["rewardApplied", "reward_applied", "bool"],
        ["rejectionError", "rejection_error", "text"],
      ],
      constraints: ["UNIQUE (operation_id)"],
      children: [
        object("offer", "loyalty_purchase_offers", [
          ...offerFields, ["akCost", "analysis_kredit_cost", "int"], ["numberOfOffers", "number_of_offers", "int"],
          ["grantedQuantity", "granted_quantity", "int"], ["totalLpCost", "total_lp_cost", "int"],
          ["totalIskCost", "total_isk_cost_cents", "cents"],
        ], [
          requirementPairs("reqItems", "loyalty_offer_required_items"),
          object("requiredStandings", "loyalty_offer_required_standings", [
            ["ownerID", "owner_id", "int"], ["value", "standing", "real"],
          ]),
        ]),
        requirementPairs("requirements", "loyalty_purchase_required_items"),
        {
          property: "requiredItemLegs", kind: "array",
          node: {
            table: "loyalty_purchase_item_legs",
            fields: [
              ["legID", "leg_id", "int"], ["itemID", "item_id", "int"], ["typeID", "type_id", "int"],
              ["quantity", "quantity", "int"], ["consumeKey", "consume_key", "text"], ["refundKey", "refund_key", "text"],
              ["applied", "consumed", "bool"], ["refundApplied", "refunded", "bool"],
            ],
            constraints: ["UNIQUE (parent_id, leg_id)"],
          },
        },
        { property: "inventoryChanges", kind: "array", node: inventoryChangeNode("loyalty_purchase_inventory") },
      ],
    }),
  ]);
}

function researchRuntimeSchema() {
  return nestedRecordSchema("researchRuntimeState", [
    versionRoot("research_metadata"),
    ...numericGroupRoots("charactersByID", "character_id", {
      table: "research_participants",
      fields: [["characterID", "recorded_character_id", "int"], ["nextPurchaseSequence", "next_purchase_sequence", "int"]],
      children: [{
        property: "projectsByAgentID", kind: "map",
        node: {
          table: "research_projects",
          fields: [
            ["agentID", "agent_id", "int"], ["skillTypeID", "skill_type_id", "int"], ["startedAtMs", "started_unix_ms", "int"],
            ["remainderPoints", "banked_points", "real"], ["pointsPerDay", "points_per_day", "real"],
            ["missionAvailableAtMs", "mission_available_unix_ms", "int"],
          ],
          children: [object("pendingPurchase", "research_datacore_purchases", [
            ["sequence", "purchase_sequence", "int"], ["quantity", "quantity", "int"],
            ["datacoreTypeID", "datacore_type_id", "int"], ["locationID", "delivery_location_id", "int"],
            ["researchPointCost", "research_point_cost", "real"], ["iskCost", "isk_cost_cents", "cents"],
            ["attempts", "attempt_count", "int"], ["lastAttemptAtMs", "last_attempt_unix_ms", "int"],
          ])],
        },
      }],
    }),
  ]);
}

module.exports = { loyaltySchemas: {
  lpWallets: lpWalletSchema, evermarkEntitlements: evermarkEntitlementSchema, evermarkPurchases: evermarkPurchaseSchema,
  lpStorePurchases: lpStorePurchaseSchema, researchRuntimeState: researchRuntimeSchema,
} };
