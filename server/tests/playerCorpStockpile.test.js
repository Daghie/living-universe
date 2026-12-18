"use strict";

require("./helpers/testEnv")();

// The default stockpile (playerCorporations/planner/stockpile.js): kits from the career
// ladders' rungs, and the rungs members fly now or reach next.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createStockpileRungReader, deriveStockpile } = require("../src/_secondary/playerCorporations/planner/stockpile");

const VENTURE = Object.freeze({
  index: 0, rungID: "miner_1", hullTypeID: 32880, hullName: "Venture", requirements: [{ typeID: 1, level: 1 }],
  fit: { fittingID: 7, name: "[Auto Corp] Miner 1 Venture" }, closed: null,
  modules: [{ typeID: 100, quantity: 2 }, { typeID: 101, quantity: 1 }],
  charges: [{ typeID: 200, moduleTypeIDs: [100], quantityPerModule: 10 }],
});
const RETRIEVER = Object.freeze({
  index: 1, rungID: "miner_2", hullTypeID: 17478, hullName: "Retriever", requirements: [{ typeID: 2, level: 1 }],
  fit: null, closed: { reason: "NO_FIT", detail: "[Auto Corp] Miner 2" }, modules: [], charges: [],
});
const COVETOR = Object.freeze({
  index: 2, rungID: "miner_3", hullTypeID: 17476, hullName: "Covetor", requirements: [{ typeID: 3, level: 1 }],
  fit: { fittingID: 8, name: "[Auto Corp] Miner 3 Covetor" }, closed: { reason: "FIT_REFUSED", detail: "too big" },
  modules: [], charges: [],
});

test("each rung's kit is its hull, its fit's modules and one load of charges per spare", () => {
  const kits = deriveStockpile({ rungs: [{ rung: VENTURE }, { rung: RETRIEVER }, { rung: VENTURE }], spares: 2 });
  assert.equal(kits.length, 2);
  const [venture, retriever] = kits;
  assert.equal(venture.key, "stock:32880:f7");
  assert.equal(venture.fit, "[Auto Corp] Miner 1 Venture");
  assert.equal(venture.note, null);
  // Hull x2; modules x2 each ship; 10 charges for each of the 2 loaders, x2 ships.
  assert.deepEqual(venture.lines, [
    { typeID: 32880, quantity: 2 }, { typeID: 100, quantity: 4 }, { typeID: 101, quantity: 2 }, { typeID: 200, quantity: 40 },
  ]);
  assert.deepEqual(venture.perShip.modules, [{ typeID: 100, quantity: 2 }, { typeID: 101, quantity: 1 }]);
  assert.equal(retriever.fit, null);
  assert.match(retriever.note, /no saved \[Auto Corp\] Miner 2 fit/);
  assert.deepEqual(retriever.lines, [{ typeID: 17478, quantity: 2 }]);
});

test("a refused fit stocks the hull alone; no hull type is skipped; 0 or an invalid count is no stockpile", () => {
  const [covetor] = deriveStockpile({ rungs: [{ rung: COVETOR }, { rung: { hullTypeID: null, hullName: "Nope" } }], spares: 1 });
  assert.deepEqual(covetor.lines, [{ typeID: 17476, quantity: 1 }]);
  assert.match(covetor.note, /too big/);
  assert.deepEqual(deriveStockpile({ rungs: [{ rung: VENTURE }], spares: 0 }), []);
  assert.deepEqual(deriveStockpile({ rungs: [{ rung: VENTURE }], spares: "lots" }), []);
  assert.equal(deriveStockpile({ rungs: [{ rung: VENTURE }] })[0].lines[0].quantity, 2);
});

