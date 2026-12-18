"use strict";

// A share of ordinary NPC ore trips go to an ore anomaly instead of an asteroid belt.
// (livingUniverseOreAnomalyMiningPercent; see CHANGELOG.md.)
//
// Only anomalies that every pilot sees without probes qualify: the site anchor must be a cosmic
// anomaly (`signalTrackerAnomalySite`), so a signature, scanned down or not, is never chosen.
// Pirate home-backup deposits and the retired artificial moon fields are left to their own owners.
// The pick reads saved site records and the saved ledger only, so it works for a system nobody is in.
//
// An anomaly whose rats are still there is skipped, as gas and ice skip defended fields.
//
// MINING-REACH r2 (6 Dec 2026): a faction miner may also fly to a shortage-ore anomaly up to 15
// jumps from its base, over own-faction highsec only, when the trip's expected ore value per hour
// (travel included) beats the home belt. The far search is bounded: one cached reach map per
// base, at most two far systems tried per pick, at most twelve new far-system site lists per
// dispatch pass, at most eight cross-system trips per faction, and every route system must be
// clear of the danger map. Own-system picks are unchanged and never charged to those budgets.
//
// Pure of the engine: every outside read is a dependency. The runtime builds it through
// createRuntimeOreAnomalyMining, which tests call the same way.
const engine = require("../modApi");

// One mixed draw in [0, 1) per decision (FNV-1a, then Murmur3's finalizer), stable across restarts.
function unit(...parts) {
  const text = parts.map(part => String(part)).join("|");
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  let mixed = hash >>> 0;
  mixed = Math.imul(mixed ^ (mixed >>> 16), 0x85ebca6b) >>> 0;
  mixed = Math.imul(mixed ^ (mixed >>> 13), 0xc2b2ae35) >>> 0;
  return ((mixed ^ (mixed >>> 16)) >>> 0) / 0x100000000;
}

const MOON_FIELD_PREFIX = "living-universe:moon-ore:";

// The far-trip guard, as the owner approved it (04:11 Q1): a wing leaves its own system only when
// the ore is a factory shortage and the trip's expected value per hour, travel included, beats
// the home belt. A 15-jump trip needs about 3.7x the home cargo value to win.
const REACH_JUMPS = 15;
const MAX_FAR_SYSTEMS_PER_PICK = 2;
const MAX_FAR_LISTS_PER_PASS = 12;
const MAX_FAR_TRIPS_PER_FACTION = 8;
const MIN_FAR_HOLDS = 1.5;
const JUMP_SECONDS = 18;
const SYSTEM_SECONDS = 25;
const WORK_SECONDS = 300;
const DOCK_SECONDS = 180;
const HOME_SECONDS = WORK_SECONDS + DOCK_SECONDS;
const FAR_BUDGET = "ore-anomaly-far-list-budget";
const FAR_SEEN = "ore-anomaly-far-listed";
const SHORTFALLS_KEY = "ore-anomaly-shortfalls";

function travelSeconds(jumps) {
  const legs = Math.max(0, Number(jumps) || 0);
  // Each way: one jump per gate plus a dwell in every system the leg reaches.
  return 2 * (legs * JUMP_SECONDS + legs * SYSTEM_SECONDS) + WORK_SECONDS + DOCK_SECONDS;
}

function isDiscoveredAnomaly(site) {
  const anchor = site && site.anchor;
  return Boolean(anchor && anchor.signalTrackerAnomalySite === true &&
    String(anchor.signalTrackerAnomalySiteFamily || "ore") === "ore" &&
    !String(anchor.signalTrackerSiteTemplateID || "").startsWith(MOON_FIELD_PREFIX));
}

// The one rule for a miner that newly chooses an anomaly: NPC trips here, hired crews in
// services/industrialHirelings. A real cosmic ore anomaly, no rats still there, and not a
// pirate home-backup deposit (that ore belongs to the pirate mining supply).
function isUsableOreAnomaly(site, isHomeBackup) {
  return isDiscoveredAnomaly(site) && site.defendersPresent !== true && !isHomeBackup?.(site);
}

const REQUIRED = ["percent", "sites", "seed", "compatible"];

