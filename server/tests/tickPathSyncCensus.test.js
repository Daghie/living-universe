"use strict";
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path"), fs = require("node:fs");
const { census, scanSource, fenceHelpers } = require("./helpers/syncFenceCensus");
const allowlist = require("./fixtures/tickPathSyncFenceAllowlist.json");
const tags = new Set(["boot", "boot-reconcile", "stop", "migration", "admin", "tick-opted-in", "tick-sync-5s-430c", "tick-sync-5s-430d", "tick-capable-stock", "stock-event"]);
test("R5: every sync fence, LU delegate and checkpoint port has a classified S0 site", () => {
  const expected = new Map(allowlist.map(row => [row.site, row]));
  for (const row of census(path.resolve(__dirname, "../.."))) {
    const allowed = expected.get(row.site);
    assert.ok(allowed, `untagged sync fence: ${row.file}:${row.line} ${row.owner}`);
    assert.ok(tags.has(allowed.tag), `invalid classification: ${row.site}`);
    expected.delete(row.site);
  }
  assert.deepEqual([...expected.keys()], [], "remove obsolete sites from the census too");
  assert.equal(allowlist.length, 517, "census count pinned. Port 261130.2 tree: 503 classified sites (see the port census history; stock 261130.2 removed its own career fences tree-wide). #715 Advanced Ops adds 12 classified save sites (ammoUse, wiring hull-checkpoint, miningCargoCommits x4, nativeNpcDeathWrecks commitAuthored/publishManifest x2, nativeNpcService checkpoint, targetDamageApplication x2) and re-keys 3 old rows (publish -> publishManifest x2, persistRequiredDungeonActor flushTablesSync -> flushRequiredDungeonActorCheckpoint x1: 503 + 12 - 3 = 512; persistRequiredDungeonActor flushTableSync stays, it is the promote flush); go1q 76 scoped stock fence flushTableSync +1 (512 -> 513); go1q 77b splits the cargo commit fence into a tagged player + a tagged non-player site, +1 (513 -> 514); port 261223.2: the store's own sites moved to luSaveEngine.js, the 4 stock functions they came from stay (514 -> 518); port 261223.2 merge: stock's files are stock's again and LU's fences moved into _secondary add-ons, 42 old sites gone and 8 shared ones in (518 - 42 + 8 = 484); every call of such a shared helper is a site of its own, 35 callers (484 -> 519); the two offline importers wait with stock's flushDurable again (519 -> 517); the site hazard death's two callers (517 -> 519); abandoning loot no longer saves at once, as in stock (519 -> 517)");
});
test("R5 mutant: adding an untagged tick fence is detected", () => {
  const known = new Set(allowlist.map(row => row.site));
  const rows = scanSource("server/src/space/npc/ambientTraffic/newTick.js", "function tick(repo) { repo.flushTableSync('newTable'); }");
  assert.equal(rows.length, 1);
  assert.equal(known.has(rows[0].site), false);
});
test("R5 mutant: a new caller of a save helper is detected, however it names the helper", () => {
  const callers = [
    'function tick() { require("../../_secondary/tableSaveFence").saved("newTable", { success: true }); }',
    'const fence = require(path.join(__dirname, "../../_secondary/dungeonSaveFence")); function tick() { fence.commit("newTable"); }',
    'const { saved: onDisk } = require("../../_secondary/tableSaveFence"); function tick() { onDisk("newTable", result); }',
  ];
  const known = new Set(allowlist.map(row => row.site));
  for (const source of callers) {
    const rows = scanSource("server/src/space/npc/newTick.js", source);
    assert.equal(rows.length, 1, source);
    assert.equal(known.has(rows[0].site), false);
  }
  assert.deepEqual(scanSource("server/src/space/npc/newTick.js", 'require("../../_secondary/dungeonSaveFence").readSaved("newTable", "/");'), [], "a plain read is no wait");
});
test("R5 mutant: a save helper that is passed on, kept or re-exported is a site too", () => {
  const helper = '"../../_secondary/tableSaveFence"', bound = `const f = require(${helper}); `;
  const forms = [
    `const saved = require(${helper}).saved; function tick() { saved("t", r); }`,
    `let f; f = require(${helper}); function tick() { f.saved("t", r); }`,
    `const f = () => require(${helper}); function tick() { f().saved("t", r); }`,
    `${bound}const s = f.saved; function tick() { s("t", r); }`,
    `${bound}function tick() { go(f.saved); }`,
    `${bound}module.exports = { save: f.saved };`,
    `const { saved } = require(${helper}); module.exports = { saved };`,
    `${bound}function tick() { f.saved.call(null, "t", r); }`,
    `const { saved = other } = require(${helper}); function tick() { saved("t", r); }`,
    `const { ...all } = require(${helper}); function tick() { all.saved("t", r); }`,
    `const where = ${helper}; const f = require(where); function tick() { f.saved("t", r); }`,
    `module.exports = { ...require(${helper}) };`,
  ];
  for (const source of forms) {
    assert.deepEqual(scanSource("server/src/space/npc/newTick.js", source).map(row => row.call), ["tableSaveFence.passed"], source);
  }
  const template = "const f = require(`${root}/_secondary/tableSaveFence`); function tick() { f.saved('t', r); }";
  assert.deepEqual(scanSource("server/src/space/npc/newTick.js", template).map(row => row.call), ["tableSaveFence.saved"], "a template path is followed");
  const constant = 'const m = require("./missionSaveFences"); go(m.MISSION_TABLE, m.acceptRetryConversation);';
  assert.deepEqual(scanSource("server/src/_secondary/luMissions/x.js", constant), [], "a constant or a function that never waits may go anywhere");
});
test("R5: every function of a save helper is named in the census as waiting or not", () => {
  const files = { missionSaveFences: "luMissions/missionSaveFences", siteHazardDurability: "siteHazard/siteHazardDurability" };
  for (const [helper, functions] of Object.entries(fenceHelpers)) {
    // Read as text: this file is source only, and some helpers open the store when they are loaded.
    const source = fs.readFileSync(path.join(__dirname, "../src/_secondary", `${files[helper] || helper}.js`), "utf8");
    const exported = /^module\.exports = \{([\w\s,]+)\};/m.exec(source)?.[1].split(",").map(name => name.trim()).filter(Boolean);
    assert.ok(exported, `${helper}: one plain export list`);
    const named = exported.filter(name => !/^[A-Z][A-Z0-9_]*$/.test(name)).sort(); // constants wait for nothing
    assert.deepEqual(named, Object.keys(functions).sort(), helper);
  }
});
