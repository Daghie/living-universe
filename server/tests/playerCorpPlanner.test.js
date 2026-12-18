"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildPlan, materialQuantity, BLOCKERS, BLOCKER_CODES } = require("../src/_secondary/playerCorporations/planner");

// A tiny item world with fake typeIDs:
//   minerals 34 Trit, 35 Pye, 36 Mex; 800 Salvage (no blueprint, not mineral)
//   950 Moon Goo (out of scope: moon)
//   500 Hull Plate   <- 1500: 100 Trit, 50 Pye
//   600 Testhull     <- 1600: 4 Hull Plate, 1000 Trit, 10 Mex
//   700 Test Blaster <- 1700: 200 Trit, 5 Mex, 2 Salvage
//   710 Blaster II   <- 1710 (invented): 1 Test Blaster, 5 Moon Goo
//   720 Plate Kit    <- 1720: 1 Hull Plate, 1 Testhull
//   900 Test Ammo    <- 1900: 100 per run; 30 Trit, 10 Pye
//   730 Named Blaster (no blueprint: only looted)
const SKILL_INDUSTRY = 3380;
const SKILL_SHIPS = 3330;
const NAMES = {
  34: "Trit", 35: "Pye", 36: "Mex", 800: "Salvage", 950: "Moon Goo",
  500: "Hull Plate", 600: "Testhull", 700: "Test Blaster", 710: "Blaster II",
  720: "Plate Kit", 900: "Test Ammo", 730: "Named Blaster", 3000: "Reactive Metals", 760: "Fuel Kit",
};
const LOOT_ONLY = new Set([730]);
const MINERALS = new Set([34, 35, 36]);
const RECIPES = {
  500: { bp: 1500, time: 600, per: 1, mats: [[34, 100], [35, 50]], skills: [[SKILL_INDUSTRY, 1]] },
  600: { bp: 1600, time: 6000, per: 1, mats: [[500, 4], [34, 1000], [36, 10]], skills: [[SKILL_INDUSTRY, 1], [SKILL_SHIPS, 1]] },
  700: { bp: 1700, time: 1200, per: 1, mats: [[34, 200], [36, 5], [800, 2]], skills: [[SKILL_INDUSTRY, 1]] },
  710: { bp: 1710, time: 2400, per: 1, mats: [[700, 1], [950, 5]], skills: [[SKILL_INDUSTRY, 1]] },
  720: { bp: 1720, time: 100, per: 1, mats: [[600, 1], [500, 1]], skills: [[SKILL_INDUSTRY, 1]] },
  900: { bp: 1900, time: 300, per: 100, mats: [[34, 30], [35, 10]], skills: [[SKILL_INDUSTRY, 1]] },
  760: { bp: 1760, time: 100, per: 1, mats: [[3000, 10], [34, 5]], skills: [[SKILL_INDUSTRY, 1]] },
};

const staticData = Object.freeze({
  getBlueprintForProduct(typeID) {
    const recipe = RECIPES[typeID];
    if (!recipe) return null;
    return {
      blueprintTypeID: recipe.bp,
      activities: {
        manufacturing: {
          time: recipe.time,
          materials: recipe.mats.map(([id, quantity]) => ({ typeID: id, quantity })),
          products: [{ typeID, quantity: recipe.per }],
          skills: recipe.skills.map(([id, level]) => ({ typeID: id, level })),
        },
      },
    };
  },
  getType(typeID) {
    return NAMES[typeID] ? { typeID, name: NAMES[typeID], groupID: 1, categoryID: 1 } : null;
  },
  isMineral: (typeID) => MINERALS.has(typeID),
  isInventedBlueprint: (blueprintTypeID) => blueprintTypeID === 1710,
  outOfScopeReason: (typeID) => (typeID === 950 ? "moon" : null),
  isLootOnly: (typeID) => LOOT_ONLY.has(typeID),
  isPiGood: (typeID) => typeID === 3000,
});

let nextItemID = 9000;
function bpo(typeID, me = 0, te = 0) {
  return { itemID: nextItemID++, typeID, isCopy: false, runs: -1, materialEfficiency: me, timeEfficiency: te };
}
function bpc(typeID, runs, me = 0, te = 0) {
  return { itemID: nextItemID++, typeID, isCopy: true, runs, materialEfficiency: me, timeEfficiency: te };
}
const ALL_BPOS = [bpo(1500), bpo(1600), bpo(1700), bpo(1720), bpo(1900)];
const SKILLED = [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [SKILL_INDUSTRY]: 5, [SKILL_SHIPS]: 3 } }];

