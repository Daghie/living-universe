#!/usr/bin/env node
"use strict";

// Build the FitALL community fits the PLAYER sees under Hulls & Fits > Filter:
// Community Fittings.
//
//   node tools/community-fits/buildCommunityFits.js <fitall-library.json>
//   node tools/community-fits/buildCommunityFits.js <fitall-library.json> --report [--evidence <dir>]
//   ... [--sde <dir with types.jsonl>] [--keep-mutated-drones] [--keep-over-limit]
//       [--fit-over-limit-as-flown-only]
//
// Owner (28 Oct 2026, permanent): these are NEVER AI or LU pilot fits. Nothing
// in the NPC engine, alliance AI or the doctrine tools reads this file or this
// tool; worker B's communityFitCatalog serves the output to the client.
//
// The input is FitALL's `fitall-library.json` (records with status "ok", in
// EveJS saved-fitting shape). It is DATA: read with JSON.parse and nothing in
// its folder is ever run. The output is
// server/src/_secondary/fitting/communityFits/fitall-community-fits-v1.json.
// `--report` writes nothing to the repository; with `--evidence` it writes the
// swap CSV and summary JSON there.
//
// What changes, and only that (see communityFitRules.js):
//   * Abyssal modules in a slot -> the strongest module of the same kind (the
//     SDE mutaplasmid's own list of source modules, so a 10MN afterburner stays
//     a 10MN afterburner) that keeps the whole fit inside CPU, powergrid and
//     calibration for an All-V pilot (fitChecker.js).
//   * The nine unpublished slot modules -> likewise, from their own family.
//   * Mutated drones in the drone bay -> the strongest normal drone of the
//     same size, same count (owner, 28 Oct 2026). --keep-mutated-drones turns
//     this off for a comparison run.
// Every other module, drone and cargo item stays as the pilot flew it.

const fs = require("fs");
const path = require("path");
const readline = require("readline");

const rules = require("./communityFitRules");
const { buildAllVSkillMap, createFitChecker } = require("./fitChecker");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const OUTPUT_PATH = path.join(
  REPO_ROOT, "server", "src", "_secondary", "fitting", "communityFits",
  "fitall-community-fits-v1.json",
);

// Unpublished types whose kind no mutaplasmid names. Authored by item name:
// both civilian guns sit in CCP's Energy Weapon group, so the group alone
// would turn the railgun into a laser.
const UNPUBLISHED_FAMILY_PARENT = Object.freeze({
  "Civilian Gatling Railgun": "75mm Gatling Rail I",
  "Civilian Gatling Pulse Laser": "Gatling Pulse Laser I",
});

const DRONE_BAY_FLAG = 87;

// --- reference data -------------------------------------------------------

function resolveSdeDir(liveDataDir, explicit) {
  const candidates = [];
  if (explicit) candidates.push(path.resolve(explicit));
  if (process.env.FITALL_SDE_DIR) candidates.push(path.resolve(process.env.FITALL_SDE_DIR));
  // `_local/sde` beside the reference data; a worktree's data directory is a
  // link into the clone that has both.
  for (const dataDir of [liveDataDir, safeRealpath(liveDataDir)]) {
    if (!dataDir) continue;
    const sdeRoot = path.join(dataDir, "..", "..", "sde");
    if (fs.existsSync(sdeRoot)) {
      for (const entry of fs.readdirSync(sdeRoot).sort()) {
        candidates.push(path.join(sdeRoot, entry));
      }
    }
  }
  return candidates.find((dir) => fs.existsSync(path.join(dir, "types.jsonl"))) || null;
}

function safeRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

// metaGroupID and variationParentTypeID per type. The engine's dogma copy of
// metaGroupID reads 0 for everything, so the SDE's types.jsonl is the source.
async function loadSdeTypeMeta(sdeDir) {
  const meta = new Map();
  const input = fs.createReadStream(path.join(sdeDir, "types.jsonl"), { encoding: "utf8" });
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line) continue;
    const row = JSON.parse(line);
    meta.set(Number(row._key), {
      metaGroupID: Number(row.metaGroupID) || 0,
      variationParentTypeID: Number(row.variationParentTypeID) || 0,
    });
  }
  return meta;
}

async function loadMarketGroupParents(sdeDir) {
  const parents = new Map();
  const input = fs.createReadStream(path.join(sdeDir, "marketGroups.jsonl"), { encoding: "utf8" });
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line) continue;
    const row = JSON.parse(line);
    parents.set(Number(row._key), Number(row.parentGroupID) || 0);
  }
  return parents;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

// Same-kind families from the SDE mutaplasmids: for every Abyssal type, the
// modules a mutaplasmid turns into it.
function loadMutatorFamilies(liveDataDir) {
  const data = readJson(path.join(liveDataDir, "dynamicItemAttributes", "data.json"));
  const byResult = new Map();
  const bySource = new Map();
  for (const mutator of data.mutators || []) {
    for (const mapping of mutator.inputOutputMapping || []) {
      const result = Number(mapping.resultingType);
      const family = byResult.get(result) || new Set();
      for (const typeID of mapping.applicableTypes || []) {
        family.add(Number(typeID));
        const sources = bySource.get(Number(typeID)) || new Set();
        sources.add(result);
        bySource.set(Number(typeID), sources);
      }
      byResult.set(result, family);
    }
  }
  return { byResult, bySource };
}

