"use strict";

// #339 control row. coreServiceLoaderTree.test.js stubs marketDaemonClient.startBackgroundConnect
// while it loads the real service tree, so that a test never reaches for a live market daemon.
// That stub is only honest if production still does what the stub replaces: the MarketProxyService
// constructor starts the background reconnect loop exactly once. If this ever drops to zero the
// stub in the tree test is hiding nothing and should go; if the constructor stops being the
// owner of the loop, the stub must move with it.
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert");

const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const MarketProxyService = require("../src/services/market/marketProxyService");

test("constructing MarketProxyService starts the market daemon background connect exactly once", (t) => {
  const original = marketDaemonClient.startBackgroundConnect;
  let calls = 0;
  marketDaemonClient.startBackgroundConnect = () => { calls += 1; };
  t.after(() => {
    marketDaemonClient.startBackgroundConnect = original;
  });

  const service = new MarketProxyService();

  assert.ok(service, "service constructed");
  assert.strictEqual(calls, 1);
});
