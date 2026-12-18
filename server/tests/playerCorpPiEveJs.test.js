"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { createPiEveJs, JOURNAL, CORP_MASTER_WALLET_KEY } = require("../src/_secondary/playerCorporations/pi/piEveJs");
const { GAME_MODULES } = require("../src/_secondary/playerCorporations/runtimeAccess");
const fakes = require("./helpers/playerCorp/piFakes");

const CORP = 98000001;
const OTHER_CORP = 98000002;
const MEMBER = 90000001;
const BARREN = 40900001;
const INTERBUS = 1000148;

function orbitalState({ orbitals = [], records = {}, rates = {} } = {}) {
  return {
    buildDefaultCustomsOfficeItemID: (planetID) => 1200000000000 + planetID,
    listOrbitalsForPlanet: (planetID) => orbitals.filter((o) => o.planetID === planetID),
    resolveOrbitalOrDefaultByID: (id) => records[id] || { itemID: id, ownerID: INTERBUS, corporationID: INTERBUS, taxRates: { corporation: 0.17, standingNeutral: 0.17 } },
    peekOrbitalOwnerID: (id) => (records[id] ? records[id].ownerID : INTERBUS),
    getTaxRate: (id) => (id in rates ? rates[id] : 0.17),
  };
}

function build(extra = {}) {
  const runtime = fakes.fakePlanetRuntimeStore();
  return createPiEveJs({
    planetRuntimeStore: runtime.store,
    planetStaticData: fakes.fakePlanetStaticData(),
    referenceData: fakes.fakeReferenceData(),
    ...extra,
  });
}

test("planets of a system and the P1 goods (phase 3)", () => {
  const eveJs = build();
  assert.deepEqual(eveJs.planetsInSystem(30900001).map((meta) => meta.planetID), [40900001, 40900002, 40900003], "planets only, no moon");
  assert.deepEqual(eveJs.planetsInSystem(1), []);
  assert.deepEqual(eveJs.planetsInSystem(0), []);
  assert.deepEqual(eveJs.tierOneGoods(), [2398, 2399, 3645]);
});

