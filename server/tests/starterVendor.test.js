"use strict";

// Starter vendor: the list, the blueprint price, who gets the shop, and that it is made once.

require("./helpers/testEnv")({ livingEconomy: true });
// Static item types for the original-delivery case; links read-only tables when a generated world exists.
const reference = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const vendor = require("../src/_secondary/factionMarkets/starterVendor");
const { planStartStock } = require("../src/_secondary/factionMarkets/localStartStock");
const policy = require("../src/_secondary/factionMarkets/localPricingPolicy");
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const stateStore = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const baseConfig = require("../src/config");

const JITA = 60003760;
const NEW_CALDARI = 60000682;
const MINERAL_TYPE_IDS = [34, 35, 36, 37, 38, 39, 40, 11399];
const byName = (name) => vendor.getItems().find((item) => item.name === name);
// Starter shop v3 (list revision 2, owner rules 27 Oct 2026), per station, plus the 23 datacores and
// 8 generic decryptors of price revision 2 (owner, 28 Oct 2026).
const TYPES = 2445;
const SHELF_SOURCES = ["V1", "BP-materials", "S1-item"];
// Owner, 28 Oct 2026: shop price = 1.25 x build cost, to the cent, at least 0.01 ISK.
const shopPrice = (buildCostISK) => Math.max(0.01, Math.round(1.25 * buildCostISK * 100) / 100);
const BLUEPRINTS = 1775;
const SHELF = TYPES - BLUEPRINTS;
const BLUEPRINT_GROUPS = { stationBuildable: 1281, capital: 109, structures: 385 };

test("the list: 2,414 unique types, the two stations, no minerals, every original priced from its product", () => {
  const items = vendor.getItems();
  assert.equal(vendor.REVISION, 2);
  assert.equal(items.length, TYPES);
  assert.equal(new Set(items.map((item) => item.typeID)).size, items.length);
  assert.deepEqual(vendor.getStationIDs(), [JITA, NEW_CALDARI]);
  for (const item of items) {
    assert.ok(Number.isInteger(item.typeID) && item.typeID > 0 && item.name, `${item.typeID} ${item.name}`);
    assert.ok(Number.isInteger(item.quantity) && item.quantity > 0, `${item.name} quantity`);
    assert.ok(item.priceISK > 0, `${item.name} price`);
  }
  assert.ok(items.every((item) => !MINERAL_TYPE_IDS.includes(item.typeID)), "no minerals are added");
  const blueprints = items.filter((item) => item.isBlueprint);
  assert.equal(blueprints.length, BLUEPRINTS);
  const products = new Map(vendor.LIST.items.filter((item) => !item.blueprintOf).map((item) => [item.typeID, item]));
  assert.equal(products.size, SHELF);
  // An original's product is on the shelf, or (capitals, structures, formulas) the row carries the
  // product's shop price by the same build-cost rule; none falls back to the blueprint basePrice.
  for (const row of vendor.LIST.items.filter((item) => item.blueprintOf)) {
    if (products.has(row.blueprintOf)) continue;
    assert.ok(row.productBuildCostISK > 0 && SHELF_SOURCES.includes(row.priceSource),
      `${row.name} makes ${row.blueprintOf} with a build cost`);
    assert.equal(row.productReferencePriceISK, shopPrice(row.productBuildCostISK), `${row.name}: 1.25 x build cost`);
  }
  assert.ok(vendor.LIST.items.every((row) => !row.blueprintBasePriceISK), "no BP-base row in v3");
  // Price revision 2 (owner, 28 Oct 2026): every shelf row is 1.25 x its build cost, from V1, its
  // blueprint materials or the static price per item. Never a catalog anchor (C2/C1), a copied T2
  // price or a per-batch static price.
  assert.equal(vendor.LIST.priceRevision, 2);
  assert.equal(vendor.PRICE_REVISION, 2);
  for (const row of vendor.LIST.items.filter((item) => !item.blueprintOf)) {
    assert.ok(SHELF_SOURCES.includes(row.priceSource), `${row.name} price source ${row.priceSource}`);
    assert.ok(row.buildCostISK > 0, `${row.name} build cost`);
    assert.equal(row.referencePriceISK, shopPrice(row.buildCostISK), `${row.name}: 1.25 x build cost`);
  }
  const sources = {};
  for (const row of vendor.LIST.items.filter((item) => !item.blueprintOf)) sources[row.priceSource] = (sources[row.priceSource] || 0) + 1;
  assert.deepEqual(sources, { "V1": 567, "BP-materials": 103 });
  // 52 hull types, the Pioneer and its original in, its faction variants out.
  assert.ok(byName("Pioneer") && byName("Pioneer Blueprint"));
  assert.equal(byName("Pioneer").typeID, 89240);
  assert.equal(byName("Pioneer Blueprint").typeID, 89485);
  assert.ok(![89647, 91174].some((id) => items.some((item) => item.typeID === id)));
});

test("blueprints: the full TQ NPC-seeded set, 20 originals of each per station, other quantities untouched", () => {
  const blueprints = vendor.getItems().filter((item) => item.isBlueprint);
  assert.ok(blueprints.every((item) => item.quantity === 20));
  const groups = {};
  for (const row of vendor.LIST.items.filter((item) => item.blueprintOf)) groups[row.group] = (groups[row.group] || 0) + 1;
  assert.deepEqual(groups, BLUEPRINT_GROUPS);
  for (const name of ["Rifter Blueprint", "Archon Blueprint", "Avatar Blueprint", "Charon Blueprint",
    "Capital Armor Plates Blueprint", "Astrahus Blueprint", "Amarr Control Tower Blueprint",
    "Standup Light Guided Bomb Blueprint", "Carbon Fiber Reaction Formula"]) {
    assert.ok(byName(name), `${name} is in the shop`);
  }
  for (const name of ["Rifter Blueprint", "Archon Blueprint", "Astrahus Blueprint"]) assert.equal(byName(name).quantity, 20);
  // No T2 or faction originals (not NPC-seeded on TQ).
  for (const name of ["Ishtar Blueprint", "Rifter Fleet Issue Blueprint", "Large Shield Extender II Blueprint"]) {
    assert.equal(byName(name), undefined, `${name} is not sold`);
  }
  assert.equal(byName("Pioneer").quantity, 2, "the v2 list quantity for the Pioneer stands");
});

