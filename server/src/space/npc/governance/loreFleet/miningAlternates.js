"use strict";

// Fits approved this extension on 29 Oct 2026: retain each matrix hull, tank,
// rigs, drones and grade, swapping only harvesting gear/upgrades/crystals.
// Nothing here edits an accepted primary or adopts a community fit.
const { defineDoctrine } = require("../doctrineAuthoring");
const harvesting = module => /^(?:Miner |Strip Miner |Modulated Strip Miner |Modulated Deep Core Strip Miner |Ice Harvester |Gas Cloud (?:Scoop|Harvester) |Mining Laser Upgrade |Ice Harvester Upgrade )/.test(module.name);
const upgrade = module => /^(?:Mining Laser Upgrade |Ice Harvester Upgrade )/.test(module.name);
const moduleNames = modules => modules.map(module => module.name + (module.quantity > 1 ? " x" + module.quantity : ""));

function build({ cells, getDoctrine }) {
  const sets = new Map(), byID = new Map(), primaryByAlternateID = new Map(), adjustments = [], alternateCells = [];
  for (const cell of cells.filter(cell => cell.factionID === 500001 && ["miner", "mining_support"].includes(cell.role))) {
    const primary = getDoctrine(cell.doctrineID), fits = {};
    const primaryFamily = cell.role === "mining_support" ? "ore" : primary.miningProfile.resourceFamily;
    for (const family of ["ore", "ice", "gas"]) {
      if (cell.role === "miner" && primary.hullName === "Venture" && family === "ice") continue;
      if (family === primaryFamily) { fits[family] = primary; continue; }
      const advanced = ["experienced", "specialist"].includes(cell.tier), grade = advanced ? "II" : "I";
      let modules = moduleNames(primary.modules), charges = {};
      if (cell.role === "miner") {
        modules = moduleNames(primary.modules.filter(module => !harvesting(module)));
        const count = primary.modules.filter(upgrade).reduce((sum,module) => sum + (module.quantity || 1),0);
        if (family === "gas") modules.push((primary.hullName === "Venture" ? "Gas Cloud Scoop I" : "Gas Cloud Harvester " + grade) + " x2");
        else {
          // Order 23 / item 34 (b30.4): an ore alternate carries one deep-core strip miner, as the primaries do.
          // The entry tier keeps its pre-b30.4 gear and cannot mine Mercoxit.
          const entry = cell.tier === "entry";
          if (family === "ice" || entry) {
            modules.push((family === "ice" ? "Ice Harvester " + grade : "Strip Miner I") + " x2");
          } else modules.push("Modulated Deep Core Strip Miner II", advanced ? "Modulated Strip Miner II" : "Strip Miner I");
          if (count) modules.push((family === "ice" ? "Ice Harvester Upgrade " : "Mining Laser Upgrade ") + grade + (count > 1 ? " x" + count : ""));
          if (family === "ore" && !entry) charges = advanced
            ? { "Modulated Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1",
              "Modulated Deep Core Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1" }
            : { "Modulated Deep Core Strip Miner II": "Simple Asteroid Mining Crystal Type A I x1" };
        }
      } else {
        // Burst charges are part of the unchanged support fit.
        for (const charge of primary.charges || []) {
          const weapon = primary.modules.find(module => charge.moduleTypeIDs?.includes(module.typeID) || module.typeID === charge.moduleTypeID);
          if (weapon) charges[weapon.name] = charge.name + " x" + (charge.quantityPerModule || charge.quantity || 1);
        }
      }
      const spec = { doctrineID: primary.doctrineID + "_" + family + "_alternate_v1", role: primary.role,
        skillTier: primary.skillTier, equipmentBand: primary.equipmentBand, hull: primary.hullName,
        subprofile: primary.subprofile, modules, charges,
        drones: (primary.droneBay || []).map(drone => drone.name + " x" + drone.quantity),
        ...(cell.role === "miner" ? { miningProfile: { ...primary.miningProfile, resourceFamily: family } }
          : { miningSupportProfile: { ...primary.miningSupportProfile, resourceFamily: family } }),
      };
      let doctrine;
      function removeUpgrade(error) {
        const index = spec.modules.findIndex(name => /^(?:Mining Laser Upgrade |Ice Harvester Upgrade )/.test(name));
        if (index < 0) throw error;
        const previous = spec.modules[index], count = Number(previous.match(/ x(\d+)$/)?.[1] || 1);
        if (count > 1) spec.modules[index] = previous.replace(/ x\d+$/, count === 2 ? "" : " x" + (count - 1));
        else spec.modules.splice(index,1);
        adjustments.push({ doctrineID: spec.doctrineID, removed: previous.replace(/ x\d+$/,""), reason: error.message });
      }
      // Equipment band is a legality ceiling, independent of module grade.
      // An ice harvester can exceed the ore primary's rarity ceiling even at T1.
      for (const equipmentBand of ["civilian", "standard", "veteran", "elite", "named"]) {
        try { doctrine = defineDoctrine({ ...spec, equipmentBand }); break; }
        catch (error) {
          if (/NPC_DOCTRINE_(?:CPU|POWER)_EXCEEDED/.test(error.message)) {
            // Only an alternate harvesting upgrade may yield; reviewed tank,
            // rigs, drones, hull and module grades are never changed to fit it.
            removeUpgrade(error);
            doctrine = defineDoctrine({ ...spec, equipmentBand });
            break;
          }
          if (!/NPC_DOCTRINE_(?:RARITY_BUDGET_EXCEEDED|T2_LIMIT_EXCEEDED)/.test(error.message)) throw error;
        }
      }
      if (!doctrine) throw new Error("LORE_MINING_ALTERNATE_BAND_REFUSED: " + spec.doctrineID);
      fits[family] = doctrine;
      byID.set(doctrine.doctrineID,doctrine);
      primaryByAlternateID.set(doctrine.doctrineID,primary);
      alternateCells.push(Object.freeze({ ...cell, doctrineID: doctrine.doctrineID, primaryDoctrineID: primary.doctrineID, resourceFamily: family }));
    }
    Object.defineProperty(fits,"primary",{ value: primary });
    sets.set([cell.role,cell.subprofile,cell.tier].join("|"),Object.freeze(fits));
  }
  return { sets, byID, primaryByAlternateID, adjustments, cells: Object.freeze(alternateCells) };
}
module.exports = { build };
