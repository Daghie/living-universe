"use strict";

require("./helpers/testEnv")();

// Operation centers step 11a: industry hubs, the station a batch is built at
// (playerCorporations/jobs/jobBoard with `stations`), what each station used
// (playerCorporations/jobs/industryUse) and where industrialists live
// (playerCorporations/centers/industryPlacement, playerCorporations/centers/basePlacement).

const test = require("node:test");
const assert = require("node:assert/strict");

const { industryHubs, hasRemoteHub } = require("../src/_secondary/playerCorporations/centers/industryHubs");
const { deriveBoard } = require("../src/_secondary/playerCorporations/jobs/jobBoard");
const { createIndustryUse, INDUSTRY_USE_WINDOW_MS } = require("../src/_secondary/playerCorporations/jobs/industryUse");
const { placeBuilders } = require("../src/_secondary/playerCorporations/centers/industryPlacement");
const { createBasePlacement } = require("../src/_secondary/playerCorporations/centers/basePlacement");
const { createCorpStock } = require("../src/_secondary/playerCorporations/planner/corpStock");

const CORP = 98000001;
const HQ = 60000001;
const HUB_A = 60000002;
const HUB_B = 60000003;
const PLATE = 500;
const PLATE_BP = 1500;
const TRIT = 34;

// ---- hubs ----

function fakeCenters(list) {
  return { of: () => ({ centers: list, floors: {} }) };
}
const row = (stationID, extra = {}) => ({
  key: extra.isHQ ? "hq" : String(stationID), stationID, officeID: stationID + 1000, solarSystemID: stationID % 100, stationName: `Station ${stationID}`,
  isHQ: false, roles: [], lost: false, decommissioned: false, ...extra,
});
const hqRow = (roles) => row(HQ, { isHQ: true, roles });

test("hubs: with no center set for the role the HQ is the hub, with its office", () => {
  const centers = fakeCenters([hqRow([]), row(HUB_A, { roles: ["mining"] })]);
  const hubs = industryHubs(centers, CORP, "manufacturing");
  assert.deepEqual(hubs.map((hub) => [hub.stationID, hub.officeID, hub.isHQ]), [[HQ, HQ + 1000, true]]);
  assert.equal(hasRemoteHub(centers, CORP), false);
  // The same with the default HQ roles and nothing else set.
  const plain = fakeCenters([hqRow(["mining", "combat", "manufacturing", "research"])]);
  assert.deepEqual(industryHubs(plain, CORP, "research").map((hub) => hub.stationID), [HQ]);
  assert.equal(hasRemoteHub(plain, CORP), false);
});

test("hubs: a usable center with the role is a hub, next to the HQ while the HQ keeps the role; lost and decommissioned ones are skipped", () => {
  const centers = fakeCenters([
    hqRow(["manufacturing"]),
    row(HUB_B, { roles: ["manufacturing", "research"] }),
    row(HUB_A, { roles: ["manufacturing"], decommissioned: true }),
    row(60000009, { roles: ["manufacturing"], lost: true, officeID: null }),
  ]);
  assert.deepEqual(industryHubs(centers, CORP, "manufacturing").map((hub) => hub.stationID), [HQ, HUB_B]);
  assert.deepEqual(industryHubs(centers, CORP, "research").map((hub) => hub.stationID), [HUB_B]);
  assert.equal(hasRemoteHub(centers, CORP), true);
  // Every center with the role unusable: back to the HQ.
  const gone = fakeCenters([hqRow([]), row(HUB_A, { roles: ["research"], decommissioned: true })]);
  assert.deepEqual(industryHubs(gone, CORP, "research").map((hub) => [hub.stationID, hub.isHQ]), [[HQ, true]]);
  assert.deepEqual(industryHubs(null, CORP, "research"), []);
  assert.deepEqual(industryHubs(centers, CORP, "mining"), []);
});

// ---- which station builds a batch ----

const RECIPE = { materials: [{ typeID: TRIT, quantity: 100 }], skills: [] };
const staticData = {
  getBlueprintForProduct: (typeID) => (typeID === PLATE ? { blueprintTypeID: PLATE_BP, activities: { manufacturing: RECIPE } } : null),
  isMineral: () => false,
};
const plans = (runs = 1) => [{
  goalID: "g1", goalName: "Plates", source: "project", bill: [],
  tree: { typeID: PLATE, name: "Plate", runs, blueprint: { typeID: PLATE_BP, isCopy: false, me: 0 }, children: [] },
}];
const bpo = (itemID, extra = {}) => ({ itemID, typeID: PLATE_BP, isCopy: false, runs: -1, materialEfficiency: 0, timeEfficiency: 0, inJob: false, ...extra });
const at = (stationID, onHand, blueprints) => ({ stationID, onHand, blueprints });

