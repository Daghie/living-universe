#!/usr/bin/env node
"use strict";

// Add and remove agent worktrees, with the static game data shared rather than copied.
//
// WHY THIS EXISTS
//
// Two things about a second worktree are easy to get wrong, and both fail quietly.
//
// The first is coverage. `_local/` is generated and not in git, so a fresh worktree has no game
// data -- and `server/tests/helpers/referenceData.js` junctions the static tables out of
// `_local/gameStore/data` to test anything that validates a fit. Without them 16 test files skip
// rather than fail, which is 164 passing cases of doctrine, fit legality, hull ladders and
// ambient traffic quietly absent from a green fast lane. The tables are DatabaseCreator output
// that nothing writes at runtime, so one link into a tree that has them buys all 164 back for
// 525 MB that is already on the disk.
//
// The second is removal. A worktree that has run a test carries links into another tree, and
// `git worktree remove --force` follows them: on 2026-08-28 it deleted scoped packages out of a
// sibling's `server/node_modules` and surfaced an hour later as 22 verify scripts failing
// MODULE_NOT_FOUND. Sharing the static data adds one more such link, pointed at the played
// world's own tables, so removal has to unlink before it deletes -- every time, not when
// somebody remembers. docs/WORKTREES.md.
//
// Linking is also a repair, not only a setup step. A tree can lose its data after `add` -- it was
// created with --no-link, its generated world was cleared, or it predates this tool -- and until
// there was a `link` command the only supported cure was deleting the worktree and adding it
// again. `C:\LU\dev` sat that way on 2026-09-05 with an empty `_local/gameStore/data`, one guard
// test failing and 232 cases skipping, and the fast lane still calling itself green.
//
//   node tools/worktree.js add ../feature-x                 branch off dev, share the data, install
//   node tools/worktree.js add ../feature-x --branch fix/y --from main
//   node tools/worktree.js add ../feature-x --no-install    skip npm install
//   node tools/worktree.js add ../feature-x --no-link       no shared data (164 cases will skip)
//   EVEJS_REFDATA_DIR=<abs data dir>                        donor for add/link ahead of any tree scan (e.g. the
//                                                           read-only drive1 copy: lu/refdata-261126.2/gameStore-data)
//   node tools/worktree.js link [<tree>] [--from <donor>]   share static data into a tree that has none;
//                                                           --from also repoints a working link
//   node tools/worktree.js remove ../feature-x              unlink first, then remove; refuses while
//                                                           another tree links into this one
//   node tools/worktree.js check [<tree>]                   report links and data, change nothing
//
// The check is what `server/tests/worktreeLinks.test.js` runs against this tree, so a lean
// worktree that lost its data link says so in the fast lane rather than in a skip count nobody
// reads.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");
// The one table that decides whether reference data is usable at all -- linkReferenceData() gates
// `available` on exactly this, so a donor without it is a donor that buys nothing.
const SENTINEL_TABLE = "itemTypes";
const DATA_SUBPATH = path.join("_local", "gameStore", "data");
// Env var: absolute path of a read-only reference data directory that `add`/`link` use as the donor.
const REFDATA_DIR_ENV = "EVEJS_REFDATA_DIR";
// The played world keeps its own copy of the same DatabaseCreator output, and on
// 2026-09-08 it was the only copy left in the checkout: dev's `_local/gameStore/data`
// was a junction into an empty directory, every other tree linked to dev, and
// `link` refused all thirteen for want of a donor. A dated snapshot of read-only
// static tables is a better donor than none -- the fast lane skips 164 cases
// without one -- so the scan looks here second. Second, not first: the live
// directory is the one `SetupEveJS.bat` regenerates, and a snapshot can lag it.
const PLAYED_DATA_SUBPATH = path.join("_local", "gameStore-played", "data");
const DONOR_SUBPATHS = Object.freeze([DATA_SUBPATH, PLAYED_DATA_SUBPATH]);
// The generated trees other worktrees share by link: `link` makes the first, and the SDE is linked
// by hand (docs/RUNNING.md). A tree either of them points into is a donor, and removing a donor
// takes the data out from under every tree that reads it.
const SDE_SUBPATH = path.join("_local", "sde");
const SHARED_SUBPATHS = Object.freeze([DATA_SUBPATH, SDE_SUBPATH]);

