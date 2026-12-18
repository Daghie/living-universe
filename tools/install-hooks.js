#!/usr/bin/env node
"use strict";

// Install the line-ending guard as part of `npm install`.
//
// WHY THIS EXISTS
//
// The guard lives in two halves. The edit-time half is configuration -- .claude/settings.json and
// .codex/hooks.json, both tracked, so cloning carries them. The commit-time half is a git hook,
// and git hooks are not cloneable: the repository's hooks directory is per-checkout state that
// arrives only when somebody runs this. A guard nobody remembers to install protects nobody, and
// the damage it prevents is silent -- a flattened file reads as a whole-file diff, not as an
// error.
//
// npm runs `prepare` after `npm install` and after `npm ci`, which is the one step every
// contributor and every fresh worktree passes through anyway.
//
//   node tools/install-hooks.js            install or refresh
//   node tools/install-hooks.js --check    report what is installed, change nothing
//
// On Windows this hands off to install-hooks.ps1, which additionally writes the edit-time
// .claude/settings.json into every worktree and into the workspace root above them. Off Windows
// it installs the commit-time half here: the same shim, the same `core.autocrlf false`. The
// edit-time half needs no installer off Windows, because the tracked .claude/settings.json and
// .codex/hooks.json arrive with the clone.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const check = process.argv.slice(2).some((a) => a === "--check" || a === "-Check");

function installViaPowerShell() {
  const script = path.join(__dirname, "install-hooks.ps1");
  const args = ["-NoProfile", "-File", script];
  if (check) args.push("-Check");

  for (const shell of ["pwsh", "powershell"]) {
    const result = spawnSync(shell, args, { stdio: "inherit" });
    if (result.error) continue; // shell not on PATH; try the next one
    if (result.status !== 0) {
      process.stderr.write(
        `install-hooks: ${shell} exited ${result.status}. The commit-time line-ending guard is ` +
        "NOT installed -- run `pwsh -File tools/install-hooks.ps1` and read what it says.\n",
      );
    }
    // Never fail the install over this. A missing guard is worth a loud warning; a broken
    // `npm install` sends people looking in the wrong place entirely.
    process.exit(0);
  }

  process.stderr.write(
    "install-hooks: neither pwsh nor powershell is on PATH, so the commit-time line-ending guard " +
    "is NOT installed. Run `pwsh -File tools/install-hooks.ps1` once PowerShell is available.\n",
  );
}

const SHIM =
  "#!/bin/sh\n" +
  "# EOL guard. Installed by tools/install-hooks.js -- refresh it there, do not edit this copy.\n" +
  "# Bypass a deliberate line-ending change with: EOL_GUARD=off git commit ...\n" +
  'exec node "$(dirname "$0")/eol-guard.js" --staged\n';

function installPosix() {
  const root = path.dirname(__dirname);
  const guard = path.join(__dirname, "eol-guard.js");
  if (!fs.existsSync(guard)) fail(`missing ${guard}`);

  // In a worktree this comes back absolute and already pointing at the shared hooks directory in
  // the bare repository; in a plain repository it is relative to the tree. Join only when it is
  // relative, or the absolute form gets appended and the hook lands nowhere.
  let hooks = git(root, "rev-parse", "--git-path", "hooks");
  if (hooks === null) fail(`${root} is not a git repository`);
  if (!path.isAbsolute(hooks)) hooks = path.join(root, hooks);
  const target = path.join(hooks, "pre-commit");

  if (check) {
    const autocrlf = git(root, "config", "--get", "core.autocrlf") || "<unset>";
    const state = fs.existsSync(target) ? "installed" : "MISSING";
    process.stdout.write(`${state}\t${root} (core.autocrlf=${autocrlf})\n`);
    return;
  }

  fs.mkdirSync(hooks, { recursive: true });
  fs.copyFileSync(guard, path.join(hooks, "eol-guard.js"));
  fs.writeFileSync(target, SHIM, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(target, 0o755); // writeFileSync's mode is ignored when the file already existed

  // A clone can default core.autocrlf to true, which is how a mixed-ending tree quietly stops
  // being byte-exact. docs/LINE-ENDINGS.md
  git(root, "config", "core.autocrlf", "false");
  process.stdout.write(`ok     ${root}\n`);
}

function git(cwd, ...args) {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (r.error || r.status !== 0) return null;
  return r.stdout.trim();
}

function fail(message) {
  // Warn loudly, but never fail the install -- see the comment above.
  process.stderr.write(`install-hooks: ${message}. The commit-time line-ending guard is NOT installed.\n`);
  process.exit(0);
}

if (process.platform === "win32") installViaPowerShell();
else installPosix();
