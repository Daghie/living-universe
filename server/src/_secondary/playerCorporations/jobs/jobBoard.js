"use strict";

// The job board (step 2 spec, "From plan to jobs"): the step 1 plans turned
// into batches members can take. Pure: no I/O, same input -> deepEqual output.
//
// A plan tree node with runs is built in batches. A node's runs are split
// into at most MAX_BATCHES_PER_NODE batches of equal size (the last one
// smaller), so "10 hulls" is ten one-hull batches and "10,000 rockets" is ten
// batches of a tenth each. A batch is READY when the corp has every input on
// hand now (not counting what running jobs will deliver), its blueprint is
// free (a BPO not in a job, or a BPC with runs left), and no other batch
// listed before it took those inputs. Otherwise it WAITS, saying for what.
// Deeper nodes come first, so components are listed ready before the hull
// that needs them.
//
// Reservations (lib/jobs/reservations.js) are batches a member has claimed
// but whose job is not installed yet. Their inputs are taken out of the free
// stock and they stand in for that many batches of their node. Once a job is
// installed raw counts its output as incoming stock, the plan shrinks, and
// the reservation is released.
//
// Input:
//   deriveBoard({
//     plans: [{ goalID, goalName, source: "ship"|"project"|"stockpile", orderKind?, tree, bill }]  // planner output, in planning order;
//                                                                       // orderKind: a ship order's kind (starter, replacement, upgrade, refit)
//     staticData: { getBlueprintForProduct(typeID), isMineral(typeID) }          // the planner's
//     onHand: { [typeID]: quantity }                                       // corp stock without incoming jobs
//     blueprints: [{ itemID, typeID, isCopy, runs, materialEfficiency, timeEfficiency, inJob,
//                    jobID (in-job and incoming entries), incoming (incoming copies, itemID 0) }]
//     reservations: [{ key, nodeKey, typeID, items: { [typeID]: quantity }, blueprintItemID, runs, memberID }]
//     heldKeys: [key]  // every batch key a claim still holds, installed ones too
//   })
// A new batch never takes a held key: a node's batches are numbered from the
// count of its claims, past any key still held. An installed claim holds no
// stock (its inputs are gone, its output is incoming) but keeps its key until
// it is released, so a batch listed meanwhile must not reuse it.
// Invention (step 3): a plan node with activity "copy" becomes one copy job
// (activity 5: `runs` copies of `licensedRuns` runs each from the corp's
// T1 original into Blueprints); one with activity "invention" becomes
// invention jobs (activity 8), one per T1 copy, each as many attempts as
// that copy has runs left, with the node's datacores per attempt and its
// decryptor when the free stock covers the batch (raw takes one per run).
// A T2 item built only from copies is batched copy by copy, as many runs as
// each copy has.
//
// Step 11a (industry centers): with `stations` the board is derived over several
// offices. stations: [{ stationID, onHand, blueprints }] (the first is the
// default, the HQ); manufacturing / research: the station IDs of the hubs for
// each role, in the order that breaks ties (HQ first, then by station ID);
// choices: { [jobKey]: stationID } the choice kept from the last board (sticky
// while that hub is a hub and has the blueprint); cost(stationID,
// blueprintTypeID, runs, blueprintItemID) -> ISK or null; offers(stationID, activityID) -> bool.
// Each batch then carries `stationID`: among the role's hubs where a free
// blueprint sits (and, for copying and invention, where the activity is
// offered), the lowest job cost (equal when any hub has no quote), then the
// most of the batch's inputs on hand there, then the HQ, then the lowest
// station ID. A batch is READY on its station's stock alone. reservations
// carry `stationID` too. The result adds `stations: { [jobKey]: stationID }`.
// Without `stations` nothing changes.
//
// Builds from copies (industry blueprints plan, decision 2): `copyable` lists
// the blueprint types a member can copy (an industrialist with the copying
// skills, a copying facility where the corp's original sits). A batch of
// such a type takes a copy with enough runs, never the original. Its batches
// are sized by the copies (copyModeSizes): one per free copy, then from
// copies in use ("waiting for a copy in use"), then the rest ("waiting for a
// copy"), none bigger than a copy can be. When the copies the corp has
// (free, in a job, or on the way) do not cover the batches waiting for one,
// one copy job per type is listed from the original (nodeKey
// "copies/<blueprintTypeID>", the first waiting batch's goal and priority):
// enough copies for those batches plus one spare (lib/jobs/blueprintCopies
// copiesToMake), at most MAX_COPIES; each copy the runs of a batch (an item
// made 1 per run) or the blueprint's max runs per copy (a bulk item). It
// carries copyFor { batchRuns, perRun, maxRuns } so the worker caps a bulk
// copy job at 24 hours for the member who installs it. The owner's cap is a
// ceiling (blueprintCopies copiesRoomAt): a new copy job makes at most the
// room left under ten copies in the CORP (BPCs plus the copies queued or
// running anywhere; owner rule 7 Dec). The owner's exception adds one copy,
// sized for the waiting batch runs no copy the build can USE covers (a copy at
// a center the build cannot reach does not count; owner rule 8 Dec), at a
// center that both researches and manufactures.
// A type not in
// `copyable` builds from its original as before. Invention copies are
// unchanged; copies go to invention first: the copy runs invention attempts
// still need are held on specific copies at research hubs (best fit, once
// for the whole corp), a build (any type) never takes a copy with runs held
// unless other copies can hold them instead (the hold moves there), and
// invention takes copies only, held ones first. A copy job ranks its
// stations by the best original there (bestOriginalFirst). With stations, only copies at the manufacturing hubs
// count for the builds, and their copy job runs at a research hub that builds
// too. The output adds inventionHeld { [copy itemID]: runs } and, with
// stations, buildStations and copyStations (for the worker's copy rules).
// jobTimeFactor (optional): eve.js's job time factor, for the 30-day job cap.
// A plan with minBatchRuns (a bulk stock goal, decision 3) splits its top
// node into batches of at least that many runs.
//
// Copy goals (owner 2 Dec, corp-wide count 7 Dec): copyGoals [{ stationID,
// blueprintTypeID, goal }] and copyGoalFacts(blueprintTypeID) -> copyFactsOf
// plus productTypeID, name and skills. After the builds' copies, one copy job
// per goal whose pile (copiesInCorp: copies held anywhere plus copy jobs
// anywhere) is under the goal: copies = min(goal - pile, MAX_COPIES,
// copiesRoomAt), a strict cap (no build exception), from a free original at
// that center. Its runs per copy are the largest waiting batch of the type,
// else the blueprint's max runs; the job carries copyGoal (the tab's tag) and
// copyFor (the installer's 24 h cut). A goal at 0 lists nothing.
//
// Output:
//   { jobs: [{ key, nodeKey, batch, goalID, goalName, source, orderKind?, kind: "manufacture"|"copy"|"invention", role: "industrialist",
//              activityID, licensedRuns?, productTypeID?, decryptorTypeID?, copyFor?, copyGoal?,
//              typeID, name, runs, blueprint: { itemID, typeID, isCopy, me, te }, inputs: [{ typeID, quantity }],
//              skills: [{ typeID, level }], status: "ready"|"waiting", waitingFor: [{ typeID, short }], reason }],
//     claimed: [{ key, nodeKey, kind, typeID, runs, memberID }],
//     minerals: [{ typeID, name, short }],     // the plans' mineral shortfall: what miners and reprocessing must supply
//     iceProducts: [{ typeID, name, short }],  // the same for ice products (staticData.isIceProduct): ice miners and reprocessing
//     copyable: [blueprintTypeID],             // the input's, sorted (the worker's research gate reads it)
//     inventionHeld?, buildStations?, copyStations? }

