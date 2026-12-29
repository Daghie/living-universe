"use strict";

const mainThreadBlockLedger = require("../../../utils/mainThreadBlockLedger");

// Corp plans for the LU Corp window: reads a corporation's Corporation
// Projects, its HQ stock and its industrialist members, runs the pure
// planner (./planner.js) once per open goal, caches the result and serves it as
// the compact `plans` object the window reads. Nothing here acts on a plan.
//
// describe(corporationID) returns (JSON-safe):
//   { updatedAt: ms, notice: string|null,
//     ceoBlockers: [{ code, typeID, name, reason, goals: [goalName], blueprintTypeID?, component? }],
//     blueprintFund: { division, balance, target, next } (lib/jobs/blueprintFund),
//     blueprints: { items: [{ blueprintTypeID, name, productTypeID, productName, component, goals, price, source }], total, unpriced },
//     goals: [{ goalID, name, source: "project", kind, typeID, typeName, quantity,
//               status: "ready"|"short"|"blocked"|"unsupported"|"on the way", reason: string|null,
//               onTheWay?: string,  // step 8a: "<qty> <name> at <station>, a Hauler brings it", when the plan leans on goods at another office
//               plan: { status, tree, bill, blockers, ceoBlockers, estimates } | null }],
//     shipBuying: { enabled: false, available: false },  // CEO toggle "Members may buy ships from the market": off and
//                                                          // greyed out until buying works on the real market
//     shipOrders?: [{ goalID: "ship:<characterID>", characterID, memberName, orderKind, grounded, name, source: "ship",
//                     kind: "deliver", typeID, typeName, quantity: 1, have, fit, status, reason, ready, plan }],
//     stockpile: { spares, goals: [{ goalID: "stock:<hullTypeID>", name, source: "stockpile",
//                  kind: "deliver", typeID, typeName, quantity, have, fit, status, reason, plan }] },
//     divisions: { industry, blueprints, assets, consumables, trade } | null,  // HQ hangar division numbers (lib/jobs/divisions)
//     combatMissions: { rangeJumps, maxLevel } | null,  // combat mission range and top level the CEO set
//     explore: { jumps, maxSystems } | null,  // explorer range the CEO set (lib/explore/exploreSettings)
//     centers: { list: [Center], floors: { combat, mining }, options: [{ stationID, label }],
//                blockers: [{ code, stationID, name, reason }],
//                placements: { [characterID]: { stationID, stationName, reason, waiting } },
//                counts: { [centerKey]: { miner, combat } },
//                list[].work?: { batches, building, researching, selling },  // step 11c; refining is not counted
//                bottleneck?: { kind: "haulers", waitMin, previousMin, since, text } | null,  // step 8b
//                proposals?: [{ id, kind, title, reason, sinceMs, stationID }] } | null,  // step 10: lib/centers/proposals, one per kind, never a blocker  // operation centers (lib/centers/operationCenters, basePlacement)
//     stock?: { otherOffices: [{ stationID, stationName, systemName, security, centerKey, decommissioned,
//               kinds: [{ kind, stacks, quantity, volume, inTransit }], waitingDeliveries, activeDeliveries }] },  // step 8c: goods at non-HQ offices; only when there are any
//     deliveriesNote?: string,  // step 8a: why planner deliveries are off (lib/jobs/plannerDeliveries)
//     wage: { perJob } | null,  // ISK paid a member per finished corp job (lib/jobs/wages)
//     fuel?: [{ typeID, name, target, have, short, reason?, restockBelow?, restockWaits? }],  // player structures S3: fuel blocks the structure centers still need (built like ammo)
//     ammo?: [{ typeID, name, target, have, short, restockBelow?, restockWaits? }],  // with lib/jobs/ammoUse: what members burned in 7 days, kept on hand
//     cargo?: [{ typeID, name, target, have, short, restockBelow, restockWaits? }],  // bulk charges of the spare kits, rows like ammo
//                // restockBelow: a bulk item (one run makes more than 1) is built only once under it (half the
//                // target, decision 3); restockWaits: short, but not under that line, so nothing is built yet
//     funding: { floor, reservePercent, stance?, sales: [{ atMs, secondsAgo, value, lines: [{ typeID, name, quantity }] }],
//                blocked: [{ typeID, name, reason, text }] } | null,  // lib/jobs/surplusSales; blocked = lines the trader could not sell (NO_BUYER, HELD, ...)
//     work?: { couriers: { active, recent, blocked }, research: { projects, recent } },  // members' hauling and R&D
//     jobs: { ready, waiting, claimed, lines: [{ name, runs, status: "claimed"|"ready"|"waiting", goal?, reason?, member?, station? }],  // station: only away from the HQ (step 11c)
//             minerals: [{ typeID, name, short }], materials/components: [{ typeID, name, short }] (every short bill row / short built part over all board plans), failed?: [{ name, reason }] } }   // only when stock was read
//
// The job board (lib/jobs/jobBoard) is derived after every refresh from the
// same plans, in the same order, against the stock on hand and the claimed
// batches (lib/jobs/reservations). getBoard(corpID) returns it whole;
// claimJob / releaseJob claim and give up a batch.
//
// Copy goals (owner 2 Dec, the Copying tab): the CEO sets a goal of copies
// per blueprint type per research center (setCopyGoal; 1..10, 0 keeps none
// beyond what the builds need; stored at /copyGoals/<corpID>). Every original
// of a copyable type in a research center has a goal: the CEO's, or
// DEFAULT_COPY_GOAL (10) so copies are produced straight away. The board
// lists one copy job per goal under its pile (jobs/jobBoard copiesForGoals);
// describeCopyGoals(corpID) serves the tab's rows from the cached board (null
// until a refresh built one). getCopyGoals(corpID) returns the CEO's stored
// goals.
//
// Ship orders (step 2, "Member ships from corp industry"; decided
// 2026-11-09: "pilots without ships do not generate income") are planned
// FIRST, before every project goal: members with no ship (replacement and
// starter orders) in the order they were placed, then upgrade orders. Each is
// one kit (hull + its [Auto Corp] fit's modules + one load of charges) for one
// ship, planned like a stockpile kit. An order is `ready` when the hull and
// every module are in stock for it after the orders before it; charges never
// hold a ship back. A rung with no usable fit is a NO_FIT CEO blocker.
// shipOrderStatus(corpID, characterID) reads the last refresh.
//
// The stockpile (./stockpile.js) is planned last, after every project goal,
// against the stock the goals left: one goal per hull kit (hull + its
// [Auto Corp] fit's modules + one load of charges per spare), its plan the
// line plans merged under one kit node. Its trees are cut at
// STOCKPILE_TREE_DEPTH_CAP (kit, item, components) to keep the payload small;
// the bill is whole. Its CEO blockers join `ceoBlockers` (named "Spare <hull>").
// The spare count per corp is kept in the planning table at /stockpile/<corpID>.
//
// Payload caps (the window payload is near its 256 KB limit):
//   - the tree is sent TREE_DEPTH_CAP levels deep (the goal item is level 0);
//     a cut node carries `hiddenChildren: n` instead of `children`.
//   - tree nodes omit zero/empty fields: inStock, short and runs when 0,
//     blueprint when null, children and blockers when empty. A missing field
//     means 0 / null / []. bill rows are sent whole.
//   - each plan's `blockers` list is cut to MAX_PLAN_BLOCKERS entries
//     (`blockersHidden: n` says how many were cut); at most MAX_GOALS goals.
//
// Stock is shared between goals: open goals are planned in the listing's
// order against one pool, and what each
// plan takes from stock (every tree node's inStock) and the BPC runs it uses
// are removed before the next goal is planned. So a later goal never counts
// stock an earlier goal already claimed. It is greedy, not optimal.
//
// CEO mail: after a refresh that read everything, a CEO-only blocker
// (code + typeID) that was not present in the previous refresh is mailed to
// the CEO, once, in one mail per refresh. The set of present blockers is
// kept in the mod's table (lib/adapters/tableRepo) so a restart does not mail
// them again. If the table cannot be read or written (gameStore refuses a
// process that may not mutate it), the set is kept in memory only and a
// warning is logged; planning itself is unaffected. A blocker that clears and comes back is mailed again.

const { buildPlan: defaultBuildPlan } = require("./planner");
const { listProjectGoals } = require("./projectGoals");
const { DEFAULT_SPARES, deriveStockpile, kitIDOf, normaliseSpares, requiredLines } = require("./stockpile");
const { BLOCKERS } = require("./blockers");
const { deriveBoard } = require("../jobs/jobBoard");
const { getActiveWorkQueue } = require("../jobs/workQueue");
const { debtTotal, getActivePurchases } = require("../playerCorpPurchases");
const jobBoardView = require("../jobs/jobBoardView");
const { MIN_BULK_RUNS, bestOriginalFirst, copiesInCorp, copyFactsOf, MAX_COPIES_PER_BLUEPRINT, MAX_COPY_GOAL } = require("../jobs/blueprintCopies");
const { pace: sharedPace } = require("../pace");
const { AsyncLocalStorage } = require("node:async_hooks");

const DEFAULT_PI_SURPLUS_WEEKS = 2;
const MAX_PI_SURPLUS_WEEKS = 8;
// Owner decision (2 Dec): a blueprint original in a research center gets a
// goal of ten copies unless the CEO set another one, so copies are produced
// straight away. 0 is the CEO's off switch for a goal.
const DEFAULT_COPY_GOAL = MAX_COPIES_PER_BLUEPRINT;
// The copying tab's top hint (owner UI rule: a hint line under every control;
// the window draws it above the rows and under each goal field).
const COPY_GOALS_HINT = "Blueprint originals in your research centers. Set how many copies to keep; copying stops when the corp has that many. " +
  `The corp keeps at most ${MAX_COPIES_PER_BLUEPRINT} copies per blueprint unless you set a higher goal (up to ${MAX_COPY_GOAL}); copies are counted across the corp.`;
// Whole copies 0..MAX (0 removes the goal), or null when not a number in range.
function normaliseCopyGoal(value) {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || Math.trunc(numeric) !== numeric || numeric < 0 || numeric > MAX_COPY_GOAL) return null;
  return numeric;
}
// [{ stationID, blueprintTypeID, goal }] from a stored /copyGoals row: one
// entry per (center, blueprint), the last one wins, sorted.
function normaliseCopyGoals(value) {
  if (!value || !Array.isArray(value.goals)) return [];
  const goals = new Map();
  for (const entry of value.goals) {
    const stationID = toPositiveInt(entry && entry.stationID, 0);
    const blueprintTypeID = toPositiveInt(entry && entry.blueprintTypeID, 0);
    const goal = normaliseCopyGoal(entry && entry.goal);
    if (!stationID || !blueprintTypeID || goal === null) continue;
    goals.set(`${stationID}:${blueprintTypeID}`, { stationID, blueprintTypeID, goal });
  }
  return [...goals.values()].sort((a, b) => (a.stationID - b.stationID) || (a.blueprintTypeID - b.blueprintTypeID));
}
// Whole weeks 0..MAX_PI_SURPLUS_WEEKS, or null.
function normalisePiWeeks(value) {
  if (typeof value === "string" ? value.trim() === "" : typeof value !== "number") return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || Math.trunc(numeric) !== numeric || numeric < 0 || numeric > MAX_PI_SURPLUS_WEEKS) return null;
  return numeric;
}

const MAX_JOB_LINES = 15;

const DEFAULT_REFRESH_MS = 60_000;
const TREE_DEPTH_CAP = 5;
const MAX_PLAN_BLOCKERS = 40;
const MAX_COVER_PASSES = 8;
const MAX_GOALS = 25;
const STOCKPILE_TREE_DEPTH_CAP = 3;
// Every order is planned (up to MAX_SHIP_ORDERS) so each gets its builds and
// its verdict; only the first SHIP_ORDER_PLANS_SHOWN carry their plan tree to
// the window (the payload is near its cap).
const MAX_SHIP_ORDERS = 200;
const SHIP_ORDER_PLANS_SHOWN = 10;
// Order kinds for members with no ship; planned before upgrades.
const GROUNDED_ORDER_KINDS = new Set(["replacement", "starter"]);
// The CEO's "Members may buy ships from the market" setting (decided
// 2026-11-09: keep buying as a Corp setting instead of removing it). Off and
// not settable: LU's seed-stock buying is gone (raw's market daemon has no
// GetSeedStocks) and buying from real sell orders comes after the market
// revamp. Ship orders are the only source until then.
const SHIP_BUYING = Object.freeze({ enabled: false, available: false });
// planSteps' answer when the stock it read moved while it gave the thread back.
const STOCK_MOVED = Object.freeze({ stockMoved: true });
// Stepped runs started over for a stock move before the plans are worked out
// in one go instead.
const MAX_STOCK_RESTARTS = 2;
const MAX_STOCKPILE = 15;
// Ammo types planned at most.
const MAX_AMMO_LINES = 10;
const PLANNING_TABLE = "playerCorpPlanning";
const NOTICE_GOALS = "Corporation Projects could not be read";
const NOTICE_STOCK = "The corporation hangar could not be read";
const NOTICE_MEMBERS = "Corporation members could not be read";

// How long a blueprint's buy price is kept before it is asked again.
const BLUEPRINT_PRICE_MS = 60 * 60 * 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function escapeMailText(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// A corp-wide CEO blocker merged from a plan's: the plan's goal joins its
// goals; a missing blueprint keeps its blueprint type and whether it is
// needed as a component anywhere.
function mergeCeoBlocker(byKey, entry, goalName) {
  const key = blockerKey(entry);
  const merged = byKey.get(key) || { code: entry.code, typeID: entry.typeID, name: entry.name, reason: entry.reason, goals: [] };
  if (entry.blueprintTypeID) merged.blueprintTypeID = entry.blueprintTypeID;
  if (entry.component) merged.component = true;
  if (goalName && !merged.goals.includes(goalName)) merged.goals.push(goalName);
  byKey.set(key, merged);
}

function blockerKey(entry) {
  return `${entry.code}:${entry.typeID == null ? "" : entry.typeID}`;
}

// ---- compacting a plan for the window ----

function compactNode(node, depth, cap = TREE_DEPTH_CAP) {
  const out = { typeID: node.typeID, name: node.name, needed: node.needed };
  if (node.inStock) out.inStock = node.inStock;
  if (node.short) out.short = node.short;
  if (node.runs) out.runs = node.runs;
  if (node.blueprint) out.blueprint = node.blueprint;
  if (node.activity) {
    out.activity = node.activity;
    if (node.activity === "invention") {
      out.chance = node.chance;
      if (node.decryptor) out.decryptor = node.decryptor;
    }
    if (node.licensedRuns) out.licensedRuns = node.licensedRuns;
  }
  if (node.blockers && node.blockers.length) out.blockers = node.blockers;
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length) {
    if (depth + 1 >= cap) out.hiddenChildren = children.length;
    else out.children = children.map((child) => compactNode(child, depth + 1, cap));
  }
  return out;
}

function compactPlan(plan, cap = TREE_DEPTH_CAP) {
  const blockers = plan.blockers.slice(0, MAX_PLAN_BLOCKERS);
  const out = {
    status: plan.status,
    tree: compactNode(plan.tree, 0, cap),
    bill: plan.bill,
    blockers,
    ceoBlockers: plan.ceoBlockers,
    estimates: plan.estimates,
  };
  if (plan.blockers.length > blockers.length) out.blockersHidden = plan.blockers.length - blockers.length;
  return out;
}

function planReason(plan) {
  if (plan.status === "blocked") return plan.ceoBlockers.map((entry) => entry.reason).join("; ");
  if (plan.status === "short") return plan.blockers.map((entry) => entry.reason).filter(Boolean)[0] || null;
  return null;
}

// ---- stockpile kits ----

// One plan for a kit from its line plans (hull first): a kit node over the
// line trees, bills summed, blockers joined with one materials-short summary.
function mergeKitPlan(kit, linePlans, spares) {
  const bill = new Map();
  const blockers = [];
  const ceoBlockers = [];
  const seen = new Map();
  let jobTimeSeconds = 0;
  for (const plan of linePlans) {
    for (const row of plan.bill) {
      const merged = bill.get(row.typeID) || { typeID: row.typeID, name: row.name, needed: 0, inStock: 0, short: 0 };
      merged.needed += row.needed;
      merged.inStock += row.inStock;
      merged.short += row.short;
      bill.set(row.typeID, merged);
    }
    for (const entry of plan.blockers) {
      if (entry.code === BLOCKERS.MATERIALS_SHORT.code && entry.typeID == null) continue;
      blockers.push(entry);
    }
    for (const entry of plan.ceoBlockers) {
      const key = blockerKey(entry);
      if (seen.has(key)) {
        if (entry.component) seen.get(key).component = true;
        continue;
      }
      const copy = { ...entry };
      seen.set(key, copy);
      ceoBlockers.push(copy);
    }
    jobTimeSeconds += plan.estimates.jobTimeSeconds || 0;
  }
  const billRows = [...bill.values()].sort((a, b) => a.typeID - b.typeID);
  const shortRows = billRows.filter((row) => row.short > 0);
  if (shortRows.length) {
    blockers.push({
      code: BLOCKERS.MATERIALS_SHORT.code,
      typeID: null,
      name: null,
      reason: `${shortRows.length} material${shortRows.length === 1 ? " is" : "s are"} short: ` +
        shortRows.map((row) => `${row.short} ${row.name || `type ${row.typeID}`}`).join(", "),
      ceoOnly: false,
    });
  }
  // A refit's kit has no hull line (and may have no lines at all): its
  // first line stands in, or the kit counts as had.
  const hull = linePlans[0] ? linePlans[0].tree : { inStock: spares, name: kit.hullName };
  const have = Math.min(spares, hull.inStock || 0);
  const tree = {
    typeID: kit.hullTypeID,
    name: kit.fit || `${kit.hullName || hull.name} (hull only)`,
    needed: spares,
    inStock: have,
    short: spares - have,
    runs: 0,
    blueprint: null,
    children: linePlans.map((plan) => plan.tree),
    blockers: [],
  };
  let status = "ready";
  if (ceoBlockers.length) status = "blocked";
  else if (blockers.length) status = "short";
  return { status, tree, bill: billRows, blockers, ceoBlockers, estimates: { jobTimeSeconds, jobCost: null }, have };
}

// Whether the raw stock holds one ship of a kit now: the hull, its modules,
// drones and fighters (cargo comes as far as it goes).
function kitInStock(items, kit) {
  if (!((Number(items[kit.hullTypeID]) || 0) >= 1)) return false;
  return requiredLines(kit.perShip).every((line) => (Number(items[line.typeID]) || 0) >= line.quantity);
}

// What a blocked kit misses, in words for the member list.
function missingText(entry) {
  const name = entry.name || `type ${entry.typeID}`;
  if (entry.code === BLOCKERS.NO_BLUEPRINT.code) return `no blueprint for ${name}`;
  if (entry.code === BLOCKERS.NO_SKILLED_MEMBER.code) return `no industrialist can build ${name}`;
  if (entry.code === BLOCKERS.NEEDS_INVENTION.code) return `${name} needs invention`;
  if (entry.code === BLOCKERS.NO_DATACORE_SOURCE.code) return `nobody brings ${name}`;
  if (entry.code === BLOCKERS.NO_SOURCE.code) return `${name} can't be built, only looted`;
  return entry.reason || `${name} blocked`;
}

// Whether any member can bring datacores: an industrialist with Science V
// (R&D agents, lib/jobs/research). Explorers join in a later phase.
const SCIENCE_SKILL_TYPE_ID = 3402;
const ACTIVITY_COPYING = 5;
function hasDatacoreSource(members) {
  return (Array.isArray(members) ? members : []).some((member) => member && member.career === "industrialist" &&
    (Number(member.skills && member.skills[SCIENCE_SKILL_TYPE_ID]) || 0) >= 5);
}

