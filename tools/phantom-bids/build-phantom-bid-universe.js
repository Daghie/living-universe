#!/usr/bin/env node
"use strict";

// Builds the phantom NPC buy-order universe (b21, owner 7 Nov 2026) from static data only:
//   server/src/_secondary/phantomBids/phantomBidUniverse.json   what may be bid on, with a reference bid and a hard ceiling
//   tools/phantom-bids/phantomBidCoverage.json                  what was listed, priced, left out and why
//
//   node tools/phantom-bids/build-phantom-bid-universe.js [--root <repo>] [--out <file>] [--report <file>] [--check]
//
// Research and numbers: internal-docs/RESEARCH-phantom-prices-loot-20261107.md. Config: phantomBidConfig.json.
// Plan: internal-docs/PLAN-phantom-buy-orders-20261107.md section 0.
//
// What is enumerated (every typeID reachable from):
//   - every rat loot rule table (npcLootTables selectors resolved through npcLoot.js, explicit and required drops);
//   - every hackable-container table (dungeon/containerLootTables.js: all pool constants, plus a seeded sweep of
//     every profile x role x faction x security band);
//   - every ore, ice, gas, mineral, moon and salvage type (the outputs of mining and exploration sites);
//   - every item a mission pays as a reward (missionAuthority). Mission NPC loot tables are "pending" (empty) today.
// Left out, with a reason in the coverage report: unpublished, not on the market (this also removes mission
// objective items and unsellable goods), blueprints, ships, skills, compressed ore, anything with no price.
//
// Price chain (no price is ever invented):
//   1. manifest price, else blueprint materials, else static basePrice / portionSize (tools/market-build-cost.js);
//   2. capped at the real TQ Jita price when the chain is more than 3x above it (never raised);
//   3. capped at 4x the median of its item group;
//   4. capped at the lowest LU catalog anchor of the good; salvage is always held to 25,000 (the catalog prices some
//      T2 salvage at the TQ level in its trade goods, which would be a 60-100x loop against the 25,000 tier);
//   5. no price of its own: estimated from the priced T1 items of its group (median x meta factor), flagged
//      `estimated` with a lower per-row cap (`rowCapISK`); no priced item in the group: left out.
// Bid: fraction x reference (config). Ceiling (absolute, applied by the runtime after spread, jitter and security):
//   min(0.65 x anchor, 0.7 x lowest NPC ask, 0.65 x reference, 0.9 x best reprocess return), where the lowest NPC ask is
//   min(0.8 x anchor = local price floor, starter-shop price).

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const CONFIG_PATH = path.join(__dirname, "phantomBidConfig.json");
const TQ_REFERENCE_PATH = path.join(__dirname, "data/tqReference.json");
const UNIVERSE_PATH = path.join(ROOT, "server/src/_secondary/phantomBids/phantomBidUniverse.json");
const REPORT_PATH = path.join(__dirname, "phantomBidCoverage.json");
const UNIVERSE_VERSION = 1;

const round2 = (value) => Math.round(value * 100) / 100;
const floor2 = (value) => Math.floor(value * 100 + 1e-9) / 100;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

function compileRegexes(sources) {
  return sources.map((source) => new RegExp(source, "i"));
}

function kindOf(type, config) {
  const k = config.kinds;
  if (k.mineralGroups.includes(type.groupName)) return "mineral";
  if (k.iceGroups.includes(type.groupName)) return "ice";
  if (k.gasGroups.includes(type.groupName)) return "gas";
  if (k.salvageGroups.includes(type.groupName)) return "salvage";
  if (type.categoryID === k.oreCategoryID) return "ore";
  if (type.categoryID === k.ammoCategoryID) return "ammo";
  if (k.moduleCategoryIDs.includes(type.categoryID)) return "module";
  if (k.droneCategoryIDs.includes(type.categoryID)) return "drone";
  return "commodity";
}

function isSpecial(type, config) {
  const s = config.special;
  if (s.metaGroupIDs.includes(type.metaGroupID)) return true;
  if (s.groupNames.includes(type.groupName)) return true;
  return compileRegexes(s.nameRegex).some((re) => re.test(type.name));
}

