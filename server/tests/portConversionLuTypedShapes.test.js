// Port 261126.2 (R7f, Typed Shape Audit cc61349d): LU-only keys the stock typed schema refuses (closed nodes). Each row writes a record
// carrying the LU key into the typed table (in-memory sqlite, stock install order) and requires it to save and read back equal.
// Red on 154306398 (RAISE 'Invalid <node> field or shape' / unknown key), green with the LU key as a column of the node.
// Census rows pin the LU key lists against the writers (mission cargo keys) and the schema files.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");

const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { TYPED_TABLES } = require("../src/gameStore/shared-schema/version");

const SEP = "\u001f";
const SCHEMA = new Map(TYPED_TABLES);

const opID = "98000716-1";
const moduleID = 1990000002;
const corpMiningCargo = { cargoID: 8, entityID: 980050000122, typeID: 1230, quantity: 420,
  corpMiningHold: opID + ":2129000001:1990000001" };
const corpEncounterWreckRef = { instanceID: 88, planKey: "wave-2", slot: "cruiser-1", token: "kill-2" };
const repairIdentity = { itemID: 9988400001641, ownerID: 2129000002, typeID: 582,
  locationID: 60003760, flagID: 4 };
const repairOperationID = `assigned-repair:${opID}:${repairIdentity.ownerID}`;
const preparedRepair = {
  kind: "assignedHomeRepair", operationID: repairOperationID, opID, corporationID: 98000716,
  characterID: repairIdentity.ownerID, dockedLocationID: repairIdentity.locationID, serviceOwnerID: 1000035,
  chargedAmount: 8750.05, source: repairIdentity,
  request: { corporationID: 98000716, characterID: repairIdentity.ownerID, stationID: repairIdentity.locationID,
    itemID: repairIdentity.itemID, ownerID: repairIdentity.ownerID, opID },
  targetPatches: [{ identity: repairIdentity, before: { damage: 0.1, armorDamage: 0.2, shieldCharge: 0.5 },
    patch: { conditionState: { damage: 0, armorDamage: 0, shieldCharge: 1 } }, key: "conditionState" }],
  completion: null,
};

