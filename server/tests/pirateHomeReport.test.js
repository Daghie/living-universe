"use strict";
// b20 home-report: new faction intel is pulled, bounded, player-only and never a call licence.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const radio = require("../src/space/npc/ambientTraffic/hunterReportRelay");
const { createHunterIntel, SENSOR } = require("../src/space/npc/hunterIntel");
const { createPirateHuntCoordinator } = require("../src/space/npc/ambientTraffic/pirateHuntCoordinator");
const { createHuntRateGuard } = require("../src/space/npc/ambientTraffic/pirateHuntRateGuard");
const GURISTAS = 500010, SANSHA = 500019, NOW = 1_000_000;

function fixture({ productionClock = false } = {}) {
  const state = { actors: {}, flights: {} }, dirty = [], standingReads = [], characters = new Map();
  const status = new Map(), standings = new Map(), characterReads = []; let decisionAtMs = NOW;
  function add(id, corporationID = 10, factionID = GURISTAS, role = "highsec_pirate") {
    state.actors[id] = { actorID: id, corporationID, role };
    return state.flights[id] = { flightID: id, family: "pirate", actorIDs: [id], corporationID,
      homeFactionID: factionID, currentSystemID: 12, materialized: true,
      dynamicRouteSpec: { lowsecPolicyRevision: 1 }, doctrineFactionKey: "guristas" };
  }
  const source = add("source"), other = add("other", 20), enemy = add("enemy", 30, SANSHA);
  const relay = radio.createHunterReportRelay({
    factionOf: (_state, f) => f.homeFactionID, decisionClock: productionClock ? undefined : () => decisionAtMs,
    permits: (f, id) => f.allowed !== false && id === 12,
    rawStanding: (id, faction) => { standingReads.push([id, faction]); return standings.get(id) || 0; },
    character: id => { characterReads.push(id); return characters.get(id) || null; },
    observer: f => status.get(f.flightID) || {},
  });
  const report = (characterID = 901, at = NOW, extra = {}) => ({ source: "sighting", observerID: 1,
    observerFlightID: "source", observerCorporationID: 10, observerAllianceID: 0,
    targetID: 90_000 + characterID, targetCharacterID: characterID, typeID: 603, systemID: 12,
    observedAtMs: at, expiresAtMs: at + 60_000, location: { kind: "sighting", position: { x: 1, y: 2, z: 3 } }, ...extra });
  const tick = at => { decisionAtMs = at; relay(state, at, f => dirty.push(f.flightID)); };
  const read = (f = other, at = NOW) => {
    assert.equal(typeof relay.readFactionReports, "function", "the faction store exposes a pull reader");
    return relay.readFactionReports(f, at);
  };
  const list = (at = NOW) => {
    assert.equal(typeof relay.readFactionSightings, "function", "Monitor has a GET-time read-only list");
    return relay.readFactionSightings(at);
  };
  return { state, source, other, enemy, add, relay, report, tick, read, list, dirty, standingReads, characters, characterReads, status, standings };
}

test("HT1 API only: same-faction evidence is readable across corporations; production consumers are deferred", () => {
  const f = fixture(); f.source.huntReport = f.report(); f.tick(NOW);
  assert.equal(f.other.receivedHuntReport, undefined, "faction evidence never becomes a saved receiver field");
  const reports = f.read();
  assert.equal(reports.length, 1); assert.equal(reports[0].targetCharacterID, 901);
  assert.deepEqual(f.read(f.enemy), []);
  reports[0].location.position.x = 999;
  assert.equal(f.read()[0].location.position.x, 1, "a consumer cannot mutate the shared report");
  assert.equal(f.state.calls?.size || 0, 0, "HT3: a report creates no help call");
});

