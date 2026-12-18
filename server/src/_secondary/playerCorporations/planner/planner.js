"use strict";

// The step 1 planner: given a corp goal, build the full T1 requirement tree
// (item -> blueprint -> materials, down to minerals), compare it with corp
// stock, and list shortfalls and blockers. It only plans; nothing acts on the
// plan. buildPlan is pure: no I/O, no eve.js requires, and the same input
// always gives a deepEqual output. The adapter that feeds real eve.js data is
// separate.
//
// Input:
//   buildPlan({
//     goal: { kind: "manufacture" | "deliver", typeID, quantity, goalID?, name?,
//             inBuild? /* manufacture only: units of the goal's own running
//                         jobs, which count toward it once delivered */ },
//     stock: {
//       items: Map | object, typeID -> quantity   // corp office at HQ, all
//                                                 // divisions, plus outputs of
//                                                 // running corp jobs
//       blueprints: [{ itemID, typeID /* blueprint type */, isCopy,
//                      runs /* -1, or remaining runs for a BPC */,
//                      materialEfficiency, timeEfficiency }],
//     },
//     members: [{ memberID, name, career, skills: { [skillTypeID]: level } }],
//                                                 // only career "industrialist"
//                                                 // counts for skills
//     staticData: {
//       getBlueprintForProduct(typeID) -> { blueprintTypeID, activities: {
//         manufacturing?: { time, materials: [{ typeID, quantity }],
//                           products: [{ typeID, quantity }],
//                           skills: [{ typeID, level }] } } } | null,
//       getType(typeID) -> { typeID, name, groupID, categoryID } | null,
//       isMineral(typeID) -> bool,
//       isInventedBlueprint(blueprintTypeID) -> bool,   // T2, invention only
//       outOfScopeReason(typeID) -> null | "gas" | "reaction" | "moon",
//       // optional, PI phase 3: isPiGood(typeID) -> bool (planetary resources
//       // and commodities). A short PI good is a leaf PI pilots supply when
//       // options.piSource(typeID) is true, else a NO_PI_SOURCE blocker.
//       // optional, step 3 (invention); without getInvention a T2 node with
//       // too few copy runs gets NEEDS_INVENTION as in step 1:
//       getInvention(inventedBlueprintTypeID) -> { blueprintTypeID, productTypeID,
//         product, inventedFromProduct, time, materials, skills, baseProbability, runsPerCopy, copyLimit,
//         copying: { time, materials, skills } | null } | null,
//       inventionSkillPerLevel(skillTypeID) -> 1/30 | 1/40,
//       getDecryptor(typeID) -> { typeID, probabilityMultiplier,
//         materialEfficiency, timeEfficiency, runs } | null,
//       isDatacore(typeID) -> bool,
//     },
//     options?: { maxDepth?, datacoreSource? /* false: no member can bring
//                 datacores (R&D, exploration), so short ones block */,
//                 canCopy? /* (blueprintTypeID) -> a member can copy the
//                 corp's original: builds use copies (decision 2) */,
//                 copySource? /* (blueprintTypeID) -> the original the board
//                 copies ({ materialEfficiency, timeEfficiency }) */ },
//   })
//   A deliver goal may carry restockBelow and minRuns (bulk stock goals,
//   decision 3): with at least restockBelow in stock its top item is not
//   built (the node keeps its short, no runs, restockBelow set); under it,
//   at least minRuns runs are built.
//
// Output (plain, JSON-serialisable):
//   { goal: { kind, typeID, quantity, goalID, name },
//     status: "ready" | "short" | "blocked",
//     tree: node,
//     bill: [{ typeID, name, needed, inStock, short }],   // minerals and leaves
//     blockers: [{ code, typeID, name, reason, ceoOnly }], // every occurrence
//     ceoBlockers: [...],                                  // ceoOnly, deduped by code+typeID
//     estimates: { jobTimeSeconds, jobCost: null } }
//   node = { typeID, name, needed, inStock, short, runs,
//            blueprint: { typeID, itemID, isCopy, me, te, fromCopies? } | null,
//            children: [node], blockers: [code], restockBelow? }
//   fromCopies: a type built from copies of the corp's original (canCopy);
//   itemID null, me/te the lowest of the original and its copies.
//   Invention (step 3) adds two kinds of node under a T2 item whose copies
//   are short, with `activity` set:
//     "invention": typeID = the T2 blueprint, productTypeID = the T2 item,
//       needed = T2 copy runs wanted, runs = invention attempts (one T1 copy
//       run each), chance, runsPerCopy, decryptor (typeID | null),
//       materials (per attempt), skills; children: datacores, the decryptor,
//       and the "copy" node.
//     "copy": typeID = the T1 blueprint, productTypeID = the T1 item,
//       needed = T1 copy runs the attempts use, inStock = runs on corp T1
//       copies, runs = copies to make from the corp BPO (0 when copies
//       suffice), licensedRuns = runs on each new copy, skills.
//
// Rules:
// - manufacture: the top item's stock does not count (the goal is to build N),
//   except the output of the goal's own running jobs (goal.inBuild): progress
//   only moves when such a job is delivered, so until then those units are
//   taken from stock (where corpStock counts running jobs' output) and shown
//   as the top node's inStock, up to goal.inBuild.
//   deliver: stock of the top item reduces what must be built. Stock of every
//   other node counts in both.
// - Stock is consumed once across the whole tree, allocated depth first in
//   material typeID order, so a typeID in two branches is not counted twice.
//   Children are only required for the part of a node that is short.
// - Minerals are leaves. So is anything without a manufacturing blueprint
//   (salvage, loot); a finished item among them (a named or faction module,
//   charge, drone...) is NO_SOURCE, a CEO blocker: only loot brings it. Out-of-scope items (PI, gas, reactions, moon) are not
//   planned below and stay out of the bill.
// - Structure and rig bonuses are ignored (station only in step 1). Surplus
//   output from a run (productQuantityPerRun > 1) is not credited elsewhere.
// - Invention is sized on the expected success: attempts = ceil(copies
//   wanted / chance), the chance from the best-skilled industrialist and the
//   decryptor. Raw rolls each attempt at install; a short result simply
//   leaves the T2 node short in the next plan, which plans more attempts.
// - Decryptors (2026-11-08): always used when the corp has one in
//   stock. Of the decryptor types in stock that cover every attempt, the one
//   with the most expected T2 runs per attempt; none covers them -> none.

