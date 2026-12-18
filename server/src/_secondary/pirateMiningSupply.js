"use strict";
const MAX_ORIGINS_PER_PASS = 16;
const PER_WANT_FIRST_PASS = 2;

// One dispatch owns the current shortages. Resource intelligence is static;
// stock, rights and path choices are read again at the next dispatch.
function createMiningSupply(d) {
  return function targets(miners, nowMs = 0, _activeByFaction = new Map(), sourcePass) {
    const origins = new Map();
    for (const miner of miners) {
      if (miner.pirateMining && miner.pirateMining.resource !== "moon") {
        const key = `${miner.homeCorporationID}:${miner.currentSystemID}`;
        if (!origins.has(key)) origins.set(key, miner);
      }
    }
    if (!origins.size) return new Map();
    const needs = d.shortfalls().sort((a, b) => b.factoryShortfall - a.factoryShortfall ||
      Number(Boolean(a.oreTypeID)) - Number(Boolean(b.oreTypeID)) ||
      b.shortfall - a.shortfall || a.mineralTypeID - b.mineralTypeID);
    const result = new Map(), portions = new Map(), yields = new Map(), locations = new Map(), geography = new Map(), sources = new Map();
    let spawnableOres, candidateView;
    const ordinaryFactions = new Set(), offeredFactionsInPass = new Set(), backupOrigins = new Map();
    // At most one diagnostic per selected origin/mode; it rides the existing
    // bounded source/path pass and performs no further stock or world lookup.
    result.attempts = [];
    result.work = { origins: 0, sourceSystems: 0, offered: 0, intelligenceReads: 0 };
    const portionFor = (typeID, stationID) => {
      const key = `${stationID}:${typeID}`;
      if (!yields.has(stationID)) yields.set(stationID, d.efficiency?.(stationID));
      if (!portions.has(key)) portions.set(key, d.portion(typeID, stationID, yields.get(stationID)));
      return portions.get(key);
    };
    const systemsFor = typeID => {
      if (!locations.has(typeID)) {
        if (d.systemsIn && !candidateView) {
          const systems = new Set();
          for (const factionID of new Set([...origins.values()].map(row => row.homeFactionID))) {
            const corridor = d.corridor(factionID);
            if (corridor) for (const id of [...corridor.homeSystemIDs, ...corridor.admitted.map(row => row.systemID)]) systems.add(id);
          }
          candidateView = d.systemsIn([...systems]);
        }
        locations.set(typeID, candidateView ? candidateView(typeID) : d.systems(typeID));
        result.work.intelligenceReads++;
      }
      return locations.get(typeID);
    };
    const sourceFor = (systemID, typeID) => {
      const key = `${systemID}:${typeID}`;
      if (!sources.has(key)) {
        const found = d.hasSource(systemID, typeID, sourcePass);
        sources.set(key, typeof found === "boolean" ? { ordinary: found, homeBackup: false } : found);
      }
      return sources.get(key);
    };
    const demanding = new Set(needs.filter(row => row.factoryShortfall > 0).map(row => row.factionID));
    const ordered = [];
    for (const demand of [true, false]) {
      const group = [...origins.values()].filter(miner => demanding.has(miner.homeFactionID) === demand);
      const start = Math.floor(nowMs / 60_000) % Math.max(1, group.length);
      ordered.push(...group.slice(start), ...group.slice(0, start));
    }
    // Reserve representation for each current faction without changing the
    // relative order of the selected origins or adding a distance/need score.
    const initial = new Set(), represented = new Set(), possibleElsewhere = new Map();
    for (const miner of ordered) if (!represented.has(miner.homeFactionID)) {
      represented.add(miner.homeFactionID); initial.add(miner);
    }
    for (const miner of ordered) if (initial.size < MAX_ORIGINS_PER_PASS) initial.add(miner);
    function remainingSource(factionID, includeBackup) {
      const key = `${factionID}:${includeBackup}`;
      if (!possibleElsewhere.has(key)) {
        let found = false;
        for (const [oreKey, source] of geography) {
          const [faction, typeID] = oreKey.split(":").map(Number);
          if (faction !== factionID) continue;
          for (const id of source.selected) {
            const current = sourceFor(id, typeID);
            if (current?.ordinary || includeBackup && current?.homeBackup) { found = true; break; }
          }
          if (found) break;
        }
        possibleElsewhere.set(key, found);
      }
      return possibleElsewhere.get(key);
    }
    const examined = [...ordered.filter(miner => initial.has(miner)), ...ordered.filter(miner => !initial.has(miner))];
    for (const miner of examined) {
      if (!miner.pirateMining || miner.pirateMining.resource === "moon") continue;
      if (!initial.has(miner)) {
        // If every admitted/home inventory is empty, further path trees
        // cannot help. Otherwise prove reach from the remaining current
        // origins before a backup (or an empty faction list) wins by default.
        if (ordinaryFactions.has(miner.homeFactionID) ||
            !remainingSource(miner.homeFactionID, !offeredFactionsInPass.has(miner.homeFactionID))) continue;
      }
      const key = `${miner.homeCorporationID}:${miner.currentSystemID}`;
      if (result.has(key)) continue;
      result.work.origins++;
      const corridor = d.corridor(miner.homeFactionID);
      if (!corridor) {
        if (needs.some(row => row.factionID === miner.homeFactionID)) result.attempts.push({
          miner, proactive: !demanding.has(miner.homeFactionID), blocker: "NO_ADMITTED_SITE" });
        continue;
      }
      const home = new Set(corridor.homeSystemIDs);
      const admitted = new Set(corridor.admitted.map(row => row.systemID));
      let paths;
      const pathTo = systemID => {
        paths ||= d.paths(miner, corridor);
        return paths.get(systemID) || null;
      };
      const ordinary = [], backup = [];
      const rankSources = require("./pirateMiningSourceOrder").createMiningSourceOrder({ source: sourceFor, path: pathTo });
      let admittedSource = false;
      let consideredNeed = false;
      // Measured deficits come first. Rotate the remaining factory/reserve
      // minerals so a huge Tritanium target cannot hide absent Isogen.
      const factionNeeds = needs.filter(row => row.factionID === miner.homeFactionID);
      const rotating = [];
      for (const behind of [true, false]) for (const factory of [true, false]) {
        const group = factionNeeds.filter(row => Boolean(row.measuredSupplyBehindUse) === behind &&
          Boolean(row.factoryShortfall > 0) === factory);
        const start = Math.floor(nowMs / 60_000) % Math.max(1, group.length);
        rotating.push(...group.slice(start), ...group.slice(0, start));
      }
      const offer = (need, choice, systemID) => ({ systemID, systemIDs: pathTo(systemID), typeID: choice.ore.typeID,
        requestedUnits: choice.units, proactive: !(need.factoryShortfall > 0), requiresEscort: !home.has(systemID) });
      // Two wants mined from one ore (Scordite for Tritanium and Pyerite)
      // rank the same systems; one offer per system and ore is enough.
      const offered = new Set(), rankedWants = [];
      const offerOrdinary = (need, { choice, systemID }) => {
        const key = `${systemID}:${choice.ore.typeID}`;
        if (offered.has(key)) return false;
        offered.add(key); ordinary.push(offer(need, choice, systemID));
        return true;
      };
      // Owner, 6-7 Oct: inspect every want, retaining today's need/ore/path
      // ordering within each source class. Home deposits are the backup only
      // when no current want has another real source in this origin's reach.
      for (const need of rotating) {
        consideredNeed = true;
        const ores = [];
        spawnableOres ||= d.ores.filter(ore => d.spawnable(ore.typeID));
        for (const ore of spawnableOres) {
          if (need.oreTypeID && ore.typeID !== need.oreTypeID) continue;
          const portion = portionFor(ore.typeID, miner.operationalBaseStationID);
          const output = need.oreTypeID ? portion?.portionSize || 0 : portion?.perPortion.get(need.mineralTypeID) || 0;
          if (!(output > 0)) continue;
          // Every want is still inspected. Once its earlier ordinary choices
          // own all eight slots, later wants cannot alter this ordered list.
          if (ordinary.length >= 8) continue;
          const units = need.oreTypeID ? need.shortfall : Math.ceil(need.shortfall / output) * portion.portionSize;
          const geographyKey = `${miner.homeFactionID}:${ore.typeID}`;
          if (!geography.has(geographyKey)) {
            const systems = systemsFor(ore.typeID);
            const homeSystems = systems.filter(id => home.has(id));
            geography.set(geographyKey, { selected: [...new Set([...homeSystems, ...systems.filter(id => admitted.has(id))])] });
          }
          const source = geography.get(geographyKey);
          // A depleted home candidate must not hide a usable corridor source.
          // Home destinations stay domestic; admitted destinations need guards.
          const selected = source.selected;
          if (selected.length) admittedSource = true;
          ores.push({ ore, units, selected,
            cost: Number(ore.volume || 1) * portion.portionSize / output });
        }
        const ranked = rankSources(ores, 8 - ordinary.length);
        // b23: pass 1 gives each want at most PER_WANT_FIRST_PASS ordinary
        // offers, so a Tritanium want with eight sources no longer locks out
        // a rare want; pass 2 below fills the rest from these same rankings.
        const queue = [];
        for (const choice of ranked.ordinary) for (const systemID of choice.selected) queue.push({ choice, systemID });
        rankedWants.push({ need, queue });
        let taken = 0;
        while (queue.length && taken < PER_WANT_FIRST_PASS && ordinary.length < 8) {
          if (offerOrdinary(need, queue.shift())) taken++;
        }
        for (const choice of ranked.backup) {
          for (const systemID of choice.selected) {
            if (backup.length >= 8) break;
            backup.push({ ...offer(need, choice, systemID), homeBackup: true });
          }
          if (backup.length >= 8) break;
        }
      }
      // Pass 2: remaining slots go to each want's next sources in want order,
      // so an origin with one reachable want still gets up to eight offers.
      for (const { need, queue } of rankedWants) {
        while (queue.length && ordinary.length < 8) offerOrdinary(need, queue.shift());
        if (ordinary.length >= 8) break;
      }
      const candidates = ordinary.length ? ordinary : backup;
      if (candidates.length) offeredFactionsInPass.add(miner.homeFactionID);
      if (ordinary.length) ordinaryFactions.add(miner.homeFactionID);
      else if (backup.length) backupOrigins.set(key, miner.homeFactionID);
      result.work.sourceSystems += ordinary.length + backup.length;
      result.work.offered += candidates.length;
      result.set(key, candidates);
      if (consideredNeed && !candidates.length) result.attempts.push({ miner,
        proactive: !demanding.has(miner.homeFactionID),
        blocker: admittedSource ? "NO_LEGAL_PATH" : "NO_ADMITTED_SITE" });
    }
    // One faction's nearer backup origin cannot take its supply share ahead
    // of another current origin that can reach a real ordinary source.
    for (const [key, factionID] of backupOrigins) if (ordinaryFactions.has(factionID)) {
      result.set(key, []);
    }
    const all = new Map(result), retained = new Set(), offeredFactions = new Set();
    for (const miner of ordered) {
      const key = `${miner.homeCorporationID}:${miner.currentSystemID}`;
      if (all.get(key)?.length && !offeredFactions.has(miner.homeFactionID)) {
        offeredFactions.add(miner.homeFactionID); retained.add(key);
      }
    }
    for (const miner of ordered) {
      const key = `${miner.homeCorporationID}:${miner.currentSystemID}`;
      if (all.has(key) && retained.size < MAX_ORIGINS_PER_PASS) retained.add(key);
    }
    result.clear(); result.work.offered = 0;
    for (const miner of ordered) {
      const key = `${miner.homeCorporationID}:${miner.currentSystemID}`;
      if (!retained.has(key)) continue;
      result.set(key, all.get(key)); result.work.offered += all.get(key).length;
    }
    return result;
  };
}

module.exports = { createMiningSupply, MAX_ORIGINS_PER_PASS };
