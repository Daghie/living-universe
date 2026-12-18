"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");
const { createStaticDataAdapter } = require("../src/_secondary/playerCorporations/planner/staticDataAdapter");

const CORP = 98000001;
const HQ = 60003760;
const OTHER_STATION = 60008494;

function fakeWorld() {
  const contents = {
    // HQ office, read under officeID ...
    500: [
      { itemID: 1, typeID: 34, quantity: 1000, flagID: 115, singleton: 0, categoryID: 4 },
      { itemID: 700, typeID: 17366, quantity: 1, flagID: 116, singleton: 1, categoryID: 2 },
      { itemID: 2, typeID: 35, quantity: 5, flagID: 4, singleton: 0, categoryID: 4 }, // not a division
      { itemID: 3, typeID: 36, quantity: 10, flagID: 62, singleton: 0, categoryID: 4 }, // Corp Deliveries
    ],
    // ... officeFolderID ...
    501: [{ itemID: 801, typeID: 1500, quantity: 1, flagID: 117, singleton: 1, categoryID: 9 }],
    // ... and itemID (the same blueprint again: counted once)
    502: [{ itemID: 801, typeID: 1500, quantity: 1, flagID: 117, singleton: 1, categoryID: 9 }],
    // Warehouse container -> small container, two deep.
    700: [
      { itemID: 4, typeID: 35, quantity: 50, flagID: 0, singleton: 0, categoryID: 4 },
      { itemID: 701, typeID: 3465, quantity: 1, flagID: 0, singleton: 1, categoryID: 2 },
    ],
    701: [
      { itemID: 802, typeID: 1600, quantity: -2, flagID: 0, singleton: 2, categoryID: 9 },
      { itemID: 803, typeID: 1700, quantity: -2, flagID: 0, singleton: 2, categoryID: 9 },
      { itemID: 5, typeID: 36, quantity: 3, flagID: 0, singleton: 0, categoryID: 4, ownerID: 90000002 }, // a member's: not counted
      // A cycle back to the outer container is not followed.
      { itemID: 700, typeID: 17366, quantity: 1, flagID: 0, singleton: 1, categoryID: 2 },
    ],
    // An office at another station: never counted.
    600: [{ itemID: 6, typeID: 34, quantity: 999, flagID: 115, singleton: 0, categoryID: 4 }],
  };
  const stateCalls = [];
  const states = {
    801: { materialEfficiency: 10, timeEfficiency: 20, original: true, runsRemaining: -1, jobID: 77 },
    802: { materialEfficiency: 5, timeEfficiency: 4, original: false, runsRemaining: 7 },
  };
  const jobs = [
    { activityID: 1, blueprintTypeID: 1900, runs: 3, productTypeID: 900, stationID: HQ, status: 1 },
    { activityID: 1, blueprintTypeID: 1900, runs: 9, productTypeID: 900, stationID: OTHER_STATION, status: 1 },
    { jobID: 77, activityID: 5, blueprintTypeID: 1500, runs: 2, licensedRuns: 4, productTypeID: 1500, stationID: HQ, status: 1 },
    // Invention: 3 attempts rolled 2 copies at install; 1600 is the invented blueprint here.
    { jobID: 78, activityID: 8, blueprintTypeID: 1500, runs: 3, productTypeID: 1600, optionalTypeID: 0, inventionSuccessfulRuns: 2, stationID: HQ, status: 1 },
    { jobID: 79, activityID: 8, blueprintTypeID: 1500, runs: 5, productTypeID: 1600, inventionSuccessfulRuns: 5, stationID: OTHER_STATION, status: 1 },
    { activityID: 1, blueprintTypeID: 1500, runs: 4, productTypeID: 500, stationID: HQ, status: 0 }, // unsubmitted
    { activityID: 1, blueprintTypeID: 1900, runs: 1, productTypeID: 900, stationID: HQ, status: 2 }, // paused
    { activityID: 1, blueprintTypeID: 1500, runs: 2, productTypeID: 500, stationID: HQ, status: 3 }, // ready, not delivered
    { activityID: 1, blueprintTypeID: 1500, runs: 7, productTypeID: 500, stationID: 0, status: 1 }, // in a structure
  ];
  return {
    stateCalls,
    deps: {
      getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ, ceoID: 90000001 } : null),
      getCorporationOffices: () => [
        { stationID: HQ, officeID: 500, officeFolderID: 501, itemID: 502 },
        { stationID: OTHER_STATION, officeID: 600, officeFolderID: 601, itemID: 602 },
      ],
      listContainerItems: (ownerID, locationID, flagID) => {
        // Any owner: container contents can be mixed.
        assert.equal(ownerID, null);
        assert.equal(flagID, null);
        return contents[locationID] || [];
      },
      getBlueprintState: (itemID) => {
        stateCalls.push(itemID);
        return states[itemID] || null;
      },
      listJobsByOwner: (ownerID, includeCompleted) => {
        assert.equal(ownerID, CORP);
        assert.equal(includeCompleted, false);
        return jobs;
      },
      manufacturingOutputPerRun: (blueprintTypeID) => (blueprintTypeID === 1900 ? 100 : 1),
    },
  };
}