// Whether a plan tree holds an invention node.
function needsInvention(tree) {
  const stack = tree ? [tree] : [];
  while (stack.length) {
    const node = stack.pop();
    if (node.activity === "invention" && node.runs > 0) return true;
    for (const child of node.children || []) stack.push(child);
  }
  return false;
}

// Per type, what every invention node's attempts use (datacores and the
// decryptor), summed over the plans.
function inventionInputsOf(plans) {
  const out = {};
  for (const plan of plans || []) {
    const stack = plan && plan.tree ? [plan.tree] : [];
    while (stack.length) {
      const node = stack.pop();
      if (node.activity === "invention" && node.runs > 0) {
        for (const line of node.materials || []) {
          const typeID = toPositiveInt(line.typeID, 0);
          if (typeID) out[typeID] = (out[typeID] || 0) + toPositiveInt(line.quantity, 0) * node.runs;
        }
        const decryptor = toPositiveInt(node.decryptor, 0);
        if (decryptor) out[decryptor] = (out[decryptor] || 0) + node.runs;
      }
      for (const child of node.children || []) stack.push(child);
    }
  }
  return out;
}

// ---- the shared stock pool ----

function createPool(stock) {
  const onHand = stock.onHand || stock.items || {};
  // Goods in the hangar now but outside the kit divisions (a CEO's module in
  // division 5): the kit taker never takes them, so a ship order's own lines
  // are planned without them (planShipOrder) and the module is built.
  const outside = {};
  if (stock.kitOnHand) {
    for (const [typeID, quantity] of Object.entries(onHand)) {
      const left = (Number(quantity) || 0) - (Number(stock.kitOnHand[typeID]) || 0);
      if (left > 0) outside[typeID] = left;
    }
  }
  return {
    items: { ...(stock.items || {}) },
    // What a kit can be taken from now (no running jobs' output; the kit
    // divisions when stock knows them): a ship order is ready only from this
    // (planShipOrder takes its kit out of it).
    onHand: { ...(stock.kitOnHand || onHand) },
    outside,
    blueprints: (stock.blueprints || []).map((entry) => ({ ...entry })),
    // Who took what from the shared pool, in planning order: typeID -> [{ who,
    // qty }]. Display only (a Short row says which order or goal took the
    // hulls); nothing in planning reads it.
    takers: {},
    // Display only: the loose stacks per division and the divisions kits read.
    byFlag: stock.byFlag || null,
    kitFlags: Array.isArray(stock.kitFlags) ? stock.kitFlags.slice() : null,
  };
}

const FIRST_DIVISION_FLAG = 115;

// A short line of a kit (or ship order) for the row: what is short, who took
// the stock first, and any matching stock sitting in a division the kit does
// not read ("20 in Hangar 1 - this kit reads Hangar 3 and Hangar 4").
function shortPart(pool, kit, line, have, takenBy, name, role) {
  const part = {
    typeID: line.typeID,
    name,
    role: role || (line.typeID === kit.hullTypeID ? "hull" : "module"),
    needed: line.quantity,
    have,
    short: line.quantity - have,
    takenBy,
  };
  if (pool.byFlag && pool.kitFlags && pool.kitFlags.length) {
    const reads = new Set(pool.kitFlags);
    const elsewhere = [];
    for (const [flag, items] of Object.entries(pool.byFlag)) {
      const flagID = Number(flag);
      const qty = Number(items && items[line.typeID]) || 0;
      if (qty > 0 && !reads.has(flagID) && flagID >= FIRST_DIVISION_FLAG && flagID < FIRST_DIVISION_FLAG + 7) {
        elsewhere.push({ division: flagID - FIRST_DIVISION_FLAG + 1, qty });
      }
    }
    if (elsewhere.length) {
      part.elsewhere = elsewhere.sort((x, y) => x.division - y.division);
      part.reads = pool.kitFlags.map((flagID) => flagID - FIRST_DIVISION_FLAG + 1).filter((n) => n >= 1 && n <= 7);
    }
  }
  return part;
}

// The takers of a type so far (a copy, safe to keep on a row).
function takersOf(pool, typeID) {
  return ((pool.takers && pool.takers[typeID]) || []).map((entry) => ({ who: entry.who, qty: entry.qty }));
}

// Removes what a plan claimed: each node's inStock, and BPC runs where the
// node's blueprint is a copy.
function consume(pool, tree, who) {
  const stack = [tree];
  while (stack.length) {
    const node = stack.pop();
    // A copy node's inStock is copy runs, consumed below through its parent
    // invention node's blueprint, not items.
    if (node.inStock && !node.activity) {
      pool.items[node.typeID] = Math.max(0, (pool.items[node.typeID] || 0) - node.inStock);
      if (who && pool.takers) {
        const list = pool.takers[node.typeID] || (pool.takers[node.typeID] = []);
        const seen = list.find((entry) => entry.who === who);
        if (seen) seen.qty += node.inStock;
        else list.push({ who, qty: node.inStock });
      }
    }
    if (node.blueprint && node.blueprint.isCopy && node.runs) {
      let left = node.runs;
      for (const copy of pool.blueprints) {
        if (!left) break;
        if (copy.typeID !== node.blueprint.typeID || !copy.isCopy || !(copy.runs > 0)) continue;
        const used = Math.min(copy.runs, left);
        copy.runs -= used;
        left -= used;
      }
    }
    for (const child of node.children || []) stack.push(child);
  }
}

// ---- members ----

// The planner's members from the mod's member service: active members of the
// corp with their skills settled to now. Member rows keep skills as
// { [skillTypeID]: skill points } (playerCorpTraining), trained lazily along
// their career ladder, so each row is settled (training.settle) and read as
// levels (training.levelOf). Ladder skills come from the corp's skill plans
// and fits as typeIDs (lib/careers/corpLadders), so the stored keys are
// already typeIDs.
// The typeID of the member's active hull (LU's member row: hangar entries
// and activeHullID), or null.
function activeHullType(member) {
  const hullID = member && member.activeHullID;
  const hull = hullID && Array.isArray(member.hangar) ? member.hangar.find((entry) => entry && entry.hullID === hullID) : null;
  return hull && Number(hull.typeID) > 0 ? Number(hull.typeID) : null;
}

// readMembers.during(fn) runs async fn as one pass: what each member's skills settle to is kept until the pass
// ends, so its several reads (the plans, the industry pass, the dispatcher) settle each member once. Outside a pass
// every read settles afresh, as before.
function createMemberReader({ listMembers, training, ladders, now = Date.now }) {
  if (typeof listMembers !== "function" || !training) throw new TypeError("createMemberReader requires listMembers and training");
  // Each pass's own Map of member key -> { levels, piStep }, carried by the pass's async context (a read outside
  // every pass gets none), and gone with the pass. The key holds what a settle reads that LU Corp's own code changes
  // (career, the training's through-time, the skills trained), so a member settled or re-careered within the pass
  // is settled again.
  // The context also reaches timers and promises the pass starts (a hold's
  // timer, a receipt batch, a refresh run): those can outlive the pass, so the
  // pass marks its store ended when it settles, and an ended store counts as
  // no pass (a read then settles afresh and nothing more is kept).
  const passContext = new AsyncLocalStorage();
  const livePass = () => {
    const pass = passContext.getStore();
    return pass && !pass.ended ? pass : null;
  };
  function settledOf(member, corporationID, nowMs) {
    const pass = livePass();
    const settledNow = pass ? pass.settled : null;
    const skillsIn = member.skills || {};
    const key = `${corporationID}:${member.characterID}:${member.careerRole}:${member.trainedThroughMs}:${Object.keys(skillsIn).length}`;
    const kept = settledNow ? settledNow.get(key) : null;
    if (kept && kept.skillsIn === JSON.stringify(skillsIn)) return kept.value;
    let skills = skillsIn;
    try {
      const ladder = ladders && typeof ladders.getLadder === "function" ? ladders.getLadder(member.careerRole, corporationID) : [];
      const planFor = ladders && typeof ladders.trainingPlan === "function"
        ? (current) => ladders.trainingPlan({ ...member, corporationID }, current) : null;
      skills = training.settle(skills, member.trainedThroughMs, ladder, nowMs, planFor).skills;
    } catch (_) {
      // Unsettled points still give the levels trained so far.
    }
    const levels = {};
    for (const typeID of Object.keys(skills)) {
      const level = Number(training.levelOf(skills, typeID)) || 0;
      if (level > 0) levels[typeID] = level;
    }
    // PI phase 3: the PI step (above 0 for a PI pilot) from the settled skills.
    let piStep = 0;
    try {
      piStep = ladders && typeof ladders.piStep === "function" ? ladders.piStep({ ...member, corporationID }, skills) || 0 : 0;
    } catch (_) {
      piStep = 0;
    }
    const value = { levels, piStep };
    if (settledNow) settledNow.set(key, { skillsIn: JSON.stringify(skillsIn), value });
    return value;
  }

  // A pass inside a pass shares the outer one's Map.
  async function during(fn) {
    if (livePass()) return fn();
    const pass = { settled: new Map(), ended: false };
    try {
      return await passContext.run(pass, fn);
    } finally {
      pass.ended = true;
      pass.settled.clear();
    }
  }

  function readMembers(corporationID) {
    const nowMs = now();
    return (listMembers(corporationID) || []).map((member) => {
      const settled = settledOf(member, corporationID, nowMs);
      const levels = { ...settled.levels };
      const { piStep } = settled;
      return {
        // isPiPilot is what the work queue reads (corpLadders.isPiPilot is piStep >= 1).
        ...(piStep > 0 ? { piStep, isPiPilot: true } : {}),
        memberID: member.characterID,
        name: String(member.pilot && member.pilot.characterName || member.characterID),
        career: member.careerRole,
        // The pilot's sub (Hauler, Trader, Scientist): its work comes first.
        sub: member.subOccupation || null,
        skills: levels,
        // The member's active hull and whether it is docked at home (not
        // relocating or podded): couriers need a hold (lib/jobs/couriers).
        shipTypeID: activeHullType(member),
        docked: !(member.movement && member.movement.kind),
        homeStationID: Number(member.homeStationID) || null,
        activeHullID: member.activeHullID || null,
        // Real ships the member keeps (couriers pick the one whose holds take the package).
        hulls: (Array.isArray(member.hangar) ? member.hangar : []).filter((hull) => hull && Number(hull.itemID) > 0)
          .map((hull) => ({ hullID: hull.hullID, typeID: Number(hull.typeID) || 0, itemID: Number(hull.itemID), name: String(hull.name || ""),
            ...(hull.branchID ? { branchID: hull.branchID } : {}) })),
      };
    });
  }
  readMembers.during = during;
  return readMembers;
}

// ---- the job board for the window ----

// A compact view: counts, the first MAX_JOB_LINES batches (ready first) and
// the mineral shortfall. Kept small: the window payload is near its cap.
// Claims and open jobs are named by jobBoardView.jobName (research, copying and sale wording).

// awayName(stationID) -> the station's name when it is not the HQ, else null (step 11c).
function summarizeBoard(board, typeName, memberName = () => null, awayName = () => null) {
  const jobs = board.jobs || [];
  const ready = jobs.filter((job) => job.status === "ready");
  const waiting = jobs.filter((job) => job.status !== "ready");
  const claimed = (board.claimed || []).map((entry) => {
    const line = { name: jobBoardView.jobName(entry, typeName), runs: entry.runs, status: "claimed" };
    const who = memberName(entry.memberID);
    if (who) line.member = who;
    const away = awayName(entry.stationID);
    if (away) line.station = away;
    return line;
  });
  const open = [...ready, ...waiting].map((job) => {
    const line = { name: jobBoardView.jobName(job, typeName), runs: job.runs, status: job.status, goal: job.goalName };
    if (job.reason && job.status !== "ready") line.reason = job.reason;
    const away = awayName(job.stationID);
    if (away) line.station = away;
    return line;
  });
  return {
    ready: ready.length,
    waiting: waiting.length,
    claimed: claimed.length,
    lines: [...claimed, ...open].slice(0, MAX_JOB_LINES),
    minerals: (board.minerals || []).map((row) => ({ typeID: row.typeID, name: row.name, short: row.short })),
    materials: (board.materials || []).map((row) => ({ typeID: row.typeID, name: row.name, short: row.short })),
    components: (board.components || []).map((row) => ({ typeID: row.typeID, name: row.name, short: row.short })),
  };
}

// Step 11c: what happens at each center, from the board and the claims.
// batches: open batches (listed or claimed, not yet installed) assigned there;
// building / researching: installed jobs there, by kind; selling: 1 when the
// center is a trade hub. Refining is not counted: reprocessing intents are
// not on the board (step 11b). A batch with no station belongs to the HQ.
function addCenterWork(centersView, board, claims, hqStationID) {
  if (!centersView || !Array.isArray(centersView.list)) return;
  const work = new Map();
  const none = () => ({ batches: 0, building: 0, researching: 0 });
  const at = (stationID) => {
    const id = toPositiveInt(stationID, 0) || hqStationID;
    if (!work.has(id)) work.set(id, none());
    return work.get(id);
  };
  for (const job of board.jobs || []) at(job.stationID).batches += 1;
  for (const entry of claims) {
    if (!entry) continue;
    const row = at(entry.stationID);
    if (entry.stage !== "installed") row.batches += 1;
    else if (jobBoardView.isScienceKind(entry.kind)) row.researching += 1;
    else row.building += 1;
  }
  centersView.list = centersView.list.map((center) => ({
    ...center,
    work: { ...(work.get(center.stationID) || none()), selling: center.roles && center.roles.includes("trade") ? 1 : 0 },
  }));
}

// ---- ship orders ----

// A ship order's member has no hull it can fly: the reader says so, else the
// order's kind does.
const isGrounded = (order) => (typeof order.grounded === "boolean" ? order.grounded : GROUNDED_ORDER_KINDS.has(order.kind));

// Members with no ship first, then upgrades; each group oldest order first.
function sortShipOrders(orders) {
  return orders
    .filter((order) => order && toPositiveInt(order.characterID, 0) && order.rung)
    .map((order) => ({ ...order, characterID: toPositiveInt(order.characterID, 0) }))
    .sort((left, right) => (Number(isGrounded(right)) - Number(isGrounded(left))) ||
      ((Number(left.placedAtMs) || 0) - (Number(right.placedAtMs) || 0)) ||
      (left.characterID - right.characterID));
}

// ---- the runtime ----

