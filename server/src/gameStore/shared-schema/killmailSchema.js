// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { createTable, recordColumns, validateRecord, writeFields, project } = require("./recordSql");
const { object } = require("./inventorySpaceSchema");

const itemFields = [
  ["typeID", "type_id", "int"], ["flag", "inventory_flag", "int"], ["singleton", "singleton", "int"],
  ["qtyDropped", "quantity_dropped", "int"], ["qtyDestroyed", "quantity_destroyed", "int"],
  ["contents", "contents_kind", "array"],
];

const itemTree = { table: "killmail_item_trees", view: "killmailItemTreeJson" };
const parsedItemTree = `
  WITH RECURSIVE items(path, parent_path, position, sort_path, value) AS (
    SELECT '$', NULL, 0, '', NEW.json
    UNION ALL
    SELECT items.path || '.contents[' || child.key || ']', items.path, child.key,
      items.sort_path || '/' || printf('%020d', child.key), items.value -> child.fullkey
    FROM items CROSS JOIN json_each(items.value, '$.contents') AS child
    WHERE json_type(items.value, '$.contents') = 'array'
  )`;

function killmailItemTreeSchema() {
  return `
CREATE TABLE killmail_item_trees (
  row_id INTEGER PRIMARY KEY,
  legacy_key TEXT NOT NULL UNIQUE
) STRICT;
${createTable("killmail_item_nodes", [
  "tree_id INTEGER NOT NULL REFERENCES killmail_item_trees ON DELETE CASCADE",
  "path TEXT NOT NULL",
  "parent_path TEXT",
  "position INTEGER NOT NULL CHECK (position >= 0)",
  "sort_path TEXT NOT NULL",
], itemFields, [
  "PRIMARY KEY (tree_id, path)",
  "UNIQUE (tree_id, sort_path)",
  "UNIQUE (tree_id, parent_path, position)",
  "FOREIGN KEY (tree_id, parent_path) REFERENCES killmail_item_nodes (tree_id, path) ON DELETE CASCADE",
  "CHECK ((path = '$' AND parent_path IS NULL AND position = 0) OR (parent_path IS NOT NULL AND path = parent_path || '.contents[' || position || ']'))",
])}
CREATE VIEW killmailItemTreeJson AS
  SELECT legacy_key AS key, (
    WITH RECURSIVE ordered_items(ordinal, path, item_json) AS MATERIALIZED (
      SELECT row_number() OVER (ORDER BY sort_path), path,
        ${project(itemFields, { contents: "json(CASE contents_kind WHEN 'array' THEN '[]' END)" })}
      FROM killmail_item_nodes WHERE tree_id = trees.row_id
    ), restored(ordinal, document) AS (
      SELECT 0, jsonb('{}')
      UNION ALL
      SELECT next.ordinal, jsonb_set(restored.document, next.path, jsonb(next.item_json))
      FROM restored JOIN ordered_items AS next ON next.ordinal = restored.ordinal + 1
    )
    SELECT json(document) FROM restored WHERE ordinal = (SELECT count(*) FROM ordered_items)
  ) AS json FROM killmail_item_trees AS trees;
CREATE TRIGGER killmail_item_tree_write INSTEAD OF INSERT ON killmailItemTreeJson BEGIN
  ${validateRecord(itemFields, "parsed.value", "killmail item node", `FROM (${parsedItemTree} SELECT value FROM items) AS parsed`)}
  INSERT INTO killmail_item_trees (legacy_key) VALUES (NEW.key)
    ON CONFLICT (legacy_key) DO NOTHING;
  DELETE FROM killmail_item_nodes
    WHERE tree_id = (SELECT row_id FROM killmail_item_trees WHERE legacy_key = NEW.key);
  INSERT INTO killmail_item_nodes (tree_id, path, parent_path, position, sort_path, ${recordColumns(itemFields).join(", ")})
    ${parsedItemTree}
    SELECT owners.row_id, items.path, items.parent_path, items.position, items.sort_path, ${writeFields(itemFields, "items.value")}
    FROM items CROSS JOIN killmail_item_trees AS owners WHERE owners.legacy_key = NEW.key;
END;`;
}

