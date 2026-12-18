"use strict";

const path = require("path");

const shipCosmeticsState = require(path.join(
  __dirname,
  "../../services/ship/shipCosmeticsState",
));
const database = require(path.join(__dirname, "../../gameStore"));
const {
  FACTIONS,
} = require(path.join(__dirname, "./ambientTraffic/livingUniverseAffiliations"));

// The SDE publishes one industrial livery per empire and per major pirate faction, each covering
// the same thirteen ORE hulls. Serpentis and ORE itself have none, so hulls flying for them keep
// stock paint. Names are matched against the skin material's display name rather than a hardcoded
// material set ID, so a catalog rebuild that renumbers the sets stays correct.
const LIVERY_MATERIAL_NAME_BY_FACTION_ID = new Map([
  [FACTIONS.AMARR_EMPIRE.factionID, "Amarr Industrial Livery"],
  [FACTIONS.CALDARI_STATE.factionID, "Caldari Industrial Livery"],
  [FACTIONS.GALLENTE_FEDERATION.factionID, "Gallente Industrial Livery"],
  [FACTIONS.MINMATAR_REPUBLIC.factionID, "Minmatar Industrial Livery"],
  [FACTIONS.ANGEL_CARTEL.factionID, "Angel Industrial Livery"],
  [FACTIONS.BLOOD_RAIDER_COVENANT.factionID, "Blood Raider Industrial Livery"],
  [FACTIONS.GURISTAS_PIRATES.factionID, "Guristas Industrial Livery"],
  [FACTIONS.SANSHAS_NATION.factionID, "Sansha Industrial Livery"],
]);

const CORPORATIONS_TABLE = "corporations";

let cachedLiveryMaterialSetIDs = null;
const cachedFactionIDsByCorporationID = new Map();

function toPositiveInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : fallback;
}

function buildLiveryKey(factionID, shipTypeID) {
  return `${factionID}:${shipTypeID}`;
}

function buildFactionIDsByLiveryName() {
  const byName = new Map();
  for (const [factionID, materialName] of LIVERY_MATERIAL_NAME_BY_FACTION_ID) {
    byName.set(materialName, factionID);
  }
  return byName;
}

function buildLiveryMaterialSetIDs() {
  const factionIDsByLiveryName = buildFactionIDsByLiveryName();
  const liveryMaterialSetIDs = new Map();
  const catalog = shipCosmeticsState.readCatalog();
  const skins =
    catalog && catalog.skinsBySkinID && typeof catalog.skinsBySkinID === "object"
      ? catalog.skinsBySkinID
      : {};

  for (const skin of Object.values(skins)) {
    const material = skin && skin.material ? skin.material : null;
    const materialName = String(
      (material && material.displayName && material.displayName.en) || "",
    ).trim();
    const factionID = factionIDsByLiveryName.get(materialName) || 0;
    const materialSetID = toPositiveInt(material && material.materialSetID, 0);
    if (!factionID || !materialSetID) {
      continue;
    }
    for (const shipTypeID of Array.isArray(skin.shipTypeIDs) ? skin.shipTypeIDs : []) {
      const hullTypeID = toPositiveInt(shipTypeID, 0);
      if (hullTypeID) {
        liveryMaterialSetIDs.set(buildLiveryKey(factionID, hullTypeID), materialSetID);
      }
    }
  }

  return liveryMaterialSetIDs;
}

function getLiveryMaterialSetIDs() {
  if (!cachedLiveryMaterialSetIDs) {
    cachedLiveryMaterialSetIDs = buildLiveryMaterialSetIDs();
  }
  return cachedLiveryMaterialSetIDs;
}

// NPC employer corporations never change faction, and this is on the spawn path of every hull a
// mining fleet materializes, so the lookup is memoized rather than re-read per hull.
function resolveCorporationFactionID(corporationID) {
  const numericCorporationID = toPositiveInt(corporationID, 0);
  if (!numericCorporationID) {
    return 0;
  }
  if (cachedFactionIDsByCorporationID.has(numericCorporationID)) {
    return cachedFactionIDsByCorporationID.get(numericCorporationID);
  }

  let factionID = 0;
  for (const tablePath of [
    `/records/${numericCorporationID}/factionID`,
    `/${numericCorporationID}/factionID`,
  ]) {
    const result = database.read(CORPORATIONS_TABLE, tablePath);
    if (result && result.success) {
      factionID = toPositiveInt(result.data, 0);
      break;
    }
  }
  cachedFactionIDsByCorporationID.set(numericCorporationID, factionID);
  return factionID;
}

/**
 * The faction livery a hull should wear, or null when the pairing has no SKIN.
 *
 * `shipTypeIDs` takes the hull type and, where they differ, the presentation type the client
 * actually renders — the diamond NPC mining types share their hull's graphic, so either resolves
 * to the same paint.
 */
function resolveLiveryMaterialSetID(factionID, shipTypeIDs) {
  const numericFactionID = toPositiveInt(factionID, 0);
  if (!numericFactionID || !LIVERY_MATERIAL_NAME_BY_FACTION_ID.has(numericFactionID)) {
    return null;
  }

  const liveryMaterialSetIDs = getLiveryMaterialSetIDs();
  for (const shipTypeID of Array.isArray(shipTypeIDs) ? shipTypeIDs : [shipTypeIDs]) {
    const hullTypeID = toPositiveInt(shipTypeID, 0);
    if (!hullTypeID) {
      continue;
    }
    const materialSetID = liveryMaterialSetIDs.get(
      buildLiveryKey(numericFactionID, hullTypeID),
    );
    if (materialSetID) {
      return materialSetID;
    }
  }

  return null;
}

/**
 * The livery for a stored native NPC entity record, keyed on the corporation the hull actually
 * flies for after spawn-time identity overrides — an ORE mining profile crewed by Amarr Mining
 * Company wears Amarr paint.
 */
function resolveNativeNpcLiveryMaterialSetID(entityRecord) {
  if (!entityRecord) {
    return null;
  }

  const factionID = resolveCorporationFactionID(entityRecord.corporationID);
  if (!factionID) {
    return null;
  }

  return resolveLiveryMaterialSetID(factionID, [
    entityRecord.typeID,
    entityRecord.slimTypeID,
  ]);
}

// Issue 16: build the livery catalog now, at boot, instead of on the first hull
// spawn that asks for a material set (shipCosmeticsState.readCatalog measured
// 112 ms on its first call inside native.spec.livery). Returns the entry count.
function warmLiveryMaterialSetIDs() {
  return getLiveryMaterialSetIDs().size;
}

module.exports = {
  resolveLiveryMaterialSetID,
  resolveNativeNpcLiveryMaterialSetID,
  warmLiveryMaterialSetIDs,
  _testing: {
    LIVERY_MATERIAL_NAME_BY_FACTION_ID,
    resetCachesForTests: () => {
      cachedLiveryMaterialSetIDs = null;
      cachedFactionIDsByCorporationID.clear();
    },
  },
};
