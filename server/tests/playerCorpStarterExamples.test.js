"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createStarterExamples } = require("../src/_secondary/playerCorporations/careers/starterExamples");
const { createCorpSkillPlans } = require("../src/_secondary/playerCorporations/careers/corpSkillPlans");
const { MAGIC_14 } = require("../src/_secondary/playerCorporations/careers/occupations");

const CORP = 98000001;

// Synthetic names suffice for persistence tests; the world-backed companion
// verifies the actual ships, hardpoints, Dogma and complete training closure.
function fixture() {
  const ids = new Map();
  let nextType = 1000;
  const id = (name) => { if (!ids.has(name)) ids.set(name, nextType++); return ids.get(name); };
  const fittings = new Map();
  const planRows = new Map();
  const memory = {};
  let nextFit = 1;
  let failFit = null;
  let failPlan = null;
  let flushOK = true;
  let flushCalls = 0;
  const listFits = (corpID) => fittings.get(corpID) || {};
  const listPlans = (corpID) => planRows.get(corpID) || [];
  const fits = {
    forget() {},
    describe(corpID, fittingID) {
      const fit = listFits(corpID)[fittingID];
      return fit ? { problems: [], itemTypeIDs: fit.fitData.map(([typeID]) => typeID) } : null;
    },
  };
  const createPlan = (corpID, plan) => {
    if (plan.name === failPlan) throw new Error("plan capacity");
    const row = { ...structuredClone(plan), planID: `plan-${listPlans(corpID).length + 1}`, requirements: plan.requirements.map(([typeID, level]) => ({ typeID, level })) };
    planRows.set(corpID, [...listPlans(corpID), row]);
    return row;
  };
  const deps = {
    doctrine: {
      itemTypeIDByName: id,
      derivePilotSkills(typeIDs, { extraSkills }) {
        const levels = new Map(Object.entries(extraSkills || {}).map(([name, level]) => [id(name), level]));
        if (typeIDs.includes(id("Custom Amarr ship"))) levels.set(id("Amarr Frigate"), 1);
        else if (typeIDs.length) levels.set(id("Spaceship Command"), 1);
        return [...levels].map(([typeID, level]) => ({ typeID, level }));
      },
    },
    training: {
      expandTargets: (entries) => new Map(entries.map((entry) => [entry.typeID, entry.level])),
      buildPlan(_skills, requirements) { return requirements.flatMap(({ typeID, level }) => Array.from({ length: level }, (_, n) => ({ typeID, level: n + 1 }))); },
    },
    fits, getOwnerFittings: listFits, listCorpPlans: listPlans, createCorpPlan: createPlan,
    saveFitting(corpID, fit) {
      if (fit.name === failFit) return { success: false, errorMsg: "fit capacity" };
      const fittingID = nextFit++;
      const saved = { ...structuredClone(fit), fittingID };
      fittings.set(corpID, { ...listFits(corpID), [fittingID]: saved });
      return { success: true, data: saved };
    },
    slotFlagFor: (_hull, fitted) => 27 + fitted.length,
    durable() { flushCalls += 1; return { success: flushOK }; },
  };
  function manager(opts = {}) {
    const starter = createStarterExamples(deps);
    return createCorpSkillPlans({
      listCorpPlans: listPlans, createCorpPlan: createPlan,
      seedExamples: opts.seedExamples ? opts.seedExamples(starter) : (corpID, options) => starter.seed(corpID, options),
      repo: { read: (key) => memory[key] || null, write: (key, value) => { memory[key] = value; return { success: true }; } },
      refreshMs: 0,
    });
  }
  return { id, deps, fits, fittings, planRows, memory, manager, listFits, listPlans,
    failFit: (name) => { failFit = name; }, failPlan: (name) => { failPlan = name; },
    setFlush: (value) => { flushOK = value; }, flushCalls: () => flushCalls };
}

test("a new corporation receives one editable T1 example per role and thirteen nonempty plans", () => {
  const f = fixture();
  const result = f.manager().ensureExamples(CORP);
  assert.deepEqual(result.failed, []);
  assert.equal(Object.keys(f.listFits(CORP)).length, 12);
  assert.equal(new Set(Object.values(f.listFits(CORP)).map((row) => row.name)).size, 12);
  assert.equal(f.listPlans(CORP).length, 13);
  assert.ok(f.listPlans(CORP).every((row) => row.requirements.length && row.requirements.length <= 150));
  const all = f.listPlans(CORP).find((row) => row.name === "[Auto Corp] All 1");
  for (const name of MAGIC_14) assert.equal(Math.max(...all.requirements.filter((r) => r.typeID === f.id(name)).map((r) => r.level)), 3, name);
  assert.equal(f.flushCalls(), 1);
  assert.equal(f.memory[`/examplesCreated/${CORP}`].defaultsVersion, 2);
  for (const word of ["Tackle", "Scout"]) {
    assert.ok(Object.values(f.listFits(CORP)).some((row) => row.name === `[Auto Corp] ${word} 1`), `${word} ladder fit`);
    assert.ok(f.listPlans(CORP).some((row) => row.name === `[Auto Corp] ${word} 1`), `${word} ladder plan`);
  }
});

