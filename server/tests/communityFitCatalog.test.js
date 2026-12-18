"use strict";

// The FitALL community fits reach the PLAYER's Fitting window (Hulls & Fits >
// Filter: Community Fittings) from a read-only list shipped with LU. These
// tests drive the real corpFittingMgr handler on a 3-fit fixture in the same
// shape as communityFits/fitall-community-fits-v1.json, and prove that nothing
// is written into the world's savedFittings table.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const reference = require("./helpers/referenceData").linkReferenceData();
// Fits are validated against item types; without reference data every one is dropped.
const skip = reference.available ? false : reference.reason;

const gameStore = require(path.join(repoRoot, "server/src/gameStore"));
const fittingStore = require(
  path.join(repoRoot, "server/src/_secondary/fitting/fittingStore"),
);
const catalogModule = require(
  path.join(repoRoot, "server/src/_secondary/fitting/communityFits/communityFitCatalog"),
);
const CorpFittingMgrService = require(
  path.join(repoRoot, "server/src/services/fitting/corpFittingMgrService"),
);
const ShipService = require(path.join(repoRoot, "server/src/services/ship/shipService"));

const FIXTURE = path.join(__dirname, "fixtures/communityFits/fitall-community-fits-fixture.json");
const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
const COMMUNITY = fittingStore.COMMUNITY_FITTING_CORP;

function useCatalogFile(filePath) {
  catalogModule.setCommunityFitCatalogPathForTests(filePath);
  fittingStore.resetSavedFittingStoreForTests();
}

function scratchFile(name, contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "community-fits-"));
  const file = path.join(dir, name);
  if (contents !== undefined) {
    fs.writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  }
  return file;
}

function silentLog() {
  const lines = [];
  const push = (level) => (message) => lines.push(`${level}: ${message}`);
  return { lines, info: push("info"), warn: push("warn"), debug: push("debug"), error: push("error") };
}

// The handler returns a CachedMethodCallResult whose second argument carries the
// raw payload in a substream; unwrap it back to the util.KeyVal records.
function communityRecordsFromHandler() {
  const result = new CorpFittingMgrService().Handle_GetCommunityFittings([], {});
  assert.equal(result.type, "object");
  const substream = result.args[1];
  assert.equal(substream.type, "substream");
  return decodeFittingDict(substream.value);
}

function decodeFittingDict(dict) {
  assert.equal(dict.type, "dict");
  return dict.entries.map(([fittingID, keyVal]) => {
    assert.equal(keyVal.name, "util.KeyVal");
    const fields = Object.fromEntries(keyVal.args.entries);
    return {
      key: fittingID,
      keys: keyVal.args.entries.map(([name]) => name),
      fittingID: fields.fittingID,
      ownerID: fields.ownerID,
      shipTypeID: fields.shipTypeID,
      name: fields.name,
      description: fields.description,
      savedDate: fields.savedDate,
      fitData: fields.fitData.items.map((tuple) => tuple.items),
    };
  });
}

function savedFittingsSnapshot() {
  const result = gameStore.read("savedFittings", "/");
  return JSON.stringify(result && result.success ? result.data : null);
}

test.afterEach(() => {
  catalogModule.setCommunityFitCatalogPathForTests(null);
  fittingStore.resetSavedFittingStoreForTests();
});

test("GetCommunityFittings returns every fixture fit through the real handler", { skip }, () => {
  useCatalogFile(FIXTURE);
  const records = communityRecordsFromHandler();
  assert.equal(records.length, fixture.fits.length);
  const byName = new Map(records.map((record) => [record.name, record]));
  for (const fit of fixture.fits) {
    const record = byName.get(fit.name);
    assert.ok(record, `missing ${fit.name}`);
    assert.equal(record.shipTypeID, fit.shipTypeID);
    assert.equal(record.ownerID, COMMUNITY);
    assert.equal(record.description, fit.description);
    assert.equal(record.key, record.fittingID);
    assert.deepEqual(
      [...record.fitData].sort((a, b) => a[1] - b[1] || a[0] - b[0]),
      [...fit.fitData].sort((a, b) => a[1] - b[1] || a[0] - b[0]),
      `${fit.name} fitData (types, flags, quantities)`,
    );
  }
});

