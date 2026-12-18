// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { object } = require("./inventorySpaceSchema");

const extensions = {
  table: "store_state_documents",
  values: "store_state_values",
  view: "storeStateDocumentJson",
  filetimeMembers: ["dateTime", "expireDateTime", "expiryFileTime", "fromFileTime", "lastModifiedFileTime",
    "omegaExpiryFileTime", "previousExpiryFileTime"],
};
const int = (property, column) => [property, column, "int"];
const text = (property, column) => [property, column, "text"];
const bool = (property, column) => [property, column, "bool"];
const filetime = (property, column) => [property, column, "filetimeWithLegacy"];

const version = int("version", "format_version");
const accountID = int("accountID", "account_id");
const characterID = int("characterID", "character_id");
const typeID = int("typeID", "type_id");
const quantity = int("quantity", "quantity");
const tokenID = int("tokenID", "token_id");
const name = text("name", "name");
const description = text("description", "description");
const state = text("state", "state");
const createdAt = text("createdAt", "created_at_iso");
const completedAt = text("completedAt", "completed_at_iso");
const updatedAt = text("updatedAt", "updated_at_iso");
const fingerprint = text("fingerprint", "fingerprint");
const expiry = filetime("expiryFileTime", "expiry_filetime");
const lastModified = filetime("lastModifiedFileTime", "modified_filetime");
const storeOfferID = text("storeOfferID", "store_offer_id");
const imageURL = text("imageUrl", "image_url");
const id = text("id", "record_id");
const kind = text("kind", "kind");

function node(table, fields, children = []) {
  return { table, fields, children, extensions };
}

function child(kind, property, table, fields, children = []) {
  return { kind, property, node: node(table, fields, children) };
}

function root(property, definition, valueProperty) {
  return { when: `NEW.key = '${property}'`, node: definition, valueProperty };
}

function collectionRoot(property, table, collection) {
  return root(property, { table, fields: [], children: [collection] }, property);
}

function fragment(kind, property, table) {
  return { kind, property, node: { table, fragment: extensions } };
}

function tags(prefix) {
  return scalarCollection("tags", prefix + "_tags", "tag", "array", "text");
}

function preview(prefix) {
  return child("object", "preview", prefix + "_preview", [
    text("imageMode", "image_mode"), text("accent", "accent"), text("secondary", "secondary"),
    text("foreground", "foreground"), text("badge", "badge"), text("title", "title"), text("subtitle", "subtitle"),
  ]);
}

const fulfillmentFields = [kind, typeID, quantity, int("durationDays", "duration_days"), int("slotCount", "slot_count"),
  int("points", "skill_points"), int("plexAmount", "plex_amount")];

function fulfillment(prefix) {
  return child("object", "fulfillment", prefix + "_fulfillment", fulfillmentFields, [
    child("array", "grants", prefix + "_grant_steps", fulfillmentFields, [
      // A bundle may itself contain bundles. The typed document keeps their
      // ordered command tree without limiting supported nesting.
      fragment("array", "grants", prefix + "_nested_grants"),
    ]),
  ]);
}

function catalogStore() {
  const table = "store_catalogues";
  const offer = "store_legacy_offers";
  return child("map", "stores", table, [int("storeID", "store_id"), name], [
    child("array", "categories", table + "_categories", [int("id", "category_id"), name, text("href", "href")], [
      child("object", "parent", table + "_category_parents", [int("id", "category_id")]), tags(table + "_category"),
    ]),
    child("array", "products", table + "_products", [int("id", "product_id"), name, text("href", "href")]),
    child("array", "offers", offer, [
      int("id", "legacy_offer_id"), storeOfferID, name, description, text("href", "href"), imageURL,
      bool("canPurchase", "can_purchase"), bool("singlePurchase", "single_purchase"),
    ], [
      child("array", "offerPricings", offer + "_prices", [
        text("currency", "currency"), ["price", "quoted_price", "real"], ["basePrice", "base_price", "real"],
      ]),
      child("array", "products", offer + "_products", [
        int("id", "product_id"), int("typeId", "type_id"), quantity, text("productName", "product_name"), imageURL,
      ]),
      child("array", "categories", offer + "_categories", [int("id", "category_id")]),
      tags(offer), preview(offer), fulfillment(offer),
    ]),
  ]);
}

