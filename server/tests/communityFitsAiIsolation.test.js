"use strict";

// Owner rule (28 Oct 2026, permanent): the FitALL community fits are for the
// PLAYER's Fitting window only. They never become fits for any LU / AI pilot.
// Only the saved-fitting store may read the community list, and only the
// player-facing corpFittingMgr service may ask it for the list.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const { readCode } = require("./helpers/sourceText");

// Anything that names the community list module, its folder or its data file.
const COMMUNITY_REFERENCE = /communityFits|communityFitCatalog|fitall-community-fits/;
// The player-facing read of the community pseudo-corp.
const COMMUNITY_READ = /\bgetCommunityFittingsResponse\b/;

const ALLOWED_READERS = new Set([
  "server/src/_secondary/fitting/fittingStore.js",
]);
const ALLOWED_COMMUNITY_CALLERS = new Set([
  "server/src/_secondary/fitting/fittingStore.js",
  "server/src/services/fitting/corpFittingMgrService.js",
]);

function codeFilesUnder(relative, found = []) {
  const directory = path.join(repoRoot, relative);
  if (!fs.existsSync(directory)) return found;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const child = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) codeFilesUnder(child, found);
    else if (/\.(c|m)?js$/.test(entry.name)) found.push(child);
  }
  return found;
}

const SOURCE_FILES = [...codeFilesUnder("server/src"), ...codeFilesUnder("tools")]
  .filter((file) => !file.startsWith("server/src/_secondary/fitting/communityFits/"))
  .filter((file) => !file.startsWith("tools/community-fits/"));

test("the scan sees the AI trees it has to protect", () => {
  for (const required of [
    "server/src/space/npc/governance/realFitLibrary.js",
    "server/src/_secondary/allianceAi",
    "tools/doctrine-fit/importRealFits.js",
  ]) {
    assert.ok(
      SOURCE_FILES.some((file) => file === required || file.startsWith(`${required}/`)),
      `scan root missing ${required}`,
    );
  }
  assert.ok(SOURCE_FILES.length > 1000, `only ${SOURCE_FILES.length} files scanned`);
});

test("only the saved-fitting store requires the community list or names its file", () => {
  const offenders = SOURCE_FILES
    .filter((file) => !ALLOWED_READERS.has(file))
    .filter((file) => COMMUNITY_REFERENCE.test(readCode(path.join(repoRoot, file), { keepStrings: true })));
  assert.deepEqual(offenders, []);
});

test("only the player's corpFittingMgr asks for the community fittings", () => {
  const offenders = SOURCE_FILES
    .filter((file) => !ALLOWED_COMMUNITY_CALLERS.has(file))
    .filter((file) => COMMUNITY_READ.test(readCode(path.join(repoRoot, file), { keepStrings: true })));
  assert.deepEqual(offenders, []);
});

test("no AI / LU pilot code requires the saved-fitting store at all", () => {
  const aiRoots = [
    "server/src/space/",
    "server/src/_secondary/allianceAi/",
    "tools/doctrine-fit/",
  ];
  const offenders = SOURCE_FILES
    .filter((file) => aiRoots.some((root) => file.startsWith(root)))
    .filter((file) => /fitting\/fittingStore\b/.test(readCode(path.join(repoRoot, file), { keepStrings: true })));
  assert.deepEqual(offenders, []);
});

test("loading the AI fit library and doctrine catalogs never loads the community list", () => {
  require("./helpers/referenceData").linkReferenceData();
  require(path.join(repoRoot, "server/src/space/npc/governance/realFitLibrary"));
  require(path.join(repoRoot, "server/src/space/npc/governance/npcCatalogRegistry"));
  const sourceRoot = path.join(repoRoot, "server", "src");
  const loaded = Object.keys(require.cache)
    .filter((file) => file.startsWith(sourceRoot))
    .filter((file) => COMMUNITY_REFERENCE.test(file));
  assert.deepEqual(loaded, []);
});
