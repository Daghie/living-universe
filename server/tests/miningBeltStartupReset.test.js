require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const mining = require("../src/services/mining/miningRuntimeState");

const SYSTEM_ID = 30000142;
const row = (entityID, overrides = {}) => ({
  version: 1, revision: 0, entityID, visualTypeID: 17, beltID: 0, fieldStyleID: null,
  siteInstanceID: 0, yieldTypeID: 16262, yieldKind: "ice", unitVolume: 1000,
  originalQuantity: 100, remainingQuantity: 100, originalRadius: 500, updatedAtMs: 1, ...overrides,
});

test("startup belt reset keeps half-mined generated ice and still refills ordinary belts", () => {
  mining.resetPersistedBeltAsteroidState(); // initialize adoption before exercising normal downtime
  const ids = { belt: 910000001, lowsec: 910000002, ice: 910000003, loose: 910000004 };
  mining.writePersistedSystemEntity(SYSTEM_ID, ids.belt, row(ids.belt, { beltID: 40000001, yieldKind: "ore", remainingQuantity: 5 }));
  mining.writePersistedSystemEntity(SYSTEM_ID, ids.lowsec, row(ids.lowsec, { beltID: 99, fieldStyleID: "lowsec-anomaly", remainingQuantity: 6 }));
  mining.writePersistedSystemEntity(SYSTEM_ID, ids.ice, row(ids.ice, {
    beltID: 91000001, fieldStyleID: "universe-generated-mining", siteInstanceID: 7, remainingQuantity: 37 }));
  mining.writePersistedSystemEntity(SYSTEM_ID, ids.loose, row(ids.loose, { remainingQuantity: 8 }));

  const result = mining.resetPersistedBeltAsteroidState();
  assert.ok(result.entitiesCleared >= 1);

  const rows = mining.readPersistedSystemEntities(SYSTEM_ID);
  assert.equal(rows[String(ids.belt)], undefined, "ordinary belt depletion is cleared on startup");
  assert.equal(rows[String(ids.ice)].remainingQuantity, 37, "generated ice keeps its depletion across restart");
  assert.equal(rows[String(ids.lowsec)].remainingQuantity, 6);
  assert.equal(rows[String(ids.loose)].remainingQuantity, 8);
});

// #608: the startup reset (owner D2) is the belts' refill, not a re-roll. It used to delete
// /systems/<id>/belts too, so every boot drew each belt again from the current ore catalog and a
// catalog change (the empire deep-ores switch) changed the ore in belts players had already seen.
// Owner ore numbers (28 Nov 2026; decision 4 Dec 2026) supersede #689's first-adoption keep: the
// first boot on a world whose marker is version 1 or missing redraws every belt once under the new
// ore distribution and writes version 2; later marked downtime refills and keeps the generation.
const database = require("../src/gameStore");
const MARKER = "/beltGenerationsKept";
const generationOf = typeIDs => ({ version: 2, source: "legacy-systemID", sourceSha256: null, fieldSeed: 7, fieldStyleID: "test-belt",
  fieldProfile: { count: typeIDs.length }, fieldOrigin: { x: 1, y: 2, z: 3 }, geometryRngSkip: 4, typeIDs });

test("the first boot on this build redraws older belt generations and ordinary rocks once, then keeps them (#608 N1, owner ore redraw)", () => {
  database.remove(mining.MINING_RUNTIME_TABLE, MARKER);
  const systemID = 30002812, beltID = 40000981;
  mining.persistBeltGeneration(systemID, beltID, generationOf([1224, 1225]));
  const rockID = 910000031;
  mining.writePersistedSystemEntity(systemID, rockID, row(rockID, { beltID, yieldKind: "ore", yieldTypeID: 1224, remainingQuantity: 13 }));
  const first = mining.resetPersistedBeltAsteroidState();
  assert.equal(mining.readPersistedBeltGeneration(systemID, beltID), null, "the older generation is drawn again once");
  assert.equal(database.read(mining.MINING_RUNTIME_TABLE, MARKER).data?.version, 2, "the redraw marker is saved (version 2 = ore distribution)");
  assert.equal(mining.readPersistedSystemEntities(systemID)[String(rockID)], undefined, "the older ordinary rock is dropped with it");
  assert.equal(first.markerWritten, true);
  assert.ok(first.generationsDropped >= 1);
  const redrawn = generationOf([1224, 1225, 1226]);
  mining.persistBeltGeneration(systemID, beltID, redrawn);
  mining.writePersistedSystemEntity(systemID, rockID, row(rockID, { beltID, yieldKind: "ore", yieldTypeID: 1224, remainingQuantity: 13 }));
  const second = mining.resetPersistedBeltAsteroidState();
  assert.deepEqual(mining.readPersistedBeltGeneration(systemID, beltID), redrawn, "kept from the next boot on");
  assert.equal(mining.readPersistedSystemEntities(systemID)[String(rockID)], undefined, "later normal downtime still refills ordinary rocks");
  assert.equal(second.markerWritten, false);
  assert.equal(second.generationsDropped, 0);
});

