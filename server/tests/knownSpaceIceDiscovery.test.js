"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createKnownSpaceIceDiscovery,
} = require("../src/_secondary/miningMissions/knownSpaceIceDiscovery");

const ICE_TYPES = Object.freeze([
  [16_262, "Clear Icicle"],
  [16_263, "Glacial Mass"],
  [16_264, "Blue Ice"],
  [16_265, "White Glaze"],
  [16_266, "Glare Crust"],
  [16_267, "Dark Glitter"],
  [16_268, "Gelidus"],
  [16_269, "Krystallos"],
  [17_975, "Blue Ice IV-Grade"],
  [17_976, "White Glaze IV-Grade"],
  [17_977, "Glacial Mass IV-Grade"],
  [17_978, "Clear Icicle IV-Grade"],
]);

function field(systemID, typeID, remainingQuantity, overrides = {}) {
  const siteID = overrides.siteID || systemID * 10;
  const instanceID = overrides.instanceID || systemID * 100;
  return {
    systemID,
    solarSystemID: systemID,
    siteID,
    instanceID,
    rotationIndex: overrides.rotationIndex || 0,
    position: overrides.position || { x: siteID, y: 0, z: 0 },
    knownSpace: overrides.knownSpace !== false,
    wormhole: overrides.wormhole === true,
    members: [{
      entityID: siteID + 1,
      yieldTypeID: typeID,
      remainingQuantity,
    }],
    remainingUnitsByTypeID: { [typeID]: remainingQuantity },
    ...overrides,
  };
}

function fixture(options = {}) {
  const systems = options.systems || [10];
  const fleets = options.fleets || [{
    flightID: "miner-a",
    systemID: 1,
    corporationID: 20,
    factionID: 500_001,
  }];
  const fields = options.fields || new Map([[10, [field(10, 16_265, 20_000)]]]);
  const blocked = options.blocked || new Map();
  const systemCosts = options.systemCosts || new Map(systems.map(systemID => [systemID, systemID]));
  const fieldCosts = options.fieldCosts || new Map();
  const counts = { ensure: 0, fields: 0, rankSystem: 0, rankField: 0 };
  const discovery = createKnownSpaceIceDiscovery({
    candidateSystems: () => systems,
    listFleets: () => ({ fleets, rejections: options.rejections || [] }),
    rankSystem(fleet, systemID) {
      counts.rankSystem += 1;
      if (options.rankSystem) return options.rankSystem(fleet, systemID);
      if (blocked.has(systemID)) return { success: false, errorMsg: blocked.get(systemID) };
      const jumpCount = Math.max(0, Number(systemCosts.get(systemID) ?? systemID));
      return {
        success: true,
        pathSystemIDs: jumpCount === 0 ? [systemID] : [fleet.systemID, systemID],
        jumpCount,
        systemCostMs: jumpCount * 1_000,
      };
    },
    ensureSystem(systemID) {
      counts.ensure += 1;
      options.onEnsure?.(systemID, fields);
      if (options.ensureSystem) return options.ensureSystem(systemID);
      return { success: true };
    },
    listFields(systemID) {
      counts.fields += 1;
      return fields.get(systemID) || [];
    },
    rankField(_fleet, candidate) {
      counts.rankField += 1;
      const withinSystemCostMs = Number(fieldCosts.get(candidate.siteID) ?? candidate.siteID);
      return { success: true, withinSystemCostMs };
    },
    rankingRevision: options.rankingRevision || (() => [...blocked]),
    materializationRevision: options.materializationRevision,
    maxCandidatePairs: options.maxCandidatePairs,
    maxMaterializations: options.maxMaterializations,
  });
  return { discovery, fields, counts };
}

function request(typeID = 16_265, overrides = {}) {
  return {
    missionID: "MM-ice",
    typeID,
    typeName: ICE_TYPES.find(row => row[0] === typeID)?.[1] || `type ${typeID}`,
    requestedUnits: 2_000,
    corporationID: 10,
    factionID: 500_001,
    stationID: 60_000_880,
    nowMs: 1_000,
    ...overrides,
  };
}

