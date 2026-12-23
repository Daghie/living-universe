"use strict";

// The only file of the mod that touches eve.js's planetary industry code
// (PI phase 2). Colonies are simulated: the mod keeps a small record per
// colony (lib/pi/colonies) and works out its output from eve.js's own
// extraction formula and schematics (lib/pi/piRates). Fees, taxes and goods
// go through eve.js's wallet and item calls.
//
// createPiEveJs(deps), deps are eve.js modules (lib/runtimeAccess GAME_MODULES):
//   planetRuntimeStore    getOrCreatePlanetResources, getResourceLayer,
//                         estimateProgramResult, evaluateResourceValueAt,
//                         _testing.getEcuProgramOutput (optional)
//   planetStaticData      getPlanetResourceTypeIDs, getAllSchematics,
//                         getSchematicsByOutputTypeID, getCPUAndPowerForPinType,
//                         getTypeBasePrice, getCommandCenterUpgradeCost,
//                         COMMAND_CENTER_INFO_BY_LEVEL, getCommodityTier,
//                         getTypeAttribute, ATTRIBUTE, listPITypeInfos
//   planetOrbitalState    buildDefaultCustomsOfficeItemID, listOrbitalsForPlanet,
//                         resolveOrbitalOrDefaultByID, peekOrbitalOwnerID, getTaxRate
//   planetCostCalculator  calculateExportTax, calculateImportTax, PI_JOURNAL_ENTRY_TYPE
//   walletState           adjustCharacterBalanceAsync
//   corpWalletState       adjustCorporationWalletDivisionBalanceAsync
//   referenceData         readStaticRows, TABLE (planet rows: eve.js has no
//                         exported planet meta getter)
//   home                  lib/lu/playerCorpHome (dropToHangar), for goods
//   walletsDurable        () -> { success }, the members' wallet table flushed (optional)
//
// Nothing here writes eve.js state except getOrCreatePlanetResources (which
// creates the planet's deterministic resource record the first time, as eve.js
// does when a player opens the planet), the wallet calls and dropToHangar.

const JOURNAL = Object.freeze({ PLANETARY_IMPORT_TAX: 96, PLANETARY_EXPORT_TAX: 97, PLANETARY_CONSTRUCTION: 98 });
const ATTRIBUTE_FALLBACK = Object.freeze({ EXTRACTOR_HEAD_CPU: 1690, EXTRACTOR_HEAD_POWER: 1691 });
// eve.js planetRuntimeStore constants (FILETIME ticks).
const SECOND_TICKS = 10000000;
const HOUR_TICKS = 3600 * SECOND_TICKS;
const DEFAULT_ECU_TYPE_ID = 2848;
// eve.js planetOrbitalState GROUP_PLANETARY_CUSTOMS_OFFICES.
const CUSTOMS_OFFICE_GROUP_ID = 1025;
const INTERBUS_OWNER_ID = 1000148;
const INTERBUS_TAX_RATE = 0.17;
// eve.js's own type data, for a planetStaticData without the type row:
// storage capacity in m3 by pin entity (every planet type's pins alike) and
// volume in m3 by commodity tier (P0..P4).
const PIN_CAPACITY_FALLBACK = Object.freeze({ command: 500, spaceport: 10000, storage: 12000 });
const COMMODITY_VOLUME_FALLBACK = Object.freeze([0.005, 0.19, 0.75, 3, 50]);
// The master wallet division (corpWalletState CORPORATION_WALLET_KEY_START).
const CORP_MASTER_WALLET_KEY = 1000;

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = toInt(value, 0);
  return numeric > 0 ? numeric : fallback;
}