function createOreAnomalyMining(d) {
  // A missing dependency fails here, at server start, instead of on the first anomaly trip.
  for (const name of REQUIRED) {
    if (typeof d?.[name] !== "function") throw new TypeError(`createOreAnomalyMining needs ${name}()`);
  }
  const percent = () => Math.min(100, Math.max(0, Number(d.percent?.()) || 0));

  // True for this trip. The trip number is part of the seed, so one wing re-rolls only on a new trip.
  function roll(flight, cycleNumber) {
    const share = percent();
    return share > 0 && unit("ore-anomaly-trip", flight.flightID, cycleNumber) * 100 < share;
  }

  function shape(systemID, site) {
    const anchor = site.anchor;
    return {
      systemID: Number(systemID), kind: "duty", resourceFamily: "ore",
      instanceID: Number(site.instanceID),
      // Marks the claim: only a site this picker chose shares between one wing and five solos.
      oreAnomaly: true,
      anchorID: Number(anchor.itemID), dutyAnchorID: Number(anchor.itemID),
      position: { ...anchor.position },
      dutyAnchor: { itemID: Number(anchor.itemID), position: { ...anchor.position } },
      entityIDs: site.rocks.map(rock => Number(rock.itemID)),
    };
  }

  // A mission ore order pins the rocks it may take. The far guard adds its own shortage filter.
  function yieldsFor(flight, route) {
    return flight.missionTypeID ? [Number(flight.missionTypeID)] : route.yieldTypeIDs;
  }

  function workableRocks(flight, route, site, pass, pinOnly = false) {
    const yields = pinOnly && !flight.missionTypeID ? null : yieldsFor(flight, route);
    const snapshots = pass.snapshots(flight);
    return site.rocks.filter(rock => (!yields || yields.includes(Number(rock.miningYieldTypeID))) &&
      snapshots.some(snapshot => d.compatible(snapshot, { yieldTypeID: Number(rock.miningYieldTypeID),
        yieldKind: "ore", unitVolume: rock.miningUnitVolume })));
  }

  function workable(flight, route, site, pass, pinOnly = false) {
    return workableRocks(flight, route, site, pass, pinOnly).length > 0;
  }

  // One listing per system per dispatch pass, shared by every departure decision in it.
  function listed(systemID, pass) {
    return pass.catalog(`${Number(systemID)}:ore-anomalies`, () => d.sites(Number(systemID)) || []);
  }

  // A far system's list is new work and is charged against the pass budget; once listed in this
  // pass it is read back from the same catalog. null means the pass may not read new far lists.
  function farListed(systemID, pass) {
    const key = `${Number(systemID)}:ore-anomalies`;
    const seen = pass.catalog(FAR_SEEN, () => new Set());
    const budget = pass.catalog(FAR_BUDGET, () => ({ remaining: MAX_FAR_LISTS_PER_PASS }));
    if (!seen.has(key)) {
      if (!(Number(budget.remaining) > 0)) return null;
      budget.remaining -= 1;
      seen.add(key);
    }
    return listed(systemID, pass);
  }

  function usable(site) {
    return isUsableOreAnomaly(site, d.isHomeBackup);
  }

  function eligible(flight, route, systemID, pass) {
    return listed(systemID, pass).filter(site => usable(site) &&
      pass.canUse({ systemID: Number(systemID), instanceID: site.instanceID, oreAnomaly: true,
        anchorID: Number(site.anchor.itemID), dutyAnchorID: Number(site.anchor.itemID) }, flight) &&
      workable(flight, route, site, pass));
  }

  // FACTORY SHORTFALL ORE the faction is waiting for, one read per dispatch pass. The same call
  // the idle expeditions make (getLowsecMiningShortfalls). The legacy demand path rows carry
  // factoryShortfall; a live world on the mineral-reserve policy path carries the planMining
  // shape (shortage ore units, mineralShortfall gap) instead (livingEconomyRuntime.js:8397,
  // mineralReserveMining.js:51-55). The far pick only needs the ore to be short, so it accepts
  // either shape.
  function shortageMap(factionID, pass) {
    if (typeof d.shortfalls !== "function") return new Map();
    const rows = pass.catalog(SHORTFALLS_KEY, () => d.shortfalls() || []);
    const shortage = new Map();
    for (const row of rows) {
      if (Number(row.factionID) !== Number(factionID)) continue;
      const shortfall = Number(row.factoryShortfall ?? row.shortage ?? row.mineralShortfall) || 0;
      if (shortfall > 0) shortage.set(Number(row.oreTypeID), shortfall);
    }
    return shortage;
  }

  // The home belt's best workable ore, so a far trip can be valued against it. The pass caches
  // the survey; this is one extra survey on the pass that weighs an anomaly, never a tick cost.
  function homeValuePerM3(flight, route, pass, nowMs, baseSystemID) {
    if (typeof pass.survey !== "function" || typeof d.valuePerM3 !== "function") return 0;
    const byBelt = pass.survey(Number(baseSystemID), nowMs) || new Map();
    const snapshots = pass.snapshots(flight);
    const yields = yieldsFor(flight, route);
    let best = 0;
    for (const rocks of byBelt.values()) {
      for (const rock of rocks) {
        if (!(Number(rock.remainingQuantity) > 0)) continue;
        const yieldTypeID = Number(rock.yieldTypeID);
        if (yields && !yields.includes(yieldTypeID)) continue;
        if (!snapshots.some(snapshot => d.compatible(snapshot, { yieldTypeID, yieldKind: "ore",
          unitVolume: rock.miningUnitVolume }))) continue;
        best = Math.max(best, Number(d.valuePerM3(yieldTypeID)) || 0);
      }
    }
    return best;
  }

  function rockVolume(rock) {
    return Math.max(0, Number(rock.remainingQuantity) || 0) * Math.max(0, Number(rock.miningUnitVolume) || 0);
  }

  // The far site is workable only for a shortage ore, must hold at least 1.5 holds of it, and its
  // best value per m3 is what the value/hour guard prices.
  function farMetrics(flight, route, site, pass, shortage, holdM3) {
    const rocks = workableRocks(flight, route, site, pass, true)
      .filter(rock => shortage.has(Number(rock.miningYieldTypeID)));
    if (!rocks.length) return null;
    if (rocks.reduce((sum, rock) => sum + rockVolume(rock), 0) < MIN_FAR_HOLDS * holdM3) return null;
    let valuePerM3 = 0;
    for (const rock of rocks) valuePerM3 = Math.max(valuePerM3, Number(d.valuePerM3?.(rock.miningYieldTypeID)) || 0);
    return valuePerM3 > 0 ? { valuePerM3 } : null;
  }

  function farCandidates(factionID, baseSystemID, reachMap, shortage, pass) {
    const bySystem = new Map();
    for (const oreTypeID of shortage.keys()) {
      if (typeof d.systemsForOre !== "function") return [];
      const systems = pass.catalog(`ore-anomaly-systems:${oreTypeID}`, () => d.systemsForOre(oreTypeID) || []);
      for (const raw of systems) {
        const systemID = Number(raw);
        const node = reachMap.get(systemID);
        if (!node || systemID === Number(baseSystemID)) continue;
        const prior = bySystem.get(systemID);
        if (!prior || node.jumps < prior.jumps) bySystem.set(systemID, { systemID, jumps: node.jumps });
      }
    }
    return [...bySystem.values()].sort((a, b) => a.jumps - b.jumps || a.systemID - b.systemID);
  }

  function crossSystemTrips(pass, factionID, baseSystemID) {
    if (typeof pass.crossSystemTrips !== "function") return 0;
    return Number(pass.crossSystemTrips(factionID, baseSystemID)) || 0;
  }

  function farPick(flight, route, cycleNumber, pass, nowMs) {
    if (typeof d.reach !== "function" || typeof d.systemsForOre !== "function") return null;
    const factionID = Number(d.factionOf?.(flight, route));
    const baseSystemID = Number(d.baseSystem?.(flight, route));
    const holdM3 = Number(d.holdM3?.(flight)) || 0;
    if (!(factionID > 0) || !(baseSystemID > 0) || !(holdM3 > 0)) return null;
    if (crossSystemTrips(pass, factionID, baseSystemID) >= MAX_FAR_TRIPS_PER_FACTION) return null;
    const shortage = shortageMap(factionID, pass);
    if (!shortage.size) return null;
    const reachMap = d.reach(factionID, baseSystemID);
    if (!reachMap || !reachMap.size || reachMap.size < 2) return null;
    const danger = typeof d.danger === "function" ? d.danger : () => false;
    const homeValue = homeValuePerM3(flight, route, pass, nowMs, baseSystemID);
    const homeRate = homeValue > 0 ? homeValue / HOME_SECONDS : 0;
    const candidates = farCandidates(factionID, baseSystemID, reachMap, shortage, pass);
    // Each pick tries two systems not yet weighed in this pass, so successive picks walk the
    // reach instead of re-reading the same two fruits; the pass's 12-list budget bounds them.
    const triedThisPass = pass.catalog(`ore-anomaly-far-tried:${factionID}`, () => new Set());
    let tried = 0;
    for (const candidate of candidates) {
      if (tried >= MAX_FAR_SYSTEMS_PER_PICK) break;
      if (triedThisPass.has(candidate.systemID)) continue;
      const path = engine.territoryReach.pathTo(reachMap, candidate.systemID);
      if (!path.length || path.some(id => danger(factionID, Number(id)))) {
        triedThisPass.add(candidate.systemID);
        continue;
      }
      const sites = farListed(candidate.systemID, pass);
      if (sites == null) break; // the pass has spent its new far-site lists
      triedThisPass.add(candidate.systemID);
      tried += 1;
      const seconds = travelSeconds(candidate.jumps);
      const ready = [];
      for (const site of sites) {
        if (!usable(site)) continue;
        if (!pass.canUse({ systemID: candidate.systemID, instanceID: site.instanceID, oreAnomaly: true,
          anchorID: Number(site.anchor.itemID), dutyAnchorID: Number(site.anchor.itemID) }, flight)) continue;
        const metrics = farMetrics(flight, route, site, pass, shortage, holdM3);
        if (!metrics || !(metrics.valuePerM3 / seconds > homeRate)) continue;
        ready.push(site);
      }
      if (!ready.length) continue;
      ready.sort((a, b) => Number(a.anchor.itemID) - Number(b.anchor.itemID));
      const index = Math.floor(unit("ore-anomaly-site", flight.flightID, cycleNumber) * ready.length);
      const chosen = ready[index] || ready[0];
      try { d.seed(candidate.systemID, chosen); } catch (_error) { return null; }
      // The caller reserves this far site right after the pick; raise the pass's cached far
      // count now, so every later departure in the same dispatch pass sees this trip
      // (Opus FINAL-75c P4). A site inside the route system is not a far trip and is not counted.
      if (Number(candidate.systemID) !== Number(route.systemID)) pass.noteFarTrip?.(factionID);
      return shape(candidate.systemID, chosen);
    }
    return null;
  }

  // The anomaly this trip goes to, already seeded in the ledger, or null (belt trip as before).
  function pick(flight, route, cycleNumber, pass, nowMs) {
    if (!roll(flight, cycleNumber)) return null;
    const systemID = Number(route.systemID);
    // Own-system anomalies first, as before, and free of every far-trip guard and budget.
    const found = eligible(flight, route, systemID, pass)
      .sort((a, b) => Number(a.anchor.itemID) - Number(b.anchor.itemID));
    if (found.length) {
      const chosen = found[Math.floor(unit("ore-anomaly-site", flight.flightID, cycleNumber) * found.length)];
      try { d.seed(systemID, chosen); } catch (_error) { return null; }
      return shape(systemID, chosen);
    }
    // Then a factory-shortage anomaly in reach; a miss leaves the own-system belt choice as before.
    return farPick(flight, route, cycleNumber, pass, nowMs);
  }

  // A saved reservation is still good: the site exists, has ore, has no rats, and no other wing holds it.
  // A far site is re-read through the pass budget; if the pass cannot read it now, it is kept and
  // re-checked on a later pass (a reservation is never dropped for want of a list read).
  function valid(flight, route, site, pass) {
    if (site.oreAnomaly !== true) return false;
    const far = Number(site.systemID) !== Number(route.systemID);
    const rows = far ? farListed(site.systemID, pass) : listed(site.systemID, pass);
    if (rows == null) return true;
    const live = rows.find(row => Number(row.instanceID) === Number(site.instanceID));
    return Boolean(live && usable(live) && pass.canUse(site, flight) && workable(flight, route, live, pass, far));
  }

  return { roll, pick, valid };
}