test("the first-boot redraw happens once and does not repeat on a marked world", () => {
  database.remove(mining.MINING_RUNTIME_TABLE, MARKER);
  const systemID = 30002813, beltID = 40000982, rockID = 910000032, moonID = 910000033;
  mining.persistBeltGeneration(systemID, beltID, generationOf([1224]));
  mining.writePersistedSystemEntity(systemID, rockID, row(rockID, { beltID, yieldTypeID: 1224, remainingQuantity: 13 }));
  mining.writePersistedSystemEntity(systemID, moonID, row(moonID, { beltID, resourceSource: "moon-belt", remainingQuantity: 19 }));

  const first = mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
  assert.ok(first.generationsDropped > 0);
  assert.equal(first.markerWritten, true);
  assert.equal(first.keepMode, "all");
  assert.equal(first.rocksKept, 0);
  assert.ok(!mining.readPersistedBeltGeneration(systemID, beltID));
  assert.equal(mining.readPersistedSystemEntities(systemID)[String(rockID)], undefined);
  assert.equal(mining.readPersistedSystemEntities(systemID)[String(moonID)].remainingQuantity, 19);

  mining.persistBeltGeneration(systemID, beltID, generationOf([1225]));
  const next = mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
  assert.equal(next.generationsDropped, 0);
  assert.equal(next.markerWritten, false);
  assert.deepEqual(mining.readPersistedBeltGeneration(systemID, beltID)?.typeIDs, [1225]);
  assert.equal(mining.readPersistedSystemEntities(systemID)[String(moonID)].remainingQuantity, 19);
});

test("a due first-boot belt redraw waits for a durable extraction against a partially depleted belt rock", () => {
  const commits = require("../src/services/mining/miningCargoCommits");
  const systemID = 30002814, beltID = 40000983, rockID = 910000034;
  const key = "extraction-before-first-belt-start";
  database.remove(mining.MINING_RUNTIME_TABLE, MARKER);
  mining.persistBeltGeneration(systemID, beltID, { ...generationOf([1224]), fieldStyleID: "asteroid-belt" });
  mining.writePersistedSystemEntity(systemID, rockID, row(rockID, { beltID, yieldKind: "ore",
    yieldTypeID: 1224, remainingQuantity: 13 }));
  const rock = () => mining.readPersistedSystemEntities(systemID)[String(rockID)];
  const before = rock();
  assert.equal(database.flushTableSync(mining.MINING_RUNTIME_TABLE).success, true);
  const receipt = { status: "pending", commandID: key, actorID: 910010001, resourceID: rockID,
    systemID, cycleMs: 2, previousState: before,
    state: { ...before, remainingQuantity: 8, updatedAtMs: 2, lastCargoCommit: key },
    transferred: 0, mined: 5, wasted: 0, cargo: null };
  database.ensureTable("miningCargoCommits");
  assert.equal(database.write("miningCargoCommits", "/" + key, receipt).success, true);
  assert.equal(database.flushTableSync("miningCargoCommits").success, true);
  assert.equal(database.readPersisted("miningCargoCommits", "/" + key).data.status, "pending");

  const waiting = mining.resetPersistedBeltAsteroidState();
  assert.equal(waiting.rerollDeferred, true);
  assert.equal(waiting.markerWritten, false);
  assert.equal(waiting.generationsDropped, 0);
  assert.equal(database.read(mining.MINING_RUNTIME_TABLE, MARKER).errorMsg, "ENTRY_NOT_FOUND");
  assert.deepEqual(mining.readPersistedBeltGeneration(systemID, beltID)?.typeIDs, [1224]);
  assert.deepEqual(rock(), before);
  const recovered = commits.reconcileResource(systemID, rockID);
  assert.equal(recovered.success, true, recovered.errorMsg);
  assert.equal(rock().remainingQuantity, 8);
  assert.equal(database.readPersisted("miningCargoCommits", "/" + key).data.status, "completed");
  assert.equal(commits.reconcileResource(systemID, rockID).success, true);
  assert.equal(rock().remainingQuantity, 8);

  const ready = mining.resetPersistedBeltAsteroidState();
  assert.equal(ready.rerollDeferred, false);
  assert.equal(ready.markerWritten, true);
  assert.ok(ready.generationsDropped > 0);
  assert.ok(!mining.readPersistedBeltGeneration(systemID, beltID));
});