function git(cwd, ...args) {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.error || r.status !== 0) return null;
  return r.stdout.trim();
}

// `npm` on Windows is npm.cmd, and since the argument-injection fix Node refuses to spawn a .cmd
// without a shell -- it fails EINVAL, which arrives here as "npm install failed" and a tree with
// an empty node_modules, whose first symptom is `Cannot find module 'picocolors'` from the logger
// in every test file. So Windows gets a shell and a single command string rather than an args
// array: a string has nothing left for the shell to re-split, and it does not trip DEP0190. The
// tree path goes in `cwd` and never into the string, so no path is ever shell-parsed.
function run(command, args, cwd) {
  const windowsShell = process.platform === "win32" && command === "npm";
  const r = windowsShell
    ? spawnSync([command, ...args].join(" "), { cwd, stdio: "inherit", shell: true })
    : spawnSync(command, args, { cwd, stdio: "inherit" });
  return !r.error && r.status === 0;
}

function fail(message) {
  process.stderr.write(`worktree: ${message}\n`);
  process.exit(1);
}

// `git worktree list --porcelain` rather than the human format: a path with a space in it makes
// the human format ambiguous and this repository lives one directory below a drive root, which is
// exactly where somebody puts a space eventually.
function listWorktrees(cwd = REPO_ROOT) {
  const out = git(cwd, "worktree", "list", "--porcelain");
  if (out === null) return [];
  const trees = [];
  let current = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { path: path.resolve(line.slice("worktree ".length)), bare: false, branch: null };
      trees.push(current);
    } else if (!current) {
      continue;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
  }
  return trees;
}

// A tree whose static tables are real and complete enough to be worth linking. Resolved through
// realpath, so linking a second lean tree against a lean tree chains to the donor rather than
// building a chain of links -- one broken hop in the middle is not a failure anyone would read.
// Owner order 33: test trees never link reference data on the played game SSD. Chosen source under
// that drive (EVEJS_GAME_SSD_PREFIX overrides the default, for the test) -> stop, no silent fallback.
const GAME_SSD_PREFIX = "/srv/drive3";
function refuseGameSsd(dataDir) {
  const banned = String(process.env.EVEJS_GAME_SSD_PREFIX || GAME_SSD_PREFIX);
  if (dataDir && isInside(dataDir, banned)) {
    fail(`refdata on the game SSD is not allowed for test trees: set ${REFDATA_DIR_ENV} (chosen: ${dataDir})`);
  }
  return dataDir;
}

function findStaticDataDir(preferred = REPO_ROOT, env = process.env) {
  return refuseGameSsd(findStaticDataDirUnchecked(preferred, env));
}

function findStaticDataDirUnchecked(preferred, env) {
  // EVEJS_REFDATA_DIR names a data directory (it must hold the sentinel table) that wins over every
  // worktree scan: a machine keeps one read-only copy off the played disk and every tree links to it
  // (owner order 33: tests never read the played drive). An explicit `link --from` passes env = {}.
  const forced = String(env[REFDATA_DIR_ENV] || "").trim();
  if (forced && fs.existsSync(path.join(forced, SENTINEL_TABLE))) return fs.realpathSync(forced);
  const candidates = [preferred, ...listWorktrees().filter((t) => !t.bare).map((t) => t.path)];
  for (const tree of candidates) {
    const dataDir = staticDataDirIn(tree);
    if (dataDir) return dataDir;
  }
  return null;
}

// One tree's static tables, wherever in it they are, or null. Realpathed for the
// same reason findStaticDataDir is: a lean tree linked to another lean tree must
// resolve to the tree that actually holds the data rather than building a chain
// of links, one broken hop of which nobody would read.
function staticDataDirIn(tree) {
  for (const subpath of DONOR_SUBPATHS) {
    const dataDir = path.join(tree, subpath);
    if (fs.existsSync(path.join(dataDir, SENTINEL_TABLE))) return fs.realpathSync(dataDir);
  }
  return null;
}

// Every symlink and junction inside a tree, without walking through any of them. Node reports a
// Windows junction as a symbolic link, so one predicate covers both platforms; `withFileTypes`
// gives it without a stat per entry.
function findLinks(root) {
  const found = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // vanished, or not ours to read; neither is something to link or unlink
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target = null;
        try {
          target = fs.readlinkSync(full);
        } catch {
          // A dangling link still has to be unlinked before a delete walks it.
        }
        found.push({ path: full, target });
        continue; // never descend through one
      }
      if (entry.isDirectory()) stack.push(full);
    }
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