test("first-time seeding preserves custom entries and derives a different hull's own race", () => {
  const f = fixture();
  const custom = { fittingID: 70, name: "[Auto Corp] Combat 1 Lasers", shipTypeID: f.id("Custom Amarr ship"), fitData: [[f.id("Custom laser"), 27, 1]], description: "mine" };
  const customPlan = { planID: "keep", name: "[Auto Corp] Miner 1 Personal", description: "my training", requirements: [{ typeID: f.id("Mining"), level: 4 }] };
  const unrelated = { planID: "other", name: "My plan", requirements: [] };
  f.fittings.set(CORP, { 70: structuredClone(custom) });
  f.planRows.set(CORP, [structuredClone(customPlan), structuredClone(unrelated)]);
  f.manager().ensureExamples(CORP);
  assert.deepEqual(f.listFits(CORP)[70], custom);
  assert.deepEqual(f.listPlans(CORP).find((row) => row.planID === "keep"), customPlan);
  assert.deepEqual(f.listPlans(CORP).find((row) => row.planID === "other"), unrelated);
  const combat = f.listPlans(CORP).find((row) => row.name === "[Auto Corp] Combat 1");
  assert.ok(combat.requirements.some((r) => r.typeID === f.id("Amarr Frigate")));
  assert.ok(!combat.requirements.some((r) => r.typeID === f.id("Minmatar Destroyer")), "no second racial variant forced onto the custom fit");
  assert.match(combat.description, /existing fitting/);
  assert.equal(Object.values(f.listFits(CORP)).filter((row) => row.name.includes("Combat 1")).length, 1);
});

test("CEO edits and deletions survive a restart after the once-only marker", () => {
  const f = fixture();
  f.manager().ensureExamples(CORP);
  const miner = Object.values(f.listFits(CORP)).find((row) => row.name === "[Auto Corp] Miner 1");
  miner.description = "My own doctrine now";
  const trader = Object.values(f.listFits(CORP)).find((row) => row.name === "[Auto Corp] Trader 1");
  delete f.listFits(CORP)[trader.fittingID];
  f.planRows.set(CORP, f.listPlans(CORP).filter((row) => row.name !== "[Auto Corp] Trader 1"));
  assert.equal(f.manager().ensureExamples(CORP), null);
  assert.equal(f.listFits(CORP)[miner.fittingID].description, "My own doctrine now");
  assert.equal(Object.keys(f.listFits(CORP)).length, 11);
  assert.equal(f.listPlans(CORP).length, 12);
});

test("a version-1 examples marker is topped up with only the Tackle and Scout steps; nothing else is touched", () => {
  const f = fixture();
  f.memory[`/examplesCreated/${CORP}`] = { atMs: 1, created: [] };
  const result = f.manager().ensureExamples(CORP);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(Object.values(f.listFits(CORP)).map((row) => row.name).sort(), ["[Auto Corp] Scout 1", "[Auto Corp] Tackle 1"]);
  assert.deepEqual(f.listPlans(CORP).map((row) => row.name).sort(), ["[Auto Corp] Scout 1", "[Auto Corp] Tackle 1"]);
  assert.equal(f.memory[`/examplesCreated/${CORP}`].defaultsVersion, 2);
  assert.equal(f.manager().ensureExamples(CORP), null, "once: the version-2 marker ends it");
  assert.equal(f.listPlans(CORP).length, 2);
});

test("a corporation that deleted its other examples does not get them back by the top-up", () => {
  const f = fixture();
  f.memory[`/examplesCreated/${CORP}`] = { atMs: 1, created: [], defaultsVersion: 1 };
  f.planRows.set(CORP, [{ planID: "p1", name: "[Auto Corp] Tackle 1", description: "mine", requirements: [] }]);
  f.manager().ensureExamples(CORP);
  assert.equal(f.listPlans(CORP).filter((row) => row.name === "[Auto Corp] Tackle 1").length, 1, "an existing Tackle plan is kept");
  assert.ok(!f.listPlans(CORP).some((row) => /Miner|Combat|All/.test(row.name)));
});