// The deferral must also cover a paid Corp cycle (slot phase "paid"): such a slot can aim at a
// pristine rock with no separate row, so the belt generation is the only saved state it needs.
// It closes as phase "extracted" (miningCargoCommits finishPaidCorpMining), after which the
// redraw runs. This is the paid-corp branch of savedExtractionNeedsBeltState.
test("a due first-boot belt redraw waits for an unpaid paid-Corp cycle and runs once it completes", () => {
  const systemID = 30002815, beltID = 40000984, opID = "30001-42", moduleID = 910000041;
  database.remove(mining.MINING_RUNTIME_TABLE, MARKER);
  mining.persistBeltGeneration(systemID, beltID, { ...generationOf([1224]), fieldStyleID: "asteroid-belt" });
  const scopePath = "/paid-corp:" + opID;
  const paidSlot = {
    phase: "paid", opID, characterID: 910010002, issuedHullID: 910020001, issuedModuleID: moduleID,
    moduleTypeID: 483, moduleFlagID: 92, entityID: 910030001, projectedModuleID: moduleID,
    ownerInstanceID: 42, systemID, targetID: 50001234, admittedAtMs: 1, durationMs: 60000,
    extractionKey: `corp-paid:${opID}:${moduleID}:42:1`, elapsedMs: 1000, remainingMs: 59000,
    chargeGJ: 10, capacitorGJ: 90,
    pose: { position: { x: 1, y: 2, z: 3 }, direction: { x: 0, y: 1, z: 0 }, velocity: { x: 0, y: 0, z: 0 } },
  };
  database.ensureTable("miningCargoCommits");
  assert.equal(database.write("miningCargoCommits", scopePath, { [moduleID]: paidSlot }).success, true);
  assert.equal(database.flushTableSync("miningCargoCommits").success, true);

  const waiting = mining.resetPersistedBeltAsteroidState();
  assert.equal(waiting.rerollDeferred, true);
  assert.equal(waiting.markerWritten, false);
  assert.equal(waiting.generationsDropped, 0);
  assert.equal(database.read(mining.MINING_RUNTIME_TABLE, MARKER).errorMsg, "ENTRY_NOT_FOUND");
  assert.deepEqual(mining.readPersistedBeltGeneration(systemID, beltID)?.typeIDs, [1224]);

  // The cycle closes as the real completion writes it: phase "extracted", remainingMs 0.
  assert.equal(database.write("miningCargoCommits", scopePath,
    { [moduleID]: { ...paidSlot, phase: "extracted", elapsedMs: paidSlot.durationMs, remainingMs: 0 } }).success, true);
  assert.equal(database.flushTableSync("miningCargoCommits").success, true);

  const ready = mining.resetPersistedBeltAsteroidState();
  assert.equal(ready.rerollDeferred, false);
  assert.equal(ready.markerWritten, true);
  assert.ok(ready.generationsDropped > 0);
  assert.ok(!mining.readPersistedBeltGeneration(systemID, beltID));
});

