"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { chooseScoutAnchor } = require("../src/_secondary/pirateScouts");
const { world, PLANET, STATION, GATE_LOW, GATE_HIGH, SITE, SITE_2 } = require("./helpers/scoutAnchorWorld");

// Scout anchor (CPL decision 1 Nov 2026): virtualHunterIntel only reports prey that sit at the SAME public
// anchor the scout holds, and a scout used to hold the first planet/station of the system, where no prey sits.
// So the scouts of a new world never saw a miner. The anchor is now where the prey is.

const ids = a => Number(a?.itemID || a?.stationID);

test("anchor order: where the prey sits > a mining site > a stargate > planet or station", () => {
  const anchors = [PLANET, STATION, GATE_HIGH, GATE_LOW, SITE, SITE_2];
  const siteAnchors = [SITE, SITE_2];
  assert.equal(ids(chooseScoutAnchor({ anchors, preyCounts: new Map([[150, 2], [500, 1]]), siteAnchors })), 150, "most prey wins over site and gate");
  assert.equal(ids(chooseScoutAnchor({ anchors, preyCounts: new Map(), siteAnchors })), 650, "no prey: the mining site (lowest ID)");
  assert.equal(ids(chooseScoutAnchor({ anchors, preyCounts: new Map(), siteAnchors: [] })), 300, "no site: the stargate (lowest ID)");
  assert.equal(ids(chooseScoutAnchor({ anchors: [PLANET, STATION], preyCounts: new Map() })), 100, "no gate: the first planet or station, as before");
  assert.equal(chooseScoutAnchor({ anchors: [], preyCounts: new Map() }), null);
});

test("anchor ties go to the lowest anchor ID, and a prey anchor outside the system is ignored", () => {
  const anchors = [PLANET, GATE_HIGH, SITE, SITE_2];
  assert.equal(ids(chooseScoutAnchor({ anchors, preyCounts: new Map([[700, 3], [650, 3], [500, 1]]) })), 650);
  assert.equal(ids(chooseScoutAnchor({ anchors, preyCounts: new Map([[999, 9], [500, 1]]) })), 500, "999 is not an anchor of this system");
  assert.equal(ids(chooseScoutAnchor({ anchors, preyCounts: new Map([[700, 0]]), siteAnchors: [] })), 500, "a zero count is no prey");
});

test("a scout sent to a system holds where the miner holds, sights it and starts a hunt", () => {
  const w = world();
  w.tick(10);
  const scout = w.flights.scout;
  assert.equal(scout.missionJourney?.kind, "pirate_scout_patrol", "the scout took its patrol");
  assert.equal(scout.missionJourney.destination.systemID, 1);
  assert.equal(scout.missionJourney.destination.anchorID, 700, "it holds at the miner's site, not the first planet (100)");
  // Arrival: the journey is holding at its destination in the system.
  scout.currentSystemID = 1;
  scout.missionJourney.status = "arrived";
  scout.missionJourney.stage = "holding";
  w.tick(20000);
  assert.ok(w.state.metrics.virtualHuntObservations >= 1, "the intel recorded a sighting of the miner");
  assert.equal(scout.pirateHunt?.phase, "stalking");
  assert.ok(w.logs.some(line => line.includes("[PirateHunt] scout:") && line.includes("scout-discovery")), w.logs.join("\n"));
});

test("with no prey in the system a scout holds the mining site", () => {
  const w = world({ preyFlights: 0 });
  w.tick(10);
  assert.equal(w.flights.scout.missionJourney.destination.anchorID, 700, "the site");
});

