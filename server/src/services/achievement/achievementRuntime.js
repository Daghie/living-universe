"use strict";

// Event-facing adapters for the achievement catalog. Game services call these
// with facts they have already verified; this module translates those facts
// into catalog contribution values without exposing a writable client API.
const path = require("path");

const worldData = require(path.join(__dirname, "../../space/worldData"));
const {
  resolveItemByTypeID,
} = require(path.join(__dirname, "../inventory/itemTypeRegistry"));
const achievementState = require("./achievementState");
const { getShipTreeGroupID } = require("./shipTreeGroups");

const BASE_METHOD_IDS = {
  VISIT_SOLAR_SYSTEM: "0fd986fb-c415-563a-9f07-3cd5984fb49e",
  VISIT_STARGATE: "6c192d1e-cb2c-5a06-a664-80e8e15aa90b",
  // 24.02 added variants of the two travel methods that take only a location (the Career Program's
  // exploration goals); a jump reports to both.
  VISIT_SOLAR_SYSTEM_BY_LOCATION: "7166fc7e-b0c3-5667-880c-db6f8e615424",
  JUMP_STARGATE_BY_LOCATION: "7be7520a-fdd1-51e0-b68a-778bd8f81451",
  DUNGEON_ENTRY: "36bf2e3e-c5b3-5021-8245-fd9b5a54f449",
  UNIQUE_DUNGEON_ENTRY: "3dee9808-0242-5d3f-8c1b-a6f8b6143cb4",
  SIGNATURE_RESOLVED: "edefd4c8-b655-5da4-a74b-22283f66d88b",
  NPC_COMBAT_KILL: "bc91bad3-4a8b-5296-a5d3-087a89f5ef9d",
  PLAYER_SHIP_KILL: "c5cf8c21-4e10-5aaa-829f-1b9420ae93e1",
  // 24.02 replaced the 24.01 method 9f139ef3-d073-5c8d-9395-4fa9f207692d with this one, which adds the
  // parameters location and lost_ship.
  SHIP_LOSS: "1cf069ab-bb02-5cc8-9421-a26b24edbdd5",
  // 24.02 also has "Lose Ships" (any loss, by NPC or capsuleer) and "Deliver the Final Blow to
  // Capsuleers", which counts capsules as well as ships.
  SHIP_LOSS_ANY: "f89bd3ef-2795-52c4-860e-4ce7bbee5373",
  FINAL_BLOW_ON_CAPSULEER: "345879dd-d63c-5311-a6e9-5b0ebdf24f60",
  // Hack into a Container (new in 24.02): parameters solar_system_tag, location and container (an item type).
  HACK_CONTAINER: "1f97005a-b3b2-5f9e-beae-73aac6102474",
  MINING: "b84f272c-e789-5355-8da8-e6586cf04fd5",
  SALVAGING: "c133a532-97d5-55bf-9ba6-0f853e614c8a",
  MARKET_PURCHASE: "0e210216-e983-582d-abb5-d3fd2fe11876",
  MARKET_SALE: "c70994ff-ed5a-5a0e-9b4b-96150bdd1edc",
  MANUFACTURING: "f280d00d-5c68-54ed-a1d0-e7b532f4e235",
  REPROCESSING: "9f622ab2-6fd6-55cf-946c-13fde15f638f",
  EPIC_ARC_COMPLETION: "b1d1f64b-15f0-55c6-825e-785f249f7d8f",
  DATA_RELIC_SITE_COMPLETION: "e3802899-6a71-5ecd-97c4-e891af63281f",
  COMBAT_SITE_COMPLETION: "f07b3d8b-2299-5eef-abab-683ab8869fb2",
  ABYSSAL_COMPLETION: "2c695d07-b170-5b1a-a27b-b49c11e75fdd",
  FW_COMPLEX_COMPLETION: "4365644b-ae5b-54d0-9b2c-8418f23ced25",
  DUEL_PARTICIPATION: "756e3c48-59ff-5e27-b975-ad332d6c6277",
  FW_MOST_DAMAGE_KILL: "5691bcdd-b9fb-5e41-8719-294abb3ffe38",
};
// "Complete Achievements" is fed by achievementState when an achievement completes.
BASE_METHOD_IDS.COMPLETE_ACHIEVEMENTS = "5f290484-2864-5562-ab89-3e4f89e81464";
const sources = require("./sources");
const METHOD_IDS = Object.freeze({ ...BASE_METHOD_IDS, ...sources.METHOD_IDS });
const EXCLUDED_COMBAT_SHIP_GROUP_IDS = new Set([29, 31, 237]);
// Solar systems from 31000000 up are wormhole space (J-space).
const WORMHOLE_SPACE_FIRST_SYSTEM_ID = 31000000;

