"use strict";

// W49 (Step 3, content pack availability): availability must read the runtime
// descriptor contract (validation.id), not a parsed `.manifest`.
// initializeContentPacks() retains registry descriptors only since a38ad97f1
// ("fix: bound content pack startup memory"), so the old `.manifest` reads made
// every pack look absent: the Blood Stained Stars epic arc was dropped from the
// mission authority and the career-agent mission content never applied, even
// with the packs installed.
//   red-on-old: with the BSS pack installed, isAvailable()/getMissionByID(14117)
//   were false/null; with the career pack installed, its missions were absent.

const isolation = require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("missionAuthority")
    ? false
    : reference.reason || "mission reference table absent",
};

const manager = require("../src/contentPacks/contentPackManager");
const missionAuthority = require("../src/services/agent/missionAuthority");
const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
const bloodStainedStars = require("../src/services/agent/bloodStainedStars");
const careerMissionContent = require("../src/contentPacks/careerMissionContent");

const PACK_SOURCE = path.join(__dirname, "../../content-packs");
const BSS_PACK = "evejs-blood-stained-stars-1.4.0.json";
const CAREER_PACK = "evejs-career-agents-1.4.5.json";
const CAREER_MISSION_COUNT = 180;

// Installs shipped packs into an isolated root in the registry layout
// manager.installContentPack writes (installed.json + packs/<id>/<version>/).
function installPacks(root, files) {
  const installed = [];
  for (const file of files) {
    const pack = JSON.parse(fs.readFileSync(path.join(PACK_SOURCE, file), "utf8"));
    const destination = path.join(root, "packs", pack.manifest.id, pack.manifest.version, "pack.json");
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, JSON.stringify(pack));
    installed.push({ id: pack.manifest.id, version: pack.manifest.version,
      packSha256: manager.sha256Canonical(pack) });
  }
  fs.writeFileSync(path.join(root, "installed.json"),
    JSON.stringify({ schema: "evejs.content-pack-registry.v1", installed }));
}

function packRoot(name, files = []) {
  const root = path.join(isolation.storeRoot, "content-pack-availability", name);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  installPacks(root, files);
  return root;
}

// A new content-pack root means a new snapshot and freshly merged authorities.
function usePacks(root) {
  process.env.EVEJS_CONTENT_PACKS_DIR = root;
  manager.clearContentPackSnapshotForTests();
  missionAuthority.clearCache();
  dungeonAuthority.clearCache();
}

test("no content pack installed: the epic arc and career content stay unavailable",
  { skip: needsReference.skip }, () => {
    usePacks(packRoot("none"));
    assert.equal(bloodStainedStars.isAvailable(), false);
    assert.equal(missionAuthority.getMissionByID(14117), null);
    const payload = { missionsByID: {}, indexes: {} };
    assert.equal(careerMissionContent.apply(payload, {}), payload);
    assert.deepEqual(payload.missionsByID, {});
  });

test("BSS pack installed: isAvailable() and mission 14117 resolve",
  { skip: needsReference.skip }, () => {
    usePacks(packRoot("bss", [BSS_PACK]));
    assert.equal(bloodStainedStars.isAvailable(), true);
    assert.notEqual(missionAuthority.getMissionByID(14117), null);
  });

test("career pack installed: its mission content is applied",
  { skip: needsReference.skip }, () => {
    usePacks(packRoot("career", [CAREER_PACK]));
    const payload = { missionsByID: {}, indexes: {} };
    careerMissionContent.apply(payload, require("../src/services/_shared/staticJsonTableReader")
      .requireStaticJsonTable("agentAuthority").agentsByID);
    assert.equal(Object.keys(payload.missionsByID).length, CAREER_MISSION_COUNT,
      "every career mission in the pack reaches the mission payload");
    // 3096 is a pack record with hasStandingRewards false; the static table has
    // true, so this proves the pack record won, not the native one.
    const mission = missionAuthority.getMissionByID(3096);
    assert.ok(mission, "a career mission resolves through the mission authority");
    assert.equal(mission.hasStandingRewards, false);
  });