test("all twelve configured raw ice types produce a finite live-supply claim", async t => {
  for (const [typeID, name] of ICE_TYPES) {
    await t.test(name, () => {
      const systemID = 30_000_000 + typeID;
      const { discovery } = fixture({
        systems: [systemID],
        systemCosts: new Map([[systemID, 0]]),
        fields: new Map([[systemID, [field(systemID, typeID, 5_000)]]]),
      });
      const result = discovery.discover(request(typeID));
      assert.equal(result.success, true);
      assert.equal(result.data.typeID, typeID);
      assert.equal(result.data.claim.reservedUnits, 2_000);
      assert.equal(result.data.generationKey, `${systemID * 100}:0`);
    });
  }
});

test("nearest selection skips unusable live fields and keeps a stable tie break", () => {
  const typeID = 16_266;
  const systems = [10, 20, 30, 40, 50, 60, 70];
  const systemCosts = new Map(systems.map((systemID, index) => [systemID, index === 0 ? 0 : index]));
  systemCosts.set(60, 6);
  systemCosts.set(70, 6);
  const wrong = field(10, 16_265, 10_000);
  // The static definition advertised Glare Crust, but the live generation no
  // longer carries it. Discovery must use live members, not catalog quantity.
  wrong.remainingUnitsByTypeID = { 16_265: 10_000 };
  const reservedField = field(30, typeID, 3_000);
  const fields = new Map([
    [10, [wrong]],
    [20, [field(20, typeID, 0)]],
    [30, [reservedField]],
    [60, [field(60, typeID, 8_000, { siteID: 602 })]],
    [70, [field(70, typeID, 8_000, { siteID: 701 })]],
  ]);
  const blocked = new Map([
    [40, "ICE_FIELD_ROUTE_NOT_PERMITTED"],
    [50, "ICE_DELIVERY_ROUTE_NOT_PERMITTED"],
  ]);
  const { discovery } = fixture({ systems, fields, blocked, systemCosts });
  const claim = {
    missionID: "other-station",
    generationKey: `${reservedField.instanceID}:0`,
    systemID: 30,
    siteID: reservedField.siteID,
    typeID,
    remainingUnits: 2_000,
    status: "active",
  };

  const result = discovery.discover(request(typeID, { claims: [claim] }));

  assert.equal(result.success, true);
  assert.equal(result.data.systemID, 60, "the farther usable field wins");
  assert.equal(result.data.siteID, 602, "system then site is the stable equal-cost tie break");
  assert.equal(result.data.diagnostics.insufficientFields, 0);
  assert.equal(result.data.diagnostics.depletedFields, 1);
  assert.equal(result.data.diagnostics.reservedFields, 1);
  assert.deepEqual(result.data.diagnostics.rejectedRoutes, {
    ICE_FIELD_ROUTE_NOT_PERMITTED: 1,
    ICE_DELIVERY_ROUTE_NOT_PERMITTED: 1,
  });
});

test("within-system cost, fleet location changes, and flight ID break real travel ties", () => {
  const typeID = 16_267;
  const systems = [10, 20];
  const fields = new Map([
    [10, [field(10, typeID, 5_000, { siteID: 109 })]],
    [20, [field(20, typeID, 5_000, { siteID: 201 })]],
  ]);
  let fleets = [
    { flightID: "miner-b", systemID: 10, corporationID: 20, factionID: 500_001 },
    { flightID: "miner-a", systemID: 20, corporationID: 20, factionID: 500_001 },
  ];
  const discovery = createKnownSpaceIceDiscovery({
    candidateSystems: () => systems,
    listFleets: () => fleets,
    rankSystem: (fleet, systemID) => ({
      success: true,
      pathSystemIDs: fleet.systemID === systemID ? [systemID] : [fleet.systemID, systemID],
      jumpCount: fleet.systemID === systemID ? 0 : 1,
      systemCostMs: fleet.systemID === systemID ? 0 : 1_000,
    }),
    ensureSystem: () => ({ success: true }),
    listFields: systemID => fields.get(systemID) || [],
    rankField: (fleet, candidate) => ({
      success: true,
      withinSystemCostMs: fleet.flightID === "miner-a" ? 50 : 100,
    }),
  });

  let result = discovery.discover(request(typeID));
  assert.equal(result.data.flightID, "miner-a", "within-system travel breaks the jump tie");
  assert.equal(result.data.systemID, 20);

  fleets = [{ flightID: "miner-a", systemID: 10, corporationID: 20, factionID: 500_001 }];
  result = discovery.discover(request(typeID));
  assert.equal(result.data.systemID, 10, "ranking reads the fleet's changed live location");

  fleets = [
    { flightID: "miner-b", systemID: 10, corporationID: 20, factionID: 500_001 },
    { flightID: "miner-a", systemID: 10, corporationID: 20, factionID: 500_001 },
  ];
  result = discovery.discover(request(typeID));
  assert.equal(result.data.flightID, "miner-a", "flight ID is the final deterministic tie break");
});