test("the prey map is built once per tick however many scouts ask, and each system's sites are read once", () => {
  const reads = { n: 0 };
  const w = world({ extraScouts: 30, preyFlights: 40, countFamilyReads: reads });
  w.tick(10);
  const firstTick = reads.n;
  assert.ok(firstTick > 0);
  assert.ok(firstTick <= 3 * 40, `prey flights are read a constant number of times per tick (${firstTick} reads for 40 flights)`);
  assert.ok(w.calls.sites <= 4, `site lookups are per system, not per scout (${w.calls.sites} for 31 scouts)`);
  const claimed = Object.values(w.flights).filter(f => f.pirateRole === "scout" && f.missionJourney?.destination?.anchorID === 700).length;
  assert.equal(claimed, 31, "every scout was sent to the prey anchor");
  const before = reads.n;
  w.tick(40000);
  assert.ok(reads.n - before <= 3 * 40, "the second tick costs the same, not more");
});

test("a scout that cannot patrol says why once, and says it again only after a patrol started in between", () => {
  const w = world({ preyFlights: 0 });
  w.flights.scout.dynamicRouteSpec.offensiveSystemIDs = [2]; // only its own system: no candidate
  w.tick(10);
  w.tick(70000);
  w.tick(140000);
  const said = w.logs.filter(line => line.includes("scout patrol not started"));
  assert.equal(said.length, 1, said.join("\n"));
  assert.match(said[0], /\[PirateHunt\] scout: scout patrol not started: no-candidate-system-within-reach/);
  assert.equal(w.flights.scout.missionJourney, undefined, "logging changed no behaviour: still no patrol");
  w.flights.scout.dynamicRouteSpec.offensiveSystemIDs = [1];
  w.tick(210000); // claims now
  assert.equal(w.flights.scout.missionJourney?.kind, "pirate_scout_patrol");
  w.flights.scout.missionJourney = undefined;
  w.flights.scout.dynamicRouteSpec.offensiveSystemIDs = [2];
  w.tick(300000);
  assert.equal(w.logs.filter(line => line.includes("scout patrol not started")).length, 2, "told again after a patrol in between");
});

test("the gate fallback rotates per turn through the gates by ID; prey and site picks do not rotate", () => {
  const anchors = [PLANET, GATE_HIGH, GATE_LOW];
  const gate = turn => ids(chooseScoutAnchor({ anchors, preyCounts: new Map(), turn }));
  assert.deepEqual([0, 1, 2, 3].map(gate), [300, 500, 300, 500]);
  assert.equal(gate(undefined), 300, "no turn: the lowest gate, as the unrotated order says");
  assert.equal(ids(chooseScoutAnchor({ anchors: [...anchors, SITE], preyCounts: new Map(), siteAnchors: [SITE], turn: 1 })), 700, "a site does not rotate");
  assert.equal(ids(chooseScoutAnchor({ anchors, preyCounts: new Map([[100, 1]]), turn: 1 })), 100, "prey does not rotate");
});

test("a scout that comes back to a system holds a different gate (its last visit time turns the choice)", () => {
  const turnTo = visitMs => {
    const w = world({ preyFlights: 0, mine: false });
    w.flights.scout.scoutVisits = { 1: visitMs };
    w.tick(10);
    return w.flights.scout.missionJourney.destination.anchorID;
  };
  assert.equal(turnTo(0), 300, "never visited: the lowest gate");
  assert.equal(turnTo(1000), 500, "visited at t=1s: the turn moves to the second gate");
  assert.equal(turnTo(2000), 300, "and round again");
});

test("work count at 1,500 flights: one prey map per tick and the build is cheap", () => {
  const { groupPreyBySystem } = require("../src/space/npc/ambientTraffic/virtualHunterIntel");
  const reads = { n: 0 };
  const w = world({ extraScouts: 31, preyFlights: 1500, countFamilyReads: reads });
  // Spread the prey over 30 systems except the one the scouts are sent to, so a crowded system is not the only case.
  Object.values(w.flights).filter(f => f.family === "miner").forEach((f, i) => { if (i % 5) f.currentSystemID = 10 + (i % 30); });
  const flights = Object.values(w.flights);
  groupPreyBySystem(flights); // warm
  // Best CPU time of 7 builds, not one wall-clock sample: a GC pause or a descheduled slice on a
  // loaded host made the single sample fail while the work was unchanged (#343). Same 5 ms bar.
  const samples = [];
  let map;
  for (let i = 0; i < 7; i += 1) {
    const c0 = process.threadCpuUsage();
    map = groupPreyBySystem(flights);
    const c1 = process.threadCpuUsage(c0);
    samples.push((c1.user + c1.system) / 1000);
  }
  const ms = Math.min(...samples);
  console.log(`prey map for ${flights.length} flights in ${ms.toFixed(3)} ms, ${map.size} systems`);
  assert.ok(ms < 5, `the map build took ${ms} ms`);
  reads.n = 0;
  w.tick(10);
  const perTick = reads.n;
  assert.ok(perTick <= 3 * 1500, `1,500 prey flights read a constant number of times in a tick (${perTick})`);
  reads.n = 0;
  w.tick(40000);
  assert.ok(reads.n <= 3 * 1500, "the next tick costs the same, not more");
});

