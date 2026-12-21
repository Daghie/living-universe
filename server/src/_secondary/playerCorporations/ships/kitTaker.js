"use strict";

const { isDeepStrictEqual } = require("node:util");

// A member takes its ship from the corp hangar and fits it itself (step 2,
// "Member ships from corp industry"; design agreed 2026-11-09).
//
// Everything goes through raw eve.js's own player calls with a stand-in
// session docked at the corp HQ, the way a player does it in the client:
//
//   take   invbroker Add, bound to the HQ station hangar: hull, modules and
//          charges move from the office's Assets and Consumables divisions
//          (never one the CEO keeps for itself) to the member's hangar
//          (flag 4) and become the member's. Raw checks the division's Take
//          role, which the session carries. A part of a stack splits off.
//   fit    invbroker FitFitting with the rung's "[Auto Corp]" saved fitting:
//          modules from the member's hangar into the ship's slots.
//   load   invbroker Add, bound to the ship, of a charge stack onto each
//          loading module's slot flag, of the fit's drones into the drone
//          bay (flag 87) and fighters into the fighter bay (158), and of
//          the rest of its cargo (reloads, scripts, boosters, fuel, spare
//          modules) into the cargo hold (5). Cargo comes as far as the corp
//          has it; modules, drones and fighters must all be there.
//
// Raw keeps the active ship on the character record, which synthetic pilots
// do not have, so the member row keeps it (lib/lu/playerCorpMemberShips).
//
// Interrupted part way (a restart), the next take starts with what the
// member already owns in its HQ hangar, so nothing is taken twice. Ships on
// the member's row are never taken as a kit's hull or counted as one.
//
// What the member owned (corp economy step 3a, 2026-11-21): before anything
// moves, the take snapshots the member's loose items at the station (not
// ships) and, for a refit, what the ship carries, as [[typeID, quantity]].
// The first attempt at a station pins it on the order through
// options.pinOwned(stationID, lines) (the member row; order.owned[stationID]
// then holds it) and later attempts read it back, so the kit's price
// (data.owned, lib/lu/playerCorpPurchases buyKit) is the same on every try.
// A pin that fails refuses the take before anything moves. A take that fails
// part way hands back the loose items it took from the corp (as a refit does).
// data.stationID names where the ship stands, and shipStands(member, ship)
// says whether a taken ship is still there, so the member row can finish a
// take whose hangar row never landed instead of taking the kit again.
//
// returnShip (an upgrade's old ship): invbroker StripFitting puts modules and
// charges in the member's hangar, repackagingSvc RepackageItems packs the hull
// and modules (rigs are destroyed, as in EVE), and invbroker Add bound to the
// office moves hull and modules into Assets and charges into Consumables, the
// corp's again; invbroker StackAll then folds them into the corp's stacks.
// refit (a step up on the same hull with a new fit; ladders from names,
// phase 4): invbroker StripFitting bound to the ship puts its modules and
// charges in the member's hangar; the new fit's modules are taken as above,
// the member's own (the stripped ones) first; FitFitting and loading as
// above; what is left of the stripped items is repackaged and goes back to
// Assets, charges to Consumables, as for returnShip.
// returnDeparted (a kicked member, whose stand-in session is gone): the same
// items move back with itemStore's owner transfer, unrepackaged (charges to
// Consumables); given deps.dropToHangar (playerCorpHome) as one drop, which
// then stacks those divisions.
//
// Raw facts (D:\evet 0916faa, luFleetCore 112ad41; research notes in the
// device's _local/raw-fitting-research.md): bound calls need
// session.currentBoundObjectID set to the oid GetInventoryFromId returns
// (res.value.value[0]); Add returns the moved itemID (the new row on a split)
// or null when refused quietly; FitFitting returns [[typeID, missing]].

