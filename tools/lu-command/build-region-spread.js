#!/usr/bin/env node
"use strict";

// Writes LU Command's region spread: one shift per k-space region, so that the zoom
// view can draw all of New Eden on CCP's 2D schematic (`position2D`) with every region
// clear of the others and room for its tile.
//
// The schematic is the client's own: `bin64/packages/evemap/overriddenCoordinates.json`
// carries the SDE's `position2D` for all 5,485 gated systems, and the zoom view reads it
// there. At its own spacing 61 of the 70 region tiles collide at the full view, so the
// regions are pushed apart once, each keeping its own layout. That is 70 boxes over 400
// passes, six times: too slow for the client's Python at every open, so it runs here
// and the client gets the result as a table.
//
//   node tools/lu-command/build-region-spread.js
//
// Rerun after an SDE build changes the schematic or adds a region. The output,
// server/src/_secondary/luCommand/client/regionSpread.py, is committed: the client
// needs it and CI has no SDE.

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const ROOT = path.resolve(__dirname, "..", "..");
const OUTPUT = path.join(ROOT, "server", "src", "_secondary", "luCommand", "client", "regionSpread.py");
const LY = 9.4607e15;
const KSPACE_MAX_REGION = 11000000;

// The cluster is fitted, at FILL of it, into the smallest map area the spread is made
// for: a 1920 x 1080 screen less the roster, the alerts, the crumbs and the command
// card. A larger screen draws the tiles smaller against the regions, so they stay clear.
// New Eden's schematic is taller than wide, so the height sets the scale.
const REFERENCE = { width: 1300, height: 860, fill: 0.9 };
// A tile in pixels: about 6.5 px a character of its name plus padding, 38 px high, and a
// gap around it. Crew badges sit on its top edge and may cover the gap above.
const TILE = { perChar: 6.5, pad: 30, minWidth: 76, height: 38, badgeRoom: 0, gapX: 10, gapY: 8 };
const ROUNDS = 6;
const PASSES = 400;

function sdeDirectory() {
  const root = path.join(ROOT, "_local", "sde");
  const builds = fs.readdirSync(root)
    .map((name) => /^eve-online-static-data-(\d+)-jsonl$/.exec(name))
    .filter(Boolean)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  if (!builds.length) throw new Error(`no SDE under ${root}`);
  return { dir: path.join(root, builds[0][0]), build: Number(builds[0][1]) };
}

async function eachRow(dir, name, fn) {
  const input = fs.createReadStream(path.join(dir, `${name}.jsonl`), { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) if (line.trim()) fn(JSON.parse(line));
}

function measure(region) {
  let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
  for (const [x, y] of region.points) {
    minx = Math.min(minx, x); maxx = Math.max(maxx, x);
    miny = Math.min(miny, y); maxy = Math.max(maxy, y);
  }
  return { minx, maxx, miny, maxy };
}

// The pixels per light year that fit boxes (minx, maxx, miny, maxy) into the reference area.
function fitScale(bounds) {
  const { width, height, fill } = REFERENCE;
  return Math.min((width * fill) / Math.max(bounds.maxx - bounds.minx, 1e-9),
    (height * fill) / Math.max(bounds.maxy - bounds.miny, 1e-9));
}

function tilePixels(name) {
  const width = Math.max(TILE.minWidth, TILE.perChar * name.length + TILE.pad);
  return { width: width + TILE.gapX, height: TILE.height + TILE.badgeRoom + TILE.gapY };
}

/**
 * Pushes region boxes apart until none overlap, each keeping its own layout. A box is
 * its systems plus `margin` on every side, and at least its tile at the full view.
 * Spreading shrinks the full view, which grows the tiles in world units, so the push
 * is repeated until the fit settles. Returns each region's shift, in its units.
 *
 * regions: [{ id, name, points: [[x, y], ...] }]
 */
function spreadRegions(regions, margin, options = {}) {
  const rounds = options.rounds || ROUNDS;
  const passes = options.passes || PASSES;
  const boxes = regions.map((region) => {
    const b = measure(region);
    const x = (b.minx + b.maxx) / 2, y = (b.miny + b.maxy) / 2;
    return { region, b, x, y, ax: x, ay: y, w: 0, h: 0, tile: tilePixels(region.name) };
  });
  const bounds = () => {
    let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
    for (const box of boxes) {
      const hw = (box.b.maxx - box.b.minx) / 2, hh = (box.b.maxy - box.b.miny) / 2;
      minx = Math.min(minx, box.x - hw); maxx = Math.max(maxx, box.x + hw);
      miny = Math.min(miny, box.y - hh); maxy = Math.max(maxy, box.y + hh);
    }
    return { minx, maxx, miny, maxy };
  };
  // One pass over every pair, each overlapping pair pushed apart along whichever axis
  // needs the smaller share of the two boxes to clear. True if any overlapped.
  const push = () => {
    let any = false;
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i], b = boxes[j], dx = b.x - a.x, dy = b.y - a.y;
        const ox = (a.w + b.w) / 2 - Math.abs(dx), oy = (a.h + b.h) / 2 - Math.abs(dy);
        if (ox <= 0 || oy <= 0) continue;
        any = true;
        // A hair past touching, so rounding never leaves two boxes overlapping.
        if (ox / (a.w + b.w) < oy / (a.h + b.h)) {
          const s = ((dx >= 0 ? 1 : -1) * (ox + 1e-4)) / 2; a.x -= s; b.x += s;
        } else {
          const s = ((dy >= 0 ? 1 : -1) * (oy + 1e-4)) / 2; a.y -= s; b.y += s;
        }
      }
    }
    return any;
  };
  let k = fitScale(bounds());
  for (let round = 0; round < rounds; round += 1) {
    for (const box of boxes) {
      box.w = Math.max(box.b.maxx - box.b.minx + 2 * margin, box.tile.width / k);
      box.h = Math.max(box.b.maxy - box.b.miny + 2 * margin, box.tile.height / k);
    }
    for (let pass = 0; pass < passes; pass += 1) {
      push();
      // A pull back home, fading out before the last passes so they only separate.
      const pull = 0.02 * Math.max(0, 1 - pass / (passes * 0.85));
      for (const box of boxes) { box.x += (box.ax - box.x) * pull; box.y += (box.ay - box.y) * pull; }
    }
    // The last round only separates, until nothing overlaps.
    if (round === rounds - 1) {
      for (let pass = 0; pass < 20000 && push(); pass += 1);
    }
    k = fitScale(bounds());
  }
  return boxes.map((box) => ({ id: box.region.id, dx: box.x - box.ax, dy: box.y - box.ay, w: box.w, h: box.h, x: box.x, y: box.y }));
}