function newEdenStoreSchema() {
  const offer = "store_public_offers";
  const fast = "store_fast_checkout_offers";
  return typedStateDocumentSchema(extensions) + nestedRecordSchema("newEdenStore", [
    root("meta", node("store_catalogue_metadata", [version, description, updatedAt, text("seedProfile", "seed_profile")])),
    root("config", node("store_configuration", [
      bool("enabled", "enabled"), bool("fastCheckoutEnabled", "fast_checkout_enabled"),
      bool("fakeCashPurchasesEnabled", "test_cash_purchases"), text("fakeFastCheckoutResponse", "test_checkout_response"),
      bool("fakeChinaFunnelEnabled", "test_china_funnel"), text("fakeBuyPlexOfferUrl", "test_plex_offer_url"),
      bool("useShellExecuteToBuyPlexOffer", "open_plex_offer_in_shell"), int("centsPerPlex", "cents_per_plex"),
      int("defaultCashTaxRatePoints", "default_cash_tax_rate_points"), int("editorPort", "editor_port"),
      int("purchaseLogLimit", "purchase_log_limit"),
    ])),
    collectionRoot("stores", "store_catalogue_collection", catalogStore()),
    collectionRoot("publicOffers", "store_public_offer_collection",
      child("map", "publicOffers", offer, [
        storeOfferID, name, description, imageURL, int("plexPriceInCents", "plex_price_cents"),
        text("currencyCode", "currency"), int("currencyAmountInCents", "currency_amount_cents"),
      ], [
        tags(offer), preview(offer), fulfillment(offer),
        child("object", "source", offer + "_sources", [kind, text("observedAt", "observed_at_iso"), text("url", "url")]),
      ])),
    root("fastCheckout", node("store_fast_checkout", [], [
      child("array", "offers", fast, [
        int("id", "checkout_offer_id"), storeOfferID, name, ["price", "price_cents", "cents"], text("currency", "currency"),
        quantity, int("baseQuantity", "base_quantity"), imageURL,
      ], [tags(fast), preview(fast)]),
      child("map", "tokensByID", "store_test_payment_tokens", [tokenID], [
        child("object", "creditCard", "store_test_payment_cards", [text("alias", "alias"), text("expiry", "expiry_label")]),
      ]),
    ])),
  ]) + `
CREATE INDEX store_legacy_offers_by_offer ON store_legacy_offers(legacy_offer_id, store_offer_id);
CREATE INDEX store_public_offers_by_offer ON store_public_offers(store_offer_id);
`;
}

function token(kind, property, prefix) {
  return child(kind, property, prefix, [
    tokenID, int("massTokenID", "mass_token_id"), typeID, quantity, int("stationID", "station_id"),
    filetime("dateTime", "issued_filetime"), filetime("expireDateTime", "expiry_filetime"), text("label", "label"), description,
    int("blueprintRuns", "blueprint_runs"), int("blueprintMaterialLevel", "material_level"),
    int("blueprintProductivityLevel", "productivity_level"), bool("soulbound", "soulbound"), bool("available", "available"),
    int("addedByContext", "added_by_context"),
  ], [
    child("object", "campaignGrant", prefix + "_campaign_grants", [
      text("grantID", "grant_id"), int("campaignID", "campaign_id"), version, text("injection", "injection"),
      int("injectionEndsAtMs", "injection_ends_unix_ms"),
    ]),
    child("object", "projectDiscoveryGrant", prefix + "_discovery_grants", [text("grantID", "grant_id"), version]),
  ]);
}

function license() {
  const revision = int("revision", "revision");
  return child("object", "licenseLifecycle", "store_omega_licenses", [version, revision, expiry, lastModified, bool("active", "active")], [
    child("array", "outbox", "store_license_outbox", [
      revision, kind, text("licenseType", "license_type"), filetime("previousExpiryFileTime", "previous_expiry_filetime"),
      bool("previousActive", "was_active"), expiry, lastModified,
    ]),
    child("array", "history", "store_omega_training_history", [filetime("fromFileTime", "from_filetime"), expiry]),
  ]);
}

function rewardResult(property, prefix) {
  return child("object", property, prefix, [
    int("skillpoints", "skill_points"), ["isk", "isk_cents", "cents"],
  ], [token("array", "tokens", prefix + "_tokens")]);
}