// LU Logic condition: the map counts only prey the intel could report to THIS scout.
const sentTo = options => {
  const w = world(options);
  w.tick(10);
  return w.flights.scout.missionJourney.destination.anchorID;
};

test("prey the scout could report decides the anchor: a bigger crowd of hostile, supplied miners wins (control)", () => {
  assert.equal(sentTo({ crowd: [{ n: 3, corporationID: 40, anchorID: 150 }] }), 150, "3 hostile miners at the station beat 1 at the site");
});

test("prey that is friendly to that scout (its own corporation) is not counted", () => {
  assert.equal(sentTo({ crowd: [{ n: 3, corporationID: 10, anchorID: 150 }] }), 700, "3 own-corporation miners do not attract the scout");
});

test("prey that is not fully supplied is not counted", () => {
  assert.equal(sentTo({ crowd: [{ n: 3, corporationID: 40, anchorID: 150, issued: false }] }), 700, "the intel only reports supplied prey");
});

test("the answer is cached per corporation and alliance, so two scouts can pick differently in one tick", () => {
  const w = world({ crowd: [{ n: 3, corporationID: 40, anchorID: 150, alliance: 77 }],
    affiliation: id => ({ factionID: id === 10 ? 500012 : id === 11 ? 500019 : 500001 }) });
  w.flights.other = { ...w.flights.scout, flightID: "other", actorIDs: ["other-pilot"] };
  w.state.actors["other-pilot"] = { actorID: "other-pilot", shipTypeID: 2, corporationID: 11, pilot: {}, stockReservationID: "reservation:other-pilot" };
  w.state.actors["scout-pilot"].pilot = { allianceID: 77 };
  w.tick(10);
  assert.equal(w.flights.scout.missionJourney.destination.anchorID, 700, "the scout in the miners' alliance skips them");
  assert.equal(w.flights.other.missionJourney.destination.anchorID, 150, "the other corporation sees them as prey");
});

// LU Mining conditions (1 Nov 2026): never the scout's own faction, never allied pirate wings, never highsec.
test("a miner of the scout's own faction (another corporation) is not prey, and neither is a pirate mining wing", () => {
  const sameFaction = id => ({ factionID: id === 10 || id === 12 ? 500012 : 500001 });
  assert.equal(sentTo({ affiliation: sameFaction, crowd: [{ n: 3, corporationID: 12, anchorID: 150 }] }), 700, "corporation 12 shares the scout's faction");
  assert.equal(sentTo({ crowd: [{ n: 3, corporationID: 40, anchorID: 150, family: "pirate" }] }), 700, "pirate mining wings (family pirate) are never prey");
});

test("a highsec system gets no scout: nothing is claimed, so nothing is held there", () => {
  const w = world({ hunting: id => id !== 1 });
  w.tick(10);
  assert.equal(w.flights.scout.missionJourney, undefined, "system 1 is not a hunting ground");
  assert.ok(w.logs.some(line => line.includes("scout patrol not started")), "and the scout says why");
});

