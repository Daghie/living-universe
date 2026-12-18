"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();

test("Wabertchaf Slasher fixture resolves the intended named complete doctrine", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const npcData = require("../src/space/npc/npcData");
  const profile = npcData.getNpcProfile("living_jita_regional_angels_piratescout_v1");
  assert.ok(profile, "the Slasher profile must exist in authoritative NPC data");
  const loadout = npcData.getNpcLoadout(profile.loadoutID);
  const actor = { actorID: "Wabertchaf-Slasher-example", corporationID: 1000138, homeStationID: 60013069,
    profileID: profile.profileID,
    shipTypeID: profile.shipTypeID, doctrineID: loadout.governance.doctrineID,
    role: loadout.governance.role, equipmentBand: loadout.governance.equipmentBand };
  const resolve = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(npcData);
  const fit = resolve(actor);
  assert.ok(fit, "the complete doctrine must pass real fit validation");
  assert.equal(resolve({ ...actor }), fit, "the real catalog answers a repeated fit from the memo");
  assert.equal(resolve.work.resolved, 1);
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const byName = Object.fromEntries(fit.items.map(item => [
    registry.resolveItemByTypeID(item.typeID)?.name, item.quantity,
  ]));
  assert.deepEqual(byName, {
    "150mm Light AutoCannon I": 2,
    "5MN Microwarpdrive I": 1,
    "Damage Control I": 1,
    "EMP S": 400,
    "Nanofiber Internal Structure I": 1,
    "Slasher": 1,
    "Small Shield Extender I": 1,
    "Stasis Webifier I": 1,
    "Warp Disruptor I": 1,
  });
  assert.equal(fit.items.reduce((sum, item) => sum + item.quantity, 0), 409);
  const rows = new Map();
  const factionID = 500011;
  const access = { authorize: (employer, stationID) => employer.factionID === factionID &&
    stationID === actor.homeStationID,
  stations: () => [], configure: () => {} };
  const resources = require("../src/space/npc/ambientTraffic/livingFactionResources")
    .createFactionResources({ read: key => rows.get(key) || null,
      write: (key, value) => (rows.set(key, structuredClone(value)), true),
      remove: key => rows.delete(key), flush: () => {}, authorize: access.authorize });
  const faction = require("../src/space/npc/ambientTraffic/livingFactionDeployment")
    .createFactionDeployment(resources, access);
  const stock = require("../src/space/npc/ambientTraffic/livingDeploymentStock")
    .createDeploymentStock({ read: (key, fallback) => rows.get(key) || fallback,
      write: (key, value) => { rows.set(key, structuredClone(value)); return true; },
      faction, now: () => 100 });
  const ledger = { deployments: stock, factionResources: resources, factionAccess: access,
    isGenesisComplete: () => false, markGenesisComplete: () => {} };
  const supply = require("../src/space/npc/ambientTraffic/livingDeploymentSupply")
    .createDeploymentSupply({ getLedger: () => ledger, npcData, getReserveDepth: () => 2,
      getSkillTier: () => "", markActorDirty: () => {} });
  supply.initialize({ actors: { [actor.actorID]: actor } }, 100);
  assert.equal(actor.stockDrawn, true);
  assert.equal(stock.getIssue(actor.corporationID, `pilot-genesis:${actor.actorID}`).actorID, actor.actorID);
  assert.equal(stock.getIssue(actor.corporationID, actor.stockReservationID).status, "issued");
  assert.equal(rows.has(`/deploymentsByCorporationID/${actor.corporationID}`), false,
    "Dominations must not receive a private stock row");
  for (const item of fit.items) {
    const name = registry.resolveItemByTypeID(item.typeID).name;
    // DECISIONS-queue-20261002.md, Faction starting stock (3 Oct 2026):
    // one million per used weapon ammo type, with spare-fit ammo inside it.
    const reserve = name === "EMP S" ? 1_000_000 : item.quantity * 2;
    assert.equal(resources.available(factionID, item.typeID, actor.homeStationID), reserve,
      `${name} must have its finite starting allowance`);
    assert.equal(resources.available(500010, item.typeID, actor.homeStationID), 0,
      "a foreign faction cannot see Angel reserve stock");
  }
  assert.equal(supply.draw({ ...actor, actorID: "foreign", corporationID: 1000127,
    stockReservationID: null, stockDrawn: false }, actor.shipTypeID, { nowMs: 200 }), "refused");
});