function createCatalog({ itemTypes, sdeMeta, mutatorFamilies, engine, checker, marketParents = new Map() }) {
  const types = new Map();
  const byName = new Map();
  for (const row of itemTypes) {
    const meta = sdeMeta.get(row.typeID) || { metaGroupID: 0, variationParentTypeID: 0 };
    const type = {
      typeID: row.typeID,
      name: row.name,
      groupID: row.groupID,
      categoryID: row.categoryID,
      published: row.published === true,
      metaGroupID: meta.metaGroupID,
      variationParentTypeID: meta.variationParentTypeID,
      marketGroupID: Number(row.marketGroupID) || 0,
    };
    types.set(type.typeID, type);
    if (!byName.has(type.name)) byName.set(type.name, type);
  }
  const variationChildren = new Map();
  for (const type of types.values()) {
    if (type.variationParentTypeID > 0) {
      const list = variationChildren.get(type.variationParentTypeID) || [];
      list.push(type.typeID);
      variationChildren.set(type.variationParentTypeID, list);
    }
  }

  const type = (typeID) => types.get(Number(typeID)) || null;
  const isAbyssal = (typeID) => rules.isAbyssalType(type(typeID));
  const isPublished = (typeID) => Boolean(type(typeID) && type(typeID).published);
  const findTypeByName = (name) => byName.get(name) || null;

  function familyIDsFor(typeID) {
    const target = type(typeID);
    if (!target) throw new Error(`UNKNOWN_TYPE: ${typeID}`);
    if (mutatorFamilies.byResult.has(target.typeID)) {
      return [...mutatorFamilies.byResult.get(target.typeID)];
    }
    if (mutatorFamilies.bySource.has(target.typeID)) {
      const ids = new Set();
      for (const result of mutatorFamilies.bySource.get(target.typeID)) {
        for (const id of mutatorFamilies.byResult.get(result)) ids.add(id);
      }
      return [...ids];
    }
    const parentName = UNPUBLISHED_FAMILY_PARENT[target.name];
    if (parentName) {
      const parent = findTypeByName(parentName);
      if (!parent) throw new Error(`UNKNOWN_FAMILY_PARENT: ${parentName}`);
      return [parent.typeID, ...(variationChildren.get(parent.typeID) || [])];
    }
    throw new Error(`NO_SAME_KIND_FAMILY: ${target.name} (${target.typeID})`);
  }

  // Published, non-Abyssal members of the same kind, sorted by typeID.
  function familyFor(typeID) {
    const target = type(typeID);
    return familyIDsFor(typeID)
      .map(type)
      .filter((member) => member && member.published && !rules.isAbyssalType(member))
      .filter((member) => member.categoryID === target.categoryID)
      .sort((a, b) => a.typeID - b.typeID);
  }

  function candidateFor(member) {
    const read = (name) => {
      const value = engine.liveFittingState.getTypeAttributeValue(member.typeID, name);
      return value === null || value === undefined ? null : Number(value);
    };
    const cost = checker.moduleCost(member.typeID);
    const grade = rules.gradeOf(member);
    return {
      typeID: member.typeID,
      name: member.name,
      strength: rules.strengthOf(member.groupID, read),
      grade: grade.grade,
      gradeRank: grade.rank,
      cpu: cost.cpu,
      power: cost.power,
      calibration: cost.calibration,
    };
  }

  // Ranked strongest first; when a hull is given, only modules that hull can
  // carry in that slot (rack, canFitShip*, capital size, rig size).
  function rankedFamilyFor(typeID, shipTypeID = 0, flag = 0, otherModules = []) {
    let members = familyFor(typeID);
    if (shipTypeID && flag) {
      members = members.filter((member) => checker.moduleFitsHull(shipTypeID, member.typeID, flag, otherModules).length === 0);
    } else if (shipTypeID) {
      members = members.filter((member) => engine.liveFittingState
        .validateShipTypeOrGroupRestriction(member.typeID, { typeID: shipTypeID, groupID: type(shipTypeID).groupID }).success);
    }
    return rules.rankCandidates(members.map(candidateFor));
  }

  // Same-kind family of any published module, for the over-limit option:
  // the mutaplasmid list when it has one, else its SDE variation family.
  function sameKindFamily(typeID) {
    const target = type(typeID);
    if (!target) return [];
    let ids;
    try {
      ids = familyIDsFor(typeID);
    } catch {
      const parent = target.variationParentTypeID > 0 ? target.variationParentTypeID : target.typeID;
      ids = [parent, ...(variationChildren.get(parent) || [])];
    }
    return ids.map(type)
      .filter((member) => member && member.published && !rules.isAbyssalType(member))
      .filter((member) => member.categoryID === target.categoryID && member.groupID === target.groupID);
  }

  // Strength of any module: the group's main stat where the rules know the
  // group, else the SDE meta level.
  function strengthFor(typeID) {
    const member = type(typeID);
    const read = (name) => {
      const value = engine.liveFittingState.getTypeAttributeValue(typeID, name);
      return value === null || value === undefined ? null : Number(value);
    };
    try {
      return rules.strengthOf(member.groupID, read);
    } catch {
      return [Number(read("metaLevelOld")) || 0];
    }
  }

  // Published, non-Abyssal members of one SDE group.
  const byGroup = new Map();
  for (const member of types.values()) {
    if (!member.published || rules.isAbyssalType(member)) continue;
    const list = byGroup.get(member.groupID) || [];
    list.push(member);
    byGroup.set(member.groupID, list);
  }
  const groupMembers = (groupID) => byGroup.get(groupID) || [];

  // Published modules per slot rack, and how close two modules' roles are
  // (shared SDE market-group ancestors), for the owner's one-module change.
  const byRack = new Map();
  const rackMembers = (rack) => {
    if (!rack) return [];
    if (!byRack.has(rack)) {
      byRack.set(rack, [...types.values()].filter((member) => (
        member.published && member.categoryID === 7 && !rules.isAbyssalType(member) &&
        engine.liveFittingState.getRequiredSlotFamily(member.typeID) === rack
      )));
    }
    return byRack.get(rack);
  };
  const marketPath = (typeID) => {
    const path = [];
    let id = Number(type(typeID) && type(typeID).marketGroupID) || 0;
    for (let guard = 0; id > 0 && guard < 20; guard += 1) {
      path.push(id);
      id = marketParents.get(id) || 0;
    }
    return path;
  };
  const roleCloseness = (a, b) => {
    const pathB = new Set(marketPath(b));
    return marketPath(a).filter((id) => pathB.has(id)).length;
  };

  return { type, isAbyssal, isPublished, findTypeByName, familyFor, rankedFamilyFor, sameKindFamily, strengthFor, groupMembers, rackMembers, roleCloseness };
}

