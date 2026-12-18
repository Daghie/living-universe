"use strict";

// The real feed: LU Combat Pilot Logic's calls.onAttack, wired by the danger map's one wiring
// point (_secondary/livingDangerMap/server.js).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCalls } = require("../src/_secondary/livingCombatPilots");
const { createDangerMap, wireFeed, setSharedForTests } = require("../src/_secondary/livingDangerMap");
const service = require("../src/_secondary/livingDangerMap/server");
const engine = require("../src/modApi");

const F = 500020;
const T0 = 1_800_000_000_000;

test("calls.report / emitAttack from players, LU pirates and virtual encounters turn the faction's system red", () => {
  const map = createDangerMap({ now: () => T0, log: () => {} });
  setSharedForTests(map);
  const calls = createCalls({ now: () => T0, log: { warn() {} } });
  try {
    assert.equal(wireFeed(calls.onAttack.subscribe), true);
    calls.report({ factionID: F, victimFlightID: "living_flight_1", victimRole: "hauler", attackerCharacterID: 9, systemID: 30000142, atMs: T0 });
    calls.report({ factionID: F, victimFlightID: "living_flight_2", victimRole: "miner", attackerFlightID: "living_flight_77", systemID: 30000144, atMs: T0 });
    calls.emitAttack({ factionID: F, systemID: 30000143, attackerFlightID: "living_flight_78", source: "virtual", atMs: T0 });
    for (const systemID of [30000142, 30000144, 30000143]) assert.equal(map.isRed(F, systemID, T0), true, String(systemID));
    assert.equal(map.version(F, 30000142), 1);
    // a repeat inside the throttle never reaches the map; a new attacker in the same system only refreshes
    calls.report({ factionID: F, victimFlightID: "living_flight_1", victimRole: "hauler", attackerCharacterID: 9, systemID: 30000142, atMs: T0 + 1000 });
    calls.report({ factionID: F, victimFlightID: "living_flight_1", victimRole: "hauler", attackerCharacterID: 10, systemID: 30000142, atMs: T0 + 2000 });
    assert.equal(map.version(F, 30000142), 1);
    assert.equal(map.redUntil(F, 30000142, T0 + 2000), T0 + 2000 + 30 * 60_000);
  } finally {
    setSharedForTests(null);
  }
});

test("the service's wiring point subscribes to the shared combat calls once", () => {
  const map = createDangerMap({ now: () => T0, log: () => {} });
  setSharedForTests(map);
  try {
    service.exec();
    service.exec();
    engine.livingCombatPilots.calls.emitAttack({ factionID: F, systemID: 30000150, attackerCharacterID: 5, atMs: T0 });
    assert.equal(map.isRed(F, 30000150, T0), true);
    assert.equal(map.stats().attacks, 1, "one subscription, not two");
  } finally {
    setSharedForTests(null);
  }
});