const { BLOCKERS } = require("./blockers");

const DEFAULT_MAX_DEPTH = 12;
const INDUSTRIALIST = "industrialist";
// An invented copy starts at ME 2 / TE 4 (raw INVENTION_MATERIAL_EFFICIENCY).
const INVENTION_ME = 2;
const INVENTION_TE = 4;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function toNonNegativeInt(value) {
  return toPositiveInt(value, 0);
}

function clampEfficiency(value, max) {
  const numeric = Number(value) || 0;
  return Math.min(max, Math.max(0, numeric));
}

// EVE's material efficiency formula, per material line of one job:
//   quantity = max(runs, ceil(round(baseQuantity * runs * (1 - ME / 100), 2)))
// The round to 2 decimals strips float noise (100 * 0.9 = 90.00000000000001)
// before the ceil; the max keeps at least one unit per run.
function materialQuantity(baseQuantity, runs, materialEfficiency) {
  const base = toNonNegativeInt(baseQuantity);
  const jobRuns = toNonNegativeInt(runs);
  if (!base || !jobRuns) return 0;
  const raw = base * jobRuns * (1 - clampEfficiency(materialEfficiency, 100) / 100);
  return Math.max(jobRuns, Math.ceil(Math.round(raw * 100) / 100));
}

function normaliseStockItems(items) {
  const pool = new Map();
  const entries = items instanceof Map ? items.entries() : Object.entries(items || {});
  for (const [key, value] of entries) {
    const typeID = toPositiveInt(key, 0);
    const quantity = toNonNegativeInt(value);
    if (typeID && quantity) pool.set(typeID, (pool.get(typeID) || 0) + quantity);
  }
  return pool;
}

