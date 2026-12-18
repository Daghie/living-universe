"use strict";

// The planner's `stock` for a corporation, read from raw eve.js:
//   corporationState.getCorporationRecord(corpID).stationID       the HQ
//   corporationRuntimeState.getCorporationOffices(corpID)          office rows
//   itemStore.listContainerItems(null, locationID, null)           items (any
//                                                                  owner: container contents can be mixed)
//   industryRuntimeState.getBlueprintState(itemID)                 ME/TE/runs
//   industryRuntimeState.listJobsByOwner(corpID, false)            running jobs
//
// What counts: every item the corp owns in its HQ office's divisions (flags
// 115-121) and Corp Deliveries (62), inside containers too (the corp keeps
// blueprints in small containers and assets in warehouse containers; a
// member's own goods there and an assembled ship's modules and cargo do not
// count, the ship itself does), plus
// the output of manufacturing jobs the corp is running at the HQ, and the
// copies its copying and invention jobs there will deliver (step 3: listed as
// blueprints with itemID 0 and `incoming`; an invention job's copies are the
// successful runs raw rolled at install, each with the product's runs plus
// the decryptor's), plus the blueprints those HQ jobs hold (any activity:
// EveJS moves an installed blueprint out of the hangar to locationID 2003 and
// back on delivery, so the hangar walk does not see it; listed with
// `inJob: true` and the job's jobID, a copy with the runs it keeps after the
// job, a copy the job uses up not at all; an original whose state record is
// missing is listed from the job). Hangar
// items may sit under any of an office row's officeID, officeFolderID or
// itemID, so all three are read (deduplicated by itemID).
//
// The trade division (corp selling v2, V-3; deps.tradeFlag) is sale-only: its
// goods, containers and what they hold are not stock for plans (not in
// items, onHand or byFlag). A blueprint loose in it still counts: blueprints
// are not sale goods. readAll lists its loose stacks with `trade: true`, so
// deliveries keep them apart.
//
// Output: { items: { [typeID]: quantity }, onHand: { [typeID]: quantity }
//   (items without running jobs' output), kitOnHand (with deps.kitFlags: the
//   part of onHand in the divisions ship kits are taken from, containers in), byFlag: { [flagID]: { [typeID]:
//   quantity } } (loose items straight in the office, per division: what raw
//   industry can take from that division as job input; container contents
//   are not in it), blueprints: [{ itemID, typeID, isCopy, runs,
//   materialEfficiency, timeEfficiency, inJob, jobID (in-job and incoming
//   entries), incoming (incoming copies, itemID 0) }], stationID, note }