test("frigates: the 24 standard empire T1 frigates and the Venture, 2 hulls each, no others", () => {
  const frigates = ["Crucifier", "Executioner", "Inquisitor", "Magnate", "Punisher", "Tormentor",
    "Bantam", "Condor", "Griffin", "Heron", "Kestrel", "Merlin", "Atron", "Imicus", "Incursus", "Maulus",
    "Navitas", "Tristan", "Breacher", "Burst", "Probe", "Rifter", "Slasher", "Vigil", "Venture"];
  assert.equal(frigates.length, 25);
  for (const name of frigates) {
    assert.equal(byName(name) && byName(name).quantity, 2, `${name}: 2 hulls`);
    assert.equal(byName(`${name} Blueprint`) && byName(`${name} Blueprint`).quantity, 20, `${name} original`);
  }
  for (const name of ["Damavik", "Skybreaker", "Metamorphosis", "Slicer", "Firetail", "Comet", "Hookbill",
    "Succubus", "Cruor", "Daredevil", "Worm", "Dramiel", "Astero", "Garmur"]) {
    assert.equal(byName(name), undefined, `${name} is not sold`);
  }
});

// Base T2 turrets and launchers by system and size.
const T2_WEAPONS = {
  "small laser": ["Dual Light Beam Laser II", "Dual Light Pulse Laser II", "Gatling Pulse Laser II",
    "Small Focused Beam Laser II", "Small Focused Pulse Laser II"],
  "medium laser": ["Heavy Pulse Laser II", "Quad Light Beam Laser II", "Focused Medium Beam Laser II",
    "Focused Medium Pulse Laser II", "Heavy Beam Laser II"],
  "small hybrid": ["75mm Gatling Rail II", "125mm Railgun II", "150mm Railgun II", "Light Electron Blaster II",
    "Light Ion Blaster II", "Light Neutron Blaster II"],
  "medium hybrid": ["Dual 150mm Railgun II", "200mm Railgun II", "250mm Railgun II", "Heavy Electron Blaster II",
    "Heavy Ion Blaster II", "Heavy Neutron Blaster II"],
  "small projectile": ["125mm Gatling AutoCannon II", "150mm Light AutoCannon II", "200mm AutoCannon II",
    "250mm Light Artillery Cannon II", "280mm Howitzer Artillery II"],
  "medium projectile": ["Dual 180mm AutoCannon II", "220mm Vulcan AutoCannon II", "425mm AutoCannon II",
    "650mm Artillery Cannon II", "720mm Howitzer Artillery II"],
  "rocket": ["Rocket Launcher II"],
  "light missile": ["Light Missile Launcher II"],
  "rapid light missile": ["Rapid Light Missile Launcher II"],
  "heavy missile": ["Heavy Missile Launcher II"],
  "heavy assault missile": ["Heavy Assault Missile Launcher II"],
};

test("weapons: every base T2 small/medium turret and launcher at 12 each, a T2 in every system and size; T1 stays at 24", () => {
  const t2 = Object.values(T2_WEAPONS).flat();
  assert.equal(t2.length, 37);
  for (const name of t2) assert.equal(byName(name) && byName(name).quantity, 12, `${name}: 12`);
  for (const [system, names] of Object.entries(T2_WEAPONS)) {
    assert.ok(names.length >= 1 && names.every((name) => byName(name)), `${system} has a T2 weapon on the shelf`);
  }
  // Price revision 2 (owner, 28 Oct 2026): no copied T2 prices; a T2 weapon without a V1 price is
  // costed from its blueprint materials, lasers included.
  for (const name of t2) {
    assert.ok(["V1", "BP-materials"].includes(vendor.LIST.items.find((row) => row.name === name).priceSource), name);
  }
  assert.equal(byName("Small Focused Pulse Laser II").priceISK, 436176.62);
  assert.equal(byName("Gatling Pulse Laser II").priceISK, 642629.33);
  assert.equal(byName("Heavy Beam Laser II").priceISK, 1706082.45);
  assert.equal(byName("280mm Howitzer Artillery II").priceISK, 501801.62, "not the 1,976 ISK static basePrice");
  const sold = vendor.getItems().filter((item) => !item.isBlueprint && / II$/.test(item.name) && item.quantity === 12);
  assert.deepEqual(sold.map((item) => item.name).sort(), [...t2].sort(), "no other T2 at 12");
  for (const name of ["Polarized Light Neutron Blaster", "Light Entropic Disintegrator II", "Small Vorton Projector II",
    "Mega Pulse Laser II", "Cruise Missile Launcher II"]) assert.equal(byName(name), undefined, `${name} is not sold`);
  for (const name of ["Small Focused Pulse Laser I", "Heavy Pulse Laser I", "Light Neutron Blaster I", "Rocket Launcher I",
    "Heavy Assault Missile Launcher I"]) assert.equal(byName(name).quantity, 24, `${name}: T1 stays 24`);
});

test("every T1 on the shelf is cheaper than its T2 on the shelf", () => {
  const shelf = vendor.getItems().filter((item) => !item.isBlueprint);
  const pairs = shelf.filter((item) => / II$/.test(item.name))
    .map((t2) => [byName(t2.name.replace(/ II$/, " I")), t2]).filter(([t1]) => t1 && !t1.isBlueprint);
  assert.ok(pairs.length >= 37, `${pairs.length} pairs`);
  for (const [t1, t2] of pairs) assert.ok(t1.priceISK < t2.priceISK, `${t1.name} ${t1.priceISK} < ${t2.name} ${t2.priceISK}`);
  assert.equal(byName("Gatling Pulse Laser I").priceISK, 6305.48, "was the 250,000 ISK catalog placeholder");
});

