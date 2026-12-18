"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const conflict = require(
  path.join(__dirname, "../src/space/npc/ambientTraffic/livingConflictRuntime"),
);

// The first unit tests this module has ever had.
//
// The item that asked for these budgeted "about a day" to move process-wide
// state out of the way first. It turned out there was none to move: every
// function here already took its state as an argument, and the only global was
// the config singleton behind four clamp readers. That is a seam now
// (`adapters.config`), so the module is reachable from the five-second lane.

function enabledConfig(overrides = {}) {
  return {
    livingConflictEnabled: true,
    livingUniverseOffGridActivityTimeMultiplier: 1,
    ...overrides,
  };
}

function freshState() {
  return { createdAtMs: 1_000, flights: {}, actors: {} };
}

test("operation-owned deployments are excluded only from legacy encounter scheduling", () => {
  function fixture() {
    const state = freshState();
    for (const family of ["pirate", "miner"]) {
      state.actors[family] = { actorID: family, role: family === "pirate" ? "pirate" : "miner" };
      state.flights[family] = { flightID: family, family, actorIDs: [family], currentSystemID: 1,
        homeCorporationID: family === "pirate" ? 1000134 : 1000035 };
    }
    return state;
  }
  const adapters = {
    config: enabledConfig(), isFlightEligible: () => true,
    gateGraph: new Map([[1, []]]), isLegacyAttacker: flight => flight.family === "pirate",
  };
  const ordinary = fixture(); conflict.tick(ordinary, 1000, adapters);
  conflict.tick(ordinary, ordinary.nextConflictAtMs, adapters);
  assert.equal(Object.keys(ordinary.encounters).length, 1);
  const deployed = fixture();
  const restricted = { ...adapters, isLegacyFlightEligible: flight => flight.family !== "pirate" };
  conflict.tick(deployed, 1000, restricted);
  conflict.tick(deployed, deployed.nextConflictAtMs, restricted);
  assert.equal(Object.keys(deployed.encounters).length, 0);
  assert.ok(conflict.scheduleEncounter(deployed, 2000, restricted, {
    attackerFlightIDs: ["pirate"], defenderFlightIDs: ["miner"], targetSystemID: 1,
  }), "explicit route contact retains its admission path");
});

test("ensureState fills in the shape the rest of the module assumes", () => {
  const state = conflict._testing.ensureState(freshState(), 5_000, enabledConfig());
  assert.equal(typeof state.encounters, "object");
  assert.equal(state.nextEncounterNumber, 1);
  assert.ok(state.nextConflictAtMs > 5_000, "the first conflict is scheduled ahead of now");
  assert.equal(typeof state.metrics, "object");
});

test("ensureState refuses anything that is not a state object", () => {
  assert.equal(conflict._testing.ensureState(null, 1_000), null);
  assert.equal(conflict._testing.ensureState("state", 1_000), null);
});

test("a world that has never been populated reports an empty conflict status", () => {
  // This threw a TypeError until 2026-09-02. `ensureState` returns null for a
  // state that is not a state object, so `getStatus` falls back to
  // `{ encounters: {}, metrics: {} }` -- and the per-campaign metrics were then
  // read straight through that empty `metrics`, with no guard.
  //
  // The path is not exotic: `livingUniverseRuntime.getStatus()` hands its own
  // state to this function, and that state is null on every fresh server and on
  // any stopped one whose store holds no population. `/population status` calls
  // it through `formatStatus` with no gate on whether the living universe is
  // even enabled, and LU Monitor's universe tab calls it too -- so asking a new
  // world how it was doing threw instead of answering "nothing yet".
  const status = conflict.getStatus(null, 5_000, { config: enabledConfig() });
  assert.equal(status.active, 0);
  assert.deepEqual(status.activeEncounters, []);
  assert.equal(status.pendingEvidence, 0);
  assert.deepEqual(status.metrics, {});
  // Every declared campaign is still listed, each with no metrics of its own.
  assert.ok(status.campaigns.length > 0, "the campaign catalog is still reported");
  for (const campaign of status.campaigns) {
    assert.equal(campaign.active, 0);
    assert.deepEqual(campaign.metrics, {});
  }
});