// A deferred redraw must not also defer the ordinary belt refill: the startup reset is the only
// refill, so a deferred boot keeps the rocks saved receipts/slots name but refills every other
// mined-out ordinary rock, exactly as a later boot does.
test("a deferred first-boot redraw still refills ordinary belts but keeps the rocks saved work names", t => {
  const systemA = 30002816, beltA = 40000985, rockA = 910000042;
  const systemB = 30002817, beltB = 40000986, rockB = 910000043;
  const key = "extraction-kept-while-deferred";
  // Leave the table clean for the rows after this one, even when an assertion fails.
  t.after(() => {
    database.remove("miningCargoCommits", "/" + key);
    database.flushTableSync("miningCargoCommits");
    mining.resetPersistedBeltAsteroidState();
  });
  database.remove(mining.MINING_RUNTIME_TABLE, MARKER);
  mining.persistBeltGeneration(systemA, beltA, { ...generationOf([1224]), fieldStyleID: "asteroid-belt" });
  mining.persistBeltGeneration(systemB, beltB, { ...generationOf([1225]), fieldStyleID: "asteroid-belt" });
  mining.writePersistedSystemEntity(systemA, rockA, row(rockA, { beltID: beltA, yieldKind: "ore", yieldTypeID: 1224, remainingQuantity: 13 }));
  mining.writePersistedSystemEntity(systemB, rockB, row(rockB, { beltID: beltB, yieldKind: "ore", yieldTypeID: 1225, remainingQuantity: 9 }));
  const beforeA = mining.readPersistedSystemEntities(systemA)[String(rockA)];
  assert.equal(database.flushTableSync(mining.MINING_RUNTIME_TABLE).success, true);
  const receipt = { status: "pending", commandID: key, actorID: 910010003, resourceID: rockA,
    systemID: systemA, cycleMs: 2, previousState: beforeA,
    state: { ...beforeA, remainingQuantity: 8, updatedAtMs: 2, lastCargoCommit: key },
    transferred: 0, mined: 5, wasted: 0, cargo: null };
  database.ensureTable("miningCargoCommits");
  assert.equal(database.write("miningCargoCommits", "/" + key, receipt).success, true);
  assert.equal(database.flushTableSync("miningCargoCommits").success, true);

  const waiting = mining.resetPersistedBeltAsteroidState();
  assert.equal(waiting.rerollDeferred, true);
  assert.equal(waiting.markerWritten, false);
  assert.equal(waiting.generationsDropped, 0);
  assert.equal(database.read(mining.MINING_RUNTIME_TABLE, MARKER).errorMsg, "ENTRY_NOT_FOUND");
  assert.deepEqual(mining.readPersistedBeltGeneration(systemA, beltA)?.typeIDs, [1224]);
  assert.deepEqual(mining.readPersistedBeltGeneration(systemB, beltB)?.typeIDs, [1225]);
  assert.ok(waiting.entitiesCleared >= 1, "the unrelated mined-out rock is refilled while the redraw is deferred");
  assert.equal(mining.readPersistedSystemEntities(systemB)[String(rockB)], undefined,
    "an unrelated mined-out ordinary rock refills on a deferred boot");
  assert.deepEqual(mining.readPersistedSystemEntities(systemA)[String(rockA)], beforeA,
    "the receipt-named rock keeps its saved state");

  // Completing the saved extraction lets the redraw land on the next boot, as it does in the world
  // (the boot reconcile settles every pending receipt).
  const commits = require("../src/services/mining/miningCargoCommits");
  const recovered = commits.reconcile();
  assert.equal(recovered.success, true, recovered.errorMsg);
  assert.equal(database.readPersisted("miningCargoCommits", "/" + key).data.status, "completed");
  const redrawn = mining.resetPersistedBeltAsteroidState();
  assert.equal(redrawn.rerollDeferred, false);
  assert.equal(redrawn.markerWritten, true);
  assert.ok(redrawn.generationsDropped > 0);
});

