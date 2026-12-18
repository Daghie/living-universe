// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");

function structureProfileSchema() {
  return nestedRecordSchema("structureProfiles", [{
    when: "NEW.key = 'meta'",
    node: {
      table: "structure_profile_metadata",
      fields: [["version", "format_version", "int"], ["description", "description", "text"], ["updatedAt", "updated_at_iso", "text"]],
    },
  }, {
    when: "NEW.key = 'nextProfileID'", valueProperty: "value",
    node: { table: "structure_profile_allocator", fields: [["value", "next_profile_id", "int"]] },
  }, ...numericGroupRoots("profilesByID", "profile_key", {
    table: "structure_profiles",
    fields: [
      ["profileID", "profile_id", "int"], ["corporationID", "corporation_id", "int"],
      ["name", "name", "text"], ["description", "description", "text"], ["isDefault", "default_profile", "bool"],
      ["createdAt", "created_at_iso", "text"], ["updatedAt", "updated_at_iso", "text"],
    ],
    children: [{ property: "settingsBySettingID", kind: "map", valueProperty: "groups", node: {
      table: "structure_profile_settings", fields: [],
      children: [{ property: "groups", kind: "array", node: {
        table: "structure_profile_setting_groups",
        fields: [["groupID", "group_id", "int"], ["value", "setting_value", "scalar"]],
      } }],
    } }],
  })]) + "CREATE INDEX structure_profiles_corporation ON structure_profiles(corporation_id, profile_key);";
}

module.exports = { structureProfileSchema };
