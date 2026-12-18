"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createExtraction } = require("../src/_secondary/gasSiteExtraction");
const { createGasHarvestingCargo } = require("../src/_secondary/gasHarvestingCargo");
const copy = value => structuredClone(value);
function fixture() {
  let state = { createdAtMs: 1, actors: { a: { actorID: "a", flightID: "f",
    stockReservationID: "issued-kit", stockGeneration: 2, hold: [] } }, flights: {
    f: { flightID: "f", gasExpedition: { ownerID: "gas-demand", status: "mining" } } } };
  let saved = copy(state), site = { instanceID: 10, spawnState: {} }, native = 0;
  let actorFail = false, nativeFail = false, sourceFail = false, retireFail = false;
  const d = { state: () => state, hold: actor => copy(actor.hold),
    setHold: (actor, rows) => { actor.hold = copy(rows); }, mark: () => {}, gas: () => ({ name: "Gas", volume: 1 }),
    checkpoint() { if (actorFail || retireFail && !state.actors.a.gasCargoReceipt) return false;
      saved = copy(state); return true; },
    mirror(_actor, rows) { if (nativeFail) return false;
      native = rows.reduce((sum, row) => sum + row.quantity, 0); return true; } };
  const cargo = createGasHarvestingCargo(d);
  const source = createExtraction({ read: () => copy(site), source: () => ({ typeID: 20,
    remainingQuantity: site.spawnState.miningRockRemainingByID?.cloud ?? 100 }),
    save(_id, patch) { Object.assign(site.spawnState, copy(patch));
      if (sourceFail && patch.gasExtraction === null) throw Error("lost source commit reply"); },
    grant: cargo.grant, retire: cargo.retire });
  const custody = { worldCreatedAtMs: 1, actorID: "a", flightID: "f", issueToken: "issued-kit",
    generation: 2, ownerID: "gas-demand", elapsedMs: 50, entityID: 77 };
  const input = { instanceID: 10, cloudID: "cloud", typeID: 20, before: 100, debit: 12,
    quantity: 10, nowMs: 100, custody };
  return { source, input, d, get state() { return state; }, get site() { return site; },
    get native() { return native; }, restart() { state = copy(saved); },
    fail(kind, value) { if (kind === "actor") actorFail = value; if (kind === "native") nativeFail = value;
      if (kind === "source") sourceFail = value; if (kind === "retire") retireFail = value; } };
}
test("finite source debit and pilot receipt replay after a stopped actor checkpoint", () => {
  const f = fixture(); f.fail("actor", true);
  assert.equal(f.source.transfer(f.input).success, false); assert.equal(f.native, 0);
  assert.equal(f.site.spawnState.miningRockRemainingByID, undefined);
  f.restart(); f.fail("actor", false);
  assert.equal(f.source.recover(10, 101).success, true); f.restart();
  assert.equal(f.state.actors.a.hold[0].quantity, 10); assert.equal(f.native, 10);
  assert.equal(f.site.spawnState.miningRockRemainingByID.cloud, 88);
  assert.equal(f.state.actors.a.gasCargoReceipt, undefined);
  assert.equal(f.source.transfer(f.input).replayed, true); assert.equal(f.native, 10);
});
test("fractional dogma boundaries retain their cursor but fence the integer world snapshot clock", () => {
  const f = fixture(), checkpoint = f.d.checkpoint, times = [];
  f.d.checkpoint = at => { times.push(at); return checkpoint(at); };
  f.input.nowMs = 100.25; f.input.custody.elapsedMs = 50.25;
  assert.equal(f.source.transfer(f.input).success, true);
  assert.equal(times[0], 101); assert.ok(times.every(Number.isSafeInteger));
  assert.equal(f.state.flights.f.gasExpedition.gasMiningCursor.a, 50.25);
  assert.equal(f.native, 10); assert.equal(f.site.spawnState.miningRockRemainingByID.cloud, 88);
});
test("native cargo failure retains a durable after-image, then repairs it once after restart", () => {
  const f = fixture(); f.fail("native", true);
  assert.equal(f.source.transfer(f.input).errorMsg, "GAS_NATIVE_CARGO_NOT_DURABLE");
  f.restart(); f.fail("native", false);
  assert.equal(f.source.recover(10, 101).success, true);
  assert.equal(f.state.actors.a.hold[0].quantity, 10); assert.equal(f.native, 10);
  assert.equal(f.source.recover(10, 102).success, true); assert.equal(f.native, 10);
});
test("lost source commit reply retires the pilot receipt without granting again", () => {
  const f = fixture(); f.fail("source", true);
  assert.throws(() => f.source.transfer(f.input), /lost source commit reply/);
  f.restart(); f.fail("source", false);
  assert.equal(f.source.recover(10, 101).success, true);
  assert.equal(f.native, 10); assert.equal(f.state.actors.a.hold[0].quantity, 10);
  assert.equal(f.state.actors.a.gasCargoReceipt, undefined);
});
test("receipt retirement refusal is retryable without another extraction", () => {
  const f = fixture(); f.fail("retire", true);
  assert.equal(f.source.transfer(f.input).success, false);
  f.restart(); f.fail("retire", false);
  assert.equal(f.source.recover(10, 101).success, true);
  assert.equal(f.native, 10); assert.equal(f.site.spawnState.gasExtractionSequence, 1);
  assert.equal(f.state.actors.a.gasCargoReceipt, undefined);
});
test("a replacement hull or world cannot receive an old pilot's pending extraction", () => {
  for (const mutate of [state => state.actors.a.stockGeneration++, state => state.createdAtMs++]) {
    const f = fixture(); f.fail("native", true); f.source.transfer(f.input); f.restart();
    mutate(f.state); f.fail("native", false);
    assert.equal(f.source.recover(10, 101).success, false); assert.equal(f.native, 0);
    assert.ok(f.site.spawnState.gasExtraction);
  }
});
test("confirmed destruction cancels an ungranted native transfer and keeps the source", () => {
  const f = fixture(); f.fail("native", true); f.source.transfer(f.input); f.restart();
  assert.equal(f.source.recover(10, 101, { actorID: "a", entityID: 77,
    removalConfirmed: true, cargo: [] }).success, true);
  assert.deepEqual(f.state.actors.a.hold, []); assert.equal(f.native, 0);
  assert.equal(f.site.spawnState.miningRockRemainingByID.cloud, 100);
});
test("confirmed destruction finishes a granted transfer into real wreck custody", () => {
  const f = fixture(); f.fail("source", true);
  // Keep the intent instead of clearing it: emulate a stopped source write.
  const save = f.d.mirror;
  f.d.mirror = (...args) => { save(...args); return false; };
  assert.equal(f.source.transfer(f.input).success, false); f.restart(); f.fail("source", false);
  assert.equal(f.source.recover(10, 101, { actorID: "a", entityID: 77,
    removalConfirmed: true, cargo: [{ typeID: 20, quantity: 10 }] }).success, true);
  assert.equal(f.site.spawnState.miningRockRemainingByID.cloud, 88);
  assert.equal(f.state.actors.a.hold[0].quantity, 10);
});
test("a completed source marker cannot prune another site's receipt or block on a retired pilot", () => {
  const f = fixture(); assert.equal(f.source.transfer(f.input).success, true);
  f.state.actors.a.gasCargoReceipt = { receiptKey: "gas:another-site:1" };
  assert.equal(f.source.recover(10, 101).success, true);
  assert.equal(f.state.actors.a.gasCargoReceipt.receiptKey, "gas:another-site:1");
  delete f.state.actors.a;
  assert.equal(f.source.recover(10, 102).success, true);
});