// The paid-slot half of the protection: a slot with phase "paid" names its rock by targetID, so a
// deferred boot keeps that rock while an un-named ordinary rock in the same system still refills.
test("a deferred first-boot redraw keeps the rock a paid Corp slot names", t => {
  const systemID = 30002818, beltID = 40000987, rockID = 910000044, otherID = 910000045;
  const opID = "30001-43", moduleID = 910000043;
  const scopePath = "/paid-corp:" + opID;
  t.after(() => {
    database.remove("miningCargoCommits", scopePath);
    database.flushTableSync("miningCargoCommits");
    mining.resetPersistedBeltAsteroidState();
  });
  database.remove(mining.MINING_RUNTIME_TABLE, MARKER);
  mining.persistBeltGeneration(systemID, beltID, { ...generationOf([1226]), fieldStyleID: "asteroid-belt" });
  mining.writePersistedSystemEntity(systemID, rockID, row(rockID, { beltID, yieldKind: "ore", yieldTypeID: 1226, remainingQuantity: 7 }));
  mining.writePersistedSystemEntity(systemID, otherID, row(otherID, { beltID, yieldKind: "ore", yieldTypeID: 1226, remainingQuantity: 11 }));
  const before = mining.readPersistedSystemEntities(systemID)[String(rockID)];
  assert.equal(database.flushTableSync(mining.MINING_RUNTIME_TABLE).success, true);
  database.ensureTable("miningCargoCommits");
  const paidSlot = {
    phase: "paid", opID, characterID: 910010004, issuedHullID: 910020002, issuedModuleID: moduleID,
    moduleTypeID: 483, moduleFlagID: 92, entityID: 910030002, projectedModuleID: moduleID,
    ownerInstanceID: 43, systemID, targetID: rockID, admittedAtMs: 1, durationMs: 60000,
    extractionKey: `corp-paid:${opID}:${moduleID}:43:1`, elapsedMs: 1000, remainingMs: 59000,
    chargeGJ: 10, capacitorGJ: 90,
    pose: { position: { x: 1, y: 2, z: 3 }, direction: { x: 0, y: 1, z: 0 }, velocity: { x: 0, y: 0, z: 0 } },
  };
  assert.equal(database.write("miningCargoCommits", scopePath, { [moduleID]: paidSlot }).success, true);
  assert.equal(database.flushTableSync("miningCargoCommits").success, true);

  const waiting = mining.resetPersistedBeltAsteroidState();
  assert.equal(waiting.rerollDeferred, true);
  assert.equal(waiting.markerWritten, false);
  assert.equal(waiting.generationsDropped, 0);
  assert.deepEqual(mining.readPersistedBeltGeneration(systemID, beltID)?.typeIDs, [1226]);
  assert.deepEqual(mining.readPersistedSystemEntities(systemID)[String(rockID)], before,
    "the rock the paid slot names keeps its saved state");
  assert.equal(mining.readPersistedSystemEntities(systemID)[String(otherID)], undefined,
    "an un-named ordinary rock still refills on a deferred boot");

  // Closing the slot (the real completion shape) lets the redraw land on the next boot.
  assert.equal(database.write("miningCargoCommits", scopePath,
    { [moduleID]: { ...paidSlot, phase: "extracted", elapsedMs: paidSlot.durationMs, remainingMs: 0 } }).success, true);
  assert.equal(database.flushTableSync("miningCargoCommits").success, true);
  const redrawn = mining.resetPersistedBeltAsteroidState();
  assert.equal(redrawn.rerollDeferred, false);
  assert.equal(redrawn.markerWritten, true);
  assert.ok(redrawn.generationsDropped > 0);
});

test("startup belt reset refills a belt but keeps its saved generation, so its ore types never re-roll (#608)", t => {
  mining.resetPersistedBeltAsteroidState(); // the marker exists, as on every boot after the first
  const systemID = 30002811, beltID = 40000980, partID = 910000021, emptyID = 910000022;
  // 120 rocks, about one belt: the bytes this costs per belt go to the PR (R14 N3).
  const generation = generationOf(Array.from({ length: 120 }, (_, i) => [1224, 1225, 1227, 11396][i % 4]));
  mining.persistBeltGeneration(systemID, beltID, generation);
  mining.writePersistedSystemEntity(systemID, partID, row(partID, { beltID, yieldTypeID: 1225, yieldKind: "ore", remainingQuantity: 5 }));
  mining.writePersistedSystemEntity(systemID, emptyID, row(emptyID, { beltID, yieldTypeID: 11396, yieldKind: "ore", remainingQuantity: 0 }));

  for (const boot of [1, 2]) {
    const result = mining.resetPersistedBeltAsteroidState();
    assert.deepEqual(mining.readPersistedBeltGeneration(systemID, beltID), generation, `boot ${boot}: the belt keeps its rocks' ore types`);
    assert.equal(result.generationsDropped, 0, `boot ${boot}`);
    assert.ok(result.generationsKept >= 1, `boot ${boot}`);
    const rows = mining.readPersistedSystemEntities(systemID);
    assert.equal(rows[String(partID)], undefined, `boot ${boot}: the half-mined rock refills`);
    assert.equal(rows[String(emptyID)], undefined, `boot ${boot}: the mined-out rock refills`);
  }
  t.diagnostic(`BELTGEN bytesPerBelt(120 rocks)=${Buffer.byteLength(JSON.stringify(generation))}`);
});

