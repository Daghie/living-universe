"use strict";

// A pilot's base and its PI colonies over several trips: the real placement,
// PI planning, picker, colonies, pickups and member ledger over fake eve.js
// modules. The trip puts an explorer in an industrial (a hull of no class);
// its base must not shift to the HQ, and a colony already paid must not be
// rebuilt (each rebuild is another setup fee).

const assert = require("node:assert/strict");
const test = require("node:test");

const { createBasePlacement } = require("../src/_secondary/playerCorporations/centers/basePlacement");
const { createHullClasses } = require("../src/_secondary/playerCorporations/centers/hullClasses");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createPiPlanning } = require("../src/_secondary/playerCorporations/pi/piPlanning");
const { createPiRates } = require("../src/_secondary/playerCorporations/pi/piRates");
const { PICKUP_EVERY_MS } = require("../src/_secondary/playerCorporations/pi/colonies");
const fakes = require("./helpers/playerCorp/piFakes");
const piWorld = require("./helpers/playerCorp/piPickupWorld");

const { CORP, MEMBER, BARREN, SYSTEM, BASE_STATION, BASE_SYSTEM, HULL, PI_SHIP_TYPE, TABLE, TRIP, STEP, DAY } = piWorld;
const HQ_STATION = 60900099;
const HQ_SYSTEM = 30900010;
const HQ_PLANETS_SYSTEM = 30900011;
const GUARD = 90000002;
// The HQ's area holds planets of its own; the base's area holds SYSTEM's.
const PLANETS = [...fakes.PLANETS,
  { kind: "planet", itemID: 40900011, solarSystemID: HQ_PLANETS_SYSTEM, typeID: fakes.PLANET_TYPE.BARREN, security: 0.9, itemName: "Other I" },
];
const NEAR = { [BASE_SYSTEM]: SYSTEM, [HQ_SYSTEM]: HQ_PLANETS_SYSTEM };
const GROUPS = { 1: "Frigate", 2: "Battleship", [PI_SHIP_TYPE]: "Hauler" };

const center = (stationID, solarSystemID, security, extra = {}) => ({
  key: String(stationID), stationID, solarSystemID, stationName: `Station ${stationID}`, systemName: `System ${solarSystemID}`,
  security, roles: ["combat"], radius: 1, guards: 0, isHQ: false, lost: false, decommissioned: false, ...extra,
});

// holdsBase: whether placement knows the pilot is on a PI trip.
function corp({ holdsBase = true } = {}) {
  const w = piWorld.world({ planets: PLANETS });
  const pilot = {
    characterID: MEMBER, corporationID: CORP, careerRole: "explorer", state: "active", homeStationID: BASE_STATION, homeSystemID: BASE_SYSTEM,
    hangar: [{ hullID: "own", typeID: 1 }, { hullID: HULL, typeID: PI_SHIP_TYPE }], activeHullID: "own",
  };
  // A combat pilot lives at the base, so explorers do too.
  const guard = { ...pilot, characterID: GUARD, careerRole: "combat", hangar: [{ hullID: "own", typeID: 2 }] };
  const centers = {
    of: () => ({
      hqStationID: HQ_STATION,
      centers: [center(HQ_STATION, HQ_SYSTEM, 0.9, { isHQ: true }), center(BASE_STATION, BASE_SYSTEM, 0.3)],
      floors: { combat: { frigate: 0, battleship: 0 }, mining: { industrial_command: 0 } },
    }),
  };
  const state = { areaDown: false };
  const rates = createPiRates({ eveJs: w.eveJs });
  const c = { w, pilot, state };
  // Everything in memory, over the saved records.
  c.boot = () => {
    const ledger = createMemberLedger({ repo: w.repo, table: TABLE, now: () => w.clock.now });
    c.placement = createBasePlacement({
      centers,
      listMembers: () => [pilot, guard].map((member) => ({ ...member })),
      hullClasses: createHullClasses({ groupNameOf: (typeID) => GROUPS[typeID] }),
      systemsWithin: (systemID) => (NEAR[systemID] ? [{ systemID: NEAR[systemID], jumps: 1 }] : []),
      securityOf: () => 0.5,
      home: { resolve: () => ({ stationID: HQ_STATION, solarSystemID: HQ_SYSTEM }) },
      ...(holdsBase ? { onTrip: (member) => { const held = ledger.holder(member.corporationID, member.characterID); return Boolean(held && held.kind === "pi"); } } : {}),
      repo: w.repo, table: TABLE, now: () => w.clock.now,
    });
    c.planning = createPiPlanning({
      eveJs: w.eveJs, rates, colonies: w.colonies, repo: w.repo, table: TABLE,
      workAreaOf: () => {
        if (state.areaDown) throw new Error("centers unreadable");
        return c.placement.workAreaOf(pilot);
      },
      areaSystems: (area) => c.placement.areaSystems(area),
      floorOf: () => 0,
      busy: (corporationID, characterID, planetID) => (ledger.holder(corporationID, characterID) || {}).ref === `pi:${characterID}:${planetID}`,
      now: () => w.clock.now,
    });
    w.options.ledger = ledger;
    w.restart();
  };
  w.options.readMembers = () => [{ ...w.member, activeHullID: pilot.activeHullID }];
  w.options.setActiveHull = (memberID, hullID, expected) => {
    if (expected === undefined || pilot.activeHullID === expected) pilot.activeHullID = hullID;
    return { success: true };
  };
  c.boot();
  const seen = new Set();
  c.bases = seen;
  // A minute of the server: placement, the plans' pick, the pickups.
  c.pass = async () => {
    w.clock.now += STEP;
    c.placement.refresh(CORP);
    seen.add(c.placement.baseOf(pilot).stationID);
    c.planning.begin(CORP, [{ memberID: MEMBER, name: "Pilot One", piStep: 1, skills: { 2505: 5 } }, { memberID: GUARD, skills: {} }]).finish({});
    await w.pickups.tick(CORP);
  };
  c.run = async (ms) => {
    for (const end = w.clock.now + ms; w.clock.now < end;) await c.pass();
  };
  c.setups = () => w.wallet.calls.filter((call) => call.options.entryTypeID === 98).length;
  c.colonies = () => w.colonies.list(CORP).map((record) => [record.planetID, record.installedAt]);
  return c;
}
const ROUND_TRIP = TRIP * 2 + 5 * STEP;