function plan({ goal, items = {}, blueprints = ALL_BPOS, members = SKILLED, options } = {}) {
  return buildPlan({ goal, stock: { items, blueprints }, members, staticData, options });
}
function child(node, typeID) {
  return node.children.find((entry) => entry.typeID === typeID);
}
function billRow(result, typeID) {
  return result.bill.find((row) => row.typeID === typeID);
}
function codes(result) {
  return result.blockers.map((entry) => entry.code);
}

test("ME formula: max(runs, ceil(round(base * runs * (1 - ME/100), 2)))", () => {
  assert.equal(materialQuantity(100, 1, 0), 100);
  assert.equal(materialQuantity(100, 1, 10), 90);
  assert.equal(materialQuantity(4, 2, 10), 8); // 7.2 -> 8
  assert.equal(materialQuantity(1, 10, 10), 10); // 9 < runs, at least one per run
  assert.equal(materialQuantity(1000, 3, 7), 2790);
  assert.equal(materialQuantity(5, 0, 0), 0);
});

test("hull -> component -> minerals tree with ME and TE", () => {
  const result = plan({
    goal: { kind: "manufacture", typeID: 600, quantity: 2 },
    blueprints: [bpo(1500, 0, 0), bpo(1600, 10, 20)],
    items: { 34: 1_000_000, 35: 1_000_000, 36: 1_000_000 },
  });
  const hull = result.tree;
  assert.equal(hull.runs, 2);
  assert.equal(hull.blueprint.me, 10);
  assert.deepEqual(hull.children.map((entry) => entry.typeID), [34, 36, 500]);
  assert.equal(child(hull, 34).needed, 1800);
  assert.equal(child(hull, 36).needed, 18);
  const plate = child(hull, 500);
  assert.equal(plate.needed, 8);
  assert.equal(plate.runs, 8);
  assert.equal(child(plate, 34).needed, 800);
  assert.equal(child(plate, 35).needed, 400);
  assert.deepEqual(result.bill.map((row) => [row.typeID, row.needed, row.short]), [[34, 2600, 0], [35, 400, 0], [36, 18, 0]]);
  // 2 * 6000 * 0.8 + 8 * 600
  assert.equal(result.estimates.jobTimeSeconds, 9600 + 4800);
  assert.equal(result.estimates.jobCost, null);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.blockers, []);
});

test("stock is consumed once across branches (shared mineral)", () => {
  const result = plan({
    goal: { kind: "manufacture", typeID: 600, quantity: 2 },
    blueprints: [bpo(1500), bpo(1600, 10)],
    items: { 34: 2000, 35: 400, 36: 18 },
  });
  assert.equal(child(result.tree, 34).inStock, 1800);
  const plate = child(result.tree, 500);
  assert.equal(child(plate, 34).inStock, 200);
  assert.equal(child(plate, 34).short, 600);
  assert.deepEqual(billRow(result, 34), { typeID: 34, name: "Trit", needed: 2600, inStock: 2000, short: 600 });
  assert.equal(billRow(result, 35).short, 0);
  assert.equal(result.status, "short");
  assert.deepEqual(codes(result), ["MATERIALS_SHORT"]);
  assert.deepEqual(child(plate, 34).blockers, ["MATERIALS_SHORT"]);
});

test("intermediate stock counts; children only cover the short part", () => {
  const result = plan({
    goal: { kind: "manufacture", typeID: 600, quantity: 2 },
    blueprints: [bpo(1500), bpo(1600, 10)],
    items: { 500: 5 },
  });
  const plate = child(result.tree, 500);
  assert.equal(plate.inStock, 5);
  assert.equal(plate.short, 3);
  assert.equal(plate.runs, 3);
  assert.equal(child(plate, 34).needed, 300);
  assert.equal(child(plate, 35).needed, 150);
  // fully stocked intermediates are not expanded
  const full = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 2 }, blueprints: [bpo(1600, 10)], items: { 500: 8 } });
  assert.deepEqual(child(full.tree, 500).children, []);
  assert.equal(child(full.tree, 500).blueprint, null);
  assert.ok(!codes(full).includes("NO_BLUEPRINT"));
});