// Legacy generated rows (beltID 0, no siteInstanceID) cannot be tied to the active
// instance: entity IDs are slot-derived and reused by every rotation, so adopting
// their depletion could carry an expired instance's loss into a fresh field. They
// refill once at upgrade, as they did on every wake before generations existed.
test("generated-ice reconcile refills a legacy row but preserves the same generation", () => {
  const { reconcileGeneratedMiningRuntimeState } =
    require("../src/services/dungeon/dungeonUniverseRuntime")._testing;
  const legacyID = 910000011;
  const currentID = 910000012;
  const member = (entityID) => ({ entityID, visualTypeID: 17, yieldTypeID: 16262, yieldKind: "ice",
    unitVolume: 1000, originalQuantity: 100, remainingQuantity: 100, originalRadius: 500 });
  const definition = { solarSystemID: SYSTEM_ID, siteFamily: "ice", siteID: 91000002, instanceID: 8,
    spawnState: { members: [member(legacyID), member(currentID)] } };
  mining.writePersistedSystemEntity(SYSTEM_ID, legacyID, row(legacyID, { remainingQuantity: 10 }));
  mining.writePersistedSystemEntity(SYSTEM_ID, currentID, row(currentID, {
    beltID: 91000002, fieldStyleID: "universe-generated-mining", siteInstanceID: 8, remainingQuantity: 20 }));

  reconcileGeneratedMiningRuntimeState([definition], [SYSTEM_ID], Date.now());

  const rows = mining.readPersistedSystemEntities(SYSTEM_ID);
  assert.equal(rows[String(legacyID)].remainingQuantity, 100);
  assert.equal(rows[String(legacyID)].siteInstanceID, 8);
  assert.equal(rows[String(currentID)].remainingQuantity, 20);
});

// Owner ore numbers (28 Nov 2026): every belt is drawn ONCE MORE on the install that ships the new ore distribution. A world
// already past b30.3 has the keep marker but not the redraw marker: it drops its generations once, writes the redraw marker, and
// a restart keeps the redrawn belts (no second redraw).
test("(d) a b30.3-era world (keep marker version 1) redraws its belts once on the ore-distribution install; restarts keep the redrawn belts", () => {
  mining.resetPersistedBeltAsteroidState();
  database.write(mining.MINING_RUNTIME_TABLE, MARKER, { version: 1, sinceMs: 1764300000000 }); // what an installed b30.3 world looks like
  const systemID = 30002813, beltID = 40000982;
  mining.persistBeltGeneration(systemID, beltID, generationOf([1224, 1225]));
  const first = mining.resetPersistedBeltAsteroidState();
  assert.equal(mining.readPersistedBeltGeneration(systemID, beltID), null, "the belt is drawn again once");
  assert.ok(first.generationsDropped >= 1);
  assert.equal(first.markerWritten, true);
  assert.equal(database.read(mining.MINING_RUNTIME_TABLE, MARKER).data?.version, 2, "the same marker row now says redrawn");
  const redrawn = generationOf([1223, 22, 1224]);
  mining.persistBeltGeneration(systemID, beltID, redrawn);
  for (const boot of [2, 3]) {
    const again = mining.resetPersistedBeltAsteroidState();
    assert.deepEqual(mining.readPersistedBeltGeneration(systemID, beltID), redrawn, `boot ${boot}: the redrawn belt is kept`);
    assert.equal(again.generationsDropped, 0, `boot ${boot}: no second redraw`);
    assert.equal(again.markerWritten, false, `boot ${boot}`);
  }
});

