"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { checkSources, runCheck } = require("./export-check");

const files = (obj) => new Map(Object.entries(obj));

test("destructured name missing from the target's exports is a miss", () => {
  const r = checkSources(files({
    "server/a.js": "module.exports = { one, two };\nfunction one() {}\nfunction two() {}",
    "server/b.js": 'const { one, three } = require("./a");\none(); three();',
  }));
  assert.deepEqual(r.misses.map((m) => [m.file, m.name, m.kind]), [["server/b.js", "three", "destructure"]]);
});

test("path.join(__dirname, ...) specifiers and directory index modules resolve", () => {
  const r = checkSources(files({
    "server/lib/index.js": "exports.ok = 1;",
    "server/b.js": 'const path = require("path");\nconst { ok, gone } = require(path.join(__dirname, "./lib"));',
  }));
  assert.deepEqual(r.misses.map((m) => m.name), ["gone"]);
});

test("module.X(...) call on a required module that lacks X is a miss; present and guarded ones are not", () => {
  const r = checkSources(files({
    "server/a.js": "module.exports = { here() {} };",
    "server/b.js": 'const mod = require("./a");\nmod.here();\nmod.gone();\nif (typeof mod.probe === "function") mod.probe();',
  }));
  assert.deepEqual(r.misses.map((m) => [m.name, m.kind]), [["gone", "member-call"]]);
  assert.deepEqual(r.guarded.map((m) => m.name), ["probe"]);
});

test("a target with a spread or non-literal export is OPEN and never counted as a pass", () => {
  const r = checkSources(files({
    "server/a.js": 'module.exports = { ...require("./c") };',
    "server/c.js": "module.exports = { x: 1 };",
    "server/b.js": 'const { whatever } = require("./a");',
  }));
  assert.equal(r.misses.length, 0);
  assert.deepEqual(r.open.map((o) => o.file), ["server/a.js"]);
});

test("module.exports.x = / Object.assign(module.exports, {...}) are listed", () => {
  const r = checkSources(files({
    "server/a.js": "module.exports.a = 1;\nObject.assign(module.exports, { b: 2 });",
    "server/b.js": 'const { a, b, c } = require("./a");',
  }));
  assert.deepEqual(r.misses.map((m) => m.name), ["c"]);
});

test("the checker scans a non-trivial number of call sites (a vacuous scan never passes)", () => {
  const r = runCheck(path.resolve(__dirname, "../.."));
  assert.ok(r.checkedSites > 5000, `only ${r.checkedSites} sites checked`);
});

test("a nearer scope that redeclares the module's name (local array/Map) is not a miss; a ternary probe is guarded", () => {
  const r = checkSources(files({
    "server/a.js": "module.exports = { here() {} };",
    "server/b.js": 'const fleets = require("./a");\nfunction f() { const fleets = []; fleets.push(1); }\nfunction g(fleets) { fleets.get(1); }\nconst z = fleets.maybe ? fleets.maybe() : 0;\nfleets.real();',
  }));
  assert.deepEqual(r.misses.map((m) => m.name), ["real"]);
  assert.deepEqual(r.guarded.map((m) => m.name), ["maybe"]);
});

// Known LU-only latent misses found by the first run (28 Nov, none caused by the port; all
// three remain, all exist on the LU line before 261126.2). Reported to coord, NOT fixed here (gameplay
// visible / LU-owned). The row pins the exact set: a new miss, or one of these fixed, is red.
//
// Port 261130.2 (5 Dec, EXPORTMISS): stock 261130.2 removed sqliteStore.loadExistingAbyssalInstances /
// loadExistingIncursionPending / loadExistingCareerRows together with the gameStore readPersisted*
// wrappers that called them; the LU gameStore/index.js kept the 261126.2 wrappers
// (readPersistedAbyssalInstances, readPersistedIncursionPending, readPersistedCareerRows behind
// readPersistedKillmailsForCharacter / IndustryJobsForCharacter / PendingCareerCombatOutcomes).
// HARMLESS: no file in the repo calls any of those wrappers, and each one runs the load inside
// try/catch (an undefined function would return READ_ERROR, never throw). Dead code, pinned here.
// (isPersistenceOwnerFailure and ensureWrapTableDurable were real misses: restored, see
// server/tests/portExportMissRestore.test.js.)
const KNOWN_LU_MISSES = [
  "server/src/gameStore/index.js loadExistingAbyssalInstances <- server/src/gameStore/sqliteStore.js",
  "server/src/gameStore/index.js loadExistingIncursionPending <- server/src/gameStore/sqliteStore.js",
  "server/src/gameStore/index.js loadExistingCareerRows <- server/src/gameStore/sqliteStore.js",
  "server/src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading.js getLoadedUniverse <- server/src/_secondary/phantomBids/server.js",
  "server/tests/empireReserveJourneyWorld.test.js listOffGridMineables <- server/src/services/mining/miningOffGridCycle.js",
  "server/tests/miningDutyStopWorld.test.js listOffGridMineables <- server/src/services/mining/miningOffGridCycle.js",
];

// Whole tree row: every destructured require() name / module.X() call resolves in the target's exports.
test("whole tree: export misses are exactly the pinned known-LU set", () => {
  const r = runCheck(path.resolve(__dirname, "../.."));
  assert.deepEqual(r.parseErrors, []);
  assert.deepEqual(r.misses.map((m) => `${m.file} ${m.name} <- ${m.target}`), KNOWN_LU_MISSES);
});

// Bite: the exact bug found in smoke R6 (sovStore lost readSovereigntyTableUpdatedAt, mercenaryDenState calls it).
test("bite: removing readSovereigntyTableUpdatedAt from sovStore exports turns mercenaryDenState red", () => {
  const STORE = "server/src/services/sovereignty/sovStore.js";
  const r = runCheck(path.resolve(__dirname, "../.."), {
    override: { [STORE]: (src) => src.replace(/^\s*readSovereigntyTableUpdatedAt,\r?\n/m, "") },
  });
  const hit = r.misses.filter((m) => m.name === "readSovereigntyTableUpdatedAt");
  assert.ok(hit.length >= 1, "bite failed: removing the export did not produce a miss");
  assert.ok(hit.some((m) => m.file === "server/src/services/sovereignty/mercenaryDenState.js"));
});
