// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");
const { inventoryChangeNode, inventorySnapshotNode } = require("./inventorySchema");
const { walletAdjustmentResult } = require("./walletSchema");

const contractID = ["contractID", "contract_id", "int"];
const ownerID = ["ownerID", "owner_id", "int"];
const itemID = ["itemID", "item_id", "int"];
const typeID = ["typeID", "type_id", "int"];
const quantity = ["quantity", "quantity", "int"];
const recordID = ["recordID", "record_id", "int"];
const forCorp = ["forCorp", "for_corporation", "bool"];
const walletDivision = ["accountKey", "wallet_division", "int"];
const operationID = ["operationID", "operation_id", "text"];
const priceFields = [
  ["price", "price_cents", "cents"], ["reward", "reward_cents", "cents"], ["collateral", "collateral_cents", "cents"],
];
const descriptionFields = [["title", "title", "text"], ["description", "description", "text"]];
const dateTerms = [["numDays", "duration_days", "int"], ["startStationID", "start_location_id", "int"], ["startStationDivision", "start_inventory_flag_id", "int"]];

function rows(property, table, fields, children = [], tuple = false) {
  return { property, kind: "array", node: { table, fields, children, tuple } };
}

function walletRef(property, table) {
  return object(property, table, [["kind", "owner_kind", "text"], ownerID, walletDivision]);
}

function snapshot(property, table) {
  return { property, kind: "object", node: inventorySnapshotNode(table) };
}

function changes(property, prefix) {
  return { property, kind: "array", node: inventoryChangeNode(prefix) };
}

const bidFields = [
  contractID, ["bidID", "bid_id", "int"], ["bidderID", "bidder_id", "int"], ["bidderCharacterID", "bidder_character_id", "int"],
  walletDivision, forCorp, ["amount", "amount_cents", "cents"], ["dateBid", "bid_filetime", "filetimeWithLegacy"],
];
const itemRowFields = [
  recordID, itemID, ["sourceItemID", "source_item_id", "int"], ["escrowItemID", "escrow_item_id", "int"],
  ["itemTypeID", "item_type_id", "int"], typeID, quantity, ["inCrate", "in_crate", "intOrBoolean"],
  ["parentID", "parent_item_id", "int"], ["flagID", "inventory_flag_id", "int"], ["copy", "copy_code", "intOrBoolean"],
  ["licensedProductionRunsRemaining", "licensed_runs_remaining", "int"], ["materialLevel", "material_level", "int"],
  ["productivityLevel", "productivity_level", "int"], ["damage", "damage", "real"],
];

function contractRecord(table) {
  return {
    table,
    fields: [
      contractID, ["type", "contract_type", "int"], ["status", "status_code", "int"], ["availability", "availability_code", "int"],
      ["issuerID", "issuer_character_id", "int"], ["issuerCorpID", "issuer_corporation_id", "int"], ["issuerOwnerID", "issuer_owner_id", "int"],
      forCorp, ["assigneeID", "assignee_id", "int"], ["acceptorID", "acceptor_id", "int"],
      ["acceptedByCharacterID", "accepting_character_id", "int"], ["acceptorWalletKey", "acceptor_wallet_division", "int"],
      ["dateIssued", "issued_filetime", "filetimeWithLegacy"], ["dateExpired", "expires_filetime", "filetimeWithLegacy"],
      ["dateAccepted", "accepted_filetime", "filetimeWithLegacy"], ["dateCompleted", "completed_filetime", "filetimeWithLegacy"],
      ...dateTerms, ["endStationID", "destination_location_id", "int"],
      ["startSolarSystemID", "start_solar_system_id", "int"], ["endSolarSystemID", "end_solar_system_id", "int"],
      ["startRegionID", "start_region_id", "int"], ["endRegionID", "end_region_id", "int"],
      ...priceFields, ...descriptionFields, ["volume", "volume_m3", "real"], ["escrowLocationID", "escrow_location_id", "int"],
      ["packageLocationID", "package_location_id", "int"], ["plasticWrapItemID", "package_item_id", "int"],
      ["rewardEscrow", "reserved_reward_cents", "cents"], ["collateralEscrow", "reserved_collateral_cents", "cents"],
      ["collateralCredited", "collateral_credited", "bool"], ["rewardPaid", "reward_paid", "bool"], ["packageDestroyed", "package_destroyed", "bool"],
      ["courierVolumeReconciliationVersion", "courier_volume_format_version", "int"],
      ["auctionAccountingLevel", "auction_accounting_skill_level", "int"], ["auctionBrokerFee", "auction_broker_fee_cents", "cents"],
      ["auctionDeposit", "auction_deposit_cents", "cents"], ["auctionFeesPaid", "auction_fees_paid", "bool"],
      ["auctionSalesTax", "auction_sales_tax_cents", "cents"], ["auctionDepositReturned", "auction_deposit_returned", "bool"],
      ["auctionEnded", "auction_ended", "bool"], ["auctionIssuerClaimed", "auction_issuer_claimed", "bool"],
      ["auctionWinnerClaimed", "auction_winner_claimed", "bool"], ["auctionVersion", "auction_version", "int"],
      ["nextBidID", "next_bid_id", "int"], ["lastAuctionOperationID", "last_auction_operation_id", "text"],
      ["createdAtMs", "created_unix_ms", "int"], ["updatedAtMs", "updated_unix_ms", "int"],
    ],
    children: [
      walletRef("issuerWallet", `${table}_issuer_wallets`), walletRef("acceptorWallet", `${table}_acceptor_wallets`),
      rows("items", `${table}_items`, itemRowFields),
      rows("packageItems", `${table}_package_items`, [itemID, ["itemTypeID", "item_type_id", "int"], quantity]),
      rows("bids", `${table}_bids`, bidFields, [walletRef("wallet", `${table}_bid_wallets`)]),
      rows("auctionEscrowContents", `${table}_auction_escrow_contents`, [
        itemID, ownerID, typeID, quantity, ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"],
      ]),
    ],
  };
}