// Loads reference data and the engine. Resolves { available: false, reason }
// when this tree has no reference data or no SDE types.jsonl.
async function createBuildContext(options = {}) {
  require(path.join(REPO_ROOT, "server", "tests", "helpers", "isolatedGameStore"));
  const referenceData = require(path.join(REPO_ROOT, "server", "tests", "helpers", "referenceData"));
  const reference = referenceData.linkReferenceData();
  if (!reference.available) {
    return { available: false, reason: reference.reason };
  }
  const liveDataDir = referenceData.LIVE_DATA_DIR;
  const sdeDir = resolveSdeDir(liveDataDir, options.sdeDir);
  if (!sdeDir) {
    return { available: false, reason: "no SDE types.jsonl (looked beside _local/gameStore/data and FITALL_SDE_DIR)" };
  }
  if (!fs.existsSync(path.join(liveDataDir, "dynamicItemAttributes", "data.json"))) {
    return { available: false, reason: `stale reference data -- dynamicItemAttributes absent from ${liveDataDir}` };
  }
  const engine = {
    liveFittingState: require(path.join(REPO_ROOT, "server", "src", "services", "fitting", "liveFittingState")),
    resolveItemByTypeID: require(path.join(REPO_ROOT, "server", "src", "services", "inventory", "itemTypeRegistry")).resolveItemByTypeID,
  };
  const itemTypesData = readJson(path.join(liveDataDir, "itemTypes", "data.json"));
  const itemTypes = itemTypesData.types;
  const skillMap = buildAllVSkillMap(
    itemTypes.filter((row) => row.categoryID === 16 && row.published === true).map((row) => row.typeID),
  );
  const checker = createFitChecker({ engine, skillMap });
  const sdeMeta = await loadSdeTypeMeta(sdeDir);
  const mutatorFamilies = loadMutatorFamilies(liveDataDir);
  const marketParents = await loadMarketGroupParents(sdeDir);
  const catalog = createCatalog({ itemTypes, sdeMeta, mutatorFamilies, engine, checker, marketParents });
  const context = {
    available: true,
    sdeDir,
    sdeBuild: itemTypesData.source && itemTypesData.source.buildNumber,
    skillCount: skillMap.size,
    engine,
    checker,
    catalog,
    swapMutatedDrones: options.swapMutatedDrones !== false,
    // Owner (28 Oct 2026): every over-limit fit is made to fit. On by default.
    fitOverLimit: options.fitOverLimit !== false,
    // Owner (28 Oct 2026, option b): swap game-refused modules. On by default.
    fixRuleBreaks: options.fixRuleBreaks !== false,
    // Owner (28 Oct 2026): all over-limit fits, as flown and after the
    // Abyssal swaps ("asFlown" limits it to the former, for comparison).
    fitOverLimitScope: options.fitOverLimitScope === "asFlown" ? "asFlown" : "all",
  };
  context.buildFit = (record, buildOptions = {}) => buildFit(context, record, buildOptions);
  context.restoreOriginal = (fit) => restoreOriginal(context, fit);
  return context;
}

// --- one fit ----------------------------------------------------------------

function slotModules(fitData) {
  return fitData
    .filter(([, flag]) => rules.isSlotFlag(flag))
    .map(([typeID, flag]) => ({ typeID, flag }));
}

function swapReasonFor(catalog, typeID) {
  if (catalog.isAbyssal(typeID)) return "abyssal";
  if (!catalog.isPublished(typeID)) return "unpublished";
  return "";
}

