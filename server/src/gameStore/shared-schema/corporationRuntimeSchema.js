// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { digestPlan, groupedRecordRoots, nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { commandFields, journalFields, marketFields, resultFields } = require("./walletSchema");
const { warSnapshot } = require("./allianceDepartureSchema");

const extension = {
  table: "organization_runtime_documents",
  values: "organization_runtime_values",
  view: "organizationRuntimeDocumentJson",
  filetimeMembers: [
    "acceptedAtFiletime", "applicationDateTime", "createDateTime", "createdDateTime", "dateAwarded",
    "dateTime", "editDateTime", "eventDateTime", "expiryDateTime", "lastModified", "rowDate",
    "startDate", "startDateTime", "timeAccepted", "timeDeclined", "timeFinished", "timeStarted", "transactionDate",
  ],
};

const id = (name, column) => [name, column, "int"];
const text = (name, column) => [name, column, "text"];
const time = (name, column) => [name, column, "filetimeWithLegacy"];
const money = (name, column) => [name, column, "cents"];
const boolean = (name, column) => [name, column, "bool"];
const flag = (name, column) => [name, column, "intOrBoolean"];
const mask = (name, column) => [name, column, "entityID"];
const version = id("version", "format_version");
const character = id("characterID", "character_id");
const corporation = id("corporationID", "corporation_id");
const alliance = id("allianceID", "alliance_id");
const station = id("stationID", "station_id");
const account = id("accountKey", "account_key");
const owner = id("ownerID", "owner_id");
const operation = text("operationID", "operation_key");
const applied = boolean("walletApplied", "wallet_applied");
const walletCommand = text("walletCommandID", "wallet_command_id");
const description = text("description", "description");
const title = text("title", "title");
const creationTime = time("createDateTime", "created_filetime");
const status = flag("status", "status");
const optionalLedgerTime = fields => fields.map(field => field[0] === "transactionDate" ? time(field[0], field[1]) : field);

function node(table, fields, children = []) {
  return { table, fields, children, extensions: extension };
}

function child(property, table, fields, kind = "object", children = []) {
  return { property, kind, node: node(table, fields, children) };
}

const roleMasks = [
  mask("roles", "roles"), mask("grantableRoles", "grantable_roles"),
  mask("rolesAtHQ", "roles_at_hq"), mask("grantableRolesAtHQ", "grantable_at_hq"),
  mask("rolesAtBase", "roles_at_base"), mask("grantableRolesAtBase", "grantable_at_base"),
  mask("rolesAtOther", "roles_at_other"), mask("grantableRolesAtOther", "grantable_at_other"),
];

const memberFields = [
  character, corporation, time("startDate", "employment_filetime"), title, id("divisionID", "division_id"),
  id("squadronID", "squadron_id"), ...roleMasks, id("baseID", "base_id"), mask("titleMask", "title_mask"),
  mask("blockRoles", "blocked_roles"), account, boolean("isCEO", "is_ceo"), time("lastOnline", "last_online_filetime"),
  mask("locationID", "location_id"), id("shipTypeID", "ship_type_id"), time("rowDate", "row_filetime"),
];

const officeFields = [
  corporation, station, id("leaseID", "lease_id"), id("officeID", "office_id"), id("officeFolderID", "office_folder_id"),
  id("itemID", "item_id"), id("solarSystemID", "solar_system_id"), id("stationTypeID", "station_type_id"),
  id("typeID", "type_id"), money("rentalCost", "rent_cents"), id("billID", "bill_id"),
  time("startDate", "lease_start_filetime"), time("dueDate", "due_filetime"), time("expiryDate", "expiry_filetime"),
  boolean("impounded", "impounded"),
];

const applicationFields = [
  ["applicationID", "application_id", "intOrText"], corporation, character,
  text("applicationText", "application_text"), status, time("applicationDateTime", "applied_filetime"),
  text("customMessage", "custom_message"), text("responseText", "response_text"), flag("deleted", "deleted"),
];