test("HT5: raw positive standing, own corporation and own alliance are excluded after dedupe", () => {
  for (const kind of ["standing", "corporation", "alliance"]) {
    const f = fixture(); f.source.huntReport = f.report();
    if (kind === "standing") f.standings.set(901, 0.01);
    if (kind === "corporation") f.characters.set(901, { corporationID: 10 });
    if (kind === "alliance") { f.state.actors.source.allianceID = 77; f.characters.set(901, { corporationID: 99, allianceID: 77 }); }
    for (let t = 0; t < 10_000; t += 2000) { f.source.huntReport.observedAtMs = NOW + t; f.tick(NOW + t); }
    assert.deepEqual(f.read(f.other, NOW + 8000), [], kind);
    assert.ok(f.standingReads.length <= 1, "even rejected sightings are deduped before standing reads");
  }
  const hostile = fixture(); hostile.standings.set(901, -1); hostile.source.huntReport = hostile.report(); hostile.tick(NOW);
  assert.equal(hostile.read().length, 1, "raw standing <= 0 is non-friendly");
});

test("P1/P3: expiring evidence retains its newer ten-second standing and character dedupe lease", () => {
  const f = fixture(); f.source.huntReport = f.report(); f.tick(NOW + 56_000);
  assert.equal(f.read(f.other, NOW + 56_000).length, 1);
  assert.equal(f.standingReads.length, 1); assert.equal(f.characterReads.length, 1);
  f.source.huntReport = f.report(901, NOW + 60_000);
  f.tick(NOW + 60_000);
  assert.deepEqual(f.read(f.other, NOW + 60_000), [], "original evidence expires even while its lease remains");
  assert.equal(f.standingReads.length, 1, "expiry cannot shorten the ten-second standing lease");
  assert.equal(f.characterReads.length, 1);
  f.tick(NOW + 64_000);
  assert.equal(f.standingReads.length, 1); assert.equal(f.characterReads.length, 1);
  f.tick(NOW + 66_000);
  assert.equal(f.standingReads.length, 2); assert.equal(f.characterReads.length, 2);
  assert.equal(f.read(f.other, NOW + 66_000)[0].observedAtMs, NOW + 60_000);
});

test("HT6/HN3: every shared worker role, escort, call and leaving reporter is exempt", () => {
  for (const role of ["miner", "mining_support", "industrial", "hauler", "salvager", "market_operator", "manufacturer", "ice_miner", "shuttle", "courier", "escort", "police", "combat"]) {
    const f = fixture(); f.state.actors.source.role = role; f.source.huntReport = f.report(); f.tick(NOW);
    assert.deepEqual(f.read(), [], role);
  }
  for (const kind of ["call", "manual", "escape", "fighterEscape", "escort"]) {
    const f = fixture(); f.source.huntReport = f.report();
    if (kind === "call") f.source.missionJourney = { ownerID: "protection:call:1" };
    if (kind === "manual") f.status.set("source", { controller: { manualOrder: { kind: "attack" } } });
    if (kind === "escape") f.status.set("source", { entity: { combatEscape: true } });
    if (kind === "fighterEscape") f.status.set("source", { escaping: true });
    if (kind === "escort") f.source.pirateMiningEscort = true;
    f.tick(NOW); assert.deepEqual(f.read(), [], kind);
  }
});

test("HT8/HT9: NPC pilots, non-home and highsec evidence never enters the faction player index", () => {
  for (const extra of [{ targetActorID: "npc" }, { targetFlightID: "npc" }, { targetNpcCorporationID: 1000035 }, { targetCharacterID: 0 }, { systemID: 99 }]) {
    const f = fixture(); f.source.huntReport = f.report(901, NOW, extra); f.tick(NOW); assert.deepEqual(f.read(), []);
  }
  const f = fixture(); f.source.allowed = false; f.source.huntReport = f.report(); f.tick(NOW); assert.deepEqual(f.read(), []);
});