const { materialQuantity } = require("../planner/planner");
const { MAX_COPIES, bestOriginalFirst, copiesInCorp, copiesRoomAt, copiesToMake, copyCapFor, copyCapReached, copyExceptionAt, copyFactsOf, copyRunsFor, splitRuns } = require("./blueprintCopies");

const MAX_BATCHES_PER_NODE = 10;
// A node built from copies only, or invented, batches copy by copy: at most this many.
const MAX_COPY_BATCHES_PER_NODE = 50;
const ACTIVITY_MANUFACTURING = 1;
const ACTIVITY_COPYING = 5;
const ACTIVITY_INVENTION = 8;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function batchSizes(runs) {
  return splitRuns(runs, { count: MAX_BATCHES_PER_NODE });
}

// eve.js's limit on one job (industryConstants MAX_JOB_LENGTH_SECONDS, 30
// days): it refuses a job whose runs before the last take longer. The most
// runs a manufacturing batch may have at the recipe's base time times the
// server's job time factor when it makes jobs longer (eve.js's
// industryJobSpeedMultiplier under 1: a factor of 1 / multiplier over 1);
// skills and TE only shorten a run. Infinity when the time is unknown.
const MAX_JOB_LENGTH_SECONDS = 30 * 24 * 3600;
function maxJobRunsOf(definition, timeFactor = 1) {
  const activity = definition && definition.activities && definition.activities.manufacturing;
  const time = (Number(activity && activity.time) || 0) * Math.max(1, Number(timeFactor) || 1);
  return time > 0 ? Math.floor(MAX_JOB_LENGTH_SECONDS / time) + 1 : Infinity;
}

function recipeOf(staticData, typeID) {
  const definition = staticData.getBlueprintForProduct(typeID);
  const activity = definition && definition.activities && definition.activities.manufacturing;
  if (!activity) return null;
  return {
    materials: (Array.isArray(activity.materials) ? activity.materials : [])
      .map((entry) => ({ typeID: toPositiveInt(entry && entry.typeID, 0), quantity: toPositiveInt(entry && entry.quantity, 0) }))
      .filter((entry) => entry.typeID && entry.quantity)
      .sort((a, b) => a.typeID - b.typeID),
    skills: (Array.isArray(activity.skills) ? activity.skills : [])
      .map((entry) => ({ typeID: toPositiveInt(entry && entry.typeID, 0), level: toPositiveInt(entry && entry.level, 0) }))
      .filter((entry) => entry.typeID),
  };
}

// Every node with runs, deepest first, then in tree order; with its key.
function buildNodes(plan) {
  const out = [];
  function walk(node, path, depth) {
    const nodePath = path ? `${path}.${node.typeID}` : String(node.typeID);
    for (const child of node.children || []) walk(child, nodePath, depth + 1);
    if (node.runs > 0) out.push({ node, depth, nodeKey: `${plan.goalID}/${nodePath}` });
  }
  walk(plan.tree, "", 0);
  // Stable: deeper first; equal depth keeps tree order.
  return out.map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => (b.depth - a.depth) || (a.index - b.index));
}

function freeOf(onHand) {
  const free = new Map();
  for (const [key, value] of Object.entries(onHand || {})) {
    const typeID = toPositiveInt(key, 0);
    const quantity = toPositiveInt(value, 0);
    if (typeID && quantity) free.set(typeID, quantity);
  }
  return free;
}

function byTypeOf(blueprints) {
  const byType = new Map();
  for (const entry of blueprints || []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    if (!typeID) continue;
    if (!byType.has(typeID)) byType.set(typeID, []);
    byType.get(typeID).push(entry);
  }
  return byType;
}