function buildFit(context, record, options = {}) {
  const { catalog, checker } = context;
  const fitData = (record.fitData || [])
    .filter(([, flag]) => rules.isShippedFlag(flag))
    .map(([typeID, flag, quantity]) => [Number(typeID), Number(flag), Number(quantity)]);
  const modules = slotModules(fitData);
  const targets = [];
  for (const module of modules) {
    const reason = swapReasonFor(catalog, module.typeID);
    if (!reason) continue;
    const candidates = catalog.rankedFamilyFor(module.typeID, record.shipTypeID, module.flag, modules);
    targets.push({ flag: module.flag, fromTypeID: module.typeID, reason, candidates });
  }
  const before = checker.check(record.shipTypeID, modules);

  let choice = new Map();
  let status = before.ok ? "fits" : (before.problems.length ? "invalid" : "overLimitAsFlown");
  let after = before;
  if (targets.length) {
    const targetFlags = new Set(targets.map((target) => target.flag));
    const evaluate = (typeByFlag) => {
      const trial = modules.map((module) => (
        typeByFlag.has(module.flag) ? { typeID: typeByFlag.get(module.flag), flag: module.flag } : module
      ));
      const result = checker.check(record.shipTypeID, trial);
      // Problems in the pilot's own slots are reported, not searched away.
      const targetProblems = result.problems.filter((problem) => targetFlags.has(problem.flag));
      return { ...result, ok: result.resourceOk && targetProblems.length === 0, targetProblems };
    };
    const chosen = rules.chooseReplacements({ targets, evaluate });
    choice = chosen.choice;
    after = chosen.evaluation;
    status = chosen.status;
    if (status === "fits" && after.problems.length) status = "invalid";
  }

  const typeByFlag = new Map([...choice].map(([flag, candidate]) => [flag, candidate.typeID]));
  let outFitData = rules.applySwaps(fitData, typeByFlag);
  const swaps = targets.map((target) => {
    const to = choice.get(target.flag);
    return {
      flag: target.flag,
      fromTypeID: target.fromTypeID,
      fromName: catalog.type(target.fromTypeID).name,
      toTypeID: to.typeID,
      toName: to.name,
      reason: target.reason,
    };
  });

  const droneSwaps = [];
  const mutatedDrones = fitData
    .filter(([typeID, flag]) => flag === DRONE_BAY_FLAG && catalog.isAbyssal(typeID))
    .map(([typeID, flag, quantity]) => ({ typeID, flag, quantity, name: catalog.type(typeID).name }));
  const swapDrones = options.swapMutatedDrones ?? context.swapMutatedDrones;
  if (swapDrones && mutatedDrones.length) {
    outFitData = outFitData.map(([typeID, flag, quantity]) => {
      if (flag !== DRONE_BAY_FLAG || !catalog.isAbyssal(typeID)) return [typeID, flag, quantity];
      const ranked = catalog.rankedFamilyFor(typeID, record.shipTypeID);
      if (!ranked.length) throw new Error(`NO_REPLACEMENT_CANDIDATE: drone ${typeID}`);
      const to = ranked[0];
      droneSwaps.push({
        flag, fromTypeID: typeID, fromName: catalog.type(typeID).name, toTypeID: to.typeID, toName: to.name, reason: "mutatedDrone",
      });
      return [to.typeID, flag, quantity];
    });
    checkDroneBay(context, record.shipTypeID, outFitData);
  }

  // A rig of the wrong size for the hull (Large rigs on old titan killmails)
  // becomes the same rig in the hull's size. Owner goal: every fit fits.
  {
    const rigFixes = fixRigSizes(context, record.shipTypeID, outFitData);
    if (rigFixes.length) {
      for (const fix of rigFixes) swaps.push(fix);
      swaps.sort((a, b) => a.flag - b.flag);
      outFitData = rules.applySwaps(outFitData, new Map(rigFixes.map((fix) => [fix.flag, fix.toTypeID])));
      after = checker.check(record.shipTypeID, slotModules(outFitData));
      status = after.ok ? "fitsAfterRigSizeSwaps" : (after.resourceOk ? "invalid" : status);
    }
  }

  // Owner (28 Oct 2026): every over-limit fit is made to fit (fitOverLimitModules).
  const fitOverLimit = options.fitOverLimit ?? context.fitOverLimit;
  let overLimitAttempted = false;
  const overLimitScope = options.fitOverLimitScope ?? context.fitOverLimitScope;
  // Any fit over CPU/PG/calibration, including one that also breaks a slot
  // rule as flown (that rule break stays and is reported).
  const inScope = after.resources && !after.resourceOk && (overLimitScope === "all" || targets.length === 0);
  if (fitOverLimit && inScope) {
    const result = fitOverLimitModules(context, record.shipTypeID, outFitData, swaps);
    outFitData = result.fitData;
    after = result.evaluation;
    overLimitAttempted = true;
    if (result.evaluation.resourceOk) status = result.evaluation.ok ? "fitsAfterOverLimitSwaps" : "invalid";
  }

  // Owner (28 Oct 2026, option b): a module the game always refuses on this
  // hull (ship restriction, too many of a group/type) is swapped for a legal
  // module with the closest role that keeps the fit inside CPU/PG, so the
  // whole fit loads.
  if (options.fixRuleBreaks ?? context.fixRuleBreaks) {
    const fixes = fixRuleBreaks(context, record.shipTypeID, outFitData);
    if (fixes.length) {
      for (const fix of fixes) swaps.push(fix);
      swaps.sort((a, b) => a.flag - b.flag);
      outFitData = rules.applySwaps(outFitData, new Map(fixes.map((fix) => [fix.flag, fix.toTypeID])));
      after = checker.check(record.shipTypeID, slotModules(outFitData));
      if (after.ok) status = "fitsAfterRuleBreakSwaps";
    }
  }

  const abyssalCount = swaps.filter((swap) => swap.reason === "abyssal").length;
  return {
    shipTypeID: Number(record.shipTypeID),
    shipName: record.shipName,
    name: rules.formatName(record.name, record.shipName),
    description: rules.formatDescription(record.description, abyssalCount),
    fitData: outFitData,
    swaps: [...swaps, ...droneSwaps],
    status,
    before,
    after,
    targets,
    mutatedDrones,
    // Still over after the rule ran: no lighter same-kind or same-group
    // module set makes it fit, so it is kept unswapped.
    overLimitReason: overLimitAttempted && !after.resourceOk
      ? "no lighter same-kind or same-group module set makes this fit fit"
      : null,
  };
}

