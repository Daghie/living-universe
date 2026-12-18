"use strict";

// The FitALL community fits on real reference data: the All-V fit check the
// replacement relies on, the same-kind families it searches, and the committed
// file B serves to the player (Hulls & Fits > Community Fittings). These fits
// are NEVER AI pilot fits; nothing here touches the NPC catalogs.
//
// The FitALL corpus itself lives outside the repository. The committed file is
// checked by rebuilding every fit from the original it records (each swap names
// the module it replaced), so this needs only reference data. Set
// FITALL_LIBRARY_PATH to the corpus to also rebuild the whole file from it.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const repoRoot = path.join(__dirname, "..", "..");
const toolDir = path.join(repoRoot, "tools", "community-fits");
const OUTPUT_PATH = path.join(
  repoRoot, "server", "src", "_secondary", "fitting", "communityFits",
  "fitall-community-fits-v1.json",
);

const skip = reference.available ? false : reference.reason;

let contextPromise = null;
function loadContext() {
  if (!contextPromise) {
    const build = require(path.join(toolDir, "buildCommunityFits"));
    contextPromise = build.createBuildContext();
  }
  return contextPromise;
}

async function contextOrSkip(t) {
  const context = await loadContext();
  if (!context.available) {
    t.skip(context.reason);
    return null;
  }
  return context;
}

function readOutput() {
  return JSON.parse(fs.readFileSync(OUTPUT_PATH, "utf8"));
}

function modulesOf(fitData) {
  return fitData
    .filter(([, flag]) => (flag >= 11 && flag <= 34) || (flag >= 92 && flag <= 99) || (flag >= 125 && flag <= 132))
    .map(([typeID, flag]) => ({ typeID, flag }));
}

function typeIDByName(context, name) {
  const type = context.catalog.findTypeByName(name);
  assert.ok(type, `no type named ${name}`);
  return type.typeID;
}

// Known-legal, non-Abyssal fits from the library: frigates to titans, a T3
// with subsystems, bombers (role bonus on launcher CPU), a carrier and a
// supercarrier with fighters, a titan. Each must pass the All-V check unchanged.
const KNOWN_LEGAL_HULLS = Object.freeze([
  "Geri", "Harpy", "Ishkur", "Jaguar", "Nemesis",
  "Tengu", "Purifier", "Thanatos", "Manticore", "Rokh",
  "Ragnarok", "Nyx",
]);

test("All-V checker passes known-legal non-Abyssal fits from the library", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const output = readOutput();
  let checked = 0;
  for (const hull of KNOWN_LEGAL_HULLS) {
    const fit = output.fits.find((entry) => entry.shipName === hull);
    assert.ok(fit, `library has a fit for ${hull}`);
    assert.equal(fit.swaps.length, 0, `${hull} is a fit without swaps`);
    const result = context.checker.check(fit.shipTypeID, modulesOf(fit.fitData));
    assert.equal(result.ok, true, `${hull}: ${JSON.stringify(result.problems)} ${JSON.stringify(result.resources)}`);
    checked += 1;
  }
  assert.ok(checked >= 10);
});