const invitationFields = [
  id("invitationID", "invitation_id"), corporation, character, id("issuerID", "issuer_id"),
  time("invitationDateTime", "invited_filetime"), status, flag("deleted", "deleted"),
];

function contacts(prefix) {
  return [
    child("contacts", prefix + "_contacts", [
      id("contactID", "contact_id"), ["relationshipID", "standing", "real"], mask("labelMask", "label_mask"),
    ], "map"),
    child("labels", prefix + "_labels", [mask("labelID", "label_id"), text("name", "name"), id("color", "color")], "map"),
    child("bulletins", prefix + "_bulletins", [
      id("bulletinID", "bulletin_id"), owner, id("createCharacterID", "creator_character_id"),
      id("editCharacterID", "editor_character_id"), creationTime, time("editDateTime", "edited_filetime"),
      title, text("body", "body"), id("sortOrder", "sort_order"),
    ], "array"),
  ];
}

function wallet() {
  return child("wallet", "corp_runtime_wallets", [id("lpBalance", "loyalty_points"), money("billBalance", "bill_balance_cents")], "object", [
    child("authorityReceipts", "corp_runtime_wallet_commands", commandFields, "array"),
    child("divisions", "corp_runtime_wallet_divisions", [id("key", "division_key"), money("balance", "balance_cents")], "map", [
      child("journal", "corp_runtime_wallet_journal", optionalLedgerTime(journalFields), "array"),
      child("transactions", "corp_runtime_wallet_legacy_transactions", optionalLedgerTime(journalFields), "array"),
      child("marketTransactions", "corp_runtime_market_transactions", optionalLedgerTime(marketFields), "array"),
      child("adjustmentReceipts", "corp_runtime_wallet_adjustments", resultFields, "map"),
      child("nodeGraphRewardReceipts", "corp_runtime_wallet_graph_rewards", [money("amount", "amount_cents")], "map"),
    ]),
  ]);
}

function settlements() {
  const officeOperationFields = [
    operation, corporation, station, money("amount", "amount_cents"), account,
    text("debitCommandID", "debit_command_id"), time("createdAt", "created_filetime"),
  ];
  const allocationFields = [text("kind", "owner_kind"), owner, money("amount", "amount_cents")];
  return [
    child("impoundReleaseSettlements", "corp_runtime_impound_settlements", officeOperationFields, "map", [
      scalarCollection("officeIDs", "corp_runtime_impound_offices", "office_id"),
    ]),
    child("officeRentalSettlements", "corp_runtime_rental_settlements", [
      ...officeOperationFields, id("ownerCorporationID", "landlord_corporation_id"),
      boolean("debitApplied", "debit_applied"), boolean("creditApplied", "credit_applied"), boolean("officeApplied", "office_applied"),
      text("creditCommandID", "credit_command_id"), text("billCreationKey", "bill_creation_key"),
    ], "map", [child("office", "corp_runtime_rental_offices", officeFields)]),
    child("dividendSettlements", "corp_runtime_dividend_settlements", [
      id("settlementID", "settlement_id"), corporation, money("totalAmount", "total_cents"),
      boolean("payShareholders", "pay_shareholders"), walletCommand, applied,
      boolean("notificationsApplied", "notifications_applied"), text("createdAt", "created_at_iso"),
    ], "map", [child("allocations", "corp_runtime_dividend_allocations", allocationFields, "array")]),
    child("memberActionSettlements", "corp_runtime_member_actions", [
      text("settlementID", "settlement_key"), corporation, id("walletKey", "wallet_division"),
      money("totalAmount", "total_cents"), id("reservedShares", "reserved_shares"), walletCommand, applied,
      boolean("administrativeApplied", "administrative_applied"),
      boolean("charactersSynchronized", "characters_synchronized"), text("createdAt", "created_at_iso"),
    ], "map", [
      scalarCollection("targetIDs", "corp_runtime_member_action_targets", "character_id"),
      child("actions", "corp_runtime_member_action_commands", [
        id("verb", "verb"), ["property", "property", "intOrText"], mask("value", "action_value"),
      ], "array"),
      child("allocations", "corp_runtime_member_action_allocations", allocationFields, "array"),
    ]),
  ];
}