test("P1/P3: 40 reporting hulls, 200 faction flights, 60 s -> <=6 index renewals, no faction dirty marks or timers", () => {
  const f = fixture();
  for (let i = 0; i < 200; i++) f.add("f" + i, 100 + i);
  let timers = 0; const oldTimeout = global.setTimeout, oldInterval = global.setInterval;
  global.setTimeout = () => { timers++; }; global.setInterval = () => { timers++; };
  let renewals = 0, last = -1;
  try {
    for (let elapsed = 0; elapsed < 60_000; elapsed += 2000) {
      const at = NOW + elapsed;
      for (const flight of [f.source, ...Object.values(f.state.flights).filter(x => /^f\d+$/.test(x.flightID)).slice(0, 39)]) {
        flight.huntReport = f.report(901, at, { observerFlightID: flight.flightID, observerCorporationID: flight.corporationID });
      }
      f.tick(at);
      const reports = f.read(f.other, at);
      assert.ok(reports.length <= 32);
      if (reports[0] && reports[0].observedAtMs !== last) { renewals++; last = reports[0].observedAtMs; }
    }
  } finally { global.setTimeout = oldTimeout; global.setInterval = oldInterval; }
  assert.ok(renewals > 0 && renewals <= 6, String(renewals));
  assert.ok(f.standingReads.length <= 6, "standing read follows faction/target/system dedupe");
  assert.equal(timers, 0);
  assert.equal(f.dirty.filter(id => id === "other" || id === "enemy").length, 0);
  assert.equal(f.other.receivedHuntReport, undefined);
});

test("P3: index stays <=32/faction, expires at 60 s, resets worlds and never changes saved state on a pull", () => {
  const f = fixture();
  for (let i = 0; i < 40; i++) { const flight = f.add("s" + i, 100 + i); flight.huntReport = f.report(1000 + i, NOW, { observerFlightID: flight.flightID, observerCorporationID: 100 + i }); }
  f.tick(NOW); assert.equal(f.read().length, 32);
  const before = JSON.stringify(f.state);
  const rows = f.list(); assert.equal(rows.length, 32);
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ["factionID", "characterID", "systemID", "sightedAtMs", "reporterFlightID", "huntStarted"].sort());
  rows[0].characterID = 0;
  assert.equal(JSON.stringify(f.state), before);
  assert.notEqual(f.list()[0].characterID, 0);
  assert.deepEqual(f.read(f.other, NOW + 60_000), []);
  f.relay({ flights: {}, actors: {} }, NOW + 62_000, () => {});
  assert.deepEqual(f.list(NOW + 62_000), []);
});

test("P2: 128 registered home sensors + 3 players retain the existing <=64 samples per scene tick", () => {
  const intel = createHunterIntel();
  const observers = Array.from({ length: 128 }, (_, i) => ({ itemID: i + 1, kind: "ship", position: { x: i, y: 0, z: 0 } }));
  const players = Array.from({ length: 3 }, (_, i) => ({ itemID: 500 + i, kind: "ship", characterID: 900 + i, position: { x: 10, y: 0, z: 0 } }));
  const scene = { systemID: 12, dynamicEntities: new Map([...observers, ...players].map(e => [e.itemID, e])), staticEntities: [] };
  const controllers = observers.map(() => ({}));
  observers.forEach((e, i) => intel.register(scene, e, controllers[i], NOW));
  observers.forEach((e, i) => intel.update(scene, e, controllers[i], NOW + 10_000));
  assert.ok(intel.metrics(scene).samples <= SENSOR.maxSamplesPerTick);
  assert.ok(intel.metrics(scene).samples > 0);
});

function coordinatorFixture(f) {
  const orders = new Map(), flights = Object.values(f.state.flights);
  const d = { flights: () => flights, flight: id => f.state.flights[id], safe: id => id === 12,
    affiliation: flight => ({ corporationID: flight.corporationID, baseID: 1 }),
    available: flight => !flight.missionJourney, atHome: () => false,
    anchor: systemID => ({ systemID, anchorID: 1 }), hulls: () => 1, strength: () => 1,
    order: (flight, order) => orders.set(flight.flightID, order), mark() {}, log() {},
    journeys: { pathTo: (a, b) => a === b ? [a] : [a, b], assign(id, spec) {
      f.state.flights[id].missionJourney = { ownerID: spec.ownerID, home: { systemID: 12 } }; return { success: true };
    } } };
  return { coordinator: createPirateHuntCoordinator(d), orders };
}

