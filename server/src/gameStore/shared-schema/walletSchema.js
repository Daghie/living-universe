// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { digestPlan, nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

const CORPORATION_MAIN_RESERVE_COLUMN = "automatic_main_reserve_json";

const journalFields = [
  ["transactionID", "transaction_id", "int"],
  ["transactionDate", "transaction_filetime", "decimal"],
  ["accountKey", "wallet_division", "int"],
  ["entryTypeID", "entry_type_id", "int"],
  ["ownerID1", "first_owner_id", "int"],
  ["ownerID2", "second_owner_id", "int"],
  ["referenceID", "reference_id", "int"],
  ["amount", "amount_cents", "cents"],
  ["balance", "balance_cents", "cents"],
  ["currency", "currency_id", "int"],
  ["sortValue", "sort_value", "int"],
  ["description", "description", "text"],
];

function walletAdjustmentResult(property, prefix) {
  return object(property, `${prefix}_wallet_results`, [
    ["success", "success", "bool"], ["duplicate", "duplicate", "bool"], ["fingerprintMismatch", "fingerprint_mismatch", "bool"],
    ["previousBalance", "previous_balance_cents", "cents"], ["delta", "delta_cents", "cents"], ["capped", "capped", "bool"],
    ["errorMsg", "error", "text"], ["skipped", "skipped", "bool"],
  ], [
    object("journalEntry", `${prefix}_character_debit_journal`, journalFields),
    object("data", `${prefix}_wallet_result_data`, [
      ["characterID", "character_id", "int"], ["corporationID", "corporation_id", "int"], ["accountKey", "wallet_division", "int"],
      ["balance", "balance_cents", "cents"], ["delta", "delta_cents", "cents"], ["balanceChange", "balance_change_cents", "cents"],
      ["aurBalance", "aur_balance", "real"], ["plexBalance", "plex_balance", "int"],
      // Living Universe stand-in wallet legs (syntheticPilotStandIn.js): previous balance and the synthetic / duplicate marks.
      ["previousBalance", "previous_balance", "real"], ["synthetic", "synthetic", "bool"], ["duplicate", "duplicate", "bool"], // real: the stand-in balance is not rounded to cents
    ], [object("journalEntry", `${prefix}_corporation_debit_journal`, journalFields)]),
  ]);
}

const marketFields = [
  ["transactionID", "transaction_id", "int"],
  ["transactionDate", "transaction_filetime", "decimal"],
  ["typeID", "type_id", "int"],
  ["quantity", "quantity", "int"],
  ["price", "unit_price", "real"],
  ["stationID", "station_id", "int"],
  ["locationID", "location_id", "int"],
  ["buyerID", "buyer_id", "int"],
  ["sellerID", "seller_id", "int"],
  ["clientID", "client_id", "int"],
  ["accountID", "account_id", "int"],
  ["buyerAccountID", "buyer_account_id", "int"],
  ["sellerAccountID", "seller_account_id", "int"],
  ["keyID", "key_id", "int"],
  ["journalRefID", "journal_reference_id", "int"],
  ["journal_ref_id", "legacy_journal_reference_id", "int"],
];

const plexFields = [
  ["transactionID", "transaction_id", "int"],
  ["transactionDate", "transaction_filetime", "decimal"],
  ["amount", "amount_units", "int"],
  ["balance", "balance_units", "int"],
  ["categoryMessageID", "category_message_id", "int"],
  ["summaryMessageID", "summary_message_id", "int"],
  ["summaryText", "summary_text", "text"],
  ["reason", "reason", "text"],
];

const resultFields = [
  ["fingerprint", "fingerprint", "text"],
  ["result", "command_result_json", "json"],
];
const operationFields = [["idempotencyKey", "operation_key", "text"], ...resultFields];
const commandFields = [
  ["commandID", "command_id", "text"],
  ["commandType", "command_type", "text"],
  ["committedAt", "committed_at", "text"],
  ...resultFields,
];

function ledger(property, table, fields, kind = "array") {
  return { property, kind, node: { table, fields } };
}

// LU seam (port 261126.2): the corporation row is change-aware and its wallet divisions are saved member by
// member, receipts included (nestedRecordSql memberInPlaceChild; same plan as corporationRuntime), so one changed
// receipt rewrites that receipt's row only. Built once: the schema generator and the digest plan
// (subtreeDigests.js) must read the same nodes.
let roots = null;
function walletRoots() {
  if (!roots) roots = buildWalletRoots();
  return roots;
}

