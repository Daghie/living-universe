"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { buildPolicy, FACTIONS } = require("../src/_secondary/mineralReservePolicy");
const { MINERALS } = require("../src/_secondary/mineralReserveConfig");
const { planMining } = require("../src/_secondary/mineralReserveMining");
const resourcePolicy = require("../src/services/mining/lowsecResourcePolicy");

// Owner decision C (24 Oct 2026): ore a wing brings home beyond its order sits in the home station and
// covers the faction's shortage first, so no new order is raised for ore that is already there.
function fixture() {
  const stations = FACTIONS.map((factionID, i) => ({ factionID, corporationID: 1000 + i, stationID: 6000 + i,
    systemID: 3000 + i, name: "Base " + i, factionResourceAccess: true }));
  const actors = {}, flights = {};
  for (const base of stations) {
    for (let i = 0; i < 24; i++) actors[`${base.factionID}:${i}`] = { actorID: `${base.factionID}:${i}`,
      corporationID: base.corporationID, homeStationID: base.stationID, shipTypeID: 200,
      role: i < 4 ? "miner" : i < 6 ? "escort" : i === 6 ? "manufacturer" : "hauler" };
    flights[base.factionID] = { flightID: String(base.factionID), family: "miner", homeCorporationID: base.corporationID,
      homeStationID: base.stationID, actorIDs: Array.from({ length: 4 }, (_, i) => `${base.factionID}:${i}`) };
  }
  const goods = new Map(MINERALS.map(m => [m.typeID, { ...m, category: "mineral", targetQuantity: 0 }]));
  goods.set(1230, { typeID: 1230, name: "Veldspar", category: "ore", volume: 1, priceAnchor: 1 });
  // Every mineral floor is small, so one Veldspar delivery can cover the whole gap.
  const config = Object.fromEntries(MINERALS.map(m => ["livingEconomyStrategic" + m.name, 1000]));
  const deps = { stations, livingState: { actors, flights }, balances: [], config,
    catalog: { CATEGORY: { ORE: "ore" }, getGood: id => goods.get(id) },
    employer: id => stations.find(row => row.corporationID === id),
    usage: { clock: { onlineMs: 86_400_000 }, rows: [], bootstrap: { revision: 1 } },
    family: resourcePolicy.familyForTypeID, receipt: () => null,
    portion: () => ({ portionSize: 100, efficiency: 0.5, perPortion: new Map([[34, 200], [35, 100]]) }),
    fit: actor => ({ shipTypeID: actor.shipTypeID, items: [{ typeID: 200, quantity: 1 }] }),
    recipe: () => ({ productQuantityPerRun: 1, materials: [{ typeID: 34, quantityPerRun: 1 }] }) };
  const plan = (state, now) => {
    const policy = buildPolicy(state, deps, now);
    return planMining(policy, state, { ores: [goods.get(1230)], station: id => stations.find(row => row.stationID === id),
      portion: deps.portion }).shortages.filter(row => row.factionID === 500001);
  };
  return { deps, plan };
}

test("without ore at home the faction asks for Veldspar", () => {
  const { plan } = fixture();
  assert.ok(plan({}, 1).some(row => row.oreTypeID === 1230 && row.shortage > 0));
});

test("ore delivered beyond an order sits at the home station and covers the shortage first", () => {
  const { deps, plan } = fixture();
  deps.balances.push({ factionID: 500001, stationID: 6000, typeID: 1230, available: 4624 });
  assert.deepEqual(plan({}, 1).filter(row => row.mineralTypeID === 34), [], "no new Tritanium order while the ore is there");
});

test("ore still in an unrefined deposit and ore already requested also count, and a part-cover orders only the rest", () => {
  const { deps, plan } = fixture();
  const full = plan({}, 1).find(row => row.oreTypeID === 1230);
  const pending = { d: { status: "pending", corporationID: 1000, destinationStationID: 6000, ore: [{ typeID: 1230, quantity: 4624 }] } };
  assert.deepEqual(plan({ miningDeposits: pending }, 1).filter(row => row.mineralTypeID === 34), []);
  const open = { a: { status: "open", factionID: 500001, oreTypeID: 1230, requestedUnits: 4624 } };
  assert.deepEqual(plan({ miningDemands: open }, 1).filter(row => row.mineralTypeID === 34), []);
  deps.balances.push({ factionID: 500001, stationID: 6000, typeID: 1230, available: 100 });
  const part = plan({}, 1).find(row => row.oreTypeID === 1230);
  assert.ok(part.shortage > 0 && part.shortage < full.shortage, "a small amount at home lowers the order");
});