test("stock counts HQ divisions and Corp Deliveries, containers two deep, incoming HQ job output", () => {
  const world = fakeWorld();
  const inventionCalls = [];
  const stock = createCorpStock({ ...world.deps, inventionOutputRuns: (...args) => { inventionCalls.push(args); return 3; } }).read(CORP);
  assert.equal(stock.stationID, HQ);
  assert.equal(stock.note, null);
  assert.deepEqual(stock.items, {
    34: 1000, // the other station's 999 is not counted
    35: 50, // the 5 under flag 4 are not counted
    36: 10, // the member's 3 in the container are theirs
    17366: 1,
    3465: 1,
    900: 400, // (3 installed + 1 paused) runs x 100 per run, HQ only, manufacturing only
    500: 2, // the READY job's output, not yet delivered
  });
  const incoming = (typeID, runs, jobID) => ({ itemID: 0, typeID, isCopy: true, runs, materialEfficiency: 0, timeEfficiency: 0, inJob: false, incoming: true, jobID });
  assert.deepEqual(stock.blueprints, [
    // Copies running jobs at the HQ will deliver: 2 copies of 4 runs, 2 invented copies of 3 runs.
    incoming(1500, 4, 77), incoming(1500, 4, 77),
    incoming(1600, 3, 78), incoming(1600, 3, 78),
    { itemID: 801, typeID: 1500, isCopy: false, runs: -1, materialEfficiency: 10, timeEfficiency: 20, inJob: true },
    { itemID: 802, typeID: 1600, isCopy: true, runs: 7, materialEfficiency: 5, timeEfficiency: 4, inJob: false },
    // No state record: ME0/TE0, BPC runs unknown so 1.
    { itemID: 803, typeID: 1700, isCopy: true, runs: 1, materialEfficiency: 0, timeEfficiency: 0, inJob: false },
  ]);
  // On hand: the same without the running jobs' output.
  assert.deepEqual(stock.onHand, { 34: 1000, 35: 50, 36: 10, 17366: 1, 3465: 1 });
  // Per division: loose items straight in the office only (not the containers' contents).
  assert.deepEqual(stock.byFlag, { 62: { 36: 10 }, 115: { 34: 1000 }, 116: { 17366: 1 } });
  assert.deepEqual(inventionCalls, [[1500, 1600, 0]]);
  // Blueprint state is only read for blueprints.
  assert.deepEqual(world.stateCalls.sort(), [801, 802, 803]);
});

test("an assembled ship in the hangar counts as one hull; its fitted modules and cargo do not", () => {
  const contents = {
    500: [
      { itemID: 1, typeID: 34, quantity: 10, flagID: 115, singleton: 0, categoryID: 4 },
      { itemID: 710, typeID: 587, quantity: 1, flagID: 116, singleton: 1, categoryID: 6, ownerID: CORP },
    ],
    710: [
      { itemID: 711, typeID: 2048, quantity: 1, flagID: 11, singleton: 1, categoryID: 7, ownerID: CORP }, // fitted
      { itemID: 712, typeID: 34, quantity: 500, flagID: 5, singleton: 0, categoryID: 4, ownerID: CORP }, // cargo
    ],
  };
  const stock = createCorpStock({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ, ceoID: 90000001 } : null),
    getCorporationOffices: () => [{ stationID: HQ, officeID: 500, officeFolderID: 501, itemID: 502 }],
    listContainerItems: (ownerID, locationID) => contents[locationID] || [],
    getBlueprintState: () => null,
  }).read(CORP);
  assert.deepEqual(stock.items, { 34: 10, 587: 1 });
  assert.deepEqual(stock.onHand, { 34: 10, 587: 1 });
});

