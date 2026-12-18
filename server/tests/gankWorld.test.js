"use strict";
// Against the real Living Universe plan: which wings may hunt a player. A non-police combat wing with a warp
// scrambler or disruptor in its doctrine may; no probe launcher is fitted or simulated (owner 2 Dec 2026).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

function build() {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const T1 = 1_700_000_000_000;
  const economy = {
    shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
    actorCarriesFreight: () => false, getFlightCargo: () => [],
    registerReplacementLoss: () => [], registerSalvageOpportunity() {},
  };
  const config = { ...require("../src/config"), livingUniverseCorporationStockEnabled: true, livingConflictEnabled: false,
    livingUniverseMaterializationsPerTick: 10, livingUniverseGankEnabled: true };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy, config });
  const state = runtime.plan.buildPopulationPlan(1000, T1);
  runtime._testing.setRuntimeStateForTest(state, T1);
  return { runtime, state, T1 };
}

test("combat wings with a point can hunt a player; police, miners and haulers never", { skip, timeout: 170000 }, () => {
  const { runtime, state } = build();
  const capability = runtime.gank.capability;
  assert.ok(capability, "the gank exposes the hunt capability");
  const byFamily = {};
  for (const flight of Object.values(state.flights)) {
    const actors = (flight.actorIDs || []).map(id => state.actors[id]).filter(Boolean);
    const hunt = capability.capable(flight, actors);
    const row = byFamily[flight.family] || (byFamily[flight.family] = { capable: 0, none: 0 });
    row[hunt ? "capable" : "none"] += 1;
  }
  for (const family of ["police", "miner", "hauler"]) {
    const row = byFamily[family] || { capable: 0 };
    assert.equal(row.capable, 0, family + " wings never hunt a player: " + JSON.stringify(byFamily));
  }
  const total = Object.values(byFamily).reduce((n, row) => n + row.capable, 0);
  assert.ok(total > 0, "some real wing can hunt: " + JSON.stringify(byFamily));
  console.log("hunt-capable wings by family:", JSON.stringify(byFamily));
});

// Issue 603: the living runtime's raw-standings port behind the no-gank-on-friends guard. Stock reads are stubbed (no
// world read): an NPC corporation is never walked, a player corporation's row counts, and a failed read refuses the gank.
test("issue 603: the standings port reads the character, then a player corporation only; a failed read refuses", { skip, timeout: 170000 }, () => {
  const standingRuntime = require("../src/services/character/standingRuntime");
  const saved = { raw: standingRuntime.getCharacterRawStanding, corp: standingRuntime.listCorporationStandings };
  const reads = { raw: 0, corp: 0 };
  let corpRows = [];
  let raw = 0;
  standingRuntime.getCharacterRawStanding = () => { reads.raw += 1; return raw; };
  standingRuntime.listCorporationStandings = () => { reads.corp += 1; return corpRows; };
  try {
    const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
    const space = require("../src/space/runtime");
    const economy = { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
      actorCarriesFreight: () => false, getFlightCargo: () => [], registerReplacementLoss: () => [], registerSalvageOpportunity() {} };
    const config = { ...require("../src/config"), livingUniverseGankEnabled: true };
    const { gank } = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy, config });
    const wing = { flight: { flightID: "w", homeFactionID: 500010 } };
    const npcCorpPlayer = { characterID: 90000001, corporationID: 1000044 };
    const playerCorpPlayer = { characterID: 90000001, corporationID: 98000001 };

    corpRows = [{ fromID: 500010, standing: 5 }];
    assert.equal(gank.friendly(npcCorpPlayer, wing), false, "an NPC corporation is never read");
    assert.equal(reads.corp, 0);
    assert.equal(gank.friendly(playerCorpPlayer, wing), true, "a player corporation's positive row counts");
    corpRows = [{ fromID: 500011, standing: 5 }, { fromID: 500010, standing: 0 }];
    assert.equal(gank.friendly(playerCorpPlayer, wing), false, "another faction's row and an exact 0 do not");
    raw = 1e-16;
    assert.equal(gank.friendly(npcCorpPlayer, wing), false, "a float residue counts as zero (standingSign)");
    raw = 0.3;
    assert.equal(gank.friendly(npcCorpPlayer, wing), true, "the character's own raw standing");
    standingRuntime.getCharacterRawStanding = () => { throw new Error("boom"); };
    assert.equal(gank.friendly(npcCorpPlayer, wing), "standing_read_failed", "a failed read refuses the gank, under its own reason");
  } finally {
    standingRuntime.getCharacterRawStanding = saved.raw;
    standingRuntime.listCorporationStandings = saved.corp;
  }
});