function contractRuntimeSchema() {
  return nestedRecordSchema("contractRuntime", [{
    when: "NEW.key = '_meta'",
    node: { table: "contract_metadata", fields: [["version", "format_version", "int"], ["nextContractID", "next_contract_id", "int"]] },
  }, {
    when: "NEW.key <> '_meta'",
    node: {
      ...contractRecord("contracts"),
      constraints: [
        "contract_key INTEGER GENERATED ALWAYS AS (CAST(legacy_key AS INTEGER)) STORED UNIQUE",
        "CHECK (contract_key BETWEEN 1 AND 9007199254740991 AND legacy_key = CAST(contract_key AS TEXT))",
      ],
    },
  }]);
}

function contractRequest() {
  return object("info", "contract_creation_requests", [
    ["contractType", "contract_type", "int"], ["isPrivate", "private", "bool"], ["assignedToID", "assigned_to_id", "int"],
    ["minutesExpire", "expiry_minutes", "int"], ["destinationID", "destination_id", "int"], ...dateTerms, ...priceFields, ...descriptionFields,
    forCorp, ["multiContract", "multi_contract", "bool"],
  ], [
    rows("itemList", "contract_creation_offered_items", [itemID, quantity], [], true),
    rows("requestItemTypeList", "contract_creation_requested_types", [typeID, quantity], [], true),
  ]);
}

const textLegID = ["legID", "leg_id", "text"];
const eitherLegID = ["legID", "leg_id", "intOrText"];
const staging = [
  ["stageKey", "stage_key", "text"], ["returnKey", "return_key", "text"],
  ["staged", "staged", "bool"], ["returned", "returned", "bool"],
];
const transfer = [["transferKey", "transfer_key", "text"], ["transferred", "transferred", "bool"]];
const delivery = [["deliverKey", "deliver_key", "text"], ["delivered", "delivered", "bool"]];

function contents(prefix) {
  return rows("contentLegs", `${prefix}_content_legs`, [textLegID, ...transfer], [
    snapshot("item", `${prefix}_content_items`), changes("changes", `${prefix}_content`),
  ]);
}