function crate(property, prefix) {
  return child("map", property, prefix, [
    id, state, accountID, characterID, int("crateID", "crate_item_id"), int("crateTypeID", "crate_type_id"),
    int("sequence", "sequence"), int("initialQuantity", "initial_quantity"), int("locationID", "location_id"),
    int("flagID", "flag_id"), int("atMs", "accepted_unix_ms"), text("selectionPolicy", "selection_policy"),
  ], [
    child("array", "entries", prefix + "_contents", [typeID, quantity, int("singleton", "singleton"),
      int("blueprintRuns", "blueprint_runs"), int("materialEfficiency", "material_efficiency"), int("timeEfficiency", "time_efficiency")]),
    rewardResult("result", prefix + "_results"),
  ]);
}

function mctActivations() {
  return child("object", "mctCertificateActivations", "store_mct_journals", [int("nextSequence", "next_sequence")], [
    child("map", "operations", "store_mct_activations", [
      id, state, accountID, characterID, int("sequence", "sequence"), int("itemID", "item_id"), typeID,
      int("locationID", "location_id"), int("flagID", "flag_id"), ["slot", "training_slot", "intOrText"],
      int("days", "granted_days"), text("requestScope", "request_scope"), fingerprint, text("errorMsg", "error"),
    ], [
      scalarCollection("requestScopes", "store_mct_activation_scopes", "scope_key", "array", "text"),
      child("object", "result", "store_mct_activation_results", [int("slot", "training_slot"), expiry]),
    ]),
  ]);
}

function loginProgress() {
  return [
    child("object", "dailyLoginCampaign", "store_daily_login", [int("day", "day"), text("lastClaimReset", "last_claim_date")]),
    child("object", "gallenteElectionLogin", "store_election_login", [
      int("campaignID", "campaign_id"), int("lastTokenID", "last_token_id"),
    ], [scalarCollection("history", "store_election_login_history", "grade", "map", "int")]),
    child("map", "loginCampaignProgress", "store_login_campaign_progress", [
      int("day", "day"), int("lastOrdinal", "last_ordinal"), fingerprint,
    ], [
      scalarCollection("history", "store_login_campaign_history", "grade", "map", "int"),
      child("object", "eligibility", "store_login_campaign_eligibility", [bool("eligible", "eligible"), text("source", "source")]),
    ]),
  ];
}

function accountRecords() {
  return numericGroupRoots("accounts", "account_id", node("store_account_state", [
    filetime("omegaExpiryFileTime", "omega_expiry_filetime"), int("campaignTokenSequence", "token_sequence"), updatedAt,
  ], [
    scalarCollection("multiCharacterTrainingSlots", "store_training_slots", "expiry_filetime", "map", "filetimeWithLegacy"),
    token("array", "redeemTokens", "store_redeem_tokens"), license(),
    child("map", "campaignTrailRewards", "store_campaign_trail_receipts", [tokenID, typeID]),
    child("map", "rewardTokenReceipts", "store_reward_token_receipts", [
      tokenID, typeID, characterID, quantity, int("blueprintRuns", "blueprint_runs"), int("grantedAtMs", "granted_unix_ms"),
    ]),
    ...loginProgress(),
    child("map", "campaignRedemptions", "store_campaign_redemptions", [
      id, state, accountID, characterID, int("destinationID", "destination_id"), int("attempt", "attempt"),
    ], [token("object", "token", "store_campaign_redemption_tokens"), rewardResult("result", "store_campaign_redemption_results")]),
    mctActivations(), crate("careerCrateOpenings", "store_career_crate_openings"),
    crate("visionsCrateOpenings", "store_visions_crate_openings"),
    child("object", "loginMilestone", "store_login_milestones", [
      int("onlineMilliseconds", "online_ms"), bool("achieved", "achieved"), bool("claimed", "claimed"),
    ]),
    child("array", "fulfillmentReceipts", "store_account_fulfillment_receipts", [
      text("idempotencyKey", "idempotency_key"), fingerprint, completedAt,
    ], [fulfillmentResult("result", "store_account_receipt_result")]),
  ]));
}

const offerID = ["offerID", "offer_id", "intOrText"];
const channel = text("channel", "channel");
const payerCharacterID = int("payerCharacterID", "payer_character_id");
const payerAccountID = int("payerAccountID", "payer_account_id");

function paymentReceipt(prefix) {
  return child("object", "receipt", prefix, [int("payment_method", "payment_method"), description], [
    object("order", prefix + "_orders", [quantity], [
      object("offer", prefix + "_offers", [text("store_offer", "store_offer_id")]),
      object("cost", prefix + "_costs", [
        int("catalog_amount_in_cents", "catalog_cents"), int("tax_amount_in_cents", "tax_cents"),
        int("total_amount_in_cents", "total_cents"), int("tax_rate_points", "tax_rate_points"), text("currency", "currency"),
      ]),
    ]),
    object("payment_identifier", prefix + "_identifiers", [int("sequential", "payment_sequence")]),
    { property: "items", kind: "array", node: { table: prefix + "_items", fields: [name, quantity] } },
  ]);
}