function createPlanning(deps = {}) {
  const { listGoals, corpStock, staticData, readMembers, getCorporationRecord } = deps;
  if (!corpStock || typeof corpStock.read !== "function") throw new TypeError("createPlanning requires corpStock");
  if (!staticData) throw new TypeError("createPlanning requires staticData");
  if (typeof readMembers !== "function") throw new TypeError("createPlanning requires readMembers");
  if (typeof getCorporationRecord !== "function") throw new TypeError("createPlanning requires getCorporationRecord");
  const basePlan = deps.buildPlan || defaultBuildPlan;
  // (corporationID) -> { offers: bool, nearest: { stationID, name, jumps } | null }:
  // whether the HQ station runs invention, else the nearest station that
  // does (step 3, D1). Without it no NO_LAB blocker is shown.
  const inventionLab = typeof deps.inventionLab === "function" ? deps.inventionLab : null;
  // Every plan knows whether any member brings datacores (step 3): an
  // industrialist with Science V runs R&D agents (lib/jobs/research).
  // PI phase 3: lib/pi/piPlanning. A PI good is only a leaf when some PI
  // pilot can make it; computePlans sets piSourceNow for its run.
  const piPlanning = deps.pi && typeof deps.pi.begin === "function" ? deps.pi : null;
  let piSourceNow = null;
  // Decision 2 (industry blueprints plan): the blueprint types built from
  // copies this run (copyableTypes), for the planner's ME billing.
  let copyableNow = null;
  const buildPlan = (input) => basePlan({
    ...input,
    options: {
      ...(input.options || {}), datacoreSource: hasDatacoreSource(input.members), ...(piSourceNow ? { piSource: piSourceNow } : {}),
      ...(copyableNow && copyableNow.size ? {
        canCopy: (blueprintTypeID) => copyableNow.has(blueprintTypeID),
        // The original the board copies: its ME/TE is what new copies get.
        copySource: (blueprintTypeID) => copyableNow.get(blueprintTypeID) || null,
      } : {}),
    },
  });
  // (blueprintTypeID) -> eve.js's blueprint definition (activities.copying
  // and its skills). With stationOffers it says which blueprint types build
  // from copies; without either, every type builds from its original.
  const blueprintDefinition = typeof deps.blueprintDefinition === "function" ? deps.blueprintDefinition : null;
  // () -> eve.js's industry job time factor (1 / industryJobSpeedMultiplier), for
  // the board's 30-day job cap; 1 without it.
  const jobTimeFactor = typeof deps.jobTimeFactor === "function" ? deps.jobTimeFactor : () => 1;
  const sendMail = typeof deps.sendMail === "function" ? deps.sendMail : null;
  // Optional: async (blueprintTypeID, corporationID) -> { price, source } | null,
  // what buying one costs (lib/market/realMarket buyPrice at the HQ).
  const blueprintPrice = typeof deps.blueprintPrice === "function" ? deps.blueprintPrice : null;
  // corpID -> Map<blueprintTypeID, { price, source, atMs }>: per corp, since each
  // prices at its own HQ. price null: asked, no answer (asked again after an hour).
  const bpPrices = new Map();
  const pricing = new Map(); // corpID -> the pricing pass running
  // Optional: lib/jobs/blueprintFund. Ticked after each refresh, one pass per corp at a time.
  const blueprintFund = deps.blueprintFund && typeof deps.blueprintFund.tick === "function" ? deps.blueprintFund : null;
  const funding = new Set();
  const repo = deps.repo || null;
  const table = deps.table || PLANNING_TABLE;
  const now = deps.now || Date.now;
  const refreshMs = toPositiveInt(deps.refreshMs, DEFAULT_REFRESH_MS);
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  const listCorporationIDs = typeof deps.listCorporationIDs === "function" ? deps.listCorporationIDs : () => [];
  const log = deps.log || null;

  const listStockpileRungs = typeof deps.listStockpileRungs === "function" ? deps.listStockpileRungs : null;
  // (corporationID) -> [{ characterID, memberName, kind, placedAtMs, rung }]:
  // the members' open ship orders (lib/lu/playerCorpMemberShips).
  const listShipOrders = typeof deps.listShipOrders === "function" ? deps.listShipOrders : null;
  // Corp selling v2, V-9: (corporationID) -> [{ goalID, name, items: {
  // [typeID]: quantity } }], the sale material goals (lib/market/saleGoals).
  // Planned last, each input a "deliver" line with source "sale"; the board
  // carries saleHeld (their amounts by type) and saleNeeds (what each still
  // lacks, for reprocessing).
  const listSaleGoals = typeof deps.listSaleGoals === "function" ? deps.listSaleGoals : null;
  // lib/jobs/reservations; without it the board lists jobs nobody can claim.
  const reservations = deps.reservations || null;
  // lib/jobs/divisions; without it the layout is not shown or settable.
  const divisions = deps.divisions || null;
  // Optional: jobs/walletLayout (which corp wallet each function pays from).
  const walletLayout = deps.walletLayout || null;
  // Optional: jobs/blockedNotices (#623: mails the CEO when corp jobs are blocked).
  const blockedNotices = deps.blockedNotices || null;
  // lib/jobs/wages; without it no wage is shown or settable.
  const wages = deps.wages || null;
  // lib/jobs/surplusSales; without it no wallet floor is shown or settable.
  const surplus = deps.surplus || null;
  // lib/explore/exploreSettings; without it no explorer range is shown or settable.
  const exploreSettings = deps.exploreSettings || null;
  // missions/combatMissionSettings (b34): the CEO's combat mission range and top level; without it none is shown or settable.
  const combatMissionSettings = deps.combatMissionSettings || null;
  // C97: how the corp's haulers fly (playerCorpHaulRoutes); without it no such setting is shown.
  const haulRoutes = deps.haulRoutes || null;
  // lib/centers/operationCenters; without it no centers are shown or settable.
  const centers = deps.centers || null;
  // lib/jobs/plannerDeliveries (step 8a): the planner sees every office, covers
  // short plan lines from stock at other offices with urgent deliveries and
  // sends volume and aged small stacks to the HQ. Without it only the HQ counts.
  const deliveries = deps.deliveries || null;
  const stationName = typeof deps.stationName === "function" ? deps.stationName : (stationID) => `station ${stationID}`;
  // awayName for summarizeBoard / jobBoardView (step 11c). Built here, not in
  // computePlans, so a board keeping it does not keep that call's scope alive.
  const awayNameFor = (hqStationID) => (stationID) => {
    const id = toPositiveInt(stationID, 0);
    return id && id !== hqStationID ? stationName(id) : null;
  };
  // Step 11a (industry centers): (corporationID, role) -> [{ stationID, isHQ }]
  // the hubs for "manufacturing" or "research" (lib/centers/industryHubs); the
  // HQ alone when the CEO set none. (corporationID, stationID, blueprintTypeID,
  // runs, blueprintItemID) -> ISK or null: eve.js's job cost there; (stationID, activityID) ->
  // whether the station offers the activity. Without hubs nothing changes.
  const industryHubs = typeof deps.industryHubs === "function" ? deps.industryHubs : null;
  const jobCost = typeof deps.jobCost === "function" ? deps.jobCost : null;
  const stationOffers = typeof deps.stationOffers === "function" ? deps.stationOffers : null;
  // corporationID -> { [jobKey]: stationID } the stations chosen for batches
  // (saved at /batchStations/<corp> as entries so keys never become paths).
  const stationChoices = new Map();
  // lib/centers/basePlacement: where miners and combat pilots are based; adds
  // placements and counts to the centers payload and its blockers to the CEO's.
  const placements = deps.placements || null;
  // lib/centers/proposals (step 10): where to open the next office and why,
  // evaluated once per refresh after the bottleneck. Never a blocker or a mail.
  const proposals = deps.proposals && typeof deps.proposals.evaluate === "function" ? deps.proposals : null;
  // (corporationID) called after a center, floor or removal call succeeds, so
  // pilots are placed again and the ones whose base changed move.
  const onCentersChanged = typeof deps.onCentersChanged === "function" ? deps.onCentersChanged : null;
  // (corporationID) -> [{ typeID, quantity }]: ammo kept on hand, the last
  // seven days of what members burn (lib/jobs/ammoUse). Planned after the stockpile.
  const ammoTargets = typeof deps.ammoTargets === "function" ? deps.ammoTargets : null;
  // (corporationID) -> [{ name, reason }]: batches whose install just failed
  // (lib/jobs/industryWorker), shown with the jobs.
  const jobFailures = typeof deps.jobFailures === "function" ? deps.jobFailures : null;
  // (corporationID) -> { couriers, research } | null: members' hauling and R&D
  // (lib/jobs/couriers, lib/jobs/research), read fresh on every describe.
  const corpWork = typeof deps.corpWork === "function" ? deps.corpWork : null;
  // (corporationID) -> promise, awaited before refreshAsync works
  // the plans out (wiring.js warms the ore of the mining bases' areas).
  const beforeRefresh = typeof deps.beforeRefresh === "function" ? deps.beforeRefresh : null;
  // Yields the thread when the slice has run long (pace.js); tests inject one.
  const pace = typeof deps.pace === "function" ? deps.pace : sharedPace;
  const cache = new Map();
  // corporationID -> the job board from the last refresh (lib/jobs/jobBoard).
  const boards = new Map();
  // corporationID -> Map<hullTypeID, { inStockNow, missing: [text] }>, built
  // with the cached plans; the upgrade gate only reads it.
  const kitVerdicts = new Map();
  // corporationID -> Map<characterID, { ready, status, reason, hullTypeID }>
  // from the last refresh: what the members' ship orders can take now.
  const orderVerdicts = new Map();
  const sparesByCorp = new Map();
  const piWeeksByCorp = new Map();
  const announced = new Map();
  const known = new Set();
  let timer = null;

  function warn(message) {
    if (log) log.warn(`[planner] ${message}`);
  }

  function typeName(typeID) {
    if (!typeID) return null;
    try {
      const type = staticData.getType(typeID);
      return (type && type.name) || null;
    } catch (_) {
      return null;
    }
  }

  // ---- blueprints to buy (2026-11-12) ----

  function pricesOf(corporationID) {
    if (!bpPrices.has(corporationID)) bpPrices.set(corporationID, new Map());
    return bpPrices.get(corporationID);
  }

  function emptyBlueprints() {
    return { items: [], total: 0, unpriced: 0 };
  }

  // The missing blueprints from the corp's CEO blockers, components first,
  // then the most goals waiting, then the cheapest (unpriced last):
  // { items: [{ blueprintTypeID, name, productTypeID, productName, component, goals, price, source }], total, unpriced }.
  function blueprintsToBuy(ceoBlockers, corporationID) {
    const prices = pricesOf(corporationID);
    const byType = new Map();
    for (const entry of ceoBlockers || []) {
      if (entry.code !== BLOCKERS.NO_BLUEPRINT.code || !entry.blueprintTypeID) continue;
      const known = byType.get(entry.blueprintTypeID);
      if (known) {
        known.component = known.component || Boolean(entry.component);
        for (const goal of entry.goals || []) if (!known.goals.includes(goal)) known.goals.push(goal);
        continue;
      }
      const price = prices.get(entry.blueprintTypeID) || null;
      byType.set(entry.blueprintTypeID, {
        blueprintTypeID: entry.blueprintTypeID,
        name: typeName(entry.blueprintTypeID) || `${entry.name || `type ${entry.typeID}`} Blueprint`,
        productTypeID: entry.typeID,
        productName: entry.name || null,
        component: Boolean(entry.component),
        goals: [...(entry.goals || [])],
        price: price && price.price ? price.price : null,
        source: price && price.price ? price.source : null,
      });
    }
    const items = [...byType.values()].sort((a, b) => (Number(b.component) - Number(a.component)) ||
      (b.goals.length - a.goals.length) ||
      ((a.price === null ? Infinity : a.price) - (b.price === null ? Infinity : b.price)) ||
      (a.blueprintTypeID - b.blueprintTypeID));
    const total = Math.round(items.reduce((sum, item) => sum + (item.price || 0), 0));
    return { items, total, unpriced: items.filter((item) => item.price === null).length };
  }

  // Prices what the cached plans miss (or priced over an hour ago), then
  // updates the cached list. One pass per corp at a time: a call while one
  // runs gets that pass.
  function priceBlueprints(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (pricing.has(corpID)) return pricing.get(corpID);
    const plans = cache.get(corpID);
    if (!blueprintPrice || !plans) return Promise.resolve();
    const prices = pricesOf(corpID);
    const stale = (plans.blueprints ? plans.blueprints.items : []).map((item) => item.blueprintTypeID)
      .filter((typeID) => !prices.has(typeID) || now() - prices.get(typeID).atMs >= BLUEPRINT_PRICE_MS);
    if (!stale.length) return Promise.resolve();
    const pass = (async () => {
      for (const typeID of stale) {
        let answer = null;
        try {
          answer = await blueprintPrice(typeID, corpID);
        } catch (error) {
          warn(`blueprint ${typeID} not priced corp=${corpID}: ${error.message}`);
          continue; // not recorded: the next refresh asks again
        }
        // No price is recorded too, so an unpriceable blueprint is not asked every refresh.
        const priced = answer && Number(answer.price) > 0;
        prices.set(typeID, { price: priced ? Number(answer.price) : null, source: priced ? answer.source || null : null, atMs: now() });
      }
      const current = cache.get(corpID);
      if (current) {
        current.blueprints = blueprintsToBuy(current.ceoBlockers, corpID);
        if (blueprintFund) {
          try {
            current.blueprintFund = blueprintFund.describe(corpID, current.blueprints);
          } catch (error) {
            warn(`blueprint fund unreadable corp=${corpID}: ${error.message}`);
          }
        }
      }
    })().finally(() => pricing.delete(corpID));
    pricing.set(corpID, pass);
    return pass;
  }

  // ---- announced blockers ----

  function loadAnnounced(corporationID) {
    if (announced.has(corporationID)) return announced.get(corporationID);
    let keys = [];
    if (repo) {
      try {
        const result = repo.read(table, `/announced/${corporationID}`);
        if (result && result.success === true && result.data && Array.isArray(result.data.keys)) keys = result.data.keys.map(String);
      } catch (error) {
        warn(`announced blockers unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    const set = new Set(keys);
    announced.set(corporationID, set);
    return set;
  }

  function saveAnnounced(corporationID, set) {
    const previous = announced.get(corporationID);
    announced.set(corporationID, set);
    if (previous && previous.size === set.size && [...set].every((key) => previous.has(key))) return;
    if (!repo) return;
    try {
      repo.write(table, `/announced/${corporationID}`, { keys: [...set].sort(), updatedAtMs: now() });
    } catch (error) {
      warn(`announced blockers not saved corp=${corporationID}: ${error.message}`);
    }
  }

  // ", about 12,000,000 ISK on the market" for a missing blueprint already priced.
  function blueprintPriceText(entry, corporationID) {
    const known = entry.code === BLOCKERS.NO_BLUEPRINT.code && entry.blueprintTypeID ? pricesOf(corporationID).get(entry.blueprintTypeID) : null;
    if (!known || !known.price) return "";
    const where = { market: "on the market", history: "by recent trades", catalog: "by the catalog price" }[known.source] || "";
    return `; blueprint about ${Math.round(known.price).toLocaleString("en-US")} ISK${where ? ` ${where}` : ""}`;
  }

  function buildBlockerMail(corporation, fresh, corporationID) {
    const count = fresh.length;
    const title = `${count} new blocker${count === 1 ? "" : "s"} on corporation projects`;
    const lines = fresh.map((entry) =>
      `${escapeMailText(entry.name || `type ${entry.typeID}`)}${entry.sentence === true ? " " : ": "}${escapeMailText(entry.reason || entry.code)}` +
      (entry.goals.length ? ` (projects: ${entry.goals.map(escapeMailText).join(", ")})` : "") + blueprintPriceText(entry, corporationID));
    const body = [
      `Your members cannot work on ${escapeMailText(corporation.corporationName || "the corporation")}'s projects until ${count === 1 ? "this is" : "these are"} sorted out:`,
      "",
      ...lines,
      "",
      "See LU Command, Corp window, Plans.",
    ].join("<br>");
    return { title, body };
  }

  function announce(corporationID, ceoBlockers) {
    const previous = loadAnnounced(corporationID);
    const current = new Set(ceoBlockers.map(blockerKey));
    const fresh = ceoBlockers.filter((entry) => !previous.has(blockerKey(entry)));
    if (!fresh.length) {
      saveAnnounced(corporationID, current);
      return;
    }
    let corporation = null;
    try {
      corporation = getCorporationRecord(corporationID);
    } catch (_) {
      corporation = null;
    }
    const ceoID = toPositiveInt(corporation && corporation.ceoID, 0);
    if (!ceoID || !sendMail) {
      saveAnnounced(corporationID, current);
      return;
    }
    let sent;
    try {
      const { title, body } = buildBlockerMail(corporation, fresh, corporationID);
      sent = sendMail({ corporationID, ceoID, title, body });
    } catch (error) {
      sent = { success: false, errorMsg: error.message };
    }
    if (sent && sent.success === false) {
      warn(`CEO not told of new blockers corp=${corporationID}: ${sent.errorMsg}`);
      // Keep the unsent ones out of the set so the next refresh retries.
      const kept = new Set([...current].filter((key) => previous.has(key)));
      saveAnnounced(corporationID, kept);
      return;
    }
    saveAnnounced(corporationID, current);
  }

  // ---- the stockpile's spare count ----

  function getStockpileSpares(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (sparesByCorp.has(corpID)) return sparesByCorp.get(corpID);
    let spares = DEFAULT_SPARES;
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/stockpile/${corpID}`);
        const stored = result && result.success === true && result.data ? normaliseSpares(result.data.spares) : null;
        if (stored !== null) spares = stored;
      } catch (error) {
        warn(`stockpile spares unreadable corp=${corpID}: ${error.message}`);
      }
    }
    sparesByCorp.set(corpID, spares);
    return spares;
  }

  // The CEO's spare hulls per rung (0 turns the stockpile off). Set from the
  // LU Corp window's Settings page through the SetStockpileSpares command.
  function setStockpileSpares(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    }
    const spares = normaliseSpares(request.spares);
    if (spares === null) return { success: false, errorMsg: "PLAYER_CORP_STOCKPILE_SPARES_INVALID" };
    if (repo) {
      try {
        const written = repo.write(table, `/stockpile/${corpID}`, { spares, updatedAtMs: now() });
        if (written && written.success === false) warn(`stockpile spares not saved corp=${corpID}: ${written.errorMsg}`);
      } catch (error) {
        warn(`stockpile spares not saved corp=${corpID}: ${error.message}`);
      }
    }
    sparesByCorp.set(corpID, spares);
    cache.delete(corpID);
    return { success: true, data: { spares } };
  }

  // ---- the copy goals (Copying tab, owner 2 Dec) ----

  const copyGoalsByCorp = new Map();

  // The CEO's stored copy goals: [{ stationID, blueprintTypeID, goal }], 0
  // entries included (they switch a default goal off). readOk is false when the
  // store could not be read: the goals are then unknown, never "none" (a []
  // cached from a failed read would drop the other goals on the next write).
  function readCopyGoals(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (copyGoalsByCorp.has(corpID)) return { goals: copyGoalsByCorp.get(corpID), readOk: true };
    if (!repo || !corpID) return { goals: [], readOk: true };
    let goals = [];
    try {
      const result = repo.read(table, `/copyGoals/${corpID}`);
      if (result && result.success === true) {
        goals = result.data ? normaliseCopyGoals(result.data) : [];
      } else if (result && result.errorMsg && result.errorMsg !== "ENTRY_NOT_FOUND" && result.errorMsg !== "TABLE_NOT_FOUND") {
        // A missing row or a not-yet-opened table is an empty store (the repo
        // opens a table on its first write); any other failure is unknown.
        return { goals, readOk: false };
      }
    } catch (error) {
      warn(`copy goals unreadable corp=${corpID}: ${error.message}`);
      return { goals, readOk: false };
    }
    copyGoalsByCorp.set(corpID, goals);
    return { goals, readOk: true };
  }

  function getCopyGoals(corporationID) {
    return readCopyGoals(corporationID).goals;
  }

  // Whether an industrialist of the corp has the copying skills a type needs.
  // The builds' copies use copyableTypes' gate, which also needs a station
  // that manufactures; a research-only center can still copy for a goal.
  function copySkillsInCorp(facts, members) {
    const skills = facts && Array.isArray(facts.skills) ? facts.skills : [];
    if (!skills.length) return true;
    return (Array.isArray(members) ? members : []).some((member) => member && member.career === "industrialist" &&
      skills.every((skill) => (Number((member.skills || {})[skill.typeID]) || 0) >= skill.level));
  }

  // copyFactsOf plus the product and the name a goal copy's row and job show.
  function copyGoalFacts(blueprintTypeID) {
    if (!blueprintDefinition) return null;
    let definition = null;
    try {
      definition = blueprintDefinition(blueprintTypeID);
    } catch (_) {
      return null;
    }
    if (!definition) return null;
    const productTypeID = toPositiveInt(definition.productTypeID, 0);
    return {
      ...copyFactsOf(definition, productTypeID),
      productTypeID,
      name: typeName(productTypeID) || typeName(blueprintTypeID),
    };
  }

  // The CEO's goal for one blueprint type at one research center: 1..10, or 0
  // to switch copying off at that center (the builds' own copies still run).
  // Set from the Copying tab through the SetCopyGoal command; stored at
  // /copyGoals/<corpID>.
  function setCopyGoal(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    }
    const stationID = toPositiveInt(request.stationID, 0);
    const blueprintTypeID = toPositiveInt(request.blueprintTypeID, 0);
    const goal = normaliseCopyGoal(request.goal);
    if (goal === null) return { success: false, errorMsg: "PLAYER_CORP_COPY_GOAL_INVALID" };
    // The goal's center must be one of the corp's research hubs.
    let research = [];
    try {
      research = industryHubs ? industryHubs(corpID, "research") || [] : [];
    } catch (_) {
      research = [];
    }
    if (!research.some((hub) => toPositiveInt(hub && hub.stationID, 0) === stationID)) {
      return { success: false, errorMsg: "PLAYER_CORP_COPY_STATION_INVALID" };
    }
    const facts = blueprintTypeID ? copyGoalFacts(blueprintTypeID) : null;
    if (!facts || !facts.canCopy) return { success: false, errorMsg: "PLAYER_CORP_COPY_TYPE_INVALID" };
    // The store's other goals are part of this write, so a failed read refuses
    // it (a read-modify-write of [] would drop the CEO's other goals).
    const read = readCopyGoals(corpID);
    if (!read.readOk) return { success: false, errorMsg: "PLAYER_CORP_COPY_GOALS_UNREADABLE" };
    const goals = read.goals.filter((entry) => entry.stationID !== stationID || entry.blueprintTypeID !== blueprintTypeID);
    // 0 is the CEO's off switch and is stored like any other goal: dropping
    // the entry would let DEFAULT_COPY_GOAL re-apply at the next refresh.
    goals.push({ stationID, blueprintTypeID, goal });
    goals.sort((a, b) => (a.stationID - b.stationID) || (a.blueprintTypeID - b.blueprintTypeID));
    if (repo) {
      try {
        const written = repo.write(table, `/copyGoals/${corpID}`, { goals, updatedAtMs: now() });
        if (written && written.success === false) warn(`copy goals not saved corp=${corpID}: ${written.errorMsg}`);
      } catch (error) {
        warn(`copy goals not saved corp=${corpID}: ${error.message}`);
      }
    }
    copyGoalsByCorp.set(corpID, goals);
    cache.delete(corpID);
    // The Copying tab reads the cached board: show the new goal at once, not
    // at the next plan refresh (the goal's job follows with that refresh).
    refreshCopyGoalsView(corpID);
    return { success: true, data: { stationID, blueprintTypeID, goal } };
  }

  // The goals the job board works to: each research center's copyable
  // blueprint originals, the CEO's stored goal or DEFAULT_COPY_GOAL. A type
  // nobody can copy is left out (no goal job is possible).
  function copyGoalTargets(corporationID, stock, stationStocks, hubSetup, members) {
    if (!stock || stock.note) return [];
    const stated = new Map(getCopyGoals(corporationID).map((entry) => [`${entry.stationID}:${entry.blueprintTypeID}`, entry.goal]));
    const hubs = hubSetup && Array.isArray(hubSetup.research) && hubSetup.research.length
      ? hubSetup.research.map((id) => ({ stationID: id }))
      : [{ stationID: toPositiveInt(stock.stationID, 0) }];
    const targets = new Map();
    for (const hub of hubs) {
      const stationID = toPositiveInt(hub && hub.stationID, 0);
      if (!stationID) continue;
      let offered = true;
      if (typeof stationOffers === "function") {
        try {
          offered = Boolean(stationOffers(stationID, ACTIVITY_COPYING));
        } catch (_) {
          offered = false;
        }
      }
      if (!offered) continue;
      const blueprints = stationStocks ? ((stationStocks.get(stationID) || {}).blueprints || []) : (stock.blueprints || []);
      for (const entry of blueprints) {
        if (!entry || entry.isCopy) continue;
        const typeID = toPositiveInt(entry.typeID, 0);
        if (!typeID || targets.has(`${stationID}:${typeID}`)) continue;
        const facts = copyGoalFacts(typeID);
        if (!facts || !facts.canCopy || !copySkillsInCorp(facts, members)) continue;
        const key = `${stationID}:${typeID}`;
        targets.set(key, { stationID, blueprintTypeID: typeID, goal: stated.has(key) ? stated.get(key) : DEFAULT_COPY_GOAL });
      }
    }
    return [...targets.values()].sort((a, b) => (a.stationID - b.stationID) || (a.blueprintTypeID - b.blueprintTypeID));
  }

  // The Copying tab's rows, from the board the last refresh cached (no stock
  // read here): one row per blueprint original in a research center, HQ
  // first. copies/coming follow the owner's corp-wide pile
  // (blueprintCopies.copiesInCorp): every BPC the corp holds anywhere plus the
  // copies the type's copy jobs are making, not only this center's.
  function copyGoalsView(corporationID, { board, stock, boardBlueprints, members }) {
    const stored = new Map(getCopyGoals(corporationID).map((entry) => [`${entry.stationID}:${entry.blueprintTypeID}`, entry.goal]));
    let hubs = [];
    try {
      hubs = industryHubs ? industryHubs(corporationID, "research") || [] : [];
    } catch (_) {
      hubs = [];
    }
    if (!hubs.length) hubs = [{ stationID: toPositiveInt(stock && stock.stationID, 0), isHQ: true, stationName: null }];
    const claims = reservations ? reservations.list(corporationID) : [];
    // The copies a copy job will still make at that center: a claim not
    // installed yet (an installed one's copies are the board's incoming
    // entries) plus a ready board job nobody claimed yet.
    const claimedKeys = new Set(claims.filter((entry) => entry && entry.stage !== "installed").map((entry) => String(entry.key)));
    const copyJobs = [
      ...claims.filter((entry) => entry && entry.stage !== "installed" && toPositiveInt(entry.activityID, 0) === ACTIVITY_COPYING),
      ...((board && board.jobs) || []).filter((job) => toPositiveInt(job && job.activityID, 0) === ACTIVITY_COPYING && job.status === "ready" &&
        !claimedKeys.has(String(job.key))),
    ];
    // The shortfall copies the row names stay named at every stage of their
    // claim (listed, claimed, installed: the flag is saved on the claim), and
    // an unclaimed shortfall job on the board counts once (final review 91 F2:
    // a copy runs for hours, so most of that time used to show plain "Goal
    // reached"). The pile (copyJobs) still skips installed claims: their
    // copies are the board's incoming entries and are counted there.
    const shortfallJobs = [
      ...claims.filter((entry) => entry && entry.exception && toPositiveInt(entry.activityID, 0) === ACTIVITY_COPYING),
      ...((board && board.jobs) || []).filter((job) => job && job.exception && toPositiveInt(job.activityID, 0) === ACTIVITY_COPYING &&
        job.status === "ready" && !claimedKeys.has(String(job.key))),
    ];
    // The board's blueprint list (the deriveBoard result has none: the runtime
    // attaches it), each with the office it sits in.
    const allBlueprints = boardBlueprints || [];
    const centers = [];
    for (const hub of hubs) {
      const stationID = toPositiveInt(hub && hub.stationID, 0);
      if (!stationID) continue;
      const blueprints = allBlueprints.filter((entry) => !toPositiveInt(entry && entry.stationID, 0) || toPositiveInt(entry.stationID, 0) === stationID);
      const byType = new Map();
      for (const entry of blueprints) {
        if (!entry || entry.isCopy) continue;
        const typeID = toPositiveInt(entry.typeID, 0);
        if (!typeID) continue;
        if (!byType.has(typeID)) byType.set(typeID, []);
        byType.get(typeID).push(entry);
      }
      const rows = [];
      for (const [typeID, originals] of byType) {
        const facts = copyGoalFacts(typeID);
        let offered = true;
        if (typeof stationOffers === "function") {
          try {
            offered = Boolean(stationOffers(stationID, ACTIVITY_COPYING));
          } catch (_) {
            offered = false;
          }
        }
        const copyable = Boolean(facts && facts.canCopy && offered && copySkillsInCorp(facts, members));
        const key = `${stationID}:${typeID}`;
        const goal = stored.has(key) ? stored.get(key) : (copyable ? DEFAULT_COPY_GOAL : 0);
        // Owner rule (7 Dec): the goal is met by the corp's copies anywhere,
        // not by this center's alone, so every row shows the same corp count.
        const pile = copiesInCorp({ blueprints: allBlueprints, jobs: copyJobs, blueprintTypeID: typeID });
        const held = allBlueprints.filter((entry) => entry && entry.isCopy && toPositiveInt(entry.typeID, 0) === typeID &&
          toPositiveInt(entry.itemID, 0)).length;
        const goalJobs = [...((board && board.jobs) || []), ...claims].some((entry) => entry && entry.copyGoal &&
          toPositiveInt(entry.copyGoal.stationID, 0) === stationID && toPositiveInt(entry.copyGoal.blueprintTypeID, 0) === typeID);
        // Owner rule (8 Dec): a build-shortfall copy past the cap is its own
        // hint, and a pile the builds cannot reach says where it is and where
        // it cannot be used (jobBoard copyBlocked).
        const jobTypeOf = (entry) => toPositiveInt(entry && entry.blueprintTypeID, 0) ||
          toPositiveInt(entry && entry.blueprint && entry.blueprint.typeID, 0);
        const shortfall = shortfallJobs.filter((entry) => jobTypeOf(entry) === typeID &&
          (!toPositiveInt(entry.stationID, 0) || toPositiveInt(entry.stationID, 0) === stationID))
          .reduce((sum, entry) => sum + Math.max(1, toPositiveInt(entry.runs, 1)), 0);
        const blocked = ((board && board.copyBlocked) || []).find((entry) => toPositiveInt(entry && entry.blueprintTypeID, 0) === typeID);
        const freeOriginal = originals.some((entry) => !entry.inJob);
        let state = "Waiting";
        if (!copyable) state = "Cannot copy";
        else if (goal <= 0) state = "Off";
        else if (goalJobs) state = "Working";
        else if (pile >= goal) state = "Goal reached";
        else if (!freeOriginal) state = "Original busy";
        if (blocked && copyable && goal > 0) {
          if (blocked.originalBusy) {
            // A center that both researches and manufactures exists, but no
            // free original: the row gives that reason, not "Goal reached"
            // (final review 91 F-RV2-1).
            state = "Original busy";
          } else {
            const center = stationName(toPositiveInt(blocked.centerStationID, 0)) || "another center";
            const hub = stationName(toPositiveInt(blocked.hubStationID, 0)) || "the build hub";
            state = `${blocked.copies} copies at ${center} cannot be used at ${hub}`;
          }
        } else if (shortfall > 0 && state === "Goal reached") {
          state = `Goal reached; ${shortfall} cop${shortfall === 1 ? "y" : "ies"} for a build shortfall coming`;
        }
        const best = originals.slice().sort((a, b) => ((Number(b.materialEfficiency) || 0) - (Number(a.materialEfficiency) || 0)) ||
          ((Number(b.timeEfficiency) || 0) - (Number(a.timeEfficiency) || 0)))[0] || {};
        rows.push({
          stationID, blueprintTypeID: typeID,
          name: facts && facts.name ? `${facts.name} blueprint` : (typeName(typeID) || `Blueprint ${typeID}`),
          me: Number(best.materialEfficiency) || 0, te: Number(best.timeEfficiency) || 0,
          originals: originals.length, copies: held, coming: Math.max(0, pile - held),
          goal: goal > 0 ? goal : 0, copyable, state,
        });
      }
      if (!rows.length) continue;
      const name = (hub && hub.stationName) || (stationID ? stationName(stationID) : "");
      centers.push({
        stationID,
        title: `${hub && hub.isHQ ? "HQ" : "Research center"}${name ? ` - ${name}` : ""}`,
        name: name || null,
        rows,
      });
    }
    return { cap: MAX_COPIES_PER_BLUEPRINT, maxGoal: MAX_COPY_GOAL, hint: COPY_GOALS_HINT, centers };
  }

  // Rebuilds the cached board's Copying rows after a set (the window reads
  // them from describeCopyGoals, so the new goal shows without a refresh). The
  // board's jobs keep the refresh's reading: a new goal job comes with the
  // next plan refresh, not here.
  function refreshCopyGoalsView(corpID) {
    const board = boards.get(corpID);
    if (!board) return;
    try {
      board.copyGoals = copyGoalsView(corpID, {
        board, stock: { stationID: board.hqStationID }, boardBlueprints: board.blueprints || [], members: readMembers(corpID) || [],
      });
    } catch (error) {
      warn(`copy goals view not refreshed corp=${corpID}: ${error.message}`);
    }
  }

  // The Copying tab's data from the cached board (null until a refresh with a
  // board: the window says "made with the next plan refresh").
  function describeCopyGoals(corporationID) {
    const board = boards.get(toPositiveInt(corporationID, 0));
    return (board && board.copyGoals) || null;
  }

  // ---- weeks of PI surplus (PI phase 3) ----

  function getPiSurplusWeeks(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (piWeeksByCorp.has(corpID)) return piWeeksByCorp.get(corpID);
    let weeks = DEFAULT_PI_SURPLUS_WEEKS;
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/piSurplusWeeks/${corpID}`);
        const stored = result && result.success === true && result.data ? normalisePiWeeks(result.data.weeks) : null;
        if (stored !== null) weeks = stored;
      } catch (error) {
        warn(`PI surplus weeks unreadable corp=${corpID}: ${error.message}`);
      }
    }
    piWeeksByCorp.set(corpID, weeks);
    return weeks;
  }

  // The CEO's weeks of what the PI pilots make that the corp keeps on hand
  // (0 keeps none). Set from the LU Corp window's Settings page.
  function setPiSurplusWeeks(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    }
    const weeks = normalisePiWeeks(request.weeks);
    if (weeks === null) return { success: false, errorMsg: "PLAYER_CORP_PI_WEEKS_INVALID" };
    if (repo) {
      try {
        const written = repo.write(table, `/piSurplusWeeks/${corpID}`, { weeks, updatedAtMs: now() });
        if (written && written.success === false) warn(`PI surplus weeks not saved corp=${corpID}: ${written.errorMsg}`);
      } catch (error) {
        warn(`PI surplus weeks not saved corp=${corpID}: ${error.message}`);
      }
    }
    piWeeksByCorp.set(corpID, weeks);
    cache.delete(corpID);
    return { success: true, data: { weeks } };
  }

  // ladders.setUpgradeGate: a member may move up to a rung's hull when the
  // corp has the hull and its fit in stock now, or the stockpile plan for that
  // kit has no CEO-only blocker (the corp can produce it). Reads only what the
  // last refresh cached; with nothing cached for the kit (no refresh yet, or
  // the stockpile off) it allows, as before the planner. A refusal is
  // { allowed: false, reason: "CORP_CANNOT_SUPPLY", detail: "no blueprint for X; ..." }.
  function upgradeGate(request = {}) {
    const verdicts = kitVerdicts.get(toPositiveInt(request.corporationID, 0));
    const rung = request.rung || {};
    const kit = verdicts ? verdicts.get(kitIDOf(rung)) : null;
    if (!kit || kit.inStockNow || !kit.missing.length) return { allowed: true, reason: null };
    // The code the member list knows; the words name what is missing.
    return { allowed: false, reason: "CORP_CANNOT_SUPPLY", detail: kit.missing.join("; ") };
  }

  // ---- industry hubs (step 11a) ----

  // { manufacturing: [stationID], research: [stationID], stations: [stationID]
  // (the HQ first, then the other hubs) } when any hub is away from the HQ,
  // else null: the corp then runs at the HQ exactly as before.
  function hubSetupOf(corporationID, hqStationID) {
    if (!industryHubs || !hqStationID) return null;
    let manufacturing = [];
    let research = [];
    try {
      manufacturing = industryHubs(corporationID, "manufacturing") || [];
      research = industryHubs(corporationID, "research") || [];
    } catch (error) {
      warn(`industry hubs unreadable corp=${corporationID}: ${error.message}`);
      return null;
    }
    if (![...manufacturing, ...research].some((hub) => !hub.isHQ)) return null;
    const idsOf = (list) => list.map((hub) => toPositiveInt(hub.stationID, 0)).filter(Boolean);
    const stations = [hqStationID];
    for (const id of [...idsOf(manufacturing), ...idsOf(research)]) if (!stations.includes(id)) stations.push(id);
    return { manufacturing: idsOf(manufacturing), research: idsOf(research), stations };
  }

  // Step 11b: whether a refining center is away from the HQ.
  function refiningAway(corporationID) {
    if (!industryHubs) return false;
    try {
      return (industryHubs(corporationID, "refining") || []).some((hub) => !hub.isHQ);
    } catch (_) {
      return false;
    }
  }

  function loadStationChoices(corporationID) {
    if (stationChoices.has(corporationID)) return stationChoices.get(corporationID);
    const map = {};
    if (repo) {
      try {
        const result = repo.read(table, `/batchStations/${corporationID}`);
        const entries = result && result.success && result.data && Array.isArray(result.data.entries) ? result.data.entries : [];
        for (const entry of entries) if (Array.isArray(entry) && entry[0]) map[String(entry[0])] = toPositiveInt(entry[1], 0);
      } catch (error) {
        warn(`batch stations unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    stationChoices.set(corporationID, map);
    return map;
  }

  function saveStationChoices(corporationID, chosen) {
    const before = loadStationChoices(corporationID);
    const keys = Object.keys(chosen).sort();
    if (keys.length === Object.keys(before).length && keys.every((key) => before[key] === chosen[key])) return;
    stationChoices.set(corporationID, { ...chosen });
    if (!repo) return;
    try {
      repo.write(table, `/batchStations/${corporationID}`, { entries: keys.map((key) => [key, chosen[key]]) });
    } catch (error) {
      warn(`batch stations not saved corp=${corporationID}: ${error.message}`);
    }
  }

  // ---- the job board ----

  // The board from the last refresh, or null.
  function getBoard(corporationID) {
    return boards.get(toPositiveInt(corporationID, 0)) || null;
  }

  // The whole board for the window's Jobs tab, grouped and paged (lib/jobs/jobBoardView).
  // options: { status, offset, limit }. Null when the corp has no board yet.
  function describeJobBoard(corporationID, options = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const board = boards.get(corpID);
    if (!board) return null;
    const names = board.memberNames || new Map();
    return jobBoardView.describeJobBoard({
      board,
      plans: cache.get(corpID) || null,
      typeName,
      memberName: (memberID) => names.get(toPositiveInt(memberID, 0)) || null,
      awayName: awayNameFor(board.hqStationID),
      status: options.status,
      offset: options.offset,
      limit: options.limit,
    });
  }

  // A member claims one READY batch: the corp is re-planned first, so the
  // claim is checked against stock and reservations as they are now.
  function claimJob(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    if (!reservations) return { success: false, errorMsg: "JOB_RESERVATIONS_OFF" };
    refresh(corpID);
    const board = boards.get(corpID);
    if (!board) return { success: false, errorMsg: "JOB_BOARD_UNAVAILABLE" };
    const job = board.jobs.find((entry) => entry.key === request.jobKey);
    if (!job) return { success: false, errorMsg: "JOB_NOT_FOUND" };
    if (movedFrom(request, job)) return { success: false, errorMsg: "JOB_MOVED" };
    // heldBy, standAt: a claim made on a work trip's arrival (lib/members/workTrips).
    const claimed = reservations.claim({ corporationID: corpID, job, memberID: request.memberID, board, heldBy: request.heldBy || null, standAt: request.standAt || 0 });
    if (claimed.success) refresh(corpID);
    return claimed;
  }

  // expectStationID: the station a work trip flew to install the batch at
  // (industry blueprints plan); a batch the board moved since is not claimed.
  // A board with no stations (no hub away from the HQ, or a hub read that
  // failed) names none (0): no move can be told, so none is.
  function movedFrom(request, job) {
    const was = toPositiveInt(request.expectStationID, 0);
    const current = toPositiveInt(job.stationID, 0);
    return Boolean(was && current && was !== current);
  }

  // claimJob over refreshAsync. The claim is checked against a
  // board worked out after the corp's claims last changed: a claim, release or
  // install made while the plans were being worked out (the thread was given
  // back) means working them out again first.
  async function claimJobAsync(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    if (!reservations) return { success: false, errorMsg: "JOB_RESERVATIONS_OFF" };
    let board = null;
    for (let tries = 0; tries < 3 && !board; tries += 1) {
      // fresh: a run already under way may have read the claims before the
      // last change, so it is waited out and one of our own started.
      const before = claimsPrint(corpID);
      await refreshAsync(corpID, { fresh: true });
      if (claimsPrint(corpID) === before) board = boards.get(corpID) || null;
      if (!board && claimsPrint(corpID) === before) break; // no board at all
    }
    if (!board) {
      // Claims kept changing (or no board came of it): as claimJob does.
      return claimJob(request);
    }
    const job = board.jobs.find((entry) => entry.key === request.jobKey);
    if (!job) return { success: false, errorMsg: "JOB_NOT_FOUND" };
    if (movedFrom(request, job)) return { success: false, errorMsg: "JOB_MOVED" };
    const claimed = reservations.claim({ corporationID: corpID, job, memberID: request.memberID, board, heldBy: request.heldBy || null, standAt: request.standAt || 0 });
    if (claimed.success) await refreshAsync(corpID, { fresh: true });
    return claimed;
  }

  // The corp's claims as text (key, stage, member): equal text, same claims.
  function claimsPrint(corpID) {
    try {
      return JSON.stringify((reservations.list(corpID) || []).map((entry) => [entry && entry.key, entry && entry.stage, entry && entry.memberID]));
    } catch (_) {
      return String(Math.random());
    }
  }

  function releaseJob(request = {}) {
    if (!reservations) return { success: false, errorMsg: "JOB_RESERVATIONS_OFF" };
    const corpID = toPositiveInt(request.corporationID, 0);
    const released = reservations.release(corpID, request.jobKey);
    if (released.success) cache.delete(corpID);
    return released;
  }

  // What a batch can start from: with a division layout, the loose items in
  // the Industry division (raw takes a job's inputs from one division);
  // without one, everything on hand.
  function boardStock(corporationID, stock) {
    if (divisions && stock.byFlag) {
      try {
        return { ...(stock.byFlag[divisions.flagFor(corporationID, "industry")] || {}) };
      } catch (error) {
        warn(`industry division unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    return stock.onHand || stock.items || {};
  }

  // ---- hangar divisions ----

  function getDivisionLayout(corporationID) {
    if (!divisions) return null;
    try {
      return { ...divisions.layoutOf(corporationID) };
    } catch (error) {
      warn(`division layout unreadable corp=${corporationID}: ${error.message}`);
      return null;
    }
  }

  // What the Settings page reads beside the layout (LU Corp v2): the division warnings, the wallet layout with its
  // warnings, and the blocked-job mail switch. Each is null when its piece is not running.
  function settingsExtras(corporationID) {
    let divisionWarnings = null;
    try {
      divisionWarnings = divisions && typeof divisions.warningsFor === "function" ? divisions.warningsFor(corporationID) : null;
    } catch (error) {
      warn(`division warnings unreadable corp=${corporationID}: ${error.message}`);
    }
    return { divisionWarnings, walletLayout: getWalletLayout(corporationID), blockedNotices: getBlockedNotices(corporationID) };
  }

  // CEO only (lib/jobs/divisions). The cached plans carry the layout, so a
  // change drops them.
  function setDivisionLayout(request = {}) {
    if (!divisions) return { success: false, errorMsg: "PLAYER_CORP_DIVISIONS_OFF" };
    const result = divisions.setLayout(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // Which corp wallet each function pays from (jobs/walletLayout), with its warnings; null when off.
  function getWalletLayout(corporationID) {
    if (!walletLayout) return null;
    try {
      const fundDivision = blueprintFund && typeof blueprintFund.divisionOf === "function" ? blueprintFund.divisionOf(corporationID) : 0;
      return { layout: { ...walletLayout.layoutOf(corporationID) }, warnings: walletLayout.warningsFor(corporationID, { fundDivision }) };
    } catch (error) {
      warn(`wallet layout unreadable corp=${corporationID}: ${error.message}`);
      return null;
    }
  }

  // CEO only (jobs/walletLayout). Anything is allowed; the reply carries the warnings.
  function setWalletLayout(request = {}) {
    if (!walletLayout) return { success: false, errorMsg: "PLAYER_CORP_WALLETS_OFF" };
    const fundDivision = blueprintFund && typeof blueprintFund.divisionOf === "function" ? blueprintFund.divisionOf(toPositiveInt(request.corporationID, 0)) : 0;
    const result = walletLayout.setLayout({ ...request, fundDivision });
    // The cached plans carry the wallet layout and its warnings (like the division layout): a change drops them.
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  function getBlockedNotices(corporationID) {
    if (!blockedNotices) return null;
    try {
      return { on: blockedNotices.isEnabled(corporationID) };
    } catch (error) {
      warn(`blocked notices unreadable corp=${corporationID}: ${error.message}`);
      return null;
    }
  }

  // CEO only. { corporationID, characterID, on }.
  function setBlockedNotices(request = {}) {
    if (!blockedNotices) return { success: false, errorMsg: "PLAYER_CORP_BLOCKED_NOTICES_OFF" };
    const result = blockedNotices.setEnabled(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // A player of the corp has logged in: one summary of the jobs blocked now (once per login session).
  function blockedNoticesLogin(corporationID, sessionKey, characterID = 0) {
    if (!blockedNotices) return { sent: 0 };
    try {
      return blockedNotices.loginSummary(corporationID, sessionKey, characterID);
    } catch (error) {
      warn(`blocked notices login summary failed corp=${corporationID}: ${error.message}`);
      return { sent: 0 };
    }
  }

  // ---- wage per job ----

  function getJobWage(corporationID) {
    if (!wages) return null;
    try {
      return { perJob: wages.wageOf(corporationID) };
    } catch (error) {
      warn(`job wage unreadable corp=${corporationID}: ${error.message}`);
      return null;
    }
  }

  // CEO only (lib/jobs/wages). The cached plans carry the wage, so a change
  // drops them.
  function setJobWage(request = {}) {
    if (!wages) return { success: false, errorMsg: "PLAYER_CORP_WAGE_OFF" };
    const result = wages.setWage(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // ---- explorer range ----

  function getExploreSettings(corporationID) {
    if (!exploreSettings) return null;
    try {
      return { ...exploreSettings.of(corporationID) };
    } catch (error) {
      warn(`explorer range unreadable corp=${corporationID}: ${error.message}`);
      return null;
    }
  }

  function getCombatMissionSettings(corporationID) {
    if (!combatMissionSettings) return null;
    try {
      return { ...combatMissionSettings.of(corporationID) };
    } catch (error) {
      warn(`combat mission settings unreadable corp=${corporationID}: ${error.message}`);
      return null;
    }
  }

  // CEO only (missions/combatMissionSettings). The cached plans carry it.
  function setCombatMissionSettings(request = {}) {
    if (!combatMissionSettings) return { success: false, errorMsg: "PLAYER_CORP_COMBAT_MISSIONS_OFF" };
    const result = combatMissionSettings.set(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // CEO only (playerCorpHaulRoutes). The cached plans carry it.
  function setHaulRoutes(request = {}) {
    if (!haulRoutes) return { success: false, errorMsg: "PLAYER_CORP_HAUL_ROUTES_OFF" };
    const result = haulRoutes.set(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // CEO only (lib/explore/exploreSettings). The cached plans carry it.
  function setExploreSettings(request = {}) {
    if (!exploreSettings) return { success: false, errorMsg: "PLAYER_CORP_EXPLORE_OFF" };
    const result = exploreSettings.set(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // ---- operation centers ----

  // Player structures: a center that becomes lost, reinforced or loses a
  // service changes where pilots belong. Without this the pilots move only at
  // the next ship review; re-place them on the refresh that sees the change.
  const centerStates = new Map();
  function centerStateOf(view) {
    return (view.centers || []).map((center) => [center.key || center.stationID, center.lost ? 1 : 0, center.reinforced ? 1 : 0,
      center.offers ? Object.keys(center.offers).filter((role) => center.offers[role] === false).sort().join("+") : ""].join(":")).sort().join("|");
  }
  function noticeCenterChange(corporationID, view) {
    const state = centerStateOf(view);
    const before = centerStates.get(corporationID);
    centerStates.set(corporationID, state);
    if (before === undefined || before === state || !onCentersChanged) return;
    try {
      onCentersChanged(corporationID);
    } catch (error) {
      warn(`pilots not placed after a center changed corp=${corporationID}: ${error.message}`);
    }
  }

  function getCenters(corporationID) {
    if (!centers) return null;
    try {
      const view = centers.of(corporationID);
      noticeCenterChange(corporationID, view);
      const placed = placements ? placements.summary(corporationID) : { placements: {}, counts: {}, notes: {}, shortfalls: {} };
      return {
        list: view.centers, floors: view.floors, options: centers.options(corporationID), blockers: centers.blockers(corporationID),
        placements: placed.placements, counts: placed.counts, notes: placed.notes || {},
        // Owner 7 Dec: why a center is below its minimum (hull / range / held counts).
        shortfalls: placed.shortfalls || {},
        // Pilot distribution (Q1-Q8): mode auto|even and per-center minimums.
        distribution: view.distribution,
      };
    } catch (error) {
      warn(`centers unreadable corp=${corporationID}: ${error.message}`);
      return null;
    }
  }

  // CEO only (lib/centers/operationCenters). Each drops the cached plans.
  function callCenters(method, request) {
    if (!centers) return { success: false, errorMsg: "PLAYER_CORP_CENTERS_OFF" };
    const result = centers[method](request || {});
    if (result && result.success) {
      const corpID = toPositiveInt(request && request.corporationID, 0);
      if (onCentersChanged) {
        try {
          onCentersChanged(corpID);
        } catch (error) {
          warn(`pilots not placed after ${method} corp=${corpID}: ${error.message}`);
        }
      }
      // The pilots were just placed against the centers as they are now; the next refresh only records.
      centerStates.delete(corpID);
      cache.delete(corpID);
    }
    return result;
  }

  // Step 10: the CEO dismisses a proposal for good (same place and reason).
  function dismissProposal(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (!proposals) return { success: false, errorMsg: "PLAYER_CORP_CENTERS_OFF" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    }
    if (!proposals.dismiss(corpID, request.id)) return { success: false, errorMsg: "PLAYER_CORP_PROPOSAL_UNKNOWN" };
    cache.delete(corpID);
    return { success: true, data: { id: String(request.id) } };
  }

  function setCenter(request = {}) {
    return callCenters("set", request);
  }

  function setSecurityFloor(request = {}) {
    return callCenters("setFloor", request);
  }

  function removeCenter(request = {}) {
    return callCenters("removeCenter", request);
  }

  // CEO only (Q1-Q8): the pilot distribution mode and/or one center minimum.
  // callCenters re-places the pilots and moves them (onCentersChanged).
  function setCenterDistribution(request = {}) {
    return callCenters("setDistribution", request);
  }

  // ---- wallet floor and surplus sales ----

  function getFunding(corporationID) {
    if (!surplus) return null;
    try {
      // The log keeps more than the Plans page shows (the Market page reads it all).
      const sales = surplus.recentSales(corporationID).slice(0, 5)
        .map((sale) => ({ ...sale, secondsAgo: Math.max(0, Math.round((now() - (Number(sale.atMs) || 0)) / 1000)) }));
      const blocked = typeof surplus.blockedOf === "function"
        ? surplus.blockedOf(corporationID).map((line) => ({ typeID: line.typeID, name: line.name, reason: line.reason, text: line.text }))
        : [];
      const reservePercent = typeof surplus.reservePercentOf === "function" ? surplus.reservePercentOf(corporationID) : null;
      // V-9: the market stance (lib/market/stance), set with setMarketStance.
      const stance = typeof surplus.setStance === "function" ? surplus.stanceOf(corporationID) : null;
      return { floor: surplus.floorOf(corporationID), reservePercent, ...(stance ? { stance } : {}), sales, blocked };
    } catch (error) {
      warn(`funding unreadable corp=${corporationID}: ${error.message}`);
      return null;
    }
  }

  // CEO only (lib/jobs/surplusSales).
  function setWalletFloor(request = {}) {
    if (!surplus) return { success: false, errorMsg: "PLAYER_CORP_FLOOR_OFF" };
    const result = surplus.setFloor(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // CEO only: the share of each stack kept back from sales (lib/jobs/surplusSales).
  function setStockReserve(request = {}) {
    if (!surplus || typeof surplus.setReserve !== "function") return { success: false, errorMsg: "PLAYER_CORP_RESERVE_OFF" };
    const result = surplus.setReserve(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // CEO only: the market stance, cautious, steady or aggressive (V-9).
  function setMarketStance(request = {}) {
    if (!surplus || typeof surplus.setStance !== "function") return { success: false, errorMsg: "PLAYER_CORP_STANCE_OFF" };
    const result = surplus.setStance(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // CEO only: the wallet division the blueprint fund uses (lib/jobs/blueprintFund).
  function setBlueprintFundDivision(request = {}) {
    if (!blueprintFund) return { success: false, errorMsg: "PLAYER_CORP_FUND_OFF" };
    const result = blueprintFund.setDivision(request);
    if (result && result.success) cache.delete(toPositiveInt(request.corporationID, 0));
    return result;
  }

  // ---- refresh ----

  function describeGoal(goal) {
    return {
      goalID: goal.goalID,
      name: goal.name,
      source: "project",
      kind: goal.kind,
      typeID: goal.typeID || null,
      typeName: typeName(goal.typeID),
      quantity: goal.quantity,
      status: "unsupported",
      reason: goal.reason || null,
      plan: null,
    };
  }

  // One ship order as a Plans row, its board plans and its CEO blockers,
  // planned against the pool (which it consumes).
  function planShipOrder(order, pool, members, stock, remote) {
    const rung = order.rung || {};
    const hullTypeID = toPositiveInt(rung.hullTypeID, 0);
    const hullName = rung.hullName || typeName(hullTypeID) || `type ${hullTypeID}`;
    const refit = order.kind === "refit";
    const name = refit
      ? `Refit for ${order.memberName || order.characterID}: ${rung.fit ? rung.fit.name : hullName}`
      : `Ship for ${order.memberName || order.characterID}: ${hullName}`;
    const row = {
      goalID: `ship:${order.characterID}`,
      characterID: order.characterID,
      memberName: order.memberName || null,
      orderKind: order.kind,
      // No hull in the hangar the member can fly (the work queue's urgent).
      // The reader says so; else the order kind decides.
      grounded: isGrounded(order),
      name,
      source: "ship",
      kind: "deliver",
      typeID: hullTypeID,
      typeName: hullName,
      quantity: 1,
      have: 0,
      fit: null,
      status: "unsupported",
      reason: null,
      ready: false,
      plan: null,
    };
    const out = { row, boardPlans: [], ceoBlockers: [] };
    let kit = hullTypeID ? deriveStockpile({ rungs: [{ rung }], spares: 1 })[0] : null;
    // A refit needs no hull, and the modules the ship carries now (its
    // current step's fit) come off it.
    if (kit && refit) kit = refitKit(kit, order.fromRung);
    if (!kit) {
      row.reason = "the rung has no hull";
      return out;
    }
    row.fit = kit.fit;
    if (!kit.fit) {
      // A ship without its fit is no use to the member: the CEO saves one.
      row.status = "blocked";
      row.reason = kit.note;
      out.ceoBlockers.push({ code: BLOCKERS.NO_FIT.code, typeID: hullTypeID, name: hullName, reason: kit.note, ceoOnly: true });
      return out;
    }
    if (!pool || !members) {
      row.reason = stock ? NOTICE_MEMBERS : NOTICE_STOCK;
      return out;
    }
    // Ready once the modules, drones and fighters are there; cargo (ammo
    // included) comes as far as the corp has it when the member takes the kit.
    const required = new Map();
    for (const line of requiredLines(kit.perShip)) required.set(line.typeID, (required.get(line.typeID) || 0) + line.quantity);
    const linePlans = [];
    const covered = new Map();
    const needs = new Map(); // typeID -> what the kit must find in the hangar
    const orderShort = [];
    let ready = true;
    try {
      for (const line of kit.lines) {
        // The line's own type outside the kit divisions is not the kit's: hidden
        // while it is planned, so what the kit lacks is built.
        const hidden = Math.min(Number(pool.items[line.typeID]) || 0, Number(pool.outside && pool.outside[line.typeID]) || 0);
        if (hidden > 0) pool.items[line.typeID] -= hidden;
        let planned;
        const tookBefore = takersOf(pool, line.typeID);
        try {
          planned = planWithRemote(remote, {
            goal: { kind: "deliver", typeID: line.typeID, quantity: line.quantity, goalID: row.goalID },
            members,
            staticData,
          }, pool, name);
          consume(pool, planned.plan.tree, name);
        } finally {
          if (hidden > 0) pool.items[line.typeID] = (Number(pool.items[line.typeID]) || 0) + hidden;
        }
        const plan = planned.plan;
        linePlans.push(plan);
        mergeCovered(covered, planned.covered);
        // What a Hauler is still bringing is not in the hangar: not ready.
        const onTheWay = planned.covered.has(line.typeID) ? planned.covered.get(line.typeID).qty : 0;
        const need = line.typeID === kit.hullTypeID && line === kit.lines[0] ? line.quantity : Math.min(line.quantity, required.get(line.typeID) || 0);
        if (need > 0) needs.set(line.typeID, (needs.get(line.typeID) || 0) + need);
        if (need > 0 && !((Number(plan.tree.inStock) || 0) - onTheWay >= need)) ready = false;
        if (need > 0) orderShort.push({ line: { typeID: line.typeID, quantity: need }, have: Math.max(0, (Number(plan.tree.inStock) || 0) - onTheWay), tookBefore });
      }
      // A hull or module still in a running job counts in stock, not in the
      // hangar: the member would travel for a kit that is not there yet.
      if (ready && pool.onHand) {
        for (const [typeID, need] of needs) if ((Number(pool.onHand[typeID]) || 0) < need) ready = false;
        if (ready) for (const [typeID, need] of needs) pool.onHand[typeID] -= need;
        else {
          // Display only: the hangar the kit is taken from holds less than the plan counted.
          for (const entry of orderShort) {
            const inKit = Math.min(entry.have, Number(pool.onHand[entry.line.typeID]) || 0);
            if (inKit < entry.line.quantity) entry.have = inKit;
          }
        }
      }
      for (const entry of orderShort) {
        if (entry.have >= entry.line.quantity) continue;
        const part = shortPart(pool, kit, entry.line, entry.have, entry.tookBefore, typeName(entry.line.typeID) || `type ${entry.line.typeID}`);
        (row.shortParts = row.shortParts || []).push(part);
      }
    } catch (error) {
      warn(`ship order ${row.goalID} not planned: ${error.message}`);
      row.reason = `planning failed: ${error.message}`;
      return out;
    }
    for (const linePlan of linePlans) {
      out.boardPlans.push({ goalID: row.goalID, goalName: name, source: "ship", orderKind: order.kind, grounded: row.grounded, tree: linePlan.tree, bill: linePlan.bill });
    }
    const plan = mergeKitPlan(kit, linePlans, 1);
    const hullOnTheWay = !refit && covered.has(kit.hullTypeID) ? covered.get(kit.hullTypeID).qty : 0;
    row.have = refit ? (ready ? 1 : 0) : Math.max(0, plan.have - hullOnTheWay);
    row.ready = ready;
    row.status = ready ? "ready" : plan.status;
    row.reason = ready ? null : planReason(plan);
    if (!ready) markOnTheWay(row, plan, covered);
    row.plan = compactPlan(plan, STOCKPILE_TREE_DEPTH_CAP);
    out.ceoBlockers = plan.ceoBlockers;
    return out;
  }

  function refitKit(kit, fromRung) {
    const onShip = new Map();
    // The ship keeps its modules and the drones and fighters in its bays
    // (kitTaker empties the bays into the hangar and takes from there first).
    const carried = fromRung && !fromRung.closed
      ? [...(fromRung.modules || []), ...(fromRung.drones || []), ...(fromRung.fighters || [])]
      : [];
    for (const entry of carried) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      if (typeID) onShip.set(typeID, (onShip.get(typeID) || 0) + toPositiveInt(entry.quantity, 1));
    }
    const lines = [];
    for (const line of kit.lines) {
      if (line.typeID === kit.hullTypeID && line === kit.lines[0]) continue;
      const quantity = line.quantity - (onShip.get(line.typeID) || 0);
      if (quantity > 0) lines.push({ typeID: line.typeID, quantity });
    }
    return { ...kit, lines };
  }

  // What a member's ship order can do now, from the last refresh: { ready,
  // status, reason, hullTypeID }, or null with no order planned.
  function shipOrderStatus(corporationID, characterID) {
    const verdicts = orderVerdicts.get(toPositiveInt(corporationID, 0));
    return (verdicts && verdicts.get(toPositiveInt(characterID, 0))) || null;
  }

  // A Manufacture project only progresses when a job built for it is
  // delivered (lib/jobs/projectProgress credits the job's top node). Until
  // then that job's output is in stock (corpStock counts running jobs'
  // output) but would not count toward the project, which then plans the same
  // units again. This takes the output of each project's installed top-node
  // jobs (reservations at stage "installed", released once settled) out of
  // the pool and returns goalID -> units taken.
  function holdGoalOutput(corporationID, goals, pool) {
    const held = new Map();
    if (!reservations) return held;
    let entries;
    try {
      entries = reservations.list(corporationID);
    } catch (error) {
      warn(`reservations unreadable corp=${corporationID}: ${error.message}`);
      return held;
    }
    const perRunOf = typeof staticData.manufacturingOutputPerRun === "function" ? staticData.manufacturingOutputPerRun : () => 1;
    for (const goal of goals) {
      if (goal.kind !== "manufacture" || !goal.typeID || held.has(goal.goalID)) continue;
      const typeID = toPositiveInt(goal.typeID, 0);
      let units = 0;
      for (const entry of entries) {
        if (!entry || entry.stage !== "installed") continue;
        if (String(entry.goalID) !== String(goal.goalID) || String(entry.nodeKey) !== `${goal.goalID}/${typeID}`) continue;
        if (toPositiveInt(entry.typeID, 0) !== typeID || (entry.kind && entry.kind !== "manufacture")) continue;
        units += toPositiveInt(entry.runs, 0) * (toPositiveInt(perRunOf(toPositiveInt(entry.blueprintTypeID, 0), typeID), 0) || 1);
      }
      const taken = Math.min(units, Number(pool.items[typeID]) || 0);
      if (!taken) continue;
      pool.items[typeID] -= taken;
      held.set(goal.goalID, taken);
    }
    return held;
  }

  // ---- remote stock (step 8a) ----

  // The top-most nodes of a tree that are short of a type some other office
  // has (or has on the way): typeID -> units short. A node that cannot be
  // covered is walked into (its children are only needed for its short part);
  // the goal item of a Manufacture goal is never covered (a delivered copy
  // does not count toward it); invention and copy nodes count blueprint runs,
  // not items, so only their children are looked at.
  function coverableShorts(tree, skipRoot, remote) {
    const shorts = new Map();
    const visit = (node, isRoot) => {
      if (!node) return;
      if (!node.activity && !(isRoot && skipRoot) && node.short > 0 && remote.has(node.typeID)) {
        shorts.set(node.typeID, (shorts.get(node.typeID) || 0) + node.short);
        return;
      }
      for (const child of node.children || []) visit(child, false);
    };
    visit(tree, true);
    return shorts;
  }

  // buildPlan against the pool, then again with what other offices can bring
  // counted as stock until nothing more is short of it. Answers { plan,
  // covered: Map<typeID, { qty, parts: [{ qty, stationID }] }> }. Without a
  // `remote` this is one buildPlan.
  function planWithRemote(remote, input, pool, label) {
    const stockOf = (extra) => {
      if (!extra || !extra.size) return { items: pool.items, blueprints: pool.blueprints };
      const items = { ...pool.items };
      for (const [typeID, entry] of extra) items[typeID] = (Number(items[typeID]) || 0) + entry.qty;
      return { items, blueprints: pool.blueprints };
    };
    let plan = buildPlan({ ...input, stock: stockOf(null) });
    const covered = new Map();
    if (!remote) return { plan, covered };
    for (let pass = 0; pass < MAX_COVER_PASSES; pass += 1) {
      let grew = false;
      for (const [typeID, short] of coverableShorts(plan.tree, input.goal.kind === "manufacture", remote)) {
        const got = remote.cover(typeID, short, label);
        if (!(got.qty > 0)) continue;
        mergeCovered(covered, new Map([[typeID, got]]));
        grew = true;
      }
      if (!grew) break;
      plan = buildPlan({ ...input, stock: stockOf(covered) });
    }
    return { plan, covered };
  }

  function mergeCovered(into, covered) {
    for (const [typeID, entry] of covered) {
      const known = into.get(typeID) || { qty: 0, parts: [] };
      known.qty += entry.qty;
      for (const part of entry.parts) {
        const same = known.parts.find((item) => item.stationID === part.stationID);
        if (same) same.qty += part.qty;
        else known.parts.push({ ...part });
      }
      into.set(typeID, known);
    }
  }

  // "<qty> <name> at <station>, a Hauler brings it", one per source.
  function onTheWayText(covered) {
    const texts = [];
    for (const [typeID, entry] of covered) {
      for (const part of entry.parts) {
        texts.push(`${part.qty} ${typeName(typeID) || `type ${typeID}`} at ${part.stationID ? stationName(part.stationID) : "another office"}, a Hauler brings it`);
      }
    }
    return texts.join("; ");
  }

  // A row whose plan leans on goods on the way: status "on the way" when
  // nothing else is short, else the plan's own status with the text as reason.
  function markOnTheWay(row, plan, covered) {
    if (!covered.size) return;
    const text = onTheWayText(covered);
    row.onTheWay = text;
    if (plan.status === "ready") {
      row.status = "on the way";
      row.reason = text;
    } else if (!row.reason) {
      row.reason = text;
    }
  }

  function computePlans(corporationID) {
    // The board is rebuilt from this run's stock only: a run with no needs,
    // no stock or a failure leaves none, so no member claims an old batch.
    boards.delete(corporationID);
    try {
      return runSteps(planSteps(corporationID));
    } finally {
      takeRunState();
    }
  }

  // What a plan run keeps between its steps: the PI source, the blueprint
  // types built from copies and the restock latches (planSteps sets them;
  // buildPlan, bulkStock and markRestock read them). refreshAsync's runs
  // interleave (one per corp, any number of corps, and a refresh may run in
  // one's yield), so a stepped run keeps its own set and swaps it in around
  // each step; outside a step they are null. A new per-run variable goes in
  // both functions.
  function takeRunState() {
    const state = { piSourceNow, copyableNow, restockNow };
    piSourceNow = null;
    copyableNow = null;
    restockNow = null;
    return state;
  }
  function putRunState(state) {
    piSourceNow = state ? state.piSourceNow : null;
    copyableNow = state ? state.copyableNow : null;
    restockNow = state ? state.restockNow : null;
  }

  // Decision 3: the bulk stock lines being refilled, "<goalID>:<typeID>",
  // per corp, kept at /restocking/<corpID>. A line is latched when its stock
  // falls under half the target and builds; while latched it is built up to
  // the full target (the output of its running jobs counts as stock, so
  // without the latch the refill would stop at half); the latch clears once
  // the stock (with that output) reaches the target.
  const restocking = new Map();
  let restockNow = null;
  // Corps whose saved latches could not be read this pass: nothing is cached
  // or written for them (an empty set written over the saved one would drop
  // every refill), and the next pass reads again.
  const restockUnread = new Set();
  // Corps whose latches changed but did not reach the store: the next pass
  // writes them even when nothing changed since.
  const restockUnsaved = new Set();
  function loadRestocking(corporationID) {
    if (restocking.has(corporationID)) return restocking.get(corporationID);
    let keys = [];
    if (repo) {
      try {
        const result = repo.read(table, `/restocking/${corporationID}`);
        if (result && result.success === true && result.data && Array.isArray(result.data.keys)) keys = result.data.keys.map(String);
        else if (result && result.success !== true && result.errorMsg && !/NOT_FOUND$/.test(String(result.errorMsg))) throw new Error(result.errorMsg);
      } catch (error) {
        warn(`restocking lines unreadable corp=${corporationID}: ${error.message}`);
        restockUnread.add(corporationID);
        return new Set();
      }
    }
    restockUnread.delete(corporationID);
    const set = new Set(keys);
    restocking.set(corporationID, set);
    return set;
  }
  function saveRestocking(corporationID, set) {
    if (restockUnread.delete(corporationID)) return;
    const previous = restocking.get(corporationID);
    restocking.set(corporationID, set);
    if (!restockUnsaved.has(corporationID) && previous && previous.size === set.size && [...set].every((key) => previous.has(key))) return;
    if (!repo) return;
    let saved = false;
    try {
      const result = repo.write(table, `/restocking/${corporationID}`, { keys: [...set].sort(), updatedAtMs: now() });
      saved = !result || result.success !== false;
      if (!saved) warn(`restocking lines not saved corp=${corporationID}: ${result.errorMsg || "refused"}`);
    } catch (error) {
      warn(`restocking lines not saved corp=${corporationID}: ${error.message}`);
    }
    if (saved) restockUnsaved.delete(corporationID);
    else restockUnsaved.add(corporationID);
  }

  // Decision 2 (industry blueprints plan): the blueprint types a member can
  // copy now, which build from copies: the corp has the original at a
  // station that offers copying, and an industrialist has the blueprint's
  // copying skills. Invented (T2) types never. Empty without
  // blueprintDefinition or stationOffers: every type builds from its original.
  // With industry hubs the original's station must be a research hub (the
  // board copies there) and a manufacturing hub too (copies land where the
  // original sits, and a build takes copies at its own station only); with no
  // hubs of a role set, every station counts for it, as on the board.
  // -> Map<blueprintTypeID, the original the board copies (bestOriginalFirst
  // among those at such a station)>.
  // claimed: item IDs of originals a claim not yet installed holds (the board
  // treats them as busy, like one in a job, when it picks the one to copy).
  function copyableTypes(stock, stationStocks, members, hubSetup = null, claimed = new Set()) {
    const out = new Map();
    const refused = new Set();
    if (!blueprintDefinition || !stationOffers || !stock || !Array.isArray(members)) return out;
    const hubsOf = (list) => (hubSetup && Array.isArray(list) && list.some((id) => hubSetup.stations.includes(id)) ? new Set(list) : null);
    const research = hubSetup ? hubsOf(hubSetup.research) : null;
    const building = hubSetup ? hubsOf(hubSetup.manufacturing) : null;
    const skillSets = members.filter((member) => member && member.career === "industrialist").map((member) => member.skills || {});
    if (!skillSets.length) return out;
    const originals = stationStocks
      ? [...stationStocks.entries()].flatMap(([stationID, there]) => (there.blueprints || []).map((entry) => ({ entry, stationID })))
      : (stock.blueprints || []).map((entry) => ({ entry, stationID: toPositiveInt(stock.stationID, 0) }));
    for (const row of originals) {
      if (row.entry && claimed.has(toPositiveInt(row.entry.itemID, 0))) row.entry = { ...row.entry, inJob: true };
    }
    const offers = new Map();
    for (const { entry, stationID } of originals) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      if (!typeID || entry.isCopy || refused.has(typeID)) continue;
      if ((research && !research.has(stationID)) || (building && !building.has(stationID))) continue;
      if (!out.has(typeID)) {
        let facts = null;
        try {
          facts = typeof staticData.isInventedBlueprint === "function" && staticData.isInventedBlueprint(typeID) ? null : copyFactsOf(blueprintDefinition(typeID));
        } catch (_) {
          facts = null;
        }
        if (!facts || !facts.canCopy || !skillSets.some((skills) => facts.skills.every((skill) => (Number(skills[skill.typeID]) || 0) >= skill.level))) {
          refused.add(typeID);
          continue;
        }
      }
      if (!offers.has(stationID)) {
        let offered = false;
        try {
          offered = Boolean(stationOffers(stationID, ACTIVITY_COPYING));
        } catch (_) {
          offered = false;
        }
        offers.set(stationID, offered);
      }
      if (offers.get(stationID) && (!out.has(typeID) || bestOriginalFirst(entry, out.get(typeID)) < 0)) out.set(typeID, entry);
    }
    return out;
  }

  // Decision 3: a stock goal's restock line and least runs for an item one
  // run makes more than one of (charges, fuel blocks), or null: built only
  // once under half the target, then up to the target, at least
  // MIN_BULK_RUNS runs (fewer when the blueprint's max runs per copy is lower).
  function bulkStock(typeID, target, goalID) {
    let definition = null;
    try {
      definition = staticData.getBlueprintForProduct(typeID);
    } catch (_) {
      definition = null;
    }
    if (!definition || !copyFactsOf(definition, typeID).bulk) return null;
    const limit = toPositiveInt(definition.maxProductionLimit, 0);
    const key = `${goalID}:${typeID}`;
    return {
      key,
      target: toPositiveInt(target, 0),
      restockBelow: Math.max(1, Math.ceil(toPositiveInt(target, 0) / 2)),
      minRuns: limit ? Math.min(MIN_BULK_RUNS, limit) : MIN_BULK_RUNS,
      latched: Boolean(restockNow && restockNow.before.has(key)),
    };
  }
  // The goal fields, board plan fields and row fields of a bulk stock line:
  // while latched the restock line is the full target.
  const bulkGoal = (bulk) => (bulk ? { restockBelow: bulk.latched ? bulk.target : bulk.restockBelow, minRuns: bulk.minRuns } : {});
  const bulkBoard = (bulk) => (bulk ? { minBatchRuns: bulk.minRuns } : {});
  // Notes the line's latch from its plan; row (optional): its restock fields.
  function markRestock(row, bulk, tree) {
    if (!bulk) return;
    const have = Math.min(bulk.target, Math.max(0, Number(tree && tree.inStock) || 0));
    const refilling = have < bulk.target && (bulk.latched || Number(tree && tree.runs) > 0);
    if (restockNow) {
      restockNow.evaluated.add(bulk.key);
      if (refilling) restockNow.after.add(bulk.key);
    }
    if (!row) return;
    row.restockBelow = bulk.restockBelow;
    // Waiting for the line, not short of stock on the way (a node covered from
    // another office has no short and so no restockBelow).
    if (row.short > 0 && !(Number(tree && tree.runs) > 0) && tree && tree.restockBelow && !refilling) row.restockWaits = true;
  }
  // The latches for the next pass: those this pass set, and every earlier one
  // whose line was not looked at (a read or a plan that failed) unless its
  // goal is known gone: its list was read and no longer has the line (or the
  // kit is off the stockpile), or the line was planned and is not latched now.
  function nextRestocking(now) {
    const after = new Set(now.after);
    for (const key of now.before) {
      if (after.has(key) || now.evaluated.has(key)) continue;
      const goalID = key.slice(0, key.lastIndexOf(":"));
      let gone;
      if (now.failed.has(key)) gone = false;
      else if (goalID === "ammo") gone = now.read.ammo;
      else if (goalID === "fuel") gone = now.read.fuel;
      else if (now.plannedKits.has(goalID)) gone = true;
      else gone = now.read.kits && !now.listedKits.has(goalID);
      if (!gone) after.add(key);
    }
    return after;
  }

  // What a stock read holds, as text: equal text, same stock.
  function stockPrint(read) {
    try {
      return JSON.stringify(read || null);
    } catch (_) {
      return String(Math.random());
    }
  }

  // Whether any stock read of this run reads differently now.
  function stockMoved(reads) {
    for (const { args, print } of reads) {
      let now;
      try {
        now = corpStock.read(...args);
      } catch (_) {
        return true;
      }
      if (stockPrint(now) !== print) return true;
    }
    return false;
  }

  // The plans are worked out in steps (a generator): refresh runs
  // them in one go, refreshAsync gives the thread back between them (pace.js).
  function runSteps(steps) {
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

  // options.checkStock: the run gives the thread back between steps, so a
  // sale, haul, kit take or install may move the stock it read. Before the
  // job board is built from that read, the stock is read again; a change ends
  // the run with STOCK_MOVED (nothing of the board written) and the caller
  // starts over. Without it (refresh: no yields) the read stands.
  function* planSteps(corporationID, options = {}) {
    const stockReads = [];
    const readStock = (...args) => {
      const read = corpStock.read(...args);
      if (options.checkStock) stockReads.push({ args, print: stockPrint(read) });
      return read;
    };
    const spares = getStockpileSpares(corporationID);
    const piWeeks = getPiSurplusWeeks(corporationID);
    const plans = {
      updatedAt: now(), notice: null, ceoBlockers: [], goals: [], stockpile: { spares, goals: [] }, shipBuying: { ...SHIP_BUYING },
      divisions: getDivisionLayout(corporationID), ...settingsExtras(corporationID), wage: getJobWage(corporationID), explore: getExploreSettings(corporationID), combatMissions: getCombatMissionSettings(corporationID), centers: getCenters(corporationID),
      ...(haulRoutes ? { haulRoutes: haulRoutes.of(corporationID) } : {}),
      funding: slice("step:funding", () => getFunding(corporationID)), blueprints: emptyBlueprints(),
    };
    if (piPlanning) plans.pi = { weeks: piWeeks, targets: [], pilots: [], planets: [] };
    let goals;
    try {
      goals = slice("step:goals", () => listProjectGoals({ listGoals, corporationID, now }));
    } catch (error) {
      warn(`projects unreadable corp=${corporationID}: ${error.message}`);
      plans.notice = NOTICE_GOALS;
      return { plans, complete: false };
    }
    if (goals.length > MAX_GOALS) {
      plans.notice = `Only the first ${MAX_GOALS} of ${goals.length} projects are planned`;
      goals = goals.slice(0, MAX_GOALS);
    }
    const planned = goals.filter((goal) => goal.kind !== "unsupported");
    let orders = [];
    if (listShipOrders) {
      try {
        orders = slice("step:orders", () => sortShipOrders(listShipOrders(corporationID) || []).slice(0, MAX_SHIP_ORDERS));
      } catch (error) {
        warn(`ship orders unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    // Decision 3: whether each bulk stock list was read (or is off): a refill
    // latch is dropped only for a line a read list no longer has.
    const restockRead = { ammo: true, fuel: true, kits: true };
    let kits = [];
    if (listStockpileRungs && spares > 0) {
      try {
        kits = slice("step:rungs", () => deriveStockpile({ rungs: listStockpileRungs(corporationID), spares }).slice(0, MAX_STOCKPILE));
      } catch (error) {
        restockRead.kits = false;
        warn(`stockpile rungs unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    yield;
    let stock = null;
    let members = null;
    // Ammo targets: what members burned in the last seven days.
    let ammo = [];
    if (ammoTargets) {
      try {
        ammo = (ammoTargets(corporationID) || []).slice(0, MAX_AMMO_LINES);
      } catch (error) {
        restockRead.ammo = false;
        warn(`ammo targets unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    // Player structures S3: the fuel blocks the structure centers still need
    // (seven days in the office and what the bay lacks of thirty), planned like
    // ammo: what the corp holds counts, the rest is built (the planner never
    // buys goods, so there is no buy step).
    let fuelNeeds = [];
    let fuelStructures = [];
    if (deliveries && typeof deliveries.fuelView === "function") {
      try {
        const view = deliveries.fuelView(corporationID);
        fuelNeeds = (view.needs || []).slice(0, MAX_AMMO_LINES);
        fuelStructures = view.structures || [];
      } catch (error) {
        restockRead.fuel = false;
        warn(`fuel needs unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    let saleGoals = [];
    if (listSaleGoals) {
      try {
        saleGoals = (listSaleGoals(corporationID) || []).filter((goal) => goal && goal.goalID && goal.items);
      } catch (error) {
        warn(`sale goals unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    // Copy goals are work too (owner 2 Dec): with the copying machinery wired,
    // every corp its members belong to is read, so the blueprint originals in
    // its research centers get the default goal of ten copies straight away.
    const copyGoalsPossible = Boolean(industryHubs && blueprintDefinition && stationOffers);
    const wantedCopyGoals = copyGoalsPossible || getCopyGoals(corporationID).some((entry) => entry.goal > 0);
    if (orders.length || planned.length || kits.length || ammo.length || fuelNeeds.length || saleGoals.length || wantedCopyGoals) {
      try {
        stock = slice("step:stock", () => readStock(corporationID));
        if (stock.note) plans.notice = plans.notice || `${stock.note[0].toUpperCase()}${stock.note.slice(1)}`;
      } catch (error) {
        warn(`stock unreadable corp=${corporationID}: ${error.message}`);
        plans.notice = NOTICE_STOCK;
      }
      yield;
      try {
        members = slice("step:members", () => readMembers(corporationID)) || [];
      } catch (error) {
        warn(`members unreadable corp=${corporationID}: ${error.message}`);
        plans.notice = plans.notice || NOTICE_MEMBERS;
      }
    }
    // PI phase 3: the PI pilots, and which PI goods they can make (the plans
    // below block a short PI good nobody can make).
    let piCtx = null;
    if (piPlanning) {
      try {
        piCtx = piPlanning.begin(corporationID, members || readMembers(corporationID) || [], { weeks: piWeeks });
        piSourceNow = (typeID) => piCtx.canMake(typeID);
      } catch (error) {
        warn(`PI pilots not read corp=${corporationID}: ${error.message}`);
        piCtx = null;
      }
    }
    yield;
    const complete = !(orders.length || planned.length || kits.length || ammo.length || fuelNeeds.length || saleGoals.length || wantedCopyGoals) ||
      Boolean(stock && members);
    // Step 11a: what each hub holds. The plans count it all (nothing is
    // rebuilt that sits at a hub); the board starts a batch from the stock of
    // its own station only.
    let hubSetup = null;
    let stationStocks = null;
    if (stock && !stock.note) {
      hubSetup = hubSetupOf(corporationID, stock.stationID);
      if (hubSetup) {
        try {
          stationStocks = new Map([[stock.stationID, { onHand: boardStock(corporationID, stock), blueprints: stock.blueprints || [] }]]);
          const items = { ...(stock.items || {}) };
          const onHand = { ...(stock.onHand || stock.items || {}) };
          const kitOnHand = stock.kitOnHand ? { ...stock.kitOnHand } : null;
          const merged = [...(stock.blueprints || [])];
          for (const id of hubSetup.stations.slice(1)) {
            const there = readStock(corporationID, id);
            stationStocks.set(id, { onHand: boardStock(corporationID, there), blueprints: there.blueprints || [] });
            for (const [typeID, quantity] of Object.entries(there.items || {})) items[typeID] = (items[typeID] || 0) + quantity;
            for (const [typeID, quantity] of Object.entries(there.onHand || there.items || {})) onHand[typeID] = (onHand[typeID] || 0) + quantity;
            if (kitOnHand) for (const [typeID, quantity] of Object.entries(there.kitOnHand || {})) kitOnHand[typeID] = (kitOnHand[typeID] || 0) + quantity;
            merged.push(...(there.blueprints || []));
          }
          stock = { ...stock, items, onHand, ...(kitOnHand ? { kitOnHand } : {}), blueprints: merged };
        } catch (error) {
          warn(`hub stock unreadable corp=${corporationID}: ${error.message}`);
          hubSetup = null;
          stationStocks = null;
        }
      }
    }
    yield;
    const pool = stock ? createPool(stock) : null;
    copyableNow = stock && !stock.note && members ? copyableTypes(stock, stationStocks, members, stationStocks ? hubSetup : null,
      new Set((reservations ? reservations.list(corporationID) : []).filter((entry) => entry && entry.stage !== "installed")
        .map((entry) => toPositiveInt(entry.blueprintItemID, 0)).filter(Boolean))) : null;
    // The copy goals the board works to (owner 2 Dec), read before the board
    // is derived; the tab's rows come from the same goals after it.
    const copyGoalSet = stock && !stock.note && members ? copyGoalTargets(corporationID, stock, stationStocks, hubSetup, members) : [];
    restockNow = pool && members ? {
      before: loadRestocking(corporationID), after: new Set(), evaluated: new Set(), failed: new Set(),
      read: restockRead, listedKits: new Set(kits.map((kit) => kit.key)), plannedKits: new Set(),
    } : null;
    // Step 8a: stock at the other offices, for lines short at the HQ.
    let remote = null;
    if (deliveries && pool && members) {
      try {
        const began = deliveries.begin(corporationID);
        if (began.off) plans.deliveriesNote = began.off;
        else remote = began;
      } catch (error) {
        warn(`other offices unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    yield;
    // Manufacture projects' own running output, held back from the plans
    // before them (ship orders) and given to its project.
    const inBuild = pool ? holdGoalOutput(corporationID, planned, pool) : new Map();
    const byKey = new Map();
    const boardPlans = [];
    // Ship orders first: a member without a ship earns nothing.
    const shipVerdicts = new Map();
    if (listShipOrders) plans.shipOrders = [];
    for (const order of orders) {
      const orderPlan = planShipOrder(order, pool, members, stock, remote);
      if (plans.shipOrders.length >= SHIP_ORDER_PLANS_SHOWN) orderPlan.row.plan = null;
      plans.shipOrders.push(orderPlan.row);
      shipVerdicts.set(order.characterID, {
        ready: orderPlan.row.ready,
        status: orderPlan.row.status,
        reason: orderPlan.row.reason,
        hullTypeID: orderPlan.row.typeID,
      });
      for (const entry of orderPlan.boardPlans) boardPlans.push(entry);
      for (const entry of orderPlan.ceoBlockers) {
        mergeCeoBlocker(byKey, entry, orderPlan.row.name);
      }
    }
    orderVerdicts.set(corporationID, shipVerdicts);
    for (const goal of goals) {
      yield;
      const row = describeGoal(goal);
      plans.goals.push(row);
      if (goal.kind === "unsupported") continue;
      if (!pool || !members) {
        row.reason = stock ? NOTICE_MEMBERS : NOTICE_STOCK;
        continue;
      }
      const held = inBuild.get(goal.goalID) || 0;
      if (held) pool.items[goal.typeID] = (Number(pool.items[goal.typeID]) || 0) + held;
      let plan;
      let covered = new Map();
      try {
        ({ plan, covered } = planWithRemote(remote, {
          goal: { kind: goal.kind, typeID: goal.typeID, quantity: goal.quantity, goalID: goal.goalID, name: goal.name, inBuild: held },
          members,
          staticData,
        }, pool, goal.name));
      } catch (error) {
        warn(`goal ${goal.goalID} not planned corp=${corporationID}: ${error.message}`);
        row.reason = `planning failed: ${error.message}`;
        continue;
      }
      consume(pool, plan.tree, `Project: ${goal.name}`);
      boardPlans.push({ goalID: goal.goalID, goalName: goal.name, source: "project", tree: plan.tree, bill: plan.bill });
      row.status = plan.status;
      row.reason = planReason(plan);
      markOnTheWay(row, plan, covered);
      row.plan = compactPlan(plan);
      for (const entry of plan.ceoBlockers) {
        mergeCeoBlocker(byKey, entry, goal.name);
      }
    }
    yield;
    // The stockpile last, against what the goals left.
    const verdicts = new Map();
    for (const kit of kits) {
      yield;
      const name = kit.hullName || typeName(kit.hullTypeID) || `type ${kit.hullTypeID}`;
      const row = {
        goalID: kit.key,
        name,
        source: "stockpile",
        kind: "deliver",
        typeID: kit.hullTypeID,
        typeName: name,
        quantity: spares,
        have: 0,
        fit: kit.fit,
        status: "unsupported",
        reason: kit.note,
        plan: null,
      };
      plans.stockpile.goals.push(row);
      if (!pool || !members) {
        row.reason = stock ? NOTICE_MEMBERS : NOTICE_STOCK;
        continue;
      }
      const linePlans = [];
      const lineBulk = [];
      const kitCovered = new Map();
      const kitWho = `Spare ${name}${kit.fit ? ` (${kit.fit})` : " (hull only)"}`;
      const shortParts = [];
      // The gate waits only on what a ship must have (hull, modules, drones,
      // fighters). A cargo line's blocker (loot-only ammo, a booster with no
      // blueprint) still reaches the CEO below but never holds the step.
      const gatingTypes = new Set([kit.hullTypeID, ...requiredLines(kit.perShip).map((line) => line.typeID)]);
      try {
        for (const line of kit.lines) {
          // Decision 3: cargo (charges) one run makes many of is restocked in bulk.
          const bulk = gatingTypes.has(line.typeID) ? null : bulkStock(line.typeID, line.quantity, kit.key);
          const tookBefore = takersOf(pool, line.typeID);
          const planned = planWithRemote(remote, {
            goal: { kind: "deliver", typeID: line.typeID, quantity: line.quantity, goalID: kit.key, ...bulkGoal(bulk) },
            members,
            staticData,
          }, pool, `Spare ${name}`);
          consume(pool, planned.plan.tree, kitWho);
          if (!bulk && gatingTypes.has(line.typeID)) {
            const got = Math.min(line.quantity, Math.max(0, Number(planned.plan.tree.inStock) || 0));
            if (got < line.quantity) shortParts.push(shortPart(pool, kit, line, got, tookBefore, typeName(line.typeID) || `type ${line.typeID}`));
          }
          linePlans.push(planned.plan);
          lineBulk.push(bulk);
          if (bulk) {
            // The kit's bulk charges: a row like ammo's (the Stock tab's spare
            // charges card); stock on its way from another office is not had yet.
            const arriving = planned.covered.has(line.typeID) ? planned.covered.get(line.typeID).qty : 0;
            const have = Math.min(line.quantity, Math.max(0, (Number(planned.plan.tree.inStock) || 0) - arriving));
            const cargoRow = { typeID: line.typeID, name: `${typeName(line.typeID) || `type ${line.typeID}`} (Spare ${name})`, target: line.quantity, have, short: line.quantity - have };
            if (arriving) cargoRow.onTheWay = onTheWayText(planned.covered);
            markRestock(cargoRow, bulk, planned.plan.tree);
            (plans.cargo = plans.cargo || []).push(cargoRow);
          }
          mergeCovered(kitCovered, planned.covered);
        }
      } catch (error) {
        warn(`stockpile ${kit.key} not planned corp=${corporationID}: ${error.message}`);
        row.reason = `planning failed: ${error.message}`;
        continue;
      }
      if (restockNow) restockNow.plannedKits.add(kit.key);
      linePlans.forEach((linePlan, index) => {
        boardPlans.push({ goalID: kit.key, goalName: `Spare ${name}`, source: "stockpile", tree: linePlan.tree, bill: linePlan.bill, ...bulkBoard(lineBulk[index]) });
      });
      const plan = mergeKitPlan(kit, linePlans, spares);
      const kitHullOnTheWay = kitCovered.has(kit.hullTypeID) ? kitCovered.get(kit.hullTypeID).qty : 0;
      row.have = Math.max(0, plan.have - kitHullOnTheWay);
      row.status = plan.status;
      row.reason = kit.note || planReason(plan);
      if (!kit.note) markOnTheWay(row, plan, kitCovered);
      else if (kitCovered.size) row.onTheWay = onTheWayText(kitCovered);
      row.plan = compactPlan(plan, STOCKPILE_TREE_DEPTH_CAP);
      if (shortParts.length) row.shortParts = shortParts;
      const gatingKeys = new Set();
      const missing = [];
      linePlans.forEach((linePlan, index) => {
        if (!gatingTypes.has(kit.lines[index].typeID)) return;
        for (const entry of linePlan.ceoBlockers) {
          const key = blockerKey(entry);
          if (gatingKeys.has(key)) continue;
          gatingKeys.add(key);
          missing.push(missingText(entry));
        }
      });
      if (!kit.fit) missing.unshift(kit.note);
      verdicts.set(kit.kitID || String(kit.hullTypeID), { inStockNow: kitInStock(stock.items || {}, kit), missing });
      for (const entry of plan.ceoBlockers) mergeCeoBlocker(byKey, entry, `Spare ${name}`);
    }
    kitVerdicts.set(corporationID, verdicts);
    yield;
    // Ammo last: what members burned in the last seven days, kept on hand.
    if (ammoTargets) {
      plans.ammo = [];
      for (const target of ammo) {
        const name = typeName(target.typeID) || `type ${target.typeID}`;
        const row = { typeID: target.typeID, name, target: target.quantity, have: 0, short: target.quantity };
        plans.ammo.push(row);
        if (!pool || !members) continue;
        try {
          // Decision 3: charges are restocked in bulk, once under half the target.
          const bulk = bulkStock(target.typeID, target.quantity, "ammo");
          const { plan, covered } = planWithRemote(remote, {
            goal: { kind: "deliver", typeID: target.typeID, quantity: target.quantity, goalID: "ammo", ...bulkGoal(bulk) },
            members,
            staticData,
          }, pool, "ammo stock");
          consume(pool, plan.tree, "Ammo stock");
          const arriving = covered.has(target.typeID) ? covered.get(target.typeID).qty : 0;
          row.have = Math.min(target.quantity, Math.max(0, (Number(plan.tree.inStock) || 0) - arriving));
          row.short = target.quantity - row.have;
          if (arriving) row.onTheWay = onTheWayText(covered);
          markRestock(row, bulk, plan.tree);
          boardPlans.push({ goalID: "ammo", goalName: "Ammo stock", source: "stockpile", tree: plan.tree, bill: plan.bill, ...bulkBoard(bulk) });
        } catch (error) {
          if (restockNow) restockNow.failed.add(`ammo:${target.typeID}`);
          warn(`ammo ${target.typeID} not planned corp=${corporationID}: ${error.message}`);
        }
      }
    }
    // Fuel blocks for the structure centers (S3). No remote cover: the blocks
    // free at other offices go straight to the structure (plannerDeliveries).
    yield;
    const fuelBuild = { blocked: false, reason: null };
    if (fuelNeeds.length) {
      plans.fuel = [];
      for (const target of fuelNeeds) {
        const row = { typeID: target.typeID, name: typeName(target.typeID) || `type ${target.typeID}`, target: target.quantity, have: 0, short: target.quantity };
        plans.fuel.push(row);
        if (!pool || !members) continue;
        try {
          // Decision 3: fuel blocks are restocked in bulk, once under half the target.
          const bulk = bulkStock(target.typeID, target.quantity, "fuel");
          const { plan } = planWithRemote(null, {
            goal: { kind: "deliver", typeID: target.typeID, quantity: target.quantity, goalID: "fuel", ...bulkGoal(bulk) },
            members,
            staticData,
          }, pool, "fuel blocks");
          consume(pool, plan.tree, "Fuel blocks");
          row.have = Math.min(target.quantity, Math.max(0, Number(plan.tree.inStock) || 0));
          row.short = target.quantity - row.have;
          markRestock(row, bulk, plan.tree);
          if (plan.status === "blocked") {
            fuelBuild.blocked = true;
            fuelBuild.reason = fuelBuild.reason || planReason(plan);
            row.reason = planReason(plan);
          }
          boardPlans.push({ goalID: "fuel", goalName: "Fuel blocks", source: "stockpile", tree: plan.tree, bill: plan.bill, ...bulkBoard(bulk) });
        } catch (error) {
          if (restockNow) restockNow.failed.add(`fuel:${target.typeID}`);
          warn(`fuel ${target.typeID} not planned corp=${corporationID}: ${error.message}`);
        }
      }
    }
    // Corp selling v2, V-9: the sale material goals, last, against what every
    // plan before them left. Each input is a "deliver" line (source "sale"):
    // what the pool holds counts, the rest is mined, reprocessed or made. No
    // CEO blockers: a sale goal is the corp's own extra, not a plan.
    const saleHeld = {};
    const saleNeeds = [];
    for (const goal of pool && members ? saleGoals : []) {
      const short = new Map();
      for (const [key, value] of Object.entries(goal.items)) {
        const typeID = toPositiveInt(key, 0);
        const quantity = toPositiveInt(value, 0);
        if (!typeID || !quantity) continue;
        try {
          const { plan } = planWithRemote(remote, {
            goal: { kind: "deliver", typeID, quantity, goalID: goal.goalID },
            members,
            staticData,
          }, pool, goal.name || "sale goal");
          // Only what the pool covers is held: stock a board batch took first
          // is not the goal's to exempt from that batch's hold.
          const covered = Math.min(quantity, Math.max(0, Number(plan.tree.inStock) || 0));
          if (covered) saleHeld[typeID] = (saleHeld[typeID] || 0) + covered;
          consume(pool, plan.tree);
          boardPlans.push({ goalID: goal.goalID, goalName: goal.name || null, source: "sale", tree: plan.tree, bill: plan.bill });
          // The goal's own inputs only (a batch's waitingFor is its direct
          // inputs too), so a nested row is not counted twice.
          for (const row of plan.bill || []) if (row.short > 0 && row.typeID === typeID) short.set(row.typeID, (short.get(row.typeID) || 0) + row.short);
        } catch (error) {
          warn(`sale goal ${goal.goalID} not planned corp=${corporationID}: ${error.message}`);
        }
      }
      if (short.size) saleNeeds.push({ goalID: goal.goalID, name: goal.name || null, waitingFor: [...short].map(([typeID, qty]) => ({ typeID, short: qty })) });
    }
    yield;
    // PI phase 3: what the corp keeps of each PI good (the plans' demand plus
    // the surplus), and the planets the PI pilots work for it.
    if (piCtx) {
      try {
        const demand = {};
        if (typeof staticData.isPiGood === "function") {
          for (const entry of boardPlans) {
            for (const row of entry.bill || []) {
              if (staticData.isPiGood(row.typeID)) demand[row.typeID] = (demand[row.typeID] || 0) + (Number(row.needed) || 0);
            }
          }
        }
        plans.pi = slice("step:pi", () => piCtx.finish({ demand, have: (stock && stock.items) || {} }));
        for (const target of plans.pi.targets) target.name = typeName(target.typeID) || `type ${target.typeID}`;
        for (const planet of plans.pi.planets) planet.productName = typeName(planet.product) || `type ${planet.product}`;
      } catch (error) {
        warn(`PI targets not worked out corp=${corporationID}: ${error.message}`);
      }
    }
    // Invention needs a laboratory at the HQ (D1): a CEO blocker naming the
    // nearest station with one; the mod never rents an office itself.
    if (inventionLab && boardPlans.some((entry) => needsInvention(entry.tree))) {
      try {
        const lab = slice("step:lab", () => inventionLab(corporationID));
        if (lab && !lab.offers) {
          const nearest = lab.nearest;
          const where = nearest
            ? `; the nearest is ${nearest.name || `station ${nearest.stationID}`}${Number.isFinite(nearest.jumps) ? ` (${nearest.jumps} ${nearest.jumps === 1 ? "jump" : "jumps"})` : ""}`
            : "; no station in the HQ region has one";
          const goals = boardPlans.filter((entry) => needsInvention(entry.tree)).map((entry) => entry.goalName || String(entry.goalID));
          byKey.set(`${BLOCKERS.NO_LAB.code}:`, {
            code: BLOCKERS.NO_LAB.code, typeID: null, name: "Invention laboratory",
            reason: `the HQ station has no laboratory for blueprint copying and invention${where}. Corp industry runs at the HQ only: move the HQ to a station with one (the corp needs an office there)`,
            goals: [...new Set(goals)],
          });
        }
      } catch (error) {
        warn(`invention lab unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    // A center with roles that lost its office. typeID carries the station ID
    // so the mail-once key (code + typeID) is one per lost center.
    if (centers) {
      try {
        for (const lost of centers.blockers(corporationID)) {
          byKey.set(`${BLOCKERS.CENTER_NO_OFFICE.code}:${lost.stationID}`, {
            code: BLOCKERS.CENTER_NO_OFFICE.code, typeID: lost.stationID, name: lost.name, reason: lost.reason, goals: [],
          });
        }
      } catch (error) {
        warn(`center blockers unreadable corp=${corporationID}: ${error.message}`);
      }
      // A structure center under attack, destroyed or unanchored (S3): one
      // notice per structure and episode, gone when it is back.
      if (typeof centers.structureBlockers === "function") {
        try {
          for (const entry of centers.structureBlockers(corporationID)) {
            byKey.set(`${entry.code}:${entry.typeID}`, { code: entry.code, typeID: entry.typeID, name: entry.name, reason: entry.reason, sentence: true, goals: [] });
          }
        } catch (error) {
          warn(`structure blockers unreadable corp=${corporationID}: ${error.message}`);
        }
      }
      // A structure center whose industry service went offline (S2): one
      // notice per (structure, role) while it stays offline.
      if (typeof centers.serviceBlockers === "function") {
        try {
          for (const offline of centers.serviceBlockers(corporationID)) {
            byKey.set(`${BLOCKERS.CENTER_SERVICE_OFFLINE.code}:${offline.typeID}`, {
              code: BLOCKERS.CENTER_SERVICE_OFFLINE.code, typeID: offline.typeID, name: offline.name, reason: offline.reason, goals: [],
            });
          }
        } catch (error) {
          warn(`center service blockers unreadable corp=${corporationID}: ${error.message}`);
        }
      }
    }
    // Pilots with no safe base (typeID is stable per career and hull class).
    if (placements) {
      try {
        for (const entry of placements.blockers(corporationID)) {
          byKey.set(`${entry.code}:${entry.typeID}`, entry);
        }
      } catch (error) {
        warn(`placement blockers unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    // A decommissioned center with nothing left to haul: the CEO may end the
    // office rental. Present only while that holds, so it clears by itself.
    if (deliveries && typeof deliveries.emptiedOffices === "function") {
      try {
        for (const emptied of deliveries.emptiedOffices(corporationID)) {
          byKey.set(`${BLOCKERS.CENTER_EMPTIED.code}:${emptied.stationID}`, {
            code: BLOCKERS.CENTER_EMPTIED.code, typeID: emptied.stationID, name: emptied.name,
            reason: `${emptied.name} is empty. You can end the office rental in EVE.`, goals: [],
          });
        }
      } catch (error) {
        warn(`emptied offices unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    plans.ceoBlockers = [...byKey.values()];
    yield;
    if (stock && options.checkStock && stockMoved(stockReads)) return STOCK_MOVED;
    if (stock) {
      try {
        const claims = reservations ? reservations.list(corporationID) : [];
        const board = slice("step:board", () => deriveBoard({
          plans: boardPlans,
          staticData,
          onHand: stationStocks ? stationStocks.get(stock.stationID).onHand : boardStock(corporationID, stock),
          blueprints: stationStocks ? stationStocks.get(stock.stationID).blueprints : stock.blueprints || [],
          // An installed job's inputs are gone and its output counts as
          // incoming stock, so only claims not yet installed hold anything.
          reservations: claims.filter((entry) => entry && entry.stage !== "installed"),
          // Every claim keeps its batch key until released, installed or not:
          // a new batch never takes it (the claim would refuse it).
          heldKeys: claims.map((entry) => entry && entry.key).filter(Boolean),
          // Decision 2: the blueprint types built from copies.
          ...(copyableNow && copyableNow.size ? { copyable: [...copyableNow.keys()] } : {}),
          // The CEO's copy goals (owner 2 Dec): one copy job per goal under
          // the pile, after the builds' copies.
          ...(copyGoalSet.length ? { copyGoals: copyGoalSet, copyGoalFacts } : {}),
          jobTimeFactor: (() => {
            try {
              return Number(jobTimeFactor()) || 1;
            } catch (error) {
              warn(`job speed setting unreadable corp=${corporationID}: ${error.message}`);
              return 1;
            }
          })(),
          ...(stationStocks ? {
            stations: hubSetup.stations.map((id) => ({ stationID: id, ...stationStocks.get(id) })),
            manufacturing: hubSetup.manufacturing,
            research: hubSetup.research,
            choices: loadStationChoices(corporationID),
            cost: jobCost ? (stationID, blueprintTypeID, runs, blueprintItemID) => jobCost(corporationID, stationID, blueprintTypeID, runs, blueprintItemID) : null,
            offers: stationOffers,
          } : {}),
        }));
        // Only listed batches keep a station: a claimed batch's choice is
        // dropped (also on a refresh without hubs), so a later batch on its
        // key chooses afresh.
        const heldKeys = new Set(claims.map((entry) => entry && String(entry.key)));
        saveStationChoices(corporationID, stationStocks ? board.stations || {}
          : Object.fromEntries(Object.entries(loadStationChoices(corporationID)).filter(([key]) => !heldKeys.has(key))));
        // Each blueprint knows the office it sits in (research and copying
        // run where the blueprint is).
        const boardBlueprints = stationStocks
          ? hubSetup.stations.flatMap((id) => stationStocks.get(id).blueprints.map((entry) => ({ ...entry, stationID: id })))
          : stock.blueprints || [];
        // The corp's blueprints go with the board: the industry worker picks
        // research and copying from them (lib/jobs/industryWorker).
        // inventionInputs: what the plans' invention attempts use, per type
        // (datacores, decryptors), so R&D datacores are kept, not sold.
        const names = new Map((members || []).map((member) => [toPositiveInt(member.memberID, 0), member.name]));
        boards.set(corporationID, {
          ...board, blueprints: boardBlueprints, inventionInputs: inventionInputsOf(boardPlans), memberNames: names, hqStationID: stock.stationID,
          // The Copying tab's rows, made from this board and the goals (no
          // stock read on demand when the window asks).
          copyGoals: copyGoalsView(corporationID, { board, stock, boardBlueprints, members }),
          // V-9: the sale goals' inputs (held from batches and the floor sale
          // for saleFor) and what each still lacks (reprocessed for).
          ...(Object.keys(saleHeld).length ? { saleHeld } : {}),
          ...(saleNeeds.length ? { saleNeeds } : {}),
        });
        plans.jobs = summarizeBoard(board, typeName, (memberID) => names.get(toPositiveInt(memberID, 0)) || null, awayNameFor(stock.stationID));
        addCenterWork(plans.centers, board, claims, stock.stationID);
        const failed = jobFailures ? jobFailures(corporationID) || [] : [];
        if (failed.length) plans.jobs.failed = failed;
      } catch (error) {
        warn(`job board not built corp=${corporationID}: ${error.message}`);
        boards.delete(corporationID);
      }
    }
    yield;
    if (deliveries) {
      // The urgent deliveries the plans lean on, then the volume and aged
      // small-stack ones. Idempotent: an unchanged situation creates nothing.
      try {
        if (remote) remote.commit();
        // Step 11a: the batches of the board, for the deliveries to their stations.
        const board = boards.get(corporationID);
        // Step 11b: with a refining center away from the HQ the batches are listed
        // too (at the HQ when no hub gave them a station), so the minerals made
        // there reach the batches that wait for them.
        let jobs = [];
        if (board && hubSetup) jobs = board.jobs;
        else if (board && refiningAway(corporationID)) jobs = board.jobs.map((job) => (job.stationID ? job : { ...job, stationID: toPositiveInt(stock && stock.stationID, 0) }));
        // Work queue phase 2 (P2-2b): the ready ship orders, for their kits' deliveries.
        const shipOrders = Array.isArray(plans.shipOrders) ? plans.shipOrders.filter((row) => row && row.ready) : [];
        const synced = slice("step:deliveries", () => deliveries.sync(corporationID, { jobs, shipOrders }));
        if (synced && synced.off) plans.deliveriesNote = synced.off;
      } catch (error) {
        warn(`deliveries not sent corp=${corporationID}: ${error.message}`);
      }
      // Step 8c: stock at the other offices, from the read sync() just made.
      if (typeof deliveries.otherOffices === "function") {
        try {
          const offices = deliveries.otherOffices(corporationID);
          if (offices && offices.length) plans.stock = { otherOffices: offices };
        } catch (error) {
          warn(`other offices not listed corp=${corporationID}: ${error.message}`);
        }
      }
      // Step 8b: the Hauler bottleneck, for the proposals of step 10.
      if (plans.centers && typeof deliveries.bottleneck === "function") {
        try {
          plans.centers.bottleneck = deliveries.bottleneck(corporationID);
        } catch (error) {
          warn(`bottleneck unreadable corp=${corporationID}: ${error.message}`);
        }
      }
    }
    // Player structures S3: each structure center's days of fuel for its card,
    // and the CEO notice for one under 7 days whose refuel is stuck (after the
    // deliveries above, so one made this refresh counts as open).
    if (fuelStructures.length && plans.centers && Array.isArray(plans.centers.list)) {
      const days = new Map(fuelStructures.filter((entry) => entry.daysLeft !== null).map((entry) => [entry.stationID, entry.daysLeft]));
      plans.centers.list = plans.centers.list.map((center) => (days.has(center.stationID) ? { ...center, fuel: { daysLeft: days.get(center.stationID) } } : center));
    }
    if (deliveries && typeof deliveries.fuelNotices === "function" && fuelStructures.length) {
      try {
        const keyed = new Map(plans.ceoBlockers.map((entry) => [blockerKey(entry), entry]));
        for (const entry of deliveries.fuelNotices(corporationID, fuelBuild)) {
          keyed.set(`${entry.code}:${entry.typeID}`, { code: entry.code, typeID: entry.typeID, name: entry.name, reason: entry.reason, sentence: true, goals: [] });
        }
        plans.ceoBlockers = [...keyed.values()];
      } catch (error) {
        warn(`fuel notices unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    yield;
    // Step 10: proposals. Guarded: a failure shows none.
    if (plans.centers && proposals) {
      try {
        plans.centers.proposals = proposals.evaluate(corporationID, {
          bottleneck: plans.centers.bottleneck,
          minerals: plans.jobs ? plans.jobs.minerals || [] : null,
        });
      } catch (error) {
        warn(`proposals not worked out corp=${corporationID}: ${error.message}`);
      }
    }
    // Decision 3: the lines still refilling, for the next pass.
    if (restockNow) saveRestocking(corporationID, nextRestocking(restockNow));
    // Every list read and none has a bulk line: no refill is left.
    else if (restockRead.ammo && restockRead.fuel && restockRead.kits && !ammo.length && !fuelNeeds.length && !kits.length &&
      loadRestocking(corporationID).size) saveRestocking(corporationID, new Set());
    plans.blueprints = blueprintsToBuy(plans.ceoBlockers, corporationID);
    if (blueprintFund) {
      try {
        plans.blueprintFund = blueprintFund.describe(corporationID, plans.blueprints);
      } catch (error) {
        warn(`blueprint fund unreadable corp=${corporationID}: ${error.message}`);
      }
    }
    return { plans, complete };
  }

  // corpID -> the number of the last plan run started (refresh or
  // refreshAsync): a run that gave the thread back and finds a newer one
  // started meanwhile stops there, before it writes anything more.
  const generations = new Map();
  // corpID -> the refreshAsync running (a promise, with startedAt: the asks
  // count when it started).
  const refreshing = new Map();
  // Every refreshAsync call counts here; a run started at or after a fresh
  // call's count read everything after that call.
  let asks = 0;
  const nextGeneration = (corpID) => {
    const value = (generations.get(corpID) || 0) + 1;
    generations.set(corpID, value);
    return value;
  };

  function failedResult(corpID, error) {
    warn(`refresh failed corp=${corpID}: ${error.message}`);
    return {
      plans: {
        updatedAt: now(), notice: "Plans could not be built", ceoBlockers: [], goals: [], shipBuying: { ...SHIP_BUYING },
        stockpile: { spares: getStockpileSpares(corpID), goals: [] }, divisions: getDivisionLayout(corpID), ...settingsExtras(corpID),
        wage: getJobWage(corpID), funding: getFunding(corpID), blueprints: emptyBlueprints(),
      },
      complete: false,
    };
  }

  // Never throws: a failure is logged and shown as the notice.
  function refresh(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return null;
    known.add(corpID);
    nextGeneration(corpID);
    let result;
    try {
      result = computePlans(corpID);
    } catch (error) {
      result = failedResult(corpID, error);
    }
    return publish(corpID, result);
  }

  // Refresh in steps, giving the thread back between them
  // (pace.js): a large corp's plans took seconds. Resolves the plans. A
  // second call while one runs gets the running one. A refresh (or another
  // refreshAsync) started while this one waits supersedes it: this one stops
  // at its next step and resolves the plans as the newer one left them.
  // beforeRefresh(corpID), optional and awaited first, warms what the plans
  // read (wiring.js: the ore of the mining bases' areas, system by system).
  // options.fresh: a run that began before this call is waited out and a new
  // one started, for a caller that needs the board to show what it changed
  // just before (the industry pass, a claim); a run begun since is joined.
  function refreshAsync(corporationID, options = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return Promise.resolve(null);
    asks += 1;
    const ask = asks;
    const fresh = Boolean(options && options.fresh);
    if (refreshing.has(corpID)) {
      const current = refreshing.get(corpID);
      if (!fresh || current.startedAt >= ask) return current;
      return (async () => {
        let running = refreshing.get(corpID);
        while (running && running.startedAt < ask) {
          await running.catch(() => null);
          running = refreshing.get(corpID);
        }
        return running || startRefresh(corpID);
      })();
    }
    return startRefresh(corpID);
  }

  function startRefresh(corpID) {
    const running = (async () => {
      known.add(corpID);
      if (beforeRefresh) {
        try {
          await slice("beforeRefresh", () => beforeRefresh(corpID));
        } catch (error) {
          warn(`plans not warmed corp=${corpID}: ${error.message}`);
        }
      }
      const generation = nextGeneration(corpID);
      let steps = planSteps(corpID, { checkStock: true });
      const nextStep = () => slice("step", () => steps.next());
      let restarts = 0;
      const scope = typeof readMembers.during === "function" ? readMembers.during : (fn) => fn();
      let ownState = null;
      let result;
      // As computePlans: the board is rebuilt from this run's stock only, so a
      // run that sets none (no needs, no stock, a failure) leaves none. The old
      // board stays up while the run gives the thread back (members keep
      // claiming from it), and is dropped only when the run ends without one.
      const boardBefore = boards.get(corpID);
      const dropStaleBoard = () => {
        if (boards.get(corpID) === boardBefore) boards.delete(corpID);
      };
      try {
        const superseded = await scope(async () => {
          for (;;) {
            await pace();
            if (generations.get(corpID) !== generation) return true;
            // This run's own between-step state (takeRunState), not another run's.
            putRunState(ownState);
            let step;
            try {
              step = nextStep();
            } finally {
              ownState = takeRunState();
            }
            if (step.done && step.value === STOCK_MOVED) {
              // The stock moved under the run: start over, and after a few
              // tries work the plans out in one go (no yield, so the stock
              // the board is built from is the stock the plans read).
              restarts += 1;
              if (restarts > MAX_STOCK_RESTARTS) {
                result = slice("computePlans", () => computePlans(corpID));
                return false;
              }
              steps = planSteps(corpID, { checkStock: true });
              ownState = null;
              continue;
            }
            if (step.done) {
              result = step.value;
              return false;
            }
          }
        });
        if (superseded) return cache.get(corpID) || null;
      } catch (error) {
        result = failedResult(corpID, error);
      }
      dropStaleBoard();
      return slice("publish", () => publish(corpID, result));
    })().finally(() => {
      if (refreshing.get(corpID) === running) refreshing.delete(corpID);
    });
    running.startedAt = asks;
    refreshing.set(corpID, running);
    return running;
  }
  // The worked-out plans become the cached ones (with what follows them).
  function publish(corpID, result) {
    cache.set(corpID, result.plans);
    const priced = blueprintPrice && result.plans.blueprints && result.plans.blueprints.items.length
      ? priceBlueprints(corpID).catch((error) => warn(`blueprint pricing failed corp=${corpID}: ${error.message}`))
      : Promise.resolve();
    // The fund moves only on complete plans, once their blueprints are priced:
    // a partial list (or one not priced yet, as after a restart) would give the fund back.
    if (blueprintFund && result.complete && !funding.has(corpID)) {
      funding.add(corpID);
      priced.then(() => blueprintFund.tick(corpID))
        .then(() => {
          // The window shows the balance after this pass's move, not before it.
          const current = cache.get(corpID);
          if (current && current.blueprints) current.blueprintFund = blueprintFund.describe(corpID, current.blueprints);
        })
        .catch((error) => warn(`blueprint fund failed corp=${corpID}: ${error.message}`))
        .finally(() => funding.delete(corpID));
    }
    if (result.complete) {
      try {
        announce(corpID, result.plans.ceoBlockers);
      } catch (error) {
        warn(`blocker mail failed corp=${corpID}: ${error.message}`);
      }
    }
    return result.plans;
  }

  function describe(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return null;
    const cached = cache.get(corpID);
    const plans = cached && now() - cached.updatedAt < refreshMs ? cached : refresh(corpID);
    if (!corpWork || !plans) return plans;
    let work = null;
    try {
      work = corpWork(corpID) || null;
    } catch (error) {
      warn(`corp work unreadable corp=${corpID}: ${error.message}`);
    }
    return work ? { ...plans, work } : plans;
  }

  // refreshAll is async: each synchronous slice of it (the list read, a plan step, publish) runs under a
  // ledger marker, so the stall watchdog names it while it holds the thread (N1 r2), not only the timer
  // that started it. Between slices (the awaits) no marker is set: the thread is free then.
  const slice = (name, fn) => mainThreadBlockLedger.measurePhase("playerCorp.refreshAll", name, fn);

  // Corp by corp, in steps (refreshAsync). Resolves when done.
  async function refreshAll() {
    let ids = [];
    try {
      ids = slice("list", () => listCorporationIDs()) || [];
    } catch (error) {
      warn(`corporation list unreadable: ${error.message}`);
    }
    for (const id of new Set([...known, ...ids.map((value) => toPositiveInt(value, 0)).filter(Boolean)])) {
      try {
        await refreshAsync(id);
      } catch (error) {
        warn(`refresh failed corp=${id}: ${error.message}`);
      }
    }
  }

  // A pass is running (between its timer and its end): a stop and a start
  // meanwhile arm nothing; the pass arms the next one when it is done.
  let passing = false;
  function schedule() {
    timer = setTimer(mainThreadBlockLedger.wrapTimer("playerCorp.planningRuntime", () => {
      timer = null;
      passing = true;
      // The next pass is armed once this one is done, so passes never overlap.
      refreshAll().finally(() => {
        passing = false;
        if (started && !timer) schedule();
      });
    }), refreshMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  let started = false;
  function start() {
    if (started) return;
    started = true;
    if (!timer && !passing) schedule();
  }

  function stop() {
    started = false;
    if (timer) clearTimer(timer);
    timer = null;
  }

  return Object.freeze({
    blueprintsToBuy: (corporationID) => (cache.get(toPositiveInt(corporationID, 0)) || {}).blueprints || null,
    // PI phase 4: what the corp keeps of each PI good (the last plan's targets), or null.
    piTargets: (corporationID) => {
      const pi = (cache.get(toPositiveInt(corporationID, 0)) || {}).pi;
      if (!pi || !Array.isArray(pi.targets) || !pi.targets.length) return null;
      return Object.fromEntries(pi.targets.map((row) => [row.typeID, row.target]));
    },
    claimJob, claimJobAsync, describe, describeJobBoard, describeCopyGoals, getCopyGoals, setCopyGoal, refreshAsync, getBoard, getDivisionLayout, getJobWage, getStockpileSpares, getWalletLayout, setWalletLayout, getBlockedNotices, setBlockedNotices, blockedNoticesLogin, refresh, refreshAll, releaseJob,
    priceBlueprints, setBlueprintFundDivision, setCenter, dismissProposal, setDivisionLayout, setExploreSettings, setCombatMissionSettings, setHaulRoutes, setJobWage, setSecurityFloor, removeCenter, setCenterDistribution, setStockpileSpares, setPiSurplusWeeks, getPiSurplusWeeks, setMarketStance, setStockReserve, setWalletFloor, shipOrderStatus, start, stop, upgradeGate,
  });
}

// The member service with `plans` added to describeCorporation's data.
// luFleetCore's GetCorp handler spreads that data into the window payload.
const wrapped = new WeakMap();
function withPlans(service, planning) {
  if (!service || !planning || typeof service.describeCorporation !== "function") return service;
  const known = wrapped.get(service);
  if (known && known.planning === planning) return known.wrapper;
  const wrapper = Object.freeze({
    ...service,
    describeCorporation(request = {}) {
      const result = service.describeCorporation(request);
      if (!result || result.success !== true || !result.data) return result;
      let plans = null;
      try {
        plans = planning.describe(result.data.corporationID || request.corporationID);
      } catch (_) {
        plans = null;
      }
      // The nav badge of the Work Queue page: { open, assigned, oldestWaitMin }, nothing more.
      let workQueue;
      try {
        const queue = getActiveWorkQueue();
        workQueue = queue ? queue.summary(result.data.corporationID || request.corporationID) : undefined;
      } catch (_) {
        workQueue = undefined;
      }
      // Corp economy step 3a: what the corp's members owe it for their kits,
      // summed from the member views this read already built (each carries
      // its debt view), not from a second pass over their wallet rows.
      let memberDebt;
      try {
        const members = Array.isArray(result.data.members) ? result.data.members : [];
        memberDebt = getActivePurchases() ? debtTotal(members.map((member) => member && member.debt)) : undefined;
      } catch (_) {
        memberDebt = undefined;
      }
      // The member wallet cap: how many members are at their cap, counted from the same views (each carries atWalletCap).
      let membersAtWalletCap;
      try {
        const members = Array.isArray(result.data.members) ? result.data.members : [];
        membersAtWalletCap = members.some((member) => member && "walletCap" in member)
          ? members.filter((member) => member && member.atWalletCap === true).length : undefined;
      } catch (_) {
        membersAtWalletCap = undefined;
      }
      return { ...result, data: { ...result.data, plans, ...(workQueue ? { workQueue } : {}), ...(memberDebt ? { memberDebt } : {}),
        ...(membersAtWalletCap !== undefined ? { membersAtWalletCap } : {}) } };
    },
  });
  wrapped.set(service, { planning, wrapper });
  return wrapper;
}

// The running planning, for lib/luCommandBridge.js (set by lib/wiring.js).
let activePlanning = null;
function setActivePlanning(planning) {
  activePlanning = planning || null;
}
function getActivePlanning() {
  return activePlanning;
}

module.exports = {
  DEFAULT_REFRESH_MS,
  GROUNDED_ORDER_KINDS,
  MAX_GOALS,
  MAX_PLAN_BLOCKERS,
  NOTICE_GOALS,
  PLANNING_TABLE,
  STOCKPILE_TREE_DEPTH_CAP,
  TREE_DEPTH_CAP,
  createMemberReader,
  addCenterWork,
  createPlanning,
  getActivePlanning,
  setActivePlanning,
  summarizeBoard,
  withPlans,
};