test("HT2 fallback: faction-index evidence alone never starts a hunt", () => {
  const f = fixture(); f.source.huntReport = f.report(); f.tick(NOW);
  const { coordinator } = coordinatorFixture(f);
  assert.equal(f.other.huntReport, undefined);
  assert.equal(coordinator.start(f.other, [], NOW), false);
  assert.equal(f.other.pirateHunt, undefined);
  assert.equal(f.other.huntReport, undefined);
  assert.equal(f.list()[0].huntStarted, false);
});

// Production integration (including the rate-guard caller) is exercised by the world file.
test("HN4 control: the unchanged guard refuses fourth faction start and repeated system within 30 min", () => {
  const guard = createHuntRateGuard();
  for (let i = 0; i < 3; i++) { assert.equal(guard.check(GURISTAS, 12 + i, NOW + i), null); guard.record(GURISTAS, 12 + i, NOW + i); }
  assert.equal(guard.check(GURISTAS, 99, NOW + 4).scope, "faction");
  assert.equal(guard.check(SANSHA, 12, NOW + 4).scope, "system");
  assert.equal(guard.check(SANSHA, 12, NOW + 30 * 60_000), null);
});


test("R0/H2: permitsHunt admits corridor OR own null home, excludes foreign null/highsec", t => {
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  t.mock.method(corridors, "forWorld", () => ({
    corridors: [{ pirateFactionKey: "guristas", homeSystemIDs: [13] }, { pirateFactionKey: "sanshas", homeSystemIDs: [14] }],
    corridorsFor: id => id === 12 ? [{ pirateFactionKey: "guristas" }] : [],
    classify: id => id === 15 ? "highsec" : id === 12 ? "lowsec" : "nullsec",
  }));
  const permits = require("../src/space/npc/ambientTraffic/livingLowsecDeployments").permitsHunt;
  const flight = fixture().source;
  assert.equal(permits(flight, 12, {}), true);
  assert.equal(permits(flight, 13, {}), true, "own null home is authorized");
  assert.equal(permits(flight, 14, {}), false);
  assert.equal(permits(flight, 15, {}), false);
  delete flight.dynamicRouteSpec;
  assert.equal(permits(flight, 15, {}), true, "legacy journey callers retain their policy until reconciliation");
  assert.equal(permits(flight, 15, {}, true), false, "new intel uses strict home geography even for a legacy journey");
  assert.equal(permits(flight, 13, {}, true), true);
});

test("P1: many home hull checks share one standing read per player/faction/system for ten seconds", t => {
  const relay = radio.createHunterReportRelay(); relay({ flights: {}, actors: {} }, NOW, () => {});
  assert.equal(typeof radio.rawHomePlayerStanding, "function");
  const standing = require("../src/services/character/standingRuntime"); let reads = 0;
  t.mock.method(standing, "getCharacterRawStanding", () => { reads++; return 1; });
  const factions = [500010, 500011, 500012, 500019, 500020];
  for (let hull = 0; hull < 128; hull++) for (const faction of factions)
    assert.equal(radio.rawHomePlayerStanding(901, faction, 12, NOW + hull), 1);
  assert.equal(reads, 5, "128 hulls cannot multiply five player/faction/system reads");
  for (const faction of factions) radio.rawHomePlayerStanding(901, faction, 12, NOW + 9999);
  assert.equal(reads, 5);
  for (const faction of factions) radio.rawHomePlayerStanding(901, faction, 12, NOW + 10_000);
  assert.equal(reads, 10, "each decision expires after ten seconds");
  radio.rawHomePlayerStanding(902, GURISTAS, 12, NOW + 10_001);
  assert.equal(reads, 11, "a different pilot cannot inherit another pilot's standing");
});

