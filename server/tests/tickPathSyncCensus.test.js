"use strict";
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const { census, scanSource } = require("./helpers/syncFenceCensus");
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
  assert.equal(allowlist.length, 514, "census count pinned. Port 261130.2 tree: 503 classified sites (see the port census history; stock 261130.2 removed its own career fences tree-wide). #715 Advanced Ops adds 12 classified save sites (ammoUse, wiring hull-checkpoint, miningCargoCommits x4, nativeNpcDeathWrecks commitAuthored/publishManifest x2, nativeNpcService checkpoint, targetDamageApplication x2) and re-keys 3 old rows (publish -> publishManifest x2, persistRequiredDungeonActor flushTablesSync -> flushRequiredDungeonActorCheckpoint x1: 503 + 12 - 3 = 512; persistRequiredDungeonActor flushTableSync stays, it is the promote flush); go1q 76 scoped stock fence flushTableSync +1 (512 -> 513); go1q 77b splits the cargo commit fence into a tagged player + a tagged non-player site, +1 (513 -> 514)");
});
test("R5 mutant: adding an untagged tick fence is detected", () => {
  const known = new Set(allowlist.map(row => row.site));
  const rows = scanSource("server/src/space/npc/ambientTraffic/newTick.js", "function tick(repo) { repo.flushTableSync('newTable'); }");
  assert.equal(rows.length, 1);
  assert.equal(known.has(rows[0].site), false);
});