function deriveBoard(input = {}) {
  const { plans = [], staticData, onHand = {}, blueprints = [], reservations = [] } = input;
  if (!staticData || typeof staticData.getBlueprintForProduct !== "function") {
    throw new TypeError("deriveBoard requires staticData.getBlueprintForProduct");
  }
  // One stock and blueprint list per station (step 11a); without `stations`
  // a single implicit station 0 holds onHand and blueprints.
  const stationList = Array.isArray(input.stations) && input.stations.length ? input.stations : null;
  const multi = Boolean(stationList);
  const states = new Map();
  if (multi) {
    for (const station of stationList) {
      states.set(toPositiveInt(station.stationID, 0), { free: freeOf(station.onHand), byType: byTypeOf(station.blueprints) });
    }
  } else {
    states.set(0, { free: freeOf(onHand), byType: byTypeOf(blueprints) });
  }
  const defaultStation = multi ? toPositiveInt(stationList[0].stationID, 0) : 0;
  let free = null;
  let blueprintsByType = null;
  function useStation(stationID) {
    const state = states.get(stationID) || states.get(defaultStation);
    free = state.free;
    blueprintsByType = state.byType;
  }
  useStation(defaultStation);
  // Every station's blueprints together: copy batching and "is there an
  // original" look at the whole corp (the same map without stations).
  const globalByType = multi ? byTypeOf(stationList.flatMap((station) => station.blueprints || [])) : blueprintsByType;
  const stationIDs = multi ? [...states.keys()] : [];
  const hubIDs = (list) => {
    const wanted = (Array.isArray(list) ? list : []).map((id) => toPositiveInt(id, 0)).filter((id) => states.has(id));
    return wanted.length ? wanted : stationIDs;
  };
  const manufacturingIDs = hubIDs(input.manufacturing);
  const researchIDs = hubIDs(input.research);
  const choices = input.choices && typeof input.choices === "object" ? input.choices : {};
  const stationOfJob = {};
  const busyBlueprints = new Set();
  const copyRunsTaken = new Map();
  const claimedByNode = new Map();
  const claimed = [];
  // Batch keys no new batch may take: every claim's, and each one listed here.
  const takenKeys = new Set((Array.isArray(input.heldKeys) ? input.heldKeys : []).filter(Boolean).map(String));
  for (const reservation of reservations) {
    if (!reservation) continue;
    if (reservation.key) takenKeys.add(String(reservation.key));
    useStation(toPositiveInt(reservation.stationID, 0));
    for (const [key, value] of Object.entries(reservation.items || {})) {
      const typeID = toPositiveInt(key, 0);
      if (typeID) free.set(typeID, Math.max(0, (free.get(typeID) || 0) - toPositiveInt(value, 0)));
    }
    const blueprintItemID = toPositiveInt(reservation.blueprintItemID, 0);
    if (blueprintItemID) {
      busyBlueprints.add(blueprintItemID);
      copyRunsTaken.set(blueprintItemID, (copyRunsTaken.get(blueprintItemID) || 0) + toPositiveInt(reservation.runs, 0));
    }
    claimedByNode.set(reservation.nodeKey, (claimedByNode.get(reservation.nodeKey) || 0) + 1);
    claimed.push({
      key: reservation.key,
      nodeKey: reservation.nodeKey,
      kind: reservation.kind || "manufacture",
      typeID: toPositiveInt(reservation.typeID, 0) || null,
      runs: toPositiveInt(reservation.runs, 0),
      memberID: reservation.memberID || null,
      ...(reservation.stationID ? { stationID: reservation.stationID } : {}),
    });
  }
  useStation(defaultStation);
  // eve.js's job time factor (1 / industryJobSpeedMultiplier): over 1 the
  // server makes jobs longer, and batches are cut to its 30-day job limit.
  const jobTimeFactor = Math.max(1, Number(input.jobTimeFactor) || 1);
  // Blueprint types built from copies (decision 2).
  const copyable = new Set((Array.isArray(input.copyable) ? input.copyable : []).map((id) => toPositiveInt(id, 0)).filter(Boolean));
  // A free blueprint of that type for a batch of `runs`: a BPO not in a job
  // and not claimed, else a BPC with enough runs left. BPOs first, best ME.
  // copiesOnly: never the BPO (a type built from copies). mode "build": a
  // copy with runs held for invention last, and only when other copies can
  // hold those runs instead (pure: the hold moves only when the pick is kept,
  // takeForBuild); mode "invention": held copies first.
  function pickBlueprint(blueprintTypeID, runs, copiesOnly = false, mode = null) {
    const forBuild = mode === "build";
    const heldOf = (entry) => (forBuild ? heldRuns.get(toPositiveInt(entry.itemID, 0)) || 0 : 0);
    const heldFirst = (entry) => (mode === "invention" && heldRuns.get(toPositiveInt(entry.itemID, 0)) ? 0 : 1);
    const candidates = (blueprintsByType.get(blueprintTypeID) || []).slice().sort((a, b) =>
      (Number(a.isCopy) - Number(b.isCopy)) ||
      (heldFirst(a) - heldFirst(b)) ||
      (Number(heldOf(a) > 0) - Number(heldOf(b) > 0)) ||
      ((Number(b.materialEfficiency) || 0) - (Number(a.materialEfficiency) || 0)) ||
      (toPositiveInt(a.itemID, 0) - toPositiveInt(b.itemID, 0)));
    for (const entry of candidates) {
      const itemID = toPositiveInt(entry.itemID, 0);
      if (!itemID || entry.inJob) continue;
      if (!entry.isCopy) {
        if (copiesOnly) continue;
        if (busyBlueprints.has(itemID)) continue;
        return entry;
      }
      const left = toPositiveInt(entry.runs, 0) - (copyRunsTaken.get(itemID) || 0);
      if (left < runs || busyBlueprints.has(itemID)) continue;
      const held = heldOf(entry);
      if (held && heldRoomElsewhere(blueprintTypeID, itemID) < held) continue;
      return entry;
    }
    return null;
  }

  // Batch sizes for `runs` from copies of a blueprint type: the free copies
  // with the most runs first, each batch as many runs as one copy has left;
  // what no copy covers is listed in batches of `fallback` (waiting).
  function copySizes(blueprintTypeID, runs, fallback) {
    const sizes = [];
    let left = toPositiveInt(runs, 0);
    const copies = (globalByType.get(blueprintTypeID) || [])
      .filter((entry) => entry.isCopy && !entry.inJob && toPositiveInt(entry.itemID, 0) && !busyBlueprints.has(toPositiveInt(entry.itemID, 0)))
      .map((entry) => toPositiveInt(entry.runs, 0) - (copyRunsTaken.get(toPositiveInt(entry.itemID, 0)) || 0))
      .filter((value) => value > 0)
      .sort((a, b) => b - a);
    for (const copyRuns of copies) {
      if (left <= 0 || sizes.length >= MAX_COPY_BATCHES_PER_NODE) break;
      const size = Math.min(copyRuns, left);
      sizes.push(size);
      left -= size;
    }
    const step = Math.max(1, toPositiveInt(fallback, 1));
    while (left > 0 && sizes.length < MAX_COPY_BATCHES_PER_NODE) {
      const size = Math.min(step, left);
      sizes.push(size);
      left -= size;
    }
    return sizes;
  }

  const hasOriginal = (blueprintTypeID) => (globalByType.get(blueprintTypeID) || []).some((entry) => !entry.isCopy);

  // Decision 2: batches of a type built from copies, sized by the copies the
  // builds can use (at the manufacturing hubs with stations): one batch per
  // free copy (its runs left, at most `cap` runs, which is a batch's runs for
  // an item made 1 per run, a copy's max runs for a bulk one), then the same
  // from copies in use (busy this pass or in a job), then from copies on the
  // way, then what no copy holds, split as before (splitRuns, at most
  // `maxRuns` a batch). A copy with runs held for invention is not used. No
  // batch under minRuns while the runs left are at least that; with
  // useShortCopies (no original makes new copies) a copy's last runs still
  // make one batch, and minRuns binds only the rest.
  // -> [{ runs, source: "free" | "inuse" | "none" }]
  function copyModeSizes(blueprintTypeID, total, { cap, minRuns = 0, maxRuns, count, useShortCopies = false }) {
    const out = [];
    let left = toPositiveInt(total, 0);
    const stations = multi ? manufacturingIDs.map((id) => states.get(id).byType) : [globalByType];
    const sources = [];
    for (const byType of stations) {
      for (const entry of byType.get(blueprintTypeID) || []) {
        if (!entry.isCopy) continue;
        const itemID = toPositiveInt(entry.itemID, 0);
        if (itemID && heldRuns.get(itemID)) continue;
        const runs = toPositiveInt(entry.runs, 0) - (itemID ? copyRunsTaken.get(itemID) || 0 : 0);
        if (runs <= 0) continue;
        const rank = !itemID ? 2 : entry.inJob || busyBlueprints.has(itemID) ? 1 : 0;
        sources.push({ runs, rank, itemID });
      }
    }
    sources.sort((a, b) => (a.rank - b.rank) || (b.runs - a.runs) || (a.itemID - b.itemID));
    for (const source of sources) {
      let room = source.runs;
      let first = true;
      while (left > 0 && out.length < MAX_COPY_BATCHES_PER_NODE) {
        const runs = Math.min(room, left, Math.max(1, cap));
        if (!useShortCopies && runs < minRuns && left >= minRuns) break;
        out.push({ runs, source: source.rank === 0 && first ? "free" : source.rank === 2 ? "none" : "inuse" });
        first = false;
        room -= runs;
        left -= runs;
        if (room <= 0) break;
      }
    }
    if (left > 0 && out.length < MAX_COPY_BATCHES_PER_NODE) {
      const slots = MAX_COPY_BATCHES_PER_NODE - out.length;
      let rest = splitRuns(left, { count: Math.min(count, slots), maxCount: slots, minRuns, maxRuns });
      if (rest.some((runs) => runs > maxRuns)) rest = Array(slots).fill(maxRuns);
      for (const runs of rest) out.push({ runs, source: "none" });
    }
    return out;
  }

  // ---- step 11a: which station builds a batch ----

  // Share of a batch's inputs on hand at the current station, 0 to 1.
  function coverage(inputs) {
    if (!inputs.length) return 1;
    let sum = 0;
    for (const line of inputs) sum += Math.min(line.quantity, free.get(line.typeID) || 0) / line.quantity;
    return sum / inputs.length;
  }

  // The station for one batch among `ids`. probe(stationID) answers
  // { chosen (a free blueprint there or null), hasType (the blueprint type is
  // there at all), inputs } with the station's stock in `free`.
  // prefer(a, b): orders the stations' chosen blueprints before cost and
  // coverage (a copy job: the best original first, bestOriginalFirst).
  // strict (a build from copies): the kept station must have a free copy for
  // the batch, unless no station has one.
  function rankStations(job, ids, probe, activityID, withCost, prefer = null, strict = false) {
    const rows = ids.map((id, order) => {
      useStation(id);
      const found = probe(id);
      let offered = true;
      if (typeof input.offers === "function") {
        try {
          offered = Boolean(input.offers(id, activityID));
        } catch (_) {
          offered = false;
        }
      }
      return { id, order, ...found, offered, coverage: coverage(found.inputs) };
    });
    // The station kept from the last board, while it still has the blueprint
    // type (a busy original keeps its batch). A build from copies counts only
    // copies, and keeps its station only while a free copy is there or none
    // is free anywhere, so it never waits beside an original while copies sit
    // at another hub. A copy job always ranks by its prefer rule.
    const kept = toPositiveInt(choices[job.key], 0);
    const keptRow = prefer ? null : rows.find((row) => row.id === kept);
    if (keptRow && keptRow.hasType && keptRow.offered && (!strict || keptRow.chosen || !rows.some((row) => row.chosen && row.offered))) return kept;
    const tiers = [(row) => row.chosen && row.offered, (row) => row.chosen, (row) => row.hasType && row.offered, (row) => row.hasType, () => true];
    let pool = [];
    for (const tier of tiers) {
      pool = rows.filter(tier);
      if (pool.length) break;
    }
    if (withCost && pool.length > 1 && typeof input.cost === "function") {
      const costs = pool.map((row) => {
        try {
          const cost = Number(input.cost(row.id, withCost.blueprintTypeID, withCost.runs, row.chosen ? toPositiveInt(row.chosen.itemID, 0) : 0));
          return Number.isFinite(cost) ? cost : null;
        } catch (_) {
          return null;
        }
      });
      // A hub with no quote makes the costs equal: nothing is compared.
      if (costs.every((cost) => cost !== null)) pool.forEach((row, index) => { row.cost = costs[index]; });
    }
    pool.sort((a, b) => (prefer && a.chosen && b.chosen ? prefer(a.chosen, b.chosen) : 0) ||
      ((a.cost !== undefined && b.cost !== undefined ? a.cost - b.cost : 0)) ||
      (Math.round(b.coverage * 1e9) - Math.round(a.coverage * 1e9)) || (a.order - b.order));
    return pool[0].id;
  }

  function assign(job, stationID) {
    job.stationID = stationID;
    stationOfJob[job.key] = stationID;
    useStation(stationID);
  }
  const runsOfClaims = (nodeKey) => reservations
    .filter((entry) => entry && entry.nodeKey === nodeKey)
    .reduce((sum, entry) => sum + toPositiveInt(entry.runs, 0), 0);

  // The first batch number from `from` on whose key nobody holds; taken by
  // the batch it is given to.
  function freeBatch(nodeKey, from) {
    let batch = from;
    while (takenKeys.has(`${nodeKey}#${batch}`)) batch += 1;
    takenKeys.add(`${nodeKey}#${batch}`);
    return batch;
  }

  function baseJob(plan, node, nodeKey, from, runs) {
    const batch = freeBatch(nodeKey, from);
    return {
      key: `${nodeKey}#${batch}`,
      nodeKey,
      batch,
      goalID: plan.goalID,
      goalName: plan.goalName || null,
      source: plan.source || "project",
      // The work queue's priority tells a member with no ship from an upgrade.
      ...(plan.orderKind ? { orderKind: plan.orderKind } : {}),
      ...(typeof plan.grounded === "boolean" ? { grounded: plan.grounded } : {}),
      kind: "manufacture",
      role: "industrialist",
      activityID: ACTIVITY_MANUFACTURING,
      typeID: node.typeID,
      name: node.name || null,
      runs,
      blueprint: null,
      inputs: [],
      skills: [],
      status: "waiting",
      waitingFor: [],
      reason: null,
    };
  }

  function markReady(job, chosen) {
    job.waitingFor = job.inputs
      .map((line) => ({ typeID: line.typeID, short: Math.max(0, line.quantity - (free.get(line.typeID) || 0)) }))
      .filter((line) => line.short > 0);
    if (job.waitingFor.length) {
      job.reason = "inputs short";
      return;
    }
    // Ready: its inputs and blueprint are spoken for in this listing.
    job.status = "ready";
    for (const line of job.inputs) free.set(line.typeID, (free.get(line.typeID) || 0) - line.quantity);
    // One job at a time on a blueprint, copy or original (raw puts the job on it).
    if (chosen.isCopy) copyRunsTaken.set(job.blueprint.itemID, (copyRunsTaken.get(job.blueprint.itemID) || 0) + job.runs);
    busyBlueprints.add(job.blueprint.itemID);
  }

  function chosenBlueprint(chosen, blueprintTypeID, me) {
    return {
      itemID: toPositiveInt(chosen.itemID, 0),
      typeID: blueprintTypeID,
      isCopy: Boolean(chosen.isCopy),
      me,
      te: Number(chosen.timeEfficiency) || 0,
    };
  }

  // T1 copies from the corp's original, for invention (and, decision 2, for
  // the batches of a type built from copies): one job, returned (null when a
  // claim already stands in for it).
  // ids: the stations it may run at (the research hubs; for builds, those
  // that are manufacturing hubs too, where the builds can reach the copies).
  function copyJobs(plan, node, nodeKey, ids = researchIDs) {
    if (claimedByNode.get(nodeKey)) return null;
    const blueprintTypeID = toPositiveInt(node.typeID, 0);
    const job = baseJob(plan, node, nodeKey, 0, toPositiveInt(node.runs, 0));
    job.kind = "copy";
    job.activityID = ACTIVITY_COPYING;
    // Named by the T1 item, as research and copying claims are.
    job.typeID = toPositiveInt(node.productTypeID, 0) || blueprintTypeID;
    job.name = null; // the node names the blueprint; the window names the item
    job.licensedRuns = Math.max(1, toPositiveInt(node.licensedRuns, 1));
    job.skills = Array.isArray(node.skills) ? node.skills : [];
    jobs.push(job);
    // The free original with the best ME (then TE, then the lowest itemID),
    // as the planner bills it: its copies get its ME/TE.
    const freeOriginal = () => (blueprintsByType.get(blueprintTypeID) || [])
      .filter((entry) => !entry.isCopy && toPositiveInt(entry.itemID, 0) && !entry.inJob && !busyBlueprints.has(toPositiveInt(entry.itemID, 0)))
      .sort(bestOriginalFirst)[0] || null;
    if (multi) {
      assign(job, rankStations(job, ids, () => ({
        chosen: freeOriginal(), hasType: (blueprintsByType.get(blueprintTypeID) || []).some((entry) => !entry.isCopy), inputs: [],
      }), ACTIVITY_COPYING, null, bestOriginalFirst));
    }
    const chosen = freeOriginal();
    if (!chosen) {
      job.reason = hasOriginal(blueprintTypeID) ? "blueprint busy" : "no blueprint";
      return job;
    }
    job.blueprint = chosenBlueprint(chosen, blueprintTypeID, Number(chosen.materialEfficiency) || 0);
    markReady(job, chosen);
    return job;
  }

  // Decision 2: the batches of a type built from copies that found no copy,
  // by blueprint type (in listing order): { plan, productTypeID, facts, runs: [] }.
  const needsCopy = new Map();
  // The largest batch of each type built from copies: what a spare copy must hold.
  const largestBatch = new Map();

  // Copy runs invention attempts still need, held on specific copies, once
  // for the whole corp: copy itemID -> runs held. Copies go to invention
  // first; a build takes a copy with runs held only when other free copies
  // can hold them instead.
  const heldRuns = new Map();
  // With stations, a copy's station; holds sit only at research hubs, where invention runs.
  const stationOfCopy = new Map();
  if (multi) {
    for (const station of stationList) {
      for (const entry of station.blueprints || []) {
        if (toPositiveInt(entry && entry.itemID, 0)) stationOfCopy.set(toPositiveInt(entry.itemID, 0), toPositiveInt(station.stationID, 0));
      }
    }
  }
  const atResearch = (entry) => !multi || researchIDs.includes(stationOfCopy.get(toPositiveInt(entry.itemID, 0)));
  const freeCopies = (blueprintTypeID) => (globalByType.get(blueprintTypeID) || []).filter((entry) => entry.isCopy &&
    toPositiveInt(entry.itemID, 0) && !entry.inJob && !busyBlueprints.has(toPositiveInt(entry.itemID, 0)) && atResearch(entry));
  const runsLeftOf = (entry) => toPositiveInt(entry.runs, 0) - (copyRunsTaken.get(toPositiveInt(entry.itemID, 0)) || 0);
  // Holds `runs` on free copies of the type: the smallest copy whose room
  // covers what is left of the hold (best fit, so a long bulk copy stays the
  // builds'), else the one with the most room, and on to the next.
  function holdOn(blueprintTypeID, runs, skipItemID = 0) {
    let left = runs;
    const room = (entry) => runsLeftOf(entry) - (heldRuns.get(toPositiveInt(entry.itemID, 0)) || 0);
    const copies = freeCopies(blueprintTypeID).filter((copy) => toPositiveInt(copy.itemID, 0) !== skipItemID);
    while (left > 0) {
      const open = copies.filter((copy) => room(copy) > 0);
      if (!open.length) break;
      const fits = open.filter((copy) => room(copy) >= left)
        .sort((a, b) => (room(a) - room(b)) || (toPositiveInt(a.itemID, 0) - toPositiveInt(b.itemID, 0)));
      const entry = fits[0] || open.sort((a, b) => (room(b) - room(a)) || (toPositiveInt(a.itemID, 0) - toPositiveInt(b.itemID, 0)))[0];
      const take = Math.min(left, room(entry));
      const itemID = toPositiveInt(entry.itemID, 0);
      heldRuns.set(itemID, (heldRuns.get(itemID) || 0) + take);
      left -= take;
    }
  }
  // The runs other free copies of the type could still hold.
  function heldRoomElsewhere(blueprintTypeID, itemID) {
    return freeCopies(blueprintTypeID).filter((copy) => toPositiveInt(copy.itemID, 0) !== itemID)
      .reduce((sum, copy) => sum + Math.max(0, runsLeftOf(copy) - (heldRuns.get(toPositiveInt(copy.itemID, 0)) || 0)), 0);
  }
  // A build keeps a copy: the runs held on it move to other free copies.
  function takeForBuild(blueprintTypeID, itemID) {
    const held = heldRuns.get(itemID) || 0;
    if (!held) return;
    heldRuns.delete(itemID);
    holdOn(blueprintTypeID, held, itemID);
  }
  // An invention batch took `runs` off a copy: that much less is held, on it first.
  function releaseHold(blueprintTypeID, itemID, runs) {
    let left = runs;
    const ids = [itemID, ...freeCopies(blueprintTypeID).map((copy) => toPositiveInt(copy.itemID, 0)).filter((id) => id !== itemID)];
    for (const id of ids) {
      if (left <= 0) break;
      const held = heldRuns.get(id) || 0;
      const take = Math.min(held, left);
      if (!take) continue;
      if (held - take > 0) heldRuns.set(id, held - take);
      else heldRuns.delete(id);
      left -= take;
    }
  }
  for (const plan of plans) {
    if (!plan || !plan.tree) continue;
    for (const { node, nodeKey } of buildNodes(plan)) {
      if (node.activity !== "invention") continue;
      const typeID = toPositiveInt(node.blueprint && node.blueprint.typeID, 0);
      const runs = Math.max(0, toPositiveInt(node.runs, 0) - runsOfClaims(nodeKey));
      if (typeID && runs) holdOn(typeID, runs);
    }
  }

  // Research hubs that build too: where copies for builds are made.
  const bothIDs = researchIDs.filter((id) => manufacturingIDs.includes(id));

  // The owner's cap (blueprintCopies MAX_COPIES_PER_BLUEPRINT) is a ceiling
  // over the corp's pile (copies held ANYWHERE, the copies copy jobs queued
  // or running anywhere will make); a new job is clamped to the room left,
  // and a corp at the cap gets no new copy job. The owner's exception may
  // still add one copy for a waiting batch no copy anywhere covers.
  // Every station's blueprints together: the corp-wide cap counts copies held
  // at any center, not only the one the job runs at (owner rule 7 Dec). Each
  // entry keeps the office it was read from, so a copy that cannot be used at
  // a build hub can be named on the Copying page (owner rule 8 Dec).
  const capBlueprints = multi
    ? stationList.flatMap((station) => (station.blueprints || []).map((entry) => ({
      ...entry, stationID: toPositiveInt(entry && entry.stationID, 0) || toPositiveInt(station.stationID, 0),
    })))
    : (Array.isArray(blueprints) ? blueprints : []);
  // The copy jobs this pass lists: a second consumer (the next invention copy
  // node, the builds' copy) must see them before it passes the same check.
  const copyListed = [];
  // Copies the builds cannot reach (a shortfall that got no copy): the Copying
  // page names the pile and the build hub it cannot be used at (owner 8 Dec).
  const copyBlocked = [];
  const copyJobsForCap = () => [...reservations, ...copyListed];
  // The cap is 10, or the CEO's highest goal for the type (P3, 17 Dec).
  const copyPile = (blueprintTypeID) => ({
    blueprints: capBlueprints, jobs: copyJobsForCap(), blueprintTypeID, cap: copyCapFor(blueprintTypeID, input.copyGoals),
  });
  const copyCapAt = (blueprintTypeID) => copyCapReached(copyPile(blueprintTypeID));
  // A copy job listed READY is on the way: its copies count for the cap.
  const noteCopyJob = (job, blueprintTypeID) => {
    if (!job || job.status !== "ready" || !toPositiveInt(job.runs, 0)) return;
    copyListed.push({
      activityID: ACTIVITY_COPYING, blueprintTypeID, runs: toPositiveInt(job.runs, 0),
      licensedRuns: Math.max(1, toPositiveInt(job.licensedRuns, 1)),
      ...(multi ? { stationID: toPositiveInt(job.stationID, 0) } : {}),
    });
  };
  // The ceiling: a new normal copy job makes at most the room left under the
  // corp's cap (a corp at nine makes one copy). No room: no job.
  const clampCopyJob = (job, blueprintTypeID) => {
    if (!job || job.status !== "ready") return job;
    const room = copiesRoomAt(copyPile(blueprintTypeID));
    if (room > 0) {
      job.runs = Math.min(toPositiveInt(job.runs, 1), room);
      return job;
    }
    const at = jobs.indexOf(job);
    if (at >= 0) jobs.splice(at, 1);
    return null;
  };
  // The copy stations of a job (the hub list it may run at).
  const copyStationIDs = (ids) => (multi ? ids : [0]);

  // One copy job per type whose copies do not cover its waiting batches.
  // Only copies where the builds can take them count (with hubs: at the
  // manufacturing hubs), less the runs invention holds.
  function copiesForBuilds() {
    const buildStations = multi ? manufacturingIDs.map((id) => states.get(id).byType) : [globalByType];
    for (const [blueprintTypeID, need] of needsCopy) {
      const existing = [];
      for (const byType of buildStations) {
        for (const entry of byType.get(blueprintTypeID) || []) {
          if (!entry.isCopy) continue;
          const itemID = toPositiveInt(entry.itemID, 0);
          // A copy with runs held for invention is not the builds' (it may
          // become theirs only when another copy can hold the runs).
          if (itemID && heldRuns.get(itemID)) continue;
          // In a job or on the way (itemID 0) too: they come back with runs.
          const left = toPositiveInt(entry.runs, 0) - (itemID ? copyRunsTaken.get(itemID) || 0 : 0);
          if (left > 0) existing.push(left);
        }
      }
      // Each copy can take the largest batch of the type, so the spare it leaves is a whole one.
      const spareRuns = Math.max(largestBatch.get(blueprintTypeID) || 0, ...need.runs);
      const { licensedRuns } = copyRunsFor({ batchRuns: spareRuns, perRun: need.facts.perRun, maxRuns: need.facts.maxRuns });
      const made = copiesToMake({ existing: existing.filter((runs) => runs > 0), batches: need.runs, licensedRuns, spareRuns });
      if (!made.uncovered || !made.copies) continue;
      // The owner's cap: no new copy job of the type while the corp's pile is
      // full; a corp under the cap may still take it, clamped to the room left
      // (the ceiling, copiesRoomAt).
      const ids = bothIDs.length ? bothIDs : researchIDs;
      const stations = copyStationIDs(ids);
      const open = stations.filter(() => !copyCapAt(blueprintTypeID));
      if (!open.length) {
        // The owner's exception (BPC EXCEPTION A, revised 8 Dec): one copy for
        // the waiting batch runs no copy the build CAN USE covers. The
        // coverage is the builds' own (the manufacturing-hub copies above), not
        // copies at a center the build cannot reach. The copy must be made at a
        // center that both researches and manufactures: the waiting batch's
        // own build hub when it researches, else the first such center with a
        // free original. With none, no copy: the Copying page says where the
        // copies are and where they cannot be used.
        const batchRuns = Math.max(0, ...need.runs);
        // The builds' usable runs: copies at the manufacturing hubs (existing)
        // plus the copy jobs queued or listed this pass for a build hub.
        const usable = existing.filter((runs) => runs > 0);
        for (const job of copyJobsForCap()) {
          if (!job || toPositiveInt(job.activityID, 0) !== ACTIVITY_COPYING) continue;
          const jobType = toPositiveInt(job.blueprintTypeID, 0) || toPositiveInt(job.blueprint && job.blueprint.typeID, 0);
          if (jobType !== blueprintTypeID) continue;
          const jobStation = toPositiveInt(job.stationID, 0);
          if (multi && jobStation && !manufacturingIDs.includes(jobStation)) continue;
          const each = Math.max(1, toPositiveInt(job.licensedRuns, 1));
          for (let index = 0; index < Math.max(1, toPositiveInt(job.runs, 1)); index += 1) usable.push(each);
        }
        const exception = copyExceptionAt({ runs: usable, batchRuns, maxRuns: need.facts.maxRuns });
        const candidates = multi ? bothIDs : stations;
        // The build hub first (when it researches), then the other both centers.
        const order = exception ? [...new Set([...(need.hubs || []).filter((id) => candidates.includes(id)), ...candidates])] : [];
        let made = false;
        let busyOriginal = false;
        for (const candidate of order) {
          const job = copyJobs(need.plan, {
            typeID: blueprintTypeID, productTypeID: need.productTypeID, runs: 1, licensedRuns: exception.licensedRuns, skills: need.facts.skills,
          }, `copies/${blueprintTypeID}`, multi ? [candidate] : ids);
          if (!job) continue;
          if (job.status !== "ready") {
            // No free original there: try the next usable center. Its original
            // being busy is the page's reason when no center can take the copy.
            if (job.reason === "blueprint busy") busyOriginal = true;
            const at = jobs.indexOf(job);
            if (at >= 0) jobs.splice(at, 1);
            continue;
          }
          job.exception = true;
          job.copyFor = { batchRuns: spareRuns, perRun: need.facts.perRun, maxRuns: need.facts.maxRuns };
          noteCopyJob(job, blueprintTypeID);
          made = true;
          break;
        }
        if (made) continue;
        // No usable center: give the Copying page the reason. A center the
        // builds copy at exists but had no free original (a busy original):
        // the page says so instead of "Goal reached", whatever the corp's
        // shape (final review 91 F-RV2-1/R1: a single-HQ corp has no hubs, so
        // `multi` is false there). Otherwise name the largest pile the builds
        // cannot reach.
        if (busyOriginal) {
          copyBlocked.push({
            blueprintTypeID, copies: 0, centerStationID: 0,
            hubStationID: toPositiveInt((need.hubs || [])[0], 0) || manufacturingIDs[0] || 0, originalBusy: true,
          });
        } else if (multi && !bothIDs.length) {
          const byCenter = new Map();
          for (const entry of capBlueprints) {
            if (!entry || !entry.isCopy || toPositiveInt(entry.typeID, 0) !== blueprintTypeID) continue;
            if (manufacturingIDs.includes(toPositiveInt(entry.stationID, 0))) continue;
            const center = toPositiveInt(entry.stationID, 0);
            if (center) byCenter.set(center, (byCenter.get(center) || 0) + 1);
          }
          let centerStationID = 0;
          let copies = 0;
          for (const [center, count] of byCenter) if (count > copies) { centerStationID = center; copies = count; }
          if (copies > 0) {
            copyBlocked.push({
              blueprintTypeID, copies, centerStationID,
              hubStationID: toPositiveInt((need.hubs || [])[0], 0) || manufacturingIDs[0] || 0,
            });
          }
        }
        continue;
      }
      // With hubs, at a research hub that builds too: the copies land where the original sits.
      const job = copyJobs(need.plan, {
        typeID: blueprintTypeID, productTypeID: need.productTypeID, runs: made.copies, licensedRuns, skills: need.facts.skills,
      }, `copies/${blueprintTypeID}`, multi ? open : ids);
      if (!job) continue;
      job.copyFor = { batchRuns: spareRuns, perRun: need.facts.perRun, maxRuns: need.facts.maxRuns };
      if (job.status === "ready") {
        const kept = clampCopyJob(job, blueprintTypeID);
        if (kept) noteCopyJob(kept, blueprintTypeID);
      }
    }
  }

  // Owner decision (2 Dec): a CEO's copy goal per blueprint type per research
  // center. Each goal is a normal copy job on the same board, one per type and
  // center, until the pile (copies held plus the copies copy jobs queued or
  // running there make) reaches the goal. The cap is strict for a goal: no
  // build exception and never past ten. The job carries copyGoal so the
  // window can name it and copyFor so its installer's job is cut to 24 h
  // (industryWorker). A goal whose original is busy at that center lists no
  // job (the copy goals page says "Original busy").
  function copiesForGoals() {
    const goals = Array.isArray(input.copyGoals) ? input.copyGoals : [];
    if (!goals.length || typeof input.copyGoalFacts !== "function") return;
    for (const goal of goals) {
      const blueprintTypeID = toPositiveInt(goal && goal.blueprintTypeID, 0);
      const goalCopies = Math.max(0, Math.trunc(Number(goal && goal.goal) || 0));
      const goalStation = toPositiveInt(goal && goal.stationID, 0);
      if (!blueprintTypeID || !goalCopies) continue;
      // A goal's center is a research hub of this corp's board.
      if (multi && !researchIDs.includes(goalStation)) continue;
      const stationID = multi ? goalStation : 0;
      let facts = null;
      try {
        facts = input.copyGoalFacts(blueprintTypeID);
      } catch (_) {
        facts = null;
      }
      if (!facts || !facts.canCopy) continue;
      // Owner rule (7 Dec): the goal counts the copies the corp holds anywhere
      // plus the ones its copy jobs are making, not only this center's.
      const pile = copiesInCorp(copyPile(blueprintTypeID));
      if (pile >= goalCopies) continue;
      // The owner's cap is a ceiling: the goal job makes at most the room left
      // under it and at most MAX_COPIES; a corp at the cap gets no goal copy.
      const copies = Math.min(goalCopies - pile, MAX_COPIES, copiesRoomAt(copyPile(blueprintTypeID)));
      if (copies < 1) continue;
      // The original must be free at that center (the goal never copies one
      // that sits at another center or in a job).
      useStation(stationID);
      const original = (blueprintsByType.get(blueprintTypeID) || [])
        .filter((entry) => !entry.isCopy && toPositiveInt(entry.itemID, 0) && !entry.inJob &&
          !busyBlueprints.has(toPositiveInt(entry.itemID, 0)))
        .sort(bestOriginalFirst)[0];
      if (!original) continue;
      // The largest waiting batch of the type sets the runs a goal copy
      // carries; with nothing waiting, the blueprint's max runs per copy. The
      // installer's 24 h cut is applied when the job is installed.
      const waiting = Math.max(largestBatch.get(blueprintTypeID) || 0, ...(needsCopy.get(blueprintTypeID) || { runs: [] }).runs);
      const licensedRuns = Math.max(1, waiting > 0 ? Math.min(facts.maxRuns, waiting) : facts.maxRuns);
      const plan = {
        goalID: `copygoal:${goalStation}:${blueprintTypeID}`,
        goalName: facts.name ? `Copy ${facts.name}` : `Copy blueprint ${blueprintTypeID}`,
        source: "copygoal",
      };
      const job = copyJobs(plan, {
        typeID: blueprintTypeID, productTypeID: toPositiveInt(facts.productTypeID, 0), runs: copies,
        licensedRuns, skills: Array.isArray(facts.skills) ? facts.skills : [],
      }, `copygoal/${goalStation}/${blueprintTypeID}`, multi ? [goalStation] : researchIDs);
      // No free original (it went into a job this pass): no goal job listed.
      if (!job || job.status !== "ready") {
        const at = jobs.indexOf(job);
        if (at >= 0) jobs.splice(at, 1);
        continue;
      }
      job.copyGoal = { stationID: goalStation, blueprintTypeID, goal: goalCopies };
      job.copyFor = { batchRuns: licensedRuns, perRun: Math.max(1, toPositiveInt(facts.perRun, 1)), maxRuns: Math.max(1, toPositiveInt(facts.maxRuns, 1)) };
      noteCopyJob(job, blueprintTypeID);
    }
  }

  // Invention attempts: one job per T1 copy.
  function inventionJobs(plan, node, nodeKey) {
    const blueprintTypeID = toPositiveInt(node.blueprint && node.blueprint.typeID, 0);
    const remaining = Math.max(0, toPositiveInt(node.runs, 0) - runsOfClaims(nodeKey));
    const sizes = copySizes(blueprintTypeID, remaining, remaining);
    const skip = claimedByNode.get(nodeKey) || 0;
    const materials = Array.isArray(node.materials) ? node.materials : [];
    sizes.forEach((runs, offset) => {
      const job = baseJob(plan, node, nodeKey, skip + offset, runs);
      job.kind = "invention";
      job.activityID = ACTIVITY_INVENTION;
      // Named by the T2 item it is for; the request's product is the T2 blueprint.
      job.typeID = toPositiveInt(node.productTypeID, 0) || toPositiveInt(node.typeID, 0);
      job.productTypeID = toPositiveInt(node.typeID, 0);
      job.name = null; // the node names the blueprint; the window names the item
      job.skills = Array.isArray(node.skills) ? node.skills : [];
      job.inputs = materials.map((line) => ({ typeID: toPositiveInt(line.typeID, 0), quantity: toPositiveInt(line.quantity, 0) * runs }))
        .filter((line) => line.typeID && line.quantity);
      const decryptor = toPositiveInt(node.decryptor, 0);
      jobs.push(job);
      if (multi) {
        // Ranked with the decryptor among the inputs; whether the batch takes
        // it is decided below on the chosen station's stock.
        const ranked = decryptor ? [...job.inputs, { typeID: decryptor, quantity: runs }] : job.inputs;
        assign(job, rankStations(job, researchIDs, () => ({
          chosen: pickBlueprint(blueprintTypeID, runs, true, "invention"),
          hasType: (blueprintsByType.get(blueprintTypeID) || []).some((entry) => entry.isCopy),
          inputs: ranked,
        }), ACTIVITY_INVENTION, null));
      }
      // Always with the decryptor when the free stock (the batch's own
      // station's, step 11a) covers this batch.
      if (decryptor && (free.get(decryptor) || 0) >= runs) {
        job.decryptorTypeID = decryptor;
        job.inputs.push({ typeID: decryptor, quantity: runs });
      }
      // Copies only: a free T1 original is no blueprint for invention.
      const chosen = pickBlueprint(blueprintTypeID, runs, true, "invention");
      if (!chosen) {
        job.reason = "no blueprint copy";
        return;
      }
      job.blueprint = chosenBlueprint(chosen, blueprintTypeID, 0);
      markReady(job, chosen);
      if (job.status === "ready") releaseHold(blueprintTypeID, toPositiveInt(chosen.itemID, 0), runs);
    });
  }

  const jobs = [];
  for (const plan of plans) {
    if (!plan || !plan.tree) continue;
    for (const { node, nodeKey, depth } of buildNodes(plan)) {
      if (node.activity === "copy") {
        // The owner's cap: no new copy job of the type at a center whose pile
        // is full (invention can use the copies already there), and a job at a
        // center under the cap is clamped to the room left there (the ceiling).
        // The exception is for a waiting build, not an invention copy: strict.
        const copyTypeID = toPositiveInt(node.typeID, 0) || toPositiveInt(node.blueprint && node.blueprint.typeID, 0);
        const ids = copyStationIDs(researchIDs);
        const open = ids.filter(() => !copyTypeID || !copyCapAt(copyTypeID));
        if (!open.length) continue;
        const job = copyJobs(plan, node, nodeKey, multi ? open : researchIDs);
        if (job) {
          const kept = clampCopyJob(job, copyTypeID);
          if (kept) noteCopyJob(kept, copyTypeID);
        }
        continue;
      }
      if (node.activity === "invention") {
        inventionJobs(plan, node, nodeKey);
        continue;
      }
      const recipe = recipeOf(staticData, node.typeID);
      const blueprintTypeID = toPositiveInt(node.blueprint && node.blueprint.typeID, 0);
      // Built from copies only (a T2 item): copy by copy.
      const fromCopies = blueprintTypeID && !hasOriginal(blueprintTypeID) && Boolean(node.blueprint && node.blueprint.isCopy);
      // Decision 2: a type a member can copy builds from copies, never its original.
      const copyMode = Boolean(blueprintTypeID && !fromCopies && copyable.has(blueprintTypeID) && hasOriginal(blueprintTypeID));
      const facts = copyMode ? copyFactsOf(staticData.getBlueprintForProduct(node.typeID), node.typeID) : null;
      // Decision 3: a bulk stock goal's top node in batches of at least minBatchRuns.
      const minRuns = depth === 0 ? toPositiveInt(plan.minBatchRuns, 0) : 0;
      // Every path lists the runs the node's claims do not stand in for, so a
      // type that changes path (copyable or not) never lists claimed runs again.
      const remaining = Math.max(0, toPositiveInt(node.runs, 0) - runsOfClaims(nodeKey));
      // eve.js refuses a job whose runs before the last take over 30 days
      // (MAX_JOB_LENGTH_SECONDS): at the recipe's base time, the most runs a batch may have.
      const jobRuns = maxJobRunsOf(staticData.getBlueprintForProduct(node.typeID), jobTimeFactor);
      // Built from copies of a corp original: sized by the copies.
      // Built from copies only (no original: a T2 item, or a copy the corp
      // was given): the same sizing by copy, one batch of every run a copy
      // has (in use too), the rest with the bulk minimum, no batch over
      // what a copy holds.
      const copyFacts = fromCopies ? copyFactsOf(staticData.getBlueprintForProduct(node.typeID), node.typeID) : facts;
      const planned = copyMode ? copyModeSizes(blueprintTypeID, remaining, {
        cap: Math.min(jobRuns, facts.bulk ? facts.maxRuns : Math.min(facts.maxRuns, Math.max(1, ...splitRuns(node.runs, { count: MAX_BATCHES_PER_NODE, minRuns })))),
        minRuns, maxRuns: Math.min(jobRuns, facts.maxRuns), count: MAX_BATCHES_PER_NODE,
      }) : fromCopies ? copyModeSizes(blueprintTypeID, remaining, {
        cap: jobRuns, minRuns, maxRuns: Math.min(jobRuns, copyFacts.maxRuns), count: MAX_BATCHES_PER_NODE, useShortCopies: true,
      }) : null;
      const sizes = planned ? planned.map((entry) => entry.runs)
          : splitRuns(remaining, { count: MAX_BATCHES_PER_NODE, maxCount: MAX_COPY_BATCHES_PER_NODE, minRuns, maxRuns: Number.isFinite(jobRuns) ? jobRuns : 0 });
      if (copyMode && sizes.length) largestBatch.set(blueprintTypeID, Math.max(largestBatch.get(blueprintTypeID) || 0, ...sizes));
      const first = claimedByNode.get(nodeKey) || 0;
      sizes.forEach((runs, offset) => {
        const job = baseJob(plan, node, nodeKey, first + offset, runs);
        job.skills = recipe ? recipe.skills : [];
        jobs.push(job);
        if (!recipe || !blueprintTypeID) {
          job.reason = "no manufacturing recipe";
          return;
        }
        const inputsAt = (found) => {
          const efficiency = found ? Number(found.materialEfficiency) || 0 : Number(node.blueprint && node.blueprint.me) || 0;
          return recipe.materials.map((material) => ({ typeID: material.typeID, quantity: materialQuantity(material.quantity, runs, efficiency) }));
        };
        if (multi) {
          assign(job, rankStations(job, manufacturingIDs, () => {
            const found = pickBlueprint(blueprintTypeID, runs, copyMode, "build");
            // A type built from copies has only its copies to build with here.
            return { chosen: found, hasType: (blueprintsByType.get(blueprintTypeID) || []).some((entry) => !copyMode || entry.isCopy), inputs: inputsAt(found) };
          }, ACTIVITY_MANUFACTURING, { blueprintTypeID, runs }, null, copyMode));
        }
        const chosen = pickBlueprint(blueprintTypeID, runs, copyMode, "build");
        const me = chosen ? Number(chosen.materialEfficiency) || 0 : Number(node.blueprint && node.blueprint.me) || 0;
        job.inputs = inputsAt(chosen);
        if (!chosen && copyMode) {
          // A copy holds this batch but is in use: it waits for that copy;
          // else for a new one (ordered below when none covers it).
          job.reason = planned[offset].source === "inuse" ? "waiting for a copy in use" : "waiting for a copy";
          const need = needsCopy.get(blueprintTypeID) || { plan, productTypeID: node.typeID, facts, runs: [], hubs: [] };
          need.runs.push(runs);
          const hub = toPositiveInt(job.stationID, 0);
          if (hub && !need.hubs.includes(hub)) need.hubs.push(hub);
          needsCopy.set(blueprintTypeID, need);
          return;
        }
        if (!chosen && fromCopies && planned[offset].source === "inuse") {
          job.reason = "waiting for a copy in use";
          return;
        }
        if (!chosen) {
          job.reason = (blueprintsByType.get(blueprintTypeID) || []).length ? "blueprint busy or out of runs" : "no blueprint";
          return;
        }
        job.blueprint = chosenBlueprint(chosen, blueprintTypeID, me);
        markReady(job, chosen);
        if (job.status === "ready" && chosen.isCopy) takeForBuild(blueprintTypeID, toPositiveInt(chosen.itemID, 0));
      });
    }
  }
  copiesForBuilds();
  // Goals last: they see the build copies this pass listed (one pile, one cap).
  copiesForGoals();

  const isMineral = typeof staticData.isMineral === "function" ? staticData.isMineral : () => false;
  const isIceProduct = typeof staticData.isIceProduct === "function" ? staticData.isIceProduct : () => false;
  const minerals = new Map();
  const iceProducts = new Map();
  // Playtest 15 Dec item 16: the Production page's "Materials needed" reads these two, from the same plans as
  // the minerals above: every bill row that is short (any material), and the built parts that are short.
  const materials = new Map();
  const components = new Map();
  for (const plan of plans) {
    const stack = plan && plan.tree ? (plan.tree.children || []).slice() : [];
    while (stack.length) {
      const node = stack.pop();
      if (node.short > 0 && node.blueprint && !node.activity) {
        const entry = components.get(node.typeID) || { typeID: node.typeID, name: node.name || null, short: 0 };
        entry.short += node.short;
        components.set(node.typeID, entry);
      }
      for (const child of node.children || []) stack.push(child);
    }
    for (const row of (plan && plan.bill) || []) {
      if (!(row.short > 0)) continue;
      const all = materials.get(row.typeID) || { typeID: row.typeID, name: row.name || null, short: 0 };
      all.short += row.short;
      materials.set(row.typeID, all);
      const into = isMineral(row.typeID) ? minerals : isIceProduct(row.typeID) ? iceProducts : null;
      if (!into) continue;
      const entry = into.get(row.typeID) || { typeID: row.typeID, name: row.name || null, short: 0 };
      entry.short += row.short;
      into.set(row.typeID, entry);
    }
  }
  return {
    jobs,
    claimed,
    ...(multi ? { stations: stationOfJob } : {}),
    minerals: [...minerals.values()].sort((a, b) => a.typeID - b.typeID),
    materials: [...materials.values()].sort((a, b) => a.typeID - b.typeID),
    components: [...components.values()].sort((a, b) => a.typeID - b.typeID),
    iceProducts: [...iceProducts.values()].sort((a, b) => a.typeID - b.typeID),
    ...(copyable.size ? { copyable: [...copyable].sort((a, b) => a - b) } : {}),
    ...(heldRuns.size ? { inventionHeld: Object.fromEntries([...heldRuns].sort((a, b) => a[0] - b[0])) } : {}),
    ...(multi && copyable.size ? { buildStations: [...manufacturingIDs], copyStations: bothIDs.length ? bothIDs : [...researchIDs] } : {}),
    ...(copyBlocked.length ? { copyBlocked } : {}),
  };
}

module.exports = { MAX_BATCHES_PER_NODE, MAX_COPY_BATCHES_PER_NODE, batchSizes, deriveBoard, recipeOf };