test("wormholes and an incomplete global pairing return truthful blockers", () => {
  const typeID = 16_268;
  const wormhole = fixture({
    systems: [31_000_001],
    fields: new Map([[31_000_001, [field(31_000_001, typeID, 5_000, { wormhole: true })]]]),
    blocked: new Map([[31_000_001, "WORMHOLE_ICE_EXCLUDED"]]),
  }).discovery.discover(request(typeID));
  assert.equal(wormhole.success, false);
  assert.equal(wormhole.errorMsg, "NO_REACHABLE_PERMITTED_ICE_FIELD");
  assert.equal(wormhole.data.diagnostics.rejectedRoutes.WORMHOLE_ICE_EXCLUDED, 1);

  const bounded = fixture({
    systems: [10, 20],
    fields: new Map([[10, [field(10, typeID, 5_000)]], [20, [field(20, typeID, 5_000)]]]),
    maxCandidatePairs: 1,
  }).discovery.discover(request(typeID));
  assert.equal(bounded.success, false);
  assert.equal(bounded.errorMsg, "ICE_DISCOVERY_BACKLOG");
  assert.equal(bounded.data.diagnostics.candidatePairsVisited, 1);
});

test("two requests cannot promise the same free units and released supply is discoverable", () => {
  const typeID = 16_269;
  const live = field(10, typeID, 3_000);
  const { discovery } = fixture({ fields: new Map([[10, [live]]]) });
  const first = discovery.discover(request(typeID, { missionID: "first" }));
  assert.equal(first.success, true);
  const blocked = discovery.discover(request(typeID, {
    missionID: "second",
    claims: [first.data.claim],
  }));
  assert.equal(blocked.success, false);
  assert.equal(blocked.errorMsg, "ICE_SUPPLY_RESERVED");

  first.data.claim.status = "released";
  const replanned = discovery.discover(request(typeID, {
    missionID: "second",
    claims: [first.data.claim],
  }));
  assert.equal(replanned.success, true);
});

test("live supply mutations are observed without clearing a discovery cache", () => {
  const typeID = 17_975;
  const near = field(10, typeID, 0);
  const far = field(20, typeID, 5_000);
  const { discovery, fields, counts } = fixture({
    systems: [10, 20],
    fields: new Map([[10, [near]], [20, [far]]]),
    systemCosts: new Map([[10, 0], [20, 1]]),
  });
  let result = discovery.discover(request(typeID));
  assert.equal(result.data.systemID, 20);

  fields.set(10, [field(10, typeID, 5_000, { instanceID: near.instanceID + 1, rotationIndex: 1 })]);
  result = discovery.discover(request(typeID));
  assert.equal(result.data.systemID, 10);
  assert.equal(result.data.rotationIndex, 1);
  assert.equal(counts.ensure, 3, "only systems through the winning jump group were materialized");
});

test("route permission is read again after a real permission mutation", () => {
  const typeID = 17_976;
  const blocked = new Map([[10, "ICE_FIELD_ROUTE_NOT_PERMITTED"]]);
  const { discovery } = fixture({
    systems: [10, 20],
    blocked,
    systemCosts: new Map([[10, 0], [20, 1]]),
    fields: new Map([
      [10, [field(10, typeID, 5_000)]],
      [20, [field(20, typeID, 5_000)]],
    ]),
  });
  assert.equal(discovery.discover(request(typeID)).data.systemID, 20);
  blocked.clear();
  assert.equal(discovery.discover(request(typeID)).data.systemID, 10);
});