const STATION_HANGAR_FLAG = 4;
// A corp-issued hull's source on the member row (lib/lu/playerCorpMemberShips HULL_SOURCE_CORP).
const CORP_HULL_SOURCE = "corp";
const DRONE_BAY_FLAG = 87;
const FIGHTER_BAY_FLAG = 158;
const CARGO_FLAG = 5;
// The ship's holds a kit fills, emptied into the hangar before a strip or a
// return so their contents go back with the rest.
const HOLD_FLAGS = Object.freeze([DRONE_BAY_FLAG, FIGHTER_BAY_FLAG, CARGO_FLAG]);
const DIVISION_FLAGS = Object.freeze([115, 116, 117, 118, 119, 120, 121]);
const SHIP_CATEGORY_ID = 6;
const MAX_CONTAINER_DEPTH = 3;
// Inventory slot flags (raw ITEM_FLAGS): low, mid, high, rigs, subsystems.
const SLOT_FLAG_RANGES = Object.freeze([[11, 18], [19, 26], [27, 34], [92, 99], [125, 132]]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function isSlotFlag(flagID) {
  return SLOT_FLAG_RANGES.some(([low, high]) => flagID >= low && flagID <= high);
}

function quantityOf(item) {
  if (Number(item.singleton) > 0) return 1;
  return toPositiveInt(item.stacksize !== undefined ? item.stacksize : item.quantity, 0);
}

// The oid of a bound inventory from raw's GetInventoryFromId answer.
function boundID(result) {
  if (result && result.value && result.value.value && result.value.value[0] !== undefined) return result.value.value[0];
  if (Array.isArray(result) && result[1] && result[1].value && result[1].value.value) return result[1].value.value[0];
  return null;
}

const CHARGE_CATEGORY_ID = 8;
// Booster, ice product (starbase and booster fuel), fuel block.
const CONSUMABLE_GROUP_IDS = new Set([303, 423, 1136]);

// What goes back to the Consumables division rather than Assets: charges
// (ammo, scripts, paste, cap boosters), boosters and fuel. itemStore rows
// carry categoryID and groupID (itemStore.js:2812).
function isConsumable(item) {
  return toPositiveInt(item && item.categoryID, 0) === CHARGE_CATEGORY_ID ||
    CONSUMABLE_GROUP_IDS.has(toPositiveInt(item && item.groupID, 0));
}

function returnedItemID(result) {
  if (result === null || result === undefined) return 0;
  if (typeof result === "number" || typeof result === "bigint") return toPositiveInt(Number(result), 0);
  if (typeof result === "object" && result.value !== undefined) return returnedItemID(result.value);
  return toPositiveInt(result, 0);
}

// The rung's kit for one ship: { hullTypeID, modules: Map, charges: [{ typeID, quantity, moduleTypeIDs, perModule }],
// drones: Map, fighters: Map, cargo: [{ typeID, quantity }] }. A charge the
// fit carries in cargo is taken in its cargo count (loads and reloads);
// `cargo` is the rest of the cargo.
function kitOf(rung) {
  const modules = new Map();
  for (const entry of rung.modules || []) {
    const typeID = toPositiveInt(entry.typeID, 0);
    if (typeID) modules.set(typeID, (modules.get(typeID) || 0) + toPositiveInt(entry.quantity, 1));
  }
  const cargoCounts = countsOf(rung.cargo);
  // One line per charge type: a charge two module types load (one entry
  // each in the doctrine) is taken once, in its cargo count.
  const byType = new Map();
  for (const entry of rung.charges || []) {
    const typeID = toPositiveInt(entry.typeID, 0);
    if (!typeID) continue;
    const loaders = (entry.moduleTypeIDs || []).map((id) => toPositiveInt(id, 0)).filter(Boolean);
    const count = loaders.reduce((sum, id) => sum + (modules.get(id) || 0), 0);
    const perModule = toPositiveInt(entry.quantityPerModule, 1);
    const line = byType.get(typeID) || { typeID, perModule, moduleTypeIDs: [], estimate: 0 };
    line.perModule = Math.max(line.perModule, perModule);
    for (const id of loaders) if (!line.moduleTypeIDs.includes(id)) line.moduleTypeIDs.push(id);
    line.estimate += perModule * Math.max(1, count);
    byType.set(typeID, line);
  }
  const charges = [...byType.values()].map(({ estimate, ...line }) => ({
    ...line, quantity: cargoCounts.get(line.typeID) || estimate,
  }));
  const chargeTypes = new Set(charges.map((line) => line.typeID));
  const cargo = [...cargoCounts].filter(([typeID]) => !chargeTypes.has(typeID)).map(([typeID, quantity]) => ({ typeID, quantity }));
  return {
    hullTypeID: toPositiveInt(rung.hullTypeID, 0), modules, charges,
    drones: countsOf(rung.drones), fighters: countsOf(rung.fighters), cargo,
  };
}

// [{ typeID, quantity }] as Map typeID -> quantity.
function countsOf(list) {
  const counts = new Map();
  for (const entry of Array.isArray(list) ? list : []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    const quantity = toPositiveInt(entry && entry.quantity, 0);
    if (typeID && quantity) counts.set(typeID, (counts.get(typeID) || 0) + quantity);
  }
  return counts;
}

function createKitTaker(deps = {}) {
  const { standIn, services, itemStore, getRung, getFitting, assetsFlag } = deps;
  // getHubOffice(corporationID): the office that holds the corp's stock (the
  // HQ office); takes and refits happen there. getOfficeAt(corporationID,
  // stationID): the active office at that station or null; returns hand ships
  // back there. A deps.getOffice alone (the old single office) still serves
  // as the hub and as the one office it names.
  const getHubOffice = deps.getHubOffice || deps.getOffice;
  const getOfficeAt = deps.getOfficeAt || (typeof deps.getOffice === "function"
    ? (corporationID, stationID) => {
      const office = deps.getOffice(corporationID);
      return office && toPositiveInt(office.stationID, 0) === toPositiveInt(stationID, 0) ? office : null;
    }
    : null);
  // Step 11a: getOffices(corporationID) -> the corp's active offices. With two
  // or more, a kit is taken (and a refit made) at the office where the ship is:
  // the one holding the kit's hull (a refit: the most of its modules), the one
  // covering the most of the kit, the hub first on a tie. Without it the hub.
  const getOffices = typeof deps.getOffices === "function" ? deps.getOffices : null;
  // Leftover charges go back here; without it they go to Assets.
  const consumablesFlag = typeof deps.consumablesFlag === "function" ? deps.consumablesFlag : assetsFlag;
  for (const [name, value] of Object.entries({ standIn, services, itemStore, getHubOffice, getOfficeAt, getRung, getFitting, assetsFlag })) {
    if (!value) throw new TypeError(`createKitTaker requires ${name}`);
  }
  const log = deps.log || null;
  // Optional read-only lister for the count-only office walk (corpItemCounts):
  // listItemsReadOnly(ownerID, locationID, flagID) -> rows that must not be
  // changed. Without it the counts read itemStore, which copies every row.
  const listItemsReadOnly = typeof deps.listItemsReadOnly === "function" ? deps.listItemsReadOnly : null;
  // Optional: playerCorpHome.dropToHangar, for returnDeparted.
  const dropToHangar = typeof deps.dropToHangar === "function" ? deps.dropToHangar : null;
  // The office stacks a running takeKit or refit read (its corpStock), held
  // across its awaits: { corporationID, itemIDs }. A drop's Stack All
  // (heldItemIDs, through wiring's claimedItemIDs) never merges them.
  const inFlight = new Set();
  // Corp goods a refused hand-back left in a member's hangar (characterID -> itemIDs). They never count as the
  // member's own (no kit discount) and the next hand-back or ship return picks them up again. In memory only.
  const stuck = new Map();

  function markStuck(characterID, itemIDs) {
    const ids = (itemIDs || []).map((id) => toPositiveInt(id, 0)).filter(Boolean);
    if (!ids.length) return;
    const set = stuck.get(characterID) || new Set();
    for (const id of ids) set.add(id);
    stuck.set(characterID, set);
    warn(`member ${characterID}: ${ids.length} item(s) the corp office refused stay in the hangar, held for the next hand-back: ${ids.join(",")}`);
  }

  function clearStuck(characterID, itemID) {
    const set = stuck.get(characterID);
    if (set) { set.delete(itemID); if (!set.size) stuck.delete(characterID); }
  }

  function holdStock(corporationID, stock) {
    const hold = { corporationID: toPositiveInt(corporationID, 0), itemIDs: new Set() };
    for (const item of stock || []) if (toPositiveInt(item && item.itemID, 0)) hold.itemIDs.add(toPositiveInt(item.itemID, 0));
    inFlight.add(hold);
    return hold;
  }

  // The office stacks the corp's kit passes running now hold.
  function heldItemIDs(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const ids = new Set();
    for (const hold of inFlight) if (hold.corporationID === corpID) for (const id of hold.itemIDs) ids.add(id);
    return ids;
  }

  function warn(message) {
    if (log) log.warn(`[ships] ${message}`);
  }

  function store() {
    return typeof itemStore === "function" ? itemStore() : itemStore;
  }

  function service(name) {
    const found = services().lookup(name);
    if (!found || typeof found.callMethod !== "function") throw new Error(`raw service ${name} unavailable`);
    return found;
  }

  // One raw service call with the session bound to `boundTo` (or unbound).
  async function call(session, serviceName, method, args, kwargs = {}, boundTo = undefined) {
    const svc = service(serviceName);
    const previous = session.currentBoundObjectID;
    // Every service call may move items: the per-turn office counts go.
    clearOfficeCounts();
    try {
      if (boundTo !== undefined) session.currentBoundObjectID = boundTo;
      return await svc.callMethod(method, args, session, kwargs);
    } finally {
      session.currentBoundObjectID = previous;
      clearOfficeCounts();
    }
  }

  // Folds the corp's packaged stacks of one office division together: raw's
  // invbroker StackAll bound to the office (invBrokerService.js:12177) merges
  // stackable rows of one type, owner and flag into the lowest itemID. Needs
  // the Query role for that flag; answers null.
  async function stackDivision(session, officeOid, flag) {
    try {
      await call(session, "invbroker", "StackAll", [flag], { flag }, officeOid);
    } catch (error) {
      warn(`corp office division ${flag} not stacked: ${error.message}`);
    }
  }

  async function bindInventory(session, locationID) {
    const oid = boundID(await call(session, "invbroker", "GetInventoryFromId", [locationID]));
    if (oid === null) throw new Error(`no bound inventory for ${locationID}`);
    return oid;
  }

  // Office counts (typeID -> quantity) are cached only inside an explicit
  // pass, withOfficeCounts(fn): a synchronous sweep such as relocating every
  // member of a corp reads each office once. The cache is dropped when the
  // outermost pass ends (even if it throws) and on every item move this taker
  // makes (a service call, an assemble, an owner transfer). Outside a pass
  // nothing is cached, and takeKit drops the cache first, so the office it acts
  // at and the rows it takes are read live.
  const officeCounts = new Map();
  let passDepth = 0;

  function clearOfficeCounts() {
    officeCounts.clear();
  }

  function withOfficeCounts(fn) {
    passDepth += 1;
    try {
      return fn();
    } finally {
      passDepth -= 1;
      if (passDepth === 0) officeCounts.clear();
    }
  }

  function officeIDsOf(office) {
    return [office.officeID, office.officeFolderID, office.itemID].map((id) => toPositiveInt(id, 0)).filter(Boolean);
  }

  // The one walk of an office: items the corp owns in the kit divisions
  // (Assets and Consumables, where industry puts ships, modules and charges;
  // not a division the CEO keeps for itself), containers included (singleton non-ship items, MAX_CONTAINER_DEPTH deep),
  // each once. onItem(item, divisionFlag). With readOnly the rows come from
  // deps.listItemsReadOnly when given (eve.js's frozen inventory projection,
  // no per-row copy); onItem must then only read them.
  function walkOffice(corporationID, office, onItem, readOnly = false) {
    const seen = new Set();
    const kitFlags = new Set([assetsFlag(corporationID), consumablesFlag(corporationID)].map((flag) => toPositiveInt(flag, 0)));
    const list = readOnly && listItemsReadOnly
      ? (locationID) => listItemsReadOnly(null, locationID, null)
      : (locationID) => store().listContainerItems(null, locationID, null);
    const visit = (locationID, depth, divisionFlag) => {
      for (const item of list(locationID) || []) {
        const flagID = toPositiveInt(item.flagID, 0);
        if (depth === 0 && !kitFlags.has(flagID)) continue;
        if (toPositiveInt(item.ownerID, 0) !== corporationID) continue;
        if (seen.has(item.itemID)) continue;
        seen.add(item.itemID);
        const division = depth === 0 ? flagID : divisionFlag;
        onItem(item, division);
        if (depth < MAX_CONTAINER_DEPTH && Number(item.singleton) > 0 && toPositiveInt(item.categoryID, 0) !== SHIP_CATEGORY_ID) {
          visit(item.itemID, depth + 1, division);
        }
      }
    };
    for (const id of officeIDsOf(office)) visit(id, 0, 0);
  }

  // corpItems counted: a Map typeID -> quantity, no row copies. Inside a
  // withOfficeCounts pass it is cached; callers must copy it before changing it.
  function corpItemCounts(corporationID, office) {
    const key = `${corporationID}:${officeIDsOf(office).join("/")}:${toPositiveInt(office.stationID, 0)}`;
    if (passDepth > 0) {
      const cached = officeCounts.get(key);
      if (cached) return cached;
    }
    const counts = new Map();
    walkOffice(corporationID, office, (item) => {
      const typeID = toPositiveInt(item.typeID, 0);
      counts.set(typeID, (counts.get(typeID) || 0) + quantityOf(item));
    }, true);
    if (passDepth > 0) officeCounts.set(key, counts);
    return counts;
  }

  // Items the corp owns in the office's kit divisions, containers included,
  // the Assets division first.
  function corpItems(corporationID, office) {
    const rows = [];
    walkOffice(corporationID, office, (item, divisionFlag) => rows.push({ ...item, divisionFlag }));
    const assets = assetsFlag(corporationID);
    return rows.sort((left, right) =>
      Number(right.divisionFlag === assets) - Number(left.divisionFlag === assets) || left.itemID - right.itemID);
  }

  // What the member already owns, loose in its HQ hangar.
  function memberHangar(characterID, stationID, withStuck = false) {
    const held = withStuck ? null : stuck.get(characterID);
    return (store().listContainerItems(characterID, stationID, STATION_HANGAR_FLAG) || [])
      .filter((item) => toPositiveInt(item.ownerID, 0) === characterID && !(held && held.has(item.itemID)));
  }

  // The member's hangar less the ships on its row (its own, never a kit's hull).
  function memberLoose(member, stationID) {
    const rowShips = new Set((Array.isArray(member && member.hangar) ? member.hangar : [])
      .map((entry) => toPositiveInt(entry && entry.itemID, 0)).filter(Boolean));
    return memberHangar(toPositiveInt(member && member.characterID, 0), stationID).filter((item) => !rowShips.has(item.itemID));
  }

  // What the member owns at the station before a take: [[typeID, quantity]] of
  // its loose items (not ships) and what shipItems holds (a refit's ship).
  function ownedBefore(member, stationID, shipItems = []) {
    const loose = memberLoose(member, stationID).filter((item) => toPositiveInt(item.categoryID, 0) !== SHIP_CATEGORY_ID);
    return [...countsByType([...loose, ...shipItems])].filter(([typeID, quantity]) => typeID && quantity > 0);
  }

  // The snapshot pinned on the order for this station, or taken and pinned now
  // (options.pinOwned). null: the pin failed and nothing may move.
  function pinnedOwned(member, order, stationID, options, take) {
    const pinned = order && order.owned && typeof order.owned === "object" ? order.owned[stationID] : null;
    if (Array.isArray(pinned)) return pinned;
    const owned = take();
    if (typeof options.pinOwned !== "function") return owned;
    let ok = false;
    try {
      ok = options.pinOwned(stationID, owned) === true;
    } catch (error) {
      warn(`what member ${toPositiveInt(member && member.characterID, 0)} owned not pinned: ${error.message}`);
    }
    return ok ? owned : null;
  }

  // The office a kit is taken or refitted at (see getOffices above).
  // preferStationID: an office that wins a tie before the hub (a refit's ship).
  function kitOffice(corporationID, kit, refit, preferStationID = 0) {
    const hub = getHubOffice(corporationID);
    let offices = [];
    try {
      offices = getOffices ? getOffices(corporationID) || [] : [];
    } catch (_) {
      offices = [];
    }
    if (offices.length < 2) return hub;
    const hubStation = toPositiveInt(hub && hub.stationID, 0);
    const rows = [];
    for (const office of offices) {
      const owned = corpItemCounts(corporationID, office);
      if (!refit && !((owned.get(kit.hullTypeID) || 0) >= 1)) continue;
      const covered = requiredOf(kit).filter(([typeID, quantity]) => (owned.get(typeID) || 0) >= quantity).length;
      rows.push({
        office, covered, isHub: toPositiveInt(office.stationID, 0) === hubStation,
        preferred: Boolean(preferStationID) && toPositiveInt(office.stationID, 0) === preferStationID,
      });
    }
    rows.sort((a, b) => (b.covered - a.covered) || (Number(b.preferred) - Number(a.preferred)) || (Number(b.isHub) - Number(a.isHub)) ||
      (toPositiveInt(a.office.stationID, 0) - toPositiveInt(b.office.stationID, 0)));
    return rows.length ? rows[0].office : hub;
  }

  // kitOfficeOf(member, order) -> the office the member's order is taken at
  // (the hub when the rung or its fit is unknown).
  function kitOfficeOf(member, order) {
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    try {
      const rung = getRung(member, order);
      if (rung && rung.fit) {
        return order && order.kind === "refit" ? refitOffice(member, order, kitOf(rung)) : kitOffice(corporationID, kitOf(rung), false);
      }
    } catch (error) {
      warn(`kit office of ${toPositiveInt(member && member.characterID, 0)} unreadable: ${error.message}`);
    }
    return getHubOffice(corporationID);
  }

  // What a kit needs before anything moves: modules, drones and fighters.
  function requiredOf(kit) {
    return [...kit.modules, ...kit.drones, ...kit.fighters];
  }

  // Takes the kit's drones, fighters and cargo into the member's hangar.
  // Drones and fighters must all be there; cargo comes as far as it goes.
  async function takeCarried(context, kit) {
    const holds = [];
    for (const [flag, counts] of [[DRONE_BAY_FLAG, kit.drones], [FIGHTER_BAY_FLAG, kit.fighters]]) {
      for (const [typeID, quantity] of counts) {
        const taken = await takeType(context, typeID, quantity);
        if (taken.short) throw new Error(`${taken.short} of type ${typeID} short`);
        holds.push({ flag, typeID, itemIDs: taken.used });
      }
    }
    for (const line of kit.cargo) {
      const taken = await takeType(context, line.typeID, line.quantity);
      holds.push({ flag: CARGO_FLAG, typeID: line.typeID, itemIDs: taken.used });
    }
    return holds;
  }

  // Loads the taken stacks into the ship's holds, as a player drags them in:
  // drones and fighters into their bays, then what the modules did not take
  // of the charges and the rest of the cargo into the cargo hold.
  async function loadHolds(context, shipID, holds, chargeStacks) {
    const { session, member, stationID } = context;
    const cargo = chargeStacks.map((line) => ({ flag: CARGO_FLAG, typeID: line.typeID, itemIDs: line.itemIDs }));
    const lines = [...holds.filter((line) => line.flag !== CARGO_FLAG), ...cargo, ...holds.filter((line) => line.flag === CARGO_FLAG)];
    if (!lines.length) return;
    const shipOid = await bindInventory(session, shipID);
    for (const line of lines) {
      for (const itemID of line.itemIDs) {
        const stack = store().findItemById(itemID);
        if (!stack || toPositiveInt(stack.locationID, 0) !== stationID || !(quantityOf(stack) > 0)) continue;
        const { moved, error } = await addWhatFits(session, stack, stationID, line.flag, shipOid);
        if (!(moved > 0)) {
          warn(`member ${toPositiveInt(member.characterID, 0)} could not load type ${line.typeID} into flag ${line.flag} of ship ${shipID}` +
            (error ? `: ${error}` : ""));
        }
      }
    }
  }

  // Moves as much of a hangar stack into a ship's hold as the hold takes.
  // raw refuses a move over the hold's capacity with a UserError
  // (NotEnoughCargoSpace; invBrokerService.js Handle_Add _checkCapacityForMove),
  // so a refused amount is halved and tried again, as a player splits a
  // stack to fill a hold. Returns { moved, error }: how many moved, and the
  // last refusal's message (for the warning when nothing moved).
  async function addWhatFits(session, stack, stationID, flag, shipOid) {
    let moved = 0;
    let error = null;
    let qty = quantityOf(stack);
    while (qty >= 1) {
      const current = store().findItemById(stack.itemID);
      const left = current && toPositiveInt(current.locationID, 0) === stationID ? quantityOf(current) : 0;
      if (!(left > 0)) break;
      qty = Math.min(qty, left);
      let result = null;
      try {
        result = await call(session, "invbroker", "Add", [stack.itemID, stationID], { flag, qty }, shipOid);
      } catch (refused) {
        error = (refused && refused.message) || String(refused);
        result = null;
      }
      if (returnedItemID(result)) moved += qty;
      else qty = Math.floor(qty / 2);
    }
    return { moved, error };
  }

  // Empties the ship's holds (drone and fighter bays, cargo) into the
  // member's hangar (before a strip or a return), so what they carry goes
  // back with the rest.
  async function unloadHolds(session, shipID, stationID) {
    const inBay = HOLD_FLAGS.flatMap((flag) => store().listContainerItems(null, shipID, flag) || []);
    if (!inBay.length) return;
    const hangarOid = await bindInventory(session, stationID);
    for (const item of inBay) {
      const moved = await call(session, "invbroker", "Add",
        [item.itemID, shipID], { flag: STATION_HANGAR_FLAG, qty: quantityOf(item) }, hangarOid);
      if (!returnedItemID(moved)) warn(`could not unload item ${item.itemID} from ship ${shipID}`);
    }
  }

  // Takes `quantity` of a type into the member's hangar: what it already
  // owns there first, then corp stacks. Returns the member's itemIDs used.
  async function takeType(context, typeID, quantity, { assembledHull = false } = {}) {
    const { session, member, stationID, corpStock, hangarOid } = context;
    const used = [];
    let left = quantity;
    for (const item of memberLoose(member, stationID)) {
      if (!(left > 0)) break;
      if (toPositiveInt(item.typeID, 0) !== typeID || context.claimed.has(item.itemID)) continue;
      if (assembledHull && !(Number(item.singleton) > 0)) continue;
      context.claimed.add(item.itemID);
      used.push(item.itemID);
      left -= quantityOf(item);
    }
    for (const item of corpStock) {
      if (!(left > 0)) break;
      if (toPositiveInt(item.typeID, 0) !== typeID) continue;
      const have = quantityOf(item) - (context.drawn.get(item.itemID) || 0);
      if (!(have > 0)) continue;
      const qty = Math.min(left, have);
      const moved = returnedItemID(await call(session, "invbroker", "Add",
        [item.itemID, toPositiveInt(item.locationID, 0)], { flag: STATION_HANGAR_FLAG, qty }, hangarOid));
      if (!moved) throw new Error(`raw refused to move ${qty} of item ${item.itemID}`);
      context.drawn.set(item.itemID, (context.drawn.get(item.itemID) || 0) + qty);
      context.claimed.add(moved);
      context.fromCorp.add(moved);
      used.push(moved);
      left -= qty;
    }
    return { used, short: Math.max(0, left) };
  }

  // The hull: an assembled one first; a packaged one is assembled.
  async function takeHull(context, typeID) {
    let taken = await takeType(context, typeID, 1, { assembledHull: true });
    if (taken.short) taken = await takeType(context, typeID, 1);
    if (taken.short || !taken.used.length) throw new Error("no hull in the corp hangar");
    const shipID = taken.used[0];
    // A hull drawn from the corp stock (not the member's own) goes back with a failed take.
    context.corpHullID = context.fromCorp.has(shipID) ? shipID : 0;
    const ship = store().findItemById(shipID);
    if (ship && !(Number(ship.singleton) > 0)) {
      clearOfficeCounts();
      const assembled = store().assembleInventoryItem(shipID, {});
      if (!assembled || assembled.success === false) throw new Error(`hull ${shipID} not assembled: ${assembled && assembled.errorMsg}`);
      // raw returns { data: { assembledItem } } (itemStore.js:8175); from a
      // stack of several hulls the assembled one is a new item.
      const data = assembled.data || {};
      const assembledID = toPositiveInt((data.assembledItem && data.assembledItem.itemID) || data.itemID, 0);
      if (!assembledID) throw new Error(`hull ${shipID} assembled but raw named no item`);
      if (context.corpHullID) context.corpHullID = assembledID;
      return assembledID;
    }
    return shipID;
  }

  // The saved fitting's slot layout: { flag: typeID } for modules.
  function modulesByFlagOf(fitting) {
    const byFlag = {};
    for (const tuple of Array.isArray(fitting && fitting.fitData) ? fitting.fitData : []) {
      const [typeID, flagID] = (Array.isArray(tuple) ? tuple : []).map((value) => Math.trunc(Number(value) || 0));
      if (typeID > 0 && isSlotFlag(flagID)) byFlag[flagID] = typeID;
    }
    return byFlag;
  }

  // The member's ship a refit order is for (owned by the member), or null.
  function refitShipOf(member, order) {
    const hull = (Array.isArray(member && member.hangar) ? member.hangar : []).find((entry) => entry.hullID === (order && order.hullID));
    const ship = hull ? store().findItemById(toPositiveInt(hull.itemID, 0)) : null;
    return ship && toPositiveInt(ship.ownerID, 0) === toPositiveInt(member && member.characterID, 0) ? ship : null;
  }

  // What a ship carries: its fitted modules and its holds.
  function shipContents(shipID) {
    if (!shipID) return [];
    return [
      ...(store().listContainerItems(null, shipID, null) || []).filter((item) => isSlotFlag(toPositiveInt(item.flagID, 0))),
      ...HOLD_FLAGS.flatMap((flag) => store().listContainerItems(null, shipID, flag) || []),
    ];
  }

  // base: a Map of counts to start from (copied, never changed).
  function countsByType(items, base = null) {
    const owned = new Map(base || []);
    for (const item of items) owned.set(toPositiveInt(item.typeID, 0), (owned.get(toPositiveInt(item.typeID, 0)) || 0) + quantityOf(item));
    return owned;
  }

  // The office a refit is made at (and its pickup trip flies to): the office
  // where the ship stands when the fit is whole there (what the ship carries
  // and the member's loose items count), else the office covering the most of
  // its modules, the ship's office first on a tie. A kit delivery brings the
  // missing modules to the same office, so the trip and the delivery agree.
  function refitOffice(member, order, kit) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const ship = refitShipOf(member, order);
    const stationID = toPositiveInt(ship && ship.locationID, 0);
    const shipOffice = stationID ? getOfficeAt(corporationID, stationID) : null;
    if (shipOffice) {
      const owned = countsByType([...memberHangar(characterID, stationID), ...shipContents(ship.itemID)], corpItemCounts(corporationID, shipOffice));
      if (requiredOf(kit).every(([typeID, quantity]) => (owned.get(typeID) || 0) >= quantity)) return shipOffice;
    }
    return kitOffice(corporationID, kit, true, shipOffice ? toPositiveInt(shipOffice.stationID, 0) : 0);
  }

  // Kit deliveries (work queue phase 2, P2-2b). The office a split kit comes
  // together at: where the hull is (the one covering most of the kit when
  // several hold one); a refit, the office the refit is made at (refitOffice).
  // null when no office has the hull, or the rung is unknown.
  function kitDeliveryOffice(member, order) {
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    try {
      const rung = getRung(member, order);
      if (!rung || !rung.fit) return null;
      const kit = kitOf(rung);
      if (order && order.kind === "refit") return refitOffice(member, order, kit) || null;
      const office = kitOffice(corporationID, kit, false);
      if (!office) return null;
      const holds = (corpItemCounts(corporationID, office).get(kit.hullTypeID) || 0) >= 1;
      return holds ? office : null;
    } catch (error) {
      warn(`kit delivery office of ${toPositiveInt(member && member.characterID, 0)} unreadable: ${error.message}`);
      return null;
    }
  }

  // What the kit asks for, as [{ typeID, quantity }]: the hull (not a refit),
  // modules, charges, drones, fighters and the rest of the cargo.
  function kitLinesOf(member, order) {
    try {
      const rung = getRung(member, order);
      if (!rung || !rung.fit) return [];
      const kit = kitOf(rung);
      const lines = new Map();
      const add = (typeID, quantity) => lines.set(typeID, (lines.get(typeID) || 0) + quantity);
      if (!(order && order.kind === "refit") && kit.hullTypeID) add(kit.hullTypeID, 1);
      for (const [typeID, quantity] of requiredOf(kit)) add(typeID, quantity);
      for (const line of kit.charges) add(line.typeID, line.quantity);
      for (const line of kit.cargo) add(line.typeID, line.quantity);
      return [...lines].map(([typeID, quantity]) => ({ typeID, quantity }));
    } catch (error) {
      warn(`kit lines of ${toPositiveInt(member && member.characterID, 0)} unreadable: ${error.message}`);
      return [];
    }
  }

  // The corp office with that officeID, or null.
  function officeByID(corporationID, officeID) {
    let offices = [];
    try {
      offices = getOffices ? getOffices(corporationID) || [] : [];
    } catch (_) {
      offices = [];
    }
    if (!offices.length) offices = [getHubOffice(corporationID)].filter(Boolean);
    return offices.find((entry) => toPositiveInt(entry.officeID, 0) === toPositiveInt(officeID, 0)) || null;
  }

  // kitOwnAt(member, order, officeID) -> what of the kit the member brings
  // itself at that office: its own loose items there and, for a refit, what
  // the ship carries (the ship comes with the member). [{ typeID, quantity }]
  // of the kit's types only, never more than the kit asks; [] when unknown.
  function kitOwnAt(member, order, officeID) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    try {
      const office = officeByID(corporationID, officeID);
      if (!office) return [];
      const items = order && order.kind === "refit" ? [...memberHangar(characterID, toPositiveInt(office.stationID, 0))]
        : [...memberLoose(member, toPositiveInt(office.stationID, 0))];
      if (order && order.kind === "refit") {
        const ship = refitShipOf(member, order);
        if (ship) items.push(...shipContents(ship.itemID));
      }
      const owned = countsByType(items);
      return kitLinesOf(member, order)
        .map((line) => ({ typeID: line.typeID, quantity: Math.min(line.quantity, owned.get(line.typeID) || 0) }))
        .filter((line) => line.quantity > 0);
    } catch (error) {
      warn(`kit owned by ${characterID} unreadable: ${error.message}`);
      return [];
    }
  }

  // kitShortAt(member, order, officeID) -> what of the kit (modules, charges,
  // drones, fighters, cargo; never the hull) the office lacks: [{ typeID,
  // quantity }]. The office's corp stock (all of it, claimed or kept or not)
  // and what kitOwnAt counts. [] when whole or unknown.
  function kitShortAt(member, order, officeID) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    try {
      const office = officeByID(corporationID, officeID);
      if (!office) return [];
      const hullTypeID = order && order.kind === "refit" ? 0 : toPositiveInt((getRung(member, order) || {}).hullTypeID, 0);
      const owned = new Map(corpItemCounts(corporationID, office));
      for (const line of kitOwnAt(member, order, officeID)) owned.set(line.typeID, (owned.get(line.typeID) || 0) + line.quantity);
      return kitLinesOf(member, order)
        .filter((line) => line.typeID !== hullTypeID)
        .map((line) => ({ typeID: line.typeID, quantity: line.quantity - (owned.get(line.typeID) || 0) }))
        .filter((line) => line.quantity > 0);
    } catch (error) {
      warn(`kit short of ${characterID} unreadable: ${error.message}`);
      return [];
    }
  }

  // kitAvailable(member, order) -> true when the hull and the fitting modules are
  // in the stock takeKit would draw from (nothing moves), else a plain-words
  // string of what is short ("hull Merlin (1 short); Light Neutron Blaster (2
  // short)"). A refit is not checked (its modules may sit on the ship): true.
  function kitAvailable(member, order) {
    if (order && order.kind === "refit") return true;
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    try {
      const rung = getRung(member, order);
      if (!rung || !rung.fit || !getFitting(corporationID, rung.fit.fittingID)) return "the rung or its fitting is unknown";
      const kit = kitOf(rung);
      const office = kitOffice(corporationID, kit, false);
      if (!office) return "no corp office to take it from";
      const stationID = toPositiveInt(office.stationID, 0);
      const owned = countsByType(memberLoose(member, stationID), corpItemCounts(corporationID, office));
      const names = new Map((rung.modules || []).map((entry) => [toPositiveInt(entry.typeID, 0), entry.name || entry.typeName]));
      const short = [];
      if (!((owned.get(kit.hullTypeID) || 0) >= 1)) short.push(`hull ${rung.hullName || order.hullName || kit.hullTypeID} (1 short)`);
      for (const [typeID, quantity] of requiredOf(kit)) {
        const lack = quantity - (owned.get(typeID) || 0);
        if (lack > 0) short.push(`${names.get(typeID) || `type ${typeID}`} (${lack} short)`);
      }
      return short.length ? `not in the hub stock: ${short.join("; ")}` : true;
    } catch (error) {
      warn(`kit of ${characterID} unreadable: ${error.message}`);
      return `kit unreadable: ${error.message}`;
    }
  }

  // A take a restart cut off after the fit (raw's moves are saved, the member
  // row closing the order is not): the member's hangar holds an assembled
  // hull of the kit's type that is not one of its recorded ships, with modules
  // fitted. That ship is the kit; taking again would draw a second set of
  // modules from the corp. Looked for at every corp office's station (the
  // office a take chooses can change once the hull left the corp hangar).
  // Answers takeKit's data, or null. Corp economy step 3a: with the station,
  // what the ship carries and what the member owned there before (the order's
  // pin), so the kit is priced as an uncut take would be; with no pin the take
  // began before kits were bought, and the ship and all it carries count as
  // owned (never charged).
  function finishedTake(member, order, kit, name) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const known = new Set((Array.isArray(member && member.hangar) ? member.hangar : [])
      .map((hull) => toPositiveInt(hull && hull.itemID, 0)).filter(Boolean));
    let offices = [];
    try {
      offices = [getHubOffice(corporationID), ...(getOffices ? getOffices(corporationID) || [] : [])];
    } catch (_) {
      offices = [getHubOffice(corporationID)];
    }
    const stations = [...new Set(offices.map((office) => toPositiveInt(office && office.stationID, 0)).filter(Boolean))];
    for (const stationID of stations) {
      for (const item of memberHangar(characterID, stationID)) {
        if (toPositiveInt(item.typeID, 0) !== kit.hullTypeID || !(Number(item.singleton) > 0) || known.has(toPositiveInt(item.itemID, 0))) continue;
        const fitted = (store().listContainerItems(null, item.itemID, null) || []).some((entry) => isSlotFlag(toPositiveInt(entry.flagID, 0)));
        if (!fitted) continue;
        const itemID = toPositiveInt(item.itemID, 0);
        const contents = contentsOf(itemID);
        const pinned = order && order.owned && typeof order.owned === "object" ? order.owned[stationID] : null;
        const owned = Array.isArray(pinned) ? pinned : [[kit.hullTypeID, 1], ...contents];
        return { itemID, typeID: kit.hullTypeID, name, missing: [], stationID, contents, owned };
      }
    }
    return null;
  }

  // takeKit(member, order, { pinOwned? }) -> { success, data: { itemID, typeID, name, missing, contents, owned } }
  async function takeKit(member, order, options = {}) {
    // Items may have moved this turn outside the taker: choose the office live.
    clearOfficeCounts();
    if (order && order.kind === "refit") return refit(member, order, options || {});
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    let hold = null;
    let context = null;
    try {
      const rung = getRung(member, order);
      if (!rung || !rung.fit) return { success: false, errorMsg: "PLAYER_CORP_KIT_NO_FIT" };
      const fitting = getFitting(corporationID, rung.fit.fittingID);
      if (!fitting) return { success: false, errorMsg: "PLAYER_CORP_KIT_NO_FIT" };
      const kit = kitOf(rung);
      const finished = finishedTake(member, order, kit, rung.hullName || order.hullName);
      if (finished) {
        warn(`member ${characterID} kit for ${order && order.hullName}: ship ${finished.itemID} was taken and fitted before a restart; not taken again`);
        return { success: true, data: finished };
      }
      const office = kitOffice(corporationID, kit, false);
      if (!office) return { success: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" };
      const stationID = toPositiveInt(office.stationID, 0);
      const roles = standIn.rolesFor({ hangarFlags: DIVISION_FLAGS });
      const standing = standIn.sessionFor(characterID, { roles, stationID });
      if (!standing.success) return standing;
      const session = standing.data.session;
      context = {
        session,
        member,
        stationID,
        office,
        corpStock: corpItems(corporationID, office),
        claimed: new Set(),
        drawn: new Map(),
        fromCorp: new Set(),
        hangarOid: null,
      };
      hold = holdStock(corporationID, context.corpStock);
      context.hangarOid = await bindInventory(session, stationID);
      // Check the whole kit is there before anything moves.
      const owned = new Map();
      for (const item of [...memberLoose(member, stationID), ...context.corpStock]) {
        owned.set(toPositiveInt(item.typeID, 0), (owned.get(toPositiveInt(item.typeID, 0)) || 0) + quantityOf(item));
      }
      if (!((owned.get(kit.hullTypeID) || 0) >= 1)) return { success: false, errorMsg: "PLAYER_CORP_KIT_NOT_IN_STOCK" };
      for (const [typeID, quantity] of requiredOf(kit)) {
        if (!((owned.get(typeID) || 0) >= quantity)) return { success: false, errorMsg: "PLAYER_CORP_KIT_NOT_IN_STOCK" };
      }
      // What the member had here before (pinned on the first try), never charged.
      const ownedHere = pinnedOwned(member, order, stationID, options || {}, () => ownedBefore(member, stationID));
      if (!ownedHere) return { success: false, errorMsg: "PLAYER_CORP_KIT_NOT_PINNED" };

      const shipID = await takeHull(context, kit.hullTypeID);
      const itemsByType = {};
      for (const [typeID, quantity] of kit.modules) {
        const taken = await takeType(context, typeID, quantity);
        if (taken.short) throw new Error(`${taken.short} of type ${typeID} short`);
        itemsByType[typeID] = taken.used;
      }
      const chargeStacks = [];
      for (const line of kit.charges) {
        // Charges come as far as they go; a short load does not hold the ship.
        const taken = await takeType(context, line.typeID, line.quantity);
        chargeStacks.push({ ...line, itemIDs: taken.used });
      }
      const holds = await takeCarried(context, kit);

      // Fit: raw's FitFitting from the member's hangar at the station.
      const modulesByFlag = modulesByFlagOf(fitting);
      const fitResult = await call(session, "invbroker", "FitFitting",
        [shipID, kit.hullTypeID, itemsByType, stationID, { modulesByFlag, chargesByType: {}, dronesByType: {} }, {}, true]);
      const missing = (Array.isArray(fitResult) ? fitResult : [])
        .map((entry) => (Array.isArray(entry) ? { typeID: toPositiveInt(entry[0], 0), quantity: toPositiveInt(entry[1], 0) } : null))
        .filter((entry) => entry && entry.typeID && entry.quantity);
      if (missing.length) warn(`member ${characterID} ship ${shipID} fitted short: ${JSON.stringify(missing)}`);

      // Load: each charge stack onto the modules that load it.
      const shipOid = await bindInventory(session, shipID);
      for (const line of chargeStacks) {
        const loaders = Object.entries(modulesByFlag)
          .filter(([, typeID]) => line.moduleTypeIDs.includes(typeID))
          .map(([flag]) => Number(flag));
        for (const flag of loaders) {
          const stack = line.itemIDs.map((id) => store().findItemById(id))
            .find((item) => item && toPositiveInt(item.locationID, 0) === stationID && quantityOf(item) > 0);
          if (!stack) break;
          const qty = Math.min(line.perModule, quantityOf(stack));
          const loaded = await call(session, "invbroker", "Add",
            [stack.itemID, stationID], { flag, qty }, shipOid);
          if (!returnedItemID(loaded)) warn(`member ${characterID} could not load type ${line.typeID} into flag ${flag}`);
        }
      }
      await loadHolds(context, shipID, holds, chargeStacks);
      // What did not fit in the holds (raw checks their capacity) goes back
      // to the corp: consumables to Consumables, the rest to Assets.
      const leftovers = [...chargeStacks, ...holds].flatMap((line) => line.itemIDs)
        .filter((id) => context.fromCorp.has(id))
        .map((id) => store().findItemById(id))
        .filter((item) => item && toPositiveInt(item.ownerID, 0) === characterID
          && toPositiveInt(item.locationID, 0) === stationID && quantityOf(item) > 0);
      if (leftovers.length) {
        const officeOid = await bindInventory(session, toPositiveInt(office.officeID, 0));
        const used = new Set();
        const refused = [];
        for (const item of leftovers) {
          const flag = isConsumable(item) ? consumablesFlag(corporationID) : assetsFlag(corporationID);
          used.add(flag);
          const moved = await call(session, "invbroker", "Add",
            [item.itemID, stationID], { flag, qty: quantityOf(item) }, officeOid);
          if (!returnedItemID(moved)) refused.push(item.itemID);
        }
        markStuck(characterID, refused);
        for (const flag of used) await stackDivision(session, officeOid, flag);
      }
      // contents: what the ship carries now, for its price (lib/lu/playerCorpPurchases); a resumed take reads the same.
      return { success: true, data: { itemID: shipID, typeID: kit.hullTypeID, name: rung.hullName || order.hullName, missing, stationID, contents: contentsOf(shipID), owned: ownedHere } };
    } catch (error) {
      warn(`member ${characterID} kit for ${order && order.hullName}: ${error.message}`);
      // Corp economy step 3a (2026-11-21): what was taken from the corp and
      // is still loose goes back, as a failed refit does, so a later take's
      // snapshot never counts it as the member's. A hull the corp gave goes back
      // too (A3.11: it is on no member row, so nothing else would ever return it);
      // one the member owned stays (the next take reuses it, and it is charged then).
      if (context && context.fromCorp.size) {
        try {
          await handBack(context.session, characterID, context.stationID, context.office,
            assetsFlag(corporationID), consumablesFlag(corporationID), (item) => context.fromCorp.has(item.itemID));
        } catch (handError) {
          warn(`member ${characterID} kit: corp items not handed back: ${handError.message}`);
        }
      }
      if (context && context.corpHullID) {
        const back = await returnShip(member, { itemID: context.corpHullID });
        if (!back.success) warn(`member ${characterID} kit: hull ${context.corpHullID} not returned to the corp: ${back.data && back.data.message || back.errorMsg}`);
      }
      return { success: false, errorMsg: "PLAYER_CORP_KIT_NOT_TAKEN", data: { message: error.message } };
    } finally {
      if (hold) inFlight.delete(hold);
    }
  }

  // Fits the kit's modules (taken into itemsByType) to a ship and loads its
  // charges. Returns what FitFitting could not fit: [{ typeID, quantity }].
  // skipFlags: slots that already hold the module the fit wants (a rig a
  // refit's strip leaves on the ship).
  async function fitAndLoad(context, shipID, kit, fitting, itemsByType, chargeStacks, skipFlags = new Set()) {
    const { session, member, stationID } = context;
    const characterID = toPositiveInt(member.characterID, 0);
    const modulesByFlag = modulesByFlagOf(fitting);
    for (const flag of skipFlags) delete modulesByFlag[flag];
    const fitResult = await call(session, "invbroker", "FitFitting",
      [shipID, kit.hullTypeID, itemsByType, stationID, { modulesByFlag, chargesByType: {}, dronesByType: {} }, {}, true]);
    const missing = (Array.isArray(fitResult) ? fitResult : [])
      .map((entry) => (Array.isArray(entry) ? { typeID: toPositiveInt(entry[0], 0), quantity: toPositiveInt(entry[1], 0) } : null))
      .filter((entry) => entry && entry.typeID && entry.quantity);
    if (missing.length) warn(`member ${characterID} ship ${shipID} fitted short: ${JSON.stringify(missing)}`);
    const shipOid = await bindInventory(session, shipID);
    for (const line of chargeStacks) {
      const loaders = Object.entries(modulesByFlag)
        .filter(([, typeID]) => line.moduleTypeIDs.includes(typeID))
        .map(([flag]) => Number(flag));
      for (const flag of loaders) {
        const stack = line.itemIDs.map((id) => store().findItemById(id))
          .find((item) => item && toPositiveInt(item.locationID, 0) === stationID && quantityOf(item) > 0);
        if (!stack) break;
        const qty = Math.min(line.perModule, quantityOf(stack));
        const loaded = await call(session, "invbroker", "Add", [stack.itemID, stationID], { flag, qty }, shipOid);
        if (!returnedItemID(loaded)) warn(`member ${characterID} could not load type ${line.typeID} into flag ${flag}`);
      }
    }
    return missing;
  }

  // [[typeID, quantity]] of what a ship carries; [] when unreadable.
  function contentsOf(shipID) {
    try {
      return [...countsByType(shipContents(shipID))];
    } catch (error) {
      warn(`ship ${shipID} contents unreadable: ${error.message}`);
      return [];
    }
  }

  // shipStands(member, { itemID, typeID }) -> whether the ship a take ended
  // with still stands (corp economy step 3a): the item exists, the member owns
  // it, of that type. false when gone; null when the store is unreadable.
  function shipStands(member, ship) {
    try {
      const item = store().findItemById(toPositiveInt(ship && ship.itemID, 0));
      if (!item || toPositiveInt(item.ownerID, 0) !== toPositiveInt(member && member.characterID, 0)) return false;
      const typeID = toPositiveInt(ship && ship.typeID, 0);
      return !typeID || toPositiveInt(item.typeID, 0) === typeID;
    } catch (error) {
      warn(`ship ${toPositiveInt(ship && ship.itemID, 0)} unreadable: ${error.message}`);
      return null;
    }
  }

  // A refit: the member's own ship (order.hullID) gets the step's new fit.
  async function refit(member, order, options = {}) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    let context = null;
    let stripped = false;
    let hold = null;
    try {
      const rung = getRung(member, order);
      if (!rung || !rung.fit) return { success: false, errorMsg: "PLAYER_CORP_KIT_NO_FIT" };
      const fitting = getFitting(corporationID, rung.fit.fittingID);
      if (!fitting) return { success: false, errorMsg: "PLAYER_CORP_KIT_NO_FIT" };
      // A refit needs the modules of the office it is made at, so the ship must stand there.
      const office = refitOffice(member, order, kitOf(rung));
      if (!office) return { success: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" };
      const stationID = toPositiveInt(office.stationID, 0);
      const hull = (Array.isArray(member.hangar) ? member.hangar : []).find((entry) => entry.hullID === order.hullID);
      const shipID = toPositiveInt(hull && hull.itemID, 0);
      const ship = shipID ? store().findItemById(shipID) : null;
      if (!ship || toPositiveInt(ship.ownerID, 0) !== characterID || toPositiveInt(ship.locationID, 0) !== stationID) {
        return { success: false, errorMsg: "PLAYER_CORP_REFIT_SHIP_NOT_HERE" };
      }
      const kit = kitOf(rung);
      if (toPositiveInt(ship.typeID, 0) !== kit.hullTypeID) return { success: false, errorMsg: "PLAYER_CORP_REFIT_WRONG_HULL" };
      const assets = assetsFlag(corporationID);
      const consumables = consumablesFlag(corporationID);
      const roles = standIn.rolesFor({ hangarFlags: DIVISION_FLAGS });
      const standing = standIn.sessionFor(characterID, { roles, stationID });
      if (!standing.success) return standing;
      const session = standing.data.session;
      // Check the whole fit is there (what the ship carries counts) before
      // anything moves.
      const fittedNow = (store().listContainerItems(null, shipID, null) || []).filter((item) => isSlotFlag(toPositiveInt(item.flagID, 0)));
      const corpStock = corpItems(corporationID, office);
      hold = holdStock(corporationID, corpStock);
      const owned = new Map();
      const bayNow = HOLD_FLAGS.flatMap((flag) => store().listContainerItems(null, shipID, flag) || []);
      const before = [...countsByType([...fittedNow, ...bayNow])];
      for (const item of [...memberHangar(characterID, stationID), ...corpStock, ...fittedNow, ...bayNow]) {
        owned.set(toPositiveInt(item.typeID, 0), (owned.get(toPositiveInt(item.typeID, 0)) || 0) + quantityOf(item));
      }
      for (const [typeID, quantity] of requiredOf(kit)) {
        if (!((owned.get(typeID) || 0) >= quantity)) return { success: false, errorMsg: "PLAYER_CORP_KIT_NOT_IN_STOCK" };
      }
      // What the member had here before the first try (the ship's fit and holds,
      // its loose items): a retry after a failed strip finds the old modules
      // loose and reuses them, and they are still not charged.
      const ownedHere = pinnedOwned(member, order, stationID, options, () => ownedBefore(member, stationID, [...fittedNow, ...bayNow]));
      if (!ownedHere) return { success: false, errorMsg: "PLAYER_CORP_KIT_NOT_PINNED" };
      context = {
        session, member, stationID, office, corpStock, claimed: new Set(), drawn: new Map(), fromCorp: new Set(),
        hangarOid: null,
      };
      // The holds empty into the hangar too: the new fit's drones and cargo
      // are taken from there first, the rest goes back to the corp below.
      await unloadHolds(session, shipID, stationID);
      await call(session, "invbroker", "StripFitting", [], {}, await bindInventory(session, shipID));
      stripped = true;
      context.hangarOid = await bindInventory(session, stationID);
      // raw's strip leaves rigs on the ship (destroyed if removed). A slot
      // that still holds what the new fit wants there is kept as it is; any
      // other rig stays too and its slot is reported.
      const wanted = modulesByFlagOf(fitting);
      const keptFlags = new Set();
      const kept = new Map();
      for (const item of (store().listContainerItems(null, shipID, null) || [])) {
        const flagID = toPositiveInt(item.flagID, 0);
        if (!isSlotFlag(flagID)) continue;
        const typeID = toPositiveInt(item.typeID, 0);
        if (wanted[flagID] === typeID) {
          keptFlags.add(flagID);
          kept.set(typeID, (kept.get(typeID) || 0) + 1);
        } else {
          warn(`member ${characterID} ship ${shipID} keeps type ${typeID} in slot ${flagID}; the new fit wants ${wanted[flagID] || "nothing"} there`);
        }
      }
      const itemsByType = {};
      for (const [typeID, quantity] of kit.modules) {
        const need = quantity - (kept.get(typeID) || 0);
        if (!(need > 0)) continue;
        const taken = await takeType(context, typeID, need);
        if (taken.short) throw new Error(`${taken.short} of type ${typeID} short`);
        itemsByType[typeID] = taken.used;
      }
      const chargeStacks = [];
      for (const line of kit.charges) {
        const taken = await takeType(context, line.typeID, line.quantity);
        chargeStacks.push({ ...line, itemIDs: taken.used });
      }
      const holds = await takeCarried(context, kit);
      const missing = await fitAndLoad(context, shipID, kit, fitting, itemsByType, chargeStacks, keptFlags);
      await loadHolds(context, shipID, holds, chargeStacks);
      // Everything loose in the member's hangar (the old fit, charges taken
      // but not loaded, what an earlier failed refit left) goes back to the
      // corp; members keep only ships.
      const hullItems = new Set((Array.isArray(member.hangar) ? member.hangar : []).map((entry) => toPositiveInt(entry.itemID, 0)).filter(Boolean));
      await handBack(session, characterID, stationID, office, assets, consumables, (item) => !hullItems.has(item.itemID));
      // before and contents: what the ship carried before the strip and carries now (a refit's price is the new items).
      return { success: true, data: { itemID: shipID, typeID: kit.hullTypeID, name: rung.hullName || order.hullName, missing, refit: true, stationID, before, contents: contentsOf(shipID), owned: ownedHere } };
    } catch (error) {
      warn(`member ${characterID} refit of ${order && order.hullName}: ${error.message}`);
      // After the strip, what was taken from the corp goes back; the old
      // modules wait in the member's hangar for the next try.
      if (stripped && context && context.fromCorp.size) {
        try {
          await handBack(context.session, characterID, toPositiveInt(context.stationID, 0), context.office,
            assetsFlag(corporationID), consumablesFlag(corporationID), (item) => context.fromCorp.has(item.itemID));
        } catch (handError) {
          warn(`member ${characterID} refit: corp items not handed back: ${handError.message}`);
        }
      }
      return { success: false, errorMsg: "PLAYER_CORP_REFIT_FAILED", data: { message: error.message } };
    } finally {
      if (hold) inFlight.delete(hold);
    }
  }

  // Moves loose items (never ships) from the member's hangar to the corp
  // office: modules repackaged into Assets, consumables (charges, boosters,
  // fuel) into Consumables.
  async function handBack(session, characterID, stationID, office, assets, consumables, pick) {
    const held = () => stuck.get(characterID);
    const loose = () => memberHangar(characterID, stationID, true).filter((item) => quantityOf(item) > 0 &&
      toPositiveInt(item.categoryID, 0) !== SHIP_CATEGORY_ID && (pick(item) || (held() && held().has(item.itemID))));
    const left = loose();
    if (!left.length) return;
    const packable = left.filter((item) => Number(item.singleton) > 0 && !isConsumable(item)).map((item) => [item.itemID, stationID]);
    if (packable.length) {
      await call(session, "repackagingSvc", "RepackageItems",
        [{ type: "dict", entries: [[stationID, packable]] }], { destroyable: true });
    }
    // Repackaging can give an item a new row; read the hangar again.
    const back = memberHangar(characterID, stationID, true).filter((item) => quantityOf(item) > 0 &&
      toPositiveInt(item.categoryID, 0) !== SHIP_CATEGORY_ID &&
      (pick(item) || (held() && held().has(item.itemID)) || left.some((entry) => entry.typeID === item.typeID && !(Number(item.singleton) > 0))));
    const officeOid = await bindInventory(session, toPositiveInt(office.officeID, 0));
    const used = new Set();
    const refused = [];
    for (const item of back) {
      const flag = isConsumable(item) ? consumables : assets;
      used.add(flag);
      const moved = await call(session, "invbroker", "Add",
        [item.itemID, toPositiveInt(item.locationID, 0)], { flag, qty: quantityOf(item) }, officeOid);
      if (returnedItemID(moved)) clearStuck(characterID, item.itemID);
      else refused.push(item.itemID);
    }
    markStuck(characterID, refused);
    for (const flag of used) await stackDivision(session, officeOid, flag);
  }

  // An upgrade's old ship goes back to the corp: stripped, repackaged, and
  // moved with its modules into the Assets division.
  // Idempotent and owner-safe (corp economy step 3b review, 2026-11-21): a
  // row that failed to save can list a ship already given back, so a second
  // call must move nothing. Only the member's own ship, or a corp-issued
  // hull (hull.source "corp") the corp still holds for it outside an office,
  // is moved; a ship already in one of the corp's offices is done, and one
  // anybody else owns now (another pilot, or the corp for a ship the member
  // bought) is gone for this member and left alone.
  async function returnShip(member, hull) {
    const characterID = toPositiveInt(member && member.characterID, 0);
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const shipID = toPositiveInt(hull && hull.itemID, 0);
    let before = null;
    let stationHeld = 0;
    try {
      const ship = store().findItemById(shipID);
      if (!ship) return { success: true, data: { gone: true } };
      const ownerID = toPositiveInt(ship.ownerID, 0);
      if (ownerID !== characterID) {
        if (ownerID === corporationID && inCorpOffice(corporationID, ship)) return { success: true, data: { already: true } };
        if (ownerID === corporationID && hull && hull.source === CORP_HULL_SOURCE) return returnDeparted(member, hull);
        return { success: true, data: { gone: true } };
      }
      // The ship goes back at the station where it stands, to that station's
      // corp office. Without an office there it stays with the member. A
      // departed member has no session: its ship goes back by owner transfer
      // wherever it stands, so that check comes first.
      const docked = toPositiveInt(ship.flagID, 0) === STATION_HANGAR_FLAG;
      const stationID = docked ? toPositiveInt(ship.locationID, 0) : 0;
      const assets = assetsFlag(corporationID);
      const consumables = consumablesFlag(corporationID);
      const standing = standIn.sessionFor(characterID, {
        roles: standIn.rolesFor({ hangarFlags: [...new Set([assets, consumables])] }),
        stationID,
      });
      if (!standing.success) return returnDeparted(member, hull);
      if (!stationID) return { success: false, errorMsg: "PLAYER_CORP_RETURN_SHIP_NOT_DOCKED" };
      const office = getOfficeAt(corporationID, stationID);
      if (!office) return { success: false, errorMsg: "PLAYER_CORP_RETURN_NO_OFFICE" };
      const session = standing.data.session;
      // Goods a failed earlier try left in the hangar are not the member's own: they are not in `before`, so they go back now (A3-N1).
      before = new Set(memberHangar(characterID, stationID).map((item) => item.itemID));
      stationHeld = stationID;
      await unloadHolds(session, shipID, stationID);
      await call(session, "invbroker", "StripFitting", [], {}, await bindInventory(session, shipID));
      // The hull and the stripped modules are repackaged. raw reads the
      // request as a marshal dict only (repackagingSupport.js:164 through
      // serviceHelpers.js:629 extractDictEntries); a plain object is ignored.
      const stripped = memberHangar(characterID, stationID, true)
        .filter((item) => item.itemID === shipID || !before.has(item.itemID));
      const packable = stripped.filter((item) => Number(item.singleton) > 0).map((item) => [item.itemID, stationID]);
      await call(session, "repackagingSvc", "RepackageItems",
        [{ type: "dict", entries: [[stationID, packable]] }], { destroyable: true });
      const back = memberHangar(characterID, stationID, true)
        .filter((item) => item.itemID === shipID || !before.has(item.itemID));
      const stillAssembled = back.find((item) => item.itemID === shipID && Number(item.singleton) > 0);
      if (stillAssembled) warn(`member ${characterID} ship ${shipID} was not repackaged; it goes back assembled`);
      // Hull and modules to Assets, consumables to Consumables, each then
      // stacked with what the corp already holds there.
      const officeOid = await bindInventory(session, toPositiveInt(office.officeID, 0));
      const used = new Set();
      const refused = [];
      // The hull goes last: with anything refused it stays on the member's row, so the retry still finds the rest.
      for (const item of [...back.filter((entry) => entry.itemID !== shipID), ...back.filter((entry) => entry.itemID === shipID)]) {
        if (item.itemID === shipID && refused.length) { refused.push(shipID); continue; }
        const flag = isConsumable(item) ? consumables : assets;
        used.add(flag);
        const moved = await call(session, "invbroker", "Add",
          [item.itemID, toPositiveInt(item.locationID, 0)], { flag, qty: quantityOf(item) }, officeOid);
        if (returnedItemID(moved)) clearStuck(characterID, item.itemID);
        else refused.push(item.itemID);
      }
      for (const flag of used) await stackDivision(session, officeOid, flag);
      if (refused.length) {
        // A refused hand-back is not a success (A3.10): the hull stays on the row and the next try moves the rest.
        markStuck(characterID, refused.filter((id) => id !== shipID));
        return { success: false, errorMsg: "PLAYER_CORP_SHIP_NOT_RETURNED", data: { message: `the corp office refused ${refused.length} item(s)` } };
      }
      return { success: true, data: { itemIDs: back.map((item) => item.itemID) } };
    } catch (error) {
      // What the strip put in the hangar is held for the retry, which would otherwise count it as the member's own.
      if (before) markStuck(characterID, memberHangar(characterID, stationHeld, true).filter((item) => item.itemID !== shipID && !before.has(item.itemID)).map((item) => item.itemID));
      warn(`member ${characterID} ship ${shipID} not returned: ${error.message}`);
      return { success: false, errorMsg: "PLAYER_CORP_SHIP_NOT_RETURNED", data: { message: error.message } };
    }
  }

  // Whether an item stands in one of the corp's offices (the hub's or any
  // active one). Never throws.
  function inCorpOffice(corporationID, item) {
    const locationID = toPositiveInt(item && item.locationID, 0);
    const offices = [];
    try {
      offices.push(getHubOffice(corporationID));
      if (getOffices) offices.push(...(getOffices(corporationID) || []));
    } catch (_) {
      // An unreadable office list: only the offices read so far count.
    }
    return Boolean(locationID) && offices.some((office) => office && toPositiveInt(office.officeID, 0) === locationID);
  }

  // A departed member's ship: no session any more, so the ship and what is
  // fitted to it go back with itemStore's owner transfer, the ship assembled.
  // Also a corp-issued hull the corp still holds for the member (returnShip
  // decides which); never another pilot's ship.
  function returnDeparted(member, hull) {
    const corporationID = toPositiveInt(member && member.corporationID, 0);
    const shipID = toPositiveInt(hull && hull.itemID, 0);
    // The office at the station the ship stands at, else the hub office.
    const ship = store().findItemById(shipID);
    const office = (ship && getOfficeAt(corporationID, toPositiveInt(ship.locationID, 0))) || getHubOffice(corporationID);
    if (!office) return { success: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" };
    const assets = assetsFlag(corporationID);
    const consumables = consumablesFlag(corporationID);
    const officeID = toPositiveInt(office.officeID, 0);
    const contents = store().listContainerItems(null, shipID, null) || [];
    const moved = [];
    const all = [...contents, store().findItemById(shipID)].filter(Boolean);
    if (dropToHangar) {
      // The contents first, the ship last (its rest reowned with it), each to
      // its division; then those divisions are stacked.
      clearOfficeCounts();
      const dropped = dropToHangar({
        corporationID, officeID, flagID: assets,
        items: all.map((item) => ({ itemID: item.itemID, flagID: isConsumable(item) ? consumables : assets, reownContents: true })),
      });
      clearOfficeCounts();
      if (!dropped || dropped.success !== true) {
        return { success: false, errorMsg: (dropped && dropped.errorMsg) || "PLAYER_CORP_SHIP_NOT_RETURNED" };
      }
      return { success: true, data: { itemIDs: all.map((item) => item.itemID) } };
    }
    for (const item of all) {
      const flag = isConsumable(item) ? consumables : assets;
      clearOfficeCounts();
      const result = store().transferItemToOwnerLocation(item.itemID, corporationID, officeID, flag, null, { reownContents: true });
      if (!result || result.success === false) {
        return { success: false, errorMsg: (result && result.errorMsg) || "PLAYER_CORP_SHIP_NOT_RETURNED" };
      }
      moved.push(item.itemID);
    }
    return { success: true, data: { itemIDs: moved } };
  }


  function dismissalTuple(item) {
    return JSON.parse(JSON.stringify({ itemID: item.itemID, typeID: item.typeID, ownerID: item.ownerID,
      locationID: item.locationID, flagID: item.flagID, quantity: item.quantity, stacksize: item.stacksize,
      singleton: item.singleton, conditionState: item.conditionState, moduleState: item.moduleState }));
  }
  function prepareDismissalReturns(member, key) {
    const hulls = hangarForDismissal(member), entries = [], visited = new Set();
    function visit(itemID, hull) {
      if (visited.has(itemID)) throw Error("PLAYER_CORP_RETURN_MANIFEST_CONFLICT");
      if (visited.size >= 1024) throw Error("PLAYER_CORP_RETURN_MANIFEST_CAPACITY");
      visited.add(itemID);
      const item = store().findItemById(itemID), ownerID = hull.source === "corp" ? member.corporationID : member.characterID;
      if (!item || item.ownerID !== ownerID) throw Error("PLAYER_CORP_RETURN_ITEM_CHANGED");
      const children = store().listContainerItems(null, itemID, null) || [];
      for (const child of children) visit(child.itemID, hull);
      entries.push({ hullID: hull.hullID, original: dismissalTuple(item),
        receiptKey: key + ":" + item.itemID, destinationFlagID: isConsumable(item)
          ? consumablesFlag(member.corporationID) : assetsFlag(member.corporationID) });
    }
    try {
      for (const hull of hulls) visit(hull.itemID, hull);
      const first = hulls[0] && store().findItemById(hulls[0].itemID);
      const office = (first && getOfficeAt(member.corporationID, Number(first.locationID))) || getHubOffice(member.corporationID);
      return { success: true, data: { schema: 1, key, corporationID: member.corporationID,
        characterID: member.characterID, hulls: hulls.map(hull => ({ hullID: hull.hullID, itemID: hull.itemID })),
        entries, destinationLocationID: office ? Number(office.officeID) : null, done: {}, phase: "pending" } };
    } catch (error) { return { success: false, errorMsg: error.message }; }
  }
  function hangarForDismissal(member) {
    return (member.hangar || []).filter(hull => ["issued", "corp"].includes(hull.source) && hull.itemID);
  }
  function dismissalOffice(member) {
    const office = getHubOffice(member.corporationID);
    return office ? Number(office.officeID) : null;
  }
  function returnDismissalItem(member, job, entry) {
    if (job.schema !== 1 || job.corporationID !== member.corporationID || job.characterID !== member.characterID ||
        !Number.isSafeInteger(job.destinationLocationID) || job.destinationLocationID <= 0 ||
        ![member.characterID, member.corporationID].includes(entry.original?.ownerID) ||
        entry.receiptKey !== job.key + ":" + entry.original.itemID) return { success: false, errorMsg: "PLAYER_CORP_RETURN_MANIFEST_INVALID" };
    const fingerprint = { kind: "player-corp-dismissal-return", key: job.key, corporationID: member.corporationID,
      characterID: member.characterID, original: entry.original, destinationLocationID: job.destinationLocationID,
      destinationFlagID: entry.destinationFlagID };
    const prior = store().getIdempotentGrantReceipt(entry.receiptKey, { requireDurable: true });
    if (!prior?.success) return prior || { success: false, errorMsg: "PLAYER_CORP_RETURN_RECEIPT_UNAVAILABLE" };
    if (prior.found) {
      return prior.durable === true && prior.data?.state === "completed" &&
        prior.data.operation === "transfer-item-to-owner-location" && JSON.stringify(prior.data.fingerprint) === JSON.stringify(fingerprint)
        ? { success: true, durable: true, duplicate: true }
        : { success: false, errorMsg: "PLAYER_CORP_RETURN_RECEIPT_PENDING" };
    }
    const current = store().findItemById(entry.original.itemID);
    if (!current || JSON.stringify(dismissalTuple(current)) !== JSON.stringify(entry.original)) {
      return { success: false, errorMsg: "PLAYER_CORP_RETURN_ITEM_CHANGED" };
    }
    return store().transferItemToOwnerLocationIdempotent(entry.original.itemID, member.corporationID,
      job.destinationLocationID, entry.destinationFlagID, null, { receiptKey: entry.receiptKey, fingerprint,
        reownContents: false });
  }

  // Rearm an existing approved hull, rather than inventing a career upgrade or
  // stripping its modules. The saved fit includes loaded and spare rounds.
  // The inventory owner commits the exact source stacks, destinations and its
  // receipt together; the hull keeps one original plan while acknowledgment is
  // unknown. A competing career consumer cannot turn a retry into another draw.
  function rearmView(member, hull) {
    const inventory = store();
    const root = inventory.findItemById(hull && hull.itemID);
    const stationID = toPositiveInt(member && member.homeStationID, 0);
    if (!root || hull.source !== "issued" || root.ownerID !== member.characterID || root.typeID !== hull.typeID ||
        root.locationID !== stationID || root.flagID !== STATION_HANGAR_FLAG || !stationID) throw new Error("PLAYER_CORP_REARM_HULL_NOT_HOME");
    const rung = getRung(member, { rungID: hull.rungID, hullTypeID: hull.typeID });
    const fitting = rung && !rung.closed && rung.fit && getFitting(member.corporationID, rung.fit.fittingID);
    if (!fitting || fitting.shipTypeID !== root.typeID || !deps.rearmLimits || !deps.flushItems) throw new Error("PLAYER_CORP_REARM_FIT_UNAVAILABLE");
    const office = getOfficeAt(member.corporationID, stationID);
    if (!office) throw new Error("PLAYER_CORP_OFFICE_REQUIRED");
    const contents = inventory.listContainerItems(member.characterID, root.itemID, null) || [];
    const slots = modulesByFlagOf(fitting);
    const modules = Object.entries(slots).map(([flag, typeID]) => {
      const matches = contents.filter(row => row.flagID === Number(flag) && row.categoryID !== CHARGE_CATEGORY_ID);
      if (matches.length !== 1 || matches[0].typeID !== typeID || !matches[0].singleton) throw new Error("PLAYER_CORP_REARM_FIT_CHANGED");
      return [Number(flag), typeID, matches[0].itemID];
    });
    const binding = { corporationID: member.corporationID, characterID: member.characterID, hullItemID: root.itemID,
      fittingID: fitting.fittingID, route: [root.ownerID, root.locationID, root.flagID, root.typeID], modules, fitData: fitting.fitData };
    return { inventory, root, rung, contents, modules, binding, office };
  }

  function rearmReceipt(inventory, plan, readOnly = false) {
    let prior;
    if (readOnly) {
      // Status/ledger reconciliation must not fence the whole items table.
      // Typed SQLite reconstructs the receipt's fields in schema order.
      // A cache refusal or any disagreement in values remains pending.
      const cached = inventory.getIdempotentGrantReceipt(plan.key, { requireDurable: false });
      if (!cached?.success || cached.ambiguous || cached.pending) return { pending: true };
      prior = inventory.getIdempotentGrantReceipt(plan.key, { persistedOnly: true });
      if (!prior?.success || prior.ambiguous || prior.pending || Boolean(prior.found) !== Boolean(cached.found) ||
          cached.found && !isDeepStrictEqual(cached.data, prior.data)) return { pending: true };
      if (prior.found) {
        const persisted = deps.readRearmPlan?.(plan.fingerprint.binding.hullItemID);
        if (!persisted?.success || !isDeepStrictEqual(persisted.data?.issuedRearm, plan)) return { pending: true };
      }
    } else prior = inventory.getIdempotentGrantReceipt(plan.key, { requireDurable: true, reconcileWriteRefusal: true });
    if (!prior?.success) return { pending: true };
    if (!prior.found) return { missing: true };
    const receipt = prior.data;
    if (receipt?.operation !== "exchange-inventory-item-stacks" || receipt.state !== "completed" ||
        !isDeepStrictEqual(receipt.fingerprint, plan.fingerprint)) throw new Error("PLAYER_CORP_REARM_RECEIPT_MISMATCH");
    return prior.durable === true ? { done: true } : { pending: true };
  }

  function rearmAmmoState(contents) {
    const totals = new Map();
    for (const row of contents.filter(item => item.categoryID === CHARGE_CATEGORY_ID && !item.singleton)) {
      const key = `${row.typeID}:${row.flagID}`;
      totals.set(key, (totals.get(key) || 0) + quantityOf(row));
    }
    return [...totals].sort(([left], [right]) => left.localeCompare(right));
  }

  function priorRearm(member, hull, readOnly = false) {
    const inventory = store(), root = inventory.findItemById(hull?.itemID);
    if (!root || !Object.hasOwn(root, "issuedRearm")) return { hasPlan: false };
    const plan = root.issuedRearm, binding = plan?.fingerprint?.binding;
    if (plan?.version !== 1 || typeof plan.key !== "string" || !plan.key.startsWith("pco-rearm:") ||
        plan.fingerprint?.kind !== "player-corp-issued-rearm" || binding?.corporationID !== member.corporationID ||
        binding.characterID !== member.characterID || binding.hullItemID !== root.itemID || root.ownerID !== member.characterID) throw new Error("PLAYER_CORP_REARM_PLAN_CHANGED");
    const cleanupPending = Object.hasOwn(plan, "previousKey");
    if (cleanupPending) {
      const previous = plan.previousFingerprint;
      if (typeof plan.previousKey !== "string" || !plan.previousKey.startsWith("pco-rearm:") || plan.previousKey === plan.key ||
          previous?.kind !== "player-corp-issued-rearm" || previous.binding?.corporationID !== member.corporationID ||
          previous.binding.characterID !== member.characterID || previous.binding.hullItemID !== root.itemID) throw new Error("PLAYER_CORP_REARM_RETIREMENT_INVALID");
    } else if (Object.hasOwn(plan, "previousFingerprint")) throw new Error("PLAYER_CORP_REARM_RETIREMENT_INVALID");
    return { hasPlan: true, plan, cleanupPending, prior: rearmReceipt(inventory, plan, readOnly) };
  }

  function retirePreviousRearm(member, hull, plan, fenced = false) {
    const inventory = store();
    if (!fenced) {
      const fence = deps.flushItems();
      if (!fence?.success || fence.durable !== true) return { success: false, pending: true, errorMsg: "PLAYER_CORP_REARM_PLAN_SAVE_PENDING" };
    }
    const current = inventory.findItemById(hull.itemID);
    if (current?.ownerID !== member.characterID || JSON.stringify(current.issuedRearm) !== JSON.stringify(plan)) throw new Error("PLAYER_CORP_REARM_PLAN_CHANGED");
    const ownedPrevious = receipt => receipt?.schemaVersion === 3 && receipt.receiptKey === plan.previousKey &&
      receipt.state === "completed" && receipt.operation === "exchange-inventory-item-stacks" &&
      receipt.fingerprint?.kind === "player-corp-issued-rearm" &&
      receipt.fingerprint.binding?.corporationID === member.corporationID &&
      receipt.fingerprint.binding.characterID === member.characterID && receipt.fingerprint.binding.hullItemID === hull.itemID &&
      JSON.stringify(receipt.fingerprint) === JSON.stringify(plan.previousFingerprint);
    const prior = inventory.getIdempotentGrantReceipt(plan.previousKey, { requireDurable: true, reconcileWriteRefusal: true });
    if (!prior?.success || prior.found && prior.durable !== true) return { success: false, pending: true, errorMsg: "PLAYER_CORP_REARM_RETIREMENT_PENDING" };
    if (prior.found && !ownedPrevious(prior.data)) throw new Error("PLAYER_CORP_REARM_RETIREMENT_INVALID");
    const retired = inventory.pruneIdempotentGrantReceipts(ownedPrevious, { receiptKeys: [plan.previousKey], requireDurable: true });
    if (!retired?.success || retired.durable !== true) return { success: false, pending: true, errorMsg: "PLAYER_CORP_REARM_RETIREMENT_PENDING" };
    const checked = inventory.getIdempotentGrantReceipt(plan.previousKey, { requireDurable: true });
    if (!checked?.success || checked.found) return { success: false, pending: true, errorMsg: "PLAYER_CORP_REARM_RETIREMENT_PENDING" };
    const { previousKey, previousFingerprint, ...clean } = plan;
    const saved = inventory.updateInventoryItemsAtomic([hull.itemID], item => ({ ...item, issuedRearm: clean }));
    if (!saved?.success || JSON.stringify(inventory.findItemById(hull.itemID)?.issuedRearm) !== JSON.stringify(clean)) return { success: false, pending: true, errorMsg: "PLAYER_CORP_REARM_RETIREMENT_PENDING" };
    return { success: true, plan: clean };
  }

  function validateRearmPlan(view, plan) {
    if (plan.version !== 1 || typeof plan.key !== "string" || !plan.key.startsWith("pco-rearm:") ||
        plan.fingerprint?.kind !== "player-corp-issued-rearm" ||
        JSON.stringify(plan.fingerprint.binding) !== JSON.stringify(view.binding)) throw new Error("PLAYER_CORP_REARM_PLAN_CHANGED");
    const { requests, outputs, ammoBefore } = plan.fingerprint;
    if (!Array.isArray(requests) || !requests.length || !Array.isArray(outputs) || !outputs.length) throw new Error("PLAYER_CORP_REARM_PLAN_INVALID");
    if (!Array.isArray(ammoBefore) || ammoBefore.some(row => !Array.isArray(row) || row.length !== 2 ||
        !/^\d+:\d+$/.test(row[0]) || !Number.isSafeInteger(row[1]) || row[1] <= 0)) throw new Error("PLAYER_CORP_REARM_PLAN_INVALID");
    const charges = new Map(kitOf(view.rung).charges.map(line => [line.typeID, line]));
    const totals = new Map(), seen = new Set();
    for (const row of requests) {
      if (!charges.has(row.expectedTypeID) || !Number.isSafeInteger(row.itemID) || row.itemID <= 0 || seen.has(row.itemID) ||
          !Number.isSafeInteger(row.quantity) || row.quantity <= 0 || !Number.isSafeInteger(row.expectedQuantity) || row.expectedQuantity < row.quantity ||
          !Number.isSafeInteger(row.expectedLocationID) || row.expectedLocationID <= 0 || !Number.isSafeInteger(row.expectedFlagID) ||
          !(row.expectedOwnerID === view.binding.corporationID ||
            row.expectedOwnerID === view.binding.characterID && row.expectedLocationID === view.root.itemID && row.expectedFlagID === CARGO_FLAG)) throw new Error("PLAYER_CORP_REARM_PLAN_INVALID");
      seen.add(row.itemID);
      totals.set(row.expectedTypeID, (totals.get(row.expectedTypeID) || 0) + row.quantity);
    }
    for (const row of outputs) {
      const line = charges.get(row.typeID);
      if (!line || row.ownerID !== view.binding.characterID || row.locationID !== view.root.itemID ||
          !Number.isSafeInteger(row.quantity) || row.quantity <= 0 ||
          !(row.flagID === CARGO_FLAG || view.modules.some(([flag, typeID]) => flag === row.flagID && line.moduleTypeIDs.includes(typeID)))) throw new Error("PLAYER_CORP_REARM_PLAN_INVALID");
      totals.set(row.typeID, (totals.get(row.typeID) || 0) - row.quantity);
    }
    if ([...totals.values()].some(quantity => quantity !== 0)) throw new Error("PLAYER_CORP_REARM_PLAN_INVALID");
  }

  function rearmPlan(view, member) {
    const { root, rung, modules, contents, office } = view;
    const kit = kitOf(rung);
    if (!kit.charges.length) return { needed: false, ready: true };
    const limits = deps.rearmLimits(member, root);
    if (!Number.isFinite(limits?.cargoCapacity) || limits.cargoCapacity < 0 || typeof limits.chargeCompatibility !== "function") throw new Error("PLAYER_CORP_REARM_CAPACITY_UNAVAILABLE");
    const requests = [], outputs = [];
    let stock = null, short = false;
    const missing = [];
    const request = (row, quantity) => requests.push({ itemID: row.itemID, quantity, expectedOwnerID: row.ownerID,
      expectedLocationID: row.locationID, expectedFlagID: row.flagID, expectedTypeID: row.typeID, expectedQuantity: quantityOf(row) });
    for (const line of kit.charges) {
      const own = contents.filter(row => row.categoryID === CHARGE_CATEGORY_ID && row.typeID === line.typeID && !row.singleton);
      const total = own.reduce((sum, row) => sum + quantityOf(row), 0);
      let deficit = Math.max(0, line.quantity - total);
      const wanted = deficit;
      if (deficit) {
        stock ||= corpItems(member.corporationID, office).filter(row => row.divisionFlag === consumablesFlag(member.corporationID) && !row.singleton);
        for (const row of stock.filter(row => row.typeID === line.typeID)) {
          const quantity = Math.min(deficit, quantityOf(row));
          if (quantity) { request(row, quantity); deficit -= quantity; }
        }
      }
      const acquired = wanted - deficit;
      short ||= deficit > 0;
      if (deficit) missing.push({ typeID: line.typeID, quantity: deficit });
      const loaded = own.filter(row => isSlotFlag(row.flagID));
      let budget = Math.max(0, Math.min(line.quantity, total + acquired) - loaded.reduce((sum, row) => sum + quantityOf(row), 0));
      let loading = 0;
      for (const [flagID, moduleTypeID] of modules.filter(([, typeID]) => line.moduleTypeIDs.includes(typeID))) {
        const compatibility = limits.chargeCompatibility(moduleTypeID, line.typeID);
        const capacity = compatibility?.maximumQuantity;
        if (compatibility?.accepted !== true || compatibility.capacity?.status !== "authoritative" || !Number.isSafeInteger(capacity) || capacity <= 0 || contents.some(row => row.flagID === flagID && row.categoryID === CHARGE_CATEGORY_ID && row.typeID !== line.typeID)) throw new Error("PLAYER_CORP_REARM_CHARGE_REFUSED");
        const present = loaded.filter(row => row.flagID === flagID).reduce((sum, row) => sum + quantityOf(row), 0);
        if (present > capacity) throw new Error("PLAYER_CORP_REARM_CHARGE_REFUSED");
        const quantity = Math.min(Math.max(0, Math.min(capacity, line.perModule) - present), budget);
        if (quantity) outputs.push({ ownerID: member.characterID, locationID: root.itemID, flagID, typeID: line.typeID, quantity });
        budget -= quantity; loading += quantity;
      }
      let cargoUsed = 0;
      for (const row of own.filter(row => row.flagID === CARGO_FLAG)) {
        const quantity = Math.min(quantityOf(row), loading - cargoUsed);
        if (quantity > 0) { request(row, quantity); cargoUsed += quantity; }
      }
      const cargoQuantity = acquired + cargoUsed - loading;
      if (cargoQuantity < 0) throw new Error("PLAYER_CORP_REARM_AMMO_CHANGED");
      if (cargoQuantity) outputs.push({ ownerID: member.characterID, locationID: root.itemID, flagID: CARGO_FLAG, typeID: line.typeID, quantity: cargoQuantity });
    }
    if (!requests.length && !outputs.length) return { needed: short, ready: !short, missing, reason: short ? "PLAYER_CORP_REARM_STOCK_SHORT" : null };
    const typeVolume = typeID => {
      const row = [...contents, ...(stock || [])].find(item => item.typeID === typeID && Number.isFinite(item.volume));
      if (!row || row.volume < 0) throw new Error("PLAYER_CORP_REARM_VOLUME_UNAVAILABLE");
      return row.volume;
    };
    let cargoVolume = contents.filter(row => row.flagID === CARGO_FLAG).reduce((sum, row) => sum + quantityOf(row) * typeVolume(row.typeID), 0);
    for (const row of requests.filter(row => row.expectedOwnerID === member.characterID && row.expectedFlagID === CARGO_FLAG)) cargoVolume -= row.quantity * typeVolume(row.expectedTypeID);
    for (const row of outputs.filter(row => row.flagID === CARGO_FLAG)) cargoVolume += row.quantity * typeVolume(row.typeID);
    if (cargoVolume > limits.cargoCapacity + 1e-8) return { needed: true, ready: false, reason: "PLAYER_CORP_REARM_CARGO_FULL" };
    return { needed: true, ready: true, requests, outputs, missing };
  }

  function rearmStatus(member, hull, { pendingOnly = false } = {}) {
    let settled = false;
    try {
      const { hasPlan, plan, prior, cleanupPending } = priorRearm(member, hull, true);
      settled = prior?.done === true;
      if (pendingOnly) return { success: true, data: { needed: false, pending: hasPlan && (!settled || cleanupPending) } };
      if (cleanupPending) return { success: true, data: { needed: true, ready: true, pending: true } };
      const view = rearmView(member, hull);
      if (hasPlan && !settled) {
        validateRearmPlan(view, plan);
        if (!prior.done) return { success: true, data: { needed: true, ready: true, pending: true } };
      }
      return { success: true, data: rearmPlan(view, member) };
    } catch (error) { const root = store().findItemById(hull?.itemID); return { success: false, pending: !settled && Boolean(root && Object.hasOwn(root, "issuedRearm")), errorMsg: error.message }; }
  }

  function rearmIssuedHull(member, hull) {
    try {
      let intent = priorRearm(member, hull);
      if (intent.prior?.pending) return { success: false, pending: true, errorMsg: "PLAYER_CORP_REARM_ACK_PENDING" };
      if (intent.cleanupPending) {
        if (!intent.prior.done) validateRearmPlan(rearmView(member, hull), intent.plan);
        const retired = retirePreviousRearm(member, hull, intent.plan);
        if (!retired.success) return retired;
        intent = priorRearm(member, hull);
      }
      const view = rearmView(member, hull), { inventory, root } = view;
      const { hasPlan, prior } = intent;
      let plan = intent.plan;
      if (hasPlan && !prior.done) validateRearmPlan(view, plan);
      if (!hasPlan || prior.done) {
        const next = rearmPlan(view, member);
        if (!next.needed) return { success: true, durable: true };
        if (!next.ready) return { success: false, errorMsg: next.reason };
        const previous = plan;
        plan = { version: 1, key: "pco-rearm:" + require("node:crypto").randomUUID(),
          ...(hasPlan ? { previousKey: previous.key, previousFingerprint: previous.fingerprint } : {}), fingerprint: {
          kind: "player-corp-issued-rearm", binding: view.binding, ammoBefore: rearmAmmoState(view.contents), requests: next.requests, outputs: next.outputs } };
        const saved = inventory.updateInventoryItemsAtomic([root.itemID], item => ({ ...item, issuedRearm: plan }));
        if (!saved?.success) return { success: false, errorMsg: "PLAYER_CORP_REARM_PLAN_SAVE_PENDING" };
        if (JSON.stringify(inventory.findItemById(root.itemID)?.issuedRearm) !== JSON.stringify(plan)) return { success: false, pending: true, errorMsg: "PLAYER_CORP_REARM_PLAN_READBACK_PENDING" };
      }
      const fence = deps.flushItems();
      if (!fence?.success || fence.durable !== true) return { success: false, pending: true, errorMsg: "PLAYER_CORP_REARM_PLAN_SAVE_PENDING" };
      if (Object.hasOwn(plan, "previousKey")) {
        const retired = retirePreviousRearm(member, hull, plan, true);
        if (!retired.success) return retired;
        plan = retired.plan;
      }
      // No await separates this custody/capacity validation from the owner's
      // atomic exchange. A duplicate receipt is checked before any new plan.
      const current = rearmView(member, hull);
      if (JSON.stringify(rearmAmmoState(current.contents)) !== JSON.stringify(plan.fingerprint.ammoBefore)) throw new Error("PLAYER_CORP_REARM_AMMO_CHANGED");
      const limits = deps.rearmLimits(member, current.root);
      const charges = kitOf(current.rung).charges;
      for (const line of charges) {
        const present = current.contents.filter(row => row.categoryID === CHARGE_CATEGORY_ID && row.typeID === line.typeID)
          .reduce((sum, row) => sum + quantityOf(row), 0);
        const drawn = plan.fingerprint.requests.filter(row => row.expectedOwnerID === member.corporationID && row.expectedTypeID === line.typeID)
          .reduce((sum, row) => sum + row.quantity, 0);
        if (drawn > Math.max(0, line.quantity - present)) throw new Error("PLAYER_CORP_REARM_PLAN_INVALID");
        for (const output of plan.fingerprint.outputs.filter(row => row.typeID === line.typeID && row.flagID !== CARGO_FLAG)) {
          const module = current.modules.find(([flag]) => flag === output.flagID);
          const compatibility = limits.chargeCompatibility(module[1], line.typeID);
          const loaded = current.contents.filter(row => row.flagID === output.flagID && row.categoryID === CHARGE_CATEGORY_ID)
            .reduce((sum, row) => sum + quantityOf(row), 0);
          const adding = plan.fingerprint.outputs.filter(row => row.flagID === output.flagID).reduce((sum, row) => sum + row.quantity, 0);
          if (!compatibility?.accepted || compatibility.capacity?.status !== "authoritative" || loaded + adding > compatibility.maximumQuantity) throw new Error("PLAYER_CORP_REARM_CHARGE_REFUSED");
        }
      }
      const cargoRows = current.contents.filter(row => row.flagID === CARGO_FLAG);
      let volume = cargoRows.reduce((sum, row) => sum + quantityOf(row) * row.volume, 0);
      const volumeOf = typeID => {
        const row = current.contents.find(row => row.typeID === typeID) || inventory.findItemById(plan.fingerprint.requests.find(row => row.expectedTypeID === typeID)?.itemID);
        if (!Number.isFinite(row?.volume) || row.volume < 0) throw new Error("PLAYER_CORP_REARM_VOLUME_UNAVAILABLE");
        return row.volume;
      };
      for (const input of plan.fingerprint.requests.filter(row => row.expectedOwnerID === member.characterID)) volume -= input.quantity * volumeOf(input.expectedTypeID);
      for (const output of plan.fingerprint.outputs.filter(row => row.flagID === CARGO_FLAG)) volume += output.quantity * volumeOf(output.typeID);
      if (!Number.isFinite(volume) || volume > limits.cargoCapacity + 1e-8) throw new Error("PLAYER_CORP_REARM_CARGO_FULL");
      const eligible = new Map(corpItems(member.corporationID, view.office)
        .filter(row => row.divisionFlag === consumablesFlag(member.corporationID)).map(row => [row.itemID, row]));
      if (plan.fingerprint.requests.some(row => row.expectedOwnerID === member.corporationID &&
          (!eligible.has(row.itemID) || eligible.get(row.itemID).locationID !== row.expectedLocationID || eligible.get(row.itemID).flagID !== row.expectedFlagID))) {
        inventory.updateInventoryItemsAtomic([root.itemID], item => { const { issuedRearm, ...rest } = item; return rest; });
        return { success: false, errorMsg: "PLAYER_CORP_REARM_STOCK_CHANGED" };
      }
      const result = inventory.exchangeInventoryItemStacksIdempotent(plan.fingerprint.requests, plan.fingerprint.outputs, {
        receiptKey: plan.key, fingerprint: plan.fingerprint });
      if (result?.success && result.durable === true && rearmReceipt(inventory, plan).done) {
        const expected = new Map(plan.fingerprint.ammoBefore);
        for (const row of plan.fingerprint.requests.filter(row => row.expectedOwnerID === member.characterID)) {
          const key = `${row.expectedTypeID}:${row.expectedFlagID}`;
          expected.set(key, (expected.get(key) || 0) - row.quantity);
        }
        for (const row of plan.fingerprint.outputs) {
          const key = `${row.typeID}:${row.flagID}`;
          expected.set(key, (expected.get(key) || 0) + row.quantity);
        }
        if (JSON.stringify(rearmAmmoState(rearmView(member, hull).contents)) !== JSON.stringify([...expected].filter(([, quantity]) => quantity > 0).sort(([a], [b]) => a.localeCompare(b)))) throw new Error("PLAYER_CORP_REARM_READBACK_PENDING");
        return { success: true, durable: true };
      }
      // A definitive custody refusal has made no inventory mutation. Drop only
      // that untouched plan so the ordinary queue can wait for new real stock.
      if (result?.ambiguous !== true && ["ITEM_CUSTODY_CHANGED", "ITEM_NOT_FOUND"].includes(result?.errorMsg) && rearmReceipt(inventory, plan).missing) {
        inventory.updateInventoryItemsAtomic([root.itemID], item => { const { issuedRearm, ...rest } = item; return rest; });
        return { success: false, errorMsg: "PLAYER_CORP_REARM_STOCK_CHANGED" };
      }
      return { success: false, pending: true, errorMsg: result?.errorMsg || "PLAYER_CORP_REARM_ACK_PENDING" };
    } catch (error) { return { success: false, pending: true, errorMsg: error.message }; }
  }

  return Object.freeze({ heldItemIDs, prepareDismissalReturns, returnDismissalItem, dismissalOffice, withOfficeCounts, returnShip, shipStands, takeKit, rearmStatus, rearmIssuedHull, kitAvailable, kitDeliveryOffice, kitLinesOf, kitOwnAt, kitShortAt, kitOf, kitOfficeOf, modulesByFlagOf });
}

module.exports = { STATION_HANGAR_FLAG, boundID, createKitTaker, kitOf, quantityOf, returnedItemID };
