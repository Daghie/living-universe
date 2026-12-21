"use strict";

// Simulated PI colonies (PI phase 2): one small record per member and
// planet, the rate it makes (lib/pi/piRates) and its setup fee. Nothing runs
// between pickups; at a pickup the colony has made perHour times the hours
// since the last one, until its storage is full: the Command Center's and the
// launchpad's capacity in m3 (eve.js's type capacity, 500 + 10,000), less what
// is already stored (carry), divided by the product's volume (eve.js's type
// volume). A full colony stops making anything (nothing is lost, nothing
// wraps) until a pickup empties it. The member keeps its extractor program
// running (an NPC member restarts it as a player would; eve.js programs last
// 14 days at most), so storage is the only stop.
//
// Record: /piColonies/<corpID>/<characterID>/<planetID> =
//   { corporationID, characterID, planetID, solarSystemID, kind, product,
//     ccLevel, perHour, installedAt, setupPaid, setupPaidAt, setupFee,
//     setupAsk, setupRetryAt, setupError, lastPickupAt, carry, pickupRetryAt,
//     changes, pendingChange, lastChange, lastPickup, storageM3, pickedTrip }
//   carry: [{ typeID, quantity }] goods stored at the colony as the accrual
//     at lastPickupAt starts: what an earlier setup made (a CC level or
//     product change) and what the last pickup left for want of hold space.
//     The next pickup takes it first; it fills storage as much as new goods.
//   storageM3: the layout's storage (piRates storageM3); older records read it
//     from the rate.
//   pickedTrip: the last pickup trip applied (recordPickup is idempotent).
//   pickupRetryAt: the pickup (lib/pi/piPickups) is not tried before it (the
//     pilot could not pay the customs tax).
//
// The setup fee is paid on the first pickup (Phase 4 calls paySetup before
// it flies): the virtual Command Center (the region's lowest sell order of the
// planet's CC type, else its base price, else 90,000 ISK; no item) plus what
// eve.js would charge to build the colony (piRates constructionCost: pin base
// prices and the CC upgrade). It goes through eve.js's wallet as planetary
// construction (journal 98), keyed pi-setup:<corp>:<char>:<planet>:<installedAt>
// so a retry never charges twice and a later re-install pays again. The fee is
// fixed in the record before the charge so a retry asks the same amount. Not
// enough ISK: PI_SETUP_NO_FUNDS, retried a day later (cleared as that try
// starts); a colony set up otherwise meanwhile asks a fee of its own, keyed
// ...:s<n>, unless the refused one may have been charged since (feeToKeep).
//
// A change to a paid colony (a CC level or product change on the same
// planet) pays what it builds: the CC upgrade (eve.js upgradeCost from the
// old level to the new, nothing for a downgrade) plus the base price of every
// pin the new layout has that the old one did not (launchpad, ECUs, factories,
// from piRates for both setups). A change that builds nothing (a downgrade, a
// product on the same or fewer pins) applies at once, free. One that builds
// something waits as pendingChange { product, kind, ccLevel, perHour,
// inputsPerHour, constructionCost, fee, seq, key, retryAt, error } until
// payChange charges it, journal 98 like the setup, keyed
// pi-change:<corp>:<char>:<planet>:<installedAt>:<seq>:L<level>:<product> (seq:
// the colony's paid changes + 1), so a retry never charges twice. Until then
// the colony runs its old setup. When it lands, what the old setup made moves
// into carry (nothing is lost) and the new accrual starts. Not enough ISK:
// PI_CHANGE_NO_FUNDS, retried a day later.
//
// lastPickup { at, carried, tax, real }: the last finished pickup, for the
// Planets card once its line has left the corp's 30-line pickup log.
//
// createPiColonies({ repo, table, eveJs, rates, ccSellPrice?, regionOf?, now?, log? })
//   ccSellPrice(typeID, regionID) -> Promise<number | null>  (realMarket.lowestSell)
//   regionOf(solarSystemID) -> regionID

