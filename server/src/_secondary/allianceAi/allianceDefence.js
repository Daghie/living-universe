"use strict";

// Operations own intent and contributing flight IDs. Journeys own custody,
// movement and casualties; corporation ledgers retain pilots and supplies.
const path = require("path");
const catalog = require(path.join(__dirname, "allianceCatalog"));
const clone = value => JSON.parse(JSON.stringify(value));
const KIND = "alliance_defence";
const terminal = op => ["returned", "lost", "declined"].includes(op.status);

function createAllianceDefence(d) {
  const data = d.load() || { version: 1, memberships: {}, operations: {}, sequence: 0 };
  if (data.version !== 1) throw new Error("ALLIANCE_STRATEGY_VERSION_UNSUPPORTED");
  let saved = JSON.stringify(data);
  function save(now) {
    const next = JSON.stringify(data);
    if (next === saved) return;
    if (!d.save(data, now)) throw new Error("ALLIANCE_STRATEGY_CHECKPOINT_FAILED");
    saved = next;
  }
  function setMembership(alliance, corporationIDs, now = Date.now()) {
    if (!Array.isArray(corporationIDs)) return { success: false, errorMsg: "CORPORATION_IDS_REQUIRED" };
    const ids = [...new Set(corporationIDs.map(Number))];
    if (!alliance?.allianceID || !ids.every(id => Number.isSafeInteger(id) && id > 0 && d.corporation(id))) {
      return { success: false, errorMsg: "EXISTING_NPC_CORPORATIONS_REQUIRED" };
    }
    for (const [key, row] of Object.entries(data.memberships)) {
      if (key !== alliance.key && ids.some(id => row.corporationIDs.includes(id))) {
        return { success: false, errorMsg: "CORPORATION_ALREADY_COMMANDED" };
      }
    }
    data.memberships[alliance.key] = { allianceID: alliance.allianceID, corporationIDs: ids };
    save(now);
    return { success: true };
  }
  function member(alliance, flight) {
    const membership = data.memberships[alliance.key];
    return membership?.allianceID === alliance.allianceID &&
      membership.corporationIDs.includes(Number(flight.homeCorporationID));
  }
  function authorized(alliance, flight) {
    return member(alliance, flight) &&
      ["police", "pirate"].includes(flight.family) && d.territorial(flight, alliance.homeSystemID);
  }
  function detectAggression(alliance, now) {
    for (const flight of d.flights()) {
      if (!member(alliance, flight) || flight.currentSystemID !== alliance.homeSystemID) continue;
      const contact = d.contact?.(flight, now);
      if (contact) return contact;
    }
    return null;
  }
  const owns = (flight, op) => flight?.missionJourney?.ownerID === op.ownerID;
  const receipt = (flight, op) => flight?.lastMissionJourney?.ownerID === op.ownerID
    ? flight.lastMissionJourney : null;
  function target(contact) {
    return contact.raidFleet ? { fleetID: contact.raidFleet.fleetID,
      allianceKey: contact.raidFleet.allianceKey } : { entityID: Number(contact.aggressorEntityID) || 0 };
  }
  function request(alliance, contact, now) {
    if (d.ready?.() === false) return null;
    const previous = data.operations[alliance.key];
    if (previous && !terminal(previous)) {
      if (previous.status !== "returning") {
        previous.target = target(contact);
        previous.untilMs = now + catalog.DEFENCE_STAND_DOWN_MS;
        save(now);
      }
      return null;
    }
    if (previous && now - previous.startedAtMs < catalog.DEFENCE_TRIGGER_COOLDOWN_MS) return null;
    // No slot can be reused while even one journey still owns its ships.
    if (previous && d.flights().some(f => owns(f, previous))) return null;
    const destination = d.destination(alliance, contact);
    if (!destination) return null;
    const selected = d.flights().filter(f => authorized(alliance, f) && d.assignments.ready(f, now))
      .sort((a, b) => String(a.flightID).localeCompare(String(b.flightID))).slice(0, 2);
    if (!selected.length) return null;
    const op = { ownerID: `alliance-defence:${alliance.key}:${++data.sequence}`,
      allianceID: alliance.allianceID, allianceKey: alliance.key, destination,
      target: target(contact), startedAtMs: now, untilMs: now + catalog.DEFENCE_STAND_DOWN_MS,
      status: "outbound", flightIDs: [], contributors: {} };
    data.operations[alliance.key] = op;
    for (const flight of selected) {
      const result = d.assignments.claim(flight, { ownerID: op.ownerID, kind: KIND, destination }, now);
      if (!result.success) continue;
      op.flightIDs.push(flight.flightID);
      op.contributors[flight.flightID] = Number(flight.homeCorporationID);
    }
    if (!op.flightIDs.length) op.status = "declined";
    // The adapter stages LU rows and this intent before flushing their shared
    // SQLite table. A failed checkpoint never proceeds to combat orders.
    save(now);
    return op.flightIDs.length ? view(alliance) : null;
  }
  function tick(alliance, now) {
    if (d.ready?.() === false) return;
    const op = data.operations[alliance.key];
    if (!op) return;
    const flights = op.flightIDs.map(d.flight);
    const owned = flights.filter(f => owns(f, op));
    // Terminal records remain as receipts. A stale operation snapshot cannot
    // strand custody restored from a newer journey row.
    if (terminal(op) && !owned.length) return;
    const membership = data.memberships[alliance.key];
    const revoked = op.allianceID !== alliance.allianceID || membership?.allianceID !== op.allianceID ||
      Object.values(op.contributors).some(id => !membership.corporationIDs.includes(id));
    if (terminal(op) || revoked || now >= op.untilMs) op.status = "returning";
    if (op.status === "returning") {
      for (const flight of owned) {
        d.clear(flight, op);
        d.journeys.returnHome(flight.flightID, op.ownerID, now);
      }
    } else if (owned.some(f => f.missionJourney.status === "arrived")) op.status = "engaging";
    if (!owned.length) {
      // Missing flights are never recreated. LU resize/reset remains owner of
      // that population, and its loss receipts remain the only loss ledger.
      op.status = flights.every(f => receipt(f, op)?.status === "lost") ? "lost" : "returned";
      op.endedAtMs = now;
    }
    save(now);
    if (op.status === "engaging") {
      for (const flight of owned.filter(f => f.missionJourney.status === "arrived")) d.engage(flight, op);
    }
  }
  function view(alliance) {
    const op = data.operations[alliance.key];
    if (!op || terminal(op)) return null;
    const flights = op.flightIDs.map(d.flight).filter(f => owns(f, op));
    const arrived = flights.filter(f => f.missionJourney.status === "arrived" && f.materialized);
    const entityIDs = arrived.flatMap(f => d.entities(f));
    return { fleetID: op.ownerID, persistent: true, allianceKey: alliance.key, role: catalog.ROLE.DEFENCE,
      systemID: op.destination.systemID, state: op.status === "returning" ? "returning" : "engaging",
      entityIDs, materialized: entityIDs.length > 0, targetEntityID: op.target.entityID || 0,
      targetFleetID: op.target.fleetID || null, targetAllianceKey: op.target.allianceKey || "",
      operationStatus: op.status, flightIDs: [...op.flightIDs] };
  }
  function recallAll(now) {
    const active = Object.values(data.operations).filter(op => !terminal(op));
    if (!active.length) return true;
    if (d.ready?.() === false) return false;
    for (const op of active) {
      op.status = "returning";
      tick({ key: op.allianceKey, allianceID: op.allianceID }, now);
    }
    return active.every(op => op.flightIDs.every(id => {
      const flight = d.flight(id);
      return !owns(flight, op) || flight.missionJourney.status === "returning" ||
        flight.missionJourney.pending?.returning === true;
    }));
  }
  return { request, tick, view, setMembership, detectAggression, recallAll, summarize: () => clone(data) };
}

module.exports = { createAllianceDefence, KIND };