test("repeated scans have deterministic bounded work counts", () => {
  const typeID = 17_978;
  const systems = Array.from({ length: 777 }, (_, index) => index + 10);
  const fleets = Array.from({ length: 5 }, (_, index) => ({
    flightID: `miner-${index + 1}`,
    systemID: 1,
    corporationID: 20 + index,
    factionID: 500_001,
  }));
  const fields = new Map(systems.map(systemID => [systemID, [field(systemID, typeID, 0)]]));
  fields.set(10, [
    field(10, typeID, 5_000),
    field(10, typeID, 0, { siteID: 102, instanceID: 1_002 }),
    ...ICE_TYPES.filter(([candidateTypeID]) => candidateTypeID !== typeID)
      .map(([candidateTypeID], index) => field(10, candidateTypeID, 50_000, {
        siteID: 110 + index,
        instanceID: 1_100 + index,
      })),
  ]);
  const { discovery, counts } = fixture({ systems, fleets, fields });

  let lastResult = null;
  for (let pass = 0; pass < 5; pass += 1) {
    lastResult = discovery.discover(request(typeID));
    assert.equal(lastResult.success, true);
    assert.equal(lastResult.data.systemID, 10);
    assert.equal(lastResult.data.flightID, "miner-1");
  }
  assert.equal(lastResult.data.diagnostics.candidatePairsVisited, 3_885);
  assert.equal(lastResult.data.diagnostics.materializations, 1);
  assert.equal(lastResult.data.diagnostics.liveFieldsVisited, 65);
  assert.deepEqual(counts, {
    ensure: 5,
    fields: 5,
    rankSystem: 19_425,
    rankField: 25,
  });
});

test("large discovery resumes past 4096 pairs without dropping eligible fleets", () => {
  const typeID = 16_265;
  const systems = Array.from({ length: 777 }, (_, index) => index + 10);
  const fleets = Array.from({ length: 6 }, (_, index) => ({
    flightID: `miner-${index}`, systemID: 1, corporationID: 20, factionID: 500_001,
  }));
  const { discovery, counts } = fixture({ systems, fleets,
    rankSystem: (fleet, systemID) => ({ success: true,
      pathSystemIDs: [fleet.systemID, systemID],
      jumpCount: fleet.flightID === "miner-5" && systemID === 10 ? 1 : 2, systemCostMs: 1_000 }),
  });
  const first = discovery.discover(request(typeID));
  assert.equal(first.errorMsg, "ICE_DISCOVERY_BACKLOG");
  assert.equal(first.data.diagnostics.candidatePairsVisited, 4_096);
  const second = discovery.discover(request(typeID));
  assert.equal(second.success, true);
  assert.equal(second.data.flightID, "miner-5", "a fleet beyond the first slice is not dropped");
  assert.equal(second.data.diagnostics.candidatePairsVisited, 566);
  assert.equal(counts.rankSystem, 4_662, "completed route work is not repeated");
});

test("one jump group larger than 128 systems makes progress and chooses its true best field", () => {
  const typeID = 16_265;
  const systems = Array.from({ length: 260 }, (_, index) => index + 10);
  const fields = new Map(systems.map(systemID => [systemID, [field(systemID, typeID, 5_000)]]));
  const lastSystem = systems.at(-1);
  const { discovery, counts } = fixture({ systems, fields,
    systemCosts: new Map(systems.map(systemID => [systemID, 1])),
    fieldCosts: new Map([[lastSystem * 10, 0]]),
  });
  for (let slice = 0; slice < 2; slice += 1) {
    const result = discovery.discover(request(typeID));
    assert.equal(result.errorMsg, "ICE_DISCOVERY_BACKLOG");
    assert.equal(result.data.diagnostics.materializations, 128);
  }
  const result = discovery.discover(request(typeID));
  assert.equal(result.success, true);
  assert.equal(result.data.systemID, lastSystem);
  assert.equal(result.data.diagnostics.materializations, 4);
  assert.equal(counts.ensure, 260);
  assert.equal(counts.rankSystem, 260);
});

