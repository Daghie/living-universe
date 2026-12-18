"use strict";

require("./helpers/testEnv")();

// P4 of the owner's UI framework request, third batch (7 Dec 2026): the Corp window's
// Finance page is drawn from layouts/finance.main.json, with its block components in
// lu_ui.py so corpWindow.py stays under its growth tripwire. PageFinance only binds the
// scope the layout names; a missing or broken layout draws a plain read-only list.
//
// The rows (layout file, kit types, legacy text dump, fallback, block order) are registered
// by helpers/playerCorp/p4c_layout_rows.js.

const { registerPageRows } = require("./helpers/playerCorp/p4c_layout_rows");

registerPageRows({
  page: "finance",
  key: "finance.main",
  view: "finance",
  render: "page:finance",
  fixture: "finance",
  kinds: ["columns", "finance_activity", "finance_debt", "finance_earned", "finance_flow", "finance_kpis",
    "finance_ledger"],
  fallback: ["FINANCE", "Members earned 24h"],
  order: ["EARNED PER HOUR", "BY ACTIVITY"],
  swap: (layout) => {
    const left = layout.blocks[1].left;
    [left[1], left[2]] = [left[2], left[1]];
  },
});