test("datacores and decryptors: all 23 datacores at 5,000 and the 8 generic decryptors at 200, at both stations", () => {
  const datacores = vendor.getItems().filter((item) => /^Datacore - /.test(item.name));
  assert.equal(datacores.length, 23);
  assert.ok(datacores.every((item) => item.quantity === 5000 && item.priceISK > 0), "5,000 of each datacore");
  const decryptors = ["Accelerant", "Attainment", "Augmentation", "Parity", "Process", "Symmetry",
    "Optimized Attainment", "Optimized Augmentation"].map((name) => byName(`${name} Decryptor`));
  assert.ok(decryptors.every((item) => item && item.quantity === 200 && item.priceISK > 0), "200 of each decryptor");
  assert.equal(vendor.getItems().filter((item) => / Decryptor$/.test(item.name)).length, 8, "no racial or Sleeper decryptors");
  assert.equal(byName("Datacore - Mechanical Engineering").priceISK, 39129.84);
  assert.equal(byName("Parity Decryptor").priceISK, 1141812.5);
  const stations = [JITA, NEW_CALDARI].map((stationID) => ({ stationID, regionID: 10000002 }));
  const wanted = new Set([...datacores, ...decryptors].map((item) => item.typeID));
  const rows = vendor.planStarterVendor({ stations }).filter((row) => wanted.has(row.good.typeID));
  assert.equal(rows.length, 2 * 31);
  for (const stationID of [JITA, NEW_CALDARI]) {
    assert.equal(rows.filter((row) => row.station.stationID === stationID).length, 31, `${stationID}`);
  }
});

test("ammo: the one-time pile by size and tech level", () => {
  const expect = (quantity, names) => {
    for (const name of names) assert.equal(byName(name) && byName(name).quantity, quantity, `${name}: ${quantity}`);
  };
  const t1Rounds = ["Antimatter Charge", "Iridium Charge", "Iron Charge", "Lead Charge", "Plutonium Charge",
    "Thorium Charge", "Tungsten Charge", "Uranium Charge", "Carbonized Lead", "Nuclear", "Proton",
    "Depleted Uranium", "Titanium Sabot", "Fusion", "Phased Plasma", "EMP"];
  const damage = ["Mjolnir", "Inferno", "Scourge", "Nova"];
  expect(100000, t1Rounds.map((n) => `${n} S`));
  expect(50000, t1Rounds.map((n) => `${n} M`));
  expect(100000, damage.flatMap((d) => [`${d} Rocket`, `${d} Light Missile`]));
  expect(50000, damage.flatMap((d) => [`${d} Heavy Missile`, `${d} Heavy Assault Missile`]));
  const t2Rounds = ["Void", "Null", "Spike", "Javelin", "Hail", "Barrage", "Quake", "Tremor"];
  expect(20000, t2Rounds.map((n) => `${n} S`));
  expect(10000, t2Rounds.map((n) => `${n} M`));
  expect(2000, ["Conflagration", "Scorch", "Gleam", "Aurora"].flatMap((n) => [`${n} S`, `${n} M`]));
  expect(20000, damage.flatMap((d) => [`${d} Rage Rocket`, `${d} Javelin Rocket`, `${d} Fury Light Missile`,
    `${d} Precision Light Missile`]));
  expect(10000, damage.flatMap((d) => [`${d} Fury Heavy Missile`, `${d} Precision Heavy Missile`,
    `${d} Rage Heavy Assault Missile`, `${d} Javelin Heavy Assault Missile`]));
  expect(200, ["Multifrequency S", "Multifrequency M", "Radio S", "Xray M"]);
  expect(10000, ["Defender Missile I"]);
  expect(10000, [25, 50, 75, 100, 150, 200, 400, 800].map((n) => `Cap Booster ${n}`));
  expect(5000, ["Nanite Repair Paste"]);
  // Price revision 2 (owner, 28 Oct 2026): every round and missile is priced per item from its build
  // cost (a blueprint makes a batch; the cost is divided by the batch), never per box or per batch.
  const crystal = /^(Conflagration|Scorch|Gleam|Aurora|Multifrequency|Radio|Xray|Ultraviolet|Infrared|Microwave|Gamma|Standard) [SM]$/;
  const charges = vendor.getItems().filter((item) => !item.isBlueprint && item.quantity >= 10000
    && !crystal.test(item.name) && !/Cap Booster|Nanite/.test(item.name));
  assert.equal(charges.length, 97, "rounds, missiles and defenders");
  for (const item of charges) assert.ok(item.priceISK > 0 && item.priceISK < 1000, `${item.name} ${item.priceISK} per round`);
  assert.equal(byName("Lead Charge M").priceISK, 38.21, "was 1,750: the static price of a box of 100");
  assert.equal(byName("Void S").priceISK, 12.72);
  assert.equal(byName("Scourge Fury Heavy Missile").priceISK, 479.57);
  assert.equal(byName("Scorch S").priceISK, 14856.43);
  assert.equal(byName("Gleam M").priceISK, 83266.96);
  assert.equal(byName("Cap Booster 3200"), undefined, "owner: Cap Booster 3200 stays out");
  for (const name of ["Void L", "Scorch L", "Mjolnir Fury Cruise Missile", "Navy Cap Booster 800"]) {
    assert.equal(byName(name), undefined, `${name} is not sold`);
  }
});

