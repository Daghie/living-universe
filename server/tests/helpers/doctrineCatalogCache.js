"use strict";

// A cache of the package doctrine catalog that outlives one test process. Test lanes only.
//
// WHY
//
// `getPackageDoctrines()` builds 416 doctrines and validates every fit through the dogma engine:
// about a second, memoised per process. `node --test` gives every file its own process, so every
// file that needs the catalog paid for it again -- 25 of them in the fast lane on 2026-10-24.
//
// HOW IT STAYS RIGHT
//
// - The lane builds it once, in a clean process, before the run (`--warm`, called by
//   tools/test-lanes.js). Test processes only read. A test that mocks an input of the build and
//   then builds gets its own catalog and keeps it to itself.
// - An entry is keyed by the node version and every EVEJS_ variable except the ones naming this
//   process's scratch store, so a file that turns a gate on does not read a catalog built with it
//   off; it builds its own, as before.
// - An entry records the content hash of every server/src module loaded when it was built, every
//   file under config/, and the size and time of every reference table. A read re-checks all of
//   them, and any difference is a miss. An edit to the fitting engine is a rebuild, not a stale
//   catalog.
// - Which objects were frozen is recorded and restored exactly, because the catalog is partly
//   frozen and a test may write to the parts that are not.
//
// EVEJS_TEST_DOCTRINE_CACHE=1 turns it on (tests/quiet.env and tests/world.env set it), and
// helpers/testEnv installs it.

const crypto = require("node:crypto");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");

const SERVER_DIR = path.resolve(__dirname, "..", "..");
const REPO_ROOT = path.resolve(SERVER_DIR, "..");
const SRC_DIR = path.join(SERVER_DIR, "src");
const CATALOG = path.join(SRC_DIR, "space", "npc", "governance", "packageDoctrineCatalog.js");
const CACHE_DIR = path.join(REPO_ROOT, "_local", "test-lanes", "doctrine-catalog");
const DATA_DIR = path.join(REPO_ROOT, "_local", "gameStore", "data");
const CONFIG_DIR = path.join(REPO_ROOT, "config");
const LOCKFILE = path.join(SERVER_DIR, "package-lock.json");
const FORMAT = 1;

const hashes = new Map();
function hashFile(file) {
  if (!hashes.has(file)) {
    let digest = null;
    try {
      digest = crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex");
    } catch {
      digest = null;
    }
    hashes.set(file, digest);
  }
  return hashes.get(file);
}

function sha1(text) {
  return crypto.createHash("sha1").update(text).digest("hex");
}

// The variables that describe the build, not where this process keeps its scratch store.
function entryKey(env = process.env) {
  const described = Object.keys(env)
    .filter((name) => /^(EVEJS|XEVE)_/.test(name))
    .filter((name) => !name.startsWith("EVEJS_TEST_DOCTRINE_CACHE"))
    .filter((name) => !path.isAbsolute(String(env[name])))
    .sort()
    .map((name) => `${name}=${env[name]}`);
  return sha1([`format=${FORMAT}`, process.version, ...described].join("\n"));
}

function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

