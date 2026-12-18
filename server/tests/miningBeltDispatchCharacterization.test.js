"use strict";
// L13 (PLAN-perf-scale 19 Nov 2026) characterization: the belt occupancy index
// must answer exactly as the b28 index did. Seeded worlds with every flight shape
// createPass reads (expeditions, returns, manifests, reservations, anomalies,
// hired crews); every key/isBelt/canUse/select answer, plus answers after claims
// and transfers inside one pass, is folded into one digest recorded on b28
// (3b7e5600a). RECORD=1 prints the digest instead of asserting it.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createMiningBeltDispatch } = require("../src/_secondary/miningBeltDispatch");

// Recorded on b28 3b7e5600a (old createPass, before any L13 change).
const B28_DIGEST = "6ccc53e15b6d21700bfdf1bf886413ce56dabd79";

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function scenario(seed) {
  const random = rng(seed), pick = list => list[Math.floor(random() * list.length)], chance = p => random() < p;
  const systems = [1, 2, 3, 4, 5, 6];
  const belts = new Map(systems.map(id => [id, Array.from({ length: id === 6 ? 0 : 1 + (id % 4) },
    (_, i) => ({ itemID: id * 100 + i, position: { x: i, y: 0, z: 0 } }))]));
  const beltIDs = systems.flatMap(id => belts.get(id).map(b => b.itemID));
  const routes = new Map();
  for (const systemID of systems) for (const family of ["ore", "ice"]) {
    const list = belts.get(systemID);
    routes.set(`${family}:${systemID}`, { routeID: `${family}:${systemID}`, kind: chance(0.9) ? "duty" : "network",
      systemID, resourceFamily: family, dutyAnchorID: family === "ore" && list.length ? pick(list).itemID : 700 + systemID,
      ...(family === "ice" ? { generatedResourceSite: true } : {}) });
  }
  const routeIDs = [...routes.keys()];
  const anomaly = systemID => ({ systemID, kind: "duty", resourceFamily: "ore", oreAnomaly: chance(0.85),
    instanceID: pick([0, 11, 12, 13]), siteID: pick([501, 502, 503]), anchorID: pick([501, 502, 503]),
    dutyAnchorID: pick([501, 502, 503]) });
  const beltSite = systemID => {
    const list = belts.get(systemID);
    const beltID = list.length && chance(0.85) ? pick(list).itemID : pick(beltIDs.concat([999]));
    return { systemID, kind: chance(0.9) ? "duty" : undefined, resourceFamily: pick(["ore", "ore", "ore", "ice", undefined]),
      ...(chance(0.5) ? { dutyAnchorID: beltID } : chance(0.5) ? { anchorID: beltID } : { beltID }) };
  };
  const iceSite = systemID => ({ systemID, siteID: pick([801, 802]), generatedResourceSite: true, resourceFamily: pick(["ice", "gas"]),
    anchorID: pick([801, 802]), dutyAnchorID: pick([801, 802]) });
  const anySite = () => { const systemID = pick(systems); return pick([beltSite, beltSite, anomaly, iceSite])(systemID); };
  const statuses = ["outbound", "rendezvous", "mining", "returning", "delivering", "settling", "complete", "lost", "failed", "cancelled"];
  const op = (key) => ({ ownerID: `${key}:${Math.floor(random() * 5)}`, status: pick(statuses), typeID: pick([0, 1230, 16262]),
    ...(chance(0.8) ? { site: anySite() } : {}), ...(chance(0.3) ? { resourceFamily: pick(["ore", "ice", "gas"]) } : {}) });
  const manifest = () => ({ systemID: pick(systems), beltID: pick(beltIDs.concat([0, 999])), resourceFamily: pick(["ore", "ore", "ice"]),
    ...(chance(0.5) ? { currentSite: anySite() } : {}), ...(chance(0.2) ? { depositedAtMs: 5 } : {}),
    ...(chance(0.3) ? { depositStatus: pick(["pending", "delivered", "credited", "empty", "lost"]) } : {}),
    ...(chance(0.2) ? { completedAtMs: 4 } : {}) });
  const flights = {};
  const count = 20 + Math.floor(random() * 40);
  for (let i = 0; i < count; i++) {
    const id = `f${i}`;
    const flight = { flightID: id, family: chance(0.75) ? "miner" : pick(["hauler", "escort"]),
      phase: pick(["docked", "lost", "duty", "virtual_duty_departure", "returning_to_station", "travel"]),
      currentSystemID: pick(systems), routeID: pick(routeIDs), actorIDs: chance(0.5) ? [i] : [i, i + 1000],
      resourceFamily: pick(["ore", "ore", "ice", undefined]) };
    if (chance(0.15)) flight.pirateMining = { resource: "ore" };
    if (chance(0.05)) flight.pirateMiningEscort = true;
    if (chance(0.15)) flight.lowsecExpedition = op("low");
    if (chance(0.1)) flight.knownSpaceIceExpedition = op("ice");
    if (chance(0.08)) flight.gasExpedition = op("gas");
    if (chance(0.25)) flight.missionJourney = { ownerID: pick(["low:0", "low:1", "ice:0"]), status: pick(["outbound", "returned", "lost"]) };
    else if (chance(0.25)) flight.lastMissionJourney = { ownerID: pick(["low:0", "low:1", "ice:0", "gas:0"]), status: pick(["returned", "lost"]) };
    if (chance(0.5)) flight.miningManifest = manifest();
    if (chance(0.3)) flight.miningBeltReservation = { routeID: flight.routeID, beltID: pick(beltIDs.concat([0])),
      ...(chance(0.4) ? { site: anomaly(pick(systems)) } : {}) };
    if (chance(0.1)) flight.miningSiteJourney = { status: pick(["outbound", "returning"]) };
    flights[id] = flight;
  }
  // A crowd of ordinary solo (and some wing) pilots on one ore anomaly: the shared-anomaly
  // limits (one wing, MAX_ANOMALY_SOLOS solos) only bite with several rivals on one site.
  if (chance(0.5)) {
    const site = { systemID: pick(systems), kind: "duty", resourceFamily: "ore", oreAnomaly: true, instanceID: 11,
      siteID: 501, anchorID: 501, dutyAnchorID: 501 };
    const crowd = 3 + Math.floor(random() * 6);
    for (let i = 0; i < crowd; i++) {
      const id = `crowd${i}`;
      flights[id] = { flightID: id, family: "miner", phase: "duty", currentSystemID: site.systemID, routeID: pick(routeIDs),
        actorIDs: chance(0.8) ? [5000 + i] : [5000 + i, 6000 + i], resourceFamily: "ore",
        miningBeltReservation: { routeID: "x", beltID: 0, site: { ...site } } };
    }
  }
  const hired = chance(0.5) ? Array.from({ length: 1 + Math.floor(random() * 3) }, (_, i) =>
    ({ contractID: `c${i}`, systemID: pick(systems), siteID: pick([501, 502, 503, ...beltIDs]) })) : null;
  const hiredFails = chance(0.1);
  const rocks = systemID => belts.get(systemID).flatMap(belt => chance(0.8) ? [{ beltID: belt.itemID,
    remainingQuantity: chance(0.85) ? 10 : 0, yieldTypeID: pick([1230, 1228, 16262]) }] : []);
  return { random, pick, chance, systems, belts, routes, flights, hired, hiredFails, rocks, anySite, anomaly, beltSite, iceSite };
}

