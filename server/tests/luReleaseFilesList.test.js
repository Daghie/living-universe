"use strict";

// B14 (owner 20 Dec 2026): make-package.js also writes lu-<release>-files.sha256 (path + sha256 of every
// program file = the set createDirectDeployReceipts seals; settings files presence-only) and a package-root
// SHA256SUMS holding the list's own sha256. Rows FL1-FL6.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const repoRoot = path.join(__dirname, "..", "..");
const { makePackage } = require(path.join(repoRoot, "tools/lu-update/make-package.js"));
const fullTree = require(path.join(repoRoot, "tools/lu-update/fullTree.js"));

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const FIXTURE = Buffer.from("SQLite format 3\0 fixture standard market\n".repeat(50));

function tmp(t, name) {
  const dir = fs.mkdtempSync(path.join(process.env.LU_TEST_TMP || os.tmpdir(), `lu-fl-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitRepo(t, { aText = "a" } = {}) {
  const dir = tmp(t, "repo");
  const git = (...a) => {
    const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q");
  fs.mkdirSync(path.join(dir, "tools/Updater"), { recursive: true });
  fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  fs.mkdirSync(path.join(dir, "server/src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "tools/Updater/update-policy.json"), JSON.stringify({ schema: "evejs.updater-policy.v1", requireStandardMarket: true, keepTrees: ["_local"], keepGlobs: ["server/src/gameStore/data/*/data.json"] }));
  fs.writeFileSync(path.join(dir, "config/version.json"), JSON.stringify({ evejsVersion: "261114.1" }));
  fs.writeFileSync(path.join(dir, "evejs.config.x-eve.json"), "{\"operator\":\"settings\"}\n");
  fs.mkdirSync(path.join(dir, "server/src/gamestore/data/liveeventdefinitions"), { recursive: true });
  fs.writeFileSync(path.join(dir, "server/src/gamestore/data/liveeventdefinitions/data.json"), "{\"shipped\":1}\n");
  fs.writeFileSync(path.join(dir, "a.txt"), aText);
  fs.writeFileSync(path.join(dir, "server/src/b.js"), "module.exports = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  return { dir, commit: git("rev-parse", "HEAD") };
}

function carry(t) {
  const dir = tmp(t, "carry");
  fs.writeFileSync(path.join(dir, "market.sqlite"), FIXTURE);
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), `${sha(FIXTURE)}  market.sqlite\n`);
  return dir;
}

function build(t, repo, outName = "pkg") {
  const out = path.join(tmp(t, "outparent"), outName);
  const r = makePackage({ source: repo.dir, commit: repo.commit, out, release: "261220.1", bundle: 5, standardMarketDir: carry(t), expectSha: sha(FIXTURE) });
  return { out, r };
}

const parse = (text) => {
  const lines = text.split("\n");
  assert.equal(lines.pop(), "", "list ends with one LF");
  assert.match(lines[0], /^# lu-files\/1 /, "one header comment line documents the format");
  return lines.slice(1);
};

test("FL1: the package holds lu-<release>-files.sha256 with the header and LF endings", (t) => {
  const { out } = build(t, gitRepo(t));
  const file = path.join(out, "lu-261220.1-files.sha256");
  assert.ok(fs.existsSync(file), "list present");
  const text = fs.readFileSync(file, "utf8");
  assert.equal(text.includes("\r"), false);
  assert.ok(parse(text).length >= 3);
});

test("FL2: every sealed program file is listed exactly once with the right sha256; settings presence-only; sorted", (t) => {
  const { out } = build(t, gitRepo(t));
  const rows = parse(fs.readFileSync(path.join(out, "lu-261220.1-files.sha256"), "utf8"));
  // The set createDirectDeployReceipts seals, taken from the receipts themselves.
  const install = tmp(t, "install");
  fs.cpSync(out, install, { recursive: true });
  fullTree.createDirectDeployReceipts({ installRoot: install, packageRoot: out, commit: "a".repeat(40), evejsVersion: "261114.1" });
  const sealed = JSON.parse(fs.readFileSync(path.join(install, "_local/living-universe-direct-deploy/managed-install.json"), "utf8")).files;
  assert.ok(sealed.length >= 4);
  const paths = rows.map((l) => l.split("  ").slice(1).join("  "));
  assert.deepEqual(paths, sealed.map((f) => f.path), "same files, same order, each once");
  assert.equal(new Set(paths).size, paths.length);
  assert.deepEqual(paths, [...paths].sort());
  for (const f of sealed) {
    const row = rows[paths.indexOf(f.path)];
    if (f.kind === "managed") assert.equal(row, `${f.sha256.toLowerCase()}  ${f.path}`);
    else assert.equal(row, `presence-only  ${f.path}`);
    if (f.kind === "managed") assert.equal(f.sha256.toLowerCase(), sha(fs.readFileSync(path.join(out, f.path))));
  }
  assert.ok(sealed.some((f) => f.kind !== "managed"), "fixture has a settings file");
  assert.ok(paths.includes("server/src/gamestore/data/liveeventdefinitions/data.json"), "shipped catalog is a listed program file");
  assert.ok(rows.includes("presence-only  evejs.config.x-eve.json"));
  assert.equal(paths.includes("lu-261220.1-files.sha256"), false, "the list does not list itself");
  assert.equal(paths.includes("SHA256SUMS"), false);
});

test("FL3: the list's own sha256 is in the package-root SHA256SUMS and matches", (t) => {
  const { out, r } = build(t, gitRepo(t));
  const sums = fs.readFileSync(path.join(out, "SHA256SUMS"), "utf8");
  const listSha = sha(fs.readFileSync(path.join(out, "lu-261220.1-files.sha256")));
  assert.equal(sums, `${listSha}  lu-261220.1-files.sha256\n`);
  assert.equal(r.filesListSha256, listSha);
});

test("FL4: two builds of the same commit are byte-identical (list and sums)", (t) => {
  const repo = gitRepo(t);
  const a = build(t, repo, "p1").out;
  const b = build(t, repo, "p2").out;
  for (const n of ["lu-261220.1-files.sha256", "SHA256SUMS"]) {
    assert.equal(sha(fs.readFileSync(path.join(a, n))), sha(fs.readFileSync(path.join(b, n))), n);
  }
});

test("FL5: a changed program file changes exactly its line (and the list sha)", (t) => {
  const one = build(t, gitRepo(t, { aText: "a" }), "p1");
  const two = build(t, gitRepo(t, { aText: "a changed" }), "p2");
  const rows = (o) => parse(fs.readFileSync(path.join(o.out, "lu-261220.1-files.sha256"), "utf8"));
  // config/lu-version.json carries the commit, which differs between the two fixture repos.
  const diff = rows(one).filter((l, i) => l !== rows(two)[i] && !/ config\/lu-version\.json$/.test(l));
  assert.equal(diff.length, 1);
  assert.match(diff[0], /  a\.txt$/);
  assert.notEqual(one.r.filesListSha256, two.r.filesListSha256);
});

test("FL6: the package-root list/SHA256SUMS are not program files (they are never sealed or laid down)", (t) => {
  const { out } = build(t, gitRepo(t));
  const { list } = fullTree.receiptFileSet(out, null, null);
  assert.equal(list.includes("SHA256SUMS"), false);
  assert.equal(list.some((p) => /^lu-.*-files\.sha256$/.test(p)), false);
});

test("FL7: planUpdate never lays the release meta files into the player's folder", (t) => {
  const { out } = build(t, gitRepo(t));
  const install = tmp(t, "empty-install");
  fs.mkdirSync(path.join(install, "tools/Updater"), { recursive: true });
  fs.copyFileSync(path.join(out, "tools/Updater/update-policy.json"), path.join(install, "tools/Updater/update-policy.json"));
  const plan = fullTree.planUpdate({ installRoot: install, packageRoot: out, managedFullTree: true });
  const added = plan.files.map((f) => f.path);
  assert.ok(added.includes("a.txt"), "plan still adds program files");
  assert.equal(added.includes("SHA256SUMS"), false);
  assert.equal(added.some((p) => /^lu-.*-files\.sha256$/.test(p)), false);
});
