"use strict";

// b23 O3 package P5: the full-tree adapter of `update` (spec section 4.1, 4.5, 4.6).
//
// A Node port of the stock updater's own method (tools/Updater/Update-EvEJS.ps1):
//   - tools/Updater/update-policy.json is the one list of what is data: kept trees, kept files,
//     kept globs and the player's own settings (keepMine). Read, never forked.
//   - a program file is any file the policy does not keep;
//   - a file moves out of the install when the new release ships it (it is replaced), or when the
//     list of what the last update installed (.evejs-installed-files.json) names it and the new
//     release dropped it. Without that list, a file in a folder the release fills counts as the
//     release's. Anything else is the operator's and is left alone.
// On top of the stock method: the LU settings rules (spec 4.5), the LU version stamp (written by
// update.js, never listed in .evejs-installed-files.json, so a stock EveJS update leaves it
// alone) and the direct-deploy launcher receipts.
//
// Built-in modules only.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { renameWithRetry } = require("./atomicFile");
const launcherReceipt = require("./launcherReceipt.js");
const standardMarket = require("./standardMarket.js");

const POLICY_REL = "tools/Updater/update-policy.json";
const STAMP_REL = "config/lu-version.json";
const VERSION_REL = "config/version.json";
const LIVE_EVENT_CATALOG = "server/src/gamestore/data/liveeventdefinitions/data.json";
const INSTALLED_FILES_REL = ".evejs-installed-files.json";
const MIGRATIONS_REL = "tools/lu-update/migrations";
const MARKET_STEPS_REL = "tools/lu-update/market-steps";
const MARKET_SOURCES = ["externalservices/market-server/src/", "externalservices/market-server/crates/", "externalservices/market-server/Cargo.toml", "externalservices/market-server/Cargo.lock", "externalservices/market-server/build.rs"];
const POPULATION_FILE_REL = "server/src/space/npc/ambientTraffic/livingUniverseRuntime.js";
const POPULATION_CONTRACT_REL = "server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json";
const POPULATION_PATTERN = /const\s+POPULATION_REVISION\s*=\s*(\d+)\s*;/;
const TERRITORY_FILE_REL = "server/src/space/npc/ambientTraffic/livingTerritorialPopulation.js";
// Recognize the packaged startup guard for populated worlds. An unknown rule
// cannot certify the target, and the updater must not load the runtime to ask.
const TERRITORY_PATTERN = new RegExp([
  String.raw`^function prepareStartupPopulation\(persisted, revision\) \{`,
  String.raw`\s+if \(\(Object\.keys\(persisted\.actors \|\| \{\}\)\.length \|\| Object\.keys\(persisted\.flights \|\| \{\}\)\.length\) &&`,
  String.raw`\s+\(persisted\.populationRevision !== revision \|\| persisted\.corporateTerritories\?\.version !== (\d+)\)\) \{`,
  String.raw`\s+throw new Error\(`,
].join(""), "m");

// Spec 4.5. keepMine comes from the policy; these are the LU additions.
// "keep": the player's copy stays when the install has one; a missing one comes from the release.
const LU_KEEP_PLAYER = Object.freeze([
  "config/xeve.json",
  "config/pos-legacy-production.json",
  "evejs.config.x-eve.local.json",
  "evejs.config.json",
  "evejs.config.local.json",
  ".env",
  ".env.local",
  "EvEJSConfig.bat",
]);
// "carry": the player's file with the release's new keys added. A player key is dropped only when
// the NEW release's settings list (server/src/config/schema) no longer knows it; that the release's
// default profile does not list a key means nothing (real-machine test, 14 Nov: the owner's
// phantomBidsEnabled and two trading switches were dropped that way). Every drop, add and kept
// value is named in the plan before y/n.
const LU_CARRY = Object.freeze({
  "evejs.config.x-eve.json": "json",
  "externalservices/market-server/config/market-server.local.toml": "toml",
});
// Never copied as a file: update.js writes the stamp from the package's stamp at the end.
const WRITTEN_BY_UPDATE = Object.freeze([STAMP_REL]);
// Never walked in either tree, whatever the policy says.
const ALWAYS_SKIPPED_DIRS = Object.freeze([".git"]);

const DIRECT_DEPLOY_DIR = "_local/living-universe-direct-deploy";

function key(rel) {
  return String(rel).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
}

