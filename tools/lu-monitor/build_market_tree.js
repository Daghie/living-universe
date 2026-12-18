"use strict";

/**
 * #531 M1: build marketTree.json, the market-group tree the Market tab browses.
 *
 * Reads marketGroups.jsonl and types.jsonl from the newest SDE under _local/sde (the same lookup
 * build_names.js uses) and writes the compact tree marketTree.js reads. Run once per client build;
 * the output is regenerable and not source. A tree without the SDE writes nothing and says so.
 *
 *   node build_market_tree.js marketTree.json
 */

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { buildMarketTree } = require("./marketTree");

const SDE_ROOT = path.join(__dirname, "..", "..", "_local", "sde");

function resolveSdeDirectory() {
  try {
    return fs.readdirSync(SDE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^eve-online-static-data-\d+-jsonl$/i.test(entry.name))
      .map((entry) => path.join(SDE_ROOT, entry.name))
      .sort((left, right) => right.localeCompare(left))[0] || null;
  } catch (_error) {
    return null;
  }
}

// types.jsonl is about 150 MB, so it is streamed line by line and only lines naming a market
// group are kept.
async function readLines(file, keep = () => true) {
  const lines = [];
  const reader = readline.createInterface({ input: fs.createReadStream(file, "utf8"), crlfDelay: Infinity });
  for await (const line of reader) if (keep(line)) lines.push(line);
  return lines;
}

async function main() {
  const outputPath = process.argv[2];
  if (!outputPath) {
    process.stderr.write("usage: node build_market_tree.js <output.json>\n");
    process.exit(2);
  }
  const sde = resolveSdeDirectory();
  if (!sde || !fs.existsSync(path.join(sde, "marketGroups.jsonl")) || !fs.existsSync(path.join(sde, "types.jsonl"))) {
    process.stderr.write("no SDE under _local/sde: the Market tab's item browser stays off until it is built\n");
    process.exit(1);
  }
  const groupLines = await readLines(path.join(sde, "marketGroups.jsonl"));
  const typeLines = await readLines(path.join(sde, "types.jsonl"), (line) => line.indexOf("marketGroupID") >= 0);
  const tree = buildMarketTree(groupLines, typeLines);
  fs.writeFileSync(outputPath, JSON.stringify(tree), "utf8");
  process.stderr.write(`wrote ${outputPath}: ${Object.keys(tree.groups).length} market groups, ` +
    `${Object.keys(tree.types).length} items\n`);
}

main();