function strengthChange(from, to) {
  const comparison = rules.compareStrength(to, from);
  const a = Number(from[0]) || 0;
  const b = Number(to[0]) || 0;
  const relative = a === 0 ? b - a : (b - a) / Math.abs(a);
  return { comparison, relative };
}

// Owner (28 Oct 2026, binding): every over-limit fit (as flown or after the
// Abyssal swaps) must fit an All-V pilot.
//   1. Swap the FEWEST modules for a same-kind version that needs less
//      CPU/PG/calibration and is AT LEAST AS STRONG (faction/officer allowed).
//   2. Still over: change a module for something lighter -- a weaker version
//      of the same kind, else another size of the same group -- least
//      strength loss first.
// Swaps are kept only if the fit then fits; otherwise it ships as it was.
function fitOverLimitModules(context, shipTypeID, fitData, swaps) {
  const { catalog, checker } = context;
  let current = fitData.map((tuple) => [...tuple]);
  const original = new Map(slotModules(fitData).map((module) => [module.flag, module.typeID]));
  const phaseOfFlag = new Map();
  const modulesOf = () => slotModules(current);
  const setType = (flag, typeID) => {
    current = current.map(([t, f, q]) => (rules.isSlotFlag(f) && f === flag ? [typeID, f, q] : [t, f, q]));
  };
  let evaluation = checker.check(shipTypeID, modulesOf());

  const sameGroup = (typeID) => {
    const type = catalog.type(typeID);
    return catalog.groupMembers(type.groupID).filter((member) => member.categoryID === type.categoryID);
  };
  const pools = [
    { reason: "overLimit", members: (typeID) => catalog.sameKindFamily(typeID), keepStrength: true },
    { reason: "overLimitLighter", members: (typeID) => catalog.sameKindFamily(typeID), keepStrength: false },
    { reason: "overLimitLighter", members: sameGroup, keepStrength: false },
  ];
  const runPool = (pool) => {
    for (let step = 0; step < 40 && !evaluation.resourceOk; step += 1) {
      const score = rules.overflowScore(evaluation);
      const moves = [];
      for (const module of modulesOf()) {
        const from = catalog.strengthFor(original.get(module.flag));
        const currentCost = checker.moduleCost(module.typeID);
        for (const member of pool.members(module.typeID)) {
          if (member.typeID === module.typeID) continue;
          const cost = checker.moduleCost(member.typeID);
          const cheaper = ["cpu", "power", "calibration"].some((resource) => evaluation.overflow[resource] > 0 && cost[resource] < currentCost[resource]);
          if (!cheaper) continue;
          const change = strengthChange(from, catalog.strengthFor(member.typeID));
          if (pool.keepStrength && change.comparison < 0) continue;
          if (checker.moduleFitsHull(shipTypeID, member.typeID, module.flag, modulesOf()).length) continue;
          const trialModules = modulesOf().map((entry) => (entry.flag === module.flag ? { typeID: member.typeID, flag: entry.flag } : entry));
          const trial = checker.check(shipTypeID, trialModules);
          const gain = score - rules.overflowScore(trial);
          if (gain <= 1e-12) continue;
          moves.push({ flag: module.flag, typeID: member.typeID, gain, change: change.relative, fits: trial.resourceOk, trial });
        }
      }
      if (!moves.length) break;
      const fitting = moves.filter((move) => move.fits);
      const pick = fitting.length
        // One swap is enough: the strongest result (least loss).
        ? fitting.sort((a, b) => (b.change - a.change) || (a.flag - b.flag) || (a.typeID - b.typeID))[0]
        // No single swap is enough: take the one that frees the most, so the
        // fit needs as few swapped modules as possible (owner: the FEWEST).
        : moves.sort((a, b) => (b.gain - a.gain) || (b.change - a.change) || (a.flag - b.flag) || (a.typeID - b.typeID))[0];
      setType(pick.flag, pick.typeID);
      phaseOfFlag.set(pick.flag, pool.reason);
      evaluation = pick.trial;
    }
  };

  // Stage 2 (owner: "Just change that one module for something else that
  // consumes less"): ONE module per fit, the change that fixes it with the
  // least loss -- a lighter version of the same kind, else of the same group,
  // else another module for the same rack with the closest role (market
  // group). The hull's weapons only when nothing else can fix it.
  const singleChange = () => {
    const rackOf = (typeID) => context.engine.liveFittingState.getRequiredSlotFamily(typeID);
    const isWeapon = (typeID) => context.engine.liveFittingState.typeHasEffectName(typeID, "turretFitted") ||
      context.engine.liveFittingState.typeHasEffectName(typeID, "launcherFitted");
    const over = ["cpu", "power", "calibration"].filter((resource) => evaluation.overflow[resource] > 0);
    const options = [];
    const tryMember = (module, member, tier, rank) => {
      if (member.typeID === module.typeID) return;
      const cost = checker.moduleCost(member.typeID);
      const currentCost = checker.moduleCost(module.typeID);
      if (!over.some((resource) => cost[resource] < currentCost[resource])) return;
      if (checker.moduleFitsHull(shipTypeID, member.typeID, module.flag, modulesOf()).length) return;
      const trialModules = modulesOf().map((entry) => (entry.flag === module.flag ? { typeID: member.typeID, flag: entry.flag } : entry));
      const trial = checker.check(shipTypeID, trialModules);
      if (!trial.resourceOk || trial.problems.length > evaluation.problems.length) return;
      options.push({ flag: module.flag, typeID: member.typeID, weapon: isWeapon(module.typeID), tier, rank, trial });
    };
    for (let tier = 0; tier < 3 && !options.some((option) => !option.weapon); tier += 1) {
      for (const module of modulesOf()) {
        const from = catalog.strengthFor(original.get(module.flag));
        if (tier === 0 || tier === 1) {
          const members = tier === 0 ? catalog.sameKindFamily(module.typeID) : sameGroup(module.typeID);
          for (const member of members) {
            // Least loss = strongest result.
            tryMember(module, member, tier, -strengthChange(from, catalog.strengthFor(member.typeID)).relative);
          }
        } else {
          const group = catalog.type(module.typeID).groupID;
          for (const member of catalog.rackMembers(rackOf(module.typeID))) {
            if (member.groupID === group) continue;
            // Closest role: most shared market-group ancestors.
            tryMember(module, member, tier, -catalog.roleCloseness(module.typeID, member.typeID));
          }
        }
      }
    }
    if (!options.length) return false;
    options.sort((a, b) => (a.weapon - b.weapon) || (a.tier - b.tier) || (a.rank - b.rank) || (a.flag - b.flag) || (a.typeID - b.typeID));
    const pick = options[0];
    setType(pick.flag, pick.typeID);
    phaseOfFlag.set(pick.flag, "overLimitSingle");
    evaluation = pick.trial;
    return true;
  };

  runPool(pools[0]);
  if (!evaluation.resourceOk) singleChange();
  // Last resort, reported: several lighter modules.
  if (!evaluation.resourceOk) runPool(pools[1]);
  if (!evaluation.resourceOk) runPool(pools[2]);
  if (!evaluation.resourceOk) {
    return { fitData, evaluation: checker.check(shipTypeID, slotModules(fitData)) };
  }
  // Record each changed pilot module; a replaced Abyssal slot keeps its swap
  // and records the module it now holds.
  for (const module of modulesOf()) {
    if (module.typeID === original.get(module.flag)) continue;
    const existing = swaps.find((swap) => swap.flag === module.flag && swap.reason !== "mutatedDrone");
    if (existing) {
      existing.toTypeID = module.typeID;
      existing.toName = catalog.type(module.typeID).name;
    } else {
      swaps.push({
        flag: module.flag,
        fromTypeID: original.get(module.flag),
        fromName: catalog.type(original.get(module.flag)).name,
        toTypeID: module.typeID,
        toName: catalog.type(module.typeID).name,
        reason: phaseOfFlag.get(module.flag) || "overLimit",
      });
    }
  }
  swaps.sort((a, b) => a.flag - b.flag);
  return { fitData: current, evaluation };
}