const CASES = [
  { table: "killmails", wrapper: "records", key: `records${SEP}1`, doc: {
    killID: 1, victimCharacterID: 90000002, finalLivingPilotCharacterID: 90000009,
    attackers: [{ characterID: 90000009, livingPilotCharacterID: 90000009, damageDone: 10 }] } },
  { table: "killmails", wrapper: "pending", key: `pending${SEP}2`, doc: {
    killID: 2, record: { killID: 2, finalLivingPilotCharacterID: 90000009, attackers: [{ livingPilotCharacterID: 90000009 }] } } },
  { table: "missionRuntimeState", wrapper: "charactersByID", key: `charactersByID${SEP}90000001`, doc: {
    characterID: 90000001, missionsByAgentID: { 3001: { cargo: { typeID: 34, quantity: 5, volume: 0.5, hasCargo: true, granted: true,
      placedInWreckID: 11, placedWreckItemID: 12, placedAtMs: 1764300000000, lootedAtMs: 1764300001000, regrantedAtMs: 1764300002000 } } } } },
  { table: "missionRewardSettlements", wrapper: "byOperationID", key: `byOperationID${SEP}op1`, doc: {
    operationID: "op1", agentID: 3001, missionRecord: { cargo: { typeID: 34, quantity: 5, granted: true,
      placedInWreckID: 11, placedWreckItemID: 12, placedAtMs: 1764300000000, lootedAtMs: 1764300001000 } } } },
  { table: "contractSettlements", wrapper: "byContractID", key: `byContractID${SEP}1`, doc: {
    contractID: 1, operationID: "op1", kind: "accept", payload: { walletLegs: [{ legID: "l1", delta: 0,
      result: { success: true, data: { characterID: 90000001, balance: 10, previousBalance: 10, delta: 0, synthetic: true, duplicate: false } } }] } } },
  { table: "contractSettlements", wrapper: "byContractID", key: `byContractID${SEP}2`, doc: {
    contractID: 2, operationID: "op2", kind: "accept", payload: { walletLegs: [{ legID: "l1", delta: 0,
      result: { success: true, data: { characterID: 90000001, balance: 10, previousBalance: 12.345, delta: 0, synthetic: true, duplicate: true } } }] } } },
  // cc61349d probe, settled: the leg's own delta is a STOCK cents field and the stand-in now reports cent-rounded values
  // (portConversionSyntheticCents.test.js), so the leg carries rounded numbers; an unrounded -12.345 here is refused by the stock leg node.
  { table: "contractSettlements", wrapper: "byContractID", key: `byContractID${SEP}3`, doc: {
    contractID: 3, operationID: "op3", kind: "accept", payload: { walletLegs: [{ legID: "l1", delta: -12.34,
      result: { success: true, data: { characterID: 90000001, balance: 100.13, previousBalance: 112.47, delta: -12.34, synthetic: true } } }] } } },
  { table: "npcWrecks", wrapper: "wrecks", key: `wrecks${SEP}5`, doc: { wreckID: 5, capsuleerOutcomeID: "outcome-1" } },
  { table: "npcWrecks", wrapper: "wrecks", key: `wrecks${SEP}6`, doc: {
    wreckID: 6, issuedVictory: { token: "kill-1", kill: { entityID: 5 } } } },
  { table: "npcWrecks", wrapper: "wrecks", key: `wrecks${SEP}8`, doc: {
    wreckID: 8, issuedVictory: { token: "kill-2", kill: { entityID: 7 } },
    issuedImpactHistory: { birth: 1796112614712, typeID: 16997, hits: {
      "d1b3d864-9eba-4a2d-be73-6994d4d67e78": { hullItemID: 9988400001639, opID, characterID: 2129000009 },
    } },
    corpEncounterWreckRef,
  } },
  { table: "walletAuthorityState", key: "corporation:98000002", doc: {
    corporationID: 98000002, wallet: { divisions: { 1000: { key: 1000, balance: 25000 } },
      automaticMainReserve: { schema: 1, version: 3, reserveCents: "1250000" } } } },
  { table: "items", key: "901", doc: {
    itemID: 901, issuedCombatAmmo: { token: "ammo-1" }, issuedRearm: { fingerprint: { binding: 901 }, slots: [] } } },
  { table: "inventorySnapshotJson", installThrough: "items", key: "snapshot-901", doc: {
    itemID: 901, issuedCombatAmmo: { token: "ammo-1" }, issuedRearm: { fingerprint: { binding: 901 }, slots: [] } } },
  { table: "npcWreckItems", wrapper: "items", key: `items${SEP}7`, doc: { wreckItemID: 7, wreckID: 5,
    missionObjective: { characterID: 90000001, agentID: 3001, missionSequence: 4 } } },
  { table: "npcWreckItems", wrapper: "items", key: `items${SEP}9`, doc: {
    wreckItemID: 9, wreckID: 8, typeID: 34, quantity: 2, corpEncounterWreckRef,
  } },
  { table: "repairOperations", wrapper: "operationsByID", key: `operationsByID${SEP}${repairOperationID}`,
    doc: preparedRepair },
  { table: "npcCargo", wrapper: "cargo", key: `cargo${SEP}3`, doc: { cargoID: 3, entityID: 1, cargoPurpose: "freight",
    freightJobID: "job-1", researchTransferToken: "tok-1" } },
  { table: "npcCargo", wrapper: "cargo", key: `cargo${SEP}4`, doc: { cargoID: 4, entityID: 1, cargoPurpose: "freight", freightJobID: null } },
  { table: "npcCargo", wrapper: "cargo", key: "cargo" + SEP + corpMiningCargo.cargoID, doc: corpMiningCargo },
  { table: "npcCargo", wrapper: "miningTransfers", key: "miningTransfers" + SEP + corpMiningCargo.entityID, doc: {
    status: "pending", entityID: corpMiningCargo.entityID, cargo: [corpMiningCargo] } },
  { table: "miningCargoCommits", key: "corp-paid:partial-extraction", doc: { status: "completed",
    cargo: { previous: corpMiningCargo, next: { ...corpMiningCargo, quantity: 630 } } } },
  { table: "miningCargoCommits", key: "paid-corp:" + opID, doc: { [moduleID]: {
    phase: "paid", opID, issuedModuleID: moduleID, issuedHullID: 1990000001,
    elapsedMs: 6000, remainingMs: 9000, chargeGJ: 15, capacitorGJ: 179.8723,
    pose: { position: { x: 23, y: -7, z: 59 } }, extractionKey: "corp-paid:partial-extraction" } } },
];