test("blueprint price: exactly 10 x the product's reference price, to the cent, with a 1,000 ISK floor", () => {
  assert.equal(vendor.BLUEPRINT_PRICE_MULTIPLE, 10);
  assert.equal(vendor.BLUEPRINT_MIN_PRICE_ISK, 1000);
  assert.equal(vendor.blueprintPrice(25_000_000), 250_000_000);
  assert.equal(vendor.blueprintPrice(0.15), 1000, "a very cheap product still costs the floor");
  assert.equal(vendor.blueprintPrice(100.005), 1000.1, "cents are rounded, never fractions of a cent");
  const products = new Map(vendor.LIST.items.filter((item) => !item.blueprintOf).map((item) => [item.typeID, item]));
  for (const row of vendor.LIST.items.filter((item) => item.blueprintOf)) {
    const sold = vendor.getItems().find((item) => item.typeID === row.typeID);
    const product = products.has(row.blueprintOf) ? products.get(row.blueprintOf).referencePriceISK : row.productReferencePriceISK;
    const expected = Math.max(1000, Math.round(product * 1000) / 100);
    assert.equal(sold.priceISK, expected, `${row.name} = 10 x its product`);
  }
  // Worked examples from the documentation.
  assert.equal(byName("Retriever").priceISK, 51_646_545);
  assert.equal(byName("Retriever Blueprint").priceISK, 516_465_450);
  assert.equal(byName("Rifter").priceISK, 574_843.75);
  assert.equal(byName("Rifter Blueprint").priceISK, 5_748_437.5);
  assert.equal(byName("Pioneer").priceISK, 5_185_550);
  assert.equal(byName("Pioneer Blueprint").priceISK, 51_855_500, "10 x the hull, not the 34.25M SDE basePrice");
  assert.equal(byName("100mm Steel Plates I Blueprint").priceISK, Math.round(1000 * byName("100mm Steel Plates I").priceISK) / 100);
  assert.equal(byName("Cap Booster 100 Blueprint").priceISK, Math.round(1000 * byName("Cap Booster 100").priceISK) / 100);
  // An original whose product is not on the shelf: 10 x the reference carried on the row.
  const archon = vendor.LIST.items.find((item) => item.name === "Archon Blueprint");
  assert.equal(byName("Archon"), undefined);
  assert.equal(byName("Archon Blueprint").priceISK, Math.round(archon.productReferencePriceISK * 1000) / 100);
});

test("a fresh character's 100,000 ISK: which originals are affordable on day one", () => {
  const blueprints = vendor.getItems().filter((item) => item.isBlueprint);
  const affordable = blueprints.filter((item) => item.priceISK <= 100_000);
  assert.equal(affordable.length, 224);
  assert.ok(byName("Rifter Blueprint").priceISK > 100_000);
});

test("planStarterVendor: only the two stations, identical shops, the verified price on every row", () => {
  const stations = [JITA, NEW_CALDARI, 60000001, 60003761].map((stationID) => ({ stationID, regionID: 10000002 }));
  const rows = vendor.planStarterVendor({ stations });
  assert.equal(rows.length, 2 * TYPES);
  assert.deepEqual([...new Set(rows.map((row) => row.station.stationID))].sort(), [NEW_CALDARI, JITA]);
  const at = (id) => rows.filter((row) => row.station.stationID === id)
    .map((row) => [row.good.typeID, row.initialQuantity, row.priceISK]);
  assert.deepEqual(at(JITA), at(NEW_CALDARI));
  assert.ok(rows.every((row) => row.priceISK > 0 && row.initialQuantity > 0 && row.good.typeID > 0));
});

test("no world is marked for the shop any more; a legacy mark still counts, a failed old cleanup still skips it", () => {
  const fresh = {};
  policy.recordPolicy(fresh, { isNewWorld: true, nowMs: 1 });
  assert.equal(vendor.isEligible(fresh.localPricingPolicy), false, "a new world gets no starter shop");
  assert.equal(fresh.localPricingPolicy.starterVendorRevision, undefined);
  assert.equal(fresh.localPricingPolicy.seedLeftAsInstalled, true, "its market seed is left as installed");

  const old = {};
  policy.recordPolicy(old, { isNewWorld: false, nowMs: 1 });
  assert.equal(vendor.isEligible(old.localPricingPolicy), false);
  assert.equal(old.localPricingPolicy.seedLeftAsInstalled, undefined, "an existing world is not touched");
  assert.deepEqual(old.localPricingPolicy, { enabled: false, opening: "existing-world-preserved", recordedAtMs: 1 });

  assert.equal(vendor.isEligible(null), false);
  assert.equal(vendor.isEligible({ enabled: false, starterVendorRevision: 1 }), false);
  assert.equal(vendor.isEligible({ enabled: true, opening: "new-world", starterVendorRevision: 1 }), false);
  assert.equal(vendor.isEligible({ enabled: true, opening: "new-world" }), false);
  assert.equal(vendor.isEligible({ enabled: true, opening: "new-world", starterVendorRevision: 2 }), true);
  // Old worlds: the receipt the removed cleanup left decides whether the shop was allowed.
  assert.equal(vendor.vendorAllowed({ enabled: true, starterVendorRevision: 1 }), true, "no old marker: unchanged");
  assert.equal(vendor.vendorAllowed({ starterSeedRemovalRevision: 1, starterSeedRemoval: { status: "removed" } }), true);
  for (const status of ["database_in_use", "unsupported_scope", "failed", "daemon_too_old", "receipt_save_failed", "some_future_status"]) {
    assert.equal(vendor.vendorAllowed({ starterSeedRemovalRevision: 1, starterSeedRemoval: { status } }), false, status);
  }
  assert.equal(vendor.vendorAllowed({ starterSeedRemovalRevision: 1 }), false, "marker without a receipt (never settled)");
});

// ---- the runtime ---------------------------------------------------------------------------------

const CATEGORY = { LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral" };
const TRIT = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4, targetQuantity: 10000 };