function board(stations, extra = {}) {
  return deriveBoard({ plans: plans(), staticData, stations, manufacturing: stations.map((station) => station.stationID), research: [], ...extra });
}

test("batch station: the hub with the lowest job cost wins", () => {
  const result = board([at(HQ, { [TRIT]: 100 }, [bpo(1)]), at(HUB_A, { [TRIT]: 100 }, [bpo(2)]), at(HUB_B, { [TRIT]: 100 }, [bpo(3)])], {
    cost: (stationID) => ({ [HQ]: 300, [HUB_A]: 100, [HUB_B]: 200 }[stationID]),
  });
  const [job] = result.jobs;
  assert.equal(job.stationID, HUB_A);
  assert.equal(job.status, "ready");
  assert.equal(job.blueprint.itemID, 2);
  assert.deepEqual(result.stations, { [job.key]: HUB_A });
});

test("batch station: equal costs go to the hub holding most of the inputs, then the HQ, then the lowest station ID", () => {
  const equal = () => 100;
  const byInputs = board([at(HQ, { [TRIT]: 20 }, [bpo(1)]), at(HUB_A, { [TRIT]: 60 }, [bpo(2)]), at(HUB_B, { [TRIT]: 40 }, [bpo(3)])], { cost: equal });
  assert.equal(byInputs.jobs[0].stationID, HUB_A);
  assert.equal(byInputs.jobs[0].status, "waiting", "60 of 100 on hand there: still short");
  const sameInputs = board([at(HQ, { [TRIT]: 100 }, [bpo(1)]), at(HUB_B, { [TRIT]: 100 }, [bpo(3)]), at(HUB_A, { [TRIT]: 100 }, [bpo(2)])], { cost: equal, manufacturing: [HQ, HUB_A, HUB_B] });
  assert.equal(sameInputs.jobs[0].stationID, HQ, "the HQ comes first in the callers' order");
  const noHq = board([at(HQ, {}, []), at(HUB_B, { [TRIT]: 100 }, [bpo(3)]), at(HUB_A, { [TRIT]: 100 }, [bpo(2)])], { cost: equal, manufacturing: [HUB_A, HUB_B] });
  assert.equal(noHq.jobs[0].stationID, HUB_A, "lowest station ID");
});

test("batch station: a hub with no quote makes the costs equal", () => {
  const result = board([at(HQ, { [TRIT]: 100 }, [bpo(1)]), at(HUB_A, { [TRIT]: 10 }, [bpo(2)])], { cost: (stationID) => (stationID === HUB_A ? 1 : null) });
  assert.equal(result.jobs[0].stationID, HQ, "inputs decide, the one known cost is not compared");
  const thrown = board([at(HQ, { [TRIT]: 100 }, [bpo(1)]), at(HUB_A, { [TRIT]: 10 }, [bpo(2)])], { cost: () => { throw new Error("no quote"); } });
  assert.equal(thrown.jobs[0].stationID, HQ);
});

test("batch station: the blueprint must sit at the station; a batch is ready on its station's stock alone", () => {
  const onlyThere = board([at(HQ, { [TRIT]: 100 }, []), at(HUB_A, { [TRIT]: 100 }, [bpo(2)])], { cost: (stationID) => (stationID === HQ ? 1 : 500) });
  assert.equal(onlyThere.jobs[0].stationID, HUB_A, "cheaper at the HQ, but the blueprint is at the hub");
  assert.equal(onlyThere.jobs[0].status, "ready");
  const shortThere = board([at(HQ, { [TRIT]: 100 }, []), at(HUB_A, {}, [bpo(2)])]);
  assert.equal(shortThere.jobs[0].stationID, HUB_A);
  assert.equal(shortThere.jobs[0].status, "waiting");
  assert.deepEqual(shortThere.jobs[0].waitingFor, [{ typeID: TRIT, short: 100 }], "the HQ's stock does not count at the hub");
  const nowhere = board([at(HQ, { [TRIT]: 100 }, []), at(HUB_A, { [TRIT]: 100 }, [])]);
  assert.equal(nowhere.jobs[0].reason, "no blueprint");
});

