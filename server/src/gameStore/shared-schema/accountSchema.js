// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema } = require("./nestedRecordSql");

function accountSchema() {
  return nestedRecordSchema("accounts", [{
    when: "NEW.key IS NOT NULL AND length(NEW.key) > 0",
    node: {
      table: "login_accounts",
      fields: [
        ["id", "account_id", "int"],
        ["passwordhash", "password_hash", "text"],
        ["role", "role_mask", "decimal"],
        ["chatRole", "chat_role_mask", "decimal"],
        ["isGM", "is_gm", "bool"],
        ["banned", "banned", "bool"],
        ["countryCode", "country_code", "text"],
        ["omegaExpiryFileTime", "omega_expiry_filetime", "decimal"],
      ],
      constraints: ["CHECK (account_id IS NOT NULL AND account_id > 0)", "UNIQUE (account_id)"],
      children: [{
        property: "multiCharacterTrainingSlots",
        kind: "map",
        node: {
          table: "login_account_training_slots",
          scalar: true,
          fields: [["value", "expires_filetime", "decimal"]],
        },
      }],
    },
  }]);
}

module.exports = { accountSchema };
