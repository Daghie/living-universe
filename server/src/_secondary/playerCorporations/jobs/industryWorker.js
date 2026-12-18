"use strict";

const statsHooks = require("../stats/statsHooks");
const { materialQuantity } = require("../planner/planner");
const { GROUNDED_ORDER_KINDS } = require("../planner/planningRuntime");
const { bySubFirst } = require("../careers/subFirst");
const { encodeKey, occupies } = require("./reservations");
const { ROLES: DIVISION_ROLES } = require("./divisions");
const { createWorkQueue } = require("./workQueue");
const { jobName } = require("./jobBoardView");
const { createWorkRange } = require("./workRange");
const { canTakeWork } = require("../members/memberSchedule");
const { allClear, createDemand, curveMarket, flatMarket } = require("../market/saleDemand");
const { stopFor, stopParts } = require("../market/stance");
const { MAX_COPIES, MAX_JOB_SECONDS, baseJobSeconds, bestOriginalFirst, copiesRoomAt, copiesToMake, copyCapFor, copyCapReached, copyExceptionAt, copyFactsOf, copyRunsFor, hoursText } = require("./blueprintCopies");
const { capGoals } = require("../market/saleGoals");

// Industrialists working the plan (step 2 build plan, phase 3): a member
// takes a READY batch from the job board, installs it through raw eve.js's
// own industry service from a stand-in session, and delivers it when raw says
// it is ready. Raw handles the quote, materials, blueprint, fees and timers.
//
// Each batch claim (lib/jobs/reservations) goes through recorded stages:
//
//   claimed     the member holds the batch; nothing called raw yet
//   installing  the install request is saved, then raw is called with it
//   installed   raw's jobID is saved; waits for raw to say READY
//   (released)  delivered, or the job is gone: the claim is dropped
//
// Install, wait, deliver (work plan 3.7): the member is busy (member ledger,
// kind "install") only in "claimed" and "installing". Once installed the claim
// keeps the batch key and the blueprint but not the member, who is free for
// other work and may install more jobs up to its job slots (below). When the
// job is READY any free industrialist in range of the job's station delivers it, taking
// a short "deliver" hold in the ledger for the call; the wage still goes to the
// installer. Job slots follow eve.js's rule: 1, plus a level each of Mass
// Production and Advanced Mass Production (manufacturing), or Laboratory
// Operation and Advanced Laboratory Operation (research, copying, invention).
//
// Who takes what is the corp work queue's choice (lib/jobs/workQueue, work
// queue step 5). The worker is the planner's producer and the industry
// consumers. Each pass it publishes, as producer "planner":
//
//   batch:<key>    a READY batch of the board: type "build" (manufacturing) or
//                  "science" (copying, invention), its priority from
//                  priorityOf (a member with no ship urgent, a ship upgrade
//                  high, project goals, ammo and fuel normal, spares low)
//   filler:<key>   for each free industrialist, the research, copy or sale
//                  build it would do with nothing else to do (scienceFor,
//                  saleFor): type "science" or "sale", priority filler, for
//                  that member only
//   deliver:<key>  a READY job (type "deliver", priority high, waiting since
//                  the job ended): any free industrialist (or the installer)
//                  in range of the job's station delivers it (P2-1)
//
// and registers the consumers of build, science, sale and deliver. The
// dispatcher then hands out these orders and every other kind of corp work
// (couriers, center hauls, PI pickups: the producers given in deps.producers
// publish first) in one pass, best score first. An install or a delivery is
// instant: the member is held for it in the ledger ("install:<key>",
// "deliver:<key>", the refs the claims report) and free again afterwards, but
// takes one order per pass.
//
// A restart resumes from the saved stage. raw's install is not keyed, so
// "installing" first looks for the job on the blueprint (raw keeps jobID on
// the blueprint's state) before calling raw again with the SAME request; raw
// resumes its own half-done install for that request (its install
// settlement, keyed by character and request fingerprint).
//
// The job's inputs come from the corp's Industry division; components go back
// there, ships and modules to Assets, charges to Consumables
// (lib/jobs/divisions). The corp wallet's master division pays the job fee.
//
// Science, for an industrialist with nothing to build (scienceFor): on a corp
// BPO the board uses and that is free, copies first while a type built from
// copies lacks them (the waiting batches plus a spare), then one level of ME
// research (to 10), then TE (to 20), never a level whose job would take the
// member over 24 hours; a type nobody can copy copies once two or more
// batches of its product wait. One level per job, so the BPO is soon free
// again. Only where the HQ station offers the activity, and with the member's
// skills for it. Industry blueprints plan: docs/changelog/lu-corp-industry-blueprints.md.
//
// Ore is reprocessed only to make a waiting batch ready
// (lib/jobs/reprocessForJobs), then batches are claimed again. With the
// runtime's queue (deps.queue) that is a "reprocess" order per refining
// station, done by the member whose quote wastes least, any career, on a work
// trip to the station or in place (reprocessing plan R-2, below); without
// one, by the first free industrialist, its stand-in docked at the hub.
//
// Corporation Projects (lib/jobs/projectProgress): a delivered job built for
// a Manufacture project credits it; what the corp has of a Deliver item
// project's type is handed in to the Projects hangar each pass.
//
// Invention (step 3): the board lists copy jobs (T1 copies from a corp BPO)
// and invention jobs (a T1 copy, datacores, and a decryptor when the corp
// has one); they are claimed like batches and installed through raw the same
// way, as activity 5 and 8, at the HQ only when the HQ station offers the
// activity (otherwise the Plans page shows the NO_LAB blocker). Raw rolls an
// invention's successes at install; T2 copies land in Blueprints.
//
// Industry centers (step 11a): a batch the job board gave a station (the
// manufacturing or research hub it is built at) is installed at that
// station's facility, takes its inputs from that office's Industry division
// and delivers its outputs to that office's divisions (eve.js's facility
// lists are per facility). Research, copying and sale work use the
// blueprints that sit at the member's base station (baseStationOf; the HQ
// when it has none). Each installed job's materials are recorded under its
// station (lib/jobs/industryUse). Without stations on the board nothing
// changes.
//
// Remote work by skill range (work queue phase 2, P2-1): the member's
// stand-in session stands at its base station, and the request names the
// batch's station as its facility (eve.js measures the range from the
// session's solar system). A member takes a batch, or delivers a job, only
// within its range skill's jumps of the station (lib/jobs/workRange: Supply
// Chain Management for manufacturing, Scientific Networking for science),
// the closest member first. Work nobody is in range of waits, and the Work
// Queue page names the skill. Without baseStationOf (no bases known) the
// session stands at the work, as before.
//
// Work trips (work queue phase 2, P2-1b): with deps.workTrips
// (lib/members/workTrips) a batch or a delivery nobody is in range of is
// still offered, dearer: a member out of range fits at TRIP_COST plus the
// jumps to the nearest station from which its skill reaches the work
// (workRange.nearestInRange; the work's own station at range 0), so a member
// in range always wins, and one in range that took other work this pass is
// waited for (the fit is a fallback, lib/jobs/workQueue). Its start is a work trip (ledger kind "travel", ref
// travel:<orderID>): the member flies there, installs or delivers on arrival
// standing at that station (the claim keeps standAt, so a restart installs
// from there too), and flies home; the order closes when the trip ends.
// Filler work never travels.
//
// A failed install drops the claim, is shown on the Plans page for a while,
// and the batch is not claimed again during FAILURE_COOLDOWN_MS.

// A free industrialist passed over for reprocessing at its member wallet cap (reprocessForJobs refinerRefusal).
const PASSED_AT_CAP = Symbol("passedAtCap");
const ACTIVITY_MANUFACTURING = 1;
const ACTIVITY_RESEARCH_TIME = 3;
const ACTIVITY_RESEARCH_MATERIAL = 4;
const ACTIVITY_COPYING = 5;
const ACTIVITY_INVENTION = 8;
const ACTIVITY_KEYS = Object.freeze({
  [ACTIVITY_INVENTION]: "invention",
  [ACTIVITY_MANUFACTURING]: "manufacturing",
  [ACTIVITY_RESEARCH_TIME]: "research_time",
  [ACTIVITY_RESEARCH_MATERIAL]: "research_material",
  [ACTIVITY_COPYING]: "copying",
});
// Wage journal wording per activity.
const ACTIVITY_WORDS = Object.freeze({
  [ACTIVITY_MANUFACTURING]: "building",
  [ACTIVITY_RESEARCH_TIME]: "TE research on",
  [ACTIVITY_RESEARCH_MATERIAL]: "ME research on",
  [ACTIVITY_COPYING]: "copying",
  [ACTIVITY_INVENTION]: "inventing",
});
// Skills that add job slots (eve.js industryRestrictions): +1 per level each.
const SLOT_SKILLS = Object.freeze({ manufacturing: [3387, 24625], science: [3406, 24624] });
const SCIENCE_ACTIVITIES = new Set([ACTIVITY_RESEARCH_TIME, ACTIVITY_RESEARCH_MATERIAL, ACTIVITY_COPYING, ACTIVITY_INVENTION]);
const MAX_ME = 10;
const MAX_TE = 20;
// Copies made at most per copy job: MAX_COPIES (lib/jobs/blueprintCopies).
// Runs per sale job at most.
const MAX_SALE_RUNS = 10;
const STATUS_READY = 3;
const STATUS_COMPLETED = 100;
const STATUS_DELIVERED = 101;
const CORP_WALLET_KEY = 1000;
const FAILURE_COOLDOWN_MS = 10 * 60 * 1000;
// W107: a bounded-fence reservation answer of "pending" means the save is
// queued and nothing was installed. That wait is retried on this short
// cooldown, not the failure pause, and never shown as a failed install.
const PENDING_RETRY_COOLDOWN_MS = 60 * 1000;
const MAX_FAILURES_SHOWN = 5;
// Item categories by where their product goes.
const ASSET_CATEGORIES = new Set([6, 7, 18, 87]); // ships, modules, drones, fighters
const CONSUMABLE_CATEGORIES = new Set([8]); // charges
// A work trip's cost over a fit in range (P2-1b): more than any range in jumps.
const TRIP_COST = 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A marshalled value: a plain value, or { type, value } / { type, items }.
function plain(value) {
  return value && typeof value === "object" && !Array.isArray(value) && "value" in value ? value.value : value;
}

function dictEntries(value) {
  return value && Array.isArray(value.entries) ? value.entries : [];
}

// raw's MachoWrappedException ("Wrapped remote exception") keeps the real
// refusal at machoErrorResponse.payload.header: [class, [msgKey, dict],
// dict]. A CustomNotify carries its text under "notify"; an
// IndustryValidationError lists errors as util.KeyVal { name, value }.
function wrappedRefusal(error) {
  const response = error && error.machoErrorResponse;
  const header = response && response.payload && response.payload.header;
  const args = Array.isArray(header) && Array.isArray(header[1]) ? header[1] : null;
  if (!args) return null;
  const msg = plain(args[0]);
  const params = new Map(dictEntries(args[1]).map(([key, value]) => [plain(key), value]));
  const notify = plain(params.get("notify"));
  if (notify) return String(notify);
  const errors = params.get("errors");
  const names = (errors && Array.isArray(errors.items) ? errors.items : []).map((entry) => {
    const keyVal = entry && Array.isArray(entry.items) ? entry.items[0] : null;
    const fields = new Map(dictEntries(keyVal && keyVal.args).map(([key, value]) => [plain(key), plain(value)]));
    return fields.get("name") || null;
  }).filter(Boolean);
  if (msg && names.length) return `${msg}: ${names.join(", ")}`;
  // A UserError "CustomInfo" (the market's refusals) carries its text under "info": the key alone says nothing. Named
  // validation errors win (refusalText reads them for the facility refusals).
  const info = plain(params.get("info"));
  if (info) return String(info);
  return msg ? String(msg) : null;
}

// A refusal that means "the corp could not do this job for want of something" (#623): { kind: "isk", accountKey,
// balance, needed } for ACCOUNT_FUNDS (accountKey: the wallet the install was asked to pay from), { kind: "mat",
// typeID, required, available } for MISSING_MATERIAL, else null. Read from the error's name and numbers, never its text.
// MISSING_MATERIAL(0,0,0,0) is a settlement custody race, not a missing item: null.
function blockOf(error, accountKey) {
  const response = error && error.machoErrorResponse;
  const header = response && response.payload && response.payload.header;
  const args = Array.isArray(header) && Array.isArray(header[1]) ? header[1] : null;
  if (!args) return null;
  const params = new Map(dictEntries(args[1]).map(([key, value]) => [plain(key), value]));
  const errors = params.get("errors");
  for (const entry of errors && Array.isArray(errors.items) ? errors.items : []) {
    const items = entry && Array.isArray(entry.items) ? entry.items : [];
    const fields = new Map(dictEntries(items[0] && items[0].args).map(([key, value]) => [plain(key), plain(value)]));
    const values = ((items[1] && Array.isArray(items[1].items)) ? items[1].items : []).map((value) => Number(plain(value)) || 0);
    const name = fields.get("name");
    if (name === "ACCOUNT_FUNDS" && toPositiveInt(accountKey, 0)) {
      return { kind: "isk", accountKey: toPositiveInt(accountKey, 0), balance: values[0] || 0, needed: values[1] || 0 };
    }
    if (name === "MISSING_MATERIAL" && values[0] > 0) {
      return { kind: "mat", typeID: values[0], required: values[1] || 0, available: values[2] || 0 };
    }
  }
  return null;
}

function errorText(error) {
  if (!error) return "unknown error";
  const payload = error.payload || error.args || null;
  const notify = payload && (payload.notify || (payload[1] && payload[1].notify));
  return String(notify || wrappedRefusal(error) || error.message || error).slice(0, 200);
}

// eve.js refuses an install at a facility with no (online) service for the
// activity, or one that denies the corp (player structures S2).
const REPROCESSING_OFFLINE = /REPROCESSING_OFFLINE/;
const FACILITY_REFUSAL = /MISSING_FACILITY|FACILITY_DENIED/;
const refusalText = (error) => [errorText(error), error && error.message, error && error.code, error && error.errorMsg]
  .filter(Boolean).map(String).join(" ");
function isFacilityRefusal(error) {
  return FACILITY_REFUSAL.test(refusalText(error));
}

// eve.js's FACILITY_DISTANCE refusal (the session is beyond the member's
// range skill from the facility): null, or { distance, maxDistance } (null
// numbers when the error does not carry them). An IndustryValidationError
// lists it as [KeyVal { name: "FACILITY_DISTANCE", value: 32 }, [distance, maxDistance]].
function distanceRefusal(error) {
  if (!/FACILITY_DISTANCE/.test(refusalText(error))) return null;
  const listOf = (value) => (Array.isArray(value) ? value : value && Array.isArray(value.items) ? value.items : []);
  const numberOrNull = (value) => (value === null || value === undefined || !Number.isFinite(Number(plain(value))) ? null : Number(plain(value)));
  let args = Array.isArray(error && error.args) && error.args.length === 2 && !error.args.some((entry) => entry && typeof entry === "object") ? error.args : null;
  const response = error && error.machoErrorResponse;
  const header = response && response.payload && response.payload.header;
  const params = Array.isArray(header) && Array.isArray(header[1]) ? new Map(dictEntries(header[1][1]).map(([key, value]) => [plain(key), value])) : null;
  for (const entry of listOf(params && params.get("errors"))) {
    const parts = listOf(entry);
    const fields = new Map(dictEntries(parts[0] && parts[0].args).map(([key, value]) => [plain(key), plain(value)]));
    if (fields.get("name") === "FACILITY_DISTANCE") args = listOf(parts[1]);
  }
  return { distance: numberOrNull(args && args[0]), maxDistance: numberOrNull(args && args[1]) };
}

// How many jobs of the activity's group a member with these skills ({ typeID:
// level }) may run at once: eve.js's resolveIndustrySlotLimit (1, plus a level
// each of the group's two skills).
const slotGroupOf = (activityID) => (toPositiveInt(activityID, ACTIVITY_MANUFACTURING) === ACTIVITY_MANUFACTURING ? "manufacturing" : "science");

function jobSlotLimit(skills, activityID) {
  let limit = 1;
  for (const skillTypeID of SLOT_SKILLS[slotGroupOf(activityID)]) limit += Math.max(0, Math.trunc(Number(skills && skills[skillTypeID]) || 0));
  return limit;
}

// The work queue priority of a board batch (work queue plan 3.3), from the
// plan it belongs to: { source, goalID, orderKind } (a board job carries them
// too). -> { priority, reason }.
//   ship order for a member with no ship   urgent ("pilots without ships do not generate income";
//                                          the plan's `grounded` flag, else the planner's
//                                          GROUNDED_ORDER_KINDS, or no kind given)
//   fuel blocks kept on hand               urgent (structures run dry)
//   replacement or starter with a hull     high (+2 h)
//   left, refit
//   upgrade, second ship                   high with headStartAdjustMin -60 (+1 h)
//   Corporation Project goal               normal
//   ammo kept on hand                      normal
//   stockpile spares                       low
// Work queue plan 2.6 (Q13). The kit producer (P2-3) reuses this mapping.
// Sale builds and research with nothing to build are filler (the producer's
// filler orders).
// Upgrades and second ships sit a little below the other high orders (+1 h).
const LOWER_HIGH_ADJUST_MIN = -60;

function priorityOf(plan = {}, job = {}) {
  const source = (plan && plan.source) || (job && job.source) || "project";
  if (source === "ship") {
    const kind = (plan && plan.orderKind) || (job && job.orderKind) || null;
    const given = plan && plan.grounded !== undefined ? plan.grounded : job && job.grounded;
    const grounded = typeof given === "boolean" ? given : !kind || GROUNDED_ORDER_KINDS.has(kind);
    if (grounded) return { priority: "urgent", reason: "a member has no ship" };
    if (kind === "replacement") return { priority: "high", reason: "a replacement ship" };
    // A first ship ordered while the member had none, but it has a hull it can fly now.
    if (kind === "starter") return { priority: "high", reason: "a first ship" };
    if (kind === "refit") return { priority: "high", reason: "a ship refit" };
    return {
      priority: "high",
      headStartAdjustMin: LOWER_HIGH_ADJUST_MIN,
      reason: kind === "second" ? "a second ship" : "a ship upgrade",
    };
  }
  if (source === "stockpile") {
    const goalID = String((plan && plan.goalID) || (job && job.goalID) || "");
    if (goalID === "ammo") return { priority: "normal", reason: "ammo kept on hand" };
    if (goalID === "fuel") return { priority: "urgent", reason: "fuel blocks kept on hand" };
    return { priority: "low", reason: "stockpile spares" };
  }
  // V-9: the inputs of a sale build (lib/market/saleGoals).
  if (source === "sale") return { priority: "low", reason: "materials for a sale build" };
  return { priority: "normal", reason: "a Corporation Project goal" };
}

// eve.js keeps job dates as FILETIME (100 ns since 1601); -> ms since 1970, or
// undefined when there is none (the queue then stamps the first listing).
function fileTimeToMs(value) {
  try {
    if (value === undefined || value === null || value === "") return undefined;
    const ms = Number((BigInt(String(value)) - 116444736000000000n) / 10000n);
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  } catch (_) {
    return undefined;
  }
}