test("the rung reader takes each member's highest met rung and its next one, in its corp's ladder", () => {
  const ladder = [VENTURE, RETRIEVER, COVETOR];
  const met = (skills, requirements) => requirements.every((entry) => (skills[entry.typeID] || 0) >= entry.level);
  const training = {
    requirementsMet: met,
    nextRung: (rungs, skills) => rungs.find((rung) => !met(skills, rung.requirements)) || null,
    settle: (skills) => ({ skills: { ...skills, 2: 1 } }), // settling trains the Retriever rung
  };
  const seen = [];
  const ladders = {
    getLadder: (role, corporationID) => {
      seen.push([role, corporationID]);
      return role === "miner" ? ladder : [];
    },
  };
  const read = createStockpileRungReader({
    listMembers: () => [
      { characterID: 1, careerRole: "miner", skills: { 1: 1 } },
      { characterID: 2, careerRole: "miner", skills: { 1: 1, 2: 1, 3: 1 } },
      { characterID: 3, careerRole: "combat", skills: {} },
    ],
    ladders,
    training,
    now: () => 0,
  });
  const rungs = read(77);
  assert.deepEqual(rungs.map((entry) => entry.rung.rungID), ["miner_2", "miner_3", "miner_3"]);
  assert.ok(seen.every(([, corporationID]) => corporationID === 77));
  assert.deepEqual(deriveStockpile({ rungs, spares: 2 }).map((kit) => kit.hullTypeID), [17478, 17476]);
});

test("every career's first rung is stocked as a starter kit, after the members' rungs", () => {
  const ladders = {
    listCareers: () => ["miner", "combat", "logistics"],
    getLadder: (role) => ({
      miner: [{ rungID: "miner_1", hullTypeID: 32880, requirements: [{ typeID: 1, level: 1 }] },
        { rungID: "miner_2", hullTypeID: 17478, requirements: [{ typeID: 2, level: 1 }] }],
      combat: [{ rungID: "combat_1", hullTypeID: 602, requirements: [{ typeID: 9, level: 1 }] }],
    }[role] || []),
  };
  const met = (skills, requirements) => requirements.every((entry) => (skills[entry.typeID] || 0) >= entry.level);
  const read = createStockpileRungReader({
    listMembers: () => [{ characterID: 1, careerRole: "miner", skills: { 1: 1, 2: 1 } }],
    ladders,
    training: {
      requirementsMet: met,
      nextRung: (rungs, skills) => rungs.find((rung) => !met(skills, rung.requirements)) || null,
      settle: (skills) => ({ skills }),
    },
    now: () => 0,
  });
  const rungs = read(77);
  assert.deepEqual(rungs.map((entry) => [entry.rung.rungID, Boolean(entry.starter)]),
    [["miner_2", false], ["miner_1", true], ["combat_1", true]]);
  // A hull and its replacement each at the default count.
  assert.deepEqual(deriveStockpile({ rungs }).map((kit) => [kit.hullTypeID, kit.lines[0].quantity]),
    [[17478, 2], [32880, 2], [602, 2]]);
});

test("a fit's drone bay is part of its kit", () => {
  const withDrones = { ...VENTURE, drones: [{ typeID: 2488, quantity: 2 }] };
  const [kit] = deriveStockpile({ rungs: [{ rung: withDrones }], spares: 2 });
  assert.deepEqual(kit.perShip.drones, [{ typeID: 2488, quantity: 2 }]);
  assert.deepEqual(kit.lines.find((line) => line.typeID === 2488), { typeID: 2488, quantity: 4 });
});

test("a fit's cargo replaces the one-load charge estimate, and only modules, drones and fighters are required", () => {
  const { requiredLines } = require("../src/_secondary/playerCorporations/planner/stockpile");
  const withCargo = {
    ...VENTURE,
    cargo: [{ typeID: 200, quantity: 60 }, { typeID: 300, quantity: 5 }],
    fighters: [{ typeID: 400, quantity: 2 }],
  };
  const [kit] = deriveStockpile({ rungs: [{ rung: withCargo }], spares: 2 });
  assert.deepEqual(kit.perShip.cargo, [{ typeID: 200, quantity: 60 }, { typeID: 300, quantity: 5 }]);
  // One load stays for ammo use; the kit carries the whole cargo count.
  assert.deepEqual(kit.perShip.charges, [{ typeID: 200, quantity: 20 }]);
  assert.deepEqual(kit.lines.find((line) => line.typeID === 200), { typeID: 200, quantity: 120 });
  assert.deepEqual(kit.lines.find((line) => line.typeID === 300), { typeID: 300, quantity: 10 });
  assert.deepEqual(kit.lines.find((line) => line.typeID === 400), { typeID: 400, quantity: 4 });
  assert.deepEqual(requiredLines(kit.perShip).map((line) => line.typeID), [100, 101, 400]);
  // Without cargo lines (an older ladder), one load of charges as before.
  const [plain] = deriveStockpile({ rungs: [{ rung: VENTURE }], spares: 2 });
  assert.deepEqual(plain.lines.find((line) => line.typeID === 200), { typeID: 200, quantity: 40 });
});