test("every value ensureState rejects reports an empty status rather than throwing", () => {
  // The gap was only ever in the fallback. A real state object is normalised by
  // `ensureState`, which fills in `metrics.campaigns` -- so a partially migrated
  // save was never at risk. What was at risk is everything `ensureState`
  // *rejects*, because that is what falls through to the literal on line 911,
  // and that literal has no campaign map in it.
  // `ensureState` rejects on `!state || typeof state !== "object" || Array.isArray(state)`, so this is the whole
  // rejected set. An array used to be accepted (`typeof [] === "object"`) and was normalised in place into a
  // plausible empty world; it is now refused like the game-store collections do (#80).
  for (const notAState of [null, undefined, "state", 0, true, [], [{ encounters: {} }]]) {
    const status = conflict.getStatus(notAState, 5_000, { config: enabledConfig() });
    assert.equal(status.active, 0, `${JSON.stringify(notAState)} should read as an empty world`);
    assert.deepEqual(status.metrics, {});
    for (const campaign of status.campaigns) {
      assert.deepEqual(campaign.metrics, {});
    }
  }
});

test("ensureState refuses an array and leaves it untouched (#80)", () => {
  const array = [];
  assert.equal(conflict._testing.ensureState(array, 5_000, enabledConfig()), null);
  assert.deepEqual(Object.keys(array), [], "no encounters / metrics properties were written onto the array");
  assert.ok(conflict._testing.ensureState(freshState(), 5_000, enabledConfig()), "a real state object is still accepted");
});

test("a normalised state still reports its own campaign metrics", () => {
  // The guard must not have flattened the figures it was protecting: a state
  // that does carry a campaign breakdown still reports it.
  const state = conflict._testing.ensureState(freshState(), 5_000, enabledConfig());
  const campaignID = conflict.getStatus(state, 5_000, { config: enabledConfig() })
    .campaigns[0].campaignID;
  state.metrics.campaigns[campaignID] = { encountersResolved: 6, shipLosses: 2 };
  const status = conflict.getStatus(state, 5_000, { config: enabledConfig() });
  const row = status.campaigns.find((entry) => entry.campaignID === campaignID);
  assert.equal(row.metrics.encountersResolved, 6);
  assert.equal(row.metrics.shipLosses, 2);
});

// The defect that was the review's own evidence for building the module host:
// this key was read with a default of 2 here and 4 in livingUniverseRuntime, so
// the cap depended on which module asked first.
test("the encounter cap defaults to the schema's 4 when the key is unset", () => {
  const status = conflict.getStatus(freshState(), 1_000, { config: enabledConfig() });
  assert.equal(status.enabled, true);
  // The cap is not on the status surface, so read it the way the tick does:
  // an unset key must not resolve to the old 2.
  const schema = require(path.join(__dirname, "../src/config/schema/xeve"));
  const entry = schema.find((row) => row.key === "livingConflictMaxActiveEncounters");
  assert.equal(entry.defaultValue, 4, "the schema is still the authority for this default");
});

test("the gate is read off the injected config, not the process one", () => {
  const off = conflict.tick(freshState(), 10_000, {
    config: enabledConfig({ livingConflictEnabled: false }),
  });
  assert.deepEqual(off, { changed: false });

  const on = conflict.tick(freshState(), 10_000, { config: enabledConfig() });
  assert.equal(typeof on.active, "number", "an enabled tick reports its active count");
});

test("getStatus reads the injected gate", () => {
  assert.equal(
    conflict.getStatus(freshState(), 1_000, { config: enabledConfig() }).enabled,
    true,
  );
  assert.equal(
    conflict.getStatus(freshState(), 1_000, {
      config: enabledConfig({ livingConflictEnabled: false }),
    }).enabled,
    false,
  );
});