// Path identity for comparison: the `\\?\` prefix a junction's target can carry stripped, and
// case folded on Windows, where C:\LU\dev and f:\lu\DEV are one directory.
function pathKey(p) {
  const resolved = path.resolve(String(p).replace(/^\\\\\?\\/, ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// By component, not by string prefix: `../donor-2` is not inside `../donor`.
function isInside(child, parent) {
  const rel = path.relative(pathKey(parent), pathKey(child));
  return rel === "" || (rel.split(path.sep)[0] !== ".." && !path.isAbsolute(rel));
}

// Every other worktree whose shared data is a link into `tree`. Both ends of the link count: where
// it points (a tree linked to a link in `tree` dangles once `tree` goes, even when the data itself
// lives elsewhere) and where it resolves (the data it reads would be deleted with `tree`). A
// dangling link has only the first, and is still somebody relying on this tree.
function findDependents(tree, trees = listWorktrees()) {
  const roots = [path.resolve(tree)];
  try {
    roots.push(fs.realpathSync(tree));
  } catch {
    // Not there; the resolved path is all there is to compare.
  }
  const inTree = (p) => p !== null && roots.some((root) => isInside(p, root));

  const found = [];
  for (const other of trees) {
    if (other.bare || roots.some((root) => pathKey(root) === pathKey(other.path))) continue;
    for (const subpath of SHARED_SUBPATHS) {
      const at = path.join(other.path, subpath);
      try {
        if (!fs.lstatSync(at).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      let literal = null;
      try {
        literal = path.resolve(path.dirname(at), fs.readlinkSync(at).replace(/^\\\\\?\\/, ""));
      } catch {
        // Unreadable link; the resolved end may still answer.
      }
      let real = null;
      try {
        real = fs.realpathSync(at);
      } catch {
        // Dangling.
      }
      if (inTree(literal) || inTree(real)) {
        found.push({ tree: other.path, subpath, link: at, target: real || literal });
      }
    }
  }
  return found;
}

// unlink is right for a file symlink and wrong for a Windows directory junction, where it fails
// EPERM; rmdir is right for the junction and refuses to follow it. Try both before giving up,
// because giving up here is what hands `git worktree remove --force` a link to walk.
function unlink(target) {
  try {
    fs.unlinkSync(target);
    return true;
  } catch {
    try {
      fs.rmdirSync(target);
      return true;
    } catch (error) {
      process.stderr.write(`worktree: could not unlink ${target}: ${error.message}\n`);
      return false;
    }
  }
}

// `repoint` is for an explicit `link --from`: a working link that resolves somewhere other than the
// donor asked for is moved to it. That is how a tree stops depending on a donor about to be removed.
function linkStaticData(tree, donor, { repoint = false } = {}) {
  const target = path.join(tree, DATA_SUBPATH);
  let existing = null;
  try {
    existing = fs.lstatSync(target);
  } catch {
    // Not there, which is the normal case for a tree just added.
  }

  if (existing && existing.isSymbolicLink()) {
    const to = fs.existsSync(target) ? fs.realpathSync(target) : fs.readlinkSync(target);
    // A link that reads no tables is worth less than no link: it is the one thing
    // the donor scan follows, so it makes every tree pointed at this one refuse to
    // link as well. `C:\LU\dev` was that link for three days, into a directory
    // that had been emptied under it, and thirteen trees reported a green fast
    // lane with 164 cases not running. Repairing is what `link` is for.
    const working = fs.existsSync(path.join(target, SENTINEL_TABLE));
    if (working && (!repoint || pathKey(to) === pathKey(donor))) {
      process.stdout.write(`data   already linked -> ${to}\n`);
      return true;
    }
    if (working) {
      process.stdout.write(`data   linked -> ${to}; repointing to ${donor}\n`);
    } else if (path.resolve(to) === path.resolve(donor)) {
      process.stderr.write(
        `worktree: ${target} already points at ${to}, which has no ${SENTINEL_TABLE}. ` +
        "Generate a world with SetupEveJS.bat, or link --from a tree that has one.\n",
      );
      return false;
    } else {
      process.stdout.write(`data   stale link -> ${to} (no ${SENTINEL_TABLE}); repointing\n`);
    }
    if (!unlink(target)) return false;
  } else if (existing) {
    // A real directory here is a generated world. Replacing it with a link to somebody else's
    // would be the one destructive thing this tool could do, so it does not -- unless it is
    // empty, which is not a world at all. An empty one is what a half-generated tree leaves
    // behind, and it is the difference between "cannot link" and "will not link".
    let empty = false;
    try {
      empty = fs.readdirSync(target).length === 0;
    } catch {
      // Unreadable is not empty; fall through to refusing.
    }
    if (!empty) {
      process.stderr.write(
        `worktree: ${target} is a real directory -- this tree has its own generated data. Leaving it.\n`,
      );
      return false;
    }
    try {
      fs.rmdirSync(target);
    } catch (error) {
      process.stderr.write(`worktree: could not clear the empty ${target}: ${error.message}\n`);
      return false;
    }
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.symlinkSync(donor, target, "junction");
  } catch (error) {
    // On Windows a junction needs no privileges but a symlink does, and a filesystem that is not
    // NTFS gives neither. Say what was lost rather than what failed.
    process.stderr.write(
      `worktree: could not link static data (${error.message}). The tree works, but 16 test ` +
      "files will skip for \"no reference data\" -- generate a world with SetupEveJS.bat, or " +
      "rerun this once linking is available.\n",
    );
    return false;
  }
  process.stdout.write(`data   linked -> ${donor}\n`);
  return true;
}

function commandAdd(args) {
  const target = args.positional[0];
  if (!target) fail("add needs a path: node tools/worktree.js add ../feature-x");
  const treePath = path.resolve(target);
  if (fs.existsSync(treePath)) fail(`${treePath} already exists`);

  const base = args.options.from || "dev";
  const branch = args.options.branch || path.basename(treePath);
  const branchExists = git(REPO_ROOT, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`) !== null;

  const addArgs = branchExists
    ? ["worktree", "add", treePath, branch]
    : ["worktree", "add", treePath, "-b", branch, base];
  process.stdout.write(`git ${addArgs.join(" ")}\n`);
  if (!run("git", ["-C", REPO_ROOT, ...addArgs])) fail("git worktree add failed");

  if (args.options.link !== false) {
    const donor = findStaticDataDir();
    if (donor) linkStaticData(treePath, donor);
    else {
      process.stdout.write(
        "data   no tree has generated static tables, so nothing to share. 16 test files will " +
        "skip for \"no reference data\".\n",
      );
    }
  }

  if (args.options.install !== false) {
    // Two installs, because `server/` carries its own dependencies. The root one runs `prepare`,
    // which is what puts the line-ending guard in the new tree.
    const failedInstalls = [];
    if (!run("npm", ["install"], treePath)) failedInstalls.push("the tree root");
    if (!run("npm", ["install"], path.join(treePath, "server"))) failedInstalls.push("server/");
    if (failedInstalls.length) {
      // Do not print "ready" over this. An empty server/node_modules fails every test file at
      // require time with MODULE_NOT_FOUND, which reads like a broken branch rather than a
      // missing install.
      fail(
        `npm install failed in ${failedInstalls.join(" and ")}. The worktree is at ${treePath} — ` +
        "install by hand and rerun `node tools/worktree.js check` on it.",
      );
    }
  } else {
    // No install means no `prepare`, and a tree with no guard flattens line endings silently.
    run("node", [path.join(treePath, "tools", "install-hooks.js")], treePath);
  }

  process.stdout.write(
    `\nready  ${treePath} on ${branch}\n` +
    "       npm --prefix server test        the fast lane; only world-lane cases skip\n" +
    "       node tools/worktree.js remove   when you are done -- unlinks before it deletes\n",
  );
}

// Share static data into a tree that already exists. Defaults to the tree you are standing in,
// because the tree that notices it has no reference data is the one running the tests.
function commandLink(args) {
  const tree = path.resolve(args.positional[0] || REPO_ROOT);
  if (!fs.existsSync(tree)) fail(`${tree} does not exist`);

  // --from names a donor tree here rather than a base branch: `link` has no branch to base.
  const donor = args.options.from
    ? findStaticDataDir(path.resolve(args.options.from), {})
    : findStaticDataDir();
  if (!donor) {
    fail(
      args.options.from
        ? `${path.resolve(args.options.from)} has no generated static tables, and neither does any ` +
          "other worktree. Generate a world with SetupEveJS.bat."
        : "no tree has generated static tables, so there is nothing to share. Generate a world " +
          "with SetupEveJS.bat.",
    );
  }
  // Refuse to link a tree to its own live data directory, and only that. It used
  // to refuse anything under the tree's `_local`, which since the played-world
  // fallback would refuse the commonest repair there is: dev's live directory is
  // the broken one and dev's played snapshot is the donor, both inside dev.
  if (path.resolve(donor) === path.resolve(path.join(tree, DATA_SUBPATH))) {
    fail("that tree already has its own static tables -- `node tools/worktree.js check` agrees");
  }

  if (!linkStaticData(tree, donor, { repoint: Boolean(args.options.from) })) process.exit(1);
  process.exit(commandCheck({ positional: [tree], options: {} }));
}

// Why `remove` will not take a tree, and the way out, naming every dependent link.
function dependentsMessage(treePath, dependents) {
  const byTree = new Map();
  for (const d of dependents) {
    if (!byTree.has(d.tree)) byTree.set(d.tree, []);
    byTree.get(d.tree).push(d);
  }
  const lines = [];
  for (const [tree, links] of byTree) {
    lines.push(`  ${tree}`);
    for (const d of links) lines.push(`    ${d.link} -> ${d.target || "(unreadable)"}`);
  }
  const hasData = dependents.some((d) => d.subpath === DATA_SUBPATH);
  const hasSde = dependents.some((d) => d.subpath === SDE_SUBPATH);
  const steps = [];
  if (hasData) {
    steps.push(
      `copy ${DATA_SUBPATH.split(path.sep).join("/")} into a tree that stays (dev, usually) unless it ` +
      "already has its own, then relink each dependent with " +
      "`node tools/worktree.js link <dependent tree> --from <that tree>`",
    );
  }
  if (hasSde) {
    steps.push(
      `copy ${SDE_SUBPATH.split(path.sep).join("/")} into a tree that stays the same way, then repoint ` +
      "each dependent sde link at the copy by hand -- delete the link itself (rmdir on a junction, " +
      "rm on a symlink, never a recursive delete) and link it again",
    );
  }
  return (
    `refusing to remove ${treePath}: other worktrees link into it, and removing it would leave ` +
    "them linked to nothing -- and delete the data outright if this tree holds the only copy:\n" +
    `${lines.join("\n")}\n` +
    `To proceed, ${steps.join("; and ")}. Or remove the dependent trees first. Then rerun remove; ` +
    "`node tools/worktree.js check` on this tree lists what still links into it."
  );
}

function commandRemove(args) {
  const target = args.positional[0];
  if (!target) fail("remove needs a path: node tools/worktree.js remove ../feature-x");
  const treePath = path.resolve(target);
  if (path.resolve(REPO_ROOT) === treePath) fail("that is the tree you are standing in");
  if (!fs.existsSync(treePath)) fail(`${treePath} does not exist`);

  // Before anything is unlinked or deleted. There is deliberately no override: the way past this
  // is relinking the dependents, which costs a minute, and an override is the one path back to a
  // cleanup that deletes the only copy of the static data, which it did once.
  const dependents = findDependents(treePath);
  if (dependents.length) fail(dependentsMessage(treePath, dependents));

  const links = findLinks(treePath);
  if (links.length) {
    process.stdout.write(`unlinking ${links.length} link${links.length === 1 ? "" : "s"} first:\n`);
    let failed = 0;
    for (const link of links) {
      process.stdout.write(`  ${link.path}${link.target ? ` -> ${link.target}` : ""}\n`);
      if (!unlink(link.path)) failed += 1;
    }
    // Deleting past a link that would not unlink is the 2026-08-28 failure, so stop instead.
    if (failed) fail(`${failed} link(s) survived -- remove them by hand before deleting the tree`);
  }

  const removeArgs = ["worktree", "remove", treePath];
  if (args.options.force) removeArgs.push("--force");
  if (!run("git", ["-C", REPO_ROOT, ...removeArgs])) {
    // Any tree that has been installed in has untracked node_modules, so this is the ordinary
    // path rather than the exception. The links are already gone, which is the whole reason
    // --force is safe now and was not a minute ago.
    fail(
      args.options.force
        ? "git worktree remove --force failed -- read what git said; the links are already gone"
        : "git wants --force (untracked files, usually node_modules). Rerun with --force: the " +
          "links are unlinked now, so nothing outside this tree can be followed.",
    );
  }
  process.stdout.write(`removed ${treePath}\n`);
}

// What this tree has, in the terms that decide whether its test results mean anything.
function inspect(tree) {
  const dataDir = path.join(tree, DATA_SUBPATH);
  let kind = "missing";
  let target = null;
  try {
    const stat = fs.lstatSync(dataDir);
    kind = stat.isSymbolicLink() ? "linked" : "own";
    if (stat.isSymbolicLink()) target = fs.existsSync(dataDir) ? fs.realpathSync(dataDir) : null;
  } catch {
    // missing, which is the answer
  }
  const usable = fs.existsSync(path.join(dataDir, SENTINEL_TABLE));
  // An empty server/node_modules is the other way a tree looks fine and runs nothing: every test
  // file dies at require time in the logger's first dependency.
  const installed = ["node_modules", path.join("server", "node_modules")].every((dir) => {
    try {
      return fs.readdirSync(path.join(tree, dir)).length > 0;
    } catch {
      return false;
    }
  });
  return { tree, data: kind, target, usable, installed, links: findLinks(tree) };
}

function commandCheck(args) {
  const tree = path.resolve(args.positional[0] || REPO_ROOT);
  const state = inspect(tree);
  process.stdout.write(`tree   ${state.tree}\n`);
  process.stdout.write(
    `data   ${state.data}${state.target ? ` -> ${state.target}` : ""} — ` +
    (state.usable
      ? "reference data usable, the fast lane runs whole"
      : "no reference data, 16 test files will skip") +
    "\n",
  );
  process.stdout.write(
    `deps   ${state.installed ? "installed" : "MISSING — `npm install` in the tree root and in server/"}\n`,
  );
  for (const link of state.links) {
    process.stdout.write(`link   ${path.relative(tree, link.path)}${link.target ? ` -> ${link.target}` : ""}\n`);
  }
  if (state.links.length) {
    process.stdout.write(
      `       ${state.links.length} link(s) — \`node tools/worktree.js remove\` unlinks these before deleting\n`,
    );
  }
  // The other direction: trees that read their data through this one. A donor does not look like
  // one from the inside, and removing it is what deleted the only copy of the static data once.
  const dependents = findDependents(tree);
  for (const d of dependents) {
    process.stdout.write(`donor  ${d.link} -> ${d.target || "(unreadable)"}\n`);
  }
  if (dependents.length) {
    process.stdout.write(
      `       ${dependents.length} link(s) from other worktrees into this tree — ` +
      "`node tools/worktree.js remove` refuses this tree until they are relinked\n",
    );
  }
  return state.usable && state.installed ? 0 : 1;
}

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-install") options.install = false;
    else if (arg === "--no-link") options.link = false;
    else if (arg === "--force") options.force = true;
    else if (arg === "--branch" || arg === "--from") options[arg.slice(2)] = argv[++i];
    else if (arg.startsWith("--")) return { error: `unknown option ${arg}` };
    else positional.push(arg);
  }
  return { positional, options };
}

function main(argv) {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  if (args.error) fail(args.error);

  if (command === "add") commandAdd(args);
  else if (command === "link") commandLink(args);
  else if (command === "remove") commandRemove(args);
  else if (command === "check") process.exit(commandCheck(args));
  else {
    process.stderr.write(
      "usage: node tools/worktree.js add <path> [--branch <name>] [--from <base>] [--no-install] [--no-link]\n" +
      "       node tools/worktree.js link [<tree>] [--from <donor tree>]\n" +
      "       node tools/worktree.js remove <path> [--force]\n" +
      "       node tools/worktree.js check [<tree>]\n",
    );
    process.exit(1);
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = {
  parseArgs,
  findDependents,
  findLinks,
  findStaticDataDir,
  inspect,
  linkStaticData,
  listWorktrees,
  staticDataDirIn,
  DATA_SUBPATH,
  REFDATA_DIR_ENV,
  PLAYED_DATA_SUBPATH,
  SDE_SUBPATH,
  SENTINEL_TABLE,
};
