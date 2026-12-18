"use strict";
const isolation = require("./helpers/testEnv")();

// Hotfix 261205.3 (6 Dec 2026): the owner world stopped saving at 02:54 . Corp miners relocated to Maila
// (30000162) and seeded an ore anomaly for their window (playerCorporations/mining/oreAnomalySites ->
// lowsecAnomalyResources.seed). A client-exact ore anomaly authors FRACTIONAL rock quantities (client-dungeon:1345:
// 5593.99755859375 ...), the seed wrote them raw into the int columns, and the typed save refused the whole system row
// ("Invalid mining_resources field or shape"); every later save queued behind it. Rows:
//   R1 (root, red on 1a67b41de): the corp seed of that site saves; no guard repair is needed (bites the seed fix).
//   R2/R3 (save net): a mistyped rock from any writer is coerced before the save, one WARN per field; a non-object
//       member is dropped alone, the rest of the system saves (bite: remove the guard -> the typed insert refuses).
//   R4 pure cases, R5 census (the guard's field list = the schema's resourceFields).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const SEP = "\u001f";
const MAILA = 30000162;
const TABLE = "miningRuntimeState";

// The typed save the persistence worker runs (stock install order, in-memory): the stored triggers refuse a bad row.
function typedSave(systemID, record) {
  const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
  const { TYPED_TABLES } = require("../src/gameStore/shared-schema/version");
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    for (const [name, schema] of TYPED_TABLES) { installRuntimeTable(db, name, schema); if (name === TABLE) break; }
    db.prepare(`INSERT INTO "${TABLE}"(key, json) VALUES (?, ?)`).run("systems", "{}");
    db.prepare(`INSERT INTO "${TABLE}"(key, json) VALUES (?, ?)`).run(`systems${SEP}${systemID}`, JSON.stringify(record));
    return JSON.parse(db.prepare(`SELECT json FROM "${TABLE}" WHERE key = ?`).get(`systems${SEP}${systemID}`).json);
  } finally { db.close(); }
}

function systemRecord(systemID) {
  const read = require("../src/gameStore").read(TABLE, `/systems/${systemID}`);
  assert.equal(read.success, true, "system record readable");
  return JSON.parse(JSON.stringify(read.data));
}

function guardWarnings(t) {
  const logger = require("../src/utils/logger");
  const lines = [];
  t.mock.method(logger, "warn", (line) => { lines.push(String(line)); });
  return () => lines.filter((line) => line.includes("[MiningSaveGuard]"));
}

test("R1 corp ore-anomaly seed of a client-exact site (fractional rock quantities) in Maila saves the system row", { skip }, (t) => {
  const warnings = guardWarnings(t);
  // The shipped ore-anomaly pack, as the owner install has it (Loaded evejs.ore-anomalies@1.3.1 in the live log).
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "ore-packs");
  require("../src/contentPacks/contentPackManager").installContentPack(
    path.join(__dirname, "../../content-packs/evejs-ore-anomalies-1.3.1.json"), { engineVersion: "0.12.9" });
  const authority = require("../src/services/dungeon/dungeonAuthority");
  const service = require("../src/services/dungeon/dungeonUniverseSiteService");
  const resources = require("../src/services/mining/lowsecAnomalyResources");
  const { createOreAnomalySites } = require("../src/_secondary/playerCorporations/mining/oreAnomalySites");
  const template = authority.getTemplateByID("client-dungeon:1345");
  assert.ok(template && template.populationHints, "client-dungeon:1345 ore anomaly template present");
  assert.ok(template.populationHints.miningRocks.some((rock) => !Number.isInteger(rock.quantity)),
    "precondition: the client-exact site authors fractional rock quantities");
  const instance = { instanceID: 71345, templateID: template.templateID, siteFamily: "ore", solarSystemID: MAILA,
    runtimeFlags: { universeSeeded: true }, metadata: { siteID: 81345 }, spawnState: {} };
  const anchor = { itemID: 81345, position: { x: 1000000, y: 0, z: 0 } };
  const rocks = service._testing.buildMiningRockEntities(instance, anchor, template.populationHints, template);
  assert.ok(rocks.length > 0 && rocks.some((rock) => !Number.isInteger(rock.miningRemainingQuantity)),
    "precondition: the built rocks carry fractional quantities");
  const site = { instanceID: instance.instanceID, anchor, rocks, defendersPresent: false };
  // The corp seam exactly as wiring.js buildOreAnomalies builds it (seedSite = lowsecAnomalyResources.seed).
  const anomalies = createOreAnomalySites({ listSites: () => [site], seedSite: (systemID, chosen) => resources.seed(systemID, chosen),
    isUsable: () => true, isHomeBackup: () => false });
  assert.equal(anomalies.list(MAILA).length, 1);
  assert.equal(anomalies.seed(MAILA, site), true, "seed succeeded");

  const record = systemRecord(MAILA);
  // The owner world's refusal first: on 1a67b41de this throws "Invalid mining_resources field or shape".
  assert.doesNotThrow(() => typedSave(MAILA, record), "the typed save accepts the system row");
  for (const rock of rocks) {
    const saved = record.entities[String(rock.itemID)];
    assert.ok(saved, `rock ${rock.itemID} seeded`);
    assert.ok(Number.isInteger(saved.originalQuantity) && Number.isInteger(saved.remainingQuantity), `rock ${rock.itemID} whole units`);
    assert.equal(saved.remainingQuantity, Math.trunc(rock.miningRemainingQuantity));
    assert.equal(saved.siteInstanceID, instance.instanceID);
  }
  assert.deepEqual(warnings(), [], "the seed writes typed rocks itself; the save guard repaired nothing");
});

