"use strict";

// Which planets the PI pilots work and what each makes (PI phase 3).
//
// createPlanetPicker({ eveJs, rates, colonies, repo, table, now?, log? }) -> {
//   canMake({ ccLevel, systems, product }) -> bool
//   pick({ corporationID, pilots, targets, members?, idle?, now? }) -> { planets, dropped, state }
// }
//
// pilots: [{ characterID, name, ccLevel, planetCount, systems: [{ systemID, jumps }] }]
// (the systems of the pilot's work area at the Industrial hull floor, base
// system first). A pilot runs up to planetCount planets (1 + Interplanetary
// Consolidation), each at its command center level.
// targets: [{ typeID, target, have }] from lib/pi/piTargets. A good is short
// by target - have - what its colonies make in a week.
//
// Extraction planets (P0 to P2) are ranked by what lib/pi/piRates says they
// make; factory planets (P3, P4) prefer the system where the pilot already has
// a colony, so the imports travel least. P4 only on Barren or Temperate. A
// pilot with a free planet and nothing short makes a P1 good (the one the
// corp holds least of), so a surplus builds even with no demand.
//
// Sticky: a colony keeps its planet and good until the good has been above
// target for 14 days, and then only moves to a good that is short (an unpaid
// colony maybe on another planet). The above-target dates are kept at
// /piPicks/<corpID>.
//
// A paid colony is permanent: while its member is in the corp it is never
// removed or moved to another planet, whatever its pilot's area, skills or
// rate say (a base that shifted for a trip used to rebuild colonies, each time
// for a new setup fee). It counts against the planet count, and only its good
// changes, on the planet it has. The same for one whose fee may be paid or
// whose trip is under way (deps.busy(corpID, characterID, planetID)). Only the
// unpaid rest is dropped (a removal the colonies refuse keeps it too).
// idle(pilot, record): a colony that gets no pickup; it counts against the
// planet count but its good is not counted as made. members: the character IDs
// in the corp, or null when the roster is not known (no other member's colony
// goes). A pilot whose area is not known (no systems) keeps all it has and
// gets nothing new.