function fractionOf(type, kind, special, config) {
  const f = config.fractions;
  if (special) return f.special;
  if (String(type.groupName).endsWith(f.moonGroupNameSuffix)) return f.moonFraction;
  if (f.midValueGroups.names.includes(type.groupName)) return f.midValueGroups.fraction;
  return f[kind];
}

// Every NPC ask a player could buy this type from, as prices: the local-price floor (0.8 x anchor), the faction
// surplus floor (the trade valuation moves within 0.5-2x the anchor; Market review cb4257e1), the starter shop,
// the reviewed moon price, and the universe-wide v3 seed ask (sell_multiplier x cost, 3.0 by default).
// `chainPrice` is the price chain value before any cap (null for an estimate: nothing seeds an estimated price).
function npcAsks(inputs, config, typeID, anchor, chainPrice) {
  const c = config.ceiling;
  const asks = [];
  if (anchor > 0) {
    asks.push(c.localAskFloorFactor * anchor);
    if (inputs.surplusAskTypeIDs.has(typeID)) asks.push(c.surplusAskFloorFactor * anchor);
  }
  const shop = inputs.shopPrices.get(typeID);
  if (shop > 0) asks.push(shop);
  const moon = inputs.moonPrices.get(typeID);
  if (moon > 0) asks.push(moon);
  if (chainPrice > 0) asks.push(c.seedSellMultiplier * chainPrice);
  return asks;
}