test("pending discovery invalidates changed fleet location and in-place permission changes", () => {
  const typeID = 16_265;
  const fleets = [{ flightID: "miner", systemID: 1, corporationID: 20, factionID: 500_001 }];
  const blocked = new Map();
  const { discovery, counts } = fixture({ systems: [10, 20], fleets, blocked,
    fields: new Map([[10, [field(10, typeID, 5_000)]], [20, [field(20, typeID, 5_000)]]]),
    maxCandidatePairs: 1,
  });
  assert.equal(discovery.discover(request()).errorMsg, "ICE_DISCOVERY_BACKLOG");
  fleets[0].systemID = 2;
  assert.equal(discovery.discover(request()).errorMsg, "ICE_DISCOVERY_BACKLOG");
  blocked.set(10, "ICE_FIELD_ROUTE_NOT_PERMITTED");
  assert.equal(discovery.discover(request()).errorMsg, "ICE_DISCOVERY_BACKLOG");
  const result = discovery.discover(request());
  assert.equal(result.success, true);
  assert.equal(result.data.systemID, 20);
  assert.equal(counts.rankSystem, 4);
});

test("pending materialization rereads depletion, generation replacement and competing claims", () => {
  const typeID = 16_265;
  const fields = new Map([[10, [field(10, typeID, 5_000)]], [20, [field(20, typeID, 5_000)]]]);
  const { discovery } = fixture({ systems: [10, 20], fields,
    systemCosts: new Map([[10, 1], [20, 1]]), maxMaterializations: 1,
  });
  assert.equal(discovery.discover(request()).errorMsg, "ICE_DISCOVERY_BACKLOG");
  fields.set(10, [field(10, typeID, 0, { instanceID: 999, rotationIndex: 3 })]);
  const claims = [{ missionID: "other", status: "active", systemID: 20,
    siteID: 200, generationKey: "2000:0", typeID, remainingUnits: 4_000 }];
  const result = discovery.discover(request(typeID, { claims }));
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "ICE_SUPPLY_RESERVED");
  fields.set(10, [field(10, typeID, 5_000, { instanceID: 999, rotationIndex: 3 })]);
  assert.equal(discovery.discover(request()).errorMsg, "ICE_DISCOVERY_BACKLOG");
  const renewed = discovery.discover(request());
  assert.equal(renewed.success, true);
  assert.equal(renewed.data.generationKey, "999:3");
});

test("a due lifecycle boundary renews just that system without restarting route ranking", () => {
  const typeID = 16_265;
  const fields = new Map([[10, [field(10, typeID, 0)]], [20, [field(20, typeID, 5_000)]]]);
  let boundary = 0;
  const { discovery, counts } = fixture({ systems: [10, 20], fields,
    systemCosts: new Map([[10, 1], [20, 1]]), maxMaterializations: 1,
    materializationRevision: systemID => systemID === 10 ? boundary : 0,
    onEnsure(systemID) {
      if (systemID === 10 && boundary === 1) {
        fields.set(10, [field(10, typeID, 5_000, { instanceID: 999, rotationIndex: 1 })]);
        boundary = 2;
      }
    },
  });
  assert.equal(discovery.discover(request()).errorMsg, "ICE_DISCOVERY_BACKLOG");
  boundary = 1;
  assert.equal(discovery.discover(request()).errorMsg, "ICE_DISCOVERY_BACKLOG");
  const result = discovery.discover(request());
  assert.equal(result.success, true);
  assert.equal(result.data.generationKey, "999:1");
  assert.equal(counts.rankSystem, 2);
  assert.equal(counts.ensure, 3);
});

test("sixteen admitted searches retain progress; completion and idle expiry admit queued missions", () => {
  const { discovery, counts } = fixture({ systems: [10, 20], maxCandidatePairs: 1 });
  for (let index = 0; index < 16; index += 1) {
    const result = discovery.discover(request(16_265, { missionID: `mission-${index}` }));
    assert.equal(result.errorMsg, "ICE_DISCOVERY_BACKLOG");
    assert.equal(result.data.diagnostics.candidatePairsVisited, 1);
  }
  const queued = discovery.discover(request(16_265, { missionID: "queued" }));
  assert.equal(queued.errorMsg, "ICE_DISCOVERY_BACKLOG");
  assert.equal(queued.data.diagnostics.candidatePairsVisited, 0);
  assert.equal(counts.rankSystem, 16);
  const completed = discovery.discover(request(16_265, { missionID: "mission-0" }));
  assert.equal(completed.success, true);
  assert.equal(completed.data.diagnostics.candidatePairsVisited, 1);
  assert.equal(discovery.discover(request(16_265, { missionID: "queued" }))
    .data.diagnostics.candidatePairsVisited, 1);
  const afterIdle = discovery.discover(request(16_265, {
    missionID: "after-idle", nowMs: 30 * 60 * 1_000 + 1_001,
  }));
  assert.equal(afterIdle.errorMsg, "ICE_DISCOVERY_BACKLOG");
  assert.equal(afterIdle.data.diagnostics.candidatePairsVisited, 1);
  assert.equal(discovery.discover(request(16_265, {
    missionID: "after-idle", nowMs: 30 * 60 * 1_000 + 1_002,
  })).success, true);
});

