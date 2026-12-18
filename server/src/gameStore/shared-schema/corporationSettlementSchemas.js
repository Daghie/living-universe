// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

const charterFields = [["name", "name", "text"], ["description", "description", "text"], ["url", "url", "text"]];
const logoFields = [
  ["shape1", "shape_1", "intOrText"], ["shape2", "shape_2", "intOrText"], ["shape3", "shape_3", "intOrText"],
  ["color1", "color_1", "intOrText"], ["color2", "color_2", "intOrText"], ["color3", "color_3", "intOrText"],
  ["typeface", "typeface", "intOrText"],
];

const roleNames = [
  ["roles", "roles"], ["grantableRoles", "grantable_roles"], ["rolesAtHQ", "roles_at_hq"],
  ["grantableRolesAtHQ", "grantable_roles_at_hq"], ["rolesAtBase", "roles_at_base"],
  ["grantableRolesAtBase", "grantable_roles_at_base"], ["rolesAtOther", "roles_at_other"],
  ["grantableRolesAtOther", "grantable_roles_at_other"],
];

const corporationProfileFields = [
  ["corporationID", "corporation_id", "int"], ["corporationName", "corporation_name", "text"],
  ["ticker", "ticker", "text"], ["tickerName", "ticker_name", "text"],
  ["ceoID", "ceo_id", "int"], ["creatorID", "creator_id", "int"], ["allianceID", "alliance_id", "int"],
  ["factionID", "faction_id", "int"], ["warFactionID", "war_faction_id", "int"], ["membership", "membership", "int"],
  ["description", "description", "text"], ["url", "url", "text"], ["stationID", "station_id", "int"],
  ["deleted", "deleted", "intOrBoolean"], ["taxRate", "tax_rate", "real"], ["loyaltyPointTaxRate", "loyalty_tax_rate", "real"],
  ["friendlyFire", "friendly_fire", "intOrBoolean"], ["memberCount", "member_count", "int"], ["memberLimit", "member_limit", "int"],
  ["shares", "shares", "int"], ["allowWar", "allow_war", "intOrBoolean"], ["allowedMemberRaceIDs", "allowed_member_race_mask", "int"],
  ["corporationType", "corporation_type", "int"], ["minimumJoinStanding", "minimum_join_standing", "real"],
  ["sendCharTerminationMessage", "send_termination_message", "intOrBoolean"],
  ["createDate", "created_filetime", "filetimeWithLegacy"], ["aggressionEnableAfter", "friendly_fire_enable_filetime", "filetimeWithLegacy"],
  ["aggressionDisableAfter", "friendly_fire_disable_filetime", "filetimeWithLegacy"],
  ["applicationsEnabled", "applications_enabled", "intOrBoolean"], ["isRecruiting", "recruiting", "intOrBoolean"],
  ...Array.from({ length: 7 }, (_, i) => [`division${i + 1}`, `division_${i + 1}_name`, "text"]),
  ...Array.from({ length: 7 }, (_, i) => [`walletDivision${i + 1}`, `wallet_division_${i + 1}_name`, "text"]),
  ...logoFields,
];

function corporationSnapshot(property, table) {
  return object(property, table, corporationProfileFields);
}

function memberSnapshot(property, table) {
  return object(property, table, [
    ["characterID", "character_id", "int"], ["corporationID", "corporation_id", "int"],
    ["startDateTime", "joined_filetime", "filetimeWithLegacy"], ["rowDate", "row_filetime", "filetimeWithLegacy"],
    ["divisionID", "division_id", "int"], ["squadronID", "squadron_id", "int"], ["baseID", "base_id", "int"],
    ["titleMask", "title_mask", "intOrText"], ["blockRoles", "block_roles", "intOrBoolean"], ["accountKey", "wallet_division", "int"],
  ], [
    object("title", `${table}_titles`, [["type", "wire_type", "text"], ["value", "title", "text"]]),
    object("ownerName", `${table}_names`, [["type", "wire_type", "text"], ["value", "owner_name", "text"]]),
    // The wire snapshot stringifies BigInt role masks and retains their type tags.
    ...roleNames.map(([propertyName, suffix]) => object(propertyName, `${table}_${suffix}`, [
      ["type", "wire_type", "text"], ["value", "role_mask", "text"],
    ])),
  ]);
}

const foundingFields = [
  ["operationID", "operation_id", "text"], ["fee", "fee_cents", "cents"], ["requestFingerprint", "request_fingerprint", "text"],
  ["debitCommandID", "debit_command_id", "text"], ["refundCommandID", "refund_command_id", "text"],
  ["debitApplied", "debited", "bool"], ["refundApplied", "refunded", "bool"], ["createdAt", "created_at_iso", "text"],
];