test("manufacture ignores top-item stock, deliver counts it", () => {
  const items = { 600: 1, 34: 1_000_000, 35: 1_000_000, 36: 1_000_000 };
  const made = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 2 }, items });
  assert.equal(made.tree.inStock, 0);
  assert.equal(made.tree.runs, 2);
  const delivered = plan({ goal: { kind: "deliver", typeID: 600, quantity: 2 }, items });
  assert.equal(delivered.tree.inStock, 1);
  assert.equal(delivered.tree.runs, 1);
  const done = plan({ goal: { kind: "deliver", typeID: 600, quantity: 1 }, items, blueprints: [], members: [] });
  assert.equal(done.status, "ready");
  assert.equal(done.tree.short, 0);
  assert.deepEqual(done.tree.children, []);
  assert.deepEqual(done.blockers, []);
});

test("manufacture counts its own running output (goal.inBuild) from stock, up to that many", () => {
  const items = { 600: 3, 34: 1_000_000, 35: 1_000_000, 36: 1_000_000 };
  const building = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 2, inBuild: 1 }, items });
  assert.equal(building.tree.inStock, 1, "only the in-build unit counts, not the other hulls in stock");
  assert.equal(building.tree.short, 1);
  assert.equal(building.tree.runs, 1);
  const all = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 2, inBuild: 5 }, items });
  assert.equal(all.tree.inStock, 2);
  assert.equal(all.tree.short, 0);
  assert.equal(all.tree.runs, 0);
  assert.deepEqual(all.tree.children, []);
  assert.equal(all.status, "ready");
  // The output must be in stock to count.
  const missing = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 2, inBuild: 1 }, items: { ...items, 600: 0 } });
  assert.equal(missing.tree.inStock, 0);
  assert.equal(missing.tree.runs, 2);
  // Deliver goals already count all stock; inBuild changes nothing.
  const delivered = plan({ goal: { kind: "deliver", typeID: 600, quantity: 2, inBuild: 1 }, items: { ...items, 600: 1 } });
  assert.equal(delivered.tree.inStock, 1);
  assert.equal(delivered.tree.runs, 1);
});

test("ammo with several units per run rounds runs up", () => {
  const result = plan({ goal: { kind: "deliver", typeID: 900, quantity: 250 }, items: { 900: 0 } });
  assert.equal(result.tree.runs, 3);
  assert.equal(child(result.tree, 34).needed, 90);
  assert.equal(child(result.tree, 35).needed, 30);
  assert.equal(result.estimates.jobTimeSeconds, 900);
});

test("module with a non-mineral leaf (salvage) is a plain shortfall", () => {
  const result = plan({ goal: { kind: "manufacture", typeID: 700, quantity: 3 }, items: { 34: 600, 36: 15 } });
  assert.deepEqual(billRow(result, 800), { typeID: 800, name: "Salvage", needed: 6, inStock: 0, short: 6 });
  assert.deepEqual(codes(result), ["MATERIALS_SHORT"]);
  assert.match(result.blockers[0].reason, /6 Salvage/);
  assert.equal(result.blockers[0].ceoOnly, false);
  assert.equal(result.status, "short");
});

test("NO_BLUEPRINT, deduped in ceoBlockers", () => {
  const result = plan({
    goal: { kind: "manufacture", typeID: 720, quantity: 1 },
    blueprints: [bpo(1600), bpo(1720)],
  });
  const noBp = result.blockers.filter((entry) => entry.code === "NO_BLUEPRINT");
  assert.equal(noBp.length, 2);
  assert.deepEqual(noBp[0], { code: "NO_BLUEPRINT", typeID: 500, name: "Hull Plate", reason: "the corp owns no blueprint for Hull Plate", ceoOnly: true, blueprintTypeID: 1500, component: true });
  assert.deepEqual(result.ceoBlockers.map((entry) => [entry.code, entry.typeID, entry.blueprintTypeID, entry.component]), [["NO_BLUEPRINT", 500, 1500, true]]);
  assert.equal(result.status, "blocked");
  // the tree is still drawn below the missing blueprint, at ME 0
  const plate = child(result.tree, 500);
  assert.deepEqual(plate.blueprint, { typeID: 1500, itemID: null, isCopy: false, me: 0, te: 0 });
  assert.equal(child(plate, 34).needed, 100);
});

test("NO_BLUEPRINT for the goal's own item is not a component", () => {
  const result = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 1 }, blueprints: [bpo(1500)] });
  const entry = result.ceoBlockers.find((blocker) => blocker.code === "NO_BLUEPRINT");
  assert.deepEqual([entry.typeID, entry.blueprintTypeID, entry.component], [600, 1600, false]);
});

