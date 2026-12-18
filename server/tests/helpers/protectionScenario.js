"use strict";

// A seeded protection scenario over empire employers (defence, patrol, escort,
// industry, mining), plain corporations and a faction-patrol corporation. Pirate
// corporations are left out on purpose: this is the record of what protection
// did for everyone else, taken before pirate police began to patrol (#329), so a
// later change that moves any empire or plain-corporation assignment shows up as
// a different record. `run` returns plain strings; the caller hashes or diffs them.

const employers = require("../../src/services/corporation/empireEmployers");

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function run(createProtection, seed = 329) {
  const rnd = prng(seed), pick = list => list[Math.floor(rnd() * list.length)];
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const log = [];
  const systems = { 1: { factionID: 500001, security: 0.9 }, 2: { factionID: 500001, security: 0.5 },
    3: { factionID: 500001, security: 0.3 }, 4: { factionID: 500002, security: 0.8 }, 5: { factionID: 500002, security: 0.4 },
    6: { factionID: 500001, security: 0.2 } };
  const journeys = {
    pathTo: (a, b) => a === b ? [a] : [a, b],
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: "outbound" }; log.push(`assign ${id} ${spec.kind} ${spec.ownerID.split(":").slice(0, 2).join(":")}`);
      return { success: true };
    },
    handoff(id, ownerID, spec) {
      const f = state.flights[id];
      f.missionJourney = { ...spec, status: "outbound" }; log.push(`handoff ${id} ${spec.kind}`);
      return { success: true };
    },
    divert(id, ownerID, destination) {
      const f = state.flights[id];
      if (f.missionJourney?.ownerID !== ownerID) return { success: false };
      Object.assign(f.missionJourney, { destination, status: "outbound" }); log.push(`divert ${id}`);
      return { success: true };
    },
    returnHome(id, ownerID) {
      const f = state.flights[id];
      if (f?.missionJourney?.ownerID !== ownerID) return { success: false };
      f.missionJourney.status = "returning"; log.push(`return ${id} ${f.missionJourney.kind}`);
      return { success: true };
    },
  };
  const rows = [
    ...[98190103, 98190203].map(id => ({ id, family: "police", role: "police", n: 3 })),
    ...[98190105, 98190205].map(id => ({ id, family: "police", role: "police", n: 3 })),
    ...[98190104, 98190204].map(id => ({ id, family: "convoy", role: "escort", n: 2 })),
    ...[5001, 5002, 5003].map(id => ({ id, family: "police", role: "police", n: 2 })),
    { id: 1000035, family: "police", role: "police", n: 2 },
  ];
  const clientRows = [
    ...[98190101, 98190201].map(id => ({ id, family: "miner", role: "miner", n: 5 })),
    ...[98190102, 98190202].map(id => ({ id, family: "hauler", role: "hauler", n: 5 })),
    ...[5001, 5002, 5003].map(id => ({ id, family: "miner", role: "miner", n: 3 })),
    { id: 1000035, family: "hauler", role: "hauler", n: 3 },
  ];
  const corpFaction = id => employers.getEmployer(id)?.factionID ?? (id === 1000035 || id === 5001 ? 500001 : 500002);
  let serial = 0;
  function add(row, system, extra = {}) {
    const flightID = `f${String(++serial).padStart(3, "0")}`, corp = row.id;
    if (!state.corporateTerritories.corporations.some(c => c.corporationID === corp)) {
      state.corporateTerritories.corporations.push({ corporationID: corp,
        bases: [{ stationID: corp * 10, systemID: 1, operatingSystemIDs: [1, 2, 3, 4, 5, 6] }] });
    }
    return (state.flights[flightID] = { flightID, family: row.family, routeID: `r${system}`, currentSystemID: system,
      homeCorporationID: corp, operationalBaseStationID: corp * 10, actorIDs: [flightID],
      actors: [{ role: row.role, corporationID: corp, factionID: corpFaction(corp), homeStationID: corp * 10 }],
      force: row.role === "police" || row.role === "escort" ? 5 + Math.floor(rnd() * 8) : 1 + Math.floor(rnd() * 3), phase: row.role === "miner" ? "mining" : "virtual_transit",
      freightJobID: row.role === "hauler" && rnd() < 0.7 ? `cargo-${serial}` : undefined, ...extra });
  }
  for (const row of rows) for (let i = 0; i < row.n; i++) add(row, 1 + Math.floor(rnd() * 6));
  for (const row of clientRows) for (let i = 0; i < row.n; i++) add(row, 1 + Math.floor(rnd() * 6));
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force,
    available: f => !f.grounded, system: id => systems[id], journeys,
    getCorporationAffiliation: id => ({ factionID: corpFaction(id) }),
    freightRisk: f => f.freightJobID ? { valueISK: 400_000_000 + Number(f.flightID.slice(1)) * 90_000_000, riskBand: systems[f.currentSystemID].security < 0.5 ? "lowsec" : "highsec" } : null,
    hasFreightWork: f => Boolean(f.freightJobID), routeSystems: () => [1, 2, 3, 4, 5, 6],
    destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }) };
  const p = createProtection(d);
  const flights = Object.values(state.flights);
  const clients = flights.filter(f => f.actors[0].role !== "police" && f.actors[0].role !== "escort");
  const snapshot = step => {
    for (const f of flights) {
      const order = f.securityAssignment, j = f.missionJourney;
      if (order || j) log.push(`${step} ${f.flightID} order=${order ? `${order.kind}:${order.flightIDs.join("+")}:${order.preventive}` : "-"} journey=${j ? `${j.kind}:${j.status}` : "-"} status=${f.securityStatus || "-"}`);
    }
  };
  let now = 1000;
  for (let step = 0; step < 6; step++) {
    if (step < 3) for (const c of clients) if (rnd() < 0.4) {
      p.report(c, { id: `s${step}:${c.flightID}`, source: pick(["distress", "witness", "loss"]),
        systemID: c.currentSystemID, strength: rnd() < 0.15 ? undefined : 2 + Math.floor(rnd() * 5) }, now);
    }
    p.tick(now); p.park(now);
    for (const c of clients.slice(0, 4)) { try { p.hold(c, now); } catch (error) { log.push(`hold ${c.flightID} threw`); } }
    const sides = [500001, 500002].map(faction => clients.filter(c => c.actors[0].factionID === faction));
    const defender = sides[step % 2][step], attacker = sides[(step + 1) % 2][step];
    const encounter = { encounterID: `e${step}`, defenderFlightID: defender.flightID, attackerFlightID: attacker.flightID, distressBeaconActive: true };
    attacker.materialized = true; attacker.currentSystemID = defender.currentSystemID;
    const answered = p.response(encounter, { systemID: defender.currentSystemID, anchorID: 1000 }, now);
    log.push(`response ${encounter.encounterID} ${answered ? answered.flightID : "none"}`);
    snapshot(`step${step}`);
    for (const f of flights) if (f.missionJourney?.status === "outbound") {
      f.missionJourney.status = "arrived"; f.currentSystemID = f.missionJourney.destination.systemID;
    }
    now += 20_000;
  }
  for (const c of clients) if (c.securityAssignment) p.release(c, now, "protection-withdrawn");
  p.park(now); snapshot("end");
  return log;
}

module.exports = { run };
