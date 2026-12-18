#!/usr/bin/env node
"use strict";

// Code census of the top-level keys LU code writes through a path literal (R26 R1, 28 Nov): every
// write/remove/update/mutate call whose path argument is a literal "/<key>..." (table first or closure style).
// Pinned in server/tests/fixtures/luTopLevelWriters.json; a NEW writer key goes red until it is classified
// (typed:<table> needs a root in the stock typed schema = a seam + conversion row; "other" = not a typed stock table).
//   node tools/xeve-port/writer-census.js <tree root>   -> JSON {"<file>:<key>": "<table or ?>"}

const fs = require("node:fs");
const path = require("node:path");

const CALL_TABLE_FIRST = /\.(?:write|remove|update|mutate)\w*\(\s*([A-Za-z_][\w.]*|"\w+")\s*,\s*[`"']\/([A-Za-z_]\w*)/g;
const CALL_PATH_FIRST = /(?:\.|\b)(?:write|remove|update|mutate)\w*\(\s*[`"']\/([A-Za-z_]\w*)/g;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!["node_modules", "tests", "gameStore"].includes(entry.name)) walk(full, out); } else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

// Writers the regexes cannot attribute to a table (closure writers, path constants): classified by hand.
const OVERRIDES = {
  "_secondary/moonBeltDeposits.js:moonBeltClock": "typed:miningRuntimeState",
  "services/mining/miningRuntimeState.js:beltGenerationsKept": "typed:miningRuntimeState",
};

function census(root) {
  const src = path.join(root, "server/src");
  const typed = new Set([...fs.readFileSync(path.join(src, "gameStore/shared-schema/version.js"), "utf8")
    .matchAll(/\["(\w+)", "[\w.-]+"\]/g)].map(match => match[1]));
  const found = {};
  for (const file of walk(src)) {
    const text = fs.readFileSync(file, "utf8").replace(/\r/g, "");
    const consts = Object.fromEntries([...text.matchAll(/const\s+([A-Za-z_]\w*)\s*=\s*"(\w+)"/g)].map(m => [m[1], m[2]]));
    const rel = path.relative(src, file);
    // A file that names exactly ONE typed table (string constant) writes that table through closures/path constants.
    const fileTables = [...new Set(Object.values(consts).filter(value => typed.has(value)))];
    const soleTable = fileTables.length === 1 ? `typed:${fileTables[0]}` : "other";
    for (const [, variable, key] of text.matchAll(CALL_TABLE_FIRST)) {
      const table = variable.startsWith('"') ? variable.slice(1, -1) : consts[variable.split(".").pop()];
      found[`${rel}:${key}`] = table && typed.has(table) ? `typed:${table}` : "other";
    }
    for (const [, key] of text.matchAll(CALL_PATH_FIRST)) found[`${rel}:${key}`] ??= soleTable;
    // a path constant ("/key") used as the path argument elsewhere in the same file
    for (const [, name, key] of text.matchAll(/const\s+([A-Z_]+)\s*=\s*"\/([A-Za-z_]\w*)"/g)) {
      if (new RegExp(`\\.(?:write|remove|update|mutate)\\w*\\([^)]*\\b${name}\\b`).test(text)) found[`${rel}:${key}`] ??= soleTable;
    }
  }
  Object.assign(found, Object.fromEntries(Object.entries(OVERRIDES).filter(([k]) => k in found || fs.existsSync(path.join(src, k.split(":")[0])))));
  return Object.fromEntries(Object.entries(found).sort(([a], [b]) => a < b ? -1 : 1));
}

if (require.main === module) {
  if (!process.argv[2]) { console.error("usage: writer-census.js <tree root>"); process.exit(2); }
  console.log(JSON.stringify(census(path.resolve(process.argv[2])), null, 1));
}

module.exports = { census };