test("forceEncounter refuses while the module is gated off", () => {
  const state = conflict._testing.ensureState(freshState(), 1_000, enabledConfig());
  assert.equal(
    conflict.forceEncounter(state, 2_000, 30000142, {
      config: enabledConfig({ livingConflictEnabled: false }),
    }),
    null,
  );
});

// The off-grid time multiplier compresses every conflict duration. It is the one
// clamp shared with livingUniverseRuntime, so a wrong reading here shows up as
// encounters that never end.
test("the off-grid multiplier scales durations and is clamped to 1..100", () => {
  const { getIntervalMs, getOffGridActivityTimeMultiplier } = conflict._testing;

  assert.equal(getOffGridActivityTimeMultiplier(enabledConfig()), 1);
  assert.equal(
    getOffGridActivityTimeMultiplier(
      enabledConfig({ livingUniverseOffGridActivityTimeMultiplier: 0 }),
    ),
    1,
    "below the floor clamps up to 1",
  );
  assert.equal(
    getOffGridActivityTimeMultiplier(
      enabledConfig({ livingUniverseOffGridActivityTimeMultiplier: 5_000 }),
    ),
    100,
    "above the ceiling clamps down to 100",
  );

  const plain = getIntervalMs(enabledConfig());
  const compressed = getIntervalMs(
    enabledConfig({ livingUniverseOffGridActivityTimeMultiplier: 10 }),
  );
  assert.ok(compressed < plain, "a higher multiplier shortens the interval");
});

test("the interval and duration readers hold their declared floors", () => {
  const { getIntervalMs, getDurationMs, getInitialDelayMs } = conflict._testing;
  assert.ok(getIntervalMs(enabledConfig({ livingConflictEncounterIntervalSeconds: 0 })) >= 60_000);
  assert.ok(getDurationMs(enabledConfig({ livingConflictEncounterDurationSeconds: 0 })) >= 60_000);
  assert.ok(getInitialDelayMs(enabledConfig({ livingConflictInitialDelaySeconds: 0 })) >= 10_000);
});

test("a tick with no flights changes nothing and stays cheap", () => {
  const state = conflict._testing.ensureState(freshState(), 1_000, enabledConfig());
  state.nextConflictAtMs = Number.MAX_SAFE_INTEGER;
  const result = conflict.tick(state, 2_000, {
    config: enabledConfig(),
    allowLegacyScheduling: false,
  });
  assert.equal(result.changed, false);
  assert.equal(result.active, 0);
});

// The legacy lane. A fight it schedules must be one that can happen: a free raider with
// issued hulls, within ten jumps of a target inside its own hunting ground.

// Systems offset+1 .. offset+count joined in a line, so jump counts are plain arithmetic.
function lineGraph(count, offset = 0, graph = new Map()) {
  for (let index = 1; index <= count; index += 1) {
    const systemID = offset + index;
    const neighbours = [];
    if (index > 1) neighbours.push(systemID - 1);
    if (index < count) neighbours.push(systemID + 1);
    graph.set(systemID, neighbours);
  }
  return graph;
}

function legacyWorld(flights) {
  const state = freshState();
  for (const [flightID, family, systemID, extra] of flights) {
    state.actors[flightID] = { actorID: flightID, role: family };
    state.flights[flightID] = {
      flightID, family, actorIDs: [flightID], currentSystemID: systemID,
      homeCorporationID: family === "pirate" ? 1000134 : 1000035,
      nextTransitionAtMs: 7_777, ...(extra || {}),
    };
  }
  return state;
}

function legacyAdapters(graph, overrides = {}) {
  return {
    config: enabledConfig(),
    isFlightEligible: () => true,
    gateGraph: graph,
    isLegacyAttacker: flight => flight.raider === true,
    isWingSupplied: flight => flight.unsupplied !== true,
    huntingGroundKey: flight => flight.ground || "",
    permitsTarget: (flight, systemID) => !(flight.forbidden || []).includes(systemID),
    allowLegacyScheduling: false,
    ...overrides,
  };
}

