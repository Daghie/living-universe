"use strict";

// Port 261126.2 (G1 sweep: wormholeRuntimeState refused 3582 of 6616 rows, 'Invalid wormhole_pairs field or shape').
// LU pairs carry five Family Estate keys stock's strict pair node refuses (wormholeRuntimeState.js normalizePair):
//   managedSlotKey, estateConnectionRole, persistent, unlimitedMass, unrestrictedShipMass.
// Seam: wormholeSchema.js gives wormhole_pairs the stock `extensions` fragment (ONE json extension, R23 ruling).
// Fixture = the rows LU's OWN writer (wormholeRuntimeState.writeState -> normalizeState -> applyPersistedDiff) emits,
// captured through a stubbed table repository (no world, no copied DB). Each row is inserted through the typed
// schema (the converter's own steps) and read back; every row must be equal.
// Bites: (a) seam removed -> refused, (b) a wrong type on a STOCK pair field is still refused.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const SEP = "\u001f";
const MUTANT = process.env.PORT_CONVW_MUTANT || "";

function endpoint(id, systemID, slotKey) {
  return {
    endpointID: id, systemID, typeID: 30000, code: "K162", discovered: true, visibilityState: "visible",
    wormholeClassID: 3, nebulaID: 1, typeName: "Wormhole K162", radius: 3000, graphicID: 11,
    position: { x: 1.5, y: -2, z: 3 }, direction: { x: 0, y: 1, z: 0 }, slotKey,
  };
}

// Inputs for LU's normaliser: an estate pair (all five LU keys set) and a plain random pair (LU keys at defaults).
function luState() {
  return {
    version: 6, nextPairSequence: 3, nextEndpointSequence: 5, universeSeededAtMs: 1764300000000,
    pairsByID: {
      1: {
        pairID: 1, kind: "static", managedSlotKey: "estate:42:a", estateConnectionRole: "Primary", persistent: true,
        unlimitedMass: true, unrestrictedShipMass: true, state: "active", createdAtMs: 1764300000000, expiresAtMs: 0,
        totalMass: 500000000, remainingMass: 500000000, massRegeneration: 10, maxJumpMass: 20000000, lifetimeMinutes: 0,
        staticSlotKey: "slot-1", source: endpoint(1, 30000142, "slot-1"), destination: endpoint(2, 31000005, "slot-1"),
      },
      2: {
        pairID: 2, kind: "random", randomProfileKey: "profile-a", state: "active", createdAtMs: 1764300000000,
        expiresAtMs: 1764400000000, totalMass: 300000000, remainingMass: 250000000, massRegenRemainder: 0.5,
        maxJumpMass: 20000000, lifetimeMinutes: 960, source: endpoint(3, 30000144), destination: endpoint(4, 31000006),
      },
    },
    staticSlotsByKey: { "slot-1": { systemID: 30000142, generation: 1, activePairID: 1, nextRespawnAtMs: 0 } },
    polarizationByCharacter: { 90000001: { 1: { endAtMs: 1764300600000, durationSeconds: 300 } } },
  };
}

// Capture LU's writer output: rows keyed like the persisted table ("/g/id" -> "g<SEP>id").
function captureLuRows() {
  const repoPath = require.resolve("../src/gameStore/tableRepository");
  const rows = new Map();
  const stub = {
    createTableRepository: () => ({
      read: () => ({ success: true, data: {} }),
      write: (_table, suffix, value) => {
        rows.set(suffix.replace(/^\//, "").split("/").join(SEP), value);
        return { success: true };
      },
      remove: () => ({ success: true }),
    }),
  };
  require.cache[repoPath] = { id: repoPath, filename: repoPath, loaded: true, exports: stub };
  const runtime = require("../src/services/exploration/wormholes/wormholeRuntimeState");
  assert.equal(runtime.writeState(luState()), true);
  // group containers first (the converter inserts parents before members)
  return [...rows.entries()].sort((a, b) => (a[0].includes(SEP) ? 1 : 0) - (b[0].includes(SEP) ? 1 : 0));
}

function applyMutant(mutant) {
  if (mutant !== "no-seam") return;
  const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
  const original = nested.nestedRecordSchema;
  const strip = node => { delete node.extensions; for (const child of node.children || []) strip(child.node); };
  nested.nestedRecordSchema = (view, roots, options) => {
    if (view === "wormholeRuntimeState") for (const root of roots) strip(root.node);
    return original(view, roots, options);
  };
}

if (process.env.PORT_CONVW_CHILD === "1") {
  const out = { ok: false };
  try {
    applyMutant(MUTANT);
    const rows = captureLuRows();
    if (MUTANT === "stray-type") rows.find(([key]) => key === `pairsByID${SEP}1`)[1].totalMass = "heavy";
    // the five LU keys must really be in LU's own output, else the test proves nothing
    const pair = rows.find(([key]) => key === `pairsByID${SEP}1`)[1];
    out.luKeys = ["managedSlotKey", "estateConnectionRole", "persistent", "unlimitedMass", "unrestrictedShipMass"].filter(k => k in pair);
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_CONVW_TMP, "w-")), "s.sqlite"));
    db.pragma("foreign_keys = ON");
    installRuntimeTable(db, "wormholeRuntimeState", "wormholeSchema.js");
    const insert = db.prepare('INSERT INTO "wormholeRuntimeState"(key, json) VALUES (?, ?)');
    for (const [key, doc] of rows) {
      try { insert.run(key, JSON.stringify(doc)); } catch (error) {
        throw new Error(`Cannot convert wormholeRuntimeState[${key.replace(SEP, "|")}]: ${error.message}`);
      }
    }
    const back = new Map(db.prepare('SELECT key, json FROM "wormholeRuntimeState"').all().map(r => [r.key, JSON.parse(r.json)]));
    out.rows = rows.length;
    out.ok = back.size === rows.length && rows.every(([key, doc]) => {
      try { assert.deepStrictEqual(back.get(key), doc); return true; } catch (error) { out.diff = `${key}: ${error.message.slice(0, 300)}`; return false; }
    });
    db.close();
  } catch (error) { out.error = error.message.slice(0, 300); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portconvw-"));
  const run = mutant => {
    const result = spawnSync(process.execPath, [__filename], {
      env: { ...process.env, PORT_CONVW_CHILD: "1", PORT_CONVW_MUTANT: mutant, PORT_CONVW_TMP: tmp }, encoding: "utf8",
    });
    return JSON.parse(result.stdout.trim().split("\n").filter(Boolean).pop() || "{}");
  };

  test("LU wormhole rows (pairs with the 5 Family Estate keys, slots, polarization) convert row for row", () => {
    const verdict = run("");
    assert.equal(verdict.error, undefined, verdict.error);
    assert.equal(verdict.luKeys.length, 5);
    assert.ok(verdict.rows >= 8, `rows ${verdict.rows}`);
    assert.equal(verdict.ok, true, verdict.diff || "rows differ after conversion");
  });

  test("bite: without the extensions seam the converter refuses the LU pair row", () => {
    const verdict = run("no-seam");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || verdict.diff || "", /Invalid wormhole_pairs|differs/);
  });

  test("bite: a wrong type on a STOCK pair field is still refused (strictness kept)", () => {
    const verdict = run("stray-type");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || "", /Invalid wormhole_pairs field or shape/);
  });
}