test("BPC_RUNS_SHORT when copies lack runs, pool shared across the tree", () => {
  const short = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 2 }, blueprints: [bpc(1600, 1, 10), bpo(1500)] });
  assert.ok(codes(short).includes("BPC_RUNS_SHORT"));
  assert.equal(short.tree.blueprint.isCopy, true);
  assert.equal(short.tree.blueprint.me, 10);
  assert.deepEqual(short.ceoBlockers, []);

  const enough = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 2 }, blueprints: [bpc(1600, 1, 10), bpc(1600, 1, 5), bpo(1500)] });
  assert.ok(!codes(enough).includes("BPC_RUNS_SHORT"));
  assert.equal(enough.tree.blueprint.me, 10);

  // Plate Kit needs Hull Plate twice (directly and via Testhull): 1 + 4 runs
  const shared = plan({ goal: { kind: "manufacture", typeID: 720, quantity: 1 }, blueprints: [bpc(1500, 4), bpo(1600), bpo(1720)] });
  const runsShort = shared.blockers.filter((entry) => entry.code === "BPC_RUNS_SHORT");
  assert.equal(runsShort.length, 1);
  assert.equal(runsShort[0].typeID, 500);
  assert.match(runsShort[0].reason, /3 runs left, 4 needed/);

  // a BPO beats copies
  const original = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 2 }, blueprints: [bpc(1600, 1, 10), bpo(1600, 2), bpo(1500)] });
  assert.ok(!codes(original).includes("BPC_RUNS_SHORT"));
  assert.equal(original.tree.blueprint.isCopy, false);
  assert.equal(original.tree.blueprint.me, 2);
});

test("a free BPO is planned before a busy one, whatever the ME", () => {
  const busy = { ...bpo(1600, 10, 20), inJob: true };
  const free = bpo(1600, 0, 0);
  for (const blueprints of [[busy, free, bpo(1500)], [free, busy, bpo(1500)]]) {
    const result = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 1 }, blueprints });
    assert.equal(result.tree.blueprint.itemID, free.itemID);
    assert.equal(result.tree.blueprint.me, 0);
    assert.equal(result.tree.blueprint.isCopy, false);
  }
  // With only the busy BPO it is still the node's blueprint (owned, not NO_BLUEPRINT).
  const onlyBusy = plan({ goal: { kind: "manufacture", typeID: 600, quantity: 1 }, blueprints: [busy, bpo(1500)] });
  assert.equal(onlyBusy.tree.blueprint.itemID, busy.itemID);
  assert.equal(onlyBusy.tree.blueprint.me, 10);
  assert.ok(!codes(onlyBusy).includes("NO_BLUEPRINT"));
});

test("NO_SKILLED_MEMBER: only industrialists with every skill count", () => {
  const goal = { kind: "manufacture", typeID: 600, quantity: 1 };
  const pilot = { memberID: 2, name: "Pilot", career: "pilot", skills: { [SKILL_INDUSTRY]: 5, [SKILL_SHIPS]: 5 } };
  const partial = { memberID: 3, name: "Half", career: "industrialist", skills: { [SKILL_INDUSTRY]: 5 } };
  const result = plan({ goal, members: [pilot, partial] });
  const missing = result.blockers.filter((entry) => entry.code === "NO_SKILLED_MEMBER");
  assert.deepEqual(missing.map((entry) => entry.typeID), [600]);
  assert.equal(missing[0].ceoOnly, true);
  assert.equal(result.status, "blocked");
  const none = plan({ goal, members: [] });
  assert.deepEqual(none.blockers.filter((entry) => entry.code === "NO_SKILLED_MEMBER").map((entry) => entry.typeID), [600, 500]);
});

test("NEEDS_INVENTION for a T2 item without a copy; OUT_OF_SCOPE stops the tree", () => {
  const result = plan({ goal: { kind: "manufacture", typeID: 710, quantity: 1 }, items: { 34: 1000, 36: 100, 800: 10 } });
  assert.deepEqual(result.ceoBlockers.map((entry) => entry.code), ["NEEDS_INVENTION", "OUT_OF_SCOPE"]);
  assert.deepEqual(result.tree.blockers, ["NEEDS_INVENTION"]);
  const goo = child(result.tree, 950);
  assert.deepEqual(goo.blockers, ["OUT_OF_SCOPE"]);
  assert.deepEqual(goo.children, []);
  assert.match(result.ceoBlockers[1].reason, /moon/);
  assert.equal(billRow(result, 950), undefined);
  // the T1 part below is still planned
  assert.equal(child(child(result.tree, 700), 34).needed, 200);

  const withCopy = plan({ goal: { kind: "manufacture", typeID: 710, quantity: 1 }, blueprints: [...ALL_BPOS, bpc(1710, 10, 2, 4)] });
  assert.ok(!codes(withCopy).includes("NEEDS_INVENTION"));
  assert.ok(codes(withCopy).includes("OUT_OF_SCOPE"));

  const stocked = plan({ goal: { kind: "manufacture", typeID: 710, quantity: 1 }, blueprints: [...ALL_BPOS, bpc(1710, 10)], items: { 950: 5, 34: 1000, 36: 100, 800: 10 } });
  assert.equal(stocked.status, "ready");
});