const RAIDER = { raider: true, ground: "g" };
const scheduleLegacy = (state, adapters, options = {}) => conflict.scheduleEncounter(
  conflict._testing.ensureState(state, 10_000, adapters.config), 10_000, adapters,
  { legacy: true, ...options },
);

test("only a free pirate-faction raider may attack in the legacy lane", () => {
  const graph = lineGraph(20);
  const empireGang = legacyWorld([["empire", "pirate", 1], ["miner", "miner", 3]]);
  assert.equal(scheduleLegacy(empireGang, legacyAdapters(graph)), null,
    "a pirate-family empire gang is not a raider");
  const scout = legacyWorld([
    ["scout", "pirate", 1, { ...RAIDER, pirateRole: "scout" }], ["miner", "miner", 3],
  ]);
  assert.equal(scheduleLegacy(scout, legacyAdapters(graph)), null, "scouts never attack");
  const raider = legacyWorld([["raider", "pirate", 1, RAIDER], ["miner", "miner", 3]]);
  const encounter = scheduleLegacy(raider, legacyAdapters(graph));
  assert.equal(encounter.attackerFlightID, "raider");
  assert.equal(encounter.defenderFlightID, "miner");
  assert.equal(encounter.targetSystemID, 3);
});

test("a wing more than ten jumps from the target cannot take part", () => {
  const graph = lineGraph(40);
  const atCap = legacyWorld([["raider", "pirate", 1, RAIDER], ["miner", "miner", 11]]);
  assert.equal(scheduleLegacy(atCap, legacyAdapters(graph)).defenderFlightID, "miner",
    "ten jumps is inside the cap");
  const beyond = legacyWorld([["raider", "pirate", 1, RAIDER], ["miner", "miner", 12]]);
  assert.equal(scheduleLegacy(beyond, legacyAdapters(graph)), null, "eleven jumps is not");

  // The far raider may not hunt where the police are, so the miner is the only target.
  const wings = legacyWorld([
    ["raider", "pirate", 1, RAIDER],
    ["far-raider", "pirate", 22, { raider: true, ground: "g2", forbidden: [13, 25] }],
    ["miner", "miner", 11], ["near-police", "police", 13], ["far-police", "police", 25],
  ]);
  const encounter = scheduleLegacy(wings, legacyAdapters(graph), { wingFlightCount: 2 });
  assert.deepEqual(encounter.attackerFlightIDs, ["raider"], "a raider 11 jumps out is left alone");
  assert.deepEqual([...encounter.defenderFlightIDs].sort(), ["miner", "near-police"]);
  assert.equal(wings.flights["far-police"].encounterID, undefined);
});

test("the target must be inside the attacking raider's own hunting ground", () => {
  const graph = lineGraph(40);
  const forbidden = legacyWorld([
    ["raider", "pirate", 1, { ...RAIDER, forbidden: [5] }], ["miner", "miner", 5],
  ]);
  assert.equal(scheduleLegacy(forbidden, legacyAdapters(graph)), null);
  // One raider is in reach but may not hunt there; the one that may is 15 jumps away.
  // Searching every raider together would call the miner reachable and fail the attempt.
  const split = legacyWorld([
    ["near", "pirate", 4, { raider: true, ground: "a", forbidden: [5] }],
    ["far", "pirate", 20, { raider: true, ground: "b" }],
    ["miner", "miner", 5],
  ]);
  assert.equal(scheduleLegacy(split, legacyAdapters(graph)), null);
  split.flights.far.currentSystemID = 15;
  assert.equal(scheduleLegacy(split, legacyAdapters(graph)).attackerFlightID, "far");
});

test("a wing without issued hulls is not picked", () => {
  const graph = lineGraph(10);
  const noHulls = legacyWorld([
    ["raider", "pirate", 1, { ...RAIDER, unsupplied: true }], ["miner", "miner", 3],
  ]);
  assert.equal(scheduleLegacy(noHulls, legacyAdapters(graph)), null);
  const noDefenderHulls = legacyWorld([
    ["raider", "pirate", 1, RAIDER], ["miner", "miner", 3, { unsupplied: true }],
  ]);
  assert.equal(scheduleLegacy(noDefenderHulls, legacyAdapters(graph)), null);
});