function station(stationID, extra = {}) {
  return Object.freeze({ stationID, systemID: stationID, regionID: 10000002, security: 0.9, name: `S${stationID}`,
    hubTier: "local", production: {}, demand: { low_mineral: 1 }, ...extra });
}
function fixtureCatalog() {
  const stations = [
    station(JITA, { archetype: "mineral_reserve" }),
    station(NEW_CALDARI, { name: "Poksu Mineral Reserve", regionID: 10000002 }),
    station(70000001, { archetype: "border_logistics" }),
    station(70000002, { archetype: "border_logistics" }),
    station(70000003, { archetype: "border_logistics" }),
  ];
  return {
    CATEGORY, STATIONS: Object.freeze(stations), GOODS: Object.freeze([TRIT]),
    TRADE_GOODS: Object.freeze([TRIT]), getProducerCeiling: () => 0,
    REGIONAL_HUBS: Object.freeze([]),
    isMineralGood: (good) => good.category === "low_mineral" || good.category === "high_mineral",
    getTargetQuantity: (s, good) => Math.round(good.targetQuantity * (s.demand[good.category] || 0)),
    getProductionMultiplier: () => 0,
    getInitialQuantity: () => 0,
  };
}
// identity: what ConsolidateStations({moves: [], dry_run: true}) answers (the seed identity question):
// "foreign" (default), "own", "old" (a daemon without the field), "unsupported", "error" (transient).
function daemon(identity = "foreign") {
  const calls = [];
  const asked = [];
  return {
    calls, asked,
    client: {
      call: async (method, request) => {
        if (method === "ConsolidateStations") {
          asked.push(request);
          if (identity === "unsupported") throw Error("unsupported market RPC method: ConsolidateStations");
          if (identity === "error") throw Error("connect timeout");
          return identity === "old" ? { moved: 0, dry_run: true } : { moved: 0, dry_run: true, foreign_seed: identity !== "own" };
        }
        if (method === "ListSeedStocks") return [];
        calls.push({ method, request });
        // The real daemon (state.rs) refuses a larger AdjustSeedStocks call outright.
        if (request.adjustments.length > 512) throw new Error("adjust seed stocks request exceeds 512 adjustments");
        return request.adjustments.map((a) => ({ station_id: a.station_id, type_id: a.type_id,
          quantity: a.new_quantity, price: a.new_price, applied: true }));
      },
    },
  };
}
function runtimeFor(mode, d, catalog = fixtureCatalog()) {
  return runtimeModule.createLivingEconomyRuntime({
    config: { ...baseConfig, livingEconomyEnabled: true, xEveEnabled: false, livingEconomyLocalPricing: mode },
    catalog, marketDaemonClient: d.client,
  });
}
// A saved world that carries the starter shop (made before 17 Dec 2026): policy ON with the v3 shop mark.
// Nothing writes that mark any more, so the tests that need the shop write it themselves.
function writeLegacyVendorWorld(extra = {}) {
  require("./helpers/removeEconomyWorld")();
  const old = stateStore.buildDefaultState();
  old.createdAtMs = 123_456;
  old.catalogRevision = 9;
  old.localPricingPolicy = { enabled: true, opening: "new-world", recordedAtMs: 5, starterVendorRevision: vendor.REVISION,
    starterVendorPriceRevision: vendor.PRICE_REVISION, ...extra };
  assert.equal(stateStore.writeState(old, { force: true }).success, true);
}
// A saved, pre-existing world: has createdAtMs, so its policy is recorded OFF.
function writeExistingWorld() {
  require("./helpers/removeEconomyWorld")();
  const old = stateStore.buildDefaultState();
  old.createdAtMs = 123_456;
  old.catalogRevision = 9;
  assert.equal(stateStore.writeState(old, { force: true }).success, true);
}
const sentOf = (d) => d.calls.flatMap((call) => call.request.adjustments);
const mineralRows = (catalog) => planStartStock({ catalog }).rows;

test("a legacy shop world: the vendor rows are created once, create-only, at the listed prices; minerals unchanged", async () => {
  writeLegacyVendorWorld();
  const d = daemon();
  const catalog = fixtureCatalog();
  const runtime = runtimeFor("auto", d, catalog);
  runtime.getEventJournal();
  const policyRecord = runtime._testing.getRuntimeState().localPricingPolicy;
  assert.equal(policyRecord.enabled, true);
  assert.equal(policyRecord.starterVendorRevision, vendor.REVISION);

  const stockMap = new Map();
  const status = await runtime._testing.initializeMissingRegionalStock(stockMap, null, 1_000);
  const minerals = mineralRows(catalog);
  assert.equal(status.createdRows, minerals.length + 2 * TYPES);
  const sent = sentOf(d);
  assert.ok(sent.every((a) => a.create_only === true && a.allow_create === true));
  assert.equal(new Set(sent.map((a) => a.adjustment_id)).size, sent.length);
  assert.ok(sent.every((a) => /auto-regional-stock/.test(a.adjustment_id)), "consumers still recognise the rows");

  const vendorRows = sent.filter((a) => !MINERAL_TYPE_IDS.includes(a.type_id));
  assert.equal(vendorRows.length, 2 * TYPES);
  assert.deepEqual([...new Set(vendorRows.map((a) => a.station_id))].sort(), [NEW_CALDARI, JITA]);
  for (const a of vendorRows) {
    const item = vendor.getItems().find((row) => row.typeID === a.type_id);
    assert.equal(a.new_quantity, item.quantity);
    assert.equal(a.new_price, item.priceISK, `${item.name} opens at its listed price, no freight or scarcity markup`);
  }
  const blueprintRows = vendorRows.filter((a) => vendor.getItems().find((row) => row.typeID === a.type_id).isBlueprint);
  assert.equal(blueprintRows.length, 2 * BLUEPRINTS);
  assert.ok(blueprintRows.every((a) => a.new_quantity === 20), "20 originals of each blueprint per station");

  // Mineral start stock is exactly the Phase 1 plan: same rows, quantities, and Phase 1 prices.
  const mineralSent = sent.filter((a) => MINERAL_TYPE_IDS.includes(a.type_id));
  const key = (row) => row.join(":");
  assert.deepEqual(mineralSent.map((a) => [a.station_id, a.type_id, a.new_quantity]).map(key).sort(),
    minerals.map((row) => [row.station.stationID, row.good.typeID, row.quantity]).map(key).sort());
});