function medals() {
  return child("medals", "corp_runtime_medal_books", [], "object", [
    child("medals", "corp_runtime_medals", [
      id("medalID", "medal_id"), owner, id("creatorID", "creator_id"), title, description, status, creationTime,
    ], "map", [child("graphics", "corp_runtime_medal_graphics", [
      id("part", "part"), id("layer", "layer"), ["graphic", "graphic", "intOrText"], id("color", "color"),
    ], "array")]),
    {
      property: "recipientsByMedalID", kind: "map", valueProperty: "recipients",
      node: node("corp_runtime_medal_recipient_lists", [], [
        child("recipients", "corp_runtime_medal_recipients", [
          id("medalID", "medal_id"), character, id("issuerID", "issuer_id"),
          text("reason", "reason"), time("date", "awarded_filetime"),
        ], "array"),
      ]),
    },
  ]);
}

function corporationRuntime() {
  return node("corp_runtime", [
    version, text("welcomeMail", "welcome_mail"), id("welcomeMailCharacterID", "welcome_mail_author_id"),
    time("welcomeMailChangeDate", "welcome_mail_edited_filetime"), flag("applicationsEnabled", "applications_enabled"),
    flag("acceptStructures", "accept_structures"), flag("restrictCorpMails", "restrict_corp_mail"),
    id("structureReinforceDefault", "structure_reinforce_hour"),
  ], [
    scalarCollection("divisionNames", "corp_runtime_division_names", "division_name", "map", "text"),
    child("aggressionSettings", "corp_runtime_aggression_settings", [
      time("enableAfter", "enable_after_filetime"), time("disableAfter", "disable_after_filetime"),
    ]),
    ...contacts("corp_runtime"),
    child("members", "corp_runtime_members", memberFields, "map"),
    child("titles", "corp_runtime_titles", [id("titleID", "title_id"), text("titleName", "title_name"), ...roleMasks], "map"),
    child("memberEventLog", "corp_runtime_member_history", [
      id("eventID", "event_id"), time("eventDateTime", "event_filetime"), id("eventTypeID", "event_type_id"),
      corporation, id("charID", "character_id"),
    ], "array"),
    child("roleHistory", "corp_runtime_role_history", [
      time("changeTime", "changed_filetime"), mask("oldRoles", "old_roles"), mask("newRoles", "new_roles"),
      id("issuerID", "issuer_id"), corporation, id("charID", "character_id"), flag("grantable", "grantable"),
    ], "array"),
    child("applications", "corp_runtime_applications", applicationFields, "map"),
    child("applicationHistory", "corp_runtime_application_history", applicationFields, "array"),
    child("invitations", "corp_runtime_invitations", invitationFields, "map"),
    child("invitationHistory", "corp_runtime_invitation_history", invitationFields, "array"),
    scalarCollection("shares", "corp_runtime_shares", "share_count", "map"),
    medals(),
    child("corpColorPalette", "corp_runtime_branding", [id("lastModifierCharacterID", "editor_character_id"), time("lastModified", "edited_filetime")]),
    child("offices", "corp_runtime_offices", officeFields, "map"),
    ...settlements(), wallet(),
    child("recruitmentAds", "corp_runtime_recruitment_ads", [
      id("adID", "advert_id"), corporation, alliance, mask("channelID", "channel_id"), title, description,
      mask("typeMask", "type_mask"), mask("langMask", "language_mask"), id("hourMask1", "hour_mask"),
      id("minSP", "minimum_skill_points"), mask("otherMask", "other_mask"), id("memberCount", "member_count"),
      creationTime, time("expiryDateTime", "expiry_filetime"),
    ], "map"),
    child("fw", "corp_runtime_fw", [
      boolean("allowedEnlistmentFactionsSet", "has_enlistment_restriction"), time("cooldownTimestamp", "cooldown_filetime"),
    ], "object", [scalarCollection("allowedEnlistmentFactions", "corp_runtime_fw_allowed_factions", "faction_id")]),
  ]);
}

