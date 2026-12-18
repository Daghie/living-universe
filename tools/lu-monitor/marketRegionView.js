"use strict";

/**
 * Monitor UI v1: the Market tab's list of TRADED items for one region, and the market-group tree
 * pruned to them (API-monitor-ui-v1-20261118.md, sections 1 and 2).
 *
 * The game server answers one read per region (bridge.marketItems: every item with an order, as
 * compact rows [typeID, name, bestSell, bestBuy, forSale, wanted]); the market program is asked at
 * most once per region a minute there. This side keeps that answer a short while (one in-flight read
 * is shared), joins it with the market-group tree (marketTree.js), and answers filtered, sorted,
 * paged slices, so the browser never receives the 19,000-row list. Nothing here polls: it works only
 * when a page asks.
 */

const ROWS_CACHE_MS = 30_000;
const REGIONS_MAX = 4;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const SORTS = Object.freeze({
  name: (item) => item.name,
  sell: (item) => item.bestSell,
  buy: (item) => item.bestBuy,
  spread: (item) => item.spreadPercent,
  forSale: (item) => (item.forSale > 0 ? item.forSale : null),
  wanted: (item) => (item.wanted > 0 ? item.wanted : null),
});

const asInt = (value) => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};

const spreadOf = (sell, buy) => (sell !== null && buy !== null && sell > 0 && sell > buy ? ((sell - buy) / sell) * 100 : null);

function byName(left, right) {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : left.id - right.id;
}

/** Items of a region, grouped with the tree: per-group counts rolled up to the top. */
function buildRegionIndex(rows, tree) {
  const treeAvailable = Boolean(tree && tree.available);
  const items = [];
  const direct = new Map();
  let ungrouped = 0;
  for (const row of rows) {
    const typeID = asInt(row[0]);
    if (!typeID) continue;
    const groupID = treeAvailable ? tree.groupIDOfType(typeID) : 0;
    const sell = row[2] === null || row[2] === undefined ? null : Number(row[2]);
    const buy = row[3] === null || row[3] === undefined ? null : Number(row[3]);
    const treeName = treeAvailable ? (tree.type(typeID) || {}).name : null;
    items.push({ typeID, name: row[1] || treeName || null, groupID: groupID || null, bestSell: sell, bestBuy: buy,
      spreadPercent: spreadOf(sell, buy), forSale: Math.trunc(Number(row[4])) || 0, wanted: Math.trunc(Number(row[5])) || 0 });
    if (groupID) direct.set(groupID, (direct.get(groupID) || 0) + 1);
    else ungrouped += 1;
  }
  return { items, direct, ungrouped, treeAvailable, rolled: null };
}

/** Traded items in each group's whole subtree (a group and everything below it). */
function rolledCounts(index, tree) {
  if (index.rolled) return index.rolled;
  const rolled = new Map();
  for (const [groupID, count] of index.direct) {
    let id = groupID;
    for (let guard = 0; id && guard < 20; guard += 1) {
      rolled.set(id, (rolled.get(id) || 0) + count);
      id = tree.parentOf(id);
    }
  }
  index.rolled = rolled;
  return rolled;
}

/** The pruned tree: only groups holding at least one traded item, each with its count. */
function prunedGroups(index, tree) {
  const rolled = rolledCounts(index, tree);
  const children = new Map();
  for (const groupID of rolled.keys()) {
    const record = tree.group(groupID);
    if (!record) continue;
    const parentID = record.parentID && rolled.has(record.parentID) ? record.parentID : 0;
    if (!children.has(parentID)) children.set(parentID, []);
    children.get(parentID).push({ id: groupID, name: record.name });
  }
  const build = (parentID, depth) => (children.get(parentID) || []).sort(byName).map((entry) => ({
    id: entry.id, name: entry.name, count: rolled.get(entry.id), own: index.direct.get(entry.id) || 0,
    children: depth < 12 ? build(entry.id, depth + 1) : [] }));
  return build(0, 0);
}

function compare(sort, dir) {
  const read = SORTS[sort] || SORTS.name;
  const sign = dir === "desc" ? -1 : 1;
  return (left, right) => {
    const a = read(left), b = read(right);
    // A column with no value for an item (no buyers, no spread) always goes last, either direction.
    if ((a === null || a === undefined) !== (b === null || b === undefined)) return a === null || a === undefined ? 1 : -1;
    if (a !== b && a !== null && a !== undefined) {
      if (typeof a === "string") return (a < b ? -1 : 1) * sign;
      return (a - b) * sign;
    }
    const leftName = left.name || "", rightName = right.name || "";
    return leftName < rightName ? -1 : leftName > rightName ? 1 : left.typeID - right.typeID;
  };
}

// How long this side may keep an answer: at most ROWS_CACHE_MS, and never past the moment the game server's own cached
// read expires (its `cacheMs` minus the `ageMs` it already had), so a page never sees data older than the server's
// 60 s (API contract: "at most a minute old"), not 60 s plus this side's 30 s.
function keepMs(answer) {
  const cacheMs = Number(answer && answer.cacheMs), ageMs = Number(answer && answer.ageMs);
  if (!Number.isFinite(cacheMs) || cacheMs <= 0) return ROWS_CACHE_MS;
  return Math.max(0, Math.min(ROWS_CACHE_MS, cacheMs - (Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0)));
}

/**
 * @param {object} deps
 * @param {{marketItems: (regionID: number) => Promise<object>}} deps.bridge
 * @param {() => object} deps.tree  the MarketTree (may be unavailable)
 * @param {() => number} [deps.now]
 */
