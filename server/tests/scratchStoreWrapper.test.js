"use strict";

// Nothing used to stop a plain `node script.js` writing the played world.
//
// gameStore's isolation guard only fires inside a node:test process, so a
// one-off script got no guard and no warning -- and docs/RUNNING.md's recipe for
// running one by hand tells you to declare EVEJS_GAMESTORE_OWNER_ROLE=world,
// which is full write access. On 2026-08-28 a smoke script written that way
// rewrote dev's living universe and the ledger removed 5,000 actors and 2,790
// flights (2026-08-28-a-plain-node-script-writes-the-real-world).
//
// Two things closed that, and this covers both:
//
//   tools/with-scratch-store.js   the sanctioned isolation made reachable from a
//                                 command, so "run this against a throwaway
//                                 world" is something you type.
//   announceStoreAtOpen           one line at open naming the store and whether
//                                 it is the real one, so a script that opened
//                                 the played world says so before it writes.
//
// The wrapper cases run it as a child process, which is the only way to observe
// what a *plain node process* gets -- this test file is itself inside a
// node:test process, where the guard behaves differently. They deliberately
// never let a child write a game table: if the wrapper were broken, a test that
// proved it by writing would be a test that destroyed the world to report it.
// Asserting where the store points is the same guarantee at no risk.

// Must precede every product import.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));

const WRAPPER = path.join(repoRoot, "tools/with-scratch-store.js");
const REAL_STORE_ROOT = path.join(repoRoot, "_local/gameStore");
const SCRATCH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-wrapper-probe-"));

test.after(() => {
  fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

// A probe that reports the isolation it was handed and touches nothing.
function writeProbe(name, body) {
  const file = path.join(SCRATCH_DIR, name);
  fs.writeFileSync(file, body);
  return file;
}

// The warning goes to stderr, which execFileSync does not return. Same child,
// same stripped environment, both streams captured.
function runWrapperCapturing(args) {
  const result = require("node:child_process").spawnSync(process.execPath, [WRAPPER, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    env: wrapperEnv(),
  });
  return { stdout: result.stdout || "", stderr: result.stderr || "", status: result.status };
}

function wrapperEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => (
      !key.startsWith("EVEJS_") && !key.startsWith("NODE_TEST_")
    )),
  );
}

function runWrapper(args) {
  return execFileSync(process.execPath, [WRAPPER, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    // The child must look like a plain `node script.js`, which means stripping
    // two families of variable rather than one:
    //
    //   EVEJS_*      our own attested store. Inherited, the child would reuse it
    //                and prove nothing about a fresh run.
    //   NODE_TEST_*  what isCurrentNodeTestRunnerProcess() reads. Inherited, the
    //                child would be *inside* the one case gameStore already
    //                guards -- which is the exact case this file is not about.
    env: wrapperEnv(),
  });
}

const REPORT_PROBE = [
  '"use strict";',
  "const path = require('node:path');",
  "process.stdout.write(JSON.stringify({",
  "  isolated: process.env.EVEJS_TEST_STORE_ISOLATED || null,",
  "  storeRoot: process.env.EVEJS_TEST_STORE_ROOT || null,",
  "  dataDir: process.env.EVEJS_GAMESTORE_DATA_DIR || null,",
  "  argv: process.argv.slice(1),",
  "}) + '\\n');",
].join("\n");

function probeResult(args) {
  const probe = writeProbe("report.js", REPORT_PROBE);
  const out = runWrapper([...args, probe]);
  // The wrapper writes its own banner before the script and, under --keep, one
  // more line after it. Pick out the probe's line rather than assuming a
  // position.
  const json = out.split("\n").map((line) => line.trim()).find((line) => line.startsWith("{"));
  assert.ok(json, `probe printed no JSON. Output was:\n${out}`);
  return { ...JSON.parse(json), stdout: out, probe };
}

test("the wrapper points the game store at a throwaway directory", () => {
  const result = probeResult([]);

  assert.equal(result.isolated, "1", "the attestation flag the guard reads is unset");
  assert.ok(result.storeRoot, "no store root was provisioned");
  assert.ok(result.dataDir, "no data dir was provisioned");

  // The data dir is the `<root>/data` child, not the root. Getting this wrong
  // does not throw -- it produces an empty world (see storeRoot.js).
  assert.equal(path.resolve(result.dataDir), path.join(path.resolve(result.storeRoot), "data"));
});

test("the throwaway store is nowhere near the played world", () => {
  const { storeRoot, dataDir } = probeResult([]);

  for (const provisioned of [storeRoot, dataDir]) {
    const relative = path.relative(path.resolve(REAL_STORE_ROOT), path.resolve(provisioned));
    assert.ok(
      relative.startsWith("..") || path.isAbsolute(relative),
      `the wrapper provisioned ${provisioned}, which is inside the real store`,
    );
    assert.ok(
      !path.resolve(provisioned).startsWith(path.resolve(repoRoot) + path.sep),
      `the wrapper provisioned ${provisioned}, which is inside the repository`,
    );
  }
});