const { DEFAULT_ECU_TYPE_ID } = require("./piEveJs");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// A pickup is due two days after the last one (owner 8 Dec: was a week), or
// once storage is full but not sooner than a day after the last one (a colony
// a small hold left full).
const PICKUP_EVERY_MS = 2 * DAY_MS;
const REFILL_MIN_MS = DAY_MS;
// Hours a colony works when its storage is unknown: eve.js's longest program.
const UNKNOWN_STORAGE_HOURS = 336;
const CC_FALLBACK_PRICE = 90000;
const KINDS = Object.freeze(["extraction", "factory"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// What a colony holds at `nowMs`: its carry and what it made since its last
// pickup (or since its setup was paid), perHour times the hours until storage
// is full. storage: { capacityM3, volumeOf(typeID) }; without a capacity or
// a product volume (eve.js gave neither) the longest eve.js extractor program
// (14 days) caps it instead. -> { made, carry, hours (productive), full, fullAt (ms or
// null), usedM3, capacityM3 }. Nothing before the setup fee is paid.
function stockOf(record, nowMs, storage = {}) {
  const carry = mergeGoods(record && record.carry);
  const capacityM3 = Number(storage.capacityM3) > 0 ? Number(storage.capacityM3) : Infinity;
  const volumeOf = typeof storage.volumeOf === "function" ? storage.volumeOf : () => 0;
  const volume = (typeID) => Math.max(0, Number(volumeOf(typeID)) || 0);
  const carryM3 = carry.reduce((sum, line) => sum + line.quantity * volume(line.typeID), 0);
  const out = { made: 0, carry, hours: 0, full: false, fullAt: null, usedM3: carryM3, capacityM3 };
  if (!record || !record.setupPaid || !Number.isFinite(Number(nowMs))) return out;
  const since = Number(record.lastPickupAt || record.setupPaidAt || 0);
  if (!(since > 0)) return out;
  const perHour = Math.max(0, Number(record.perHour) || 0);
  const unit = volume(record.product);
  const room = Math.max(0, capacityM3 - carryM3);
  // Whole units that still fit (Infinity without a cap or a volume).
  const fits = Number.isFinite(room) && unit > 0 ? Math.floor(room / unit + 1e-9) : Infinity;
  const elapsedHours = Math.min(Number.isFinite(fits) ? Infinity : UNKNOWN_STORAGE_HOURS, Math.max(0, Number(nowMs) - since) / HOUR_MS);
  const raw = perHour * elapsedHours;
  out.made = Math.floor(Math.min(raw, fits) + 1e-9);
  out.hours = perHour > 0 && Number.isFinite(fits) ? Math.min(elapsedHours, fits / perHour) : elapsedHours;
  if (Number.isFinite(fits)) {
    out.fullAt = fits <= 0 ? since : perHour > 0 ? since + Math.ceil((fits / perHour) * HOUR_MS) : null;
    out.full = fits <= 0 || (perHour > 0 && raw + 1e-9 >= fits);
  }
  out.usedM3 = carryM3 + out.made * unit;
  return out;
}

// Whole units a colony has made by `nowMs` (see stockOf).
function accrued(record, nowMs, storage = {}) {
  return stockOf(record, nowMs, storage).made;
}

// When the next pickup is due: two days after the last one, or when storage
// is full, not sooner than a day after the last one. null before the setup.
function nextPickupOf(record, storage = {}) {
  if (!record || !record.setupPaid) return null;
  const since = Number(record.lastPickupAt || record.setupPaidAt || 0);
  if (!(since > 0)) return null;
  const due = since + PICKUP_EVERY_MS;
  const { fullAt } = stockOf(record, since, storage);
  return fullAt === null ? due : Math.min(due, Math.max(fullAt, since + REFILL_MIN_MS));
}

function mergeGoods(...lists) {
  const byType = new Map();
  for (const list of lists) {
    for (const entry of list || []) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      const quantity = toPositiveInt(entry && entry.quantity, 0);
      if (typeID && quantity) byType.set(typeID, (byType.get(typeID) || 0) + quantity);
    }
  }
  return [...byType.entries()].sort((a, b) => a[0] - b[0]).map(([typeID, quantity]) => ({ typeID, quantity }));
}

// `list` less `minus`, per type (never below 0).
function subtractGoods(list, minus) {
  const less = new Map(mergeGoods(minus).map((line) => [line.typeID, line.quantity]));
  return mergeGoods(list).map((line) => ({ typeID: line.typeID, quantity: line.quantity - (less.get(line.typeID) || 0) }))
    .filter((line) => line.quantity > 0);
}

// setupAsk counts the fees dropped after a no-funds refusal (a new setup asks
// its own amount, under its own key); 0 keeps the key of older records.
// setupSeq is the same count on records saved before setupAsk: no longer
// raised, kept in their key, so a saved key never changes.
function setupKey(record) {
  const seq = toPositiveInt(record.setupSeq, 0);
  const ask = toPositiveInt(record.setupAsk, 0);
  return `pi-setup:${record.corporationID}:${record.characterID}:${record.planetID}:${record.installedAt}${seq ? `:${seq}` : ""}${ask ? `:s${ask}` : ""}`;
}

const NO_FUNDS = /INSUFFICIENT|NOT_ENOUGH|NO_FUNDS/i;

function changeKey(record, seq, rate) {
  return `pi-change:${record.corporationID}:${record.characterID}:${record.planetID}:${record.installedAt}:${seq}:L${rate.ccLevel}:${rate.product}`;
}

// The pins a rate's layout builds: { [pinTypeID]: count }.
function pinCounts(rate) {
  const out = {};
  const add = (typeID, count) => {
    const id = toPositiveInt(typeID, 0);
    const n = toPositiveInt(count, 0);
    if (id && n) out[id] = (out[id] || 0) + n;
  };
  const pins = (rate && rate.pins) || {};
  add(pins.launchpad, 1);
  add(pins.ecu || DEFAULT_ECU_TYPE_ID, ((rate && rate.extractors) || []).length);
  for (const [typeID, count] of Object.entries((rate && rate.factories) || {})) add(typeID, count);
  return out;
}

const sameSetup = (a, b) => Boolean(a && b) && a.product === b.product && a.ccLevel === b.ccLevel && a.kind === b.kind;

function createPiColonies(deps = {}) {
  const { repo, table, eveJs, rates } = deps;
  for (const [name, value] of Object.entries({ repo, table, eveJs, rates })) {
    if (!value) throw new TypeError(`createPiColonies requires ${name}`);
  }
  const ccSellPrice = typeof deps.ccSellPrice === "function" ? deps.ccSellPrice : null;
  const regionOf = typeof deps.regionOf === "function" ? deps.regionOf : () => 0;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const paying = new Set(); // keys with a charge in flight

  function warn(message) {
    if (log) log.warn(`[piColonies] ${message}`);
  }

  const pathOf = (corpID, characterID, planetID) => `/piColonies/${corpID}/${characterID}/${planetID}`;

  const volumeOf = (typeID) => (typeof eveJs.commodityVolume === "function" ? eveJs.commodityVolume(typeID) : 0);
  const unknownStorage = new Set(); // planets warned about once

  // The colony's storage: its saved storageM3, else its rate's (older records).
  function storageOf(record) {
    let capacityM3 = Number(record && record.storageM3) || 0;
    if (!(capacityM3 > 0) && record && record.planetID) {
      const rate = rates.rateFor({ planetID: record.planetID, product: record.product, ccLevel: record.ccLevel, kind: record.kind });
      capacityM3 = (rate && !rate.reason && Number(rate.storageM3)) || 0;
    }
    if (record && record.planetID && !(capacityM3 > 0 && Number(volumeOf(record.product)) > 0) && !unknownStorage.has(record.planetID)) {
      unknownStorage.add(record.planetID);
      warn(`colony ${record.planetID}: storage or product volume unknown, output capped at ${UNKNOWN_STORAGE_HOURS} hours`);
    }
    return { capacityM3, volumeOf };
  }

  function read(path) {
    const result = repo.read(table, path);
    return result && result.success ? result.data : null;
  }

  function save(record) {
    const written = repo.write(table, pathOf(record.corporationID, record.characterID, record.planetID), record);
    if (written && written.success === false) {
      warn(`colony ${record.planetID} of ${record.characterID} not saved: ${written.errorMsg || "write failed"}`);
      return null;
    }
    return record;
  }

  function get(corporationID, characterID, planetID) {
    const record = read(pathOf(toPositiveInt(corporationID), toPositiveInt(characterID), toPositiveInt(planetID)));
    return record && record.planetID ? record : null;
  }

  // Colonies of the corp, or of one member.
  function list(corporationID, characterID = 0) {
    const corpID = toPositiveInt(corporationID);
    if (!corpID) return [];
    const member = toPositiveInt(characterID);
    const byMember = member ? { [member]: read(`/piColonies/${corpID}/${member}`) || {} } : read(`/piColonies/${corpID}`) || {};
    const out = [];
    for (const planets of Object.values(byMember || {})) {
      for (const record of Object.values(planets || {})) if (record && record.planetID) out.push(record);
    }
    return out.sort((a, b) => a.characterID - b.characterID || a.planetID - b.planetID);
  }

  // What a change of a paid colony builds: the CC upgrade and the pins the
  // new layout adds. -> { commandCenter, pins, total }
  function changeFee(existing, rate) {
    const commandCenter = Math.max(0, Math.round(eveJs.upgradeCost(rate.ccLevel) - eveJs.upgradeCost(existing.ccLevel)));
    const before = rates.rateFor({ planetID: existing.planetID, product: existing.product, ccLevel: existing.ccLevel, kind: existing.kind });
    let pins = 0;
    if (before && !before.reason) {
      const had = pinCounts(before);
      for (const [typeID, count] of Object.entries(pinCounts(rate))) {
        pins += Math.max(0, count - (had[typeID] || 0)) * eveJs.basePrice(Number(typeID));
      }
    } else {
      // The old setup no longer rates: its saved construction less its CC upgrade.
      const pinsOf = (cost, level) => Math.max(0, (Number(cost) || 0) - eveJs.upgradeCost(level));
      pins = Math.max(0, pinsOf(rate.constructionCost, rate.ccLevel) - pinsOf(existing.constructionCost, existing.ccLevel));
    }
    pins = Math.round(pins);
    return { commandCenter, pins, total: commandCenter + pins };
  }

  // The setup fields of a rate (or a pending change), as the record keeps them.
  const setupOf = (rate) => ({
    kind: rate.kind,
    product: rate.product,
    ccLevel: rate.ccLevel,
    perHour: rate.perHour,
    inputsPerHour: rate.inputsPerHour,
    constructionCost: rate.constructionCost,
    storageM3: Number(rate.storageM3) || 0,
  });

  // A paid colony takes a new setup at `at`: what the old one made so far
  // moves into carry and the new accrual starts.
  function applySetup(existing, setup, at, extra = {}) {
    const made = accrued(existing, at, storageOf(existing));
    return {
      ...existing,
      ...setup,
      carry: mergeGoods(existing.carry, made > 0 ? [{ typeID: existing.product, quantity: made }] : []),
      lastPickupAt: at,
      pendingChange: null,
      ...extra,
    };
  }

  // A paid colony asked for the setup of `rate`: free, it applies now; else
  // it waits as pendingChange (a no-funds wait carries over to a replacement).
  function planChange(existing, rate, at) {
    const fee = changeFee(existing, rate);
    if (!(fee.total > 0)) return applySetup(existing, setupOf(rate), at, { lastChange: { fee, at } });
    const seq = (Number(existing.changes) || 0) + 1;
    const retryAt = (existing.pendingChange && existing.pendingChange.retryAt) || null;
    return { ...existing, pendingChange: { ...setupOf(rate), fee, seq, key: changeKey(existing, seq, rate), askedAt: at, retryAt, error: null } };
  }

  // The setup fee that may have been charged, as it must be kept (under its
  // key), or null when nothing was: none fixed, or definitely refused for want
  // of ISK by the last try (a try clears the refusal of the one before as it
  // starts, so a refusal on record is never older than a charge that landed),
  // and no charge of it is in flight.
  function feeToKeep(record) {
    const fee = (record && record.setupFee) || null;
    if (!fee || record.setupError !== "PI_SETUP_NO_FUNDS" || paying.has(setupKey(record))) return fee;
    return null;
  }

  // Sets up (or changes) a member's colony on a planet. The rate is sampled
  // now and kept in the record. Same product and CC level: the record is
  // returned as it is (a change still waiting for its fee is dropped). A
  // change of a paid colony that builds nothing applies now, free; one that
  // builds something waits for payChange (see the top). An unpaid colony
  // just takes the new setup.
  function install({ corporationID, characterID, planetID, product, ccLevel = 0, kind = null } = {}) {
    const corpID = toPositiveInt(corporationID);
    const charID = toPositiveInt(characterID);
    const planet = toPositiveInt(planetID);
    if (!corpID || !charID || !planet) return { success: false, errorMsg: "PI_COLONY_REQUIRED" };
    const rate = rates.rateFor({ planetID: planet, product, ccLevel, kind: KINDS.includes(kind) ? kind : null });
    if (rate.reason) return { success: false, errorMsg: rate.reason, data: { rate } };
    const existing = get(corpID, charID, planet);
    if (sameSetup(existing, rate)) {
      if (!existing.pendingChange) return { success: true, data: { record: existing, created: false } };
      const kept = save({ ...existing, pendingChange: null });
      return kept ? { success: true, data: { record: kept, created: false } } : { success: false, errorMsg: "PI_COLONY_NOT_SAVED" };
    }
    const at = now();
    if (existing && existing.setupPaid) {
      if (sameSetup(existing.pendingChange, rate)) return { success: true, data: { record: existing, created: false } };
      const record = planChange(existing, rate, at);
      if (!save(record)) return { success: false, errorMsg: "PI_COLONY_NOT_SAVED" };
      return { success: true, data: { record, created: false } };
    }
    const meta = eveJs.planetMeta(planet);
    // A setup fee refused for want of ISK was never charged: the new setup asks
    // its own, under a new key (setupAsk).
    const feeKept = feeToKeep(existing);
    const refused = Boolean(existing && existing.setupFee && !feeKept);
    const record = {
      corporationID: corpID,
      characterID: charID,
      planetID: planet,
      solarSystemID: toPositiveInt(meta && meta.solarSystemID),
      ...setupOf(rate),
      installedAt: existing ? existing.installedAt : at,
      setupPaid: false,
      setupPaidAt: null,
      setupFee: feeKept,
      setupSeq: existing ? toPositiveInt(existing.setupSeq, 0) : 0,
      setupAsk: (existing ? toPositiveInt(existing.setupAsk, 0) : 0) + (refused ? 1 : 0),
      setupRetryAt: null,
      setupError: null,
      lastPickupAt: null,
      carry: [],
      pickupRetryAt: existing ? existing.pickupRetryAt || null : null,
    };
    if (!save(record)) return { success: false, errorMsg: "PI_COLONY_NOT_SAVED" };
    return { success: true, data: { record, created: !existing } };
  }

  function remove(corporationID, characterID, planetID) {
    const record = get(corporationID, characterID, planetID);
    if (!record) return false;
    if (typeof repo.remove === "function") repo.remove(table, pathOf(record.corporationID, record.characterID, record.planetID));
    else repo.write(table, pathOf(record.corporationID, record.characterID, record.planetID), null);
    return true;
  }

  async function commandCenterPrice(meta) {
    const pins = (meta && eveJs.pinTypesFor(meta.typeID)) || {};
    const typeID = toPositiveInt(pins.command);
    if (typeID && ccSellPrice) {
      try {
        const price = Number(await ccSellPrice(typeID, toPositiveInt(regionOf(meta.solarSystemID))));
        if (price > 0) return { typeID, price: Math.round(price), source: "market" };
      } catch (error) {
        warn(`CC price for ${typeID} failed: ${error.message}`);
      }
    }
    const base = typeID ? eveJs.basePrice(typeID) : 0;
    return base > 0 ? { typeID, price: Math.round(base), source: "base" } : { typeID, price: CC_FALLBACK_PRICE, source: "fallback" };
  }

  // Charges the setup fee once. -> { success, errorMsg?, data: { record, charged, retryAt? } }
  async function paySetup(corporationID, characterID, planetID) {
    let record = get(corporationID, characterID, planetID);
    if (!record) return { success: false, errorMsg: "PI_NO_COLONY" };
    if (record.setupPaid) return { success: true, data: { record, charged: false } };
    const at = now();
    if (record.setupRetryAt && at < record.setupRetryAt) {
      return { success: false, errorMsg: "PI_SETUP_NO_FUNDS", data: { record, retryAt: record.setupRetryAt } };
    }
    const key = setupKey(record);
    if (paying.has(key)) return { success: false, errorMsg: "PI_SETUP_IN_FLIGHT", data: { record } };
    paying.add(key);
    try {
      const meta = eveJs.planetMeta(record.planetID);
      if (!record.setupFee) {
        const cc = await commandCenterPrice(meta);
        const construction = Math.max(0, Math.round(Number(record.constructionCost) || 0));
        const current = get(corporationID, characterID, planetID);
        if (!current) return { success: false, errorMsg: "PI_NO_COLONY" };
        const fixed = { ...current, setupError: null, setupFee: { commandCenter: cc.price, commandCenterSource: cc.source, construction, total: cc.price + construction } };
        // Never charge an amount that is not on record: a retry must ask the same.
        if (!save(fixed)) return { success: false, errorMsg: "PI_COLONY_NOT_SAVED", data: { record } };
        record = fixed;
      } else if (record.setupError === "PI_SETUP_NO_FUNDS") {
        // A new try: an earlier one's refusal says nothing about it, and a
        // charge that lands while its writes are lost must not read as refused.
        const started = { ...record, setupError: null };
        if (!save(started)) return { success: false, errorMsg: "PI_COLONY_NOT_SAVED", data: { record } };
        record = started;
      }
      const name = (meta && meta.itemName) || `planet ${record.planetID}`;
      const charged = await eveJs.chargeMember({
        characterID: record.characterID,
        amount: record.setupFee.total,
        entryTypeID: eveJs.journal.PLANETARY_CONSTRUCTION,
        description: `Planetary construction on ${name}`,
        referenceID: record.planetID,
        key,
      });
      // Read again after the await: a colony removed meanwhile is not written back.
      const fresh = get(corporationID, characterID, planetID);
      if (charged.success) {
        const paidAt = now();
        if (!fresh) return { success: true, data: { record, charged: true } };
        record = { ...fresh, setupPaid: true, setupPaidAt: paidAt, lastPickupAt: paidAt, setupRetryAt: null, setupError: null, carry: [] };
        save(record); // if this write fails the retry's same key answers duplicate
        return { success: true, data: { record, charged: true } };
      }
      if (!fresh) return { success: false, errorMsg: "PI_NO_COLONY" };
      if (NO_FUNDS.test(String(charged.errorMsg || ""))) {
        record = { ...fresh, setupRetryAt: at + DAY_MS, setupError: "PI_SETUP_NO_FUNDS" };
        save(record);
        return { success: false, errorMsg: "PI_SETUP_NO_FUNDS", data: { record, retryAt: record.setupRetryAt } };
      }
      // Unknown outcome or another failure: try again next time, same key.
      warn(`setup charge for ${key} failed: ${charged.errorMsg}`);
      record = { ...fresh, setupError: String(charged.errorMsg || "PI_SETUP_FAILED") };
      save(record);
      return { success: false, errorMsg: charged.errorMsg || "PI_SETUP_FAILED", data: { record } };
    } finally {
      paying.delete(key);
    }
  }

  // Charges a paid colony's pending change once and applies it.
  // -> { success, errorMsg?, data: { record, charged, retryAt? } }
  async function payChange(corporationID, characterID, planetID) {
    let record = get(corporationID, characterID, planetID);
    if (!record) return { success: false, errorMsg: "PI_NO_COLONY" };
    const pending = record.pendingChange;
    if (!pending || !record.setupPaid) return { success: true, data: { record, charged: false } };
    const at = now();
    if (pending.retryAt && at < pending.retryAt) {
      return { success: false, errorMsg: "PI_CHANGE_NO_FUNDS", data: { record, retryAt: pending.retryAt } };
    }
    if (paying.has(pending.key)) return { success: false, errorMsg: "PI_CHANGE_IN_FLIGHT", data: { record } };
    paying.add(pending.key);
    try {
      const meta = eveJs.planetMeta(record.planetID);
      const name = (meta && meta.itemName) || `planet ${record.planetID}`;
      const charged = await eveJs.chargeMember({
        characterID: record.characterID,
        amount: pending.fee.total,
        entryTypeID: eveJs.journal.PLANETARY_CONSTRUCTION,
        description: `Planetary construction on ${name}`,
        referenceID: record.planetID,
        key: pending.key,
      });
      // Read again after the await: a colony removed meanwhile is not written back.
      const fresh = get(corporationID, characterID, planetID);
      if (charged.success) {
        const paidAt = now();
        if (!fresh) return { success: true, data: { record, charged: true } };
        // What was charged is applied. A different change asked for meanwhile
        // is priced again from the setup just built.
        record = applySetup(fresh, setupOf(pending), paidAt, { changes: pending.seq, lastChange: { fee: pending.fee, at: paidAt, key: pending.key } });
        const next = fresh.pendingChange;
        if (next && next.key !== pending.key && !sameSetup(next, record)) {
          const rate = rates.rateFor({ planetID: record.planetID, product: next.product, ccLevel: next.ccLevel, kind: next.kind });
          if (!rate.reason) record = planChange(record, rate, paidAt);
        }
        save(record); // if this write fails the retry's same key answers duplicate
        return { success: true, data: { record, charged: true } };
      }
      if (!fresh) return { success: false, errorMsg: "PI_NO_COLONY" };
      const same = fresh.pendingChange && fresh.pendingChange.key === pending.key;
      if (NO_FUNDS.test(String(charged.errorMsg || ""))) {
        record = same ? { ...fresh, pendingChange: { ...fresh.pendingChange, retryAt: at + DAY_MS, error: "PI_CHANGE_NO_FUNDS" } } : fresh;
        save(record);
        return { success: false, errorMsg: "PI_CHANGE_NO_FUNDS", data: { record, retryAt: at + DAY_MS } };
      }
      warn(`change charge for ${pending.key} failed: ${charged.errorMsg}`);
      record = same ? { ...fresh, pendingChange: { ...fresh.pendingChange, error: String(charged.errorMsg || "PI_CHANGE_FAILED") } } : fresh;
      save(record);
      return { success: false, errorMsg: charged.errorMsg || "PI_CHANGE_FAILED", data: { record } };
    } finally {
      paying.delete(pending.key);
    }
  }

  // A finished pickup, kept on the colony for the Planets card.
  function notePickup(corporationID, characterID, planetID, { at = now(), carried = 0, tax = 0, real = false } = {}) {
    const record = get(corporationID, characterID, planetID);
    if (!record) return null;
    return save({ ...record, lastPickup: { at: Number(at) || 0, carried: Math.max(0, Math.round(Number(carried) || 0)), tax: Math.max(0, Number(tax) || 0), real: real === true } });
  }

  // A pickup fixed its goods at `at`: it took `taken`, and `left` (what did
  // not fit the hold) stays stored as carry; the next accrual starts at `at`.
  // Applied once per tripID. A setup change applied after `at` already moved
  // the whole stock into carry: what was taken comes off it instead (`taken`:
  // what the trip removed, its unscaled stock less `left`; what was made
  // between `at` and the change under the old storage cap is not recounted). Without
  // `left` (a trip saved by an older version) the carry is emptied.
  function recordPickup(corporationID, characterID, planetID, at = now(), { tripID = null, left = null, taken = null } = {}) {
    const record = get(corporationID, characterID, planetID);
    if (!record || !record.setupPaid) return null;
    if (tripID && record.pickedTrip === tripID) return record;
    const mark = tripID ? { pickedTrip: tripID } : {};
    if (Number(record.lastPickupAt) > Number(at) && Array.isArray(taken)) {
      return save({ ...record, carry: subtractGoods(record.carry, taken), pickupRetryAt: null, ...mark });
    }
    return save({ ...record, lastPickupAt: at, carry: mergeGoods(left || []), pickupRetryAt: null, ...mark });
  }

  // The pilot could not pay the pickup's customs tax: no new trip before `untilMs`.
  // taxCarry (optional): the customs tax lines the aborted trip already charged,
  // { epoch, tax: { import?, export? } }, so the next trip for the same pickup
  // charges the same amounts under the same keys (never twice).
  function deferPickup(corporationID, characterID, planetID, untilMs, taxCarry = null) {
    const record = get(corporationID, characterID, planetID);
    if (!record) return null;
    return save({ ...record, pickupRetryAt: Number(untilMs) || null, ...(taxCarry ? { taxCarry } : {}) });
  }

  return Object.freeze({
    get,
    list,
    install,
    feeToKeep,
    remove,
    paySetup,
    payChange,
    notePickup,
    recordPickup,
    deferPickup,
    carryOf: (record) => mergeGoods(record && record.carry),
    accrued: (record, nowMs = now()) => accrued(record, nowMs, storageOf(record)),
    stock: (record, nowMs = now()) => stockOf(record, nowMs, storageOf(record)),
    nextPickupAt: (record) => nextPickupOf(record, storageOf(record)),
  });
}

module.exports = { createPiColonies, accrued, stockOf, nextPickupOf, mergeGoods, subtractGoods, pinCounts, setupKey, CC_FALLBACK_PRICE, PICKUP_EVERY_MS, REFILL_MIN_MS, UNKNOWN_STORAGE_HOURS };