test("the PI game modules are listed for probe()", () => {
  for (const key of ["planetRuntimeStore", "planetStaticData", "planetOrbitalState", "planetCostCalculator", "walletState"]) {
    assert.ok(GAME_MODULES[key], key);
    assert.match(GAME_MODULES[key].path, /^services\//);
  }
  assert.ok(GAME_MODULES.planetRuntimeStore.symbols.includes("estimateProgramResult"));
  assert.ok(GAME_MODULES.walletState.symbols.includes("adjustCharacterBalanceAsync"));
});

test("planet meta comes from the celestials rows, planets only", () => {
  const eveJs = build();
  assert.deepEqual(
    { ...eveJs.planetMeta(BARREN), position: undefined },
    { planetID: BARREN, solarSystemID: 30900001, typeID: 2016, celestialIndex: 0, radius: 0, position: undefined, security: 0.9, itemName: "Test I" },
  );
  assert.equal(eveJs.planetMeta(40900004), null); // a moon
  assert.equal(eveJs.planetMeta(0), null);
});

test("pin types per planet type come from eve.js's PI type list", () => {
  const eveJs = build();
  assert.deepEqual(eveJs.pinTypesFor(2016), { command: 2524, ecu: 2848, launchpad: 2544, storage: 0, basic: 2473, advanced: 2474, highTech: 2475 });
  assert.equal(eveJs.pinTypesFor(13).highTech, 0);
  assert.equal(eveJs.pinTypesFor(99999), null);
  assert.deepEqual(eveJs.headUsage(2848), { cpu: 110, power: 550 });
  assert.deepEqual(eveJs.commandCenter(5), { level: 5, cpuOutput: 25415, powerOutput: 19000, upgradeCost: 6310000 });
  assert.equal(eveJs.commandCenter(6), null);
  assert.equal(eveJs.upgradeCost(1), 580000);
});

test("the default InterBus office: eve.js's rate and owner", () => {
  const eveJs = build({ planetOrbitalState: orbitalState() });
  assert.deepEqual(eveJs.customsOffice(BARREN, CORP), { officeID: 1200000000000 + BARREN, ownerID: INTERBUS, ownerCorpID: INTERBUS, taxRate: 0.17 });
});

test("a player office: its own rate, the corp rate for our corp when eve.js needs a session", () => {
  const office = { itemID: 1000000000001, planetID: BARREN, groupID: 1025, ownerID: CORP, corporationID: CORP, taxRates: { corporation: 0.02, standingNeutral: 0.1 } };
  const skyhook = { itemID: 1000000000002, planetID: BARREN, groupID: 4736, ownerID: OTHER_CORP };
  const ours = build({ planetOrbitalState: orbitalState({ orbitals: [skyhook, office], records: { [office.itemID]: office }, rates: { [office.itemID]: null } }) });
  assert.deepEqual(ours.customsOffice(BARREN, CORP), { officeID: office.itemID, ownerID: CORP, ownerCorpID: CORP, taxRate: 0.02 });
  assert.equal(ours.customsOffice(BARREN, OTHER_CORP).taxRate, 0.1);
  const answered = build({ planetOrbitalState: orbitalState({ orbitals: [office], records: { [office.itemID]: office }, rates: { [office.itemID]: 0.07 } }) });
  assert.equal(answered.customsOffice(BARREN, CORP).taxRate, 0.07);
});

test("a player office: the pilot's rate as eve.js gives it to that character (phase 8 live check)", () => {
  // Live on gridcheck, a corp-owned office in high sec at a 5% corp rate: eve.js
  // answers null without a session and 15% (5% + the high-sec add-on) for a
  // member of the owner corp; the pickup charged 5%.
  const office = { itemID: 1000000000001, planetID: BARREN, groupID: 1025, ownerID: CORP, corporationID: CORP, taxRates: { corporation: 0.05, standingNeutral: 0.05 } };
  const asked = [];
  const state = {
    ...orbitalState({ orbitals: [office], records: { [office.itemID]: office } }),
    getTaxRate: (id, session = null) => {
      asked.push(session);
      return session && session.characterID === MEMBER ? 0.15 : null;
    },
  };
  const eveJs = build({ planetOrbitalState: state });
  assert.equal(eveJs.customsOffice(BARREN, CORP, MEMBER).taxRate, 0.15);
  assert.equal(asked[0].characterID, MEMBER);
  // No pilot (or one eve.js refuses): the office's own rates, as before.
  assert.equal(eveJs.customsOffice(BARREN, CORP).taxRate, 0.05);
  assert.equal(eveJs.customsOffice(BARREN, CORP, 90000002).taxRate, 0.05);
});

test("only a live customs office counts; a skyhook-only planet has none", () => {
  const skyhook = { itemID: 1000000000002, planetID: BARREN, groupID: 4736, ownerID: OTHER_CORP };
  const wrecked = { itemID: 1000000000003, planetID: BARREN, groupID: 1025, ownerID: OTHER_CORP, corporationID: OTHER_CORP, destroyedAtMs: 5, taxRates: { corporation: 0.9 } };
  // eve.js gives such a planet no default office: its default id resolves to nothing.
  const none = build({ planetOrbitalState: { ...orbitalState({ orbitals: [skyhook, wrecked] }), resolveOrbitalOrDefaultByID: () => null, getTaxRate: () => 0.05 } });
  assert.equal(none.customsOffice(BARREN, CORP), null);
});

test("planet meta is not cached while the celestials are empty", () => {
  let rows = [];
  const eveJs = build({ referenceData: { TABLE: { CELESTIALS: "celestials" }, readStaticRows: () => rows } });
  assert.equal(eveJs.planetMeta(BARREN), null);
  rows = fakes.PLANETS;
  assert.equal(eveJs.planetMeta(BARREN).typeID, 2016);
});

test("customs taxes go through eve.js's calculator with the planet's launchpad", () => {
  const asked = [];
  const planetCostCalculator = {
    PI_JOURNAL_ENTRY_TYPE: { PLANETARY_IMPORT_TAX: 96, PLANETARY_EXPORT_TAX: 97, PLANETARY_CONSTRUCTION: 98 },
    calculateExportTax: (pin, commodities, rate) => { asked.push(["export", pin, commodities, rate]); return 2720; },
    calculateImportTax: (pin, commodities, rate) => { asked.push(["import", pin, commodities, rate]); return 1360; },
  };
  const eveJs = build({ planetCostCalculator });
  assert.equal(eveJs.exportTax(2016, { 2398: 40 }, 0.17), 2720);
  assert.equal(eveJs.importTax(2016, { 2398: 40 }, 0.17), 1360);
  assert.deepEqual(asked, [["export", 2544, { 2398: 40 }, 0.17], ["import", 2544, { 2398: 40 }, 0.17]]);
  assert.deepEqual({ ...eveJs.journal }, { ...JOURNAL });
});

test("a member charge is negative, keyed and typed; a throw is ambiguous", async () => {
  const wallet = fakes.fakeWallet({ balance: 1000 });
  const eveJs = build({ walletState: wallet.walletState });
  const result = await eveJs.chargeMember({ characterID: MEMBER, amount: 400, entryTypeID: 98, description: "Planetary construction on Test I", key: "k1" });
  assert.deepEqual(result, { success: true, data: { amount: 400 } });
  assert.deepEqual(wallet.calls[0], { characterID: MEMBER, amount: -400, options: { entryTypeID: 98, description: "Planetary construction on Test I", referenceID: undefined, idempotencyKey: "k1" } });
  assert.deepEqual(await eveJs.chargeMember({ characterID: MEMBER, amount: 4000, entryTypeID: 98, key: "k2" }), { success: false, errorMsg: "INSUFFICIENT_FUNDS" });
  wallet.state.throwNext = true;
  const thrown = await eveJs.chargeMember({ characterID: MEMBER, amount: 1, entryTypeID: 98, key: "k3" });
  assert.equal(thrown.ambiguous, true);
  assert.deepEqual(await eveJs.chargeMember({ characterID: MEMBER, amount: 0, key: "k4" }), { success: true, data: { amount: 0 } });
  assert.equal((await build().chargeMember({ characterID: MEMBER, amount: 1, key: "k" })).errorMsg, "PI_WALLET_UNAVAILABLE");
});

test("an office owner credit goes to the corp's master division as eve.js's settlement does", async () => {
  const calls = [];
  const corpWalletState = { adjustCorporationWalletDivisionBalanceAsync: async (...args) => { calls.push(args); return { success: true }; } };
  const eveJs = build({ corpWalletState });
  assert.equal((await eveJs.creditCorp({ corporationID: CORP, amount: 2720, entryTypeID: 97, description: "Planetary export tax", key: "t1", characterID: MEMBER })).success, true);
  assert.deepEqual(calls[0], [CORP, CORP_MASTER_WALLET_KEY, 2720, { idempotencyKey: "t1", entryTypeID: 97, ownerID1: MEMBER, ownerID2: CORP, description: "Planetary export tax", requireExactCredit: true }]);
});

test("goods go into a corp division through playerCorpHome.dropToHangar, keyed by the receipt key", () => {
  const deposits = [];
  const eveJs = build({ home: { dropToHangar: (request) => { deposits.push(request); return { success: true, data: {} }; } } });
  eveJs.depositGoods({ corporationID: CORP, division: 2, items: [{ typeID: 2398, quantity: 40 }], receiptKey: "pi:1" });
  assert.deepEqual(deposits, [{ corporationID: CORP, division: 2, items: [{ typeID: 2398, quantity: 40 }], key: "pi:1", nearSystemID: undefined, officeID: undefined }]);
  assert.equal(build().depositGoods({}).errorMsg, "PI_HANGAR_UNAVAILABLE");
});

test("planetsInSystem lists a system's planets by ID and is empty for an unknown or unloaded system", () => {
  let rows = [];
  const eveJs = build({ referenceData: { TABLE: { CELESTIALS: "celestials" }, readStaticRows: () => rows } });
  assert.deepEqual(eveJs.planetsInSystem(fakes.PLANETS[0].solarSystemID), []);
  rows = fakes.PLANETS;
  const system = fakes.PLANETS[0].solarSystemID;
  const expected = fakes.PLANETS.filter((row) => row.kind === "planet" && row.solarSystemID === system).map((row) => row.itemID).sort((a, b) => a - b); // the moon row is no planet
  assert.deepEqual(eveJs.planetsInSystem(system).map((meta) => meta.planetID), expected);
  assert.deepEqual(eveJs.planetsInSystem(1), []);
  assert.deepEqual(eveJs.planetsInSystem(0), []);
});

test("storage pins' capacity and PI goods' volume: eve.js's type row, else eve.js's own numbers by pin and tier", () => {
  const plain = build();
  // The fake static data has no type rows: the fallback (eve.js's type data).
  assert.equal(plain.pinCapacity(2524), 500, "command center");
  assert.equal(plain.pinCapacity(2544), 10000, "launchpad");
  assert.equal(plain.pinCapacity(2848), 0, "an ECU stores nothing");
  assert.equal(plain.commodityVolume(fakes.P0.BASE_METALS), 0.005);
  assert.equal(plain.commodityVolume(fakes.P1.REACTIVE_METALS), 0.19);
  assert.equal(plain.commodityVolume(fakes.P2.MECHANICAL_PARTS), 0.75);
  assert.equal(plain.commodityVolume(fakes.P3.ROBOTICS), 3);
  assert.equal(plain.commodityVolume(fakes.P4.BROADCAST_NODE), 50);
  assert.equal(plain.commodityVolume(1), 0, "not a PI good");
  // eve.js's type row wins when there is one.
  const rows = { 2524: { capacity: 600 }, 2398: { volume: 0.38 } };
  const typed = build({ planetStaticData: { ...fakes.fakePlanetStaticData(), getType: (typeID) => rows[typeID] || null } });
  assert.equal(typed.pinCapacity(2524), 600);
  assert.equal(typed.pinCapacity(2544), 10000);
  assert.equal(typed.commodityVolume(2398), 0.38);
  assert.equal(typed.commodityVolume(fakes.P0.BASE_METALS), 0.005);
});

// #485 review 25: the member's wallet and the paid flag the caller saves next
// are two tables that reach disk apart. The charge is fenced to disk first; a
// fence that fails is "try again", and the retry's same key never charges twice.
test("a member charge is on disk before it is reported paid; a failed fence retries without charging twice", async () => {
  const wallet = fakes.fakeWallet({ balance: 1000 });
  const order = [];
  let fenceOk = false;
  const adjust = wallet.walletState.adjustCharacterBalanceAsync;
  wallet.walletState.adjustCharacterBalanceAsync = async (...args) => { order.push("charge"); return adjust(...args); };
  const eveJs = build({ walletState: wallet.walletState, walletsDurable: () => { order.push("fence"); return { success: fenceOk }; } });
  const first = await eveJs.chargeMember({ characterID: MEMBER, amount: 400, entryTypeID: 98, key: "k1" });
  assert.deepEqual(first, { success: false, ambiguous: true, errorMsg: "PI_CHARGE_NOT_DURABLE" });
  fenceOk = true;
  assert.deepEqual(await eveJs.chargeMember({ characterID: MEMBER, amount: 400, entryTypeID: 98, key: "k1" }), { success: true, data: { amount: 400 } });
  assert.deepEqual(order, ["charge", "fence", "charge", "fence"]);
  assert.equal(wallet.state.balance, 600, "charged once");
  // A refused charge needs no fence.
  order.length = 0;
  await eveJs.chargeMember({ characterID: MEMBER, amount: 4000, entryTypeID: 98, key: "k2" });
  assert.deepEqual(order, ["charge"]);
});
