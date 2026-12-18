"use strict";

// The list LU actually ships (communityFits/fitall-community-fits-v1.json):
// every fit in it survives the saved-fitting rules, and a server whose real
// services are loaded the way boot loads them answers GetCommunityFittings with
// the whole list without touching the world's savedFittings table.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const referenceData = require("./helpers/referenceData").linkReferenceData();

const gameStore = require(path.join(repoRoot, "server/src/gameStore"));
const fittingStore = require(path.join(repoRoot, "server/src/_secondary/fitting/fittingStore"));
const catalogModule = require(
  path.join(repoRoot, "server/src/_secondary/fitting/communityFits/communityFitCatalog"),
);

const SHIPPED = catalogModule.DEFAULT_COMMUNITY_FITS_PATH;
const WORLD_LANE_ENABLED = String(process.env.EVEJS_TEST_WORLD || "").trim() === "1";

function shippedFits() {
  return JSON.parse(fs.readFileSync(SHIPPED, "utf8")).fits;
}

function skipReason() {
  if (!fs.existsSync(SHIPPED)) return `no shipped list at ${path.basename(SHIPPED)} in this tree`;
  if (!referenceData.available) return referenceData.reason;
  return null;
}

test("every shipped community fit passes the saved-fitting rules; none is dropped", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const warnings = [];
  const catalog = catalogModule.createCommunityFitCatalog({
    filePath: SHIPPED,
    validate: fittingStore.validateFittingRecord,
    log: { info() {}, warn: (line) => warnings.push(line) },
  });
  const fits = shippedFits();
  assert.deepEqual(warnings, []);
  assert.equal(catalog.list().length, fits.length);
  for (const record of catalog.list()) {
    assert.equal(fittingStore.validateFittingRecord(record).success, true, record.name);
  }
});

test("boot-loaded services answer GetCommunityFittings with the full shipped list and write nothing", (t) => {
  if (!WORLD_LANE_ENABLED) {
    return t.skip("world lane off -- `npm --prefix server run test:world`, or EVEJS_TEST_WORLD=1");
  }
  const reason = skipReason();
  if (reason) return t.skip(reason);

  // MarketProxyService's constructor starts a background reconnect loop to the market daemon
  // port (config marketDaemonPort, 40111 -- the port of a played game). Nothing in this test
  // needs a market, so stop the loop from ever starting and put the client back afterwards.
  const marketDaemonClient = require(
    path.join(repoRoot, "server/src/services/market/marketDaemonClient"),
  ).marketDaemonClient;
  const originalStartBackgroundConnect = marketDaemonClient.startBackgroundConnect;
  const originalReconnectEnabled = marketDaemonClient._backgroundReconnectEnabled;
  let backgroundConnectCalls = 0;
  marketDaemonClient.startBackgroundConnect = () => { backgroundConnectCalls += 1; };
  t.after(() => {
    marketDaemonClient.startBackgroundConnect = originalStartBackgroundConnect;
    marketDaemonClient._backgroundReconnectEnabled = originalReconnectEnabled;
    if (marketDaemonClient._reconnectTimer) {
      clearTimeout(marketDaemonClient._reconnectTimer);
      marketDaemonClient._reconnectTimer = null;
    }
  });

  catalogModule.setCommunityFitCatalogPathForTests(null);
  fittingStore.resetSavedFittingStoreForTests();
  const ServiceManager = require(path.join(repoRoot, "server/src/services/serviceManager"));
  const { loadCoreServices } = require(path.join(repoRoot, "server/src/coreServiceLoader"));
  const quiet = { debug() {}, info() {}, warn() {}, err() {}, success() {}, spacer() {}, line() {}, criticalAlert() {} };
  const manager = new ServiceManager();
  const summary = loadCoreServices(path.join(repoRoot, "server/src/services"), manager, { log: quiet });
  assert.deepEqual(summary.failures.map((failure) => failure.serviceName), []);
  // The market service was built (so the stub was exercised) and no market daemon connection
  // was started or attempted.
  assert.ok(backgroundConnectCalls >= 1, "marketProxy asked for a background connect");
  assert.equal(marketDaemonClient._reconnectTimer, null, "no reconnect timer scheduled");
  assert.equal(marketDaemonClient._socket, null, "no market daemon socket created");
  assert.equal(marketDaemonClient.getStatus().connecting, false);
  assert.equal(marketDaemonClient.getStatus().connected, false);

  // A world with one player fitting in it, as an existing save would have.
  const fit = shippedFits()[0];
  assert.equal(fittingStore.saveFitting(90000701, {
    shipTypeID: fit.shipTypeID, name: "Player copy", description: "", fitData: fit.fitData,
  }, fittingStore.OWNER_SCOPE.CHARACTER).success, true);
  const before = JSON.stringify(gameStore.read("savedFittings", "/").data);

  const corpFittingMgr = manager.lookup("corpFittingMgr");
  assert.ok(corpFittingMgr, "corpFittingMgr registered at boot");
  const result = corpFittingMgr.Handle_GetCommunityFittings([], {});
  const entries = result.args[1].value.entries;
  assert.equal(entries.length, shippedFits().length);
  const names = new Set(entries.map(([, keyVal]) => Object.fromEntries(keyVal.args.entries).name));
  for (const shipped of shippedFits()) assert.ok(names.has(shipped.name.trim().slice(0, 50)), shipped.name);
  corpFittingMgr.Handle_GetCommunityFittings([], {});
  for (const [fittingID] of entries.slice(0, 25)) assert.ok(fittingStore.findFittingByID(fittingID));

  assert.equal(JSON.stringify(gameStore.read("savedFittings", "/").data), before);
  const community = gameStore.read("savedFittings", `/owners/${fittingStore.COMMUNITY_FITTING_CORP}`);
  assert.equal(community && community.success ? community.data : undefined, undefined);
});
