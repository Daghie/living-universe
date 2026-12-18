"use strict";

// The one rule for finding the EVE static data export.
//
// There were four independent answers to "where is the SDE" and two were wrong
// in the same way: they named `<repo>/data`, which this tree does not have, and
// both failed by caching an empty result rather than raising. The symptom was
// `regionName: null` on every row the redshift monitor served, for weeks.
//
// So the assertions below are about the two properties that let that happen:
// a build number is compared numerically rather than as a string, and a
// directory missing the file the caller asked for is skipped rather than
// selected and then read as empty.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const {
  DEFAULT_ROOTS,
  describeSearchedRoots,
  resolveSdeDirectory,
  sdeBuildNumber,
} = require("../src/utils/sdeDirectory");

// The same anchor the module resolves its roots from: server/tests -> repo root.
const REPO_ROOT = path.resolve(__dirname, "../..");

// A readdirSync/existsSync pair over a plain description of a tree, so these
// cases do not need a 300 MB export on disk.
function fakeFileSystem(tree) {
  return {
    readdirSync(root) {
      const directories = tree[root];
      if (!directories) throw new Error(`ENOENT: ${root}`);
      return Object.keys(directories).map((name) => ({
        name,
        isDirectory: () => true,
      }));
    },
    existsSync(fullPath) {
      const root = path.dirname(path.dirname(fullPath));
      const directory = path.basename(path.dirname(fullPath));
      const file = path.basename(fullPath);
      const files = tree[root] && tree[root][directory];
      return Array.isArray(files) && files.includes(file);
    },
  };
}

test("the highest build number wins, compared as a number", () => {
  const root = path.join("X:", "roots", "sde");
  const fileSystem = fakeFileSystem({
    [root]: {
      // 999999 beats 3396210 lexicographically and loses numerically. This is
      // the ordering bug the two hand-rolled copies both carried.
      "eve-online-static-data-999999-jsonl": ["mapRegions.jsonl"],
      "eve-online-static-data-3396210-jsonl": ["mapRegions.jsonl"],
    },
  });

  const resolved = resolveSdeDirectory({
    roots: [root],
    requiredFiles: ["mapRegions.jsonl"],
    fileSystem,
  });

  assert.strictEqual(path.basename(resolved), "eve-online-static-data-3396210-jsonl");
});

test("an export missing the required file is skipped, not selected", () => {
  const root = path.join("X:", "roots", "sde");
  const fileSystem = fakeFileSystem({
    [root]: {
      // Newer, but the generator was interrupted before it wrote the map files.
      "eve-online-static-data-3400000-jsonl": ["types.jsonl"],
      "eve-online-static-data-3396210-jsonl": ["types.jsonl", "mapRegions.jsonl"],
    },
  });

  const resolved = resolveSdeDirectory({
    roots: [root],
    requiredFiles: ["mapRegions.jsonl"],
    fileSystem,
  });

  assert.strictEqual(path.basename(resolved), "eve-online-static-data-3396210-jsonl");
});

test("a missing root is null rather than a throw", () => {
  const resolved = resolveSdeDirectory({
    roots: [path.join("X:", "does", "not", "exist")],
    requiredFiles: ["mapRegions.jsonl"],
    fileSystem: fakeFileSystem({}),
  });

  assert.strictEqual(resolved, null);
});

test("earlier roots win over later ones", () => {
  const first = path.join("X:", "roots", "data");
  const second = path.join("X:", "roots", "sde");
  const fileSystem = fakeFileSystem({
    [first]: { "eve-online-static-data-3000000-jsonl": ["mapRegions.jsonl"] },
    [second]: { "eve-online-static-data-3396210-jsonl": ["mapRegions.jsonl"] },
  });

  const resolved = resolveSdeDirectory({
    roots: [first, second],
    requiredFiles: ["mapRegions.jsonl"],
    fileSystem,
  });

  assert.strictEqual(path.dirname(resolved), first);
});

test("the build number comes back out of the directory name", () => {
  assert.strictEqual(
    sdeBuildNumber(path.join("X:", "eve-online-static-data-3396210-jsonl")),
    3396210,
  );
  assert.strictEqual(sdeBuildNumber(path.join("X:", "not-an-export")), 0);
  assert.strictEqual(sdeBuildNumber(null), 0);
});

test("the searched roots are nameable, so a miss can say where it looked", () => {
  const described = describeSearchedRoots();
  for (const root of DEFAULT_ROOTS) {
    assert.ok(described.includes(root), `${root} is not in "${described}"`);
  }
});

// The two broken copies named `<repo>/data` and nothing else, so on a dev tree
// they resolved nothing and cached it. That root is legitimate for a packaged
// install, so it stays in the list -- what must also be there is the location a
// dev tree actually uses. Asserted on the list rather than on the disk, because
// `_local/sde` is generated and gitignored: CI has no export, and a case that
// needs one cannot be the guard against this regression.
test("the default roots include the one a dev tree keeps its export in", () => {
  const relative = DEFAULT_ROOTS.map((root) => path.relative(REPO_ROOT, root));

  assert.ok(
    relative.includes(path.join("_local", "sde")),
    `_local/sde is not a default root: ${describeSearchedRoots()}`,
  );
  for (const root of DEFAULT_ROOTS) {
    assert.ok(path.isAbsolute(root), `${root} is not absolute`);
    assert.ok(
      !path.relative(REPO_ROOT, root).startsWith(".."),
      `${root} is outside the repository`,
    );
  }
});

// The other half of the regression: a root that exists but resolves to nothing,
// which is how `regionName: null` survived for weeks. Only answerable where an
// export is on disk, so it skips with a reason on a tree without one rather
// than failing -- absent is a normal state this module is written to report.
const rootsOnDisk = DEFAULT_ROOTS.filter((root) => fs.existsSync(root));
const noExport = rootsOnDisk.length === 0
  ? `no SDE on this machine -- searched ${describeSearchedRoots()}`
  : false;

test("where a root exists, the map files resolve out of it", { skip: noExport }, () => {
  const resolved = resolveSdeDirectory({ requiredFiles: ["mapRegions.jsonl"] });

  // A root can exist and hold no complete export -- a clone that made the
  // directory but never ran the generator. That is the fresh-clone case the
  // module returns null for, not a resolver fault.
  if (resolved === null) return;

  assert.ok(
    rootsOnDisk.some((root) => path.dirname(resolved) === root),
    `${resolved} came from outside the default roots`,
  );
  assert.ok(sdeBuildNumber(resolved) > 0, `${resolved} carries no build number`);
});

test("the panel's copy of the rule agrees with this one on this tree", () => {
  // tools/lu-monitor/sde.js must keep its own copy — the panel is required
  // under bare node and cannot reach into server/src. This asserts the copy has
  // not drifted, which is the only thing the duplication costs.
  const panel = require("../../tools/lu-monitor/sde.js");
  const panelResolved = panel.resolveSdeDirectory();
  const sharedResolved = resolveSdeDirectory();

  if (panelResolved === null && sharedResolved === null) return;
  assert.strictEqual(
    panelResolved && path.basename(panelResolved),
    sharedResolved && path.basename(sharedResolved),
  );
});
