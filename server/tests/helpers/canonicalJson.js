"use strict";

// JSON with object keys sorted at every level: two records with the same fields digest the same
// whatever order their keys were written in (a split row put back together lists its cold fields last).
function canonicalJson(value) {
  return JSON.stringify(value, (_key, item) => (item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item));
}

module.exports = { canonicalJson };
