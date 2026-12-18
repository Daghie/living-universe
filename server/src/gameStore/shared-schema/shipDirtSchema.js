// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema } = require("./nestedRecordSql");

function shipDirtSchema() {
  return nestedRecordSchema("shipDirt", [{
    when: "NEW.key = '_meta'",
    node: { table: "ship_dirt_metadata", fields: [["schemaVersion", "format_version", "int"]] },
  }, {
    when: "NEW.key = 'ships'",
    node: { table: "ship_dirt_collection", fields: [] },
  }, {
    when: "substr(NEW.key, 1, 6) = 'ships' || char(31)",
    node: {
      table: "ship_dirt_by_item",
      fields: [
        ["itemID", "item_id", "int"],
        ["dirtTime", "dirt_filetime", "decimalOrEmpty"],
        ["updatedAt", "updated_filetime", "decimalOrEmpty"],
        ["reason", "reason", "text"],
      ],
      constraints: ["CHECK (item_id IS NOT NULL AND item_id > 0 AND legacy_key = 'ships' || char(31) || item_id)"],
    },
  }]);
}

module.exports = { shipDirtSchema };