test("batch station: kept with the batch between refreshes, chosen again only when that hub is no longer a hub", () => {
  const stations = [at(HQ, { [TRIT]: 100 }, [bpo(1)]), at(HUB_A, { [TRIT]: 100 }, [bpo(2)])];
  const first = board(stations, { cost: (stationID) => (stationID === HUB_A ? 100 : 200) });
  const key = first.jobs[0].key;
  assert.equal(first.jobs[0].stationID, HUB_A);
  // The HQ gets cheaper: the batch stays where it was chosen.
  const kept = board(stations, { choices: first.stations, cost: (stationID) => (stationID === HUB_A ? 300 : 100) });
  assert.equal(kept.jobs[0].stationID, HUB_A);
  // The hub's blueprint is busy, not gone: still kept (the batch waits).
  const busy = board([stations[0], at(HUB_A, { [TRIT]: 100 }, [bpo(2, { inJob: true })])], { choices: first.stations, cost: () => 100 });
  assert.equal(busy.jobs[0].stationID, HUB_A);
  assert.equal(busy.jobs[0].status, "waiting");
  // The hub stops being a hub: chosen again.
  const gone = board(stations, { choices: { [key]: HUB_A }, manufacturing: [HQ], cost: () => 100 });
  assert.equal(gone.jobs[0].stationID, HQ);
  // Its blueprint left: chosen again too.
  const moved = board([stations[0], at(HUB_A, { [TRIT]: 100 }, [])], { choices: { [key]: HUB_A }, cost: () => 100 });
  assert.equal(moved.jobs[0].stationID, HQ);
});

test("batch station: a claim holds its inputs at its own station", () => {
  const stations = [at(HQ, { [TRIT]: 100 }, [bpo(1)]), at(HUB_A, { [TRIT]: 100 }, [bpo(2)])];
  const claim = { key: "x/1#0", nodeKey: "x/1", typeID: 7, runs: 1, blueprintItemID: 2, items: { [TRIT]: 100 }, memberID: 9, stationID: HUB_A };
  const result = board(stations, { reservations: [claim] });
  assert.equal(result.jobs[0].stationID, HQ, "the hub's stock and blueprint are held");
  assert.equal(result.jobs[0].status, "ready");
  assert.deepEqual(result.claimed.map((entry) => [entry.key, entry.stationID]), [["x/1#0", HUB_A]]);
});

test("batch station: without stations the board is as it was", () => {
  const result = deriveBoard({ plans: plans(), staticData, onHand: { [TRIT]: 100 }, blueprints: [bpo(1)] });
  assert.equal(result.jobs[0].stationID, undefined);
  assert.equal(result.stations, undefined);
  assert.equal(result.jobs[0].status, "ready");
});

// ---- copying and invention at research hubs ----

const T1_BP = 1700;
const T2_BP = 1800;
const DATACORE = 9001;

function sciencePlans(activity) {
  if (activity === "copy") {
    return [{ goalID: "g1", goalName: "T2", source: "project", bill: [], tree: { typeID: PLATE, name: "Plate", runs: 2, activity: "copy", licensedRuns: 1, productTypeID: PLATE, blueprint: null, children: [] } }];
  }
  return [{
    goalID: "g1", goalName: "T2", source: "project", bill: [],
    tree: { typeID: T2_BP, name: "T2 blueprint", runs: 1, activity: "invention", productTypeID: 600, blueprint: { typeID: T1_BP }, materials: [{ typeID: DATACORE, quantity: 1 }], skills: [], children: [] },
  }];
}