test("community fit payloads have the same shape as a player's saved fittings", { skip }, () => {
  useCatalogFile(FIXTURE);
  const pilotID = 90000501;
  const fit = fixture.fits[0];
  const saved = fittingStore.saveFitting(pilotID, {
    shipTypeID: fit.shipTypeID,
    name: "My Vexor",
    description: "player copy",
    fitData: fit.fitData,
  }, fittingStore.OWNER_SCOPE.CHARACTER);
  assert.equal(saved.success, true, JSON.stringify(saved));
  const player = decodeFittingDict(
    fittingStore.getOwnerFittingsResponse(pilotID, fittingStore.OWNER_SCOPE.CHARACTER),
  );
  const community = communityRecordsFromHandler();
  assert.equal(player.length, 1);
  for (const record of community) {
    assert.deepEqual(record.keys, player[0].keys);
    assert.equal(record.savedDate.type, player[0].savedDate.type);
    assert.equal(typeof record.fittingID, typeof player[0].fittingID);
  }
});

test("community fittings are read-only: save, update, rename and delete are refused", { skip }, () => {
  useCatalogFile(FIXTURE);
  const [first] = communityRecordsFromHandler();
  const fit = fixture.fits[1];
  const scope = fittingStore.OWNER_SCOPE.COMMUNITY;
  const rawFit = { shipTypeID: fit.shipTypeID, name: "Mine now", description: "", fitData: fit.fitData };
  assert.equal(fittingStore.saveFitting(COMMUNITY, rawFit, scope).errorMsg, "COMMUNITY_FITTINGS_READ_ONLY");
  assert.equal(fittingStore.saveManyFittings(COMMUNITY, [rawFit], scope).errorMsg, "COMMUNITY_FITTINGS_READ_ONLY");
  assert.equal(
    fittingStore.updateFitting(COMMUNITY, first.fittingID, rawFit, scope).errorMsg,
    "COMMUNITY_FITTINGS_READ_ONLY",
  );
  assert.equal(
    fittingStore.updateFittingNameAndDescription(first.fittingID, COMMUNITY, "x", "y", scope).errorMsg,
    "COMMUNITY_FITTINGS_READ_ONLY",
  );
  assert.equal(fittingStore.deleteFitting(COMMUNITY, first.fittingID, scope).errorMsg, "COMMUNITY_FITTINGS_READ_ONLY");
  assert.equal(
    fittingStore.deleteManyFittings(COMMUNITY, [first.fittingID], scope).errorMsg,
    "COMMUNITY_FITTINGS_READ_ONLY",
  );
  assert.throws(
    () => new CorpFittingMgrService().Handle_SaveFitting([COMMUNITY, rawFit], { corpid: COMMUNITY }),
  );
  assert.throws(
    () => new CorpFittingMgrService().Handle_DeleteFitting([COMMUNITY, first.fittingID], { corpid: COMMUNITY }),
  );
  assert.equal(communityRecordsFromHandler().length, fixture.fits.length);
});

test("serving community fits writes nothing into the world's savedFittings table", { skip }, () => {
  useCatalogFile(FIXTURE);
  // Initialise the store as any player fitting call would, then snapshot.
  fittingStore.getOwnerFittings(90000502);
  const before = savedFittingsSnapshot();
  communityRecordsFromHandler();
  fittingStore.getCommunityFittingsResponse();
  fittingStore.findFittingByID(communityRecordsFromHandler()[0].fittingID);
  assert.equal(savedFittingsSnapshot(), before);
  const stored = gameStore.read("savedFittings", `/owners/${COMMUNITY}`);
  assert.equal(stored && stored.success ? stored.data : undefined, undefined);
});

test("fitting IDs are stable across restarts and sit in a reserved range", { skip }, () => {
  useCatalogFile(FIXTURE);
  const first = communityRecordsFromHandler().map((record) => [record.name, record.fittingID]);
  // A restart: fresh store, catalog read again from disk.
  useCatalogFile(FIXTURE);
  const second = communityRecordsFromHandler().map((record) => [record.name, record.fittingID]);
  assert.deepEqual(second, first);
  // File order does not decide the IDs either.
  const reversed = scratchFile("reversed.json", { ...fixture, fits: [...fixture.fits].reverse() });
  useCatalogFile(reversed);
  const third = communityRecordsFromHandler().map((record) => [record.name, record.fittingID]);
  assert.deepEqual(new Map(third), new Map(first));
  for (const [, fittingID] of first) {
    assert.equal(catalogModule.isCommunityFitID(fittingID), true);
    assert.ok(fittingID >= catalogModule.COMMUNITY_FIT_ID_BASE);
    assert.ok(fittingID <= 2147483647, "fits a signed 32-bit fittingID");
  }
  // Player fittings allocate from 1 upward and never enter the reserved range.
  const saved = fittingStore.saveFitting(90000503, {
    shipTypeID: fixture.fits[0].shipTypeID,
    name: "Player fit",
    fitData: fixture.fits[0].fitData,
  }, fittingStore.OWNER_SCOPE.CHARACTER);
  assert.equal(saved.success, true);
  assert.equal(catalogModule.isCommunityFitID(saved.fittingID), false);
});