function createIndustryWorker(deps = {}) {
  const { planning, reservations, divisions, standIn, readMembers, staticData } = deps;
  // Which corp wallet pays the install fee (jobs/walletLayout); without it, the master wallet as before.
  const jobFeeKey = (corpID) => (deps.walletLayout ? deps.walletLayout.keyFor(corpID, "jobFees") : CORP_WALLET_KEY);
  for (const [name, value] of Object.entries({ planning, reservations, divisions, standIn, readMembers, staticData })) {
    if (!value) throw new TypeError(`createIndustryWorker requires ${name}`);
  }
  // raw's services/industry/industryRuntimeState, read lazily.
  const industry = typeof deps.industry === "function" ? deps.industry : () => deps.industry;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // The plans worked out in steps, giving the thread back between them, and a
  // batch claimed against them, where the planner has the async forms (a test
  // planner may not).
  // fresh: the board must show what this pass changed just before (a claim
  // dropped, ore reprocessed), so a run that began earlier is not joined.
  const refreshPlans = async (corporationID) => (typeof planning.refreshAsync === "function"
    ? planning.refreshAsync(corporationID, { fresh: true }) : planning.refresh(corporationID));
  const claimBatch = async (request) => (typeof planning.claimJobAsync === "function"
    ? planning.claimJobAsync(request) : planning.claimJob(request));
  // member schedules (lib/members/memberSchedule); optional. Only
  // a member who is online and not on a break is picked for new work here
  // (filler orders, the project hand-in, starting a reprocessing run).
  const memberSchedule = deps.schedule || null;
  const available = (memberID) => canTakeWork(memberSchedule, memberID, now());
  // lib/jobs/reprocessForJobs; without it ore is never reprocessed.
  const reprocessor = deps.reprocessor || null;
  // Reprocessing on the work queue (reprocessing plan R-2): with a queue
  // given, reprocess orders are published and done by the member who wastes
  // least; without one (tests), the first free industrialist, as before.
  const reprocessOnQueue = Boolean(reprocessor && deps.queue && typeof reprocessor.plan === "function");
  // lib/jobs/projectProgress; without it Corporation Projects get no progress.
  const projectProgress = deps.projectProgress || null;
  // lib/jobs/wages; without it members are paid no wage per job.
  const wages = deps.wages || null;
  // Corp economy step 3a: lib/market/memberPrices, where each manufacturing
  // job's wage per unit built is kept for kit prices. Optional.
  const buildWages = deps.buildWages && typeof deps.buildWages.recordBuildWage === "function" ? deps.buildWages : null;
  // lib/jobs/surplusSales; without it the corp never sells surplus.
  const surplus = deps.surplus || null;
  // V-9: lib/market/costLedger; each wage and install fee is recorded there,
  // tagged as the sale pipeline's (a sale build, or a batch of a sale goal).
  const costLedger = deps.costLedger && typeof deps.costLedger.record === "function" ? deps.costLedger : null;
  // Sale jobs: { industryStock(corpID) -> { [typeID]: quantity } (loose, in
  // Industry), tradeStock(corpID) -> { [typeID]: quantity } (optional, V-3:
  // units in the trade division, V-8: and under way, counted as product on
  // hand, never as inputs), price(typeID) -> ISK, stacksFor(corpID, role) ->
  // items, sellProducts(request), reserve(corpID, stock, board) -> { [typeID]:
  // kept } (optional), markets / bidBook, taxRate (see demandFor),
  // installFee(corpID, blueprint) -> ISK a run (optional, V-8), learnBids,
  // and for sale material goals (optional, V-9): goals (lib/market/saleGoals),
  // goalTarget(corpID) -> ISK, unitCost(corpID, typeID) -> a trade-division
  // unit's recorded cost }. The wage a sale job costs is wages.netOf(corpID) (V-8).
  // Without it free industrialists build nothing for sale.
  const saleJobs = deps.saleJobs || null;
  // The member ledger (lib/members/memberLedger): a member holding anything
  // there (a batch, a courier contract, a delivery, a PI pickup) takes no
  // batch. The reservations' own ledger when none is given; with reservations
  // that have none (test fakes), a held claim is the only work.
  const ledger = deps.ledger || reservations.ledger || {
    isFree: (corporationID, memberID) => !occupies(reservations.heldBy(corporationID, memberID)),
    claim: () => ({ success: true }),
    release: () => ({ success: true }),
  };
  // The corp work queue (lib/jobs/workQueue); one of the worker's own when
  // none is given (tests).
  const queue = deps.queue || createWorkQueue({ ledger, members: readMembers, now, log, schedule: memberSchedule });
  const ticks = (list) => (Array.isArray(list) ? list.filter((entry) => entry && typeof entry.tick === "function") : []);
  // Other corp work that advances its own records and publishes its orders
  // before the dispatcher's pass: [{ tick(corpID) }] (lib/jobs/couriers,
  // lib/jobs/centerHauls, lib/pi/piPickups). Their order does not matter: the
  // queue's scores decide who takes what.
  const producers = ticks(deps.producers);
  // Run after the dispatcher's pass: [{ tick(corpID) }] (the PI colony
  // changes, which must follow the pickups' start; the research agents).
  const afterDispatch = ticks(deps.afterDispatch);
  // (corporationID, memberID) -> what the member does besides a batch, or null.
  const describeOtherWork = typeof deps.describeOtherWork === "function" ? deps.describeOtherWork : () => null;
  // Step 11a: (corporationID, member) -> the station the member is based at
  // (0 when unknown), and (corporationID) -> the HQ station. Without
  // baseStationOf a member claims any batch, as before.
  const baseStationOf = typeof deps.baseStationOf === "function" ? deps.baseStationOf : null;
  const hqStationOf = typeof deps.hqStationOf === "function" ? deps.hqStationOf : () => 0;
  // lib/jobs/industryUse: what each installed job used, per station.
  const industryUse = deps.industryUse && typeof deps.industryUse.record === "function" ? deps.industryUse : null;
  // Step 11b: (corporationID) -> the refining hubs [{ stationID, isHQ }], the
  // HQ first. Ore is reprocessed at the first hub whose ore covers a waiting
  // batch; without it (or with none) at the HQ, as before.
  const refiningHubs = typeof deps.refiningHubs === "function" ? deps.refiningHubs : null;
  const baseOf = (corporationID, member) => {
    if (!baseStationOf) return 0;
    try {
      return toPositiveInt(baseStationOf(corporationID, member), 0);
    } catch (_) {
      return 0;
    }
  };
  const isHq = (corporationID, stationID) => !toPositiveInt(stationID, 0) || toPositiveInt(stationID, 0) === toPositiveInt(hqStationOf(corporationID), 0);
  // Remote work by skill range (P2-1): lib/jobs/workRange, from the wiring's
  // jumps(fromSystemID, toSystemID), systemOf(stationID) and eve.js's
  // industryConstants (a copy of its tables when absent). Without jumps and
  // systemOf only the base station itself is in range.
  const workRange = deps.workRange || createWorkRange({
    jumps: deps.jumps, systemOf: deps.systemOf, regionOf: deps.regionOf, industryConstants: deps.industryConstants,
  });
  // eve.js's industryRestrictions.clearIndustryRestrictionCaches: eve.js keeps
  // each character's range and slot skill levels cached and does not see a
  // member's skills change (P2-0 spike, (e)); cleared before an install when
  // the member's levels differ from the last ones seen.
  const clearRangeCache = typeof deps.clearIndustryRangeCache === "function" ? deps.clearIndustryRangeCache : null;
  const memberRow = (corporationID, memberID) => (readMembers(corporationID) || [])
    .find((entry) => toPositiveInt(entry.memberID, 0) === toPositiveInt(memberID, 0)) || { memberID };
  // Where the work at stationID is done: that station, the HQ when it has none.
  const facilityOf = (corporationID, stationID) => toPositiveInt(stationID, 0) || toPositiveInt(hqStationOf(corporationID), 0);
  // Whether the member reaches the work at stationID from its base: { ok,
  // jumps }. With no bases known every member is in range (it stands at the work).
  // standAt: where the member stands instead of its base (a work trip's stop).
  const rangeOf = (corporationID, member, activityID, stationID, standAt = 0) => {
    if (!baseStationOf) return { ok: true, jumps: 0 };
    const baseStationID = toPositiveInt(standAt, 0) || baseOf(corporationID, member) || toPositiveInt(hqStationOf(corporationID), 0);
    return workRange.inIndustryRange({ skills: member && member.skills, baseStationID }, toPositiveInt(activityID, ACTIVITY_MANUFACTURING), facilityOf(corporationID, stationID));
  };
  // Work trips (P2-1b): lib/members/workTrips, or none (work out of range waits).
  const workTrips = deps.workTrips && typeof deps.workTrips.start === "function" ? deps.workTrips : null;
  // Where a member out of range would fly to do the work at stationID: {
  // stationID, jumps } (jumps from its base), or null (no trips, no route).
  const tripStop = (corporationID, member, activityID, stationID) => {
    if (!workTrips || !baseStationOf || typeof workRange.nearestInRange !== "function") return null;
    const baseStationID = baseOf(corporationID, member) || toPositiveInt(hqStationOf(corporationID), 0);
    const stop = workRange.nearestInRange({ skills: member && member.skills, baseStationID }, toPositiveInt(activityID, ACTIVITY_MANUFACTURING), facilityOf(corporationID, stationID));
    return stop && toPositiveInt(stop.stationID, 0) && stop.stationID !== baseStationID && Number.isFinite(Number(stop.jumps)) ? stop : null;
  };
  const outOfRange = (activityID) => `no free industrialist is within ${workRange.rangeSkillName(toPositiveInt(activityID, ACTIVITY_MANUFACTURING))} range of its station`;
  // Busy means holding something in the ledger: a claim being installed, a
  // delivery, a trip. A member whose jobs are running is free.
  const engaged = (corporationID, memberID) => !ledger.isFree(corporationID, memberID);

  // Job slots, as eve.js's industryRestrictions has them.
  // Jobs the member has running in the group: eve.js's own count by installer
  // when the runtime gives it, else the claims installed here.
  function slotsUsed(corporationID, member, group) {
    try {
      const counts = typeof industry().getJobCountsByInstaller === "function" ? industry().getJobCountsByInstaller(member.memberID) : null;
      if (counts && typeof counts === "object") {
        return Object.entries(counts).reduce((sum, [activityID, count]) => {
          const id = toPositiveInt(activityID, 0);
          const inGroup = group === "manufacturing" ? id === ACTIVITY_MANUFACTURING : SCIENCE_ACTIVITIES.has(id);
          return sum + (inGroup ? Math.max(0, Math.trunc(Number(count) || 0)) : 0);
        }, 0);
      }
    } catch (error) {
      warn(`corp=${corporationID} job counts unreadable: ${error.message}`);
    }
    return reservations.list(corporationID).filter((entry) => toPositiveInt(entry.memberID, 0) === toPositiveInt(member.memberID, 0) &&
      entry.stage === "installed" && slotGroupOf(entry.activityID) === group).length;
  }
  // Read once per member and group per hand-out (eve.js's count walks every
  // job, and the dispatcher asks for every order a member could take).
  const slotCache = new Map();
  const slotFree = (corporationID, member, activityID) => {
    const group = slotGroupOf(activityID);
    const key = `${corporationID}:${toPositiveInt(member.memberID, 0)}:${group}`;
    if (!slotCache.has(key)) slotCache.set(key, slotsUsed(corporationID, member, group) < jobSlotLimit(member.skills, activityID));
    return slotCache.get(key);
  };
  // Jobs the member has running (both groups), for the dispatcher's tie-break:
  // among equal fits the least loaded member takes the order. Read once per
  // member per pass (cleared with slotCache).
  const loadCache = new Map();
  const runningJobsOf = (corporationID, member) => {
    const key = `${corporationID}:${toPositiveInt(member.memberID, 0)}`;
    if (!loadCache.has(key)) {
      let total = null;
      try {
        const counts = typeof industry().getJobCountsByInstaller === "function" ? industry().getJobCountsByInstaller(member.memberID) : null;
        if (counts && typeof counts === "object") total = Object.values(counts).reduce((sum, count) => sum + Math.max(0, Math.trunc(Number(count) || 0)), 0);
      } catch (error) {
        warn(`corp=${corporationID} job counts unreadable: ${error.message}`);
      }
      loadCache.set(key, total !== null ? total : slotsUsed(corporationID, member, "manufacturing") + slotsUsed(corporationID, member, "science"));
    }
    return loadCache.get(key);
  };
  // corporationID -> Map<jobKey, { name, reason, atMs }>
  const failures = new Map();
  // corporationID -> Map<jobKey, atMs>: a reservation answered pending (the
  // save is queued) waits PENDING_RETRY_COOLDOWN_MS, not the failure pause.
  // The entry stays until the batch installs or fails for real, so its one
  // INFO line is said once, not per cooldown cycle.
  const pendingWaits = new Map();
  const busy = new Set();
  const stats = { installed: 0, delivered: 0, failed: 0, reprocessed: 0, wages: 0 };

  function warn(message) {
    if (log) log.warn(`[jobs] ${message}`);
  }

  function noteFailure(corporationID, reservation, reason, block = null) {
    stats.failed += 1;
    clearPending(corporationID, reservation.key);
    const map = failures.get(corporationID) || new Map();
    map.set(reservation.key, { name: typeName(reservation.typeID), reason, atMs: now(), ...(block ? { block } : {}) });
    failures.set(corporationID, map);
    warn(`corp=${corporationID} batch ${reservation.key} member=${reservation.memberID}: ${reason}`);
  }

  // A standing reason no claim was made (not a failed install), shown like a
  // failure and logged once per cooldown.
  function noteBlocked(corporationID, key, name, reason) {
    const map = failures.get(corporationID) || new Map();
    const known = map.get(key);
    if (known && now() - known.atMs < FAILURE_COOLDOWN_MS) return;
    map.set(key, { name, reason, atMs: now() });
    failures.set(corporationID, map);
    warn(`corp=${corporationID} ${name}: ${reason}`);
  }

  // A standing reason that no longer holds (the HQ moved to a lab, say).
  function clearBlocked(corporationID, key) {
    const map = failures.get(corporationID);
    if (map) map.delete(key);
  }

  // eve.js refused an install as out of range although the mod found the
  // member in range: the two disagree (or eve.js's skill cache was stale).
  // Logged loudly with eve.js's numbers and the mod's; the install itself
  // counts as refused (cool-down, the member's turn is over).
  function noteRangeMismatch(corporationID, reservation, { distance, maxDistance }) {
    const activityID = toPositiveInt(reservation.activityID, ACTIVITY_MANUFACTURING);
    const member = memberRow(corporationID, reservation.memberID);
    const mine = rangeOf(corporationID, member, activityID, reservation.stationID, reservation.standAt);
    const text = `corp=${corporationID} batch ${reservation.key} member=${reservation.memberID}: eve.js refused FACILITY_DISTANCE ` +
      `[${distance === null ? "?" : distance}, ${maxDistance === null ? "?" : maxDistance}] (distance, max); the mod counted ` +
      `${mine.jumps === null ? "no route" : `${mine.jumps} jumps`} within ${workRange.industryRange(activityID, member.skills)} ` +
      `(${workRange.rangeSkillName(activityID)})`;
    // The mod finds the member out of range now too: its base or skills
    // changed since the claim (e.g. a claim left by a restart), not a disagreement.
    if (!mine.ok) {
      warn(`${text}: out of range since the claim`);
      return;
    }
    if (log && typeof log.error === "function") log.error(`[jobs] RANGE MISMATCH ${text}: the ranges disagree`);
    else warn(`RANGE MISMATCH ${text}: the ranges disagree`);
  }

  // Before an install: eve.js's cached skill levels of the member (range and
  // slots) are dropped when they may be stale, i.e. when the member's levels
  // differ from the last ones seen here (or were never seen).
  const seenLevels = new Map();
  function refreshRangeCache(corporationID, reservation) {
    if (!clearRangeCache) return;
    const activityID = toPositiveInt(reservation.activityID, ACTIVITY_MANUFACTURING);
    const skills = memberRow(corporationID, reservation.memberID).skills || {};
    const levelsOf = (ids) => ids.map((id) => Math.trunc(Number(skills[id]) || 0)).join(",");
    const signature = `${levelsOf([workRange.rangeSkillOf(activityID)])}|${levelsOf(SLOT_SKILLS[slotGroupOf(activityID)])}`;
    const key = `${toPositiveInt(reservation.memberID, 0)}:${slotGroupOf(activityID)}`;
    if (seenLevels.get(key) === signature) return;
    seenLevels.set(key, signature);
    try {
      clearRangeCache();
    } catch (error) {
      warn(`corp=${corporationID} eve.js industry skill cache not cleared: ${error.message}`);
    }
  }

  // Recent failures for the Plans page, newest first.
  function recentFailures(corporationID) {
    const map = failures.get(toPositiveInt(corporationID, 0));
    if (!map) return [];
    const cutoff = now() - FAILURE_COOLDOWN_MS;
    for (const [key, entry] of map) if (entry.atMs < cutoff) map.delete(key);
    return [...map.values()].sort((a, b) => b.atMs - a.atMs).slice(0, MAX_FAILURES_SHOWN)
      .map((entry) => ({ name: entry.name, reason: entry.reason, ...(entry.block ? { block: entry.block } : {}) }));
  }

  // Player structures S2: a facility that refused an install is treated as
  // not offering the activity for one cooldown, so no other claim is made
  // there meanwhile (the board drops it from the hubs at its next refresh when
  // the service really is offline).
  const denied = new Map();
  const deniedKey = (corporationID, stationID, activityID) => `${corporationID}:${toPositiveInt(stationID, 0)}:${activityID}`;
  function noteDenied(corporationID, stationID, activityID) {
    denied.set(deniedKey(corporationID, stationID, activityID), now());
  }
  function facilityDenied(corporationID, stationID, activityID) {
    const key = deniedKey(corporationID, stationID, activityID);
    const at = denied.get(key);
    if (at === undefined) return false;
    if (now() - at < FAILURE_COOLDOWN_MS) return true;
    denied.delete(key);
    return false;
  }

  function coolingDown(corporationID, key) {
    const entry = (failures.get(corporationID) || new Map()).get(key);
    return Boolean(entry && now() - entry.atMs < FAILURE_COOLDOWN_MS);
  }

  // The flags a refusal carries in its CustomNotify dict (never its text).
  function refusalParams(error) {
    const response = error && error.machoErrorResponse;
    const header = response && response.payload && response.payload.header;
    const args = Array.isArray(header) && Array.isArray(header[1]) ? header[1] : null;
    return args ? new Map(dictEntries(args[1]).map(([key, value]) => [plain(key), value])) : null;
  }

  // W107: the save is queued and nothing was taken (industryRuntimeState
  // .industryReservationRefusal). A reservation waits on the short cooldown.
  function pendingRefusal(error) {
    const params = refusalParams(error);
    return Boolean(params) && plain(params.get("pending")) === true;
  }

  // go1q 36 F1: an install *settlement* save is queued, or the member's earlier
  // settlement is still pending. Unlike a queued reservation the settlement can
  // still complete on its own and install the job, so the claim is kept until
  // that resolves (findInstalledJob / the resumed install adopts it).
  function settlementPendingRefusal(error) {
    const params = refusalParams(error);
    return Boolean(params) && plain(params.get("settlementPending")) === true;
  }

  function pendingWait(corporationID, key) {
    const at = (pendingWaits.get(corporationID) || new Map()).get(key);
    return at !== undefined && now() - at < PENDING_RETRY_COOLDOWN_MS;
  }

  // One INFO line per claimed batch: the save is queued, not failed.
  function notePending(corporationID, reservation, settlement = false) {
    const map = pendingWaits.get(corporationID) || new Map();
    const known = map.has(reservation.key);
    map.set(reservation.key, now());
    pendingWaits.set(corporationID, map);
    if (!known && log && typeof log.info === "function") {
      log.info(`[jobs] corp=${corporationID} batch ${reservation.key} ${settlement ? "install settlement" : "install reservation"} is queued; retrying in ${Math.round(PENDING_RETRY_COOLDOWN_MS / 1000)} s`);
    }
  }

  function clearPending(corporationID, key) {
    const map = pendingWaits.get(corporationID);
    if (map) map.delete(key);
  }

  function typeName(typeID) {
    const type = typeID ? staticData.getType(typeID) : null;
    return (type && type.name) || `type ${typeID}`;
  }

  // Where a manufacturing job's product lands: a sale job's in the trade
  // division (V-4), a plan job's in the product's own division. A corp with
  // the trade division off (LU: one there before it existed, until the CEO
  // picks one) gets a sale job's products where they landed before.
  function outputRole(typeID, kind = "", corporationID = 0) {
    if (kind === "sale" && divisions.flagFor(corporationID, "trade") > 0) return "trade";
    const type = staticData.getType(typeID);
    const category = toPositiveInt(type && type.categoryID, 0);
    if (ASSET_CATEGORIES.has(category)) return "assets";
    if (CONSUMABLE_CATEGORIES.has(category)) return "consumables";
    return "industry";
  }

  // standAt: the station the stand-in docks at (0: the HQ); facilityID: the
  // facility the work is done at, kept on the standing for the requests
  // (P2-1: the session stands at the member's base, the facility is the work's).
  function sessionFor(corporationID, memberID, { science = false, standAt = 0, facilityID = 0 } = {}) {
    const flags = DIVISION_ROLES.map((role) => divisions.flagFor(corporationID, role)).filter((flag) => flag > 0);
    const made = standIn.sessionFor(memberID, {
      roles: standIn.rolesFor({ industry: true, science, hangarFlags: flags, walletKey: jobFeeKey(corporationID) }),
      accountKey: jobFeeKey(corporationID),
      ...(toPositiveInt(standAt, 0) ? { stationID: toPositiveInt(standAt, 0) } : {}),
    });
    if (!made || !made.success || !toPositiveInt(facilityID, 0)) return made;
    return { ...made, data: { ...made.data, facilityID: toPositiveInt(facilityID, 0) } };
  }

  // The member's session for work at stationID: standing at its base (with
  // no bases known, at the work), the facility the work's station. member is
  // the member's row, or its ID (the row is then read: readMembers settles
  // every member's training, so callers in a fit pass the row they have).
  // stopAt: the station a work trip stopped at (P2-1b), stood at instead.
  function sessionForWork(corporationID, member, stationID, science, stopAt = 0) {
    const row = member && typeof member === "object" ? member : memberRow(corporationID, member);
    const memberID = toPositiveInt(row.memberID, 0);
    const standAt = toPositiveInt(stopAt, 0) ||
      (baseStationOf ? (baseOf(corporationID, row) || toPositiveInt(hqStationOf(corporationID), 0)) : toPositiveInt(stationID, 0));
    return sessionFor(corporationID, memberID, { science, standAt, facilityID: facilityOf(corporationID, stationID) });
  }

  // The facility of a standing: the one it was made for, else (no HQ known)
  // the station it is docked at.
  function facilityIDOf(standing) {
    const { session, station } = standing;
    return toPositiveInt(standing.facilityID, 0) || toPositiveInt(station && station.stationID, 0) || toPositiveInt(session && session.stationID, 0);
  }

  // The Industry division's root location as eve.js lists it at the facility.
  function industryLocation(corporationID, standing) {
    const { session } = standing;
    const facilityID = facilityIDOf(standing);
    const flagID = divisions.flagFor(corporationID, "industry");
    const found = (industry().resolveFacilityLocations(facilityID, corporationID, null, session) || [])
      .find((entry) => toPositiveInt(entry.flagID, 0) === flagID && toPositiveInt(entry.ownerID, 0) === corporationID);
    return found ? { inventoryLocationID: toPositiveInt(found.inventoryLocationID || found.itemID, 0), flagID } : null;
  }

  // Drops the saved intent; the reprocessor takes back any tax it funded.
  async function dropReprocessing(corporationID) {
    if (typeof reprocessor.abandon === "function") return reprocessor.abandon(corporationID);
    return reprocessor.clear(corporationID);
  }

  // A parked intent (its tax reverse or fund key is poisoned) is waiting for
  // the owner, not a run in progress: it never blocks other reprocessing, and
  // its in-place member is let go (the release moves no ISK).
  function activePending(corporationID) {
    const pending = reprocessor.pending(corporationID);
    return pending && (pending.taxReverseParked === true || pending.taxFundParked === true) ? null : pending;
  }

  // Ore for a waiting batch: resumes a saved reprocessing, or starts one when
  // it would make a batch ready (lib/jobs/reprocessForJobs). Resolves true
  // when minerals were made.
  async function reprocess(corporationID) {
    if (!reprocessor) return false;
    const saved = reprocessor.pending(corporationID);
    // Parked for the owner (reverse or fund key poisoned): let its in-place
    // member go (no ISK moves) and do not resume it; this pass may start new
    // work instead.
    const parked = Boolean(saved && (saved.taxReverseParked === true || saved.taxFundParked === true));
    if (parked && saved.holdRef) {
      releaseHold(corporationID, saved.memberID, saved.holdRef);
    }
    const pending = parked ? null : saved;
    // On the queue (R-2) only an intent cut off by a restart is resumed here:
    // one made in place (its member is at the station), or one saved before
    // R-2. A trip's intent is its trip's: resumed on arrival, dropped once
    // the trip is gone. New work is the dispatcher's (reprocess orders).
    if (reprocessOnQueue && pending && pending.tripRef) {
      if (!workTrips || !workTrips.has(corporationID, pending.memberID, pending.tripRef)) {
        warn(`corp=${corporationID} reprocessing for ${pending.forJob} dropped: its work trip is over`);
        await dropReprocessing(corporationID);
      }
      return false;
    }
    if (reprocessOnQueue && !pending) return false;
    if (pending && pending.holdRef) {
      // In place (R-2): resumed standing at the station; a run that fails for
      // good, or waits on the corp wallet too long, is dropped and its member
      // let go (settleInPlace, below).
      const standing = sessionFor(corporationID, pending.memberID, { standAt: pending.stationID, facilityID: pending.stationID });
      const resumed = standing && standing.success ? await reprocessor.run(corporationID, standing.data.session, pending)
        : { success: false, errorMsg: String((standing && standing.errorMsg) || "NO_STAND_IN_SESSION") };
      if (!resumed.success) warn(`corp=${corporationID} reprocessing for ${pending.forJob} failed: ${resumed.errorMsg}`);
      await settleInPlace(corporationID, pending.holdRef, pending.memberID, pending.stationID, resumed);
      return resumed.success;
    }
    if (pending) {
      // Reprocessing is not remote: the member stands at the reprocessing station.
      const standing = sessionFor(corporationID, pending.memberID, { standAt: pending.stationID, facilityID: pending.stationID });
      if (!standing.success) {
        warn(`corp=${corporationID} reprocessing for ${pending.forJob} dropped: ${standing.errorMsg}`);
        await dropReprocessing(corporationID);
        return false;
      }
      const resumed = await reprocessor.run(corporationID, standing.data.session, pending);
      if (!resumed.success) {
        warn(`corp=${corporationID} reprocessing for ${pending.forJob} failed: ${resumed.errorMsg}`);
        // The structure's reprocessing service went offline (S2): nothing was
        // taken, so the saved intent is dropped instead of retried each pass.
        if (REPROCESSING_OFFLINE.test(String(resumed.errorMsg))) await dropReprocessing(corporationID);
      }
      return resumed.success;
    }
    // Every free industrialist in turn, so one passed over at its wallet cap does not stall reprocessing.
    const frees = (readMembers(corporationID) || []).filter((member) => member.career === "industrialist" &&
      !engaged(corporationID, member.memberID) && available(member.memberID));
    const board = planning.getBoard(corporationID);
    if (!frees.length || !board) return false;
    let hubs = [];
    try {
      hubs = refiningHubs ? refiningHubs(corporationID) || [] : [];
    } catch (error) {
      warn(`corp=${corporationID} refining hubs unreadable: ${error.message}`);
    }
    // The next one is tried only when this one was passed over; one that finds nothing to do ends the pass, as before.
    for (const free of frees) {
      const tried = await reprocessWith(corporationID, free, board, hubs);
      if (tried !== PASSED_AT_CAP) return tried;
    }
    return false;
  }

  // One industrialist's try at the hubs: true when it reprocessed, PASSED_AT_CAP when it stood aside at its
  // wallet cap (it cannot pay the tax the corp no longer funds for it), false when there was nothing for it.
  async function reprocessWith(corporationID, free, board, hubs) {
    // The HQ is docked at by default; a hub away from it by its station.
    for (const hub of hubs.length ? hubs : [{ isHQ: true }]) {
      const stationID = hub.isHQ ? 0 : toPositiveInt(hub.stationID, 0);
      const standing = sessionFor(corporationID, free.memberID, { standAt: stationID, facilityID: stationID });
      if (!standing.success) continue;
      const location = industryLocation(corporationID, standing.data);
      if (!location) continue;
      const chosen = reprocessor.choose({ corporationID, session: standing.data.session, jobs: reprocessBatches(board), location });
      if (!chosen) continue;
      if (typeof reprocessor.refinerRefusal === "function" && reprocessor.refinerRefusal(corporationID, free.memberID, chosen.taxISK)) return PASSED_AT_CAP;
      const done = await reprocessor.start({
        corporationID, memberID: free.memberID, session: standing.data.session, job: chosen.job, itemIDs: chosen.itemIDs, location, stationID,
        sale: chosen.job.source === "sale",
        taxISK: chosen.taxISK,
      });
      if (!done.success) {
        warn(`corp=${corporationID} reprocessing for ${chosen.job.key} failed: ${done.errorMsg}`);
        // A structure hub without its reprocessing service (S2): drop the
        // intent and try the next hub.
        if (REPROCESSING_OFFLINE.test(String(done.errorMsg))) {
          // Kept when its tax funding is not settled yet: the next pass
          // resumes it rather than a new start overwriting it.
          if ((await dropReprocessing(corporationID)) === false) return false;
          continue;
        }
        return false;
      }
      stats.reprocessed += 1;
      return true;
    }
    return false;
  }

  // The install request for a claimed batch: raw's own request shape.
  function buildRequest(corporationID, reservation, standing) {
    const { session } = standing;
    const facilityID = facilityIDOf(standing);
    const locations = industry().resolveFacilityLocations(facilityID, corporationID, null, session) || [];
    // raw lists each division's root (the office) before the containers in
    // it, all with the same flag and owner, so the first match is the root.
    const locate = (role) => {
      const flagID = divisions.flagFor(corporationID, role);
      const found = locations.find((entry) => toPositiveInt(entry.flagID, 0) === flagID &&
        toPositiveInt(entry.ownerID, 0) === corporationID);
      return found ? { itemID: toPositiveInt(found.itemID, 0), flagID, ownerID: corporationID } : null;
    };
    const activityID = toPositiveInt(reservation.activityID, ACTIVITY_MANUFACTURING);
    const invention = activityID === ACTIVITY_INVENTION;
    const inputLocation = locate("industry");
    // Copies go to Blueprints; research has no output (raw wants a location anyway).
    const outputLocation = locate(activityID === ACTIVITY_MANUFACTURING ? outputRole(reservation.typeID, reservation.kind, corporationID) : "blueprints");
    if (!inputLocation || !outputLocation) {
      return { success: false, errorMsg: isHq(corporationID, reservation.stationID) ? "no corp office hangar at the headquarters" : "no corp office hangar at the station" };
    }
    const request = {
        blueprintID: toPositiveInt(reservation.blueprintItemID, 0),
        blueprintTypeID: toPositiveInt(reservation.blueprintTypeID, 0),
        activityID,
        facilityID,
        // eve.js does not read it (the range is from the session's system).
        solarSystemID: toPositiveInt(session.solarsystemid2 || session.solarSystemID, 0),
        characterID: toPositiveInt(reservation.memberID, 0),
        corporationID,
        account: [corporationID, jobFeeKey(corporationID)],
        runs: toPositiveInt(reservation.runs, 1),
        // Invention: raw makes copies of the product's runs; licensedRuns is 1.
        licensedRuns: invention ? 1 : toPositiveInt(reservation.licensedRuns || reservation.runs, 1),
        materials: {},
        cost: 0,
        tax: 0,
        time: 0,
        inputLocation,
        outputLocation,
        // Invention names the T2 blueprint it invents.
        productTypeID: invention ? toPositiveInt(reservation.productTypeID, 0) : 0,
        optionalTypeID: null,
        optionalTypeID2: null,
    };
    // A decryptor rides in request.materials (raw's
    // resolveInventionDecryptorSelection, one per run); a non-empty map must
    // equal raw's own exactly, so it is raw's quote without one plus the
    // decryptor.
    const decryptor = invention ? toPositiveInt(reservation.decryptorTypeID, 0) : 0;
    if (decryptor) {
      let quote = null;
      try {
        quote = industry().quoteIndustryJob(session, request);
      } catch (error) {
        return { success: false, errorMsg: `quote refused: ${errorText(error)}` };
      }
      // raw builds the map before its other checks, so it is there even when
      // the quote fails; the install then reports raw's own reason.
      const materialMap = quote && quote.quote && quote.quote.materialMap;
      if (!materialMap) return { success: false, errorMsg: "raw gave no quote for the invention" };
      request.materials = { ...materialMap, [decryptor]: request.runs };
    }
    return { success: true, data: request };
  }

  // The job raw installed for this claim, if any: raw keeps the jobID on the
  // blueprint's state while the job runs.
  function findInstalledJob(reservation) {
    const state = industry().getBlueprintState(toPositiveInt(reservation.blueprintItemID, 0));
    const jobID = toPositiveInt(state && state.jobID, 0);
    if (!jobID) return null;
    const job = industry().getJobByID(jobID);
    if (!job || toPositiveInt(job.installerID, 0) !== toPositiveInt(reservation.memberID, 0)) return null;
    if (Number(job.status) >= STATUS_COMPLETED) return null;
    return job;
  }

  // A claim of the sale pipeline (V-9): a sale build, or a batch of a sale goal.
  const forSale = (reservation) => reservation.kind === "sale" || String(reservation.goalID || "").startsWith("sale:");

  function recordCost(corporationID, entry) {
    if (!costLedger) return;
    try {
      costLedger.record(corporationID, entry);
    } catch (error) {
      warn(`corp=${corporationID} cost ${entry.key} not recorded: ${error.message}`);
    }
  }

  // Step 11a: the job's materials, under its station (once per job). V-9: and
  // its install fee, eve.js's totalCost, paid by the corp wallet (the ledger
  // records a job's fee once).
  function recordUse(corporationID, reservation) {
    if (costLedger && reservation.jobID) {
      let fee = 0;
      try {
        const job = industry().getJobByID(toPositiveInt(reservation.jobID, 0));
        fee = Number(job && job.totalCost) || 0;
      } catch (_) {
        fee = 0;
      }
      if (fee > 0) recordCost(corporationID, { key: `job:${reservation.jobID}:fee`, kind: "fee", isk: fee, sale: forSale(reservation) });
    }
    if (!industryUse || !reservation.stationID || !reservation.jobID) return;
    try {
      industryUse.record(corporationID, { key: `job:${reservation.jobID}`, stationID: reservation.stationID, items: reservation.items });
    } catch (error) {
      warn(`corp=${corporationID} use of ${reservation.key} not recorded: ${error.message}`);
    }
  }

  function drop(corporationID, reservation) {
    const released = reservations.release(corporationID, reservation.key);
    if (!released.success) warn(`corp=${corporationID} batch ${reservation.key} not released: ${released.errorMsg}`);
    return released.success;
  }

  // Moves one claim as far as it can go now. Resolves its stage afterwards
  // ("installed", "released", "waiting") or "retry".
  async function advance(corporationID, reservationArg) {
    let reservation = reservationArg;
    if (reservation.stage === "claimed" || reservation.stage === "installing") {
      const existing = findInstalledJob(reservation);
      if (existing) {
        const saved = reservations.update(corporationID, reservation.key, { stage: "installed", jobID: existing.jobID });
        if (!saved.success) return "retry";
        reservation = saved.data;
        // The settlement completed on its own: the queued-save wait is over.
        clearPending(corporationID, reservation.key);
        recordUse(corporationID, reservation);
      }
    }
    const science = toPositiveInt(reservation.activityID, ACTIVITY_MANUFACTURING) !== ACTIVITY_MANUFACTURING;
    if (reservation.stage === "claimed" || reservation.stage === "installing") {
      const standing = sessionForWork(corporationID, reservation.memberID, reservation.stationID, science, reservation.standAt);
      if (!standing.success) {
        noteFailure(corporationID, reservation, `no stand-in session (${standing.errorMsg})`);
        drop(corporationID, reservation);
        return "released";
      }
      let request = reservation.request;
      // A copy job for bulk builds (industry blueprints plan) or a goal copy
      // (owner 2 Dec): its runs are cut so the job takes at most 24 hours for
      // the member installing it.
      const goalCopy = Boolean(reservation.copyGoal);
      if (!request && reservation.copyFor && (toPositiveInt(reservation.copyFor.perRun, 1) > 1 || goalCopy)) {
        const member = memberRow(corporationID, reservation.memberID);
        const fitted = copyRunsFor({
          ...reservation.copyFor,
          // A goal copy starts at the runs the board gave it (the largest
          // waiting batch, else the blueprint's max runs): the cut may lower
          // it, down to one run.
          ...(goalCopy ? { batchRuns: 1, maxRuns: Math.max(1, toPositiveInt(reservation.licensedRuns, 1)), cut: true } : {}),
          copies: toPositiveInt(reservation.runs, 1),
          seconds: (copies, licensedRuns) => jobSeconds(corporationID, member, standing.data, { ...reservation, runs: copies, licensedRuns }, {}).seconds,
        });
        if (fitted.licensedRuns !== toPositiveInt(reservation.licensedRuns, 0) || fitted.copies !== toPositiveInt(reservation.runs, 0)) {
          const saved = reservations.update(corporationID, reservation.key, { runs: fitted.copies, licensedRuns: fitted.licensedRuns });
          if (!saved.success) return "retry";
          reservation = saved.data;
        }
      }
      if (!request) {
        const built = buildRequest(corporationID, reservation, standing.data);
        if (!built.success) {
          noteFailure(corporationID, reservation, built.errorMsg);
          drop(corporationID, reservation);
          return "released";
        }
        // Saved before raw is called, so a restart sends raw the same request.
        const saved = reservations.update(corporationID, reservation.key, { stage: "installing", request: built.data });
        if (!saved.success) return "retry";
        reservation = saved.data;
        request = built.data;
      }
      refreshRangeCache(corporationID, reservation);
      let installed;
      try {
        installed = await industry().installIndustryJob(standing.data.session, request);
      } catch (error) {
        // go1q 36 F1: the install settlement's save is queued (or the member's
        // earlier settlement is). The settlement may still complete on its own
        // and install the job; dropping the claim here left that job owned by
        // no claim, so nothing ever delivered it. Keep the claim: the pass
        // retries it (tickNow advances every claim), and once the job exists
        // findInstalledJob adopts it and the normal deliver order settles it.
        // Not a failure: no failure note, no 10-minute pause, one INFO line.
        if (settlementPendingRefusal(error)) {
          notePending(corporationID, reservation, true);
          return "retry";
        }
        // W107: the reservation write is queued and no job was installed. The
        // same claim is retried after the short pending cooldown; it is not a
        // failure, so nothing is shown on the plans page and no failure line is
        // logged.
        if (pendingRefusal(error)) {
          notePending(corporationID, reservation);
          drop(corporationID, reservation);
          return "released";
        }
        // eve.js refused (it throws the client's error): nothing was taken.
        if (isFacilityRefusal(error)) noteDenied(corporationID, reservation.stationID, toPositiveInt(reservation.activityID, ACTIVITY_MANUFACTURING));
        const distance = distanceRefusal(error);
        if (distance) noteRangeMismatch(corporationID, reservation, distance);
        noteFailure(corporationID, reservation, `install refused: ${errorText(error)}`, blockOf(error, request && request.account && request.account[1]));
        drop(corporationID, reservation);
        return "released";
      }
      const jobID = toPositiveInt(installed && installed.data && installed.data.jobID, 0);
      if (!jobID) {
        noteFailure(corporationID, reservation, "install gave no job");
        drop(corporationID, reservation);
        return "released";
      }
      stats.installed += 1;
      clearPending(corporationID, reservation.key);
      const saved = reservations.update(corporationID, reservation.key, { stage: "installed", jobID });
      if (!saved.success) return "retry";
      reservation = saved.data;
      recordUse(corporationID, reservation);
    }
    if (reservation.stage !== "installed") {
      warn(`corp=${corporationID} batch ${reservation.key} in unknown stage ${reservation.stage}; dropped`);
      drop(corporationID, reservation);
      return "released";
    }
    const job = industry().getJobByID(toPositiveInt(reservation.jobID, 0));
    if (!job || Number(job.status) >= STATUS_COMPLETED) {
      // Delivered (by the member last time, or by someone in the client) or
      // gone. A delivered one is settled (both steps are keyed, so a restart
      // between delivery and settling is caught up here).
      if (job && Number(job.status) === STATUS_DELIVERED && !await settle(corporationID, reservation, job, science)) return "retry";
      drop(corporationID, reservation);
      return "released";
    }
    // READY: a "deliver" order on the queue takes it from here (deliverWith).
    return Number(job.status) === STATUS_READY ? "ready" : "waiting";
  }

  const deliverRef = (key) => `deliver:${key}`;
  // "<corpID>:<claim key>" of the deliveries whose call is under way (this process).
  const delivering = new Set();

  // Delivers a READY job with the member the queue gave it. The dispatcher
  // held that member in the ledger ("deliver:<key>") before; the hold is let go
  // after the call (instant work). The wage and the project credit still go to
  // the installer. Resolves "released" (delivered and settled, or gone),
  // "nosession" (this member has no stand-in session) or "retry".
  // stopAt: the station a work trip stopped at (P2-1b).
  async function deliverWith(corporationID, reservation, member, stopAt = 0) {
    const memberID = toPositiveInt(member && typeof member === "object" ? member.memberID : member, 0);
    const science = toPositiveInt(reservation.activityID, ACTIVITY_MANUFACTURING) !== ACTIVITY_MANUFACTURING;
    try {
      const job = industry().getJobByID(toPositiveInt(reservation.jobID, 0));
      if (!job || Number(job.status) >= STATUS_COMPLETED) {
        if (job && Number(job.status) === STATUS_DELIVERED && !await settle(corporationID, reservation, job, science)) return "retry";
        drop(corporationID, reservation);
        return "released";
      }
      if (Number(job.status) !== STATUS_READY) return "retry";
      const standing = sessionForWork(corporationID, member, reservation.stationID, science, stopAt);
      if (!standing.success) {
        warn(`corp=${corporationID} job ${job.jobID} not delivered by ${memberID}: no stand-in session (${standing.errorMsg})`);
        return "nosession";
      }
      try {
        await industry().deliverIndustryJob(standing.data.session, job.jobID);
      } catch (error) {
        // Delivered meanwhile is fine; anything else is tried again later.
        const after = industry().getJobByID(job.jobID);
        if (!(after && Number(after.status) >= STATUS_COMPLETED)) {
          // go1q 36 F4: the output grant's save is queued. It is retried on the
          // next pass like any failure, but it is not a delivery failure, so no
          // "not delivered" warning is logged.
          if (pendingRefusal(error)) return "retry";
          warn(`corp=${corporationID} job ${job.jobID} not delivered: ${errorText(error)}`);
          return "retry";
        }
      }
      stats.delivered += 1;
      // The wage and the project credit go to the installer (reservation.memberID).
      if (!await settle(corporationID, reservation, job, science)) return "retry";
      drop(corporationID, reservation);
      return "released";
    } finally {
      const released = ledger.release(corporationID, memberID, deliverRef(reservation.key));
      if (!released.success) warn(`corp=${corporationID} member=${memberID} delivery hold not released: ${released.errorMsg}`);
    }
  }

  // Release a delivered project's claim only once planning owns a durable
  // immutable retry intent (or the job is explicitly irrelevant to projects).
  // Wages retain their existing keyed settlement and wallet blocker behavior.
  async function settle(corporationID, reservation, job, science) {
    const units = unitsOf(reservation);
    if (projectProgress && !science) {
      try {
        const handoff = typeof projectProgress.handoffManufactured === "function" && projectProgress.handoffManufactured({
          corporationID,
          characterID: reservation.memberID,
          // Native delivery evidence supplies the quantity and receipt identity.
          // The pre-delivery job clone and today's recipe are not source proof.
          job: { key: reservation.key, goalID: reservation.goalID, nodeKey: reservation.nodeKey,
            typeID: reservation.typeID, jobID: job.jobID },
        });
        if (handoff && handoff.status === "irrelevant" && handoff.errorMsg) {
          warn(`corp=${corporationID} no project credit for ${reservation.key}: ${handoff.errorMsg}`);
        }
        if (!handoff || handoff.status !== "irrelevant" && handoff.retryOwned !== true) {
          warn(`corp=${corporationID} project retry for ${reservation.key} not handed over: ${handoff && handoff.errorMsg || "no owner ACK"}`);
          return false;
        }
      } catch (error) {
        warn(`corp=${corporationID} project progress for ${reservation.key} failed: ${error.message}`);
        return false;
      }
    }
    if (saleJobs && reservation.kind === "sale" && !science) {
      try {
        await saleJobs.sellProducts({
          corporationID,
          key: `job:${job.jobID}`,
          typeID: toPositiveInt(reservation.typeID, 0),
          quantity: units,
          stacks: saleJobs.stacksFor(corporationID, outputRole(reservation.typeID, reservation.kind, corporationID)) || [],
          // Where it was built (0: the HQ): away from a trade hub the products wait for a Hauler (step 11b).
          stationID: toPositiveInt(reservation.stationID, 0),
          // V-6, V-8: the units' cost (inputs, install fee, wage), their stop price when sold.
          ...(Number(reservation.unitCost) > 0 ? { unitCost: Number(reservation.unitCost) } : {}),
        });
      } catch (error) {
        warn(`corp=${corporationID} sale of ${reservation.key} failed: ${error.message}`);
      }
    }
    let wage = 0;
    try {
      wage = await payWage(corporationID, reservation, job, science);
    } finally {
      // Member history (lib/stats/statsHooks): never throws.
      statsHooks.recordJob(corporationID, reservation.memberID, {
        science, kind: reservation.kind, typeID: toPositiveInt(reservation.typeID, 0), units, wage,
      });
    }
    return true;
  }

  function unitsOf(reservation) {
    let perRun = 1;
    try {
      if (typeof staticData.manufacturingOutputPerRun === "function") {
        perRun = staticData.manufacturingOutputPerRun(toPositiveInt(reservation.blueprintTypeID, 0), toPositiveInt(reservation.typeID, 0)) || 1;
      }
    } catch (_) {
      perRun = 1;
    }
    return toPositiveInt(reservation.runs, 0) * perRun;
  }

  // W1: one INFO line a minute per corp while wages are owed (never the 'job wage not paid' WARN: nothing is lost).
  const owedWageNoted = new Map();
  function owedWageNote(corporationID, key) {
    const nowMs = now();
    if (nowMs - (owedWageNoted.get(corporationID) || -Infinity) < 60000) return;
    owedWageNoted.set(corporationID, nowMs);
    if (log) log.info(`[jobs] corp=${corporationID} wage ${key} is owed (the wallet answer was ambiguous); retried with the same ids each pass until it is known paid`);
  }

  // W1: finish a corp's owed wages (oldest 4 per pass) and book them like a wage paid on delivery.
  async function retryWages(corporationID) {
    if (!wages || typeof wages.retryOwed !== "function") return 0;
    let done = [];
    try {
      done = await wages.retryOwed(corporationID, 4);
    } catch (error) {
      warn(`corp=${corporationID} owed wages not retried: ${error.message}`);
      return 0;
    }
    for (const wage of done) {
      stats.wages += wage.net;
      recordCost(corporationID, { key: `${wage.key}:wage`, kind: "wage", isk: wage.net, sale: wage.sale });
    }
    return done.length;
  }

  // The job's wage; returns what the member was paid (0 without wages or on a failure).
  async function payWage(corporationID, reservation, job, science) {
    if (!wages) return 0;
    const label = ACTIVITY_WORDS[toPositiveInt(reservation.activityID, ACTIVITY_MANUFACTURING)] || "building";
    // Science claims carry the blueprint's product as their type.
    const what = `${label} ${typeName(reservation.typeID)}${science ? " blueprint" : ""}`;
    try {
      const paid = await wages.pay({
        corporationID,
        characterID: reservation.memberID,
        key: `job:${job.jobID}`,
        what,
        ...(forSale(reservation) ? { sale: true } : {}),
      });
      if (paid.retry === true) {
        // W1: the wage is OWED, not lost: the corp debit or the member credit came back ambiguous; tickNow's retryWages finishes it under the same ids.
        owedWageNote(corporationID, `job:${job.jobID}`);
        return 0;
      }
      if (paid.success) {
        if (paid.data.net > 0) {
          stats.wages += paid.data.net;
          recordCost(corporationID, { key: `job:${job.jobID}:wage`, kind: "wage", isk: paid.data.net, sale: forSale(reservation) });
        }
        // A wage held at the member's wallet cap is no wage per unit built (kit prices read only paid ones).
        if (buildWages && !science && !paid.data.held) recordBuildWage(corporationID, reservation, job, Number(paid.data.net) || 0);
        return Number(paid.data.net) || 0;
      }
      noteBlocked(corporationID, "wage", "Job wages",
        paid.errorMsg === "INSUFFICIENT_FUNDS" ? "corp wallet cannot pay the job wage" : `job wage not paid (${paid.errorMsg})`);
    } catch (error) {
      warn(`corp=${corporationID} wage for ${reservation.key} failed: ${error.message}`);
    }
    return 0;
  }

  function recordBuildWage(corporationID, reservation, job, net) {
    try {
      buildWages.recordBuildWage(corporationID, { key: `job:${job.jobID}`, typeID: toPositiveInt(reservation.typeID, 0), units: unitsOf(reservation), isk: net });
    } catch (error) {
      warn(`corp=${corporationID} build wage of ${reservation.key} not recorded: ${error.message}`);
    }
  }

  function hasSkills(member, skills) {
    return (skills || []).every((skill) => (Number(member.skills && member.skills[skill.typeID]) || 0) >= (Number(skill.level) || 0));
  }

  // The standing's facility offers the activity (eve.js's facility payload lists activities by ID).
  function facilityOffers(standing, activityID) {
    const { session } = standing;
    const facilityID = facilityIDOf(standing);
    const facility = typeof deps.facility === "function" ? deps.facility(facilityID, session) : null;
    const activities = facility && facility.activities;
    return Boolean(activities && (activities[activityID] || activities[String(activityID)]));
  }

  // How long a research or copy job (a reservation entry) would take for the
  // member on this server: eve.js's own quote from the member's session (its
  // skills, the facility's modifiers, the job speed setting), else the
  // blueprint's base time (lib/jobs/blueprintCopies baseJobSeconds; no skills,
  // no facility). blueprint: the blueprint's ME/TE for the fallback.
  // Quotes are kept for a cooldown per member, blueprint, activity and level.
  // -> { seconds (null: unknown), estimate (true: the base time, not a quote) }.
  const secondsCache = new Map();
  function jobSeconds(corporationID, member, standing, entry, blueprint = {}) {
    const memberID = toPositiveInt(member && member.memberID, 0);
    const cacheKey = [corporationID, memberID, toPositiveInt(entry.blueprintItemID, 0), entry.activityID,
      Number(blueprint.materialEfficiency) || 0, Number(blueprint.timeEfficiency) || 0, toPositiveInt(entry.runs, 1), toPositiveInt(entry.licensedRuns, 1)].join(":");
    const known = secondsCache.get(cacheKey);
    if (known && now() - known.atMs < FAILURE_COOLDOWN_MS) return known.timed;
    let seconds = null;
    let estimate = false;
    if (standing && toPositiveInt(entry.blueprintItemID, 0)) {
      try {
        const built = buildRequest(corporationID, { ...entry, memberID }, standing);
        if (built.success && typeof industry().quoteIndustryJob === "function") {
          const quoted = industry().quoteIndustryJob(standing.session, built.data);
          const value = Number(quoted && quoted.quote && quoted.quote.timeInSeconds);
          if (Number.isFinite(value) && value > 0) seconds = value;
        }
      } catch (_) {
        seconds = null;
      }
    }
    if (seconds === null) {
      const definition = typeof deps.blueprintDefinition === "function" ? deps.blueprintDefinition(toPositiveInt(entry.blueprintTypeID, 0)) : null;
      seconds = baseJobSeconds(definition, toPositiveInt(entry.activityID, 0), {
        materialEfficiency: blueprint.materialEfficiency, timeEfficiency: blueprint.timeEfficiency, runs: entry.runs, licensedRuns: entry.licensedRuns,
      });
      estimate = true;
    }
    const timed = { seconds, estimate };
    secondsCache.set(cacheKey, { timed, atMs: now() });
    if (secondsCache.size > 2000) secondsCache.delete(secondsCache.keys().next().value);
    return timed;
  }

  // Research or copying for a member with nothing to build: the first that
  // fits, as a reservation entry, or null. standingOf() -> the member's
  // stand-in session at its base, or null (asked only when a blueprint could
  // be worked); planned: the entries already given to other members this pass.
  //
  // Copies before research (industry blueprints plan, decision 1), for a
  // blueprint type the board builds from copies (board.copyable): its free
  // original is copied first while the copies with runs left (less what
  // ready batches and claims not yet installed take) do not cover every
  // waiting batch of the type plus one spare (lib/jobs/blueprintCopies
  // copiesToMake; the runs per copy by copyRunsFor, fitted to 24 hours for
  // this member). Only an original with enough copies is researched: ME to
  // 10, then TE to 20, one level a job, and not a level whose job would take
  // this member more than 24 hours (eve.js's quote): that blueprint's
  // research stops, and the Plans page says so. A type nobody can copy keeps
  // the rules from before: research while the original is free, copies once
  // two batches wait. The owner's cap is a ceiling (blueprintCopies
  // copiesRoomAt): a new copy job makes at most the room left under ten copies
  // in the corp (BPCs plus the copies queued/running or incoming anywhere;
  // owner rule 7 Dec); the owner's exception adds one copy sized for a waiting
  // batch no copy the build can use covers, at a build hub that researches
  // (owner rule 8 Dec); otherwise the research below takes the original
  // instead.
  function scienceFor(corporationID, member, board, standingOf, base = 0, planned = []) {
    const blueprintTypeOf = (typeID) => {
      const definition = staticData.getBlueprintForProduct ? staticData.getBlueprintForProduct(typeID) : null;
      return toPositiveInt(definition && definition.blueprintTypeID, 0);
    };
    const copyable = new Set((board.copyable || []).map((id) => toPositiveInt(id, 0)));
    // Blueprint types the board builds with, and how many batches of each wait.
    const waitingByType = new Map();
    const used = new Set();
    // Builds from copies: per type the runs of each waiting manufacturing
    // batch and its largest batch; per copy the runs ready batches take.
    const waitingRuns = new Map();
    const largest = new Map();
    const readyOnCopy = new Map();
    for (const job of board.jobs || []) {
      const blueprintTypeID = toPositiveInt(job.blueprint && job.blueprint.typeID, 0) || blueprintTypeOf(job.typeID);
      if (!blueprintTypeID) continue;
      used.add(blueprintTypeID);
      if (job.status === "waiting") waitingByType.set(blueprintTypeID, (waitingByType.get(blueprintTypeID) || 0) + 1);
      const runs = toPositiveInt(job.runs, 1);
      // A ready batch on a copy takes its runs, a build's or an invention's.
      if (job.status === "ready" && job.blueprint && job.blueprint.isCopy) {
        const itemID = toPositiveInt(job.blueprint.itemID, 0);
        readyOnCopy.set(itemID, (readyOnCopy.get(itemID) || 0) + runs);
      }
      if (job.kind && job.kind !== "manufacture") continue;
      largest.set(blueprintTypeID, Math.max(largest.get(blueprintTypeID) || 0, runs));
      if (job.status === "waiting") waitingRuns.set(blueprintTypeID, [...(waitingRuns.get(blueprintTypeID) || []), runs]);
    }
    const held = new Set([...reservations.list(corporationID), ...planned].map((entry) => toPositiveInt(entry.blueprintItemID, 0)));
    const readyBlueprints = new Set((board.jobs || []).filter((job) => job.status === "ready" && job.blueprint)
      .map((job) => job.blueprint.itemID));
    const free = (board.blueprints || []).filter((entry) => !entry.isCopy && !entry.inJob && used.has(entry.typeID) &&
      !held.has(entry.itemID) && !readyBlueprints.has(entry.itemID) && (!base || !entry.stationID || entry.stationID === base));
    const definitionOf = (blueprintTypeID) => (typeof deps.blueprintDefinition === "function" ? deps.blueprintDefinition(blueprintTypeID) : null);
    let noFacility = false;
    const fits = (blueprintTypeID, activityID) => {
      const definition = definitionOf(blueprintTypeID);
      const activity = definition && definition.activities && definition.activities[ACTIVITY_KEYS[activityID]];
      if (!activity || !hasSkills(member, activity.skills)) return false;
      if (facilityDenied(corporationID, base, activityID)) return false;
      const standing = standingOf();
      if (!standing) return false;
      if (facilityOffers(standing, activityID)) return true;
      noFacility = true;
      return false;
    };
    const productOf = (blueprintTypeID) => {
      const definition = definitionOf(blueprintTypeID);
      return toPositiveInt(definition && definition.productTypeID, 0);
    };
    const entry = (blueprint, activityID, runs, licensedRuns, kind, extra = {}) => ({
      key: `${kind}/${blueprint.itemID}`,
      nodeKey: `${kind}/${blueprint.itemID}`,
      kind,
      activityID,
      typeID: productOf(blueprint.typeID) || blueprint.typeID,
      runs,
      licensedRuns,
      blueprintItemID: blueprint.itemID,
      blueprintTypeID: blueprint.typeID,
      ...(blueprint.stationID ? { stationID: blueprint.stationID } : {}),
      ...extra,
    });
    // Runs a claim not installed yet is about to take off a copy (a sale
    // build's, V-8, a board batch's or an invention's): an installed job's runs
    // are already off the copy the board lists. A copy they use up is no copy
    // for the plans.
    const pendingRuns = new Map();
    const saleRuns = new Map();
    for (const claim of [...reservations.list(corporationID), ...planned]) {
      if (claim.stage === "installed") continue;
      const activityID = toPositiveInt(claim.activityID, ACTIVITY_MANUFACTURING);
      if (activityID !== ACTIVITY_MANUFACTURING && activityID !== ACTIVITY_INVENTION) continue;
      const itemID = toPositiveInt(claim.blueprintItemID, 0);
      pendingRuns.set(itemID, (pendingRuns.get(itemID) || 0) + toPositiveInt(claim.runs, 1));
      if (claim.kind === "sale") saleRuns.set(itemID, (saleRuns.get(itemID) || 0) + toPositiveInt(claim.runs, 1));
    }
    // A copy whose runs are not listed counts as one run, as the planner plans it.
    const runsOf = (copy) => (copy.runs === undefined || copy.runs === null ? 1 : Math.trunc(Number(copy.runs) || 0));
    // A type nobody can copy: a copy a sale build is about to use up is no copy for the plans.
    const runsLeft = (copy) => runsOf(copy) - (toPositiveInt(copy.itemID, 0) ? saleRuns.get(toPositiveInt(copy.itemID, 0)) || 0 : 0);

    // Decision 1: the copies a type built from copies still needs, or null
    // when it has enough. { copies, batchRuns, facts }
    // The board's copy rules: only copies at a station the builds use
    // (buildStations, with hubs) and none with runs held for invention
    // (inventionHeld) cover the builds; copies are made from an original at a
    // research hub that builds too (copyStations).
    const heldForInvention = board.inventionHeld || {};
    const atStation = (list, entry) => !Array.isArray(list) || !toPositiveInt(entry.stationID, 0) || list.includes(toPositiveInt(entry.stationID, 0));
    // The claims this pass works with: copy jobs queued (claimed) or planned.
    const claims = [...reservations.list(corporationID), ...planned];
    // The owner's cap (blueprintCopies MAX_COPIES_PER_BLUEPRINT), counted
    // once for the whole corp (owner rule 7 Dec): a copy job installed and
    // running is the incoming copies the board lists (its claim is not counted
    // again), and the copy jobs the board lists but nobody claimed yet count
    // as queued (the filler must not add a second one in the same pass).
    const claimedKeys = new Set(claims.map((claim) => String(claim.key)));
    const capJobs = [
      ...claims.filter((claim) => claim.stage !== "installed"),
      ...(board.jobs || []).filter((job) => toPositiveInt(job.activityID, 0) === ACTIVITY_COPYING &&
        job.status === "ready" && !claimedKeys.has(String(job.key))),
    ];
    // The cap is 10, or the CEO's highest goal for the type (P3, 17 Dec).
    const goalRows = ((board.copyGoals && board.copyGoals.centers) || []).flatMap((center) => center.rows || []);
    const capPile = (blueprint) => ({
      blueprints: board.blueprints, jobs: capJobs, blueprintTypeID: blueprint.typeID, cap: copyCapFor(blueprint.typeID, goalRows),
    });
    // A type whose corp pile is full gets no new copy job; the owner's
    // exception may still add one copy for a waiting batch, else research
    // takes the turn. Otherwise the copies a job makes are clamped to the room
    // left (the ceiling, copiesRoomAt).
    const capped = (blueprint) => copyCapReached(capPile(blueprint));
    const roomAt = (blueprint) => copiesRoomAt(capPile(blueprint));
    const largestWaiting = (blueprintTypeID) => Math.max(1, ...(board.jobs || []).filter((job) => job.status === "waiting" &&
      blueprintTypeOf(job.typeID) === blueprintTypeID).map((job) => toPositiveInt(job.runs, 1)));
    // The runs of the type's copies the builds can USE: the manufacturing-hub
    // copies (less what ready batches and pending sales took) and the copy
    // jobs queued for a build hub. A copy at a center the builds cannot reach
    // is no coverage (owner rule 8 Dec), so the shortfall copy can still be
    // made where the builds are.
    const buildCopies = (blueprintTypeID) => {
      const runs = [];
      for (const other of board.blueprints || []) {
        if (!other.isCopy || other.typeID !== blueprintTypeID || !atStation(board.buildStations, other)) continue;
        if (Number(heldForInvention[toPositiveInt(other.itemID, 0)]) > 0) continue;
        const itemID = toPositiveInt(other.itemID, 0);
        const left = runsOf(other) - (itemID ? (readyOnCopy.get(itemID) || 0) + (pendingRuns.get(itemID) || 0) : 0);
        if (left > 0) runs.push(left);
      }
      for (const claim of claims) {
        if (claim.stage === "installed" || toPositiveInt(claim.activityID, 0) !== ACTIVITY_COPYING) continue;
        if (toPositiveInt(claim.blueprintTypeID, 0) !== blueprintTypeID || !atStation(board.buildStations, claim)) continue;
        for (let index = 0; index < toPositiveInt(claim.runs, 1); index += 1) runs.push(toPositiveInt(claim.licensedRuns, 1));
      }
      // The board's ready copy jobs of the type nobody claimed yet are coming
      // too (the same filter as capJobs): the filler must not start a second
      // shortfall copy in the same pass while one waits on the board (final
      // review 91 F1: two free originals used to install two copies).
      for (const job of board.jobs || []) {
        if (toPositiveInt(job.activityID, 0) !== ACTIVITY_COPYING || job.status !== "ready" || claimedKeys.has(String(job.key))) continue;
        const jobType = toPositiveInt(job.blueprintTypeID, 0) || toPositiveInt(job.blueprint && job.blueprint.typeID, 0);
        if (jobType !== blueprintTypeID || !atStation(board.buildStations, job)) continue;
        for (let index = 0; index < toPositiveInt(job.runs, 1); index += 1) runs.push(toPositiveInt(job.licensedRuns, 1));
      }
      return runs;
    };
    const copyNeed = (blueprint) => {
      if (!largest.has(blueprint.typeID)) return null; // no build uses it (invention only): nothing to cover
      const existing = buildCopies(blueprint.typeID);
      const batches = waitingRuns.get(blueprint.typeID) || [];
      const facts = copyFactsOf(definitionOf(blueprint.typeID), productOf(blueprint.typeID));
      // Each copy can take the largest batch, so the spare it leaves is a whole one.
      const batchRuns = Math.max(largest.get(blueprint.typeID), ...batches);
      const { licensedRuns } = copyRunsFor({ batchRuns, perRun: facts.perRun, maxRuns: facts.maxRuns });
      const made = copiesToMake({ existing, batches, licensedRuns, spareRuns: largest.get(blueprint.typeID) });
      return made.copies > 0 ? { copies: made.copies, batchRuns, facts, usable: existing } : null;
    };
    const eligible = [];
    // The best ME (then TE, then lowest itemID) original of a type is the one
    // copied, as the board copies it and the planner bills it.
    const byBest = free.slice().sort(bestOriginalFirst);
    const copyTried = new Set();
    for (const blueprint of byBest) {
      if (!copyable.has(blueprint.typeID)) {
        eligible.push(blueprint);
        continue;
      }
      const need = copyNeed(blueprint);
      if (!need) {
        eligible.push(blueprint);
        continue;
      }
      // Only an original where copies for the builds are made is copied.
      if (copyTried.has(blueprint.typeID) || !atStation(board.copyStations, blueprint)) continue;
      copyTried.add(blueprint.typeID);
      // The corp's pile is full (owner rule): the owner's exception may still
      // add one copy sized for a waiting batch no copy the build can USE
      // covers (owner rule 8 Dec); otherwise no more copies, and research may
      // take the original instead. The copy must land where the builds are: the
      // build hub when it researches (the original there), else another both
      // center the loop tries; a research-only original makes no usable copy.
      if (capped(blueprint)) {
        const exception = copyExceptionAt({ runs: need.usable, batchRuns: need.batchRuns, maxRuns: need.facts.maxRuns });
        if (exception && atStation(board.buildStations, blueprint) && fits(blueprint.typeID, ACTIVITY_COPYING)) {
          return entry(blueprint, ACTIVITY_COPYING, exception.copies, exception.licensedRuns, "copy", { exception: true });
        }
        eligible.push(blueprint);
        continue;
      }
      // Copies first; a member who cannot copy leaves the original alone.
      if (!fits(blueprint.typeID, ACTIVITY_COPYING)) continue;
      const standing = standingOf();
      const fitted = copyRunsFor({
        batchRuns: need.batchRuns, perRun: need.facts.perRun, maxRuns: need.facts.maxRuns, copies: Math.min(MAX_COPIES, need.copies),
        seconds: (copies, licensedRuns) => jobSeconds(corporationID, member, standing, entry(blueprint, ACTIVITY_COPYING, copies, licensedRuns, "copy"), blueprint).seconds,
      });
      // The ceiling: never more copies than the room left under the cap.
      const room = roomAt(blueprint);
      if (room <= 0) {
        eligible.push(blueprint);
        continue;
      }
      fitted.copies = Math.min(fitted.copies, room);
      return entry(blueprint, ACTIVITY_COPYING, fitted.copies, fitted.licensedRuns, "copy");
    }
    // One level of research, unless its job would take this member over 24 hours.
    const research = (blueprint, activityID, kind, word, level) => {
      if (!fits(blueprint.typeID, activityID)) return null;
      const task = entry(blueprint, activityID, 1, 1, kind);
      const { seconds, estimate } = jobSeconds(corporationID, member, standingOf(), task, blueprint);
      if (Number.isFinite(seconds) && seconds > MAX_JOB_SECONDS) {
        // Each activity is capped on its own: TE research goes on after ME stops.
        noteBlocked(corporationID, `research:${blueprint.itemID}:${activityID}`, `${typeName(task.typeID)} blueprint`,
          `${word} ${level}, next level ${estimate ? "about " : ""}${hoursText(seconds)}${estimate ? " (an estimate)" : ""}: research stopped`);
        return null;
      }
      return task;
    };
    for (const blueprint of eligible) {
      const me = Number(blueprint.materialEfficiency) || 0;
      if (me >= MAX_ME) continue;
      const task = research(blueprint, ACTIVITY_RESEARCH_MATERIAL, "research-me", "ME", me);
      if (task) return task;
    }
    for (const blueprint of eligible) {
      const te = Number(blueprint.timeEfficiency) || 0;
      if (te >= MAX_TE) continue;
      const task = research(blueprint, ACTIVITY_RESEARCH_TIME, "research-te", "TE", te);
      if (task) return task;
    }
    // A type nobody can copy (not built from copies): copies once two or more batches wait, as before.
    for (const blueprint of free) {
      if (copyable.has(blueprint.typeID)) continue;
      const waiting = waitingByType.get(blueprint.typeID) || 0;
      const copies = (board.blueprints || []).filter((other) => other.isCopy && other.typeID === blueprint.typeID && runsLeft(other) > 0).length;
      const wanted = Math.min(MAX_COPIES, waiting - 1 - copies);
      if (wanted <= 0) continue;
      const batchRuns = largestWaiting(blueprint.typeID);
      // The owner's cap: a full corp pile means no new copy job; the exception
      // may still add one copy sized for the waiting batch runs no copy the
      // build can USE covers (owner rule 8 Dec), and only where the original
      // sits at a build hub (the copies land where the builds are).
      if (capped(blueprint)) {
        const facts = copyFactsOf(definitionOf(blueprint.typeID), productOf(blueprint.typeID));
        const exception = copyExceptionAt({ runs: buildCopies(blueprint.typeID), batchRuns, maxRuns: facts.maxRuns });
        if (exception && atStation(board.buildStations, blueprint) && fits(blueprint.typeID, ACTIVITY_COPYING)) {
          return entry(blueprint, ACTIVITY_COPYING, exception.copies, exception.licensedRuns, "copy", { exception: true });
        }
        continue;
      }
      if (fits(blueprint.typeID, ACTIVITY_COPYING)) {
        // The ceiling: never more copies than the room left under the cap.
        const runs = Math.min(wanted, roomAt(blueprint));
        if (runs > 0) return entry(blueprint, ACTIVITY_COPYING, runs, batchRuns, "copy");
      }
    }
    // Work there was, but the HQ station cannot do it: the CEO should know.
    if (noFacility) {
      noteBlocked(corporationID, "science", "Blueprint research and copying",
        `${isHq(corporationID, base) ? "the HQ station" : "the research station"} has no research or copying facility`);
    }
    else clearBlocked(corporationID, "science");
    return null;
  }

  // The board's sale candidates, as [{ blueprint, productTypeID }]: corp BPOs
  // and BPCs at the HQ that no board batch uses, making a product the board
  // does not need. A copy needs runs left; one in a job or on a board batch is
  // left out (claims are left out by saleFor). saleFor builds from these;
  // learnSaleBids reads their products' bids. busySale (V-9): the item IDs of
  // BPOs a sale build has in a job, listed all the same (a sale goal is worked
  // out for the build after it).
  function saleCandidates(corporationID, board, busySale = null) {
    const boardTypes = new Set();
    const usedBlueprints = new Set();
    const usedItems = new Set();
    for (const job of board.jobs || []) {
      boardTypes.add(toPositiveInt(job.typeID, 0));
      if (job.blueprint) {
        usedBlueprints.add(toPositiveInt(job.blueprint.typeID, 0));
        usedItems.add(toPositiveInt(job.blueprint.itemID, 0));
      }
    }
    const candidates = [];
    for (const blueprint of board.blueprints || []) {
      if (!toPositiveInt(blueprint.itemID, 0) || blueprint.incoming) continue;
      if (blueprint.inJob && !(busySale && !blueprint.isCopy && busySale.has(toPositiveInt(blueprint.itemID, 0)))) continue;
      if (usedBlueprints.has(blueprint.typeID) || usedItems.has(toPositiveInt(blueprint.itemID, 0))) continue;
      if (blueprint.isCopy && !(toPositiveInt(blueprint.runs, 0) > 0)) continue;
      if (blueprint.stationID && !isHq(corporationID, blueprint.stationID)) continue;
      const definition = typeof deps.blueprintDefinition === "function" ? deps.blueprintDefinition(blueprint.typeID) : null;
      const productTypeID = toPositiveInt(definition && definition.productTypeID, 0);
      if (!productTypeID || boardTypes.has(productTypeID)) continue;
      candidates.push({ blueprint, productTypeID });
    }
    return candidates;
  }

  // Where a product sells, for saleFor: { tax, holdBelow, markets }
  // (lib/market/saleDemand markets), or null when it cannot be built for sale
  // (no bid seen, no trader to sell it). holdBelow: the 30-day hold line, null
  // when not known; it counts only for goods of unknown cost (saleStop).
  //   saleJobs.markets(corpID, typeID) -> { holdBelow, markets: [{ anchor,
  //     pressure, haulCost, quantity, carried }] } | null: the corp's sale
  //     stations and every seen region with a bid, on the pressure curve
  //     (V-8); carried: the haul is the carrying from the HQ to a trade hub,
  //     which joins the units' cost;
  //   else saleJobs.bidBook(corpID, typeID) -> { holdBelow, bids: [{ price,
  //     quantity, minVolume }] }: the bids where the corp sells, as read; a bid
  //     with a minimum volume over 1 is left out (a unit at a time cannot meet it);
  //   else one bid at saleJobs.price(typeID) that takes any quantity, no tax.
  function demandFor(corporationID, productTypeID) {
    const hasMarkets = typeof saleJobs.markets === "function";
    if (!hasMarkets && typeof saleJobs.bidBook !== "function") {
      return { tax: 0, holdBelow: 0, markets: [flatMarket({ price: saleJobs.price(productTypeID) })] };
    }
    const book = hasMarkets ? saleJobs.markets(corporationID, productTypeID) : saleJobs.bidBook(corporationID, productTypeID);
    const listed = book && (hasMarkets ? book.markets : book.bids);
    if (!Array.isArray(listed) || !listed.length) return null;
    const tax = typeof saleJobs.taxRate === "function" ? saleJobs.taxRate(corporationID) : 0;
    if (tax === null || tax === undefined) return null;
    const markets = hasMarkets
      ? listed.filter((market) => Number(market && market.anchor) > 0).map((market) => curveMarket({
        anchor: market.anchor, pressure: market.pressure, haul: market.haulCost, cap: toPositiveInt(market.quantity, 0) || Infinity,
        carried: Boolean(market.carried),
      }))
      : listed.filter((bid) => Number(bid && bid.price) > 0 && toPositiveInt(bid.quantity, 0) > 0 && (Number(bid.minVolume) || 1) <= 1)
        .map((bid) => flatMarket({ price: bid.price, cap: toPositiveInt(bid.quantity, 0) }));
    return markets.length ? { tax: Number(tax) || 0, holdBelow: book.holdBelow === undefined ? null : book.holdBelow, markets } : null;
  }

  // The stop the trader will hold the units to (lib/market/stance stopFor):
  // saleJobs.stop(corpID, typeID, { unitCost, units }) -> stop, for `units`
  // more of a product built at unitCost each (0 units: those on hand);
  // without it, a Steady corp's.
  const saleStop = (corporationID, typeID, unitCost, units = 0) =>
    (typeof saleJobs.stop === "function" ? saleJobs.stop(corporationID, typeID, { unitCost, units }) : stopFor({ unitCost }));

  // What a sale job costs the corp besides its inputs (corp selling v2, V-8):
  // the member's wage (paid per delivered job, sale jobs too; what the corp
  // wallet pays, net of the corp's tax) and the install fee per run
  // (saleJobs.installFee(corpID, blueprint) -> ISK a run, eve.js's own quote;
  // 0 when it cannot be had).
  function wageCost(corporationID) {
    if (!wages || typeof wages.netOf !== "function") return 0;
    try {
      return Math.max(0, Number(wages.netOf(corporationID)) || 0);
    } catch (_) {
      return 0;
    }
  }
  function feePerRun(corporationID, blueprint) {
    if (typeof saleJobs.installFee !== "function") return 0;
    try {
      return Math.max(0, Number(saleJobs.installFee(corporationID, blueprint)) || 0);
    } catch (error) {
      warn(`corp=${corporationID} install fee of blueprint ${blueprint.itemID} unknown: ${error.message}`);
      return 0;
    }
  }

  // The stock sale builds may use: the Industry division less what every
  // batch on the board, every claim (and the sale builds offered to other
  // members this pass) and the stock kept back hold. V-9: the stock a sale
  // goal brought in (board.saleHeld, up to the goals' amounts) is held by
  // neither the board's batches nor the stock kept back; claims hold it.
  // { stock, onSale, free, kept, claims }.
  function saleStock(corporationID, board, planned = []) {
    const stock = saleJobs.industryStock(corporationID) || {};
    // The trade division's units and those under way (V-3, V-8): product
    // already made for sale.
    const onSale = (typeof saleJobs.tradeStock === "function" ? saleJobs.tradeStock(corporationID) : null) || {};
    const saleHeld = (board && board.saleHeld) || {};
    const holds = {};
    const hold = (typeID, quantity) => {
      if (typeID) holds[typeID] = (holds[typeID] || 0) + (Number(quantity) || 0);
    };
    for (const job of board.jobs || []) {
      for (const line of job.inputs || []) hold(toPositiveInt(line.typeID, 0), line.quantity);
    }
    // The stock kept back (lib/jobs/surplusSales reserveByType) is not built for sale either.
    let kept = {};
    if (typeof saleJobs.reserve === "function") {
      kept = saleJobs.reserve(corporationID, stock, board) || {};
      for (const [typeID, quantity] of Object.entries(kept)) hold(toPositiveInt(typeID, 0), quantity);
    }
    const free = { ...stock };
    for (const [typeID, quantity] of Object.entries(holds)) {
      const holdable = Math.max(0, (Number(stock[typeID]) || 0) - (Number(saleHeld[typeID]) || 0));
      free[typeID] = (Number(free[typeID]) || 0) - Math.min(quantity, holdable);
    }
    const claims = [...reservations.list(corporationID), ...planned];
    for (const claim of claims) {
      for (const [typeID, quantity] of Object.entries(claim.items || {})) {
        const id = toPositiveInt(typeID, 0);
        if (id) free[id] = (Number(free[id]) || 0) - (Number(quantity) || 0);
      }
    }
    return { stock, onSale, free, kept, claims };
  }

  // A candidate's recipe (null: none, or the member given lacks its skills).
  function saleRecipe(member, productTypeID) {
    const recipe = staticData.getBlueprintForProduct ? staticData.getBlueprintForProduct(productTypeID) : null;
    const manufacturing = recipe && recipe.activities && recipe.activities.manufacturing;
    if (!manufacturing || !(manufacturing.materials || []).length || (member && !hasSkills(member, manufacturing.skills))) return null;
    return manufacturing;
  }

  // The inputs of `runs` runs of the blueprint.
  const saleInputs = (manufacturing, blueprint, runs) => manufacturing.materials.map((line) => ({
    typeID: toPositiveInt(line.typeID, 0), quantity: materialQuantity(line.quantity, runs, Number(blueprint.materialEfficiency) || 0),
  }));

  // The runs a blueprint may build at most: MAX_SALE_RUNS, a copy's runs left.
  const saleRunsCap = (blueprint) => (blueprint.isCopy ? Math.min(MAX_SALE_RUNS, toPositiveInt(blueprint.runs, 0)) : MAX_SALE_RUNS);

  // Units of a product already spoken for: unsold in Industry, in the trade
  // division or under way, sale builds claimed or planned this pass. They sell
  // first.
  function claimedUnits(productTypeID, { stock, kept, onSale, claims }) {
    const outputOf = (entry) => (typeof staticData.manufacturingOutputPerRun === "function"
      ? staticData.manufacturingOutputPerRun(entry.blueprintTypeID, productTypeID) || 1 : 1);
    let claimed = Math.max(0, (Number(stock[productTypeID]) || 0) - (Number(kept[productTypeID]) || 0)) + (Number(onSale[productTypeID]) || 0);
    for (const entry of claims) {
      if (entry.kind === "sale" && toPositiveInt(entry.typeID, 0) === productTypeID) claimed += toPositiveInt(entry.runs, 1) * outputOf(entry);
    }
    return claimed;
  }

  // How many runs of a candidate sell for more than they cost (up to
  // maxRuns), on the curve after the `claimed` units, every unit of them at
  // or above the stop the trader will hold it to (saleStop at the batch's
  // unit cost): { runs, margin, rate, cost, carried, perRun, revenue,
  // unitCost } or null (no demand, or no run pays). unitCost: the inputs,
  // install fees, wage and the haul of the units carried to a trade hub away
  // from the HQ, over the units made; what /saleCost records for them.
  function salePlan(corporationID, { blueprint, productTypeID, manufacturing, maxRuns, claimed, wage, note = false }) {
    const demand = demandFor(corporationID, productTypeID);
    if (!demand) return null;
    const perRun = typeof staticData.manufacturingOutputPerRun === "function"
      ? staticData.manufacturingOutputPerRun(blueprint.typeID, productTypeID) || 1 : 1;
    const inputValue = (count) => saleInputs(manufacturing, blueprint, count).reduce((sum, line) => sum + saleJobs.price(line.typeID) * line.quantity, 0);
    const market = createDemand(demand);
    market.take(claimed);
    const fee = feePerRun(corporationID, blueprint);
    // V-10: a product with a market that its inputs and fee still would not
    // beat is squeezed out (the pressure curve, or a bid too low): the scouts
    // look for a fresh curve for the batch the inputs would make. Only the
    // sale-job pick notes it (note), not the goal planning.
    const squeezed = () => {
      if (note && typeof saleJobs.squeezed === "function") {
        try {
          // The batch's inputs, install fees and the member's wage over its
          // units, and what a unit must net to be built and sold (its stop).
          const units = maxRuns * perRun;
          const unitCost = (inputValue(maxRuns) + fee * maxRuns + wage) / units;
          saleJobs.squeezed(corporationID, {
            typeID: productTypeID, units, unitCost, stop: stopParts(saleStop(corporationID, productTypeID, unitCost, units)).net,
          });
        } catch (error) {
          warn(`corp=${corporationID} squeezed product ${productTypeID} not noted: ${error.message}`);
        }
      }
      return null;
    };
    const grown = []; // what the first run brings, the first two, ...
    while (grown.length < maxRuns) {
      const runs = grown.length;
      const sold = market.take(perRun);
      // A run sells whole or not at all, and only for more than it costs.
      if (sold.units < perRun || !(sold.net > inputValue(runs + 1) - inputValue(runs) + fee)) break;
      const before = runs ? grown[runs - 1] : { revenue: 0, carried: 0, low: { gross: Infinity, net: Infinity } };
      grown.push({
        revenue: before.revenue + sold.net,
        carried: before.carried + sold.carried,
        low: { gross: Math.min(before.low.gross, sold.low.gross), net: Math.min(before.low.net, sold.low.net) },
      });
    }
    // The most of those runs whose every unit clears the batch's stop: the
    // last units on the curve may not, though their own run still pays.
    let best = null;
    for (let runs = grown.length; runs > 0 && !best; runs -= 1) {
      const { revenue, carried, low } = grown[runs - 1];
      const cost = inputValue(runs) + fee * runs + wage;
      const unitCost = Math.round(((cost + carried) / (runs * perRun)) * 100) / 100;
      if (!(revenue > cost) || !allClear(low, stopParts(saleStop(corporationID, productTypeID, unitCost, runs * perRun), demand.holdBelow))) continue;
      best = { runs, margin: revenue - cost, cost, carried, perRun, revenue, unitCost };
    }
    if (!best) return squeezed();
    const { runs, margin } = best;
    // Profitable now: an earlier squeezed note is withdrawn, so no scout goes
    // for a batch that is being built and sold.
    if (note && typeof saleJobs.unsqueezed === "function") {
      try {
        saleJobs.unsqueezed(corporationID, productTypeID);
      } catch (error) {
        warn(`corp=${corporationID} squeezed note of ${productTypeID} not cleared: ${error.message}`);
      }
    }
    // Build hours: the recipe's time less the blueprint's TE (skills left
    // out, as for every candidate), at least a minute.
    const seconds = Math.max(60, (Number(manufacturing.time) || 0) * runs * (1 - (Number(blueprint.timeEfficiency) || 0) / 100));
    return { ...best, rate: margin / (seconds / 3600) };
  }

  // A sale job for a free industrialist (step 2 plan, phase 5; demand-driven
  // since corp selling v2, V-8): a corp BPO or BPC at the HQ the board does
  // not use, whose inputs are free stock (saleStock). Runs are added while the
  // next run's units, each sold into the market that nets most for it after
  // tax and the haul (on the pressure curve: the corp's own sales push each
  // market's bid down), still net more than that run's inputs (valued at
  // saleJobs.price) and install fee; the job as a whole must also pay the
  // member's wage, and every unit of it must clear the stop the trader will
  // hold it to (salePlan), so nothing is built that would then be held at the
  // same market. The 30-day hold line does not count: the units' cost is
  // known. Units of the product already in Industry, in the trade
  // division, under way or claimed by other sale jobs are sold first: the
  // curve starts at their pressure. At most MAX_SALE_RUNS runs, and a copy's
  // runs left. Of the candidates, the best profit per build hour wins, so a
  // long job does not hog a slot for little. Products the board needs are
  // never built for sale; they are sold when the job is delivered
  // (lib/jobs/surplusSales sellProducts), with their unit cost (inputs, fee
  // and wage) as their stop.
  const saleSkips = new Map(); // corpID -> [{ typeID, name, why }]: the last sale pick's skipped candidates
  function saleFor(corporationID, member, board, standingOf, base = 0, planned = []) {
    if (!saleJobs || (board.jobs || []).some((job) => job.status === "ready")) return null;
    // Sale jobs build from the HQ's stock: only members based there.
    if (base && !isHq(corporationID, base)) return null;
    const standing = standingOf();
    if (!standing || !facilityOffers(standing, ACTIVITY_MANUFACTURING)) return null;
    const context = saleStock(corporationID, board, planned);
    const { free, claims } = context;
    const held = new Set(claims.map((entry) => toPositiveInt(entry.blueprintItemID, 0)));
    const wage = wageCost(corporationID);
    let best = null;
    const skipped = new Map(); // typeID -> one word: what this pick passed over (Market page)
    for (const { blueprint, productTypeID } of saleCandidates(corporationID, board)) {
      if (held.has(blueprint.itemID)) continue;
      const manufacturing = saleRecipe(member, productTypeID);
      if (!manufacturing) continue;
      let maxRuns = saleRunsCap(blueprint);
      while (maxRuns > 0 && !saleInputs(manufacturing, blueprint, maxRuns).every((line) => (Number(free[line.typeID]) || 0) >= line.quantity)) maxRuns -= 1;
      if (!maxRuns) {
        skipped.set(productTypeID, "inputs");
        continue;
      }
      const claimed = claimedUnits(productTypeID, context);
      const plan = salePlan(corporationID, { blueprint, productTypeID, manufacturing, maxRuns, claimed, wage, note: true });
      if (!plan) {
        skipped.set(productTypeID, whyNone(corporationID, productTypeID));
        continue;
      }
      const { runs, margin, rate, unitCost } = plan;
      if (best && (best.rate > rate || (best.rate === rate && best.margin >= margin))) continue;
      const inputs = saleInputs(manufacturing, blueprint, runs);
      best = {
        margin,
        rate,
        entry: {
          key: `sale/${blueprint.itemID}`,
          nodeKey: `sale/${blueprint.itemID}`,
          kind: "sale",
          activityID: ACTIVITY_MANUFACTURING,
          typeID: productTypeID,
          runs,
          blueprintItemID: blueprint.itemID,
          blueprintTypeID: blueprint.typeID,
          items: Object.fromEntries(inputs.map((line) => [line.typeID, line.quantity])),
          // Its stop when it sells from the trade division (/saleCost).
          ...(unitCost > 0 ? { unitCost } : {}),
          // The bid the units serve, before the haul that joins unitCost (the curve's revenue is net of it).
          unitNet: Math.round(((plan.revenue + plan.carried) / Math.max(1, runs * plan.perRun)) * 100) / 100,
        },
      };
    }
    if (best) skipped.delete(best.entry.typeID); // another blueprint of the winner's product was passed over
    saleSkips.set(corporationID, [...skipped].slice(0, 5).map(([typeID, why]) => ({ typeID, name: typeName(typeID), why })));
    return best ? best.entry : null;
  }

  // Why no run of a candidate pays (Market page): "no bid" (no market, or the
  // tax is not known), else "pressured" (the curve, after the units on hand,
  // pays less than the run costs, or under the stop its units would have).
  const whyNone = (corporationID, productTypeID) => (demandFor(corporationID, productTypeID) ? "pressured" : "no bid");

  // The sale builds claimed or running, with their unit profit, what the last
  // sale pick passed over, and the pipeline's expected profit (Market page).
  function saleBoard(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const claims = reservations.list(corpID).filter((claim) => claim.kind === "sale");
    const building = claims.map((claim) => {
      const typeID = toPositiveInt(claim.typeID, 0);
      const perRun = typeof staticData.manufacturingOutputPerRun === "function"
        ? staticData.manufacturingOutputPerRun(claim.blueprintTypeID, typeID) || 1 : 1;
      return {
        typeID, name: typeName(typeID), units: toPositiveInt(claim.runs, 1) * perRun, stage: claim.stage, net: Number(claim.unitNet) || 0,
        unitProfit: Number(claim.unitNet) > 0 ? Number(claim.unitNet) - (Number(claim.unitCost) || 0) : null,
      };
    });
    let pipeline = 0;
    if (saleJobs) {
      try {
        const onSale = (typeof saleJobs.tradeStock === "function" ? saleJobs.tradeStock(corpID) : null) || {};
        pipeline = pipelineProfit(corpID, { onSale, claims });
      } catch (error) {
        warn(`corp=${corpID} sale pipeline not valued: ${error.message}`);
      }
    }
    return { building, skipped: saleSkips.get(corpID) || [], pipeline };
  }

  // ---- sale material goals (corp selling v2, V-9) ----
  //
  // After the filler orders (so a sale build from free stock goes first),
  // each pass works out which sale candidates the demand would take more runs
  // of, beyond every unit already on hand, claimed or planned this pass, than
  // the free stock left covers, and raises a goal for those runs' inputs
  // (lib/market/saleGoals): the planner plans them with source "sale", and
  // they are gathered while the blueprint's current sale build runs (a BPO in
  // a sale job is still a candidate here). A candidate needs an industrialist
  // with its skills. Best profit per build hour first; raised only while the
  // sale pipeline's expected profit plus the goals raised so far is under
  // saleJobs.goalTarget(corpID) (the corp's own 7-day costs, the sale
  // pipeline's left out, times the stance's ambition).

  // The sale pipeline's expected profit: units in the trade division or under
  // way (at their recorded unit cost, saleJobs.unitCost) and the sale builds
  // claimed or running (at the claim's unit cost), each type sold on its
  // curve down to the stop the trader holds it to (saleStop; goods of unknown
  // cost with no hold line known count nothing). A type nobody buys counts 0,
  // never a loss.
  function pipelineProfit(corporationID, { onSale, claims }) {
    const byType = new Map();
    const add = (typeID, units, unitCost, claimed = false) => {
      if (!typeID || !(units > 0)) return;
      if (!byType.has(typeID)) byType.set(typeID, []);
      byType.get(typeID).push({ units, unitCost: Math.max(0, Number(unitCost) || 0), claimed });
    };
    for (const [key, units] of Object.entries(onSale || {})) {
      const typeID = toPositiveInt(key, 0);
      let unitCost = 0;
      try {
        unitCost = typeof saleJobs.unitCost === "function" ? Number(saleJobs.unitCost(corporationID, typeID)) || 0 : 0;
      } catch (_) {
        unitCost = 0;
      }
      add(typeID, toPositiveInt(units, 0), unitCost);
    }
    for (const claim of claims) {
      if (claim.kind !== "sale") continue;
      const typeID = toPositiveInt(claim.typeID, 0);
      const perRun = typeof staticData.manufacturingOutputPerRun === "function"
        ? staticData.manufacturingOutputPerRun(claim.blueprintTypeID, typeID) || 1 : 1;
      add(typeID, toPositiveInt(claim.runs, 1) * perRun, claim.unitCost, true);
    }
    let total = 0;
    for (const [typeID, lots] of byType) {
      const demand = demandFor(corporationID, typeID);
      if (!demand) continue;
      const market = createDemand(demand);
      let profit = 0;
      for (const lot of lots) {
        const lotStop = saleStop(corporationID, typeID, lot.unitCost, lot.claimed ? lot.units : 0);
        if (lotStop.hold && demand.holdBelow === null) continue;
        const sold = market.take(lot.units, stopParts(lotStop, demand.holdBelow));
        profit += sold.net - sold.units * lot.unitCost;
      }
      total += Math.max(0, profit);
    }
    return total;
  }

  function raiseSaleGoals(corporationID, board, planned = []) {
    const store = saleJobs && saleJobs.goals && typeof saleJobs.goals.save === "function" ? saleJobs.goals : null;
    if (!store) return;
    let raised = [];
    try {
      const target = typeof saleJobs.goalTarget === "function" ? Number(saleJobs.goalTarget(corporationID)) || 0 : 0;
      const builders = (readMembers(corporationID) || []).filter((member) => member.career === "industrialist");
      if (target > 0 && board && builders.length) {
        // Free stock as it is without the goals' own exemption: with it, a
        // goal's stock would count as free next pass, drop the goal, and the
        // goal would come back (a flap).
        const context = saleStock(corporationID, { ...board, saleHeld: {} }, planned);
        // The blueprints sale builds hold, and the runs of each a build not
        // installed yet is about to use (an installed job's are off the copy).
        const busy = new Set();
        const pendingRuns = new Map();
        for (const entry of context.claims) {
          if (entry.kind !== "sale") continue;
          const itemID = toPositiveInt(entry.blueprintItemID, 0);
          busy.add(itemID);
          if (entry.stage !== "installed") pendingRuns.set(itemID, (pendingRuns.get(itemID) || 0) + toPositiveInt(entry.runs, 1));
        }
        const wage = wageCost(corporationID);
        const candidates = [];
        // Units and profit of candidates already looked at this pass: a second
        // blueprint of a product starts after the first one's units, and a
        // build free stock covers counts toward the pipeline's profit.
        const addedUnits = new Map();
        let covered = 0;
        for (const { blueprint, productTypeID } of saleCandidates(corporationID, board, busy)) {
          const manufacturing = saleRecipe(null, productTypeID);
          if (!manufacturing || !builders.some((member) => hasSkills(member, manufacturing.skills))) continue;
          const cap = saleRunsCap(blueprint) - (blueprint.isCopy ? pendingRuns.get(blueprint.itemID) || 0 : 0);
          const plan = cap > 0 ? salePlan(corporationID, { blueprint, productTypeID, manufacturing, maxRuns: cap, claimed: claimedUnits(productTypeID, context) + (addedUnits.get(productTypeID) || 0), wage }) : null;
          if (!plan) continue;
          addedUnits.set(productTypeID, (addedUnits.get(productTypeID) || 0) + plan.runs * plan.perRun);
          const inputs = saleInputs(manufacturing, blueprint, plan.runs);
          // Free stock first: no goal while it covers every run the demand takes.
          if (inputs.every((line) => (Number(context.free[line.typeID]) || 0) >= line.quantity)) {
            covered += plan.margin;
            continue;
          }
          candidates.push({
            goalID: `sale:${blueprint.itemID}`,
            name: `For sale: ${typeName(productTypeID)}`,
            blueprintItemID: blueprint.itemID,
            blueprintTypeID: blueprint.typeID,
            productTypeID,
            runs: plan.runs,
            items: Object.fromEntries(inputs.map((line) => [line.typeID, line.quantity])),
            profit: Math.round(plan.margin * 100) / 100,
            rate: plan.rate,
          });
        }
        candidates.sort((a, b) => b.rate - a.rate || b.profit - a.profit || a.blueprintItemID - b.blueprintItemID);
        raised = capGoals({ candidates, pipeline: candidates.length ? pipelineProfit(corporationID, context) + covered : 0, target })
          .map(({ rate, ...goal }) => goal);
      }
    } catch (error) {
      warn(`corp=${corporationID} sale goals not worked out: ${error.message}`);
      return;
    }
    store.save(corporationID, raised);
  }

  // Copy and invention batches need their station to offer the activity
  // (the Plans page shows NO_LAB for invention when it does not).
  // Step 11a: at the batch's own station when the board gave it one.
  function offersAtHq(corporationID, member, job) {
    const activityID = toPositiveInt(job.activityID, ACTIVITY_MANUFACTURING);
    if (activityID === ACTIVITY_MANUFACTURING) return true;
    const standing = sessionForWork(corporationID, member, job.stationID, true);
    if (!standing.success) return false;
    if (facilityOffers(standing.data, activityID)) {
      clearBlocked(corporationID, `facility:${activityID}`);
      return true;
    }
    noteBlocked(corporationID, `facility:${activityID}`, activityID === ACTIVITY_INVENTION ? "Invention" : "Blueprint copying",
      `${isHq(corporationID, job.stationID) ? "the HQ station" : "the research station"} has no ${activityID === ACTIVITY_INVENTION ? "laboratory for invention" : "copying facility"}`);
    return false;
  }

  // ---- the planner's producer (work queue step 5) ----

  const installRef = (key) => `install:${key}`;
  const reservationOf = (corporationID, key) => reservations.list(corporationID).find((entry) => entry.key === String(key)) || null;
  const runsText = (entry) => `${toPositiveInt(entry.runs, 1)} run${toPositiveInt(entry.runs, 1) === 1 ? "" : "s"}`;
  const labelOf = (entry) => `${jobName(entry, typeName)}, ${runsText(entry)}`;
  // The claim key an industry order works on: a board batch's, or a filler entry's.
  const keyOf = (order) => {
    const payload = (order && order.payload) || {};
    return String(payload.key || (payload.entry && payload.entry.key) || "");
  };

  // What each free industrialist would do with nothing else to do: research or
  // copying in a free science slot, else a sale build in a free manufacturing
  // slot, as filler orders for that member only. Scientists are asked first, so
  // they get the first pick of the blueprints; no two members are offered the
  // same blueprint or the same stock.
  function fillerOrders(corporationID, board) {
    const planned = [];
    const orders = [];
    // filler is per-member work (a big cost at 1,000 members): an
    // offline member, or one on a break, is not asked.
    const free = (readMembers(corporationID) || []).filter((member) => member.career === "industrialist" &&
      member.docked !== false && !engaged(corporationID, member.memberID) && available(member.memberID));
    for (const member of bySubFirst(free, "scientist")) {
      const base = baseOf(corporationID, member);
      let standing;
      const standingOf = () => {
        if (standing === undefined) {
          // Filler stays at the member's own base.
          const made = sessionFor(corporationID, member.memberID, { science: true, standAt: base, facilityID: facilityOf(corporationID, base) });
          standing = made.success ? made.data : null;
        }
        return standing;
      };
      let task = scienceFor(corporationID, member, board, standingOf, base, planned);
      if (task && !slotFree(corporationID, member, task.activityID)) task = null;
      if (!task && slotFree(corporationID, member, ACTIVITY_MANUFACTURING)) task = saleFor(corporationID, member, board, standingOf, base, planned);
      if (!task || coolingDown(corporationID, task.key) || pendingWait(corporationID, task.key)) continue;
      planned.push(task);
      const sale = task.kind === "sale";
      orders.push({
        orderID: `filler:${task.key}`,
        type: sale ? "sale" : "science",
        label: labelOf(task),
        priority: "filler",
        reason: sale ? "a sale build: nothing on the plans to build" : "blueprint research while nothing else waits",
        needs: { onlyMemberID: member.memberID },
        payload: { entry: task },
      });
    }
    return orders;
  }

  // The READY jobs, as deliver orders. Any free industrialist may take one
  // (the consumer checks the station); an installer of another career may
  // still deliver its own.
  function deliverOrders(corporationID) {
    const members = new Map((readMembers(corporationID) || []).map((member) => [toPositiveInt(member.memberID, 0), member]));
    const orders = [];
    for (const reservation of reservations.list(corporationID)) {
      if (reservation.stage !== "installed") continue;
      let job = null;
      try {
        job = industry().getJobByID(toPositiveInt(reservation.jobID, 0));
      } catch (error) {
        warn(`corp=${corporationID} job of ${reservation.key} unreadable: ${error.message}`);
        continue;
      }
      if (!job || Number(job.status) !== STATUS_READY) continue;
      const installer = members.get(toPositiveInt(reservation.memberID, 0));
      const career = installer && installer.career ? String(installer.career) : "industrialist";
      orders.push({
        orderID: deliverRef(reservation.key),
        type: "deliver",
        label: `Deliver ${labelOf(reservation)}`,
        priority: "high",
        reason: "a finished job: delivering it frees a job slot",
        readySinceMs: fileTimeToMs(job.endDate),
        needs: { roles: career === "industrialist" ? [] : ["industrialist", career] },
        payload: { key: reservation.key },
      });
    }
    return orders;
  }

  // Sale jobs need a seen bid, and saleFor is synchronous: the bids of the
  // products it might build are read here, before the orders are published.
  // With a ready batch on the board saleFor builds nothing, so no candidate
  // is read; learnBids is still asked (with none), as it also re-reads the
  // types the corp deals in (V-6, wired in lib/wiring).
  async function learnSaleBids(corporationID) {
    if (!saleJobs || typeof saleJobs.learnBids !== "function") return;
    try {
      const board = planning.getBoard(corporationID);
      if (!board) return;
      const ready = (board.jobs || []).some((job) => job.status === "ready");
      const products = ready ? new Set() : new Set(saleCandidates(corporationID, board, new Set((board.blueprints || []).filter((blueprint) => blueprint.inJob && !blueprint.isCopy).map((blueprint) => toPositiveInt(blueprint.itemID, 0)))).map((candidate) => candidate.productTypeID));
      await saleJobs.learnBids(corporationID, [...products]);
    } catch (error) {
      warn(`corp=${corporationID} sale bids not read: ${error.message}`);
    }
  }

  // Everything the planner wants done now, published as one list (the queue
  // cancels what is no longer listed).
  // Async: the plans are worked out in steps (refreshAsync).
  async function publishWork(corporationID) {
    // Re-planned first: a claim dropped this pass (a refused install) must be
    // back on the board, or its blueprint looks free to build for sale.
    await refreshPlans(corporationID);
    const board = planning.getBoard(corporationID);
    const orders = [];
    if (board) {
      for (const job of board.jobs || []) {
        if (job.status !== "ready") continue;
        const activityID = toPositiveInt(job.activityID, ACTIVITY_MANUFACTURING);
        const { priority, reason, headStartAdjustMin } = priorityOf(job, job);
        orders.push({
          orderID: `batch:${job.key}`,
          type: activityID === ACTIVITY_MANUFACTURING ? "build" : "science",
          label: labelOf(job),
          priority,
          reason,
          ...(headStartAdjustMin ? { headStartAdjustMin } : {}),
          needs: { skills: job.skills || [] },
          payload: { key: job.key },
        });
      }
      const filler = fillerOrders(corporationID, board);
      orders.push(...filler);
      raiseSaleGoals(corporationID, board, filler.map((order) => order.payload.entry));
    }
    orders.push(...deliverOrders(corporationID));
    queue.publish(corporationID, "planner", orders);
  }

  // ---- the industry consumers (work queue step 5) ----

  // Whether a member can take a board batch or its filler work now.
  function fitInstall(corporationID, order, member) {
    const payload = order.payload || {};
    if (payload.entry) {
      const entry = payload.entry;
      if (!entry.key || coolingDown(corporationID, entry.key) || pendingWait(corporationID, entry.key)) return null;
      const blueprintItemID = toPositiveInt(entry.blueprintItemID, 0);
      if (reservations.list(corporationID).some((other) => other.key === entry.key ||
        (blueprintItemID && toPositiveInt(other.blueprintItemID, 0) === blueprintItemID))) return null;
      if (!rangeOf(corporationID, member, entry.activityID, entry.stationID).ok) return null;
      if (!slotFree(corporationID, member, entry.activityID)) return { blocked: "its member's job slots are full", closeness: 1 };
      return { cost: 0, data: null };
    }
    const board = planning.getBoard(corporationID);
    const job = board ? (board.jobs || []).find((entry) => entry.key === payload.key) : null;
    if (!job || job.status !== "ready") return null;
    const activityID = toPositiveInt(job.activityID, ACTIVITY_MANUFACTURING);
    // W107: a queued reservation waits silently (no planned failure text).
    if (pendingWait(corporationID, job.key)) return null;
    if (coolingDown(corporationID, job.key)) return { blocked: "its install failed lately; it is tried again after a pause", closeness: 4 };
    // Closest first: cost = jumps from the member's base (0 at the station).
    const range = rangeOf(corporationID, member, activityID, job.stationID);
    // Out of range: a work trip into range, dearer than any member in range (P2-1b).
    const stop = range.ok ? null : tripStop(corporationID, member, activityID, job.stationID);
    if (!range.ok && !stop) return { blocked: outOfRange(activityID), closeness: 0 };
    if (facilityDenied(corporationID, job.stationID, activityID)) return { blocked: "its station refused the activity lately", closeness: 1 };
    if (!offersAtHq(corporationID, member, job)) return { blocked: "its station has no facility for the activity", closeness: 1 };
    if (!slotFree(corporationID, member, activityID)) return { blocked: "every industrialist who could take it has its job slots full", closeness: 2 };
    if (stop) return { cost: TRIP_COST + stop.jumps, data: { travel: stop.stationID }, fallback: true };
    return { cost: range.jumps || 0, data: null };
  }

  // ---- work trips (P2-1b) ----

  const travelRef = (order) => `travel:${order.orderID}`;
  // The ledger hold of an order started as a work trip (data.travel), else null.
  const travelHold = (order, data) => (data && toPositiveInt(data.travel, 0)
    ? { kind: "travel", ref: travelRef(order), label: `Work trip: ${order.label || keyOf(order)}`.slice(0, 120) } : null);

  // Starts the trip; its action ("industry", below) installs or delivers on arrival.
  function startTrip(corporationID, order, member, data, kind) {
    if (!workTrips) return { success: false, errorMsg: "NO_WORK_TRIPS" };
    // The station the batch is built at: the trip's stop is in range of it only.
    const board = kind === "install" ? planning.getBoard(corporationID) : null;
    const job = board ? (board.jobs || []).find((entry) => entry.key === keyOf(order)) : null;
    const started = workTrips.start(corporationID, member, {
      toStationID: toPositiveInt(data.travel, 0),
      ref: travelRef(order),
      label: String(order.label || keyOf(order)),
      then: { action: "industry", payload: { kind, key: keyOf(order), ...(job ? { workStationID: toPositiveInt(job.stationID, 0) } : {}) } },
    });
    if (!started || !started.success) return { success: false, errorMsg: (started && started.errorMsg) || "WORK_TRIP_NOT_STARTED" };
    return { success: true, ref: started.ref };
  }

  // An order started as a work trip is done once the trip is over (the member home).
  const onTrip = (order) => Boolean(order && order.hold && order.hold.kind === "travel");
  const tripOver = (corporationID, order) => !workTrips || !workTrips.has(corporationID, order.memberID, order.hold.ref);

  // On arrival: the install or the delivery, standing at the trip's stop.
  // Keyed: asked again after a restart (resumed), a claim this trip made is
  // moved on, never made twice; a delivered job is only settled.
  async function tripWork(corporationID, member, payload, { stationID, key }) {
    const memberID = toPositiveInt(member && member.memberID, 0);
    const jobKey = String((payload && payload.key) || "");
    const existing = reservationOf(corporationID, jobKey);
    if (payload && payload.kind === "deliver") {
      if (!existing || existing.stage !== "installed") return { success: false, errorMsg: "JOB_GONE" };
      const inFlight = `${toPositiveInt(corporationID, 0)}:${existing.key}`;
      delivering.add(inFlight);
      try {
        const stage = await deliverWith(corporationID, existing, memberRow(corporationID, memberID), stationID);
        return stage === "released" ? { success: true } : { success: false, errorMsg: stage === "nosession" ? "NO_STAND_IN_SESSION" : "NOT_DELIVERED" };
      } finally {
        delivering.delete(inFlight);
      }
    }
    let reservation = existing;
    if (reservation) {
      // A claim this trip made before a restart: moved on, not claimed again.
      if (toPositiveInt(reservation.memberID, 0) !== memberID || reservation.tripRef !== key) return { success: false, errorMsg: "JOB_ALREADY_CLAIMED" };
    } else {
      if (coolingDown(corporationID, jobKey)) return { success: false, errorMsg: "its install failed lately" };
      if (pendingWait(corporationID, jobKey)) return { success: false, errorMsg: "its install reservation is queued; it is retried shortly" };
      // The batch moved to another station while the member flew (the board
      // chose again): the stop may be out of its range. Not claimed; the trip
      // ends and the batch is handed out again. The claim below works the
      // plans out again; a move in that run is caught by the claim's own
      // station check (expectStationID).
      if (payload && payload.workStationID !== undefined) {
        const board = planning.getBoard(corporationID);
        const job = board ? (board.jobs || []).find((entry) => entry.key === jobKey) : null;
        // A board with no stations names none (0): no move can be told then.
        const was = toPositiveInt(payload.workStationID, 0);
        const current = job ? toPositiveInt(job.stationID, 0) : 0;
        if (was && current && was !== current) return { success: false, errorMsg: "JOB_MOVED" };
      }
      const claimed = await claimBatch({ corporationID, jobKey, memberID, heldBy: key, standAt: stationID,
        ...(payload && payload.workStationID !== undefined ? { expectStationID: toPositiveInt(payload.workStationID, 0) } : {}) });
      if (!claimed.success) return { success: false, errorMsg: claimed.errorMsg };
      reservation = claimed.data;
    }
    let stage = "retry";
    try {
      stage = await advance(corporationID, reservation);
    } catch (error) {
      warn(`corp=${corporationID} batch ${reservation.key} stage failed: ${error.message}`);
    }
    if (stage === "released") return { success: false, errorMsg: "INSTALL_FAILED" };
    // The claim is saved but its install not yet recorded (a lost write): the
    // member stays at the stop, held, until the pass's advance records it.
    if (stage === "retry") {
      const after = reservationOf(corporationID, jobKey);
      if (after && occupies(after) && toPositiveInt(after.memberID, 0) === memberID) return { success: false, retry: true, errorMsg: "INSTALL_PENDING" };
    }
    return { success: true };
  }
  if (workTrips && typeof workTrips.handle === "function") workTrips.handle("industry", tripWork);

  // Claims the batch (or the filler entry) for the member, then installs it at
  // once. A refused install drops the claim (and notes why): the order goes back
  // open, and the try ends the member's turn for the pass (memberTurnOver), so a
  // station refusing everything is not asked again and again.
  async function startInstall(corporationID, order, member, data = null) {
    const payload = order.payload || {};
    const key = keyOf(order);
    if (travelHold(order, data) && !payload.entry) return startTrip(corporationID, order, member, data, "install");
    // Asked again: an install refused earlier in this pass may have marked
    // the batch or its station since the pass began.
    if (coolingDown(corporationID, key)) return { success: false, errorMsg: "its install failed lately" };
    if (pendingWait(corporationID, key)) return { success: false, errorMsg: "its install reservation is queued; it is retried shortly" };
    if (!payload.entry) {
      const board = planning.getBoard(corporationID);
      const job = board ? (board.jobs || []).find((entry) => entry.key === payload.key) : null;
      if (job && facilityDenied(corporationID, job.stationID, toPositiveInt(job.activityID, ACTIVITY_MANUFACTURING))) {
        return { success: false, errorMsg: "its station refused the activity lately" };
      }
    }
    const claimed = payload.entry
      ? reservations.reserve({ corporationID, entry: payload.entry, memberID: member.memberID })
      : await claimBatch({ corporationID, jobKey: payload.key, memberID: member.memberID });
    if (!claimed.success) {
      warn(`corp=${corporationID} member=${member.memberID} could not take ${key}: ${claimed.errorMsg}`);
      return { success: false, errorMsg: claimed.errorMsg };
    }
    const reservation = claimed.data;
    let stage = "retry";
    try {
      stage = await advance(corporationID, reservation);
    } catch (error) {
      warn(`corp=${corporationID} batch ${reservation.key} stage failed: ${error.message}`);
    }
    if (stage === "released") return { success: false, errorMsg: "INSTALL_FAILED", memberTurnOver: true };
    return { success: true, ref: `/reservations/${corporationID}/${encodeKey(reservation.key)}` };
  }

  // Done once the claim no longer holds its member: installed (the job runs on
  // its own), dropped, or never saved.
  function installFinished(corporationID, order) {
    if (onTrip(order) && !tripOver(corporationID, order)) return false;
    const entry = reservationOf(corporationID, keyOf(order));
    return !entry || !occupies(entry) || toPositiveInt(entry.memberID, 0) !== toPositiveInt(order.memberID, 0);
  }

  const installConsumer = (type, roles) => ({
    type,
    roles,
    kind: "install",
    // The ref the claim reports to the ledger (lib/jobs/reservations).
    hold: (corporationID, order, member, data) => travelHold(order, data) ||
      ({ kind: "install", ref: installRef(keyOf(order)), label: `Industry job ${keyOf(order)}` }),
    fit: fitInstall,
    load: runningJobsOf,
    start: startInstall,
    finished: installFinished,
  });
  // Manufacturing and sale builds: any industrialist. Copying, invention and
  // research: any industrialist too, and a Scientist's own work, so a
  // Scientist takes waiting science before a build (filler research never
  // holds it back).
  queue.consumer(installConsumer("build", ["industrialist"]));
  queue.consumer(installConsumer("science", ["industrialist", "scientist"]));
  queue.consumer(installConsumer("sale", ["industrialist"]));
  queue.consumer({
    type: "deliver",
    roles: ["industrialist"],
    kind: "deliver",
    hold: (corporationID, order, member, data) => travelHold(order, data) ||
      ({ kind: "deliver", ref: deliverRef(keyOf(order)), label: `Delivering ${keyOf(order)}` }),
    load: runningJobsOf,
    // A free industrialist (or the installer, whatever its career) within
    // the range of the job's install activity of its station (Q8), the
    // closest first. Nobody in range: a work trip fetches it (Q11, P2-1b),
    // else the job waits.
    fit: (corporationID, order, member) => {
      const reservation = reservationOf(corporationID, keyOf(order));
      if (!reservation || reservation.stage !== "installed") return null;
      const installer = toPositiveInt(member.memberID, 0) === toPositiveInt(reservation.memberID, 0);
      if (member.career !== "industrialist" && !installer) return null;
      const range = rangeOf(corporationID, member, reservation.activityID, reservation.stationID);
      if (range.ok) return { cost: range.jumps || 0, data: null };
      // A trip is an industrialist's own work only (2.2): an installer of
      // another career is not taken off its idle work to fly out.
      const stop = member.career === "industrialist" ? tripStop(corporationID, member, reservation.activityID, reservation.stationID) : null;
      if (stop) return { cost: TRIP_COST + stop.jumps, data: { travel: stop.stationID }, fallback: true };
      return { blocked: outOfRange(reservation.activityID), closeness: 0 };
    },
    // A member with no stand-in session passes the job to the next one who fits.
    start: async (corporationID, order, member, data = null) => {
      const reservation = reservationOf(corporationID, keyOf(order));
      if (!reservation || reservation.stage !== "installed") return { success: false, errorMsg: "JOB_GONE" };
      if (travelHold(order, data)) return startTrip(corporationID, order, member, data, "deliver");
      const inFlight = `${toPositiveInt(corporationID, 0)}:${reservation.key}`;
      delivering.add(inFlight);
      try {
        const stage = await deliverWith(corporationID, reservation, member);
        if (stage === "released") return { success: true, ref: deliverRef(reservation.key) };
        if (stage === "nosession") return { success: false, errorMsg: "NO_STAND_IN_SESSION", memberTurnOver: true };
        return { success: false, errorMsg: "NOT_DELIVERED" };
      } finally {
        delivering.delete(inFlight);
      }
    },
    // A delivery is instant: an assigned deliver order with no call in flight
    // was delivered (its claim is gone), or a restart cut its call off. Closed
    // either way, which lets its hold go; a job still READY is listed again by
    // the next publish as a new open order (its wait counted from the job's end).
    // One started as a work trip is done when the trip is over.
    finished: (corporationID, order) => (onTrip(order) ? tripOver(corporationID, order) : !reservationOf(corporationID, keyOf(order)) ||
      !delivering.has(`${toPositiveInt(corporationID, 0)}:${keyOf(order)}`)),
  });

  // ---- reprocessing on the work queue (reprocessing plan R-2) ----
 
  // Producer "reprocessing": one order per refining station (the refining
  // hubs, the HQ when none is set) whose Industry division holds corp ore
  // while batches wait for minerals only (reprocessor.candidates):
  // reprocess:<stationID>, type "reprocess", payload { stationID, name,
  // jobs: [batch key] }, the priority of its most pressing batch. Nothing is
  // listed while a reprocessing intent is saved (one per corp). An order
  // taken stays as it is until it closes (the queue never touches an
  // assigned order): batches that become ready meanwhile go on the next one.
 
  // Consumer "reprocess", every member's own work (ownForAll), any career:
  // fit quotes the station's ore with the member (its stand-in at the
  // station, only to quote) and picks the stacks for the batches
  // (reprocessor.plan); cost = the ISK the member's quote wastes, so the
  // member whose skills waste least takes it; covering fewer batches loses to
  // covering more, and jumps only break ties. The best member busy: the best
  // free one takes it now. A member based at the station reprocesses at once
  // (ledger kind "reprocess", let go when its intent is done); any other
  // flies there on a work trip (kind "travel", lib/members/workTrips),
  // reprocesses on arrival standing there (no teleport), and flies home.
  // The corp funds the tax (R-3); a corp wallet that cannot pay keeps the
  // member waiting at the station, asked again each pass, for TAX_WAIT_MS,
  // then it flies home. Ore gone on arrival: nothing reprocessed, home, and
  // the next order's reason says what the last trip found.
  const REPROCESS_TYPE = "reprocess";
  const REPROCESS_PRODUCER = "reprocessing";
  // Each batch a member's ore cannot cover outweighs any waste.
  const UNCOVERED_COST = 1e15;
  const TAX_WAIT_MS = 30 * 60 * 1000;
  const HEAD_START_OF = Object.freeze({ urgent: 240, high: 120, normal: 0, low: -120 });
  // corpID:tripRef -> when the member began waiting at the station.
  const reprocessWaits = new Map();
  // corpID:stationID -> { text, atMs }: what the last reprocessing there found.
  const reprocessNotes = new Map();
  // Corps whose minerals were made in this pass's dispatch (in place).
  const reprocessedNow = new Set();

  function releaseHold(corporationID, memberID, ref) {
    try {
      const released = ledger.release(corporationID, memberID, ref);
      if (released && released.success === false) warn(`corp=${corporationID} member=${memberID} hold ${ref} not released: ${released.errorMsg}`);
    } catch (error) {
      warn(`corp=${corporationID} member=${memberID} hold ${ref} not released: ${error.message}`);
    }
  }

  // The refining stations: [{ stationID, name }], the HQ when no hub is set.
  function refiningStations(corporationID) {
    let hubs = [];
    try {
      hubs = refiningHubs ? refiningHubs(corporationID) || [] : [];
    } catch (error) {
      warn(`corp=${corporationID} refining hubs unreadable: ${error.message}`);
    }
    const hq = toPositiveInt(hqStationOf(corporationID), 0);
    const out = [];
    for (const hub of hubs.length ? hubs : [{ isHQ: true }]) {
      const stationID = toPositiveInt(hub.stationID, 0) || (hub.isHQ ? hq : 0);
      if (!stationID || out.some((entry) => entry.stationID === stationID)) continue;
      out.push({ stationID, name: hub.stationName || (stationID === hq ? "the HQ" : `station ${stationID}`) });
    }
    return out;
  }

  // The member's stand-in at the station and the station's Industry
  // division, or null. Only quoting is done from it unless the member is there.
  function reprocessingAt(corporationID, memberID, stationID) {
    try {
      const standing = sessionFor(corporationID, memberID, { standAt: stationID, facilityID: stationID });
      if (!standing || !standing.success) return null;
      const location = industryLocation(corporationID, standing.data);
      return location ? { session: standing.data.session, location } : null;
    } catch (error) {
      warn(`corp=${corporationID} station ${stationID} unreadable for reprocessing: ${error.message}`);
      return null;
    }
  }

  function noteReprocess(corporationID, stationID, text) {
    reprocessNotes.set(`${toPositiveInt(corporationID, 0)}:${toPositiveInt(stationID, 0)}`, { text, atMs: now() });
    noteBlocked(corporationID, `reprocess:${stationID}`, "Reprocessing", text);
  }

  // The most pressing of the batches' priorities: { priority, headStartAdjustMin }.
  function reprocessPriority(jobs) {
    let best = null;
    for (const job of jobs) {
      const { priority, headStartAdjustMin } = priorityOf(job, job);
      const score = (HEAD_START_OF[priority] ?? 0) + (Number(headStartAdjustMin) || 0);
      if (!best || score > best.score) best = { score, priority, headStartAdjustMin };
    }
    return best || { priority: "normal" };
  }

  // V-9: the board's batches and, for reprocessing only, one stand-in batch per
  // sale goal still short of minerals (board.saleNeeds, from the planner): a
  // sale goal has no batch of its own (saleFor builds its product), yet its
  // minerals come from ore like any batch's. Its key is "<goalID>/reprocess".
  function reprocessBatches(board) {
    if (!board) return [];
    const needs = (Array.isArray(board.saleNeeds) ? board.saleNeeds : []).filter((need) => need && need.goalID).map((need) => ({
      key: `${need.goalID}/reprocess`, goalID: need.goalID, goalName: need.name || null, source: "sale",
      status: "waiting", reason: "inputs short", blueprint: { itemID: 0 }, waitingFor: Array.isArray(need.waitingFor) ? need.waitingFor : [],
    }));
    return [...(board.jobs || []), ...needs];
  }

  function publishReprocessing(corporationID) {
    const orders = [];
    const board = planning.getBoard(corporationID);
    const idle = !activePending(corporationID);
    const wanted = board && idle ? reprocessor.candidates(reprocessBatches(board)) : [];
    // Any member's stand-in finds the station's office (nothing is quoted here).
    // Moon ore for sale (S-5) is looked for at each station when no batch waits.
    const anyone = idle && (wanted.length || (board && typeof reprocessor.saleOpen === "function" && reprocessor.saleOpen(corporationID))) ? (readMembers(corporationID) || []).find((member) => toPositiveInt(member.memberID, 0)) : null;
    for (const station of anyone ? refiningStations(corporationID) : []) {
      const at = reprocessingAt(corporationID, anyone.memberID, station.stationID);
      if (!at || !reprocessor.oreAt(corporationID, at.location).length) continue;
      const moon = typeof reprocessor.saleOre === "function" ? reprocessor.saleOre(corporationID, at.location, at.session).length : 0;
      if (!wanted.length && !moon) continue;
      const { priority, headStartAdjustMin } = reprocessPriority(wanted);
      const note = reprocessNotes.get(`${toPositiveInt(corporationID, 0)}:${station.stationID}`);
      const last = note && now() - note.atMs < FAILURE_COOLDOWN_MS ? `; last time: ${note.text}` : "";
      orders.push({
        orderID: `reprocess:${station.stationID}`,
        type: REPROCESS_TYPE,
        label: `Reprocess ore at ${station.name}`,
        priority,
        ...(headStartAdjustMin ? { headStartAdjustMin } : {}),
        reason: `${[
          ...(wanted.length ? [`ore at ${station.name} for ${wanted.length} waiting batch${wanted.length === 1 ? "" : "es"}`] : []),
          ...(moon ? [`${wanted.length ? "and " : ""}${moon} moon ore stack${moon === 1 ? "" : "s"} at ${station.name} for the minerals it holds, to sell`] : []),
        ].join(" ")}${last}`,
        payload: { stationID: station.stationID, name: station.name, jobs: wanted.map((job) => job.key) },
      });
    }
    queue.publish(corporationID, REPROCESS_PRODUCER, orders);
  }

  function fitReprocess(corporationID, order, member) {
    const payload = order.payload || {};
    const stationID = toPositiveInt(payload.stationID, 0);
    const memberID = toPositiveInt(member && member.memberID, 0);
    if (!stationID || !memberID) return null;
    const name = payload.name || `station ${stationID}`;
    if (activePending(corporationID)) return { blocked: "a reprocessing run is under way", closeness: 3 };
    // A run there failed lately: a pause before the next, or a station that
    // keeps failing would send a member out (and fund and take back the tax)
    // every pass.
    const note = reprocessNotes.get(`${toPositiveInt(corporationID, 0)}:${stationID}`);
    if (note && now() - note.atMs < FAILURE_COOLDOWN_MS) {
      return { blocked: `reprocessing at ${name} failed lately (${note.text}); it is tried again after a pause`, closeness: 2 };
    }
    const base = baseOf(corporationID, member) || toPositiveInt(hqStationOf(corporationID), 0);
    const inPlace = base === stationID;
    let jumps = 0;
    if (!inPlace) {
      if (!workTrips) return { blocked: `no free member is based at ${name}`, closeness: 0 };
      jumps = workRange.jumpsBetween(base, stationID);
      if (jumps === null) return { blocked: `no route to ${name}`, closeness: 0 };
    }
    const board = planning.getBoard(corporationID);
    const keys = new Set(Array.isArray(payload.jobs) ? payload.jobs : []);
    const jobs = reprocessBatches(board).filter((job) => keys.has(job.key));
    const wanted = reprocessor.candidates(jobs).length;
    const at = reprocessingAt(corporationID, memberID, stationID);
    const moon = at && typeof reprocessor.saleOre === "function" ? reprocessor.saleOre(corporationID, at.location, at.session).length : 0;
    if (!wanted && !moon) return null;
    if (!at) return { blocked: `no corp office hangar at ${name}`, closeness: 1 };
    const planned = reprocessor.plan({ corporationID, session: at.session, jobs, location: at.location });
    if (!planned) return { blocked: `the ore at ${name} does not cover any waiting batch${moon ? " and none of it can be reprocessed for sale" : ""}`, closeness: 0 };
    if (planned.errorMsg) return { blocked: `${name} cannot reprocess: ${planned.errorMsg}`, closeness: 1 };
    // The member wallet cap: a member at its cap pays the tax itself; one that cannot is passed over.
    const refused = typeof reprocessor.refinerRefusal === "function" ? reprocessor.refinerRefusal(corporationID, memberID, planned.taxISK) : null;
    if (refused) return { blocked: refused, closeness: 1 };
    const cost = (wanted - planned.jobs.length) * UNCOVERED_COST + planned.wasteISK + jumps / 1000;
    return { cost, data: inPlace ? { stationID } : { travel: stationID } };
  }

  const reprocessHold = (corporationID, order, member, data) => (data && toPositiveInt(data.travel, 0)
    ? { kind: "travel", ref: travelRef(order), label: `Work trip: ${order.label || order.orderID}`.slice(0, 120) }
    : { kind: REPROCESS_TYPE, ref: order.orderID, label: String(order.label || order.orderID).slice(0, 120) });

  // Reprocesses at the station for every batch the member's quote covers
  // now, the member standing there. { success, errorMsg }.
  // orderJobs: the batch keys the order was made for (null: not known, every
  // waiting batch counts), so a moon-ore-for-sale order whose sale is over
  // is not failed for a batch elsewhere it never meant to cover.
  async function reprocessHere(corporationID, memberID, stationID, name, refs, orderJobs = null) {
    const at = reprocessingAt(corporationID, memberID, stationID);
    if (!at) return { success: false, errorMsg: "NO_STAND_IN_SESSION" };
    // The board as it is now: ore may have moved, batches started, or another
    // run (an in-place one earlier in this dispatch, at another refining
    // station) already made the minerals; a stale board would reprocess for
    // them again.
    try {
      await refreshPlans(corporationID);
    } catch (error) {
      warn(`corp=${corporationID} board not refreshed: ${error.message}`);
    }
    const board = planning.getBoard(corporationID);
    const planned = reprocessor.plan({ corporationID, session: at.session, jobs: reprocessBatches(board), location: at.location });
    if (!planned) {
      // Nothing left to do (no batch waits for ore here, no moon ore is to be
      // sold now, e.g. the floor sale paid its gap since the order was made):
      // not a failure, so no pause before the next order there.
      const keys = Array.isArray(orderJobs) ? new Set(orderJobs) : null;
      const wanted = reprocessor.candidates(reprocessBatches(board).filter((job) => !keys || keys.has(job.key))).length;
      const moon = typeof reprocessor.saleOre === "function" ? reprocessor.saleOre(corporationID, at.location, at.session).length : 0;
      if (!wanted && !moon) return { success: false, nothingLeft: true, errorMsg: `nothing left to reprocess at ${name}: no batch waits for its ore and no moon ore is to be sold now` };
      return { success: false, errorMsg: `the ore at ${name} no longer covers a waiting batch` };
    }
    if (planned.errorMsg) return { success: false, errorMsg: planned.errorMsg };
    const done = await reprocessor.start({
      corporationID, memberID, session: at.session, jobs: planned.jobs, itemIDs: planned.itemIDs, location: at.location,
      stationID, taxISK: planned.taxISK, forSale: planned.saleItemIDs.length > 0, ...refs,
      // V-9: the tax is the sale pipeline's when every batch covered is a sale
      // goal's and no moon ore for the floor sale goes along.
      sale: planned.jobs.length > 0 && planned.jobs.every((job) => job.source === "sale") && !planned.saleItemIDs.length,
    });
    if (!done.success) {
      warn(`corp=${corporationID} member=${memberID} reprocessing at ${name} failed: ${done.errorMsg}`);
      if (REPROCESSING_OFFLINE.test(String(done.errorMsg))) await dropReprocessing(corporationID);
      return done;
    }
    stats.reprocessed += 1;
    reprocessedNow.add(toPositiveInt(corporationID, 0));
    reprocessNotes.delete(`${toPositiveInt(corporationID, 0)}:${toPositiveInt(stationID, 0)}`);
    if (log && typeof log.info === "function") {
      log.info(`[jobs] corp=${corporationID} member=${memberID} reprocessed ${planned.itemIDs.length} stacks at ${name} for ${planned.jobs.length} batch(es) and ${planned.saleItemIDs.length} moon ore stack(s) for sale, waste ${planned.wasteISK} ISK`);
    }
    return done;
  }

  // In place: at once, standing at its base (the station). Elsewhere: the work trip.
  async function startReprocess(corporationID, order, member, data = null) {
    const payload = order.payload || {};
    const stationID = toPositiveInt(payload.stationID, 0);
    const memberID = toPositiveInt(member && member.memberID, 0);
    const name = payload.name || `station ${stationID}`;
    if (!stationID || !memberID) return { success: false, errorMsg: "REPROCESS_ORDER_INVALID" };
    if (data && toPositiveInt(data.travel, 0)) {
      if (!workTrips) return { success: false, errorMsg: "NO_WORK_TRIPS" };
      const started = workTrips.start(corporationID, member, {
        toStationID: stationID,
        ref: travelRef(order),
        label: String(order.label || order.orderID),
        then: { action: REPROCESS_TYPE, payload: { stationID, name, jobs: Array.isArray(payload.jobs) ? payload.jobs : [] } },
      });
      if (!started || !started.success) return { success: false, errorMsg: (started && started.errorMsg) || "WORK_TRIP_NOT_STARTED" };
      return { success: true, ref: started.ref };
    }
    const done = await reprocessHere(corporationID, memberID, stationID, name, { holdRef: order.orderID }, Array.isArray(payload.jobs) ? payload.jobs : []);
    // Its intent kept (waiting on the corp wallet, or its drop unsettled):
    // held until a pass resumes it.
    if (await settleInPlace(corporationID, order.orderID, memberID, stationID, done)) return { success: true, ref: order.orderID };
    // Nothing left to reprocess (as on a trip's arrival): done, not a failed start.
    if (!done.success && !done.nothingLeft) return { success: false, errorMsg: done.errorMsg };
    return { success: true, ref: order.orderID };
  }

  // After an in-place run (started, or resumed by reprocess()): resolves true
  // while its intent is kept and the member stays held, else lets it go. A
  // run waiting on the corp wallet (REPROCESS_WAIT) is kept for TAX_WAIT_MS,
  // as a trip's member waits at the station; any other failure drops the
  // intent at once (the funded tax taken back), so a member is never held
  // for a run retried every pass with no end. A drop left unsettled (the
  // funding's outcome unknown) keeps the intent: the next pass tries again.
  async function settleInPlace(corporationID, holdRef, memberID, stationID, done) {
    const corpID = toPositiveInt(corporationID, 0);
    const waitKey = `${corpID}:${holdRef}`;
    const ours = () => {
      const kept = reprocessor.pending(corpID);
      // Parked (its reverse or fund key is poisoned): the owner settles it, so
      // the member is not held for it and the order is done here.
      return Boolean(kept && kept.holdRef === holdRef && kept.taxReverseParked !== true && kept.taxFundParked !== true);
    };
    if (!done.success) {
      const errorMsg = String(done.errorMsg || "REPROCESSING_FAILED");
      if (ours() && REPROCESS_WAIT.test(errorMsg)) {
        if (!reprocessWaits.has(waitKey)) reprocessWaits.set(waitKey, now());
        if (now() - reprocessWaits.get(waitKey) < TAX_WAIT_MS) return true;
        noteReprocess(corpID, stationID, `${waitText(errorMsg)}; the member waited 30 minutes and was let go`);
      } else if (!done.nothingLeft) {
        noteReprocess(corpID, stationID, errorMsg);
      }
      if (ours()) await dropReprocessing(corpID);
    }
    if (ours()) return true;
    reprocessWaits.delete(waitKey);
    releaseHold(corpID, memberID, holdRef);
    return false;
  }

  // A trip's order is done once the trip is over; one in place once its intent is gone (a parked intent is not a run: done).
  function reprocessFinished(corporationID, order) {
    if (onTrip(order)) return tripOver(corporationID, order);
    const pending = activePending(corporationID);
    return !pending || pending.holdRef !== order.orderID;
  }

  const REPROCESS_WAIT = /REPROCESSING_TAX_UNFUNDED|REPROCESSING_TAX_NOT_CREDITED|REPROCESSING_UNDER_WAY/;
  const waitText = (errorMsg) => (/REPROCESSING_UNDER_WAY/.test(errorMsg) ? "another reprocessing run is under way"
    : "the corp wallet cannot pay the reprocessing tax");

  // On arrival at the station (the work trip's action): resumes this trip's
  // intent after a restart, else reprocesses for the batches waiting now.
  async function tripReprocess(corporationID, member, payload, { stationID, key }) {
    const corpID = toPositiveInt(corporationID, 0);
    const memberID = toPositiveInt(member && member.memberID, 0);
    const station = toPositiveInt(stationID, 0) || toPositiveInt(payload && payload.stationID, 0);
    const name = (payload && payload.name) || `station ${station}`;
    const waitKey = `${corpID}:${key}`;
    const pending = activePending(corpID);
    let done;
    if (pending && pending.tripRef === key) {
      const at = reprocessingAt(corpID, memberID, station);
      done = at ? await reprocessor.run(corpID, at.session, pending) : { success: false, errorMsg: "NO_STAND_IN_SESSION" };
      if (!done.success && REPROCESSING_OFFLINE.test(String(done.errorMsg))) await dropReprocessing(corpID);
      if (done.success) {
        stats.reprocessed += 1;
        reprocessedNow.add(corpID);
        reprocessNotes.delete(`${corpID}:${station}`);
      }
    } else if (pending) {
      done = { success: false, errorMsg: "REPROCESSING_UNDER_WAY" };
    } else {
      // A trip saved before its order's batches were carried: every waiting batch counts.
      done = await reprocessHere(corpID, memberID, station, name, { tripRef: key }, payload && Array.isArray(payload.jobs) ? payload.jobs : null);
    }
    if (done.success) {
      reprocessWaits.delete(waitKey);
      return { success: true };
    }
    // Nothing left to reprocess by the time the member landed: it flies home,
    // and no pause is put on the station.
    if (done.nothingLeft) {
      reprocessWaits.delete(waitKey);
      if (log && typeof log.info === "function") log.info(`[jobs] corp=${corpID} member=${memberID} ${done.errorMsg}; flying home`);
      return { success: true };
    }
    const errorMsg = String(done.errorMsg || "REPROCESSING_FAILED");
    if (REPROCESS_WAIT.test(errorMsg)) {
      const since = reprocessWaits.has(waitKey) ? reprocessWaits.get(waitKey) : now();
      reprocessWaits.set(waitKey, since);
      if (now() - since < TAX_WAIT_MS) return { success: false, retry: true, errorMsg: waitText(errorMsg) };
      reprocessWaits.delete(waitKey);
      const own = reprocessor.pending(corpID);
      if (own && own.tripRef === key) await dropReprocessing(corpID);
      noteReprocess(corpID, station, `${waitText(errorMsg)}; the member waited 30 minutes and flew home`);
      return { success: false, errorMsg: waitText(errorMsg) };
    }
    noteReprocess(corpID, station, errorMsg);
    return { success: false, errorMsg };
  }

  if (reprocessOnQueue) {
    queue.consumer({
      type: REPROCESS_TYPE,
      roles: [],
      kind: REPROCESS_TYPE,
      ownForAll: true,
      hold: reprocessHold,
      fit: fitReprocess,
      start: startReprocess,
      finished: reprocessFinished,
    });
    if (workTrips && typeof workTrips.handle === "function") workTrips.handle(REPROCESS_TYPE, tripReprocess);
    if (typeof ledger.registerSource === "function" && typeof reprocessor.active === "function") {
      ledger.registerSource("reprocessing", (corpID) => reprocessor.active(corpID), [REPROCESS_TYPE]);
    }
  }

  // One pass for a corp. Never throws:
  //   1. every claim moves on (install, or a delivered job is settled);
  //   2. finished orders close, the other corp work advances and publishes,
  //      the planner publishes;
  //   3. one dispatcher pass hands out every type of order;
  //   4. ore reprocessed for a waiting batch makes it ready: published and
  //      handed out again;
  //   5. project hand-ins, surplus sales, and the work that follows the pass.
  // One pass of member reads (readMembers.during): each member's
  // skills are settled once for the pass, not once per read.
  async function tick(corporationID) {
    return typeof readMembers.during === "function" ? readMembers.during(() => tickNow(corporationID)) : tickNow(corporationID);
  }

  // ---- adoption of corp jobs no claim holds (go1q 36 F2) ----

  // A job activity as the claim kind the labels and the wage text expect.
  const ADOPT_KINDS = {
    [ACTIVITY_MANUFACTURING]: "manufacture",
    [ACTIVITY_COPYING]: "copy",
    [ACTIVITY_INVENTION]: "invention",
    [ACTIVITY_RESEARCH_MATERIAL]: "research-me",
    [ACTIVITY_RESEARCH_TIME]: "research-te",
  };

  // A corp job that no claim holds (the install settlement completed after the
  // worker dropped its claim) has no deliver order: deliver orders are built
  // from claims (deliverOrders). Adopt it as a claim at "installed", so the
  // normal delivery, wage and slot release happen. Only jobs installed by a
  // current member: player installs and members who have left stay untouched
  // (manual delivery), and no project credit is invented (the project ids were
  // lost with the old claim).
  function adoptOrphanJobs(corporationID) {
    const listOwned = industry().listJobsByOwner;
    if (typeof listOwned !== "function") return 0;
    let jobs = [];
    try {
      jobs = listOwned.call(industry(), corporationID, false) || [];
    } catch (error) {
      warn(`corp=${corporationID} jobs unreadable for adoption: ${error.message}`);
      return 0;
    }
    if (!jobs.length) return 0;
    const members = new Set((readMembers(corporationID) || []).map((member) => toPositiveInt(member.memberID, 0)));
    const claims = reservations.list(corporationID);
    const claimedJobs = new Set(claims.map((entry) => toPositiveInt(entry.jobID, 0)).filter(Boolean));
    const claimedBlueprints = new Set(claims.map((entry) => toPositiveInt(entry.blueprintItemID, 0)).filter(Boolean));
    let adopted = 0;
    for (const job of jobs) {
      const jobID = toPositiveInt(job && job.jobID, 0);
      const blueprintItemID = toPositiveInt(job && job.blueprintID, 0);
      const installerID = toPositiveInt(job && job.installerID, 0);
      const status = Number(job && job.status) || 0;
      if (!jobID || !blueprintItemID || !installerID || status >= STATUS_COMPLETED) continue;
      if (!members.has(installerID)) continue;
      if (claimedJobs.has(jobID) || claimedBlueprints.has(blueprintItemID)) continue;
      const activityID = toPositiveInt(job.activityID, ACTIVITY_MANUFACTURING);
      const blueprintTypeID = toPositiveInt(job.blueprintTypeID, 0);
      const licensedRuns = toPositiveInt(job.licensedRuns, 0);
      const stationID = toPositiveInt(job.stationID, 0);
      const result = reservations.adopt({
        corporationID,
        entry: {
          key: `adopt:${jobID}`,
          nodeKey: `adopt:${jobID}`,
          kind: ADOPT_KINDS[activityID] || "manufacture",
          activityID,
          typeID: toPositiveInt(job.productTypeID, 0) || blueprintTypeID,
          runs: toPositiveInt(job.runs, 1),
          ...(licensedRuns ? { licensedRuns } : {}),
          blueprintItemID,
          ...(blueprintTypeID ? { blueprintTypeID } : {}),
          ...(stationID ? { stationID } : {}),
          jobID,
          memberID: installerID,
        },
      });
      if (result.success) {
        adopted += 1;
        if (log && typeof log.info === "function") {
          log.info(`[jobs] corp=${corporationID} job ${jobID} adopted: a corp job no claim held; it will be delivered`);
        }
      } else if (result.errorMsg !== "JOB_ALREADY_CLAIMED") {
        warn(`corp=${corporationID} job ${jobID} not adopted: ${result.errorMsg}`);
      }
    }
    return adopted;
  }

  async function tickNow(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || busy.has(corpID) || !standIn.available) return { advanced: 0, claimed: 0 };
    busy.add(corpID);
    let advanced = 0;
    let claimed = 0;
    const run = async (work) => {
      try {
        await work.tick(corpID);
      } catch (error) {
        warn(`corp=${corpID} corp work failed: ${error.message}`);
      }
    };
    try {
      // The ledger and the stage records agree again (a restart, a lost write).
      if (typeof ledger.reconcile === "function") ledger.reconcile(corpID);
      await retryWages(corpID);
      // A corp job its settlement installed with no claim left (go1q 36 F2):
      // adopt it before the claims advance so its deliver order goes out now.
      adoptOrphanJobs(corpID);
      for (const reservation of reservations.list(corpID)) {
        try {
          await advance(corpID, reservation);
          advanced += 1;
        } catch (error) {
          warn(`corp=${corpID} batch ${reservation.key} stage failed: ${error.message}`);
        }
      }
      // Orders whose work is done close first: work listed again is new work.
      queue.settle(corpID);
      for (const work of producers) await run(work);
      const handOut = async () => {
        // This corp's per-pass reads start afresh.
        for (const key of [...slotCache.keys()]) if (key.startsWith(`${corpID}:`)) slotCache.delete(key);
        for (const key of [...loadCache.keys()]) if (key.startsWith(`${corpID}:`)) loadCache.delete(key);
        await learnSaleBids(corpID);
        try {
          await publishWork(corpID);
        } catch (error) {
          warn(`corp=${corpID} industry orders not published: ${error.message}`);
        }
        if (reprocessOnQueue) {
          try {
            publishReprocessing(corpID);
          } catch (error) {
            warn(`corp=${corpID} reprocessing orders not published: ${error.message}`);
          }
        }
        const result = await queue.dispatch(corpID);
        claimed += (result.assigned || []).filter((entry) => /^(batch|filler):/.test(entry.orderID)).length;
      };
      reprocessedNow.delete(corpID);
      // W1 (R34 W-c): at the owed-wage cap no new work is handed out for the corp until its wages are settled (nothing is deleted, nothing new is debited).
      const wageBacklog = Boolean(wages && typeof wages.backlogged === "function" && wages.backlogged(corpID));
      if (wageBacklog) owedWageNote(corpID, "backlog");
      else await handOut();
      // Minerals made for a waiting batch (here, or in place by the
      // dispatcher): it is ready now, so hand out again.
      const resumed = await reprocess(corpID);
      if ((resumed || reprocessedNow.delete(corpID)) && !wageBacklog) await handOut();
      // Delivered manufacturing intents do not need a courier or an office.
      if (projectProgress && typeof projectProgress.resumeManufactured === "function") {
        try { projectProgress.resumeManufactured(corpID); }
        catch (error) { warn(`corp=${corpID} manufacturing progress retry failed: ${error.message}`); }
      }
      // Deliver item projects: a member hands in what the corp has of them.
      if (projectProgress) {
        const members = readMembers(corpID) || [];
        // an online member hands in (none online: next pass).
        const online = members.filter((member) => available(member.memberID));
        const courier = online.find((member) => member.career === "industrialist") || online[0];
        if (courier) {
          try {
            projectProgress.resumeDeliveries(corpID);
            projectProgress.deliverForProjects({ corporationID: corpID, characterID: courier.memberID });
          } catch (error) {
            warn(`corp=${corpID} project deliveries failed: ${error.message}`);
          }
        }
      }
      // Below the CEO's wallet floor: sell what the plans do not need.
      if (surplus) {
        try {
          await surplus.tick(corpID);
        } catch (error) {
          warn(`corp=${corpID} surplus sale failed: ${error.message}`);
        }
      }
      for (const work of afterDispatch) await run(work);
    } catch (error) {
      warn(`corp=${corpID} work pass failed: ${error.message}`);
    } finally {
      busy.delete(corpID);
    }
    return { advanced, claimed };
  }

  // What a member is doing for the corp, for its idle-work note, or null.
  function describeMember(corporationID, memberID) {
    const held = reservations.heldBy(corporationID, memberID);
    // A running job does not hold the member: what it is doing now comes first.
    if (!occupies(held)) {
      const other = describeOtherWork(corporationID, memberID);
      if (other || !held) return other || null;
    }
    const name = typeName(held.typeID);
    const activityID = toPositiveInt(held.activityID, ACTIVITY_MANUFACTURING);
    const what = activityID === ACTIVITY_RESEARCH_MATERIAL ? `researching ME on the ${name} blueprint`
      : activityID === ACTIVITY_RESEARCH_TIME ? `researching TE on the ${name} blueprint`
        : activityID === ACTIVITY_COPYING ? `copying the ${name} blueprint`
          : activityID === ACTIVITY_INVENTION ? `inventing ${name} blueprints`
          : `${held.stage === "installed" ? "building" : "starting"} ${held.runs} x ${name}${held.kind === "sale" ? " to sell" : ""}`;
    return `${what} for the corp`;
  }

  // ---- the timer: every corp with members, every intervalMs ----
  const intervalMs = toPositiveInt(deps.intervalMs, 60_000);
  const listCorporationIDs = typeof deps.listCorporationIDs === "function" ? deps.listCorporationIDs : () => [];
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  let timer = null;

  // The corps to work, each once.
  function corpIDs() {
    let ids = [];
    try {
      ids = listCorporationIDs() || [];
    } catch (error) {
      warn(`corporation list unreadable: ${error.message}`);
    }
    return [...new Set(ids.map((value) => toPositiveInt(value, 0)).filter(Boolean))];
  }

  async function tickAll() {
    // The synchronous head of each corp's tick runs under a ledger marker (N1 r2): the stall watchdog names it.
    for (const id of corpIDs()) await require("../../../utils/mainThreadBlockLedger").measurePhase("playerCorp.industryWorker", "tick", () => tick(id));
  }

  // A pass is running (between its timer and its end): a stop and a start
  // meanwhile arm nothing; the pass arms the next one when it is done, so
  // there is only ever one timer.
  let passing = false;
  function schedule() {
    timer = setTimer(require("../../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.industryWorker", () => {
      timer = null;
      passing = true;
      tickAll().finally(() => {
        passing = false;
        if (started && !timer) schedule();
      });
    }), intervalMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  let started = false;
  function start() {
    if (started) return;
    started = true;
    // Records saved before the ledger existed (or a restart) are held again
    // at once, not only from the first pass on.
    // reconcile never throws.
    if (typeof ledger.reconcile === "function") for (const id of corpIDs()) ledger.reconcile(id);
    if (!timer && !passing) schedule();
  }

  function stop() {
    started = false;
    if (timer) clearTimer(timer);
    timer = null;
  }

  return Object.freeze({ advance, describeMember, queue, recentFailures, saleBoard, start, stats: () => ({ ...stats }), stop, tick, tickAll });
}

module.exports = {
  ACTIVITY_COPYING, ACTIVITY_INVENTION, ACTIVITY_MANUFACTURING, ACTIVITY_RESEARCH_MATERIAL, ACTIVITY_RESEARCH_TIME, CORP_WALLET_KEY,
  FAILURE_COOLDOWN_MS, LOWER_HIGH_ADJUST_MIN, TRIP_COST, blockOf, createIndustryWorker, errorText, jobSlotLimit, priorityOf,
};
