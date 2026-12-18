"use strict";

// Gas a hired gas crew harvests reaches its hulls' holds.
//
// A native NPC hull harvesting a persistent ambient gas cloud needs a custody
// recipient (miningRuntime asks _secondary/gasSites.npcRecipient), or the cycle
// stops with GAS_NPC_CUSTODY_UNAVAILABLE. LU's gas pilots bind the first one;
// this is the second, for the miners of a hired Gas Venture or Gas Barge Crew.
//
// The gas site's extraction owns the transfer: it saves a pending intent on the
// site, calls grant, then saves the cloud's new amount and calls retire. grant
// appends the gas to the hull's native cargo through the same receipt-checked
// write crew ore uses (npcMiningCargo), with the site's receipt key as the
// command ID, then records it in the ore custody ledger and the crew's "ore
// mined" sink exactly as a crew ore cycle does. From there the Miasmos hauls it
// and the ore handover delivers it, neither of which looks at what the item is.
//
// A replay (the pending intent found again before another cycle) never appends
// twice: a receipt key granted by this process, or still on the hull's cargo
// row, is answered as done. A hull that no longer exists (a restart retires a
// transient crew's holds) cannot take the gas, and the grant is cancelled, so
// the cloud keeps those units; nothing reaches the employer twice.
//
// Every dependency is injected; the defaults are wired by
// bindDefaultGasCrewCustody.

const path = require("path");

const OPERATOR_KIND = "industrial_hireling";
const CUSTODY_KIND = "crew";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createGasCrewCustody(deps) {
  const fail = (errorMsg) => ({ success: false, errorMsg });
  // Hulls seen by recipient(), so grant() can refresh the live scene entity.
  // Bounded by the crews in space; an entry goes when its grant is answered.
  const liveEntities = new Map();
  // Receipt keys this process granted and the site has not yet retired.
  const granted = new Set();

  // { kind, contractID, entityID, ownerID, remainingUnits } for a miner of an
  // active hired gas crew assigned to a gas site holding this gas; else null.
  function recipient(entity, typeID, nowMs) {
    if (!entity || entity.nativeNpc !== true) return null;
    if (entity.operatorKind && String(entity.operatorKind) !== OPERATOR_KIND) return null;
    const entityID = toPositiveInt(entity.itemID, 0);
    if (!entityID) return null;
    const fleet = deps.fleetForEntity(entity);
    if (!fleet || String(fleet.operatorKind || "") !== OPERATOR_KIND) return null;
    const miners = Array.isArray(fleet.miningWorkerEntityIDs)
      ? fleet.miningWorkerEntityIDs
      : (fleet.minerEntityIDs || []);
    if (!miners.map(Number).includes(entityID)) return null;
    const contract = deps.readContract(String(fleet.operatorID || ""));
    if (!contract || String(contract.state || "") !== "active" ||
        String(contract.order || "") !== "support_mining" || !deps.isGasCrew(contract)) {
      return null;
    }
    const site = deps.gasSiteFor(contract);
    if (!site || !(site.clouds || []).some((cloud) => Number(cloud.typeID) === Number(typeID))) {
      return null;
    }
    const unitVolume = Number(deps.unitVolume(typeID)) || 0;
    const freeM3 = deps.freeVolumeM3(entity);
    const remainingUnits = unitVolume > 0 && Number.isFinite(freeM3)
      ? Math.max(0, Math.floor(freeM3 / unitVolume))
      : Number.MAX_SAFE_INTEGER;
    liveEntities.set(entityID, entity);
    return {
      kind: CUSTODY_KIND,
      contractID: String(contract.contractID),
      entityID,
      ownerID: toPositiveInt(contract.ownerCharacterID, 0),
      remainingUnits,
    };
  }

  function alreadyGranted(pending) {
    if (granted.has(pending.receiptKey)) return true;
    const rows = deps.listCargo(pending.custody.entityID) || [];
    return rows.some((row) => (
      Number(row.typeID) === Number(pending.typeID) &&
      row.miningMutation && row.miningMutation.commandID === pending.receiptKey
    ));
  }

  function grant(pending) {
    const custody = pending && pending.custody;
    if (!custody || custody.kind !== CUSTODY_KIND || !toPositiveInt(custody.entityID, 0)) {
      return fail("GAS_CREW_CUSTODY_INVALID");
    }
    if (alreadyGranted(pending)) {
      liveEntities.delete(custody.entityID);
      return { success: true, durable: true };
    }
    const entity = liveEntities.get(custody.entityID) || null;
    liveEntities.delete(custody.entityID);
    const quantity = Math.max(0, Math.trunc(Number(pending.quantity) || 0));
    if (!entity || !deps.hullExists(custody.entityID)) {
      // The hull is gone (destroyed, stood down, or a restart retired it): it
      // cannot take this gas, so the cloud keeps it.
      return { success: true, durable: true, cancelled: quantity > 0 };
    }
    if (quantity === 0) return { success: true, durable: true };
    const appended = deps.appendCargo(entity, pending.typeID, quantity, pending.receiptKey);
    if (!appended || appended.success !== true) {
      return fail(appended && appended.errorMsg || "GAS_CREW_CARGO_NOT_DURABLE");
    }
    granted.add(pending.receiptKey);
    try {
      deps.recordMined(entity, pending.typeID, quantity);
    } catch (error) {
      // The gas is in the hold; only the counters missed it.
      if (deps.log) deps.log(`gas crew ledger record failed ${pending.receiptKey}: ${error.message}`);
    }
    return { success: true, durable: true };
  }

  // The site keeps only its last receipt; nothing of this one is kept here
  // beyond the in-process key, which goes now.
  function retire(receiptKey) {
    granted.delete(String(receiptKey || ""));
    return { success: true, durable: true };
  }

  return Object.freeze({ recipient, grant, retire,
    _testing: { liveEntities, granted } });
}