// Reference tables are hundreds of megabytes, so they are stamped by size and time, not read.
function dataStamp() {
  let names;
  try {
    names = fs.readdirSync(DATA_DIR).sort();
  } catch {
    return "";
  }
  return sha1(names.map((name) => {
    try {
      const stat = fs.statSync(path.join(DATA_DIR, name));
      return `${name}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      return `${name}:?`;
    }
  }).join("\n"));
}

function inputsStamp() {
  const config = listFiles(CONFIG_DIR).map((file) => `${path.relative(REPO_ROOT, file)}:${hashFile(file)}`);
  return sha1([...config, `lock:${hashFile(LOCKFILE)}`, `data:${dataStamp()}`].join("\n"));
}

function sourceModules() {
  return Object.keys(require.cache).filter((file) => file.startsWith(SRC_DIR + path.sep)).sort();
}

// Paths of the frozen objects, as key lists from the root, so a read can freeze exactly those.
function frozenPaths(root) {
  const paths = [];
  const walk = (value, trail) => {
    if (!value || typeof value !== "object") return;
    if (Object.isFrozen(value)) paths.push(trail);
    for (const key of Object.keys(value)) walk(value[key], [...trail, key]);
  };
  walk(root, []);
  return paths;
}

function refreeze(root, paths) {
  // Deepest first, so no frozen parent is in the way of reaching a child -- reading through a
  // frozen object is fine, but it keeps the order obviously safe.
  for (const trail of [...paths].sort((a, b) => b.length - a.length)) {
    let value = root;
    for (const key of trail) value = value[key];
    Object.freeze(value);
  }
  return root;
}

function entryPath(key = entryKey()) {
  return path.join(CACHE_DIR, `${key}.json`);
}

function load({ file = entryPath() } = {}) {
  let entry;
  try {
    entry = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!entry || entry.format !== FORMAT || !Array.isArray(entry.doctrines)) return null;
  if (entry.inputs !== inputsStamp()) return null;
  for (const [relative, digest] of Object.entries(entry.modules || {})) {
    if (hashFile(path.join(SERVER_DIR, relative)) !== digest) return null;
  }
  return refreeze(entry.doctrines, entry.frozen || []);
}

function save(doctrines, { file = entryPath() } = {}) {
  const modules = {};
  for (const module of sourceModules()) {
    const digest = hashFile(module);
    if (!digest) return false;
    modules[path.relative(SERVER_DIR, module).split(path.sep).join("/")] = digest;
  }
  const entry = { format: FORMAT, inputs: inputsStamp(), modules, frozen: frozenPaths(doctrines), doctrines };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(entry));
  fs.renameSync(temp, file);
  return true;
}

// Test processes read; only the warm process (EVEJS_TEST_DOCTRINE_CACHE_WRITER=1) writes.
const store = {
  load: () => load(),
  save: (doctrines) => {
    if (process.env.EVEJS_TEST_DOCTRINE_CACHE_WRITER !== "1") return;
    try {
      save(doctrines);
    } catch (error) {
      process.stderr.write(`doctrineCatalogCache: could not save: ${error.message}\n`);
    }
  },
};

// Hand the store to the catalog the moment it is loaded, before anything can call it. Every
// require goes through Module._load, so the wrapper checks one cache slot and steps aside once
// the catalog has been seen.
function install() {
  if (process.env.EVEJS_TEST_DOCTRINE_CACHE !== "1") return false;
  const original = Module._load;
  Module._load = function loadWithCatalogStore(...args) {
    const exported = original.apply(this, args);
    const catalog = require.cache[CATALOG];
    if (catalog && catalog.loaded && typeof catalog.exports.setCatalogStore === "function") {
      Module._load = original;
      catalog.exports.setCatalogStore(store);
    }
    return exported;
  };
  return true;
}

module.exports = { install, load, save, entryKey, entryPath, frozenPaths, refreeze, CACHE_DIR, CATALOG };

// `node --env-file=tests/quiet.env tests/helpers/doctrineCatalogCache.js --warm`: build the
// catalog in a clean process with the lane's gates and save it, or confirm the saved one is
// current. Exits 0 either way unless the build itself throws; a lane without reference data
// simply has nothing to warm.
if (require.main === module && process.argv.includes("--warm")) {
  if (process.env.EVEJS_TEST_DOCTRINE_CACHE !== "1") {
    process.stdout.write("doctrine catalog cache: off (EVEJS_TEST_DOCTRINE_CACHE is not 1)\n");
    process.exit(0);
  }
  process.env.EVEJS_TEST_DOCTRINE_CACHE_WRITER = "1";
  require("./testEnv")();
  const reference = require("./referenceData").linkReferenceData();
  if (!reference.available) {
    process.stdout.write(`doctrine catalog cache: not warmed (${reference.reason})\n`);
    process.exit(0);
  }
  const started = Date.now();
  const catalog = require(CATALOG);
  const fresh = load() !== null;
  if (!fresh) catalog.getPackageDoctrines();
  process.stdout.write(
    `doctrine catalog cache: ${fresh ? "current" : `rebuilt in ${Date.now() - started} ms`}\n`,
  );
}