test("a structure office's running jobs count there (raw keeps stationID 0, facilityID the structure)", () => {
  const STRUCTURE = 1030000000001;
  const jobs = [
    { activityID: 1, blueprintTypeID: 1500, runs: 7, productTypeID: 500, stationID: 0, facilityID: STRUCTURE, status: 1 },
    { activityID: 1, blueprintTypeID: 1500, runs: 2, productTypeID: 500, stationID: HQ, facilityID: HQ, status: 1 },
  ];
  const deps = {
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ, ceoID: 90000001 } : null),
    getCorporationOffices: () => [
      { stationID: HQ, officeID: 500, officeFolderID: 501, itemID: 502 },
      { stationID: STRUCTURE, officeID: 900, officeFolderID: 901, itemID: 902 },
    ],
    listContainerItems: () => [],
    getBlueprintState: () => null,
    listJobsByOwner: () => jobs,
  };
  assert.deepEqual(createCorpStock(deps).read(CORP, STRUCTURE).items, { 500: 7 });
  assert.deepEqual(createCorpStock(deps).read(CORP).items, { 500: 2 });
});

test("kitOnHand: only the kit divisions, containers in them included", () => {
  const contents = {
    500: [
      { itemID: 1, typeID: 34, quantity: 10, flagID: 117, singleton: 0, categoryID: 4 }, // Assets
      { itemID: 2, typeID: 34, quantity: 7, flagID: 119, singleton: 0, categoryID: 4 }, // division 5, the CEO's
      { itemID: 3, typeID: 17366, quantity: 1, flagID: 118, singleton: 1, categoryID: 2 }, // a can in Consumables
    ],
    3: [{ itemID: 4, typeID: 35, quantity: 5, flagID: 0, singleton: 0, categoryID: 4 }],
  };
  const deps = {
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ, ceoID: 90000001 } : null),
    getCorporationOffices: () => [{ stationID: HQ, officeID: 500, officeFolderID: 501, itemID: 502 }],
    listContainerItems: (ownerID, locationID) => contents[locationID] || [],
    getBlueprintState: () => null,
  };
  const stock = createCorpStock({ ...deps, kitFlags: () => [117, 118] }).read(CORP);
  assert.deepEqual(stock.onHand, { 34: 17, 17366: 1, 35: 5 });
  assert.deepEqual(stock.kitOnHand, { 34: 10, 17366: 1, 35: 5 });
  assert.equal(createCorpStock(deps).read(CORP).kitOnHand, undefined, "no kit divisions given: none");
  assert.equal(createCorpStock({ ...deps, kitFlags: () => { throw new Error("not yet"); } }).read(CORP).kitOnHand, undefined);
});

test("read() names the kit division flags and the loose stacks per division (the Short row's other-hangar hint)", () => {
  const contents = {
    500: [
      { itemID: 1, typeID: 34, quantity: 10, flagID: 117, singleton: 0, categoryID: 4 },
      { itemID: 2, typeID: 34, quantity: 7, flagID: 115, singleton: 0, categoryID: 4 },
      { itemID: 3, typeID: 17366, quantity: 1, flagID: 118, singleton: 1, categoryID: 2 },
    ],
  };
  const deps = {
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ, ceoID: 90000001 } : null),
    getCorporationOffices: () => [{ stationID: HQ, officeID: 500, officeFolderID: 501, itemID: 502 }],
    listContainerItems: (ownerID, locationID) => contents[locationID] || [],
    getBlueprintState: () => null,
  };
  const stock = createCorpStock({ ...deps, kitFlags: () => [118, 117] }).read(CORP);
  assert.deepEqual(stock.kitFlags, [117, 118]);
  assert.deepEqual(stock.byFlag, { 117: { 34: 10 }, 115: { 34: 7 }, 118: { 17366: 1 } });
  assert.equal(createCorpStock(deps).read(CORP).kitFlags, undefined, "no kit divisions given: none");
});

