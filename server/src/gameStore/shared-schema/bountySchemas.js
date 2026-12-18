// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

const npcSecurityRecoveryOwnerField = ["ownerID", "owner_id", "int"];

function scalarCollection(property, table, field, kind = "map") {
  return { property, kind, node: { table, scalar: true, fields: [["value", ...field]] } };
}

function npcBountySchema() {
  return nestedRecordSchema("pendingNpcBounties", [
    ...groupedRecordRoots("__events", {
      table: "npc_bounty_event_receipts",
      fields: [["value", "bucket_key", "text"]],
      // The receipt remains valid after its bucket paid and was removed.
      constraints: ["event_id TEXT GENERATED ALWAYS AS (substr(legacy_key, 10)) STORED UNIQUE"],
    }, "value"),
    ...numericGroupRoots("npcTypes", "type_id", {
      table: "npc_bounty_legacy_type_counts",
      fields: [["value", "kill_count", "int"]],
    }, "value"),
    {
      when: "NEW.key NOT IN ('__events', 'npcTypes') AND substr(NEW.key, 1, 9) NOT IN ('__events' || char(31), 'npcTypes' || char(31))",
      node: {
        table: "npc_bounty_buckets",
        fields: [
          ["key", "recorded_bucket_key", "text"], ["characterID", "character_id", "int"], ["solarSystemID", "solar_system_id", "int"],
          ["payoutAtMs", "payout_unix_ms", "real"], ["payoutTime", "payout_filetime", "filetimeWithLegacy"],
          ["amount", "amount_cents", "cents"], ["securityTaxAmount", "security_tax_cents", "cents"],
          ["kills", "kill_count", "int"], ["securityRecoveriesApplied", "security_recovery_applied", "bool"],
        ],
        children: [
          object("essFunding", "npc_bounty_ess_funding", [
            ["essMainBankAmount", "main_bank_cents", "cents"], ["reserveBankAmount", "reserve_bank_cents", "cents"],
            ["grossAmount", "gross_cents", "cents"],
          ]),
          object("corporationTax", "npc_bounty_corporation_tax", [
            ["corporationID", "corporation_id", "int"], ["isNPC", "npc_corporation", "bool"], ["taxRate", "tax_rate", "real"],
            ["gross", "gross_cents", "cents"], ["tax", "tax_cents", "cents"], ["net", "net_cents", "cents"], ["credit", "credit", "bool"],
          ]),
          scalarCollection("npcTypes", "npc_bounty_type_counts", ["kill_count", "int"]),
          scalarCollection("sourceReferences", "npc_bounty_sources", ["source_reference_id", "int"], "array"),
          {
            property: "securityRecoveries", kind: "array", valueProperty: "modifier",
            // Keep the original modifier column and project entries with no recorded owner as numbers.
            fromLegacy: doc => `CASE WHEN json_type(${doc}, '$.modifier') = 'object'
              THEN ${doc} -> '$.modifier' ELSE ${doc} END`,
            toLegacy: doc => `CASE WHEN json_type(${doc}, '$.ownerID') IS NULL
              THEN ${doc} -> '$.modifier' ELSE ${doc} END`,
            node: {
              table: "npc_bounty_security_recoveries",
              fields: [["modifier", "modifier", "real"], npcSecurityRecoveryOwnerField],
            },
          },
        ],
      },
    },
  ]) + "CREATE INDEX npc_bounty_bucket_owner_due ON npc_bounty_buckets(character_id, payout_unix_ms);";
}

const targetFields = [
  ["targetID", "recorded_target_id", "int"], ["targetKind", "target_kind", "text"],
  ["corporationID", "corporation_id", "int"], ["allianceID", "alliance_id", "int"],
];

function playerBountySchema() {
  return nestedRecordSchema("playerBounties", [{
    when: "NEW.key = 'nextContributionID'", valueProperty: "value",
    node: { table: "player_bounty_contribution_allocator", fields: [["value", "next_id", "int"]] },
  }, ...numericGroupRoots("pools", "target_id", {
    table: "player_bounty_pools",
    fields: [...targetFields, ["bounty", "bounty_cents", "cents"], ["updatedAt", "updated_filetime", "filetimeWithLegacy"]],
  }), ...numericGroupRoots("contributions", "contribution_id", {
    table: "player_bounty_contributions",
    fields: [
      ...targetFields, ["contributionID", "recorded_contribution_id", "int"], ["contributorID", "contributor_id", "int"],
      ["amount", "amount_cents", "cents"], ["createdAt", "created_filetime", "filetimeWithLegacy"],
    ],
  }), ...groupedRecordRoots("hunterStats", {
    table: "player_bounty_hunter_scopes",
    fields: [],
    constraints: ["scope TEXT GENERATED ALWAYS AS (substr(legacy_key, 13)) STORED UNIQUE"],
    children: [{
      property: "hunters", kind: "map",
      node: {
        table: "player_bounty_hunter_stats",
        fields: [
          ["bountyHunterID", "hunter_id", "int"], ["ownerID", "legacy_owner_id", "int"], ["ownerKind", "owner_kind", "text"],
          ["corporationID", "corporation_id", "int"], ["allianceID", "alliance_id", "int"],
          ["bountiesClaimed", "claimed_cents", "cents"], ["numberOfKills", "kill_count", "int"],
          ["updatedAt", "updated_filetime", "filetimeWithLegacy"],
        ],
      },
    }],
  }, "hunters"), ...groupedRecordRoots("payoutsByID", {
    table: "player_bounty_payouts",
    fields: [
      ["payoutID", "payout_id", "text"], ["status", "status", "text"], ["hunterCharacterID", "hunter_character_id", "int"],
      ["amount", "amount_cents", "cents"], ["lossValue", "loss_value_cents", "cents"], ["capAmount", "cap_amount_cents", "cents"],
      ["ownerID2", "secondary_owner_id", "int"], ["referenceID", "reference_id", "int"], ["commandID", "command_id", "text"],
      ["claimFingerprint", "claim_fingerprint", "text"], ["createdAt", "created_filetime", "filetimeWithLegacy"],
      ["paidAt", "paid_filetime", "filetimeWithLegacy"],
    ],
    constraints: ["UNIQUE (payout_id)"],
    children: [{
      property: "allocations", kind: "array",
      node: { table: "player_bounty_payout_allocations", fields: [["targetID", "target_id", "int"], ["amount", "amount_cents", "cents"]] },
    }],
  })]);
}

module.exports = {
  bountySchemas: { playerBounties: playerBountySchema, pendingNpcBounties: npcBountySchema },
  npcSecurityRecoveryOwnerField,
};
