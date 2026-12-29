"use strict";

// Living Universe's side of an NPC loot roll. The roll itself is stock's (space/npc/npcLoot.js);
// nativeNpcWreckService asks here once per wreck which options and table to hand to it.
//
// - Stock NPC, sandbox multiplier 1 (the default): stock's roll, untouched.
// - LU ship: its table is rolled as authored, with no NPC named. Stock adds loot by the NPC's hull,
//   name and role (mineral cargo, tags, officer modules, blueprint copies, normal loot instead of an
//   empty table); an LU ship already drops its own hold and fit, so those would be goods made of
//   nothing.
// - NPC of an LU mission (its table is lu_...): rolled as authored, so guaranteed drops stay
//   guaranteed. Stock's extras (tags, blueprint copies) come on top; a transport gets none, its
//   extras would be a mineral cargo. The same hull in a stock mission is a stock NPC (LU decision, 23 Dec).
// - Rats with the owner's sandbox multiplier other than 1: stock's roll on a scaled copy of the table.

const { resolveRatLootChanceMultiplier, scaleChance } = require("../../space/npc/ratLootChance");
const { isLuShip } = require("./luShip");

const LU_LOOT_TABLE_PREFIX = "lu_";

function rows(table, field) {
  return Array.isArray(table && table[field]) ? table[field] : [];
}

function isRuleTable(table) {
  return String(table.mode || "").trim().toLowerCase() === "rule" || Array.isArray(table.selectors);
}

// The table with its drop chance (1 - emptyChance) scaled. Below 1, a table that always drops
// becomes, on a failed roll, one that holds only its guaranteed and required drops.
function scaleTable(table, multiplier, random, getLootTable, seen = new Set()) {
  if (!table || typeof table !== "object") return table;
  const baseID = String(table.baseRuleID || table.baseLootTableID || "").trim();
  if (baseID) {
    const base = seen.has(baseID) ? null : getLootTable(baseID);
    if (!base) return table;
    seen.add(baseID);
    const scaled = scaleTable(base, multiplier, random, getLootTable, seen);
    return { ...scaled, lootTableID: table.lootTableID,
      requiredDrops: [...rows(scaled, "requiredDrops"), ...rows(table, "requiredDrops")] };
  }
  if (isRuleTable(table)) {
    const emptyChance = Math.max(0, Math.min(1, Number(table.emptyChance) || 0));
    return { ...table, emptyChance: 1 - scaleChance(1 - emptyChance, multiplier) };
  }
  if (multiplier < 1 && random() >= multiplier) {
    return { lootTableID: table.lootTableID, disableRandomLoot: true,
      guaranteedEntries: rows(table, "guaranteedEntries"), requiredDrops: rows(table, "requiredDrops") };
  }
  return table;
}

// Blueprint copies are the only extra source the sandbox setting scales (as in LU 1.0.2). Officer
// modules and tags are new in EveJS 261223.2 and keep stock's chances.
function scaleBlueprints(stockRoll, entries, identity, multiplier) {
  if (multiplier < 1) {
    return entries.filter((entry) => !entry.blueprintSourceID || identity.random() < multiplier);
  }
  const { getNpcBlueprintLootSources } = require("../../space/npc/npcBlueprintLootSources");
  const extra = [];
  for (const source of getNpcBlueprintLootSources(identity)) {
    const chance = Number(source.chance);
    if (!(chance < 1) || entries.some((entry) => entry.blueprintSourceID === source.sourceID)) continue;
    if (identity.random() >= (scaleChance(chance, multiplier) - chance) / (1 - chance)) continue;
    const rewards = source.rewards.filter((reward) => (
      !entries.some((entry) => Number(entry.typeID) === Number(reward.typeID))));
    if (rewards.length === 0) continue;
    const reward = rewards[Math.min(rewards.length - 1, Math.floor(identity.random() * rewards.length))];
    // No NPC in the options: stock builds this one entry as authored.
    extra.push(...stockRoll({ guaranteedEntries: [reward], disableRandomLoot: true }, { random: identity.random })
      .map((entry) => ({ ...entry, blueprintSourceID: source.sourceID })));
  }
  return [...entries, ...extra];
}

function rollScaled(stockRoll, lootTable, options, multiplier) {
  const { resolveNpcDropIdentity } = require("../../space/npc/npcDropIdentity");
  const { resolveLootTableForNpc } = require("../../space/npc/npcLootTableChoice");
  const { getNpcLootTable } = require("../../space/npc/npcData");
  const identity = resolveNpcDropIdentity(options);
  const table = resolveLootTableForNpc(lootTable, identity, getNpcLootTable);
  let scaled = scaleTable(table, multiplier, identity.random, getNpcLootTable);
  if (identity.transport && scaled !== table) {
    // Stock rebuilds a hauler's mineral table from any table it is given; a failed roll gives it
    // none, unless the table holds drops that must stay.
    const mustStay = rows(scaled, "guaranteedEntries").length + rows(scaled, "requiredDrops").length;
    scaled = mustStay > 0 ? table : null;
  }
  const entries = stockRoll(scaled, { ...options, random: identity.random });
  return scaleBlueprints(stockRoll, entries, identity, multiplier);
}

// No table of its own: stock adds only what comes on top of a table.
const EXTRAS_ONLY = Object.freeze({ lootTableID: "npc_extras_only", disableRandomLoot: true });

function rollLuTable(stockRoll, table, options, multiplier) {
  const { getNpcLootTable } = require("../../space/npc/npcData");
  const identity = require("../../space/npc/npcDropIdentity").resolveNpcDropIdentity(options);
  const { random } = identity;
  const scaled = multiplier === 1 ? table : scaleTable(table, multiplier, random, getNpcLootTable);
  const entries = stockRoll(scaled, { systemID: options.systemID, random });
  if (identity.transport) return entries;
  const extras = stockRoll(EXTRAS_ONLY, { ...options, random });
  return [...entries, ...(multiplier === 1 ? extras : scaleBlueprints(stockRoll, extras, identity, multiplier))];
}

const isLuTable = (table) => String(table && table.lootTableID || "").startsWith(LU_LOOT_TABLE_PREFIX);

// options are stock's: { npc, entity, systemID, random }.
function rollWreckLoot(stockRoll, lootTable, options) {
  const { npc, entity } = options;
  if (isLuShip(entity, npc)) {
    return stockRoll(lootTable, { systemID: options.systemID, random: options.random });
  }
  const multiplier = resolveRatLootChanceMultiplier(npc, entity);
  if (isLuTable(lootTable)) return rollLuTable(stockRoll, lootTable, options, multiplier);
  return multiplier === 1 ? stockRoll(lootTable, options) : rollScaled(stockRoll, lootTable, options, multiplier);
}

module.exports = { rollWreckLoot };
