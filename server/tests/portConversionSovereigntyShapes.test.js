"use strict";

// Port 261126.2: sovereignty keeps LU's rootSplitStorage manifest row `_splitStorage`
// (gameStore/rootSplitStorage.js, runtimeStoreDeclarations.js; sovStore.js uses createRuntimeStore).
// G1 sweep: "Unrecognized sovereignty record key". The fixture rows come from LU's OWN writer: createRootSplitStorage
// writes a state through an in-memory path store; its top-level rows go through the typed schema (converter steps).
// Bites: seam removed -> the manifest row is refused; a malformed manifest (not an object) is still refused.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const SEP = "\u001f";
const MUTANT = process.env.PORT_CONVS_MUTANT || "";

function buildRows() {
  const { createRootSplitStorage } = require("../src/gameStore/rootSplitStorage");
  const { declarations } = require("../src/gameStore/runtimeStoreDeclarations");
  const root = {};
  const parts = p => p.split("/").filter(Boolean);
  const parent = (p, create) => {
    let cur = root;
    for (const part of parts(p).slice(0, -1)) {
      if (cur[part] === undefined || typeof cur[part] !== "object") { if (!create) return null; cur[part] = {}; }
      cur = cur[part];
    }
    return cur;
  };
  const database = {
    read(table, p) {
      if (p === "/") return { success: true, data: root };
      const par = parent(p, false); const key = parts(p).at(-1);
      return par && Object.hasOwn(par, key) ? { success: true, data: par[key] } : { success: false, errorMsg: "ENTRY_NOT_FOUND" };
    },
    write(table, p, value) {
      if (p === "/") { for (const k of Object.keys(root)) delete root[k]; Object.assign(root, JSON.parse(JSON.stringify(value))); return { success: true }; }
      parent(p, true)[parts(p).at(-1)] = JSON.parse(JSON.stringify(value)); return { success: true };
    },
    remove(table, p) { const par = parent(p, false); if (par) delete par[parts(p).at(-1)]; return { success: true }; },
  };
  const store = createRootSplitStorage({ database, tableName: "sovereignty", collections: declarations.sovereignty });
  const result = store.writeState({ _meta: { version: 1, updatedAt: null }, alliances: { 99000001: { allianceID: 99000001 } },
    systems: { 30000142: { solarSystemID: 30000142, allianceID: 99000001, corporationID: 98000001,
      claimStructureID: 1900000001 } },
    hubs: { 1900000002: { hubID: 1900000002, solarSystemID: 30000142, allianceID: 99000001,
      corporationID: 98000001 } }, skyhooks: {}, mercenaryDens: {} });
  assert.notEqual(result && result.success, false, "LU writer accepted the state");
  const groups = new Set(declarations.sovereignty.map(spec => spec.stateKey));
  const rows = [];
  for (const [key, value] of Object.entries(root)) {
    if (groups.has(key)) { rows.push([key, {}]); for (const [id, record] of Object.entries(value)) rows.push([`${key}${SEP}${id}`, record]); } else rows.push([key, value]);
  }
  return rows;
}

if (process.env.PORT_CONVS_CHILD === "1") {
  const out = { ok: false };
  try {
    if (MUTANT === "no-seam") {
      const manifest = require("../src/gameStore/shared-schema/luSplitManifest");
      manifest.splitManifestRoots = () => [];
    }
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    let rows = buildRows();
    assert.ok(rows.some(([key]) => key === "_splitStorage"), "LU writer emitted the manifest row");
    if (MUTANT === "bad-manifest") rows = rows.map(([key, value]) => key === "_splitStorage" ? [key, "broken"] : [key, value]);
    const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_CONVS_TMP, "s-")), "s.sqlite"));
    db.pragma("foreign_keys = ON");
    installRuntimeTable(db, "sovereignty", "sovereigntySchema.js");
    const insert = db.prepare('INSERT INTO "sovereignty"(key, json) VALUES (?, ?)');
    for (const [key, doc] of rows) {
      try { insert.run(key, JSON.stringify(doc)); } catch (error) { throw new Error(`Cannot convert sovereignty[${key.replace(SEP, "|")}]: ${error.message}`); }
    }
    const back = new Map(db.prepare('SELECT key, json FROM "sovereignty"').all().map(row => [row.key, JSON.parse(row.json)]));
    out.rows = rows.length;
    out.ok = back.size === rows.length && rows.every(([key, doc]) => {
      try { assert.deepStrictEqual(back.get(key), doc); return true; } catch (error) { out.diff = `${key}: ${error.message.slice(0, 200)}`; return false; }
    });
    db.close();
  } catch (error) { out.error = error.message.slice(0, 300); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portconvs-"));
  const run = mutant => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_CONVS_CHILD: "1", PORT_CONVS_MUTANT: mutant, PORT_CONVS_TMP: tmp }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");

  test("LU sovereignty rows (incl. the rootSplitStorage manifest written by LU code) convert row for row", () => {
    const verdict = run("");
    assert.equal(verdict.error, undefined, verdict.error);
    assert.ok(verdict.rows >= 4);
    assert.equal(verdict.ok, true, verdict.diff || "rows differ");
  });
  test("bite: without the manifest root the converter refuses _splitStorage", () => {
    const verdict = run("no-seam");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || "", /_splitStorage.*Unrecognized sovereignty record key/);
  });
  test("bite: a malformed manifest (not an object) is still refused", () => {
    const verdict = run("bad-manifest");
    assert.equal(verdict.ok, false);
    assert.match(verdict.error || "", /_splitStorage/);
  });
}