test("transient materialization failure is retried without claiming a farther field is nearest", () => {
  let failNear = true;
  const { discovery, counts } = fixture({ systems: [10, 20],
    fields: new Map([[10, [field(10, 16_265, 5_000)]], [20, [field(20, 16_265, 5_000)]]]),
    ensureSystem: systemID => systemID === 10 && failNear
      ? { success: false, errorMsg: "ICE_FIXTURE_TEMPORARILY_UNAVAILABLE" } : { success: true },
  });
  const unavailable = discovery.discover(request());
  assert.equal(unavailable.errorMsg, "ICE_DISCOVERY_BACKLOG");
  assert.equal(unavailable.data.materializationError, "ICE_FIXTURE_TEMPORARILY_UNAVAILABLE");
  failNear = false;
  const recovered = discovery.discover(request());
  assert.equal(recovered.success, true);
  assert.equal(recovered.data.systemID, 10);
  assert.equal(counts.rankSystem, 2);
  assert.equal(counts.ensure, 2);
});

test("777 systems in one jump group have an explicit finite synchronous scoring work count", () => {
  const systems = Array.from({ length: 777 }, (_, index) => index + 10);
  const fleets = Array.from({ length: 6 }, (_, index) => ({
    flightID: `miner-${index}`, systemID: 1, corporationID: 20, factionID: 500_001,
  }));
  const fields = new Map(systems.map(systemID => [systemID, [
    field(systemID, 16_265, 5_000),
    field(systemID, 16_265, 5_000, { siteID: systemID * 10 + 2, instanceID: systemID * 100 + 2 }),
  ]]));
  const { discovery, counts } = fixture({ systems, fleets, fields,
    systemCosts: new Map(systems.map(systemID => [systemID, 1])),
  });
  let result;
  let backlogs = 0;
  for (let slice = 0; slice < 8; slice += 1) {
    result = discovery.discover(request());
    assert.ok(result.data.diagnostics.candidatePairsVisited <= 4_096);
    assert.ok(result.data.diagnostics.materializations <= 128);
    if (result.success) break;
    assert.equal(result.errorMsg, "ICE_DISCOVERY_BACKLOG");
    assert.equal(counts.fields, 0, "no repeated rock payload reads while the group is incomplete");
    backlogs += 1;
  }
  assert.equal(result.success, true);
  assert.equal(backlogs, 7);
  assert.equal(counts.rankSystem, 777 * 6);
  assert.equal(counts.ensure, 777);
  assert.equal(counts.fields, 777);
  assert.equal(counts.rankField, 777 * 6 * 2);
  assert.equal(result.data.diagnostics.liveFieldsVisited, 9_324);
  // This pins work for the stated workload, not a latency or global CPU cap.
  // Atomic final scoring visits sum(fields per system * eligible fleets).
  // Route ranking and wake-ups are sliced; final scoring is not.
});