// ---- Hauler pilots own their step's ships (specialized haulers, phase 3) ----

const H = (step, fid, hullTypeID, hullName, requirements = [], extra = {}) => ({ index: step - 1, step, variantOf: step,
  rungID: `hauler_${step}_f${fid}`, branchID: "hauler", label: `Hauler ${step} ${hullName}`, hullTypeID, hullName, requirements,
  fit: { fittingID: fid, name: `[Auto Corp] Hauler ${step} ${hullName}` }, closed: null, modules: [], charges: [], ...extra });
const HAULER_LADDER = [H(1, 11, 648, "Badger"), H(2, 21, 649, "Tayra"), H(2, 22, 654, "Kryos", [{ typeID: 9, level: 1 }]),
  H(3, 31, 649, "Tayra", [{ typeID: 7, level: 1 }])];
const IND_LADDER = [{ index: 0, step: 1, rungID: "industrialist_1", label: "Industrial 1", hullTypeID: 657, hullName: "Iteron Mark V",
  requirements: [], fit: { fittingID: 1, name: "[Auto Corp] Industrial 1" }, closed: null, modules: [], charges: [] }];

function haulerReader(members) {
  const has = (skills, requirements) => requirements.every((entry) => entry.typeID in skills);
  return createStockpileRungReader({
    listMembers: () => members,
    ladders: {
      listCareers: () => ["industrialist"],
      getLadder: (role) => (role === "industrialist" ? IND_LADDER : []),
      listBranches: () => [],
      branchesFor: (member) => (member.subOccupation === "hauler" ? ["hauler"] : []),
      getBranchLadder: (branchID) => (branchID === "hauler" ? HAULER_LADDER : []),
    },
    training: {
      requirementsMet: has,
      nextRung: (rungs, skills) => rungs.find((rung) => !has(skills, rung.requirements)) || null,
      settle: (skills) => ({ skills }),
    },
    now: () => 0,
  });
}

test("a Hauler pilot stocks every variant of its flown and next step, and no Industrial kit", () => {
  const rungs = haulerReader([{ characterID: 1, careerRole: "industrialist", subOccupation: "hauler", skills: {} }])(77);
  assert.deepEqual(rungs.map((entry) => [entry.rung.rungID, Boolean(entry.starter)]), [
    ["hauler_2_f21", false], ["hauler_2_f22", false], ["hauler_3_f31", false],
    ["industrialist_1", true], ["hauler_1_f11", true],
  ]);
  const keys = deriveStockpile({ rungs }).map((kit) => kit.key);
  assert.ok(keys.includes("stock:649:hauler_f21"));
  assert.ok(keys.includes("stock:654:hauler_f22"));
});

test("a Trader pilot stocks its Industrial rungs and no hauler kits", () => {
  const rungs = haulerReader([{ characterID: 1, careerRole: "industrialist", subOccupation: "trader", skills: {} }])(77);
  // Its Industrial 1 and the starter kits; the Hauler starter kits are the corp's, for any industrial pilot.
  assert.deepEqual(rungs.filter((entry) => !entry.starter).map((entry) => entry.rung.rungID), ["industrialist_1"]);
  assert.ok(rungs.filter((entry) => entry.rung.branchID).every((entry) => entry.starter));
});

