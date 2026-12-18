"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const tool = require("../../tools/build-lore-fleet-stock-targets");
const data = require("../src/_secondary/loreFleetStockTargets.json");

test("the wing stock data is reproducible from real genesis and reviewed empty cells", { skip }, () => {
  assert.deepEqual(tool.gamePlan(), data);
  assert.equal(data.pilots, 4714 + 32); // 4,031 + 683 wing logistics pilots + 32 placed pirate scouts (scout gap)
  assert.equal(data.spareFits, 2);
  assert.equal(data.ammoReloads, 2);
});

test("factory targets cover every matrix fit and tier-below hull without minting stock", { skip }, () => {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const profiles = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const loadout = require("../src/space/npc/governance/actorLoadout");
  const resolveFit = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const targets = new Map(data.items.map(row => [row.typeID, row]));
  let lowerHulls = 0, ammo = 0;
  for (const cell of lore.listCells()) {
    const doctrine = lore.getDoctrine(cell.doctrineID);
    const actor = { role: doctrine.role, skillTier: cell.tier, factionID: cell.factionID, loreFleetRevision: 1,
      loreFleetRole: cell.role, loreFleetSubprofile: cell.subprofile };
    loadout.assignDoctrine(actor, doctrine, { profileID: profiles.getLoreProfileID(doctrine.doctrineID) });
    const lower = lore.lowerDoctrineForActor(actor);
    if (lower) {
      assert.ok(targets.get(lower.shipTypeID)?.targetQuantity >= 2, cell.faction + " has a lower hull stock floor");
      lowerHulls++;
    }
    const fit = resolveFit(actor), types = new Set(fit.items.map(item => item.typeID));
    for (const item of fit.items) {
      const row = targets.get(item.typeID), good = catalog.getGood(item.typeID);
      assert.ok(row?.targetQuantity >= item.quantity * 2, cell.doctrineID + " reserves complete quantities of " + item.typeID);
      if (row.kind === "charge") { assert.ok(row.targetQuantity >= row.wingUnits * 2); ammo++; }
      const station = { factionID: cell.factionID, factionResourceAccess: true,
        demand: { [good.category]: 1 }, pilotProductionUsage: { state: "available", has: (_factionID, typeID) => types.has(typeID) } };
      assert.ok(catalog.getTargetQuantity(station, good) >= row.targetQuantity, good.name);
      assert.equal(catalog.getInitialQuantity({ ...station, seedBaseStock: true }, good), 0, "a target grants no finished goods");
    }
  }
  assert.ok(lowerHulls > 200, "tier-below hulls are covered without changing C's draw policy");
  assert.ok(ammo > 100, "ammunition is counted in loaded rounds per wing reload");
});
