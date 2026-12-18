"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { createPiEveJs } = require("../src/_secondary/playerCorporations/pi/piEveJs");
const { createPiRates } = require("../src/_secondary/playerCorporations/pi/piRates");
const { createPiColonies } = require("../src/_secondary/playerCorporations/pi/colonies");
const { createPlanetPicker, STICKY_MS } = require("../src/_secondary/playerCorporations/pi/planetPicker");
const fakes = require("./helpers/playerCorp/piFakes");

const { P0, P1, P3, P4, PLANET_TYPE } = fakes;
const CORP = 98000001;
const PILOT = 90000001;
const PILOT_B = 90000002;
const SYSTEM = 30900001;
const GAS_SYSTEM = 30900002;
const BARREN = 40900001;
const T0 = Date.UTC(2026, 10, 12, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const TABLE = "dynamicCorpPi";

// A second system with only a gas planet, and a high-tech pin for gas, so the
// P4 rule (Barren or Temperate only) is the picker's and not the fakes'.
const GAS_ONLY = { kind: "planet", itemID: 40900009, solarSystemID: GAS_SYSTEM, typeID: PLANET_TYPE.GAS, security: 0.9, itemName: "Gas I" };
const GAS_HIGH_TECH = 2999;

function world({ busy = null } = {}) {
  const clock = { now: T0 };
  const base = fakes.fakePlanetStaticData();
  const planetStaticData = {
    ...base,
    getCPUAndPowerForPinType: (typeID) => (typeID === GAS_HIGH_TECH ? base.getCPUAndPowerForPinType(2475) : base.getCPUAndPowerForPinType(typeID)),
    listPITypeInfos: () => [...base.listPITypeInfos(), { typeID: GAS_HIGH_TECH, planetRestrictionTypeID: PLANET_TYPE.GAS, pinEntityType: "process", processorTier: "highTech", published: true }],
    getSchematicsByOutputTypeID: (typeID) => base.getSchematicsByOutputTypeID(typeID)
      .map((schematic) => ({ ...schematic, pinTypeIDs: [...schematic.pinTypeIDs, GAS_HIGH_TECH] })),
  };
  const eveJs = createPiEveJs({
    planetRuntimeStore: fakes.fakePlanetRuntimeStore().store,
    planetStaticData,
    referenceData: fakes.fakeReferenceData([...fakes.PLANETS, GAS_ONLY]),
  });
  const rates = createPiRates({ eveJs });
  const repo = fakes.memoryRepo();
  const colonies = createPiColonies({ repo, table: TABLE, eveJs, rates, now: () => clock.now });
  const picker = createPlanetPicker({ eveJs, rates, colonies, repo, table: TABLE, busy, now: () => clock.now });
  const patch = (record, fields) => repo.write(TABLE, `/piColonies/${CORP}/${record.characterID}/${record.planetID}`, { ...record, ...fields });
  const payAll = () => colonies.list(CORP).forEach((record) => patch(record, { setupPaid: true, setupPaidAt: T0, lastPickupAt: T0 }));
  return { clock, repo, eveJs, rates, colonies, picker, patch, payAll };
}

const pilot = (extra = {}) => ({
  characterID: PILOT, name: "Test Pilot", ccLevel: 5, planetCount: 2, systems: [{ systemID: SYSTEM, jumps: 0 }], ...extra,
});
const row = (typeID, target, have = 0) => ({ typeID, target, have });

test("a short good goes to the planet that makes it; a free planet then makes a P1 good", () => {
  const { picker, colonies, rates } = world();
  const result = picker.pick({ corporationID: CORP, pilots: [pilot()], targets: [row(P1.REACTIVE_METALS, 100)] });
  const reactive = rates.rateFor({ planetID: BARREN, product: P1.REACTIVE_METALS, ccLevel: 5 });
  assert.equal(result.planets.length, 2);
  assert.deepEqual([result.planets[0].planetID, result.planets[0].product, result.planets[0].change], [BARREN, P1.REACTIVE_METALS, "new"]);
  assert.equal(result.planets[0].perWeek, reactive.perWeek);
  assert.equal(result.planets[0].kind, "extraction");
  // One week of the colony covers 100: nothing is short, so the second planet is a P1 surplus.
  assert.ok(reactive.perWeek >= 100);
  assert.notEqual(result.planets[1].planetID, BARREN);
  assert.ok([P1.WATER, P1.PRECIOUS_METALS, P1.REACTIVE_METALS].includes(result.planets[1].product));
  // The colonies are on record, setup unpaid until the first pickup.
  assert.equal(colonies.list(CORP, PILOT).length, 2);
  assert.equal(result.planets[0].setupPaid, false);
});

test("planet count limits a pilot; level 0 command center fits nothing", () => {
  const { picker, colonies } = world();
  const one = picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1 })], targets: [row(P1.WATER, 100000000)] });
  assert.equal(one.planets.length, 1);
  assert.equal(colonies.list(CORP).length, 1);
  assert.equal(picker.canMake({ ccLevel: 0, systems: [{ systemID: SYSTEM, jumps: 0 }], product: P1.WATER }), false);
  assert.equal(picker.canMake({ ccLevel: 3, systems: [{ systemID: SYSTEM, jumps: 0 }], product: P1.WATER }), true);
  const level0 = picker.pick({ corporationID: CORP + 1, pilots: [pilot({ ccLevel: 0 })], targets: [row(P1.WATER, 100)] });
  assert.deepEqual(level0.planets, []);
});

