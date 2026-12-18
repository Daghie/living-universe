"use strict";

// R23 conditions for the member-digest seam (nestedRecordSql memberDigests, 28 Nov):
//  (1) opt-in: every typed table's generated SQL is byte-identical to PURE STOCK except the tables LU seams
//      deliberately change (fixtures/stockSchemaSql.sha256.json, made by tools/xeve-port/schema-sql-hashes.js
//      from the stock tag). A table another seam changes must be added to LU_SEAM_TABLES with its test.
//  (2) mutants of the generated trigger SQL, each must go red:
//      skip-delete   : a changed member is not deleted before its re-insert -> duplicate row error
//      skip-reinsert : members are not written back                         -> rocks missing

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

// Tables whose generated SQL differs from stock on purpose (each has its own pinned seam test).
// Every table an LU seam changes on purpose (each pinned by its own portConversion*Shapes test). All of them must
// differ from pure stock (else the list is stale); every other typed table must be byte-identical.
const LU_SEAM_TABLES = new Set(["walletAuthorityState", "corporations", "mapTelemetry", "miningRuntimeState",
  "corporationRuntime", "wormholeRuntimeState", "industryJobs", "industryBlueprintState", "industryRuntime", "structures", "planetRuntimeState",
  "sovereignty", "corporationGoals", "miningCargoCommits", "chatBacklog",
  // marketEscrow: LU faction/seed saga keys + LU leg.restored are columns of the fill/leg tables (portConversionMarketEscrowSeedFill.test.js)
  "marketEscrow",
  // R7f (Typed Shape Audit): LU-only keys added to closed nodes (portConversionLuTypedShapes.test.js)
  "killmails", "missionRuntimeState", "missionRewardSettlements", "contractSettlements", "npcCargo", "npcWrecks", "npcWreckItems",
  // Advanced Ops issued-ammunition and rearm receipts share the inventory item and snapshot schema.
  "items", "repairOperations",
  // tables that share a changed node: wallet result data node (install settlements, planetary customs), npc cargo/wreck nodes (npcEntities)
  "industryInstallSettlements", "planetaryCustomsSettlements",
  // npcEntities also installs the npc state-document fragment whose write trigger is the value-in-place form (W5 B-1, "npc in-place values";
  // portNpcInPlaceValues.test.js pins its read-back against the stock trigger and EVEJS_NPC_TYPED_INPLACE=0 gives the stock text back)
  // npcRuntimeState (r89 FIX-1 "npc in-place reach"): its parent trigger keeps the scope link of an in-place fragment (guarded delete + ON CONFLICT
  // DO NOTHING); portNpcInPlaceReach.test.js R4 pins it as the only difference to 815d5c261 and EVEJS_NPC_TYPED_INPLACE=0 gives that text back
  "npcEntities", "npcRuntimeState"]);
const MUT = process.env.PORT_MD_MUTANT || "";
const KEY = "systems\u001f30000142";

function doc() {
  const entities = {};
  for (let i = 0; i < 40; i += 1) {
    entities[String(900000 + i)] = { version: 1, revision: 0, entityID: 900000 + i, visualTypeID: 1, beltID: 4, fieldStyleID: "s",
      siteInstanceID: 0, resourceSource: "belt", resourceGeneration: 1, resourcePolicyRevision: 1, yieldTypeID: 1230, yieldKind: "ore",
      unitVolume: 0.1, originalQuantity: 10, remainingQuantity: 10, originalRadius: 1, updatedAtMs: 1 };
  }
  return { entities, belts: {} };
}