function digestFor(seed) {
  const s = scenario(seed), out = [];
  const rocksBySystem = new Map(s.systems.map(id => [id, s.rocks(id)]));
  const dispatch = createMiningBeltDispatch({
    flights: () => s.flights,
    route: flight => s.routes.get(flight.routeID),
    belts: id => [...(s.belts.get(Number(id)) || [])],
    mineables: query => rocksBySystem.get(Number(query.systemID)) || [],
    snapshots: flight => [{ typeID: flight.flightID.length % 2 ? 1230 : 16262 }, { typeID: 1228 }],
    compatible: (snapshot, rock) => snapshot.typeID === rock.yieldTypeID,
    ...(s.hired ? { hiredClaims: () => { if (s.hiredFails) throw new Error("read failed"); return s.hired; } } : {}),
  });
  const flights = Object.values(s.flights);
  const sites = Array.from({ length: 24 }, () => s.anySite());
  for (const systemID of s.systems) for (const belt of s.belts.get(systemID)) sites.push({ systemID, kind: "duty", resourceFamily: "ore", dutyAnchorID: belt.itemID });
  dispatch.withPass(() => dispatch.use(pass => {
    for (const site of sites) out.push(["k", pass.key(site), pass.isBelt(site)]);
    for (const flight of flights) for (const site of sites) out.push(["u", flight.flightID, pass.canUse(site, flight, s.chance(0.3))]);
    // Mutation visibility inside one pass: claims, departing claims and transfers.
    for (let step = 0; step < 30; step++) {
      const flight = s.pick(flights), site = s.pick(sites), roll = s.random();
      if (roll < 0.4) { pass.claim(flight, site, s.chance(0.5)); out.push(["c", flight.flightID, pass.key(site)]); }
      else if (roll < 0.6) out.push(["t", flight.flightID, pass.transfer(flight, s.pick(sites), site)]);
      else if (roll < 0.85) {
        const route = { ...s.pick([...s.routes.values()]), ...(s.chance(0.3) ? { yieldTypeIDs: [s.pick([1230, 1228])] } : {}) };
        const picked = pass.select(flight, route, 1000, { first: s.chance(0.5), pirate: s.chance(0.3),
          ...(s.chance(0.3) ? { preferredID: s.pick(sites).dutyAnchorID } : {}) });
        out.push(["s", flight.flightID, picked.belt ? picked.belt.itemID : null, picked.reason]);
      }
      for (const other of flights.slice(0, 12)) out.push(["v", other.flightID, pass.canUse(site, other)]);
    }
  }));
  return out;
}