test("a short good takes more planets until its week of output covers it", () => {
  const { picker, rates } = world();
  const water = rates.rateFor({ planetID: BARREN, product: P1.WATER, ccLevel: 5 });
  const result = picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 3 })], targets: [row(P1.WATER, water.perWeek * 2 + 1)] });
  assert.deepEqual(result.planets.map((planet) => planet.product), [P1.WATER, P1.WATER, P1.WATER]);
  assert.equal(new Set(result.planets.map((planet) => planet.planetID)).size, 3, "one colony per planet");
});

test("systems outside the pilot's work area are never used", () => {
  const { picker } = world();
  const result = picker.pick({ corporationID: CORP, pilots: [pilot({ systems: [] })], targets: [row(P1.WATER, 100)] });
  assert.deepEqual(result.planets, []);
  assert.equal(picker.canMake({ ccLevel: 5, systems: [], product: P1.WATER }), false);
});

test("a P4 only on Barren or Temperate; a P3 factory prefers the system of the pilot's colony", () => {
  const { picker } = world();
  const gasOnly = [{ systemID: GAS_SYSTEM, jumps: 0 }];
  assert.equal(picker.canMake({ ccLevel: 5, systems: gasOnly, product: P4.BROADCAST_NODE }), false, "gas has a high-tech pin here, still no P4");
  assert.equal(picker.canMake({ ccLevel: 5, systems: gasOnly, product: P3.ROBOTICS }), true, "P3 may be made on gas");
  assert.equal(picker.canMake({ ccLevel: 5, systems: [{ systemID: SYSTEM, jumps: 0 }], product: P4.BROADCAST_NODE }), true);
  // Gas system first by jumps, but the colony is in SYSTEM: the factory goes there.
  const result = picker.pick({
    corporationID: CORP,
    pilots: [pilot({ planetCount: 2, systems: [{ systemID: GAS_SYSTEM, jumps: 0 }, { systemID: SYSTEM, jumps: 1 }] })],
    targets: [row(P1.REACTIVE_METALS, 100000000), row(P3.ROBOTICS, 100000000)],
  });
  const [first, second] = result.planets;
  assert.equal(first.product, P1.REACTIVE_METALS);
  assert.equal(second.product, P3.ROBOTICS);
  assert.equal(second.kind, "factory");
  assert.equal(second.solarSystemID, first.solarSystemID, "factory in the same system as the extraction colony");
});

