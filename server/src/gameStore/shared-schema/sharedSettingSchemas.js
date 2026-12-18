// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, groupedRecordRoots } = require("./nestedRecordSql");

const entryFields = [
  ["hashvalue", "payload_hash", "text"], ["sqID", "sequence_id", "int"], ["payload", "payload_text", "text"],
  ["ownerID", "owner_id", "int"], ["createdAt", "created_unix_ms", "int"],
];

function sharedSettingSchema(table, prefix, fields) {
  return nestedRecordSchema(table, [{
    when: "NEW.key = 'nextSqID'", valueProperty: "value",
    node: { table: `${prefix}_allocator`, fields: [["value", "next_sequence_id", "int"]] },
  }, {
    when: "NEW.key = 'hashIndex'", valueProperty: "hashes",
    node: {
      table: `${prefix}_index`, fields: [],
      children: [{
        property: "hashes", kind: "map",
        node: {
          table: `${prefix}_hashes`, fields: [], scalar: true,
          children: [{
            property: "value", kind: "array",
            node: { table: `${prefix}_hash_sequences`, scalar: true, fields: [["value", "sequence_id", "int"]] },
          }],
        },
      }],
    },
  }, ...groupedRecordRoots("entries", { table: `${prefix}_entries`, fields: [...entryFields, ...fields] })]);
}

const sharedSettingSchemas = {
  sharedSettings: () => sharedSettingSchema("sharedSettings", "shared_setting", [["settingTypeID", "setting_type_id", "int"]]),
  overviewSharedPresets: () => sharedSettingSchema("overviewSharedPresets", "shared_overview", [
    ["source", "source", "text"], ["label", "label", "text"], ["sourcePath", "source_path", "text"],
  ]),
};

module.exports = { sharedSettingSchemas };
