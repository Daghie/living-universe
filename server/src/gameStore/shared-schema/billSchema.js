// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

function automaticPayRoots() {
  const [collection, owner] = numericGroupRoots("automaticPaySettingsByOwner", "owner_id", {
    table: "corporation_bill_autopay_owners",
    fields: [["divisionID", "wallet_division", "intOrText"]],
    children: [{
      property: "flags", kind: "map",
      node: {
        table: "corporation_bill_autopay_flags",
        scalar: true,
        fields: [["value", "enabled", "boolWithLegacy"]],
        constraints: ["bill_type_id INTEGER GENERATED ALWAYS AS (CASE WHEN member_key = CAST(CAST(member_key AS INTEGER) AS TEXT) THEN CAST(member_key AS INTEGER) END) STORED"],
      },
    }],
  });
  // The old wallet division shares an object with a variable set of bill-type
  // keys. Keep their original keys and distinguish explicit null from absence.
  owner.fromLegacy = (json) => `CASE WHEN json_type(${json}) = 'object' THEN
    json_remove(json_object('divisionID', json(${json} -> '$.divisionID'), 'flags', json_remove(${json}, '$.divisionID')),
      CASE WHEN json_type(${json}, '$.divisionID') IS NULL THEN '$.divisionID' ELSE '$.__absent__' END) ELSE ${json} END`;
  owner.toLegacy = (json) => `CASE WHEN json_type(${json}, '$.divisionID') IS NULL THEN ${json} -> '$.flags'
    ELSE json_set(${json} -> '$.flags', '$.divisionID', json(${json} -> '$.divisionID')) END`;
  return [collection, owner];
}

function billSchema() {
  return nestedRecordSchema("corporationBills", [{
    when: "NEW.key = '_meta'",
    node: { table: "corporation_bill_metadata", fields: [["nextBillID", "next_bill_id", "int"]] },
  }, ...numericGroupRoots("bills", "bill_id", {
    table: "corporation_bills",
    fields: [
      ["billID", "recorded_bill_id", "int"], ["billTypeID", "bill_type_id", "int"],
      ["amount", "amount_cents", "cents"], ["interest", "interest_cents", "cents"],
      ["debtorID", "debtor_id", "int"], ["creditorID", "creditor_id", "int"],
      ["dueDateTime", "due_filetime", "filetimeWithLegacy"], ["paid", "paid", "boolWithLegacy"],
      ["paidDateTime", "paid_filetime", "filetimeWithLegacy"], ["paidByOwnerID", "paid_by_owner_id", "int"],
      ["externalID", "external_id", "int"], ["externalID2", "second_external_id", "int"],
      ["processingStatus", "processing_status", "text"], ["processedDateTime", "processed_filetime", "filetimeWithLegacy"],
      ["renewedBillID", "renewed_bill_id", "int"], ["creationKey", "creation_key", "text"],
    ],
    children: [object("paymentSaga", "corporation_bill_payments", [
      ["paymentID", "payment_id", "text"], ["payerKind", "payer_kind", "text"], ["payerOwnerID", "payer_owner_id", "int"],
      ["accountKey", "payer_wallet_division", "int"], ["amount", "amount_cents", "cents"],
      ["creditorCorporationID", "creditor_corporation_id", "int"], ["debitCommandID", "debit_command_id", "text"],
      ["creditCommandID", "credit_command_id", "text"], ["debitApplied", "debit_applied", "boolWithLegacy"],
      ["creditApplied", "credit_applied", "boolWithLegacy"], ["requestedDateTime", "requested_filetime", "filetimeWithLegacy"],
    ])],
  }), ...automaticPayRoots()]) + `
CREATE INDEX corporation_bill_debtor_due ON corporation_bills(debtor_id, due_filetime, bill_id);
CREATE INDEX corporation_bill_creditor ON corporation_bills(creditor_id, bill_id);
`;
}

module.exports = { billSchema };