const RIG_SIZE_NAMES = Object.freeze({ 1: "Small", 2: "Medium", 3: "Large", 4: "Capital" });

const REFUSED_CODES = new Set(["SHIP_RESTRICTION", "MAX_GROUP_FITTED", "MAX_TYPE_FITTED", "CAPITAL_MODULE_ON_SUBCAPITAL", "INVALID_SUBSYSTEM"]);

function fixRuleBreaks(context, shipTypeID, fitData) {
  const { catalog, checker } = context;
  const lfs = context.engine.liveFittingState;
  const fixes = [];
  let current = fitData.map((tuple) => [...tuple]);
  for (let guard = 0; guard < 8; guard += 1) {
    const modules = slotModules(current);
    const evaluation = checker.check(shipTypeID, modules);
    const problem = evaluation.problems.find((entry) => REFUSED_CODES.has(entry.code) && entry.flag);
    if (!problem) break;
    const module = modules.find((entry) => entry.flag === problem.flag);
    const from = catalog.type(module.typeID);
    const rack = lfs.getRequiredSlotFamily(module.typeID);
    const options = [];
    for (const member of catalog.rackMembers(rack)) {
      if (member.typeID === module.typeID) continue;
      const trialModules = modules.map((entry) => (entry.flag === module.flag ? { typeID: member.typeID, flag: entry.flag } : entry));
      const trial = checker.check(shipTypeID, trialModules);
      if (!trial.resourceOk) continue;
      if (trial.problems.some((entry) => entry.flag === module.flag)) continue;
      if (trial.problems.length >= evaluation.problems.length) continue;
      options.push({
        member,
        sameGroup: member.groupID === from.groupID ? 0 : 1,
        closeness: catalog.roleCloseness(module.typeID, member.typeID),
        meta: Number(lfs.getTypeAttributeValue(member.typeID, "metaLevelOld")) || 0,
      });
    }
    if (!options.length) break;
    options.sort((a, b) => (a.sameGroup - b.sameGroup) || (b.closeness - a.closeness) || (b.meta - a.meta) || (a.member.typeID - b.member.typeID));
    const to = options[0].member;
    fixes.push({ flag: module.flag, fromTypeID: from.typeID, fromName: from.name, toTypeID: to.typeID, toName: to.name, reason: "refusedByGame" });
    current = rules.applySwaps(current, new Map([[module.flag, to.typeID]]));
  }
  return fixes;
}

