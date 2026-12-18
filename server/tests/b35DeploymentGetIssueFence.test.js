"use strict";

// Owner-felt hitch (24 Nov, coord GO item 2 S): getIssue(corp, token, { fence: true }) fenced on every read of an existing operation (1.2 s on the game
// thread at 10k). Now it fences only after a flush FAILED (a cached row that may not be durable); an ordinary replay reads cheaply. Red on 58a2d90df.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
function make() {
  const rows = new Map(), state = { flushes: 0, failNext: false, deferNext: false };
  const stock = createDeploymentStock({
    read: (key, fallback) => rows.get(key) || fallback,
    write: (key, row) => { rows.set(key, structuredClone(row)); return true; },
    flush: () => { state.flushes += 1; if (state.failNext) { state.failNext = false; throw new Error("FLUSH_FAILED"); }
      if (state.deferNext) { state.deferNext = false; return { success: true, deferred: true }; } },
    now: () => 100 });
  return { stock, state };
}
const fit = [{ typeID: 587, quantity: 1 }];

test("normal replay: reading an existing operation with { fence: true } does NOT flush", () => {
  const { stock, state } = make();
  stock.credit({ corporationID: 42, stationID: 10, token: "t1", items: fit });
  const after = state.flushes;
  assert.ok(after >= 1, "the write itself fenced");
  assert.ok(stock.getIssue(42, "t1", { fence: true }), "the operation is readable");
  assert.equal(state.flushes, after, "0 sync flushes for an ordinary replay");
});

test("after a FAILED flush the next fenced read flushes once, and the flag clears when the flush lands", () => {
  const { stock, state } = make();
  state.failNext = true;
  assert.throws(() => stock.credit({ corporationID: 42, stationID: 10, token: "t2", items: fit }), /FLUSH_FAILED/);
  const before = state.flushes;
  assert.ok(stock.getIssue(42, "t2", { fence: true }), "the cached leftover operation is still readable");
  assert.equal(state.flushes, before + 1, "fenced once because a flush had failed");
  assert.ok(stock.getIssue(42, "t2", { fence: true }));
  assert.equal(state.flushes, before + 1, "the successful flush cleared the flag: no second flush");
});

test("a failing fence read keeps the flag: the leftover is fenced again on the next read", () => {
  const { stock, state } = make();
  state.failNext = true;
  assert.throws(() => stock.credit({ corporationID: 42, stationID: 10, token: "t3", items: fit }), /FLUSH_FAILED/);
  state.failNext = true;
  assert.throws(() => stock.getIssue(42, "t3", { fence: true }), /FLUSH_FAILED/, "the read-fence failure surfaces as before");
  const before = state.flushes;
  stock.getIssue(42, "t3", { fence: true });
  assert.equal(state.flushes, before + 1, "still owed, fenced again");
});

test("guards: a read without fence:true never flushes; a missing operation never flushes", () => {
  const { stock, state } = make();
  state.failNext = true;
  assert.throws(() => stock.credit({ corporationID: 42, stationID: 10, token: "t4", items: fit }), /FLUSH_FAILED/);
  const before = state.flushes;
  stock.getIssue(42, "t4");
  assert.equal(state.flushes, before);
  assert.equal(stock.getIssue(42, "nope", { fence: true }), null);
  assert.equal(state.flushes, before);
});

test("(pin) the only flush call goes through the tracked wrapper and getIssue gates on the flag", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingDeploymentStock.js"), "utf8");
  assert.match(src, /if \(operation && options\.fence === true && flushLeftover\) fence\(\);/);
  assert.equal((src.match(/\bflush\(/g) || []).length, 1, "one raw flush( call: inside flushTracked");
});

test("R22: a flush that returns { deferred: true } did NOT land: the next fenced read flushes once, a landed flush clears the flag", () => {
  const { stock, state } = make();
  state.deferNext = true;
  stock.credit({ corporationID: 42, stationID: 10, token: "t5", items: fit }); // the wired flush returned {deferred:true}: nothing hit the disk
  const before = state.flushes;
  assert.ok(stock.getIssue(42, "t5", { fence: true }));
  assert.equal(state.flushes, before + 1, "a deferred flush is not 'landed': the fenced read flushes");
  assert.ok(stock.getIssue(42, "t5", { fence: true }));
  assert.equal(state.flushes, before + 1, "the landed flush cleared the flag");
});

test("R22 (pin): the wired deployment flush returns fenceStock's answer, flushTracked reads .deferred", () => {
  const root = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic");
  assert.match(fs.readFileSync(path.join(root, "livingCorporationStock.js"), "utf8"), /flush: options => fenceStock\(options\),/);
  assert.match(fs.readFileSync(path.join(root, "livingDeploymentStock.js"), "utf8"), /flushLeftover = Boolean\(result && result\.deferred === true\);/);
});