function positiveInteger(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function nonNegativeInteger(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : fallback;
}

function addValue(valuesByType, valueType, value) {
  const type = String(valueType || "").trim();
  const normalizedValue = String(value === undefined || value === null ? "" : value).trim();
  if (!type || !normalizedValue) {
    return;
  }
  if (!valuesByType[type]) {
    valuesByType[type] = [];
  }
  if (!valuesByType[type].includes(normalizedValue)) {
    valuesByType[type].push(normalizedValue);
  }
}

function mergeValueMaps(...maps) {
  const merged = {};
  for (const map of maps) {
    for (const [type, values] of Object.entries(map || {})) {
      for (const value of Array.isArray(values) ? values : []) {
        addValue(merged, type, value);
      }
    }
  }
  return merged;
}

// The client classes a system by its security without rounding it to one decimal first
// (eveuniverse/security.py SecurityClassFromLevel: 0 or less is null security, below 0.45 low security, below
// 0.95 high security, above that safe security, which the achievement tags still call high security) and reads
// the security through eveCfg.SolarSystem.pseudoSecurity, which lifts a true security above 0 and below 0.05
// to 0.05. So a system at 0.03 is low security (the client prints it as 0.1), not null security.
const HIGH_SEC_MINIMUM_SECURITY = 0.45;
function clientPseudoSecurity(security) {
  return security > 0 && security < 0.05 ? 0.05 : security;
}

function buildLocationValues(solarSystemID) {
  const valuesByType = {};
  const normalizedSolarSystemID = positiveInteger(solarSystemID);
  if (!normalizedSolarSystemID) {
    return valuesByType;
  }
  const system = worldData.getSolarSystemByID(normalizedSolarSystemID);
  if (!system) {
    return valuesByType;
  }
  addValue(valuesByType, "solarsystem", system.solarSystemID);
  addValue(valuesByType, "constellation", system.constellationID);
  addValue(valuesByType, "region", system.regionID);
  const security = clientPseudoSecurity(Number(system.security || 0));
  const wormholeSpace = positiveInteger(system.solarSystemID) >= WORMHOLE_SPACE_FIRST_SYSTEM_ID;
  // Client 24.02 names the space class with the value type solar_system_tag
  // (parameter_types/controllers/matchertypes/parameter_security_class.py); the
  // 24.01 catalogue used security_class.
  if (wormholeSpace) {
    addValue(valuesByType, "solar_system_tag", "wh-space.system");
  } else if (security >= HIGH_SEC_MINIMUM_SECURITY) {
    addValue(valuesByType, "security_class", "high_sec");
    addValue(valuesByType, "solar_system_tag", "k-space.high_security");
  } else if (security > 0) {
    addValue(valuesByType, "security_class", "low_sec");
    addValue(valuesByType, "solar_system_tag", "k-space.low_security");
  } else {
    addValue(valuesByType, "security_class", "null_sec");
    addValue(valuesByType, "solar_system_tag", "k-space.null_security");
  }
  return valuesByType;
}

function changed(result) {
  return Boolean(result && result.success && result.data && result.data.changed);
}

function buildShipValues(entity = null, fallbackTypeID = 0) {
  const typeID = positiveInteger(entity && entity.typeID, positiveInteger(fallbackTypeID));
  const itemType = resolveItemByTypeID(typeID);
  // "ship_class" is the client's ship tree group (shipgroup.get_ship_class_id), not the inventory group.
  return {
    ship_type: [typeID],
    ship_class: [getShipTreeGroupID(typeID, positiveInteger(
      entity && (entity.groupID || entity.slimGroupID),
      positiveInteger(itemType && itemType.groupID),
    ))],
  };
}

function isCapsuleerShipVictim(entity = null, victimCharacterID = 0) {
  return String(entity && entity.kind || "").toLowerCase() === "ship" && !isNpcVictim(entity) &&
    positiveInteger(victimCharacterID) > 0;
}

// The militia a pilot is enlisted in: what the client's "faction" identity means on a killmail.
function resolveMilitiaFactionID(characterID, fallback = 0) {
  try {
    const { getCharacterRecord } = require("../character/characterState");
    const record = getCharacterRecord(characterID);
    return positiveInteger(record && (record.warFactionID ?? record.warfactionid), positiveInteger(fallback));
  } catch (error) {
    return positiveInteger(fallback);
  }
}

function buildIdentityValues(characterID, corporationID, allianceID, factionID) {
  return {
    character: [positiveInteger(characterID)],
    corporation: [positiveInteger(corporationID)],
    alliance: [positiveInteger(allianceID)],
    faction: [positiveInteger(factionID)],
  };
}

function isEligibleCombatVictim(entity = null, fallbackTypeID = 0) {
  if (String(entity && entity.kind || "").toLowerCase() !== "ship") {
    return false;
  }
  const typeID = positiveInteger(entity && entity.typeID, positiveInteger(fallbackTypeID));
  const itemType = resolveItemByTypeID(typeID);
  const categoryID = positiveInteger(
    entity && (entity.categoryID || entity.slimCategoryID),
    positiveInteger(itemType && itemType.categoryID),
  );
  const groupID = positiveInteger(
    entity && (entity.groupID || entity.slimGroupID),
    positiveInteger(itemType && itemType.groupID),
  );
  if (isNpcVictim(entity)) {
    // Native combat rats are scene ships, but their SDE types are in the
    // Entity category rather than the capsuleer Ship category. Their native
    // NPC identity keeps ordinary entities out of this progression path.
    return categoryID === 11;
  }
  return categoryID === 6 && !EXCLUDED_COMBAT_SHIP_GROUP_IDS.has(groupID);
}

function isNpcVictim(entity = null) {
  const entityType = String(entity && entity.npcEntityType || "").trim().toLowerCase();
  return Boolean(entity && (entity.nativeNpc === true || entity.nativeNpcOccupied === true)) ||
    entityType === "npc" || entityType === "concord";
}

function recordCombatKillmailOutcome({
  killID,
  solarSystemID,
  victimEntity = null,
  victimIdentity = {},
  finalAttacker = {},
} = {}) {
  const eventKey = `killmail:${positiveInteger(killID)}`;
  const victimShipTypeID = positiveInteger(
    victimIdentity && victimIdentity.victimShipTypeID,
    positiveInteger(victimEntity && victimEntity.typeID),
  );
  const victimCharacterID = positiveInteger(victimIdentity && victimIdentity.victimCharacterID);
  const eligibleVictim = isEligibleCombatVictim(victimEntity, victimShipTypeID);
  // Capsules count for the final blow on a capsuleer (Poppin' Pods needs a capsule) although they do
  // not count as combat victims for the other methods.
  const capsuleerVictim = isCapsuleerShipVictim(victimEntity, victimCharacterID);
  if (!positiveInteger(killID) || !positiveInteger(solarSystemID) || (!eligibleVictim && !capsuleerVictim)) {
    return { success: true, data: { changed: false } };
  }

  const locationValues = buildLocationValues(solarSystemID);
  const finalCharacterID = positiveInteger(finalAttacker && finalAttacker.characterID);
  const victimShip = buildShipValues(victimEntity, victimShipTypeID);
  const valuesByType = mergeValueMaps(locationValues, victimShip, {
    character: [victimCharacterID],
    corporation: [positiveInteger(victimIdentity && victimIdentity.victimCorporationID)],
    alliance: [positiveInteger(victimIdentity && victimIdentity.victimAllianceID)],
    faction: [positiveInteger(victimIdentity && victimIdentity.victimFactionID)],
    combat_killmail: [eventKey],
  });
  // Both ends of a kill report an identity under their own parameter key (destroyed_identity and
  // killer_identity or final_blow_dealer_identity), so the two cannot share one value list. A faction
  // identity is the pilot's militia (the faction of a killmail party).
  const destroyedIdentity = buildIdentityValues(
    victimCharacterID,
    victimIdentity && victimIdentity.victimCorporationID,
    victimIdentity && victimIdentity.victimAllianceID,
    resolveMilitiaFactionID(victimCharacterID, victimEntity && victimEntity.warFactionID),
  );
  const killerIdentity = buildIdentityValues(
    finalCharacterID,
    finalAttacker && finalAttacker.corporationID,
    finalAttacker && finalAttacker.allianceID,
    resolveMilitiaFactionID(finalCharacterID),
  );
  const results = [];
  if (eligibleVictim && isNpcVictim(victimEntity) && finalCharacterID > 0) {
    // Destroy Non-Capsuleers (24.02): "npc_type" is the destroyed NPC's ship type and
    // "ship_type_piloted" the killer's own ship, by type or by ship tree class.
    const killerShipTypeID = positiveInteger(finalAttacker && finalAttacker.shipTypeID);
    const killerShipType = resolveItemByTypeID(killerShipTypeID);
    results.push(achievementState.recordContribution(finalCharacterID, METHOD_IDS.NPC_COMBAT_KILL, {
      delta: 1,
      uniqueValueType: "combat_killmail",
      valuesByType: mergeValueMaps(locationValues, {
        combat_killmail: [eventKey],
      }),
      valuesByKey: {
        npc_type: { ship_type: [victimShipTypeID] },
        ship_type_piloted: {
          ship_type: [killerShipTypeID],
          ship_class: [getShipTreeGroupID(killerShipTypeID, positiveInteger(killerShipType && killerShipType.groupID))],
        },
      },
    }));
  }
  const capsuleerKill = finalCharacterID > 0 && finalCharacterID !== victimCharacterID;
  if (eligibleVictim && !isNpcVictim(victimEntity) && capsuleerKill) {
    results.push(achievementState.recordContribution(finalCharacterID, METHOD_IDS.PLAYER_SHIP_KILL, {
      delta: 1,
      uniqueValueType: "combat_killmail",
      valuesByType,
      valuesByKey: {
        destroyed_ship: victimShip,
        destroyed_identity: destroyedIdentity,
        killer_identity: killerIdentity,
      },
    }));
  }
  if (capsuleerVictim && capsuleerKill) {
    results.push(achievementState.recordContribution(finalCharacterID, METHOD_IDS.FINAL_BLOW_ON_CAPSULEER, {
      delta: 1,
      uniqueValueType: "combat_killmail",
      valuesByType,
      valuesByKey: {
        destroyed_ship: victimShip,
        destroyed_identity: destroyedIdentity,
        final_blow_dealer_identity: killerIdentity,
      },
    }));
  }
  if (eligibleVictim && !isNpcVictim(victimEntity) && victimCharacterID > 0) {
    const lossValues = mergeValueMaps(locationValues, victimShip, { combat_killmail: [eventKey] });
    // "Lose Ships" counts every loss; "Lose Ships (PVP)" only those to a capsuleer.
    results.push(achievementState.recordContribution(victimCharacterID, METHOD_IDS.SHIP_LOSS_ANY, {
      delta: 1,
      uniqueValueType: "combat_killmail",
      valuesByType: lossValues,
      valuesByKey: { lost_ship: victimShip },
    }));
    if (capsuleerKill) {
      results.push(achievementState.recordContribution(victimCharacterID, METHOD_IDS.SHIP_LOSS, {
        delta: 1,
        uniqueValueType: "combat_killmail",
          valuesByType: lossValues,
        valuesByKey: { lost_ship: victimShip },
      }));
    }
  }
  return { success: true, data: { changed: results.some(changed) } };
}

function recordStargateJump(characterID, sourceGate = null, destinationGate = null) {
  const destinationSystemID = positiveInteger(destinationGate && destinationGate.solarSystemID);
  const valuesByType = mergeValueMaps(buildLocationValues(destinationSystemID), {
    stargate: [positiveInteger(destinationGate && destinationGate.itemID)],
    source_stargate: [positiveInteger(sourceGate && sourceGate.itemID)],
  });
  const solarSystem = achievementState.recordContribution(characterID, METHOD_IDS.VISIT_SOLAR_SYSTEM, {
    delta: 1,
    valuesByType,
  });
  const stargate = achievementState.recordContribution(characterID, METHOD_IDS.VISIT_STARGATE, {
    delta: 1,
    valuesByType,
  });
  const byLocation = [METHOD_IDS.VISIT_SOLAR_SYSTEM_BY_LOCATION, METHOD_IDS.JUMP_STARGATE_BY_LOCATION]
    .map((methodID) => achievementState.recordContribution(characterID, methodID, { delta: 1, valuesByType }));
  return {
    success: Boolean(solarSystem && solarSystem.success && stargate && stargate.success && byLocation.every((result) => result && result.success)),
    data: { changed: changed(solarSystem) || changed(stargate) || byLocation.some(changed) },
  };
}

function recordMining(characterID, solarSystemID, yieldTypeID, quantity) {
  const typeID = positiveInteger(yieldTypeID);
  const itemType = resolveItemByTypeID(typeID);
  return achievementState.recordContribution(characterID, METHOD_IDS.MINING, {
    delta: nonNegativeInteger(quantity),
    valuesByType: mergeValueMaps(buildLocationValues(solarSystemID), {
      ore_type: [typeID],
      ore_group: [positiveInteger(itemType && itemType.groupID)],
    }),
  });
}

// A successful salvage consumes the wreck even when its loot roll is empty, so
// the destroyed wreck—not the materials granted—is the authoritative unit of
// progress.  The durable wreck ID also makes a retried completion notification
// harmless.
function recordSalvage(characterID, wreckID, solarSystemID = 0) {
  const eventKey = String(wreckID === undefined || wreckID === null ? "" : wreckID).trim();
  if (!positiveInteger(characterID) || !eventKey) {
    return { success: true, data: { changed: false } };
  }
  return achievementState.recordContribution(characterID, METHOD_IDS.SALVAGING, {
    delta: 1,
    uniqueValueType: "salvage_wreck",
    valuesByType: mergeValueMaps(buildLocationValues(solarSystemID), {
      salvage_wreck: [`wreck:${eventKey}`],
    }),
  });
}

function recordMarketContribution(characterID, methodID, amount, eventKey, eventType) {
  const normalizedEventKey = String(
    eventKey === undefined || eventKey === null ? "" : eventKey,
  ).trim();
  const normalizedAmount = nonNegativeInteger(amount);
  if (!positiveInteger(characterID) || !normalizedEventKey || normalizedAmount <= 0) {
    return { success: true, data: { changed: false } };
  }
  return achievementState.recordContribution(characterID, methodID, {
    delta: normalizedAmount,
    uniqueValueType: "market_fill",
    valuesByType: {
      market_fill: [`${eventType}:${normalizedEventKey}`],
    },
  });
}

// "Big Spender" measures the price paid for completed market purchases;
// broker fees, taxes, refunds, and unfilled escrow are deliberately excluded.
function recordMarketPurchase(characterID, amount, eventKey) {
  return recordMarketContribution(
    characterID,
    METHOD_IDS.MARKET_PURCHASE,
    amount,
    eventKey,
    "purchase",
  );
}

// "Market Tycoon" measures gross proceeds from a completed market sale.  The
// corresponding transaction tax is a separate wallet event, not sale value.
function recordMarketSale(characterID, amount, eventKey) {
  return recordMarketContribution(
    characterID,
    METHOD_IDS.MARKET_SALE,
    amount,
    eventKey,
    "sale",
  );
}

function recordManufacturing(characterID, outputs = [], solarSystemID = 0, options = {}) {
  let anyChanged = false;
  const quantitiesByTypeID = new Map();
  for (const output of Array.isArray(outputs) ? outputs : []) {
    const typeID = positiveInteger(output && output.typeID);
    const quantity = nonNegativeInteger(output && output.quantity);
    if (!typeID || !quantity) {
      continue;
    }
    quantitiesByTypeID.set(typeID, (quantitiesByTypeID.get(typeID) || 0) + quantity);
  }
  for (const [typeID, quantity] of quantitiesByTypeID.entries()) {
    const itemType = resolveItemByTypeID(typeID);
    const result = achievementState.recordContribution(characterID, METHOD_IDS.MANUFACTURING, {
      delta: quantity,
      uniqueValueType: options.eventKey ? "manufacturing_event" : "",
      valuesByType: mergeValueMaps(buildLocationValues(solarSystemID), {
        output_item_type: [typeID],
        item_type: [typeID],
        item_group: [positiveInteger(itemType && itemType.groupID)],
        item_category: [positiveInteger(itemType && itemType.categoryID)],
        manufacturing_event: options.eventKey ? [`${options.eventKey}:${typeID}`] : [],
      }),
    });
    anyChanged = anyChanged || changed(result);
  }
  return { success: true, data: { changed: anyChanged } };
}

function recordReprocessing(characterID, solarSystemID, inputTypeID, quantity, options = {}) {
  return achievementState.recordContribution(characterID, METHOD_IDS.REPROCESSING, {
    delta: nonNegativeInteger(quantity),
    uniqueValueType: options.eventKey ? "reprocessing_event" : "",
    valuesByType: mergeValueMaps(buildLocationValues(solarSystemID), {
      input_item_type: [positiveInteger(inputTypeID)],
      reprocessing_event: options.eventKey ? [String(options.eventKey)] : [],
    }),
    // Reprocess Ores (24.02): the parameter "reprocessed_ore_type" takes the ore's group or type.
    valuesByKey: {
      reprocessed_ore_type: {
        ore_type: [positiveInteger(inputTypeID)],
        ore_group: [positiveInteger(resolveItemByTypeID(positiveInteger(inputTypeID))?.groupID)],
      },
    },
  });
}

function recordEpicArcCompletion(characterID, epicArcID) {
  const value = positiveInteger(epicArcID);
  if (!value) {
    return { success: true, data: { changed: false } };
  }
  return achievementState.recordContribution(characterID, METHOD_IDS.EPIC_ARC_COMPLETION, {
    delta: 1,
    uniqueValueType: "epic_arc",
    valuesByType: { epic_arc: [value] },
  });
}

// options.scene lets the scan's own scene supply the signature's site; its scan strength attribute is the
// signature_type (sources/social.js).
function recordSignatureResolution(characterID, signatureID, solarSystemID = 0, options = {}) {
  const value = String(signatureID || "").trim();
  if (!value) {
    return { success: true, data: { changed: false } };
  }
  return achievementState.recordContribution(characterID, METHOD_IDS.SIGNATURE_RESOLVED, {
    delta: 1,
    uniqueValueType: "signature",
    valuesByType: mergeValueMaps(buildLocationValues(solarSystemID), {
      signature: [value],
    }, sources.adapters.buildSignatureTypeValues(solarSystemID, value, options || {})),
  });
}

function recordDungeonEntry(characterID, site = {}, options = {}) {
  const dungeonID = positiveInteger(site.dungeonID || site.sourceDungeonID);
  const templateID = String(site.templateID || "").trim();
  const dungeonValue = dungeonID ? String(dungeonID) : templateID;
  if (!dungeonValue) {
    return { success: true, data: { changed: false } };
  }
  const valuesByType = mergeValueMaps(
    buildLocationValues(site.solarSystemID || site.systemID),
    {
      dungeon: [dungeonValue],
      archetype: [positiveInteger(site.archetypeID)],
      faction: [positiveInteger(site.factionID)],
      dungeon_entry: options.eventKey ? [String(options.eventKey)] : [],
    },
  );
  const cumulative = achievementState.recordContribution(characterID, METHOD_IDS.DUNGEON_ENTRY, {
    delta: 1,
    uniqueValueType: options.eventKey ? "dungeon_entry" : "",
    valuesByType,
  });
  const unique = achievementState.recordContribution(characterID, METHOD_IDS.UNIQUE_DUNGEON_ENTRY, {
    delta: 1,
    valuesByType,
  });
  return {
    success: Boolean(cumulative && cumulative.success && unique && unique.success),
    data: { changed: changed(cumulative) || changed(unique) },
  };
}

// These adapters accept only completed outcomes from their domain owners. The
// receipt is independent of sessions, so replay after a restart cannot count a
// site, capture or accepted duel twice.
function recordCompletedOutcome(characterID, methodID, eventKey, valuesByType = {}, valuesByKey = null) {
  const key = String(eventKey || "").trim();
  if (!positiveInteger(characterID) || !key) {
    return { success: false, errorMsg: "ACHIEVEMENT_OUTCOME_RECEIPT_REQUIRED" };
  }
  return achievementState.recordContribution(characterID, methodID, {
    delta: 1,
    uniqueValueType: "completed_outcome",
    valuesByType: mergeValueMaps(valuesByType, { completed_outcome: [key] }),
    ...(valuesByKey ? { valuesByKey } : {}),
  });
}

// A won hack of one container. The receipt is the hack's own outcome id, so a retried delivery after a
// restart cannot count it twice.
function recordContainerHack(characterID, container = {}, solarSystemID = 0, options = {}) {
  const typeID = positiveInteger(container && container.typeID);
  return recordCompletedOutcome(characterID, METHOD_IDS.HACK_CONTAINER, options.eventKey,
    buildLocationValues(solarSystemID), { container: { item_type: [typeID] } });
}

function recordDataRelicSiteCompletion(characterID, site = {}, options = {}) {
  return recordCompletedOutcome(characterID, METHOD_IDS.DATA_RELIC_SITE_COMPLETION,
    options.eventKey, buildLocationValues(site.solarSystemID || site.systemID));
}

function recordCombatSiteCompletion(characterID, site = {}, options = {}) {
  return recordCompletedOutcome(characterID, METHOD_IDS.COMBAT_SITE_COMPLETION,
    options.eventKey, buildLocationValues(site.solarSystemID || site.systemID));
}

// abyssal_level (the run's tier, 0 to 6) and ship_type (the pilot's hull) come from the run's own state
// (sources/social.js).
function recordAbyssalCompletion(characterID, pocketState = {}, options = {}) {
  return recordCompletedOutcome(characterID, METHOD_IDS.ABYSSAL_COMPLETION, options.eventKey,
    sources.adapters.buildAbyssalRunValues(characterID, pocketState));
}

function recordFwComplexCompletion(characterID, outcome = {}) {
  return recordCompletedOutcome(characterID, METHOD_IDS.FW_COMPLEX_COMPLETION,
    outcome.receiptID, mergeValueMaps(buildLocationValues(outcome.solarSystemID), {
      archetype: [positiveInteger(outcome.complexArchetypeID)],
    }));
}

function recordDuelParticipation(characterID, duelReceiptID) {
  return recordCompletedOutcome(characterID, METHOD_IDS.DUEL_PARTICIPATION, duelReceiptID);
}

// facwarCommon's occupation and insurgency enemies. Racial ancestry and NPC
// corporation allegiance are not militia membership.
const FW_ENEMY_PAIRS = [[500003, 500002], [500001, 500004],
  [500011, 500003], [500011, 500002], [500010, 500001], [500010, 500004]];
function areFactionWarfareEnemies(first, second) {
  return FW_ENEMY_PAIRS.some(([a, b]) => Number(first) === a && Number(second) === b ||
    Number(first) === b && Number(second) === a);
}
function snapshotFactionWarfareWinner(record = {}) {
  if (!positiveInteger(record.victimCharacterID) ||
      !isEligibleCombatVictim({ kind: "ship", typeID: record.victimShipTypeID })) return null;
  const totals = new Map();
  for (const attacker of [...(record.attackers || []), {
    characterID: record.finalCharacterID, damageDone: record.finalDamageDone,
  }]) {
    const id = positiveInteger(attacker.characterID), damage = Number(attacker.damageDone);
    if (id && Number.isFinite(damage) && damage > 0) totals.set(id, (totals.get(id) || 0) + damage);
  }
  const winner = [...totals].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  if (!winner || winner[0] === Number(record.victimCharacterID)) return null;
  const { getCharacterRecord } = require("../character/characterState");
  const victim = getCharacterRecord(record.victimCharacterID), attacker = getCharacterRecord(winner[0]);
  const first = positiveInteger(victim?.warFactionID ?? victim?.warfactionid);
  const second = positiveInteger(attacker?.warFactionID ?? attacker?.warfactionid);
  return areFactionWarfareEnemies(first, second) ? winner[0] : null;
}

function recordCommittedFactionWarfareKill(record = {}) {
  const id = positiveInteger(record.achievementFwWinnerCharacterID);
  if (!id || !positiveInteger(record.killID)) return { success: true, data: { changed: false } };
  return recordCompletedOutcome(id, METHOD_IDS.FW_MOST_DAMAGE_KILL, `killmail:${record.killID}`);
}

function reconcileFactionWarfareKills() {
  require("../killmail/killmailState").forEachKillmailRecordDescending((record) => {
    const result = recordCommittedFactionWarfareKill(record);
    if (!result?.success) throw new Error(result?.errorMsg || "FW_ACHIEVEMENT_RECOVERY_FAILED");
  });
}

module.exports = {
  ...sources.adapters,
  METHOD_IDS,
  // What the modules in ./sources build on.
  _helpers: {
    positiveInteger, nonNegativeInteger, addValue, mergeValueMaps, buildLocationValues, buildShipValues,
    buildIdentityValues, resolveMilitiaFactionID, recordCompletedOutcome, getShipTreeGroupID, changed,
  },
  buildLocationValues,
  recordCombatKillmailOutcome,
  recordDungeonEntry,
  recordEpicArcCompletion,
  recordManufacturing,
  recordMarketPurchase,
  recordMarketSale,
  recordMining,
  recordReprocessing,
  recordSalvage,
  recordSignatureResolution,
  recordStargateJump,
  recordContainerHack,
  recordDataRelicSiteCompletion,
  recordCombatSiteCompletion,
  recordAbyssalCompletion,
  recordFwComplexCompletion,
  recordDuelParticipation,
  snapshotFactionWarfareWinner,
  areFactionWarfareEnemies,
  recordCommittedFactionWarfareKill,
  reconcileFactionWarfareKills,
};
