#!/usr/bin/env node
"use strict";

// A use of a name nothing declares is a ReferenceError waiting for the one code path that reaches it -- often a
// catch block or a rare branch no test walks (wormholeMgrService.js: a family-estate hook named a `commitNowMs`
// and a `log` that were never in scope, and its error path threw a second ReferenceError out of the jump handler).
// `node --check` cannot see it. This runs ESLint's `no-undef` rule, and nothing else, over server/src.
//
//   node tools/lint-no-undef.js              check server/src, exit 1 on any hit
//   node tools/lint-no-undef.js <dir|file>   check these instead (a test points it at a fixture)
//   node tools/lint-no-undef.js --json       machine-readable hits
//
// Known, deliberately unfixed hits sit in ALLOWED_HITS with the reason.
// Environment: Node globals plus the ES2025 built-ins, CommonJS. A name the code really gets from somewhere else
// (a global the engine injects) goes in ALLOWED_GLOBALS below with the reason, not in a blanket disable.
// `npm --prefix server run lint:no-undef` is the same check; server/tests/noUndefLint.test.js runs it in the fast lane.

const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_TARGETS = [path.join(REPO_ROOT, "server", "src")];
// name -> why it is a global here. Empty today: every hit in server/src was a real bug.
const ALLOWED_GLOBALS = {};
// Known hits left alone on purpose: "file:name" -> { count, reason }. `count` is how many hits of that name the file has
// today: the first `count` (in line order) are allowed and every further use of the name in that file is reported, so a
// new bug named `log` in the same file is not silenced. Each entry must still match exactly: fewer hits than `count`
// (fixed or deleted upstream) makes the entry stale and the lint test fails, so the list stays honest. Prefer fixing the code.
const ALLOWED_HITS = {
  "server/src/services/exploration/wormholes/wormholeMgrService.js:commitNowMs": { count: 1, reason: "family estate hook - owner: not maintained by LU" },
  "server/src/services/exploration/wormholes/wormholeMgrService.js:log": { count: 1, reason: "family estate hook - owner: not maintained by LU" },
};

function loadEslint() {
  try {
    return { ...require("eslint"), globals: require("globals") };
  } catch (error) {
    if (error && error.code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
}

function createEslint() {
  const tools = loadEslint();
  if (!tools) return null;
  const { ESLint, globals } = tools;
  return new ESLint({
    cwd: REPO_ROOT,
    overrideConfigFile: true,
    overrideConfig: [{
      files: ["**/*.js"],
      languageOptions: {
        ecmaVersion: "latest",
        sourceType: "commonjs",
        globals: { ...globals.node, ...globals.es2025, ...Object.fromEntries(Object.keys(ALLOWED_GLOBALS).map(name => [name, "readonly"])) },
      },
      // Inline `eslint-disable` / `/* global x */` comments must not be able to silence the rule.
      linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "off" },
      rules: { "no-undef": "error" },
    }],
  });
}

const nameOf = hit => (hit.message.match(/'(.+?)'/) || [])[1] || "";
const keyOf = hit => `${hit.file}:${nameOf(hit)}`;

function hitsOf(results) {
  const hits = [];
  for (const result of results) {
    for (const message of result.messages) {
      // A file that does not parse is a hit too: it is not being checked at all.
      if (message.ruleId === "no-undef" || message.fatal) {
        hits.push({ file: path.relative(REPO_ROOT, result.filePath).split(path.sep).join("/"),
          line: message.line, column: message.column, message: message.message });
      }
    }
  }
  return hits;
}

// The first `count` hits of an allow-listed file:name are allowed; any more are reported. Stale = an entry with fewer
// hits than its count (only a whole-tree run can say so).
function applyAllowList(all, wholeTree, allowList = ALLOWED_HITS) {
  const used = new Map();
  const hits = [];
  let allowed = 0;
  for (const hit of [...all].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column)) {
    const key = keyOf(hit);
    const entry = allowList[key];
    const taken = used.get(key) || 0;
    if (entry && taken < Number(entry.count)) {
      used.set(key, taken + 1);
      allowed += 1;
    } else hits.push(hit);
  }
  const stale = wholeTree ? Object.keys(allowList).filter(key => (used.get(key) || 0) < Number(allowList[key].count)) : [];
  return { hits, stale, allowed };
}

async function lint(targets = DEFAULT_TARGETS) {
  const eslint = createEslint();
  if (!eslint) return { available: false, hits: [], files: 0 };
  const results = await eslint.lintFiles(targets);
  const all = hitsOf(results);
  const { hits, stale, allowed } = applyAllowList(all, targets === DEFAULT_TARGETS);
  return { available: true, hits, stale, allowed, files: results.length };
}

// The same check over a string (a test's fixture), as if it were server/src/<name>.
async function lintText(code, name = "fixture.js") {
  const eslint = createEslint();
  if (!eslint) return { available: false, hits: [], files: 0 };
  const results = await eslint.lintText(code, { filePath: path.join(REPO_ROOT, "server", "src", name) });
  return { available: true, hits: hitsOf(results), files: results.length };
}

async function main(argv) {
  const json = argv.includes("--json");
  const targets = argv.filter(arg => !arg.startsWith("--")).map(arg => path.resolve(arg));
  const result = await lint(targets.length ? targets : DEFAULT_TARGETS);
  if (!result.available) {
    console.error("lint-no-undef: eslint is not installed (run `npm install` in the repo root)");
    return 2;
  }
  if (json) console.log(JSON.stringify(result.hits, null, 2));
  else {
    for (const hit of result.hits) console.log(`${hit.file}:${hit.line}:${hit.column} ${hit.message}`);
    for (const key of result.stale || []) console.log(`stale allow-list entry (no longer a hit): ${key}`);
    console.log(`lint-no-undef: ${result.files} files, ${result.hits.length} undefined name(s), ${result.allowed || 0} allowed`);
  }
  return result.hits.length || (result.stale || []).length ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; },
    error => { console.error(error); process.exitCode = 2; });
}

module.exports = { lint, lintText, applyAllowList, ALLOWED_GLOBALS, ALLOWED_HITS, DEFAULT_TARGETS };
