// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

const rowFields = [["schemaVersion", "format_version", "int"], ["kind", "kind", "text"]];
const characterPair = [["firstCharacterID", "first_character_id", "int"], ["secondCharacterID", "second_character_id", "int"]];
const penaltyFields = [
  ["criminalTimerExpiresAtMs", "penalty_expires_unix_ms", "int"], ["criminal", "criminal", "bool"], ["suspect", "suspect", "bool"],
];

function crimewatchSchema() {
  return nestedRecordSchema("crimewatchRuntime", [{
    when: "substr(NEW.key, 1, 10) = 'character:'",
    node: {
      table: "crimewatch_characters",
      fields: [...rowFields, ["characterID", "character_id", "int"]],
      constraints: ["CHECK (character_id IS NOT NULL AND character_id > 0 AND legacy_key = 'character:' || character_id)",
        "UNIQUE (character_id)"],
      children: [object("state", "crimewatch_character_states", [
        ["characterID", "character_id", "int"], ["safetyLevel", "safety_level", "int"],
        ["weaponTimerExpiresAtMs", "weapon_timer_expires_unix_ms", "int"], ["pvpTimerExpiresAtMs", "pvp_timer_expires_unix_ms", "int"],
        ["npcTimerExpiresAtMs", "npc_timer_expires_unix_ms", "int"], ["disapprovalTimerExpiresAtMs", "disapproval_expires_unix_ms", "int"],
        ...penaltyFields, ["lastKnownSystemID", "last_known_system_id", "int"], ["lastCriminalAtMs", "last_criminal_unix_ms", "int"],
        ["penaltyContributionVersion", "penalty_contribution_version", "int"],
      ], [
        object("nonTheftPenalty", "crimewatch_non_theft_penalties", penaltyFields),
        {
          property: "containerTheftReceipts", kind: "map",
          node: {
            table: "crimewatch_container_theft_receipts",
            fields: [
              ["receiptID", "receipt_id", "text"], ["characterID", "character_id", "int"], ["state", "state", "text"],
              ["createdAtMs", "created_unix_ms", "int"], ["expiresAtMs", "expires_unix_ms", "int"],
              ["containerOwnerCharacterID", "container_owner_character_id", "int"],
              ["protectedPropertyCorporationID", "protected_property_corporation_id", "int"],
            ],
          },
        },
        object("securityStatusDrop", "crimewatch_security_status_drops", [
          ["atMs", "issued_unix_ms", "int"], ["expiresAtMs", "expires_unix_ms", "int"], ["systemID", "system_id", "int"],
          ["targetKey", "target_key", "text"], ["previousSecurityStatus", "previous_security_status", "real"],
          ["nextSecurityStatus", "next_security_status", "real"],
        ]),
      ])],
    },
  }, {
    when: "substr(NEW.key, 1, 11) = 'engagement:'",
    node: {
      table: "crimewatch_engagements",
      fields: [...rowFields, ...characterPair],
      constraints: [
        "CHECK (first_character_id > 0 AND first_character_id < second_character_id AND legacy_key = 'engagement:' || first_character_id || ':' || second_character_id)",
        "UNIQUE (first_character_id, second_character_id)",
      ],
      children: [object("engagement", "crimewatch_engagement_details", [
        ...characterPair, ["createdAtMs", "created_unix_ms", "int"], ["refreshedAtMs", "refreshed_unix_ms", "int"],
        ["expiresAtMs", "expires_unix_ms", "int"], ["reason", "reason", "text"],
      ])],
    },
  }, {
    when: "substr(NEW.key, 1, 17) = 'duel-achievement:'",
    node: {
      table: "crimewatch_duel_achievement_receipts",
      fields: [...rowFields, ...characterPair, ["receiptID", "receipt_id", "text"]],
      constraints: ["CHECK (receipt_id IS NOT NULL AND legacy_key = 'duel-achievement:' || receipt_id)", "UNIQUE (receipt_id)"],
    },
  }]);
}

function allocator(key, table) {
  return {
    when: `NEW.key = '${key}'`, valueProperty: "value",
    node: { table, fields: [["value", "next_id", "int"]] },
  };
}

const killRightParties = [["fromID", "from_character_id", "int"], ["toID", "to_character_id", "int"]];
const activationTimes = [["activatedAt", "activated_filetime", "filetimeWithLegacy"], ["expiresAt", "expires_filetime", "filetimeWithLegacy"]];

function killRightSchema() {
  return nestedRecordSchema("killRights", [
    allocator("nextKillRightID", "kill_right_allocator"),
    allocator("nextActivationID", "kill_right_activation_allocator"),
    allocator("nextPurchaseID", "kill_right_purchase_allocator"),
    ...numericGroupRoots("rights", "kill_right_id", {
      table: "kill_rights",
      fields: [
        ["killRightID", "recorded_kill_right_id", "int"], ...killRightParties,
        ["expiryTime", "expires_filetime", "filetimeWithLegacy"], ["price", "price_cents", "cents"],
        ["restrictedTo", "restricted_to", "intOrText"], ["createdAt", "created_filetime", "filetimeWithLegacy"],
        ["soldAt", "sold_filetime", "filetimeWithLegacy"], ["saleCancelledAt", "sale_cancelled_filetime", "filetimeWithLegacy"],
        ["usedAt", "used_filetime", "filetimeWithLegacy"], ["usedBy", "used_by_id", "int"],
        ["expiredAt", "expired_filetime", "filetimeWithLegacy"], ["revokedAt", "revoked_filetime", "filetimeWithLegacy"],
        ["pendingPurchaseID", "pending_purchase_id", "int"],
      ],
    }),
    ...numericGroupRoots("activations", "activation_id", {
      table: "kill_right_activations",
      fields: [
        ["activationID", "recorded_activation_id", "int"], ["killRightID", "kill_right_id", "int"], ...killRightParties,
        ["activatorID", "activator_id", "int"], ...activationTimes,
        ["pricePaid", "price_paid_cents", "cents"], ["activationKind", "kind", "text"],
      ],
    }),
    ...numericGroupRoots("purchases", "purchase_id", {
      table: "kill_right_purchases",
      fields: [
        ["purchaseID", "recorded_purchase_id", "int"], ["killRightID", "kill_right_id", "int"], ["buyerID", "buyer_id", "int"],
        ["sellerID", "seller_id", "int"], ["targetID", "target_id", "int"], ["activationID", "activation_id", "int"],
        ["price", "price_cents", "cents"], ["paymentApplied", "payment_applied", "boolWithLegacy"],
        ["activationApplied", "activation_applied", "boolWithLegacy"], ...activationTimes,
        ["paymentCommandID", "payment_command_id", "text"], ["createdAt", "created_filetime", "filetimeWithLegacy"],
      ],
    }),
  ]);
}

module.exports = { crimewatchSchemas: { crimewatchRuntime: crimewatchSchema, killRights: killRightSchema } };