function getDefaultDeps() {
  const miningOperations = () => require(path.join(__dirname, "../mining/miningNpcOperations"));
  const nativeStore = () => require(path.join(__dirname, "../../space/npc/nativeNpcStore"));
  const npcCargo = () => require(path.join(__dirname, "../mining/npcMiningCargo"));
  const itemTypes = () => require(path.join(__dirname, "../inventory/itemTypeRegistry"));
  return {
    fleetForEntity(entity) {
      const entityID = toPositiveInt(entity && entity.itemID, 0);
      const systemID = toPositiveInt(entity && entity.systemID, 0) ||
        toPositiveInt(nativeStore().getNativeEntity(entityID)?.systemID, 0);
      if (!systemID) return null;
      return miningOperations().getMiningFleetsForSystem(systemID).find((fleet) => (
        String(fleet && fleet.operatorKind || "") === OPERATOR_KIND &&
        (fleet.minerEntityIDs || []).map(Number).includes(entityID)
      )) || null;
    },
    readContract(contractID) {
      if (!contractID) return null;
      return require("./industrialHirelingState").getDefaultStateStore().getContract(contractID) || null;
    },
    isGasCrew: (contract) => require("./industrialMiningCrewCatalog").isGasCrew(contract),
    gasSiteFor(contract) {
      const siteID = toPositiveInt(contract && contract.assignedSiteID, 0);
      const systemID = toPositiveInt(contract && contract.assignedSystemID, 0);
      if (!siteID || !systemID) return null;
      return require("./industrialHirelingSites").getDefaultIndustrialMiningSiteCatalog()
        .getGasSite(siteID, systemID);
    },
    unitVolume: (typeID) => Number(itemTypes().resolveItemByTypeID(Number(typeID))?.volume) || 0,
    freeVolumeM3(entity) {
      const state = miningOperations().getNpcMiningCargoFullState(entity, 0);
      return state && state.capacityM3 > 0 ? state.freeVolumeM3 : Number.POSITIVE_INFINITY;
    },
    hullExists: (entityID) => Boolean(nativeStore().getNativeEntity(entityID)),
    listCargo: (entityID) => nativeStore().listNativeCargoForEntity(entityID),
    appendCargo: (entity, typeID, quantity, commandID) =>
      npcCargo().appendNpcMiningCargoWithReceipt(entity, Number(typeID), quantity, { commandID }),
    recordMined: (entity, typeID, quantity) =>
      miningOperations().recordCommittedNpcMiningCargo(entity, Number(typeID), quantity),
    log: (message) => require(path.join(__dirname, "../../utils/logger"))
      .warn(`[IndustrialHirelings] ${message}`),
  };
}

let defaultCustody = null;
// Binds the crew recipient into the gas sites once per process. Called where
// the hireling scheduler starts, at boot, so a crew transfer left pending by a
// restart can be settled even before any crew deploys again.
function bindDefaultGasCrewCustody() {
  if (defaultCustody) return defaultCustody;
  defaultCustody = createGasCrewCustody(getDefaultDeps());
  require(path.join(__dirname, "../../_secondary/gasSites")).bindCrewCustody(defaultCustody);
  return defaultCustody;
}

module.exports = {
  CUSTODY_KIND,
  bindDefaultGasCrewCustody,
  createGasCrewCustody,
};