for (const kind of ["fit", "plan", "flush"]) {
  test(`a ${kind} refusal does not stamp completion; retry fills gaps without duplicates`, () => {
    const f = fixture();
    if (kind === "fit") f.failFit("[Auto Corp] Combat 1");
    if (kind === "plan") f.failPlan("[Auto Corp] Combat 1");
    if (kind === "flush") f.setFlush(false);
    const failed = f.manager().ensureExamples(CORP);
    assert.ok(failed.failed.length);
    assert.equal(f.memory[`/examplesCreated/${CORP}`], undefined);
    const existingIDs = Object.keys(f.listFits(CORP));
    f.failFit(null); f.failPlan(null); f.setFlush(true);
    assert.deepEqual(f.manager().ensureExamples(CORP).failed, []);
    assert.equal(Object.keys(f.listFits(CORP)).length, 12);
    assert.equal(f.listPlans(CORP).length, 13);
    for (const fittingID of existingIDs) assert.ok(f.listFits(CORP)[fittingID]);
    assert.equal(new Set(f.listPlans(CORP).map((row) => row.name)).size, 13);
  });
}

test("an unresolved template aborts before any corporation records are written", () => {
  const f = fixture();
  f.deps.doctrine.itemTypeIDByName = (name) => { if (name === "Pioneer") throw new Error("no reference data"); return f.id(name); };
  assert.throws(() => f.manager().ensureExamples(CORP), /no reference data/);
  assert.deepEqual(f.listFits(CORP), {});
  assert.deepEqual(f.listPlans(CORP), []);
  assert.equal(f.memory[`/examplesCreated/${CORP}`], undefined);
});

// The wiring's own seedExamples dep (not a hand-written one): v1 marker + a deleted v1 example -> still deleted.
const WIRING = path.join(__dirname, "../src/_secondary/playerCorporations/wiring.js");
function wiringSeedExamples() {
  const src = fs.readFileSync(WIRING, "utf8");
  // the line the real wiring uses; evaluate it against a starters object so what runs IS the wiring's code
  const m = src.match(/seedExamples: ([^\n]+?) \}\) : \{\}\)|seedExamples: ((?:seedExamplesFor\(starters\))|(?:\(corporationID[^\n]*?starters\.seed\([^\n]*?\)))/);
  assert.ok(m, "wiring still passes a seedExamples dep");
  const expr = (m[1] || m[2]).trim();
  const { seedExamplesFor } = require("../src/_secondary/playerCorporations/careers/starterExamples");
  return (starters) => new Function("starters", "seedExamplesFor", `return ${expr};`)(starters, seedExamplesFor);
}

test("the real wiring's seedExamples forwards sinceVersion: a deleted v1 example stays deleted on top-up", () => {
  const f = fixture();
  // v1 corp whose owner deleted the Trader example (and kept others): marker v1, no Trader fit/plan
  f.manager().ensureExamples(CORP);
  const trader = Object.values(f.listFits(CORP)).find((row) => row.name === "[Auto Corp] Trader 1");
  delete f.listFits(CORP)[trader.fittingID];
  f.planRows.set(CORP, f.listPlans(CORP).filter((row) => !/Trader 1|Tackle 1|Scout 1/.test(row.name)));
  for (const id of Object.keys(f.listFits(CORP))) if (/Tackle|Scout/.test(f.listFits(CORP)[id].name)) delete f.listFits(CORP)[id];
  f.memory[`/examplesCreated/${CORP}`] = { atMs: 1, created: [] };
  const before = f.listPlans(CORP).length;
  const result = f.manager({ seedExamples: wiringSeedExamples() }).ensureExamples(CORP);
  assert.deepEqual(result.failed, []);
  assert.ok(!Object.values(f.listFits(CORP)).some((row) => row.name === "[Auto Corp] Trader 1"), "deleted Trader fit not resurrected");
  assert.ok(!f.listPlans(CORP).some((row) => row.name === "[Auto Corp] Trader 1"), "deleted Trader plan not resurrected");
  assert.deepEqual(f.listPlans(CORP).map((row) => row.name).filter((n) => /Tackle|Scout/.test(n)).sort(), ["[Auto Corp] Scout 1", "[Auto Corp] Tackle 1"]);
  assert.equal(f.listPlans(CORP).length, before + 2, "only the two new steps were added");
});
