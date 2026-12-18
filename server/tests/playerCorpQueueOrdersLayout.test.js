"use strict";

require("./helpers/testEnv")();

// P4 of the owner's UI framework request, third batch (7 Dec 2026): the Corp window's Work
// Queue page, Orders tab, is drawn from layouts/queue.orders.json, with its block components
// in lu_ui.py so corpWindow.py stays under its growth tripwire. PageQueue only binds the
// scope the layout names and keeps the tab strip; a missing or broken layout draws a plain
// read-only list. The Copying tab is unchanged.
//
// The rows (layout file, kit types, legacy text dump, fallback, block order) are registered
// by helpers/playerCorp/p4c_layout_rows.js.

const { registerPageRows } = require("./helpers/playerCorp/p4c_layout_rows");

registerPageRows({
  page: "queue",
  key: "queue.orders",
  view: "queue:orders",
  render: "page:queue",
  fixture: "queue-orders",
  kinds: ["queue_card", "queue_filters", "queue_pager", "queue_rows"],
  fallback: ["in order of priority plus waiting time", "Venture for Pilot 0"],
  order: ["All 3", "Venture for Pilot 0"],
  swap: (layout) => {
    const blocks = layout.blocks[0].blocks;
    [blocks[1], blocks[2]] = [blocks[2], blocks[1]];
  },
});