// Step 3 invention fixture: 1710 (Blaster II's blueprint) is invented from
// 1700 with datacores 20 and 21 and skills 11000/11001; decryptor 30.
const SKILL_ENC = 11000;
const SKILL_SCI = 11001;
const INVENTION_NAMES = { 20: "Datacore A", 21: "Datacore B", 30: "Decryptor", 1700: "Test Blaster BP", 1710: "Blaster II BP" };
const inventionData = Object.freeze({
  ...staticData,
  getType: (typeID) => staticData.getType(typeID) || (INVENTION_NAMES[typeID] ? { typeID, name: INVENTION_NAMES[typeID], groupID: 1, categoryID: 1 } : null),
  getInvention: (blueprintTypeID) => (blueprintTypeID !== 1710 ? null : {
    blueprintTypeID: 1700, productTypeID: 1710, product: 710, inventedFromProduct: 700, time: 1000,
    materials: [{ typeID: 20, quantity: 2 }, { typeID: 21, quantity: 2 }],
    skills: [{ typeID: SKILL_ENC, level: 1 }, { typeID: SKILL_SCI, level: 1 }],
    baseProbability: 0.3, runsPerCopy: 10, copyLimit: 5,
    copying: { time: 100, materials: [], skills: [{ typeID: SKILL_INDUSTRY, level: 1 }] },
  }),
  inventionSkillPerLevel: () => 1 / 30,
  getDecryptor: (typeID) => (typeID === 30 ? { typeID: 30, probabilityMultiplier: 0.9, materialEfficiency: 2, timeEfficiency: 10, runs: 9 } : null),
  isDatacore: (typeID) => typeID === 20 || typeID === 21,
});
const INVENTOR = [{ memberID: 1, name: "Inv", career: "industrialist", skills: { [SKILL_INDUSTRY]: 5, [SKILL_ENC]: 3, [SKILL_SCI]: 3 } }];
function invent({ items = {}, blueprints = ALL_BPOS, members = INVENTOR, options, quantity = 1 } = {}) {
  return buildPlan({ goal: { kind: "manufacture", typeID: 710, quantity }, stock: { items, blueprints }, members, staticData: inventionData, options });
}
function activityChild(node, activity) {
  return node.children.find((entry) => entry.activity === activity);
}

test("invention: a T2 item without copies plans invention and a T1 copy from the BPO", () => {
  const result = invent({ items: { 20: 100, 21: 100 } });
  const t2 = result.tree;
  assert.deepEqual(t2.blueprint, { typeID: 1710, itemID: null, isCopy: true, me: 2, te: 4 });
  assert.ok(!codes(result).includes("NEEDS_INVENTION"));
  const invention = activityChild(t2, "invention");
  // chance 0.3 x (1 + 6/30) = 0.36; 1 T2 run needs 1 success -> ceil(1 / 0.36) = 3 attempts
  assert.equal(invention.chance, 0.36);
  assert.equal(invention.runs, 3);
  assert.equal(invention.typeID, 1710);
  assert.equal(invention.productTypeID, 710);
  assert.equal(invention.decryptor, null);
  assert.equal(invention.runsPerCopy, 10);
  assert.equal(child(invention, 20).needed, 6);
  assert.equal(child(invention, 21).inStock, 6);
  const copy = activityChild(invention, "copy");
  assert.equal(copy.typeID, 1700);
  assert.equal(copy.productTypeID, 700);
  assert.deepEqual([copy.needed, copy.inStock, copy.short, copy.runs, copy.licensedRuns], [3, 0, 3, 1, 3]);
  assert.equal(copy.blueprint.isCopy, false);
  assert.deepEqual(copy.blockers, []);
  // 3 attempts x 1000 s + 1 copy x 3 runs x 100 s are in the estimate
  assert.ok(result.estimates.jobTimeSeconds >= 3000 + 300);
});