function createPiEveJs(deps = {}) {
  const { planetRuntimeStore, planetStaticData } = deps;
  for (const [name, value] of Object.entries({ planetRuntimeStore, planetStaticData })) {
    if (!value) throw new TypeError(`createPiEveJs requires ${name}`);
  }
  const planetOrbitalState = deps.planetOrbitalState || null;
  const planetCostCalculator = deps.planetCostCalculator || null;
  const walletState = deps.walletState || null;
  const corpWalletState = deps.corpWalletState || null;
  const referenceData = deps.referenceData || null;
  const home = deps.home || null;
  // () -> { success }: members' wallets on disk now (the member table's sync flush).
  const walletsDurable = typeof deps.walletsDurable === "function" ? deps.walletsDurable : null;

  let planets = null; // planetID -> meta
  let planetsBySystem = null; // solarSystemID -> [meta], built with `planets`
  let pinTypesByPlanetType = null; // planetTypeID -> { command, ecu, launchpad, basic, advanced, highTech }
  let pinEntityByType = null; // pin typeID -> eve.js pinEntityType
  const ensuredPlanets = new Set();

  const journal = Object.freeze({
    ...JOURNAL,
    ...((planetCostCalculator && planetCostCalculator.PI_JOURNAL_ENTRY_TYPE) || {}),
  });

  // Planet meta the way eve.js's planetMgrService builds it from the
  // celestials table. A test (or a caller) may pass deps.planets instead.
  function planetIndex() {
    if (planets) return planets;
    const index = new Map();
    let rows = [];
    if (Array.isArray(deps.planets)) {
      rows = deps.planets;
    } else if (referenceData && typeof referenceData.readStaticRows === "function") {
      try {
        rows = referenceData.readStaticRows(referenceData.TABLE && referenceData.TABLE.CELESTIALS) || [];
      } catch (_) {
        rows = [];
      }
    }
    for (const row of rows) {
      if (!row) continue;
      if (!Array.isArray(deps.planets) && row.kind !== "planet" && row.groupName !== "Planet") continue;
      const planetID = toPositiveInt(row.planetID !== undefined ? row.planetID : row.itemID, 0);
      if (!planetID) continue;
      index.set(planetID, Object.freeze({
        planetID,
        solarSystemID: toPositiveInt(row.solarSystemID, 0),
        typeID: toPositiveInt(row.typeID, 0),
        celestialIndex: toInt(row.celestialIndex, 0),
        radius: Number(row.radius) || 0,
        position: row.position || { x: 0, y: 0, z: 0 },
        security: Number(row.security) || 0,
        itemName: String(row.itemName || `Planet ${planetID}`),
      }));
    }
    // An empty index (the celestials not loaded yet) is not kept: the next
    // call reads again instead of answering "unknown planet" for good.
    if (index.size > 0) {
      planets = index;
      planetsBySystem = new Map();
      for (const meta of [...index.values()].sort((a, b) => a.planetID - b.planetID)) {
        if (!planetsBySystem.has(meta.solarSystemID)) planetsBySystem.set(meta.solarSystemID, []);
        planetsBySystem.get(meta.solarSystemID).push(meta);
      }
    }
    return index;
  }

  function planetMeta(planetID) {
    return planetIndex().get(toPositiveInt(planetID, 0)) || null;
  }

  // The planets of one system, by planet ID (PI phase 3, the planet picker).
  function planetsInSystem(solarSystemID) {
    const wanted = toPositiveInt(solarSystemID, 0);
    if (!wanted) return [];
    planetIndex(); // builds the per-system index once the celestials are loaded
    return planetsBySystem ? (planetsBySystem.get(wanted) || []).slice() : [];
  }

  // Every PI good a schematic makes at tier 1 (P1), for the planner's
  // fallback when nothing is short.
  function tierOneGoods() {
    const found = new Set();
    for (const schematic of planetStaticData.getAllSchematics() || []) {
      for (const output of schematic.outputs || []) {
        const typeID = toPositiveInt(output && output.typeID, 0);
        if (typeID && commodityTier(typeID) === 1) found.add(typeID);
      }
    }
    return [...found].sort((a, b) => a - b);
  }

  function resourceTypesOf(planetTypeID) {
    const ids = planetStaticData.getPlanetResourceTypeIDs(toPositiveInt(planetTypeID, 0));
    return Array.isArray(ids) ? ids.map((id) => toPositiveInt(id, 0)).filter(Boolean) : [];
  }

  // The pin types each planet type builds, from eve.js's PI type list (each
  // pin type is restricted to one planet type).
  function pinTypesFor(planetTypeID) {
    if (!pinTypesByPlanetType) {
      pinTypesByPlanetType = new Map();
      pinEntityByType = new Map();
      const infos = typeof planetStaticData.listPITypeInfos === "function" ? planetStaticData.listPITypeInfos() : [];
      for (const info of infos || []) {
        const restriction = toPositiveInt(info && info.planetRestrictionTypeID, 0);
        if (!restriction || info.published === false) continue;
        const entry = pinTypesByPlanetType.get(restriction) || { command: 0, ecu: 0, launchpad: 0, storage: 0, basic: 0, advanced: 0, highTech: 0 };
        const typeID = toPositiveInt(info.typeID, 0);
        if (typeID && info.pinEntityType) pinEntityByType.set(typeID, String(info.pinEntityType));
        const slot = info.pinEntityType === "command" ? "command"
          : info.pinEntityType === "ecu" ? "ecu"
            : info.pinEntityType === "spaceport" ? "launchpad"
              : info.pinEntityType === "storage" ? "storage"
                : info.pinEntityType === "process" ? info.processorTier
                  : null;
        if (slot && entry[slot] === 0) entry[slot] = typeID;
        pinTypesByPlanetType.set(restriction, entry);
      }
    }
    return pinTypesByPlanetType.get(toPositiveInt(planetTypeID, 0)) || null;
  }

  // eve.js's type row (volume, capacity), or null.
  function typeRow(typeID) {
    const id = toPositiveInt(typeID, 0);
    if (!id) return null;
    if (typeof planetStaticData.getType === "function") return planetStaticData.getType(id) || null;
    if (typeof planetStaticData.getPITypeInfo === "function") return planetStaticData.getPITypeInfo(id) || null;
    return null;
  }

  // A storage pin's capacity in m3 (command center, launchpad, storage
  // facility), as eve.js's getPinCapacity reads it; 0 for other pins.
  function pinCapacity(typeID) {
    const capacity = Number((typeRow(typeID) || {}).capacity);
    if (Number.isFinite(capacity) && capacity > 0) return capacity;
    pinTypesFor(0); // builds the entity index
    return PIN_CAPACITY_FALLBACK[(pinEntityByType && pinEntityByType.get(toPositiveInt(typeID, 0))) || ""] || 0;
  }

  // A PI good's volume in m3 (eve.js getTypeVolume), else its tier's.
  function commodityVolume(typeID) {
    const volume = Number((typeRow(typeID) || {}).volume);
    if (Number.isFinite(volume) && volume > 0) return volume;
    const tier = commodityTier(typeID);
    return tier !== null && tier >= 0 && tier < COMMODITY_VOLUME_FALLBACK.length ? COMMODITY_VOLUME_FALLBACK[tier] : 0;
  }

  function pinUsage(typeID) {
    const usage = planetStaticData.getCPUAndPowerForPinType(toPositiveInt(typeID, 0)) || {};
    return { cpu: toInt(usage.cpuUsage, 0), power: toInt(usage.powerUsage, 0) };
  }

  // What one extractor head adds (ECU attributes, not in getCPUAndPowerForPinType).
  function headUsage(ecuTypeID) {
    const attribute = planetStaticData.ATTRIBUTE || {};
    const read = (id) => (typeof planetStaticData.getTypeAttribute === "function"
      ? Number(planetStaticData.getTypeAttribute(toPositiveInt(ecuTypeID, DEFAULT_ECU_TYPE_ID), id, 0)) || 0
      : 0);
    return {
      cpu: Math.trunc(read(attribute.EXTRACTOR_HEAD_CPU || ATTRIBUTE_FALLBACK.EXTRACTOR_HEAD_CPU)),
      power: Math.trunc(read(attribute.EXTRACTOR_HEAD_POWER || ATTRIBUTE_FALLBACK.EXTRACTOR_HEAD_POWER)),
    };
  }

  function commandCenter(level) {
    const table = planetStaticData.COMMAND_CENTER_INFO_BY_LEVEL || {};
    const info = table[toInt(level, -1)];
    if (!info) return null;
    return { level: toInt(level, 0), cpuOutput: toInt(info.cpuOutput, 0), powerOutput: toInt(info.powerOutput, 0), upgradeCost: Number(info.upgradeCost) || 0 };
  }

  // ISK to upgrade a new command center (level 0) to `level`.
  function upgradeCost(level) {
    return Math.max(0, Number(planetStaticData.getCommandCenterUpgradeCost(0, toInt(level, 0))) || 0);
  }

  function basePrice(typeID) {
    return Math.max(0, Number(planetStaticData.getTypeBasePrice(toPositiveInt(typeID, 0))) || 0);
  }

  function commodityTier(typeID) {
    if (typeof planetStaticData.getCommodityTier !== "function") return null;
    const tier = planetStaticData.getCommodityTier(toPositiveInt(typeID, 0));
    return tier === null || tier === undefined ? null : toInt(tier, null);
  }

  // The schematic making typeID (the first eve.js lists), or null.
  function schematicFor(typeID) {
    const list = planetStaticData.getSchematicsByOutputTypeID(toPositiveInt(typeID, 0)) || [];
    return list.length ? list[0] : null;
  }

  // Creates the planet's resource record the first time (eve.js's estimate
  // reads 0 without it). Deterministic, seeded from the planet.
  function ensureResources(planetID) {
    const id = toPositiveInt(planetID, 0);
    if (ensuredPlanets.has(id)) return true;
    const meta = planetMeta(id);
    if (!meta) return false;
    planetRuntimeStore.getOrCreatePlanetResources(meta, resourceTypesOf(meta.typeID));
    ensuredPlanets.add(id);
    return true;
  }

  // One read per calculation: every planetRuntimeStore read copies the whole
  // planet table, and one cold rate asked for it about 100 times. Inside
  // withPlanetRead the planet's record is read once, handed to eve.js's own
  // functions as their `state`, and dropped at the end. The calculation never
  // gives the thread back, so the record cannot change meanwhile.
  let held = null; // planetID -> { resourcesByPlanetID } | null

  function withPlanetRead(fn) {
    const outer = held;
    held = outer || new Map();
    try {
      return fn();
    } finally {
      held = outer;
    }
  }

  // The options naming the held record, or none (today's path, eve.js reads).
  function heldOptions(planetID) {
    const id = toPositiveInt(planetID, 0);
    if (!held) return [];
    if (!held.has(id)) {
      const meta = planetMeta(id);
      const record = meta ? planetRuntimeStore.getOrCreatePlanetResources(meta, resourceTypesOf(meta.typeID)) : null;
      if (record) ensuredPlanets.add(id);
      held.set(id, record ? { state: { resourcesByPlanetID: { [id]: record } } } : null);
    }
    const options = held.get(id);
    return options ? [options] : [];
  }

  function resourceLayer(planetID, resourceTypeID) {
    const options = heldOptions(planetID);
    if (!options.length && !ensureResources(planetID)) return null;
    return planetRuntimeStore.getResourceLayer(toPositiveInt(planetID, 0), toPositiveInt(resourceTypeID, 0), ...options) || null;
  }

  // Ranking only: eve.js's gaussian hotspot value, not the harmonic the
  // program estimate uses.
  function resourceValueAt(planetID, resourceTypeID, latitude, longitude) {
    if (typeof planetRuntimeStore.evaluateResourceValueAt !== "function") return null;
    const value = Number(planetRuntimeStore.evaluateResourceValueAt(toPositiveInt(planetID, 0), toPositiveInt(resourceTypeID, 0), latitude, longitude, ...heldOptions(planetID)));
    return Number.isFinite(value) ? value : null;
  }

  // eve.js's own program quote: { qtyToDistribute, cycleTime (ticks), numCycles }.
  function estimateProgram({ planetID, resourceTypeID, heads, headRadius, ecuTypeID }) {
    const [options] = heldOptions(planetID);
    if (!options && !ensureResources(planetID)) return { qtyToDistribute: 0, cycleTime: 0, numCycles: 0 };
    const result = planetRuntimeStore.estimateProgramResult({
      planetID: toPositiveInt(planetID, 0),
      resourceTypeID: toPositiveInt(resourceTypeID, 0),
      heads,
      headRadius,
      ecuTypeID: toPositiveInt(ecuTypeID, DEFAULT_ECU_TYPE_ID),
      ...options,
    }) || {};
    return {
      qtyToDistribute: Math.max(0, toInt(result.qtyToDistribute, 0)),
      cycleTime: Math.max(0, Number(result.cycleTime) || 0),
      numCycles: Math.max(0, toInt(result.numCycles, 0)),
    };
  }

  // eve.js getEcuProgramOutput (decay and noise), when eve.js exposes it;
  // otherwise the same formula with the ECU's attributes.
  function cycleOutput(qtyPerCycle, cycleTime, cycle, ecuTypeID) {
    const testing = planetRuntimeStore._testing;
    if (testing && typeof testing.getEcuProgramOutput === "function") {
      return Math.max(0, toInt(testing.getEcuProgramOutput(
        { qtyPerCycle, cycleTime, installTime: 0, typeID: ecuTypeID },
        (cycle + 1) * cycleTime,
      ), 0));
    }
    const attribute = planetStaticData.ATTRIBUTE || {};
    const read = (id, fallback) => (id && typeof planetStaticData.getTypeAttribute === "function"
      ? Number(planetStaticData.getTypeAttribute(ecuTypeID, id, fallback))
      : fallback);
    const decayFactor = read(attribute.ECU_DECAY_FACTOR, 0) || 0;
    const noiseFactor = read(attribute.ECU_NOISE_FACTOR, 0) || 0;
    const barWidth = (cycleTime / SECOND_TICKS) / 900;
    const t = (cycle + 0.5) * barWidth;
    const decayValue = qtyPerCycle / (1 + t * decayFactor);
    const phaseShift = qtyPerCycle ** 0.7;
    const noiseWave = Math.max(0, (Math.cos(phaseShift + t / 12) + Math.cos(phaseShift / 2 + t / 5) + Math.cos(t / 2)) / 3);
    return Math.max(0, Math.trunc(barWidth * decayValue * (1 + noiseFactor * noiseWave)));
  }

  // Units a whole program yields: the sum of its cycles' outputs.
  function programTotal({ qtyToDistribute, cycleTime, numCycles }, ecuTypeID) {
    const qty = toInt(qtyToDistribute, 0);
    const ticks = Number(cycleTime) || 0;
    if (qty <= 0 || ticks <= 0) return 0;
    let total = 0;
    for (let cycle = 0; cycle < toInt(numCycles, 0); cycle += 1) {
      total += cycleOutput(qty, ticks, cycle, toPositiveInt(ecuTypeID, DEFAULT_ECU_TYPE_ID));
    }
    return total;
  }

  // The planet's customs office: a player/anchored one if any, else
  // eve.js's default InterBus office. { officeID, ownerID, taxRate }.
  // characterID: the pilot. eve.js rates a player office for a character (its
  // corp, alliance, standings and, in high sec, the Customs Code Expertise
  // add-on), so the pilot's rate is asked for with a session naming it; a
  // member's character record resolves like a player's.
  function customsOffice(planetID, corporationID = 0, characterID = 0) {
    const id = toPositiveInt(planetID, 0);
    if (!planetOrbitalState || !id) return null;
    let officeID = 0;
    if (typeof planetOrbitalState.listOrbitalsForPlanet === "function") {
      const real = (planetOrbitalState.listOrbitalsForPlanet(id) || [])
        .filter((record) => record && toInt(record.groupID, 0) === CUSTOMS_OFFICE_GROUP_ID && toInt(record.destroyedAtMs, 0) <= 0 && toPositiveInt(record.itemID, 0));
      if (real.length) officeID = toPositiveInt(real[0].itemID, 0);
    }
    if (!officeID) officeID = toPositiveInt(planetOrbitalState.buildDefaultCustomsOfficeItemID(id), 0);
    if (!officeID) return null;
    const record = typeof planetOrbitalState.resolveOrbitalOrDefaultByID === "function"
      ? planetOrbitalState.resolveOrbitalOrDefaultByID(officeID) : null;
    // No office at all (a planet with only a skyhook has no default one;
    // eve.js's getTaxRate would still answer its 5% default for it).
    if (!record) return null;
    const ownerID = toPositiveInt(planetOrbitalState.peekOrbitalOwnerID(officeID), toPositiveInt(record && record.ownerID, 0));
    const ownerCorpID = toPositiveInt(record && record.corporationID, ownerID);
    let taxRate = null;
    if (typeof planetOrbitalState.getTaxRate === "function") {
      const pilotID = toPositiveInt(characterID, 0);
      const rate = planetOrbitalState.getTaxRate(officeID, pilotID ? { characterID: pilotID, charid: pilotID } : null);
      if (rate !== null && rate !== undefined && Number.isFinite(Number(rate))) taxRate = Number(rate);
    }
    if (taxRate === null) {
      // No pilot named, or eve.js refuses the pilot the office: the corp's
      // own rate on its own office, else the office's neutral rate.
      const rates = (record && record.taxRates) || {};
      const own = toPositiveInt(corporationID, 0) && ownerCorpID === toPositiveInt(corporationID, 0);
      const pick = own ? rates.corporation : rates.standingNeutral;
      taxRate = pick !== undefined && pick !== null && Number.isFinite(Number(pick)) ? Number(pick) : INTERBUS_TAX_RATE;
    }
    return { officeID, ownerID, ownerCorpID, taxRate };
  }

  function launchpadOf(planetTypeID) {
    const pins = pinTypesFor(planetTypeID);
    return pins ? pins.launchpad : 0;
  }

  // commodities: { [typeID]: qty }. ISK, rounded as eve.js returns it.
  function exportTax(planetTypeID, commodities, taxRate) {
    if (!planetCostCalculator) return 0;
    return Math.max(0, Number(planetCostCalculator.calculateExportTax(launchpadOf(planetTypeID), commodities, taxRate)) || 0);
  }

  function importTax(planetTypeID, commodities, taxRate) {
    if (!planetCostCalculator) return 0;
    return Math.max(0, Number(planetCostCalculator.calculateImportTax(launchpadOf(planetTypeID), commodities, taxRate)) || 0);
  }

  // Charges a member through eve.js's wallet (for a Dynamic Corp member
  // luFleetCore's stand-in wrap posts it to the member's wallet, keyed).
  // -> { success, errorMsg?, ambiguous? }
  async function chargeMember({ characterID, amount, entryTypeID, description, key, referenceID }) {
    if (!walletState || typeof walletState.adjustCharacterBalanceAsync !== "function") {
      return { success: false, errorMsg: "PI_WALLET_UNAVAILABLE" };
    }
    const isk = Math.round(Number(amount) || 0);
    if (isk <= 0) return { success: true, data: { amount: 0 } };
    try {
      const result = await walletState.adjustCharacterBalanceAsync(toPositiveInt(characterID, 0), -isk, {
        entryTypeID,
        description: String(description || ""),
        referenceID: toPositiveInt(referenceID, 0) || undefined,
        idempotencyKey: String(key || ""),
      });
      if (result && result.success) {
        // A member's wallet and the paid flag the caller saves next sit in two
        // tables that reach disk apart: the charge goes first, or a kill could
        // keep "paid" (and the customs credit) with no charge (#485 review 25).
        // A fence that fails is "try again": the same key answers duplicate.
        const fenced = walletsDurable ? walletsDurable() : { success: true };
        if (!fenced || fenced.success !== true) return { success: false, ambiguous: true, errorMsg: "PI_CHARGE_NOT_DURABLE" };
        return { success: true, data: { amount: isk } };
      }
      return { success: false, errorMsg: (result && result.errorMsg) || "PI_CHARGE_FAILED" };
    } catch (error) {
      return { success: false, ambiguous: true, errorMsg: error.message };
    }
  }

  // Credits a corp (the customs office owner) through eve.js's corp wallet,
  // the way eve.js's customs settlement does.
  async function creditCorp({ corporationID, amount, entryTypeID, description, key, characterID }) {
    if (!corpWalletState || typeof corpWalletState.adjustCorporationWalletDivisionBalanceAsync !== "function") {
      return { success: false, errorMsg: "PI_CORP_WALLET_UNAVAILABLE" };
    }
    const isk = Math.round(Number(amount) || 0);
    if (isk <= 0) return { success: true, data: { amount: 0 } };
    try {
      const result = await corpWalletState.adjustCorporationWalletDivisionBalanceAsync(toPositiveInt(corporationID, 0), CORP_MASTER_WALLET_KEY, isk, {
        idempotencyKey: String(key || ""),
        entryTypeID,
        ownerID1: toPositiveInt(characterID, 0) || undefined,
        ownerID2: toPositiveInt(corporationID, 0),
        description: String(description || ""),
        requireExactCredit: true,
      });
      if (result && result.success) return { success: true, data: { amount: isk } };
      return { success: false, errorMsg: (result && result.errorMsg) || "PI_CREDIT_FAILED" };
    } catch (error) {
      return { success: false, ambiguous: true, errorMsg: error.message };
    }
  }

  // Goods into a corp office division, once per receipt key, then the
  // division is stacked (playerCorpHome.dropToHangar).
  // officeID: a given office (the pilot's base), else the one nearest nearSystemID.
  function depositGoods({ corporationID, division, items, receiptKey, nearSystemID, officeID }) {
    if (!home || typeof home.dropToHangar !== "function") return { success: false, errorMsg: "PI_HANGAR_UNAVAILABLE" };
    return home.dropToHangar({ corporationID, division, items, key: receiptKey, nearSystemID, officeID });
  }

  return Object.freeze({
    journal,
    planetMeta,
    planetsInSystem,
    tierOneGoods,
    resourceTypesOf,
    pinTypesFor,
    pinUsage,
    pinCapacity,
    commodityVolume,
    headUsage,
    commandCenter,
    upgradeCost,
    basePrice,
    commodityTier,
    schematicFor,
    withPlanetRead,
    resourceLayer,
    resourceValueAt,
    estimateProgram,
    programTotal,
    customsOffice,
    exportTax,
    importTax,
    chargeMember,
    creditCorp,
    depositGoods,
  });
}

module.exports = { createPiEveJs, JOURNAL, PIN_CAPACITY_FALLBACK, COMMODITY_VOLUME_FALLBACK, HOUR_TICKS, SECOND_TICKS, DEFAULT_ECU_TYPE_ID, INTERBUS_OWNER_ID, INTERBUS_TAX_RATE, CORP_MASTER_WALLET_KEY };
