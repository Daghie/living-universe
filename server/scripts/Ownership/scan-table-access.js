"use strict";

/**
 * Static scan of raw gameStore mutations under server/src.
 *
 * tableOwnership.js has cited this script as the source of its `scanner`
 * attributions since Phase 0. It reports, per source module, every
 * `<store>.write / .remove / .ensureTable` call made directly on the gameStore
 * module (not through an ownership repository), the first-argument expression
 * of each call, and the ownership domain the map assigns to any literal or
 * constant table name it can resolve.
 *
 * The same scan backs server/tests/rawStoreMutationGuard.test.js, which holds
 * the allowlist of modules still permitted to mutate raw. Run it by hand for a
 * grouped report:
 *
 *   node server/scripts/Ownership/scan-table-access.js            # grouped by domain
 *   node server/scripts/Ownership/scan-table-access.js --json     # machine-readable
 *
 * Exit status is always 0; the guard test is what fails.
 */

const fs = require("fs");
const path = require("path");

const SRC_ROOT = path.join(__dirname, "..", "..", "src");
const ownership = require(path.join(SRC_ROOT, "gameStore", "tableOwnership"));

// Requires that hand back the gameStore module itself. Sibling modules under
// gameStore/ (tableRepository, persistenceRoles, …) are excluded by name.
const GAMESTORE_REQUIRE =
  /(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*([^)]*gameStore(?:\/index)?["'`)][^)]*)\)/g;
const GAMESTORE_SIBLING =
  /gameStore[\\/](tableRepository|tableOwnership|persistenceRoles|storeRoot|durableRootStore|sqliteStore|playerTransferShared|persistenceLeasePolicy|persistenceWorker|migrate\w*|exportPlayers|importPlayers)/;

const MUTATORS = ["write", "remove", "ensureTable"];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      walk(full, out);
    } else if (entry.name.endsWith(".js")) {
      out.push(full);
    }
  }
  return out;
}

function storeBindings(source) {
  const names = new Set();
  for (const match of source.matchAll(GAMESTORE_REQUIRE)) {
    if (GAMESTORE_SIBLING.test(match[2])) continue;
    names.add(match[1]);
  }
  return names;
}

function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

// Resolve a first-argument expression to a table name when it is a string
// literal or a module-level `const NAME = "table"` in the same file.
function resolveTable(expr, source) {
  const literal = expr.match(/^["'`]([^"'`]+)["'`]$/);
  if (literal) return literal[1];
  if (/^[A-Za-z_$][\w$]*$/.test(expr)) {
    const decl = new RegExp(
      `(?:const|let|var)\\s+${expr}\\s*=\\s*["'\`]([^"'\`]+)["'\`]`,
    ).exec(source);
    if (decl) return decl[1];
  }
  const member = expr.match(/^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/);
  if (member) {
    const block = new RegExp(
      `(?:const|let|var)\\s+${member[1]}\\s*=\\s*(?:Object\\.freeze\\()?\\{([\\s\\S]*?)\\}`,
    ).exec(source);
    if (block) {
      const prop = new RegExp(`\\b${member[2]}\\s*:\\s*["'\`]([^"'\`]+)["'\`]`).exec(block[1]);
      if (prop) return prop[1];
    }
  }
  return null;
}

function scanFile(file) {
  const source = fs.readFileSync(file, "utf8");
  const names = storeBindings(source);
  if (names.size === 0) return null;
  const callPattern = new RegExp(
    `\\b(${[...names].join("|")})\\.(${MUTATORS.join("|")})\\(\\s*([^,)\\n]*)`,
    "g",
  );
  const calls = [];
  for (const match of source.matchAll(callPattern)) {
    const expr = match[3].trim();
    const table = resolveTable(expr, source);
    const entry = table ? ownership.getTableOwnership(table) : null;
    calls.push({
      line: lineOf(source, match.index),
      op: match[2],
      expr,
      table,
      ownerDomain: entry ? entry.domain : null,
      tier: entry ? entry.tier : null,
    });
  }
  if (calls.length === 0) return null;
  // Every member the module reaches on its store binding. Anything outside the
  // repository's surface is what stops it being a drop-in replacement.
  const memberPattern = new RegExp(`\\b(?:${[...names].join("|")})\\.(\\w+)\\b`, "g");
  const methods = [...new Set([...source.matchAll(memberPattern)].map((m) => m[1]))].sort();
  return {
    module: path.relative(SRC_ROOT, file).split(path.sep).join("/"),
    bindings: [...names],
    methods,
    calls,
  };
}

function scan(root = SRC_ROOT) {
  return walk(root)
    .map(scanFile)
    .filter(Boolean)
    .sort((left, right) => left.module.localeCompare(right.module));
}

function domainsOf(report) {
  const domains = new Set();
  for (const call of report.calls) {
    domains.add(call.ownerDomain || (call.table ? "(unclassified)" : "(unresolved)"));
  }
  return [...domains].sort();
}

function printGrouped(reports) {
  const byDomain = new Map();
  for (const report of reports) {
    for (const domain of domainsOf(report)) {
      if (!byDomain.has(domain)) byDomain.set(domain, []);
      byDomain.get(domain).push(report);
    }
  }
  for (const domain of [...byDomain.keys()].sort()) {
    console.log(`\n## ${domain}`);
    for (const report of byDomain.get(domain)) {
      const tables = [...new Set(report.calls.map((c) => c.table || `?${c.expr}`))];
      console.log(`  ${report.module}  (${report.calls.length} calls; ${tables.join(", ")})`);
    }
  }
  console.log(`\n${reports.length} modules mutate the gameStore directly.`);
}

if (require.main === module) {
  const reports = scan();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    printGrouped(reports);
  }
}

module.exports = { scan, scanFile, resolveTable, SRC_ROOT };