test("sticky: a colony keeps its good until the good was above target for 14 days, then moves only to a good that is short", () => {
  const { picker, clock, colonies, repo } = world();
  const area = pilot({ planetCount: 1 });
  const first = picker.pick({ corporationID: CORP, pilots: [area], targets: [row(P1.REACTIVE_METALS, 100)] });
  assert.equal(first.planets[0].product, P1.REACTIVE_METALS);
  const original = colonies.list(CORP, PILOT)[0];
  // Above target from here on (have 1000 against 100).
  const above = [row(P1.REACTIVE_METALS, 100, 1000), row(P1.WATER, 500, 0)];
  clock.now = T0 + DAY;
  const day1 = picker.pick({ corporationID: CORP, pilots: [area], targets: above });
  assert.deepEqual(day1.planets.map((planet) => [planet.product, planet.change]), [[P1.REACTIVE_METALS, "kept"]]);
  assert.ok(repo.root[TABLE].piPicks[CORP].aboveSince[P1.REACTIVE_METALS], "the date is kept");
  clock.now = T0 + DAY + STICKY_MS - 1;
  assert.equal(picker.pick({ corporationID: CORP, pilots: [area], targets: above }).planets[0].product, P1.REACTIVE_METALS, "one ms short of 14 days");
  // 14 days above target and water is short: the colony changes.
  clock.now = T0 + DAY + STICKY_MS;
  const moved = picker.pick({ corporationID: CORP, pilots: [area], targets: above });
  assert.deepEqual(moved.planets.map((planet) => [planet.product, planet.change]), [[P1.WATER, "moved"]]);
  assert.equal(colonies.list(CORP, PILOT).length, 1);
  // Same planet: the paid setup stays with it.
  assert.equal(moved.planets[0].planetID, original.planetID);
});

test("sticky: above target for 14 days but nothing else short: the colony stays", () => {
  const { picker, clock } = world();
  const area = pilot({ planetCount: 1 });
  picker.pick({ corporationID: CORP, pilots: [area], targets: [row(P1.REACTIVE_METALS, 100)] });
  const targets = [row(P1.REACTIVE_METALS, 100, 1000)];
  picker.pick({ corporationID: CORP, pilots: [area], targets });
  clock.now = T0 + 30 * DAY;
  const later = picker.pick({ corporationID: CORP, pilots: [area], targets });
  assert.deepEqual(later.planets.map((planet) => [planet.product, planet.change]), [[P1.REACTIVE_METALS, "kept"]]);
});

test("the above-target date resets when the good falls short again", () => {
  const { picker, clock } = world();
  const area = pilot({ planetCount: 1 });
  const above = [row(P1.REACTIVE_METALS, 100, 1000), row(P1.WATER, 500)];
  picker.pick({ corporationID: CORP, pilots: [area], targets: [row(P1.REACTIVE_METALS, 100)] });
  picker.pick({ corporationID: CORP, pilots: [area], targets: above });
  clock.now = T0 + 10 * DAY;
  picker.pick({ corporationID: CORP, pilots: [area], targets: [row(P1.REACTIVE_METALS, 100, 10), row(P1.WATER, 500)] });
  clock.now = T0 + 20 * DAY;
  const result = picker.pick({ corporationID: CORP, pilots: [area], targets: above });
  assert.equal(result.planets[0].product, P1.REACTIVE_METALS, "counting restarted at day 20");
  clock.now = T0 + 20 * DAY + STICKY_MS;
  assert.equal(picker.pick({ corporationID: CORP, pilots: [area], targets: above }).planets[0].product, P1.WATER);
});

test("unpaid colonies of a pilot that lost its skills, or outside the area, are dropped", () => {
  const { picker, colonies } = world();
  picker.pick({ corporationID: CORP, pilots: [pilot({ characterID: PILOT }), pilot({ characterID: PILOT_B })], targets: [row(P1.WATER, 100000000)] });
  assert.equal(colonies.list(CORP).length, 4);
  // PILOT_B is no longer a PI pilot; PILOT may run only one planet now.
  const result = picker.pick({ corporationID: CORP, pilots: [pilot({ characterID: PILOT, planetCount: 1 })], members: [PILOT, PILOT_B], targets: [row(P1.WATER, 100000000)] });
  assert.equal(colonies.list(CORP, PILOT_B).length, 0);
  assert.equal(colonies.list(CORP, PILOT).length, 1);
  assert.deepEqual(result.dropped.map((entry) => entry.reason).sort(), ["more planets than skills allow", "not a PI pilot", "not a PI pilot"]);
  const away = picker.pick({ corporationID: CORP, pilots: [pilot({ characterID: PILOT, planetCount: 1, systems: [{ systemID: GAS_SYSTEM, jumps: 0 }] })], targets: [row(P1.WATER, 100)] });
  assert.ok(away.dropped.some((entry) => entry.reason === "outside the work area"));
  assert.equal(away.planets.length, 1);
  assert.equal(away.planets[0].solarSystemID, GAS_SYSTEM);
});

