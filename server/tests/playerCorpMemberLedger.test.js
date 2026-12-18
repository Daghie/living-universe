"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { KINDS, createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");

const CORP = 98000001;
const OTHER_CORP = 98000002;
const PILOT = 90000001;
const OTHER = 90000002;

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

function setup() {
  const repo = memRepo();
  const clock = { t: 1000 };
  const warnings = [];
  const make = () => createMemberLedger({ repo, table: "t", now: () => clock.t, log: { warn: (message) => warnings.push(message) } });
  return { repo, clock, warnings, make, ledger: make() };
}

test("claim is compare-and-set: a member holds one thing at a time; the same ref again is a no-op", () => {
  const { ledger, repo } = setup();
  assert.equal(ledger.isFree(CORP, PILOT), true);
  const first = ledger.claim(CORP, PILOT, { kind: "courier", ref: "courier:7", label: "Courier to Perimeter" });
  assert.equal(first.success, true);
  assert.deepEqual(ledger.holder(CORP, PILOT), { kind: "courier", ref: "courier:7", label: "Courier to Perimeter", sinceMs: 1000, untilMs: null });
  assert.equal(repo.rows[`/memberLedger/${CORP}/${PILOT}`].ref, "courier:7", "saved before the caller acts");
  const second = ledger.claim(CORP, PILOT, { kind: "pi", ref: "pi:1:2" });
  assert.equal(second.success, false);
  assert.equal(second.errorMsg, "MEMBER_BUSY");
  assert.equal(second.holder.ref, "courier:7", "the refusal names the holder");
  assert.equal(ledger.claim(CORP, PILOT, { kind: "courier", ref: "courier:7" }).success, true);
  assert.equal(ledger.holder(CORP, PILOT).ref, "courier:7");
  // Another member, another corp: separate.
  assert.equal(ledger.claim(CORP, OTHER, { kind: "pi", ref: "pi:1:2" }).success, true);
  assert.equal(ledger.isFree(OTHER_CORP, PILOT), true);
  assert.deepEqual(ledger.list(CORP).map((entry) => [entry.memberID, entry.kind]), [[PILOT, "courier"], [OTHER, "pi"]]);
});

test("only the holder's ref releases", () => {
  const { ledger } = setup();
  ledger.claim(CORP, PILOT, { kind: "haul", ref: "haul:d-1" });
  assert.deepEqual(ledger.release(CORP, PILOT, "haul:d-2"), { success: true, data: { released: false } });
  assert.equal(ledger.isFree(CORP, PILOT), false);
  assert.deepEqual(ledger.release(CORP, PILOT, "haul:d-1"), { success: true, data: { released: true } });
  assert.equal(ledger.isFree(CORP, PILOT), true);
  assert.deepEqual(ledger.release(CORP, PILOT, "haul:d-1"), { success: true, data: { released: false } });
});

test("bad claims are refused; every kind of the plan is accepted; untilMs is kept", () => {
  const { ledger } = setup();
  assert.equal(ledger.claim(CORP, PILOT, { kind: "mining", ref: "x" }).errorMsg, "LEDGER_CLAIM_INVALID");
  assert.equal(ledger.claim(CORP, PILOT, { kind: "courier" }).errorMsg, "LEDGER_CLAIM_INVALID");
  assert.equal(ledger.claim(0, PILOT, { kind: "courier", ref: "x" }).errorMsg, "LEDGER_CLAIM_INVALID");
  assert.deepEqual([...KINDS], ["install", "deliver", "haul", "courier", "pi", "kit", "trade", "relocate", "travel", "reprocess", "op"]);
  KINDS.forEach((kind, index) => assert.equal(ledger.claim(CORP, 90000010 + index, { kind, ref: `${kind}:1` }).success, true, kind));
  ledger.claim(CORP, PILOT, { kind: "trade", ref: "trade:1", untilMs: 5000 });
  assert.equal(ledger.holder(CORP, PILOT).untilMs, 5000);
});

test("a write the table refuses is no claim", () => {
  const repo = { ...memRepo(), write: () => ({ success: false, errorMsg: "DISK" }) };
  const ledger = createMemberLedger({ repo, table: "t" });
  const result = ledger.claim(CORP, PILOT, { kind: "courier", ref: "courier:7" });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "LEDGER_NOT_SAVED");
  assert.equal(ledger.isFree(CORP, PILOT), true);
});

test("survives a new ledger on the same repo; two ledgers over one table see the same holds", () => {
  const { ledger, make } = setup();
  ledger.claim(CORP, PILOT, { kind: "install", ref: "install:7/500#0" });
  const again = make();
  assert.equal(again.holder(CORP, PILOT).ref, "install:7/500#0");
  assert.equal(again.claim(CORP, PILOT, { kind: "courier", ref: "courier:7" }).success, false);
  again.release(CORP, PILOT, "install:7/500#0");
  assert.equal(ledger.isFree(CORP, PILOT), true);
});