// What the store hashes for a corporation wallet row (see subtreeDigests.js).
function walletCorporationDigestPlan() {
  return { keyPrefix: "corporation:", plan: digestPlan(walletRoots()[1].node) };
}

function walletSchema() {
  return nestedRecordSchema("walletAuthorityState", walletRoots());
}

function buildWalletRoots() {
  const built = [{
    when: "substr(NEW.key, 1, 10) = 'character:'",
    node: {
      table: "character_wallets",
      fields: [
        ["characterID", "character_id", "int"],
        ["balance", "balance_cents", "cents"],
        ["aurBalance", "aur_balance", "real"],
        ["plexBalance", "plex_units", "int"],
        ["balanceChange", "balance_change_cents", "cents"],
      ],
      constraints: ["CHECK (character_id IS NOT NULL AND character_id > 0 AND legacy_key = 'character:' || character_id)"],
      children: [
        ledger("walletJournal", "character_wallet_journal", journalFields),
        ledger("marketTransactions", "character_market_transactions", marketFields),
        ledger("plexVaultTransactions", "character_plex_transactions", plexFields),
        ledger("walletOperationReceipts", "character_wallet_operations", operationFields),
        ledger("walletAuthorityReceipts", "character_wallet_commands", commandFields),
        // These are distinct replay namespaces with independently maintained limits.
        ...[
          ["nodeGraph", "nodegraph"],
          ["incursion", "incursion"],
          ["observatoryFlashpoint", "flashpoint"],
          ["freelance", "freelance"],
          ["contract", "contract"],
          ["campaign", "campaign"],
          ["discovery", "discovery"],
          ["achievement", "achievement"],
        ].map(([source, name]) => ledger(`${source}WalletReceipts`, `wallet_${name}_receipts`, operationFields, "map")),
      ],
    },
  }, {
    when: "substr(NEW.key, 1, 12) = 'corporation:'",
    node: {
      table: "corporation_wallet_owners",
      fields: [["corporationID", "corporation_id", "int"]],
      constraints: ["CHECK (corporation_id IS NOT NULL AND corporation_id > 0 AND legacy_key = 'corporation:' || corporation_id)"],
      children: [{
        property: "wallet",
        kind: "object",
        node: {
          table: "corporation_wallets",
          fields: [["billBalance", "bill_balance_cents", "cents"], ["lpBalance", "loyalty_points", "int"]],
          trailingFields: [["automaticMainReserve", CORPORATION_MAIN_RESERVE_COLUMN, "json"]],
          children: [
            ledger("authorityReceipts", "corporation_wallet_commands", commandFields),
            // LU: wallet.operationsByID (corpWalletState.applyCorporationWalletOperation)
            // is not a stock property; the strict wallet record refused it. One JSON
            // value per operation key keeps the LU shape whole and lets LU grow an
            // operation's fields without a schema change.
            scalarCollection("operationsByID", "corporation_wallet_operations", "operation_json", "map", "json"),
            {
              property: "divisions",
              kind: "map",
              node: {
                table: "corporation_wallet_divisions",
                fields: [["key", "division_key", "int"], ["balance", "balance_cents", "cents"]],
                constraints: ["CHECK (division_key IS NULL OR member_key = CAST(division_key AS TEXT))"],
                children: [
                  ledger("journal", "corporation_wallet_journal", journalFields),
                  ledger("transactions", "corporation_wallet_legacy_transactions", journalFields),
                  ledger("marketTransactions", "corporation_market_transactions", marketFields),
                  ledger("adjustmentReceipts", "corporation_wallet_adjustment_receipts", resultFields, "map"),
                  ledger("nodeGraphRewardReceipts", "corporation_wallet_nodegraph_receipts", [
                    ["amount", "amount_cents", "cents"], ["data", "result_json", "json"],
                  ], "map"),
                ],
              },
            },
          ],
        },
      }],
    },
  }];
  const divisions = built[1].node.children[0].node.children.find(({ property }) => property === "divisions");
  divisions.memberDigests = true;
  divisions.memberChildren = ["adjustmentReceipts", "nodeGraphRewardReceipts"];
  built[1].changeAware = true;
  return built;
}

module.exports = {
  walletSchema, walletCorporationDigestPlan, journalFields, marketFields, plexFields, walletAdjustmentResult,
  resultFields, commandFields, CORPORATION_MAIN_RESERVE_COLUMN,
};