function fixRigSizes(context, shipTypeID, fitData) {
  const { catalog, checker } = context;
  const lfs = context.engine.liveFittingState;
  const shipRigSize = Number(lfs.getShipBaseAttributeValue(shipTypeID, "rigSize")) || 0;
  const wanted = RIG_SIZE_NAMES[shipRigSize];
  if (!wanted) return [];
  const fixes = [];
  for (const module of slotModules(fitData)) {
    if (module.flag < 92 || module.flag > 99) continue;
    const rigSize = Number(lfs.getTypeAttributeValue(module.typeID, "rigSize")) || 0;
    if (!rigSize || rigSize === shipRigSize) continue;
    const from = catalog.type(module.typeID);
    const name = from.name.replace(/^(Small|Medium|Large|Capital) /, `${wanted} `);
    const to = catalog.findTypeByName(name);
    if (!to || !to.published || to.groupID !== from.groupID) continue;
    if (checker.moduleFitsHull(shipTypeID, to.typeID, module.flag, slotModules(fitData)).length) continue;
    fixes.push({ flag: module.flag, fromTypeID: from.typeID, fromName: from.name, toTypeID: to.typeID, toName: to.name, reason: "rigSize" });
  }
  return fixes;
}

// Drone bay volume and bandwidth after a drone swap: same-size drones share
// volume and bandwidth, so this only refuses a family that broke that rule.
function checkDroneBay(context, shipTypeID, fitData) {
  const lfs = context.engine.liveFittingState;
  const capacity = Number(lfs.getShipBaseAttributeValue(shipTypeID, "droneCapacity")) || 0;
  let volume = 0;
  for (const [typeID, flag, quantity] of fitData) {
    if (flag !== DRONE_BAY_FLAG) continue;
    const type = context.engine.resolveItemByTypeID(typeID);
    volume += (Number(type && type.volume) || 0) * quantity;
  }
  if (volume > capacity + 1e-6) {
    throw new Error(`DRONE_BAY_OVERFLOW: ship ${shipTypeID} ${volume} > ${capacity}`);
  }
}

// The original a committed fit was built from: each swap names its module.
function restoreOriginal(context, fit) {
  const fromByFlag = new Map(fit.swaps.filter((swap) => swap.reason !== "mutatedDrone").map((swap) => [swap.flag, swap.fromTypeID]));
  const droneFrom = new Map(fit.swaps.filter((swap) => swap.reason === "mutatedDrone").map((swap) => [swap.toTypeID, swap.fromTypeID]));
  const fitData = fit.fitData.map(([typeID, flag, quantity]) => {
    if (rules.isSlotFlag(flag) && fromByFlag.has(flag)) return [fromByFlag.get(flag), flag, quantity];
    if (flag === DRONE_BAY_FLAG && droneFrom.has(typeID)) return [droneFrom.get(typeID), flag, quantity];
    return [typeID, flag, quantity];
  });
  return {
    shipTypeID: fit.shipTypeID,
    shipName: fit.shipName,
    name: fit.name,
    description: fit.description.replace(/ Abyssal replaced: \d+$/, ""),
    fitData,
  };
}

// --- the whole library ------------------------------------------------------

function okRecords(library) {
  return (library.records || []).filter((record) => record && record.status === "ok");
}

function buildCommunityFitsDocument(library, context, options = {}) {
  const records = okRecords(library);
  const built = records.map((record) => context.buildFit(record, options));
  const document = rules.buildDocument({
    fits: built,
    generatedAt: options.generatedAt || new Date().toISOString(),
    source: {
      tool: "FitALL",
      generatedAt: library.generatedAt,
      sdeBuild: library.sdeBuild,
      inputRecords: records.length,
    },
  });
  const missing = (library.records || []).filter((record) => record && record.status !== "ok")
    .map((record) => ({ shipTypeID: record.shipTypeID, shipName: record.shipName, status: record.status }));
  return { document, built, missing };
}

function buildCommunityFitsText(library, context, options = {}) {
  const result = buildCommunityFitsDocument(library, context, options);
  return { ...result, text: rules.serializeDocument(result.document) };
}

// --- report -----------------------------------------------------------------