test("without a repo the ledger keeps its holds in memory", () => {
  const ledger = createMemberLedger();
  ledger.claim(CORP, PILOT, { kind: "kit", ref: "kit:1" });
  assert.equal(ledger.isFree(CORP, PILOT), false);
  assert.equal(ledger.list(CORP).length, 1);
});

test("reconcile: an orphan is released after one whole pass with a warning, a live record is claimed back", () => {
  const { ledger, warnings } = setup();
  const live = { couriers: [], hauls: [] };
  ledger.registerSource("couriers", () => live.couriers);
  ledger.registerSource("hauls", () => live.hauls);
  // A claim whose record never came (a restart between the claim and the save).
  ledger.claim(CORP, PILOT, { kind: "courier", ref: "courier:7" });
  // A record with no claim (a lost ledger write).
  live.hauls = [{ memberID: OTHER, kind: "haul", ref: "haul:d-1", label: "Hauling ore" }];
  const first = ledger.reconcile(CORP);
  assert.deepEqual(first.released, [], "an orphan gets one pass: its record may be on the way");
  assert.deepEqual(first.reclaimed, [{ memberID: OTHER, kind: "haul", ref: "haul:d-1" }]);
  assert.equal(ledger.holder(CORP, OTHER).label, "Hauling ore");
  assert.equal(ledger.isFree(CORP, PILOT), false);
  const second = ledger.reconcile(CORP);
  assert.deepEqual(second.released, [{ memberID: PILOT, kind: "courier", ref: "courier:7" }]);
  assert.equal(ledger.isFree(CORP, PILOT), true);
  assert.equal(ledger.holder(CORP, OTHER).ref, "haul:d-1", "a live hold stays");
  assert.ok(warnings.some((line) => /released courier:7/.test(line)));
  assert.ok(warnings.some((line) => /claimed back for haul:d-1/.test(line)));
});

test("reconcile: a record that appears within the pass keeps its claim", () => {
  const { ledger } = setup();
  const live = [];
  ledger.registerSource("pi", () => live);
  ledger.claim(CORP, PILOT, { kind: "pi", ref: "pi:1:2" });
  ledger.reconcile(CORP);
  live.push({ memberID: PILOT, kind: "pi", ref: "pi:1:2" });
  ledger.reconcile(CORP);
  ledger.reconcile(CORP);
  assert.equal(ledger.holder(CORP, PILOT).ref, "pi:1:2");
});

test("reconcile: an unreadable source leaves every hold alone; a live record of a member holding something else is only a warning", () => {
  const { ledger, warnings } = setup();
  ledger.registerSource("broken", () => { throw new Error("boom"); });
  ledger.claim(CORP, PILOT, { kind: "courier", ref: "courier:7" });
  ledger.reconcile(CORP);
  ledger.reconcile(CORP);
  assert.equal(ledger.holder(CORP, PILOT).ref, "courier:7");
  assert.ok(warnings.some((line) => /source broken unreadable/.test(line)));

  const other = setup();
  other.ledger.registerSource("couriers", () => [{ memberID: PILOT, kind: "courier", ref: "courier:7" }]);
  other.ledger.registerSource("hauls", () => [{ memberID: PILOT, kind: "haul", ref: "haul:d-1" }]);
  other.ledger.claim(CORP, PILOT, { kind: "courier", ref: "courier:7" });
  const result = other.ledger.reconcile(CORP);
  assert.deepEqual(result.reclaimed, []);
  assert.equal(other.ledger.holder(CORP, PILOT).ref, "courier:7");
  assert.ok(other.warnings.some((line) => /has haul:d-1 but the ledger holds courier:7/.test(line)));
});

test("reconcile: a ledger lets go only of kinds its own sources own; another ledger's holds on the table stay", () => {
  const { ledger, make } = setup();
  // The batch claims registered here; the couriers on another ledger over the same table.
  ledger.registerSource("reservations", () => [], ["install"]);
  const elsewhere = make();
  elsewhere.registerSource("couriers", () => [{ memberID: PILOT, kind: "courier", ref: "courier:7" }], ["courier"]);
  elsewhere.claim(CORP, PILOT, { kind: "courier", ref: "courier:7" });
  ledger.claim(CORP, OTHER, { kind: "install", ref: "install:gone" });
  ledger.reconcile(CORP);
  const result = ledger.reconcile(CORP);
  assert.deepEqual(result.released.map((entry) => entry.ref), ["install:gone"]);
  assert.equal(ledger.holder(CORP, PILOT).ref, "courier:7", "a courier hold is not this ledger's to release");
});

test("a claim over an entry that cannot be read is refused, never written over it", () => {
  const repo = memRepo();
  const ledger = createMemberLedger({ repo: { ...repo, read: () => { throw new Error("DISK"); } }, table: "t" });
  const result = ledger.claim(CORP, PILOT, { kind: "courier", ref: "courier:7" });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "LEDGER_UNREADABLE");
  assert.equal(repo.rows[`/memberLedger/${CORP}/${PILOT}`], undefined);
});
