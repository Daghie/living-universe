"use strict";

const { KINDS } = require("./centerHauls");
const { priorityOf } = require("./industryWorker");
const { STALE_MS, WARN_DAYS } = require("../structures/fuel");

// The planner sees every office and sends deliveries (operation centers step
// 8a). Three ways goods move to the HQ office, all as deliveries of
// lib/jobs/centerHauls:
//
//   urgent    a plan line is short at the HQ and the type sits at another
//             office: begin() hands the planner a `remote` that covers the
//             shortage, from deliveries already on the way to the HQ first,
//             then from free stacks elsewhere; commit() creates one urgent
//             delivery per (source office, kind). The planner then never
//             builds, buys or mines what a Hauler is bringing.
//   normal    sync(): the free stacks of one kind at an office fill a whole
//             Hauler load (the biggest hold a Hauler pilot of the corp has
//             for that kind): one delivery, at most MAX_NORMAL open per
//             (office, kind).
//   leftover  sync(): stacks smaller than a load move only once they have
//             sat for about STACK_WAIT_MS ("I'm afraid this might lock our
//             haulers"): one leftover delivery per (office, kind),
//             first-seen times in /stackSeen/<corp>.
//
// Step 8b adds three things:
//
//   supply    sync(): a base office whose Consumables stock of a charge is
//             below that base's own ammo target (lib/jobs/ammoUse
//             targetsByStation) gets one normal delivery per kind from the
//             HQ office, from what the HQ holds above the HQ's own target,
//             landing in the Consumables division. At most one open supply
//             delivery per (office, kind). The charges a base keeps up to its
//             target are not sent back to the HQ as leftovers.
//   decommission  sync(): every free stack of a decommissioned center's office
//             moves to the HQ in normal deliveries (no full-load or 48 h
//             rule, MAX_NORMAL open per kind); emptiedOffices() names the
//             ones with nothing left to haul, for the CEO notice.
//   bottleneck  bottleneck(): the median wait for a Hauler has been over an
//             hour and 25% above the day before for BOTTLENECK_REFRESHES
//             refreshes running (data only; step 10 shows it).
//
// Step 11a adds the manufacturing hubs' stock on site (industry centers). A
// non-HQ manufacturing hub keeps in its Industry division what its batches use:
// the last seven days of use per type (lib/jobs/industryUse) or what the open
// batches there need, whichever is more; the planner never pulls that back to
// the HQ. Then, from sync(corp, { jobs }) (the job board's batches):
//
//   buffer    a hub short of a type's seven-day use gets a normal delivery
//             per (source, kind) from the offices holding that type above
//             their own keep (the HQ or another hub), a full Hauler load, or
//             the whole shortfall once it has been short for STACK_WAIT_MS;
//             at most one open buffer delivery per (hub, kind).
//   batch     a waiting batch short of an input at its own station gets an
//             urgent delivery of the shortage from where it is free, unless
//             deliveries on the way to that station already cover it.
//
// Both land in the Industry division of the destination (division
// "industry"). The planner's stock for plans includes the hubs' stock, so
// begin() does not offer the hubs' stacks to the HQ either.
//
// Step 11b sends the volume, leftover and decommission deliveries where the
// goods belong (lib/centers/routing destinationFor): ore to the nearest
// refining hub (ore already at one stays), minerals to the manufacturing hub
// with the largest open need, salvage to the nearest manufacturing hub,
// datacores to the nearest research hub, and what surplusSales would sell, or
// a sale job's products built away from a trade hub, to the nearest trade hub
// (reason "for sale", the HQ's own stock included), all
// else to the HQ. With no such center set every destination is the HQ.
//
// Player structures S3 adds, for the corp's structure centers (lib/structures/fuel):
//
//   fuel      sync(): a structure office keeps in its Industry division seven
//             days of fuel blocks plus what its fuel bay lacks of thirty days
//             (never hauled back); a bay below thirty days is loaded from that
//             division once per refresh; a short office gets a normal delivery
//             of blocks (one open per office) from the offices with spare, a
//             full Hauler load, or sooner once it has been short for 48 hours
//             or the structure has under 7 days of fuel left. fuelView() is
//             what the planner plans blocks from; fuelNotices() the CEO's
//             CENTER_FUEL_LOW notice (under 7 days left and the refuel stuck).
//   reinforced  no new delivery goes to a reinforced structure and the ones
//             not yet taken by a Hauler are cancelled; the ones already flying
//             land there (there is no redirect). A delivery whose office is
//             gone (a destroyed or unanchored structure), or one to a
//             structure being unanchored, is cancelled unless it is already
//             unloading; nothing new goes to the latter either.
//
// Work queue phase 2 (P2-2b) adds the kit:
//
//   kit       sync(corp, { shipOrders }): for each ship order the planner calls
//             ready, the kit comes together at the office that holds its hull
//             (a refit: where the refit is made; never a decommissioned
//             office). What that office lacks of modules,
//             charges, drones and cargo is brought from free stacks at the other
//             offices, one delivery per (source office, kind), reason
//             "kit: <member>'s <hull>". Priority as the order's work has it
//             (priorityOf of lib/jobs/industryWorker: urgent for a member with
//             no ship, high otherwise, an upgrade or second ship a little lower).
//             No new one while one is open for the order; the stacks the kit
//             holds or draws are not sent to the HQ as leftovers, supplied to
//             a base or sent to a batch while the order stands; it draws
//             nothing a base, hub or structure keeps, nor another kit's.
//
// Corp selling v2, V-3: the trade division is sale-only. Its stacks
// (corpStock.readAll marks them `trade`) never cover a plan, never go to the
// HQ as volume or leftover loads, never supply a base, hub, batch, structure
// or kit. They move only for sale (to a trade hub) or out of a decommissioned
// office, and such a delivery names the trade division, so they land in the
// trade division at the destination. Nothing in it is moved for anything else.
//
// Items an open delivery has
// claimed (corpStock.readAll marks them) are never offered twice. Stacks
// inside containers are not hauled in this step.

const MAX_OFFICES = 20;
const MAX_NORMAL = 3;
const STACK_WAIT_MS = 48 * 60 * 60 * 1000;
const SUPPLY_REASON = "supply";
const BUFFER_REASON = "buffer";
const SALE_REASON = "for sale";
const FUEL_REASON = "fuel";
const KIT_REASON = "kit";
const HOUR_MS = 60 * 60 * 1000;
const BOTTLENECK_MIN_MS = 60 * 60 * 1000;
const BOTTLENECK_RISE = 1.25;
const BOTTLENECK_REFRESHES = 3;
const OFF_TEXT = "Deliveries are off: no Hauler service is running";
const NO_HQ_TEXT = "Deliveries are off: the corporation has no office at its headquarters";
const NO_HAULER_TEXT = "Deliveries are off: the corporation has no Hauler pilot with a hull";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A stack of the trade division (V-3): sale goods, kept apart.
const isTrade = (stack) => Boolean(stack && stack.trade);

