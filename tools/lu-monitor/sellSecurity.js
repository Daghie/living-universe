"use strict";
// Inventory Pricer security filter (from the PR 805 logic, split out so it can be tested without market.sqlite).
// "highOnly=1" keeps only high-sec buyers; "noNull=1" drops null-sec buyers (high and low stay). Both
// together are the same as highOnly. Same rounding as the page's security colour: 0.5 and up is high,
// 0.0 and below is null, between is low. A row with no known security stays in.
function sellSecurityFilter(params) {
  const highOnly = params.get("highOnly") === "1";
  const noNull = params.get("noNull") === "1";
  return (row) => {
    if (!(highOnly || noNull) || row.security === null || row.security === undefined) return true;
    const shown = Math.round(Number(row.security) * 10) / 10;
    return highOnly ? shown >= 0.5 : shown > 0;
  };
}
module.exports = { sellSecurityFilter };