function createRegionItemView({ bridge, tree, now = Date.now }) {
  const regions = new Map();   // regionID -> { atMs, answer, index? } | { building }
  const work = { reads: 0, cacheHits: 0, joined: 0 };

  function keep(regionID, entry) {
    regions.delete(regionID);
    regions.set(regionID, entry);
    while (regions.size > REGIONS_MAX) regions.delete(regions.keys().next().value);
  }

  async function read(regionID) {
    const nowMs = now();
    const entry = regions.get(regionID);
    if (entry && entry.answer && nowMs >= entry.atMs && nowMs - entry.atMs < keepMs(entry.answer)) {
      work.cacheHits += 1;
      return entry;
    }
    if (entry && entry.building) { work.joined += 1; return entry.building; }
    work.reads += 1;
    const building = Promise.resolve(bridge.marketItems(regionID)).then((answer) => {
      const done = { atMs: nowMs, answer, index: null, treeRef: null };
      if (answer && answer.running === true && Array.isArray(answer.rows)) keep(regionID, done);
      else regions.delete(regionID);
      return done;
    }, (error) => { regions.delete(regionID); throw error; });
    keep(regionID, { building });
    return building;
  }

  // The index depends on the tree, so it is rebuilt if the tree object changes (tests swap it).
  function indexOf(entry) {
    const book = tree();
    if (!entry.index || entry.treeRef !== book) {
      entry.index = buildRegionIndex(entry.answer.rows, book);
      entry.treeRef = book;
    }
    return entry.index;
  }

  // The age of what a page is shown: the game server's own age of the read plus the time this side held it.
  function ageOf(entry) {
    const base = Number(entry.answer && entry.answer.ageMs);
    return (Number.isFinite(base) ? Math.max(0, base) : 0) + Math.max(0, now() - entry.atMs);
  }

  function head(answer, regionID) {
    return { ok: true, serverTime: answer.serverTime || now(), regionID };
  }

  function refusal(answer, regionID) {
    if (answer && answer.running === true) return null;
    // A bridge that cannot be reached answers { online: false, error }: keep that shape (the page's other reads
    // already handle it) and say the same thing in `reason`.
    const down = Boolean(answer) && (answer.online === false || typeof answer.error === "string");
    return { ...head(answer || {}, regionID), running: false, ...(answer && answer.needsPick ? { needsPick: true } : {}),
      ...(down ? { online: false, error: String(answer.error || answer.reason || "the game server did not answer") } : {}),
      reason: (answer && (answer.reason || answer.error)) || "the game server did not answer" };
  }

  /** api/player/market/items */
  async function items(query = {}) {
    const regionID = asInt(query.regionID);
    if (!regionID) return { ok: true, serverTime: now(), running: false, needsPick: true, reason: "pick a region" };
    let entry;
    try { entry = await read(regionID); } catch (error) {
      return { ok: true, serverTime: now(), regionID, running: false, reason: "the game server did not answer" };
    }
    const refused = refusal(entry.answer, regionID);
    if (refused) return refused;
    const book = tree();
    const index = indexOf(entry);
    let list = index.items;
    const group = String(query.group === undefined || query.group === null ? "" : query.group).trim().toLowerCase();
    if (group === "none") {
      list = list.filter((item) => !item.groupID);
    } else if (group && index.treeAvailable) {
      // `own=1`: only the items filed directly in the group (two real groups, Criminal Evidence and Ship SKINs,
      // hold items AND sub-groups, and the tree lists sub-groups only).
      const groups = String(query.own) === "1" ? new Set([asInt(group)]) : book.subtreeGroupIDs(group);
      list = list.filter((item) => item.groupID && groups.has(item.groupID));
    }
    const needle = String(query.q === undefined || query.q === null ? "" : query.q).trim().toLowerCase();
    if (needle.length >= 2) list = list.filter((item) => item.name && item.name.toLowerCase().includes(needle));
    const sort = Object.prototype.hasOwnProperty.call(SORTS, query.sort) ? query.sort : "name";
    const dir = query.dir === "desc" ? "desc" : "asc";
    const sorted = [...list].sort(compare(sort, dir));
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(Number(query.limit)) || DEFAULT_LIMIT));
    const offset = Math.max(0, Math.trunc(Number(query.offset)) || 0);
    return { ...head(entry.answer, regionID), running: true, ageMs: ageOf(entry), cacheMs: entry.answer.cacheMs,
      treeAvailable: index.treeAvailable, total: index.items.length, matched: sorted.length, offset, limit,
      items: sorted.slice(offset, offset + limit) };
  }

  /** api/player/market/tree?regionID=&full=1 */
  async function prunedTree(query = {}) {
    const regionID = asInt(query.regionID);
    if (!regionID) return { ok: true, serverTime: now(), running: false, needsPick: true, reason: "pick a region" };
    let entry;
    try { entry = await read(regionID); } catch (error) {
      return { ok: true, serverTime: now(), regionID, running: false, reason: "the game server did not answer" };
    }
    const refused = refusal(entry.answer, regionID);
    if (refused) return refused;
    const book = tree();
    const index = indexOf(entry);
    const common = { ...head(entry.answer, regionID), ageMs: ageOf(entry), tradedItems: index.items.length };
    if (!index.treeAvailable) {
      return { ...common, available: false, treeAvailable: false, running: true,
        reason: "The market tree is not available on this server.",
        groups: [], ungrouped: index.items.length };
    }
    return { ...common, available: true, treeAvailable: true, running: true, ungrouped: index.ungrouped,
      groups: prunedGroups(index, book) };
  }

  return { items, prunedTree, work };
}

module.exports = { createRegionItemView, buildRegionIndex, prunedGroups, ROWS_CACHE_MS, REGIONS_MAX, DEFAULT_LIMIT, MAX_LIMIT };
