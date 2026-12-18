"use strict";
// b22 A1b / #393: the HTTP face of the drift check and the on-demand retirement
// list. Operator-only (bridge token), rate limited, never polled by the panel.
const test = require("node:test");
const assert = require("node:assert/strict");
const service = require("../../server/src/_secondary/luMonitor/server");
const { handleRequest, setBridgeTokenForTest, invalidateUniverseCache } = service.__testing;

const TOKEN = "t".repeat(64);

function seams(counters) {
  return {
    config: {},
    livingUniverse: {
      getStatus: () => { counters.walks += 1; return { enabled: true, populationTarget: 5000, actorCount: 5000 }; },
      verifyStatus: (nowMs) => { counters.verifies += 1; return { drift: counters.drift, differences: [], verifiedAtMs: nowMs, fullWalkMs: 3 }; },
      inspect: {
        listRetirements: () => Array.from({ length: 500 }, (_, i) => ({ operationID: `r-${i}` })),
      },
    },
  };
}

function call(s, url, headers = {}) {
  return new Promise((resolve) => {
    const response = {
      writeHead(code) { this.code = code; },
      end(body) { resolve({ code: this.code, body: JSON.parse(body.toString("utf8")) }); },
    };
    handleRequest(s, { method: "GET", url, headers }, response);
  });
}

const auth = { authorization: `Bearer ${TOKEN}` };

test("verify is refused without the bridge token and walks nothing", async () => {
  invalidateUniverseCache();
  setBridgeTokenForTest(TOKEN);
  const c = { walks: 0, verifies: 0, drift: 0 };
  const refused = await call(seams(c), "/universe?verify=1");
  assert.equal(refused.code, 401);
  const wrong = await call(seams(c), "/universe?verify=1", { authorization: "Bearer nope" });
  assert.equal(wrong.code, 401);
  assert.equal(c.verifies, 0);
  assert.equal(c.walks, 0);
});

test("a plain /universe poll never verifies; ?verify=1 does once per 10 minutes and reports drift", async () => {
  invalidateUniverseCache();
  setBridgeTokenForTest(TOKEN);
  const c = { walks: 0, verifies: 0, drift: 0 };
  const s = seams(c);
  for (let i = 0; i < 5; i += 1) await call(s, "/universe", auth);
  assert.equal(c.verifies, 0, "the panel's poll never runs the drift check");
  const first = await call(s, "/universe?verify=1", auth);
  assert.equal(first.code, 200);
  assert.equal(first.body.verify.drift, 0);
  assert.equal(first.body.verify.rateLimited, false);
  const second = await call(s, "/universe?verify=1", auth);
  assert.equal(c.verifies, 1, "a second ask inside 10 minutes does not walk");
  assert.equal(second.body.verify.rateLimited, true);
  assert.ok(second.body.statusVerifiedAtMs > 0, "and the panel can show when it was last verified");
});

test("drift above 0 is reported, not hidden", async () => {
  invalidateUniverseCache();
  setBridgeTokenForTest(TOKEN);
  const c = { walks: 0, verifies: 0, drift: 4 };
  const r = await call(seams(c), "/universe?verify=1", auth);
  assert.equal(r.body.verify.drift, 4);
});

test("the full retirement list is on its own route, behind the token", async () => {
  invalidateUniverseCache();
  setBridgeTokenForTest(TOKEN);
  const s = seams({ walks: 0, verifies: 0, drift: 0 });
  assert.equal((await call(s, "/universe/retirements")).code, 401);
  const r = await call(s, "/universe/retirements", auth);
  assert.equal(r.body.count, 500);
  assert.equal(r.body.retirements.length, 500);
});