function toAbs(root, rel) {
  return path.join(root, ...String(rel).split("/"));
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------------------------
// Policy (port of Get-Policy / Test-KeptDirectory / Test-KeptFile / Test-KeepMineFile)

function loadPolicy(root, policyRel = POLICY_REL) {
  const file = toAbs(root, policyRel);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch (error) {
    const err = new Error(`The update policy ${file} cannot be read (${error.code || error.message}).`);
    err.code = "POLICY_MISSING";
    throw err;
  }
  return compilePolicy(raw);
}

function compilePolicy(raw) {
  const anchoredTrees = [];
  const namedTrees = [];
  for (const tree of raw.keepTrees || []) {
    const k = key(tree);
    if (k.includes("/")) anchoredTrees.push(k);
    else namedTrees.push(k);
  }
  const globs = (raw.keepGlobs || []).map((glob) => {
    let pattern = escapeRegex(key(glob));
    pattern = pattern.replace(/\\\*\\\*\//g, "(?:.*/)?").replace(/\\\*/g, "[^/]*");
    return new RegExp(`^${pattern}$`);
  });
  return {
    raw,
    anchoredTrees,
    namedTrees,
    globs,
    keepFiles: new Set((raw.keepFiles || []).map(key)),
    keepMine: new Set((raw.keepMine || []).map(key)),
    installedFilesManifest: raw.installedFilesManifest || INSTALLED_FILES_REL,
    dependencyTriggers: raw.dependencyTriggers || [],
    releaseMarkers: raw.releaseMarkers || [],
  };
}

// A path kept by either release's policy is kept: the old release knows its own data, the new one
// may name more (spec 8: "the policy file changes between versions").
function unionPolicy(a, b) {
  if (!b) return a;
  if (!a) return b;
  const uniq = (x, y) => [...new Set([...x, ...y])];
  return {
    raw: b.raw,
    anchoredTrees: uniq(a.anchoredTrees, b.anchoredTrees),
    namedTrees: uniq(a.namedTrees, b.namedTrees),
    globs: [...a.globs, ...b.globs],
    keepFiles: new Set([...a.keepFiles, ...b.keepFiles]),
    keepMine: new Set([...a.keepMine, ...b.keepMine]),
    installedFilesManifest: b.installedFilesManifest,
    dependencyTriggers: uniq(a.dependencyTriggers, b.dependencyTriggers),
    releaseMarkers: b.releaseMarkers,
  };
}

// A package built from the LU repository (git archive of a commit) carries files that are not
// part of a server install. The LU installer leaves out tools/overlay/overlay.config.json's
// "exclude" list and the root package.json; the update does the same, so such a path is never
// added, replaced or removed. A stock release has no overlay config and excludes nothing.
const OVERLAY_CONFIG_REL = "tools/overlay/overlay.config.json";

function packageExcludes(packageRoot, { includeRootManifest = false } = {}) {
  const config = readJsonOrNull(toAbs(packageRoot, OVERLAY_CONFIG_REL));
  const patterns = Array.isArray(config?.exclude) ? config.exclude : [];
  const excludes = patterns.map((p) => String(p).replace(/\\/g, "/").toLowerCase());
  if (!includeRootManifest) return excludes;
  return excludes.filter((p) => p !== "package.json").concat("tools/install-hooks.js", "tools/install-hooks.ps1");
}

function isExcluded(excludes, rel) {
  const k = key(rel);
  return excludes.some((p) => (p.endsWith("/") ? k.startsWith(p) : k === p));
}

function isKeptDirectory(policy, rel) {
  const k = key(rel);
  if (!k) return false;
  if (ALWAYS_SKIPPED_DIRS.includes(k.split("/")[0])) return true;
  for (const tree of policy.anchoredTrees) {
    if (k === tree || k.startsWith(`${tree}/`)) return true;
  }
  const leaf = k.split("/").pop();
  for (const name of policy.namedTrees) {
    if (leaf === name || k.includes(`/${name}/`) || k.startsWith(`${name}/`)) return true;
  }
  return false;
}

function isKeptFile(policy, rel) {
  const k = key(rel);
  // The sealed LU Standard Market ships inside the release: a program file, even though the policy's
  // **/*.sqlite glob keeps every other SQLite file as the player's data (without this line an update
  // would silently never install or replace it).
  if (standardMarket.CARRY_PROGRAM_KEYS.has(k)) return false;
  if (policy.keepFiles.has(k)) return true;
  const slash = k.lastIndexOf("/");
  if (slash > 0 && isKeptDirectory(policy, k.slice(0, slash))) return true;
  return policy.globs.some((re) => re.test(k));
}

function isKeepMine(policy, rel) {
  return policy.keepMine.has(key(rel));
}

// Settings rule for a path: "keep" | "json" | "toml" | null (an ordinary program file).
function settingsRule(policy, rel) {
  const k = key(rel);
  if (isKeepMine(policy, rel)) return "keep";
  if (LU_KEEP_PLAYER.some((p) => key(p) === k)) return "keep";
  for (const [p, kind] of Object.entries(LU_CARRY)) if (key(p) === k) return kind;
  return null;
}

// ---------------------------------------------------------------------------------------------
// Walk (port of Get-ProgramFileList). Links are never followed; a link in a program folder is
// reported and left alone.

function programFileList(root, policy, { includeShippedCatalog = false } = {}) {
  // This catalog is authored program content under the legacy generated-table glob.
  const keepFile = (rel) => isKeptFile(policy, rel) && (!includeShippedCatalog || key(rel) !== LIVE_EVENT_CATALOG);
  const files = [];
  const links = [];
  const stack = [""];
  while (stack.length) {
    const dir = stack.pop();
    let names;
    try {
      names = fs.readdirSync(dir ? toAbs(root, dir) : root);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      const rel = dir ? `${dir}/${name}` : name;
      const st = fs.lstatSync(toAbs(root, rel));
      if (st.isSymbolicLink()) {
        if (!isKeptDirectory(policy, rel) && !keepFile(rel)) links.push(rel);
      } else if (st.isDirectory()) {
        if (!isKeptDirectory(policy, rel)) stack.push(rel);
      } else if (st.isFile() && !keepFile(rel)) {
        files.push(rel);
      }
    }
  }
  files.sort();
  return { files, links: links.sort() };
}

function sha256File(file) {
  return require("./fileHash").sha256FileStream(file);
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Dependency fingerprint (port of Get-DependencyFingerprint)

function stable(value) {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${k}:${stable(value[k])}`).join(",")}}`;
  return String(value);
}

function runtimePackageJson(file) {
  const original = fs.readFileSync(file, "utf8");
  const pkg = JSON.parse(original.replace(/^\uFEFF/, ""));
  // This checkout-only hook can discover and modify an enclosing Git repository.
  if (pkg.scripts?.prepare !== "node tools/install-hooks.js") return original;
  delete pkg.scripts.prepare;
  return JSON.stringify(pkg, null, 2) + "\n";
}

function dependencyFingerprint(file) {
  if (!fs.existsSync(file)) return "";
  const parsed = readJsonOrNull(file);
  if (!parsed || typeof parsed !== "object") return `unreadable:${sha256File(file)}`;
  if (parsed.packages && typeof parsed.packages === "object") {
    const packages = { ...parsed.packages };
    if (packages[""] && typeof packages[""] === "object") {
      packages[""] = { ...packages[""] };
      delete packages[""].version;
    }
    return stable(packages);
  }
  return ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
    .map((name) => (name in parsed ? stable(parsed[name]) : "null")).join("|");
}

// ---------------------------------------------------------------------------------------------
// Settings carry-over (spec 4.5)

// The settings the NEW release's code knows: the keys of its server/src/config/schema, read in a
// child process (the schema modules are plain data; nothing of the release runs in this process),
// plus the retired keys (tombstones) of its config manager. The server refuses to start on a profile
// key it does not know, and ignores a retired one, so a key outside this list is the only kind the
// carry may drop. null when it cannot be read: then nothing is dropped.
const MANAGER_REL = "server/src/config/manager.js";
const SCHEMA_REL = "server/src/config/schema/index.js";
const LOCAL_PROFILE_REL = "evejs.config.x-eve.local.json";

function loadKnownSettingKeys(packageRoot) {
  const file = toAbs(packageRoot, SCHEMA_REL);
  if (!fs.existsSync(file)) return { keys: null, reason: `the release has no ${SCHEMA_REL}` };
  const script = "const s=require(process.argv[1]);const r=process.argv[2]?require(process.argv[2]).LEGACY_TOMBSTONES||[]:[];const k=(Array.isArray(s)?s:[]).map((e)=>e&&e.key).filter((k)=>typeof k==='string');process.stdout.write(JSON.stringify({k,r:[...r]}))";
  const manager = toAbs(packageRoot, MANAGER_REL);
  const run = require("node:child_process").spawnSync(process.execPath, ["-e", script, file, ...(fs.existsSync(manager) ? [manager] : [])],
    { encoding: "utf8", timeout: 60000, windowsHide: true });
  try {
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error((run.stderr || "").trim().split(/\r?\n/)[0] || `exit ${run.status}`);
    const { k: keys, r: retired } = JSON.parse(run.stdout);
    if (!Array.isArray(keys) || !keys.length) throw new Error("it lists no settings");
    return { keys: new Set([...keys, ...retired]), reason: null };
  } catch (error) {
    return { keys: null, reason: `the release's settings list could not be read (${error.message})` };
  }
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const show = (v) => {
  const text = JSON.stringify(v);
  if (text === undefined) return String(v);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

// The player's file, plus the release's new keys. A top-level player key the release's file does
// not list is kept when `known` (the new settings list) names it or is null, and dropped only when
// `known` lacks it. Objects merge key by key; anything else (arrays included) is one value.
// Reports: added (from the release), dropped (unknown to the new code), own (kept, only the player
// has it), differs (kept, the release's default is different).
function mergeJson(player, release, known = null, at = "", report = { added: [], dropped: [], own: [], differs: [] }) {
  if (!isObj(player) || !isObj(release)) return { value: player, ...report };
  const out = {};
  for (const k of Object.keys(release)) {
    const where = at ? `${at}.${k}` : k;
    if (Object.prototype.hasOwnProperty.call(player, k)) {
      if (isObj(player[k]) && isObj(release[k])) {
        out[k] = mergeJson(player[k], release[k], known, where, report).value;
      } else {
        out[k] = player[k];
        if (JSON.stringify(player[k]) !== JSON.stringify(release[k])) report.differs.push(`${where} = ${show(player[k])} (release: ${show(release[k])})`);
      }
    } else {
      out[k] = release[k];
      report.added.push(`${where} = ${show(release[k])}`);
    }
  }
  for (const k of Object.keys(player)) {
    if (Object.prototype.hasOwnProperty.call(release, k)) continue;
    const where = at ? `${at}.${k}` : k;
    if (!at && known && !known.has(k)) {
      report.dropped.push(`${where} = ${show(player[k])}`);
      continue;
    }
    out[k] = player[k];
    report.own.push(`${where} = ${show(player[k])}`);
  }
  return { value: out, ...report };
}

function carryJson(playerText, releaseText, known = null) {
  const player = JSON.parse(playerText.replace(/^\uFEFF/, ""));
  const release = JSON.parse(releaseText.replace(/^\uFEFF/, ""));
  const merged = mergeJson(player, release, known);
  const report = { added: merged.added, dropped: merged.dropped, own: merged.own, differs: merged.differs };
  if (!merged.added.length && !merged.dropped.length) return { text: playerText, ...report };
  const eol = playerText.includes("\r\n") || (!playerText.includes("\n") && releaseText.includes("\r\n")) ? "\r\n" : "\n";
  const indent = /\n([ \t]+)"/.exec(playerText) || /\n([ \t]+)"/.exec(releaseText);
  const text = JSON.stringify(merged.value, null, indent ? indent[1] : 2).replace(/\n/g, eol) + eol;
  return { text, ...report };
}

// Line-based TOML carry-over for the market config: `key = value` lines keyed by [section].
// The release's file is the template (comments, order, new keys); the player's value replaces the
// release's for every section+key both have; keys and sections only the player has are kept (in
// their section, or appended). A value over several lines (array, inline table, multi-line
// string) cannot be carried line by line: then the player's whole file is kept, and named.
const TOML_SECTION = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/;
const TOML_PAIR = /^(\s*)([A-Za-z0-9_.-]+)(\s*=\s*)(.*?)\s*$/;

function tomlOpen(value) {
  const v = value.trim();
  if (v.startsWith('"""') || v.startsWith("'''")) return v.split(v.slice(0, 3)).length < 3;
  const bare = v.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "\"\"").replace(/#.*$/, "");
  let depth = 0;
  for (const ch of bare) {
    if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
  }
  return depth > 0;
}

function tomlParse(text) {
  const values = new Map();
  const order = [];
  let section = "";
  let multiline = null;
  for (const line of text.split(/\r?\n/)) {
    const s = TOML_SECTION.exec(line);
    if (s) {
      section = s[1].trim();
      continue;
    }
    if (/^\s*#/.test(line)) continue;
    const p = TOML_PAIR.exec(line);
    if (!p) continue;
    if (!multiline && tomlOpen(p[4])) multiline = `${section ? `${section}.` : ""}${p[2]}`;
    const k = `${section}\u0000${p[2]}`;
    values.set(k, { value: p[4], line: line.replace(/\s+$/, "") });
    order.push(k);
  }
  return { values, order, multiline };
}

function carryToml(playerText, releaseText) {
  const player = tomlParse(playerText);
  const release = tomlParse(releaseText);
  const name = (k) => k.replace("\u0000", ".").replace(/^\./, "");
  const report = { added: [], dropped: [], own: [], differs: [] };
  if (player.multiline || release.multiline) {
    return { text: playerText, keptWhole: `a value over several lines (${player.multiline || release.multiline}) cannot be carried`, ...report };
  }
  const eol = releaseText.includes("\r\n") ? "\r\n" : "\n";
  let section = "";
  const sectionEnd = new Map(); // section -> index after its last key line (or its header)
  const out = [];
  for (const line of releaseText.split(/\r?\n/)) {
    const s = TOML_SECTION.exec(line);
    if (s) {
      section = s[1].trim();
      out.push(line);
      sectionEnd.set(section, out.length);
      continue;
    }
    const p = /^\s*#/.test(line) ? null : TOML_PAIR.exec(line);
    if (!p) {
      out.push(line);
      continue;
    }
    const k = `${section}\u0000${p[2]}`;
    const mine = player.values.get(k);
    if (!mine) {
      report.added.push(`${name(k)} = ${p[4]}`);
      out.push(line);
    } else {
      if (mine.value !== p[4]) report.differs.push(`${name(k)} = ${mine.value} (release: ${p[4]})`);
      out.push(`${p[1]}${p[2]}${p[3]}${mine.value}`);
    }
    sectionEnd.set(section, out.length);
  }
  // Keys only the player has: after the last key of their section, or in their own section at the end.
  const extra = new Map();
  for (const k of player.order) {
    if (release.values.has(k)) continue;
    const sec = k.slice(0, k.indexOf("\u0000"));
    if (!extra.has(sec)) extra.set(sec, []);
    extra.get(sec).push(player.values.get(k).line);
    report.own.push(`${name(k)} = ${player.values.get(k).value}`);
  }
  const inserts = [];
  const appended = [];
  for (const [sec, lines] of extra) {
    if (sectionEnd.has(sec)) inserts.push([sectionEnd.get(sec), lines]);
    else if (sec === "") inserts.push([0, lines]);
    else appended.push(`[${sec}]`, ...lines, "");
  }
  inserts.sort((a, b) => b[0] - a[0]).forEach(([at, lines]) => out.splice(at, 0, ...lines));
  if (appended.length) {
    while (out.length && out[out.length - 1] === "") out.pop();
    out.push("", ...appended);
  }
  return { text: out.join(eol), ...report };
}

// The carry of one file, as the plan shows it and the apply writes it.
function carryPreview(installRoot, packageRoot, item, known) {
  const playerText = fs.readFileSync(toAbs(installRoot, item.path), "utf8");
  const releaseText = fs.readFileSync(toAbs(packageRoot, item.from || item.path), "utf8");
  try {
    return item.action === "carry-json" ? carryJson(playerText, releaseText, known) : carryToml(playerText, releaseText);
  } catch (error) {
    const kind = item.action === "carry-json" ? "JSON" : "TOML";
    return { text: playerText, keptWhole: `it cannot be read as ${kind} (${error.message})`, added: [], dropped: [], own: [], differs: [] };
  }
}

// ---------------------------------------------------------------------------------------------
// Plan (port of Get-UpdatePlan, plus the LU settings rules)

function readStaticInteger(root, rel, pattern) {
  try {
    const m = pattern.exec(fs.readFileSync(toAbs(root, rel), "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function populationCompatibility(root) {
  try {
    const value = JSON.parse(fs.readFileSync(toAbs(root, POPULATION_CONTRACT_REL), "utf8").replace(/^\uFEFF/, ""));
    for (const [field, label] of [["populationRevision", "population revision"], ["territoryVersion", "territory version"]]) {
      if (!Number.isSafeInteger(value?.[field]) || value[field] < 1) {
        throw new Error(`The authoritative ${label} must be a positive safe integer`);
      }
    }
    return value;
  } catch (error) {
    // A missing declaration belongs to an old release. A broken declaration
    // belongs to a broken release and must never fall back to a source literal.
    if (error.code !== "ENOENT") throw error;
  }
  return {
    populationRevision: readStaticInteger(root, POPULATION_FILE_REL, POPULATION_PATTERN),
    territoryVersion: readStaticInteger(root, TERRITORY_FILE_REL, TERRITORY_PATTERN),
  };
}

function populationRevision(root) {
  return populationCompatibility(root).populationRevision;
}

// What a release installed here: the stock list (.evejs-installed-files.json, written by the
// stock updater or the Linux setup, often for the stock files only) together with the LU
// installer's record of the files it laid down (direct-deploy managed-install.json, kind
// "managed"). Without the LU record, LU files a new release drops would count as the operator's,
// stay in place and still be loaded by the folder-scanning service loaders. Seeded operator
// config in that record is the player's and never counts.
function readInstalledFiles(root, policy) {
  const out = new Set();
  const parsed = readJsonOrNull(toAbs(root, policy.installedFilesManifest));
  if (parsed && Array.isArray(parsed.files)) for (const rel of parsed.files) out.add(key(rel));
  const managed = readJsonOrNull(toAbs(root, `${DIRECT_DEPLOY_DIR}/managed-install.json`));
  if (managed && Array.isArray(managed.files)) {
    for (const record of managed.files) {
      if (record && typeof record.path === "string" && record.kind !== "seeded-operator-config") out.add(key(record.path));
    }
  }
  return out.size ? out : null;
}

/**
 * planUpdate({ installRoot, packageRoot, policy? }) -> plan
 *   files:    { path, action: "add" | "replace" | "keep-player" | "carry-json" | "carry-toml" }
 *             for every package file that is written (unchanged files are counted only)
 *   removed:  install files the new release dropped (moved out)
 *   leftAlone: install files no release owns (the operator's)
 *   keptMine: settings kept as the player has them
 *   save:     every install file the update will overwrite or delete (goes to program/)
 */
function planUpdate({ installRoot, packageRoot, policy, managedFullTree = false }) {
  const root = path.resolve(installRoot);
  const pkg = path.resolve(packageRoot);
  let pol = policy;
  if (!pol) {
    const own = loadPolicy(root);
    let theirs = null;
    try {
      theirs = loadPolicy(pkg);
    } catch {
      theirs = null; // an old-style package without a policy: the install's own decides
    }
    pol = unionPolicy(own, theirs);
  }
  const excludes = packageExcludes(pkg, { includeRootManifest: managedFullTree });
  const install = programFileList(root, pol, { includeShippedCatalog: managedFullTree });
  const release = programFileList(pkg, pol, { includeShippedCatalog: managedFullTree });
  release.files = release.files.filter((rel) => !isExcluded(excludes, rel) && !RELEASE_META_FILE.test(rel));
  const installLookup = new Map(install.files.map((rel) => [key(rel), rel]));
  const releaseLookup = new Map(release.files.map((rel) => [key(rel), rel]));

  const files = [];
  const keptMine = [];
  let unchanged = 0;
  for (const [k, rel] of releaseLookup) {
    if (WRITTEN_BY_UPDATE.some((p) => key(p) === k)) continue;
    const have = installLookup.get(k);
    const rule = settingsRule(pol, rel);
    if (!have) {
      files.push({ path: rel, action: "add" });
      continue;
    }
    if (rule === "keep") {
      keptMine.push(have);
      continue;
    }
    if (rule === "json" || rule === "toml") {
      files.push({ path: have, from: rel, action: `carry-${rule}` });
      continue;
    }
    if (managedFullTree && k === "package.json") {
      if (sha256File(toAbs(root, have)) !== sha256Text(runtimePackageJson(toAbs(pkg, rel)))) {
        files.push({ path: have, from: rel, action: "replace" });
      } else {
        unchanged += 1;
      }
      continue;
    }
    const a = fs.statSync(toAbs(root, have));
    const b = fs.statSync(toAbs(pkg, rel));
    if (a.size !== b.size || sha256File(toAbs(root, have)) !== sha256File(toAbs(pkg, rel))) {
      files.push({ path: have, from: rel, action: "replace" });
    } else {
      unchanged += 1;
    }
  }

  const previous = readInstalledFiles(root, pol);
  const releaseDirs = new Set(release.files.map((rel) => key(rel)).filter((k) => k.includes("/")).map((k) => k.slice(0, k.lastIndexOf("/"))));
  const removed = [];
  const leftAlone = [];
  for (const rel of install.files) {
    const k = key(rel);
    // A settings file (keep or carry) is the player's, whether or not the release still ships it.
    if (releaseLookup.has(k) || settingsRule(pol, rel) || isExcluded(excludes, rel)) continue;
    if (WRITTEN_BY_UPDATE.some((p) => key(p) === k)) continue; // the stamp is rewritten, not removed
    const dir = k.includes("/") ? k.slice(0, k.lastIndexOf("/")) : "";
    const owned = previous ? previous.has(k) : releaseDirs.has(dir);
    (owned ? removed : leftAlone).push(rel);
  }

  let dependencyChanged = false;
  const dependencyFiles = [];
  for (const trigger of pol.dependencyTriggers) {
    if (isExcluded(excludes, trigger)) continue;
    if (dependencyFingerprint(toAbs(root, trigger)) !== dependencyFingerprint(toAbs(pkg, trigger))) {
      dependencyChanged = true;
      dependencyFiles.push(trigger);
    }
  }
  // Carry: computed now, so the plan the player answers y/n to names every key.
  const carryFiles = files.filter((f) => f.action.startsWith("carry-"));
  const localProfile = readJsonOrNull(toAbs(root, LOCAL_PROFILE_REL));
  const needKeys = carryFiles.some((f) => f.action === "carry-json") || (localProfile && typeof localProfile === "object");
  const knownSettings = needKeys ? loadKnownSettingKeys(pkg) : { keys: null, reason: null };
  // The player's local profile is kept untouched; keys in it the new version does not know are
  // only named (the server refuses an unknown key at start, ignores a retired one).
  const localProfileUnknown = localProfile && typeof localProfile === "object" && !Array.isArray(localProfile) && knownSettings.keys
    ? Object.keys(localProfile).filter((k) => !knownSettings.keys.has(k)) : [];
  const carryDetails = carryFiles.map((f) => {
    const r = carryPreview(root, pkg, f, knownSettings.keys);
    return { path: f.path, keptWhole: r.keptWhole || null, added: r.added, dropped: r.dropped, own: r.own, differs: r.differs,
      unknownKept: f.action === "carry-json" && !knownSettings.keys && !r.keptWhole ? knownSettings.reason : null };
  });

  const touched = [...files.filter((f) => f.action !== "add").map((f) => f.path), ...removed];
  const marketSourcesChanged = [...files.map((f) => f.path), ...removed].some((rel) => MARKET_SOURCES.some((m) => (m.endsWith("/") ? key(rel).startsWith(key(m) + "/") : key(rel) === key(m))));
  const popFrom = populationRevision(root);
  const { populationRevision: popTo, territoryVersion } = populationCompatibility(pkg);

  // Everything the update overwrites or deletes outside the databases goes to program/.
  const save = new Set(touched);
  for (const rel of [STAMP_REL, pol.installedFilesManifest, launcherReceipt.RECEIPT_REL]) if (fs.existsSync(toAbs(root, rel))) save.add(rel);
  for (const name of ["install.json", "managed-install.json", "install.json.previous", "managed-install.json.previous"]) {
    const rel = `${DIRECT_DEPLOY_DIR}/${name}`;
    if (fs.existsSync(toAbs(root, rel))) save.add(rel);
  }
  const saveList = [...save].sort();
  const bytes = (list, base) => list.reduce((sum, rel) => {
    try {
      return sum + fs.statSync(toAbs(base, rel)).size;
    } catch {
      return sum;
    }
  }, 0);

  return {
    installRoot: root,
    packageRoot: pkg,
    managedFullTree,
    policy: pol,
    files: files.sort((x, y) => x.path.localeCompare(y.path)),
    added: files.filter((f) => f.action === "add").map((f) => f.path),
    changed: files.filter((f) => f.action === "replace").map((f) => f.path),
    carried: files.filter((f) => f.action.startsWith("carry-")).map((f) => f.path),
    unchanged,
    removed: removed.sort(),
    leftAlone: leftAlone.sort(),
    keptMine: keptMine.sort(),
    hadInstalledFiles: Boolean(previous),
    excludes,
    // The installed-files list a stock update reads: never the stamp, never a settings file (a stock
    // release does not ship the LU profile, so it would move a listed one out of the install).
    releaseFiles: release.files.filter((rel) => !WRITTEN_BY_UPDATE.some((p) => key(p) === key(rel)) && !settingsRule(pol, rel)),
    knownSettingKeys: knownSettings.keys ? [...knownSettings.keys] : null,
    carryDetails,
    localProfileUnknown,
    linksIgnored: { install: install.links, package: release.links },
    dependencyChanged,
    dependencyFiles,
    marketSourcesChanged,
    population: {
      from: popFrom, to: popTo, raised: popFrom !== null && popTo !== null && popTo > popFrom,
      territoryVersion,
    },
    save: saveList,
    saveBytes: bytes(saveList, root),
    writeBytes: bytes(files.map((f) => f.from || f.path), pkg),
  };
}

// The new contents of one planned file: { text?: string, source?: absPath, notes: [] }.
function contentFor(plan, item) {
  const releaseFile = toAbs(plan.packageRoot, item.from || item.path);
  if (item.action === "carry-json" || item.action === "carry-toml") {
    const known = Array.isArray(plan.knownSettingKeys) ? new Set(plan.knownSettingKeys) : null;
    const merged = carryPreview(plan.installRoot, plan.packageRoot, item, known);
    return { text: merged.text, notes: carryLines({ path: item.path, ...merged, keptWhole: merged.keptWhole || null }) };
  }
  if (plan.managedFullTree && key(item.path) === "package.json") {
    return { text: runtimePackageJson(releaseFile), notes: [] };
  }
  return { source: releaseFile, notes: [] };
}

// Plain lines naming what the carry of one settings file does (plan before y/n, and update.log).
function carryLines(d) {
  if (d.keptWhole) return [`${d.path}: kept as it is, ${d.keptWhole}; new settings of the release are not added.`];
  const lines = [];
  const list = (label, items) => {
    if (items.length) lines.push(`${d.path}: ${label}: ${items.join(", ")}`);
  };
  list("your values kept where the release's default differs", d.differs);
  list("your settings the release's file does not list, kept", d.own);
  list("new settings from the release", d.added);
  list("dropped, the new version no longer knows them", d.dropped);
  if (d.unknownKept) lines.push(`${d.path}: ${d.unknownKept}, so it kept every one of your settings.`);
  if (!lines.length) lines.push(`${d.path}: your settings carried over unchanged.`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Direct-deploy launcher receipts. Same algorithm as the LU installer's receipt writer, so the
// Linux launcher's check ("every managed file matches its receipt") passes after an update.

function receiptSha(file) {
  return sha256File(file).toUpperCase();
}

function rewriteDirectDeployReceipts({ installRoot, plan, commit, evejsVersion, backupPath, now = new Date() }) {
  const root = path.resolve(installRoot);
  const dir = toAbs(root, DIRECT_DEPLOY_DIR);
  const installFile = path.join(dir, "install.json");
  const managedFile = path.join(dir, "managed-install.json");
  const deployment = readJsonOrNull(installFile);
  const managed = readJsonOrNull(managedFile);
  if (!deployment || !managed) return { rewritten: false, reason: "no direct-deploy receipts" };
  // Kinds as the installer wrote them: a record keeps its kind; a settings file (keep or carry
  // rule) or a record already seeded is presence-only, never hashed, so the owner may edit it.
  // A new path is listed only if the installer would list it: never config/*.json or a settings
  // file (the installer's upgrade leaves those out), so config/version.json stays out of a receipt
  // that did not have it (real-machine test, 14 Nov).
  const removed = new Set(plan.removed.map(key));
  const oldKind = new Map();
  const paths = new Map();
  for (const record of managed.files || []) {
    const k = key(record.path);
    oldKind.set(k, record.kind);
    if (!removed.has(k) && fs.existsSync(toAbs(root, record.path))) paths.set(k, record.path);
  }
  const operatorFile = (rel) => (key(rel).startsWith("config/") && key(rel).endsWith(".json")) || Boolean(settingsRule(plan.policy, rel));
  for (const rel of [...plan.added, ...plan.changed]) {
    if (!paths.has(key(rel)) && !oldKind.has(key(rel)) && !operatorFile(rel)) paths.set(key(rel), rel);
  }
  const files = [...paths.values()].sort().map((rel) => {
    const was = oldKind.get(key(rel));
    if (was === "seeded-operator-config" || settingsRule(plan.policy, rel)) return { path: rel, kind: "seeded-operator-config" };
    const file = toAbs(root, rel);
    return { path: rel, kind: was || "managed", size: fs.statSync(file).size, sha256: receiptSha(file) };
  });
  const tree = sha256Text(files.map((f) => `${f.path}\0${f.sha256 || "config"}\n`).join("")).toUpperCase();
  for (const name of ["install.json", "managed-install.json"]) {
    fs.copyFileSync(path.join(dir, name), path.join(dir, `${name}.previous`));
  }
  const newDeployment = {
    ...deployment,
    installedAtUtc: now.toISOString(),
    evejsVersion,
    // EveJS moved forward with this update: the LU files now sit on the new stock release.
    source: { ...(deployment.source || {}), candidateCommit: commit,
      ...(evejsVersion && deployment.evejsVersion !== evejsVersion ? { baselineTag: `stock-${evejsVersion}` } : {}) },
    method: "lu-update full-tree update (tools/lu-update/update.js)",
    backup: backupPath,
  };
  const newManaged = { ...managed, sourceCommit: commit, sourceTreeSha256: tree, fileCount: files.length, files };
  writeTextAtomic(installFile, `${JSON.stringify(newDeployment, null, 2)}\n`);
  writeTextAtomic(managedFile, `${JSON.stringify(newManaged, null, 2)}\n`);
  return { rewritten: true, files: files.length };
}

const RECEIPT_SCHEMA_DEPLOYMENT = "living-universe-direct-deployment/2";
const RECEIPT_SCHEMA_MANAGED = "living-universe-direct-managed-install/2";
const DEFAULT_RECEIPT_REPOSITORY = "Daghie/living-universe-legacy";

function receiptRefusal(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * receiptFileSet(pkg, root?, files?) -> { policy, list }: THE file set the direct-deploy receipts seal
 * (the release's program files minus the package excludes; or an explicit `files` list). The release
 * package's files list (make-package.js) reuses it so the two can never drift apart.
 */
// Release-package metadata at the package root (written by make-package.js): never program files.
const RELEASE_META_FILE = /^(SHA256SUMS|lu-[^/]+-files\.sha256)$/;

function receiptFileSet(pkg, root, files) {
  let policy;
  try {
    policy = root ? unionPolicy(loadPolicy(root), loadPolicy(pkg)) : loadPolicy(pkg);
  } catch {
    policy = loadPolicy(pkg);
  }
  const excludes = packageExcludes(pkg, { includeRootManifest: true });
  const list = files ? [...new Set(files.map((rel) => String(rel).replace(/\\/g, "/")))]
    : programFileList(pkg, policy, { includeShippedCatalog: true }).files.filter((rel) => !isExcluded(excludes, rel) && !RELEASE_META_FILE.test(rel));
  return { policy, list };
}

/**
 * createDirectDeployReceipts({ installRoot, commit, evejsVersion, files?, repository?, now? }) -> { created, files }
 *
 * The fresh-folder counterpart of rewriteDirectDeployReceipts: a new folder (stock install + the LU
 * overlay) has no receipts, and the Linux launcher's compat check accepts Living Universe only with
 * BOTH of them, naming this folder, one exact commit, and every listed file matching its record.
 * Writes install.json (living-universe-direct-deployment/2, playableRoot = this folder) and
 * managed-install.json (living-universe-direct-managed-install/2, sha256 + size per file, settings
 * files presence-only), atomically, install.json last.
 *
 * Fail-closed: refuses (throws, nothing written) when installRoot is not an absolute existing
 * folder, the commit is not 40 hex, the EveJS version is missing, a listed file is missing, not a
 * regular file or outside the folder, or ANY receipt is already there (an existing pair names its
 * own folder and file set - a copied one is never adopted; remove it deliberately, or use the
 * update, which rewrites).
 *
 * packageRoot (required): the unpacked release the folder was laid down from. The receipt seals the
 * folder under `commit`, so nothing may be sealed that is not that release: the file list defaults to
 * the release's own program files (what planUpdate would lay down), every one must exist in the
 * folder and, unless it is a settings file (presence only), must have the same sha256 as the release's
 * copy. A cut-off or edited overlay is refused with the first differing paths. A folder inside a
 * protected one (the owner's play folder, the stock reference) is refused.
 */
function createDirectDeployReceipts({ installRoot, packageRoot, commit, evejsVersion, files, repository = DEFAULT_RECEIPT_REPOSITORY, refuseInside = require("./linuxConf.js").PROTECTED_FOLDERS, now = new Date() } = {}) {
  if (typeof installRoot !== "string" || !path.isAbsolute(installRoot)) {
    throw receiptRefusal("RECEIPT_ROOT", "The install folder must be an absolute path.");
  }
  const root = path.resolve(installRoot);
  let rootStat = null;
  try {
    rootStat = fs.statSync(root);
  } catch {
    rootStat = null;
  }
  if (!rootStat || !rootStat.isDirectory()) throw receiptRefusal("RECEIPT_ROOT", `The install folder does not exist: ${root}`);
  require("./linuxConf.js").assertNotProtected(fs.realpathSync.native(root), root, refuseInside, "RECEIPT_PROTECTED");
  if (typeof packageRoot !== "string" || !path.isAbsolute(packageRoot) || !fs.statSync(packageRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw receiptRefusal("RECEIPT_PACKAGE", "Name the unpacked release the folder was made from (absolute path): the receipts are sealed only for files that equal it.");
  }
  const pkg = path.resolve(packageRoot);
  if (!/^[0-9a-f]{40}$/.test(String(commit || ""))) throw receiptRefusal("RECEIPT_COMMIT", "The receipts need the exact 40-character source commit.");
  if (typeof evejsVersion !== "string" || !evejsVersion.trim()) throw receiptRefusal("RECEIPT_VERSION", "The receipts need the EveJS version.");
  // The receipts seal this folder under the expected EveJS version: a copy of another EveJS tree
  // is refused instead of being sealed with a version its config/version.json does not hold.
  const liveVersion = (readJsonOrNull(toAbs(root, VERSION_REL)) || {}).evejsVersion;
  if (liveVersion !== evejsVersion) {
    throw receiptRefusal("RECEIPT_VERSION", `${root} has config/version.json EveJS ${liveVersion || "unknown"}, but the receipts were asked for EveJS ${evejsVersion}. Name the folder that holds the expected version.`);
  }
  const dir = toAbs(root, DIRECT_DEPLOY_DIR);
  const installFile = path.join(dir, "install.json");
  const managedFile = path.join(dir, "managed-install.json");
  for (const file of [installFile, managedFile]) {
    if (fs.existsSync(file)) {
      throw receiptRefusal("RECEIPTS_PRESENT", `${path.relative(root, file)} already exists. A receipt names the folder and files it was made for; it is never adopted for another. Remove the pair on purpose, or update (which rewrites them).`);
    }
  }
  const { policy, list } = receiptFileSet(pkg, root, files);
  const differing = [];
  if (!list.length) throw receiptRefusal("RECEIPT_FILES", "There are no files to put in the receipt.");
  const records = list.sort().map((rel) => {
    const abs = toAbs(root, rel);
    if (path.isAbsolute(rel) || !isInsideRoot(root, abs)) throw receiptRefusal("RECEIPT_FILES", `A receipt file lies outside the folder: ${rel}`);
    const item = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!item || !item.isFile()) throw receiptRefusal("RECEIPT_FILES", `A receipt file is missing or not a regular file: ${rel}`);
    if (settingsRule(policy, rel)) return { path: rel, kind: "seeded-operator-config" };
    const sha = receiptSha(abs);
    const fromRelease = fs.lstatSync(toAbs(pkg, rel), { throwIfNoEntry: false });
    if (!fromRelease || !fromRelease.isFile() || receiptSha(toAbs(pkg, rel)) !== sha) differing.push(rel);
    return { path: rel, kind: "managed", size: item.size, sha256: sha };
  });
  if (differing.length) {
    throw receiptRefusal("RECEIPT_MISMATCH", `${differing.length} file(s) in the folder differ from the release it should be made from (first: ${differing.slice(0, 5).join(", ")}). The overlay is incomplete or edited; nothing was sealed.`);
  }
  const tree = sha256Text(records.map((f) => `${f.path}\0${f.sha256 || "config"}\n`).join("")).toUpperCase();
  const deployment = {
    schema: RECEIPT_SCHEMA_DEPLOYMENT, installedAtUtc: now.toISOString(), playableRoot: root, evejsVersion,
    source: { repository, candidateCommit: commit, baselineTag: `stock-${evejsVersion}` },
    method: "lu-update create-receipts (tools/lu-update/fullTree.js)",
  };
  const managed = { schema: RECEIPT_SCHEMA_MANAGED, sourceCommit: commit, sourceTreeSha256: tree, fileCount: records.length, files: records };
  writeTextAtomic(managedFile, `${JSON.stringify(managed, null, 2)}\n`);
  writeTextAtomic(installFile, `${JSON.stringify(deployment, null, 2)}\n`);
  return { created: true, files: records.length, sourceTreeSha256: tree };
}

function isInsideRoot(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.lu-update-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { flush: true });
  renameWithRetry(tmp, file);
}

module.exports = {
  POLICY_REL,
  STAMP_REL,
  VERSION_REL,
  INSTALLED_FILES_REL,
  MIGRATIONS_REL,
  MARKET_STEPS_REL,
  DIRECT_DEPLOY_DIR,
  LU_KEEP_PLAYER,
  LU_CARRY,
  key,
  toAbs,
  loadPolicy,
  compilePolicy,
  unionPolicy,
  packageExcludes,
  isExcluded,
  isKeptDirectory,
  isKeptFile,
  isKeepMine,
  settingsRule,
  programFileList,
  dependencyFingerprint,
  mergeJson,
  carryJson,
  carryToml,
  carryLines,
  loadKnownSettingKeys,
  populationRevision,
  planUpdate,
  contentFor,
  rewriteDirectDeployReceipts,
  createDirectDeployReceipts,
  receiptFileSet,
  receiptSha,
  RECEIPT_SCHEMA_DEPLOYMENT,
  RECEIPT_SCHEMA_MANAGED,
  sha256File,
  readJsonOrNull,
  writeTextAtomic,
  runtimePackageJson,
};
