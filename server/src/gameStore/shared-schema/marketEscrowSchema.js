// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { createTable, validateRecord, writeFields, project } = require("./recordSql");

// Source property, persisted column, storage codec. The property mask keeps
// absence distinct from an explicit null without duplicating the source row.
const escrowFields = [
  ["escrowType", "escrow_type", "text"],
  ["escrowState", "escrow_state", "text"],
  ["ownerId", "actor_character_id", "int"],
  ["isCorp", "is_corporate", "bool"],
  ["walletOwnerId", "wallet_owner_id", "int"],
  ["accountKey", "wallet_division", "int"],
  ["typeId", "type_id", "int"],
  ["stationId", "station_id", "int"],
  ["sourceOwnerId", "return_owner_id", "int"],
  ["sourceLocationId", "return_location_id", "int"],
  ["sourceFlagId", "return_flag_id", "int"],
  ["escrowLocationID", "custody_location_id", "int"],
  ["remainingQuantity", "remaining_quantity", "int"],
  ["price", "quoted_price", "real"],
  ["escrowAmount", "reserved_isk_cents", "cents"],
  ["durationDays", "duration_days", "int"],
  ["issuedAt", "issued_at", "text"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
  ["fillAttemptSequence", "fill_attempt_sequence", "int"],
  ["pendingFill", "pending_fill_kind", "object"],
  ["terminalSettlementHold", "terminal_hold_kind", "object"],
];

const fillFields = [
  ["schemaVersion", "payload_version", "int"],
  ["direction", "direction", "text"],
  ["sagaID", "saga_id", "int"],
  ["anchorOrderID", "anchor_key", "text"],
  ["operationKey", "operation_key", "text"],
  ["status", "status", "text"],
  ["attempt", "attempt", "int"],
  ["orderID", "market_order_id", "decimal"],
  ["crossingOrderID", "crossing_order_id", "decimal"],
  ["sourceOrderID", "source_order_id", "int"],
  ["buyerCharacterID", "buyer_character_id", "int"],
  ["buyerWalletID", "buyer_wallet_id", "int"],
  ["buyerIsCorp", "buyer_is_corporate", "bool"],
  ["buyerAccountKey", "buyer_wallet_division", "int"],
  ["sellerCharacterID", "seller_character_id", "int"],
  ["sellerWalletID", "seller_wallet_id", "int"],
  ["sellerIsCorp", "seller_is_corporate", "bool"],
  ["sellerAccountKey", "seller_wallet_division", "int"],
  ["destinationStationID", "destination_station_id", "int"],
  ["typeID", "type_id", "int"],
  ["stationMarketOwnerID", "station_market_owner_id", "int"],
  ["tradedQuantity", "traded_quantity", "int"],
  ["fillableQuantity", "fillable_quantity", "int"],
  ["availableQuantity", "available_quantity", "int"],
  ["crossingAvailableQuantity", "crossing_available_quantity", "int"],
  ["orderPrice", "quoted_price", "real"],
  ["crossingOrderPrice", "crossing_quoted_price", "real"],
  ["grossCost", "gross_cost_cents", "cents"],
  ["grossAmount", "gross_amount_cents", "cents"],
  ["salesTax", "sales_tax_cents", "cents"],
  ["priceImprovementRefund", "price_improvement_refund_cents", "cents"],
  ["chargeBuyerWallet", "charge_buyer_wallet", "bool"],
  ["buyerDebited", "buyer_debited", "bool"],
  ["sellerCredited", "seller_credited", "bool"],
  ["taxDebited", "tax_debited", "bool"],
  ["priceImprovementRefunded", "price_improvement_refunded", "bool"],
  ["daemonAttempted", "daemon_attempted", "bool"],
  ["crossingDaemonAttempted", "crossing_daemon_attempted", "bool"],
  ["fillResponse", "daemon_response_json", "json"],
  ["crossingFillResponse", "crossing_daemon_response_json", "json"],
  ["delivered", "delivered", "bool"],
  ["deliveryChanges", "delivery_changes_json", "json"],
  ["itemLegs", "item_legs_kind", "array"],
  ["achievementContributionsRecorded", "achievement_contributions_recorded", "bool"],
  ["createdAt", "created_at", "text"],
  ["updatedAt", "updated_at", "text"],
  // Living Universe additions (port 261126.2, marketProxyService faction purchases / procurement sagas). The saga row
  // is closed-shape, and recovery (recoverPendingSeedMarketFillSagas) re-reads these from the stored saga, so they are columns.
  ["factionTradeID", "faction_trade_id", "jsonScalar"],
  ["factionBidTradeID", "faction_bid_trade_id", "jsonScalar"],
  ["buyerFactionID", "buyer_faction_id", "jsonScalar"],
  ["orderSource", "order_source", "jsonScalar"],
  ["keepRemaining", "keep_remaining", "jsonScalar"],
  ["factionAnchor", "faction_anchor_json", "json"],
  ["factionCompleted", "faction_completed", "bool"],
  ["livingEconomySettled", "living_economy_settled", "bool"],
  ["settlementRetryWarned", "settlement_retry_warned", "bool"],
  ["refusalReason", "refusal_reason", "jsonScalar"],
  ["refusalDetail", "refusal_detail", "jsonScalar"],
  ["terminalReason", "terminal_reason", "jsonScalar"],
  ["sellerMarketTransactionID", "seller_market_transaction_id", "jsonScalar"],
  // Stock sagas also write these onto pendingFill (stock marketProxyService.js initialOrderBrokerFee*), but the stock fill whitelist lacks them.
  ["initialOrderBrokerFee", "initial_order_broker_fee_json", "json"], // an OBJECT: amount, securityTaxAmount, payer{id,isCorp,accountKey}, side, stationID, ...
  ["initialOrderBrokerFeeDebited", "initial_order_broker_fee_debited", "bool"],
  ["initialOrderSecurityTaxDebited", "initial_order_security_tax_debited", "bool"],
];

const itemFields = [
  ["sourceItem", "source_item_snapshot_json", "json"],
  ["destinationItem", "destination_item_snapshot_json", "json"],
  ["quantity", "quantity", "int"],
  ["forwardKey", "forward_key", "text"],
  ["compensationKey", "compensation_key", "text"],
  ["reserveKey", "reserve_key", "text"],
  ["releaseKey", "release_key", "text"],
  ["consumeKey", "consume_key", "text"],
  ["changes", "changes_json", "json"],
  ["reserveChanges", "reserve_changes_json", "json"],
  ["compensated", "compensated", "bool"],
  ["reserved", "reserved", "bool"],
  ["released", "released", "bool"],
  ["consumed", "consumed", "bool"],
  ["restored", "restored", "bool"], // LU: compensation path sets leg.restored (marketProxyService.js)
];

const holdFields = [
  ["event", "event_json", "json"],
  ["error", "last_error", "text"],
  ["heldAt", "held_at", "text"],
];

const allocatorFields = [
  ["nextSagaID", "next_saga_id", "int"],
  ["idempotencyNamespace", "idempotency_namespace", "text"],
];

function marketEscrowSchema() {
  const fill = "NEW.json -> '$.pendingFill'";
  const fillObject = "json_type(NEW.json, '$.pendingFill') = 'object'";
  const hold = "NEW.json -> '$.terminalSettlementHold'";
  const holdObject = "json_type(NEW.json, '$.terminalSettlementHold') = 'object'";
  const itemRows = "FROM json_each(NEW.json, '$.pendingFill.itemLegs')";
  const itemArray = "json_type(NEW.json, '$.pendingFill.itemLegs') = 'array'";
  return `
${createTable("market_escrows", [
    "escrow_key TEXT PRIMARY KEY NOT NULL",
    "rust_order_id INTEGER GENERATED ALWAYS AS (CASE WHEN escrow_type <> 'seed-fill' THEN CAST(escrow_key AS INTEGER) END) STORED UNIQUE",
  ], escrowFields, [
    "CHECK (escrow_type IS NOT NULL AND escrow_type IN ('buy', 'sell', 'seed-fill'))",
    "CHECK (escrow_state IN ('placing', 'active'))",
    `CHECK (rust_order_id > 0 AND CAST(rust_order_id AS TEXT) = escrow_key AND escrow_type <> 'seed-fill'
      OR escrow_type = 'seed-fill' AND substr(escrow_key, 1, 10) = 'seed-fill-'
        AND CAST(substr(escrow_key, 11) AS INTEGER) > 0
        AND CAST(CAST(substr(escrow_key, 11) AS INTEGER) AS TEXT) = substr(escrow_key, 11))`,
  ])}
${createTable("market_fill_operations", ["escrow_key TEXT PRIMARY KEY NOT NULL REFERENCES market_escrows ON DELETE CASCADE"], fillFields, [
    "CHECK (payload_version IS NULL OR payload_version = 1)",
    // LU adds 'refused' (refuseSeedBuyFillSaga) and 'settled-orphan' (procurement orphan settle) to stock's two statuses.
    "CHECK (status IN ('forward', 'compensating', 'refused', 'settled-orphan'))",
    "UNIQUE (operation_key)",
  ])}
${createTable("market_fill_item_legs", [
    "escrow_key TEXT NOT NULL REFERENCES market_fill_operations ON DELETE CASCADE",
    "ordinal INTEGER NOT NULL CHECK (ordinal >= 0)",
  ], itemFields, ["PRIMARY KEY (escrow_key, ordinal)"])}
${createTable("market_terminal_holds", [
    "escrow_key TEXT PRIMARY KEY NOT NULL REFERENCES market_escrows ON DELETE CASCADE",
    "event_id INTEGER GENERATED ALWAYS AS (CAST(json_extract(event_json, '$.event_id') AS INTEGER)) STORED",
    "event_kind TEXT GENERATED ALWAYS AS (json_extract(event_json, '$.event_type')) STORED",
  ], holdFields, [
    "CHECK (event_id IS NULL OR event_id > 0 AND CAST(event_id AS TEXT) = CAST(json_extract(event_json, '$.event_id') AS TEXT))",
  ])}
${createTable("market_saga_allocator", ["singleton INTEGER PRIMARY KEY CHECK (singleton = 1)"], allocatorFields)}
CREATE INDEX market_fill_crossing_order ON market_fill_operations(crossing_order_id);
CREATE INDEX market_fill_source_order ON market_fill_operations(source_order_id);
CREATE INDEX market_terminal_event ON market_terminal_holds(event_id);

CREATE VIEW market_item_leg_legacy_rows AS
  SELECT escrow_key, ordinal, ${project(itemFields)} AS json FROM market_fill_item_legs;
CREATE VIEW market_fill_legacy_rows AS
  SELECT escrow_key, ${project(fillFields, {
    itemLegs: `json(CASE WHEN item_legs_kind = 'array' THEN (
      SELECT json_group_array(json(leg.json) ORDER BY leg.ordinal) FROM market_item_leg_legacy_rows AS leg
      WHERE leg.escrow_key = market_fill_operations.escrow_key
    ) END)`,
  })} AS json FROM market_fill_operations;
CREATE VIEW market_terminal_hold_legacy_rows AS
  SELECT escrow_key, ${project(holdFields)} AS json FROM market_terminal_holds;
CREATE VIEW marketEscrow AS
  SELECT escrow_key AS key, json_set(${project(escrowFields, {
    pendingFill: "json((SELECT json FROM market_fill_legacy_rows AS f WHERE f.escrow_key = market_escrows.escrow_key))",
    terminalSettlementHold: "json((SELECT json FROM market_terminal_hold_legacy_rows AS h WHERE h.escrow_key = market_escrows.escrow_key))",
  })}, '$.orderId', escrow_key) AS json FROM market_escrows
  UNION ALL SELECT '_meta', ${project(allocatorFields)} FROM market_saga_allocator;

CREATE TRIGGER market_escrow_allocator_write INSTEAD OF INSERT ON marketEscrow WHEN NEW.key = '_meta' BEGIN
  ${validateRecord(allocatorFields, "NEW.json", "market saga allocator")}
  DELETE FROM market_saga_allocator;
  INSERT INTO market_saga_allocator VALUES (1, ${writeFields(allocatorFields, "NEW.json")});
END;

CREATE TRIGGER market_escrow_write INSTEAD OF INSERT ON marketEscrow WHEN NEW.key IS NOT '_meta' BEGIN
  ${validateRecord(escrowFields, "NEW.json", "market escrow", "", "", ["orderId"])}
  SELECT CASE WHEN json_type(NEW.json, '$.orderId') IS NOT 'text'
    OR json_extract(NEW.json, '$.orderId') IS NOT NEW.key
    THEN RAISE(ABORT, 'Market escrow order ID disagrees with its row key') END;
  ${validateRecord(fillFields, fill, "market fill operation", "", fillObject)}
  ${validateRecord(itemFields, "value", "market fill item leg", itemRows, itemArray)}
  ${validateRecord(holdFields, hold, "market terminal hold", "", holdObject)}
  DELETE FROM market_escrows WHERE escrow_key = NEW.key;
  INSERT INTO market_escrows VALUES (NEW.key, ${writeFields(escrowFields, "NEW.json")});
  INSERT INTO market_fill_operations SELECT NEW.key, ${writeFields(fillFields, fill)} WHERE ${fillObject};
  INSERT INTO market_fill_item_legs SELECT NEW.key, key, ${writeFields(itemFields, "value")} ${itemRows} WHERE ${itemArray};
  INSERT INTO market_terminal_holds SELECT NEW.key, ${writeFields(holdFields, hold)} WHERE ${holdObject};
END;

CREATE TRIGGER market_escrow_remove INSTEAD OF DELETE ON marketEscrow BEGIN
  DELETE FROM market_escrows WHERE escrow_key = OLD.key;
  DELETE FROM market_saga_allocator WHERE OLD.key = '_meta';
END;
`;
}

module.exports = { marketEscrowSchema };