test("All-V checker refuses hand-made over-limit and illegal fits", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const id = (name) => typeIDByName(context, name);
  const rifter = id("Rifter");
  const codesOf = (shipTypeID, modules) => context.checker.check(shipTypeID, modules).problems.map((p) => p.code);

  // Powergrid: three 1400mm artillery on a frigate.
  const pg = context.checker.check(rifter, [27, 28, 29].map((flag) => ({ typeID: id("1400mm Howitzer Artillery II"), flag })));
  assert.equal(pg.ok, false);
  assert.ok(pg.overflow.power > 0);
  // CPU: scramblers, ballistic controls and neutralizers well past a frigate's CPU.
  const cpu = context.checker.check(rifter, [
    ...[19, 20, 21].map((flag) => ({ typeID: id("Warp Scrambler II"), flag })),
    ...[11, 12, 13].map((flag) => ({ typeID: id("Ballistic Control System II"), flag })),
    ...[27, 28, 29, 30].map((flag) => ({ typeID: id("Small Energy Neutralizer II"), flag })),
  ]);
  assert.equal(cpu.ok, false);
  assert.ok(cpu.overflow.cpu > 0, JSON.stringify(cpu.resources));
  // Calibration: two 300-calibration Tech II rigs need more than a frigate's 400.
  const calibration = context.checker.check(rifter, [92, 93].map((flag) => ({ typeID: id("Small Processor Overclocking Unit II"), flag })));
  assert.equal(calibration.ok, false);
  assert.ok(calibration.overflow.calibration > 0, JSON.stringify(calibration.resources));
  // Rig slot count: a fourth rig slot does not exist on a frigate.
  assert.ok(codesOf(rifter, [{ typeID: id("Small Core Defense Field Extender I"), flag: 95 }]).includes("INVALID_SLOT"));
  // Rig size: a large rig on a frigate.
  assert.ok(codesOf(rifter, [{ typeID: id("Large Core Defense Field Extender I"), flag: 92 }]).includes("RIG_SIZE_MISMATCH"));
  // Slot count: a fifth low slot on a three-low frigate.
  assert.ok(codesOf(rifter, [{ typeID: id("Damage Control II"), flag: 15 }]).includes("INVALID_SLOT"));
  // Wrong rack: a low-slot module in a mid slot.
  assert.ok(codesOf(rifter, [{ typeID: id("Damage Control II"), flag: 19 }]).includes("INVALID_SLOT"));
  // maxGroupFitted: two damage controls.
  assert.ok(codesOf(rifter, [
    { typeID: id("Damage Control II"), flag: 11 },
    { typeID: id("Damage Control I"), flag: 12 },
  ]).includes("MAX_GROUP_FITTED"));
  // Hardpoints: the Rifter has three turret hardpoints.
  assert.ok(codesOf(rifter, [27, 28, 29, 30].map((flag) => ({ typeID: id("125mm Gatling AutoCannon I"), flag })))
    .includes("TURRET_HARDPOINTS_EXCEEDED"));
  // canFitShipGroup: bomb launchers fit stealth bombers only.
  assert.ok(codesOf(rifter, [{ typeID: id("Bomb Launcher I"), flag: 27 }]).includes("SHIP_RESTRICTION"));
  // Capital-size module on a subcapital.
  assert.ok(codesOf(id("Raven"), [{ typeID: id("Capital Shield Booster I"), flag: 19 }]).includes("CAPITAL_MODULE_ON_SUBCAPITAL"));
  // Subsystem on a hull that is not a T3 cruiser.
  assert.ok(codesOf(rifter, [{ typeID: id("Tengu Offensive - Accelerated Ejection Bay"), flag: 125 }]).length > 0);
  // Two modules in one slot.
  assert.ok(codesOf(rifter, [
    { typeID: id("Damage Control II"), flag: 11 },
    { typeID: id("Damage Control II"), flag: 11 },
  ]).includes("SLOT_OCCUPIED"));
});

