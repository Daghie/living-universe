"use strict";

const assert = require("node:assert/strict");

function buildCapitalNpcAuthority(authority, generatedAt, policy = require("./setupInputs/overrides/capitalNpcs.json")) {
  const cache = new Map();
  const item = (typeID) => {
    if (cache.has(typeID)) return cache.get(typeID);
    const type = authority.typeByID.get(typeID);
    assert.ok(type, `Capital NPC policy references missing type ${typeID}`);
    const dogma = authority.dogmaByTypeID.get(String(typeID));
    const attributes = Object.fromEntries((dogma?.dogmaAttributes || []).map(({ attributeID, value }) => [attributeID, value]));
    const effects = (dogma?.dogmaEffects || []).map(({ effectID }) => effectID);
    const record = { typeID, name: type.name, groupID: type.groupID, categoryID: type.categoryID,
      groupName: type.groupName, raceID: type.raceID || 0, graphicID: type.graphicID || 0,
      radius: type.radius || 0, volume: type.volume || 0, capacity: type.capacity || 0, published: type.published === true,
      dogma: dogma ? { attributeCount: Object.keys(attributes).length, effectCount: effects.length, attributes, effects } : null };
    cache.set(typeID, record);
    return record;
  };
  const entries = [];
  const manifestsByProfileID = {};
  for (const selected of policy.profiles) {
    const { wreckTypeID, specialAbility: ability, ...definition } = selected;
    const hull = item(definition.shipTypeID);
    const bounty = hull.dogma?.attributes[481];
    assert.ok(Number.isFinite(bounty) && bounty >= 0, `Capital hull ${hull.typeID} lacks an NPC bounty`);
    const corporationID = definition.faction.corporationID;
    const corporation = authority.corporationsByID.get(corporationID);
    assert.ok(!corporationID || corporation, `Missing capital NPC corporation ${corporationID}`);
    const entry = { ...structuredClone(definition), bounty,
      faction: { ...definition.faction, factionID: corporation?.factionID || 0 } };
    assert.ok(!Object.hasOwn(manifestsByProfileID, entry.profileID), `Repeated capital profile ${entry.profileID}`);
    entries.push(entry);
    const modules = entry.loadout.modules.map((row) => ({ ...item(row.typeID), flagIDs: row.flagIDs,
      moduleRole: row.moduleRole || null, ignoreChargeValidation: row.ignoreChargeValidation === true }));
    const charges = entry.loadout.charges.map((row) => ({ ...item(row.typeID), quantityPerModule: row.quantityPerModule,
      singleton: row.singleton === true }));
    const cargo = (entry.loadout.cargo || []).map((row) => ({ ...item(row.typeID), quantity: row.quantity,
      singleton: row.singleton === true, flagID: row.flagID || 5 }));
    const lootEntry = (row) => ({ ...item(row.typeID), weight: row.weight ?? 1,
      minQuantity: row.minQuantity ?? row.quantity ?? 1, maxQuantity: row.maxQuantity ?? row.quantity ?? row.minQuantity ?? 1,
      singleton: row.singleton === true });
    const loot = { ...entry.lootTable,
      guaranteedEntries: (entry.lootTable.guaranteedEntries || []).map(lootEntry),
      entries: (entry.lootTable.entries || []).map(lootEntry) };
    let specialAbility;
    if (ability.kind === "standardWeapons") {
      specialAbility = { kind: ability.kind };
    } else if (ability.kind === "fighters") {
      specialAbility = { ...ability, wing: ability.wing.map(({ typeID, tubeFlagID }) => ({ ...item(typeID), tubeFlagID })) };
    } else {
      assert.equal(ability.kind, "superweapon", `Unknown capital ability ${ability.kind}`);
      const module = item(ability.moduleTypeID);
      const attributes = module.dogma?.attributes || {};
      const hullTypeID = entry.titanSuperweaponHullTypeID;
      assert.ok([1302, 1303, 1304, 1305].some((id) => attributes[id] === hullTypeID),
        `Capital superweapon ${module.typeID} cannot fit selected hull ${hullTypeID}`);
      assert.ok(attributes[713] > 0 && attributes[714] > 0, `Missing fuel attributes on capital superweapon ${module.typeID}`);
      specialAbility = { kind: ability.kind, hullTypeID, targetMode: ability.targetMode,
        fuelPerActivation: attributes[714], module, fuelType: item(attributes[713]) };
    }
    manifestsByProfileID[entry.profileID] = { profileID: entry.profileID, name: entry.name, shortName: entry.shortName,
      classID: entry.classID, rarity: entry.rarity, faction: entry.faction, bounty,
      spawnDistanceMeters: entry.spawnDistanceMeters, hull, behaviorProfile: entry.behaviorProfile,
      loadout: { modules, charges, cargo }, loot, wreck: item(wreckTypeID), specialAbility };
  }
  assert.ok(entries.length, "Empty capital NPC policy");
  const distinctTypes = (rows) => new Set(rows.map((row) => row.typeID)).size;
  const classBreakdown = {};
  for (const entry of entries) classBreakdown[entry.classID] = (classBreakdown[entry.classID] || 0) + 1;
  return { source: { provider: "Matching CCP SDE and authored capital encounter policy", generatedAt,
    buildNumber: authority.sdeMeta.buildNumber, authorityFile: "tools/DatabaseCreator/setupInputs/overrides/capitalNpcs.json",
    itemTypesFile: "types.jsonl", typeDogmaAuthorityFile: "typeDogma.jsonl",
    sourceTables: ["types.jsonl", "groups.jsonl", "categories.jsonl", "typeDogma.jsonl", "npcCorporations.jsonl"] },
  counts: { entryCount: entries.length, factionCount: new Set(entries.map((entry) => entry.faction.id)).size,
    uniqueModuleTypeCount: distinctTypes(entries.flatMap((entry) => entry.loadout.modules)),
    uniqueChargeTypeCount: distinctTypes(entries.flatMap((entry) => entry.loadout.charges)),
    uniqueLootTypeCount: distinctTypes(entries.flatMap((entry) => [
      ...(entry.lootTable.guaranteedEntries || []), ...(entry.lootTable.entries || [])])), classBreakdown },
  entries, manifestsByProfileID };
}

module.exports = { buildCapitalNpcAuthority };