test("a command center level change re-samples the colony and keeps the setup", () => {
  const { picker, colonies } = world();
  picker.pick({ corporationID: CORP, pilots: [pilot({ ccLevel: 2, planetCount: 1 })], targets: [row(P1.REACTIVE_METALS, 100)] });
  const before = colonies.list(CORP, PILOT)[0];
  const result = picker.pick({ corporationID: CORP, pilots: [pilot({ ccLevel: 5, planetCount: 1 })], targets: [row(P1.REACTIVE_METALS, 100)] });
  const after = colonies.list(CORP, PILOT)[0];
  assert.equal(before.ccLevel, 2);
  assert.equal(after.ccLevel, 5);
  assert.equal(after.planetID, before.planetID);
  assert.equal(result.planets[0].ccLevel, 5);
});

test("P0 base metals are a valid product on a barren planet; unknown goods are skipped", () => {
  const { picker } = world();
  const result = picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1 })], targets: [row(123456789, 100), row(P0.BASE_METALS, 1000000)] });
  assert.equal(result.planets[0].product, P0.BASE_METALS);
});

test("a paid colony's upgrade waiting for its fee is planned as made and not asked again", () => {
  const { picker, colonies, repo } = world();
  picker.pick({ corporationID: CORP, pilots: [pilot({ ccLevel: 3, planetCount: 1 })], targets: [row(P1.REACTIVE_METALS, 100)] });
  const [record] = colonies.list(CORP, PILOT);
  repo.write(TABLE, `/piColonies/${CORP}/${PILOT}/${record.planetID}`, { ...record, setupPaid: true, setupPaidAt: T0, lastPickupAt: T0 });
  const first = picker.pick({ corporationID: CORP, pilots: [pilot({ ccLevel: 5, planetCount: 1 })], targets: [row(P1.REACTIVE_METALS, 100)] });
  const pending = colonies.get(CORP, PILOT, record.planetID).pendingChange;
  assert.equal(colonies.get(CORP, PILOT, record.planetID).ccLevel, 3, "the old setup runs until the fee is paid");
  assert.equal(pending.ccLevel, 5);
  assert.deepEqual([first.planets[0].ccLevel, first.planets[0].product], [5, P1.REACTIVE_METALS]);
  const again = picker.pick({ corporationID: CORP, pilots: [pilot({ ccLevel: 5, planetCount: 1 })], targets: [row(P1.REACTIVE_METALS, 100)] });
  assert.equal(again.planets[0].ccLevel, 5);
  assert.equal(colonies.get(CORP, PILOT, record.planetID).pendingChange.key, pending.key);
  // The pilot back at level 3: the waiting upgrade is dropped.
  picker.pick({ corporationID: CORP, pilots: [pilot({ ccLevel: 3, planetCount: 1 })], targets: [row(P1.REACTIVE_METALS, 100)] });
  assert.equal(colonies.get(CORP, PILOT, record.planetID).pendingChange, null);
});

// ---- a paid colony is permanent ---------------------------------------

const HIGH = [row(P1.WATER, 100000000)];
const AWAY = [{ systemID: GAS_SYSTEM, jumps: 0 }];
const keysOf = (w) => w.colonies.list(CORP).map((record) => `${record.characterID}:${record.planetID}:${record.installedAt}`).sort();

test("paid: outside the area, over the planet count or no longer a PI pilot, a member's colonies stay and nothing replaces them", () => {
  const w = world();
  w.picker.pick({ corporationID: CORP, pilots: [pilot(), pilot({ characterID: PILOT_B })], targets: HIGH });
  w.payAll();
  const before = keysOf(w);
  assert.equal(before.length, 4);
  for (const pilots of [
    [pilot({ systems: AWAY }), pilot({ characterID: PILOT_B })],
    [pilot({ planetCount: 1 }), pilot({ characterID: PILOT_B, planetCount: 0 })],
    [pilot()],
    [pilot({ systems: AWAY, ccLevel: 2 }), pilot({ characterID: PILOT_B })],
  ]) {
    for (let round = 0; round < 3; round += 1) {
      w.clock.now += 10 * DAY;
      const result = w.picker.pick({ corporationID: CORP, pilots, members: [PILOT, PILOT_B], targets: HIGH });
      assert.deepEqual(result.dropped, []);
      assert.deepEqual(keysOf(w), before);
    }
  }
  assert.ok(w.colonies.list(CORP).every((record) => record.ccLevel === 5 && !record.pendingChange), "a colony outside the area is not changed either");
  // They count: with two of three planets used, one more is installed in the new area.
  const more = w.picker.pick({ corporationID: CORP, pilots: [pilot({ systems: AWAY, planetCount: 3 }), pilot({ characterID: PILOT_B })], members: [PILOT, PILOT_B], targets: HIGH });
  assert.deepEqual(more.planets.filter((planet) => planet.change === "new").map((planet) => planet.solarSystemID), [GAS_SYSTEM]);
});