const fulfillmentResultFields = [text("type", "result_type"), accountID, typeID, quantity,
  int("durationDays", "duration_days"), expiry, int("slotCount", "slot_count"), int("plexAmount", "plex_amount"),
  int("points", "skill_points"), int("freeSkillPoints", "free_skill_points")];

function fulfillmentResult(property, prefix) {
  return child("object", property, prefix, fulfillmentResultFields, [
    child("array", "grantedSlots", prefix + "_slots", [["slot", "training_slot", "intOrText"], expiry]),
    fragment("array", "grants", prefix + "_bundle_grants"),
  ]);
}

function purchaseRecord(kind, property, prefix) {
  return child(kind, property, prefix, [
    id, completedAt, channel, accountID, characterID, payerCharacterID, payerAccountID, offerID, storeOfferID,
    quantity, int("spentPlex", "spent_plex"),
  ], [
    paymentReceipt(prefix + "_payment_receipts"),
    child("object", "result", prefix + "_results", [
      bool("success", "success"), ["offer_id", "offer_id", "intOrText"], text("store_offer_id", "store_offer_id"),
      quantity, text("currency", "currency"), int("spent", "spent"), int("balance", "plex_balance"),
      payerCharacterID, characterID, int("spentPlex", "spent_plex"), text("Message", "message"),
    ], [paymentReceipt(prefix + "_result_payments"), fulfillmentResult("fulfillment", prefix + "_fulfilled_rewards")]),
  ]);
}

function newEdenStoreRuntimeSchema() {
  return nestedRecordSchema("newEdenStoreRuntime", [
    ...accountRecords(),
    collectionRoot("completedPurchases", "store_completed_purchase_collection",
      purchaseRecord("map", "completedPurchases", "store_completed_purchases")),
    collectionRoot("purchaseLog", "store_purchase_log_collection",
      purchaseRecord("array", "purchaseLog", "store_purchase_history")),
  ]) + `
CREATE INDEX store_redeem_tokens_by_token ON store_redeem_tokens(token_id, parent_id);
CREATE INDEX store_campaign_redemption_status ON store_campaign_redemptions(state, character_id);
CREATE INDEX store_mct_activation_status ON store_mct_activations(state, character_id);
`;
}

function newEdenStorePurchaseSchema() {
  return nestedRecordSchema("newEdenStorePurchaseSettlements", [
    root("version", { table: "store_purchase_format", fields: [version] }, "version"),
    root("nextOperationID", { table: "store_purchase_allocator", fields: [int("nextOperationID", "next_operation_id")] }, "nextOperationID"),
    ...groupedRecordRoots("byOperationID", node("store_purchase_settlements", [
      text("operationID", "operation_id"), int("operationSequence", "operation_sequence"), text("purchaseKey", "purchase_key"),
      text("requestFingerprint", "request_fingerprint"), channel, payerCharacterID, characterID, accountID, quantity,
      int("totalPlexCost", "plex_cost"), int("deliveryLocationID", "delivery_location_id"), text("reason", "reason"),
      text("debitCommandID", "debit_command_id"), bool("debitApplied", "debit_applied"),
      bool("fulfillmentApplied", "fulfillment_applied"), createdAt,
    ], [
      fulfillment("store_purchase"),
      child("object", "response", "store_purchase_responses", [
        offerID, storeOfferID, payerAccountID, text("currency", "currency"), text("message", "message"),
      ], [paymentReceipt("store_purchase_response_payments")]),
      child("object", "debitResult", "store_purchase_debit_results", [
        bool("success", "success"), bool("duplicate", "duplicate"), text("errorMsg", "error"),
      ], [child("object", "data", "store_purchase_debit_wallets", [int("plexBalance", "plex_balance")])]),
      fulfillmentResult("fulfillmentResult", "store_purchase_fulfillment_results"),
    ])),
  ]) + `
CREATE INDEX store_purchase_settlements_by_purchase ON store_purchase_settlements(purchase_key);
CREATE INDEX store_purchase_settlements_by_payer ON store_purchase_settlements(payer_character_id, operation_sequence);
`;
}

module.exports = { newEdenStoreSchema, newEdenStoreRuntimeSchema, newEdenStorePurchaseSchema };