test("copy: runs at the research hub whose station offers copying, with the original there", () => {
  const offers = (stationID, activityID) => stationID === HUB_A && activityID === 5;
  const result = deriveBoard({
    plans: sciencePlans("copy").map((plan) => ({ ...plan, tree: { ...plan.tree, typeID: T1_BP } })),
    staticData,
    stations: [at(HQ, {}, [{ ...bpo(1), typeID: T1_BP }]), at(HUB_A, {}, [{ ...bpo(2), typeID: T1_BP }])],
    manufacturing: [HQ],
    research: [HQ, HUB_A],
    offers,
  });
  const [job] = result.jobs;
  assert.equal(job.kind, "copy");
  assert.equal(job.stationID, HUB_A);
  assert.equal(job.blueprint.itemID, 2);
  // No hub offers it: the batch still names a station (the worker reports the missing lab there).
  const none = deriveBoard({
    plans: sciencePlans("copy").map((plan) => ({ ...plan, tree: { ...plan.tree, typeID: T1_BP } })),
    staticData,
    stations: [at(HQ, {}, [{ ...bpo(1), typeID: T1_BP }]), at(HUB_A, {}, [])],
    manufacturing: [HQ],
    research: [HQ, HUB_A],
    offers: () => false,
  });
  assert.equal(none.jobs[0].stationID, HQ);
});

test("invention: runs at the research hub that offers it and holds a copy and the datacores", () => {
  const copy = (itemID, extra = {}) => ({ itemID, typeID: T1_BP, isCopy: true, runs: 10, materialEfficiency: 0, timeEfficiency: 0, inJob: false, ...extra });
  const result = deriveBoard({
    plans: sciencePlans("invention"),
    staticData,
    stations: [at(HQ, { [DATACORE]: 5 }, [copy(11)]), at(HUB_A, { [DATACORE]: 5 }, [copy(12)])],
    manufacturing: [HQ],
    research: [HQ, HUB_A],
    offers: (stationID, activityID) => stationID === HUB_A && activityID === 8,
  });
  const [job] = result.jobs;
  assert.equal(job.kind, "invention");
  assert.equal(job.stationID, HUB_A);
  assert.equal(job.blueprint.itemID, 12);
  assert.equal(job.status, "ready");
});

test("invention: the decryptor is taken on the stock of the batch's own station", () => {
  const DECRYPTOR = 9002;
  const copy = (itemID) => ({ itemID, typeID: T1_BP, isCopy: true, runs: 10, materialEfficiency: 0, timeEfficiency: 0, inJob: false });
  const plans = sciencePlans("invention").map((plan) => ({ ...plan, tree: { ...plan.tree, decryptor: DECRYPTOR } }));
  // The decryptor sits at the HQ only; the batch goes to the hub that offers invention.
  const result = deriveBoard({
    plans,
    staticData,
    stations: [at(HQ, { [DATACORE]: 5, [DECRYPTOR]: 5 }, [copy(11)]), at(HUB_A, { [DATACORE]: 5 }, [copy(12)])],
    manufacturing: [HQ],
    research: [HQ, HUB_A],
    offers: (stationID, activityID) => stationID === HUB_A && activityID === 8,
  });
  const [job] = result.jobs;
  assert.equal(job.stationID, HUB_A);
  assert.equal(job.decryptorTypeID, undefined);
  assert.equal(job.status, "ready");
  // And the other way: only the hub holds it, so the batch there takes it.
  const there = deriveBoard({
    plans,
    staticData,
    stations: [at(HQ, { [DATACORE]: 5 }, [copy(11)]), at(HUB_A, { [DATACORE]: 5, [DECRYPTOR]: 5 }, [copy(12)])],
    manufacturing: [HQ],
    research: [HQ, HUB_A],
    offers: (stationID, activityID) => stationID === HUB_A && activityID === 8,
  });
  assert.equal(there.jobs[0].stationID, HUB_A);
  assert.equal(there.jobs[0].decryptorTypeID, DECRYPTOR);
  assert.equal(there.jobs[0].status, "ready");
});