test("a second start (and a start after everything sold) creates nothing; sold-out rows stay", async () => {
  writeLegacyVendorWorld();
  const d = daemon();
  const runtime = runtimeFor("auto", d);
  runtime.getEventJournal();
  const stockMap = new Map();
  await runtime._testing.initializeMissingRegionalStock(stockMap, null, 1_000);
  for (const [key, row] of stockMap) stockMap.set(key, { ...row, quantity: 0 });
  const before = d.calls.length;
  const again = await runtime._testing.initializeMissingRegionalStock(stockMap, null, 2_000);
  assert.equal(again.createdRows, 0);
  assert.equal(again.missingRows, 0);
  assert.equal(d.calls.length, before, "no daemon call on the second start");

  // A real restart: a second runtime on the same saved state still carries the mark and finds the rows.
  const restarted = runtimeFor("auto", d);
  restarted.getEventJournal();
  assert.equal(restarted._testing.getRuntimeState().localPricingPolicy.starterVendorRevision, vendor.REVISION);
  const afterRestart = await restarted._testing.initializeMissingRegionalStock(stockMap, null, 3_000);
  assert.equal(afterRestart.createdRows, 0);
  assert.equal(d.calls.length, before);
});

test("a NEW world is left alone: no vendor rows, no start stock, no daemon call at all (seed boots untouched)", async () => {
  for (const mode of ["auto", "on"]) {
    require("./helpers/removeEconomyWorld")();
    const d = daemon();
    const catalog = fixtureCatalog();
    const runtime = runtimeFor(mode, d, catalog);
    runtime.getEventJournal();
    const record = runtime._testing.getRuntimeState().localPricingPolicy;
    assert.equal(record.seedLeftAsInstalled, true, mode);
    assert.equal(record.starterVendorRevision, undefined, mode);
    assert.equal(runtime._testing.AUTOMATIC_REGIONAL_STOCK_SPECS.length, 0, `no LU stock planned, mode ${mode}`);
    const status = await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
    assert.equal(status.createdRows, 0, mode);
    assert.equal(d.calls.length, 0, `no AdjustSeedStocks, mode ${mode}`);
  }
});

test("a NEW world on LU's OWN seed (daemon says foreign_seed false) gets the shop price lock, start stock and seed stations as before", async () => {
  for (const mode of ["auto", "off"]) {
    require("./helpers/removeEconomyWorld")();
    const d = daemon("own");
    const catalog = fixtureCatalog();
    const runtime = runtimeFor(mode, d, catalog);
    runtime.getEventJournal();
    assert.equal(runtime._testing.getRuntimeState().localPricingPolicy.seedLeftAsInstalled, true, "fail closed until identified");
    const status = await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
    const record = runtime._testing.getRuntimeState().localPricingPolicy;
    assert.equal(record.seedLeftAsInstalled, undefined, mode);
    assert.equal(record.seedIdentity.status, "lu-standard-market");
    assert.equal(record.starterVendorRevision, vendor.REVISION);
    assert.equal(record.starterVendorPriceRevision, vendor.PRICE_REVISION);
    assert.equal(vendor.hasShop(record), true, "the shop price lock is on");
    assert.deepEqual(d.asked, [{ moves: [], dry_run: true }], "asked once, writing nothing");
    if (mode === "auto") assert.equal(status.createdRows, mineralRows(catalog).length + 2 * TYPES);
    assert.equal(stateStore.readState().localPricingPolicy.seedIdentity.status, "lu-standard-market", "saved");
  }
});

test("a NEW world on a foreign, unidentified or old-daemon seed gets nothing, in every mode; a transient error asks again next start", async () => {
  for (const identity of ["foreign", "old", "unsupported"]) {
    for (const mode of ["auto", "on", "off"]) {
      require("./helpers/removeEconomyWorld")();
      const d = daemon(identity);
      const runtime = runtimeFor(mode, d);
      runtime.getEventJournal();
      const status = await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
      assert.equal(status.createdRows, 0, `${identity} ${mode}`);
      assert.equal(d.calls.length, 0, `${identity} ${mode}: no LU stock call`);
      const record = runtime._testing.getRuntimeState().localPricingPolicy;
      assert.equal(record.seedLeftAsInstalled, true);
      assert.equal(record.seedIdentity.status, "foreign");
      assert.equal(vendor.hasShop(record), false);
      assert.equal(runtime._testing.AUTOMATIC_REGIONAL_STOCK_SPECS.length, 0);
    }
  }
  require("./helpers/removeEconomyWorld")();
  const flaky = daemon("error");
  const first = runtimeFor("auto", flaky);
  first.getEventJournal();
  await first._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
  assert.equal(flaky.calls.length, 0, "unknown: nothing written");
  assert.equal(first._testing.getRuntimeState().localPricingPolicy.seedIdentity, undefined, "nothing recorded: asked again next start");
  const next = daemon("own");
  const second = runtimeFor("auto", next);
  second.getEventJournal();
  await second._testing.initializeMissingRegionalStock(new Map(), null, 2_000);
  assert.equal(second._testing.getRuntimeState().localPricingPolicy.seedIdentity.status, "lu-standard-market");
});

test("an old world is never asked who its seed is", async () => {
  writeLegacyVendorWorld();
  const d = daemon("foreign");
  const runtime = runtimeFor("auto", d);
  runtime.getEventJournal();
  await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
  assert.equal(d.asked.length, 0);
  assert.equal(runtime._testing.getRuntimeState().localPricingPolicy.seedIdentity, undefined);
});

