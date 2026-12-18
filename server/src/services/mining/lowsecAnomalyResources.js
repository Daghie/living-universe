"use strict";
const path = require("path");
function list(systemID, typeID, options) {
  const sites = require(path.join(__dirname, "../dungeon/dungeonUniverseSiteService")).listLowsecMiningSites(systemID, options);
  const mining = require(path.join(__dirname, "miningRuntimeState"));
  const persisted = mining.readPersistedSystemEntities(systemID);
  return sites.filter(site => site.rocks.some(rock => {
    const previous = persisted[rock.itemID];
    const sameInstance = !previous?.siteInstanceID || Number(previous.siteInstanceID) === Number(site.instanceID);
    return (!typeID || Number(rock.miningYieldTypeID) === Number(typeID)) &&
      Number((sameInstance ? previous?.remainingQuantity : undefined) ?? rock.miningRemainingQuantity) > 0;
  }));
}
function seed(systemID, site) {
  const mining = require(path.join(__dirname, "miningRuntimeState"));
  const persisted = mining.readPersistedSystemEntities(systemID);
  for (const rock of site.rocks) {
    const previous = persisted[rock.itemID];
    const siteInstanceID = Number(rock.dungeonSiteInstanceID || site.instanceID);
    if (previous && (!previous.siteInstanceID || Number(previous.siteInstanceID) === siteInstanceID)) {
      if (!previous.siteInstanceID && siteInstanceID > 0 &&
          !mining.writePersistedSystemEntity(systemID, rock.itemID, mining.normalizeStateRecord({ ...previous, siteInstanceID }))) {
        throw new Error("LOWSEC_RESOURCE_SEED_FAILED");
      }
      continue;
    }
    // Hotfix 261205.3: the typed record (whole units). A client-exact ore anomaly authors fractional rock quantities
    // (e.g. 5593.99755859375); written raw they refused the system's whole save row ("Invalid mining_resources field").
    if (!mining.writePersistedSystemEntity(systemID, rock.itemID, mining.normalizeStateRecord({ entityID: rock.itemID,
      visualTypeID: rock.visualTypeID, fieldStyleID: "lowsec-anomaly", siteInstanceID,
      beltID: rock.beltID, yieldTypeID: rock.miningYieldTypeID,
      yieldKind: "ore", unitVolume: rock.miningUnitVolume,
      originalQuantity: rock.miningOriginalQuantity, remainingQuantity: rock.miningRemainingQuantity,
      originalRadius: rock.radius }))) throw new Error("LOWSEC_RESOURCE_SEED_FAILED");
  }
}
module.exports = { list, seed };