test("blueprints installed in HQ jobs count as owned (eve.js moves them out of the hangar)", () => {
  const INSTALLED = 2003;
  const hangar = [
    { itemID: 1, typeID: 34, quantity: 10, flagID: 115, singleton: 0, categoryID: 4 },
    { itemID: 905, typeID: 2500, quantity: 1, flagID: 117, singleton: 1, categoryID: 9 },
  ];
  // EveJS keeps the state record while the item sits at locationID 2003.
  const states = {
    901: { itemID: 901, typeID: 2100, original: true, runsRemaining: -1, materialEfficiency: 10, timeEfficiency: 20, jobID: 11 },
    902: { itemID: 902, typeID: 2200, original: true, runsRemaining: -1, materialEfficiency: 4, timeEfficiency: 8, jobID: 12 },
    903: { itemID: 903, typeID: 2300, original: false, runsRemaining: 10, materialEfficiency: 2, timeEfficiency: 4, jobID: 13 },
    904: { itemID: 904, typeID: 2400, original: false, runsRemaining: 3, materialEfficiency: 0, timeEfficiency: 0, jobID: 14 },
    905: { itemID: 905, typeID: 2500, original: true, runsRemaining: -1, materialEfficiency: 0, timeEfficiency: 0, jobID: null },
    906: { itemID: 906, typeID: 2600, original: true, runsRemaining: -1, materialEfficiency: 0, timeEfficiency: 0, jobID: 16 },
    907: { itemID: 907, typeID: 2700, original: true, runsRemaining: -1, materialEfficiency: 6, timeEfficiency: 0, jobID: 17 },
    908: { itemID: 908, typeID: 2800, original: true, runsRemaining: -1, materialEfficiency: 0, timeEfficiency: 0, jobID: 18 },
  };
  const job = (jobID, activityID, blueprintID, extra) => ({
    jobID, activityID, blueprintID, blueprintTypeID: states[blueprintID].typeID, blueprintCopy: !states[blueprintID].original,
    blueprintLocationID: 500, blueprintLocationFlagID: 117, installedLocationID: INSTALLED,
    runs: 1, licensedRuns: 1, productTypeID: 1, stationID: HQ, status: 1, ...extra,
  });
  const jobs = [
    job(11, 5, 901, { runs: 2, licensedRuns: 5, productTypeID: 2100 }), // copying a BPO
    job(12, 1, 902, { runs: 4, productTypeID: 3200 }), // manufacturing from a BPO
    job(13, 1, 903, { runs: 4, productTypeID: 3300 }), // a 10-run copy, 4 used: 6 left after
    job(14, 1, 904, { runs: 3, productTypeID: 3400 }), // a copy the job uses up: not counted
    job(16, 4, 906, { status: 3 }), // ME research, finished, not yet delivered
    job(17, 3, 907, { status: 2 }), // TE research, paused
    job(18, 1, 908, { stationID: OTHER_STATION }), // at another station: not the HQ's
    job(19, 1, 905, {}), // already seen in the hangar: listed once
    { jobID: 20, activityID: 1, blueprintID: 999, blueprintTypeID: 2900, blueprintCopy: true, runs: 1, productTypeID: 1, stationID: HQ, status: 1 }, // a copy with no state: gone
  ];
  const stock = createCorpStock({
    getCorporationRecord: () => ({ stationID: HQ }),
    getCorporationOffices: () => [{ stationID: HQ, officeID: 500 }],
    listContainerItems: (ownerID, locationID) => (locationID === 500 ? hangar : []),
    getBlueprintState: (itemID) => states[itemID] || null,
    listJobsByOwner: () => jobs,
  }).read(CORP);
  const held = stock.blueprints.filter((entry) => entry.inJob);
  assert.deepEqual(held, [
    { itemID: 901, typeID: 2100, isCopy: false, runs: -1, materialEfficiency: 10, timeEfficiency: 20, inJob: true, jobID: 11 },
    { itemID: 902, typeID: 2200, isCopy: false, runs: -1, materialEfficiency: 4, timeEfficiency: 8, inJob: true, jobID: 12 },
    { itemID: 903, typeID: 2300, isCopy: true, runs: 6, materialEfficiency: 2, timeEfficiency: 4, inJob: true, jobID: 13 },
    { itemID: 906, typeID: 2600, isCopy: false, runs: -1, materialEfficiency: 0, timeEfficiency: 0, inJob: true, jobID: 16 },
    { itemID: 907, typeID: 2700, isCopy: false, runs: -1, materialEfficiency: 6, timeEfficiency: 0, inJob: true, jobID: 17 },
  ]);
  assert.equal(stock.blueprints.filter((entry) => entry.itemID === 905).length, 1);
  // The copying job's output is still listed as incoming copies.
  assert.equal(stock.blueprints.filter((entry) => entry.incoming && entry.typeID === 2100).length, 2);
});