test("switch off: a new world gets no vendor rows and today's hub stock only", async () => {
  require("./helpers/removeEconomyWorld")();
  const d = daemon();
  const catalog = fixtureCatalog();
  const runtime = runtimeFor("off", d, catalog);
  runtime.getEventJournal();
  const specs = runtime._testing.AUTOMATIC_REGIONAL_STOCK_SPECS;
  assert.equal(specs.length, 0, "no hubs in the fixture, so nothing at all");
  assert.ok(specs.every((spec) => spec.priceISK === undefined));
  const status = await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
  assert.equal(status.createdRows, 0);
  assert.equal(d.calls.length, 0);
});

test("an existing world creates nothing, with the switch on auto or forced on", async () => {
  for (const mode of ["auto", "on"]) {
    writeExistingWorld();
    const d = daemon();
    const runtime = runtimeFor(mode, d);
    runtime.getEventJournal();
    const record = runtime._testing.getRuntimeState().localPricingPolicy;
    assert.equal(record.enabled, false);
    assert.equal(record.starterVendorRevision, undefined, "an existing world is never marked");
    await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
    const vendorRows = sentOf(d).filter((a) => !MINERAL_TYPE_IDS.includes(a.type_id));
    assert.equal(vendorRows.length, 0, `mode ${mode}`);
  }
});

test("a Phase 1 world made before the vendor existed (policy ON, no mark) creates no vendor rows", async () => {
  writeExistingWorld();
  const d = daemon();
  const runtime = runtimeFor("auto", d);
  runtime.getEventJournal();
  const live = runtime._testing.getRuntimeState();
  // Simulate the Phase 1 record: enabled, new-world, but written before the marker existed.
  live.localPricingPolicy = { enabled: true, opening: "new-world", recordedAtMs: 5 };
  runtime._testing.setRuntimeStateForTest(live, 10);
  await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
  assert.equal(sentOf(d).filter((a) => !MINERAL_TYPE_IDS.includes(a.type_id)).length, 0);
});

test("a world marked for the v2 shop (revision 1) gets nothing new and loses nothing", async () => {
  writeExistingWorld();
  const d = daemon();
  const runtime = runtimeFor("auto", d);
  runtime.getEventJournal();
  const live = runtime._testing.getRuntimeState();
  live.localPricingPolicy = { enabled: true, opening: "new-world", recordedAtMs: 5, starterVendorRevision: 1 };
  runtime._testing.setRuntimeStateForTest(live, 10);
  await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
  assert.equal(sentOf(d).filter((a) => !MINERAL_TYPE_IDS.includes(a.type_id)).length, 0, "no v3 row is created");
  assert.ok(sentOf(d).every((a) => a.create_only === true), "and nothing is changed or removed");
  assert.equal(runtime._testing.getRuntimeState().localPricingPolicy.starterVendorRevision, 1, "the mark is not raised");
});

test("the vendor does not change the Phase 1 mineral plan or push a station over the mineral share cap", async () => {
  const catalog = fixtureCatalog();
  writeLegacyVendorWorld();
  const d = daemon();
  const on = runtimeFor("auto", d, catalog);
  on.getEventJournal();
  writeExistingWorld();
  const off = runtimeFor("on", d, catalog);
  off.getEventJournal();
  const split = (specs) => specs.filter((s) => MINERAL_TYPE_IDS.includes(s.good.typeID))
    .map((s) => [s.station.stationID, s.good.typeID, s.initialQuantity]);
  assert.deepEqual(split(on._testing.AUTOMATIC_REGIONAL_STOCK_SPECS), split(off._testing.AUTOMATIC_REGIONAL_STOCK_SPECS));
  assert.deepEqual(split(on._testing.AUTOMATIC_REGIONAL_STOCK_SPECS),
    mineralRows(catalog).map((row) => [row.station.stationID, row.good.typeID, row.quantity]));
  await on._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
  assert.equal(on._testing.AUTOMATIC_REGIONAL_STOCK_SPECS.length, off._testing.AUTOMATIC_REGIONAL_STOCK_SPECS.length + 2 * TYPES);
  // planStartStock never sees the vendor: the cap stays mineral-only.
  assert.ok(planStartStock({ catalog }).rows.every((row) => catalog.isMineralGood(row.good)));
});

