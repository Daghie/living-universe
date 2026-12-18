#!/usr/bin/env node
"use strict";

// Builds server/src/_secondary/factionMarkets/starterVendorList.json (starter shop v3, revision 2,
// price revision 2) from CCP static data, the world's itemTypes and the V1 price manifest,
// deterministically.
//
//   node tools/market-starter-vendor/buildStarterVendorList.js --sde <jsonl dir> --item-types <data.json>
//        [--out <file>]     write here instead of the committed list
//        [--check]          write nothing; exit 1 if the committed list differs from the output
//        [--report <file>]  write counts, values, sources and left-out blueprints as JSON
//
// Contents (owner, 27 Oct 2026; numbers are per station, both stations identical):
// - Every v2 row (v2Base.json) stays; only the quantities below change.
// - Blueprints: the full TQ NPC-seeded set. A published blueprint or reaction formula with a market
//   group whose product (manufacturing, else reaction) is published with metaGroup 1, none or 54.
//   20 originals each.
// - The 24 standard empire T1 frigates + Venture, 2 hulls each.
// - Every base T2 small/medium turret and launcher (no Polarized), 12 each.
// - Ammo, one-time pile: see AMMO below. T2 ammo matching the T2 weapons.
// - Owner, 28 Oct 2026: all 23 datacores (5,000 each) and the 8 generic invention decryptors (200
//   each), a one-time pile, never refilled.
// Prices (owner, 28 Oct 2026, price revision 2), one rule for every row that is not a blueprint:
//   build cost = the V1 manifest price (tools/market-seederv3/data/price-manifest.json); else the
//   item's blueprint materials (manufacturing, else reaction) at V1 / output quantity, a material
//   without a V1 price costed once more the same way ("BP-materials"); else CCP static basePrice /
//   portionSize ("S1-item"); else the row is left out and listed. Never LU catalog anchors.
//   Shop price = 1.25 x build cost, to the cent, at least 0.01 ISK. A blueprint original costs 10 x
//   its product's shop price, at least 1,000 ISK (starterVendor.js); a product that is not on the
//   shelf (capitals, structures, formulas) is priced by the same rule on the blueprint row.

const fs = require("node:fs");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const { loadBuildCosts } = require("../market-build-cost");

const ROOT = path.resolve(__dirname, "../..");
const LIST_PATH = path.join(ROOT, "server/src/_secondary/factionMarkets/starterVendorList.json");
const V2_BASE_PATH = path.join(__dirname, "v2Base.json");

const REVISION = 2;
// Price revision 2 (owner, 28 Oct 2026): build-cost prices. A world whose shop was made with older
// prices gets them once at boot (starterVendorPriceCorrection.js); REVISION stays 2 so the shop is
// not made again.
const PRICE_REVISION = 2;
const SHOP_MARKUP = 1.25;
const MIN_SHELF_PRICE_ISK = 0.01;
const DATACORE_GROUP = "Datacores";
const DATACORE_COUNT = 23;
const DATACORE_QUANTITY = 5000;
const DECRYPTOR_GROUP = "Generic Decryptor";
const DECRYPTORS = ["Accelerant Decryptor", "Attainment Decryptor", "Augmentation Decryptor", "Parity Decryptor",
  "Process Decryptor", "Symmetry Decryptor", "Optimized Attainment Decryptor", "Optimized Augmentation Decryptor"];
const DECRYPTOR_QUANTITY = 200;
const BLUEPRINT_QUANTITY = 20;
const HULL_QUANTITY = 2;
const T2_WEAPON_QUANTITY = 12;
const BLUEPRINT_PRODUCT_META = new Set([null, 1, 54]);

const FRIGATES = ["Crucifier", "Executioner", "Inquisitor", "Magnate", "Punisher", "Tormentor",
  "Bantam", "Condor", "Griffin", "Heron", "Kestrel", "Merlin",
  "Atron", "Imicus", "Incursus", "Maulus", "Navitas", "Tristan",
  "Breacher", "Burst", "Probe", "Rifter", "Slasher", "Vigil", "Venture"];