const DIVISION_FLAGS = Object.freeze([115, 116, 117, 118, 119, 120, 121]);
const CORP_DELIVERIES_FLAG = 62;
const COUNTED_FLAGS = new Set([...DIVISION_FLAGS, CORP_DELIVERIES_FLAG]);
const BLUEPRINT_CATEGORY_ID = 9;
const SHIP_CATEGORY_ID = 6;
const BPC_SINGLETON = 2;
const MANUFACTURING_ACTIVITY_ID = 1;
const COPYING_ACTIVITY_ID = 5;
const INVENTION_ACTIVITY_ID = 8;
// Containers in containers: deeper than this is not read (and logged).
const MAX_CONTAINER_DEPTH = 4;
// Job statuses whose output is still to come: 1 INSTALLED, 2 PAUSED and
// 3 READY (finished, not yet delivered to the hangar). listJobsByOwner(corpID,
// false) keeps status < 100; 0 UNSUBMITTED is not counted.
const JOB_STATUS_INSTALLED = 1;
const JOB_STATUS_PAUSED = 2;
const JOB_STATUS_READY = 3;
const INCOMING_JOB_STATUSES = new Set([JOB_STATUS_INSTALLED, JOB_STATUS_PAUSED, JOB_STATUS_READY]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function efficiencyOf(value) {
  return Number(value) || 0;
}

function createCorpStock(deps = {}) {
  const {
    getCorporationRecord,
    getCorporationOffices,
    listContainerItems,
    getBlueprintState,
    listJobsByOwner,
    manufacturingOutputPerRun,
    inventionOutputRuns,
  } = deps;
  // Step 8a, both optional. kindOf(item) -> the haul kind of a stack ("ore",
  // "minerals", "salvage", "ships", "items", or "assembledShip" and
  // "container" for what a delivery never carries); openDeliveries(corpID) ->
  // the open center deliveries (lib/jobs/centerHauls.open), whose lines are
  // claimed stock.
  const kindOfItem = typeof deps.kindOf === "function" ? deps.kindOf : () => "items";
  const openDeliveries = typeof deps.openDeliveries === "function" ? deps.openDeliveries : () => [];
  // kitFlags(corpID) -> the division flags ship kits are taken from (Assets
  // and Consumables, as lib/ships/kitTaker); read() then also answers
  // kitOnHand. Without it (or when it throws) there is no kitOnHand.
  const kitFlagsOf = typeof deps.kitFlags === "function" ? deps.kitFlags : null;
  // V-3, optional: tradeFlag(corpID) -> the item flag of the trade division
  // (lib/jobs/divisions), or 0. Without it no division is sale-only.
  const tradeFlagOf = typeof deps.tradeFlag === "function" ? deps.tradeFlag : () => 0;
  for (const [name, value] of Object.entries({ getCorporationRecord, getCorporationOffices, listContainerItems, getBlueprintState })) {
    if (typeof value !== "function") throw new TypeError(`createCorpStock requires ${name}`);
  }
  const log = deps.log || null;
  function tradeFlag(corpID) {
    try {
      return toPositiveInt(tradeFlagOf(corpID), 0);
    } catch (error) {
      if (log) log.warn(`[planner] corp ${corpID}: trade division unreadable: ${error.message}`);
      return 0;
    }
  }
  const outputPerRun = typeof manufacturingOutputPerRun === "function" ? manufacturingOutputPerRun : () => 1;
  const inventedRuns = typeof inventionOutputRuns === "function" ? inventionOutputRuns : () => 1;

  // The stored state of a blueprint item (ME/TE, runs, jobID), or null when
  // there is none or it cannot be read (logged with `context`).
  function blueprintState(itemID, context) {
    try {
      return getBlueprintState(itemID) || null;
    } catch (error) {
      if (log) log.warn(`[planner] blueprint state unreadable ${context}: ${error.message}`);
      return null;
    }
  }

  function readBlueprint(item) {
    const isCopy = Number(item.singleton) === BPC_SINGLETON;
    // Only ever called for blueprint items: raw writes a default record for
    // a singleton-1 item that has none.
    const state = blueprintState(toPositiveInt(item.itemID, 0), `item=${item.itemID}`);
    const original = state && typeof state.original === "boolean" ? state.original : !isCopy;
    const copy = state ? !original : isCopy;
    let runs = -1;
    if (copy) {
      const remaining = Math.trunc(Number(state && state.runsRemaining));
      // A BPC with no state record: its runs are unknown, so it is planned as
      // one run (the planner then flags BPC_RUNS_SHORT when more are needed).
      runs = state && Number.isFinite(remaining) && remaining >= 0 ? remaining : 1;
    }
    return {
      itemID: toPositiveInt(item.itemID, 0),
      typeID: toPositiveInt(item.typeID, 0),
      isCopy: copy,
      runs,
      // No record: ME 0 / TE 0, as a fresh blueprint.
      materialEfficiency: efficiencyOf(state && state.materialEfficiency),
      timeEfficiency: efficiencyOf(state && state.timeEfficiency),
      // In an industry job now (raw keeps the job on the blueprint's state).
      inJob: Boolean(state && state.jobID),
    };
  }

  // A copy a running job will deliver: counted for planning, never picked
  // for a job (no itemID).
  function incomingCopy(typeID, runs, job) {
    return {
      itemID: 0, typeID, isCopy: true, runs, materialEfficiency: 0, timeEfficiency: 0, inJob: false,
      incoming: true, jobID: toPositiveInt(job.jobID, 0) || null,
    };
  }

  // The blueprint a running job holds (EveJS: job.blueprintID, its state still
  // carries ME/TE and, for a copy, the runs before this job). null when the
  // job uses the copy up, the blueprint belongs to another job, or a copy is
  // gone.
  function jobBlueprint(job) {
    const itemID = toPositiveInt(job.blueprintID, 0);
    if (!itemID) return null;
    const jobID = toPositiveInt(job.jobID, 0) || null;
    const state = blueprintState(itemID, `item=${itemID} job=${job.jobID}`);
    if (!state) {
      // EveJS has no state for an installed original it never wrote one for
      // (and writes none on read), and consumes a copy whose state is gone:
      // list the original from the job, not the copy.
      const typeID = toPositiveInt(job.blueprintTypeID, 0);
      if (job.blueprintCopy === true || !typeID) return null;
      return { itemID, typeID, isCopy: false, runs: -1, materialEfficiency: 0, timeEfficiency: 0, inJob: true, jobID };
    }
    // Another job holds it now.
    const stateJobID = toPositiveInt(state.jobID, 0);
    if (stateJobID && stateJobID !== jobID) return null;
    const original = typeof state.original === "boolean" ? state.original : job.blueprintCopy !== true;
    let runs = -1;
    if (!original) {
      // EveJS takes the job's runs off a copy at delivery and consumes it at
      // 0; once delivered (no jobID left, lastCompletedJobID this job) the
      // runs are already off and are not taken again.
      const settled = Boolean(jobID) && !stateJobID && toPositiveInt(state.lastCompletedJobID, 0) === jobID;
      const remaining = Math.trunc(Number(state.runsRemaining));
      if (!Number.isFinite(remaining) || remaining < 0) {
        // Unknown runs: one, as readBlueprint plans it.
        runs = 1;
      } else {
        runs = settled ? remaining : Math.max(0, remaining - toPositiveInt(job.runs, 0));
        if (runs <= 0) return null;
      }
    }
    return {
      itemID,
      typeID: toPositiveInt(state.typeID, 0) || toPositiveInt(job.blueprintTypeID, 0),
      isCopy: !original,
      runs,
      materialEfficiency: efficiencyOf(state.materialEfficiency),
      timeEfficiency: efficiencyOf(state.timeEfficiency),
      inJob: true,
      jobID,
    };
  }

  // stationID (step 11a): that station's office instead of the HQ's.
  function read(corporationID, stationArg = 0) {
    const corpID = toPositiveInt(corporationID, 0);
    const items = {};
    const byFlag = {};
    const blueprints = [];
    const corporation = corpID ? getCorporationRecord(corpID) : null;
    const stationID = toPositiveInt(stationArg, 0) || toPositiveInt(corporation && corporation.stationID, 0);
    if (!stationID) return { items, onHand: {}, byFlag, blueprints, stationID: 0, note: "the corporation has no headquarters station" };

    const offices = (getCorporationOffices(corpID) || [])
      .filter((office) => office && toPositiveInt(office.stationID, 0) === stationID && office.impounded !== true);
    const seenItems = new Set();
    const seenLocations = new Set();
    const saleOnly = tradeFlag(corpID);
    let depthCut = false;
    let kitSet = null;
    if (kitFlagsOf) {
      try {
        kitSet = new Set((kitFlagsOf(corpID) || []).map((flag) => toPositiveInt(flag, 0)).filter(Boolean));
      } catch (error) {
        if (log) log.warn(`[planner] corp ${corpID}: kit divisions unreadable: ${error.message}`);
        kitSet = null;
      }
    }
    const kitOnHand = {};

    function add(typeID, quantity, division = 0) {
      if (!typeID || !(quantity > 0)) return;
      items[typeID] = (items[typeID] || 0) + quantity;
      if (kitSet && kitSet.has(division)) kitOnHand[typeID] = (kitOnHand[typeID] || 0) + quantity;
    }

    // division: the office division the item sits under (its own flag at the
    // top level, its container's division inside one).
    function walk(locationID, depth, topLevel, division = 0) {
      if (!locationID || seenLocations.has(locationID)) return;
      seenLocations.add(locationID);
      // ownerID null: listContainerItems filters on owner, and a container's
      // contents can belong to anyone; everything located there counts.
      for (const item of listContainerItems(null, locationID, null) || []) {
        const itemID = toPositiveInt(item && item.itemID, 0);
        if (!itemID || seenItems.has(itemID)) continue;
        // Only what the corp owns: a member's goods in a corp container are theirs.
        if (item.ownerID !== undefined && item.ownerID !== null && toPositiveInt(item.ownerID, 0) !== corpID) continue;
        // In the office itself only the divisions and Corp Deliveries count;
        // items in a container carry their own flagID, which is not filtered.
        if (topLevel && !COUNTED_FLAGS.has(toPositiveInt(item.flagID, 0))) continue;
        const isBlueprint = toPositiveInt(item.categoryID, 0) === BLUEPRINT_CATEGORY_ID;
        // Sale goods are not stock for plans (V-3); a loose blueprint there is.
        if (topLevel && saleOnly && toPositiveInt(item.flagID, 0) === saleOnly && !isBlueprint) continue;
        seenItems.add(itemID);
        const typeID = toPositiveInt(item.typeID, 0);
        const singleton = Number(item.singleton) || 0;
        if (isBlueprint) {
          blueprints.push(readBlueprint(item));
          continue;
        }
        // An assembled item counts as one, whatever quantity raw stores.
        const quantity = singleton ? 1 : toPositiveInt(item.quantity, 0);
        const itemDivision = topLevel ? toPositiveInt(item.flagID, 0) : division;
        add(typeID, quantity, itemDivision);
        if (topLevel && typeID && quantity > 0) {
          const flag = toPositiveInt(item.flagID, 0);
          const division = byFlag[flag] || (byFlag[flag] = {});
          division[typeID] = (division[typeID] || 0) + quantity;
        }
        // An assembled container may hold items. An assembled ship counts as
        // one hull; its fitted modules and cargo are not free stock.
        if (singleton === 1 && toPositiveInt(item.categoryID, 0) !== SHIP_CATEGORY_ID) {
          if (depth + 1 > MAX_CONTAINER_DEPTH) depthCut = true;
          else walk(itemID, depth + 1, false, itemDivision);
        }
      }
    }

    for (const office of offices) {
      for (const locationID of [office.officeID, office.officeFolderID, office.itemID]) {
        walk(toPositiveInt(locationID, 0), 0, true);
      }
    }
    if (depthCut && log) log.warn(`[planner] corp ${corpID}: containers nested deeper than ${MAX_CONTAINER_DEPTH} were not counted`);

    // What is physically there, before running jobs' output is added: the
    // job board starts batches only from this.
    const onHand = { ...items };
    let note = offices.length ? null : (toPositiveInt(stationArg, 0) ? "the corporation has no office at that station" : "the corporation has no office at its headquarters");
    if (typeof listJobsByOwner === "function") {
      try {
        for (const job of listJobsByOwner(corpID, false) || []) {
          // stationID is the NPC station, 0 in a structure; facilityID is the
          // station or structure the job runs in, so a structure hub's jobs count.
          if (!job || (toPositiveInt(job.stationID, 0) || toPositiveInt(job.facilityID, 0)) !== stationID) continue;
          if (!INCOMING_JOB_STATUSES.has(Number(job.status))) continue;
          // A blueprint already found in the hangar is not looked up again.
          const heldItemID = toPositiveInt(job.blueprintID, 0);
          const held = heldItemID && !seenItems.has(heldItemID) ? jobBlueprint(job) : null;
          if (held) {
            seenItems.add(held.itemID);
            blueprints.push(held);
          }
          const activityID = toPositiveInt(job.activityID, 0);
          if (![MANUFACTURING_ACTIVITY_ID, COPYING_ACTIVITY_ID, INVENTION_ACTIVITY_ID].includes(activityID)) continue;
          const productTypeID = toPositiveInt(job.productTypeID, 0);
          const blueprintTypeID = toPositiveInt(job.blueprintTypeID, 0);
          const runs = toPositiveInt(job.runs, 0);
          // A job delivering into the trade division makes sale goods (V-4):
          // not incoming stock for plans.
          if (activityID === MANUFACTURING_ACTIVITY_ID && saleOnly && toPositiveInt(job.outputFlagID, 0) === saleOnly) continue;
          if (activityID === COPYING_ACTIVITY_ID) {
            // `runs` copies of `licensedRuns` runs each.
            for (let index = 0; index < runs; index += 1) {
              blueprints.push(incomingCopy(blueprintTypeID, toPositiveInt(job.licensedRuns, 1), job));
            }
            continue;
          }
          if (activityID === INVENTION_ACTIVITY_ID) {
            const copies = toPositiveInt(job.inventionSuccessfulRuns, 0);
            const each = inventedRuns(blueprintTypeID, productTypeID, toPositiveInt(job.optionalTypeID, 0));
            for (let index = 0; index < copies; index += 1) blueprints.push(incomingCopy(productTypeID, each, job));
            continue;
          }
          add(productTypeID, runs * outputPerRun(blueprintTypeID, productTypeID));
        }
      } catch (error) {
        if (log) log.warn(`[planner] corp ${corpID}: running jobs unreadable: ${error.message}`);
        note = "running industry jobs could not be read";
      }
    }
    blueprints.sort((a, b) => (a.itemID - b.itemID) || (a.typeID - b.typeID) || ((a.jobID || 0) - (b.jobID || 0)));
    return { items, onHand, ...(kitSet ? { kitOnHand, kitFlags: [...kitSet].sort((x, y) => x - y) } : {}), byFlag, blueprints, stationID, note };
  }

  // Quantity per itemID that open center deliveries have claimed. A delivery
  // that flies carries `carried` (what the holds took, minus what unloading
  // already moved); one that waits claims its lines.
  function claimedOf(corpID) {
    const claimed = new Map();
    let list = [];
    try {
      list = openDeliveries(corpID) || [];
    } catch (error) {
      if (log) log.warn(`[planner] corp ${corpID}: open deliveries unreadable: ${error.message}`);
    }
    for (const delivery of list) {
      if (!delivery || delivery.stage === "done") continue;
      const moved = delivery.moved || {};
      for (const line of (Array.isArray(delivery.carried) ? delivery.carried : delivery.lines) || []) {
        const itemID = toPositiveInt(line && line.itemID, 0);
        if (!itemID || moved[itemID]) continue;
        claimed.set(itemID, (claimed.get(itemID) || 0) + toPositiveInt(line.quantity, 0));
      }
    }
    return claimed;
  }

  // One office's loose stacks (flags 115-121 and 62) and every item in it.
  // Stacks inside containers count in `items` but are not listed in `stacks`
  // (step 8a does not haul them); blueprints are in neither.
  function readOffice(office, claimed, corpID, saleOnly = 0) {
    const items = {};
    const stacks = [];
    const seenItems = new Set();
    const seenLocations = new Set();
    function walk(locationID, depth, topLevel) {
      if (!locationID || seenLocations.has(locationID)) return;
      seenLocations.add(locationID);
      for (const item of listContainerItems(null, locationID, null) || []) {
        const itemID = toPositiveInt(item && item.itemID, 0);
        if (!itemID || seenItems.has(itemID)) continue;
        if (item.ownerID !== undefined && item.ownerID !== null && toPositiveInt(item.ownerID, 0) !== corpID) continue;
        if (topLevel && !COUNTED_FLAGS.has(toPositiveInt(item.flagID, 0))) continue;
        seenItems.add(itemID);
        if (toPositiveInt(item.categoryID, 0) === BLUEPRINT_CATEGORY_ID) continue;
        const typeID = toPositiveInt(item.typeID, 0);
        const singleton = Number(item.singleton) || 0;
        const quantity = singleton ? 1 : toPositiveInt(item.quantity, 0);
        if (typeID && quantity > 0) {
          items[typeID] = (items[typeID] || 0) + quantity;
          if (topLevel) {
            const claim = Math.min(quantity, claimed.get(itemID) || 0);
            const flagID = toPositiveInt(item.flagID, 0);
            stacks.push({ itemID, typeID, quantity, flagID, kind: kindOfItem(item), claimed: claim, inTransit: claim > 0, ...(saleOnly && flagID === saleOnly ? { trade: true } : {}) });
          }
        }
        if (singleton === 1 && toPositiveInt(item.categoryID, 0) !== SHIP_CATEGORY_ID && depth + 1 <= MAX_CONTAINER_DEPTH) walk(itemID, depth + 1, false);
      }
    }
    for (const locationID of [office.officeID, office.officeFolderID, office.itemID]) walk(toPositiveInt(locationID, 0), 0, true);
    stacks.sort((a, b) => a.itemID - b.itemID);
    return { items, stacks };
  }

  // Step 8a: { hq: read(corp), offices: [{ officeID, stationID, isHQ, items,
  // stacks: [{ itemID, typeID, quantity, flagID, kind, claimed, inTransit,
  // trade (only when true: a trade division stack, V-3) }] }] }
  // for every active office. `claimed` is the quantity open deliveries
  // have taken; `inTransit` is claimed > 0, and such a stack is never offered
  // again (only its unclaimed rest is).
  function readAll(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const hq = read(corpID);
    const claimed = claimedOf(corpID);
    const saleOnly = tradeFlag(corpID);
    const offices = [];
    const seen = new Set();
    for (const office of (corpID ? getCorporationOffices(corpID) : null) || []) {
      const officeID = toPositiveInt(office && office.officeID, 0);
      if (!officeID || seen.has(officeID) || office.impounded === true) continue;
      seen.add(officeID);
      const stationID = toPositiveInt(office.stationID, 0);
      offices.push({ officeID, stationID, isHQ: Boolean(hq.stationID) && stationID === hq.stationID, ...readOffice(office, claimed, corpID, saleOnly) });
    }
    return { hq, offices };
  }

  return Object.freeze({ read, readAll });
}

module.exports = {
  BLUEPRINT_CATEGORY_ID,
  CORP_DELIVERIES_FLAG,
  DIVISION_FLAGS,
  MAX_CONTAINER_DEPTH,
  createCorpStock,
};
