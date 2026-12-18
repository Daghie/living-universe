"use strict";

// #542: the "Asteroid Belt Remnants" ore anomaly (client dungeon 5641) had nothing to mine.
//
// Why: the captured client content puts all 64 asteroids (and most scenery) in the belt room, about
// 31,400-31,500 km from the warp-in. On retail that room is reached through the site's gate
// (connection from object 1341832); EveJS has no such room jump, so a player who warps in sees only
// the entry room's scenery, among it a Minmatar Navy Harbor and a Minmatar Republic Stronghold,
// which read as "a station", and no rocks.
//
// Owner rules (17 Nov 2026): minimal effort; the ore mix from an online source, not from the data
// files; place the rocks the way the Living Universe Curse (Angel) ore sites do (curseMiningSites.js:
// procedural rows with no positionOffset, ringed around the site by the mining rock builder); remove
// the station objects; rats unchanged.
//
// Ore mix, from https://wiki.eveuniversity.org/Asteroid_Belt_Remnants (read 17 Nov 2026):
//   "It only contains Veldspar asteroids and a few of its richer variants (II- and III-Grade)",
//   about 60 asteroids on the grid.
// The wiki describes the stock site; the owner's ore numbers (28 Nov 2026) replaced its content. Used here:
// the MIX below, 36 rocks of the rarest ores (Mercoxit, Arkonor, Bistot and R32/R64 moon ores), ~4,000 m3 each.
// The old Veldspar mix is kept only as the source of the site's shape (about 60 rocks on the grid); the split
// and the rock sizes are ours.
//
// Only the template's rocks, the two station props and the two banners change. The controllers and guard commands
// that bring the site's rats are left as they are.

const TEMPLATE_ID = "client-dungeon:5641";
const SOURCE_URL = "https://wiki.eveuniversity.org/Asteroid_Belt_Remnants";
const QUANTITY_PER_ROCK = 10_000;
// Owner ore numbers (28 Nov 2026): the site is now rare (hs pick weight 0.08, a tenth of before) and carries the rarest ores:
// 36 rocks of ~4,000 m3 each. The old Veldspar mix above stays as the wiki source of the site's shape only.
// Mercoxit 40 m3/unit, Arkonor and Bistot 16 m3/unit, moon ore 10 m3/unit (quantity = units).
const MIX = Object.freeze([
  Object.freeze({ typeID: 11396, name: "Mercoxit", count: 4, quantity: 100 }),
  Object.freeze({ typeID: 22, name: "Arkonor", count: 8, quantity: 250 }),
  Object.freeze({ typeID: 1223, name: "Bistot", count: 8, quantity: 250 }),
  Object.freeze({ typeID: 45502, name: "Carnotite", count: 2, quantity: 400 }),
  Object.freeze({ typeID: 45503, name: "Zircon", count: 2, quantity: 400 }),
  Object.freeze({ typeID: 45504, name: "Pollucite", count: 2, quantity: 400 }),
  Object.freeze({ typeID: 45506, name: "Cinnabar", count: 2, quantity: 400 }),
  Object.freeze({ typeID: 45510, name: "Xenotime", count: 2, quantity: 400 }),
  Object.freeze({ typeID: 45511, name: "Monazite", count: 2, quantity: 400 }),
  Object.freeze({ typeID: 45512, name: "Loparite", count: 2, quantity: 400 }),
  Object.freeze({ typeID: 45513, name: "Ytterbite", count: 2, quantity: 400 }),
]);
// "The station": Minmatar Navy Harbor M01a_3 and the Minmatar Republic Stronghold copy, both in the
// entry room next to the warp-in.
const STATION_PROP_TYPE_IDS = Object.freeze(new Set([76334, 89999]));
// b28 (owner, 18 Nov): the two "Minmatar Banner 01a" objects (one type, objects 1341849 and 1341850) in the
// same entry room. The entry room's other prop (89994, a Rorqual in Minmatar livery) stays.
const BANNER_PROP_TYPE_IDS = Object.freeze(new Set([79676]));
const REMOVED_PROP_TYPE_IDS = Object.freeze(new Set([...STATION_PROP_TYPE_IDS, ...BANNER_PROP_TYPE_IDS]));

function rockRows() {
  return MIX.map(row => ({
    key: `${TEMPLATE_ID}:${row.typeID}`, typeID: row.typeID, oreTypeID: row.typeID, kind: "ore",
    label: row.name, count: row.count, quantity: row.quantity || QUANTITY_PER_ROCK,
  }));
}

// Rewrites the template in place (the dungeon authority calls this once per content-cache build,
// before the template is indexed). Any other template is returned untouched.
function patchTemplate(template) {
  if (!template || template.templateID !== TEMPLATE_ID || !template.populationHints) return template;
  const hints = template.populationHints;
  const rocks = rockRows();
  hints.miningRocks = rocks;
  // Procedural rocks are not exact client content: their quantity is the row's, and they are placed
  // around the site rather than at captured offsets.
  hints.exactClientContent = false;
  hints.exactContentCaps = { ...(hints.exactContentCaps || {}), miningRocks: rocks.reduce((sum, row) => sum + row.count, 0) };
  if (Array.isArray(hints.environmentProps)) {
    hints.environmentProps = hints.environmentProps.filter(prop => !REMOVED_PROP_TYPE_IDS.has(Number(prop && prop.typeID)));
    hints.exactContentCaps.environmentProps = hints.environmentProps.length;
  }
  // What the site can supply, for discovery (the dungeon authority reads this after the patch).
  template.resourceComposition = { ...(template.resourceComposition || {}), oreTypeIDs: MIX.map(row => row.typeID).sort((a, b) => a - b) };
  template.beltRemnantFix = { issue: 542, source: SOURCE_URL, revision: 3 };
  return template;
}

module.exports = { TEMPLATE_ID, SOURCE_URL, MIX, QUANTITY_PER_ROCK, STATION_PROP_TYPE_IDS, BANNER_PROP_TYPE_IDS,
  REMOVED_PROP_TYPE_IDS, patchTemplate };