test("paid: a rate that fails or says nothing keeps the colony, at what its record makes", () => {
  const w = world();
  w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1 })], targets: HIGH });
  w.payAll();
  const before = keysOf(w);
  const perHour = w.colonies.list(CORP)[0].perHour;
  for (const rateFor of [() => { throw new Error("down"); }, () => null, () => ({ reason: "PI_NO_RESOURCE", perHour: 0 })]) {
    const broken = createPlanetPicker({ eveJs: w.eveJs, rates: { rateFor }, colonies: w.colonies, repo: w.repo, table: TABLE, now: () => w.clock.now });
    const result = broken.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1 })], members: [PILOT], targets: HIGH });
    assert.deepEqual([result.dropped, keysOf(w)], [[], before]);
    assert.equal(result.planets[0].perWeek, Math.floor(perHour * 168));
  }
});

test("a member who left the corp loses its colonies at once; a roster that is not known keeps them", () => {
  const w = world();
  w.picker.pick({ corporationID: CORP, pilots: [pilot(), pilot({ characterID: PILOT_B })], targets: HIGH });
  w.payAll();
  for (const members of [null, []]) assert.deepEqual(w.picker.pick({ corporationID: CORP, pilots: [pilot()], members, targets: HIGH }).dropped, []);
  const left = w.picker.pick({ corporationID: CORP, pilots: [pilot()], members: [PILOT], targets: HIGH });
  assert.deepEqual(left.dropped.map((entry) => [entry.characterID, entry.reason]), [[PILOT_B, "left the corp"], [PILOT_B, "left the corp"]]);
  assert.equal(w.colonies.list(CORP, PILOT).length, 2);
});

test("an area that is not known keeps every colony, paid or not, and installs nothing", () => {
  const w = world();
  w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 2 })], targets: HIGH });
  w.patch(w.colonies.list(CORP)[0], { setupPaid: true, setupPaidAt: T0, lastPickupAt: T0 });
  const before = keysOf(w);
  for (const planetCount of [1, 5]) {
    const result = w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount, ccLevel: 2, systems: [] })], members: [PILOT], targets: HIGH });
    assert.deepEqual([result.dropped, keysOf(w), result.planets.length], [[], before, 2]);
  }
  assert.ok(w.colonies.list(CORP).every((record) => record.ccLevel === 5));
});

test("unpaid: a fee or a trip under way keeps the colony; a fee refused for want of ISK does not", () => {
  const held = new Set();
  const w = world({ busy: (corpID, characterID, planetID) => held.has(`${corpID}:${characterID}:${planetID}`) });
  const pickAway = () => w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1, systems: AWAY })], members: [PILOT], targets: HIGH });
  w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1 })], targets: HIGH });
  const [record] = w.colonies.list(CORP);
  held.add(`${CORP}:${PILOT}:${record.planetID}`);
  assert.deepEqual(pickAway().dropped, [], "its pilot is held for it");
  held.clear();
  w.patch(record, { setupFee: { total: 100 }, setupError: "WALLET_TIMEOUT" });
  assert.deepEqual(pickAway().dropped, [], "the fee may have been taken");
  w.patch(record, { setupFee: { total: 100 }, setupError: "PI_SETUP_NO_FUNDS" });
  assert.deepEqual(pickAway().dropped.map((entry) => entry.reason), ["outside the work area"]);
});