test("inherited variant rungs share one kit", () => {
  const { kitIDOf } = require("../src/_secondary/playerCorporations/planner/stockpile");
  assert.equal(kitIDOf(H(3, 21, 649, "Tayra", [], { inheritedFit: true })), kitIDOf(H(2, 21, 649, "Tayra")));
  assert.equal(kitIDOf(H(2, 21, 649, "Tayra")), "649:hauler_f21");
  // A refused variant fit, and a salvage rung, keep the hull and rung.
  assert.equal(kitIDOf(H(2, 21, 649, "Tayra", [], { closed: { reason: "FIT_REFUSED" } })), "649:hauler_2_f21");
  assert.equal(kitIDOf({ rungID: "salvage_1", branchID: "salvage", hullTypeID: 2002, fit: { fittingID: 3 }, closed: null }), "2002:salvage_1");
});

test("a skill added to an earlier plan does not make the corp stock the member's step as step 1", () => {
  const met = (skills, requirements) => requirements.every((entry) => (skills[entry.typeID] || 0) >= entry.level);
  const NEW = { typeID: 99, level: 1 };
  const rungFor = (id, hullTypeID, fitSkill) => ({ index: Number(id.slice(-1)) - 1, rungID: id, hullTypeID, fit: { fittingID: 1, name: id }, requirements: [NEW, fitSkill], fitRequirements: [fitSkill] });
  const ladder = [rungFor("miner_1", 32880, { typeID: 1, level: 1 }), rungFor("miner_2", 17478, { typeID: 2, level: 1 }),
    rungFor("miner_3", 17476, { typeID: 3, level: 1 })];
  const read = (member) => createStockpileRungReader({
    listMembers: () => [member],
    ladders: { listCareers: () => [], getLadder: () => ladder },
    training: {
      requirementsMet: met,
      nextRung: (rungs, skills) => rungs.find((rung) => !met(skills, rung.requirements)) || null,
      settle: (skills) => ({ skills }),
    },
    now: () => 0,
  })(77).map((entry) => entry.rung.rungID);
  // It flies step 2 and lacks the skill just added to plan 1: it still stocks step 2 and the step above.
  const skills = { 1: 1, 2: 1 };
  assert.deepEqual(read({ characterID: 1, careerRole: "miner", skills, hangar: [{ hullID: "h", typeID: 17478, rungID: "miner_2" }] }), ["miner_2", "miner_3"]);
  // A member from before steps were recorded, holding step 2's ship by its recorded step.
  assert.deepEqual(read({ characterID: 1, careerRole: "miner", skills, maxHeldRungIndex: 1, maxHeldRungCareer: "miner" }), ["miner_2", "miner_3"]);
  // Nothing held and the plan skill missing: still step 1 only, as before.
  assert.deepEqual(read({ characterID: 1, careerRole: "miner", skills, hangar: [] }), ["miner_1"]);
});

test("a held step on a ladder with several fits per step is read by its step index, not its place in the ladder", () => {
  const met = (skills, requirements) => requirements.every((entry) => (skills[entry.typeID] || 0) >= entry.level);
  const NEW = { typeID: 99, level: 1 };
  const ladder = [];
  for (let step = 1; step <= 4; step += 1) {
    for (let fit = 1; fit <= 3; fit += 1) {
      const need = { typeID: step, level: 1 };
      ladder.push({ rungID: `miner_${step}_f${fit}`, step, index: step - 1, variantOf: step, hullTypeID: 1000 * step + fit,
        fit: { fittingID: step * 10 + fit, name: "f" }, requirements: [NEW, need], fitRequirements: [need] });
    }
  }
  const read = createStockpileRungReader({
    listMembers: () => [{ characterID: 1, careerRole: "miner", skills: { 1: 1, 2: 1, 3: 1 }, maxHeldRungIndex: 2, maxHeldRungCareer: "miner", hangar: [] }],
    ladders: { listCareers: () => [], getLadder: () => ladder },
    training: { requirementsMet: met, nextRung: () => null, settle: (skills) => ({ skills }) },
    now: () => 0,
  });
  const steps = [...new Set(read(77).map((entry) => entry.rung.step))].sort();
  assert.deepEqual(steps, [3, 4], "step 3 flown on its fit's skills, step 4 next");
});
