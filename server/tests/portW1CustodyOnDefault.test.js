"use strict";

// Port 261126.2 W1 (owner order 29 Nov 02:35 + 04:21): bounded stock custody is ON by default and ON in existing worlds.
//   D1 schema default true and the shipped config/xeve.json says true (hint text present in the schema description)
//   D2 the resolved default ledger options keep staging ON for the shipped defaults (a live ledger takes an owed mark on a busy store)
//   D3 the installer flip script sets an existing world's false key to true, touching only that line (byte-identical rest), backup kept
//   D4 it refuses (file untouched) on a missing key or an x-eve profile that pins the key false; true stays untouched (no backup)
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const ROOT = path.join(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "tools", "lu-update", "set-custody-bounded-on.py");
const KEY = "livingUniverseStockCustodyBounded";

test("W1 D1: schema default true with the hint, shipped config true", () => {
  const schema = require("../src/config/schema/xeve.js");
  const defs = Array.isArray(schema) ? schema : (schema.SETTINGS || schema.settings || Object.values(schema).find(Array.isArray));
  const def = defs.find(row => row.key === KEY);
  assert.equal(def.defaultValue, true);
  assert.match(def.description, /Hint:/);
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "xeve.json"), "utf8"));
  const find = (o) => Object.entries(o).flatMap(([k, v]) => k === KEY ? [v] : (v && typeof v === "object" ? find(v) : []));
  assert.deepEqual(find(shipped), [true]);
});

test("W1 D2: with the shipped defaults a live ledger stages (owed mark) and does not wait on a busy store", () => {
  const { createCorporationStockLedger, _testing } = require("../src/space/npc/ambientTraffic/livingCorporationStock");
  const defaults = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "xeve.json"), "utf8"));
  const flat = {}; (function walk(o) { for (const [k, v] of Object.entries(o)) { if (v && typeof v === "object") walk(v); else flat[k] = v; } })(defaults);
  const resolved = _testing.resolveDefaultLedgerOptions(flat);
  assert.notEqual(resolved.stockCustodyBounded, false, "shipped config does not switch staging off");
  const rows = new Map(); let epoch = 0, busy = false;
  const repo = {
    ensureTable: () => ({ success: true }),
    read: (_t, p) => rows.has(p) ? { success: true, data: structuredClone(rows.get(p)) } : { success: false, errorMsg: "ENTRY_NOT_FOUND" },
    write: (_t, p, v) => { rows.set(p, structuredClone(v)); return { success: true }; }, remove: (_t, p) => { rows.delete(p); return { success: true }; },
    flushTableSync() { epoch++; busy = false; return { success: true }; }, getTableJournalEpoch: () => epoch, isDurableFenceQueueEnabled: () => true,
    flushTableAsync() { if (busy) return { success: true, blocked: true, flushed: false }; epoch++; return { success: true, flushed: true, handedOff: true }; },
  };
  const ledger = createCorporationStockLedger({ repo, now: () => 1000, logger: { info() {}, warn() {}, error() {} }, ...resolved });
  ledger.factionResources.advanceUsageClock(1000); // nothing in flight: lands
  busy = true;                                      // the worker now holds an earlier batch
  ledger.factionResources.advanceUsageClock(31_000);
  assert.ok(ledger.stockOwedMark(), "staged: an owed mark is taken");
});

function install(files) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "w1-flip-"));
  fs.mkdirSync(path.join(dir, "config"));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
const run = dir => spawnSync("python3", ["-I", SCRIPT, dir], { encoding: "utf8" });
const XEVE = `{\n  "livingUniverse": {\n    "a": 1,\n    "${KEY}": false,\n    "b": [1, 2]\n  }\n}\n`;

test("W1 D3: an existing world's false key becomes true, only that line changes, backup kept", () => {
  const dir = install({ "config/xeve.json": XEVE });
  const res = run(dir);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const after = fs.readFileSync(path.join(dir, "config", "xeve.json"), "utf8");
  assert.equal(after, XEVE.replace(`"${KEY}": false`, `"${KEY}": true`));
  const backups = fs.readdirSync(path.join(dir, "config")).filter(n => n.includes(".pre-custody-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, "config", backups[0]), "utf8"), XEVE);
  const again = run(dir);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already true/);
  assert.equal(fs.readdirSync(path.join(dir, "config")).filter(n => n.includes(".pre-custody-")).length, 1, "no second backup");
});

test("W1 D4: refuses (file untouched) on a missing key or a profile pinning the key false", () => {
  const missing = install({ "config/xeve.json": `{\n  "livingUniverse": { "a": 1 }\n}\n` });
  const r1 = run(missing);
  assert.equal(r1.status, 2); assert.match(r1.stdout, /REFUSED/);
  assert.equal(fs.readFileSync(path.join(missing, "config", "xeve.json"), "utf8"), `{\n  "livingUniverse": { "a": 1 }\n}\n`);
  const pinned = install({ "config/xeve.json": XEVE, "evejs.config.x-eve.json": JSON.stringify({ [KEY]: false }) });
  const r2 = run(pinned);
  assert.equal(r2.status, 2); assert.match(r2.stdout, /pins/);
  assert.equal(fs.readFileSync(path.join(pinned, "config", "xeve.json"), "utf8"), XEVE);
});