// chargeSize (dogma 128): 1 small, 2 medium. Launchers are sized by group.
const TURRET_GROUPS = ["Energy Weapon", "Hybrid Weapon", "Projectile Weapon"];
const LAUNCHER_GROUPS = { "Missile Launcher Rocket": 1, "Missile Launcher Light": 1,
  "Missile Launcher Rapid Light": 2, "Missile Launcher Heavy": 2, "Missile Launcher Heavy Assault": 2 };

// Ammo quantities per type. Rounds/crystals are sized by chargeSize, missiles by group.
const AMMO = {
  t1Rounds: { groups: ["Hybrid Charge", "Projectile Ammo"], 1: 100000, 2: 50000 },
  t1Missiles: { "Rocket": 100000, "Light Missile": 100000, "Heavy Missile": 50000, "Heavy Assault Missile": 50000 },
  t1Crystal: { group: "Frequency Crystal", quantity: 200 },
  t2Rounds: { groups: ["Advanced Blaster Charge", "Advanced Railgun Charge", "Advanced Autocannon Ammo",
    "Advanced Artillery Ammo"], 1: 20000, 2: 10000 },
  t2Crystals: { groups: ["Advanced Pulse Laser Crystal", "Advanced Beam Laser Crystal"], 1: 2000, 2: 2000 },
  t2Missiles: { "Advanced Rocket": 20000, "Advanced Light Missile": 20000, "Advanced Heavy Missile": 10000,
    "Advanced Heavy Assault Missile": 10000 },
  defender: { group: "Defender Missiles", quantity: 10000 },
  capBooster: { group: "Capacitor Booster Charge", quantity: 10000 },
  nanitePaste: { group: "Nanite Repair Paste", quantity: 5000 },
};

const round2 = (value) => Math.round(value * 100) / 100;
const shopPrice = (buildCostISK) => Math.max(MIN_SHELF_PRICE_ISK, round2(SHOP_MARKUP * buildCostISK));

function parseArgs(argv) {
  const args = { check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") args.check = true;
    else if (["--sde", "--item-types", "--out", "--report"].includes(arg)) args[arg.slice(2)] = argv[++i];
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!args.sde || !args["item-types"]) throw new Error("--sde <dir> and --item-types <data.json> are required");
  return args;
}

