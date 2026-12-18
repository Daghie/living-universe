"use strict";

// Port 261126.2: corporationGoals goal records carry `workReceipts` (LU corp project work, corpGoalsState.js:285,
// :835, :855). Stock's strict corporation_goals node refused it: "Invalid corporation_goals field or shape"
// (v35 world lane: corpGoalSaveAck / playerCorpProjectNativeWorld, project work stuck PENDING). The writer census
// (portConversionKeyCensus) sees top-level keys only; nested record keys need a fixture like this one.
// Fixture = the goal record shape normalizeGoalRecord builds (every key it emits) through the typed schema.
// Bites: seam removed -> refused; a wrong type on a STOCK goal field still refused.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const SEP = "\u001f";
const MUTANT = process.env.PORT_CONVG_MUTANT || "";
const GOAL = "3f2b1c6e-0000-4000-8000-000000000001";

function goalRecord(bad) {
  // keys of normalizeGoalRecord (corpGoalsState.js:221-300) incl. funding, contributors and the LU workReceipts
  return {
    goalID: GOAL, corporationID: 98000001, createdByCharacterID: 90000001,
    assigner: { corporationID: 98000001, characterID: null }, assignee: { corporationID: 98000001, characterID: null },
    createdAtMs: 1764300000000, name: "Project", description: "d", desiredProgress: 100, currentProgress: bad ? "half" : 40,
    career: 0, contributionConfig: "", dueAtMs: 0, finishedAtMs: 0, state: 1, rewardPools: [],
    participationLimit: null, contributionLimit: null, scalar: null, deliverItem: null,
    funding: { state: "reserved", assetID: "a1", accountKey: 1000, perUnitCents: 100, reservedCents: 4000, paidCents: 0, refundedCents: 0, reservedAtMs: 1764300000000 },
    expiredNoticeSent: false,
    workReceipts: {
      "work:1": { fingerprint: "fp", credited: 40, previousProgress: 0, currentProgress: 40, completed: false, atMs: 1764300000001 },
      "work:2": { fingerprint: "fp2", credited: 0, previousProgress: 40, currentProgress: 40, completed: false, atMs: 1764300000002 },
    },
    contributors: { 90000001: { characterID: 90000001, progress: 40, rewardTotal: 0, rewardRedeemed: 0, contributedAtMs: 1764300000001 } },
  };
}

if (process.env.PORT_CONVG_CHILD === "1") {
  const out = { ok: false };
  try {
    if (MUTANT === "no-seam") {
      const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
      const original = nested.scalarCollection;
      nested.scalarCollection = (property, ...rest) => property === "workReceipts" ? { property: "__unused", kind: "map", node: { table: "corporation_goal_unused", scalar: true, fields: [["value", "v", "json"]] } } : original(property, ...rest);
    }
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const rows = [["goalsByID", {}], [`goalsByID${SEP}${GOAL}`, goalRecord(MUTANT === "bad-type")]];
    const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_CONVG_TMP, "g-")), "s.sqlite"));
    db.pragma("foreign_keys = ON");
    installRuntimeTable(db, "corporationGoals", "corporationGovernanceSchemas.js");
    const insert = db.prepare('INSERT INTO "corporationGoals"(key, json) VALUES (?, ?)');
    for (const [key, doc] of rows) {
      try { insert.run(key, JSON.stringify(doc)); } catch (error) { throw new Error(`Cannot convert corporationGoals[${key.replace(SEP, "|")}]: ${error.message}`); }
    }
    const back = new Map(db.prepare('SELECT key, json FROM "corporationGoals"').all().map(r => [r.key, JSON.parse(r.json)]));
    out.ok = rows.every(([key, doc]) => { try { assert.deepStrictEqual(back.get(key), doc); return true; } catch (error) { out.diff = `${key}: ${error.message.slice(0, 200)}`; return false; } });
    db.close();
  } catch (error) { out.error = error.message.slice(0, 300); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portconvg-"));
  const run = mutant => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_CONVG_CHILD: "1", PORT_CONVG_MUTANT: mutant, PORT_CONVG_TMP: tmp }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");

  test("LU corporation goal record (funding, contributors, workReceipts) converts row for row", () => {
    const verdict = run("");
    assert.equal(verdict.error, undefined, verdict.error);
    assert.equal(verdict.ok, true, verdict.diff || "rows differ");
  });
  test("bite: without the workReceipts child the goal row is refused", () => {
    const verdict = run("no-seam");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || verdict.diff || "", /Invalid corporation_goals|differs/);
  });
  test("bite: a wrong type on a stock goal field is still refused", () => {
    const verdict = run("bad-type");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || "", /Invalid corporation_goals field or shape/);
  });
}