// Pure builder. `inputs` (all Maps unless noted):
//   types        typeID -> { typeID, name, groupID, groupName, categoryID, marketGroupID, published, volume, metaGroupID }
//   sources      typeID -> Set of source tags (candidates)
//   surplusAskTypeIDs  Set of typeIDs a faction may list as surplus (ask can sit at 0.5 x anchor)
//   moonPrices   typeID -> reviewed moon ISK price (a faction moon ask)
//   priceFor     function(typeID) -> { price, source } | null   (manifest -> blueprint materials -> basePrice)
//   tq           typeID -> { sell, buy }    real TQ Jita prices (cap only)
//   anchors      typeID -> LU catalog anchor ISK
//   shopPrices   typeID -> starter-shop price ISK
//   reprocess    typeID -> [{ typeID, quantity }]  (per portionSize units)
//   portionSize  typeID -> units per reprocess batch
//   missionObjectiveTypeIDs  Set
//   generatedAt  string (data date, keeps the output reproducible)
function buildUniverse(inputs, config) {
  const excludeRegex = compileRegexes(config.exclude.nameRegex);
  const skipped = [];
  const skip = (typeID, reason) => {
    const t = inputs.types.get(typeID);
    skipped.push({ typeID, name: t ? t.name : null, groupName: t ? t.groupName : null, reason });
  };

  // 1. Candidates that may be sold at all.
  const stage1 = [];
  const unpriced = [];
  for (const typeID of [...inputs.sources.keys()].sort((a, b) => a - b)) {
    const type = inputs.types.get(typeID);
    if (!type) { skip(typeID, "unknown-type"); continue; }
    if (type.published === false) { skip(typeID, "unpublished"); continue; }
    if (config.exclude.categoryIDs.includes(type.categoryID)) { skip(typeID, "excluded-category"); continue; }
    if (excludeRegex.some((re) => re.test(type.name))) { skip(typeID, "excluded-name"); continue; }
    if (config.exclude.requireMarketGroup && !type.marketGroupID) {
      skip(typeID, inputs.missionObjectiveTypeIDs.has(typeID) ? "mission-objective" : "unsellable-no-market-group");
      continue;
    }
    const priced = inputs.priceFor(typeID);
    if (!priced || !(priced.price > 0)) { unpriced.push({ typeID, type }); continue; }
    stage1.push({ typeID, type, price: priced.price, chainPrice: priced.price, priceSource: priced.source, notes: [] });
  }

  // 2. Cap by real TQ, then by the group median, then by the LU anchor.
  const p = config.price;
  for (const row of stage1) {
    const tq = inputs.tq.get(row.typeID);
    const tqPrice = tq ? (tq.sell || tq.buy || 0) : 0;
    if (tqPrice > 0 && row.price > p.tqDisagreeFactor * tqPrice) { row.price = tqPrice; row.notes.push("tq-cap"); }
  }
  const byGroup = new Map();
  for (const row of stage1) {
    if (!byGroup.has(row.type.groupID)) byGroup.set(row.type.groupID, []);
    byGroup.get(row.type.groupID).push(row.price);
  }
  const groupMedian = new Map([...byGroup].map(([groupID, prices]) => [groupID, median(prices)]));

  // Owner 7 Nov: ALL loot is bid on. A type with no price of its own is estimated from the priced T1 items of its
  // own group (median) times a meta factor, flagged `estimated`, and given a lower per-row ISK cap. A group with no
  // priced item leaves the type out (nothing to estimate from). The estimate then meets every cap below.
  const e = config.estimate;
  const t1Prices = new Map();
  for (const row of stage1) {
    if (!e.t1MetaGroupIDs.includes(row.type.metaGroupID)) continue;
    if (!t1Prices.has(row.type.groupID)) t1Prices.set(row.type.groupID, []);
    t1Prices.get(row.type.groupID).push(row.price);
  }
  const tqT1ByGroup = new Map();
  const tqPricesOfT1 = (groupID) => {
    if (!tqT1ByGroup.has(groupID)) {
      const prices = [];
      for (const t of inputs.types.values()) {
        if (t.groupID !== groupID || t.published === false || !t.marketGroupID || !e.t1MetaGroupIDs.includes(t.metaGroupID)) continue;
        const tq = inputs.tq.get(t.typeID);
        if (tq && tq.sell > 0) prices.push(tq.sell);
      }
      tqT1ByGroup.set(groupID, prices);
    }
    return tqT1ByGroup.get(groupID);
  };
  for (const { typeID, type } of unpriced) {
    const t1 = t1Prices.get(type.groupID);
    let base = t1 && t1.length ? median(t1) : groupMedian.get(type.groupID);
    let basis = "group";
    if (!(base > 0)) {
      // The group has no priced item at all (for example every armor coating). Last resort: the real TQ Jita sell
      // price of the group's published T1 market items, which is liquid for plain T1 goods.
      base = median(tqPricesOfT1(type.groupID));
      basis = "tq-t1";
    }
    if (!(base > 0)) { skip(typeID, "no-price"); continue; }
    const factor = e.metaFactor[String(type.metaGroupID)] ?? e.metaFactor.default;
    let price = base * factor;
    const tq = inputs.tq.get(typeID);
    const tqPrice = tq ? (tq.sell || tq.buy || 0) : 0;
    const notes = basis === "tq-t1" ? ["estimated", "estimated-from-tq-t1"] : ["estimated"];
    if (tqPrice > 0 && price > p.tqDisagreeFactor * tqPrice) { price = tqPrice; notes.push("tq-cap"); }
    stage1.push({ typeID, type, price, priceSource: "ESTIMATE", notes, estimated: true });
  }
  stage1.sort((a, b) => a.typeID - b.typeID);
  for (const row of stage1) {
    const limit = p.groupMedianFactor * groupMedian.get(row.type.groupID);
    if (row.price > limit) { row.price = limit; row.notes.push("group-median-cap"); }
    row.kind = kindOf(row.type, config);
    const anchor = inputs.anchors.get(row.typeID);
    if (anchor > 0) {
      row.anchor = anchor;
      if (row.price > anchor) { row.price = anchor; row.notes.push("anchor-cap"); }
    }
    // The catalog gives some T2 salvage the TQ price (trade goods) and some 25,000 (procurement), so salvage is
    // always held to the tier-3 anchor: TQ-level bids would be a 60-100x loop against the 25,000 tier.
    if (row.kind === "salvage" && row.price > p.salvageNoAnchorCap) {
      row.price = p.salvageNoAnchorCap; row.notes.push("salvage-default-anchor-cap");
    }
  }

  // 3. Ceilings (pass 1), then the reprocess ceiling from the ceilings of the outputs (pass 2).
  const c = config.ceiling;
  for (const row of stage1) {
    row.special = isSpecial(row.type, config);
    const parts = [c.genericReferenceFactor * row.price];
    if (row.anchor) parts.push(c.anchorFactor * row.anchor);
    const asks = npcAsks(inputs, config, row.typeID, row.anchor, row.estimated ? null : row.chainPrice);
    if (asks.length) parts.push(c.lowestAskFactor * Math.min(...asks));
    row.ceiling = Math.min(...parts);
  }
  // Outputs can reprocess further (a module into plates into minerals), so lower ceilings are propagated until
  // none changes. Ceilings only fall, so this ends; the cap is a guard.
  for (const row of stage1) row.ceiling = floor2(row.ceiling);
  const rowByType = new Map(stage1.map((row) => [row.typeID, row]));
  for (let pass = 0; pass < 20; pass += 1) {
    let changed = false;
    for (const row of stage1) {
      const outputs = inputs.reprocess.get(row.typeID);
      if (!outputs || !outputs.length) continue;
      const portion = inputs.portionSize.get(row.typeID) || 1;
      let value = 0;
      for (const out of outputs) {
        const outRow = rowByType.get(out.typeID);
        let unit;
        if (outRow) unit = outRow.ceiling;
        else {
          const chain = inputs.priceFor(out.typeID);
          unit = chain && chain.price > 0 ? c.genericReferenceFactor * chain.price : 0;
        }
        value += (out.quantity / portion) * unit;
      }
      const reprocessLimit = floor2(c.reprocessMargin * c.reprocessYield * value);
      if (reprocessLimit < row.ceiling) {
        row.ceiling = reprocessLimit;
        if (!row.notes.includes("reprocess-ceiling")) row.notes.push("reprocess-ceiling");
        changed = true;
      }
    }
    if (!changed) break;
  }

  // 4. Bids, ranges, report.
  const rangesByID = new Map();
  const listed = [];
  for (const row of stage1) {
    const ceiling = row.ceiling;
    const fraction = fractionOf(row.type, row.kind, row.special, config);
    const base = Math.min(round2(fraction * row.price), ceiling);
    if (!(base >= p.minReferenceISK) || !(ceiling >= p.minReferenceISK)) { skip(row.typeID, "below-minimum-bid"); continue; }
    const grade = row.special ? "special" : "common";
    const item = { typeID: row.typeID, base: floor2(base), ceiling, class: grade, grade };
    if (row.estimated) {
      item.estimated = true;
      item.rowCapISK = row.special ? e.rowCapISK.special : e.rowCapISK.common;
    }
    if (row.type.volume > 0) item.volume = Math.round(row.type.volume * 10000) / 10000;
    let range = rangesByID.get(row.type.groupID);
    if (!range) {
      range = { rangeID: row.type.groupID, name: row.type.groupName, kind: row.kind, items: [] };
      rangesByID.set(row.type.groupID, range);
    } else if (range.kind !== row.kind) {
      throw new Error(`group ${row.type.groupName} (${row.type.groupID}) maps to two kinds: ${range.kind} and ${row.kind}`);
    }
    range.items.push(item);
    listed.push({ typeID: row.typeID, name: row.type.name, groupName: row.type.groupName, kind: row.kind, class: item.class,
      priceSource: row.priceSource, notes: row.notes, sources: [...inputs.sources.get(row.typeID)].sort() });
  }
  const ranges = [...rangesByID.values()].sort((a, b) => a.rangeID - b.rangeID);
  for (const range of ranges) range.items.sort((a, b) => a.typeID - b.typeID);

  const count = (rows, pick) => rows.reduce((acc, row) => {
    for (const key of [].concat(pick(row))) acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
  const sortedKeys = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : 1)));
  skipped.sort((a, b) => a.typeID - b.typeID);
  const report = {
    version: UNIVERSE_VERSION,
    candidates: inputs.sources.size,
    listed: listed.length,
    skipped: skipped.length,
    skippedByReason: sortedKeys(count(skipped, (row) => row.reason)),
    listedByKind: sortedKeys(count(listed, (row) => row.kind)),
    listedByClass: sortedKeys(count(listed, (row) => row.class)),
    listedByPriceSource: sortedKeys(count(listed, (row) => row.priceSource)),
    listedByNote: sortedKeys(count(listed, (row) => (row.notes.length ? row.notes : ["none"]))),
    listedBySource: sortedKeys(count(listed, (row) => row.sources.map((tag) => tag.split(":")[0]))),
    ranges: ranges.length,
    items: listed.length,
    skippedItems: skipped,
    listedItems: listed,
  };
  const universe = { version: UNIVERSE_VERSION, generatedAt: inputs.generatedAt,
    coverage: { candidates: report.candidates, listed: report.listed, skipped: report.skipped, estimated: report.listedByNote.estimated || 0,
      skippedUnpriced: report.skippedByReason["no-price"] || 0 },
    ranges };
  return { universe, report };
}