function createPlannerDeliveries(deps = {}) {
  const { corpStock, repo, table } = deps;
  if (!corpStock || typeof corpStock.readAll !== "function") throw new TypeError("createPlannerDeliveries requires corpStock");
  // Missing when the corp has no stand-in sessions: the planner then says so.
  const centerHauls = deps.centerHauls || null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // Step 8b, all optional: operationCenters (of(corpID) -> { centers }), the
  // per-base ammo targets (corpID -> { [stationID]: [{ typeID, quantity }] }),
  // and the Consumables division's item flag (corpID -> flagID).
  const centers = deps.centers && typeof deps.centers.of === "function" ? deps.centers : null;
  const ammoByStation = typeof deps.ammoByStation === "function" ? deps.ammoByStation : null;
  const consumablesFlag = typeof deps.consumablesFlag === "function" ? deps.consumablesFlag : null;
  // Step 11a, all optional: hubsOf(corpID, role) -> [{ stationID, isHQ }],
  // the Industry division's item flag, and the seven-day use per station
  // (corpID -> { [stationID]: [{ typeID, quantity }] }). Without them no hub
  // keeps a buffer and nothing is delivered for a batch.
  const hubsOf = typeof deps.hubsOf === "function" ? deps.hubsOf : null;
  const industryFlag = typeof deps.industryFlag === "function" ? deps.industryFlag : null;
  const industryByStation = typeof deps.industryByStation === "function" ? deps.industryByStation : null;
  // Step 11b, all optional: routing (lib/centers/routing), saleItems(corpID,
  // stationID, stacks) -> Map of itemID -> quantity that office holds which
  // surplusSales would sell now or a sale job built there left for a trade
  // hub (a Set of itemIDs: whole stacks), and
  // isDatacore(typeID). Without routing everything goes to the HQ.
  const routing = deps.routing && typeof deps.routing.destinationFor === "function" ? deps.routing : null;
  const saleItems = typeof deps.saleItems === "function" ? deps.saleItems : null;
  // Optional (S-5): reprocessItems(corpID, stationID) -> Set of itemIDs, moon
  // ore for sale that goes to the refining hub (also from the HQ).
  const reprocessItems = typeof deps.reprocessItems === "function" ? deps.reprocessItems : null;
  const isDatacore = typeof deps.isDatacore === "function" ? deps.isDatacore : () => false;

  // Work queue phase 2 (P2-2b), optional: the kit taker's view of a ready ship
  // order (a planner row: { characterID, goalID, memberName, typeName,
  // orderKind, grounded }). officeOf(corporationID, row) -> { officeID } | null
  // (where the kit comes together), requiredOf(corporationID, row) -> [{
  // typeID, quantity }] (the whole kit), ownAt(corporationID, row, officeID)
  // -> [{ typeID, quantity }] (what of it the member brings itself there: its
  // loose items, a refit's ship). The corp stock is counted here, so a stack
  // claimed by a delivery, kept by a base or held for another kit is not
  // counted twice. Without it no kit is brought.
  const kitsView = deps.kits && typeof deps.kits.officeOf === "function" && typeof deps.kits.requiredOf === "function" && typeof deps.kits.ownAt === "function"
    ? deps.kits : null;
  // kitFlags(corpID) -> the division flags the kit taker takes from (Assets and
  // Consumables): only stacks in them are kept for or brought to a kit, so a
  // division the CEO keeps for itself is never hauled into one. Optional.
  const kitFlagsOf = typeof deps.kitFlags === "function" ? deps.kitFlags : null;

  // Player structures S3, optional: lib/structures/fuel.
  const fuel = deps.fuel && typeof deps.fuel.structures === "function" && typeof deps.fuel.available === "function" && deps.fuel.available() ? deps.fuel : null;

  function warn(message) {
    if (log) log.warn(`[plannerDeliveries] ${message}`);
  }

  // corpID -> Set of officeIDs of reinforced structures (set by sync()): no
  // new delivery goes to them.
  const blockedBy = new Map();

  // The last stock read of each corp, kept for otherOffices() so a refresh
  // reads the offices once (begin() and sync() read; the planner asks after).
  const lastRead = new Map();

  const seenPath = (corpID) => `/stackSeen/${corpID}`;

  function readSeen(corpID, path = seenPath(corpID)) {
    if (!repo) return {};
    const result = repo.read(table, path);
    return result && result.success && result.data && result.data.entries ? { ...result.data.entries } : {};
  }

  function create(corpID, delivery) {
    if ((blockedBy.get(corpID) || new Set()).has(Number(delivery.toOfficeID))) return null;
    let result = null;
    try {
      result = centerHauls.create(corpID, delivery);
    } catch (error) {
      result = { success: false, errorMsg: error.message };
    }
    if (!result || result.success !== true) {
      warn(`corp=${corpID} ${delivery.priority} delivery of ${delivery.kind} from office ${delivery.fromOfficeID} not created: ${(result && result.errorMsg) || "refused"}`);
      return null;
    }
    return result.data;
  }

  // What the planner may use from the other offices for one refresh. Returns
  // { off: text } when deliveries cannot run, else
  //   { has(typeID), cover(typeID, wanted, label), commit() }.
  // cover takes up to `wanted` of the type from deliveries already on the way
  // to the HQ office, then from free stacks at other offices, and answers
  // { qty, parts: [{ qty, stationID }] }; the stacks it takes are held in
  // memory and become urgent deliveries at commit().
  function begin(corporationID) {
    if (!centerHauls) return { off: OFF_TEXT };
    const corpID = toPositiveInt(corporationID, 0);
    const all = corpStock.readAll(corpID);
    lastRead.set(corpID, all);
    const hq = all.offices.find((office) => office.isHQ);
    if (!hq) return { off: NO_HQ_TEXT };
    // Nobody would fly an urgent delivery: covering would only stop the plan
    // from building what never comes.
    if (!centerHauls.fullLoad(corpID, KINDS[0], []).haulers) return { off: NO_HAULER_TEXT };
    const stationOf = new Map(all.offices.map((office) => [office.officeID, office.stationID]));
    // The charges a base keeps (step 8b) are not pulled back to the HQ either.
    const context = keepContextOf(corpID);

    const free = new Map(); // typeID -> [{ office, stack, left }]
    for (const office of all.offices) {
      // A manufacturing hub's stock is already counted by the plans (step 11a).
      if (office.isHQ || context.industry.hubs.has(office.stationID)) continue;
      const kept = keptAt(office, context);
      for (const stack of office.stacks) {
        const left = stack.quantity - stack.claimed - (kept.get(stack.itemID) || 0);
        // Sale goods (V-3) never cover a plan.
        if (!KINDS.includes(stack.kind) || !(left > 0) || isTrade(stack)) continue;
        // Step 11b: ore at a refining hub stays there.
        if (stack.kind === "ore" && context.industry.refining.has(office.stationID)) continue;
        const list = free.get(stack.typeID) || [];
        list.push({ office, stack, left });
        free.set(stack.typeID, list);
      }
    }
    for (const list of free.values()) {
      list.sort((a, b) => (b.left - a.left) || (a.office.officeID - b.office.officeID) || (a.stack.itemID - b.stack.itemID));
    }
    // On its way to the HQ office already (any priority): what is carried,
    // less what unloading has moved, or the lines of a waiting delivery.
    const transit = new Map(); // typeID -> [{ fromOfficeID, qty }]
    for (const delivery of centerHauls.open(corpID)) {
      if (Number(delivery.toOfficeID) !== hq.officeID) continue;
      const moved = delivery.moved || {};
      for (const line of (Array.isArray(delivery.carried) ? delivery.carried : delivery.lines) || []) {
        const typeID = toPositiveInt(line && line.typeID, 0);
        const qty = toPositiveInt(line && line.quantity, 0);
        if (!typeID || !qty || moved[line.itemID]) continue;
        const list = transit.get(typeID) || [];
        list.push({ fromOfficeID: Number(delivery.fromOfficeID), qty });
        transit.set(typeID, list);
      }
    }
    const wants = new Map(); // `${officeID}:${kind}` -> { officeID, kind, lines: Map, labels: Set }

    function has(typeID) {
      return (transit.get(typeID) || []).some((entry) => entry.qty > 0) || (free.get(typeID) || []).some((entry) => entry.left > 0);
    }

    function cover(typeID, wanted, label) {
      let left = toPositiveInt(wanted, 0);
      const parts = [];
      const add = (qty, stationID) => {
        const part = parts.find((entry) => entry.stationID === stationID);
        if (part) part.qty += qty;
        else parts.push({ qty, stationID });
      };
      for (const entry of transit.get(typeID) || []) {
        const take = Math.min(left, entry.qty);
        if (take <= 0) continue;
        entry.qty -= take;
        left -= take;
        add(take, stationOf.get(entry.fromOfficeID) || 0);
      }
      for (const entry of free.get(typeID) || []) {
        const take = Math.min(left, entry.left);
        if (take <= 0) continue;
        entry.left -= take;
        left -= take;
        const key = `${entry.office.officeID}:${entry.stack.kind}`;
        const want = wants.get(key) || { officeID: entry.office.officeID, kind: entry.stack.kind, lines: new Map(), labels: new Set() };
        const line = want.lines.get(entry.stack.itemID) || { itemID: entry.stack.itemID, typeID, quantity: 0 };
        line.quantity += take;
        want.lines.set(entry.stack.itemID, line);
        if (label) want.labels.add(label);
        wants.set(key, want);
        add(take, entry.office.stationID);
      }
      return { qty: toPositiveInt(wanted, 0) - left, parts };
    }

    function commit() {
      for (const want of wants.values()) {
        const labels = [...want.labels];
        create(corpID, {
          kind: want.kind, priority: "urgent", fromOfficeID: want.officeID, toOfficeID: hq.officeID, lines: [...want.lines.values()],
          reason: labels.length ? `for ${labels.join(", ")}` : "plan is short",
        });
      }
    }

    return { has, cover, commit };
  }

  // Station IDs of decommissioned non-HQ centers, with their rows.
  function centerList(corpID) {
    if (!centers) return [];
    try {
      return centers.of(corpID).centers;
    } catch (error) {
      warn(`centers unreadable corp=${corpID}: ${error.message}`);
      return [];
    }
  }

  function decommissionedCenters(corpID) {
    return centerList(corpID).filter((center) => !center.isHQ && center.decommissioned);
  }

  function targetsOf(corpID) {
    if (!ammoByStation) return {};
    try {
      return ammoByStation(corpID) || {};
    } catch (error) {
      warn(`ammo targets unreadable corp=${corpID}: ${error.message}`);
      return {};
    }
  }

  const targetMap = (list) => new Map((list || []).map((line) => [toPositiveInt(line.typeID, 0), toPositiveInt(line.quantity, 0)]));

  // What sync() and begin() need to know which charges a base keeps:
  // { decommissioned: Set<stationID>, byStation, flagID }.
  function keepContextOf(corpID, jobs = []) {
    let flagID = 0;
    try {
      flagID = consumablesFlag ? toPositiveInt(consumablesFlag(corpID), 0) : 0;
    } catch (error) {
      warn(`consumables division unreadable corp=${corpID}: ${error.message}`);
    }
    const decommissioned = new Set(decommissionedCenters(corpID).map((center) => center.stationID));
    return {
      decommissioned,
      byStation: flagID ? targetsOf(corpID) : {},
      flagID,
      industry: industryContextOf(corpID, jobs, decommissioned),
      fuel: fuelContextOf(corpID),
      // officeID -> Map<itemID, quantity>: what ready ship orders' kits hold or draw (set by sync()).
      kit: new Map(),
    };
  }

  // Player structures S3: { flagID (the Industry division), byStation, list }:
  // the fuel each structure office keeps. Empty without fuel info.
  function fuelContextOf(corpID) {
    const none = { flagID: 0, byStation: {}, list: [] };
    if (!fuel || !industryFlag) return none;
    try {
      const flagID = toPositiveInt(industryFlag(corpID), 0);
      if (!flagID) return none;
      const list = fuel.structures(corpID);
      return { flagID, byStation: Object.fromEntries(list.filter((entry) => entry.targets.length).map((entry) => [entry.stationID, entry.targets])), list };
    } catch (error) {
      warn(`fuel unreadable corp=${corpID}: ${error.message}`);
      return none;
    }
  }

  // Step 11a: { flagID, hubs: Set<stationID> (non-HQ manufacturing and research
  // hubs), refining: Set<stationID> (step 11b, the non-HQ refining hubs), manufacturing: Set<stationID> (the manufacturing ones), own:
  // Map<stationID, Map<typeID, quantity>> what every station keeps for its
  // own batches: its seven-day use or what the batches listed for it need,
  // use: the seven-day use as read, { [stationID]: [{ typeID, quantity }] } }.
  function industryContextOf(corpID, jobs, decommissioned) {
    const none = { flagID: 0, hubs: new Set(), refining: new Set(), manufacturing: new Set(), own: new Map(), use: {} };
    if (!hubsOf || !industryFlag) return none;
    let flagID = 0;
    let hubs = [];
    let manufacturing = [];
    let refining = [];
    try {
      flagID = toPositiveInt(industryFlag(corpID), 0);
      const remote = (role) => (hubsOf(corpID, role) || []).filter((hub) => !hub.isHQ && !decommissioned.has(hub.stationID));
      manufacturing = remote("manufacturing");
      hubs = [...manufacturing, ...remote("research")];
      refining = remote("refining");
    } catch (error) {
      warn(`industry hubs unreadable corp=${corpID}: ${error.message}`);
      return none;
    }
    // A refining hub alone keeps nothing, but the batches' urgent deliveries still run.
    if (!flagID || !(hubs.length || refining.length)) return none;
    const own = new Map();
    const keep = (stationID, typeID, quantity) => {
      if (!stationID || !typeID || !(quantity > 0)) return;
      const map = own.get(stationID) || new Map();
      map.set(typeID, Math.max(map.get(typeID) || 0, quantity));
      own.set(stationID, map);
    };
    let use = {};
    try {
      use = industryByStation ? industryByStation(corpID) || {} : {};
    } catch (error) {
      warn(`industry use unreadable corp=${corpID}: ${error.message}`);
    }
    for (const [stationID, lines] of Object.entries(use)) {
      for (const line of lines || []) keep(toPositiveInt(stationID, 0), toPositiveInt(line.typeID, 0), toPositiveInt(line.quantity, 0));
    }
    const needs = new Map(); // stationID -> Map<typeID, quantity> of the open batches
    for (const job of jobs || []) {
      const stationID = toPositiveInt(job && job.stationID, 0);
      if (!stationID) continue;
      const map = needs.get(stationID) || new Map();
      for (const line of job.inputs || []) map.set(toPositiveInt(line.typeID, 0), (map.get(toPositiveInt(line.typeID, 0)) || 0) + toPositiveInt(line.quantity, 0));
      needs.set(stationID, map);
    }
    for (const [stationID, map] of needs) for (const [typeID, quantity] of map) keep(stationID, typeID, quantity);
    return { flagID, hubs: new Set(hubs.map((hub) => hub.stationID)), refining: new Set(refining.map((hub) => hub.stationID)), manufacturing: new Set(manufacturing.map((hub) => hub.stationID)), own, use };
  }

  // A base keeps the Consumables charges it is supplied, up to its own ammo
  // target: itemID -> the unclaimed quantity kept. Nothing at the HQ or at a
  // decommissioned office.
  function keptAt(office, context) {
    const kept = new Map();
    // A ready ship order's kit stays (and is drawn from) where it is, at any office.
    for (const [itemID, amount] of context.kit.get(office.officeID) || []) if (amount > 0) kept.set(itemID, amount);
    if (office.isHQ || context.decommissioned.has(office.stationID)) return kept;
    const hold = (flagID, target, onlyItems) => {
      const keep = new Map(target);
      if (!keep.size || !flagID) return;
      for (const stack of office.stacks) {
        if ((onlyItems && stack.kind !== "items") || stack.flagID !== flagID) continue;
        const amount = Math.min(stack.quantity - stack.claimed, keep.get(stack.typeID) || 0);
        if (!(amount > 0)) continue;
        kept.set(stack.itemID, (kept.get(stack.itemID) || 0) + amount);
        keep.set(stack.typeID, keep.get(stack.typeID) - amount);
      }
    };
    if (context.flagID) hold(context.flagID, targetMap(context.byStation[office.stationID]), true);
    // Step 11a: a manufacturing hub keeps what its batches use.
    const industry = context.industry;
    if (industry && industry.hubs.has(office.stationID)) hold(industry.flagID, industry.own.get(office.stationID) || new Map(), false);
    // Player structures S3: a structure keeps its fuel blocks (Industry division).
    const fuelKeep = context.fuel && context.fuel.flagID ? new Map(targetMap(context.fuel.byStation[office.stationID])) : null;
    if (fuelKeep && fuelKeep.size) {
      for (const stack of office.stacks) {
        if (stack.flagID !== context.fuel.flagID) continue;
        const amount = Math.min(stack.quantity - stack.claimed - (kept.get(stack.itemID) || 0), fuelKeep.get(stack.typeID) || 0);
        if (!(amount > 0)) continue;
        kept.set(stack.itemID, (kept.get(stack.itemID) || 0) + amount);
        fuelKeep.set(stack.typeID, fuelKeep.get(stack.typeID) - amount);
      }
    }
    return kept;
  }

  // Supply deliveries (step 8b): one per (base office, kind), from the HQ's
  // spare charges. `spare` and `free` carry what earlier bases this pass took.
  function supplyBases(corpID, all, hq, open, skipStations, byStation, flagID, kit = new Map()) {
    // What a ready ship order's kit holds (P2-2b) is neither spare nor a base's ammo.
    const kitHeld = (office, stack) => (kit.get(office.officeID) || new Map()).get(stack.itemID) || 0;
    const spare = new Map(); // itemID -> unclaimed quantity still free at the HQ
    const hqTarget = targetMap(byStation[hq.stationID]);
    const hqHave = new Map();
    for (const stack of hq.stacks) {
      if (stack.flagID !== flagID || !KINDS.includes(stack.kind)) continue;
      const left = stack.quantity - stack.claimed - kitHeld(hq, stack);
      if (!(left > 0)) continue;
      spare.set(stack.itemID, left);
      hqHave.set(stack.typeID, (hqHave.get(stack.typeID) || 0) + left);
    }
    // Free above the HQ's own target, by type.
    const free = new Map([...hqHave].map(([typeID, have]) => [typeID, Math.max(0, have - (hqTarget.get(typeID) || 0))]));
    for (const office of all.offices) {
      if (office.isHQ || skipStations.has(office.stationID)) continue;
      const target = targetMap(byStation[office.stationID]);
      if (!target.size) continue;
      const have = new Map();
      for (const stack of office.stacks) {
        if (stack.flagID !== flagID) continue;
        have.set(stack.typeID, (have.get(stack.typeID) || 0) + Math.max(0, stack.quantity - stack.claimed - kitHeld(office, stack)));
      }
      // A kind with a supply already open here takes nothing this pass, so the
      // HQ's spare stays free for the other bases.
      const waiting = new Set(open
        .filter((delivery) => Number(delivery.toOfficeID) === office.officeID && String(delivery.reason || "").startsWith(SUPPLY_REASON))
        .map((delivery) => delivery.kind));
      const wants = new Map(); // kind -> lines
      for (const [typeID, wanted] of [...target].sort((a, b) => a[0] - b[0])) {
        let short = Math.min(wanted - (have.get(typeID) || 0), free.get(typeID) || 0);
        if (!(short > 0)) continue;
        for (const stack of hq.stacks) {
          if (!(short > 0)) break;
          if (stack.typeID !== typeID || !spare.get(stack.itemID) || waiting.has(stack.kind)) continue;
          const take = Math.min(short, spare.get(stack.itemID));
          const lines = wants.get(stack.kind) || [];
          lines.push({ itemID: stack.itemID, typeID, quantity: take });
          wants.set(stack.kind, lines);
          spare.set(stack.itemID, spare.get(stack.itemID) - take);
          free.set(typeID, free.get(typeID) - take);
          short -= take;
        }
      }
      for (const [kind, lines] of wants) {
        // The charges the base has none of: the queue works these first.
        const emptyTypes = [...new Set(lines.map((line) => line.typeID))].filter((typeID) => !(have.get(typeID) > 0)).sort((a, b) => a - b);
        create(corpID, {
          kind, priority: "normal", fromOfficeID: hq.officeID, toOfficeID: office.officeID, lines, division: "consumables",
          reason: `${SUPPLY_REASON}: ammo for the base`, emptyTypes,
        });
      }
    }
  }

  // Player structures S3: the deliveries that cannot go on. One whose office is
  // gone (a destroyed or unanchored structure, a rental that ended), one to a
  // structure being unanchored (its office is still there), or one not yet
  // taken by a Hauler towards a reinforced structure is cancelled (not one
  // that is unloading); the ones already flying towards a reinforced structure
  // land there. Sets the offices no new delivery may go to. Answers the open
  // deliveries that are left.
  function settleOpenDeliveries(corpID, all) {
    const stationOfficeIDs = new Map(all.offices.map((office) => [office.stationID, office.officeID]));
    const list = centerList(corpID);
    const held = new Set(list.filter((center) => center.isStructure && center.reinforced && !center.isHQ && !center.lost)
      .map((center) => stationOfficeIDs.get(center.stationID)).filter(Boolean));
    // An unanchoring structure still has its office: nothing more goes there.
    const lostOffices = new Set(list.filter((center) => center.isStructure && center.structureLoss && !center.isHQ)
      .map((center) => stationOfficeIDs.get(center.stationID)).filter(Boolean));
    blockedBy.set(corpID, new Set([...held, ...lostOffices]));
    const open = centerHauls.open(corpID);
    if (typeof centerHauls.cancel !== "function") return open;
    const present = new Set(all.offices.map((office) => office.officeID));
    let cancelled = 0;
    for (const delivery of open) {
      const gone = !present.has(Number(delivery.fromOfficeID)) || !present.has(Number(delivery.toOfficeID));
      const towardsHeld = delivery.stage === "waiting" && held.has(Number(delivery.toOfficeID));
      const towardsLost = lostOffices.has(Number(delivery.toOfficeID));
      if (!gone && !towardsHeld && !towardsLost) continue;
      let result = null;
      try {
        result = centerHauls.cancel(corpID, delivery.deliveryID);
      } catch (error) {
        result = { success: false, errorMsg: error.message };
      }
      if (result && result.success) cancelled += 1;
      else if (!result || result.errorMsg !== "CENTER_HAUL_UNLOADING") warn(`corp=${corpID} delivery ${delivery.deliveryID} not cancelled: ${(result && result.errorMsg) || "refused"}`);
    }
    return cancelled ? centerHauls.open(corpID) : open;
  }

  // Volume and small-stack deliveries (normal and leftover priority). Answers
  // { off: text } when deliveries cannot run, else null. Throws on an
  // unreadable stock (the planner catches it); idempotent for an unchanged
  // situation.
  function sync(corporationID, options = {}) {
    if (!centerHauls) return { off: OFF_TEXT };
    const corpID = toPositiveInt(corporationID, 0);
    const all = corpStock.readAll(corpID);
    lastRead.set(corpID, all);
    const hq = all.offices.find((office) => office.isHQ);
    if (!hq) return { off: NO_HQ_TEXT };
    const nowMs = now();
    const jobs = Array.isArray(options && options.jobs) ? options.jobs : [];
    const context = keepContextOf(corpID, jobs);
    const { decommissioned, byStation, flagID } = context;
    const open = settleOpenDeliveries(corpID, all);

    // Step 11b: per office, what surplusSales would sell now: a Map of itemID
    // -> the quantity for sale (a Set of itemIDs: whole stacks). The HQ's own
    // count only when they have a trade hub to go to.
    const forSale = new Map(); // officeID -> Map<itemID, quantity> | Set<itemID>
    if (routing && saleItems) {
      for (const office of all.offices) {
        if (decommissioned.has(office.stationID)) continue;
        try {
          const items = saleItems(corpID, office.stationID, office.stacks);
          if (items && items.size) forSale.set(office.officeID, items);
        } catch (error) {
          warn(`surplus unreadable corp=${corpID} station=${office.stationID}: ${error.message}`);
        }
      }
    }
    const toRefine = new Map(); // officeID -> Set<itemID>
    if (routing && reprocessItems) {
      for (const office of all.offices) {
        if (decommissioned.has(office.stationID)) continue;
        try {
          const items = reprocessItems(corpID, office.stationID);
          if (items && items.size) toRefine.set(office.officeID, items);
        } catch (error) {
          warn(`moon ore unreadable corp=${corpID} station=${office.stationID}: ${error.message}`);
        }
      }
    }
    // How much of a stack is for sale (only that part goes to a trade hub).
    const saleQuantity = (office, itemID) => {
      const items = forSale.get(office.officeID);
      if (!items) return 0;
      if (items instanceof Map) return Math.max(0, Number(items.get(itemID)) || 0);
      return items.has(itemID) ? Infinity : 0;
    };
    // What an office offers: its stacks, the HQ's only when for sale. A trade
    // division stack (V-3) only for sale or out of a decommissioned office.
    const offered = (office) => office.stacks.filter((stack) => {
      if (isTrade(stack)) return saleQuantity(office, stack.itemID) > 0 || (!office.isHQ && decommissioned.has(office.stationID));
      return !office.isHQ || saleQuantity(office, stack.itemID) > 0 || (toRefine.get(office.officeID) || new Set()).has(stack.itemID);
    });

    // First-seen times: one per offered stack in an office.
    const before = readSeen(corpID);
    const seen = {};
    for (const office of all.offices) {
      for (const stack of offered(office)) {
        if (!KINDS.includes(stack.kind)) continue;
        const key = `${office.officeID}:${stack.itemID}`;
        seen[key] = Number.isFinite(Number(before[key])) ? Number(before[key]) : nowMs;
      }
    }
    if (repo && JSON.stringify(seen) !== JSON.stringify(before)) repo.write(table, seenPath(corpID), { entries: seen });

    // Player structures S3: the bays are loaded and the structure offices are
    // supplied first, so the blocks they take are not hauled to the HQ as
    // plain items below (the stacks read count them as claimed).
    if (context.fuel.flagID && context.fuel.list.length) {
      // What was loaded leaves the bay's shortfall out of the targets.
      if (fuelLoadBays(corpID, all, context.fuel)) context.fuel = fuelContextOf(corpID);
      open.push(...fuelDeliveries(corpID, all, context, nowMs));
    }

    // Work queue phase 2: the ready ship orders' kits come together at one office.
    if (kitsView && Array.isArray(options && options.shipOrders) && options.shipOrders.length) {
      open.push(...kitDeliveries(corpID, all, context, options.shipOrders, open));
    }

    const officeAt = new Map(all.offices.map((office) => [office.stationID, office]));
    // The office a stack goes to: the HQ's unless routing says otherwise;
    // null when it stays where it is.
    const destinationOf = (office, kind, stack, sale) => {
      if (!routing) return hq;
      const station = routing.destinationFor(corpID, kind, office, {
        jobs, typeID: stack.typeID, forSale: sale, datacore: kind === "items" && isDatacore(stack.typeID),
      });
      return station ? officeAt.get(station) || (office.isHQ ? null : hq) : null;
    };
    // The deliveries made this pass count with the open ones read before it.
    const made = [];
    const createAndNote = (delivery) => {
      const done = create(corpID, delivery);
      if (done) {
        made.push(done);
        // The stacks read now count its lines as claimed for the rest of this
        // pass (as the kit and fuel passes do), so a base supply below does not
        // promise the same stack again.
        const source = all.offices.find((candidate) => candidate.officeID === Number(done.fromOfficeID));
        for (const line of done.lines || []) {
          const found = source && source.stacks.find((candidate) => candidate.itemID === line.itemID);
          if (found) {
            found.claimed += line.quantity;
            found.inTransit = true;
          }
        }
      }
      return done;
    };

    for (const office of all.offices) {
      if (office.isHQ && !forSale.has(office.officeID) && !toRefine.has(office.officeID)) continue;
      // A base keeps the charges it is supplied up to its own target.
      const kept = keptAt(office, context);
      for (const kind of KINDS) {
        // One group per destination (and per for-sale or not, and per trade
        // division or not): { to, sale, trade, mine }.
        const groups = new Map();
        for (const stack of offered(office)) {
          if (stack.kind !== kind) continue;
          const quantity = stack.quantity - stack.claimed - (kept.get(stack.itemID) || 0);
          if (!(quantity > 0)) continue;
          // The part surplusSales would sell goes to a trade hub; the rest
          // (none at the HQ) where its kind belongs.
          const selling = Math.min(quantity, saleQuantity(office, stack.itemID));
          // A trade division stack's rest stays unless its office is decommissioned (V-3).
          const trade = isTrade(stack);
          const stays = trade ? !decommissioned.has(office.stationID) : office.isHQ && !(toRefine.get(office.officeID) || new Set()).has(stack.itemID);
          for (const [sale, part] of [[true, selling], [false, stays ? 0 : quantity - selling]]) {
            if (!(part > 0)) continue;
            const to = destinationOf(office, kind, stack, sale);
            if (!to || to.officeID === office.officeID) continue;
            const key = `${to.officeID}:${sale}:${trade}`;
            const group = groups.get(key) || { to, sale, trade, mine: [] };
            group.mine.push({ itemID: stack.itemID, typeID: stack.typeID, quantity: part });
            groups.set(key, group);
          }
        }
        for (const { to, sale: forSaleGroup, trade: tradeGroup, mine } of groups.values()) {
          // Trade division goods land in the trade division (V-3).
          const landIn = tradeGroup ? { division: "trade" } : {};
          // A kit delivery (P2-2b) is its ship order's, not this route's load.
          const here = [...open, ...made].filter((delivery) => !delivery.orderKey && Number(delivery.fromOfficeID) === office.officeID && delivery.kind === kind && Number(delivery.toOfficeID) === to.officeID);
          // Decommissioned: everything goes out, load full or not.
          if (decommissioned.has(office.stationID)) {
            let count = here.filter((delivery) => delivery.priority === "normal").length;
            while (count < MAX_NORMAL && mine.some((stack) => stack.quantity > 0)) {
              const load = centerHauls.fullLoad(corpID, kind, mine.filter((stack) => stack.quantity > 0));
              if (!load.lines.length) break;
              const done = createAndNote({ kind, priority: "normal", fromOfficeID: office.officeID, toOfficeID: to.officeID, lines: load.lines, reason: "center decommissioned", ...landIn });
              if (!done) break;
              count += 1;
              for (const line of load.lines) {
                const stack = mine.find((entry) => entry.itemID === line.itemID);
                if (stack) stack.quantity -= line.quantity;
              }
            }
            continue;
          }
          // Normal: a full Hauler load of this kind is waiting.
          if (here.filter((delivery) => delivery.priority === "normal").length < MAX_NORMAL) {
            const load = centerHauls.fullLoad(corpID, kind, mine);
            if (load.full && load.lines.length) {
              const done = createAndNote({ kind, priority: "normal", fromOfficeID: office.officeID, toOfficeID: to.officeID, lines: load.lines, reason: forSaleGroup ? SALE_REASON : "full load", ...landIn });
              if (done) {
                for (const line of load.lines) {
                  const stack = mine.find((entry) => entry.itemID === line.itemID);
                  if (stack) stack.quantity -= line.quantity;
                }
              }
            }
          }
          // Leftover: stacks that have waited about 48 hours go together.
          if (here.some((delivery) => delivery.priority === "leftover")) continue;
          const aged = mine.filter((stack) => stack.quantity > 0 && nowMs - (seen[`${office.officeID}:${stack.itemID}`] || nowMs) >= STACK_WAIT_MS);
          if (!aged.length) continue;
          const load = centerHauls.fullLoad(corpID, kind, aged);
          if (!load.lines.length) continue;
          createAndNote({ kind, priority: "leftover", fromOfficeID: office.officeID, toOfficeID: to.officeID, lines: load.lines, reason: "waited 48 h", ...landIn });
        }
      }
    }
    if (flagID && ammoByStation) supplyBases(corpID, all, hq, open, decommissioned, byStation, flagID, context.kit);
    if (context.industry.hubs.size || jobs.length) industryDeliveries(corpID, all, context, jobs, nowMs);
    return null;
  }

  // ---- work queue phase 2 (P2-2b): kit deliveries ----

  // Per ready ship order: the kit's stacks at its office stay there, and what
  // the office lacks is taken from free stacks at the other offices (the most
  // first, the HQ on a tie), one delivery per (source office, kind), carrying
  // the order's queue priority. Fills context.kit with what is kept or drawn
  // (also when no delivery is made, so the leftover pass leaves it) and
  // answers the deliveries made.
  function kitDeliveries(corpID, all, context, orders, open) {
    const made = [];
    // The kit view for this sync (forSync reads the members once), else the plain one.
    const kits = typeof kitsView.forSync === "function" ? kitsView.forSync(corpID) : kitsView;
    const canHaul = Boolean(centerHauls.fullLoad(corpID, KINDS[0], []).haulers);
    const officeOf = new Map(all.offices.map((office) => [office.officeID, office]));
    // What an office keeps for itself apart from kits (a base's ammo, a hub's buffer, fuel).
    const baseKept = new Map();
    const keptApart = (office) => {
      if (!baseKept.has(office.officeID)) baseKept.set(office.officeID, keptAt(office, { ...context, kit: new Map() }));
      return baseKept.get(office.officeID);
    };
    const keep = (officeID, itemID, quantity) => {
      if (!(quantity > 0)) return;
      const map = context.kit.get(officeID) || new Map();
      map.set(itemID, (map.get(itemID) || 0) + quantity);
      context.kit.set(officeID, map);
    };
    const freeOf = (office, stack) => stack.quantity - stack.claimed - (keptApart(office).get(stack.itemID) || 0)
      - ((context.kit.get(office.officeID) || new Map()).get(stack.itemID) || 0);
    let kitFlags = null;
    try {
      kitFlags = kitFlagsOf ? new Set((kitFlagsOf(corpID) || []).map((flag) => toPositiveInt(flag, 0))) : null;
    } catch (error) {
      warn(`kit divisions unreadable corp=${corpID}: ${error.message}`);
      return made;
    }
    const kitStack = (stack) => !kitFlags || kitFlags.has(toPositiveInt(stack.flagID, 0));
    const seen = new Set();
    for (const row of orders) {
      const goalID = String((row && row.goalID) || (row && row.characterID ? `ship:${row.characterID}` : ""));
      if (!row || !goalID || seen.has(goalID) || row.ready === false) continue;
      seen.add(goalID);
      let target = null;
      let required = [];
      try {
        const found = kits.officeOf(corpID, row);
        target = found ? officeOf.get(toPositiveInt(found.officeID, 0)) || null : null;
        required = target ? kits.requiredOf(corpID, row) || [] : [];
      } catch (error) {
        warn(`kit of ${goalID} unreadable corp=${corpID}: ${error.message}`);
        continue;
      }
      // A decommissioned office is emptied: no kit comes together there.
      if (!target || context.decommissioned.has(target.stationID)) continue;
      let own = [];
      try {
        own = kits.ownAt(corpID, row, target.officeID) || [];
      } catch (error) {
        warn(`kit of ${goalID} owned unreadable corp=${corpID}: ${error.message}`);
        continue;
      }
      // What the corp must give: the kit less what the member brings itself.
      const need = new Map();
      for (const line of required) {
        const typeID = toPositiveInt(line.typeID, 0);
        if (typeID) need.set(typeID, (need.get(typeID) || 0) + toPositiveInt(line.quantity, 0));
      }
      for (const line of own) {
        const typeID = toPositiveInt(line.typeID, 0);
        if (need.has(typeID)) need.set(typeID, Math.max(0, need.get(typeID) - toPositiveInt(line.quantity, 0)));
      }
      // The kit's free stacks at its own office stay there (not ones another
      // delivery claimed, a base or hub keeps, or another kit holds).
      for (const stack of target.stacks) {
        // Sale goods (V-3) are never fitted to members.
        if (!kitStack(stack) || isTrade(stack)) continue;
        const want = need.get(stack.typeID) || 0;
        const amount = Math.min(want, freeOf(target, stack));
        if (!(amount > 0)) continue;
        keep(target.officeID, stack.itemID, amount);
        need.set(stack.typeID, want - amount);
      }
      // One open delivery per order: the next one follows when it lands.
      if (open.some((delivery) => delivery.orderKey === goalID)) continue;
      // The hull is never brought: the kit comes together where it is.
      const hullTypeID = toPositiveInt(row.typeID, 0);
      const short = [...need].filter(([typeID, quantity]) => quantity > 0 && !(typeID === hullTypeID && row.orderKind !== "refit"))
        .map(([typeID, quantity]) => ({ typeID, quantity }));
      const wants = new Map(); // `${officeID}:${kind}` -> { office, kind, lines: Map }
      for (const line of short.sort((a, b) => a.typeID - b.typeID)) {
        const typeID = line.typeID;
        let left = line.quantity;
        const sources = [];
        for (const office of all.offices) {
          if (office.officeID === target.officeID) continue;
          for (const stack of office.stacks) {
            if (stack.typeID !== typeID || !KINDS.includes(stack.kind) || !kitStack(stack) || isTrade(stack)) continue;
            const free = freeOf(office, stack);
            if (free > 0) sources.push({ office, stack, free });
          }
        }
        sources.sort((a, b) => (b.free - a.free) || (a.office.isHQ === b.office.isHQ ? a.office.officeID - b.office.officeID : a.office.isHQ ? -1 : 1) || (a.stack.itemID - b.stack.itemID));
        for (const source of sources) {
          if (!(left > 0)) break;
          const take = Math.min(left, source.free);
          left -= take;
          keep(source.office.officeID, source.stack.itemID, take);
          const key = `${source.office.officeID}:${source.stack.kind}`;
          const want = wants.get(key) || { office: source.office, kind: source.stack.kind, lines: new Map() };
          const entry = want.lines.get(source.stack.itemID) || { itemID: source.stack.itemID, typeID, quantity: 0 };
          entry.quantity += take;
          want.lines.set(source.stack.itemID, entry);
          wants.set(key, want);
        }
      }
      if (!canHaul) continue;
      const { priority, headStartAdjustMin } = priorityOf({ source: "ship", orderKind: row.orderKind, grounded: row.grounded });
      const reason = `${KIT_REASON}: ${row.memberName || row.characterID}'s ${row.typeName || "ship"}`;
      for (const want of wants.values()) {
        const done = create(corpID, {
          kind: want.kind, priority: priority === "urgent" ? "urgent" : "normal", fromOfficeID: want.office.officeID, toOfficeID: target.officeID,
          lines: [...want.lines.values()], reason, orderKey: goalID, queuePriority: priority,
          ...(headStartAdjustMin ? { headStartAdjustMin } : {}),
        });
        if (!done) continue;
        made.push(done);
        // The lines are claimed now: the stacks count them as in transit, not as kept.
        const map = context.kit.get(want.office.officeID);
        for (const line of done.lines) {
          const found = want.office.stacks.find((candidate) => candidate.itemID === line.itemID);
          if (found) {
            found.claimed += line.quantity;
            found.inTransit = true;
          }
          if (map) map.set(line.itemID, Math.max(0, (map.get(line.itemID) || 0) - line.quantity));
        }
      }
    }
    return made;
  }

  // Quantity per itemID that the open deliveries claim, and per (office, type)
  // what is on its way in.
  function openLoad(corpID) {
    const claimed = new Map();
    const incoming = new Map(); // `${officeID}:${typeID}` -> quantity
    const buffers = new Set(); // `${officeID}:${kind}` with a buffer delivery open
    for (const delivery of centerHauls.open(corpID)) {
      const moved = delivery.moved || {};
      const toOffice = Number(delivery.toOfficeID);
      if (String(delivery.reason || "").startsWith(BUFFER_REASON)) buffers.add(`${toOffice}:${delivery.kind}`);
      for (const line of (Array.isArray(delivery.carried) ? delivery.carried : delivery.lines) || []) {
        const itemID = toPositiveInt(line && line.itemID, 0);
        const qty = toPositiveInt(line && line.quantity, 0);
        if (!itemID || !qty || moved[itemID]) continue;
        claimed.set(itemID, (claimed.get(itemID) || 0) + qty);
        const key = `${toOffice}:${toPositiveInt(line.typeID, 0)}`;
        incoming.set(key, (incoming.get(key) || 0) + qty);
      }
    }
    return { claimed, incoming, buffers };
  }

  // Step 11a: the hubs' buffers and the batches' urgent deliveries (see the
  // header). Free stock is the Industry division's loose stacks, less what
  // open deliveries claim and what the office keeps for itself.
  function industryDeliveries(corpID, all, context, jobs, nowMs) {
    const industry = context.industry;
    if (!industry.flagID || !centerHauls.fullLoad(corpID, KINDS[0], []).haulers) return;
    const { claimed, incoming, buffers } = openLoad(corpID);
    const officeOf = new Map(all.offices.map((office) => [office.stationID, office]));
    // Per source office: the stacks free to send, in item order, and the
    // quantity of each type above what the office keeps for itself.
    const sources = all.offices.filter((office) => !context.decommissioned.has(office.stationID)).map((office) => {
      const keep = new Map(industry.own.get(office.stationID) || []);
      // The fuel a structure keeps is not spare either (player structures S3).
      for (const [typeID, quantity] of targetMap(context.fuel.byStation[office.stationID])) keep.set(typeID, (keep.get(typeID) || 0) + quantity);
      const byType = new Map();
      for (const stack of office.stacks) {
        if (stack.flagID !== industry.flagID || !KINDS.includes(stack.kind) || isTrade(stack)) continue;
        // What a ready ship order's kit holds (P2-2b) is not spare.
        const left = stack.quantity - Math.min(stack.quantity, claimed.get(stack.itemID) || 0) - ((context.kit.get(office.officeID) || new Map()).get(stack.itemID) || 0);
        if (!(left > 0)) continue;
        const list = byType.get(stack.typeID) || [];
        list.push({ stack, left });
        byType.set(stack.typeID, list);
      }
      for (const [typeID, list] of byType) {
        let held = keep.get(typeID) || 0;
        // The keep is taken from the highest item IDs: the stacks that arrived last stay.
        for (const entry of [...list].reverse()) {
          const hold = Math.min(entry.left, held);
          entry.left -= hold;
          held -= hold;
        }
      }
      return { office, byType };
    });
    // What an office holds in its Industry division per type, less what open deliveries claim.
    function haveOf(office) {
      const have = new Map();
      for (const stack of office.stacks) {
        if (stack.flagID !== industry.flagID) continue;
        have.set(stack.typeID, (have.get(stack.typeID) || 0) + Math.max(0, stack.quantity - Math.min(stack.quantity, claimed.get(stack.itemID) || 0)));
      }
      return have;
    }
    const spareOf = (source, typeID) => (source.byType.get(typeID) || []).reduce((sum, entry) => sum + entry.left, 0);
    const wants = new Map(); // `${from}:${to}:${kind}:${priority}` -> { from, to, kind, priority, lines: Map<itemID, line>, reasons: Set }
    // Takes up to `quantity` of a type for `destination` from the sources with
    // the most spare (the HQ, then the lower office ID, on ties).
    function take(destination, typeID, quantity, priority, reason) {
      let left = quantity;
      const order = sources.filter((source) => source.office.officeID !== destination.officeID && spareOf(source, typeID) > 0)
        .sort((a, b) => (spareOf(b, typeID) - spareOf(a, typeID)) || (a.office.isHQ === b.office.isHQ ? a.office.officeID - b.office.officeID : a.office.isHQ ? -1 : 1));
      for (const source of order) {
        for (const entry of source.byType.get(typeID) || []) {
          if (!(left > 0)) break;
          const qty = Math.min(left, entry.left);
          if (!(qty > 0)) continue;
          entry.left -= qty;
          left -= qty;
          const key = `${source.office.officeID}:${destination.officeID}:${entry.stack.kind}:${priority}`;
          const want = wants.get(key) || { from: source.office.officeID, to: destination.officeID, kind: entry.stack.kind, priority, lines: new Map(), reasons: new Set() };
          const line = want.lines.get(entry.stack.itemID) || { itemID: entry.stack.itemID, typeID, quantity: 0 };
          line.quantity += qty;
          want.lines.set(entry.stack.itemID, line);
          if (reason) want.reasons.add(reason);
          wants.set(key, want);
        }
        if (!(left > 0)) break;
      }
      return quantity - left;
    }

    // Batches first: a waiting batch short of an input at its own station.
    const arriving = new Map(); // `${officeID}:${typeID}` -> quantity already counted this pass
    for (const job of jobs) {
      const destination = officeOf.get(toPositiveInt(job && job.stationID, 0));
      if (!destination || job.status !== "waiting" || !Array.isArray(job.waitingFor) || !job.waitingFor.length) continue;
      for (const line of job.waitingFor) {
        const typeID = toPositiveInt(line.typeID, 0);
        const key = `${destination.officeID}:${typeID}`;
        const covered = (incoming.get(key) || 0) + (arriving.get(key) || 0);
        const short = toPositiveInt(line.short, 0) - covered;
        if (!(short > 0)) continue;
        const got = take(destination, typeID, short, "urgent", job.name ? `for ${job.name}` : "a batch is short");
        if (got > 0) arriving.set(key, (arriving.get(key) || 0) + got);
      }
    }

    // Top-up: an urgent delivery for a short batch is a trip anyway, so it
    // carries, up to one Hauler load, what the destination uses of the source
    // office's spare. The shortfall lines come first, so they are always in
    // the load. A type the destination does not use is not added. Salvage
    // goes up to all the spare (routing keeps it at a manufacturing hub);
    // every other kind only up to what the destination keeps, because more
    // of it would be routed away again (ore to a refinery, minerals to the
    // hub with the larger need, items to the HQ).
    const openWaiting = centerHauls.open(corpID).filter((delivery) => delivery.stage === "waiting" && delivery.priority === "urgent" &&
      delivery.division === "industry" && !delivery.orderKey && delivery.daysLeft === undefined && !delivery.emptyTypes);
    const waitingNeeds = new Map(); // stationID -> Set<typeID> its waiting batches are short of
    for (const job of jobs) {
      if (!job || job.status !== "waiting" || !Array.isArray(job.waitingFor)) continue;
      const stationID = toPositiveInt(job.stationID, 0);
      const set = waitingNeeds.get(stationID) || new Set();
      for (const line of job.waitingFor) set.add(toPositiveInt(line.typeID, 0));
      waitingNeeds.set(stationID, set);
    }
    const haveMemo = new Map();
    const haveAt = (destination) => {
      if (!haveMemo.has(destination.officeID)) haveMemo.set(destination.officeID, haveOf(destination));
      return haveMemo.get(destination.officeID);
    };
    // The open waiting delivery (if any) a want adds to, per (from, to, kind).
    const openFor = (want) => openWaiting.find((delivery) => Number(delivery.fromOfficeID) === want.from && Number(delivery.toOfficeID) === want.to && delivery.kind === want.kind) || null;
    for (const want of wants.values()) {
      if (want.priority !== "urgent") continue;
      const source = sources.find((candidate) => candidate.office.officeID === want.from);
      const destination = all.offices.find((office) => office.officeID === want.to);
      if (!source || !destination) continue;
      const kept = industry.own.get(destination.stationID) || new Map();
      const used = new Set([...kept.keys(), ...targetMap(industry.use[destination.stationID]).keys(), ...(waitingNeeds.get(destination.stationID) || [])]);
      const base = [...((openFor(want) || {}).lines || []).map((line) => ({ itemID: line.itemID, typeID: line.typeID, quantity: line.quantity })),
        ...[...want.lines.values()].map((line) => ({ ...line }))];
      const candidates = [];
      for (const typeID of [...source.byType.keys()].sort((a, b) => a - b)) {
        if (!used.has(typeID)) continue;
        let room = want.kind === "salvage" ? Infinity
          : (kept.get(typeID) || 0) - (haveAt(destination).get(typeID) || 0) - (incoming.get(`${destination.officeID}:${typeID}`) || 0) - (arriving.get(`${destination.officeID}:${typeID}`) || 0);
        for (const entry of source.byType.get(typeID)) {
          if (!(room > 0) || !(entry.left > 0) || entry.stack.kind !== want.kind) continue;
          const quantity = Math.min(entry.left, room);
          room -= quantity;
          candidates.push({ entry, itemID: entry.stack.itemID, typeID, quantity });
        }
      }
      if (!candidates.length) continue;
      const load = centerHauls.fullLoad(corpID, want.kind, [...base, ...candidates.map(({ itemID, typeID, quantity }) => ({ itemID, typeID, quantity }))]);
      const carried = new Map(load.lines.map((line) => [line.itemID, line.quantity]));
      const baseOf = (itemID) => base.filter((line) => line.itemID === itemID).reduce((sum, line) => sum + line.quantity, 0);
      const given = new Map();
      for (const candidate of candidates) {
        // What the load holds of the stack beyond what the delivery already has of it.
        const room = Math.max(0, (carried.get(candidate.itemID) || 0) - baseOf(candidate.itemID) - (given.get(candidate.itemID) || 0));
        const quantity = Math.min(candidate.quantity, room);
        if (!(quantity > 0)) continue;
        given.set(candidate.itemID, (given.get(candidate.itemID) || 0) + quantity);
        candidate.entry.left -= quantity;
        const line = want.lines.get(candidate.itemID) || { itemID: candidate.itemID, typeID: candidate.typeID, quantity: 0 };
        line.quantity += quantity;
        want.lines.set(candidate.itemID, line);
        // Counted as on its way, so the buffer below does not send it again.
        const key = `${destination.officeID}:${candidate.typeID}`;
        arriving.set(key, (arriving.get(key) || 0) + quantity);
      }
    }

    // Buffers: each non-HQ manufacturing hub up to its seven-day use.
    const seenBefore = readSeen(corpID, `/bufferSeen/${corpID}`);
    const seen = {};
    const aged = new Set(); // `${officeID}:${typeID}` short for a long time
    const use = industry.use;
    for (const stationID of [...industry.manufacturing].sort((a, b) => a - b)) {
      const destination = officeOf.get(stationID);
      if (!destination) continue;
      const target = targetMap(use[stationID]);
      const have = haveAt(destination);
      for (const [typeID, wanted] of [...target].sort((a, b) => a[0] - b[0])) {
        const key = `${destination.officeID}:${typeID}`;
        const short = wanted - (have.get(typeID) || 0) - (incoming.get(key) || 0) - (arriving.get(key) || 0);
        if (!(short > 0)) continue;
        seen[key] = Number.isFinite(Number(seenBefore[key])) ? Number(seenBefore[key]) : nowMs;
        if (nowMs - seen[key] >= STACK_WAIT_MS) aged.add(key);
        const got = take(destination, typeID, short, "normal", BUFFER_REASON);
        if (got > 0) arriving.set(key, (arriving.get(key) || 0) + got);
      }
    }
    if (repo && JSON.stringify(seen) !== JSON.stringify(seenBefore)) repo.write(table, `/bufferSeen/${corpID}`, { entries: seen });

    for (const want of wants.values()) {
      const lines = [...want.lines.values()];
      if (want.priority === "normal") {
        // One open buffer delivery per (hub, kind); a full load, or the whole
        // shortfall once it has waited long enough.
        if (buffers.has(`${want.to}:${want.kind}`)) continue;
        const load = centerHauls.fullLoad(corpID, want.kind, lines);
        const old = lines.some((line) => aged.has(`${want.to}:${line.typeID}`));
        if (!load.lines.length || !(load.full || old)) continue;
        if (create(corpID, { kind: want.kind, priority: "normal", fromOfficeID: want.from, toOfficeID: want.to, lines: load.lines, division: "industry", reason: `${BUFFER_REASON}: stock for the hub` })) {
          buffers.add(`${want.to}:${want.kind}`);
        }
        continue;
      }
      const labels = [...want.reasons];
      // One open urgent delivery per (from, to, kind) while it waits for a Hauler: the lines join it.
      const existing = openFor(want);
      if (existing && centerHauls.extend(corpID, existing.deliveryID, lines).success) continue;
      create(corpID, {
        kind: want.kind, priority: "urgent", fromOfficeID: want.from, toOfficeID: want.to, lines, division: "industry",
        reason: labels.length ? labels.slice(0, 3).join(", ") : "a batch is short",
      });
    }
  }

  // ---- player structures S3: fuel ----

  const fuelBlocksAt = (office, flagID, types) => office.stacks
    .filter((stack) => stack.flagID === flagID && types.has(stack.typeID))
    .reduce((sum, stack) => sum + Math.max(0, stack.quantity - stack.claimed), 0);

  // A bay below thirty days is loaded from its office's Industry division,
  // once per refresh: each unclaimed stack of its fuel types moves up to what
  // the bay lacks. The stacks read are updated, so the deliveries below count
  // what is left.
  function fuelLoadBays(corpID, all, ctx) {
    let total = 0;
    for (const entry of ctx.list) {
      if (!(entry.bayShort > 0)) continue;
      const office = all.offices.find((candidate) => candidate.stationID === entry.stationID);
      if (!office) continue;
      let short = entry.bayShort;
      let moved = 0;
      for (const stack of office.stacks) {
        if (!(short > 0)) break;
        if (stack.flagID !== ctx.flagID || !entry.fuelTypes.has(stack.typeID)) continue;
        const left = stack.quantity - stack.claimed;
        if (!(left > 0)) continue;
        const quantity = Math.min(left, short);
        if (!fuel.load(entry.stationID, stack.itemID, quantity)) continue;
        stack.quantity -= quantity;
        short -= quantity;
        moved += quantity;
      }
      if (moved) fuel.invalidate(corpID);
      total += moved;
    }
    return total;
  }

  // Free fuel blocks at the offices that are not structure offices with a fuel
  // target: Map<typeID, [{ office, stack, left }]> for the types asked.
  function spareFuel(all, context, types, skipStations) {
    const spare = new Map();
    for (const office of all.offices) {
      if (skipStations.has(office.stationID) || context.decommissioned.has(office.stationID)) continue;
      const kept = keptAt(office, context);
      for (const stack of office.stacks) {
        if (!KINDS.includes(stack.kind) || !types.has(stack.typeID) || isTrade(stack)) continue;
        const left = stack.quantity - stack.claimed - (kept.get(stack.itemID) || 0);
        if (!(left > 0)) continue;
        const list = spare.get(stack.typeID) || [];
        list.push({ office, stack, left });
        spare.set(stack.typeID, list);
      }
    }
    return spare;
  }

  // Normal deliveries of fuel blocks to the structure offices that are short:
  // from the offices with spare (the most first, the HQ on a tie), one open per
  // destination, a full Hauler load, or at once when the structure has under
  // 7 days left or the shortfall has lasted 48 hours.
  function fuelDeliveries(corpID, all, context, nowMs) {
    const made = [];
    if (!centerHauls.fullLoad(corpID, KINDS[0], []).haulers) return made;
    const ctx = context.fuel;
    const { incoming } = openLoad(corpID);
    const open = centerHauls.open(corpID);
    const structureStations = new Set(ctx.list.map((entry) => entry.stationID));
    const types = new Set(ctx.list.flatMap((entry) => [...entry.fuelTypes]));
    const spare = spareFuel(all, context, types, structureStations);
    const seenPath = `/fuelSeen/${corpID}`;
    const seenBefore = readSeen(corpID, seenPath);
    const seen = {};
    const held = blockedBy.get(corpID) || new Set();
    for (const entry of [...ctx.list].sort((a, b) => a.stationID - b.stationID)) {
      const office = all.offices.find((candidate) => candidate.stationID === entry.stationID);
      if (!office || office.isHQ || held.has(office.officeID) || !entry.targets.length) continue;
      const waiting = open.some((delivery) => Number(delivery.toOfficeID) === office.officeID && String(delivery.reason || "").startsWith(FUEL_REASON));
      const wants = new Map(); // `${officeID}:${kind}` -> { from, kind, lines }
      let aged = false;
      for (const { typeID, quantity } of entry.targets) {
        const have = office.stacks.filter((stack) => stack.flagID === ctx.flagID && stack.typeID === typeID)
          .reduce((sum, stack) => sum + Math.max(0, stack.quantity - stack.claimed), 0);
        let short = quantity - have - (incoming.get(`${office.officeID}:${typeID}`) || 0);
        if (!(short > 0)) continue;
        const key = `${office.officeID}:${typeID}`;
        seen[key] = Number.isFinite(Number(seenBefore[key])) ? Number(seenBefore[key]) : nowMs;
        if (nowMs - seen[key] >= STACK_WAIT_MS) aged = true;
        if (waiting) continue;
        for (const source of [...(spare.get(typeID) || [])].sort((a, b) => (b.left - a.left) || (a.office.isHQ === b.office.isHQ ? a.office.officeID - b.office.officeID : a.office.isHQ ? -1 : 1))) {
          if (!(short > 0)) break;
          const take = Math.min(short, source.left);
          if (!(take > 0)) continue;
          source.left -= take;
          short -= take;
          const wantKey = `${source.office.officeID}:${source.stack.kind}`;
          const want = wants.get(wantKey) || { from: source.office.officeID, kind: source.stack.kind, lines: new Map() };
          const line = want.lines.get(source.stack.itemID) || { itemID: source.stack.itemID, typeID, quantity: 0 };
          line.quantity += take;
          want.lines.set(source.stack.itemID, line);
          wants.set(wantKey, want);
        }
      }
      const soon = entry.daysLeft !== null && entry.daysLeft < WARN_DAYS;
      for (const want of wants.values()) {
        const lines = [...want.lines.values()];
        const load = centerHauls.fullLoad(corpID, want.kind, lines);
        if (!load.lines.length || !(load.full || aged || soon)) continue;
        const done = create(corpID, { kind: want.kind, priority: "normal", fromOfficeID: want.from, toOfficeID: office.officeID, lines: load.lines, division: "industry", reason: `${FUEL_REASON}: blocks for ${entry.name}`, daysLeft: entry.daysLeft });
        if (done) {
          made.push(done);
          // The stacks read now count as claimed for the rest of this pass.
          const source = all.offices.find((candidate) => candidate.officeID === want.from);
          for (const line of load.lines) {
            const found = source && source.stacks.find((candidate) => candidate.itemID === line.itemID);
            if (found) {
              found.claimed += line.quantity;
              found.inTransit = true;
            }
          }
        }
        // One open fuel delivery per office: the rest follows when it lands.
        break;
      }
    }
    if (repo && JSON.stringify(seen) !== JSON.stringify(seenBefore)) repo.write(table, seenPath, { entries: seen });
    return made;
  }

  // What the planner plans fuel blocks from: { structures, needs: [{ typeID,
  // quantity }] }. The need is what the HQ and the structure offices lack of
  // their targets, less the blocks free at the other offices (which the
  // deliveries above bring). Empty without fuel info. Reads the stock once.
  function fuelView(corporationID) {
    const empty = { structures: [], needs: [] };
    const corpID = toPositiveInt(corporationID, 0);
    // Without a structure center nothing else is read.
    if (!fuel || !corpID || !fuel.structures(corpID).length) return empty;
    const context = keepContextOf(corpID);
    const ctx = context.fuel;
    if (!ctx.list.length) return empty;
    // Without a target (no use known) there is nothing to build, but the days still show.
    if (!ctx.list.some((entry) => entry.targets.length)) return { structures: ctx.list, needs: [] };
    let all = null;
    try {
      all = corpStock.readAll(corpID);
    } catch (error) {
      warn(`fuel stock unreadable corp=${corpID}: ${error.message}`);
      return empty;
    }
    const incoming = centerHauls ? openLoad(corpID).incoming : new Map();
    const needs = new Map();
    for (const entry of ctx.list) {
      const office = all.offices.find((candidate) => candidate.stationID === entry.stationID);
      if (!office) continue;
      for (const { typeID, quantity } of entry.targets) {
        // At the HQ the plan's own stock counts what it holds.
        const have = office.isHQ ? 0 : fuelBlocksAt(office, ctx.flagID, new Set([typeID])) + (incoming.get(`${office.officeID}:${typeID}`) || 0);
        needs.set(typeID, (needs.get(typeID) || 0) + Math.max(0, quantity - have));
      }
    }
    const structureStations = new Set(ctx.list.map((entry) => entry.stationID));
    const spare = spareFuel(all, context, new Set(needs.keys()), structureStations);
    const free = (typeID) => (spare.get(typeID) || []).filter((entry) => !entry.office.isHQ).reduce((sum, entry) => sum + entry.left, 0);
    return {
      structures: ctx.list,
      needs: [...needs].map(([typeID, quantity]) => ({ typeID, quantity: Math.max(0, quantity - free(typeID)) }))
        .filter((line) => line.quantity > 0).sort((a, b) => a.typeID - b.typeID),
    };
  }

  const daysText = (days) => (days < 1 ? "less than a day" : `${Math.floor(days)} ${Math.floor(days) === 1 ? "day" : "days"}`);

  // CENTER_FUEL_LOW: a structure with under 7 days of fuel whose refuel is
  // stuck. [{ code, typeID (the structure), name, reason, sentence }]. build:
  // { blocked, reason } from the planner's plan for the blocks (blocked: it
  // cannot build them). Not stuck: the bay and office (with what is flying in
  // fresh) hold 7 days or more, or nothing is wrong yet (blocks are being
  // built, a delivery is on its way). Reads the stock once, only when a
  // structure is under 7 days.
  function fuelNotices(corporationID, build = null) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!fuel || !corpID) return [];
    fuel.invalidate(corpID);
    const context = keepContextOf(corpID);
    const ctx = context.fuel;
    const low = ctx.list.filter((entry) => entry.daysLeft !== null && entry.daysLeft < WARN_DAYS && entry.perHourTotal + entry.expiresAtMs > 0);
    // A notice once given stays until the structure has 7 days or more again
    // (one mail per episode, even when the refuel gets going in between).
    const raisedPath = `/fuelLow/${corpID}`;
    const raised = readSeen(corpID, raisedPath);
    const keep = (list) => {
      const entries = Object.fromEntries(list.map((entry) => [entry.typeID, true]));
      if (repo && JSON.stringify(entries) !== JSON.stringify(raised)) repo.write(table, raisedPath, { entries });
      return list;
    };
    if (!low.length) return keep([]);
    let all = null;
    try {
      all = corpStock.readAll(corpID);
    } catch (error) {
      warn(`fuel stock unreadable corp=${corpID}: ${error.message}`);
      return low.filter((entry) => raised[entry.stationID]).map((entry) => lowNotice(entry, "The refuel is under way"));
    }
    const nowMs = now();
    const open = centerHauls ? centerHauls.open(corpID) : [];
    const haulers = centerHauls ? centerHauls.fullLoad(corpID, KINDS[0], []).haulers : 0;
    const structureStations = new Set(ctx.list.map((entry) => entry.stationID));
    const out = [];
    for (const entry of low) {
      const office = all.offices.find((candidate) => candidate.stationID === entry.stationID);
      if (!office) continue;
      const mine = open.filter((delivery) => Number(delivery.toOfficeID) === office.officeID && String(delivery.reason || "").startsWith(FUEL_REASON));
      const stale = mine.filter((delivery) => delivery.stage === "waiting" && nowMs - Number(delivery.createdAtMs || 0) > STALE_MS);
      const fresh = mine.filter((delivery) => !stale.includes(delivery));
      const flying = fresh.reduce((sum, delivery) => sum + ((Array.isArray(delivery.carried) ? delivery.carried : delivery.lines) || [])
        .filter((line) => entry.fuelTypes.has(toPositiveInt(line && line.typeID, 0)) && !(delivery.moved || {})[line.itemID])
        .reduce((inner, line) => inner + toPositiveInt(line.quantity, 0), 0), 0);
      const covered = entry.perHourTotal > 0 && (entry.bayBlocks + fuelBlocksAt(office, ctx.flagID, entry.fuelTypes) + flying) / entry.perHourTotal / 24 >= WARN_DAYS;
      if (covered) {
        if (raised[entry.stationID]) out.push(lowNotice(entry, "The refuel is under way"));
        continue;
      }
      const spare = [...spareFuel(all, context, entry.fuelTypes, structureStations).values()].flat().reduce((sum, row) => sum + row.left, 0);
      const stuck = [];
      if (entry.reinforced && !entry.isHQ) {
        stuck.push("Deliveries to it are paused while it is reinforced");
      } else if (stale.length) {
        const hours = Math.floor((nowMs - Math.min(...stale.map((delivery) => Number(delivery.createdAtMs) || nowMs))) / HOUR_MS);
        stuck.push(`A fuel delivery has waited ${hours} hours for a Hauler${haulers ? "" : " and the corp has no Hauler pilot with a hull"}`);
      } else if (!entry.isHQ && !fresh.length && spare > 0) {
        stuck.push(haulers ? `${spare} fuel blocks sit at other offices but no delivery is open for them` : `The corp has no Hauler pilot with a hull to bring the ${spare} fuel blocks held at other offices`);
      } else if (!spare && !fuelBlocksAt(office, ctx.flagID, entry.fuelTypes) && !flying && build && build.blocked) {
        stuck.push(`There are no fuel blocks anywhere and none can be built${build.reason ? `: ${build.reason}` : ""}`);
      }
      if (stuck.length) out.push(lowNotice(entry, stuck[0]));
      else if (raised[entry.stationID]) out.push(lowNotice(entry, "The refuel is under way"));
    }
    return keep(out);
  }

  function lowNotice(entry, what) {
    return {
      code: "CENTER_FUEL_LOW", stationID: entry.stationID, typeID: entry.stationID, name: entry.name, sentence: true, daysLeft: entry.daysLeft,
      reason: `runs out of fuel in ${daysText(entry.daysLeft)}. ${what}.`,
    };
  }

  // Step 8b: the decommissioned centers whose office has nothing left to
  // haul (no free stack of a hauled kind, no open delivery from or to it):
  // [{ stationID, name }]. Throws on an unreadable stock.
  function emptiedOffices(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const gone = decommissionedCenters(corpID).filter((center) => !center.lost);
    if (!gone.length || !centerHauls) return [];
    const all = corpStock.readAll(corpID);
    const open = centerHauls.open(corpID);
    const result = [];
    for (const center of gone) {
      const office = all.offices.find((entry) => entry.stationID === center.stationID);
      if (!office) continue;
      const stuck = office.stacks.some((stack) => KINDS.includes(stack.kind) && stack.quantity > 0);
      // A delivery still bound for the office (a supply made before the
      // decommission) would unload there after the rental ends.
      const busy = open.some((delivery) => Number(delivery.fromOfficeID) === office.officeID || Number(delivery.toOfficeID) === office.officeID);
      if (!stuck && !busy) result.push({ stationID: center.stationID, name: center.stationName || `station ${center.stationID}` });
    }
    return result;
  }

  // Step 8b: the Hauler bottleneck, once per planner refresh. Answers null, or
  // { kind: "haulers", waitMin, previousMin, since, text }. The streak of
  // refreshes that met the rule is kept in /bottleneck/<corp>.
  function bottleneck(corporationID) {
    if (!centerHauls || typeof centerHauls.waitMedians !== "function") return null;
    const corpID = toPositiveInt(corporationID, 0);
    const nowMs = now();
    const { last, prev } = centerHauls.waitMedians(corpID);
    const rising = last.count > 0 && prev.count > 0 && last.medianMs > BOTTLENECK_MIN_MS && last.medianMs >= prev.medianMs * BOTTLENECK_RISE;
    let state = { streak: 0, since: 0 };
    if (repo) {
      const saved = repo.read(table, `/bottleneck/${corpID}`);
      if (saved && saved.success && saved.data && Number.isFinite(Number(saved.data.streak))) state = { streak: Number(saved.data.streak), since: Number(saved.data.since) || 0 };
    }
    const next = rising ? { streak: state.streak + 1, since: state.streak > 0 && state.since ? state.since : nowMs } : { streak: 0, since: 0 };
    if (repo && (next.streak !== state.streak || next.since !== state.since)) repo.write(table, `/bottleneck/${corpID}`, next);
    if (!rising || next.streak < BOTTLENECK_REFRESHES) return null;
    const waitMin = Math.round(last.medianMs / 60000);
    const previousMin = Math.round(prev.medianMs / 60000);
    return {
      kind: "haulers", waitMin, previousMin, since: next.since,
      text: `Deliveries wait ${waitMin} min for a Hauler and it keeps rising. One more Hauler pilot would help.`,
    };
  }

  // Step 8c: what the corp keeps at its other offices, from the stock the
  // last begin() or sync() read (no read of its own; null when there is
  // none): [{ stationID, stationName, systemName, security, centerKey,
  // decommissioned, kinds: [{ kind, stacks, quantity, volume, inTransit }],
  // waitingDeliveries, activeDeliveries }] by station name, at most
  // MAX_OFFICES. inTransit counts the stacks open deliveries have claimed,
  // including the deliveries sync() made after its read.
  function otherOffices(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const all = lastRead.get(corpID);
    lastRead.delete(corpID);
    if (!all) return null;
    const list = centerList(corpID);
    const open = centerHauls ? centerHauls.open(corpID) : [];
    const volumeOf = centerHauls && typeof centerHauls.m3Of === "function" ? (kind, stack) => centerHauls.m3Of(kind, [stack]) : () => 0;
    const placeOf = centers && typeof centers.placeOf === "function" ? (stationID) => centers.placeOf(stationID) : () => ({});
    const rank = (kind) => (KINDS.includes(kind) ? KINDS.indexOf(kind) : KINDS.length);
    // The read predates the deliveries sync() just created: their lines are
    // claimed too.
    const claimedNow = new Set();
    for (const delivery of open) {
      const moved = delivery.moved || {};
      for (const line of (Array.isArray(delivery.carried) ? delivery.carried : delivery.lines) || []) {
        const itemID = toPositiveInt(line && line.itemID, 0);
        if (itemID && !moved[itemID]) claimedNow.add(`${Number(delivery.fromOfficeID)}:${itemID}`);
      }
    }
    const out = [];
    for (const office of all.offices) {
      if (office.isHQ || !office.stacks.length) continue;
      const center = list.find((entry) => !entry.isHQ && entry.stationID === office.stationID) || null;
      const place = center || placeOf(office.stationID);
      const kinds = new Map();
      for (const stack of office.stacks) {
        const entry = kinds.get(stack.kind) || { kind: stack.kind, stacks: 0, quantity: 0, volume: 0, inTransit: 0 };
        entry.stacks += 1;
        entry.quantity += stack.quantity;
        entry.volume += volumeOf(stack.kind, stack);
        if (stack.inTransit || claimedNow.has(`${office.officeID}:${stack.itemID}`)) entry.inTransit += 1;
        kinds.set(stack.kind, entry);
      }
      const mine = open.filter((delivery) => Number(delivery.fromOfficeID) === office.officeID || Number(delivery.toOfficeID) === office.officeID);
      out.push({
        stationID: office.stationID,
        stationName: place.stationName || `station ${office.stationID}`,
        systemName: place.systemName || "",
        security: place.security === undefined ? null : place.security,
        centerKey: center ? center.key : null,
        decommissioned: Boolean(center && center.decommissioned),
        kinds: [...kinds.values()].sort((a, b) => rank(a.kind) - rank(b.kind) || String(a.kind).localeCompare(String(b.kind)))
          .map((entry) => ({ ...entry, volume: Math.round(entry.volume) })),
        waitingDeliveries: mine.filter((delivery) => delivery.stage === "waiting").length,
        activeDeliveries: mine.filter((delivery) => delivery.stage !== "waiting").length,
      });
    }
    out.sort((a, b) => a.stationName.localeCompare(b.stationName) || a.stationID - b.stationID);
    return out.slice(0, MAX_OFFICES);
  }

  return Object.freeze({ begin, bottleneck, emptiedOffices, fuelNotices, fuelView, otherOffices, sync });
}

module.exports = { BOTTLENECK_REFRESHES, BUFFER_REASON, FUEL_REASON, KIT_REASON, SALE_REASON, MAX_NORMAL, MAX_OFFICES, SUPPLY_REASON, NO_HAULER_TEXT, NO_HQ_TEXT, OFF_TEXT, STACK_WAIT_MS, createPlannerDeliveries };
