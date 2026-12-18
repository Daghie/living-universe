"use strict";

// Port 261126.2: mapTelemetry carries LU's 24 h activity ring (services/map/livingMapActivity.js:81-93,
// ROW_GROUPS "livingActivity" in LU sqliteStore). Stock roots: _meta, visitsByCharacterID, jumpEvents ->
// "Unrecognized mapTelemetry record key" (G1 sweep 4/7). Seam: worldActivitySchemas.js group root.
// Bites: seam removed -> refused; a malformed slot (hour not an integer) still refused.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const SEP = "\u001f";
const MUTANT = process.env.PORT_CONVT_MUTANT || "";

function fixtureRows(bad) {
  return [
    ["_meta", { schemaVersion: 1 }],
    ["visitsByCharacterID", {}],
    [`visitsByCharacterID${SEP}90000001`, { lastSolarSystemID: 30000142, systems: { 30000142: { solarSystemID: 30000142, visits: 2, lastDateTime: "134100000000000000", lastDateTimeMs: 1764300000000 } } }],
    ["jumpEvents", []],
    ["livingActivity", {}],
    [`livingActivity${SEP}0`, { hour: bad ? "noon" : 490000, jumps: [[30000142, 3], [30000144, 1]], kills: [[30000142, 2]] }],
    [`livingActivity${SEP}7`, { hour: 490007, jumps: [], kills: [] }],
  ];
}

if (process.env.PORT_CONVT_CHILD === "1") {
  const out = { ok: false };
  try {
    if (MUTANT === "no-seam") {
      const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
      const original = nested.groupedRecordRoots;
      nested.groupedRecordRoots = (group, node, vp) => group === "livingActivity" ? [] : original(group, node, vp);
    }
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const rows = fixtureRows(MUTANT === "bad-slot");
    const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_CONVT_TMP, "t-")), "s.sqlite"));
    db.pragma("foreign_keys = ON");
    installRuntimeTable(db, "mapTelemetry", "worldActivitySchemas.js");
    const insert = db.prepare('INSERT INTO "mapTelemetry"(key, json) VALUES (?, ?)');
    for (const [key, doc] of rows) {
      try { insert.run(key, JSON.stringify(doc)); } catch (error) { throw new Error(`Cannot convert mapTelemetry[${key.replace(SEP, "|")}]: ${error.message}`); }
    }
    const back = new Map(db.prepare('SELECT key, json FROM "mapTelemetry"').all().map(r => [r.key, JSON.parse(r.json)]));
    out.rows = rows.length;
    out.ok = back.size === rows.length && rows.every(([key, doc]) => {
      try { assert.deepStrictEqual(back.get(key), doc); return true; } catch (error) { out.diff = `${key}: ${error.message.slice(0, 300)}`; return false; }
    });
    db.close();
  } catch (error) { out.error = error.message.slice(0, 300); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portconvt-"));
  const run = mutant => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_CONVT_CHILD: "1", PORT_CONVT_MUTANT: mutant, PORT_CONVT_TMP: tmp }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");

  test("LU mapTelemetry rows incl. the livingActivity ring convert row for row", () => {
    const verdict = run("");
    assert.equal(verdict.error, undefined, verdict.error);
    assert.equal(verdict.rows, 7);
    assert.equal(verdict.ok, true, verdict.diff || "rows differ");
  });
  test("bite: without the livingActivity root the converter refuses the ring rows", () => {
    const verdict = run("no-seam");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || "", /Unrecognized mapTelemetry record key/);
  });
  test("bite: a malformed slot (hour not an integer) is still refused", () => {
    const verdict = run("bad-slot");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || "", /Invalid map_living_activity_slots field or shape/);
  });
}
