"use strict";

const path = require("path");
const { normalizeItems } = require(path.join(__dirname, "./livingDeploymentStock"));

// Distinct fitting combinations in a 5,000-pilot world number in the hundreds;
// the ceiling only stops a pathological world from retaining fits forever.
const MEMO_LIMIT = 20_000;

// npcData rebuilds its row index only when one of these tables' gameStore
// mutation revision moves, so a fit memo keyed on the same revisions returns
// exactly what an uncached read would. A stub catalog has no such revision and
// is read live on every call.
function createCatalogRevisionReader(store) {
  return () => `${store.getTableMutationRevision("npcProfiles")}:` +
    store.getTableMutationRevision("npcLoadouts");
}

function defaultRevisionReader(npcData) {
  const npcDataPath = require.resolve(path.join(__dirname, "../npcData"));
  if (!npcData || require.cache[npcDataPath]?.exports !== npcData) return null;
  return createCatalogRevisionReader(require(path.join(__dirname, "../../../gameStore")));
}

// Every actor field resolveWithReads reads. droneBay and pilotSkills can be
// edited in place, so the key is rebuilt on every call rather than cached.
function fitKey(actor) {
  return JSON.stringify([actor.profileID, actor.shipTypeID, actor.doctrineID, actor.role,
    actor.equipmentBand, actor.droneBay, actor.pilotSkills]);
}

// Use the same validation and charge bindings as native NPC construction. In
// particular, ammunition is per selected module, not the largest module stack.
// Fits are shared objects: callers must not mutate one.
function createDeploymentFitResolver(npcData, validate = null, options = {}) {
  const cache = new Map();
  const readRevision = options.readRevision !== undefined
    ? options.readRevision : defaultRevisionReader(npcData);
  const memo = new Map();
  let memoRevision = null;
  const work = { resolved: 0, memoHits: 0, memoResets: 0 };
  function resolveWithReads(actor, reads) {
    if (!actor) return null;
    const profile = reads.getNpcProfile(actor.profileID);
    if (!profile?.loadoutID) return null;
    const loadout = profile && reads.getNpcLoadout(profile.loadoutID);
    if (!loadout || Number(profile.shipTypeID) !== Number(actor.shipTypeID)) return null;
    const doctrine = {
      ...loadout.governance, ...loadout,
      doctrineID: actor.doctrineID || loadout.governance?.doctrineID,
      shipTypeID: actor.shipTypeID,
      role: actor.role || loadout.governance?.role,
      equipmentBand: actor.equipmentBand || loadout.governance?.equipmentBand,
      droneBay: actor.droneBay || loadout.droneBay,
      pilotSkills: actor.pilotSkills || loadout.governance?.pilotSkills,
    };
    const key = JSON.stringify(doctrine);
    if (cache.has(key)) return cache.get(key);
    validate ||= require(path.join(__dirname, "../governance/npcDoctrineGovernance")).validateDoctrine;
    let result = validate(doctrine);
    // b30.4 (N1): a saved pilot keeps the band its doctrine had when it was created. When the doctrine
    // moved up a band (competent miners civilian -> veteran for the deep-core module), that band no
    // longer admits the fit; the doctrine's own band does. Only a failed fit is retried.
    const doctrineBand = loadout.governance?.equipmentBand;
    if (!result.success && doctrineBand && doctrineBand !== doctrine.equipmentBand) {
      result = validate({ ...doctrine, equipmentBand: doctrineBand });
    }
    if (!result.success) {
      cache.set(key, null);
      return null;
    }
    const items = normalizeItems([
      { typeID: actor.shipTypeID, quantity: 1 },
      ...result.data.fittedItems.map(item => ({ typeID: item.typeID, quantity: 1 })),
      ...result.data.chargeBindings.map(item => ({ typeID: item.chargeTypeID, quantity: item.quantityPerModule })),
      ...result.data.droneBay.map(item => ({ typeID: item.typeID, quantity: item.quantity })),
    ]);
    const fit = { shipTypeID: actor.shipTypeID, items, chargeBindings: result.data.chargeBindings };
    cache.set(key, fit);
    return fit;
  }
  function resolve(actor) {
    if (!readRevision || !actor) return (work.resolved++, resolveWithReads(actor, npcData));
    const revision = readRevision();
    if (revision !== memoRevision || memo.size >= MEMO_LIMIT) {
      if (memo.size) work.memoResets++;
      memo.clear();
      cache.clear();
      memoRevision = revision;
    }
    const key = fitKey(actor);
    if (memo.has(key)) return (work.memoHits++, memo.get(key));
    work.resolved++;
    const fit = resolveWithReads(actor, npcData);
    memo.set(key, fit);
    return fit;
  }
  resolve.work = work;
  resolve.catalogRevision = readRevision;
  resolve.createPass = () => require("../../../_secondary/deploymentFitReadPass")
    .createDeploymentFitReadPass({ npcData, resolveFit: resolveWithReads });
  return resolve;
}

module.exports = { createDeploymentFitResolver, createCatalogRevisionReader };