test("the hunt start has a rate-guard seam: when it says no, a sighting starts no hunt", () => {
  const asked = [];
  const w = world({ huntStartAllowed: (flight, nowMs) => { asked.push([flight.flightID, nowMs]); return false; } });
  w.tick(10);
  const scout = w.flights.scout;
  scout.currentSystemID = 1; scout.missionJourney.status = "arrived"; scout.missionJourney.stage = "holding";
  w.tick(70000);
  assert.ok(w.state.metrics.virtualHuntObservations >= 1, "the sighting still happens");
  assert.ok(asked.some(([id, now]) => id === "scout" && now === 70000), "the guard was asked about the scout");
  assert.equal(scout.pirateHunt, undefined, "and no hunt started");
  const open = world({});
  open.tick(10);
  const s2 = open.flights.scout;
  s2.currentSystemID = 1; s2.missionJourney.status = "arrived"; s2.missionJourney.stage = "holding";
  open.tick(70000);
  assert.equal(s2.pirateHunt?.phase, "stalking", "without a guard, the same sighting starts one");
});

test("a miner employed by a pirate corporation (any other pirate faction) is not prey", () => {
  const angel = id => ({ factionID: id === 10 ? 500010 : id === 41 ? 500011 : 500001 });
  assert.equal(sentTo({ affiliation: angel, crowd: [{ n: 3, corporationID: 41, anchorID: 150 }] }), 700, "Angel Cartel miners are not prey for a Guristas scout");
  assert.equal(sentTo({ affiliation: id => ({ factionID: id === 10 ? 500010 : 500001 }), crowd: [{ n: 3, corporationID: 42, anchorID: 150 }] }), 150, "control: empire miners are");
});

// IPL should-fix (1 Nov 2026): a miner that fled into a station (fleeShelter) is docked on paper-duty, still located at
// its belt by virtualHuntLocation, and must be neither sighted nor counted when the anchor is chosen.
test("a miner sheltering in a station after an escape is not prey: not counted, not sighted", () => {
  assert.equal(sentTo({ crowd: [{ n: 3, corporationID: 40, anchorID: 150, sheltered: true }] }), 700, "three sheltered miners do not pull the scout");
  const w = world({ preyFlights: 0, crowd: [{ n: 2, corporationID: 40, anchorID: 700, sheltered: true }] });
  w.tick(10);
  const scout = w.flights.scout;
  scout.currentSystemID = 1; scout.missionJourney.status = "arrived"; scout.missionJourney.stage = "holding";
  w.tick(70000);
  assert.ok(!(w.state.metrics.virtualHuntObservations > 0), "nothing was sighted");
  assert.equal(scout.pirateHunt, undefined, "and no hunt");
  const { groupPreyBySystem } = require("../src/space/npc/ambientTraffic/virtualHunterIntel");
  const fleeing = { flightID: "a", family: "miner", currentSystemID: 1, fleeShelter: { systemID: 1 } };
  const working = { flightID: "b", family: "miner", currentSystemID: 1 };
  assert.deepEqual(groupPreyBySystem([fleeing, working]).get(1).map(f => f.flightID), ["b"]);
});

// CPL should-fix (1 Nov 2026): the physical path, a hull in a scene sighted by a Guristas scout. Corporation 41 is
// Angel Cartel, 42 an empire corporation. Materialized flights are invisible to the virtual intel, so only the
// report under test can start anything.
const PREY_FACTIONS = id => ({ factionID: id === 10 ? 500010 : id === 41 ? 500011 : 500001 });
function sightingWorld({ scoutSystems = [1], reports = () => [], affiliation = PREY_FACTIONS } = {}) {
  const w = world({ preyFlights: 0, affiliation,
    scout: { flightID: "scout", family: "pirate", pirateRole: "scout", currentSystemID: 2, actorIDs: ["scout-pilot"], entityIDs: [],
      dynamicRouteSpec: { offensiveSystemIDs: scoutSystems } },
    crowd: [{ n: 1, corporationID: 41, anchorID: 700 }, { n: 1, corporationID: 42, anchorID: 700 }] });
  const rival = w.flights["crowd-flight-0-0"], hauler = w.flights["crowd-flight-1-0"];
  rival.materialized = true; hauler.materialized = true;
  w.tick(10);
  const scout = w.flights.scout;
  scout.currentSystemID = 1; scout.missionJourney.status = "arrived"; scout.missionJourney.stage = "holding";
  const sighting = (fields, observedAtMs = 69000) => ({ source: "sighting", certainty: "confirmed", observerFlightID: "scout", typeID: 1,
    systemID: 1, observedAtMs, expiresAtMs: observedAtMs + 60000, ...fields });
  const onFlight = (flight, observedAtMs) => sighting({ targetID: `hull:${flight.flightID}`, targetFlightID: flight.flightID,
    targetActorID: flight.actorIDs[0] }, observedAtMs);
  return { ...w, scout, rival, hauler, sighting, onFlight };
}