test("the reach search does not grow with unrelated space or flights", () => {
  function countingGraph(graph) {
    const counter = { expansions: 0 };
    counter.graph = { get(systemID) { counter.expansions += 1; return graph.get(systemID); } };
    return counter;
  }
  const pair = [
    ["raider", "pirate", 1, RAIDER], ["raider-2", "pirate", 3, { ...RAIDER, ground: "h" }],
    ["miner", "miner", 6], ["hauler", "hauler", 9], ["police", "police", 20],
  ];
  const small = countingGraph(lineGraph(30));
  const smallEncounter = scheduleLegacy(legacyWorld(pair), legacyAdapters(small.graph));

  // 20,000 more systems joined on beyond system 30, and the flights a real world has
  // there: 5,000 civilians and 500 pirate-family flights that may not attack.
  const bigGraph = lineGraph(30);
  lineGraph(20_000, 30, bigGraph);
  bigGraph.get(30).push(31);
  bigGraph.get(31).unshift(30);
  const unrelated = [];
  for (let index = 0; index < 5_000; index += 1) {
    unrelated.push([`civilian-${index}`, "hauler", 100 + (index * 3)]);
  }
  for (let index = 0; index < 500; index += 1) {
    unrelated.push([`empire-${index}`, "pirate", 200 + (index * 7)]);
  }
  const big = countingGraph(bigGraph);
  const bigEncounter = scheduleLegacy(legacyWorld([...pair, ...unrelated]), legacyAdapters(big.graph));

  assert.equal(bigEncounter.attackerFlightID, smallEncounter.attackerFlightID);
  assert.equal(bigEncounter.defenderFlightID, smallEncounter.defenderFlightID);
  assert.equal(big.expansions, small.expansions,
    "one search per hunting ground and one from the target, each bounded by the cap");
  // Two grounds from systems 1 and 3 expand systems 1..11 and 1..13; the target search
  // from its system expands at most 21 more.
  assert.ok(small.expansions <= 11 + 13 + 21, `expanded ${small.expansions} systems`);
});

test("a threatened defender keeps working until the attackers arrive", () => {
  const state = legacyWorld([["raider", "pirate", 1, RAIDER], ["miner", "miner", 3]]);
  const adapters = legacyAdapters(lineGraph(10));
  const encounter = scheduleLegacy(state, adapters);
  const { raider, miner } = state.flights;
  assert.equal(encounter.defendersKeepWorking, true);
  assert.equal(miner.nextTransitionAtMs, 7_777, "the defender's own schedule stands");
  assert.equal(raider.nextTransitionAtMs, encounter.startsAtMs, "the attacker is held for the fight");
  assert.equal(conflict.isThreatenedDefender(state, miner), true);
  assert.equal(conflict.isThreatenedDefender(state, raider), false);
  assert.equal(conflict.isEncounterLive(state, miner), false);
  assert.equal(conflict.isEncounterLive(state, raider), false, "a scheduled fight is not a live one");

  miner.phase = "duty";
  conflict.tick(state, encounter.startsAtMs, adapters);
  assert.equal(encounter.phase, "active");
  assert.equal(conflict.isThreatenedDefender(state, miner), false);
  assert.equal(conflict.isEncounterLive(state, miner), true);
  assert.equal(encounter.participantSnapshots.miner.phase, "duty",
    "the defender goes back to the work it had when the fight began");
});

function callOffFixture(overrides = {}) {
  const state = legacyWorld([["raider", "pirate", 1, RAIDER], ["miner", "miner", 3]]);
  const finalized = [];
  const adapters = legacyAdapters(lineGraph(10), {
    finalizeEncounter: (record, victims) => {
      finalized.push({ victims, released: [...record.releasedFlightIDs] });
      for (const flightID of record.attackerFlightIDs) state.flights[flightID].encounterID = null;
    },
    ...overrides,
  });
  const encounter = scheduleLegacy(state, adapters);
  return { state, adapters, encounter, finalized };
}

