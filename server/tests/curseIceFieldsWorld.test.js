"use strict";

// The ten Curse ice fields (owner, 8 Oct 2026: "Keep the 10 that are in Curse already").
// A fresh world has none materialized; waking each system through the same native
// port NPC ice discovery uses creates them without any player, as finite shared
// fields with saved rocks.
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? reference.requireTables([
  "dungeonAuthority", "dungeonClientContent",
]) || false : linked.reason;
const test = require("node:test"), assert = require("node:assert/strict");
const CURSE = 10000012;

test("all ten Curse ice fields come into being without a player, with finite whole-block quantities", { skip }, t => {
  const iceAuthority = require("../src/services/mining/iceSystemAuthority");
  const miningState = require("../src/services/mining/miningRuntimeState");
  const resourceSites = require("../src/services/mining/miningResourceSiteService");
  const dungeonUniverse = require("../src/services/dungeon/dungeonUniverseRuntime");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const rows = iceAuthority.listIceSystemAuthorityRows().filter(row => row.regionID === CURSE);
  assert.equal(rows.length, 9);
  assert.equal(rows.reduce((sum, row) => sum + row.slotCount, 0), 10);
  const now = Date.now();
  const fields = [];
  for (const row of rows) {
    assert.equal(resourceSites.listSeededDungeonMiningSiteDefinitions(row.solarSystemID).filter(f => f.family === "ice").length, 0,
      `${row.solarSystemName}: no field exists before a wake`);
    const woke = dungeonUniverse.ensureSystemUniversePersistentSites(row.solarSystemID, {
      nowMs: now, includeMining: true, includeBroad: false, reason: "curse-ice-fields-test",
    });
    assert.equal(woke.success, true, row.solarSystemName);
    const persisted = miningState.readPersistedSystemEntities(row.solarSystemID);
    const definitions = resourceSites.listSeededDungeonMiningSiteDefinitions(row.solarSystemID).filter(f => f.family === "ice");
    for (const definition of definitions) {
      const byType = new Map();
      let rocks = 0;
      for (const member of definition.members || []) {
        const saved = persisted[String(member.entityID)];
        if (!saved || Number(saved.siteInstanceID) !== Number(definition.instanceID)) continue;
        rocks += 1;
        const quantity = Math.max(0, Math.trunc(Number(saved.remainingQuantity) || 0));
        assert.ok(quantity > 0 && Number.isInteger(quantity));
        byType.set(Number(saved.yieldTypeID), (byType.get(Number(saved.yieldTypeID)) || 0) + quantity);
      }
      fields.push({ system: row.solarSystemName, systemID: row.solarSystemID, rocks, byType });
    }
  }
  assert.equal(fields.length, 10, "ten fields in nine systems");
  assert.equal(fields.filter(f => f.systemID === 30001015).length, 2, "V7D-JD holds two");
  for (const field of fields) {
    assert.ok(field.rocks > 0, field.system);
    const names = [...field.byType].map(([typeID, units]) => `${catalog.getGood(typeID)?.name || typeID} ${units}`);
    t.diagnostic(`${field.system} (${field.systemID}): ${field.rocks} rocks; ${names.join(", ")}`);
  }
  const total = fields.reduce((sum, f) => sum + [...f.byType.values()].reduce((a, b) => a + b, 0), 0);
  t.diagnostic(`total ${total} blocks over ${fields.length} fields`);
  assert.ok(total > 0);
});

test("a completely mined-out ice field renews six hours later, in Curse as everywhere", () => {
  const iceAuthority = require("../src/services/mining/iceSystemAuthority");
  assert.equal(iceAuthority.RESPAWN_DELAY_MINUTES, 360);
  for (const row of iceAuthority.listIceSystemAuthorityRows().filter(r => r.regionID === CURSE)) {
    assert.equal(iceAuthority.getRespawnDelayMsForSystem(row.solarSystemID), 6 * 60 * 60 * 1000, row.solarSystemName);
    assert.equal(row.respawnDelayMinutes, 360);
  }
});