test("invention: a decryptor in stock that covers every attempt is used; too few is not", () => {
  const used = invent({ items: { 20: 100, 21: 100, 30: 5 } });
  const invention = activityChild(used.tree, "invention");
  // 0.36 x 0.9 = 0.324 chance, 19 runs per copy: 6.16 expected runs per attempt beats 3.6
  assert.equal(invention.decryptor, 30);
  assert.equal(invention.chance, 0.324);
  assert.equal(invention.runsPerCopy, 19);
  assert.equal(invention.runs, 4);
  assert.equal(child(invention, 30).needed, 4);
  assert.deepEqual([used.tree.blueprint.me, used.tree.blueprint.te], [4, 14]);
  const tooFew = activityChild(invent({ items: { 20: 100, 21: 100, 30: 3 } }).tree, "invention");
  assert.equal(tooFew.decryptor, null);
  assert.equal(tooFew.runs, 3);
});

test("invention: T1 copies first, then BPC_RUNS_SHORT without a BPO, NO_BLUEPRINT without any", () => {
  const others = ALL_BPOS.filter((entry) => entry.typeID !== 1700);
  const copies = invent({ items: { 20: 100, 21: 100 }, blueprints: [...others, bpc(1700, 5)] });
  const copy = activityChild(activityChild(copies.tree, "invention"), "copy");
  assert.deepEqual([copy.needed, copy.inStock, copy.short, copy.runs], [3, 3, 0, 0]);
  const short = invent({ items: { 20: 100, 21: 100 }, blueprints: [...others, bpc(1700, 2)] });
  assert.deepEqual(activityChild(activityChild(short.tree, "invention"), "copy").blockers, ["BPC_RUNS_SHORT"]);
  const none = invent({ items: { 20: 100, 21: 100 }, blueprints: others });
  assert.deepEqual(activityChild(activityChild(none.tree, "invention"), "copy").blockers, ["NO_BLUEPRINT"]);
});

test("invention: short datacores block only when no member brings any; no inventor blocks", () => {
  const sourced = invent();
  assert.ok(!codes(sourced).includes("NO_DATACORE_SOURCE"));
  assert.deepEqual(child(activityChild(sourced.tree, "invention"), 20).blockers, ["MATERIALS_SHORT"]);
  const unsourced = invent({ options: { datacoreSource: false } });
  assert.deepEqual(unsourced.ceoBlockers.filter((entry) => entry.code === "NO_DATACORE_SOURCE").map((entry) => entry.typeID), [20, 21]);
  const stocked = invent({ items: { 20: 6, 21: 6 }, options: { datacoreSource: false } });
  assert.ok(!codes(stocked).includes("NO_DATACORE_SOURCE"));
  const noInventor = invent({ items: { 20: 100, 21: 100 }, members: SKILLED });
  assert.deepEqual(activityChild(noInventor.tree, "invention").blockers, ["NO_SKILLED_MEMBER"]);
});

test("invention: T2 copy runs the corp has come first; only the rest is invented", () => {
  const covered = invent({ quantity: 3, blueprints: [...ALL_BPOS, bpc(1710, 3, 2, 4)] });
  assert.equal(activityChild(covered.tree, "invention"), undefined);
  const partly = invent({ quantity: 13, items: { 20: 100, 21: 100 }, blueprints: [...ALL_BPOS, bpc(1710, 3, 2, 4)] });
  const invention = activityChild(partly.tree, "invention");
  // 10 runs short = 1 success at 10 runs per copy
  assert.equal(invention.needed, 10);
  assert.equal(invention.runs, 3);
});

