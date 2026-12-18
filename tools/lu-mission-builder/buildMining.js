#!/usr/bin/env node
"use strict";

// Mission builder v1 (#565), mining: builds the committed catalog of LU mining missions from the stock mining
// pack. Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md sections 2.6, 9 and 12.
//
//   node tools/lu-mission-builder/buildMining.js [--out-dir <dir>] [--accept-changes]
//
// Reads content-packs/evejs-mining-missions-1.3.1.json (40 pockets, levels 1-4) and writes, next to the runtime
// code, two GENERATED files (never edit them by hand; edit this tool and re-run):
//   generated/mining.json        the pinned template index list and one row per LU mining mission (title, text,
//                                ore, amount, rock quantities, level). Small; loaded at boot for the shells.
//   generated/mining-sites.json  the pack's 40 pocket templates, copied unchanged (compact). Large; read on the
//                                first accept or site read, never at boot.
//
// Rules the tool enforces (and tests/luMissionsMining.test.js re-checks over every row):
//   - own-level mission = the pack pocket as the stock mission has it; rock quantities add up to the objective
//     exactly (b28 rule: no leftover ore). Level-shifted missions rescale the rocks to the new objective, again
//     summing to it exactly, one rock never below 1.
//   - ice and gas pockets exist at their own level only (they need ice and gas modules); every other pocket
//     gets exactly one more placement: L1-L3 one level UP (more ore, same pocket), L4 one level DOWN to L3
//     (mining agents stop at level 4). 40 own + 34 shifted = 74 missions.
//   - the amount of a shifted mission is the pocket's volume (m3) times the ratio of the median stock volume of
//     the target level to the source level, kept inside the range the stock pockets of that level use.
//   - content IDs never change: the template index of a pack pocket is pinned in the committed catalog (new
//     pockets are appended), and an ID whose ore, amount or pocket would change is refused without
//     --accept-changes (a changed mission must get a new ID; retire the old one instead).
// Needs the item reference data (_local/gameStore/data) for ore names and volumes.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const REPO_ROOT = path.resolve(__dirname, "../..");
const LU_DIR = path.join(REPO_ROOT, "server", "src", "_secondary", "luMissions");
const PACK_PATH = path.join(REPO_ROOT, "content-packs", "evejs-mining-missions-1.3.1.json");
const argv = process.argv.slice(2);
const outDirArg = argv.indexOf("--out-dir");
const OUT_DIR = outDirArg >= 0 && argv[outDirArg + 1] ? path.resolve(argv[outDirArg + 1]) : path.join(LU_DIR, "generated");
const ACCEPT_CHANGES = argv.includes("--accept-changes");

const contentIds = require(path.join(LU_DIR, "contentIds.js"));
const { luTitle } = require(path.join(LU_DIR, "shells.js"));
const miningText = require("./miningText.js");
const { ratsOf, ratCount } = require(path.join(LU_DIR, "miningRats.js"));
const { readResolvedPack } = require("./references.js");

const MAX_LEVEL = 4; // mining agents stop at level 4 (level 5 stays stock)
const MAX_ROCKS = 24; // the site service's own cap for mining rocks is far above this; guards the build only

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Largest-remainder rescale: integer parts that add up to `total`, each at least 1, in the original order.
function scaleRocks(quantities, total) {
  if (!(total >= quantities.length)) throw new Error(`cannot split ${total} over ${quantities.length} rocks`);
  const sum = quantities.reduce((a, b) => a + b, 0);
  const exact = quantities.map((q) => (q / sum) * total);
  const parts = exact.map((x) => Math.max(1, Math.floor(x)));
  let diff = total - parts.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; diff > 0; k += 1, diff -= 1) parts[order[k % order.length].i] += 1;
  // Over-allocation can only come from the "at least 1" floor; take it back from the biggest rocks.
  while (diff < 0) {
    let big = 0;
    for (let i = 1; i < parts.length; i += 1) if (parts[i] > parts[big]) big = i;
    if (parts[big] <= 1) throw new Error("cannot rescale rocks");
    parts[big] -= 1;
    diff += 1;
  }
  return parts;
}

function loadPack() {
  // Resolved view (stock 261126.2 rebuilds rocks, objective and mission data from the built tables at load).
  const { pack, raw, templates } = readResolvedPack(PACK_PATH);
  return { pack, templates, sha256: crypto.createHash("sha256").update(raw).digest("hex") };
}

function loadItemData() {
  const registry = require(path.join(REPO_ROOT, "server", "src", "services", "inventory", "itemTypeRegistry.js"));
  return (typeID) => {
    const item = registry.resolveItemByTypeID(typeID);
    if (!item || !(Number(item.volume) > 0) || !item.name) {
      throw new Error(`item reference data has no usable type ${typeID} (is _local/gameStore/data linked?)`);
    }
    return { name: String(item.name), volume: Number(item.volume) };
  };
}