const recordFields = [
  ["killID", "kill_id", "int"], ["killTime", "kill_filetime", "filetimeWithLegacy"], ["solarSystemID", "solar_system_id", "int"],
  ["moonID", "moon_id", "int"], ["victimCharacterID", "victim_character_id", "int"],
  ["victimCorporationID", "victim_corporation_id", "int"], ["victimAllianceID", "victim_alliance_id", "int"],
  ["victimFactionID", "victim_faction_id", "int"], ["victimShipTypeID", "victim_ship_type_id", "int"],
  ["victimDamageTaken", "victim_damage_taken", "real"], ["finalCharacterID", "final_character_value", "intOrText"],
  ["finalCorporationID", "final_corporation_id", "int"], ["finalAllianceID", "final_alliance_id", "int"],
  ["finalFactionID", "final_faction_id", "int"], ["finalShipTypeID", "final_ship_type_id", "int"],
  ["finalWeaponTypeID", "final_weapon_type_id", "int"], ["finalSecurityStatus", "final_security_status", "real"],
  ["finalDamageDone", "final_damage_done", "real"], ["warID", "war_id", "int"],
  ["iskLost", "estimated_isk_lost", "real"], ["iskDestroyed", "estimated_isk_destroyed", "real"],
  ["bountyClaimed", "bounty_claimed", "real"], ["loyaltyPoints", "loyalty_points", "real"],
  ["killRightSupplied", "kill_right_supplier_id", "int"], ["killBlob", "kill_blob", "text"],
  ["achievementFwWinnerCharacterID", "achievement_fw_winner_character_id", "int"],
  ["careerFwFinalBlowCharacterID", "career_fw_final_character_id", "int"],
  ["careerFwFinalBlowFactionID", "career_fw_final_faction_id", "int"], ["careerFwVictimFactionID", "career_fw_victim_faction_id", "int"],
  ["dbsInputAtMs", "dbs_input_at_ms", "int"],
  // Living Universe: the pilot character id of an LU pilot hull that dealt the final blow (killmailTracker.js).
  ["finalLivingPilotCharacterID", "final_living_pilot_character_id", "int"],
];

function killmailRecordNode(table) {
  return {
    table,
    fields: recordFields,
    children: [{
      property: "attackers", kind: "array",
      node: { table: `${table}_attackers`, fields: [
        ["characterID", "character_id", "int"], ["corporationID", "corporation_id", "int"],
        ["allianceID", "alliance_id", "int"], ["factionID", "faction_id", "int"],
        ["shipTypeID", "ship_type_id", "int"], ["weaponTypeID", "weapon_type_id", "int"],
        ["damageDone", "damage_done", "real"], ["securityStatus", "security_status", "real"],
        ["livingPilotCharacterID", "living_pilot_character_id", "int"], // Living Universe attacker (killmailTracker.js)
      ] },
    }, { property: "items", kind: "array", node: killmailItemSnapshotNode(`${table}_items`) }],
  };
}

function killmailSchema() {
  const record = killmailRecordNode("killmail_records");
  record.fields = [...record.fields, ["legacyNull", "legacy_null", "bool"]];
  const [recordCollection, recordedKills] = groupedRecordRoots("records", record);
  // An old split null row can shadow an entry in a legacy records wrapper.
  // It must survive conversion as a null row.
  recordedKills.fromLegacy = doc => `CASE WHEN json_type(${doc}) = 'null'
    THEN json_object('legacyNull', json('true')) ELSE ${doc} END`;
  recordedKills.toLegacy = doc => `CASE WHEN json_extract(${doc}, '$.legacyNull') = 1 THEN 'null' ELSE ${doc} END`;
  return killmailItemTreeSchema() + nestedRecordSchema("killmails", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "killmail_metadata",
      fields: [["version", "format_version", "int"], ["nextKillID", "next_kill_id", "int"]],
      children: [scalarCollection("terminalEventKillIDs", "killmail_terminal_events", "kill_id", "map")],
    },
  }, {
    when: "NEW.key = 'nextKillID'", valueProperty: "nextKillID",
    node: { table: "killmail_legacy_allocator", fields: [["nextKillID", "next_kill_id", "int"]] },
  }, recordCollection, recordedKills,
  ...groupedRecordRoots("pending", {
    table: "killmail_pending",
    fields: [["killID", "kill_id", "int"], ["reservedAt", "reserved_filetime", "filetimeWithLegacy"]],
    children: [
      { property: "record", kind: "object", node: killmailRecordNode("killmail_pending_records") },
      object("preparationOptions", "killmail_prepare_options", [
        ["killID", "kill_id", "int"], ["fallbackKillTime", "fallback_kill_filetime", "filetimeWithLegacy"],
      ], [scalarCollection("basePrices", "killmail_prepare_prices", "base_price", "map", "real")]),
    ],
  })]) + `
CREATE INDEX killmail_record_id ON killmail_records(kill_id);`;
}

function killmailItemSnapshotNode(table) {
  return { table, fragment: itemTree };
}

module.exports = { killmailSchema, killmailItemSnapshotNode };