test("production ranking dependency observes territory and hosting mutations without manual invalidation", () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const source = fs.readFileSync(require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime"), "utf8");
  const start = source.indexOf("      rankingRevision: (_request, fleets) => {");
  const end = source.indexOf("      qualifyFlight: knownSpaceIceEligibility.qualify,", start);
  assert.ok(start >= 0 && end > start, "exercise the actual production dependency, not a copied formula");
  const runtimeState = {
    corporateTerritories: {
      rules: { hosting: [{ corporationID: 20, stationID: 1, reason: "approved" },
        { corporationID: 99, stationID: 2, reason: "unrelated" }] },
      corporations: [{ corporationID: 20, bases: [{ stationID: 1, operatingSystemIDs: [10, 20] }] }],
    },
    flights: { "miner-a": { routeID: "base", currentNodeIndex: 0, homeStationID: 1, operationalBaseStationID: 1 } },
  };
  const territory = { revision: 1, authoredRevision: 2 };
  const { rankingRevision } = vm.runInNewContext(`({${source.slice(start, end)}})`, {
    runtimeState, getTransitMs: () => 1_000,
    // The runtime binds this module once at the top of the file; give the slice the same name.
    livingEmpireTerritory: territory,
  });
  const { discovery, counts } = fixture({ systems: [10, 20], maxCandidatePairs: 1,
    rankingRevision,
    fields: new Map([[10, [field(10, 16_265, 5_000)]], [20, [field(20, 16_265, 5_000)]]]),
    rankSystem: (fleet, systemID) => runtimeState.corporateTerritories.corporations[0]
      .bases[0].operatingSystemIDs.includes(systemID)
      ? { success: true, pathSystemIDs: [fleet.systemID, systemID], jumpCount: systemID, systemCostMs: 1_000 }
      : { success: false, errorMsg: "ICE_FIELD_ROUTE_NOT_PERMITTED" },
  });
  assert.equal(discovery.discover(request()).errorMsg, "ICE_DISCOVERY_BACKLOG");
  runtimeState.corporateTerritories.corporations[0].bases[0].operatingSystemIDs.splice(0, 1);
  assert.equal(discovery.discover(request()).errorMsg, "ICE_DISCOVERY_BACKLOG");
  assert.equal(discovery.discover(request()).data.systemID, 20);
  assert.equal(counts.rankSystem, 3);
  const fleets = [{ flightID: "miner-a", corporationID: 20 }];
  const signature = () => JSON.stringify(rankingRevision(request(), fleets));
  const beforeHosting = signature();
  runtimeState.corporateTerritories.rules.hosting[1].reason = "changed unrelated permission";
  assert.equal(signature(), beforeHosting);
  runtimeState.corporateTerritories.rules.hosting[0].reason = "";
  assert.notEqual(signature(), beforeHosting);
  const beforeOverlay = signature();
  territory.authoredRevision += 1;
  assert.notEqual(signature(), beforeOverlay);
});

test("production materialization dependency observes actual expiry timer and lifecycle fields", () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const source = fs.readFileSync(require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime"), "utf8");
  const start = source.indexOf("      materializationRevision: (systemID, request) => dungeonRuntimeState");
  const end = source.indexOf("      rankingRevision: (_request, fleets) => {", start);
  assert.ok(start >= 0 && end > start);
  const instance = { instanceID: 101, siteFamily: "ice", lifecycleState: "completed",
    lifecycleReason: "depleted", timers: { expiresAtMs: 2_000 } };
  const visited = [];
  const { materializationRevision } = vm.runInNewContext(`({${source.slice(start, end)}})`, {
    dungeonRuntimeState: { listInstanceSummariesBySystem(systemID) { visited.push(systemID); return [instance]; } },
  });
  const signature = nowMs => JSON.stringify(materializationRevision(10, { nowMs }));
  const beforeDue = signature(1_999);
  assert.notEqual(signature(2_000), beforeDue);
  const beforeLifecycle = signature(2_000);
  instance.instanceID = 102;
  instance.lifecycleState = "active";
  instance.lifecycleReason = "respawn";
  instance.timers.expiresAtMs = 0;
  assert.notEqual(signature(2_000), beforeLifecycle);
  assert.deepEqual(visited, [10, 10, 10, 10]);
});

// Owner decision C, 7 Oct: any positive requested resource justifies the trip.
test("a single unit is eligible even when the requested load is much larger", () => {
  const typeID = 16266, { discovery } = fixture({ systems: [10], fields: new Map([[10, [field(10, typeID, 1)]]]) });
  const result = discovery.discover(request(typeID));
  assert.equal(result.success, true);
  assert.equal(result.data.remainingUnits, 1);
  assert.equal(result.data.diagnostics.insufficientFields, 0);
});