function readPrevious() {
  const file = path.join(OUT_DIR, "mining.json");
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function build() {
  const { pack, templates, sha256 } = loadPack();
  const itemOf = loadItemData();
  const previous = readPrevious();

  // 1. Pinned template index: previous indices stay, new pockets are appended in dungeon ID order.
  const pinned = new Map((previous ? previous.templates : []).map((t) => [t.dungeonID, t.index]));
  const dungeonIDs = Object.keys(templates).map((id) => Number(id.split(":")[1])).sort((a, b) => a - b);
  for (const dungeonID of pinned.keys()) {
    if (!dungeonIDs.includes(dungeonID)) throw new Error(`pack no longer has pinned pocket ${dungeonID}; retire its IDs explicitly`);
  }
  let nextIndex = [...pinned.values()].reduce((a, b) => Math.max(a, b), -1) + 1;
  for (const dungeonID of dungeonIDs) {
    if (!pinned.has(dungeonID)) pinned.set(dungeonID, nextIndex++);
  }
  if (nextIndex > contentIds.MINING_MAX_TEMPLATES) throw new Error("mining template index block is full");

  // 2. One entry per pocket.
  const pockets = dungeonIDs.map((dungeonID) => {
    const template = templates[`client-dungeon:${dungeonID}`];
    const resource = template.missionResource;
    const hints = template.populationHints;
    const rocks = (hints.miningRocks || []).map((rock) => Number(rock.quantity));
    const objectiveTypeID = Number(resource.objectiveTypeID);
    const objectiveQuantity = Number(resource.objectiveQuantity);
    const item = itemOf(objectiveTypeID);
    const family = String(resource.resourceFamily);
    if (!["ore", "ice", "gas"].includes(family)) throw new Error(`pocket ${dungeonID}: family ${family}`);
    if (rocks.length < 1 || rocks.length > MAX_ROCKS) throw new Error(`pocket ${dungeonID}: ${rocks.length} rocks`);
    for (const rock of hints.miningRocks) {
      if (Number(rock.typeID) !== objectiveTypeID) throw new Error(`pocket ${dungeonID}: rock type ${rock.typeID} != objective ${objectiveTypeID}`);
    }
    if (rocks.reduce((a, b) => a + b, 0) !== objectiveQuantity) {
      throw new Error(`pocket ${dungeonID}: rocks ${rocks.join("+")} != objective ${objectiveQuantity}`);
    }
    const level = Number(resource.missionLevel);
    if (!(level >= 1 && level <= MAX_LEVEL)) throw new Error(`pocket ${dungeonID}: level ${level}`);
    return {
      index: pinned.get(dungeonID),
      dungeonID,
      name: String(template.resolvedName),
      story: /\(\d+ of \d+\)/.test(String(template.resolvedName)),
      family,
      objectiveTypeID,
      oreName: item.name,
      volume: item.volume,
      level,
      quantity: objectiveQuantity,
      m3: objectiveQuantity * item.volume,
      rocks,
      guards: ratCount(dungeonID), // LU rats replace the pack's guards (miningRats.js)
    };
  });

  // 3. Stock volume statistics per level (ore pockets only; the story pockets are small on purpose).
  const stats = {};
  for (let level = 1; level <= MAX_LEVEL; level += 1) {
    const volumes = pockets.filter((p) => p.family === "ore" && !p.story && p.level === level).map((p) => p.m3);
    if (volumes.length) stats[level] = { median: median(volumes), min: Math.min(...volumes), max: Math.max(...volumes), count: volumes.length };
  }

  // 4. Rows: own level, then one shifted placement per ore pocket.
  const rows = [];
  function addRow(pocket, level, shifted) {
    const targetM3 = shifted === "own" ? pocket.m3
      : Math.min(stats[level].max, Math.max(stats[level].min, pocket.m3 * (stats[level].median / stats[pocket.level].median)));
    const quantity = shifted === "own" ? pocket.quantity : Math.max(pocket.rocks.length, Math.round(targetM3 / pocket.volume));
    const rocks = shifted === "own" ? pocket.rocks : scaleRocks(pocket.rocks, quantity);
    const m3 = Math.round(quantity * pocket.volume * 100) / 100;
    const contentID = contentIds.miningContentID({ template: pocket.index, level });
    const shiftedKind = shifted === "own" ? null : shifted;
    rows.push({
      contentID,
      templateID: contentIds.miningTemplateID({ template: pocket.index, level }),
      index: pocket.index,
      dungeonID: pocket.dungeonID,
      level,
      sourceLevel: pocket.level,
      placement: shifted,
      family: pocket.family,
      objectiveTypeID: pocket.objectiveTypeID,
      oreName: pocket.oreName,
      quantity,
      m3,
      rocks,
      guards: pocket.guards,
      title: luTitle(miningText.titleFor(pocket.dungeonID, shiftedKind)),
      arrival: miningText.arrivalFor(pocket.dungeonID),
      lines: miningText.buildLines({ dungeonID: pocket.dungeonID, family: pocket.family, oreName: pocket.oreName,
        quantity, m3, shifted: shiftedKind, waves: ratsOf(pocket.dungeonID), rocks: rocks.length }),
    });
  }
  for (const pocket of pockets) addRow(pocket, pocket.level, "own");
  for (const pocket of pockets) {
    if (pocket.family !== "ore") continue;
    if (pocket.level < MAX_LEVEL) addRow(pocket, pocket.level + 1, "up");
    else addRow(pocket, pocket.level - 1, "down");
  }
  rows.sort((a, b) => a.contentID - b.contentID);

  // 5. Asserts: unique IDs and titles, exact rocks, ice/gas own level only.
  const ids = new Set();
  const titles = new Set();
  for (const row of rows) {
    if (ids.has(row.contentID)) throw new Error(`duplicate content ID ${row.contentID}`);
    if (titles.has(row.title)) throw new Error(`duplicate title ${row.title}`);
    ids.add(row.contentID);
    titles.add(row.title);
    if (row.rocks.reduce((a, b) => a + b, 0) !== row.quantity) throw new Error(`${row.contentID}: rocks != quantity`);
    if (row.family !== "ore" && row.placement !== "own") throw new Error(`${row.contentID}: ${row.family} must stay at its own level`);
  }

  // 6. Pinned IDs: refuse silent changes of a mission that may already be offered or accepted.
  if (previous && !ACCEPT_CHANGES) {
    const was = new Map(previous.rows.map((r) => [r.contentID, r]));
    for (const row of rows) {
      const old = was.get(row.contentID);
      if (!old) continue;
      const key = (r) => JSON.stringify([r.dungeonID, r.objectiveTypeID, r.quantity, r.rocks, r.level]);
      if (key(old) !== key(row)) {
        throw new Error(`content ID ${row.contentID} would change (${key(old)} -> ${key(row)}); give it a new ID or pass --accept-changes`);
      }
    }
    for (const id of was.keys()) if (!ids.has(id)) throw new Error(`content ID ${id} disappeared; retire it explicitly or pass --accept-changes`);
  }

  const catalog = {
    version: 1,
    generatedBy: "tools/lu-mission-builder/buildMining.js",
    pack: { id: "evejs.mining-missions", version: pack.manifest.version, sha256 },
    levelStats: stats,
    templates: pockets.map((p) => ({ index: p.index, dungeonID: p.dungeonID, name: p.name, story: p.story, family: p.family,
      level: p.level, objectiveTypeID: p.objectiveTypeID, quantity: p.quantity, m3: p.m3 })),
    rows,
  };
  const sites = { version: 1, generatedBy: catalog.generatedBy, pack: catalog.pack, templates: {} };
  for (const pocket of pockets) sites.templates[pocket.dungeonID] = templates[`client-dungeon:${pocket.dungeonID}`];
  return { catalog, sites };
}

function serialize(catalog) {
  // One row per line: reviewable diffs, still plain JSON.
  const head = JSON.stringify({ ...catalog, templates: undefined, rows: undefined }).slice(0, -1);
  const lines = (list) => `[\n${list.map((item) => `    ${JSON.stringify(item)}`).join(",\n")}\n  ]`;
  return `${head},\n  "templates": ${lines(catalog.templates)},\n  "rows": ${lines(catalog.rows)}\n}\n`;
}

function serializeSites(sites) {
  const names = Object.keys(sites.templates);
  const body = names.map((name) => `    ${JSON.stringify(name)}: ${JSON.stringify(sites.templates[name])}`).join(",\n");
  return `${JSON.stringify({ version: sites.version, generatedBy: sites.generatedBy, pack: sites.pack }).slice(0, -1)},\n  "templates": {\n${body}\n  }\n}\n`;
}

function main() {
  const { catalog, sites } = build();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, "mining.json"), serialize(catalog));
  fs.writeFileSync(path.join(OUT_DIR, "mining-sites.json"), serializeSites(sites));
  const byLevel = {};
  for (const row of catalog.rows) byLevel[row.level] = (byLevel[row.level] || 0) + 1;
  console.log(`mining catalog: ${catalog.rows.length} missions (${JSON.stringify(byLevel)}) from ${catalog.templates.length} pockets -> ${path.relative(REPO_ROOT, OUT_DIR)}`);
}

if (require.main === module) main();

module.exports = { build, scaleRocks, median, serialize, serializeSites };