// Anti-loop audit over a finished universe; the unit test calls it and a mutant that drops the ceiling fails it.
// Returns a list of violations (empty = clean).
function auditUniverse(universe, inputs, config) {
  const c = config.ceiling;
  const violations = [];
  const itemByID = new Map();
  for (const range of universe.ranges) for (const item of range.items) itemByID.set(item.typeID, item);
  for (const [typeID, item] of itemByID) {
    const anchor = inputs.anchors.get(typeID);
    const note = (what) => violations.push({ typeID, what, base: item.base, ceiling: item.ceiling });
    if (!(item.base <= item.ceiling)) note("base-above-ceiling");
    if (anchor > 0 && item.ceiling > c.anchorFactor * anchor + 0.005) note("ceiling-above-0.65-anchor");
    const chain = item.estimated ? null : inputs.priceFor(typeID);
    const asks = npcAsks(inputs, config, typeID, anchor, chain ? chain.price : null);
    if (asks.length && item.ceiling > c.lowestAskFactor * Math.min(...asks) + 0.005) note("ceiling-above-0.7-lowest-ask");
    const outputs = inputs.reprocess.get(typeID);
    if (outputs && outputs.length) {
      const portion = inputs.portionSize.get(typeID) || 1;
      let value = 0;
      for (const out of outputs) {
        const outItem = itemByID.get(out.typeID);
        if (outItem) value += (out.quantity / portion) * outItem.ceiling;
      }
      // Only outputs that are themselves in the universe are checked here (the builder also counted unlisted ones).
      if (value > 0 && item.ceiling > c.reprocessMargin * c.reprocessYield * value + 0.01 && outputs.every((out) => itemByID.has(out.typeID))) {
        note("ceiling-above-reprocess-return");
      }
    }
  }
  return violations;
}

