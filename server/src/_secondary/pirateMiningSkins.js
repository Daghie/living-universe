"use strict";

const liveries = Object.freeze({ angels: "Angel Industrial Livery", blood: "Blood Raider Industrial Livery",
  guristas: "Guristas Industrial Livery", sanshas: "Sansha Industrial Livery", serpentis: "Serpentis Industrial Livery" });

function createPirateMiningSkins(cosmetics) {
  // The cosmetics service owns the immutable process-lifetime static catalog.
  const cache = new Map();
  return function apply(flight, ships) {
    const faction = cosmetics.factionKeyForID(flight.homeFactionID);
    const livery = flight.pirateMining && liveries[faction];
    if (!livery) return;
    for (const ship of ships) {
      const key = `${ship.typeID}:${livery}`;
      if (!cache.has(key)) {
        const skins = cosmetics.getShipTypeCatalogEntry(ship.typeID)?.skinIDs || [];
        const skin = skins.map(id => cosmetics.getSkinCatalogEntry(id)).find(row =>
          row?.internalName?.endsWith(` ${livery}`) && row.shipTypeIDs?.includes(Number(ship.typeID)));
        cache.set(key, skin ? cosmetics.getSkinMaterialSetIDForSkin(skin.skinID) : null);
      }
      const material = cache.get(key);
      if (material) ship.skinMaterialSetID = material;
    }
  };
}

module.exports = { createPirateMiningSkins };