// Converted v35 store (ship converter, F1 of the R29 review): the typed miningRuntimeState table only accepts the keys its roots
// name. Every row the two boots write, root AND nested, is replayed into a real typed table that already holds the b30.3 marker
// row and the converted world's saved system document; a new key (the first design's /beltOreRedraw) is refused there
// (RAISE ABORT 'Unrecognized miningRuntimeState record key').
test("(d) converted typed store: both boots' writes, nested keys included, are accepted by the typed table (no new key)", () => {
  const Database = require("better-sqlite3");
  const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  installRuntimeTable(db, "miningRuntimeState", "miningSchemas.js");
  const insert = db.prepare('INSERT INTO "miningRuntimeState"(key, json) VALUES (?, ?)'), remove = db.prepare('DELETE FROM "miningRuntimeState" WHERE key = ?');
  const put = { run: (key, json) => { remove.run(key); insert.run(key, json); } }; // the typed table is a view: replace = delete + insert
  const systemID = 30002813, beltID = 40000982, ORE = 910000041, ICE = 910000042;
  const systemsKey = `systems\u001f${systemID}`;
  put.run("beltGenerationsKept", JSON.stringify({ version: 1, sinceMs: 1764300000000 })); // the converted b30.3 world
  database.remove(mining.MINING_RUNTIME_TABLE, "/beltOreRedraw"); // (a816c5d0b's extra key; absent in a b30.3 world)
  mining.persistBeltGeneration(systemID, beltID, generationOf([1224, 1225]));
  mining.writePersistedSystemEntity(systemID, ORE, row(ORE, { beltID, yieldKind: "ore", yieldTypeID: 1224 }));
  mining.writePersistedSystemEntity(systemID, ICE, row(ICE, {
    beltID: 91000001, fieldStyleID: "universe-generated-mining", siteInstanceID: 7, remainingQuantity: 37 }));
  // The converted world's own system document must be storable as it stands (belts and rock rows included).
  const beforeBootJson = JSON.stringify(database.read(mining.MINING_RUNTIME_TABLE, `/systems/${systemID}`).data);
  assert.ok(beforeBootJson.includes(`"${beltID}"`) && beforeBootJson.includes(`"${ICE}"`), "the converted world has a saved generation and rock");
  put.run(systemsKey, beforeBootJson);
  const written = [];
  const realWrite = database.write;
  database.write = (table, key, value, ...rest) => { if (table === mining.MINING_RUNTIME_TABLE) written.push([key, value]); return realWrite.call(database, table, key, value, ...rest); };
  try {
    database.write(mining.MINING_RUNTIME_TABLE, MARKER, { version: 1, sinceMs: 1764300000000 });
    written.length = 0;
    mining.resetPersistedBeltAsteroidState(); // boot 1: redraw (marker root + the nested system document)
    mining.resetPersistedBeltAsteroidState(); // boot 2: keeps
  } finally { database.write = realWrite; }
  assert.deepEqual(written.map(([key]) => key).sort(), [MARKER, `/systems/${systemID}/entities`].sort(),
    "boot 1 writes the existing marker key AND a nested system key; boot 2 writes nothing");
  for (const [key, value] of written) {
    if (key === MARKER) { put.run("beltGenerationsKept", JSON.stringify(value)); continue; }
    // A nested key's typed row is its root document: /systems/<id>/entities is stored as systems<US><id>.
    put.run(systemsKey, JSON.stringify(database.read(mining.MINING_RUNTIME_TABLE, `/systems/${systemID}`).data)); // throws on a bad key or field
  }
  assert.equal(JSON.parse(db.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get("beltGenerationsKept").json).version, 2);
  const stored = JSON.parse(db.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(systemsKey).json);
  assert.ok(stored.entities[String(ICE)], "the retained ice rock survives the typed round trip");
  assert.equal(stored.entities[String(ORE)], undefined, "the redrawn ordinary rock was cleared");
  assert.equal(stored.belts, undefined, "the dropped generation is gone");
  // The control: the typed table really refuses an unknown key (otherwise "accepted" above would prove nothing).
  assert.throws(() => put.run("beltOreRedraw", JSON.stringify({ version: 1, sinceMs: 1 })), /Unrecognized miningRuntimeState record key/);
  db.close();
});
