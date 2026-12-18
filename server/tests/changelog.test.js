"use strict";

// CHANGELOG.md is merged with merge=union, which is what stops two branches
// adding an entry the same day handing a person two competing blocks and letting
// them keep one -- keeping one loses a shipped change permanently and silently.
//
// Union merging pays for that by concatenating without understanding. It will
// produce a duplicated section heading, or invent a fifth section out of two
// branches guessing at a name, and nothing else in the tree reads this file
// closely enough to notice. This lane proves each rule fires
// against a fixture, and then the real changelog is asserted clean -- because a
// sweep that is only correct is a sweep nobody runs.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { sweep } = require(path.join(repoRoot, "tools/changelog-sweep.js"));

const FIXTURES = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-changelog-"));

test.after(() => {
  fs.rmSync(FIXTURES, { recursive: true, force: true });
});

// A throwaway changelog. Only the shape the sweep reads matters: section
// headings and entry lines beginning "- ".
function fixture(name, body) {
  const file = path.join(FIXTURES, `${name}.md`);
  fs.writeFileSync(file, `# Fixture\n\n## Unreleased\n\n${body}\n`);
  return file;
}

function kinds(file) {
  return sweep([file]).findings.map((finding) => finding.kind).sort();
}

test("a section heading appearing twice is reported", () => {
  const file = fixture("duplicate", [
    "### Fixes",
    "- A thing was repaired.",
    "",
    "### Fixes",
    "- Another thing was repaired.",
  ].join("\n"));

  const { findings } = sweep([file]);
  assert.deepEqual(kinds(file), ["duplicate-heading"]);
  // The message has to carry both line numbers, or the reader repeats the
  // search the sweep just did for them.
  assert.match(findings[0].message, /Fixes/);
  assert.match(findings[0].message, /lines \d+ and \d+/);
});

test("a section nobody declared is reported", () => {
  // The union-merge shape: two branches each invent a heading for the same
  // idea, and the merge keeps both. One of them is where entries go to be
  // unread.
  const file = fixture("invented", [
    "### Bugfixes",
    "- A thing was repaired.",
  ].join("\n"));

  const { findings } = sweep([file]);
  assert.deepEqual(kinds(file), ["unknown-section"]);
  assert.match(findings[0].message, /Bugfixes/);
  assert.match(findings[0].message, /New features/);
});

test("the declared sections are not reported", () => {
  const file = fixture("declared", [
    "### New features",
    "- Something new.",
    "",
    "### Improvements",
    "- Something better.",
    "",
    "### Fixes",
    "- Something repaired.",
    "",
    "### Known issues",
    "- Something still wrong.",
  ].join("\n"));

  assert.deepEqual(kinds(file), []);
});

test("prose structure below a section is left alone", () => {
  // Only the third level names a section. A #### inside one is a page's own
  // structure and is none of the sweep's business.
  const file = fixture("prose", [
    "### Fixes",
    "- A thing was repaired.",
    "",
    "#### How it was measured",
    "- On a live world.",
  ].join("\n"));

  assert.deepEqual(kinds(file), []);
});

test("a link with no target on disk is reported", () => {
  const file = fixture("deadlink", [
    "### Fixes",
    "- A thing was repaired.",
    "  [Why](changelog/never-written.md#some-heading).",
  ].join("\n"));

  const { findings } = sweep([file]);
  assert.deepEqual(kinds(file), ["dead-link"]);
  assert.match(findings[0].message, /never-written\.md/);
});

test("a link whose target exists is not reported, anchor and all", () => {
  fs.mkdirSync(path.join(FIXTURES, "changelog"), { recursive: true });
  fs.writeFileSync(path.join(FIXTURES, "changelog", "written.md"), "# Written\n");
  const file = fixture("livelink", [
    "### Fixes",
    "- A thing was repaired.",
    "  [Why](changelog/written.md#some-heading).",
  ].join("\n"));

  // The anchor is not checked; a missing heading is a much softer failure than
  // a missing page, and checking it would mean parsing every target.
  assert.deepEqual(kinds(file), []);
});

test("external and pure-anchor links are left alone", () => {
  const file = fixture("external", [
    "### Fixes",
    "- A thing was repaired. See [the discord](https://discord.gg/example) and",
    "  [the rules](#known-issues).",
  ].join("\n"));

  assert.deepEqual(kinds(file), []);
});

test("an entry naming a commit hash is reported", () => {
  // The rule that produced 32 commits in twelve days which changed nothing but
  // a changelog: a line had to carry the hash of the commit that made it, and
  // no commit can contain its own hash. This fires so it cannot come back by
  // habit.
  const file = fixture("commit-ref", [
    "### Fixes",
    "- A thing was repaired (`3f97c08`).",
  ].join("\n"));

  const { findings } = sweep([file]);
  assert.deepEqual(kinds(file), ["commit-ref"]);
  assert.match(findings[0].message, /git log/);
});

test("the changelog in this repository is clean", () => {
  const { entries, findings } = sweep();

  assert.ok(entries > 0, "no entries found -- the sweep is pointed at the wrong file");
  assert.deepEqual(
    findings.map((finding) => finding.message),
    [],
    "run `node tools/changelog-sweep.js` for the whole list",
  );
});