// ---- Real-data loading (needs the repo's static data; kept apart from the pure builder) ----

function readJsonLines(file, onRow) {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) if (line.trim()) onRow(JSON.parse(line));
}

function collectStrings(value, out, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") out.add(value);
  else if (Array.isArray(value)) for (const entry of value) collectStrings(entry, out, depth + 1);
  else if (typeof value === "object") for (const entry of Object.values(value)) collectStrings(entry, out, depth + 1);
}

function loadInputs(root = ROOT, options = {}) {
  const { loadStaticData } = require(path.join(root, "tools/market-starter-vendor/buildStarterVendorList.js"));
  const { loadBuildCosts, findSdeDirectory } = require(path.join(root, "tools/market-build-cost.js"));
  const sdeDir = options.sdeDir || findSdeDirectory(root);
  const itemTypesPath = options.itemTypesPath || path.join(root, "_local/gameStore/data/itemTypes/data.json");
  const staticData = loadStaticData(sdeDir, itemTypesPath);
  const costs = loadBuildCosts(staticData);
  const itemRows = JSON.parse(fs.readFileSync(itemTypesPath, "utf8")).types;

  const types = new Map();
  const typeIDByName = new Map();
  const portionSize = new Map();
  for (const row of itemRows) {
    const sdeType = staticData.types.get(row.typeID);
    types.set(row.typeID, { typeID: row.typeID, name: row.name, groupID: row.groupID, groupName: row.groupName,
      categoryID: row.categoryID, marketGroupID: row.marketGroupID || null, published: row.published !== false,
      volume: Number(row.volume) || 0, metaGroupID: sdeType ? sdeType.metaGroupID : null });
    portionSize.set(row.typeID, Number(row.portionSize) || 1);
    if (row.published !== false && !typeIDByName.has(row.name)) typeIDByName.set(row.name, row.typeID);
  }

  const sources = new Map();
  const tag = (typeID, source) => {
    if (!sources.has(typeID)) sources.set(typeID, new Set());
    sources.get(typeID).add(source);
  };

  // Rat loot rule tables.
  const npcLoot = require(path.join(root, "server/src/space/npc/npcLoot.js"));
  const lootTables = JSON.parse(fs.readFileSync(path.join(root, "tools/DatabaseCreator/staticTables/npcLootTables/data.json"), "utf8")).lootTables;
  const lootTableSummary = [];
  for (const table of lootTables) {
    const ids = new Set();
    for (const selector of table.selectors || []) {
      for (const itemType of npcLoot._testing.getRuleCandidatePool(selector)) ids.add(itemType.typeID);
    }
    for (const field of ["entries", "guaranteedEntries", "requiredDrops"]) {
      for (const entry of table[field] || []) if (entry.typeID > 0) ids.add(Number(entry.typeID));
    }
    for (const typeID of ids) tag(typeID, `rat:${table.lootTableID}`);
    lootTableSummary.push({ lootTableID: table.lootTableID, items: ids.size });
  }

  // Hackable containers: every pool constant, plus a seeded sweep of every profile, role, faction and band.
  const containers = require(path.join(root, "server/src/services/dungeon/containerLootTables.js"));
  const names = new Set();
  for (const [key, value] of Object.entries(containers)) if (key !== "__testing" && typeof value !== "function") collectStrings(value, names);
  for (const name of [...names].sort()) {
    if (typeIDByName.has(name)) tag(typeIDByName.get(name), "can");
  }
  const profiles = {
    pirate_relic_loot: ["relic_debris", "relic_rubble", "relic_remains", "relic_ruins"],
    pirate_data_loot: Object.keys(containers.DATA_CAN_ROLLS),
    ghost_research_loot: ["lesser", "standard", "improved", "research_cache", "bonus"],
    sleeper_relic_loot: ["relic"],
    sleeper_data_loot: ["data"],
  };
  const factions = ["Angel Cartel", "Blood Raider", "Guristas", "Sansha's", "Serpentis"];
  for (const [profileKey, roles] of Object.entries(profiles)) {
    for (const role of roles) {
      for (const securityBand of ["highsec", "lowsec", "nullsec"]) {
        for (const faction of profileKey.startsWith("pirate") ? factions : ["x"]) {
          for (let wormholeClassID = 1; wormholeClassID <= (profileKey.startsWith("sleeper") ? 6 : 1); wormholeClassID += 1) {
            for (let i = 0; i < 120; i += 1) {
              const rolled = containers.rollTieredContainerLoot({ profileKey, role, siteLabel: `${faction} ${role}`, securityBand,
                wormholeClassID, seed: `phantom-universe:${profileKey}:${role}:${faction}:${securityBand}:${wormholeClassID}:${i}` });
              for (const entry of rolled || []) tag(entry.itemType.typeID, "can");
            }
          }
        }
      }
    }
  }

  // Mining and exploration site outputs.
  const miningGroups = new Set(["Mineral", "Ice Product", "Harvestable Cloud", "Salvaged Materials", "Moon Materials", "Ancient Salvage"]);
  for (const row of itemRows) {
    if (row.categoryID === 25 || miningGroups.has(row.groupName)) tag(row.typeID, "mining-site");
  }

  // Mission rewards (items) and mission objective items.
  const missions = JSON.parse(fs.readFileSync(path.join(root, "tools/DatabaseCreator/staticTables/missionAuthority/data.json"), "utf8")).missionsByID;
  const missionObjectiveTypeIDs = new Set();
  for (const mission of Object.values(missions)) {
    for (const key of ["courierMission", "killMission"]) {
      if (mission[key] && mission[key].objectiveTypeID) missionObjectiveTypeIDs.add(Number(mission[key].objectiveTypeID));
    }
    const rewards = mission.missionRewards || {};
    for (const key of ["reward", "bonusReward"]) {
      const typeID = rewards[key] && Number(rewards[key].rewardTypeID);
      if (typeID && types.has(typeID) && types.get(typeID).name !== "Credits") tag(typeID, "mission-reward");
    }
  }

  // Reference data.
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "tools/market-seederv3/data/price-manifest.json"), "utf8"));
  const tqFile = JSON.parse(fs.readFileSync(options.tqReferencePath || TQ_REFERENCE_PATH, "utf8"));
  const tq = new Map(Object.entries(tqFile.types).map(([typeID, row]) => [Number(typeID), row]));
  const catalog = require(path.join(root, "server/src/space/npc/ambientTraffic/livingEconomyCatalog.js"));
  const anchors = new Map();
  for (const list of [catalog.GOODS, catalog.PROCUREMENT_GOODS, catalog.PROCUREMENT_INPUT_GOODS, catalog.TRADE_GOODS]) {
    // The lowest anchor any catalog list gives a type (the lists disagree for some salvage).
    for (const good of list || []) {
      if (good && good.priceAnchor > 0 && !(anchors.get(good.typeID) <= good.priceAnchor)) anchors.set(good.typeID, good.priceAnchor);
    }
  }
  const shopList = JSON.parse(fs.readFileSync(path.join(root, "server/src/_secondary/factionMarkets/starterVendorList.json"), "utf8"));
  const shopPrices = new Map();
  for (const row of shopList.items) if (!row.blueprintOf && row.referencePriceISK > 0) shopPrices.set(row.typeID, row.referencePriceISK);

  // Faction surplus asks: the trade valuation prices mineral, ice and finished goods within 0.5-2x the anchor.
  const { classify } = require(path.join(root, "server/src/_secondary/factionMarkets/index.js"));
  const surplusAskTypeIDs = new Set();
  for (const list of [catalog.GOODS, catalog.PROCUREMENT_GOODS, catalog.PROCUREMENT_INPUT_GOODS, catalog.TRADE_GOODS]) {
    for (const good of list || []) {
      if (good && ["mineral", "ice", "finished"].includes(classify(good, catalog))) surplusAskTypeIDs.add(good.typeID);
    }
  }
  const moonFile = JSON.parse(fs.readFileSync(path.join(root, "server/src/_secondary/factionMarkets/moonMaterialPrices.json"), "utf8"));
  const moonPrices = new Map();
  for (const material of moonFile.materials || []) {
    if (typeIDByName.has(material.name) && material.priceISK > 0) moonPrices.set(typeIDByName.get(material.name), material.priceISK);
  }

  const reprocess = new Map();
  readJsonLines(path.join(sdeDir, "typeMaterials.jsonl"), (row) => {
    reprocess.set(row._key, (row.materials || []).map((m) => ({ typeID: m.materialTypeID, quantity: m.quantity })));
  });

  const priceFor = (typeID) => {
    const ref = costs.price(typeID);
    return ref ? { price: ref.buildCostISK, source: ref.source } : null;
  };
  return { types, sources, priceFor, tq, anchors, shopPrices, surplusAskTypeIDs, moonPrices, reprocess, portionSize, missionObjectiveTypeIDs,
    generatedAt: manifest.generatedAt, lootTableSummary };
}

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