test("the attestation gameStore's guard checks is on disk and well-formed", () => {
  const { storeRoot, dataDir } = probeResult(["--keep"]);

  // --keep, so the store survives the child and can be read back. The guard
  // checks every one of these fields; a wrapper that wrote its own attestation
  // instead of reusing the sanctioned author would fail on createdBy.
  const attestationPath = path.join(storeRoot, ".evejs-test-store-attestation.json");
  assert.ok(fs.existsSync(attestationPath), `no attestation at ${attestationPath}`);

  const attestation = JSON.parse(fs.readFileSync(attestationPath, "utf8"));
  assert.equal(attestation.schemaVersion, 1);
  assert.equal(attestation.kind, "evejs-test-store");
  assert.equal(attestation.createdBy, "server/tests/helpers/isolatedGameStore.js");
  assert.equal(path.resolve(attestation.storeRoot), path.resolve(storeRoot));
  assert.equal(path.resolve(attestation.dataDir), path.resolve(dataDir));

  fs.rmSync(storeRoot, { recursive: true, force: true });
});

test("without --keep the throwaway store is gone when the script exits", () => {
  const { storeRoot } = probeResult([]);
  assert.equal(
    fs.existsSync(storeRoot),
    false,
    `${storeRoot} outlived the process that made it`,
  );
});

test("the wrapper hands the script its own argv", () => {
  const { argv, probe } = probeResult([]);
  // argv[1] is what a script's `require.main === module` check reads, so the
  // wrapper rewrites it rather than leaving its own path there.
  assert.equal(path.resolve(argv[0]), path.resolve(probe));
});

test("a script that names a missing file fails instead of running", () => {
  assert.throws(
    () => runWrapper([path.join(SCRATCH_DIR, "does-not-exist.js")]),
    /no such script/,
  );
});

test("--reference either links the real reference tables or says why not", () => {
  const probe = writeProbe(
    "reference.js",
    [
      '"use strict";',
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const dir = process.env.EVEJS_GAMESTORE_DATA_DIR;",
      "process.stdout.write(JSON.stringify({",
      "  itemTypes: fs.existsSync(path.join(dir, 'itemTypes')),",
      "}) + '\\n');",
    ].join("\n"),
  );

  let out;
  try {
    out = runWrapper(["--reference", probe]);
  } catch (error) {
    // A bare checkout has no generated world. The wrapper must say so and stop,
    // not hand the script a store it will read as an empty universe.
    const combined = String(error.stdout || "") + String(error.stderr || "");
    assert.match(combined, /scratch store has no linked data/);
    return;
  }

  const json = JSON.parse(out.trim().split("\n").pop());
  assert.equal(json.itemTypes, true, "--reference did not link itemTypes");
});

// A flag after the script name is handed to the script, which ignores it, and
// the run gets an empty store -- indistinguishable from a machine with no
// generated reference data. It cost two runs on 2026-08-29
// (2026-08-29-scratch-store-flags-after-the-script-name-are-silently-ignored).
test("a wrapper flag after the script name is named rather than swallowed", () => {
  const probe = writeProbe("noop.js", '"use strict";\n');
  const { stderr, stdout } = runWrapperCapturing([probe, "--reference"]);

  assert.match(stderr, /WARNING: --reference came after the script name/);
  // The corrected command, so the fix is copyable rather than inferred.
  assert.match(stderr, /with-scratch-store\.js --reference /);
  // Still ran: this is a warning, not a refusal, and the flag still reaches the
  // script for anyone who genuinely wanted it there.
  assert.match(stdout, /\[scratch-store\] running /);
});

test("a flag after an explicit -- is the caller meaning it, and stays silent", () => {
  const probe = writeProbe("noop.js", '"use strict";\n');
  const { stderr } = runWrapperCapturing([probe, "--", "--reference"]);

  assert.doesNotMatch(stderr, /WARNING/);
});

test("a flag before the script name warns about nothing", () => {
  const probe = writeProbe("noop.js", '"use strict";\n');
  const { stderr } = runWrapperCapturing(["--keep", probe]);

  assert.doesNotMatch(stderr, /WARNING/);
});

test("the empty store announces itself as the reason lookups will return null", () => {
  const probe = writeProbe("noop.js", '"use strict";\n');
  const { stdout } = runWrapperCapturing([probe]);

  // "contents: empty" on its own reads as a fact. The line has to carry the
  // consequence, because it is the only warning of it anyone gets.
  assert.match(stdout, /contents: EMPTY/);
  assert.match(stdout, /every type lookup\s+returns null|returns null/);
  assert.match(stdout, /--reference/);
});

test("this test process reads as a throwaway store, not the played world", () => {
  // The provenance answer is what decides whether the line announced at open is
  // a log or a warning. Every test file in this directory runs against an
  // attested scratch store, so `real` must be false here -- and if this case
  // ever goes red, the whole test lane is pointed at the world being played.
  const provenance = gameStore._storeProvenance();
  assert.equal(provenance.real, false, `test lane opened ${provenance.kind}`);
  assert.equal(provenance.kind, "attested throwaway store");
});
