"use strict";

// `remove` deleted the only copy of the generated static data once: other worktrees' `data`
// junctions pointed into the tree being removed, the cleanup took the tree, and every one of them
// was left linked to nothing. The tables are DatabaseCreator output, so the loss was a regeneration
// rather than a world, but nothing said a word before it happened.
//
// So these cases build a real repository with real worktrees and real links -- a junction on
// Windows, a plain symlink elsewhere -- and run a copy of the tool from inside it, so its
// REPO_ROOT and `git worktree list` are the scratch repository's and never this checkout's.
//
//   node --test tools/worktree.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TOOL = path.join(__dirname, "worktree.js");
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "worktree-remove-")));
const DATA = path.join("_local", "gameStore", "data");
const SDE = path.join("_local", "sde");

function git(cwd, ...args) {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    encoding: "utf8",
  });
  if (r.error || r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.error}`);
  return r.stdout;
}

// Every link under the scratch root, unlinked before the recursive delete -- for the reason the
// tool exists.
function unlinkAll(root) {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          fs.unlinkSync(full);
        } catch {
          try {
            fs.rmdirSync(full);
          } catch {
            // left for the tmpdir sweep
          }
        }
      } else if (entry.isDirectory()) {
        stack.push(full);
      }
    }
  }
}

test.after(() => {
  unlinkAll(SCRATCH);
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

let linksWork = true;
try {
  fs.mkdirSync(path.join(SCRATCH, "probe-target"));
  fs.symlinkSync(path.join(SCRATCH, "probe-target"), path.join(SCRATCH, "probe-link"), "junction");
  fs.unlinkSync(path.join(SCRATCH, "probe-link"));
} catch {
  linksWork = false;
}
const gitWorks = spawnSync("git", ["--version"]).status === 0;
const skip = !gitWorks ? "git is not on PATH" : !linksWork ? "this machine cannot make a junction or symlink" : false;

let counter = 0;
// A fresh repository per case: `main` holds the tool, and each named sibling is a real worktree.
function world(...names) {
  const root = path.join(SCRATCH, `world-${counter++}`);
  const main = path.join(root, "main");
  fs.mkdirSync(main, { recursive: true });
  git(main, "init", "-q");
  fs.writeFileSync(path.join(main, "README"), "scratch\n");
  git(main, "add", "-A");
  git(main, "commit", "-qm", "baseline");
  fs.mkdirSync(path.join(main, "tools"));
  fs.copyFileSync(TOOL, path.join(main, "tools", "worktree.js"));
  const trees = { root, main };
  for (const name of names) {
    trees[name] = path.join(root, name);
    git(main, "worktree", "add", "-q", "-b", name, trees[name]);
  }
  return trees;
}

function giveData(tree, subpath) {
  const dir = path.join(tree, subpath);
  fs.mkdirSync(path.join(dir, "itemTypes"), { recursive: true });
  fs.writeFileSync(path.join(dir, "itemTypes", "data.json"), "{}\n");
  return dir;
}

function link(target, at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, "junction");
}

function tool(trees, ...args) {
  const r = spawnSync(process.execPath, [path.join(trees.main, "tools", "worktree.js"), ...args], {
    cwd: trees.main,
    encoding: "utf8",
  });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

test("remove refuses while another tree's data or sde links into it, and touches nothing", { skip }, () => {
  const t = world("donor", "lean", "other");
  const data = giveData(t.donor, DATA);
  const sde = giveData(t.donor, SDE);
  link(data, path.join(t.lean, DATA));
  link(sde, path.join(t.other, SDE));
  // The donor's own link: `remove` unlinks these first, so if it is still here the refusal came
  // before anything was touched.
  const outside = path.join(t.root, "outside");
  fs.mkdirSync(outside);
  link(outside, path.join(t.donor, "server", "node_modules"));

  const r = tool(t, "remove", t.donor, "--force");
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /refus/i);
  for (const [tree, sub] of [[t.lean, DATA], [t.other, SDE]]) {
    assert.ok(r.out.includes(tree), `names the dependent tree ${tree}:\n${r.out}`);
    assert.ok(r.out.includes(path.join(tree, sub)), `names the link in ${tree}:\n${r.out}`);
  }
  assert.match(r.out, /copy/i, "says to copy the data somewhere that survives");
  assert.match(r.out, /node tools\/worktree\.js link/, "and how to relink the dependents");

  assert.ok(fs.existsSync(path.join(data, "itemTypes", "data.json")), "the data is still there");
  assert.ok(fs.lstatSync(path.join(t.donor, "server", "node_modules")).isSymbolicLink(),
    "the donor's own link was not unlinked");
  assert.ok(fs.existsSync(path.join(t.lean, DATA, "itemTypes")), "the dependent still reads through its link");
  assert.match(git(t.main, "worktree", "list", "--porcelain"), /donor/, "and git still has the worktree");
});

test("a link that only passes through the tree counts too, dangling or chained", { skip }, () => {
  const t = world("donor", "chained", "dangling");
  const real = giveData(t.main, DATA);
  // donor's data is itself a link to main's; `chained` links to donor's path, not to main's.
  link(real, path.join(t.donor, DATA));
  link(path.join(t.donor, DATA), path.join(t.chained, DATA));
  // A link into a directory the donor has already lost resolves nowhere, but it still points here.
  link(path.join(t.donor, "_local", "sde-gone"), path.join(t.dangling, SDE));

  const r = tool(t, "remove", t.donor, "--force");
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(path.join(t.chained, DATA)), r.out);
  assert.ok(r.out.includes(path.join(t.dangling, SDE)), r.out);
});

test("remove goes ahead when the links point somewhere else, even at a similarly named tree", { skip }, () => {
  const t = world("donor", "donor-2", "lean");
  giveData(t.donor, DATA);
  // `donor-2` starts with `donor`, which a string-prefix test would call inside it.
  link(giveData(t["donor-2"], DATA), path.join(t.lean, DATA));

  const r = tool(t, "remove", t.donor, "--force");
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(t.donor), false, "the tree is gone");
  assert.ok(fs.existsSync(path.join(t.lean, DATA, "itemTypes")), "and the lean tree still reads its data");
});

test("remove goes ahead once the dependents are relinked", { skip }, () => {
  const t = world("donor", "lean");
  const data = giveData(t.donor, DATA);
  link(data, path.join(t.lean, DATA));
  assert.equal(tool(t, "remove", t.donor, "--force").code, 1);

  // The documented way out: copy the data into a tree that survives, and relink.
  fs.cpSync(data, path.join(t.main, DATA), { recursive: true });
  const relinked = tool(t, "link", t.lean, "--from", t.main);
  // A working link is left alone by a bare `link`; --from is what moves it off the donor.
  assert.match(relinked.out, /repointing to /, relinked.out);

  const r = tool(t, "remove", t.donor, "--force");
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(t.lean, DATA, "itemTypes", "data.json")));
});

test("check tells a donor which trees link into it", { skip }, () => {
  const t = world("donor", "lean", "other");
  const data = giveData(t.donor, DATA);
  link(data, path.join(t.lean, DATA));
  link(giveData(t.donor, SDE), path.join(t.other, SDE));

  const r = tool(t, "check", t.donor);
  assert.ok(r.out.includes(path.join(t.lean, DATA)), r.out);
  assert.ok(r.out.includes(path.join(t.other, SDE)), r.out);
  assert.match(r.out, /remove.*refuse/i, "and what that means for removing it");

  const lean = tool(t, "check", t.lean);
  assert.doesNotMatch(lean.out, /links into this tree/i, "a tree nobody links into says nothing about it");
});

// Owner order 33: with EVEJS_REFDATA_DIR unset, a scan that lands on the game SSD refuses (no silent fallback).
test("link refuses a donor under the game SSD when EVEJS_REFDATA_DIR is unset", { skip }, () => {
  const trees = world("lean");
  const dataDir = giveData(trees.main, path.join("_local", "gameStore", "data"));
  const probe = (extraEnv) => {
    const r = spawnSync(process.execPath, [path.join(trees.main, "tools", "worktree.js"), "link", trees.lean], {
      cwd: trees.main, encoding: "utf8", env: { ...process.env, EVEJS_REFDATA_DIR: "", EVEJS_GAME_SSD_PREFIX: trees.root, ...extraEnv },
    });
    return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
  };
  const refused = probe({});
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /refdata on the game SSD is not allowed for test trees: set EVEJS_REFDATA_DIR/);
  assert.equal(fs.existsSync(path.join(trees.lean, "_local", "gameStore", "data", "itemTypes")), false, "nothing was linked");
  assert.ok(fs.existsSync(dataDir));
});

