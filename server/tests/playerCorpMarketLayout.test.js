"use strict";

require("./helpers/testEnv")();

// P4 of the owner's UI framework request, third batch (7 Dec 2026): the Corp window's
// Market page is drawn from layouts/market.main.json, with its block components in lu_ui.py
// so corpWindow.py stays under its growth tripwire. PageMarket only binds the scope the
// layout names; a missing or broken layout draws a plain read-only list.
//
// The rows (layout file, kit types, legacy text dump, fallback, block order) are registered
// by helpers/playerCorp/p4c_layout_rows.js.

const { registerPageRows } = require("./helpers/playerCorp/p4c_layout_rows");

registerPageRows({
  page: "market",
  key: "market.main",
  view: "market",
  render: "page:market",
  fixture: "market",
  kinds: ["market_card", "market_kpis"],
  fallback: ["MARKET", "Sold 24 h"],
  order: ["SOLD 24 H", "PRICE PRESSURE"],
  swap: (layout) => {
    [layout.blocks[0], layout.blocks[1]] = [layout.blocks[1], layout.blocks[0]];
  },
});
