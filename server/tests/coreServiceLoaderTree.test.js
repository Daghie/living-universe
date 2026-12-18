"use strict";

// gameStore refuses to open in an unisolated node:test process, and most of the
// 205 service entry files reach it transitively. This has to run before any
// product import, which is why the real-tree case lives in its own file rather
// than alongside the loader's contract tests in coreServiceLoader.test.js.
require("./helpers/isolatedGameStore");
// Seven services validate a real ship fit while they are being required, so the
// scratch store needs the static item registry linked in before any of them
// loads. Without it they fail on "no published item named Caracal", which is a
// missing fixture rather than anything the loader did.
const referenceData = require("./helpers/referenceData").linkReferenceData();

// **This case is off in the fast lane, and the reason is scheduling rather than
// data.** It loads all ~205 service entry files in one process and takes 6.7 s,
// of which 6.6 s is the case body -- and `node --test` cannot finish sooner than
// its slowest file, so for months this one case *was* the fast lane's floor. The
// rest of the suite finished in under 6 s behind it.
//
// It reads no world, so unlike the seventeen world-backed files it is not here
// for want of a scene. It is here because a six-and-a-half-second edit loop tax
// buys a check that only ever changes when somebody edits `src/services/`, and
// the world lane already runs before every merge -- which is soon enough to
// catch a service that stopped registering, and the sole failure this guards.
//
// The cost of the move, stated plainly: a service that stops registering is now
// caught at `npm --prefix server run test:world` rather than on the next save.
const WORLD_LANE_ENABLED = String(process.env.EVEJS_TEST_WORLD || "").trim() === "1";

// The real services tree, held to the contract the fakes specify.
//
// coreServiceLoader.test.js proves what the loader does with a made-up tree.
// This proves the tree we actually ship honours it: every entry file loads,
// builds and registers, no two services claim one name, and nothing is quietly
// short. It is the case that would have caught the failure the item was filed
// for -- a service that stopped registering while boot went on printing a count
// with nothing to compare it against.

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const net = require("net");

const ServiceManager = require("../src/services/serviceManager");
const { loadCoreServices } = require("../src/coreServiceLoader");

function silentLog() {
  const lines = { warn: [], err: [], critical: [] };
  return {
    lines,
    debug: () => {},
    warn: (message) => lines.warn.push(message),
    err: (message) => lines.err.push(message),
    success: () => {},
    spacer: () => {},
    line: () => {},
    criticalAlert: (title, rows) => lines.critical.push({ title, rows }),
  };
}

test("every real service entry file loads, builds and registers", async (t) => {
  if (!WORLD_LANE_ENABLED) {
    t.skip(
      "world lane off -- `npm --prefix server run test:world`, or EVEJS_TEST_WORLD=1 "
      + "(6.6 s, and it was the fast lane's floor)",
    );
    return;
  }
  if (!referenceData.available) {
    // A bare checkout has no generated reference data, and skipping loudly beats
    // a red line that is really about a missing 47 GB of static export.
    t.skip(referenceData.reason);
    return;
  }

  // #339: loading the real tree constructs MarketProxyService, whose constructor starts the
  // market-daemon reconnect loop (127.0.0.1:40111). A unit/world test must never try to reach a
  // live daemon port; it only passed because the local network fence blocked the attempt. Count
  // every socket this process opens while the tree loads, and refuse them all.
  const connectAttempts = [];
  const originalCreateConnection = net.createConnection;
  net.createConnection = (...args) => {
    connectAttempts.push(args);
    throw new Error("coreServiceLoaderTree: network connections are refused in this test");
  };
  // The same stub communityFitsShippedList.test.js uses: the real MarketProxyService constructor still
  // runs (marketProxyConstructorConnect.test.js proves it calls startBackgroundConnect once); only
  // the reconnect loop it would start is replaced.
  const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
  const originalStartBackgroundConnect = marketDaemonClient.startBackgroundConnect;
  const originalReconnectEnabled = marketDaemonClient._backgroundReconnectEnabled;
  marketDaemonClient.startBackgroundConnect = () => {};
  t.after(() => {
    net.createConnection = originalCreateConnection;
    marketDaemonClient.startBackgroundConnect = originalStartBackgroundConnect;
    marketDaemonClient._backgroundReconnectEnabled = originalReconnectEnabled;
    if (marketDaemonClient._reconnectTimer) {
      clearTimeout(marketDaemonClient._reconnectTimer);
      marketDaemonClient._reconnectTimer = null;
    }
  });

  const log = silentLog();
  const summary = loadCoreServices(
    path.join(__dirname, "..", "src", "services"),
    new ServiceManager(),
    { log },
  );

  assert.deepStrictEqual(
    summary.failures.map(
      (failure) => `${failure.serviceName} (${failure.stage}): ${failure.message}`,
    ),
    [],
  );
  assert.deepStrictEqual(
    summary.duplicates.map((entry) => entry.serviceName),
    [],
  );
  assert.strictEqual(log.lines.critical.length, 0);
  // The reconnect loop's first attempt is a zero-delay timer, so give it a turn to fire.
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepStrictEqual(
    connectAttempts.map((args) => JSON.stringify(args[0])),
    [],
    "loading the real service tree must not open any network connection (market daemon :40111)",
  );
  // A lower bound rather than a fixed count. The tree grows, and a test that has
  // to be edited every time a service is added stops being read.
  assert.ok(
    summary.registered.length >= 200,
    `only ${summary.registered.length} service(s) registered`,
  );
});