function readJsonl(file, onRow) {
  // The SDE files are large and line-delimited: read 4 MiB at a time, one row at a time, keeping
  // only what onRow keeps.
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.alloc(4 * 1024 * 1024);
  const decoder = new StringDecoder("utf8");  // a character split across two reads stays whole
  let rest = "";
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      const text = rest + (read ? decoder.write(buffer.subarray(0, read)) : decoder.end());
      const lines = text.split("\n");
      rest = read ? lines.pop() : "";
      for (const line of lines) if (line.trim()) onRow(JSON.parse(line));
      if (!read) break;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function loadStaticData(sdeDir, itemTypesPath) {
  const groups = new Map();
  readJsonl(path.join(sdeDir, "groups.jsonl"), (g) => groups.set(g._key, { name: g.name.en, categoryID: g.categoryID }));
  const types = new Map();
  readJsonl(path.join(sdeDir, "types.jsonl"), (t) => types.set(t._key, {
    typeID: t._key, name: t.name && t.name.en, groupID: t.groupID, published: t.published === true,
    marketGroupID: t.marketGroupID || null, metaGroupID: t.metaGroupID == null ? null : t.metaGroupID }));
  const chargeSize = new Map();
  readJsonl(path.join(sdeDir, "typeDogma.jsonl"), (d) => {
    const attr = (d.dogmaAttributes || []).find((a) => a.attributeID === 128);
    if (attr) chargeSize.set(d._key, attr.value);
  });
  const blueprints = [];
  readJsonl(path.join(sdeDir, "blueprints.jsonl"), (b) => {
    const acts = b.activities || {};
    const manufactured = acts.manufacturing && acts.manufacturing.products && acts.manufacturing.products[0];
    const reacted = acts.reaction && acts.reaction.products && acts.reaction.products[0];
    const product = manufactured || reacted;
    const activity = manufactured ? acts.manufacturing : acts.reaction;
    if (product) blueprints.push({ blueprintTypeID: b.blueprintTypeID, productTypeID: product.typeID,
      reaction: !manufactured, outputQuantity: Number(product.quantity) || 1,
      materials: (activity.materials || []).map((m) => ({ typeID: m.typeID, quantity: m.quantity })) });
  });
  // The world's itemTypes (a list): S1 prices, and proof that every row is a type the world knows.
  const worldTypes = new Map(JSON.parse(fs.readFileSync(itemTypesPath, "utf8")).types.map((t) => [t.typeID, t]));
  const inWorld = (typeID) => worldTypes.has(typeID);
  const basePrice = (typeID) => Number((worldTypes.get(typeID) || {}).basePrice) || 0;
  const portionSize = (typeID) => Number((worldTypes.get(typeID) || {}).portionSize) || 1;
  const group = (typeID) => groups.get((types.get(typeID) || {}).groupID) || { name: null, categoryID: null };
  return { types, group, chargeSize, blueprints, basePrice, portionSize, inWorld };
}

// The shared cost rule has no markup; the shop alone adds its reviewed 25%.
function loadPricing(data) {
  const costs = loadBuildCosts(data);
  return { ...costs, price(typeID) {
    const ref = costs.price(typeID);
    return ref && { ...ref, priceISK: shopPrice(ref.buildCostISK) };
  } };
}

// Blueprint groups for the report: capital ships/components/fighters, structures (Upwell, POS,
// sovereignty, Standup, reaction formulas), and everything else = station-buildable.
const CAPITAL_SHIP_GROUPS = new Set(["Carrier", "Dreadnought", "Force Auxiliary", "Supercarrier", "Titan",
  "Freighter", "Capital Industrial Ship", "Lancer Dreadnought"]);
const STRUCTURE_CATEGORIES = new Set([23, 39, 40, 46, 65, 66]);
function blueprintGroup(data, bp) {
  const product = data.types.get(bp.productTypeID);
  const g = data.group(bp.productTypeID);
  if (bp.reaction || product.metaGroupID === 54 || STRUCTURE_CATEGORIES.has(g.categoryID)) return "structures";
  if ((g.categoryID === 6 && CAPITAL_SHIP_GROUPS.has(g.name)) || g.categoryID === 87
    || g.name === "Capital Construction Components" || g.name === "Advanced Capital Construction Components") return "capital";
  return "stationBuildable";
}

function marketable(t) {
  return Boolean(t && t.published && t.marketGroupID);
}

function build(data) {
  const pricing = loadPricing(data);
  const { items: v2, blueprints: v2Blueprints } = JSON.parse(fs.readFileSync(V2_BASE_PATH, "utf8"));
  const rows = new Map();
  const report = { leftOut: [], sources: {}, added: { frigates: [], t2Weapons: [], t2Ammo: [], datacores: [], decryptors: [] } };

  const shelfRow = (t, quantity) => {
    if (!data.inWorld(t.typeID)) { report.leftOut.push({ typeID: t.typeID, name: t.name, reason: "not in the world itemTypes" }); return false; }
    const ref = pricing.price(t.typeID);
    if (!ref) { report.leftOut.push({ typeID: t.typeID, name: t.name, reason: "no build cost (no V1, blueprint materials or static basePrice)" }); return false; }
    rows.set(t.typeID, { typeID: t.typeID, name: t.name, quantity, referencePriceISK: ref.priceISK,
      buildCostISK: ref.buildCostISK, priceSource: ref.source });
    return true;
  };

  // 1. Every v2 row; its quantity is changed below only by a v3 rule.
  for (const old of v2) {
    const t = data.types.get(old.typeID);
    if (!marketable(t) || t.name !== old.name) throw new Error(`v2 row ${old.typeID} ${old.name} is not a published market type`);
    if (!shelfRow(t, old.quantity)) throw new Error(`v2 row ${old.name} has no build cost`);
  }

  // 2. Frigates.
  for (const name of FRIGATES) {
    const matches = [...data.types.values()].filter((t) => marketable(t) && t.name === name
      && data.group(t.typeID).name === "Frigate" && BLUEPRINT_PRODUCT_META.has(t.metaGroupID));
    if (matches.length !== 1) throw new Error(`frigate ${name}: ${matches.length} matches`);
    const t = matches[0];
    if (!rows.has(t.typeID)) { if (shelfRow(t, HULL_QUANTITY)) report.added.frigates.push(name); }
    else rows.get(t.typeID).quantity = HULL_QUANTITY;
  }

  // 3. T2 small and medium turrets and launchers.
  for (const t of data.types.values()) {
    if (!marketable(t) || t.metaGroupID !== 2 || !/ II$/.test(t.name) || /Polarized/.test(t.name)) continue;
    const g = data.group(t.typeID).name;
    const size = TURRET_GROUPS.includes(g) ? data.chargeSize.get(t.typeID) : LAUNCHER_GROUPS[g];
    if (size !== 1 && size !== 2) continue;
    if (!rows.has(t.typeID)) { if (shelfRow(t, T2_WEAPON_QUANTITY)) report.added.t2Weapons.push(t.name); }
    else rows.get(t.typeID).quantity = T2_WEAPON_QUANTITY;
  }

  // 4. Ammo. T1 quantities change on rows already in v2; T2 ammo is added.
  for (const row of rows.values()) {
    const t = data.types.get(row.typeID);
    const g = data.group(row.typeID).name;
    const t1 = t.metaGroupID === 1 || t.metaGroupID === null;
    const size = data.chargeSize.get(row.typeID);
    if (t1 && AMMO.t1Rounds.groups.includes(g) && AMMO.t1Rounds[size]) row.quantity = AMMO.t1Rounds[size];
    else if (t1 && AMMO.t1Missiles[g]) row.quantity = AMMO.t1Missiles[g];
    else if (t1 && g === AMMO.t1Crystal.group) row.quantity = AMMO.t1Crystal.quantity;
    else if (g === AMMO.defender.group) row.quantity = AMMO.defender.quantity;
    else if (g === AMMO.capBooster.group) row.quantity = AMMO.capBooster.quantity;
    else if (g === AMMO.nanitePaste.group) row.quantity = AMMO.nanitePaste.quantity;
  }
  for (const t of data.types.values()) {
    if (!marketable(t) || t.metaGroupID !== 2) continue;
    const g = data.group(t.typeID).name;
    const size = data.chargeSize.get(t.typeID);
    let quantity = 0;
    if (AMMO.t2Rounds.groups.includes(g)) quantity = AMMO.t2Rounds[size] || 0;
    else if (AMMO.t2Crystals.groups.includes(g)) quantity = AMMO.t2Crystals[size] || 0;
    else if (AMMO.t2Missiles[g]) quantity = AMMO.t2Missiles[g];
    if (!quantity) continue;
    if (rows.has(t.typeID)) throw new Error(`T2 ammo ${t.name} already on the shelf`);
    if (shelfRow(t, quantity)) report.added.t2Ammo.push(t.name);
  }

  // 5. Datacores and the generic decryptors (owner, 28 Oct 2026).
  const datacores = [...data.types.values()].filter((t) => marketable(t) && data.group(t.typeID).name === DATACORE_GROUP);
  if (datacores.length !== DATACORE_COUNT) throw new Error(`datacores: ${datacores.length}, expected ${DATACORE_COUNT}`);
  for (const t of datacores) {
    if (rows.has(t.typeID)) throw new Error(`datacore ${t.name} already on the shelf`);
    if (shelfRow(t, DATACORE_QUANTITY)) report.added.datacores.push(t.name);
  }
  for (const name of DECRYPTORS) {
    const matches = [...data.types.values()].filter((t) => marketable(t) && t.name === name
      && data.group(t.typeID).name === DECRYPTOR_GROUP);
    if (matches.length !== 1) throw new Error(`decryptor ${name}: ${matches.length} matches`);
    if (rows.has(matches[0].typeID)) throw new Error(`decryptor ${name} already on the shelf`);
    if (shelfRow(matches[0], DECRYPTOR_QUANTITY)) report.added.decryptors.push(name);
  }

  // 6. Blueprints: the full TQ NPC-seeded set.
  const groupCounts = {};
  for (const bp of data.blueprints) {
    const bt = data.types.get(bp.blueprintTypeID);
    const product = data.types.get(bp.productTypeID);
    if (!marketable(bt) || !product || !product.published || !BLUEPRINT_PRODUCT_META.has(product.metaGroupID)) continue;
    const group = blueprintGroup(data, bp);
    if (!data.inWorld(bt.typeID) || !data.inWorld(product.typeID)) {
      report.leftOut.push({ typeID: bt.typeID, name: bt.name, group, reason: "blueprint or product not in the world itemTypes" });
      continue;
    }
    const row = { typeID: bt.typeID, name: bt.name, quantity: BLUEPRINT_QUANTITY, blueprintOf: product.typeID };
    const onShelf = rows.get(product.typeID);
    if (!onShelf || onShelf.blueprintOf) {
      // Not on the shelf: the product is priced by the same rule on this row.
      const ref = pricing.price(product.typeID);
      if (!ref) {
        report.leftOut.push({ typeID: bt.typeID, name: bt.name, group, reason: "product has no build cost" });
        continue;
      }
      row.productReferencePriceISK = ref.priceISK;
      row.productBuildCostISK = ref.buildCostISK;
      row.priceSource = ref.source;
    }  // else priced from the shelf row by starterVendor.js
    if (rows.has(bt.typeID)) throw new Error(`duplicate blueprint ${bt.typeID}`);
    rows.set(bt.typeID, { ...row, group });  // group: stationBuildable, capital or structures (report/tests)
    groupCounts[group] = (groupCounts[group] || 0) + 1;
  }
  report.blueprintGroupCounts = groupCounts;

  for (const typeID of v2Blueprints) if (!rows.has(typeID)) throw new Error(`v2 blueprint ${typeID} missing from v3`);

  const items = [...rows.values()].sort((a, b) => a.typeID - b.typeID);
  const unknown = items.filter((row) => !data.inWorld(row.typeID));
  if (unknown.length) throw new Error(`v2 types missing from the world itemTypes: ${unknown.slice(0, 5).map((r) => r.name)}`);
  for (const row of items) {
    const key = `${row.blueprintOf ? "blueprint product " : ""}${row.priceSource || "shelf row"}`;
    report.sources[key] = (report.sources[key] || 0) + 1;
  }
  report.sanity = sanity(data, pricing, items);
  return { items, report };
}

// Owner checks, reported and tested, never silently fixed: a T1 that is not cheaper than its T2 on
// the shelf, and a row whose V1 price and blueprint-material cost are more than 3x apart.
function sanity(data, pricing, items) {
  const shelf = items.filter((row) => !row.blueprintOf);
  const byName = new Map(shelf.map((row) => [row.name, row]));
  const t1NotCheaper = [];
  for (const t2 of shelf) {
    const match = / II$/.exec(t2.name) && byName.get(t2.name.replace(/ II$/, " I"));
    if (match && !(match.referencePriceISK < t2.referencePriceISK)) {
      t1NotCheaper.push({ t1: match.name, t1PriceISK: match.referencePriceISK, t2: t2.name, t2PriceISK: t2.referencePriceISK });
    }
  }
  const v1VsMaterials = [];
  const priced = items.map((row) => (row.blueprintOf && !row.productBuildCostISK ? null
    : { typeID: row.blueprintOf || row.typeID, name: row.blueprintOf ? data.types.get(row.blueprintOf).name : row.name }))
    .filter(Boolean);
  for (const { typeID, name } of priced) {
    const v1 = pricing.v1Price(typeID);
    const materials = pricing.materialsCost(typeID);
    if (v1 > 0 && materials > 0 && (v1 / materials > 3 || materials / v1 > 3)) {
      v1VsMaterials.push({ typeID, name, v1ISK: round2(v1), materialsISK: round2(materials), ratio: round2(v1 / materials) });
    }
  }
  return { t1NotCheaper, v1VsMaterials };
}

function render(items) {
  const meta = {
    about: "Starter vendor list for NEW worlds: one-time shop at two stations, not refilled. See docs/LOCAL-MARKET-PRICES.md (Starter vendor).",
    generator: "tools/market-starter-vendor/buildStarterVendorList.js (do not edit by hand; re-run it).",
    source: "CCP static data build 3396210 and the V1 price manifest tools/market-seederv3/data/price-manifest.json. Per row priceSource: V1 the manifest price, BP-materials the item's blueprint materials at V1 per unit made (a material without a V1 price costed once more the same way; reactions alike), S1-item CCP static basePrice / portionSize. buildCostISK is that cost; referencePriceISK the shop price. Never LU catalog anchors. Not added to NPC production or GOODS.",
    owner: "v2 approved 25 Oct 2026. v3 (revision 2) owner rules 27 Oct 2026: full TQ NPC-seeded blueprint set (station-buildable, capital, structures/POS/sovereignty/Standup, reaction formulas) at 20 each; 24 standard empire T1 frigates + Venture at 2 each; every base T2 small/medium turret and launcher (no Polarized) at 12 each; one-time ammo pile (T1 S 100,000 / M 50,000, T2 S 20,000 / M 10,000, T1 crystals 200, T2 crystals 2,000, defenders 10,000, cap boosters 10,000, nanite paste 5,000). Owner 28 Oct 2026: price revision 2 (every price = build cost, shop price 1.25 x build cost, BPOs 10 x the product's shop price; LU never re-prices shop items at the two stations; a world with older shop prices is corrected once at boot) and all 23 datacores at 5,000 + the 8 generic decryptors at 200, never refilled.",
    blueprints: "Originals (ME0/TE0, unlimited runs). Price = 10 x the product's shop price (the shelf row, else productReferencePriceISK), minimum 1,000 ISK. See starterVendor.js.",
  };
  const stations = [
    { stationID: 60003760, name: "Jita IV - Moon 4 - Caldari Navy Assembly Plant" },
    { stationID: 60000682, name: "New Caldari IV - Moon 1 - Poksu Mineral Group Mineral Reserve" },
  ];
  const out = (row) => JSON.stringify(row);
  return "{\n"
    + `  "_meta": {\n${Object.entries(meta).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n")}\n  },\n`
    + `  "revision": ${REVISION},\n`
    + `  "priceRevision": ${PRICE_REVISION},\n`
    + `  "stations": [\n${stations.map((s) => `    {"stationID": ${s.stationID}, "name": ${JSON.stringify(s.name)}}`).join(",\n")}\n  ],\n`
    + `  "items": [\n${items.map((row) => `    ${out(row)}`).join(",\n")}\n  ]\n}\n`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const data = loadStaticData(args.sde, args["item-types"]);
  const { items, report } = build(data);
  const text = render(items);
  if (args.report) fs.writeFileSync(args.report, JSON.stringify({ ...report, rows: items.length }, null, 1) + "\n");
  if (args.check) {
    const same = fs.readFileSync(LIST_PATH, "utf8") === text;
    console.log(same ? "starterVendorList.json matches the generator" : "starterVendorList.json DIFFERS from the generator");
    process.exitCode = same ? 0 : 1;
    return;
  }
  fs.writeFileSync(args.out || LIST_PATH, text);
  console.log(`wrote ${items.length} rows (revision ${REVISION}, price revision ${PRICE_REVISION}) to ${args.out || LIST_PATH}`);
}

if (require.main === module) main();

module.exports = { build, render, loadStaticData, REVISION, PRICE_REVISION, SHOP_MARKUP };