test("same-kind families: size, kind and sub-kind are kept, published non-Abyssal only", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const familyNames = (name) => context.catalog.familyFor(typeIDByName(context, name)).map((type) => type.name);

  const ab10 = familyNames("10MN Abyssal Afterburner");
  assert.ok(ab10.includes("10MN Afterburner II"));
  assert.ok(ab10.every((name) => /10MN/.test(name) && /Afterburner/.test(name) && !/Microwarpdrive|100MN/.test(name)), ab10.join("; "));
  const lse = familyNames("Large Abyssal Shield Extender");
  assert.ok(lse.length > 3 && lse.every((name) => /Large/.test(name) && !/X-Large|Medium|Small/.test(name)), lse.join("; "));
  const scram = familyNames("Abyssal Warp Scrambler");
  assert.ok(scram.every((name) => /Scrambler/.test(name)), scram.join("; "));
  const disruptor = familyNames("Abyssal Warp Disruptor");
  assert.ok(disruptor.every((name) => /Disruptor/.test(name)), disruptor.join("; "));
  const neut = familyNames("Small Unstable Power Fluctuator I");
  assert.ok(neut.includes("Small Energy Neutralizer II") && !neut.includes("Small Unstable Power Fluctuator I"));
  assert.ok(familyNames("Civilian Gatling Railgun").includes("75mm Gatling Rail II"));
  assert.ok(familyNames("Civilian Gatling Pulse Laser").includes("Gatling Pulse Laser II"));
  for (const name of ["10MN Abyssal Afterburner", "Abyssal Stasis Webifier", "Civilian Gatling Railgun"]) {
    for (const type of context.catalog.familyFor(typeIDByName(context, name))) {
      assert.equal(type.published, true, `${type.name} published`);
      assert.equal(context.catalog.isAbyssal(type.typeID), false, `${type.name} not Abyssal`);
    }
  }
});

test("the strongest same-kind module is chosen when it fits", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const id = (name) => typeIDByName(context, name);
  // A bare Hurricane has room for anything in one mid: the top of the family.
  const record = {
    shipTypeID: id("Hurricane"),
    shipName: "Hurricane",
    name: "FitALL | Hurricane",
    description: "FitALL: zkill=https://zkillboard.com/kill/1/",
    fitData: [[id("10MN Abyssal Afterburner"), 19, 1], [id("Damage Control II"), 11, 1]],
  };
  const fit = context.buildFit(record);
  assert.equal(fit.swaps.length, 1);
  const top = context.catalog.rankedFamilyFor(id("10MN Abyssal Afterburner"), record.shipTypeID)[0];
  assert.equal(fit.swaps[0].toTypeID, top.typeID);
  assert.match(fit.swaps[0].toName, /^.*10MN .*Afterburner/);
  assert.deepEqual(fit.fitData[1], [id("Damage Control II"), 11, 1], "untouched module stays");
  assert.match(fit.description, / Abyssal replaced: 1$/);
});

// LU Fits review (28 Oct 2026): Abyssal types carry no CPU/PG in the SDE, so a
// fit with replacements that ends over its limits is over because of the
// replacements -- "over limit after swap", never "as flown". It must hold the
// lowest-fitting same-kind modules: no single other candidate in any replaced
// slot lowers the overflow, and every slot at its cheapest still overflows.
test("Talos and Victor: over limit after swap, with the lowest-fitting replacements", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const rules = require(path.join(toolDir, "communityFitRules"));
  const output = readOutput();
  for (const hull of ["Talos", "Victor"]) {
    const committed = output.fits.find((fit) => fit.shipName === hull);
    const original = context.restoreOriginal(committed);
    // The replacement stage alone (before the owner's over-limit rule, which
    // may then swap pilot modules, see the next tests).
    const fit = context.buildFit(original, { fitOverLimit: false });
    assert.equal(fit.status, "overLimitAfterSwap", hull);
    assert.ok(fit.swaps.length > 0, hull);
    const swapped = new Set(fit.swaps.filter((swap) => swap.reason !== "mutatedDrone").map((swap) => swap.flag));
    original.fitData.forEach((tuple, index) => {
      if (swapped.has(tuple[1]) || (tuple[1] === 87 && context.catalog.isAbyssal(tuple[0]))) return;
      assert.deepEqual(fit.fitData[index], tuple, `${hull}: pilot module kept`);
    });
    const modules = modulesOf(fit.fitData);
    const score = (list) => rules.overflowScore(context.checker.check(fit.shipTypeID, list));
    const current = score(modules);
    assert.ok(current > 0, hull);
    const over = ["cpu", "power", "calibration"].filter((resource) => fit.after.overflow[resource] > 0);
    const floor = modules.map((module) => {
      const target = fit.targets.find((entry) => entry.flag === module.flag);
      if (!target) return module;
      for (const candidate of target.candidates) {
        const trial = modules.map((entry) => (entry.flag === module.flag ? { typeID: candidate.typeID, flag: entry.flag } : entry));
        assert.ok(score(trial) >= current - 1e-9, `${hull} flag ${module.flag}: ${candidate.name} would lower the overflow`);
      }
      const cheapest = [...target.candidates].sort((a, b) => (
        over.reduce((sum, resource) => sum + (resource === "power" ? a.power - b.power : resource === "cpu" ? a.cpu - b.cpu : a.calibration - b.calibration), 0)
      ))[0];
      return { typeID: cheapest.typeID, flag: module.flag };
    });
    assert.equal(context.checker.check(fit.shipTypeID, floor).resourceOk, false, `${hull}: the cheapest replacements still overflow`);
  }
});

