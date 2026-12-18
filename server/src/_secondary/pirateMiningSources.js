"use strict";

const isHomeBackup = site => String(site.anchor?.signalTrackerSiteTemplateID || "")
  .startsWith(require("./pirateHomeDeposits").PREFIX);

// One synchronous pirate dispatch owns this inventory and its typed answers.
// No seeding, quantities or misses survive into the next dispatch.
function createMiningSources(d) {
  const systems = new Map(), answers = new Map(), classifications = new Map();
  function inventory(systemID, pass) {
    if (systems.has(systemID)) return systems.get(systemID);
    const types = new Map(), belts = new Map(d.belts(systemID).map(b => [Number(b.itemID), b]));
    const add = (typeID, found) => {
      if (!types.has(typeID)) types.set(typeID, []);
      types.get(typeID).push(found);
    };
    const sites = d.sites(systemID);
    const remaining = sites.length || d.beltTypeIDs || d.ordinaryOrePresent ? d.remaining(systemID) : {};
    let saved;
    // A saved positive ordinary row proves existence without regenerating
    // unrelated belts. Moon generations still require the native ready check.
    const savedTypes = new Set(Object.values(remaining).filter(row =>
      belts.get(Number(row.beltID))?.position && Number(row.entityID) > 0 &&
      Number(row.yieldTypeID) > 0 && Number(row.remainingQuantity) > 0 && String(row.yieldKind || "ore") === "ore" &&
      row.resourceSource !== "moon-belt").map(row => Number(row.yieldTypeID)));
    // The exact native pool can rule out an anomaly-only type cheaply. Saved
    // positive belt rows remain eligible even if that pool changed since seed.
    const pool = d.ordinaryOrePresent?.pool?.(systemID);
    const possible = pool || d.beltTypeIDs ? new Set([...(pool ? pool.orePool.map(row => row.typeID) : d.beltTypeIDs(systemID)),
      ...Object.values(remaining).filter(row => belts.has(Number(row.beltID)) &&
        Number(row.remainingQuantity) > 0).map(row => Number(row.yieldTypeID))]) : null;
    // Keep the native order: a live anomaly/deposit before an ordinary belt.
    // Its saved generation and quantity outrank the template's initial amount.
    for (const site of sites) for (const rock of site.rocks) {
      const previous = remaining[rock.itemID];
      const same = !previous?.siteInstanceID || Number(previous.siteInstanceID) === Number(site.instanceID);
      if (!(Number((same ? previous?.remainingQuantity : undefined) ?? rock.miningRemainingQuantity) > 0)) continue;
      const typeID = Number(rock.miningYieldTypeID);
      if (types.get(typeID)?.some(found => found.site === site)) continue;
      add(typeID, { site, homeBackup: isHomeBackup(site), selected: { systemID, typeID,
        anchorID: Number(site.anchor.itemID), dutyAnchorID: Number(site.anchor.itemID),
        instanceID: site.instanceID, entityIDs: site.rocks.map(r => r.itemID), position: { ...site.anchor.position },
        resourceFamily: "ore", kind: "duty", systemIDs: [systemID] } });
    }
    let loaded = false;
    function loadBelts() {
      // Read the system once for all ores, without walking/seeding its belts for
      // an absent type. Orphaned rows from expired anomalies are not belt sources.
      const rocks = d.rocks(systemID, pass), entities = new Map(), beltTypes = new Set();
      for (const rock of rocks) {
        const key = `${rock.beltID}:${rock.yieldTypeID}`;
        if (!entities.has(key)) entities.set(key, []);
        entities.get(key).push(rock.entityID);
      }
      for (const rock of rocks) {
        const belt = belts.get(Number(rock.beltID)), typeID = Number(rock.yieldTypeID);
        const key = `${rock.beltID}:${typeID}`;
        if (!belt?.position || !(rock.remainingQuantity > 0) || beltTypes.has(key)) continue;
        beltTypes.add(key);
        add(typeID, { homeBackup: false, selected: { systemID, typeID, anchorID: Number(belt.itemID),
          dutyAnchorID: Number(belt.itemID), entityIDs: d.moonOre?.(typeID) ? entities.get(`${rock.beltID}:${typeID}`) : null,
          position: { ...belt.position },
          resourceFamily: "ore", kind: "duty", systemIDs: [systemID] } });
      }
    }
    const read = typeID => {
      if (!loaded && (!possible || possible.has(typeID) || d.moonOre?.(typeID))) {
        loaded = true; loadBelts();
      }
      return types.get(typeID) || [];
    };
    read.positive = typeID => {
      const sites = types.get(Number(typeID)) || [];
      const homeBackup = sites.some(row => row.homeBackup);
      if (sites.some(row => !row.homeBackup) || savedTypes.has(Number(typeID))) return { ordinary: true, homeBackup };
      if (!loaded && d.ordinaryOrePresent && !d.moonOre?.(typeID)) return {
        ordinary: Boolean((!possible || possible.has(Number(typeID))) && d.ordinaryOrePresent(systemID, typeID,
          saved ||= new Map(Object.entries(remaining).map(([id, row]) => [Number(id), row])), pool)),
        homeBackup,
      };
      return null;
    };
    systems.set(systemID, read);
    return read;
  }
  function source(systemID, typeID, pass) {
    const key = `${systemID}:${typeID}`;
    if (!answers.has(key)) {
      const found = inventory(systemID, pass)(Number(typeID));
      answers.set(key, found);
      if (!found.length) d.unavailable?.(typeID, systemID);
    }
    return answers.get(key);
  }
  return {
    has: (systemID, typeID) => source(systemID, typeID).length > 0,
    classify(systemID, typeID, pass) {
      const key = `${systemID}:${typeID}`;
      if (classifications.has(key)) return classifications.get(key);
      const positive = inventory(systemID, pass).positive(typeID);
      if (positive) {
        classifications.set(key, positive);
        if (!positive.ordinary && !positive.homeBackup && !answers.has(key)) {
          answers.set(key, []); d.unavailable?.(typeID, systemID);
        }
        return positive;
      }
      const found = source(systemID, typeID, pass);
      const answer = { ordinary: found.some(row => !row.homeBackup), homeBackup: found.some(row => row.homeBackup) };
      classifications.set(key, answer); return answer;
    },
    site(systemID, typeID, selection) {
      const found = source(systemID, typeID, selection?.pass).filter(row =>
        selection?.homeBackup === undefined || row.homeBackup === selection.homeBackup);
      for (const row of found) {
        if (selection && !selection.pass.canUse(row.selected, selection.miner, true)) continue;
        // The native belt selector owns fitted compatibility and chosen-belt
        // seeding. Prospective identities never authorize mining quantities.
        if (!row.site && d.beltSite) {
          const selected = d.beltSite(systemID, typeID, selection);
          return selected && { ...selected, typeID };
        }
        if (row.site) d.seed(systemID, row.site);
        return row.selected;
      }
      if (found.length && selection) selection.reason = "occupied";
      return null;
    },
  };
}

module.exports = { createMiningSources, isHomeBackup };
