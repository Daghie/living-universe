"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData");
const skip = reference.requireTables(["itemTypes", "typeDogma", "industryBlueprints"]);

test("real SQLite preserves a committed ship exchange, once-only build rights and carried transfer across independent process restarts", { skip }, () => {
  const source = path.resolve(__dirname, "../src");
  function run(body) {
    const result = spawnSync(process.execPath, ["-e", `
      const assert = require("node:assert/strict"), path = require("node:path");
      const load = relative => require(path.join(${JSON.stringify(source)}, relative));
      const world = load("space/npc/ambientTraffic/livingUniverseState");
      const economy = load("space/npc/ambientTraffic/livingEconomyState");
      const employer = load("space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(row => row.factionID === 500001);
      const ledger = load("space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger({ authorizeFactionBase: () => true });
      ledger.factionAccess.active = () => true;
      const pool = ledger.factionResources;
      const policy = load("_secondary/manufacturerTransport/policy");
      const buildRights = load("space/npc/ambientTraffic/livingExoticMaterials").manufacturerBuildRights;
      const npc = load("space/npc/npcData"), loadout = load("space/npc/governance/actorLoadout");
      const profileID = id => load("space/npc/ambientTraffic/ambientTrafficNpcCatalog").getLivingProfileID(id);
      const doctrines = load("space/npc/governance/trafficDoctrineCatalog").getTrafficDoctrines();
      const fits = load("space/npc/ambientTraffic/livingDeploymentFits").createDeploymentFitResolver(npc);
      const supply = load("space/npc/ambientTraffic/livingDeploymentSupply").createDeploymentSupply({ getLedger: () => ledger, resolveFit: fits });
      let state, checkpoints = 0, reject = 0;
      const exchange = load("_secondary/manufacturerTransport/shipExchange").createShipExchange({ ledger: () => ledger,
        selected: policy.createManufacturerFitPolicy({ getDoctrine: id => doctrines.find(row => row.doctrineID === id), profileID,
          assignDoctrine: loadout.assignDoctrine }).selected,
        assign: (actor, id) => loadout.assignDoctrine(actor, doctrines.find(row => row.doctrineID === id), { profileID: profileID(id) }),
        resolveFit: fits, describeReturn: supply.describeReturn, berth: () => 100, mark() {},
        checkpoint() { if (++checkpoints === reject) return false;
          return world.writeState(state).success && world.flushDurably().success; } });
      ${body}
      process.exit(0);
    `], { env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.status, 0, [result.error, result.stdout, result.stderr].filter(Boolean).join("\n"));
  }
  run(`
    state = world.buildDefaultState(); state.createdAtMs = 1;
    const old = doctrines.find(row => row.doctrineID === "jita_manufacturer_standard_badger_v1");
    const actor = state.actors.m = { actorID: "m", role: "manufacturer", flightID: "f", skillTier: "competent",
      corporationID: employer.corporationID, factionID: employer.factionID, homeStationID: 100 };
    loadout.assignDoctrine(actor, old, { profileID: profileID(old.doctrineID) });
    const items = fits(actor).items;
    const details = { corporationID: employer.corporationID, stationID: 100, actorID: "m",
      shipTypeID: actor.shipTypeID, token: "old", items };
    assert.equal(ledger.deployments.credit({ ...details, token: "start" }).success, true);
    assert.equal(ledger.deployments.reserve(details).success, true);
    assert.equal(ledger.deployments.issue(details).success, true);
    actor.stockDrawn = true; actor.stockReservationID = "old";
    reject = 2; assert.equal(exchange.exchange(actor, 10).success, false);
    assert.equal(ledger.deployments.getIssue(employer.corporationID, "old").status, "returned");
    const e = economy.buildDefaultState(); assert.equal(buildRights.grant(e, 10), 9);
    assert.equal(economy.writeState(e).success, true); assert.equal(economy.flushDurably().success, true);
    assert.equal(pool.credit({ corporationID: employer.corporationID, stationID: 200, token: "source",
      items: [{ typeID: 20412, quantity: 7 }] }).success, true);
    assert.equal(pool.transfer({ corporationID: employer.corporationID, actorID: "m", shipTypeID: 605,
      stationID: 200, destinationStationID: 100, token: "cargo", items: [{ typeID: 20412, quantity: 5 }] }).success, true);
  `);
  run(`
    state = world.readState(); const actor = state.actors.m;
    assert.ok(actor.manufacturerExchangeIntent); assert.equal(actor.stockReservationID, "old");
    assert.equal(exchange.exchange(actor, 20).success, true);
    assert.equal(actor.doctrineID, "manufacturer_research_heron_v1");
    assert.equal(pool.available(employer.factionID, 648, 100), 1, "the actual old Badger returns once");
    const token = actor.stockReservationID; assert.equal(exchange.exchange(actor, 21).changed, false);
    assert.equal(actor.stockReservationID, token);
    const e = economy.readState(), before = JSON.stringify(e.manufacturerTransportBuildRights);
    assert.equal(buildRights.grant(e, 20), 0); assert.equal(JSON.stringify(e.manufacturerTransportBuildRights), before);
    assert.equal(pool.available(employer.factionID, 20412, 200), 2);
    assert.equal(pool.available(employer.factionID, 20412, 100), 0);
    assert.equal(pool.getOperation(employer.corporationID, "cargo").status, "in-transit");
    assert.equal(pool.settleTransfer({ corporationID: employer.corporationID, actorID: "m", token: "cargo", delivered: true }).success, true);
  `);
  run(`
    state = world.readState(); assert.equal(exchange.exchange(state.actors.m, 30).changed, false);
    assert.equal(pool.available(employer.factionID, 648, 100), 1);
    assert.equal(pool.available(employer.factionID, 20412, 200), 2); assert.equal(pool.available(employer.factionID, 20412, 100), 5);
    assert.equal(pool.settleTransfer({ corporationID: employer.corporationID, actorID: "m", token: "cargo", delivered: true }).replayed, true);
    assert.equal(pool.available(employer.factionID, 20412, 100), 5);
    assert.equal(buildRights.grant(economy.readState(), 30), 0);
  `);
});