const STICKY_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_PLANETS_SCANNED = 24;
const BARREN = 2016;
const TEMPERATE = 11;
const P4_PLANET_TYPES = new Set([BARREN, TEMPERATE]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A colony as the picker plans it: a paid change still waiting for its fee
// (lib/pi/colonies pendingChange) counts as made, so the picker neither asks
// for it again nor credits the new rate to the old good.
function intended(record) {
  const next = record && record.pendingChange;
  return next ? { ...record, kind: next.kind, product: next.product, ccLevel: next.ccLevel, perHour: next.perHour } : record;
}

function createPlanetPicker(deps = {}) {
  const { eveJs, rates, colonies, repo, table } = deps;
  for (const [name, value] of Object.entries({ eveJs, rates, colonies })) {
    if (!value) throw new TypeError(`createPlanetPicker requires ${name}`);
  }
  const busy = typeof deps.busy === "function" ? deps.busy : () => false;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;

  function warn(message) {
    if (log) log.warn(`[piPicker] ${message}`);
  }

  // ---- the above-target dates ----

  function loadState(corporationID) {
    if (!repo) return { aboveSince: {} };
    try {
      const result = repo.read(table, `/piPicks/${corporationID}`);
      const stored = result && result.success === true && result.data && typeof result.data.aboveSince === "object" ? result.data.aboveSince : {};
      return { aboveSince: { ...stored } };
    } catch (error) {
      warn(`picks unreadable corp=${corporationID}: ${error.message}`);
      return { aboveSince: {} };
    }
  }

  function saveState(corporationID, state, at) {
    if (!repo) return;
    try {
      const written = repo.write(table, `/piPicks/${corporationID}`, { aboveSince: state.aboveSince, updatedAtMs: at });
      if (written && written.success === false) warn(`picks not saved corp=${corporationID}: ${written.errorMsg}`);
    } catch (error) {
      warn(`picks not saved corp=${corporationID}: ${error.message}`);
    }
  }

  // ---- planets a pilot may use ----

  function planetsOf(systems) {
    const out = [];
    for (const entry of systems || []) {
      const systemID = toPositiveInt(entry && entry.systemID, 0);
      if (!systemID) continue;
      const jumps = Number.isFinite(Number(entry.jumps)) ? Number(entry.jumps) : 0;
      for (const meta of eveJs.planetsInSystem(systemID)) out.push({ meta, jumps });
      if (out.length >= MAX_PLANETS_SCANNED) break;
    }
    return out.slice(0, MAX_PLANETS_SCANNED);
  }

  function allowedOn(meta, product) {
    const tier = eveJs.commodityTier(product);
    if (tier === null || tier < 0 || tier > 4) return false;
    return tier < 4 || P4_PLANET_TYPES.has(meta.typeID);
  }

  function rateOn(planetID, product, ccLevel) {
    try {
      return rates.rateFor({ planetID, product, ccLevel });
    } catch (error) {
      warn(`rate failed planet=${planetID} product=${product}: ${error.message}`);
      return null;
    }
  }

  // Whether some planet in the systems makes the good at this CC level. Rates
  // depend on the planet type (resources, pins), so one planet per type is
  // asked.
  function canMake({ ccLevel, systems, product } = {}) {
    const seenTypes = new Set();
    for (const { meta } of planetsOf(systems)) {
      if (seenTypes.has(meta.typeID) || !allowedOn(meta, product)) continue;
      seenTypes.add(meta.typeID);
      const rate = rateOn(meta.planetID, product, toPositiveInt(ccLevel, 0));
      if (rate && !rate.reason && rate.perHour > 0) return true;
    }
    return false;
  }

  // A colony that stays: paid, its fee or trip under way, or a fee that may
  // have been taken (lib/pi/colonies feeToKeep).
  const feeToKeep = typeof colonies.feeToKeep === "function" ? (record) => colonies.feeToKeep(record) : () => null;
  function permanent(corpID, record) {
    return record.setupPaid === true || Boolean(feeToKeep(record)) || busy(corpID, record.characterID, record.planetID) === true;
  }

  // The rate, else what the colony's record makes.
  function rateOfKept(record, rate) {
    const perHour = Number(record.perHour) || 0;
    return rate && !rate.reason && rate.perHour > 0 ? rate : { perHour, perWeek: Math.floor(perHour * 168) };
  }

  // A paid colony's planet making another good, or null.
  function onSamePlanet(pilot, record, product) {
    const meta = eveJs.planetMeta(record.planetID);
    if (!meta || !allowedOn(meta, product)) return null;
    const rate = rateOn(record.planetID, product, pilot.ccLevel);
    return rate && !rate.reason && rate.perHour > 0 ? { meta, rate } : null;
  }

  // The planets for `product`, best first: the rate (units a week), and for a
  // factory the systems where the pilot already has a colony first.
  function candidates(pilot, product, taken, homeSystems) {
    const factory = (eveJs.commodityTier(product) || 0) >= 3;
    const list = [];
    for (const { meta, jumps } of planetsOf(pilot.systems)) {
      if (taken.has(meta.planetID) || !allowedOn(meta, product)) continue;
      const rate = rateOn(meta.planetID, product, pilot.ccLevel);
      if (!rate || rate.reason || !(rate.perHour > 0)) continue;
      list.push({ meta, jumps, rate, near: factory && homeSystems.has(meta.solarSystemID) ? 0 : 1 });
    }
    return list.sort((a, b) => a.near - b.near || b.rate.perWeek - a.rate.perWeek || a.jumps - b.jumps || a.meta.planetID - b.meta.planetID);
  }

  function install(corporationID, pilot, planetID, product) {
    const result = colonies.install({ corporationID, characterID: pilot.characterID, planetID, product, ccLevel: pilot.ccLevel });
    if (!result || result.success !== true) {
      warn(`colony not installed planet=${planetID} product=${product}: ${(result && result.errorMsg) || "failed"}`);
      return null;
    }
    return intended(result.data.record);
  }

  function pick({ corporationID, pilots = [], targets = [], members = null, idle = () => false, now: at = now() } = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const state = loadState(corpID);
    const wanted = new Map();
    for (const row of targets) wanted.set(toPositiveInt(row.typeID, 0), { target: Number(row.target) || 0, have: Number(row.have) || 0 });
    // Above target since: set while have >= target, cleared when it falls short.
    for (const [typeID, row] of wanted) {
      if (row.have >= row.target) state.aboveSince[typeID] = state.aboveSince[typeID] || at;
      else delete state.aboveSince[typeID];
    }
    for (const typeID of Object.keys(state.aboveSince)) if (!wanted.has(Number(typeID))) delete state.aboveSince[typeID];
    const stale = (product) => Boolean(state.aboveSince[product]) && at - state.aboveSince[product] >= STICKY_MS;

    const ordered = [...pilots].sort((a, b) => a.characterID - b.characterID);
    const existing = colonies.list(corpID).map(intended);
    const dropped = [];
    const mine = new Map(); // characterID -> [{ record, rate, keep, stay, idle }]; keep: never dropped or moved, stay: not changed either
    const makes = new Map(); // good -> units a week of the colonies kept so far
    // false when the colonies did not remove it (it was gone already): not reported dropped.
    const drop = (record, reason) => {
      if (colonies.remove(corpID, record.characterID, record.planetID) === false) return false;
      dropped.push({ characterID: record.characterID, planetID: record.planetID, product: record.product, reason });
      return true;
    };

    // Pass 1: keep the colonies that are still valid for their pilot.
    const known = new Set(ordered.map((pilot) => pilot.characterID));
    const roster = new Set([...(members || [])].map((id) => toPositiveInt(id, 0)).filter(Boolean));
    for (const record of existing) {
      if (known.has(record.characterID) || !roster.size) continue;
      if (!roster.has(record.characterID)) drop(record, "left the corp");
      else if (!permanent(corpID, record)) drop(record, "not a PI pilot");
    }
    for (const pilot of ordered) {
      const inArea = new Set((pilot.systems || []).map((entry) => toPositiveInt(entry.systemID, 0)));
      const areaKnown = inArea.size > 0;
      let kept = [];
      for (const record of existing.filter((entry) => entry.characterID === pilot.characterID)) {
        let current = record;
        const outside = !inArea.has(record.solarSystemID);
        const keep = !areaKnown || permanent(corpID, record);
        if (outside && !keep && drop(record, "outside the work area")) continue;
        if (!outside && record.ccLevel !== pilot.ccLevel) current = install(corpID, pilot, record.planetID, record.product) || record;
        const rate = rateOn(current.planetID, current.product, current.ccLevel);
        const works = Boolean(rate && !rate.reason && rate.perHour > 0);
        if (!works && !keep && !outside && drop(record, "no longer makes it")) continue;
        const rests = idle(pilot, current) === true;
        kept.push({ record: current, rate: rateOfKept(current, rate), keep: keep || outside || !works, stay: outside || !works || rests, idle: rests });
      }
      kept = kept.sort((a, b) => b.rate.perWeek - a.rate.perWeek);
      for (const entry of kept.filter((other) => !other.keep).reverse()) {
        if (kept.length <= Math.max(0, pilot.planetCount)) break;
        if (drop(entry.record, "more planets than skills allow")) kept = kept.filter((other) => other !== entry);
        else entry.keep = true;
      }
      mine.set(pilot.characterID, kept);
      for (const { record, rate, idle: rests } of kept) if (!rests) makes.set(record.product, (makes.get(record.product) || 0) + rate.perWeek);
    }

    const deficitOf = (typeID) => {
      const row = wanted.get(typeID);
      return row ? row.target - row.have - (makes.get(typeID) || 0) : 0;
    };
    const shortGoods = (exclude = null) => [...wanted.keys()]
      .filter((typeID) => typeID !== exclude && deficitOf(typeID) > 0)
      .sort((a, b) => deficitOf(b) - deficitOf(a) || a - b);
    const fallbackGoods = () => {
      let goods = [];
      try {
        goods = eveJs.tierOneGoods();
      } catch (error) {
        warn(`P1 goods unreadable: ${error.message}`);
      }
      const held = (typeID) => (wanted.has(typeID) ? wanted.get(typeID).have : 0) + (makes.get(typeID) || 0);
      return goods.sort((a, b) => held(a) - held(b) || a - b);
    };
    const homeSystemsOf = (pilot) => new Set((mine.get(pilot.characterID) || []).map(({ record }) => record.solarSystemID));
    const takenOf = (pilot) => new Set((mine.get(pilot.characterID) || []).map(({ record }) => record.planetID));

    function place(pilot, goods) {
      for (const product of goods) {
        for (const candidate of candidates(pilot, product, takenOf(pilot), homeSystemsOf(pilot))) {
          const record = install(corpID, pilot, candidate.meta.planetID, product);
          if (!record) continue;
          mine.get(pilot.characterID).push({ record, rate: candidate.rate, fresh: true });
          makes.set(product, (makes.get(product) || 0) + candidate.rate.perWeek);
          return true;
        }
      }
      return false;
    }

    // Pass 2: fill free planets, one per pilot in turn, goods that are short
    // first, else a P1 good.
    const full = new Set();
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const pilot of ordered) {
        if (full.has(pilot.characterID) || mine.get(pilot.characterID).length >= pilot.planetCount) continue;
        if (place(pilot, shortGoods()) || place(pilot, fallbackGoods())) progressed = true;
        else full.add(pilot.characterID);
      }
    }

    // Pass 3: a colony whose good was above target for 14 days moves to a good
    // that is short (nothing short: it stays). A paid one stays on its planet.
    for (const pilot of ordered) {
      for (const entry of [...mine.get(pilot.characterID)]) {
        if (entry.fresh || entry.stay || !stale(entry.record.product)) continue;
        const paid = entry.record.setupPaid === true;
        if (!paid && entry.keep) continue;
        const goods = shortGoods(entry.record.product);
        if (!goods.length) continue;
        const others = new Set(takenOf(pilot));
        others.delete(entry.record.planetID);
        let moved = null;
        for (const product of goods) {
          const candidate = paid ? onSamePlanet(pilot, entry.record, product)
            : candidates(pilot, product, others, homeSystemsOf(pilot))[0];
          if (!candidate) continue;
          const record = install(corpID, pilot, candidate.meta.planetID, product);
          if (!record) continue;
          if (record.planetID !== entry.record.planetID && !drop(entry.record, "its good is above target")) {
            // The old one stays: no second colony beside it.
            colonies.remove(corpID, record.characterID, record.planetID);
            break;
          }
          moved = { record, rate: candidate.rate };
          break;
        }
        if (!moved) continue;
        const list = mine.get(pilot.characterID);
        list.splice(list.indexOf(entry), 1, { ...moved, fresh: true, moved: true });
        makes.set(entry.record.product, (makes.get(entry.record.product) || 0) - entry.rate.perWeek);
        makes.set(moved.record.product, (makes.get(moved.record.product) || 0) + moved.rate.perWeek);
        delete state.aboveSince[entry.record.product];
      }
    }
    saveState(corpID, state, at);

    const planets = [];
    for (const pilot of ordered) {
      for (const { record, rate, fresh, moved, idle: rests } of mine.get(pilot.characterID)) {
        planets.push({
          characterID: pilot.characterID,
          planetID: record.planetID,
          solarSystemID: record.solarSystemID,
          kind: record.kind,
          product: record.product,
          perWeek: rate.perWeek,
          ccLevel: record.ccLevel,
          setupPaid: record.setupPaid === true,
          change: moved ? "moved" : fresh ? "new" : "kept",
          ...(rests ? { idle: true } : {}),
        });
      }
    }
    return { planets, dropped, state };
  }

  return Object.freeze({ canMake, pick });
}

module.exports = { createPlanetPicker, STICKY_MS, P4_PLANET_TYPES, MAX_PLANETS_SCANNED };