if (process.env.PORT_MD_CHILD === "1") {
  const out = { ok: false };
  try {
    const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
    const original = nested.nestedRecordSchema;
    nested.nestedRecordSchema = (view, roots, options) => {
      let sql = original(view, roots, options);
      if (view === "miningRuntimeState" && MUT === "skip-delete") {
        sql = sql.replace(/DELETE FROM mining_resources WHERE parent_id = NEW\.parent_id AND \(/g, "DELETE FROM mining_resources WHERE 0 AND (");
      }
      if (view === "miningRuntimeState" && MUT === "skip-reinsert") {
        sql = sql.replaceAll("json_type(source.document, '$.entities') = 'object' AND", "json_type(source.document, '$.entities') = 'object' AND 0 AND");
      }
      return sql;
    };
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const { subtreeDigests } = require("../src/gameStore/shared-schema/subtreeDigests");
    const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_MD_TMP, "m-")), "s.sqlite"));
    db.pragma("foreign_keys = ON");
    installRuntimeTable(db, "miningRuntimeState", "miningSchemas.js");
    const save = d => {
      const json = JSON.stringify(d);
      db.prepare('INSERT INTO "miningRuntimeState"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))')
        .run(KEY, json, subtreeDigests("miningRuntimeState", KEY, json));
    };
    const d = doc();
    save(d);
    d.entities["900005"].remainingQuantity = 3;
    save(d);
    const back = JSON.parse(db.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(KEY).json);
    try { assert.deepStrictEqual(back, d); out.ok = true; } catch (error) { out.diff = error.message.slice(0, 120); }
  } catch (error) { out.error = error.message.slice(0, 200); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portmd-"));
  const run = mutant => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_MD_CHILD: "1", PORT_MD_MUTANT: mutant, PORT_MD_TMP: tmp }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");

  test("control: the unmutated member save round-trips", () => {
    const verdict = run("");
    assert.equal(verdict.ok, true, verdict.error || verdict.diff);
  });
  test("bite: skipping the delete of a changed member is red (duplicate/stale row)", () => {
    const verdict = run("skip-delete");
    assert.equal(verdict.ok, false);
    assert.ok(verdict.error || verdict.diff);
  });
  test("bite: skipping the re-insert of members is red (rocks missing)", () => {
    const verdict = run("skip-reinsert");
    assert.equal(verdict.ok, false);
    assert.ok(verdict.error || verdict.diff);
  });
  test("bite: memberDigests + changeAware on any other table changes its generated SQL, so the opt-in row would go red", () => {
    const child = spawnSync(process.execPath, ["-e", `
      const path = require("node:path");
      const nested = require(path.join(${JSON.stringify(path.join(__dirname, "../src/gameStore/shared-schema/nestedRecordSql"))}));
      const original = nested.nestedRecordSchema;
      nested.nestedRecordSchema = (view, roots, options) => {
        if (view !== "miningRuntimeState") for (const root of roots) {
          if (!root.node || !root.node.children) continue;
          for (const c of root.node.children) if (c.kind === "map") { c.memberDigests = true; root.changeAware = true; }
        }
        return original(view, roots, options);
      };
      const { hashes } = require(${JSON.stringify(path.join(__dirname, "../../tools/xeve-port/schema-sql-hashes"))});
      console.log(JSON.stringify(hashes(${JSON.stringify(path.join(__dirname, "../.."))})));
    `], { encoding: "utf8" });
    const mutated = JSON.parse(child.stdout.trim().split("\n").pop());
    const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/stockSchemaSql.sha256.json"), "utf8"));
    const drift = Object.keys(baseline).filter(table => !LU_SEAM_TABLES.has(table) && mutated[table] !== baseline[table]);
    assert.ok(drift.length > 0, "the opt-in comparison must notice a seam turned on elsewhere");
  });

  test("opt-in: every typed table outside the LU seam list generates byte-identical SQL to pure stock", () => {
    const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/stockSchemaSql.sha256.json"), "utf8"));
    const { hashes } = require("../../tools/xeve-port/schema-sql-hashes");
    const current = hashes(path.join(__dirname, "../.."));
    const drift = Object.keys(baseline).filter(table => !LU_SEAM_TABLES.has(table) && current[table] !== baseline[table]);
    assert.deepEqual(drift, [], "tables whose generated SQL differs from stock without being a listed LU seam");
    assert.ok(Object.keys(baseline).length >= 130, "baseline covers the typed tables");
    for (const table of LU_SEAM_TABLES) assert.notEqual(current[table], baseline[table], `${table}: the seam must change the SQL (else the list is stale)`);
  });
}