test("batch keys: a held key (an installed claim's) is never given to a new batch, built from copies, invented or copied", () => {
  // A T2 item built only from copies (the fromCopies path): copy 21 sits at the HQ, 22 at the hub.
  const T2 = 700;
  const T2_COPY_BP = 1700;
  const t2Data = {
    getBlueprintForProduct: (typeID) => (typeID === T2 ? { blueprintTypeID: T2_COPY_BP, activities: { manufacturing: RECIPE } } : null),
    isMineral: () => false,
  };
  const t2Plans = [{ goalID: "g2", goalName: "T2", source: "project", bill: [],
    tree: { typeID: T2, name: "T2 item", runs: 1, blueprint: { typeID: T2_COPY_BP, isCopy: true, me: 2 }, children: [] } }];
  const bpc = (itemID) => ({ itemID, typeID: T2_COPY_BP, isCopy: true, runs: 1, materialEfficiency: 2, timeEfficiency: 4, inJob: false });
  const t2 = deriveBoard({
    plans: t2Plans, staticData: t2Data,
    stations: [at(HQ, { [TRIT]: 100 }, []), at(HUB_A, { [TRIT]: 100 }, [bpc(22)])],
    manufacturing: [HQ, HUB_A], research: [],
    // g2/700#0 was installed at the HQ: no longer a reservation the board holds stock for, but its key is held.
    reservations: [], heldKeys: ["g2/700#0"],
  });
  assert.deepEqual(t2.jobs.map((job) => [job.key, job.stationID, job.status]), [["g2/700#1", HUB_A, "ready"]]);
  assert.deepEqual(Object.keys(t2.stations), ["g2/700#1"]);
  // A held key past the claims' count is skipped too, and the batches stay distinct.
  const gaps = deriveBoard({
    plans: plans(3), staticData, stations: [at(HQ, { [TRIT]: 300 }, [bpo(1), bpo(2), bpo(3)])], manufacturing: [HQ], research: [],
    reservations: [{ key: "g1/500#0", nodeKey: "g1/500", typeID: PLATE, runs: 1, items: {}, memberID: 9 }], heldKeys: ["g1/500#0", "g1/500#1", "g1/500#3"],
  });
  assert.deepEqual(gaps.jobs.map((job) => job.key), ["g1/500#2", "g1/500#4"]);
  // Invention and copying the same way.
  const copy = (itemID) => ({ itemID, typeID: T1_BP, isCopy: true, runs: 10, materialEfficiency: 0, timeEfficiency: 0, inJob: false });
  const invent = deriveBoard({
    plans: sciencePlans("invention"), staticData, stations: [at(HQ, { [DATACORE]: 5 }, [copy(11)])], manufacturing: [HQ], research: [HQ],
    heldKeys: ["g1/1800#0"],
  });
  assert.deepEqual(invent.jobs.map((job) => job.key), ["g1/1800#1"]);
  const copied = deriveBoard({
    plans: sciencePlans("copy").map((plan) => ({ ...plan, tree: { ...plan.tree, typeID: T1_BP } })),
    staticData, stations: [at(HQ, {}, [{ ...bpo(1), typeID: T1_BP }])], manufacturing: [HQ], research: [HQ],
    heldKeys: ["g1/1700#0"],
  });
  assert.deepEqual(copied.jobs.map((job) => job.key), ["g1/1700#1"]);
  // A kept station choice for a held key is never handed to the batch that would have reused it.
  const kept = deriveBoard({
    plans: plans(1), staticData, stations: [at(HQ, { [TRIT]: 100 }, [bpo(1)]), at(HUB_A, { [TRIT]: 100 }, [bpo(2)])],
    manufacturing: [HQ, HUB_A], research: [], cost: (stationID) => (stationID === HQ ? 1 : 2),
    choices: { "g1/500#0": HUB_A }, heldKeys: ["g1/500#0"],
  });
  assert.deepEqual(kept.jobs.map((job) => [job.key, job.stationID]), [["g1/500#1", HQ]]);
});

// ---- the stock of one station ----

test("corpStock.read(corp, stationID) reads that station's office, the HQ's with none", () => {
  const offices = [
    { stationID: HQ, officeID: 500, officeFolderID: 501, itemID: 502 },
    { stationID: HUB_A, officeID: 600, officeFolderID: 601, itemID: 602 },
  ];
  const place = {
    500: [{ itemID: 1, typeID: TRIT, quantity: 10, flagID: 115, singleton: 0, categoryID: 4 }],
    600: [{ itemID: 2, typeID: TRIT, quantity: 77, flagID: 115, singleton: 0, categoryID: 4 }, { itemID: 3, typeID: PLATE_BP, quantity: 1, flagID: 116, singleton: 1, categoryID: 9 }],
  };
  const stock = createCorpStock({
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ }),
    getCorporationOffices: () => offices,
    listContainerItems: (ownerID, locationID) => place[locationID] || [],
    getBlueprintState: () => null,
    log: { warn() {} },
  });
  assert.deepEqual(stock.read(CORP).items, { [TRIT]: 10 });
  const hub = stock.read(CORP, HUB_A);
  assert.deepEqual(hub.items, { [TRIT]: 77 });
  assert.equal(hub.stationID, HUB_A);
  assert.deepEqual(hub.byFlag, { 115: { [TRIT]: 77 } });
  assert.deepEqual(hub.blueprints.map((entry) => entry.itemID), [3]);
  assert.match(stock.read(CORP, 60000099).note, /no office/);
});