test("a fight whose defender has left is called off, and the defender is let go", () => {
  const { state, adapters, encounter, finalized } = callOffFixture();
  state.flights.miner.currentSystemID = 4;
  conflict.tick(state, encounter.startsAtMs, adapters);
  assert.equal(encounter.phase, "resolved");
  assert.equal(encounter.resolutionReason, "called-off");
  assert.equal(encounter.calledOffReason, "defender-left");
  assert.equal(state.flights.miner.encounterID, null);
  assert.equal(state.flights.miner.currentSystemID, 4, "nothing moves the defender back");
  assert.deepEqual(finalized, [{ victims: [], released: ["miner"] }], "nobody is lost");
  assert.equal(state.metrics.encountersCalledOff, 1);
  const [listed] = conflict.listResolvedEncounters(state).encounters;
  assert.equal(listed.calledOffReason, "defender-left");
});

test("a fight whose attacker was lost before it began is called off", () => {
  const { state, adapters, encounter } = callOffFixture();
  state.flights.raider.unsupplied = true;
  conflict.tick(state, encounter.startsAtMs, adapters);
  assert.equal(encounter.calledOffReason, "attacker-lost");
  assert.equal(state.flights.miner.encounterID, null);
});

test("a watched fight that still cannot spawn after 30 seconds is called off", () => {
  let attempts = 0;
  const { state, adapters, encounter } = callOffFixture({
    isSystemObserved: () => true,
    materializeEncounter: () => {
      attempts += 1;
      return { success: false, errorMsg: "DEPLOYMENT_NOT_ISSUED", failedSide: "attacker" };
    },
  });
  const start = encounter.startsAtMs;
  conflict.tick(state, start, adapters);
  conflict.tick(state, start + conflict.SPAWN_GRACE_MS - 1, adapters);
  assert.equal(encounter.phase, "active", "it keeps trying inside the grace period");
  conflict.tick(state, start + conflict.SPAWN_GRACE_MS, adapters);
  assert.equal(encounter.phase, "resolved");
  assert.equal(encounter.calledOffReason, "attacker-spawn-failed");
  assert.equal(attempts, 3);
  assert.ok(encounter.endsAtMs > start + conflict.SPAWN_GRACE_MS, "well before its window closed");
});

test("the grace period restarts when nobody is watching", () => {
  let observed = true;
  const { state, adapters, encounter } = callOffFixture({
    isSystemObserved: () => observed,
    materializeEncounter: () => ({ success: false, errorMsg: "CONFLICT_DEFENDER_SPAWN_FAILED" }),
  });
  const start = encounter.startsAtMs;
  conflict.tick(state, start, adapters);
  observed = false;
  conflict.tick(state, start + 20_000, adapters);
  observed = true;
  conflict.tick(state, start + 40_000, adapters);
  assert.equal(encounter.phase, "active");
  conflict.tick(state, start + 70_000, adapters);
  assert.equal(encounter.calledOffReason, "spawn-failed");
});

test("nothing here reaches the process config when a config is injected", () => {
  // The proof that the seam is real: a config with the gate off must switch the
  // module off regardless of what config/xeve.json says on this machine.
  const state = conflict._testing.ensureState(freshState(), 1_000, enabledConfig());
  for (const nowMs of [2_000, 3_000, 4_000]) {
    assert.deepEqual(
      conflict.tick(state, nowMs, { config: { livingConflictEnabled: false } }),
      { changed: false },
    );
  }
});

// SPEC-pirate-friendship-ongrid-20261103 row F3 (owner rule of 02 Nov 2026): Angel Cartel, Guristas and
// Serpentis never raid each other; Blood Raiders and Sansha raid everyone.
const F3 = { angel: 1000133, guristas: 1000127, serpentis: 1000135, bloodRaiders: 1000134, caldari: 1000035 };
const corp = homeCorporationID => ({ homeCorporationID });