test("P1: standing decision/report leases share the same 32 faction slots and world reset", t => {
  const f = fixture(); f.tick(NOW);
  for (let id = 1; id <= 32; id++) assert.equal(radio.rawHomePlayerStanding(id, GURISTAS, 12, NOW), 0);
  assert.ok(Number.isNaN(radio.rawHomePlayerStanding(33, GURISTAS, 12, NOW + 1000)));
  assert.equal(f.standingReads.length, 32, "a full set of live leases cannot be evicted to multiply reads");
  assert.equal(radio.rawHomePlayerStanding(1, GURISTAS, 12, NOW + 9999), 0); assert.equal(f.standingReads.length, 32);
  f.source.huntReport = f.report(1); f.tick(NOW + 2000);
  assert.equal(f.read(f.other, NOW + 2000).length, 1, "a standing lease never suppresses the first real index report");
  assert.equal(f.standingReads.length, 32);
  assert.equal(radio.rawHomePlayerStanding(33, GURISTAS, 12, NOW + 12_000), 0); assert.equal(f.standingReads.length, 33);
  f.relay({ flights: {}, actors: {} }, NOW + 12_000, () => {});
  assert.equal(radio.rawHomePlayerStanding(33, GURISTAS, 12, NOW + 12_001), 0); assert.equal(f.standingReads.length, 34);
});

test("P1 clock divergence: world jumps cannot shorten standing or publication leases on the canonical real clock", t => {
  const clocks = require("../src/space/npc/ambientTraffic/livingSimClock");
  let real = NOW;
  const clock = clocks.createLivingSimClock({ store: false, realNow: () => real });
  clocks.setDefaultLivingSimClock(clock); t.after(() => clocks.setDefaultLivingSimClock(null));
  const f = fixture({ productionClock: true });
  f.source.huntReport = f.report(); f.tick(clocks.simNow());
  assert.equal(f.standingReads.length, 1); assert.equal(f.characterReads.length, 1);
  assert.equal(f.read(f.other, clocks.simNow()).length, 1);
  for (const offset of [3_600_000, 7_200_000]) {
    clock.reset(offset);
    f.source.huntReport = f.report(901, clocks.simNow()); f.tick(clocks.simNow());
    assert.deepEqual(f.read(f.other, clocks.simNow()), [], "world-time evidence expires while real leases remain");
    assert.equal(radio.rawHomePlayerStanding(901, GURISTAS, 12), 0);
    assert.equal(f.standingReads.length, 1); assert.equal(f.characterReads.length, 1);
  }
  real += 9999;
  f.source.huntReport = f.report(901, clocks.simNow()); f.tick(clocks.simNow());
  assert.equal(f.standingReads.length, 1); assert.equal(f.characterReads.length, 1);
  real++;
  assert.equal(radio.rawHomePlayerStanding(901, GURISTAS, 12), 0);
  assert.equal(f.standingReads.length, 2, "ten REAL seconds permit the next standing decision");
  real += 2000;
  f.source.huntReport = f.report(901, clocks.simNow()); f.tick(clocks.simNow());
  assert.equal(f.characterReads.length, 2, "publication renews only after its real lease and normal relay cadence");
  assert.equal(f.standingReads.length, 2, "publication reuses the just-renewed shared standing decision");
  assert.equal(f.read(f.other, clocks.simNow())[0].observedAtMs, clocks.simNow());
});

test("P1 clock divergence: leases renew after ten real seconds even when world time advances only four", t => {
  const clocks = require("../src/space/npc/ambientTraffic/livingSimClock");
  let real = NOW;
  const clock = clocks.createLivingSimClock({ store: false, realNow: () => real });
  clocks.setDefaultLivingSimClock(clock); t.after(() => clocks.setDefaultLivingSimClock(null));
  const f = fixture({ productionClock: true }); f.source.huntReport = f.report(); f.tick(clocks.simNow());
  real += 9999; clock.reset(NOW + 2000 - real);
  f.source.huntReport = f.report(901, clocks.simNow()); f.tick(clocks.simNow());
  assert.equal(f.standingReads.length, 1); assert.equal(f.characterReads.length, 1);
  real++; clock.reset(NOW + 4000 - real);
  f.source.huntReport = f.report(901, clocks.simNow()); f.tick(clocks.simNow());
  assert.equal(f.standingReads.length, 2, "the standing lease follows canonical realNow, not four world seconds");
  assert.equal(f.characterReads.length, 2, "the publication lease follows the same real-time source");
  assert.equal(f.read(f.other, clocks.simNow())[0].observedAtMs, NOW + 4000);
});