test("a missing list file means an empty list, one log line and no crash", () => {
  const log = silentLog();
  const missing = scratchFile("absent.json");
  const catalog = catalogModule.createCommunityFitCatalog({ filePath: missing, log });
  assert.deepEqual(catalog.list(), []);
  assert.deepEqual(catalog.list(), []);
  assert.equal(log.lines.length, 1, log.lines.join("\n"));
  useCatalogFile(missing);
  assert.deepEqual(communityRecordsFromHandler(), []);
});

test("a bad record is dropped and logged; the rest still load", { skip }, () => {
  const log = silentLog();
  const bad = scratchFile("bad.json", {
    ...fixture,
    fits: [
      ...fixture.fits,
      { shipTypeID: 626, shipName: "Vexor", name: "Broken | bad type", description: "", fitData: [[999999999, 11, 1]], swaps: [] },
      { shipTypeID: 4405, shipName: "not a ship", name: "Broken | module hull", description: "", fitData: [[2048, 11, 1]], swaps: [] },
      { shipTypeID: 587, shipName: "Rifter", name: "Broken | bad flag", description: "", fitData: [[2048, 1, 1]], swaps: [] },
      { shipTypeID: 587, shipName: "Rifter", name: "FitALL | Rifter", description: "duplicate", fitData: [[2048, 11, 1]], swaps: [] },
    ],
  });
  const catalog = catalogModule.createCommunityFitCatalog({
    filePath: bad,
    log,
    validate: (record) => require(path.join(repoRoot, "server/src/_secondary/fitting/fittingStore"))
      .validateFittingRecord(record),
  });
  assert.deepEqual(catalog.list().map((record) => record.name).sort(), fixture.fits.map((fit) => fit.name).sort());
  assert.equal(log.lines.filter((line) => line.startsWith("warn")).length, 4, log.lines.join("\n"));
  assert.equal(Object.isFrozen(catalog.list()), true);
  assert.equal(Object.isFrozen(catalog.list()[0]), true);
});

test("fits already seeded in the world for 1000282 still show, deduplicated, and are never written", { skip }, () => {
  useCatalogFile(FIXTURE);
  const fit = fixture.fits[0];
  const seeded = {
    _meta: { version: 1, nextFittingID: 10 },
    owners: {
      [COMMUNITY]: {
        ownerID: COMMUNITY,
        scope: "community",
        fittings: {
          7: { fittingID: 7, ownerID: COMMUNITY, shipTypeID: fit.shipTypeID, name: fit.name, description: "seeded copy", fitData: fit.fitData, savedDate: "133000000000000000" },
          8: { fittingID: 8, ownerID: COMMUNITY, shipTypeID: fit.shipTypeID, name: "Seeded | extra Vexor", description: "seeded", fitData: fit.fitData, savedDate: "133000000000000000" },
        },
      },
    },
  };
  assert.equal(gameStore.write("savedFittings", "/", seeded, { force: true }).success, true);
  fittingStore.resetSavedFittingStoreForTests();
  const before = savedFittingsSnapshot();
  const records = communityRecordsFromHandler();
  assert.equal(records.length, fixture.fits.length + 1);
  assert.equal(records.filter((record) => record.name === fit.name).length, 1);
  assert.equal(records.find((record) => record.name === fit.name).description, fit.description);
  assert.ok(records.some((record) => record.fittingID === 8));
  assert.equal(savedFittingsSnapshot(), before);
  gameStore.write("savedFittings", "/", { _meta: { version: 1, nextFittingID: 1 }, owners: {} }, { force: true });
});

test("Fit ship from a community fit: the fitting resolves by ID like a saved one", { skip }, () => {
  useCatalogFile(FIXTURE);
  const records = communityRecordsFromHandler();
  const vexor = records.find((record) => record.shipTypeID === 626);
  const found = fittingStore.findFittingByID(vexor.fittingID);
  assert.ok(found, "findFittingByID resolves a catalog fit");
  assert.equal(found.ownerID, COMMUNITY);
  assert.equal(found.shipTypeID, 626);
  assert.deepEqual(found.fitData, fixture.fits[0].fitData);
  // The resolved record passes the same rules a player's saved fit must pass.
  assert.equal(fittingStore.validateFittingRecord(found).success, true);
  const info = new ShipService().Handle_GetShipFittingInfo([vexor.fittingID]);
  assert.equal(info[0], vexor.name);
  assert.equal(info[2], 626);
  assert.equal(fittingStore.findFittingByID(catalogModule.COMMUNITY_FIT_ID_BASE + 1), null);
});