function open(table) {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  for (const [name, schema] of TYPED_TABLES) { installRuntimeTable(db, name, schema); if (name === table) break; }
  return db;
}

for (const c of CASES) {
  test(`${c.table} ${c.key.replace(SEP, "|")}: record with the LU key saves and reads back equal`, () => {
    const db = open(c.installThrough || c.table);
    if (c.wrapper) db.prepare(`INSERT INTO "${c.table}"(key, json) VALUES (?, ?)`).run(c.wrapper, "{}");
    db.prepare(`INSERT INTO "${c.table}"(key, json) VALUES (?, ?)`).run(c.key, JSON.stringify(c.doc));
    const back = JSON.parse(db.prepare(`SELECT json FROM "${c.table}" WHERE key = ?`).get(c.key).json);
    assert.deepStrictEqual(back, c.doc);
    db.close();
  });
}

test("the typed schema is still closed for an unknown LU key (bite: a made-up key is refused)", () => {
  const db = open("npcWrecks");
  db.prepare('INSERT INTO "npcWrecks"(key, json) VALUES (?, ?)').run("wrecks", "{}");
  assert.throws(() => db.prepare('INSERT INTO "npcWrecks"(key, json) VALUES (?, ?)').run(`wrecks${SEP}5`, JSON.stringify({ wreckID: 5, notAColumn: 1 })), /Invalid|field or shape/);
  db.close();
});

test("assigned home repair completion round-trips, retires, and leaves ordinary station repairs intact", () => {
  const db = open("repairOperations");
  try {
    const put = db.prepare('INSERT INTO "repairOperations"(key, json) VALUES (?, ?)');
    const pick = db.prepare('SELECT json FROM "repairOperations" WHERE key = ?');
    const assigned = `operationsByID${SEP}${repairOperationID}`;
    const ordinary = `operationsByID${SEP}repair-1`;
    const stationRepair = { operationID: "repair-1", characterID: 90000001, chargedAmount: 200.01,
      targetPatches: [{ itemID: 997, categoryID: 6, patch: { conditionState: { damage: 0 } } }] };
    put.run("operationsByID", "{}");
    put.run(ordinary, JSON.stringify(stationRepair));
    put.run(assigned, JSON.stringify(preparedRepair));
    const completed = { ...preparedRepair, completion: {
      operationID: repairOperationID, itemID: repairIdentity.itemID,
      chargedAmount: preparedRepair.chargedAmount, repairedItemIDs: [repairIdentity.itemID],
    } };
    put.run(assigned, JSON.stringify(completed));
    assert.deepEqual(JSON.parse(pick.get(assigned).json), completed);
    assert.throws(() => put.run(assigned, JSON.stringify({ ...completed, unknownKey: 1 })), /field or shape/);
    assert.deepEqual(JSON.parse(pick.get(assigned).json), completed);
    db.prepare('DELETE FROM "repairOperations" WHERE key = ?').run(assigned);
    assert.equal(pick.get(assigned), undefined);
    assert.deepEqual(JSON.parse(pick.get(ordinary).json), stationRepair);
  } finally {
    db.close();
  }
});