function settlementPayload() {
  return object("payload", "contract_settlement_payloads", [
    operationID, ownerID, ["rejectionError", "rejection_error", "text"],
    ["rewardDebitCommandID", "reward_debit_command_id", "text"], ["rewardRefundCommandID", "reward_refund_command_id", "text"],
    ["rewardApplied", "reward_applied", "bool"], ["rewardRefunded", "reward_refunded", "bool"],
    ["acceptForCorp", "accept_for_corporation", "bool"], ["acceptorID", "acceptor_id", "int"], ["acceptorOwnerID", "acceptor_owner_id", "int"],
    ["acceptedAt", "accepted_filetime", "filetimeWithLegacy"], ["completedAt", "completed_filetime", "filetimeWithLegacy"],
    ["operation", "terminal_operation", "text"], ["actorCharacterID", "actor_character_id", "int"], ["actorSide", "actor_side", "text"],
    ["expectedVersion", "expected_auction_version", "int"], ["side", "auction_claim_side", "text"], ["buyout", "buyout", "bool"],
    ["expiresAfterBid", "expires_after_bid_filetime", "filetimeWithLegacy"], ["salesTax", "sales_tax_cents", "cents"],
    ["packageDestroyed", "package_destroyed", "bool"],
  ], [
    contractRequest(),
    { property: "baseRecord", kind: "object", node: contractRecord("contract_creation_records") },
    { property: "contract", kind: "object", node: contractRecord("contract_original_records") },
    walletRef("issuerWalletRef", "contract_creation_wallets"),
    walletRef("acceptorWalletRef", "contract_acceptance_wallets"),
    object("bid", "contract_settlement_bids", bidFields, [walletRef("wallet", "contract_settlement_bid_wallets")]),
    object("previousBid", "contract_settlement_previous_bids", bidFields, [walletRef("wallet", "contract_settlement_previous_bid_wallets")]),
    walletAdjustmentResult("rewardResult", "contract_reward"),
    rows("walletLegs", "contract_wallet_legs", [
      textLegID, ["delta", "amount_cents", "cents"], ["counterpartyID", "counterparty_id", "int"],
      ["description", "description", "text"], ["commandID", "command_id", "text"], ["reverseCommandID", "reverse_command_id", "text"],
      ["baseCommandID", "base_command_id", "text"], ["creditAttempt", "credit_attempt", "int"],
      ["applied", "applied", "bool"], ["reversed", "reversed", "bool"],
    ], [
      walletRef("ref", "contract_wallet_references"), walletAdjustmentResult("result", "contract_wallet_leg"),
      object("journal", "contract_wallet_journal_terms", [["entryTypeID", "entry_type_id", "int"], ["ownerID1", "first_owner_id", "int"]]),
    ]),
    rows("itemLegs", "contract_custody_legs", [
      eitherLegID, recordID, quantity, ...staging, ...transfer,
      ["destinationOwnerID", "destination_owner_id", "int"], ["destinationLocationID", "destination_location_id", "int"],
      ["destinationFlagID", "destination_flag_id", "int"], ["reason", "reason", "text"],
    ], [
      snapshot("item", "contract_custody_items"), snapshot("sourceItem", "contract_custody_sources"),
      snapshot("escrowItem", "contract_custody_escrow_items"), snapshot("deliveredItem", "contract_custody_delivered_items"),
      changes("changes", "contract_custody"), contents("contract_custody"),
    ]),
    rows("requestedLegs", "contract_requested_item_legs", [
      textLegID, ["requestedRecordID", "requested_record_id", "int"], quantity, ...staging, ...delivery,
    ], [
      snapshot("sourceItem", "contract_requested_sources"), snapshot("escrowItem", "contract_requested_escrow_items"),
      snapshot("deliveredItem", "contract_requested_delivered_items"), changes("stageChanges", "contract_requested_stage"),
      changes("deliverChanges", "contract_requested_delivery"), contents("contract_requested"),
    ]),
    rows("offeredLegs", "contract_offered_item_legs", [textLegID, recordID, ...delivery], [
      object("row", "contract_offered_item_rows", itemRowFields), snapshot("item", "contract_offered_items"),
      snapshot("deliveredItem", "contract_offered_delivered_items"), changes("deliverChanges", "contract_offered_delivery"),
      contents("contract_offered"),
    ]),
    rows("destroyLegs", "contract_lost_package_item_legs", [
      textLegID, ["escrowRootItemID", "escrow_root_item_id", "int"], ["destroyKey", "destroy_key", "text"], ["destroyed", "destroyed", "bool"],
    ], [snapshot("item", "contract_lost_package_items"), changes("changes", "contract_lost_package")]),
    object("wrapLeg", "contract_package_legs", [
      ["createKey", "create_key", "text"], ["removeKey", "remove_key", "text"], ...transfer,
      ["created", "created", "bool"], ["removed", "removed", "bool"], ["plasticWrapEncoding", "plastic_wrap_encoding", "int"],
    ], [
      snapshot("item", "contract_package_sources"), snapshot("wrapItem", "contract_package_created_items"),
      snapshot("deliveredItem", "contract_package_delivered_items"), changes("changes", "contract_package"),
    ]),
  ]);
}

function contractSettlementSchema() {
  return nestedRecordSchema("contractSettlements", [{
    when: "NEW.key = 'version'", valueProperty: "value",
    node: { table: "contract_settlement_metadata", fields: [["value", "format_version", "int"]] },
  }, ...numericGroupRoots("byContractID", "contract_key", {
    table: "contract_settlements",
    fields: [
      contractID, operationID, ["kind", "kind", "text"], ["requestFingerprint", "request_fingerprint", "text"],
      ["createdAt", "created_at_iso", "text"],
    ],
    children: [settlementPayload()],
  })]);
}

module.exports = { contractSchemas: { contractRuntime: contractRuntimeSchema, contractSettlements: contractSettlementSchema } };