test("R2 save guard: a mistyped rock from any writer is coerced before the save, one WARN per field", { skip }, (t) => {
  const warnings = guardWarnings(t);
  const mining = require("../src/services/mining/miningRuntimeState");
  const systemID = 30000163;
  const bad = { entityID: 5501, visualTypeID: "1224", beltID: 40000001, fieldStyleID: 7, yieldTypeID: 1224, yieldKind: "ore",
    unitVolume: 0.3, originalQuantity: 1200.75, remainingQuantity: 999.5, originalRadius: 900, siteInstanceID: 12 };
  assert.equal(mining.writePersistedSystemEntity(systemID, 5501, bad), true);
  assert.equal(mining.writePersistedSystemEntity(systemID, 5501, { ...bad, remainingQuantity: 998.5 }), true);
  const saved = systemRecord(systemID).entities["5501"];
  assert.equal(saved.visualTypeID, 1224);
  assert.equal(saved.fieldStyleID, "7");
  assert.equal(saved.originalQuantity, 1200);
  assert.equal(saved.remainingQuantity, 998);
  assert.equal(saved.siteInstanceID, 12, "extension keys are kept");
  assert.doesNotThrow(() => typedSave(systemID, systemRecord(systemID)));
  const lines = warnings();
  assert.equal(lines.length, 4, `one WARN per repaired field, not per write: ${lines.join(" | ")}`);
  for (const field of ["visualTypeID", "fieldStyleID", "originalQuantity", "remainingQuantity"]) {
    assert.equal(lines.filter((line) => line.includes(`system=${systemID} entity=5501 field=${field}:`)).length, 1, field);
  }
});

test("R3 save guard: a non-object rock member is dropped alone on a system write; the rest of the system saves", { skip }, (t) => {
  const warnings = guardWarnings(t);
  const database = require("../src/gameStore");
  const mining = require("../src/services/mining/miningRuntimeState");
  const systemID = 30000164;
  const rock = { entityID: 6601, visualTypeID: 1224, beltID: 40000002, fieldStyleID: "lowsec-anomaly", yieldTypeID: 1224,
    yieldKind: "ore", unitVolume: 0.3, originalQuantity: 500, remainingQuantity: 500, originalRadius: 900 };
  assert.equal(mining.writePersistedSystemEntity(systemID, 6601, rock), true);
  // An older bad member already in memory (written around the module), then the virtual-transaction path rewrites the system.
  assert.equal(database.write(TABLE, `/systems/${systemID}/entities/6602`, null).success, true);
  assert.equal(mining.writePersistedSystemEntity(systemID, 6603, "not a rock"), false, "a lone non-object rock is refused");
  const result = mining.applyPersistedMiningBatch({ transactionID: "guard-r3", eventID: "guard-r3", systemID, beltID: 40000002,
    allocations: [{ entityID: 6601, requestedQuantity: 10 }] }, { nowMs: 1000, isSystemSceneLoaded: () => false });
  assert.equal(result.success, true, JSON.stringify(result));
  const record = systemRecord(systemID);
  assert.equal(record.entities["6601"].remainingQuantity, 490, "the mined rock saved");
  assert.equal(Object.prototype.hasOwnProperty.call(record.entities, "6602"), false, "the non-object member dropped");
  assert.ok(record.virtualMiningTransactions && record.virtualMiningTransactions["guard-r3"], "the receipt saved");
  assert.doesNotThrow(() => typedSave(systemID, record));
  assert.equal(warnings().filter((line) => line.includes("entity=6602 field=(member)")).length, 1);
});

test("R4 sanitizeMiningRuntimeWrite: paths, entity key, unsafe numbers, untouched belts", () => {
  const { sanitizeMiningRuntimeWrite, DROP } = require("../src/services/mining/miningSaveGuard");
  const seen = [];
  const report = (...args) => seen.push(args);
  const good = { entityID: 7, remainingQuantity: 3, unitVolume: 0.5, fieldStyleID: null };
  assert.equal(sanitizeMiningRuntimeWrite("/systems/1/entities/7", good, report), good, "a good rock is passed as is");
  assert.equal(sanitizeMiningRuntimeWrite("/systems/1/entities", { 7: good }, report)[7], good);
  assert.deepEqual(sanitizeMiningRuntimeWrite("/systems/1/entities/7", { entityID: 8, remainingQuantity: 1e300 }, report),
    { entityID: 7 }, "member key wins over entityID; an unsafe int is dropped");
  assert.equal(sanitizeMiningRuntimeWrite("/systems/1/entities/7", [1], report), DROP);
  const belt = { version: "x" };
  assert.equal(sanitizeMiningRuntimeWrite("/systems/1/belts/9", belt, report), belt, "belt generations are not rock rows");
  assert.deepEqual(sanitizeMiningRuntimeWrite("/systems/1", { entities: { 7: { remainingQuantity: "4.9" } }, belts: {} }, report),
    { entities: { 7: { remainingQuantity: 4 } }, belts: {} });
  assert.equal(seen.length, 4);
});

test("R5 census: the guard's rock field kinds are exactly resourceFields of the typed mining schema", () => {
  const { RESOURCE_FIELD_KINDS } = require("../src/services/mining/miningSaveGuard");
  const text = fs.readFileSync(path.join(__dirname, "../src/gameStore/shared-schema/miningSchemas.js"), "utf8").replace(/\r/g, "");
  const block = text.slice(text.indexOf("const resourceFields = ["), text.indexOf("];", text.indexOf("const resourceFields = [")));
  const fields = Object.fromEntries([...block.matchAll(/\["(\w+)", "\w+", "(\w+)"\]/g)].map((m) => [m[1], m[2]]));
  assert.equal(Object.keys(fields).length, 13, "pinned: 13 typed rock fields");
  assert.deepEqual(RESOURCE_FIELD_KINDS, fields);
});
