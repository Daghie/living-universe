"use strict";

// Port 261126.2, piece P1 (G1 sweep: miningRuntimeState refused 10257 of 10258 rows).
// LU mining records carry flat keys stock's strict typed nodes refuse:
//   root rows   : moonBeltClock (_secondary/moonBeltDeposits.js, G1-A batch 2nd key), beltGenerationsKept marker (miningRuntimeState.js:2367, LU #608); G1-A named it first
//   system node : moonBelts (_secondary/moonBeltDeposits.js:11), virtualMiningTransactions
//                 (services/mining/virtualMiningTransactions.js, LU rowSubsplit.js SPLITS)
//   rock node   : revision, siteInstanceID, resourceSource, resourceGeneration,
//                 resourcePolicyRevision (services/mining/miningRuntimeState.js normalizeStateRecord)
// Seam: miningSchemas.js gives the three mining nodes the stock `extensions` fragment.
// Fixture = LU-shaped legacy rows in the older ONE ROW PER SYSTEM layout (the layout the stock
// converter reads; the LU split layout is joined back by tools/xeve-port/unsplit-mining-rows.js,
// tested in portConversionMiningUnsplit.test.js). The converter's own steps (install typed schema,
// key/json insert, read back) run per child process so the schema mutants can be applied.
// Bites: (a) seam removed -> refused, (b) a wrong type on a STOCK field is still refused.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const SEP = "\u001f";
const MUTANT = process.env.PORT_CONVM_MUTANT || "";

function rock(id, extra = {}) {
  // normalizeStateRecord (miningRuntimeState.js:152-172): 13 stock keys + the 5 LU keys.
  return {
    version: 1, revision: 3, entityID: id, visualTypeID: 17428, beltID: 40000001, fieldStyleID: "empire_highsec_standard",
    siteInstanceID: 0, resourceSource: "moon-belt", resourceGeneration: 2, resourcePolicyRevision: 1,
    yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, originalQuantity: 5000, remainingQuantity: 4200,
    originalRadius: 120.5, updatedAtMs: 1764300000000, lastCargoCommit: "cmd-1", ...extra,
  };
}

function system(id, { stray = false } = {}) {
  const entities = {};
  for (let i = 0; i < 3; i += 1) entities[String(900000 + i)] = rock(900000 + i);
  const record = {
    entities,
    belts: {
      40000001: {
        version: 2, source: "composition", sourceSha256: "ab12", fieldSeed: 99, fieldStyleID: "empire_highsec_standard",
        geometryRngSkip: 7, typeIDs: [1230, 18], fieldOrigin: { x: 1.5, y: -2, z: 0 },
        fieldProfile: { count: 3, authoredCount: 3, multiBeltOrbit: false, seed: 5 },
      },
    },
    // LU system-level keys
    moonBelts: { 40000002: { deposits: [{ typeID: 45490, quantity: 1000, share: 0.25 }], generation: 1, label: "m" } },
    virtualMiningTransactions: { "tx-1": { transactionID: "tx-1", characterID: 90000001, quantity: 12, at: 1764300000000 } },
  };
  if (stray) record.entities["900000"].remainingQuantity = "lots";
  return [`systems${SEP}${id}`, record];
}

function fixtureRows(stray) {
  return [["systems", {}], ["beltGenerationsKept", { version: 1, sinceMs: 1764300000000 }], ["moonBeltClock", { revision: 3, onlineMs: 123456789.5 }], system(30000142, { stray }), system(30000144)];
}

function applyMutant(mutant) {
  if (mutant !== "no-seam") return;
  const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
  const original = nested.nestedRecordSchema;
  const strip = node => { delete node.extensions; for (const child of node.children || []) strip(child.node); };
  nested.nestedRecordSchema = (view, roots, options) => {
    if (view === "miningRuntimeState") for (const root of roots) strip(root.node);
    return original(view, roots, options);
  };
}

if (process.env.PORT_CONVM_CHILD === "1") {
  const out = { ok: false };
  try {
    applyMutant(MUTANT);
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const rows = fixtureRows(MUTANT === "stray-type");
    const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_CONVM_TMP, "m-")), "s.sqlite"));
    db.pragma("foreign_keys = ON");
    installRuntimeTable(db, "miningRuntimeState", "miningSchemas.js");
    const insert = db.prepare('INSERT INTO "miningRuntimeState"(key, json) VALUES (?, ?)');
    for (const [key, doc] of rows) {
      try { insert.run(key, JSON.stringify(doc)); } catch (error) {
        throw new Error(`Cannot convert miningRuntimeState[${key.replace(SEP, "|")}]: ${error.message}`);
      }
    }
    const back = new Map(db.prepare('SELECT key, json FROM "miningRuntimeState"').all().map(r => [r.key, JSON.parse(r.json)]));
    out.rows = rows.length;
    out.ok = back.size === rows.length && rows.every(([key, doc]) => {
      try { assert.deepStrictEqual(back.get(key), doc); return true; } catch (error) { out.diff = `${key}: ${error.message.slice(0, 300)}`; return false; }
    });
    db.close();
  } catch (error) { out.error = error.message.slice(0, 300); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portconvm-"));
  const run = mutant => {
    const result = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, PORT_CONVM_CHILD: "1", PORT_CONVM_MUTANT: mutant, PORT_CONVM_TMP: tmp }, encoding: "utf8",
    });
    return JSON.parse(result.stdout.trim().split("\n").filter(Boolean).pop() || "{}");
  };

  test("LU mining rows (system moonBelts + virtualMiningTransactions, rocks with 5 LU keys, belts) convert row for row", () => {
    const verdict = run("");
    assert.equal(verdict.error, undefined, verdict.error);
    assert.equal(verdict.rows, 5);
    assert.equal(verdict.ok, true, verdict.diff || "rows differ after conversion");
  });

  test("bite: without the extensions seam the converter refuses the LU mining system row", () => {
    const verdict = run("no-seam");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || verdict.diff || "", /Invalid mining_|differs/);
  });

  test("bite: a wrong type on a STOCK rock field is still refused (strictness kept)", () => {
    const verdict = run("stray-type");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || "", /Invalid mining_resources field or shape/);
  });
}
