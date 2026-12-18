"use strict";

// Family-estate deliveries that landed since the last pulse get their receipts
// matched up.

module.exports = {
  id: "estateReceiptReconcile",
  order: 40,
  requires: ["reconcileEstateDeliveryReceipts"],
  consumes: ["stockMap"],

  run({ port, pass, nowMs, livingState, workBudget }) {
    return port.reconcileEstateDeliveryReceipts(
      livingState, pass.get("stockMap"), nowMs, workBudget,
    );
  },
};