// Owner (28 Oct 2026, binding, replaces the compact/meta answer): every
// over-limit fit (as flown or after the Abyssal swaps) must fit an All-V
// pilot. First the FEWEST swaps to a same-kind version that needs less and is
// AT LEAST AS STRONG (faction/officer allowed); then, if still over, exactly
// ONE module changed for something that consumes less (owner: "Just change
// that one module"), never a weapon when another module can do it.
function overLimitSwapsHold(context, rules, shipped) {
  const singles = shipped.swaps.filter((swap) => swap.reason === "overLimitSingle");
  assert.ok(singles.length <= 1, `${shipped.shipName}: one single-module change at most`);
  assert.equal(shipped.swaps.filter((swap) => swap.reason === "overLimitLighter").length, 0, `${shipped.shipName}: no multi-module fallback`);
  for (const swap of shipped.swaps) {
    if (swap.reason !== "overLimit" && swap.reason !== "overLimitSingle") continue;
    const from = context.catalog.type(swap.fromTypeID);
    const to = context.catalog.type(swap.toTypeID);
    if (swap.reason === "overLimit") {
      assert.equal(to.groupID, from.groupID, `${shipped.shipName}: ${swap.fromName} -> ${swap.toName} keeps its group`);
    } else {
      const lfs = context.engine.liveFittingState;
      assert.equal(lfs.getRequiredSlotFamily(to.typeID), lfs.getRequiredSlotFamily(from.typeID), `${shipped.shipName}: same rack`);
      const weapon = (typeID) => lfs.typeHasEffectName(typeID, "turretFitted") || lfs.typeHasEffectName(typeID, "launcherFitted");
      assert.equal(weapon(from.typeID), false, `${shipped.shipName}: ${swap.fromName} is a weapon`);
    }
    const fromCost = context.checker.moduleCost(from.typeID);
    const toCost = context.checker.moduleCost(to.typeID);
    assert.ok(
      toCost.cpu < fromCost.cpu || toCost.power < fromCost.power || toCost.calibration < fromCost.calibration,
      `${shipped.shipName}: ${swap.toName} needs less than ${swap.fromName}`,
    );
    if (swap.reason === "overLimit") {
      assert.ok(
        rules.compareStrength(context.catalog.strengthFor(to.typeID), context.catalog.strengthFor(from.typeID)) >= 0,
        `${shipped.shipName}: ${swap.toName} is at least as strong as ${swap.fromName}`,
      );
    }
  }
}

test("over-limit fit (Condor as flown): fewest at-least-as-strong same-kind swaps, then it fits", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const rules = require(path.join(toolDir, "communityFitRules"));
  const output = readOutput();
  const committed = output.fits.find((fit) => fit.shipName === "Condor");
  const original = context.restoreOriginal(committed);
  assert.equal(context.buildFit(original, { fitOverLimit: false }).status, "overLimitAsFlown");
  const fit = context.buildFit(original);
  assert.equal(fit.status, "fitsAfterOverLimitSwaps");
  assert.deepEqual(fit.fitData, committed.fitData, "shipped file holds the fixed fit");
  assert.ok(fit.swaps.length >= 1 && fit.swaps.length < modulesOf(original.fitData).length);
  overLimitSwapsHold(context, rules, fit);
  assert.equal(context.checker.check(fit.shipTypeID, modulesOf(fit.fitData)).ok, true);
});

