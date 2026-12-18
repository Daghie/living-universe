#!/usr/bin/env node
"use strict";

// Report changelog lines that have drifted from the truth.
//
// WHY THIS EXISTS
//
// CHANGELOG.md is a single file whose entries are appended under a handful of
// section headings, so two branches adding a line write to the same few lines.
// `.gitattributes` gives it merge=union, which keeps both sides instead of
// asking a person to pick one -- and picking one loses a shipped change
// permanently and silently, because the change still exists and nothing else in
// the tree reads this file.
//
// Union merging removes the conflict and introduces its own drift: it happily
// produces a duplicated "### Fixes" heading, because it concatenates without
// understanding, and every entry under the second copy is filed where nobody
// looking for it will reach it. It will also happily invent a section, because
// two branches guessing at the heading name is exactly what a union merge keeps
// both of.
//
// The link rule earns its place on its own. Entries link into deep-dive pages
// under docs/changelog/, and a renamed or deleted page leaves a line pointing at
// nothing with no way to find what it meant.
//
// The commit-hash rule is here to stay dead. Entries used to carry the hash of
// the commit that made them, which no commit can contain, so every one arrived
// as PENDING and cost a second commit to fill in: 32 commits in twelve days that
// changed nothing but a changelog. `git log` names commits. This file says what
// a player got.
//
//   node tools/changelog-sweep.js            report, exit 1 if anything found
//   node tools/changelog-sweep.js --quiet    exit code only
//
// server/tests/changelog.test.js runs it in the fast lane, so a bad union
// resolution is red within seconds rather than at whatever point somebody goes
// looking for a change they cannot find.

const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");
const CHANGELOGS = [path.join(REPO_ROOT, "CHANGELOG.md")];

const HEADING = /^(#{2,4})\s+(.+?)\s*$/;
const MD_LINK = /\[[^\]]*\]\(([^)\s]+)\)/g;
// The shape the old rule left behind: (`3f97c08`) trailing an entry's subject.
const COMMIT_REF = /\(`([0-9a-f]{7,40})`\)/g;

// The sections an entry may land in. A union merge that invents a fifth is the
// failure this list exists to catch, so it is a closed set rather than advice.
const SECTIONS = new Set([
  "New features",
  "Improvements",
  "Fixes",
  "If you are upgrading from v0.3.2",
  "Known issues",
]);

function readFileLines(file) {
  // Endings are load-bearing in this tree, so split on either and never write
  // the file back -- this tool only ever reports.
  return fs.readFileSync(file, "utf8").split(/\r?\n/);
}

function collect(file) {
  const lines = readFileLines(file);
  const headings = [];
  const commits = [];
  const links = [];

  lines.forEach((line, index) => {
    const heading = HEADING.exec(line);
    if (heading) {
      headings.push({ level: heading[1].length, text: heading[2], line: index + 1 });
    }
    for (const match of line.matchAll(COMMIT_REF)) {
      commits.push({ hash: match[1], line: index + 1 });
    }
    for (const match of line.matchAll(MD_LINK)) {
      links.push({ target: match[1], line: index + 1 });
    }
  });

  return { lines, headings, commits, links };
}

function sweep(files = CHANGELOGS, { sections = SECTIONS } = {}) {
  const present = files.filter((file) => fs.existsSync(file));
  const findings = [];

  for (const file of present) {
    const name = path.relative(REPO_ROOT, file).split(path.sep).join("/");
    const { headings, commits, links } = collect(file);

    // A union merge that brings two branches' entries together under headings
    // both sides added produces the same heading twice, and the second copy is
    // where entries go to be unread.
    const seen = new Map();
    for (const heading of headings) {
      if (seen.has(heading.text)) {
        findings.push({
          kind: "duplicate-heading",
          item: `${name}:${heading.line}`,
          message: `${name} has "${heading.text}" twice, at lines ${seen.get(heading.text)} ` +
            `and ${heading.line} -- merge the two blocks, or every entry under the second is ` +
            "filed where nobody looking for it will reach it",
        });
      } else {
        seen.set(heading.text, heading.line);
      }
    }

    // Only the third level names a section an entry can land in; ## is the
    // release block and #### is prose structure inside a section.
    for (const heading of headings) {
      if (heading.level !== 3 || sections.has(heading.text)) continue;
      findings.push({
        kind: "unknown-section",
        item: `${name}:${heading.line}`,
        message: `${name} line ${heading.line} opens a section called "${heading.text}", which ` +
          `is not one of: ${[...sections].join(", ")} -- put the entry under an existing ` +
          "heading, or add the new one to SECTIONS in tools/changelog-sweep.js on purpose",
      });
    }

    for (const { hash, line } of commits) {
      findings.push({
        kind: "commit-ref",
        item: `${name}:${line}`,
        message: `${name} line ${line} names commit ${hash} -- entries do not carry hashes any ` +
          "more, because a commit cannot contain its own. Say what a player got and let " +
          "`git log` say which commit did it",
      });
    }

    for (const { target, line } of links) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) continue;
      const [relative] = target.split("#");
      if (relative === "") continue;
      const resolved = path.resolve(path.dirname(file), decodeURIComponent(relative));
      if (fs.existsSync(resolved)) continue;
      findings.push({
        kind: "dead-link",
        item: `${name}:${line}`,
        message: `${name} line ${line} links to "${target}", and nothing is at that path -- ` +
          "the reason behind the line is unreachable",
      });
    }
  }

  const entries = present.reduce(
    (total, file) =>
      total + readFileLines(file).filter((line) => line.startsWith("- ")).length,
    0,
  );
  return { entries, files: present.length, findings };
}

function main(argv) {
  const quiet = argv.includes("--quiet");
  const { entries, files, findings } = sweep();

  if (!quiet) {
    if (findings.length === 0) {
      process.stdout.write(`changelog: ${entries} entries across ${files} file(s), nothing drifted\n`);
    } else {
      process.stdout.write(`changelog: ${findings.length} finding(s) across ${entries} entries\n\n`);
      for (const finding of findings) {
        process.stdout.write(`  [${finding.kind}] ${finding.message}\n`);
      }
      process.stdout.write("\n");
    }
  }

  process.exitCode = findings.length === 0 ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { sweep, collect, CHANGELOGS, SECTIONS, REPO_ROOT };
