// The change-aware corporation row of the Living Universe.

"use strict";

const { digestPlan } = require("./nestedRecordSql");

// LU seam (port 261126.2): the corporation row is change-aware and its wallet divisions are saved member by
// member, receipts included, so one changed receipt rewrites that receipt's row only (the typed flush of ~2000
// receipts blocked the game thread > 5 s). `buildRoots` returns stock's own roots; they are built once, because the
// schema generator and the digest plan (subtreeDigests.js) must read the same node.
function changeAwareCorporationRoots(buildRoots) {
  let rootList = null;
  function roots() {
    if (!rootList) {
      const built = buildRoots();
      const record = built[1];
      const divisions = record.node.children.find(({ property }) => property === "wallet")
        .node.children.find(({ property }) => property === "divisions");
      divisions.memberDigests = true;
      divisions.memberChildren = ["adjustmentReceipts", "nodeGraphRewardReceipts"];
      record.changeAware = true;
      rootList = built;
    }
    return rootList;
  }
  // What the store hashes for a corporation row (see subtreeDigests.js).
  return { roots, digestPlan: () => ({ keyPrefix: "corporations\u001f", plan: digestPlan(roots()[1].node) }) };
}

module.exports = { changeAwareCorporationRoots };
