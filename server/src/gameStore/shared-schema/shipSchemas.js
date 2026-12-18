// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, numericGroupRoots: ownerRecords, nestedRecordSchema } = require("./nestedRecordSql");

function scalarMap(property, table, valueColumn, type) {
  return { property, kind: "map", node: { table, scalar: true, fields: [["value", valueColumn, type]] } };
}

function shipCosmeticsSchema() {
  return nestedRecordSchema("shipCosmetics", [{
    when: "NEW.key = 'meta'",
    node: {
      table: "ship_cosmetic_metadata",
      fields: [["description", "description", "text"], ["createdBy", "created_by", "text"], ["createdAt", "created_at", "text"]],
    },
  }, ...ownerRecords("characters", "character_id", {
    table: "character_skin_owners",
    fields: [],
    children: [{
      property: "skinOverridesBySkinID", kind: "map",
      node: {
        table: "character_skin_licenses",
        fields: [
          ["skinID", "skin_id", "int"], ["licenseTypeID", "license_type_id", "int"],
          ["skinMaterialID", "skin_material_id", "int"], ["expiresAtFileTime", "expires_filetime", "decimal"],
          ["isSingleUse", "is_single_use", "bool"], ["revoked", "revoked", "bool"],
          ["updatedAt", "updated_at_iso", "text"], ["source", "source", "text"],
        ],
      },
    }, scalarMap("licenseGrantReceipts", "character_skin_grant_receipts", "skin_id", "int")],
  }), ...ownerRecords("ships", "ship_key", {
    table: "ship_skin_applications",
    fields: [
      ["shipID", "ship_id", "int"], ["ownerID", "owner_id", "int"], ["characterID", "character_id", "int"],
      ["typeID", "type_id", "int"], ["skinID", "skin_id", "int"],
      ["appearanceRevision", "appearance_revision", "int"], ["updatedAt", "updated_at_iso", "text"],
    ],
  })]);
}

function shipKillCounterSchema() {
  return nestedRecordSchema("shipKillCounters", [{
    when: "NEW.key = '_meta'",
    node: { table: "ship_kill_counter_metadata", fields: [["schemaVersion", "schema_version", "int"]] },
  }, ...ownerRecords("ships", "ship_key", {
    table: "ship_kill_counters",
    fields: [
      ["itemID", "item_id", "int"], ["playerKills", "player_kills", "int"], ["npcKills", "npc_kills", "int"],
      ["updatedAt", "updated_filetime", "decimalOrEmpty"],
    ],
    children: [
      scalarMap("awardIDs", "ship_killmark_receipts", "awarded", "bool"),
      {
        property: "lastAward", kind: "object",
        node: {
          table: "ship_killmark_last_awards",
          fields: [
            ["killID", "kill_id", "int"], ["victimShipID", "victim_ship_id", "int"],
            ["victimCharacterID", "victim_character_id", "int"], ["victimShipTypeID", "victim_ship_type_id", "int"],
            ["weaponTypeID", "weapon_type_id", "int"], ["awardedAt", "awarded_filetime", "decimal"], ["reason", "reason", "text"],
          ],
        },
      },
    ],
  })]);
}

function shipLogoFittingSchema() {
  return nestedRecordSchema("shipLogoFittings", [{
    when: "NEW.key = 'meta'",
    node: {
      table: "ship_logo_metadata",
      fields: [
        ["version", "format_version", "int"], ["description", "description", "text"], ["updatedAt", "updated_at_iso", "text"],
      ],
    },
  }, ...ownerRecords("ships", "ship_id", {
    table: "ship_logo_owners",
    fields: [],
    children: [{
      property: "enabledByBackendSlot", kind: "map",
      node: {
        table: "ship_logo_slots",
        fields: [
          ["shipID", "ship_id", "int"], ["backendSlot", "backend_slot", "int"], ["cosmeticType", "cosmetic_type", "int"],
          ["changedByCharacterID", "changed_by_character_id", "int"], ["updatedAtMs", "updated_unix_ms", "int"],
        ],
      },
    }],
  })]);
}

module.exports = { shipSchemas: {
  shipCosmetics: shipCosmeticsSchema,
  shipKillCounters: shipKillCounterSchema,
  shipLogoFittings: shipLogoFittingSchema,
} };
