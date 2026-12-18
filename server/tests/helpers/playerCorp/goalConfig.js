"use strict";

// Encodes eve_public.goal.ContributionConfiguration bytes (see
// playerCorporations/planner/projectGoals.js) as base64, for tests.
function varint(value) {
  const out = [];
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return out;
}
const msg = (number, bytes) => [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
const flag = (number) => [...varint(number * 8), 1];
const id = (number, value) => msg(number, [...varint(8), ...varint(value)]);
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

// Branch 2, as the client's "Deliver item" form sends it.
const deliverItem = (typeIDs, officeID = 264) => b64(msg(2, typeIDs.flatMap((typeID) => msg(1, [...id(1, typeID), ...id(3, officeID)]))));
// Branch 14, as the client's "Manufacture item" form sends it (anyItem: item_type { any: true }).
const manufactureItem = (typeIDs, { anyItem = false } = {}) => b64(msg(14, (anyItem ? [null] : typeIDs).flatMap((typeID) => msg(3, [
  ...msg(2, flag(1)), ...msg(3, flag(1)), ...msg(4, typeID === null ? flag(1) : id(2, typeID)),
]))));
// Branch 37/38 with Items { sets { item_type | item_group } } or { all }.
const newerItems = (branch, { types = [], groups = [], all = false }) => b64(msg(branch, msg(1, all ? flag(1) : msg(2, [
  ...types.flatMap((typeID) => msg(3, id(1, typeID))), ...groups.flatMap((groupID) => msg(3, id(2, groupID))),
]))));
const otherBranch = (branch) => b64(msg(branch, flag(1)));

module.exports = { deliverItem, manufactureItem, newerItems, otherBranch };