// Census: the mission cargo keys LU keeps (objectiveWreckItem.js savedFields, called by stock's normaliser) are exactly the five cargo-node columns.
test("census: every LU mission cargo key the normaliser keeps is a column of the cargo node (pinned list)", () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8").replace(/\r/g, "");
  assert.match(read("../src/services/agent/missionRuntimeState.js"), /\.\.\.luObjectiveWreckItem\.savedFields\(record\.cargo\)/, "the normaliser keeps LU's keys");
  const addOn = read("../src/_secondary/luMissions/objectiveWreckItem.js");
  const m = addOn.match(/function savedFields\(cargo\)[^]*?\[("placedInWreckID"[^\]]*)\]\s*\.map\(\(key\) => \[key, toPositiveInt\(cargo\[key\]/);
  assert.ok(m, "normaliser key list found");
  const keys = [...m[1].matchAll(/"(\w+)"/g)].map(x => x[1]);
  assert.deepStrictEqual(keys, ["placedInWreckID", "placedWreckItemID", "placedAtMs", "lootedAtMs", "regrantedAtMs"]);
  const node = read("../src/gameStore/shared-schema/missionRecordNodes.js");
  const cargo = node.slice(node.indexOf('object("cargo"'), node.indexOf("missionLocation(\"pickupLocation\""));
  assert.deepStrictEqual(keys.filter(k => !cargo.includes(`["${k}",`)), []);
  const writer = read("../src/services/agent/agentMissionRuntime.js") + addOn; // stock's grant and LU's add-on
  const assigned = new Set([...writer.matchAll(/\bitemSpec\.(\w+) = /g)].map(x => x[1]));
  assert.deepStrictEqual([...assigned].sort(), ["granted", "lootedAtMs", "placedAtMs", "placedInWreckID", "placedWreckItemID", "regrantedAtMs"], "pinned itemSpec writers");
});

// Census: each LU key is still written by its writer file and is a column in its schema file (pinned; a rename shows here).
const WRITERS = [
  ["../src/space/combat/killmailTracker.js", "livingPilotCharacterID", "../src/gameStore/shared-schema/killmailSchema.js"],
  ["../src/_secondary/killmails/luKillmails.js", "finalLivingPilotCharacterID", "../src/gameStore/shared-schema/killmailSchema.js"],
  ["../src/services/_shared/syntheticPilotStandIn.js", "previousBalance", "../src/gameStore/shared-schema/walletSchema.js"],
  ["../src/services/_shared/syntheticPilotStandIn.js", "synthetic", "../src/gameStore/shared-schema/walletSchema.js"],
  ["../src/_secondary/npcWrecks/luNpcWrecks.js", "capsuleerOutcomeID", "../src/gameStore/shared-schema/npcCargoSchemas.js"],
  ["../src/_secondary/luMissions/objectiveWreckItem.js", "missionObjective", "../src/gameStore/shared-schema/npcCargoSchemas.js"],
  ["../src/space/npc/nativeNpcService.js", "cargoPurpose", "../src/gameStore/shared-schema/npcCargoSchemas.js"],
  ["../src/space/npc/nativeNpcService.js", "freightJobID", "../src/gameStore/shared-schema/npcCargoSchemas.js"],
  ["../src/services/mining/npcMiningCargo.js", "corpMiningHold", "../src/gameStore/shared-schema/npcCargoSchemas.js"],
];
for (const [writer, key, schema] of WRITERS) {
  test(`census: LU key ${key} is written by ${path.basename(writer)} and is a column in ${path.basename(schema)}`, () => {
    assert.ok(fs.readFileSync(path.join(__dirname, writer), "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "").includes(key), "writer still writes the key (renamed? update the census)");
    assert.ok(fs.readFileSync(path.join(__dirname, schema), "utf8").includes(`["${key}",`) || fs.readFileSync(path.join(__dirname, schema), "utf8").includes(`object("${key}"`), "schema column");
  });
}

test("bite: an UNROUNDED wallet-leg delta (-12.345) is still refused by the stock cents leg node (the writer must round)", () => {
  const db = open("contractSettlements");
  db.prepare('INSERT INTO "contractSettlements"(key, json) VALUES (?, ?)').run("byContractID", "{}");
  const doc = { contractID: 4, operationID: "op4", kind: "accept", payload: { walletLegs: [{ legID: "l1", delta: -12.345,
    result: { success: true, data: { characterID: 90000001, balance: 100.13, delta: -12.345, synthetic: true } } }] } };
  assert.throws(() => db.prepare('INSERT INTO "contractSettlements"(key, json) VALUES (?, ?)').run(`byContractID${SEP}4`, JSON.stringify(doc)),
    /Invalid contract_wallet_legs field or shape/);
  db.close();
});