// Needs the static item-type table, which a bare checkout does not carry; then it is skipped, not passed.
const { resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");
const HAS_ITEM_TYPES = reference.available && Boolean(resolveItemByTypeID(587));

test("every blueprint row delivers as an original through the item builder the purchase path uses",
  { skip: HAS_ITEM_TYPES ? false : reference.reason || "static item-type table not present in this checkout" }, () => {
    const { buildInventoryItem } = require("../src/services/inventory/itemStore");
    const blueprints = vendor.getItems().filter((item) => item.isBlueprint);
    assert.equal(blueprints.length, BLUEPRINTS);
    for (const bp of blueprints) {
      const built = buildInventoryItem({ itemID: 1, typeID: bp.typeID, ownerID: 1, locationID: JITA });
      assert.equal(resolveItemByTypeID(bp.typeID).categoryID, 9, `${bp.name} is a blueprint type`);
      assert.equal(built.singleton, 1, `${bp.name} is delivered as an original, not a copy (2) or a stack (0)`);
    }
    // Live purchase against a running market: NOT RUN (unit level only).
  });

test("both stations share one region (The Forge): the 4,828 rows plus minerals go out in calls of at most 512", async () => {
  writeLegacyVendorWorld();
  const d = daemon();
  const catalog = fixtureCatalog();
  const runtime = runtimeFor("auto", d, catalog);
  runtime.getEventJournal();
  assert.equal(new Set(catalog.STATIONS.filter((s) => [JITA, NEW_CALDARI].includes(s.stationID)).map((s) => s.regionID)).size, 1);
  const stockMap = new Map();
  const status = await runtime._testing.initializeMissingRegionalStock(stockMap, null, 1_000);
  assert.ok(2 * TYPES > 3000, "the real v3 list size");
  assert.equal(status.createdRows, mineralRows(catalog).length + 2 * TYPES);
  assert.ok(d.calls.length >= Math.ceil((2 * TYPES) / 512), "several calls");
  assert.ok(d.calls.every((call) => call.request.adjustments.length <= 512));
  assert.equal(status.batches, d.calls.length);
  const again = await runtime._testing.initializeMissingRegionalStock(stockMap, null, 2_000);
  assert.equal(again.createdRows, 0);
});

// A daemon with real create_only and paged-read behavior, holding a foreign Jita/New Caldari seed.
function copyDaemon(catalog) {
  const rows = new Map();
  const calls = [];
  const key = (station, type) => station + ":" + type;
  const stock = (s, type, quantity = 9999999) => ({ station_id: s.stationID, type_id: type,
    solar_system_id: s.stationID === JITA ? 30000142 : 30000145, region_id: s.regionID, price: 999, quantity });
  for (const s of catalog.STATIONS.filter(s => [JITA, NEW_CALDARI].includes(s.stationID))) {
    for (const type of [TRIT.typeID, ...vendor.getItems().map(i => i.typeID)]) rows.set(key(s.stationID, type), stock(s, type));
  }
  return { calls, rows, client: { call: async (method, request) => {
    if (method === "ConsolidateStations") return { moved: 0, dry_run: true, foreign_seed: true };
    calls.push({ method, request });
    if (method === "RemoveStarterSeed") throw Error("RemoveStarterSeed must never be called");
    if (method === "ListSeedStocks") {
      return [...rows.values()].sort((a, b) => a.station_id - b.station_id || a.type_id - b.type_id)
        .filter(r => r.station_id > request.after_station_id ||
          (r.station_id === request.after_station_id && r.type_id > request.after_type_id))
        .slice(0, Math.min(request.limit, 128));
    }
    assert.equal(method, "AdjustSeedStocks");
    assert.ok(request.adjustments.length <= 256, "retain the 256 chunk, below the daemon 512 limit");
    return request.adjustments.map(a => {
      const k = key(a.station_id, a.type_id);
      const existing = rows.get(k);
      const row = existing || { station_id: a.station_id, type_id: a.type_id, region_id: 10000002,
        quantity: a.new_quantity, price: a.new_price };
      rows.set(k, row);
      return { ...row, applied: !existing };
    });
  } } };
}

test("bootstrap of a legacy shop world never asks the daemon to remove anything; restart creates nothing", async () => {
  writeLegacyVendorWorld();
  const catalog = fixtureCatalog();
  const d = copyDaemon(catalog);
  d.rows.clear();
  const runtime = runtimeFor("auto", d, catalog);
  runtime.getEventJournal();
  await runtime._testing.bootstrapStockCache(null, 1_000);
  assert.equal(d.rows.size, 2 * TYPES + mineralRows(catalog).length, "shop plus minerals created");
  assert.equal(d.calls.filter(c => c.method === "RemoveStarterSeed").length, 0);
  const soldKey = JITA + ":" + vendor.getItems()[0].typeID;
  d.rows.get(soldKey).quantity = 0;
  const restarted = runtimeFor("auto", d, catalog);
  restarted.getEventJournal();
  await restarted._testing.bootstrapStockCache(null, 2_000);
  assert.equal(restarted._testing.getStockCacheStatus().automaticRegionalStock.createdRows, 0);
  assert.equal(d.rows.get(soldKey).quantity, 0);
});

test("a foreign Jita/New Caldari seed on a NEW world keeps every row; LU adds nothing and removes nothing", async () => {
  require("./helpers/removeEconomyWorld")();
  const catalog = fixtureCatalog();
  const d = copyDaemon(catalog);
  const before = new Map([...d.rows].map(([k, r]) => [k, JSON.stringify(r)]));
  const runtime = runtimeFor("auto", d, catalog);
  runtime.getEventJournal();
  await runtime._testing.bootstrapStockCache(null, 1_000);
  assert.equal(d.calls.filter(c => c.method === "RemoveStarterSeed").length, 0, "no removal call exists any more");
  assert.equal(d.calls.filter(c => c.method === "AdjustSeedStocks").length, 0, "no LU stock injected");
  assert.deepEqual([...d.rows].map(([k, r]) => [k, JSON.stringify(r)]), [...before], "every seed row untouched");
  assert.ok([...d.rows.values()].every(row => row.quantity === 9999999));
});

test("an old world with a failed or refused cleanup receipt boots unchanged: no shop, no call", async () => {
  for (const status of ["database_in_use", "unsupported_scope", "daemon_too_old", "failed", "removed"]) {
    writeLegacyVendorWorld({ starterSeedRemovalRevision: 1,
      starterSeedRemoval: { revision: 1, atMs: 6, status, removed: {}, inUse: {} } });
    const catalog = fixtureCatalog();
    const d = copyDaemon(catalog);
    d.rows.clear();
    const runtime = runtimeFor("auto", d, catalog);
    runtime.getEventJournal();
    await runtime._testing.bootstrapStockCache(null, 1_000);
    assert.equal(d.calls.filter(c => c.method === "RemoveStarterSeed").length, 0, status);
    const vendorRows = [...d.rows.values()].filter(row => !MINERAL_TYPE_IDS.includes(row.type_id));
    assert.equal(vendorRows.length, status === "removed" ? 2 * TYPES : 0, status);
    assert.deepEqual(runtime._testing.getRuntimeState().localPricingPolicy.starterSeedRemoval.status, status, "receipt kept as it was");
  }
});