const round1 = (value) => Math.round(Number(value) * 10) / 10;

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function buildEvidence(context, built, missing) {
  const rows = [[
    "shipTypeID", "hull", "flag", "reason", "fromTypeID", "from", "toTypeID", "to", "toGrade",
    "fromCpu", "fromPg", "toCpu", "toPg",
    "fitCpuOtherModules", "fitPgOtherModules", "fitCpuAfter", "fitPgAfter", "cpuOutput", "pgOutput", "status",
  ]];
  const overLimit = [];
  const overLimitAfterSwap = [];
  const invalid = [];
  for (const fit of built) {
    for (const swap of fit.swaps) {
      const fromCost = context.checker.moduleCost(swap.fromTypeID);
      const toCost = context.checker.moduleCost(swap.toTypeID);
      const target = fit.targets.find((entry) => entry.flag === swap.flag);
      const toCandidate = target && target.candidates.find((candidate) => candidate.typeID === swap.toTypeID);
      rows.push([
        fit.shipTypeID, fit.shipName, swap.flag, swap.reason, swap.fromTypeID, swap.fromName, swap.toTypeID, swap.toName,
        toCandidate ? toCandidate.grade : "",
        fromCost.cpu, fromCost.power, toCost.cpu, toCost.power,
        round1(fit.before.resources.cpu.load), round1(fit.before.resources.power.load),
        round1(fit.after.resources.cpu.load), round1(fit.after.resources.power.load),
        round1(fit.after.resources.cpu.output), round1(fit.after.resources.power.output), fit.status,
      ]);
    }
    if (fit.status === "overLimitAsFlown" || fit.status === "overLimitAfterSwap") {
      (fit.status === "overLimitAsFlown" ? overLimit : overLimitAfterSwap).push({
        shipTypeID: fit.shipTypeID,
        hull: fit.shipName,
        swaps: fit.swaps.length,
        resources: fit.after.resources,
        overflow: fit.after.overflow,
        reason: fit.overLimitReason,
      });
    }
    if (fit.status === "invalid" || fit.after.problems.length) {
      invalid.push({
        shipTypeID: fit.shipTypeID,
        hull: fit.shipName,
        problems: fit.after.problems,
        overflow: fit.after.overflow,
        reason: fit.overLimitReason,
      });
    }
  }
  const mutatedDrones = built.flatMap((fit) => fit.mutatedDrones.map((drone) => ({
    shipTypeID: fit.shipTypeID, hull: fit.shipName, typeID: drone.typeID, name: drone.name, quantity: drone.quantity,
  })));
  const swaps = built.flatMap((fit) => fit.swaps);
  const summary = {
    fits: built.length,
    fitsWithSwaps: built.filter((fit) => fit.swaps.length).length,
    abyssalSwaps: swaps.filter((swap) => swap.reason === "abyssal").length,
    unpublishedSwaps: swaps.filter((swap) => swap.reason === "unpublished").length,
    mutatedDroneSwaps: swaps.filter((swap) => swap.reason === "mutatedDrone").length,
    overLimitSwaps: swaps.filter((swap) => swap.reason === "overLimit").length,
    fitsWithAbyssal: built.filter((fit) => fit.swaps.some((swap) => swap.reason === "abyssal")).length,
    statusCounts: built.reduce((counts, fit) => ({ ...counts, [fit.status]: (counts[fit.status] || 0) + 1 }), {}),
    skillsAtV: context.skillCount,
    sdeDir: path.basename(context.sdeDir),
    overLimitAsFlown: overLimit,
    overLimitAfterSwap,
    invalid,
    hullsWithoutFit: missing,
    mutatedDronesInDroneBays: mutatedDrones,
    unpublishedSwapList: swaps.filter((swap) => swap.reason === "unpublished"),
  };
  return { csv: `${rows.map((row) => row.map(csvCell).join(",")).join("\n")}\n`, summary };
}

// --- CLI --------------------------------------------------------------------

function parseArgs(argv) {
  const args = { input: null, report: false, evidence: null, sdeDir: null, out: OUTPUT_PATH, swapMutatedDrones: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--report") args.report = true;
    else if (arg === "--evidence") args.evidence = argv[++index];
    else if (arg === "--sde") args.sdeDir = argv[++index];
    else if (arg === "--out") args.out = path.resolve(argv[++index]);
    else if (arg === "--keep-mutated-drones") args.swapMutatedDrones = false;
    else if (arg === "--keep-over-limit") args.fitOverLimit = false;
    else if (arg === "--fit-over-limit-as-flown-only") args.fitOverLimitScope = "asFlown";
    else if (!args.input) args.input = arg;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!args.input) throw new Error("usage: buildCommunityFits.js <fitall-library.json> [--report] [--evidence <dir>] [--sde <dir>] [--keep-mutated-drones]");
  return args;
}

async function main(argv) {
  const args = parseArgs(argv);
  const library = readJson(path.resolve(args.input));
  const context = await createBuildContext({ sdeDir: args.sdeDir, swapMutatedDrones: args.swapMutatedDrones, fitOverLimit: args.fitOverLimit !== false, fitOverLimitScope: args.fitOverLimitScope });
  if (!context.available) {
    throw new Error(`cannot build: ${context.reason}`);
  }
  const { text, built, missing } = buildCommunityFitsText(library, context);
  const { csv, summary } = buildEvidence(context, built, missing);
  if (args.evidence) {
    fs.mkdirSync(args.evidence, { recursive: true });
    fs.writeFileSync(path.join(args.evidence, "fitall-swaps.csv"), csv);
    fs.writeFileSync(path.join(args.evidence, "fitall-summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  }
  if (!args.report) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, text);
  }
  const { overLimitAsFlown, overLimitAfterSwap, invalid, hullsWithoutFit, mutatedDronesInDroneBays, unpublishedSwapList, ...counts } = summary;
  process.stdout.write(`${JSON.stringify({
    ...counts,
    overLimitAsFlown: overLimitAsFlown.length,
    overLimitAfterSwap: overLimitAfterSwap.length,
    invalid: invalid.length,
    hullsWithoutFit: hullsWithoutFit.length,
    mutatedDronesInDroneBays: mutatedDronesInDroneBays.reduce((sum, drone) => sum + drone.quantity, 0),
    wrote: args.report ? null : path.relative(REPO_ROOT, args.out),
  }, null, 2)}\n`);
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`${error && error.stack || error}\n`);
      process.exit(1);
    },
  );
}

module.exports = {
  OUTPUT_PATH,
  UNPUBLISHED_FAMILY_PARENT,
  createBuildContext,
  buildCommunityFitsDocument,
  buildCommunityFitsText,
  buildEvidence,
  restoreOriginal,
  loadSdeTypeMeta,
  resolveSdeDir,
};
