"use strict";

// The portrait download tool left LU (owner, 22 Dec 2026): it is a separate standalone folder.
// LU keeps the face list and each pilot's locked face; only the two scripts are gone.
// Each test names the mutant it kills.

require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const F = require("./helpers/luUpdateP5Fakes");

const repoRoot = path.join(__dirname, "..", "..");
const SCRIPTS = [
  "server/scripts/syncLivingUniversePortraits.js",
  "server/scripts/verifyLivingUniversePortraits.js",
];

test("nothing in the LU tree names the removed portrait scripts (kills: a leftover file, list entry or doc line)", () => {
  // Kept on purpose: release history, dated port records and the frozen v0.2.3 installer.
  const run = spawnSync("git", [
    "grep", "-l", "-I", "-E", "(sync|verify)LivingUniversePortraits", "--",
    ".", ":!CHANGELOG.md", ":!PORT-NOTES.md", ":!packaging/legacy/",
    ":!tools/xeve-port/seam-baseline.json", ":!server/tests/luPortraitToolOut.test.js",
  ], { cwd: repoRoot, encoding: "utf8" });
  assert.ok(run.status === 0 || run.status === 1, `git grep ran: ${run.stderr}`);
  assert.deepEqual(run.stdout.split("\n").filter(Boolean), []);
  for (const rel of [...SCRIPTS, ...SCRIPTS.map((rel) => `packaging/patches/files/${rel}`)]) {
    assert.equal(fs.existsSync(path.join(repoRoot, rel)), false, `${rel} is gone`);
  }
});

test("the face list and the faces chosen for a fixed set of pilots are byte-equal to 1.0.1 (kills: any change to the pool or the choice)", () => {
  const directory = require("../src/space/npc/ambientTraffic/livingUniversePilotDirectory");
  const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
  const pool = fs.readFileSync(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingPortraitAgentPool.json"), "utf8");
  assert.equal(sha(pool.replace(/\r\n/g, "\n")), "c9c49c99b05edd87eac81f8c53e5fd80c7f054bea724a5e5e53d8bf3d6efdb8e");
  directory.clear();
  const actors = [1, 2, 4, 8].flatMap((raceID, group) => Array.from({ length: 1000 }, (_, index) => ({
    actorID: `traffic-actor-${group * 1000 + index + 1}`, role: "traffic", currentSystemID: 30_000_142,
    raceID, factionID: 500001,
  })));
  directory.prepareActorIdentities(actors);
  const faces = actors.map((one) => `${one.actorID}:${one.pilot.portraitSourceCharacterID}:${one.pilot.portraitLocked}`);
  assert.equal(sha(faces.join("\n")), "62e7eeaf4181ed9b2e9a807b5400921582e5d2ab7912d250549254be24005563");
  directory.clear();
});

test("the server still lists and serves the faces without the scripts (kills: a start path that requires one)", () => {
  const program = `
    const Module = require("module");
    const load = Module._load;
    Module._load = function (request, ...rest) {
      if (/(sync|verify)LivingUniversePortraits/.test(request)) throw new Error("REQUIRED_" + request);
      return load.call(this, request, ...rest);
    };
    require(${JSON.stringify(path.join(__dirname, "helpers/testEnv"))})();
    const image = require(${JSON.stringify(path.join(repoRoot, "server/src/_secondary/image/server"))});
    const directory = require(${JSON.stringify(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniversePilotDirectory"))});
    directory.syncActors([{ actorID: "traffic-actor-1", role: "traffic", currentSystemID: 30000142, raceID: 1, factionID: 500001 }]);
    const owner = { getSnapshot: () => ({ ready: true }), setPortraitSources: async (map) => { owner.map = map; } };
    image.__testing.syncPortraitSources(owner).then(() => {
      const { resolveRuntimeImagesDir } = require(${JSON.stringify(path.join(repoRoot, "server/src/gameStore/storeRoot"))});
      const listed = require("path").join(resolveRuntimeImagesDir(), "Character", "assigned-portraits.json");
      const faces = JSON.parse(require("fs").readFileSync(listed, "utf8")).agentIDs.length;
      process.stdout.write("SENT " + Object.keys(owner.map).length + " LISTED " + faces);
      process.exit(0);
    });`;
  const run = spawnSync(process.execPath, ["-e", program], { env: process.env, encoding: "utf8", timeout: 120_000 });
  assert.match(run.stdout, /SENT 1 LISTED 1$/, run.stderr);
});

test("an update from 1.0.1 removes the two scripts and keeps the downloaded pictures (kills: a release that still ships them, an update that touches _local)", async (t) => {
  const update = require("../../tools/lu-update/update.js");
  const old = Object.fromEntries(SCRIPTS.map((rel) => [rel, "// LU 1.0.1\n"]));
  const root = F.makeInstall(t, { release: { extraFiles: {
    "server/src/dropped.js": "old\n", "server/src/unchanged.js": "same\n", ...old,
  } } });
  // The new release ships exactly what this repository holds at those paths.
  const shipped = Object.fromEntries(SCRIPTS.filter((rel) => fs.existsSync(path.join(repoRoot, rel)))
    .map((rel) => [rel, fs.readFileSync(path.join(repoRoot, rel), "utf8")]));
  const pkg = F.makePackage(t, { extraFiles: shipped });
  const kept = {
    "_local/gameStore/images/Character/3008416_512.jpg": "picture of a face\n",
    "_local/gameStore/images/Character/assigned-portraits.json": "{\"version\":1,\"agentIDs\":[3008416]}\n",
  };
  for (const [rel, content] of Object.entries(kept)) F.writeFile(root, rel, content);
  for (const rel of SCRIPTS) assert.ok(fs.existsSync(F.abs(root, rel)), `${rel} installed before`);

  const result = await update.updateInstall(root, pkg, { yes: true, deps: F.fakeDeps(), now: F.nextNow() });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  for (const rel of SCRIPTS) assert.equal(fs.existsSync(F.abs(root, rel)), false, `${rel} removed by the update`);
  for (const [rel, content] of Object.entries(kept)) assert.equal(F.readText(root, rel), content, `${rel} untouched`);
});