// Pairs of boxes that still overlap, for the check and the test.
function overlaps(spread) {
  const found = [];
  for (let i = 0; i < spread.length; i += 1) {
    for (let j = i + 1; j < spread.length; j += 1) {
      const a = spread[i], b = spread[j];
      const ox = (a.w + b.w) / 2 - Math.abs(b.x - a.x), oy = (a.h + b.h) / 2 - Math.abs(b.y - a.y);
      if (ox > 1e-6 && oy > 1e-6) found.push([a.id, b.id]);
    }
  }
  return found;
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function main() {
  const { dir, build } = sdeDirectory();
  const regions = new Map();
  await eachRow(dir, "mapRegions", (row) => {
    if (row._key < KSPACE_MAX_REGION) regions.set(row._key, { id: row._key, name: row.name.en, points: [] });
  });
  const where = new Map();
  await eachRow(dir, "mapSolarSystems", (row) => {
    const region = regions.get(row.regionID);
    if (!region || !row.position2D) return;
    // The zoom view's axes: east is +x, north is up, so y is the schematic's y flipped.
    const point = [row.position2D.x / LY, -row.position2D.y / LY];
    region.points.push(point);
    where.set(row._key, { point, regionID: row.regionID });
  });
  const lengths = [];
  await eachRow(dir, "mapStargates", (row) => {
    const a = where.get(row.solarSystemID), b = where.get(row.destination && row.destination.solarSystemID);
    if (a && b && a.regionID === b.regionID) lengths.push(Math.hypot(a.point[0] - b.point[0], a.point[1] - b.point[1]));
  });
  const used = [...regions.values()].filter((region) => region.points.length);
  // One system step: the median gate inside a region.
  const lattice = median(lengths);
  const started = Date.now();
  const spread = spreadRegions(used, lattice);
  const left = overlaps(spread);
  if (left.length) throw new Error(`regions still overlap after the spread: ${JSON.stringify(left.slice(0, 5))}`);
  const byId = new Map(spread.map((entry) => [entry.id, entry]));
  const rows = used
    .sort((a, b) => a.id - b.id)
    .map((region) => {
      const entry = byId.get(region.id);
      return `    ${region.id}: (${entry.dx.toFixed(3)}, ${entry.dy.toFixed(3)}),  # ${region.name}`;
    });
  const text = [
    "# Generated by tools/lu-command/build-region-spread.js; do not edit. Rerun it after an SDE",
    "# build that moves the 2D schematic or adds a region.",
    "#",
    "# Each k-space region's shift in light years on the zoom view's axes (x east, y down),",
    "# added to its systems' 2D schematic position (the client's overriddenCoordinates.json,",
    "# the SDE's position2D) so every region keeps clear space and room for its tile.",
    `ZOOM_SPREAD_SDE_BUILD = ${build}`,
    "# One system step: the median gate inside a region, in light years.",
    `ZOOM_LATTICE_LY = ${lattice.toFixed(4)}`,
    "ZOOM_REGION_SPREAD = {",
    ...rows,
    "}",
    "",
  ].join("\r\n");
  fs.writeFileSync(OUTPUT, text, "ascii");
  const moved = spread.map((entry) => Math.hypot(entry.dx, entry.dy));
  console.log(`${used.length} regions, ${where.size} systems, one step ${lattice.toFixed(3)} ly; ` +
    `spread in ${Date.now() - started} ms, largest shift ${Math.max(...moved).toFixed(1)} ly; wrote ${path.relative(ROOT, OUTPUT)}`);
}

module.exports = { spreadRegions, overlaps, tilePixels };

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack || error);
    process.exitCode = 1;
  });
}