test("a pirate-employed flight sighted in a scene starts no hunt; an empire hauler starts one as before", () => {
  const rival = sightingWorld();
  rival.scout.huntReport = rival.onFlight(rival.rival);
  rival.tick(70000);
  assert.equal(rival.scout.pirateHunt, undefined, "an Angel wing is not prey for a Guristas scout");
  const hauler = sightingWorld();
  hauler.scout.huntReport = hauler.onFlight(hauler.hauler);
  hauler.tick(70000);
  assert.equal(hauler.scout.pirateHunt?.phase, "stalking", "control: the empire hauler is");
  assert.equal(hauler.scout.pirateHunt.report.targetFlightID, hauler.hauler.flightID);
});

test("a hull known only by its corporation is judged the same way; a player sighting still starts a hunt", () => {
  const start = fields => {
    const w = sightingWorld();
    w.scout.huntReport = w.sighting({ targetID: 777, ...fields });
    w.tick(70000);
    return w.scout.pirateHunt?.phase;
  };
  assert.equal(start({ targetNpcCorporationID: 41 }), undefined, "Angel Cartel hull");
  assert.equal(start({ targetNpcCorporationID: 42 }), "stalking", "control: empire hull");
  assert.equal(start({ targetCharacterID: 92000991 }), "stalking", "control: a player");
});

test("a newer sighting of a rival pirate does not take the hunt from the player", () => {
  const w = sightingWorld();
  w.scout.huntReport = w.onFlight(w.rival, 69500);
  w.scout.receivedHuntReport = w.sighting({ targetID: 777, targetCharacterID: 92000991 }, 69000);
  w.tick(70000);
  assert.equal(w.scout.pirateHunt?.phase, "stalking");
  assert.equal(w.scout.pirateHunt.report.targetID, 777, "the player, not the rival wing");
});

test("a sighting of a rival pirate does not hold the scout on station; a sighting of prey does", () => {
  const moved = report => {
    const w = sightingWorld({ scoutSystems: [1, 3] });
    w.scout.huntReport = report(w);
    w.tick(70000);
    return w.scout.scoutVisits?.[3] === 70000;
  };
  assert.equal(moved(w => w.onFlight(w.rival)), true, "only a rival in sight: the patrol moves on");
  assert.equal(moved(w => w.onFlight(w.hauler)), false, "control: prey in sight holds the scout");
});

test("a running hunt does not add a rival pirate as an extra target; other sightings still join", () => {
  const targetsWith = extra => {
    const w = sightingWorld();
    w.scout.huntReport = w.onFlight(w.hauler, 69500);
    w.scout.receivedHuntReport = extra(w);
    w.tick(70000);
    w.tick(71000);
    assert.equal(w.scout.pirateHunt.phase, "stalking", "the hunt carries on");
    assert.equal(w.scout.pirateHunt.report.targetFlightID, w.hauler.flightID, "on the empire hauler");
    return w.scout.pirateHunt.targets.map(r => r.targetActorID || r.targetID);
  };
  assert.deepEqual(targetsWith(w => w.onFlight(w.rival)), ["crowd-1-0"], "the rival is not on the list");
  assert.deepEqual(targetsWith(w => w.sighting({ targetID: 777, targetCharacterID: 92000991 })), ["crowd-1-0", 777], "control: a player is");
});