// The live server's picker. `compatible` must be the belt dispatch's own fit check, so an anomaly
// rock is judged exactly as a belt rock is. The runtime hands in the engine's saved-site module
// (`resources`, read lazily) because LU files do not import the engine; tests hand in a stand-in.
function createRuntimeOreAnomalyMining({ percent, compatible }, modules = {}) {
  if (!modules.resources) throw new TypeError("createRuntimeOreAnomalyMining needs modules.resources");
  const resources = () => typeof modules.resources === "function" ? modules.resources() : modules.resources;
  const pirateSources = () => modules.pirateSources || require("./pirateMiningSources");
  return createOreAnomalyMining({
    percent, compatible,
    sites: systemID => resources().list(systemID, 0, { includeOre: true }),
    seed: (systemID, site) => resources().seed(systemID, site),
    isHomeBackup: site => pirateSources().isHomeBackup(site),
    // MINING-REACH r2: the far-trip dependencies. Absent in an older wiring, and then only
    // own-system picks happen, exactly as before.
    reach: modules.reach,
    factionOf: modules.factionOf,
    baseSystem: modules.baseSystem,
    shortfalls: modules.shortfalls,
    systemsForOre: modules.systemsForOre,
    holdM3: modules.holdM3,
    valuePerM3: modules.valuePerM3,
    danger: modules.danger,
  });
}

module.exports = { createOreAnomalyMining, createRuntimeOreAnomalyMining, isDiscoveredAnomaly, isUsableOreAnomaly, unit,
  travelSeconds, REACH_JUMPS, MAX_FAR_SYSTEMS_PER_PICK, MAX_FAR_LISTS_PER_PASS, MAX_FAR_TRIPS_PER_FACTION,
  MIN_FAR_HOLDS };