// ---- use per station ----

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

test("use: each installed job's materials count for its station, once, for seven days", () => {
  const repo = memRepo();
  const clock = { t: 1_700_000_000_000 };
  const use = createIndustryUse({ repo, now: () => clock.t });
  assert.equal(use.record(CORP, { key: "job:900", stationID: HUB_A, items: { [TRIT]: 300, 35: 50 } }), true);
  assert.equal(use.record(CORP, { key: "job:900", stationID: HUB_A, items: { [TRIT]: 300, 35: 50 } }), false, "the same job is not counted twice");
  assert.equal(use.record(CORP, { key: "job:901", stationID: HQ, items: { [TRIT]: 100 } }), true);
  assert.equal(use.record(CORP, { key: "job:902", stationID: 0, items: { [TRIT]: 100 } }), false, "no station, no record");
  assert.equal(use.record(CORP, { key: "job:903", stationID: HUB_A, items: {} }), false);
  clock.t += 3 * 24 * 3600 * 1000;
  assert.equal(use.record(CORP, { key: "job:904", stationID: HUB_A, items: { [TRIT]: 200 } }), true);
  assert.deepEqual(use.targetsByStation(CORP), {
    [HUB_A]: [{ typeID: 34, quantity: 500 }, { typeID: 35, quantity: 50 }],
    [HQ]: [{ typeID: 34, quantity: 100 }],
  });
  clock.t += INDUSTRY_USE_WINDOW_MS - 3 * 24 * 3600 * 1000 + 1;
  assert.deepEqual(use.targetsByStation(CORP), { [HUB_A]: [{ typeID: 34, quantity: 200 }] }, "the first week's use is dropped");
  assert.equal(repo.rows[`/industryUse/${CORP}/job%3A900`], undefined);
});

// ---- where industrialists live ----

const hubRow = (stationID, extra = {}) => ({ key: stationID === HQ ? "hq" : String(stationID), stationID, solarSystemID: stationID % 100, stationName: `Station ${stationID}`, isHQ: stationID === HQ, manufacturing: true, research: false, ...extra });
const builder = (characterID, extra = {}) => ({ characterID, corporationID: CORP, careerRole: "industrialist", state: "active", homeStationID: HQ, ...extra });
const stationsOf = (assignments) => Object.fromEntries(Object.entries(assignments).map(([id, entry]) => [id, entry.stationID]));

test("industrialists: spread over the hubs in proportion to the open batches, one at least for each hub with work", () => {
  const hubs = [hubRow(HQ), hubRow(HUB_A)];
  const members = [1, 2, 3, 4].map((id) => builder(id));
  const split = placeBuilders({ members, hubs, work: { [HQ]: 1, [HUB_A]: 3 } });
  assert.deepEqual(Object.values(stationsOf(split)).sort(), [HQ, HUB_A, HUB_A, HUB_A]);
  const lopsided = placeBuilders({ members: members.slice(0, 3), hubs, work: { [HQ]: 1, [HUB_A]: 10 } });
  assert.deepEqual(Object.values(stationsOf(lopsided)).sort(), [HQ, HUB_A, HUB_A], "the small hub still gets one");
  const fewer = placeBuilders({ members: [builder(1)], hubs: [...hubs, hubRow(HUB_B)], work: { [HQ]: 2, [HUB_A]: 5, [HUB_B]: 1 } });
  assert.equal(fewer[1].stationID, HUB_A, "one builder: the busiest hub");
  assert.equal(fewer[1].careerRole, "industrialist");
  assert.equal(fewer[1].reason, "Builds at Station 60000002");
  const research = placeBuilders({ members: [builder(1)], hubs: [hubRow(HQ, { manufacturing: false }), hubRow(HUB_A, { manufacturing: false, research: true })], work: { [HUB_A]: 1 } });
  assert.equal(research[1].reason, "Researches at Station 60000002");
});

