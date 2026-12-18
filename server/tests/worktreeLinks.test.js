"use strict";

// Removing a worktree that carries links deletes out of whatever the links point
// at: on 2026-08-28 `git worktree remove --force` took scoped packages out of a
// sibling tree's server/node_modules and surfaced an hour later as 22 verify
// scripts failing MODULE_NOT_FOUND, classified ENV, reading like a bad machine.
// tools/worktree.js unlinks before it deletes, and the whole safety of that rests
// on findLinks() seeing every link and walking through none of them.
//
// So the link walk is proved against a real directory tree with real links in it,
// including the two cases that would be quiet failures: a link nested below the
// root, and a link whose target is a directory the walk must not descend into.
// A junction is a privilege on some machines and not on others, so the cases that
// need one skip with a reason rather than failing on a machine that cannot make
// one -- the same shape referenceData.js uses for a missing world.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  parseArgs,
  findLinks,
  inspect,
  linkStaticData,
  staticDataDirIn,
  findStaticDataDir,
  REFDATA_DIR_ENV,
  DATA_SUBPATH,
  PLAYED_DATA_SUBPATH,
  SENTINEL_TABLE,
} = require(path.join(repoRoot, "tools/worktree.js"));

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-worktree-"));

test.after(() => {
  // Unlink before the recursive delete, for exactly the reason the tool does.
  for (const link of findLinks(SCRATCH)) {
    try {
      fs.unlinkSync(link.path);
    } catch {
      try {
        fs.rmdirSync(link.path);
      } catch {
        // Left behind; the tmpdir sweep can have it.
      }
    }
  }
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

// Returns null when this machine will not make one, which is a skip and not a
// failure -- Windows needs a junction here, POSIX a plain symlink.
function tryLink(from, to) {
  try {
    fs.symlinkSync(from, to, "junction");
    return to;
  } catch (error) {
    return { failure: `cannot link: ${error.message}` };
  }
}

function scratch(name) {
  const dir = path.join(SCRATCH, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("parseArgs separates the path from its options", () => {
  const args = parseArgs(["../feature-x", "--branch", "fix/y", "--from", "main", "--no-install"]);
  assert.deepEqual(args.positional, ["../feature-x"]);
  assert.equal(args.options.branch, "fix/y");
  assert.equal(args.options.from, "main");
  assert.equal(args.options.install, false);
  // Absent is not false: --no-link unset must leave linking on, or a typo silently
  // costs 164 test cases in the new tree.
  assert.equal(args.options.link, undefined);
});

test("parseArgs refuses an option it does not know", () => {
  assert.equal(typeof parseArgs(["../x", "--fromm", "main"]).error, "string");
});

test("findLinks finds nothing in a tree with no links", () => {
  const tree = scratch("plain");
  fs.mkdirSync(path.join(tree, "server", "src"), { recursive: true });
  fs.writeFileSync(path.join(tree, "server", "src", "index.js"), "// nothing\n");
  assert.deepEqual(findLinks(tree), []);
});

test("findLinks reports a nested link and does not walk through it", () => {
  const tree = scratch("nested");
  const donor = scratch("nested-donor");
  fs.mkdirSync(path.join(donor, "buried"), { recursive: true });
  // A link inside the donor: if the walk descended, this is what it would report.
  const bait = tryLink(path.join(donor, "buried"), path.join(donor, "bait"));
  fs.mkdirSync(path.join(tree, "server"), { recursive: true });
  const link = tryLink(donor, path.join(tree, "server", "node_modules"));
  if (link.failure || bait.failure) {
    return test.skip(link.failure || bait.failure);
  }

  const found = findLinks(tree);
  assert.equal(found.length, 1, "one link, and nothing from inside the target");
  assert.equal(found[0].path, path.join(tree, "server", "node_modules"));
});

test("inspect calls a tree with no static data unusable", () => {
  const state = inspect(scratch("bare-tree"));
  assert.equal(state.data, "missing");
  assert.equal(state.usable, false);
});

test("inspect recognises shared static data as linked and usable", () => {
  const tree = scratch("lean");
  const donor = scratch("donor");
  const donorData = path.join(donor, DATA_SUBPATH);
  fs.mkdirSync(donorData, { recursive: true });
  fs.mkdirSync(path.join(donorData, SENTINEL_TABLE), { recursive: true });

  const target = path.join(tree, DATA_SUBPATH);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const link = tryLink(donorData, target);
  if (link.failure) {
    return test.skip(link.failure);
  }

  const state = inspect(tree);
  assert.equal(state.data, "linked");
  assert.equal(state.usable, true, "the sentinel table reads through the link");
  assert.equal(state.target, fs.realpathSync(donorData));
});

// An empty server/node_modules is the other silent one: on 2026-09-01 the add ran, the data
// linked, the tool said "ready", and every test file in the new tree died at require time on
// `Cannot find module 'picocolors'` because npm had failed EINVAL behind it.
test("inspect reports missing dependencies, and both directories have to have them", () => {
  const tree = scratch("no-deps");
  fs.mkdirSync(path.join(tree, "server"), { recursive: true });
  assert.equal(inspect(tree).installed, false, "nothing installed");

  fs.mkdirSync(path.join(tree, "node_modules", "yaml"), { recursive: true });
  assert.equal(inspect(tree).installed, false, "root only is not installed");

  fs.mkdirSync(path.join(tree, "server", "node_modules", "picocolors"), { recursive: true });
  assert.equal(inspect(tree).installed, true);
});

// The two halves of the rule `link` rests on. An empty directory where the data goes is what a
// --no-link add or an interrupted generation leaves behind, and treating it as a world is how
// `C:\LU\dev` sat for a day with 232 skips; a populated one is somebody's world and is never
// replaced with a link to somebody else's.
test("linkStaticData replaces an empty data directory and keeps a populated one", () => {
  const donor = scratch("empty-dir-donor");
  const donorData = path.join(donor, DATA_SUBPATH);
  fs.mkdirSync(path.join(donorData, SENTINEL_TABLE), { recursive: true });

  const lean = scratch("empty-dir-tree");
  fs.mkdirSync(path.join(lean, DATA_SUBPATH), { recursive: true });
  const probe = tryLink(donorData, path.join(scratch("empty-dir-probe"), "probe"));
  if (probe.failure) {
    return test.skip(probe.failure);
  }

  assert.equal(linkStaticData(lean, donorData), true, "an empty directory is not a world");
  assert.equal(inspect(lean).data, "linked");
  assert.equal(inspect(lean).usable, true);

  const full = scratch("own-world-tree");
  fs.mkdirSync(path.join(full, DATA_SUBPATH, "solarSystems"), { recursive: true });
  assert.equal(linkStaticData(full, donorData), false, "a populated directory is left alone");
  assert.equal(inspect(full).data, "own", "and it is still a real directory afterwards");
});

// On 2026-09-08 every one of thirteen trees reported "no reference data", and
// `link` refused them all for want of a donor. The tables were on the disk the
// whole time, in `_local/gameStore-played/data` -- the played world's own copy --
// and the donor scan looked at one subpath per tree and did not see them.
test("staticDataDirIn falls back to the played world's tables", () => {
  const none = scratch("donor-none");
  assert.equal(staticDataDirIn(none), null);

  const played = scratch("donor-played");
  fs.mkdirSync(path.join(played, PLAYED_DATA_SUBPATH, SENTINEL_TABLE), { recursive: true });
  assert.equal(staticDataDirIn(played), fs.realpathSync(path.join(played, PLAYED_DATA_SUBPATH)));

  // The tree's own generated data still wins when it has some: the played
  // snapshot is dated and the live directory is the one an operator regenerates.
  const both = scratch("donor-both");
  fs.mkdirSync(path.join(both, PLAYED_DATA_SUBPATH, SENTINEL_TABLE), { recursive: true });
  fs.mkdirSync(path.join(both, DATA_SUBPATH, SENTINEL_TABLE), { recursive: true });
  assert.equal(staticDataDirIn(both), fs.realpathSync(path.join(both, DATA_SUBPATH)));
});

// The state `C:\LU\dev` sat in: a link, so `check` called it "linked" and
// `linkStaticData` called it done, pointed at a directory holding nothing. A
// link that reads no tables is worth less than no link at all, because it is the
// one thing the donor scan follows and then gives up on.
test("linkStaticData repairs a link whose target has no tables", () => {
  const donor = scratch("repair-donor");
  const donorData = path.join(donor, DATA_SUBPATH);
  fs.mkdirSync(path.join(donorData, SENTINEL_TABLE), { recursive: true });

  const stale = scratch("repair-stale-target");
  const tree = scratch("repair-tree");
  const target = path.join(tree, DATA_SUBPATH);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const link = tryLink(stale, target);
  if (link.failure) {
    return test.skip(link.failure);
  }
  assert.equal(inspect(tree).usable, false, "a link to an empty directory reads no tables");

  assert.equal(linkStaticData(tree, donorData), true);
  const state = inspect(tree);
  assert.equal(state.data, "linked");
  assert.equal(state.usable, true, "and now it reads the donor's");
  assert.equal(state.target, fs.realpathSync(donorData));

  // A link that already works is left exactly as it is -- repairing is for the
  // broken case, and relinking a good one would churn a link a test run holds.
  assert.equal(linkStaticData(tree, donorData), true);
  assert.equal(inspect(tree).target, fs.realpathSync(donorData));
});

test("inspect calls a tree with its own generated data own, not linked", () => {
  const tree = scratch("full");
  fs.mkdirSync(path.join(tree, DATA_SUBPATH, SENTINEL_TABLE), { recursive: true });
  const state = inspect(tree);
  assert.equal(state.data, "own");
  assert.equal(state.usable, true);
});

// Order 33: a machine can keep its reference data off the played disk. EVEJS_REFDATA_DIR names that
// directory and wins over the worktree scan, which used to hand every tree a link into the played checkout.
test("findStaticDataDir: EVEJS_REFDATA_DIR wins over the tree scan; a directory without the sentinel table is ignored", () => {
  const forced = scratch("refdata-forced");
  fs.mkdirSync(path.join(forced, SENTINEL_TABLE), { recursive: true });
  assert.equal(findStaticDataDir(scratch("refdata-pref"), { [REFDATA_DIR_ENV]: forced }), fs.realpathSync(forced));
  // The fallback scan reaches the real played checkout on this machine; the order-33 guard would refuse it
  // (that is the row below), so this row points the guard at a prefix nothing is under.
  const empty = scratch("refdata-empty");
  const before = process.env.EVEJS_GAME_SSD_PREFIX;
  process.env.EVEJS_GAME_SSD_PREFIX = scratch("refdata-nothing-is-under-this-prefix");
  try {
    assert.notEqual(findStaticDataDir(scratch("refdata-pref2"), { [REFDATA_DIR_ENV]: empty }), fs.realpathSync(empty));
  } finally {
    if (before === undefined) delete process.env.EVEJS_GAME_SSD_PREFIX; else process.env.EVEJS_GAME_SSD_PREFIX = before;
  }
});

// Order 33, the other side: when the scan lands on reference data under the game-SSD prefix, the tool stops
// (exit 1, no silent fallback). The prefix is a scratch folder here; the data sits under it.
test("findStaticDataDir: a scan that finds reference data under the game-SSD prefix is refused", () => {
  const { spawnSync } = require("node:child_process");
  const played = scratch("refdata-played-prefix");
  const tree = path.join(played, "tree");
  fs.mkdirSync(path.join(tree, DATA_SUBPATH, SENTINEL_TABLE), { recursive: true });
  const code = `const w = require(${JSON.stringify(path.join(__dirname, "..", "..", "tools", "worktree.js"))}); ` +
    `console.log("CHOSEN " + w.findStaticDataDir(${JSON.stringify(tree)}, {}));`;
  const env = { ...process.env, EVEJS_GAME_SSD_PREFIX: played };
  delete env[REFDATA_DIR_ENV];
  const run = spawnSync(process.execPath, ["-e", code], { env, encoding: "utf8" });
  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /refdata on the game SSD is not allowed for test trees/);
  assert.doesNotMatch(run.stdout, /CHOSEN/);
});