test("paid: above target for 14 days the good changes on the same planet only, and stays when that planet makes nothing short", () => {
  const w = world();
  const only = pilot({ planetCount: 1 });
  w.picker.pick({ corporationID: CORP, pilots: [only], targets: [row(P1.REACTIVE_METALS, 100)] });
  w.payAll();
  const [built] = w.colonies.list(CORP);
  const late = (world2, area, targets) => {
    world2.picker.pick({ corporationID: CORP, pilots: [area], members: [PILOT], targets });
    world2.clock.now += STICKY_MS;
    return world2.picker.pick({ corporationID: CORP, pilots: [area], members: [PILOT], targets });
  };
  const changed = late(w, only, [row(P1.REACTIVE_METALS, 100, 100000), row(P1.WATER, 100000000)]);
  assert.deepEqual(changed.planets.map((planet) => [planet.planetID, planet.product, planet.change]), [[built.planetID, P1.WATER, "moved"]]);
  assert.deepEqual(keysOf(w), [`${PILOT}:${built.planetID}:${built.installedAt}`]);
  // A gas planet has no base metals: its water colony stays, though a barren planet in the area makes what is short.
  const gas = world();
  gas.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1, systems: AWAY })], targets: [row(P1.WATER, 100)] });
  gas.payAll();
  const stays = late(gas, pilot({ planetCount: 1, systems: [...AWAY, { systemID: SYSTEM, jumps: 1 }] }),
    [row(P1.WATER, 100, 100000), row(P1.REACTIVE_METALS, 100000000)]);
  assert.deepEqual([stays.dropped, stays.planets.map((planet) => [planet.planetID, planet.product, planet.change])], [[], [[GAS_ONLY.itemID, P1.WATER, "kept"]]]);
});

test("a removal the colonies refuse keeps the colony: it counts, nothing replaces it and it is not reported dropped", () => {
  const w = world();
  w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 2 })], members: [PILOT], targets: HIGH });
  const before = keysOf(w);
  let removes = 0;
  const colonies = { ...w.colonies, remove: () => { removes += 1; return false; } };
  const refusing = createPlanetPicker({ eveJs: w.eveJs, rates: w.rates, colonies, repo: w.repo, table: TABLE, now: () => w.clock.now });
  for (const extra of [{ systems: AWAY }, { planetCount: 1 }]) {
    const result = refusing.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 2, ...extra })], members: [PILOT], targets: HIGH });
    assert.deepEqual([result.dropped, keysOf(w), result.planets.length], [[], before, 2]);
  }
  assert.ok(removes >= 2);
  const left = refusing.pick({ corporationID: CORP, pilots: [pilot({ characterID: PILOT_B, planetCount: 0 })], members: [PILOT_B], targets: HIGH });
  assert.deepEqual(left.dropped, [], "a member who left: tried again next pass");
});

test("a move to another planet whose old colony cannot be removed is undone", () => {
  const w = world();
  w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1, systems: AWAY })], targets: [row(P1.WATER, 100)] });
  const before = keysOf(w);
  const [old] = w.colonies.list(CORP);
  const colonies = { ...w.colonies, remove: (corpID, characterID, planetID) => (planetID === old.planetID ? false : w.colonies.remove(corpID, characterID, planetID)) };
  const refusing = createPlanetPicker({ eveJs: w.eveJs, rates: w.rates, colonies, repo: w.repo, table: TABLE, now: () => w.clock.now });
  const both = pilot({ planetCount: 1, systems: [...AWAY, { systemID: SYSTEM, jumps: 1 }] });
  const targets = [row(P1.WATER, 100, 100000), row(P1.REACTIVE_METALS, 100000000)];
  refusing.pick({ corporationID: CORP, pilots: [both], members: [PILOT], targets });
  w.clock.now += STICKY_MS;
  const result = refusing.pick({ corporationID: CORP, pilots: [both], members: [PILOT], targets });
  assert.deepEqual([result.dropped, keysOf(w), result.planets.map((planet) => planet.change)], [[], before, ["kept"]]);
});

test("a colony that gets no pickup counts against the planet count, not as output: its good is short again for a free planet", () => {
  const w = world();
  const water = w.rates.rateFor({ planetID: BARREN, product: P1.WATER, ccLevel: 5 });
  const targets = [row(P1.WATER, Math.floor(water.perWeek / 2))];
  w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1 })], targets });
  w.payAll();
  const [old] = w.colonies.list(CORP);
  assert.equal(old.product, P1.WATER);
  const idle = (who, record) => record.planetID === old.planetID;
  const full = w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 1 })], members: [PILOT], targets, idle });
  assert.deepEqual(full.planets.map((planet) => [planet.planetID, planet.idle]), [[old.planetID, true]]);
  const more = w.picker.pick({ corporationID: CORP, pilots: [pilot({ planetCount: 2 })], members: [PILOT], targets, idle });
  assert.deepEqual(more.planets.map((planet) => [planet.product, planet.change]), [[P1.WATER, "kept"], [P1.WATER, "new"]]);
  assert.notEqual(more.planets[1].planetID, old.planetID);
});