function settlementVersion(table) {
  return {
    when: "NEW.key = 'version'", valueProperty: "value",
    node: { table, fields: [["value", "format_version", "int"]] },
  };
}

function corporationFoundingSchema() {
  return nestedRecordSchema("corporationFoundings", [
    settlementVersion("corporation_founding_metadata"),
    ...numericGroupRoots("byCharacter", "founder_id", {
      table: "corporation_foundings",
      fields: [
        ...foundingFields, ["characterID", "recorded_founder_id", "int"], ["corporationID", "corporation_id", "int"],
        ["previousCorporationID", "previous_corporation_id", "int"], ["corporationCreated", "corporation_created", "bool"],
      ],
      constraints: ["UNIQUE (operation_id)"],
      children: [object("corporationOptions", "corporation_founding_charters", [
        ...charterFields, ["tickerName", "ticker_name", "text"], ["taxRate", "tax_rate", "real"],
        ["loyaltyPointTaxRate", "loyalty_tax_rate", "real"], ["stationID", "station_id", "int"], ["solarSystemID", "solar_system_id", "int"],
        ["applicationsEnabled", "applications_enabled", "boolWithLegacy"], ["friendlyFireEnabled", "friendly_fire_enabled", "boolWithLegacy"],
        ...logoFields,
      ]), memberSnapshot("previousCreatorMember", "corporation_founding_previous_members"),
      corporationSnapshot("previousCreatorCorporation", "corporation_founding_previous_corporations")],
    }),
  ]);
}

function allianceFoundingSchema() {
  return nestedRecordSchema("allianceFoundings", [
    settlementVersion("alliance_founding_metadata"),
    ...numericGroupRoots("byCorporation", "corporation_id", {
      table: "alliance_foundings",
      fields: [
        ...foundingFields, ["characterID", "founder_id", "int"], ["corporationID", "recorded_corporation_id", "int"],
        ["creationStarted", "creation_started", "bool"], ["allianceCreated", "alliance_created", "bool"], ["allianceID", "alliance_id", "int"],
        ["maintenanceBillCreated", "maintenance_bill_created", "bool"], ["maintenanceBillID", "maintenance_bill_id", "int"],
        ["notificationsComplete", "notifications_complete", "bool"], ["notificationsCompletedAt", "notifications_completed_at_iso", "text"],
        ["rejectionErrorMsg", "rejection_error", "text"],
      ],
      constraints: ["UNIQUE (operation_id)"],
      children: [
        object("allianceOptions", "alliance_founding_charters", [...charterFields, ["shortName", "short_name", "text"]]),
        object("notificationBefore", "alliance_founding_notification_baselines", [], [
          corporationSnapshot("corporation", "alliance_founding_previous_corporations"),
        ]),
      ],
    }),
  ]);
}

function corporationLiquidationSchema() {
  return nestedRecordSchema("corporationLiquidations", [
    settlementVersion("corporation_liquidation_metadata"),
    ...numericGroupRoots("pending", "corporation_id", {
      table: "corporation_liquidations",
      fields: [
        ["settlementID", "settlement_id", "text"], ["corporationID", "recorded_corporation_id", "int"],
        ["characterID", "liquidating_character_id", "int"], ["fallbackCorporationID", "fallback_corporation_id", "int"],
        ["createdAt", "created_at_iso", "text"], ["walletCommandID", "wallet_command_id", "text"],
        ["walletApplied", "wallet_applied", "bool"], ["payout", "payout_cents", "cents"],
        ["sharesApplied", "shares_applied", "bool"], ["sharesTransferred", "shares_transferred", "int"],
        ["sharesToTransfer", "shares_to_transfer", "int"], ["domainEffectsApplied", "domain_effects_applied", "bool"],
        ["notificationApplied", "notification_applied", "bool"],
      ],
      children: [
        corporationSnapshot("previousCorporation", "corporation_liquidation_previous_corporations"),
        memberSnapshot("previousFromMember", "corporation_liquidation_source_members"),
        memberSnapshot("previousToMember", "corporation_liquidation_destination_members"),
      ],
    }),
  ]);
}

module.exports = {
  corporationProfileFields,
  corporationSettlementSchemas: {
    corporationFoundings: corporationFoundingSchema,
    allianceFoundings: allianceFoundingSchema,
    corporationLiquidations: corporationLiquidationSchema,
  },
};
