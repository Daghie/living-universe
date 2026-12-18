"use strict";

// b22 A1b / #393: replacement coverage kept as running totals. The audit is a sum
// of independent per-actor facts; the totals must equal a from-scratch audit after
// any sequence of changes that went through the one choke point (touch), and the
// drift check must fail when one change skips it.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { createCoverageTotals } = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingReplacementCoverageTotals",
));

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

// Actor shape: { ship: 0|1 (0 = no hull), mods: [typeIDs missing] }.
function auditActor(actor) {
  const missing = actor.missing.map(typeID => ({ typeID, kind: "module", quantity: 1 }));
  if (!actor.hull) missing.push({ typeID: 1, kind: "hull", quantity: 1 });
  if (!missing.length) return null;
  return { hullGap: !actor.hull, missing };
}

function fold(count, gaps, hullGaps, missing) {
  return {
    actors: count, actorsWithGaps: gaps, actorsWithHullGaps: hullGaps,
    missingTypeCount: missing.size,
    missing: [...missing.values()].sort((a, b) => b.actors - a.actors || a.typeID - b.typeID),
  };
}

function world(count) {
  const actors = {};
  for (let i = 0; i < count; i += 1) {
    actors[`a-${i}`] = { hull: i % 9 !== 0, missing: i % 5 === 0 ? [100 + (i % 7)] : [] };
  }
  return actors;
}

function makeTotals() {
  return createCoverageTotals({ auditActor, fold });
}

function change(actors, random, report, forced) {
  const ids = Object.keys(actors);
  const id = ids[Math.floor(random() * ids.length)];
  const kind = forced === undefined ? Math.floor(random() * 3) : forced;
  if (kind === 0) actors[id].hull = !actors[id].hull;
  else if (kind === 1) actors[id].missing = random() < 0.5 ? [] : [100 + Math.floor(random() * 7)];
  else if (kind === 2) delete actors[id];
  report(id, kind);
}

test("drift test: totals equal a full audit after 1,000 random changes at 5k actors", () => {
  const actors = world(5000);
  const totals = makeTotals();
  totals.bind(actors);
  totals.advance(actors, { full: true });
  const random = rng(393);
  for (let step = 0; step < 1000; step += 1) {
    change(actors, random, (id) => totals.touch(id));
    if (step % 100 === 99) {
      totals.advance(actors, { full: true });
      assert.deepEqual(totals.verify(actors), [], `drift after ${step + 1} changes`);
      assert.equal(totals.status().pendingActors, 0);
    }
  }
});

test("mutant: a change that skips touch() is reported as drift (each kind)", () => {
  for (const skipped of [0, 1, 2]) {
    const actors = world(1000);
    const totals = makeTotals();
    totals.bind(actors);
    totals.advance(actors, { full: true });
    const random = rng(5 + skipped);
    let drifted = false;
    for (let step = 0; step < 300 && !drifted; step += 1) {
      const kind = step % 3;
      change(actors, random, (id) => { if (kind !== skipped) totals.touch(id); }, kind);
      totals.advance(actors, { full: true });
      drifted = totals.verify(actors).length > 0;
    }
    assert.ok(drifted, `dropping the hook for change kind ${skipped} must be detected`);
  }
});

test("control: every change touched, 300 steps, no drift", () => {
  const actors = world(1000);
  const totals = makeTotals();
  totals.bind(actors);
  totals.advance(actors, { full: true });
  const random = rng(11);
  for (let step = 0; step < 300; step += 1) {
    change(actors, random, (id) => totals.touch(id));
    totals.advance(actors, { full: true });
    assert.deepEqual(totals.verify(actors), []);
  }
});

test("advance respects its time budget and a read never audits", () => {
  const actors = world(5000);
  let audits = 0;
  let now = 0;
  const totals = createCoverageTotals({
    auditActor: (a) => { audits += 1; now += 0.5; return auditActor(a); },
    fold,
    clock: () => now,
  });
  totals.bind(actors);
  assert.equal(audits, 0, "bind queues, it does not audit");
  const first = totals.status();
  assert.equal(audits, 0, "status folds counters only");
  assert.equal(first.pendingActors, 5000);
  totals.advance(actors, { budgetMs: 3 });
  assert.ok(audits <= 16, `one slice audits a bounded batch (${audits})`);
  let guard = 0;
  while (totals.pending > 0 && guard++ < 5000) totals.advance(actors, { budgetMs: 3 });
  assert.equal(totals.pending, 0, "converges");
  assert.deepEqual(totals.verify(actors), []);
});

test("an untouched actor is not re-audited", () => {
  const actors = world(500);
  let audits = 0;
  const totals = createCoverageTotals({ auditActor: (a) => { audits += 1; return auditActor(a); }, fold });
  totals.bind(actors);
  totals.advance(actors, { full: true });
  audits = 0;
  totals.touch("a-3");
  totals.advance(actors, { full: true });
  assert.equal(audits, 1);
});

test("a different actors table empties the totals, and revalidateAll catches a missed hook", () => {
  const first = world(300);
  const totals = makeTotals();
  totals.bind(first);
  totals.advance(first, { full: true });
  const second = world(300);
  for (const actor of Object.values(second)) actor.hull = !actor.hull; // a reload, no hooks
  totals.bind(second);
  totals.advance(second, { full: true });
  assert.deepEqual(totals.verify(second), []);
  second["a-1"].hull = !second["a-1"].hull; // missed hook
  assert.ok(totals.verify(second).length > 0);
  totals.revalidateAll();
  totals.advance(second, { full: true });
  assert.deepEqual(totals.verify(second), [], "the periodic revalidation heals it");
});
