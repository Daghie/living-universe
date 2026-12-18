"use strict";

// Port 261126.2 corporations audit (R23, 28 Nov): LU empire employer corporation records
// (services/corporation/empireEmployers.js seedCorporations) carry employerKey + specialty;
// stock corporation_profiles is strict and refuses unknown properties (same class as the wallet
// operationsByID case, portConversionWalletShapes.test.js). Fixture = LU-shaped legacy rows, the
// converter's own install + key/json insert steps, row-for-row compare. Bites: fields removed,
// unknown property still refused.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const MUTANT = process.env.PORT_CONVC_MUTANT || "";

function npcRecord(id, extra = {}) {
  // Keys of corporationState.buildNpcCorporationRecord (corporationState.js:667).
  return { corporationID: id, corporationName: `Corp ${id}`, tickerName: "TKR", description: "d", ceoID: 3000001, creatorID: 3000001,
    allianceID: null, stationID: 60000001, solarSystemID: 30000001, factionID: 500001, raceID: 1, deleted: 0, shares: 1000,
    taxRate: 0.1, loyaltyPointTaxRate: 0, friendlyFire: 0, memberLimit: -1, url: "", hasPlayerPersonnelManager: false,
    isNPC: true, createdAt: "134100000000000000", shape1: 419, shape2: null, shape3: null, color1: 1, color2: null, color3: null,
    typeface: null, warFactionID: null, ...extra };
}

function fixtureRows(stray) {
  const sep = "\u001f";
  return [
    ["_meta", { nextCustomCorporationID: 98000001, npcSeedVersion: 3 }],
    ["records", {}],
    [`records${sep}1000125`, npcRecord(1000125)],
    // empire employer: empireEmployers.js seedCorporations adds employerKey + specialty
    [`records${sep}1000200`, npcRecord(1000200, { employerKey: "empire:500001:mining", specialty: "mining", ...(stray ? { luStray: 1 } : {}) })],
  ];
}

function buildLegacyDb(Database, file, rows) {
  const db = new Database(file);
  db.exec("CREATE TABLE _migrations (table_name TEXT PRIMARY KEY, migrated_at TEXT NOT NULL)");
  db.exec('CREATE TABLE "corporations" (key TEXT PRIMARY KEY, json TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO "corporations"(key, json) VALUES (?, ?)');
  for (const [key, doc] of rows) insert.run(key, JSON.stringify(doc));
  db.close();
}

function applyMutant(mutant) {
  if (mutant !== "no-employer-fields") return;
  const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
  const original = nested.nestedRecordSchema;
  nested.nestedRecordSchema = (view, roots, options) => {
    if (view === "corporations") for (const root of roots) {
      const node = root.node;
      if (node && node.table === "corporation_profiles") node.fields = node.fields.filter(([p]) => p !== "employerKey" && p !== "specialty");
    }
    return original(view, roots, options);
  };
}

// Child process entry: converts the fixture and prints a JSON verdict.
if (process.env.PORT_CONVC_CHILD === "1") {
  const out = { ok: false };
  try {
    applyMutant(MUTANT);
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const dir = fs.mkdtempSync(path.join(process.env.PORT_CONVC_TMP, "conv-"));
    const source = path.join(dir, "legacy.sqlite");
    const output = path.join(dir, "shared.sqlite");
    const rows = fixtureRows(MUTANT === "stray-property");
    buildLegacyDb(Database, source, rows);
    Promise.resolve().then(() => {
      // Same steps as migrateSharedStore.convertTable (stock migrateSharedStore.js, "function
      // convertTable"): read legacy rows, DROP, install the typed schema, insert key/json
      // (triggers validate and decompose), read the view back.
      const legacy = new Database(source, { readonly: true });
      const legacyRows = legacy.prepare('SELECT key, json FROM "corporations" ORDER BY key').all();
      legacy.close();
      const db = new Database(output);
      db.pragma("foreign_keys = ON");
      installRuntimeTable(db, "corporations", "corporationIdentitySchemas.js");
      const insert = db.prepare('INSERT INTO "corporations"(key, json) VALUES (?, ?)');
      for (const row of legacyRows) {
        try { insert.run(row.key, row.json); } catch (error) {
          throw new Error(`Cannot convert corporations[${row.key}]: ${error.message}`);
        }
      }
      const back = new Map(db.prepare('SELECT key, json FROM "corporations" ORDER BY key').all()
        .map(row => [row.key, JSON.parse(row.json)]));
      db.close();
      out.rows = rows.length;
      out.equal = rows.every(([key, doc]) => {
        try { assert.deepStrictEqual(back.get(key), doc); return true; } catch (error) { out.diff = `${key}: ${error.message.slice(0, 200)}`; return false; }
      });
      out.ok = out.equal && back.size === rows.length;
      console.log(JSON.stringify(out));
    }).catch(error => { out.error = error.message.slice(0, 300); console.log(JSON.stringify(out)); });
  } catch (error) {
    out.error = error.message.slice(0, 300);
    console.log(JSON.stringify(out));
  }
} else {
  const tmp = process.env.PORT_CONVC_TMP || fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portconvc-"));

  function run(mutant) {
    const result = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, PORT_CONVC_CHILD: "1", PORT_CONVC_MUTANT: mutant, PORT_CONVC_TMP: tmp },
      encoding: "utf8",
    });
    const line = result.stdout.trim().split("\n").filter(Boolean).pop() || "{}";
    return JSON.parse(line);
  }

  test("LU corporation rows (NPC corp, empire employer with employerKey+specialty) convert row for row", () => {
    const verdict = run("");
    assert.equal(verdict.error, undefined, verdict.error);
    assert.equal(verdict.rows, 4);
    assert.equal(verdict.ok, true, verdict.diff || "rows differ after conversion");
  });

  test("bite: without the employerKey/specialty fields the converter refuses the employer row", () => {
    const verdict = run("no-employer-fields");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || verdict.diff || "", /corporation_profiles|differs/);
  });

  test("bite: an unknown corporation property is still refused (strictness kept)", () => {
    const verdict = run("stray-property");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || "", /Invalid corporation_profiles field or shape/);
  });
}
