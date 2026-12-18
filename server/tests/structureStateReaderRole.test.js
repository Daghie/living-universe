"use strict";

// listStructures is a read, but ensureStructureTypes underneath it used to open
// with an unconditional ensureTable, and ensureTable is a mutation. A process
// that opened the store as `reader` -- which is what every unlabelled script and
// reporting tool gets -- therefore died asking for the structure list
// (2026-09-04-a-structure-read-path-mutates-the-store-and-kills-any-reader-role-process).
//
// The role is fixed when gameStore is required, so the case has to run in a
// child process. Two of them: a writer creates the SQLite file a read-only
// connection needs to exist, then a reader opens that same attested scratch
// store and reads the structure list. The reader also proves it really is
// read-only by asking for the mutation directly, so a passing list read is a
// tolerant read path and not a role that quietly grew write access.

// Must precede every product import.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const WRAPPER = path.join(repoRoot, "tools/with-scratch-store.js");
const SCRATCH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-reader-role-probe-"));
let keptStoreRoot = null;

test.after(() => {
  fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
  if (keptStoreRoot) fs.rmSync(keptStoreRoot, { recursive: true, force: true });
});

function writeProbe(name, body) {
  const file = path.join(SCRATCH_DIR, name);
  fs.writeFileSync(file, body);
  return file;
}

// A child must look like a plain `node script.js`: strip our own attested store
// and the node:test markers so it opens what it is told to and nothing else.
function plainEnv(extra = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => (
      !key.startsWith("EVEJS_") && !key.startsWith("NODE_TEST_")
    )),
  );
  return { ...base, ...extra };
}

function run(args, env) {
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
    env,
  });
  return { stdout: result.stdout || "", stderr: result.stderr || "", status: result.status };
}

function lastJsonLine(text) {
  const line = text.split("\n").map((entry) => entry.trim()).reverse().find((entry) => entry.startsWith("{"));
  return line ? JSON.parse(line) : null;
}

const SEED_PROBE = [
  '"use strict";',
  "const path = require('node:path');",
  `const gameStore = require(${JSON.stringify(path.join(repoRoot, "server/src/gameStore/index.js"))});`,
  // Touching one SQLite table creates the database file. structureTypes is left
  // absent on purpose: that is the branch the read path used to mutate on.
  "gameStore.ensureTable('structures');",
  "gameStore.flushTableSync('structures');",
  "process.stdout.write(JSON.stringify({ seeded: true, role: gameStore._processRole }) + '\\n');",
].join("\n");

const READER_PROBE = [
  '"use strict";',
  "const path = require('node:path');",
  `const gameStore = require(${JSON.stringify(path.join(repoRoot, "server/src/gameStore/index.js"))});`,
  "let mutationRefused = null;",
  "try { gameStore.ensureTable('structureTypes'); } catch (error) { mutationRefused = error.code || error.message; }",
  "let listed = null; let failure = null;",
  "try {",
  `  const structureState = require(${JSON.stringify(path.join(repoRoot, "server/src/services/structure/structureState.js"))});`,
  "  const list = structureState.listStructures();",
  // 32226 is on REQUIRED_NON_CATEGORY_STRUCTURE_TYPE_IDS, so it exists even
  // with no item types linked into the scratch store.
  "  listed = { count: Array.isArray(list) ? list.length : null, hasRequiredType: Boolean(structureState.getStructureTypeByID(32226)) };",
  "} catch (error) { failure = { code: error.code || null, message: error.message }; }",
  "process.stdout.write(JSON.stringify({ role: gameStore._processRole, mutationRefused, listed, failure }) + '\\n');",
].join("\n");

test("a reader-role process can list structures without the read path mutating the store", () => {
  const seed = run(
    [WRAPPER, "--keep", writeProbe("seed.js", SEED_PROBE)],
    plainEnv(),
  );
  const storeLine = seed.stdout.split("\n").find((line) => line.startsWith("[scratch-store] ") && !line.includes("contents:") && !line.includes("running "));
  assert.ok(storeLine, `the wrapper printed no store root. stdout:\n${seed.stdout}\nstderr:\n${seed.stderr}`);
  keptStoreRoot = storeLine.replace("[scratch-store] ", "").trim();
  const seeded = lastJsonLine(seed.stdout);
  assert.ok(seeded && seeded.seeded, `seed probe did not run. stdout:\n${seed.stdout}\nstderr:\n${seed.stderr}`);

  const reader = run(
    [writeProbe("reader.js", READER_PROBE)],
    plainEnv({
      EVEJS_TEST_STORE_ISOLATED: "1",
      EVEJS_TEST_STORE_ROOT: keptStoreRoot,
      EVEJS_GAMESTORE_DATA_DIR: path.join(keptStoreRoot, "data"),
      EVEJS_GAMESTORE_OWNER_ROLE: "reader",
      EVEJS_SPACE_RUNTIME_AUTOSTART: "0",
      EVEJS_SKIP_NPC_STARTUP: "1",
      EVEJS_LIVING_UNIVERSE_ENABLED: "false",
      EVEJS_LIVING_ECONOMY_ENABLED: "false",
    }),
  );
  const report = lastJsonLine(reader.stdout);
  assert.ok(report, `reader probe printed no report. stdout:\n${reader.stdout}\nstderr:\n${reader.stderr}`);

  assert.equal(report.role, "reader");
  // The control: this process genuinely cannot create the table.
  assert.equal(report.mutationRefused, "GAMESTORE_PROCESS_OWNERSHIP_VIOLATION");
  // The fix: the read path survives that and still answers.
  assert.equal(report.failure, null, `listStructures threw under reader: ${JSON.stringify(report.failure)}`);
  assert.equal(report.listed.count, 0);
  // The derived structure types are still there, in memory, for the reader.
  assert.equal(report.listed.hasRequiredType, true);
});
