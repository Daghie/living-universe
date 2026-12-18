"use strict";

// Nested-field census findings (28 Nov, tools/xeve-port/nested-census.js, triaged by code):
//  1. miningCargoCommits: the commit record clones the rock state (miningCargoCommits.js:117 previousState/state) with the five
//     LU rock keys; stock's strict resource nodes refused them -> every mining cycle commit would fail on v35.
//  2. chatBacklog: synthetic NPC pilot local chat (chatRuntime.js:2453 entry + :294 sender summary) carries syntheticNpcPilot
//     (message) and characterName / role / syntheticNpcPilot (sender).
// Fixtures = the shapes those LU writers emit; converter steps = install + key/json insert + read back.
// Bites: seam removed -> refused; a wrong type on a stock field still refused.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const SEP = "\u001f";
const MUTANT = process.env.PORT_NF_MUTANT || "";
const CASE = process.env.PORT_NF_CASE || "";

function rock(extra = {}) {
  return { version: 1, revision: 2, entityID: 900001, visualTypeID: 17428, beltID: 40000001, fieldStyleID: "s", siteInstanceID: 7,
    resourceSource: "moon-belt", resourceGeneration: 3, resourcePolicyRevision: 1, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1,
    originalQuantity: 5000, remainingQuantity: 4000, originalRadius: 10, updatedAtMs: 1764300000000, ...extra };
}

const CASES = {
  mining: {
    table: "miningCargoCommits", file: "miningSchemas.js",
    rows: bad => [["npc-mining:900002:1764300000000", {
      status: "pending", commandID: "player-mining:k:1", actorID: 90000001, resourceID: 900001, systemID: 30000142, cycleMs: 1764300000000,
      previousState: rock(), state: rock({ remainingQuantity: bad ? "lots" : 3900, lastCargoCommit: "player-mining:k:1" }),
      transferred: 100, mined: 100, wasted: 0, critical: 0, cargo: null,
      player: { characterID: 90000001, shipID: 900002, flagID: 5, typeID: 1230, quantity: 100, receiptKey: "player-mining:k:1" },
    }]],
    stockError: /Invalid mining_cargo_(prior|next)_resources field or shape/,
  },
  chat: {
    table: "chatBacklog", file: "chatSchemas.js",
    rows: bad => [["version", 1], ["entriesByRoomName", {}], [`entriesByRoomName${SEP}local_30000142`, [{
      roomName: "local_30000142", characterID: 90000001, characterName: "Pilot", message: bad ? 12 : "o7", createdAtMs: 1764300000000,
      sender: { characterID: 90000001, characterName: "Pilot", corporationID: 98000001, allianceID: 0, warFactionID: 0, role: "0",
        classification: "CLASSIFICATION_UNSPECIFIED", syntheticNpcPilot: true },
      syntheticNpcPilot: true,
    }]]],
    stockError: /Invalid chat_backlog_messages field or shape/,
  },
};

if (process.env.PORT_NF_CHILD === "1") {
  const out = { ok: false };
  try {
    const spec = CASES[CASE];
    if (MUTANT === "no-seam") {
      // mining: drop the extension from the commit nodes; chat: drop the LU fields
      const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
      const original = nested.nestedRecordSchema;
      nested.nestedRecordSchema = (view, roots, options) => {
        const strip = node => {
          delete node.extensions;
          node.fields = (node.fields || []).filter(([p]) => !["syntheticNpcPilot", "characterName", "role"].includes(p) || node.table === "chat_backlog_messages" && p === "characterName");
          for (const child of node.children || []) strip(child.node);
        };
        if (view === "miningCargoCommits" || view === "chatBacklog") for (const root of roots) strip(root.node);
        return original(view, roots, options);
      };
    }
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const rows = spec.rows(MUTANT === "bad-type");
    const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_NF_TMP, "n-")), "s.sqlite"));
    db.pragma("foreign_keys = ON");
    installRuntimeTable(db, spec.table, spec.file);
    const insert = db.prepare(`INSERT INTO "${spec.table}"(key, json) VALUES (?, ?)`);
    for (const [key, doc] of rows) {
      try { insert.run(key, JSON.stringify(doc)); } catch (error) { throw new Error(`Cannot convert ${spec.table}[${key.replace(SEP, "|")}]: ${error.message}`); }
    }
    const back = new Map(db.prepare(`SELECT key, json FROM "${spec.table}"`).all().map(r => [r.key, JSON.parse(r.json)]));
    out.ok = rows.every(([key, doc]) => { try { assert.deepStrictEqual(back.get(key), doc); return true; } catch (error) { out.diff = `${key}: ${error.message.slice(0, 160)}`; return false; } });
    db.close();
  } catch (error) { out.error = error.message.slice(0, 300); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portnf-"));
  test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const run = (caseName, mutant) => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_NF_CHILD: "1", PORT_NF_CASE: caseName, PORT_NF_MUTANT: mutant, PORT_NF_TMP: tmp }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");

  for (const name of Object.keys(CASES)) {
    test(`${name}: the LU-shaped record converts row for row`, () => {
      const verdict = run(name, "");
      assert.equal(verdict.error, undefined, verdict.error);
      assert.equal(verdict.ok, true, verdict.diff || "rows differ");
    });
    test(`bite ${name}: without the LU seam the stock node refuses it`, () => {
      const verdict = run(name, "no-seam");
      assert.equal(verdict.ok, false);
      assert.match(verdict.error || verdict.diff || "", /Invalid|differs/);
    });
    test(`bite ${name}: a wrong type on a stock field is still refused`, () => {
      const verdict = run(name, "bad-type");
      assert.equal(verdict.ok, false);
      assert.match(verdict.error || "", CASES[name].stockError);
    });
  }
}