// Owner rule of 02 Nov 2026: the pirate-employed hull a Guristas scout may hunt is Blood Raiders or Sansha, not Angel.
test("a hunt already on a pirate-employed flight runs on, and the Gridcheck trigger is not filtered", async () => {
  const w = sightingWorld({ affiliation: id => ({ factionID: id === 10 ? 500010 : id === 41 ? 500012 : 500001 }) });
  w.scout.huntReport = w.onFlight(w.rival);
  // Stops the natural start, not the trigger, which calls the coordinator itself.
  // The trigger is unfiltered except for friendly factions (owner rule 02 Nov 2026; the Angel half below).
  const triggered = w.hunts.requestInTick(({ coordinator, reports, nowMs }) => coordinator.start(w.scout, reports(w.scout), nowMs));
  w.tick(70000);
  assert.equal(await triggered, true, "the trigger starts the hunt");
  assert.equal(w.scout.pirateHunt.report.targetFlightID, w.rival.flightID);
  w.tick(71000);
  assert.equal(w.scout.pirateHunt.phase, "stalking", "the running hunt is not ended");
  const trio = sightingWorld();
  trio.scout.huntReport = trio.onFlight(trio.rival);
  const refused = trio.hunts.requestInTick(({ coordinator, reports, nowMs }) => coordinator.start(trio.scout, reports(trio.scout), nowMs));
  trio.tick(70000);
  assert.equal(await refused, false, "a friendly Angel hull is no target, by the trigger either");
  assert.equal(trio.scout.pirateHunt, undefined);
});

// SPEC-pirate-friendship-ongrid-20261103 row F5 (owner rule of 02 Nov 2026, ends the 1 Nov stopgap): Blood Raiders
// and Sansha scouts hunt every other faction's miners, pirate or not; the Angel / Guristas / Serpentis trio never
// hunt each other. Corporation 10 is the scout's, 40 the prey's.
const PIRATE = { guristas: 500010, angel: 500011, bloodRaiders: 500012, sansha: 500019, serpentis: 500020 };
const factionsOf = (scoutFaction, preyFaction) => id => ({ factionID: id === 10 ? scoutFaction : id === 40 ? preyFaction : 500001 });
function scoutHunt(scoutFaction, preyFaction) {
  const w = world({ affiliation: factionsOf(scoutFaction, preyFaction) });
  w.tick(10);
  const scout = w.flights.scout;
  scout.currentSystemID = 1; scout.missionJourney.status = "arrived"; scout.missionJourney.stage = "holding";
  w.tick(20000);
  return { sighted: w.state.metrics.virtualHuntObservations > 0, phase: scout.pirateHunt?.phase };
}
const PAIRS_PREY = [["bloodRaiders", "angel"], ["guristas", "sansha"], ["sansha", "bloodRaiders"]];

for (const [scout, prey] of PAIRS_PREY) {
  test(`F5: a ${scout} scout counts ${prey} miners for its anchor, sights one and hunts it`, () => {
    assert.equal(sentTo({ affiliation: factionsOf(PIRATE[scout], PIRATE[prey]),
      crowd: [{ n: 3, corporationID: 40, anchorID: 150 }] }), 150, "the miners pull the scout");
    assert.deepEqual(scoutHunt(PIRATE[scout], PIRATE[prey]), { sighted: true, phase: "stalking" });
  });
}

for (const prey of ["angel", "serpentis"]) {
  test(`F5 control: a Guristas scout neither counts nor hunts ${prey} miners`, () => {
    assert.equal(sentTo({ affiliation: factionsOf(PIRATE.guristas, PIRATE[prey]),
      crowd: [{ n: 3, corporationID: 40, anchorID: 150 }] }), 700);
    assert.equal(scoutHunt(PIRATE.guristas, PIRATE[prey]).phase, undefined);
  });
}

test("F5 control: an empire miner is still hunted by a Blood Raiders scout", () => {
  assert.equal(scoutHunt(PIRATE.bloodRaiders, 500001).phase, "stalking");
});