test("industrialists: sticky, and a hub with no work gets none", () => {
  const hubs = [hubRow(HQ), hubRow(HUB_A)];
  const members = [1, 2, 3].map((id) => builder(id));
  const first = placeBuilders({ members, hubs, work: { [HQ]: 1, [HUB_A]: 2 } });
  // The same split again, with the members in another order and one more batch at the HQ side.
  const again = placeBuilders({ members: [...members].reverse(), hubs, work: { [HQ]: 1, [HUB_A]: 2 }, previous: first });
  assert.deepEqual(stationsOf(again), stationsOf(first));
  // Work only at the hub: everyone goes there.
  const moved = placeBuilders({ members, hubs, work: { [HUB_A]: 4 }, previous: first });
  assert.deepEqual(Object.values(stationsOf(moved)), [HUB_A, HUB_A, HUB_A]);
  // No work at all: nobody is moved.
  const idle = placeBuilders({ members, hubs, work: {}, previous: first });
  assert.deepEqual(stationsOf(idle), stationsOf(first));
  const fresh = placeBuilders({ members: [builder(7, { homeStationID: HUB_A }), builder(8)], hubs, work: {} });
  assert.deepEqual(stationsOf(fresh), { 7: HUB_A, 8: HQ }, "each stays where it lives when that is a hub");
});

test("industrialists: haulers are not placed, and nobody is while every hub is the HQ", () => {
  const hubs = [hubRow(HQ), hubRow(HUB_A)];
  const result = placeBuilders({ members: [builder(1), builder(2, { subOccupation: "hauler" }), { characterID: 3, careerRole: "miner", state: "active" }], hubs, work: { [HUB_A]: 1 } });
  assert.deepEqual(Object.keys(result), ["1"]);
  assert.deepEqual(placeBuilders({ members: [builder(1)], hubs: [hubRow(HQ)], work: { [HQ]: 3 } }), {});
});

test("industrialists: a hub's minimum comes first, even with no work, and the rest follow the open batches", () => {
  const hubs = [hubRow(HQ), hubRow(HUB_A), hubRow(HUB_B)];
  const members = [1, 2, 3, 4, 5].map((id) => builder(id));
  // No batches anywhere: the minimum alone moves idle builders.
  const idle = placeBuilders({ members, hubs, work: {}, minimums: { [HUB_B]: 3 } });
  assert.deepEqual(stationsOf(idle), { 1: HUB_B, 2: HUB_B, 3: HUB_B, 4: HQ, 5: HQ }, "three at the minimum, the rest stay home");
  // Minimum first, then the leftover follows the work.
  const worked = placeBuilders({ members, hubs, work: { [HUB_A]: 10 }, minimums: { [HUB_B]: 2 } });
  assert.deepEqual(stationsOf(worked), { 1: HUB_B, 2: HUB_B, 3: HUB_A, 4: HUB_A, 5: HUB_A });
});

test("industrialists: the minimum beats sticky, and the leftover keeps its hub", () => {
  const hubs = [hubRow(HQ), hubRow(HUB_A), hubRow(HUB_B)];
  const members = [1, 2, 3, 4, 5, 6].map((id) => builder(id));
  const first = placeBuilders({ members, hubs, work: { [HUB_A]: 4, [HQ]: 2 } });
  assert.deepEqual(stationsOf(first), { 1: HQ, 2: HQ, 3: HUB_A, 4: HUB_A, 5: HUB_A, 6: HUB_A });
  const pinned = placeBuilders({ members, hubs, work: { [HUB_A]: 4, [HQ]: 2 }, minimums: { [HUB_B]: 3 }, previous: first });
  assert.deepEqual(stationsOf(pinned), { 1: HUB_B, 2: HUB_B, 3: HUB_B, 4: HUB_A, 5: HUB_A, 6: HUB_A },
    "the three at the minimum move; the rest keep their hubs");
});

test("industrialists: fewer builders than a minimum fills it with what exists, and a hauler is never used", () => {
  const hubs = [hubRow(HQ), hubRow(HUB_B)];
  const short = placeBuilders({ members: [builder(1)], hubs, work: {}, minimums: { [HUB_B]: 3 } });
  assert.deepEqual(stationsOf(short), { 1: HUB_B }, "the one builder goes; the summary reports the rest short");
  const haulers = placeBuilders({ members: [builder(1, { subOccupation: "hauler", homeStationID: HUB_B }), builder(2)], hubs, work: {}, minimums: { [HUB_B]: 1 } });
  assert.deepEqual(stationsOf(haulers), { 2: HUB_B }, "the hauler stays where the last delivery left it");
});

