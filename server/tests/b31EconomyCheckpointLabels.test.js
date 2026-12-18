"use strict";

// b31 save-fence P2a (R18 M2.3): the economy checkpoints that paid an unlabelled 5 s fence now name themselves
// (boot migration, workforce sync, shutdown), and the two estate-reservation checkpoints are bounded (shared tick
// budget). Source-level row: the sites live inside the 10k-line runtime closure, which has no cheap fixture.
// NOT a behaviour proof for the estate close idempotency row (pending at the failed-reservation site, restart ->
// exactly one estate close): that row still needs the estate runtime fixture (open with R18).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime.js"), "utf8");

test("unlabelled economy fences take their caller label", () => {
  for (const label of ["economy.boot-migration", "economy.workforce-sync", "economy.shutdown"]) {
    assert.ok(source.includes(`caller: "${label}"`), `${label} labels its persistState fence`);
  }
});

test("the uncertain-reservation checkpoint is bounded; the failed-reservation cancel is labelled and keeps the 5 s fence (R18 M2.3)", () => {
  const rows = source.split(/\r?\n/);
  const bounded = rows.find(row => row.includes('caller: "economy.estate-reservation"'));
  assert.ok(bounded, "economy.estate-reservation exists");
  assert.match(bounded, /durable: true, boundedWait: true/, "7117 is bounded");
  const cancel = rows.find(row => row.includes('caller: "economy.estate-cancel"'));
  assert.ok(cancel, "economy.estate-cancel exists");
  assert.ok(!/boundedWait/.test(cancel), "the cancel (cross-table window) is not bounded");
});

test("no estate-reservation checkpoint is left on the plain 5 s fence", () => {
  const rows = source.split(/\r?\n/);
  const at = rows.findIndex(row => row.includes("reserveFamilyEstateNpcDelivery({"));
  const block = rows.slice(at, at + 40).join("\n");
  assert.ok(!/persistState\(nowMs, \{ durable: true \}\)/.test(block), "no plain {durable:true} left after the reservation call");
});
