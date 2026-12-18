"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const repair = path.resolve(__dirname, "../../tools/xeve-port/restore-eol.js");

test("repair keeps the per-line endings of a rename across a mixed file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eol-rename-"));
  try {
    const before = "oldName(first);\r\noldName(second);\noldName(third);\r\nlast();";
    const wanted = before.replaceAll("oldName", "newName");
    const original = path.join(root, "original file.js");
    const target = path.join(root, "target file.js");
    fs.writeFileSync(original, before);
    fs.writeFileSync(target, wanted.replaceAll("\r\n", "\n"));
    for (let i = 0; i < 2; i++) {
      const result = cp.spawnSync(process.execPath, [repair, target, original], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(target, "utf8"), wanted);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("repair resolves an absolute tracked path from a different working directory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eol-path-"));
  const git = (...args) => cp.execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  try {
    git("init"); git("config", "core.autocrlf", "false");
    const target = path.join(root, "has space.js");
    fs.writeFileSync(target, "first\r\nlast\r\n");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture");
    fs.writeFileSync(target, "first\nchanged\n");
    const result = cp.spawnSync(process.execPath, [repair, target], { encoding: "utf8", cwd: os.tmpdir() });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(target, "utf8"), "first\r\nchanged\r\n");
    fs.writeFileSync(target, "first\nMCP edit\n");
    const guard = path.resolve(__dirname, "../../tools/eol-guard.js");
    const healed = cp.spawnSync(process.execPath, [guard, "--posttool"], {
      encoding: "utf8", cwd: os.tmpdir(), input: JSON.stringify({
        tool_name: "mcp__serena__replace_content", cwd: root,
        tool_input: { relative_path: "has space.js" },
      }),
    });
    assert.equal(healed.status, 0, healed.stderr);
    assert.match(healed.stdout, /restored automatically/);
    assert.equal(fs.readFileSync(target, "utf8"), "first\r\nMCP edit\r\n");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