// Owner (28 Oct 2026, option b): modules the game always refuses (two titans'
// Cynosural Field Generator, the Probe's second Warp Core Stabilizer) are
// swapped for a legal module of the same rack, so every shipped fit loads.
const RULE_BREAK_FIXES = Object.freeze(["Leviathan", "Vanquisher", "Probe"]);

test("every shipped fit fits an All-V pilot; over-limit swaps keep group, need less, never lose strength first", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const rules = require(path.join(toolDir, "communityFitRules"));
  const output = readOutput();
  let overLimitFits = 0;
  for (const shipped of output.fits) {
    const modules = modulesOf(shipped.fitData);
    if (!modules.length) continue;
    const result = context.checker.check(shipped.shipTypeID, modules);
    assert.equal(result.resourceOk, true, `${shipped.shipName}: ${JSON.stringify(result.overflow)}`);
    const codes = [...new Set(result.problems.map((problem) => problem.code))];
    assert.deepEqual(codes, [], `${shipped.shipName}: fully legal`);
    const lfs = context.engine.liveFittingState;
    for (const swap of shipped.swaps.filter((entry) => entry.reason === "refusedByGame")) {
      assert.ok(RULE_BREAK_FIXES.includes(shipped.shipName), `${shipped.shipName}: unexpected rule-break swap`);
      assert.equal(lfs.getRequiredSlotFamily(swap.toTypeID), lfs.getRequiredSlotFamily(swap.fromTypeID), `${shipped.shipName}: same rack`);
    }
    overLimitSwapsHold(context, rules, shipped);
    if (shipped.swaps.some((swap) => swap.reason === "overLimit" || swap.reason === "overLimitSingle")) overLimitFits += 1;
    // The rule never makes a fit worse than without it.
    const original = context.restoreOriginal(shipped);
    const without = context.buildFit(original, { fitOverLimit: false });
    assert.ok(rules.overflowScore(result) <= rules.overflowScore(without.after) + 1e-12, `${shipped.shipName}: overflow raised`);
  }
  assert.ok(overLimitFits >= 40, `over-limit fits fixed: ${overLimitFits}`);
  for (const hull of RULE_BREAK_FIXES) {
    const fit = output.fits.find((entry) => entry.shipName === hull);
    assert.equal(fit.swaps.filter((swap) => swap.reason === "refusedByGame").length, 1, hull);
  }
});

test("rigs of the wrong size for the hull become the same rig in the hull's size", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const output = readOutput();
  for (const hull of ["Erebus", "Leviathan"]) {
    const fit = output.fits.find((entry) => entry.shipName === hull);
    const rigSwaps = fit.swaps.filter((swap) => swap.reason === "rigSize");
    assert.equal(rigSwaps.length, 3, hull);
    for (const swap of rigSwaps) {
      assert.equal(swap.toName, swap.fromName.replace(/^Large /, "Capital "), hull);
    }
  }
});