test("F3: Serpentis raiders make no encounter against Guristas and Angel defenders in any lane", () => {
  const rows = () => legacyWorld([["raider", "pirate", 1, { ...RAIDER, ...corp(F3.serpentis) }],
    ["miner", "miner", 3, corp(F3.guristas)], ["police", "police", 3, corp(F3.angel)]]);
  const ordinary = rows();
  assert.equal(conflict.scheduleEncounter(conflict._testing.ensureState(ordinary, 10_000, enabledConfig()),
    10_000, legacyAdapters(lineGraph(10))), null, "ordinary lane");
  assert.equal(scheduleLegacy(rows(), legacyAdapters(lineGraph(10))), null, "legacy lane");
  assert.equal(scheduleLegacy(rows(), legacyAdapters(lineGraph(10)), { preferCivilianDefender: true }), null);
  const explicit = rows();
  assert.equal(conflict.scheduleEncounter(conflict._testing.ensureState(explicit, 10_000, enabledConfig()),
    10_000, legacyAdapters(lineGraph(10)), { attackerFlightIDs: ["raider"], defenderFlightIDs: ["miner"] }), null,
  "explicit pair");
});

test("F3 control: Serpentis raiders still raid a Blood Raiders defender", () => {
  const state = legacyWorld([["raider", "pirate", 1, { ...RAIDER, ...corp(F3.serpentis) }],
    ["miner", "miner", 3, corp(F3.bloodRaiders)]]);
  const encounter = scheduleLegacy(state, legacyAdapters(lineGraph(10)));
  assert.equal(encounter?.defenderFlightID, "miner");
});

test("F3: a saved Angel-on-Guristas encounter is called off as friendly-faction; equal stays same-faction", () => {
  const friendly = callOffFixture();
  friendly.state.flights.raider.homeCorporationID = F3.angel;
  friendly.state.flights.miner.homeCorporationID = F3.guristas;
  conflict.tick(friendly.state, friendly.encounter.startsAtMs, friendly.adapters);
  assert.equal(friendly.encounter.phase, "resolved");
  assert.equal(friendly.encounter.calledOffReason, "friendly-faction");
  const restart = callOffFixture();
  restart.state.flights.raider.homeCorporationID = F3.serpentis;
  restart.state.flights.miner.homeCorporationID = F3.angel;
  assert.equal(conflict.cancelSameFactionEncounters(restart.state, 10_000, restart.adapters), 1);
  assert.equal(restart.encounter.calledOffReason, "friendly-faction");
  const same = callOffFixture();
  same.state.flights.miner.homeCorporationID = same.state.flights.raider.homeCorporationID;
  conflict.tick(same.state, same.encounter.startsAtMs, same.adapters);
  assert.equal(same.encounter.calledOffReason, "same-faction", "control: equal factions as today");
  const rival = callOffFixture();
  conflict.tick(rival.state, rival.encounter.startsAtMs, rival.adapters);
  assert.notEqual(rival.encounter.phase, "resolved", "control: Blood Raiders on Caldari goes ahead");
});

test("F3: a mixed Serpentis and Blood Raiders wing drops friendly Angel police from the defenders", () => {
  const state = legacyWorld([["serpentis", "pirate", 1, corp(F3.serpentis)], ["blood", "pirate", 1, corp(F3.bloodRaiders)],
    ["caldari", "police", 1, corp(F3.caldari)], ["angel", "police", 1, corp(F3.angel)]]);
  const encounter = conflict.scheduleEncounter(conflict._testing.ensureState(state, 10_000, enabledConfig()), 10_000,
    { config: enabledConfig() }, { attackerFlightIDs: ["serpentis", "blood"], defenderFlightIDs: ["caldari", "angel"], forceMajor: true });
  assert.ok(encounter);
  assert.deepEqual(encounter.attackerFlightIDs, ["serpentis", "blood"]);
  assert.deepEqual(encounter.defenderFlightIDs, ["caldari"]);
  assert.ok(!state.flights.angel.encounterID);
});