// Stock of an HQ with an empty hangar and the given blueprint states and jobs.
function readJobStock(states, jobs) {
  return createCorpStock({
    getCorporationRecord: () => ({ stationID: HQ }),
    getCorporationOffices: () => [{ stationID: HQ, officeID: 500 }],
    listContainerItems: () => [],
    getBlueprintState: (itemID) => states[itemID] || null,
    listJobsByOwner: () => jobs,
  }).read(CORP);
}
function heldJob(jobID, blueprintID, extra) {
  return { jobID, activityID: 1, blueprintID, blueprintTypeID: 2100, blueprintCopy: false, runs: 1, licensedRuns: 1, productTypeID: 3100, stationID: HQ, status: 1, ...extra };
}

test("an in-job copy whose delivery is already applied keeps its runs, EveJS does not take them off twice", () => {
  const states = { 911: { itemID: 911, typeID: 2100, original: false, runsRemaining: 6, materialEfficiency: 2, timeEfficiency: 4, jobID: null, lastCompletedJobID: 31 } };
  const stock = readJobStock(states, [heldJob(31, 911, { blueprintCopy: true, runs: 4, status: 3 })]);
  assert.deepEqual(stock.blueprints, [
    { itemID: 911, typeID: 2100, isCopy: true, runs: 6, materialEfficiency: 2, timeEfficiency: 4, inJob: true, jobID: 31 },
  ]);
});

test("a blueprint whose state names another job is not listed by this job", () => {
  const states = { 912: { itemID: 912, typeID: 2100, original: true, runsRemaining: -1, materialEfficiency: 5, timeEfficiency: 0, jobID: 99 } };
  const stock = readJobStock(states, [heldJob(32, 912)]);
  assert.deepEqual(stock.blueprints, []);
});

test("an in-job original with no state record is listed from the job, a copy with none is not", () => {
  const stock = readJobStock({}, [
    heldJob(33, 913, { blueprintTypeID: 2150 }),
    heldJob(34, 914, { blueprintTypeID: 2160, blueprintCopy: true }),
  ]);
  assert.deepEqual(stock.blueprints, [
    { itemID: 913, typeID: 2150, isCopy: false, runs: -1, materialEfficiency: 0, timeEfficiency: 0, inJob: true, jobID: 33 },
  ]);
});

test("an in-job copy with unknown runs is listed with 1 run", () => {
  const states = { 915: { itemID: 915, typeID: 2100, original: false, runsRemaining: "unknown", materialEfficiency: 1, timeEfficiency: 2, jobID: 35 } };
  const stock = readJobStock(states, [heldJob(35, 915, { blueprintCopy: true, runs: 4 })]);
  assert.deepEqual(stock.blueprints, [
    { itemID: 915, typeID: 2100, isCopy: true, runs: 1, materialEfficiency: 1, timeEfficiency: 2, inJob: true, jobID: 35 },
  ]);
});