// Owner (28 Oct 2026): each mutated drone becomes the strongest normal drone
// of the same size, same count; --keep-mutated-drones is the comparison run.
test("mutated drones become the strongest same-size normal drone, same count", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const id = (name) => typeIDByName(context, name);
  const record = {
    shipTypeID: id("Tristan"),
    shipName: "Tristan",
    name: "FitALL | Tristan",
    description: "FitALL: zkill=https://zkillboard.com/kill/2/",
    fitData: [[id("Damage Control II"), 11, 1], [id("Light Mutated Drone"), 87, 2], [id("Hobgoblin II"), 87, 3]],
  };
  const kept = context.buildFit(record, { swapMutatedDrones: false });
  assert.deepEqual(kept.fitData, record.fitData);
  assert.equal(kept.swaps.length, 0);
  assert.equal(kept.mutatedDrones.length, 1);

  const swapped = context.buildFit(record);
  assert.equal(swapped.swaps.length, 1);
  const [swap] = swapped.swaps;
  assert.equal(swap.reason, "mutatedDrone");
  assert.equal(swap.fromTypeID, id("Light Mutated Drone"));
  const top = context.catalog.rankedFamilyFor(id("Light Mutated Drone"), record.shipTypeID)[0];
  assert.equal(swap.toTypeID, top.typeID);
  assert.equal(context.engine.resolveItemByTypeID(swap.toTypeID).volume, 5, "a light drone stays a light drone");
  assert.deepEqual(swapped.fitData[1], [top.typeID, 87, 2], "count kept");
  assert.deepEqual(swapped.fitData[2], record.fitData[2], "ordinary drones untouched");
});

test("committed file: 411 fits, no Abyssal or unpublished module in any slot, rebuilt identically", { skip }, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const output = readOutput();
  assert.equal(output.schema, "x-eve.community-fits.fitall.v1");
  assert.equal(output.fits.length, 411);
  assert.equal(output.source.tool, "FitALL");
  let abyssalSwaps = 0;
  let unpublishedSwaps = 0;
  let mutatedDrones = 0;
  for (const fit of output.fits) {
    assert.ok(fit.name.length <= 50 && fit.description.length <= 500, fit.shipName);
    for (const [typeID, flag] of fit.fitData) {
      if (flag === 87) {
        assert.equal(context.catalog.isAbyssal(typeID), false, `${fit.shipName} drone bay`);
        continue;
      }
      if (!modulesOf([[typeID, flag, 1]]).length) continue;
      assert.equal(context.catalog.isAbyssal(typeID), false, `${fit.shipName} flag ${flag}`);
      assert.equal(context.catalog.isPublished(typeID), true, `${fit.shipName} flag ${flag}`);
    }
    for (const swap of fit.swaps) {
      if (swap.reason === "abyssal") abyssalSwaps += 1;
      if (swap.reason === "unpublished") unpublishedSwaps += 1;
      if (swap.reason === "mutatedDrone") {
        mutatedDrones += fit.fitData.find(([typeID, flag]) => typeID === swap.toTypeID && flag === swap.flag)[2];
      }
    }
    if (fit.swaps.length) {
      // Rebuild from the original the swaps record; the tool must agree.
      const original = context.restoreOriginal(fit);
      const rebuilt = context.buildFit(original);
      assert.deepEqual(rebuilt.fitData, fit.fitData, fit.shipName);
      assert.deepEqual(rebuilt.swaps, fit.swaps, fit.shipName);
    }
  }
  assert.equal(abyssalSwaps, 306);
  assert.equal(unpublishedSwaps, 9);
  assert.equal(mutatedDrones, 29, "every mutated drone in a drone bay replaced");
  const sorted = [...output.fits].map((fit) => fit.shipTypeID);
  assert.deepEqual(sorted, [...sorted].sort((a, b) => a - b));
});

test("rebuilding from the FitALL corpus reproduces the committed file", {
  skip: skip || (process.env.FITALL_LIBRARY_PATH ? false : "FITALL_LIBRARY_PATH not set (corpus lives outside the repository)"),
}, async (t) => {
  const context = await contextOrSkip(t);
  if (!context) return;
  const build = require(path.join(toolDir, "buildCommunityFits"));
  const library = JSON.parse(fs.readFileSync(process.env.FITALL_LIBRARY_PATH, "utf8"));
  const committed = fs.readFileSync(OUTPUT_PATH, "utf8");
  const generatedAt = JSON.parse(committed).generatedAt;
  const { text } = build.buildCommunityFitsText(library, context, { generatedAt });
  assert.equal(text, committed);
});