const allianceApplication = [
  id("schemaVersion", "format_version"), ["applicationID", "application_key", "intOrText"], alliance, corporation,
  text("applicationText", "application_text"), ["state", "state", "intOrText"], time("applicationDateTime", "applied_filetime"),
  id("createdAtMs", "created_unix_ms"), id("acceptedAtMs", "accepted_unix_ms"), id("effectiveAtMs", "effective_unix_ms"),
  id("becameEffectiveAtMs", "became_effective_unix_ms"), text("effectiveJobID", "effective_job_key"),
];

function allianceRuntime() {
  return node("alliance_runtime", [version, money("billBalance", "bill_balance_cents")], [
    ...contacts("alliance_runtime"),
    child("applications", "alliance_runtime_applications", allianceApplication, "map"),
    scalarCollection("executorSupportByCorporation", "alliance_runtime_executor_votes", "executor_corporation_id", "map", "intOrText"),
    scalarCollection("memberJoinedAtByCorporation", "alliance_runtime_memberships", "joined_filetime", "map", "filetimeWithLegacy"),
    child("executorGovernance", "alliance_runtime_governance", [
      text("status", "status"), id("activeExecutorCorporationID", "active_executor_corporation_id"),
      time("lastRecomputedAt", "recomputed_filetime"), boolean("recomputePending", "recompute_pending"),
    ]),
    child("primeInfo", "alliance_runtime_prime_hours", [
      id("currentPrimeHour", "current_hour"), id("newPrimeHour", "scheduled_hour"), time("newPrimeHourValidAfter", "scheduled_filetime"),
    ]),
    child("capitalInfo", "alliance_runtime_capitals", [
      id("currentCapitalSystem", "current_system_id"), id("newCapitalSystem", "scheduled_system_id"),
      time("newCapitalSystemValidAfter", "scheduled_filetime"),
    ]),
  ]);
}

// LU seam (port 261126.2): the corporation row is change-aware and its wallet divisions are saved member by
// member, receipts included, so one changed receipt rewrites that receipt's row only (the typed flush of ~2000
// receipts blocked the game thread > 5 s). Built once: the schema generator and the digest plan
// (subtreeDigests.js) must read the same node.
let corporationRootList = null;
function corporationRoots() {
  if (!corporationRootList) {
    corporationRootList = numericGroupRoots("corporations", "corporation_id", corporationRuntime());
    const record = corporationRootList[1];
    const divisions = record.node.children.find(({ property }) => property === "wallet")
      .node.children.find(({ property }) => property === "divisions");
    divisions.memberDigests = true;
    divisions.memberChildren = ["adjustmentReceipts", "nodeGraphRewardReceipts"];
    record.changeAware = true;
  }
  return corporationRootList;
}

// What the store hashes for a corporation row (see subtreeDigests.js).
function corporationRuntimeDigestPlan() {
  return { keyPrefix: "corporations\u001f", plan: digestPlan(corporationRoots()[1].node) };
}