// Best owned blueprint per blueprint type: a BPO first, a free one before one
// installed in a running job (`inJob`: the job board never starts a job with a
// busy blueprint, so a plan must not bill materials at its ME), then the
// highest ME (then TE); else the same order over BPCs. itemID breaks ties so
// the pick is deterministic. BPC runs of one type form a shared pool (busy
// copies included: they are owned).
function indexBlueprints(blueprints) {
  const byType = new Map();
  for (const entry of Array.isArray(blueprints) ? blueprints : []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    if (!typeID) continue;
    const isCopy = Boolean(entry.isCopy);
    const runs = isCopy ? toNonNegativeInt(entry.runs) : -1;
    if (isCopy && runs === 0) continue;
    const candidate = {
      itemID: toPositiveInt(entry.itemID, 0) || null,
      isCopy,
      busy: Boolean(entry.inJob),
      runs,
      me: clampEfficiency(entry.materialEfficiency, 10),
      te: clampEfficiency(entry.timeEfficiency, 20),
    };
    const slot = byType.get(typeID) || { best: null, hasOriginal: false, copyRuns: 0, hasCopy: false };
    if (isCopy) {
      slot.copyRuns += runs;
      slot.hasCopy = true;
    } else {
      slot.hasOriginal = true;
    }
    if (!slot.best || better(candidate, slot.best)) slot.best = candidate;
    byType.set(typeID, slot);
  }
  return byType;
}

function better(a, b) {
  if (a.isCopy !== b.isCopy) return !a.isCopy;
  if (a.busy !== b.busy) return !a.busy;
  if (a.me !== b.me) return a.me > b.me;
  if (a.te !== b.te) return a.te > b.te;
  return (a.itemID || Infinity) < (b.itemID || Infinity);
}

function industrialistSkillSets(members) {
  return (Array.isArray(members) ? members : [])
    .filter((member) => member && member.career === INDUSTRIALIST)
    .map((member) => member.skills || {});
}

function hasSkills(skillSet, required) {
  return required.every((skill) => (Number(skillSet[skill.typeID]) || 0) >= skill.level);
}

function normaliseGoal(goal, getType) {
  const kind = goal && goal.kind;
  if (kind !== "manufacture" && kind !== "deliver") {
    throw new TypeError("buildPlan goal.kind must be \"manufacture\" or \"deliver\"");
  }
  const typeID = toPositiveInt(goal.typeID, 0);
  const quantity = toPositiveInt(goal.quantity, 0);
  if (!typeID || !quantity) throw new TypeError("buildPlan goal needs a positive typeID and quantity");
  const type = getType(typeID);
  return {
    kind,
    typeID,
    quantity,
    goalID: goal.goalID == null ? null : goal.goalID,
    name: goal.name ? String(goal.name) : (type && type.name) || null,
  };
}

// Units of a manufacture goal's own running jobs (0 for a deliver goal).
function inBuildOf(goal) {
  return goal && goal.kind === "manufacture" ? toNonNegativeInt(goal.inBuild) : 0;
}