test("every blocker code is triggered somewhere and is frozen", () => {
  assert.ok(Object.isFrozen(BLOCKERS));
  assert.deepEqual([...BLOCKER_CODES].sort(), ["BPC_RUNS_SHORT", "CENTER_COVER_LOST", "CENTER_EMPTIED", "CENTER_EMPTY_QUALIFIED", "CENTER_FUEL_LOW", "CENTER_NO_OFFICE", "CENTER_NO_SAFE_BASE", "CENTER_SERVICE_OFFLINE", "CENTER_STRUCTURE_LOST", "CENTER_STRUCTURE_REINFORCED", "MATERIALS_SHORT", "NEEDS_INVENTION", "NO_BLUEPRINT", "NO_DATACORE_SOURCE", "NO_FIT", "NO_LAB", "NO_PI_SOURCE", "NO_SKILLED_MEMBER", "NO_SOURCE", "OUT_OF_SCOPE"]);
  // NO_FIT (a ship order with no saved fit) and NO_LAB (no laboratory at the
  // HQ), CENTER_NO_OFFICE (an operation center lost its office) and
  // CENTER_NO_SAFE_BASE (pilots with no base they survive in) and CENTER_EMPTIED
  // (a decommissioned center's office is empty) are the planning
  // runtime's, not the pure planner's.
  const plannerCodes = BLOCKER_CODES.filter((code) => !["NO_FIT", "NO_LAB", "CENTER_COVER_LOST", "CENTER_EMPTIED", "CENTER_EMPTY_QUALIFIED", "CENTER_NO_OFFICE", "CENTER_NO_SAFE_BASE", "CENTER_SERVICE_OFFLINE", "CENTER_STRUCTURE_REINFORCED", "CENTER_STRUCTURE_LOST", "CENTER_FUEL_LOW"].includes(code));
  const seen = new Set([
    ...codes(plan({ goal: { kind: "manufacture", typeID: 710, quantity: 1 }, blueprints: [bpc(1600, 1)], members: [] })),
    ...codes(plan({ goal: { kind: "manufacture", typeID: 600, quantity: 2 }, blueprints: [bpc(1600, 1)] })),
    ...codes(invent({ options: { datacoreSource: false } })),
    ...codes(plan({ goal: { kind: "deliver", typeID: 730, quantity: 1 } })),
    ...codes(plan({ goal: { kind: "manufacture", typeID: 760, quantity: 1 }, blueprints: [bpo(1760)], items: { 34: 100 } })),
  ]);
  assert.deepEqual([...seen].sort(), [...plannerCodes].sort());
});

test("PI goods (phase 3): a leaf PI pilots supply, or NO_PI_SOURCE when none can make it", () => {
  const goal = { kind: "manufacture", typeID: 760, quantity: 2 };
  const blueprints = [bpo(1760)];
  // Short, and no PI pilot can make Reactive Metals: blocked, not in the bill.
  const none = plan({ goal, blueprints, items: { 34: 100 } });
  const blocked = child(none.tree, 3000);
  assert.deepEqual(blocked.blockers, ["NO_PI_SOURCE"]);
  assert.deepEqual(none.ceoBlockers.map((entry) => [entry.code, entry.typeID]), [["NO_PI_SOURCE", 3000]]);
  assert.ok(!none.bill.some((row) => row.typeID === 3000));
  assert.equal(none.status, "blocked");
  // A PI pilot can: the short PI good is a bill row, quietly (MATERIALS_SHORT).
  const sourced = plan({ goal, blueprints, items: { 34: 100 }, options: { piSource: (typeID) => typeID === 3000 } });
  assert.deepEqual(child(sourced.tree, 3000).blockers, ["MATERIALS_SHORT"]);
  assert.deepEqual(sourced.bill.find((row) => row.typeID === 3000), { typeID: 3000, name: "Reactive Metals", needed: 20, inStock: 0, short: 20 });
  assert.deepEqual(sourced.ceoBlockers, []);
  assert.equal(sourced.status, "short");
  // In stock: no blocker whatever the source says.
  const stocked = plan({ goal, blueprints, items: { 34: 100, 3000: 20 } });
  assert.deepEqual(child(stocked.tree, 3000).blockers, []);
  assert.equal(stocked.status, "ready");
});

test("deterministic and JSON-serialisable; Map stock works like an object", () => {
  const input = { goal: { kind: "deliver", typeID: 720, quantity: 2, goalID: "g1" }, items: { 34: 500, 500: 3 }, blueprints: [bpc(1500, 3), bpo(1600, 4, 6)] };
  const first = plan(input);
  const second = plan(input);
  assert.deepEqual(first, second);
  assert.deepEqual(JSON.parse(JSON.stringify(first)), first);
  assert.deepEqual(first.goal, { kind: "deliver", typeID: 720, quantity: 2, goalID: "g1", name: "Plate Kit" });
  const viaMap = plan({ ...input, items: new Map([[34, 500], [500, 3]]) });
  assert.deepEqual(viaMap, first);
});

test("rejects a malformed goal", () => {
  assert.throws(() => plan({ goal: { kind: "steal", typeID: 600, quantity: 1 } }), TypeError);
  assert.throws(() => plan({ goal: { kind: "deliver", typeID: 600, quantity: 0 } }), TypeError);
  assert.throws(() => buildPlan({ goal: { kind: "deliver", typeID: 600, quantity: 1 } }), TypeError);
});