function render(value) {
  return `${JSON.stringify(value, null, 1)}\n`;
}

function parseArgs(argv) {
  const args = { check: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--check") args.check = true;
    else if (["--root", "--out", "--report"].includes(argv[i])) args[argv[i].slice(2)] = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = args.root ? path.resolve(args.root) : ROOT;
  const config = loadConfig();
  const inputs = loadInputs(root);
  const { universe, report } = buildUniverse(inputs, config);
  report.lootTables = inputs.lootTableSummary;
  const violations = auditUniverse(universe, inputs, config);
  if (violations.length) {
    console.error(`${violations.length} anti-loop violations, first: ${JSON.stringify(violations[0])}`);
    process.exit(2);
  }
  const outPath = args.out || UNIVERSE_PATH;
  const reportPath = args.report || REPORT_PATH;
  if (args.check) {
    const same = fs.existsSync(outPath) && fs.readFileSync(outPath, "utf8") === render(universe)
      && fs.existsSync(reportPath) && fs.readFileSync(reportPath, "utf8") === render(report);
    console.log(same ? "phantom universe is current" : "phantom universe differs: re-run without --check");
    process.exit(same ? 0 : 1);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, render(universe));
  fs.writeFileSync(reportPath, render(report));
  console.log(`ranges ${report.ranges}, items ${report.listed}, skipped ${report.skipped}`);
  console.log(JSON.stringify({ skippedByReason: report.skippedByReason, listedByKind: report.listedByKind, listedByClass: report.listedByClass,
    listedByPriceSource: report.listedByPriceSource, listedByNote: report.listedByNote }, null, 1));
}

if (require.main === module) main();

module.exports = { buildUniverse, auditUniverse, loadInputs, loadConfig, render, kindOf, isSpecial, UNIVERSE_PATH, REPORT_PATH, CONFIG_PATH, UNIVERSE_VERSION };