test("a plan sees a blueprint busy in a job as owned: no NO_BLUEPRINT", () => {
  const states = { 901: { itemID: 901, typeID: 2100, original: true, runsRemaining: -1, materialEfficiency: 10, timeEfficiency: 0, jobID: 11 } };
  const stock = createCorpStock({
    getCorporationRecord: () => ({ stationID: HQ }),
    getCorporationOffices: () => [{ stationID: HQ, officeID: 500 }],
    listContainerItems: () => [],
    getBlueprintState: (itemID) => states[itemID] || null,
    listJobsByOwner: () => [{ jobID: 11, activityID: 5, blueprintID: 901, blueprintTypeID: 2100, runs: 1, licensedRuns: 1, productTypeID: 2100, stationID: HQ, status: 1 }],
  }).read(CORP);
  const { buildPlan } = require("../src/_secondary/playerCorporations/planner/planner");
  const staticData = {
    getBlueprintForProduct: (typeID) => (typeID === 3100
      ? { blueprintTypeID: 2100, activities: { manufacturing: { time: 60, products: [{ typeID: 3100, quantity: 1 }], materials: [{ typeID: 34, quantity: 10 }], skills: [] } } }
      : null),
    getType: (typeID) => ({ typeID, name: `type ${typeID}` }),
    isMineral: () => false,
    isInventedBlueprint: () => false,
    outOfScopeReason: () => null,
  };
  const plan = buildPlan({ goal: { kind: "manufacture", typeID: 3100, quantity: 1 }, stock, members: [], staticData });
  const codes = JSON.stringify(plan);
  // The recipe is found (the busy BPO is the node's blueprint) ...
  assert.match(codes, /"itemID":901/);
  // ... and nothing says the corp lacks it.
  assert.doesNotMatch(codes, /NO_BLUEPRINT/);
});

test("no HQ or no office there is a note, not an error", () => {
  const world = fakeWorld();
  const none = createCorpStock(world.deps).read(12345);
  assert.deepEqual(none.items, {});
  assert.match(none.note, /no headquarters/);
  const officeless = createCorpStock({ ...world.deps, getCorporationOffices: () => [], listJobsByOwner: () => [] }).read(CORP);
  assert.match(officeless.note, /no office/);
});

test("the static data adapter classifies types and indexes invention and reactions once", () => {
  let listed = 0;
  const definitions = [
    { blueprintTypeID: 1500, productTypeID: 500, activities: { manufacturing: { products: [{ typeID: 500, quantity: 1 }] }, invention: { products: [{ typeID: 1510, quantity: 1, probability: 0.3 }] } } },
    { blueprintTypeID: 1900, productTypeID: 900, activities: { manufacturing: { products: [{ typeID: 900, quantity: 100 }] } } },
    { blueprintTypeID: 4600, productTypeID: 0, activities: { reaction: { products: [{ typeID: 16670, quantity: 200 }] } } },
  ];
  const types = {
    34: { name: "Tritanium", groupID: 18, categoryID: 4 },
    2393: { name: "Bacteria", groupID: 1, categoryID: 42 },
    30375: { name: "Fullerite", groupID: 711, categoryID: 4 },
    16634: { name: "Atmospheric Gases", groupID: 427, categoryID: 4 },
    16670: { name: "Crystalline Carbonide", groupID: 429, categoryID: 4 },
    500: { name: "Plate", groupID: 1, categoryID: 17 },
  };
  const data = createStaticDataAdapter({
    getBlueprintDefinitionByProductTypeID: (typeID) => definitions.find((entry) => entry.productTypeID === typeID) || null,
    listBlueprintDefinitions: () => { listed += 1; return definitions; },
    resolveItemByTypeID: (typeID) => types[typeID] || null,
  });
  assert.equal(data.isMineral(34), true);
  assert.equal(data.isMineral(500), false);
  // PI phase 3: planetary goods are no longer out of scope; PI pilots make them.
  assert.equal(data.outOfScopeReason(2393), null);
  assert.equal(data.isPiGood(2393), true);
  assert.equal(data.isPiGood(500), false);
  assert.equal(data.outOfScopeReason(30375), "gas");
  assert.equal(data.outOfScopeReason(16634), "moon");
  assert.equal(data.outOfScopeReason(16670), "reaction");
  assert.equal(data.outOfScopeReason(500), null);
  assert.equal(data.isInventedBlueprint(1510), true);
  assert.equal(data.isInventedBlueprint(1500), false);
  assert.equal(data.getBlueprintForProduct(500).blueprintTypeID, 1500);
  assert.deepEqual(data.getType(34), { typeID: 34, name: "Tritanium", groupID: 18, categoryID: 4 });
  assert.equal(data.getType(1), null);
  assert.equal(data.manufacturingOutputPerRun(1900, 900), 100);
  assert.equal(listed, 1);
});