test("a named item no blueprint makes is a CEO blocker (only looted), not materials short; stock covers it", () => {
  const short = plan({ goal: { kind: "deliver", typeID: 730, quantity: 2 }, items: { 730: 1 } });
  assert.equal(short.status, "blocked");
  assert.deepEqual(short.ceoBlockers.map((entry) => [entry.code, entry.typeID]), [["NO_SOURCE", 730]]);
  assert.match(short.ceoBlockers[0].reason, /only looted/);
  assert.equal(billRow(short, 730), undefined);
  const looted = plan({ goal: { kind: "deliver", typeID: 730, quantity: 2 }, items: { 730: 2 } });
  assert.deepEqual(looted.ceoBlockers, []);
  // Salvage (a material, not a finished item) stays materials short.
  assert.ok(codes(plan({ goal: { kind: "deliver", typeID: 800, quantity: 1 } })).includes("MATERIALS_SHORT"));
});

// ---- industry blueprints plan ----

test("a type built from copies is billed at the lowest ME of its original and its copies (decision 2)", () => {
  const canCopy = (blueprintTypeID) => blueprintTypeID === 1500;
  const goal = { kind: "manufacture", typeID: 500, quantity: 10 };
  // No copy yet: the new copies inherit the original's ME 10.
  const fresh = plan({ goal, blueprints: [bpo(1500, 10, 20)], options: { canCopy } });
  assert.deepEqual(fresh.tree.blueprint, { typeID: 1500, itemID: null, isCopy: true, fromCopies: true, me: 10, te: 20 });
  assert.equal(fresh.tree.children.find((child) => child.typeID === 34).needed, 900);
  // An older copy at ME 4 may take a batch: billed at ME 4.
  const mixed = plan({ goal, blueprints: [bpo(1500, 10, 20), bpc(1500, 3, 4, 8)], options: { canCopy } });
  assert.deepEqual([mixed.tree.blueprint.me, mixed.tree.blueprint.te], [4, 8]);
  assert.equal(mixed.tree.children.find((child) => child.typeID === 34).needed, 960);
  // Nobody can copy it: the original builds, at its own ME.
  const original = plan({ goal, blueprints: [bpo(1500, 10, 20), bpc(1500, 3, 4, 8)] });
  assert.equal(original.tree.blueprint.isCopy, false);
  assert.equal(original.tree.blueprint.me, 10);
});

test("a bulk stock goal builds nothing at or above its restock line, and at least minRuns under it (decision 3)", () => {
  const goal = { kind: "deliver", typeID: 900, quantity: 1000, restockBelow: 500, minRuns: 10 };
  const above = plan({ goal, items: { 900: 600, 34: 10000, 35: 10000 } });
  assert.deepEqual([above.tree.inStock, above.tree.short, above.tree.runs, above.tree.restockBelow], [600, 400, 0, 500]);
  assert.equal(above.tree.children.length, 0);
  assert.equal(above.status, "ready");
  const at = plan({ goal, items: { 900: 500 } });
  assert.equal(at.tree.runs, 0, "at half the target nothing is built yet");
  const below = plan({ goal, items: { 900: 400, 34: 10000, 35: 10000 } });
  assert.deepEqual([below.tree.short, below.tree.runs], [600, 10], "up to the target: 6 runs, raised to the least 10");
  const empty = plan({ goal, items: { 34: 10000, 35: 10000 } });
  assert.equal(empty.tree.runs, 10);
  // The fields only bind the goal's own top item: a ship's charges or a component are built to need.
  const manufacture = plan({ goal: { kind: "manufacture", typeID: 900, quantity: 300, restockBelow: 500, minRuns: 10 } });
  assert.equal(manufacture.tree.runs, 3);
});

test("a type built from copies is billed at the ME of the original the board copies, not just the best owned one", () => {
  // The ME 10 original sits where no copies for the builds are made; the board copies the ME 6 one.
  const result = plan({ goal: { kind: "manufacture", typeID: 500, quantity: 10 }, blueprints: [bpo(1500, 10, 20), bpo(1500, 6, 12)],
    options: { canCopy: () => true, copySource: () => ({ materialEfficiency: 6, timeEfficiency: 12 }) } });
  assert.deepEqual([result.tree.blueprint.me, result.tree.blueprint.te], [6, 12]);
});
