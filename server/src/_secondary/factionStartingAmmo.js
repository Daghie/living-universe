"use strict";

const engine = require("../modApi");
const ALLOWANCE = 1_000_000;
const CONTRACT = "faction-starting-ammo/1";

function isWeaponModule(typeID) {
  const { typeHasEffectName } = engine.liveFittingState;
  // Mining lasers also consume turret hardpoints. Only firing effects prove
  // a weapon, so a modulated miner's crystals cannot receive this allowance.
  return typeHasEffectName(typeID, "projectileFired") || typeHasEffectName(typeID, "targetAttack") ||
    typeHasEffectName(typeID, "useMissiles");
}

// Integer apportionment with a stable station-ID remainder. The weight is the
// validated rounds/crystals used by pilots at this base, summed per module.
function apportion(quantity, bases, weight) {
  const total = bases.reduce((sum, base) => sum + weight(base), 0);
  if (!quantity || !total) return bases.map(() => 0);
  const portions = bases.map(base => Math.floor(quantity * weight(base) / total));
  let left = quantity - portions.reduce((sum, portion) => sum + portion, 0);
  for (let index = 0; left > 0; index = (index + 1) % bases.length) {
    if (weight(bases[index]) > 0) { portions[index]++; left--; }
  }
  return portions;
}

function createFactionStartingAmmo({ resources, resolveFit, weaponModule = isWeaponModule,
  itemName = typeID => engine.itemTypeRegistry.resolveItemByTypeID(typeID)?.name }) {
  function initialize(actors, reserveDepth, nowMs) {
    const { getEmployer } = engine.factionProductionOwners;
    // This index belongs to one synchronous initialization, never a pulse or a
    // retained world cache. Finished factions need no fitting/registry reads.
    const factions = new Map();
    for (const actor of actors) {
      const employer = getEmployer(actor.corporationID);
      if (!employer) continue;
      if (!factions.has(employer.factionID)) factions.set(employer.factionID, []);
      factions.get(employer.factionID).push(actor);
    }
    let granted = 0;
    for (const [factionID, pilots] of factions) {
      if (resources.getStartingAmmo(factionID)) continue;
      const types = new Map();
      let usable = 0;
      for (const actor of pilots) {
        if (actor.retirementOperationID) continue;
        // 101 FA-1: one pilot without a resolvable fit or home must never roll back every faction's
        // grant (and so stop the whole Living Universe start). Skip it, name it once, grant the rest.
        const fit = resolveFit(actor);
        const stationID = Number(actor.homeStationID);
        const homeOk = Number.isSafeInteger(stationID) && stationID > 0;
        // A home the faction ledger refuses (removed from world data / not an authorized base) is "no home station".
        const homeBase = homeOk && (typeof resources.canTransportAt !== "function" ||
          resources.canTransportAt(actor.corporationID, stationID));
        if (!fit || !homeBase) {
          require("../utils/logger").warn(`[LivingEconomy] Starting ammo: pilot ${actor.actorID} (faction ${factionID}) ` +
            `skipped, ${fit ? (homeOk ? `home station ${stationID} is not an authorized base` : "no home station") : "its fit cannot be resolved"}; ` +
            `the other pilots are still granted.`);
          continue;
        }
        const used = [];
        let invalid = false;
        for (const binding of fit.chargeBindings || []) {
          if (!weaponModule(binding.moduleTypeID)) continue;
          const typeID = Number(binding.chargeTypeID), quantity = Number(binding.quantityPerModule);
          if (!Number.isSafeInteger(typeID) || typeID <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0) { invalid = true; break; }
          used.push({ typeID, quantity });
        }
        if (invalid) {
          require("../utils/logger").warn(`[LivingEconomy] Starting ammo: pilot ${actor.actorID} (faction ${factionID}) ` +
            `skipped, a charge binding of its fit is invalid; the other pilots are still granted.`);
          continue;
        }
        usable++;
        for (const { typeID, quantity } of used) {
          if (!types.has(typeID)) types.set(typeID, new Map());
          const bases = types.get(typeID);
          if (!bases.has(stationID)) bases.set(stationID, { stationID, corporationID: Number(actor.corporationID), weight: 0 });
          const base = bases.get(stationID);
          base.corporationID = Math.min(base.corporationID, Number(actor.corporationID));
          base.weight += quantity;
        }
      }
      if (!usable && pilots.some(actor => !actor.retirementOperationID)) {
        // No usable pilot at all: freezing an empty list would end this faction's allowance for good.
        // Leave the marker unwritten so a later start can grant it once a pilot resolves.
        require("../utils/logger").warn(`[LivingEconomy] Starting ammo: faction ${factionID} has no pilot with a ` +
          `resolvable fit and home; its grant is retried at the next start.`);
        continue;
      }
      const lines = [];
      for (const [typeID, stations] of [...types].sort((a, b) => a[0] - b[0])) {
        const name = itemName(typeID);
        if (!name) {
          require("../utils/logger").warn(`[LivingEconomy] Starting ammo: charge type ${typeID} (faction ${factionID}) ` +
            `is not in item data; skipped, the other charges are still granted.`);
          continue;
        }
        const bases = [...stations.values()].sort((a, b) => a.stationID - b.stationID).map(base => ({ ...base,
          spareQuantity: base.weight * reserveDepth,
          availableBefore: resources.available(factionID, typeID, base.stationID),
        }));
        const spareQuantity = bases.reduce((sum, base) => sum + base.spareQuantity, 0);
        const target = Math.max(ALLOWANCE, spareQuantity);
        const availableBefore = resources.available(factionID, typeID);
        const quantity = Math.max(0, target - availableBefore);
        const floorWeight = base => Math.max(0, base.spareQuantity - base.availableBefore);
        const floorTotal = bases.reduce((sum, base) => sum + floorWeight(base), 0);
        const floors = apportion(Math.min(quantity, floorTotal), bases, floorWeight);
        const rest = apportion(quantity - floors.reduce((sum, n) => sum + n, 0), bases, base => base.weight);
        lines.push({ typeID, itemName: name, target, spareQuantity, availableBefore, quantity,
          bases: bases.map((base, index) => ({ ...base, quantity: floors[index] + rest[index] })) });
      }
      // Freeze even an empty type list: changing fits later is supply work,
      // never another starting allowance. Plan, credits and receipts commit
      // together in the existing faction-stock transaction.
      const result = resources.startingAmmoOnce({ contract: CONTRACT, factionID, atMs: nowMs,
        allowance: ALLOWANCE, reserveDepth, lines });
      if (!result.replayed) granted += lines.reduce((sum, line) => sum + line.quantity, 0);
    }
    return { ammoGranted: granted };
  }
  return { initialize };
}

module.exports = { createFactionStartingAmmo, isWeaponModule, apportion, ALLOWANCE, CONTRACT };
