"use strict";

/**
 * #531 M1: the game's market-group tree, for the Market tab's item browser.
 *
 * Built once per client build from the SDE by build_market_tree.js into marketTree.json (like
 * names.json: regenerable, not source), then read by the panel. Nothing parses the SDE at run time.
 *
 * File shape, compact on purpose (about 2,000 groups and 19,000 items):
 *   { generatedAtMs, groups: { "<groupID>": [name, parentGroupID|0, iconID|0] },
 *     types: { "<typeID>": [name, marketGroupID] } }
 *
 * Only published items that have a market group are kept: those are the ones the game's market
 * window lists.
 */

const fs = require("fs");
const path = require("path");

const DEFAULT_TREE = path.join(__dirname, "marketTree.json");

const asInt = (value) => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};

/** marketGroups.jsonl and types.jsonl lines -> the compact file payload. */
function buildMarketTree(groupLines, typeLines, nowMs = Date.now()) {
  const groups = {};
  for (const line of groupLines) {
    if (!line || !line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch (_error) { continue; }
    const id = asInt(record && record._key);
    const name = record && record.name && (record.name.en || record.name);
    if (!id || typeof name !== "string") continue;
    groups[id] = [name, asInt(record.parentGroupID), asInt(record.iconID)];
  }
  const types = {};
  for (const line of typeLines) {
    if (!line || !line.trim() || line.indexOf("marketGroupID") < 0) continue;
    let record;
    try { record = JSON.parse(line); } catch (_error) { continue; }
    const id = asInt(record && record._key);
    const groupID = asInt(record && record.marketGroupID);
    const name = record && record.name && (record.name.en || record.name);
    if (!id || !groupID || record.published === false || typeof name !== "string" || !groups[groupID]) continue;
    types[id] = [name, groupID];
  }
  return { generatedAtMs: nowMs, groups, types };
}

/** The tree as the panel reads it: children of a group, its items, and a name search. */
class MarketTree {
  constructor(payload = null) {
    this.available = Boolean(payload && payload.groups && payload.types);
    this.generatedAtMs = (payload && payload.generatedAtMs) || 0;
    this._groups = (payload && payload.groups) || {};
    this._types = (payload && payload.types) || {};
    this._childGroups = null;
    this._groupTypes = null;
    this._search = null;
  }

  static load(treePath = DEFAULT_TREE) {
    try {
      return new MarketTree(JSON.parse(fs.readFileSync(treePath, "utf8")));
    } catch (_error) {
      return new MarketTree(null);
    }
  }

  _index() {
    if (this._childGroups) return;
    this._childGroups = new Map();
    this._groupTypes = new Map();
    for (const [id, [name, parentID, iconID]] of Object.entries(this._groups)) {
      const key = asInt(parentID);
      if (!this._childGroups.has(key)) this._childGroups.set(key, []);
      // `iconID` (the group's picture, see /groupicon/) is left out when the group has none.
      this._childGroups.get(key).push(asInt(iconID) ? { id: asInt(id), name, iconID: asInt(iconID) } : { id: asInt(id), name });
    }
    for (const [id, [name, groupID]] of Object.entries(this._types)) {
      if (!this._groupTypes.has(groupID)) this._groupTypes.set(groupID, []);
      this._groupTypes.get(groupID).push({ id: asInt(id), name });
    }
    const byName = (left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : left.id - right.id);
    for (const list of this._childGroups.values()) list.sort(byName);
    for (const list of this._groupTypes.values()) list.sort(byName);
  }

  /** One level of the tree: a group (0 = the top) with its child groups and its items. */
  group(groupID = 0) {
    this._index();
    const id = asInt(groupID);
    const record = id ? this._groups[id] : null;
    if (id && !record) return null;
    return {
      id,
      name: record ? record[0] : "Market",
      parentID: record ? asInt(record[1]) : 0,
      path: this.pathOf(id),
      groups: this._childGroups.get(id) || [],
      types: this._groupTypes.get(id) || [],
    };
  }

  /** Names from the top down to a group, for the breadcrumb. */
  pathOf(groupID) {
    const path = [];
    let id = asInt(groupID);
    for (let guard = 0; id && guard < 20; guard += 1) {
      const record = this._groups[id];
      if (!record) break;
      path.unshift(asInt(record[2]) ? { id, name: record[0], iconID: asInt(record[2]) } : { id, name: record[0] });
      id = asInt(record[1]);
    }
    return path;
  }

  type(typeID) {
    const id = asInt(typeID);
    const record = id ? this._types[id] : null;
    return record ? { id, name: record[0], groupID: record[1], path: this.pathOf(record[1]) } : null;
  }

  /** The group an item sits in, or 0 when the tree does not know the item. */
  groupIDOfType(typeID) {
    const record = this._types[asInt(typeID)];
    return record ? asInt(record[1]) : 0;
  }

  /** A group's parent (0 at the top or when unknown). */
  parentOf(groupID) {
    const record = this._groups[asInt(groupID)];
    return record ? asInt(record[1]) : 0;
  }

  /** A group and every group below it, as a Set of IDs. Empty for an unknown group. */
  subtreeGroupIDs(groupID) {
    this._index();
    const root = asInt(groupID);
    const found = new Set();
    if (!root || !this._groups[root]) return found;
    const stack = [root];
    while (stack.length) {
      const id = stack.pop();
      if (found.has(id)) continue;
      found.add(id);
      for (const child of this._childGroups.get(id) || []) stack.push(child.id);
    }
    return found;
  }

  /** Items whose name matches: exact first, then prefix, then anywhere; ties by name. */
  findTypes(text, limit = 25) {
    const needle = String(text == null ? "" : text).trim().toLowerCase();
    if (needle.length < 2) return [];
    if (/^\d+$/.test(needle)) {
      const found = this.type(needle);
      return found ? [{ id: found.id, name: found.name }] : [];
    }
    if (!this._search) {
      this._search = Object.entries(this._types).map(([id, [name]]) => [String(name).toLowerCase(), asInt(id), name]);
    }
    const matches = [];
    for (const [folded, id, name] of this._search) {
      const position = folded.indexOf(needle);
      if (position < 0) continue;
      matches.push([folded === needle ? 0 : position === 0 ? 1 : 2, folded, id, name]);
    }
    matches.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[2] - b[2]));
    return matches.slice(0, Math.max(1, Math.min(100, limit))).map(([, , id, name]) => ({ id, name }));
  }
}

module.exports = { MarketTree, buildMarketTree, DEFAULT_TREE };