test("industrialists: a held builder keeps its hub and fills no other hub's minimum", () => {
  const hubs = [hubRow(HQ), hubRow(HUB_A), hubRow(HUB_B)];
  const members = [builder(1), builder(2)];
  const result = placeBuilders({
    members, hubs, work: {}, minimums: { [HUB_B]: 2 },
    previous: { 1: { stationID: HUB_A, builder: true } }, onOp: (member) => member.characterID === 1,
  });
  assert.deepEqual(stationsOf(result), { 1: HUB_A, 2: HUB_B }, "the held builder keeps its hub; the free one fills the minimum");
});

function placement({ hubsFor, work, members, distribution, centers: centerList }) {
  const view = { centers: centerList || [row(HQ, { isHQ: true, roles: ["manufacturing", "research"] })], floors: {}, hqStationID: HQ, distribution };
  const base = createBasePlacement({
    centers: { of: () => view, officeAt: () => null, options: () => [] },
    listMembers: () => members,
    hullClasses: { classOf: () => null },
    systemsWithin: () => [],
    securityOf: () => NaN,
    industryHubs: hubsFor,
    workByStation: work,
    getCorporationRecord: () => ({ stationID: HQ }),
    home: { resolve: () => ({ stationID: HQ, solarSystemID: 1, stationName: "Station HQ" }) },
  });
  return base;
}

test("placement: industrialists are based at the hubs, with the reason, and at the HQ when every hub is the HQ", () => {
  const members = [builder(1), builder(2)];
  const hubFor = (corp, role) => (role === "manufacturing" ? [hubRow(HQ), hubRow(HUB_A)] : [hubRow(HQ)]);
  const remote = placement({ hubsFor: hubFor, work: () => ({ [HUB_A]: 2 }), members });
  remote.refresh(CORP);
  assert.equal(remote.baseOf(members[0]).stationID, HUB_A);
  assert.equal(remote.baseOf(members[1]).stationID, HUB_A);
  assert.equal(remote.detailOf(members[0]).reason, "Builds at Station 60000002");
  assert.equal(remote.summary(CORP).placements[1].stationID, HUB_A);
  // No job board yet: the saved bases stay.
  const unknown = placement({ hubsFor: hubFor, work: () => null, members });
  unknown.refresh(CORP);
  assert.equal(unknown.assignmentOf(members[0]), null, "nothing saved, nothing placed");
  assert.equal(unknown.baseOf(members[0]).stationID, HQ);
  // Every hub at the HQ: nobody is placed, exactly as before.
  const local = placement({ hubsFor: () => [hubRow(HQ)], work: () => ({ [HQ]: 5 }), members });
  local.refresh(CORP);
  assert.equal(local.assignmentOf(members[0]), null);
  assert.equal(local.baseOf(members[0]).stationID, HQ);
  const without = placement({ hubsFor: null, work: null, members });
  without.refresh(CORP);
  assert.equal(without.assignmentOf(members[0]), null);
});

test("placement: a stored manufacturing minimum moves builders, and the summary reports how many it has and wants", () => {
  const members = [builder(1), builder(2)];
  const hubFor = (corp, role) => (role === "manufacturing" ? [hubRow(HQ), hubRow(HUB_B)] : []);
  const centers = [
    row(HQ, { isHQ: true, roles: ["manufacturing"] }),
    row(HUB_B, { roles: ["manufacturing"], distribution: { minimums: { manufacturing: 3 } } }),
  ];
  const distribution = { mode: "auto", overrides: { [HUB_B]: { manufacturing: 3 } } };
  const base = placement({ hubsFor: hubFor, work: () => ({}), members, distribution, centers });
  base.refresh(CORP);
  const summary = base.summary(CORP);
  assert.deepEqual(stationsOf(summary.placements), { 1: HUB_B, 2: HUB_B }, "the stored minimum moves both builders");
  assert.deepEqual(summary.counts[String(HUB_B)], { miner: 0, combat: 0, guards: { wanted: 0, present: 0 } }, "the counts shape is unchanged");
  assert.deepEqual(summary.shortfalls[String(HUB_B)], { short: 1, hull: 0, range: 0, held: 0, builders: { have: 2, want: 3 } },
    "fewer builders than the minimum: the why-short line says how many it has and wants");
});