function digest(seeds) {
  const hash = crypto.createHash("sha1");
  for (const seed of seeds) hash.update(JSON.stringify(digestFor(seed)));
  return hash.digest("hex");
}

const SEEDS = Array.from({ length: 160 }, (_, i) => 1000 + i * 7919);

test("belt occupancy answers match the b28 index on 160 seeded worlds", () => {
  const value = digest(SEEDS);
  if (process.env.RECORD === "1") { console.log(`B28_DIGEST ${value}`); return; }
  assert.equal(value, B28_DIGEST);
});

test("the characterization worlds exercise every answer class", () => {
  const answers = SEEDS.slice(0, 40).flatMap(digestFor);
  const kinds = new Set(answers.map(row => row[0]));
  for (const kind of ["k", "u", "c", "t", "s", "v"]) assert.ok(kinds.has(kind), kind);
  const used = answers.filter(row => row[0] === "u");
  assert.ok(used.some(row => row[2] === true) && used.some(row => row[2] === false));
  const selected = answers.filter(row => row[0] === "s");
  for (const reason of [null, "empty", "occupied"]) assert.ok(selected.some(row => row[3] === reason), String(reason));
  assert.ok(answers.some(row => row[0] === "k" && row[2] === true) && answers.some(row => row[0] === "k" && row[2] === false));
});

test("each occupancy index build is counted and named for the tick profile", () => {
  const flights = { a: { flightID: "a", family: "miner", phase: "duty", currentSystemID: 1 }, b: { flightID: "b", family: "hauler" } };
  const labels = [];
  const dispatch = createMiningBeltDispatch({ flights: () => flights, route: () => null, belts: () => [],
    profile: (label, fn) => { labels.push(label); return fn(); } });
  dispatch.withPass(() => {});
  assert.deepEqual(dispatch.metrics(), { builds: 0, rows: 0 }, "an idle pass builds nothing");
  dispatch.withPass(() => dispatch.withPass(() => dispatch.use(pass => pass.canUse({ systemID: 1, dutyAnchorID: 5 }, flights.b))));
  dispatch.use(() => {});
  assert.deepEqual(dispatch.metrics(), { builds: 2, rows: 4 }, "one build per outermost pass that is used");
  assert.deepEqual(labels, ["livingUniverse.beltIndex.build", "livingUniverse.beltIndex.build"]);
});