function buildPlan(input = {}) {
  const { stock = {}, members, staticData, options = {} } = input;
  const datacoreSource = options.datacoreSource !== false;
  if (!staticData || ["getBlueprintForProduct", "getType", "isMineral", "isInventedBlueprint", "outOfScopeReason"]
    .some((name) => typeof staticData[name] !== "function")) {
    throw new TypeError("buildPlan requires staticData with getBlueprintForProduct, getType, isMineral, isInventedBlueprint and outOfScopeReason");
  }
  const goal = normaliseGoal(input.goal, staticData.getType);
  const maxDepth = toPositiveInt(options.maxDepth, DEFAULT_MAX_DEPTH);
  const pool = normaliseStockItems(stock.items);
  const blueprints = indexBlueprints(stock.blueprints);
  const copyRunsLeft = new Map();
  const skillSets = industrialistSkillSets(members);
  // Decision 2: (blueprintTypeID) -> whether a member can copy the corp's original.
  const canCopy = typeof options.canCopy === "function" ? options.canCopy : () => false;
  // Decision 3: a deliver goal's restock line and least runs.
  const restock = input.goal && input.goal.kind === "deliver"
    ? { below: toNonNegativeInt(input.goal.restockBelow), minRuns: toNonNegativeInt(input.goal.minRuns) }
    : { below: 0, minRuns: 0 };
  const bill = new Map();
  const blockers = [];
  let jobTimeSeconds = 0;

  function typeName(typeID) {
    const type = staticData.getType(typeID);
    return (type && type.name) || null;
  }

  function label(typeID, name) {
    return name || `type ${typeID}`;
  }

  // extra: more fields for the entry (NO_BLUEPRINT: blueprintTypeID, component).
  function block(node, code, reason, extra = null) {
    node.blockers.push(code);
    blockers.push({ code, typeID: node.typeID, name: node.name, reason, ceoOnly: BLOCKERS[code].ceoOnly, ...(extra || {}) });
  }

  function take(typeID, wanted) {
    const have = pool.get(typeID) || 0;
    const taken = Math.min(have, wanted);
    if (taken) pool.set(typeID, have - taken);
    return taken;
  }

  function addToBill(node) {
    const row = bill.get(node.typeID) || { typeID: node.typeID, name: node.name, needed: 0, inStock: 0, short: 0 };
    row.needed += node.needed;
    row.inStock += node.inStock;
    row.short += node.short;
    bill.set(node.typeID, row);
    if (node.short > 0) node.blockers.push(BLOCKERS.MATERIALS_SHORT.code);
  }

  function manufacturingOf(typeID) {
    const definition = staticData.getBlueprintForProduct(typeID);
    const activity = definition && definition.activities && definition.activities.manufacturing;
    const blueprintTypeID = toPositiveInt(definition && definition.blueprintTypeID, 0);
    if (!activity || !blueprintTypeID || !Array.isArray(activity.products)) return null;
    const product = activity.products.find((entry) => toPositiveInt(entry && entry.typeID, 0) === typeID);
    if (!product) return null;
    const materials = (Array.isArray(activity.materials) ? activity.materials : [])
      .map((entry) => ({ typeID: toPositiveInt(entry && entry.typeID, 0), quantity: toNonNegativeInt(entry && entry.quantity) }))
      .filter((entry) => entry.typeID && entry.quantity)
      .sort((a, b) => a.typeID - b.typeID);
    const skills = (Array.isArray(activity.skills) ? activity.skills : [])
      .map((entry) => ({ typeID: toPositiveInt(entry && entry.typeID, 0), level: toNonNegativeInt(entry && entry.level) }))
      .filter((entry) => entry.typeID);
    return {
      blueprintTypeID,
      perRun: toPositiveInt(product.quantity, 1),
      time: Math.max(0, Number(activity.time) || 0),
      materials,
      skills,
    };
  }

  // The best invention skill multiplier among industrialists who have every
  // required skill, or null when none has them.
  function inventionSkillMultiplier(skills) {
    const perLevel = typeof staticData.inventionSkillPerLevel === "function"
      ? staticData.inventionSkillPerLevel
      : () => 1 / 30;
    let best = null;
    for (const skillSet of skillSets) {
      if (!hasSkills(skillSet, skills)) continue;
      const multiplier = 1 + skills.reduce((sum, skill) =>
        sum + Math.max(0, Number(skillSet[skill.typeID]) || 0) * perLevel(skill.typeID), 0);
      if (best === null || multiplier > best) best = multiplier;
    }
    return best;
  }

  // Attempts for `copiesRuns` T2 copy runs at this chance and runs per copy.
  function attemptsFor(copiesRuns, chance, runsPerCopy) {
    if (!(chance > 0)) return 0;
    const successes = Math.ceil(copiesRuns / runsPerCopy);
    // Rounded to 6 places first so 3 / 0.3 does not become 11.
    return Math.ceil(Math.round((successes / chance) * 1e6) / 1e6);
  }

  function planInvention(invention, shortRuns, depth) {
    const blueprintName = typeName(invention.productTypeID);
    const display = label(invention.productTypeID, blueprintName);
    const multiplier = inventionSkillMultiplier(invention.skills);
    const baseChance = Math.min(1, Math.max(0, invention.baseProbability * (multiplier || 1)));

    // The decryptor: of the types in stock that cover every attempt, the most
    // expected T2 runs per attempt; ties to the lower typeID.
    let pick = { decryptor: null, chance: baseChance, runsPerCopy: invention.runsPerCopy,
      attempts: attemptsFor(shortRuns, baseChance, invention.runsPerCopy) };
    if (typeof staticData.getDecryptor === "function") {
      let bestScore = -1;
      for (const [typeID, have] of [...pool.entries()].sort((a, b) => a[0] - b[0])) {
        if (!(have > 0)) continue;
        const decryptor = staticData.getDecryptor(typeID);
        if (!decryptor) continue;
        const chance = Math.min(1, Math.max(0, baseChance * decryptor.probabilityMultiplier));
        const runsPerCopy = Math.max(1, Math.round(invention.runsPerCopy + decryptor.runs));
        const attempts = attemptsFor(shortRuns, chance, runsPerCopy);
        if (!attempts || have < attempts) continue;
        const score = chance * runsPerCopy;
        if (score > bestScore) {
          bestScore = score;
          pick = { decryptor, chance, runsPerCopy, attempts };
        }
      }
    }

    const t1 = blueprints.get(invention.blueprintTypeID);
    const t1Copy = t1 && t1.hasCopy ? t1.best && t1.best.isCopy ? t1.best : null : null;
    const node = {
      typeID: invention.productTypeID,
      name: blueprintName,
      needed: shortRuns,
      inStock: 0,
      short: shortRuns,
      runs: pick.attempts,
      blueprint: { typeID: invention.blueprintTypeID, itemID: t1Copy ? t1Copy.itemID : null, isCopy: true, me: 0, te: 0 },
      children: [],
      blockers: [],
      activity: "invention",
      productTypeID: invention.product || null,
      chance: Math.round(pick.chance * 1e4) / 1e4,
      runsPerCopy: pick.runsPerCopy,
      decryptor: pick.decryptor ? pick.decryptor.typeID : null,
      materials: invention.materials.map((line) => ({ typeID: line.typeID, quantity: line.quantity })),
      skills: invention.skills,
      decryptorME: pick.decryptor ? pick.decryptor.materialEfficiency : 0,
      decryptorTE: pick.decryptor ? pick.decryptor.timeEfficiency : 0,
    };
    if (multiplier === null) {
      block(node, BLOCKERS.NO_SKILLED_MEMBER.code, `no industrialist member has the skills to invent ${display}`);
    }
    if (!pick.attempts) return node;
    jobTimeSeconds += pick.attempts * invention.time;

    const childPath = new Set();
    for (const material of invention.materials) {
      const child = visit(material.typeID, material.quantity * pick.attempts, depth + 1, childPath, true);
      if (child.short > 0 && !datacoreSource && typeof staticData.isDatacore === "function" && staticData.isDatacore(material.typeID)) {
        block(child, BLOCKERS.NO_DATACORE_SOURCE.code,
          `${label(material.typeID, child.name)} is short and no member brings datacores (R&D agents need an industrialist with Science V)`);
      }
      node.children.push(child);
    }
    if (pick.decryptor) {
      node.children.push(visit(pick.decryptor.typeID, pick.attempts, depth + 1, childPath, true));
    }
    node.children.push(planCopies(invention, pick.attempts, depth + 1, display));
    return node;
  }

  // T1 copy runs for the attempts: corp T1 copies first, then copies made
  // from the corp's T1 original.
  function planCopies(invention, attempts, depth, inventedDisplay) {
    const blueprintTypeID = invention.blueprintTypeID;
    const name = typeName(blueprintTypeID);
    const display = label(blueprintTypeID, name);
    const slot = blueprints.get(blueprintTypeID);
    const left = slot ? (copyRunsLeft.has(blueprintTypeID) ? copyRunsLeft.get(blueprintTypeID) : slot.copyRuns) : 0;
    const used = Math.min(left, attempts);
    copyRunsLeft.set(blueprintTypeID, left - used);
    const short = attempts - used;
    const limit = Math.max(1, invention.copyLimit || 1);
    const productTypeID = toPositiveInt(invention.inventedFromProduct, 0) || null;
    const copying = invention.copying || { time: 0, materials: [], skills: [] };
    const original = slot && slot.hasOriginal ? [...(stock.blueprints || [])]
      .filter((entry) => toPositiveInt(entry && entry.typeID, 0) === blueprintTypeID && !entry.isCopy)
      .map((entry) => ({ itemID: toPositiveInt(entry.itemID, 0) || null, busy: Boolean(entry.inJob), me: clampEfficiency(entry.materialEfficiency, 10), te: clampEfficiency(entry.timeEfficiency, 20) }))
      .sort((a, b) => (Number(a.busy) - Number(b.busy)) || (b.me - a.me) || (b.te - a.te) || ((a.itemID || Infinity) - (b.itemID || Infinity)))[0] : null;
    const node = {
      typeID: blueprintTypeID,
      name,
      needed: attempts,
      inStock: used,
      short,
      runs: 0,
      blueprint: original ? { typeID: blueprintTypeID, itemID: original.itemID, isCopy: false, me: original.me, te: original.te } : null,
      children: [],
      blockers: [],
      activity: "copy",
      productTypeID,
      licensedRuns: 0,
      skills: copying.skills,
    };
    if (!short) return node;
    if (!original) {
      if (slot) {
        block(node, BLOCKERS.BPC_RUNS_SHORT.code,
          `copies of ${display} have ${left} runs left, ${attempts} needed to invent ${inventedDisplay}`);
      } else {
        block(node, BLOCKERS.NO_BLUEPRINT.code, `the corp owns no ${display}, needed to invent ${inventedDisplay}`);
      }
      return node;
    }
    node.licensedRuns = Math.min(limit, short);
    node.runs = Math.ceil(short / node.licensedRuns);
    if (!skillSets.some((skillSet) => hasSkills(skillSet, copying.skills))) {
      block(node, BLOCKERS.NO_SKILLED_MEMBER.code, `no industrialist member has the skills to copy ${display}`);
    }
    jobTimeSeconds += node.runs * node.licensedRuns * copying.time;
    return node;
  }

  // countStock: true counts all of this node's stock, a number at most that many.
  function visit(typeID, needed, depth, path, countStock) {
    const name = typeName(typeID);
    const node = { typeID, name, needed, inStock: 0, short: 0, runs: 0, blueprint: null, children: [], blockers: [] };
    const countable = countStock === true ? needed : Math.min(needed, toNonNegativeInt(countStock));
    node.inStock = countable ? take(typeID, countable) : 0;
    node.short = needed - node.inStock;

    const outOfScope = staticData.outOfScopeReason(typeID);
    if (outOfScope) {
      if (node.short > 0) {
        block(node, BLOCKERS.OUT_OF_SCOPE.code,
          `${label(typeID, name)} needs ${outOfScope} production, parked until T1 is stable`);
      }
      return node;
    }

    // PI goods (P0 to P4): PI pilots make them, no blueprint does. Short with
    // no PI pilot able to make it: blocked; else a leaf like a mineral.
    if (typeof staticData.isPiGood === "function" && staticData.isPiGood(typeID)) {
      if (node.short > 0 && !(typeof options.piSource === "function" && options.piSource(typeID))) {
        block(node, BLOCKERS.NO_PI_SOURCE.code,
          `${label(typeID, name)} is a PI good and no PI pilot of the corp can make it in its work areas`);
        return node;
      }
      addToBill(node);
      return node;
    }

    // Minerals and ice products are leaves: no blueprint makes them.
    const isLeaf = staticData.isMineral(typeID) || (typeof staticData.isIceProduct === "function" && staticData.isIceProduct(typeID));
    const recipe = isLeaf || depth >= maxDepth || path.has(typeID)
      ? null
      : manufacturingOf(typeID);
    if (!recipe) {
      // A named or faction item: no blueprint makes it, only loot brings it.
      if (node.short > 0 && typeof staticData.isLootOnly === "function" && staticData.isLootOnly(typeID)) {
        block(node, BLOCKERS.NO_SOURCE.code, `${label(typeID, name)} can't be built, only looted`);
        return node;
      }
      addToBill(node);
      return node;
    }
    if (node.short === 0) return node;

    // A bulk stock goal (decision 3): nothing is built while the stock is at
    // or above restockBelow; once under it, the build tops it up to the goal,
    // never fewer than minRuns runs.
    if (depth === 0 && restock.below > 0 && node.inStock >= restock.below) {
      node.restockBelow = restock.below;
      return node;
    }
    let runs = Math.ceil(node.short / recipe.perRun);
    if (depth === 0 && restock.minRuns > runs) runs = restock.minRuns;
    node.runs = runs;
    if (depth === 0 && restock.below > 0) node.restockBelow = restock.below;
    const owned = blueprints.get(recipe.blueprintTypeID);
    const best = owned ? owned.best : null;
    node.blueprint = {
      typeID: recipe.blueprintTypeID,
      itemID: best ? best.itemID : null,
      isCopy: best ? best.isCopy : false,
      me: best ? best.me : 0,
      te: best ? best.te : 0,
    };
    // Decision 2: a type a member can copy builds from copies, never its
    // original. Copies inherit the original's ME/TE (eve.js copies the
    // source's at delivery), and the board may give a batch any copy it has:
    // billed at the lowest ME (and TE) among the original the board copies
    // (options.copySource, else the best owned one) and the copies on hand,
    // so no batch ever needs more than the plan gathered.
    if (best && owned.hasOriginal && canCopy(recipe.blueprintTypeID) && !staticData.isInventedBlueprint(recipe.blueprintTypeID)) {
      const source = typeof options.copySource === "function" ? options.copySource(recipe.blueprintTypeID) : null;
      const sourceME = source ? clampEfficiency(source.materialEfficiency, 10) : best.me;
      const sourceTE = source ? clampEfficiency(source.timeEfficiency, 20) : best.te;
      const copies = (Array.isArray(stock.blueprints) ? stock.blueprints : []).filter((entry) => entry && entry.isCopy &&
        toPositiveInt(entry.typeID, 0) === recipe.blueprintTypeID && toPositiveInt(entry.itemID, 0) && toNonNegativeInt(entry.runs) > 0);
      node.blueprint = {
        typeID: recipe.blueprintTypeID,
        itemID: null,
        isCopy: true,
        fromCopies: true,
        me: Math.min(sourceME, ...copies.map((entry) => clampEfficiency(entry.materialEfficiency, 10))),
        te: Math.min(sourceTE, ...copies.map((entry) => clampEfficiency(entry.timeEfficiency, 20))),
      };
    }

    const display = label(typeID, name);
    const invention = staticData.isInventedBlueprint(recipe.blueprintTypeID) && typeof staticData.getInvention === "function"
      ? staticData.getInvention(recipe.blueprintTypeID)
      : null;
    let inventionNode = null;
    if (invention) {
      // T2: copies the corp has first, invention for the rest.
      const left = owned ? (copyRunsLeft.has(recipe.blueprintTypeID) ? copyRunsLeft.get(recipe.blueprintTypeID) : owned.copyRuns) : 0;
      copyRunsLeft.set(recipe.blueprintTypeID, Math.max(0, left - runs));
      const shortRuns = Math.max(0, runs - left);
      if (shortRuns > 0) {
        inventionNode = planInvention(invention, shortRuns, depth + 1);
        if (!best) {
          node.blueprint.isCopy = true;
          node.blueprint.me = INVENTION_ME + (inventionNode.decryptorME || 0);
          node.blueprint.te = INVENTION_TE + (inventionNode.decryptorTE || 0);
        }
        delete inventionNode.decryptorME;
        delete inventionNode.decryptorTE;
      }
    } else if (!best) {
      if (staticData.isInventedBlueprint(recipe.blueprintTypeID)) {
        block(node, BLOCKERS.NEEDS_INVENTION.code,
          `${display} is T2: its blueprint comes only from invention (step 3)`);
      } else {
        // component: an input of another item (blueprint fund priority, 2026-11-12).
        block(node, BLOCKERS.NO_BLUEPRINT.code, `the corp owns no blueprint for ${display}`,
          { blueprintTypeID: recipe.blueprintTypeID, component: depth > 0 });
      }
    } else if (!owned.hasOriginal) {
      const left = copyRunsLeft.has(recipe.blueprintTypeID) ? copyRunsLeft.get(recipe.blueprintTypeID) : owned.copyRuns;
      copyRunsLeft.set(recipe.blueprintTypeID, Math.max(0, left - runs));
      if (left < runs) {
        block(node, BLOCKERS.BPC_RUNS_SHORT.code,
          `blueprint copies for ${display} have ${left} runs left, ${runs} needed`);
      }
    }

    if (!skillSets.some((skillSet) => hasSkills(skillSet, recipe.skills))) {
      block(node, BLOCKERS.NO_SKILLED_MEMBER.code,
        `no industrialist member has the skills to build ${display}`);
    }

    jobTimeSeconds += runs * recipe.time * (1 - node.blueprint.te / 100);

    if (inventionNode) node.children.push(inventionNode);
    const childPath = new Set(path).add(typeID);
    for (const material of recipe.materials) {
      const quantity = materialQuantity(material.quantity, runs, node.blueprint.me);
      node.children.push(visit(material.typeID, quantity, depth + 1, childPath, true));
    }
    return node;
  }

  const tree = visit(goal.typeID, goal.quantity, 0, new Set(),
    goal.kind === "deliver" ? true : inBuildOf(input.goal));

  const billRows = [...bill.values()].sort((a, b) => a.typeID - b.typeID);
  const shortRows = billRows.filter((row) => row.short > 0);
  if (shortRows.length) {
    blockers.push({
      code: BLOCKERS.MATERIALS_SHORT.code,
      typeID: null,
      name: null,
      reason: `${shortRows.length} material${shortRows.length === 1 ? " is" : "s are"} short: `
        + shortRows.map((row) => `${row.short} ${label(row.typeID, row.name)}`).join(", "),
      ceoOnly: BLOCKERS.MATERIALS_SHORT.ceoOnly,
    });
  }

  const seen = new Map();
  const ceoBlockers = blockers.filter((entry) => {
    if (!entry.ceoOnly) return false;
    const key = `${entry.code}:${entry.typeID}`;
    if (seen.has(key)) {
      // Missing as a component anywhere counts as a component.
      if (entry.component) seen.get(key).component = true;
      return false;
    }
    seen.set(key, entry);
    return true;
  });

  let status = "ready";
  if (ceoBlockers.length) status = "blocked";
  else if (blockers.length) status = "short";

  return {
    goal,
    status,
    tree,
    bill: billRows,
    blockers,
    ceoBlockers,
    estimates: {
      jobTimeSeconds: Math.round(jobTimeSeconds),
      // TODO: job cost needs the system cost index and estimated item values;
      // that comes with the cost adapter in a later step.
      jobCost: null,
    },
  };
}

module.exports = { buildPlan, materialQuantity, DEFAULT_MAX_DEPTH };