function corporationRuntimeSchema() {
  const war = warSnapshot("war", "corp_runtime_wars").node;
  const warID = id("warID", "war_id");
  // The hint advances one bit past the highest usable label. SQLite stores
  // that wrap marker as the signed value with the same bits.
  const labelHint = (json, from, to) => `CASE WHEN json_extract(${json}, '$.nextLabelID') = '${from}'
    THEN json_set(${json}, '$.nextLabelID', '${to}') ELSE ${json} END`;
  return typedStateDocumentSchema(extension) + nestedRecordSchema("corporationRuntime", [{
    when: "NEW.key = '_meta'",
    fromLegacy: json => labelHint(json, "9223372036854775808", "-9223372036854775808"),
    toLegacy: json => labelHint(json, "-9223372036854775808", "9223372036854775808"),
    node: node("corp_runtime_metadata", [
      version, id("allianceApplicationSchemaVersion", "alliance_application_format_version"), mask("nextLabelID", "next_label_id"),
      id("nextBulletinID", "next_bulletin_id"), id("nextApplicationID", "next_application_id"),
      id("nextInvitationID", "next_invitation_id"), id("nextRecruitmentAdID", "next_advert_id"),
      id("nextMedalID", "next_medal_id"), id("nextOfficeID", "next_office_id"),
      id("nextOfficeFolderID", "next_office_folder_id"), id("nextOfficeItemID", "next_office_item_id"),
      id("nextImpoundReleaseOperationID", "next_impound_operation_id"), id("nextOfficeRentalOperationID", "next_rental_operation_id"),
      id("nextDividendSettlementID", "next_dividend_settlement_id"), id("nextBillID", "next_bill_id"),
      id("nextWarID", "next_war_id"), id("nextNegotiationID", "next_negotiation_id"), id("nextTreatyID", "next_treaty_id"),
    ]),
  },
  ...corporationRoots(),
  ...numericGroupRoots("alliances", "alliance_id", allianceRuntime()),
  ...numericGroupRoots("wars", "war_key", { ...war, extensions: extension }),
  ...numericGroupRoots("warNegotiations", "negotiation_key", node("corp_runtime_war_negotiations", [
    id("warNegotiationID", "negotiation_id"), warID, id("warNegotiationTypeID", "negotiation_type"),
    id("ownerID1", "first_owner_id"), id("ownerID2", "second_owner_id"), id("declaredByID", "attacker_id"),
    id("againstID", "defender_id"), money("iskValue", "consideration_cents"), id("ownerID1AccountKey", "wallet_division"),
    description, id("negotiationState", "state"), time("createdDateTime", "created_filetime"),
    time("timeAccepted", "accepted_filetime"), time("timeDeclined", "declined_filetime"), time("timeRetracted", "retracted_filetime"),
  ], [child("walletSettlement", "corp_runtime_war_wallet_settlements", [
    text("kind", "settlement_kind"), id("warNegotiationID", "negotiation_id"), id("payerOwnerID", "payer_owner_id"),
    id("receiverOwnerID", "receiver_owner_id"), id("payerWalletCorporationID", "payer_wallet_corporation_id"),
    id("receiverWalletCorporationID", "receiver_wallet_corporation_id"), account, money("transferAmount", "transfer_cents"),
    money("concordFee", "concord_fee_cents"), applied, boolean("effectsApplied", "effects_applied"),
    time("acceptedAt", "accepted_filetime"), time("allyStartAt", "ally_start_filetime"), time("allyFinishAt", "ally_end_filetime"),
    id("acceptingCharacterID", "accepting_character_id"), walletCommand,
  ])])),
  ...groupedRecordRoots("mutualWarInvites", node("corp_runtime_mutual_war_invites", [
    id("fromOwnerID", "sender_owner_id"), id("toOwnerID", "recipient_owner_id"), time("sentDate", "sent_filetime"),
  ])),
  ...numericGroupRoots("mutualWarInviteBlocks", "owner_id", node("corp_runtime_mutual_war_blocks", [
    flag("blocked", "blocked"),
  ]), "blocked"),
  ...numericGroupRoots("peaceTreaties", "treaty_key", node("corp_runtime_peace_treaties", [
    id("treatyID", "treaty_id"), warID, owner, id("otherOwnerID", "other_owner_id"), id("peaceReason", "peace_reason"),
    time("createdDate", "created_filetime"), time("expiryDate", "expires_filetime"),
  ]))]) + `
CREATE INDEX corp_runtime_members_by_character ON corp_runtime_members(character_id, parent_id);
CREATE INDEX corp_runtime_offices_by_station ON corp_runtime_offices(station_id, parent_id);
CREATE INDEX corp_runtime_wars_by_parties ON corp_runtime_wars(attacker_id, defender_id, ends_filetime);
CREATE INDEX corp_runtime_negotiations_by_war ON corp_runtime_war_negotiations(war_id, state);
`;
}

module.exports = { corporationRuntimeSchema, corporationRuntimeDigestPlan };