test("a PI trip keeps the pilot's base: over several trips the colony is set up once", async () => {
  const c = corp();
  await c.pass();
  const built = c.colonies();
  assert.equal(c.w.colonies.list(CORP)[0].solarSystemID, SYSTEM);
  assert.equal(c.pilot.activeHullID, HULL, "the setup trip is under way");
  await c.run(ROUND_TRIP);
  assert.equal(c.pilot.activeHullID, "own");
  for (let week = 0; week < 3; week += 1) {
    c.w.clock.now += PICKUP_EVERY_MS;
    await c.pass();
    assert.equal(c.pilot.activeHullID, HULL);
    await c.run(ROUND_TRIP);
    assert.equal(c.pilot.activeHullID, "own");
  }
  assert.deepEqual([...c.bases], [BASE_STATION]);
  assert.deepEqual(c.colonies(), built);
  assert.equal(c.setups(), 1);
  assert.equal(c.w.goods().length, 3);
});

test("a restart in the middle of a PI trip: the base and the colony stay", async () => {
  const c = corp();
  await c.pass();
  const built = c.colonies();
  for (let minute = 0; minute < ROUND_TRIP / STEP; minute += 1) {
    c.boot();
    await c.pass();
  }
  assert.equal(c.pilot.activeHullID, "own");
  assert.deepEqual([[...c.bases], c.colonies(), c.setups()], [[BASE_STATION], built, 1]);
});

test("a base that shifts anyway, for any number of trips, with restarts: a paid colony is never rebuilt", async () => {
  const c = corp({ holdsBase: false });
  await c.pass();
  const built = c.colonies();
  await c.run(ROUND_TRIP);
  for (let week = 0; week < 3; week += 1) {
    c.w.clock.now += PICKUP_EVERY_MS;
    await c.pass();
    c.boot();
    await c.pass();
    assert.equal(c.placement.baseOf(c.pilot).stationID, HQ_STATION, "the base shifts for the trip");
    await c.run(ROUND_TRIP);
    c.boot();
    assert.equal(c.placement.baseOf(c.pilot).stationID, BASE_STATION);
  }
  assert.deepEqual(c.colonies(), built);
  assert.deepEqual(new Set(c.w.wallet.charges().map(([key]) => key).filter((key) => key.startsWith("pi-setup:"))).size, 1);
  assert.equal(c.setups(), 1);
  assert.equal(c.w.goods().length, 3, "and it was picked up every week");
});

test("a work area that cannot be read: nothing is dropped or installed until it can", async () => {
  const c = corp();
  await c.pass();
  await c.run(ROUND_TRIP);
  const built = c.colonies();
  c.state.areaDown = true;
  await c.run(10 * STEP);
  c.w.clock.now += 30 * DAY;
  c.state.areaDown = false;
  await c.pass();
  assert.deepEqual([c.colonies(), c.setups()], [built, 1]);
  assert.equal(built[0][0], BARREN);
});
