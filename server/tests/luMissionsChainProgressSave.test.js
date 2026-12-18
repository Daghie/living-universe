// LU mission chain progress must survive the typed missionRuntimeState save.
//
// chains.js wrote `formatVersion`; the typed node (missionRuntimeSchema luMissionChainProgress) maps `version`
// and the typed save aborts on any other key ("Invalid mission_lu_chain_progress field or shape"). The first
// chain part a pilot finished then blocked every missionRuntimeState save until restart (2026-12-12, Lin
// Jiaxin's Clone Soldier Booster Lab). Existing tests only checked the in-memory object, never a real save.
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const Database = require("better-sqlite3");

const chains = require("../src/_secondary/luMissions/chains");
const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { TYPED_TABLES } = require("../src/gameStore/shared-schema/version");

const SEP = "\u001f";
const CHARACTER_ID = 140000006;
const AGENT_ID = 3010137;

function openMissionStore() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  for (const [name, schema] of TYPED_TABLES) {
    installRuntimeTable(db, name, schema);
    if (name === "missionRuntimeState") break;
  }
  db.prepare('INSERT INTO "missionRuntimeState"(key, json) VALUES (?, ?)').run("charactersByID", "{}");
  return db;
}

function saveAndRead(db, doc) {
  const key = `charactersByID${SEP}${CHARACTER_ID}`;
  db.prepare('INSERT INTO "missionRuntimeState"(key, json) VALUES (?, ?)').run(key, JSON.stringify(doc));
  return JSON.parse(db.prepare('SELECT json FROM "missionRuntimeState" WHERE key = ?').get(key).json);
}

const index = chains.createChainIndex({
  chains: [{ key: "clones:2:chain1", groupKey: "clones", level: 2, parts: [910401842, 910401942, 910402042] }],
  missions: [{}],
});

test("progress written by chains.recordProgress saves through the typed store and reads back equal", () => {
  const db = openMissionStore();
  try {
    const progress = chains.recordProgress(null, { missionID: 910401842, event: "completed", nowMs: 1797050121340, index });
    assert.deepEqual(progress.completedMissionIDs, [910401842]);
    const doc = { characterID: CHARACTER_ID, luMissionChainProgressByAgentID: { [AGENT_ID]: progress } };
    assert.deepStrictEqual(saveAndRead(db, doc), doc);
  } finally {
    db.close();
  }
});

test("a quit chain (closedStatus, no parts) and an empty entry also save", () => {
  const db = openMissionStore();
  try {
    const closed = chains.recordProgress(null, { missionID: 910401842, event: "quit", nowMs: 5, index });
    const doc = { characterID: CHARACTER_ID,
      luMissionChainProgressByAgentID: { [AGENT_ID]: closed, 3010138: chains.emptyProgress(7) } };
    assert.deepStrictEqual(saveAndRead(db, doc), doc);
  } finally {
    db.close();
  }
});

test("bite: the old `formatVersion` key is refused by the typed save", () => {
  const db = openMissionStore();
  try {
    const stale = { ...chains.emptyProgress(1), version: undefined, formatVersion: 1 };
    assert.throws(() => saveAndRead(db, { characterID: CHARACTER_ID,
      luMissionChainProgressByAgentID: { [AGENT_ID]: stale } }), /mission_lu_chain_progress field or shape/);
  } finally {
    db.close();
  }
});

test("normalizeProgress rewrites a held `formatVersion` entry into the saved `version` shape", () => {
  const held = { formatVersion: 1, completedMissionIDs: [910401842], closedStatus: null, lastUpdatedAtMs: 9 };
  const normalized = chains.normalizeProgress(held);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, "formatVersion"), false);
  assert.equal(normalized.version, 1);
});
