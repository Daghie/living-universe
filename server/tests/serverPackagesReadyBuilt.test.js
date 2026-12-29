"use strict";
// Real Windows 11, 29 Dec 2026: Setup stopped at "Server packages" on a PC without Microsoft's C++ tools.
// better-sqlite3 ships its program ready-built, but server/package-lock.json marks an install script, so npm
// starts the C++ build tool for it although nothing has to be built, and without Visual Studio that tool stops.
// server/.npmrc (ignore-scripts=true) prevents it wherever npm ci runs in server/. These rows pin the file, its
// way to every place that installs, and what it may skip.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const F = require("./helpers/luUpdateP5Fakes");
const root = path.resolve(__dirname, "../..");
const read = (name) => fs.readFileSync(path.join(root, name), "utf8").replace(/\r\n/g, "\n");
const json = (name) => JSON.parse(read(name));
const NPMRC = "ignore-scripts=true\n";
const settings = (text) => text.split("\n").map((l) => l.trim()).filter((l) => l && !/^[#;]/.test(l));

test("server/.npmrc says ignore-scripts=true, and no ignore rule hides it from git", (t) => {
  assert.deepEqual(settings(read("server/.npmrc")), ["ignore-scripts=true"]);
  // The rules are asked in an empty repository of their own, so the row also works in a copy without .git.
  const repo = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "lu-npmrc-git-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, "server"));
  fs.copyFileSync(path.join(root, ".gitignore"), path.join(repo, ".gitignore"));
  if (fs.existsSync(path.join(root, "server/.gitignore"))) fs.copyFileSync(path.join(root, "server/.gitignore"), path.join(repo, "server/.gitignore"));
  const git = (...args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  assert.equal(git("init", "-q").status, 0);
  assert.equal(git("check-ignore", "--no-index", "server/node_modules/x").status, 0, "the rules are really read");
  const ignored = git("check-ignore", "--no-index", "server/.npmrc");
  assert.equal(ignored.status, 1, `hidden by a rule: ${ignored.stdout}${ignored.stderr}`);
});

test("only better-sqlite3 and protobufjs have an install script, and server/ has none of its own", () => {
  const scripted = Object.entries(json("server/package-lock.json").packages).filter(([, p]) => p.hasInstallScript).map(([name]) => name).sort();
  assert.deepEqual(scripted, ["node_modules/better-sqlite3", "node_modules/protobufjs"], "a new one needs a look before it is skipped");
  const own = Object.keys(json("server/package.json").scripts).filter((n) => /^(pre|post)|^(install|prepare|prepublish|dependencies)$/.test(n));
  assert.deepEqual(own, [], "npm would skip these too");
});

test("the locked better-sqlite3 ships its program ready-built for Windows and Linux", () => {
  const dir = path.dirname(require.resolve("better-sqlite3/package.json"));
  const version = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;
  assert.equal(version, json("server/package-lock.json").packages["node_modules/better-sqlite3"].version, "the installed package is the locked one");
  for (const [file, magic] of [["win32-x64.node", "MZ"], ["linux-x64.node", "\x7fELF"]]) {
    const bytes = fs.readFileSync(path.join(dir, "prebuilds", file));
    assert.equal(bytes.subarray(0, magic.length).toString("latin1"), magic, file);
    assert.ok(bytes.length > 1_000_000, `${file} is whole`);
  }
});

test("Setup and StartServer.bat install in server/ and then load SQLite, so a missing program is still an error", () => {
  const setup = read("tools/Setup/Setup-EvEJS.ps1");
  const start = setup.indexOf('New-Phase -Id "server-deps"');
  const step = setup.slice(start, setup.indexOf("New-Phase -Id", start + 20));
  assert.ok(start > 0 && step.includes("$directory = Join-Path $RepoRoot 'server'") && step.includes("-WorkingDirectory $directory"));
  assert.match(step, /\$probe = "require\('express'\); require\('\.\/src\/utils\/checkSqliteVersions'\)"/);
  assert.match(step, /Server dependencies are missing or incompatible with the selected Node\.js runtime/);
  assert.doesNotMatch(step, /builds native modules/);
  const bat = read("StartServer.bat");
  assert.match(bat, /pushd "%EVEJS_REPO_ROOT%\\server"\n[^:]*call :CheckServerDependencies/);
  assert.match(bat, /\ncall npm ci\nset "EVEJS_NPM_EXIT=!errorlevel!"\nif "!EVEJS_NPM_EXIT!"=="0" \(\n {2}call :CheckServerDependencies\n/);
});

test("an update puts server/.npmrc into an old folder before npm runs there", async (t) => {
  const update = require("../../tools/lu-update/update");
  const install = F.makeInstall(t);
  const pkg = F.makePackage(t, { deps: { x: "2.0.0" }, extraFiles: { "server/.npmrc": NPMRC } });
  assert.equal(fs.existsSync(F.abs(install, "server/.npmrc")), false, "the old folder has none");
  const deps = F.fakeDeps();
  const real = deps.runNpmCi;
  const seen = [];
  deps.runNpmCi = (args) => {
    if (path.basename(args.cwd) === "server") seen.push(fs.existsSync(path.join(args.cwd, ".npmrc")) && fs.readFileSync(path.join(args.cwd, ".npmrc"), "utf8"));
    return real(args);
  };
  const result = await update.updateInstall(install, pkg, { yes: true, deps, now: F.nextNow() });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(seen, [NPMRC]);
});

test("the package's file list and an install carry server/.npmrc (the real policy and leave-out list)", (t) => {
  const { receiptFileSet } = require("../../tools/lu-update/fullTree");
  const pkg = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "lu-npmrc-list-"));
  t.after(() => fs.rmSync(pkg, { recursive: true, force: true }));
  for (const rel of ["tools/Updater/update-policy.json", "tools/overlay/overlay.config.json", "server/.npmrc", "server/package-lock.json", "tools/eol-guard.js"]) {
    fs.mkdirSync(path.dirname(path.join(pkg, rel)), { recursive: true });
    fs.copyFileSync(path.join(root, rel), path.join(pkg, rel));
  }
  const { list } = receiptFileSet(pkg, null, null);
  assert.ok(list.includes("server/.npmrc") && list.includes("server/package-lock.json"), list.join(" "));
  assert.ok(!list.includes("tools/eol-guard.js"), "the leave-out list is really read");
});

test("the world conversion installs its converter packages with the same file", async (t) => {
  const { prepareSharedWorld } = require("../../tools/lu-update/sharedWorldConversion");
  const pkg = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "lu-npmrc-"));
  t.after(() => fs.rmSync(pkg, { recursive: true, force: true }));
  for (const [rel, text] of [["package.json", "{}"], ["package-lock.json", "{}"], [".npmrc", NPMRC], ["src/gameStore/startupSharedStore.js", ""]]) {
    fs.mkdirSync(path.dirname(path.join(pkg, "server", rel)), { recursive: true });
    fs.writeFileSync(path.join(pkg, "server", rel), text);
  }
  const seen = [];
  const deps = {
    runNpmCi: ({ cwd }) => { seen.push(fs.readdirSync(cwd).sort(), fs.existsSync(path.join(cwd, ".npmrc")) && fs.readFileSync(path.join(cwd, ".npmrc"), "utf8")); return { ok: true }; },
    runNode: () => ({ ok: false, output: "stop here" }),
  };
  await assert.rejects(prepareSharedWorld({ packageRoot: pkg, scratchDir: path.join(pkg, "scratch"), worldFile: null, marketFile: null, target: {}, deps, backupReady: false }), /stop here/);
  assert.deepEqual(seen, [[".npmrc", "package-lock.json", "package.json"], NPMRC]);
});
