// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema } = require("./nestedRecordSql");

function fittingSchema() {
  return nestedRecordSchema("savedFittings", [{
    when: "NEW.key = '_meta'",
    node: { table: "saved_fitting_metadata", fields: [["version", "format_version", "int"], ["nextFittingID", "next_fitting_id", "int"]] },
  }, {
    when: "NEW.key = 'owners'",
    node: { table: "saved_fitting_collection", fields: [] },
  }, {
    when: "substr(NEW.key, 1, 7) = 'owners' || char(31)",
    node: {
      table: "saved_fitting_owners",
      fields: [["ownerID", "owner_id", "int"], ["scope", "owner_scope", "text"]],
      constraints: ["CHECK (owner_id IS NOT NULL AND owner_id > 0 AND legacy_key = 'owners' || char(31) || owner_id)"],
      children: [{
        property: "fittings",
        kind: "map",
        node: {
          table: "saved_fitting_records",
          fields: [
            ["fittingID", "fitting_id", "int"], ["ownerID", "owner_id", "int"],
            ["shipTypeID", "ship_type_id", "int"], ["name", "fitting_name", "text"],
            ["description", "description", "text"], ["savedDate", "saved_filetime", "decimalOrEmpty"],
            ["nameLabel", "name_label", "text"], ["labelPath", "label_path", "text"],
            ["localizationLabel", "localization_label", "text"],
            ["icon", "icon", "text"], ["iconPath", "icon_path", "text"], ["texturePath", "texture_path", "text"],
            ["insurance", "insurance", "text"], ["insuranceType", "insurance_type", "text"],
            ["insuranceTypeName", "insurance_type_name", "text"],
          ],
          constraints: ["CHECK (fitting_id IS NULL OR member_key = CAST(fitting_id AS TEXT))"],
          children: [{
            property: "fitData",
            kind: "array",
            node: {
              table: "saved_fitting_entries",
              tuple: true,
              fields: [["typeID", "type_id", "int"], ["flagID", "flag_id", "int"], ["quantity", "quantity", "int"]],
              constraints: ["CHECK (type_id IS NOT NULL AND flag_id IS NOT NULL AND quantity IS NOT NULL)"],
            },
          }],
        },
      }],
    },
  }]);
}

module.exports = { fittingSchema };
