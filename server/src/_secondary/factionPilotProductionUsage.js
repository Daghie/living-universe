"use strict";

// Process-wide so a rebuilt index never republishes a revision an older one used.
let revisionClock = 0;
const NO_TYPES = Object.freeze(new Set());

// Population-owned, disposable permissions. No history, stock or station access
// is retained here. Each live pilot contributes only its validated selected fit
// and its saved primary fit; issued custody grants nothing. The last contributor
// revokes an exception. The published revision moves only when a faction/type
// pair is granted or revoked, so stock draws, losses and re-draws of the same fit
// leave the snapshot (and every cache downstream of it) alone.
function createFactionPilotProductionUsage({ resolveFit, getEmployer, observeFit = () => () => {} }) {
  const actors = new Map(), manifests = new Map(), counts = new Map();
  // Live per-faction roster and assigned-hull counts (#262 size scaling and
  // the X5 premium cap). They move with every actor update and never publish
  // a new revision: they are measurements, not permissions.
  // `fits` counts which validated fit each assigned hull is flown with, so the
  // premium cap can name the full fit of a faction's one spare ship (#262).
  const rosters = new Map(), hulls = new Map(), fits = new Map();
  function tally(factionID, hullTypeID, delta, assignedFitKey = "") {
    if (!(factionID > 0)) return;
    rosters.set(factionID, Math.max(0, (rosters.get(factionID) || 0) + delta));
    if (!(hullTypeID > 0)) return;
    let faction = hulls.get(factionID);
    if (!faction) hulls.set(factionID, faction = new Map());
    const next = (faction.get(hullTypeID) || 0) + delta;
    if (next > 0) faction.set(hullTypeID, next);
    else faction.delete(hullTypeID);
    if (!assignedFitKey) return;
    const pair = `${factionID}:${hullTypeID}`;
    let byKey = fits.get(pair);
    if (!byKey) fits.set(pair, byKey = new Map());
    const used = (byKey.get(assignedFitKey) || 0) + delta;
    if (used > 0) byKey.set(assignedFitKey, used);
    else byKey.delete(assignedFitKey);
    if (byKey.size === 0) fits.delete(pair);
  }
  // The fit most pilots assigned this hull fly, ties on the key; [] without one.
  function assignedFit(factionID, hullTypeID) {
    const byKey = fits.get(`${Number(factionID)}:${Number(hullTypeID)}`);
    if (!byKey) return [];
    let best = "", bestCount = 0;
    for (const [key, count] of byKey) {
      if (count > bestCount || (count === bestCount && key < best)) { best = key; bestCount = count; }
    }
    return (manifests.get(best)?.items || []).map(item => ({ ...item }));
  }
  let revision = ++revisionClock, replacementRevision = 0, available = false, cached = null;
  const work = { populationBuilds: 0, populationRowsRead: 0, actorChecks: 0, manifestsBuilt: 0 };
  const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
  const fitKey = actor => JSON.stringify([actor.profileID, actor.doctrineID, actor.shipTypeID,
    actor.role, actor.equipmentBand, actor.droneBay, actor.pilotSkills]);
  const signature = actor => JSON.stringify([fitKey(actor), actor.corporationID, actor.factionID,
    actor.primaryProfileID, actor.primaryDoctrineID, actor.primaryShipTypeID, actor.primaryEquipmentBand,
    actor.primaryDroneBay, actor.miningFits, actor.retiredAtMs]);
  // `touched` remembers whether each pair was granted before this mutation began,
  // so a release followed by a re-add of the same pair is not a transition.
  function adjust(factionID, typeID, delta, touched) {
    let faction = counts.get(factionID);
    const before = faction?.get(typeID) || 0, key = `${factionID}:${typeID}`;
    if (!touched.has(key)) touched.set(key, [factionID, typeID, before > 0]);
    const next = before + delta;
    if (next > 0) {
      if (!faction) counts.set(factionID, faction = new Map());
      faction.set(typeID, next);
    } else if (faction) {
      faction.delete(typeID);
      if (faction.size === 0) counts.delete(factionID);
    }
  }
  function publishIfChanged(touched) {
    for (const [factionID, typeID, before] of touched.values()) {
      if ((counts.get(factionID)?.has(typeID) || false) !== before) {
        revision = ++revisionClock; cached = null;
        return true;
      }
    }
    return false;
  }
  function release(row, touched) {
    if (!row) return;
    for (const key of row.keys) {
      const entry = manifests.get(key);
      if (entry && --entry.references === 0) manifests.delete(key);
    }
    for (const typeID of row.types) adjust(row.factionID, typeID, -1, touched);
    if (row.counted) tally(row.factionID, row.hull, -1, row.assignedFitKey);
  }
  function manifest(actor, keys) {
    const key = fitKey(actor);
    if (keys.includes(key)) return manifests.get(key)?.items || [];
    let entry = manifests.get(key);
    if (!entry) {
      work.manifestsBuilt++;
      let fit = null;
      try { fit = resolveFit(actor); } catch (_error) { /* An invalid fit grants nothing. */ }
      const valid = Number(fit?.shipTypeID) === Number(actor.shipTypeID) &&
        Array.isArray(fit?.items) && fit.items.length > 0 &&
        fit.items.every(item => positive(item.typeID) && positive(item.quantity)) &&
        fit.items.some(item => Number(item.typeID) === Number(actor.shipTypeID) && Number(item.quantity) === 1);
      entry = { items: valid ? fit.items.map(item => ({ typeID: Number(item.typeID), quantity: Number(item.quantity) })) : [], references: 0 };
      manifests.set(key, entry);
    }
    entry.references++;
    keys.push(key);
    return entry.items;
  }
  function updateActor(actor) {
    const id = String(actor?.actorID || "");
    if (!id) return false;
    work.actorChecks++;
    const old = actors.get(id), stamp = signature(actor);
    const needsSignature = JSON.stringify([actor.awaitingStockShipTypeID, actor.stockDrawn, actor.stockReservationID,
      actor.stockGeneration, actor.losses, actor.replacementCount, actor.shipEquipment?.snapshotID,
      actor.shipEquipment?.rearmed, actor.remainingDroneBay, actor.stockLocationStationID, actor.homeStationID,
      // The recovery and ship-fetch clocks Shortfalls shows for a waiting pilot.
      actor.capsuleerRecovery?.phase, actor.capsuleerRecovery?.readyAtMs, actor.capsuleerRecovery?.blocker,
      actor.awaitingStockSinceMs, actor.fetchFreightLostAtMs, actor.fetchBlocked, Boolean(actor.fetch)]);
    if (old?.needsSignature !== needsSignature) replacementRevision++;
    if (old) old.needsSignature = needsSignature;
    if (old?.actor === actor && old.signature === stamp) return false;
    // Build before releasing the old references so an unchanged fit stays shared.
    const keys = [], types = new Set();
    const employer = getEmployer(Number(actor.corporationID));
    const factionID = Number(employer?.factionID) || 0;
    const validOwner = factionID > 0 && Number(actor.factionID) === factionID;
    if (validOwner && !actor.retiredAtMs) {
      for (const item of manifest(actor, keys)) types.add(item.typeID);
      for (const family of Object.keys(actor.miningFits || {})) {
        const candidate = require("./multiRoleMiningFits").fitActor(actor, family);
        for (const item of manifest(candidate, keys)) types.add(item.typeID);
      }
      if (actor.primaryDoctrineID && positive(actor.primaryShipTypeID)) {
        for (const item of manifest({ ...actor, profileID: actor.primaryProfileID,
          doctrineID: actor.primaryDoctrineID, shipTypeID: actor.primaryShipTypeID,
          equipmentBand: actor.primaryEquipmentBand, droneBay: actor.primaryDroneBay }, keys)) types.add(item.typeID);
      }
    }
    const touched = new Map();
    for (const typeID of types) adjust(factionID, typeID, 1, touched);
    release(old, touched);
    old?.unsubscribe();
    // The assigned hull is the saved primary during a fallback, else the selected one.
    const counted = validOwner && !actor.retiredAtMs;
    const onPrimary = actor.primaryDoctrineID && positive(actor.primaryShipTypeID);
    const hull = !counted ? 0 : onPrimary ? Number(actor.primaryShipTypeID) : Number(actor.shipTypeID) || 0;
    const assignedFitKey = !counted ? "" : onPrimary ? fitKey({ ...actor, profileID: actor.primaryProfileID,
      doctrineID: actor.primaryDoctrineID, shipTypeID: actor.primaryShipTypeID,
      equipmentBand: actor.primaryEquipmentBand, droneBay: actor.primaryDroneBay }) : fitKey(actor);
    if (counted) tally(factionID, hull, 1, assignedFitKey);
    actors.set(id, { actor, signature: stamp, needsSignature, factionID, keys, types, counted, hull, assignedFitKey,
      unsubscribe: observeFit(actor, () => updateActor(actor)) });
    // A replacement manifest can follow the fit even when no grant moved.
    replacementRevision++;
    publishIfChanged(touched);
    return true;
  }
  function removeActor(id) {
    const row = actors.get(String(id));
    if (!row) return false;
    const touched = new Map();
    release(row, touched); row.unsubscribe(); actors.delete(String(id));
    publishIfChanged(touched);
    replacementRevision++;
    return true;
  }
  function replacePopulation(source) {
    for (const row of actors.values()) row.unsubscribe();
    actors.clear(); manifests.clear(); counts.clear(); rosters.clear(); hulls.clear(); fits.clear();
    available = source !== null && source !== undefined;
    revision = ++revisionClock; cached = null;
    replacementRevision++;
    if (!available) return;
    work.populationBuilds++;
    for (const actor of Array.isArray(source) ? source : Object.values(source)) {
      work.populationRowsRead++; updateActor(actor);
    }
  }
  function snapshot() {
    if (!cached) {
      const sets = new Map([...counts].map(([id, rows]) => [id, new Set(rows.keys())]));
      const ready = available;
      cached = Object.freeze({ state: available ? "available" : "unavailable", revision,
        has: (factionID, typeID) => ready && (sets.get(Number(factionID))?.has(Number(typeID)) || false),
        // The faction's granted type IDs (#296); read-only, shared with the snapshot.
        types: factionID => ready ? sets.get(Number(factionID)) || NO_TYPES : NO_TYPES,
        factions: Object.freeze([...sets].map(([factionID, set]) => Object.freeze({ factionID, types: set.size }))),
        contributors: actors.size, manifests: manifests.size,
        // Live measurements, read through the current index: assigned pilots
        // of a faction and how many of them are assigned a given hull.
        roster: factionID => ready ? rosters.get(Number(factionID)) || 0 : 0,
        assignedHulls: (factionID, typeID) => ready ? hulls.get(Number(factionID))?.get(Number(typeID)) || 0 : 0,
        // The validated fit items (hull included) most of those pilots fly.
        assignedFit: (factionID, typeID) => ready ? assignedFit(factionID, typeID) : [] });
    }
    return cached;
  }
  return { updateActor, removeActor, replacePopulation, snapshot, dispose: () => replacePopulation(null),
    getReplacementRevision: () => `${revision}:${replacementRevision}`,
    getWorkCounts: () => ({ ...work, contributors: actors.size, manifests: manifests.size }) };
}

module.exports = { createFactionPilotProductionUsage };
