"use strict";

const path = require("path");
const { createFlightAssignments, standby, unreserved } = require(path.join(__dirname, "livingFlightAssignments"));
const specialties = require(path.join(__dirname, "livingSpecialtyProtection"));
const securityBands = require(path.join(__dirname, "../../securityBands"));
const territories = require(path.join(__dirname, "livingTerritories"));
const { createFactionReader, sideFlightIDs } = require("./livingConflictFactions");
const { createShipmentEscort, pirateHomeTrip } = require("../../../_secondary/shipmentEscort");
const standbyRecovery = require("../../../_secondary/securityStandbyRecovery");
const { areFriendly } = require("../governance/factionFriendship");
const { performance } = require("perf_hooks");

// Reports and orders live on existing persisted flight rows. A loss records a
// dangerous route, never the killer's current location. Journey reservations
// remain the sole authority over a dispatched ship, including its return.
// #381: withdraw terms that can recover by themselves (see withdrawTerm in createProtection).
const lowsecResponse = require("./livingLowsecResponsePermission");
const { wakeEntityIDs } = require("../npcThinkWake");
const SOFT_TERMS = new Set(["not-warranted", "guard-ineligible", "home-uncovered"]);
const POLICY = Object.freeze({
  reportLifetimeMs: 30 * 60_000, halfLifeMs: 10 * 60_000,
  retryMs: 15_000, maxReports: 16, maxFlightsPerCall: 4, maxCallsPerTick: 16,
  maxAssignmentMs: 15 * 60_000,
  // #404 round 2 (CPL item 5): each order's supplies point is maxAssignmentMs plus a stable 0..shiftStaggerMs offset from
  // its ownerID, so orders called in the same wave do not all end their shift (or hit the 2 x cap) in one tick.
  shiftStaggerMs: 5 * 60_000,
  // #404: after a hard-term withdrawal the same client and wing are not paired again for this long (memory only).
  pairCooldownMs: 10 * 60_000,
  // #381: how long a recoverable withdraw term may fail before a preventive escort is released.
  preventiveGraceMs: 5 * 60_000,
  // #443 R6 (CPL 13 Nov): a one-wing lowsec response asks at most this many wings that
  // turn out not ready; it then stops looking (result no-ready-wing-near).
  readinessRefusalCap: 16,
  // An attacker who escapes a fight stays marked for every patrol of that
  // faction this long; each new escape starts it again (#329, owner rule).
  markedAttackerMs: 15 * 60_000,
  // Cargo below the floor needs no optional highsec escort. Shipment calls
  // use one escort wing; these power settings still size reported threats.
  escortValueFloorISK: 1_000_000_000, escortValueCeilingISK: 20_000_000_000,
  escortBasePower: 8, escortValuePower: 20, escortLowsecBonusPower: 8,
  factionCorporations: [1000035, 1000041, 1000051, 1000052, 1000054, 1000084, 1000120],
  allies: [],
});

// The victim's own trip ending; none of these ends a fight with its attacker.
const VICTIM_ENDS = ["operation-docked", "capsuleer-crew-timeout", "noncombat-safe-return", "shipment-trip-ended", "threat-report-expired"];
const MAX_ATTACKERS = 64;

// #404 round 2: a deterministic offset in whole seconds, 0..spanMs, from an order's ownerID (FNV-1a). Derived, never saved:
// the same ownerID gives the same offset after a restart.
function shiftOffsetMs(ownerID, spanMs = POLICY.shiftStaggerMs) {
  if (!(spanMs > 0)) return 0;
  let h = 0x811c9dc5;
  const text = String(ownerID ?? "");
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return (h % (Math.floor(spanMs / 1000) + 1)) * 1000;
}

function createProtection(d, overrides = {}) {
  const policy = { ...POLICY, ...overrides };
  let indexedState = null, reportsByCorporation = null, reportsEpoch = 0;
  let demandCursor = 0, reliefCursor = 0;
  let sweep = null, pass = null;
  // b28 solo split (review S4, proof row SS-13): escort demand as counters the dispatch already has, so a
  // rise after wings are split shows on the Monitor. Orders open and the waiting demand are this tick's;
  // misses count since start; free escort wings are sampled at most once a FREE_WING_SAMPLE_MS.
  const FREE_WING_SAMPLE_MS = 60_000;
  const escortDemandStats = { preventiveOpen: 0, reportedOpen: 0, demandRows: 0, waiting: 0, callsMade: 0,
    noWingMisses: 0, noWingMissesPreventive: 0, freeEscortWings: null, freeSampledAtMs: 0, atMs: 0 };
  const section = d.section || ((_label, run) => run());
  // Only immutable facts are memoized during a synchronous sweep. Reservation
  // flags below remain live: an earlier request can take a guard out of service.
  function duringSweep(run) {
    if (sweep) return run();
    sweep = new Map();
    try { return run(); } finally { sweep = null; }
  }
  // #443 Perf R4 (CPL rule 13 Nov): the responses of one synchronous conflict pass,
  // at one now, share static indexes and NEGATIVE supply results. Nothing in the pass
  // lifts a hold, docks a wing in space or creates a flight. A positive result has
  // side effects (prepare) and can go stale (claim then recall), so it stays per response.
  function duringPass(run) {
    if (pass) return run();
    pass = new Map();
    try { return run(); } finally { pass = null; }
  }
  const PASS_FACTS = new Set(["flights", "homeCover", "identity", "base", "employer", "duty", "patrolGuard",
    "pirateFaction", "patrolArea", "hullClass"]);
  const PASS_REJECTIONS = { available: false, prepared: false, recovered: false, power: 0 };
  const passLived = key => PASS_FACTS.has(key) || key.startsWith("guardRoster:") || key.startsWith("pirateClaim:");
  const rejected = (key, f) => pass?.get(key)?.has(f) && pass.get(key).get(f) === PASS_REJECTIONS[key];
  function once(key, f, read) {
    if (!sweep) return read();
    if (pass && key in PASS_REJECTIONS && rejected(key, f)) return PASS_REJECTIONS[key];
    const memo = pass && passLived(key) ? pass : sweep;
    if (!memo.has(key)) memo.set(key, new Map());
    const values = memo.get(key);
    if (!values.has(f)) {
      values.set(f, read());
      if (pass && key in PASS_REJECTIONS && values.get(f) === PASS_REJECTIONS[key]) {
        if (!pass.has(key)) pass.set(key, new Map());
        pass.get(key).set(f, values.get(f));
      }
    }
    return values.get(f);
  }
  // Filing or expiring a report retires every assessment drawn from the old
  // evidence, including the ones memoized earlier in this sweep.
  function invalidateReports() { reportsByCorporation = null; reportsEpoch++; }
  const available = f => once("available", f, () =>
    section("livingProtection.availability", () => d.available(f)));
  // H-1: d.available answers true | false | 'wait' (a staged stock mark is owed, not decidable this pass). A candidate filter
  // reads 'wait' as not available (availableNow); an existing order/relief keeps itself on 'wait' (waiting) - never a release.
  const availableNow = f => available(f) === true;
  const waiting = f => available(f) === "wait";
  const holdCover = f => f.securityStatus === "protection-on-station";
  const flights = () => once("flights", null, () => Object.values(d.state()?.flights || {}));
  const actors = f => f ? once("actors", f, () => d.actors(f)) : [];
  const recovery = standbyRecovery.createSecurityStandbyRecovery({ ...d, actors });
  const identity = f => once("identity", f, () => ({ corporationID: Number(f?.homeCorporationID || actors(f)[0]?.corporationID),
    factionID: Number(actors(f)[0]?.factionID) }));
  const base = f => once("base", f, () => territories.forState(d.state())
    .base(identity(f).corporationID, Number(f.operationalBaseStationID || actors(f)[0]?.homeStationID)));
  const employer = f => once("employer", f, () => specialties.employer(f));
  const duty = f => once("duty", f, () => employer(f)?.specialty || (policy.factionCorporations.includes(identity(f).corporationID)
    ? "faction_patrol" : "corporate_guard"));
  const allied = (a, b) => a > 0 && b > 0 && (a === b || policy.allies.some(pair =>
    pair.includes(a) && pair.includes(b)));
  const vulnerable = f => actors(f).some(a => ["hauler", "miner"].includes(a.role));
  // Pirate police patrol their faction's space. A pirate hauler or miner of the
  // same or a friendly faction, Production corporations included, may call them, but
  // only with a real report of an attack: never for cover or cargo value alone.
  const patrolGuard = f => once("patrolGuard", f, () => specialties.pirateGuard(f));
  const pirateFaction = f => once("pirateFaction", f, () => specialties.pirateFactionID(identity(f).corporationID));
  const pirateClient = f => vulnerable(f) && pirateFaction(f) > 0 && identity(f).factionID === pirateFaction(f);
  // A patrol answers an idle pirate miner or hauler only while it is out; docking ends that call (cover()). #377: the
  // demand pass must use the same test, or a docked one is called, withdrawn and called again with a new wing every sweep.
  const patrolClient = f => pirateClient(f) && f.phase !== "docked";
  const kin = (guard, client) => pirateFaction(guard) > 0 && pirateClient(client) && areFriendly(pirateFaction(guard), pirateFaction(client));
  const working = f => Boolean(f.shipmentEscort) || specialties.work(f, actors, d.hasFreightWork);
  const power = f => once("power", f, () => section("livingProtection.power", () =>
    Math.max(0, Number(d.power(f)) || 0)));
  const threatPower = f => once("threatPower", f, () => section("livingProtection.threatPower", () =>
    d.threatPower ? Math.max(0, Number(d.threatPower(f)) || 0) : power(f)));
  const cargoRisk = f => once("cargoRisk", f, () => d.freightRisk?.(f));
  const homeTrip = f => once("homeTrip", f, () => {
    const corp = identity(f).corporationID;
    const claimed = once(`pirateClaim:${corp}`, null, () => new Set(territories.forState(d.state())
      .corporation(corp)?.pirateTerritory?.claimedSystemIDs?.map(Number) || []));
    return pirateHomeTrip(claimed, d.routeSystems?.(f) || d.route?.(f.routeID)?.systemIDs);
  });
  const shipments = createShipmentEscort({ risk: cargoRisk, route: d.route, job: d.freightJob,
    dockedStation: d.dockedStation, tripPlan: d.tripPlan, returnRoute: d.returnRoute, assignRoute: d.assignRoute, homeTrip, hauler: f => actors(f).some(a => a.role === "hauler"),
    hasCargo: f => d.hasFreightWork ? d.hasFreightWork(f) : Boolean(cargoRisk(f)), mark: d.mark });
  // A route is fixed for the length of a sweep, and one dispatch asks for the
  // same one three times over: once to test jurisdiction, then twice per
  // comparison while ranking. Route once per guard and destination instead.
  const journeyKind = (guard, client, kind) => kind === "traffic_escort" &&
    (client.shipmentEscort || cargoEscort(client) > 0) && duty(guard) === "escort" ? "shipment_escort" : kind;
  // A security response road depends on the encounter being answered (#443).
  const pathTo = (f, systemID, kind) => once(`path:${kind}:${systemID}:${kind === "security_response" ? lowsecResponse.encounterKey(d.state()) : ""}`, f,
    () => kind === "security_response" && d.responseRoute?.(f, systemID) ||
      d.journeys.pathTo(Number(f.currentSystemID), systemID, f, kind));
  const assignments = createFlightAssignments({ available: availableNow, journeys: d.journeys,
    pinned: (f, now) => d.pinned?.(f, now) });
  const handoff = f => standby(f) || standbyRecovery.docked(f)
    ? { handoffOwnerID: f.missionJourney.ownerID } : {};
  const releasedMiningStandby = f => require("../../../_secondary/empireMiningRendezvous").standby(f);
  // Classify the population once per kind in this synchronous sweep. Custody
  // and readiness stay live on every request, so one wing cannot serve two jobs.
  // No roster survives the sweep; at most 16 calls inspect that finite roster.
  // An empire Patrol Corps wing answers attacks it can reach while it patrols (owner rule,
  // 28 Oct 2026), as pirate police do; it never takes cargo escorts or preventive cover.
  const empirePatrol = f => employer(f)?.specialty === "patrol" && f.family === "police" &&
    employer(f).families.includes(f.family);
  const guardsFor = (f, kind) => specialties.guards(f, kind) || empirePatrol(f);
  // A patrolling wing is out on its patrol route, or was sent from it and has not yet been
  // released back. Its reach is its patrol area; a wing sent from its berth keeps the base area.
  const patrolling = f => (patrolGuard(f) || empirePatrol(f)) &&
    !standbyRecovery.recovering(f) && !f.huntReport && !f.huntCharacterID && (!f.missionJourney ? f.phase !== "docked" && Boolean(f.routeID)
      : String(f.missionJourney.ownerID).startsWith("protection:") && f.missionJourney.home?.phase !== "docked");
  // Where its patrol routes take it: the base's operating area plus the route it flies.
  const patrolArea = f => once("patrolArea", f, () => new Set([...(base(f)?.operatingSystemIDs || []),
    ...(d.routeSystems?.(f) || [])].map(Number)));
  const roster = kind => once(`guardRoster:${kind}`, null, () => section("livingProtection.guardRoster", () =>
    flights().filter(f => guardsFor(f, kind))));
  const ready = (f, now, kind = "traffic_escort", classified = false) => (classified || guardsFor(f, kind)) &&
    unreserved(f, handoff(f)) && Boolean(f.actorIDs?.length) && !d.pinned?.(f, now) &&
    (!standbyRecovery.recovering(f) || once("recovered", f, () => recovery.ready(f, now))) &&
    // A completed mining trip releases its issued escort at the miner's berth.
    // Keep that hull snapshot; live availability below still checks its supply.
    // A wing on patrol is in space: there is no dock to prepare it at.
    (!employer(f) || !d.prepare || releasedMiningStandby(f) || patrolling(f) || unreserved(f) && once("prepared", f, () =>
      section("livingProtection.prepare", () => d.prepare(f, now)))) &&
    section("livingProtection.assignmentReady", () => assignments.ready(f, now, handoff(f))) && power(f) > 0;
  // These negative results already make ready() false until this sweep ends.
  // Skip repeated crew/mandate checks too; custody and combat remain live.
  const supplyRejected = f => sweep?.get("available")?.get(f) === false ||
    sweep?.get("prepared")?.get(f) === false || sweep?.get("power")?.get(f) === 0 ||
    Boolean(pass) && (rejected("available", f) || rejected("prepared", f) || rejected("power", f));

  function report(flight, event, now) {
    if (!flight) return false;
    // A settled death removes the clone from the active sortie before its
    // report is filed. Its original group still owns that witnessed loss.
    const crew = event.source === "loss" && d.lossActors ? d.lossActors(flight) : actors(flight);
    if ((!crew.some(a => ["hauler", "miner"].includes(a.role)) && !specialties.employer(flight)) || !["loss", "distress", "distress-virtual", "witness"].includes(event.source) ||
        !event.id || !Number(event.systemID)) return false;
    const rows = (flight.securityReports || []).filter(r => now < r.expiresAtMs);
    const previous = rows.findIndex(r => r.id === String(event.id));
    const expiresAtMs = previous >= 0 ? rows[previous].expiresAtMs : Infinity;
    if (previous >= 0) {
      if (!event.replace) return false;
      rows.splice(previous, 1);
    }
    rows.push({ id: String(event.id), source: event.source, routeID: flight.routeID,
      systemID: Number(event.systemID), anchorID: Number(event.anchorID) || null,
      corporationID: identity(flight).corporationID, factionID: identity(flight).factionID || Number(crew[0]?.factionID),
      observedAtMs: now, expiresAtMs: Math.min(expiresAtMs, now + Math.min(policy.reportLifetimeMs,
        Math.max(1000, Number(event.lifetimeMs) || policy.reportLifetimeMs))),
      // Unknown force strength stays unknown until the report expires.
      strength: Number(event.strength) > 0 ? Number(event.strength) : null,
      ...(event.attackerEntityIDs ? { attackerEntityIDs: [...event.attackerEntityIDs].slice(0, 64) } : {}),
      ...(event.attackerClass ? { attackerClass: { rank: Number(event.attackerClass.rank) || 0,
        effective: Number(event.attackerClass.effective) || 0 } } : {}) });
    flight.securityReports = rows.slice(-policy.maxReports);
    invalidateReports();
    d.mark(flight);
    return true;
  }

  function reportsFor(f, now) {
    const corp = identity(f).corporationID;
    if (!reportsByCorporation || indexedState !== d.state()) {
      indexedState = d.state();
      reportsByCorporation = new Map();
      for (const source of flights()) for (const r of source.securityReports || []) {
        if (!reportsByCorporation.has(r.corporationID)) reportsByCorporation.set(r.corporationID, []);
        reportsByCorporation.get(r.corporationID).push(r);
      }
    }
    const rows = [];
    for (const [owner, reports] of reportsByCorporation) {
      const own = specialties.employer(f), other = specialties.employer({ homeCorporationID: owner });
      if (allied(corp, owner) || (own && other && own.factionID === other.factionID)) rows.push(...reports.filter(r => now < r.expiresAtMs &&
        now >= r.observedAtMs && (r.routeID === f.routeID || r.systemID === f.currentSystemID ||
          d.routeSystems?.(f)?.includes(r.systemID))));
    }
    return rows;
  }

  // One sweep assesses the same flight up to three times: while renewing an
  // existing order, while ranking demand, and again as its reservation runs.
  // Keying on the report epoch means a memo cannot outlive the evidence it read.
  const threat = (f, now) => once(`threat:${reportsEpoch}:${now}`, f, () => assess(f, now));

  // The escort a shipment earns on its own, before anyone has reported a
  // threat. A flight holding no custody reports nothing and sails unescorted.
  function cargoEscort(f) {
    if (f.shipmentEscort) return 1;
    const cargo = cargoRisk(f);
    if (!cargo || !(cargo.valueISK > 0) || homeTrip(f)) return 0;
    const leavesHighsec = cargo.riskBand !== "highsec";
    if (!leavesHighsec && cargo.valueISK < policy.escortValueFloorISK) return 0;
    const span = Math.max(1, policy.escortValueCeilingISK - policy.escortValueFloorISK);
    const reach = Math.min(1, Math.max(0, (cargo.valueISK - policy.escortValueFloorISK) / span));
    return policy.escortBasePower + policy.escortValuePower * reach +
      (leavesHighsec ? policy.escortLowsecBonusPower : 0);
  }

  // Guards answer whichever is larger: the force last seen on the route, or the
  // standing requirement the cargo itself carries.
  const requiredCover = (f, demand) => Math.max(demand.strength * 1.25, cargoEscort(f));

  // Mandatory trips keep this contract even with a report. Optional cargo
  // escorts use it only before a reported-threat response is needed.
  const shipmentCall = (f, kind, evidence) => kind === "traffic_escort" &&
    Boolean(f.shipmentEscort || !evidence.length && cargoEscort(f) > 0);

  // Who may be a client at all: working freight or mining, and empire patrols.
  const warranted = f => vulnerable(f) && working(f) || specialties.employer(f)?.specialty === "patrol";

  // Who gets guards with nothing yet reported: a shipment whose cargo earns
  // them, and mining wings, which sit still in the open for a living.
  const preventiveWarranted = f => cargoEscort(f) > 0 ||
    vulnerable(f) && actors(f).some(a => a.role === "miner");

  // combat-w3: a witnessed attack ('aggression:' row) is answered by its help call (livingCombatPilots/callManager), not by this
  // sweep. The row stays on the victim as evidence (the worker escape reads it through threat()); it no longer creates a demand,
  // so a call the world cap refused gets no second, uncapped response from here.
  // Only a row that came in through calls.report (the engine's hit path) is the call's: d.callOwnsRow says so. A row filed any
  // other way (a unit fixture of the sizing rules) is still answered here, which is how the wave-0 class/power rules are tested.
  const answeredByCall = r => String(r.id).startsWith("aggression:") && d.callOwnsRow?.(r.id) === true;
  const demandOf = (f, now) => once(`demand:${reportsEpoch}:${now}`, f, () => assess(f, now, true));

  function assess(f, now, withoutCalls = false) {
    const reports = withoutCalls ? reportsFor(f, now).filter(r => !answeredByCall(r)) : reportsFor(f, now);
    return { reports, unknown: reports.some(r => r.strength == null),
      strength: reports.reduce((max, r) => Math.max(max,
        (r.strength || 0) * Math.pow(0.5, (now - r.observedAtMs) / policy.halfLifeMs)), 0) };
  }

  // Check the mandate before supply preparation, hull estimates or routes.
  // None of these facts can be made eligible by finding a different path.
  const lowsecResponseRoute = (guard, destination, kind) => kind === "security_response" &&
    once(`lowsecResponse:${destination.systemID}:${lowsecResponse.encounterKey(d.state())}`, guard, () =>
      securityBands.classifySecurityStatus(d.system(destination.systemID)?.security) === "lowsec" &&
      lowsecResponse.owned(d.state(), guard, kind) && pathTo(guard, destination.systemID, kind));

  // The first mandate check a wing fails ("" = it passes): faction, evidence or area. b28 (police patrol areas): the
  // answer is a word so an unanswered raid can say which rule refused the wings; permitted() is its yes/no.
  function mandateRefusal(guard, client, destination, evidence, now, kind) {
    const g = identity(guard), c = identity(client), role = duty(guard);
    if (shipmentCall(client, kind, evidence) &&
        (role !== "escort" || !actors(guard).every(a => a.role === "escort"))) return "shipment";
    const witnessed = () => evidence.some(r => ["distress", "distress-virtual", "witness"].includes(r.source) &&
      r.systemID === destination.systemID && now < r.expiresAtMs);
    if (guard === client) return "self";
    if (employer(guard)) {
      if (!specialties.sameFaction(guard, client, actors, role === "patrol" ? areFriendly : undefined)) return "faction";
      if (role === "defence" && !witnessed() || role === "patrol" && !evidence.length) return "evidence";
    } else if (role === "corporate_guard") {
      if (patrolGuard(guard)) {
        if (!evidence.length) return "evidence";
        if (!kin(guard, client)) return "faction";
      } else if (!allied(g.corporationID, c.corporationID)) return "faction";
    } else {
      if (!areFriendly(g.factionID, c.factionID) && c.factionID !== 500014) return "faction";
      if (!witnessed()) return "evidence";
    }
    if (lowsecResponseRoute(guard, destination, kind)) return "";
    const home = base(guard);
    // It answers from anywhere in that area: the attack, and the wing when it is called, are
    // inside it. Once sent, its path to the attack may leave the area.
    const inArea = home && patrolling(guard) ? patrolArea(guard).has(Number(destination.systemID)) &&
      (Boolean(guard.missionJourney) || patrolArea(guard).has(Number(guard.currentSystemID)))
      : Boolean(home && (journeyKind(guard, client, kind) === "shipment_escort" ||
        home.operatingSystemIDs.includes(destination.systemID)));
    if (inArea) return "";
    // An empire wing that may answer this lowsec raid but has no road inside the lowsec jump limit: "range", not "area".
    return kind === "security_response" && lowsecResponse.owned(d.state(), guard, kind) &&
      securityBands.classifySecurityStatus(d.system(destination.systemID)?.security) === "lowsec" ? "range" : "area";
  }

  const permitted = (guard, client, destination, evidence, now, kind) =>
    mandateRefusal(guard, client, destination, evidence, now, kind) === "";

  function eligibleRoute(guard, client, destination, kind) {
    const travelKind = journeyKind(guard, client, kind), shipment = travelKind === "shipment_escort";
    const path = pathTo(guard, destination.systemID, travelKind);
    if (path && lowsecResponseRoute(guard, destination, kind)) return true;
    // A patrolling wing that can reach the attack answers it, by a path that may leave its
    // area -- but outside its patrol area only through space it may already cross: never highsec
    // for a pirate wing, never another empire's space for an empire Patrol Corps wing.
    const outside = id => !patrolArea(guard).has(Number(id));
    if (!path || !shipment && (patrolling(guard)
      ? path.some(id => outside(id) && (patrolGuard(guard)
        ? securityBands.isHighsecSecurityStatus(d.system(id)?.security ?? 1)
        : Number(d.system(id)?.factionID) !== identity(guard).factionID))
      : path.some(id => !base(guard).operatingSystemIDs.includes(id)))) return false;
    // A patrol has no mandate outside its empire, including along the trip.
    return Boolean(employer(guard) || duty(guard) === "corporate_guard" ||
      !path.some(id => Number(d.system(id)?.factionID) !== identity(guard).factionID));
  }

  function eligible(guard, client, destination, evidence, now, kind = "traffic_escort") {
    return permitted(guard, client, destination, evidence, now, kind) && eligibleRoute(guard, client, destination, kind);
  }

  // combat-w3: a help call passes its faction's and friends' guard indexes as `extra.roster` (so a wave visits those wings, not every
  // flight) and the system the attack happened in as `extra.reach` (mandate and area are judged there; the PATH to a hunt
  // destination further on is still eligibleRoute's).
  function candidates(client, destination, evidence, now, kind, acceptCandidate, extra = {}) {
    return section("livingProtection.candidates", () => {
      const reach = extra.reach || destination;
      const found = (extra.roster ? extra.roster.filter(g => guardsFor(g, kind)) : roster(kind)).filter(g => !supplyRejected(g) && unreserved(g, handoff(g)) &&
        permitted(g, client, reach, evidence, now, kind) &&
        (!acceptCandidate || acceptCandidate(g)) && (extra.lazyReady || ready(g, now, kind, true)) &&
        section("livingProtection.eligible", () => eligibleRoute(g, client, destination, kind)));
      // #443 Perf R5: readiness (supply preparation) is left to firstReady(), in arrival order.
      if (extra.lazyReady) return found;
      if (extra.arrivalOrder && found.some(g => extra.requiresAdmission(g))) return found.map(guard => ({ guard,
        length: pathTo(guard, destination.systemID, journeyKind(guard, client, kind)).length,
        patrol: Number(duty(guard) === "faction_patrol"), power: power(guard),
      })).sort((a, b) => a.length - b.length || a.patrol - b.patrol || b.power - a.power ||
        a.guard.flightID.localeCompare(b.guard.flightID)).map(row => row.guard);
      return found.sort((a, b) => Number(duty(a) === "faction_patrol") - Number(duty(b) === "faction_patrol") ||
          pathTo(a, destination.systemID, journeyKind(a, client, kind)).length -
            pathTo(b, destination.systemID, journeyKind(b, client, kind)).length ||
          power(b) - power(a) || a.flightID.localeCompare(b.flightID));
    });
  }

  function leavesHomeCovered(guard, selected, destination, now) {
    // Specialist reserves exist to leave their staging base. Empty coverage is
    // reported by the monitor; requiring a second reserve strands sparse bases.
    if (employer(guard) || patrolGuard(guard)) return true;
    const home = base(guard);
    if (destination.systemID === home.systemID) return true;
    // Count only physically local, available wings. An enroute/returning wing
    // or one already selected for another call cannot promise home coverage.
    const corporationID = identity(guard).corporationID;
    if (Number.isNaN(corporationID) || Number.isNaN(home.stationID)) return false;
    return (homeCover().get(corporationID)?.get(home.stationID) || []).some(other => other !== guard &&
      !selected.includes(other) && other.currentSystemID === home.systemID && ready(other, now));
  }
  // Wings by corporation and home station, built once per sweep from facts
  // memoized for that sweep. Location and readiness stay live per call.
  const homeCover = () => once("homeCover", null, () => section("livingProtection.homeCoverIndex", () => {
    const index = new Map();
    for (const other of flights()) {
      const corporationID = identity(other).corporationID, stationID = base(other)?.stationID;
      if (!index.has(corporationID)) index.set(corporationID, new Map());
      const stations = index.get(corporationID);
      if (!stations.has(stationID)) stations.set(stationID, []);
      stations.get(stationID).push(other);
    }
    return index;
  }));

  // Response size by ship class (owner choice, 28 Oct 2026). A call against classed attackers
  // sends first a wing that fights at least one class up when one is free and in reach (a T2 or
  // faction attacker counts one step up), else one of at least the attacker's class; the power
  // rule then adds wings as before. With no wing of that class the strongest go anyway.
  const attackerClass = evidence => evidence.reduce((best, r) => !r.attackerClass ? best : !best ? r.attackerClass : {
    rank: Math.max(best.rank, r.attackerClass.rank), effective: Math.max(best.effective, r.attackerClass.effective) }, null);
  const wingClass = f => once("hullClass", f, () => d.hullClass?.(f) || null);
  function byClass(list, need) {
    if (!need || !d.hullClass) return list;
    const preferred = list.filter(g => wingClass(g) && wingClass(g).rank >= need.rank && wingClass(g).effective >= need.effective);
    const minimum = list.filter(g => !preferred.includes(g) && wingClass(g) && wingClass(g).rank >= need.rank);
    const rest = list.filter(g => !preferred.includes(g) && !minimum.includes(g));
    return preferred.length || minimum.length ? [...preferred, ...minimum, ...rest]
      : [...rest].sort((a, b) => power(b) - power(a) || a.flightID.localeCompare(b.flightID));
  }

  // Waves after the first (combat-w3): the wings of the asked class step first (the lightest that is heavy enough, nearest
  // first within a class), then the heaviest that are free. A hull that fights as T2/faction counts one class up.
  const stepOf = g => { const c = wingClass(g); return c ? c.effective : -1; };
  function byStep(list, rank) {
    const enough = list.filter(g => stepOf(g) >= rank).sort((a, b) => stepOf(a) - stepOf(b));
    const rest = list.filter(g => stepOf(g) < rank).sort((a, b) => stepOf(b) - stepOf(a) || power(b) - power(a));
    return [...enough, ...rest];
  }
  // Home defence (combat-w3, DEFAULT): the last free wing parked at a base never leaves for a call outside that base's system.
  function keepsHome(guard, selected, destination, now, roster) {
    const home = base(guard);
    if (!home || patrolling(guard) || guard.phase !== "docked" || Number(guard.currentSystemID) !== Number(home.systemID)) return true;
    if (Number(destination.systemID) === Number(home.systemID)) return true;
    return (roster || flights()).some(other => other !== guard && !selected.includes(other) &&
      identity(other).corporationID === identity(guard).corporationID && base(other)?.stationID === home.stationID &&
      Number(other.currentSystemID) === Number(home.systemID) && other.phase === "docked" && ready(other, now));
  }

  // One "help call made ... none" line per help call nobody answered (coordinator, 28 Oct 2026, #329):
  // the client, the attacker class, how many guard wings of the call's kind exist, and why each
  // was passed over, first reason that applies. It re-reads the facts candidates() memoized this
  // sweep, in its order, so it prepares no wing candidates() would not. The faction split is
  // the mandate half of permitted(); the rest of permitted() and the route count as area.
  // "power" is a wing that was ready and in reach, left out because the call's power was short.
  const unansweredLogged = new Map();
  const classText = c => c ? `${c.rank}/${c.effective}` : "none";
  function sameSide(guard, client) {
    const g = identity(guard), c = identity(client);
    if (employer(guard)) return specialties.sameFaction(guard, client, actors,
      employer(guard).specialty === "patrol" ? areFriendly : undefined);
    if (duty(guard) === "corporate_guard") return patrolGuard(guard) ? kin(guard, client) : allied(g.corporationID, c.corporationID);
    return areFriendly(g.factionID, c.factionID) || c.factionID === 500014;
  }
  function logUnanswered(client, destination, evidence, required, kind, now, acceptCandidate) {
    const key = evidence.map(r => r.id).sort().join(",");
    if (!d.log || !key || unansweredLogged.get(client.flightID) === key) return;
    if (unansweredLogged.size >= 4096) unansweredLogged.clear();
    unansweredLogged.set(client.flightID, key);
    const rejected = { faction: 0, area: 0, busy: 0, notReady: 0, power: 0 };
    const wings = roster(kind).filter(g => g !== client);
    for (const g of wings) {
      if (!unreserved(g, handoff(g))) rejected.busy++;
      else if (!sameSide(g, client) || acceptCandidate && !acceptCandidate(g)) rejected.faction++;
      else if (!destination?.anchorID || !permitted(g, client, destination, evidence, now, kind) ||
        !eligibleRoute(g, client, destination, kind)) rejected.area++;
      else if (supplyRejected(g) || !ready(g, now, kind, true)) power(g) > 0 ? rejected.notReady++ : rejected.power++;
      else rejected.power++;
    }
    d.log.info(`[LivingProtection] help call made client=${client.flightID} system=${client.currentSystemID} ` +
      `attackerClass=${classText(attackerClass(evidence))} kind=${kind} required=${required} ` +
      `none wings=${wings.length} wrongFaction=${rejected.faction} outsideArea=${rejected.area} busy=${rejected.busy} ` +
      `notReady=${rejected.notReady} shortPower=${rejected.power}` + (rejected.faction ? " reason=faction" : ""));
  }

  // #443 Perf R5: the one-wing lowsec response path picks exactly the wing the eager
  // order below would (nearest-ten cut, then class order, then the loop's checks),
  // but asks a wing's readiness, and so its supply preparation, only when that order
  // reaches it. Most wings refused at their berth are then never prepared.
  // R6: after readinessRefusalCap refusals no further wing is asked (one count over both
  // loops below); wings already found ready keep their place in the order.
  // b25 C: a wing that passes every check but is weaker than requiredPower uses up one of
  // options.maxCandidates looks (default 1: the first passing wing is returned, as before).
  function firstReady(found, client, destination, evidence, now, kind, options, requiredPower = 0) {
    const readiness = new Map(), admitted = new Map(), checked = new Set();
    const looks = Math.max(1, Math.floor(Number(options.maxCandidates) || 1));
    let looked = 0;
    const enough = g => ++looked >= looks || power(g) >= requiredPower;
    let refusals = 0, capped = false;
    const isReady = g => {
      if (readiness.has(g)) return readiness.get(g);
      if (refusals >= policy.readinessRefusalCap) { capped = true; return false; }
      const value = ready(g, now, kind, true);
      if (!value) refusals++;
      readiness.set(g, value);
      return value;
    };
    const needsAdmission = g => options.requiresAdmission(g);
    const length = g => pathTo(g, destination.systemID, journeyKind(g, client, kind)).length;
    const patrol = g => Number(duty(g) === "faction_patrol");
    const arrival = (a, b) => length(a) - length(b) || patrol(a) - patrol(b) || power(b) - power(a) ||
      a.flightID.localeCompare(b.flightID);
    const legacy = (a, b) => patrol(a) - patrol(b) || length(a) - length(b) || power(b) - power(a) ||
      a.flightID.localeCompare(b.flightID);
    const need = attackerClass(evidence), classed = Boolean(need && d.hullClass);
    // byClass(): 0 preferred, 1 minimum, 2 rest; unclassed calls keep one group.
    const group = g => !classed ? 0 : wingClass(g) && wingClass(g).rank >= need.rank &&
      wingClass(g).effective >= need.effective ? 0 : wingClass(g) && wingClass(g).rank >= need.rank ? 1 : 2;
    // The selection loop's checks, for a wing it reaches with nothing selected yet.
    const passes = g => {
      checked.add(g);
      return (!options.acceptCandidate || options.acceptCandidate(g)) &&
        section("livingProtection.homeCovered", () => leavesHomeCovered(g, [], destination, now)) &&
        (!needsAdmission(g) || (admitted.has(g) ? admitted.get(g) : admitted.set(g, options.admitCandidate(g)).get(g)));
    };
    const bounded = [];
    let admissionReady = false;
    for (const g of found.filter(needsAdmission).sort(arrival)) {
      if (bounded.length >= 10) break;
      if (!isReady(g)) continue;
      admissionReady = true;
      if (!leavesHomeCovered(g, [], destination, now)) continue;
      bounded.push(g);
      // The first group of the cut comes first in class order: no later wing can precede it.
      if (group(g) === 0 && passes(g) && enough(g)) return g;
    }
    const tail = found.filter(g => !needsAdmission(g)).sort(admissionReady ? arrival : legacy);
    const listed = g => bounded.includes(g) || !needsAdmission(g) && isReady(g);
    const all = [...bounded, ...tail];
    const order = !classed ? all : bounded.some(g => group(g) < 2) || tail.some(g => group(g) < 2 && isReady(g))
      ? [0, 1, 2].flatMap(k => all.filter(g => group(g) === k))
      : [...all].sort((a, b) => power(b) - power(a) || a.flightID.localeCompare(b.flightID));
    for (const g of order) if (!checked.has(g) && listed(g) && passes(g) && enough(g)) return g;
    if (capped) options.refusalCapped?.();
    return null;
  }

  function reserve(client, destination, evidence, requiredPower, ownerID, kind, now, limit = policy.maxFlightsPerCall,
    options = {}) {
    const shipment = shipmentCall(client, kind, evidence);
    if (shipment) { limit = 1; requiredPower = 1; }
    if (!destination?.anchorID || !Number.isFinite(requiredPower) || requiredPower <= 0) return [];
    let selected = [];
    const lazyReady = Boolean(options.admitCandidate) && options.stepRank == null && !options.keepHome && limit === 1 && !shipment;
    const found = candidates(client, destination, evidence, now, kind, options.acceptCandidate,
      { roster: options.roster, reach: options.reach, arrivalOrder: Boolean(options.admitCandidate),
        requiresAdmission: options.requiresAdmission, lazyReady });
    if (lazyReady) {
      const guard = firstReady(found, client, destination, evidence, now, kind, options, requiredPower);
      selected = guard ? [guard] : [];
    }
    let ordered = found;
    if (lazyReady) ordered = [];
    else if (options.admitCandidate) {
      // Exact travel estimates are expensive. First keep only ready, permitted
      // roads that leave home covered; route length is the cheap arrival proxy.
      // Stop at the tenth: wings beyond it are never estimated.
      const bounded = [];
      for (const g of found) {
        if (bounded.length >= 10) break;
        if (options.requiresAdmission(g) && leavesHomeCovered(g, [], destination, now)) bounded.push(g);
      }
      ordered = [...bounded, ...found.filter(g => !options.requiresAdmission(g))];
    }
    // b25 draft C: one-wing calls may look past a too-weak wing (see firstReady).
    const looks = Math.max(1, Math.floor(Number(options.maxCandidates) || 1));
    let looked = 0;
    for (const guard of options.stepRank != null ? byStep(ordered, options.stepRank)
      : byClass(ordered, shipment ? null : attackerClass(evidence))) {
      if (options.acceptCandidate && !options.acceptCandidate(guard)) continue;
      if (options.keepHome && !keepsHome(guard, selected, destination, now, options.roster)) continue;
      if (!section("livingProtection.homeCovered", () => leavesHomeCovered(guard, selected, destination, now))) continue;
      if (options.admitCandidate && options.requiresAdmission(guard) && !options.admitCandidate(guard)) continue;
      selected.push(guard);
      if (limit === 1 && !shipment && !options.acceptPartial && power(guard) < requiredPower && ++looked < looks) {
        selected.pop();
        continue;
      }
      if (selected.reduce((n, f) => n + power(f), 0) >= requiredPower || selected.length >= limit) break;
    }
    // A shipment's one eligible wing is complete cover regardless of its
    // estimated power. Reported forces retain their all-or-nothing sizing.
    if (!selected.length || (!shipment && !options.acceptPartial &&
      selected.reduce((n, f) => n + power(f), 0) < requiredPower)) return [];
    const claims = new Map(selected.map(guard => [guard, handoff(guard)]));
    const reserved = [];
    for (const guard of selected) {
      const spec = { ownerID, kind: journeyKind(guard, client, kind), destination,
        ...(releasedMiningStandby(guard) ? { preserveHome: true } : {}) };
      const result = assignments.claim(guard, spec, now, claims.get(guard));
      if (!result.success) {
        for (const other of reserved) d.journeys.returnHome(other.flightID, ownerID, now);
        return [];
      }
      reserved.push(guard);
    }
    return reserved;
  }

  function release(f, now, reason, term) {
    // Docking at delivery and beginning a fallback are still part of the trip.
    if (f.shipmentEscort && ["operation-docked", "capsuleer-crew-timeout", "noncombat-safe-return"].includes(reason)) return;
    const order = f.securityAssignment;
    if (!order) return;
    // #329: a wing sent to fight an attacker stays until the attacker leaves,
    // even when the victim docks, dies or abandons its own trip.
    if (order.engage && VICTIM_ENDS.includes(reason)) return;
    // #381: the reason used to live only in securityStatus; a release/re-call loop could not be diagnosed from the log.
    d.log?.info?.(`[LivingProtection] escort released client=${f.flightID} system=${f.currentSystemID} kind=${order.kind} ` +
      `preventive=${Boolean(order.preventive)} reason=${reason}${term ? ` term=${term}` : ""} ` +
      `heldMs=${now - order.startedAtMs} wings=${order.flightIDs.join(",")}`);
    // #404: a relief on its way to this order is called off with it; a hard-term withdrawal parts the pair for a while.
    dropRelief(f.flightID, now);
    if (reason === "protection-withdrawn") rememberParted(f, order, term, now);
    d.clear?.(order);
    const returning = order.flightIDs.map(id => {
      const guard = d.state()?.flights[id];
      if (guard?.missionJourney?.ownerID !== order.ownerID) return true;
      return d.journeys.returnHome(id, order.ownerID, now).success;
    }).every(Boolean);
    if (!returning) {
      order.releasing = true;
      f.securityStatus = "protection-return-route-unavailable";
      d.mark(f);
      return;
    }
    f.securityAssignment = null;
    f.securityStatus = reason;
    d.mark(f);
    wakeFlights([f.flightID, ...order.flightIDs]);
  }

  // Port 261115.2: a settled fight re-checks only every 3-4.25 s, so a released or handed-over escort (and its
  // client) thinks now. Parked and paused hulls stay asleep (npcThinkWake); one-off per change, never per tick.
  function wakeFlights(flightIDs) {
    const flights = d.state()?.flights || {};
    wakeEntityIDs(flightIDs.flatMap(id => flights[id]?.entityIDs || []));
  }

  // #329 owner rule: a pirate or empire miner or hauler that saw who shot it
  // calls guards to the attack spot to fight them. The newest report naming
  // attackers sets that spot; its anchor was recorded when the first shot landed.
  // A mandatory shipment keeps its escort with the cargo instead.
  function engagement(f, demand) {
    if (f.shipmentEscort || !vulnerable(f)) return null;
    const r = demand.reports.filter(r => r.attackerEntityIDs?.length)
      .sort((a, b) => b.observedAtMs - a.observedAtMs)[0];
    if (!r) return null;
    const here = d.destination(f);
    const anchorID = r.anchorID || (here?.systemID === r.systemID ? here.anchorID : null);
    return { reportID: r.id, systemID: r.systemID, anchorID, attackerEntityIDs: [...r.attackerEntityIDs],
      factionID: identity(f).factionID };
  }
  // Attackers still in space in that system; docked, dead and departed ships are
  // absent. A drone resolves to the ship that launched it.
  const present = e => d.attackersPresent ? d.attackersPresent(e.systemID, e.attackerEntityIDs) : e.attackerEntityIDs;

  // An escaped attacker is marked on the row that held the fight. A dead one is
  // marked too, harmlessly: its ship never appears again.
  function markEscaped(f, factionID, ids, now) {
    f.securityMarks = [...(f.securityMarks || []).filter(m => now < m.expiresAtMs && !ids.includes(m.entityID)),
      ...ids.map(entityID => ({ entityID, factionID, markedAtMs: now, expiresAtMs: now + policy.markedAttackerMs }))]
      .slice(-MAX_ATTACKERS);
    d.mark(f);
  }

  // The fight has no time limit while an attacker is still in the system.
  function fight(f, order, now) {
    const e = order.engage;
    if (order.releasing) {
      release(f, now, "protection-returning-for-supplies");
      return false;
    }
    // A later attacker on the same report joins the same fight.
    const r = f.securityReports?.find(r => r.id === e.reportID && now < r.expiresAtMs);
    const targets = present({ ...e, attackerEntityIDs: [...new Set([...e.attackerEntityIDs, ...(r?.attackerEntityIDs || [])])] });
    const known = [...new Set([...e.attackerEntityIDs, ...(r?.attackerEntityIDs || []), ...targets])].slice(0, MAX_ATTACKERS);
    if (known.length !== e.attackerEntityIDs.length) { e.attackerEntityIDs = known; d.mark(f); }
    const gone = (e.presentIDs || []).filter(id => !targets.includes(id));
    if (gone.length && e.factionID > 0) markEscaped(f, e.factionID, gone, now);
    if (gone.length || targets.some(id => !e.presentIDs?.includes(id))) { e.presentIDs = targets; d.mark(f); }
    if (!targets.length) { release(f, now, "protection-attacker-gone"); return false; }
    const guards = order.flightIDs.map(id => d.state().flights[id]).filter(Boolean);
    if (!guards.length || guards.length !== order.flightIDs.length ||
        guards.some(g => g.missionJourney?.ownerID !== order.ownerID || available(g) === false)) {
      release(f, now, "protection-withdrawn");
      return false;
    }
    if (guards.some(waiting)) return holdCover(f); // H-1: keep the order this pass
    const arrived = guards.every(g => g.missionJourney.status === "arrived" && !g.missionJourney.pending &&
      Number(g.currentSystemID) === e.systemID);
    const status = arrived ? "protection-on-station" : "protection-enroute";
    if (f.securityStatus !== status) { f.securityStatus = status; d.mark(f); }
    if (arrived) d.engageAttackers?.(guards, order, targets, now);
    return arrived;
  }

  // #381 (CPL): a docked miner whose own undock is due within the grace window is on a short dock (an ore unload); its preventive
  // escort waits at the station. A long dock (no undock due) still releases at once.
  const shortDock = (f, now) => f.phase === "docked" && Number(f.nextTransitionAtMs) > 0 &&
    Number(f.nextTransitionAtMs) - now <= policy.preventiveGraceMs;

  // The first cover() withdraw term that fails, by name, in the order the old one-line test evaluated them (#381: the name is
  // logged by release()). SOFT_TERMS can recover by themselves; hardOnly skips them so a masked hard failure still shows.
  function withdrawTerm(f, order, demand, target, guards, patrolled, shipment, singleWing, now, hardOnly, dockGraced = false) {
    const soft = name => !hardOnly && name;
    // Docking ends mining cover on purpose (livingFactionCooperation); only a SHORT dock is graced (see shortDock).
    if (order.kind !== "security_response" && !working(f) && !patrolled && !dockGraced) return "not-working";
    if (!demand.reports.length && !order.preventive) return "no-report-and-not-preventive";
    if (!demand.reports.length && order.preventive && !preventiveWarranted(f) && soft("not-warranted")) return "not-warranted";
    if (!shipment && demand.unknown) return "unknown-threat";
    if (!target?.anchorID) return "no-target-anchor";
    if (!guards.length) return "no-guards";
    if (guards.length !== order.flightIDs.length) return "guard-count-changed";
    const kind = order.kind || "traffic_escort";
    for (const g of guards) {
      if (g.missionJourney?.ownerID !== order.ownerID) return "guard-journey-lost";
      if (waiting(g)) return "guard-wait"; // H-1: not a withdraw term - cover() keeps the order this pass
      if (!available(g)) return "guard-unavailable";
      if (!guardsFor(g, kind)) return "guard-not-mandated";
      if (!eligible(g, f, target, demand.reports, now, order.kind) && soft("guard-ineligible")) return "guard-ineligible";
      if (!leavesHomeCovered(g, guards, target, now) && soft("home-uncovered")) return "home-uncovered";
    }
    // #404: the floor is what the call itself accepted (its ask, as tick() sized it, capped by the power it mustered). A weak
    // preventive wing the call took is short only once it is weaker than when it was sent; Math.max(1, ...) and `|| Infinity`
    // made every wing below 1 'power-short' one cover tick after the call, which then called the same wing again.
    const asked = Math.max(1, requiredCover(f, demand));
    const floor = order.coveredPower != null ? Math.min(asked, order.coveredPower) : asked;
    if (!singleWing && guards.reduce((sum, g) => sum + power(g), 0) < floor - 1e-6) return "power-short";
    return null;
  }

  // #404 A3: (client, wing) pairs a hard-term withdrawal parted, until when. Memory only, bounded, never saved. A docking
  // ('not-working') and a reported call whose report is gone ('no-report-and-not-preventive') are normal ends, not a loop
  // (CPL 10 Nov), and soft terms already have the #381 grace.
  const NORMAL_ENDS = new Set(["not-working", "no-report-and-not-preventive"]);
  const partedPairs = new Map();
  const pairKey = (clientID, wingID) => `${clientID}\u0000${wingID}`;
  function rememberParted(f, order, term, now) {
    if (!term || SOFT_TERMS.has(term) || NORMAL_ENDS.has(term) || !(policy.pairCooldownMs > 0)) return;
    if (partedPairs.size >= 4096) for (const [key, until] of partedPairs) if (now >= until) partedPairs.delete(key);
    if (partedPairs.size >= 4096) partedPairs.clear();
    for (const id of order.flightIDs) partedPairs.set(pairKey(f.flightID, id), now + policy.pairCooldownMs);
  }
  function parted(client, guard, now) {
    const key = pairKey(client.flightID, guard.flightID), until = partedPairs.get(key);
    if (until == null) return false;
    if (now < until) return true;
    partedPairs.delete(key);
    return false;
  }

  // #404 B: the relief wing sent to take over a cover order at its supplies point, by client. Memory only (no saved field):
  // after a restart its wings hold an owner no order names, and tick()'s orphan check sends them home.
  const reliefs = new Map();
  // The order's own shift length (supplies point); the hard cap is one maxAssignmentMs after it. One hash per order object.
  const shifts = new WeakMap();
  const shiftMs = order => {
    let ms = shifts.get(order);
    if (ms == null) { ms = policy.maxAssignmentMs + shiftOffsetMs(order.ownerID, policy.shiftStaggerMs); shifts.set(order, ms); }
    return ms;
  };
  // Round 2 (live Gridcheck): relief calls tried per order, by client, so 'without relief' tells "never tried" from "no wing".
  // Memory only; one entry per client at most, dropped when its order ends.
  const reliefTries = new Map();
  const reliefAttempts = f => {
    const row = reliefTries.get(f.flightID);
    return row?.ownerID === f.securityAssignment?.ownerID ? row.n : 0;
  };
  const supplyRotation = (f, order) => !f.shipmentEscort && !order.engage && Boolean(specialties.employer(f) ||
    order.flightIDs.some(id => { const g = d.state()?.flights[id]; return g && patrolGuard(g); }));
  // The demand pass's own test: this client would be called if it had no escort.
  const needsCover = (f, demand) => (warranted(f) || patrolClient(f)) &&
    (demand.reports.length > 0 || warranted(f) && preventiveWarranted(f));
  const reliefDue = (f, now) => {
    const order = f.securityAssignment;
    // CPL C2 (a): a client's relief is tried at most once per retryMs, so an unanswerable one cannot ask every sweep.
    const tried = reliefTries.get(f.flightID);
    return !reliefs.has(f.flightID) && !order.releasing && supplyRotation(f, order) &&
      now - order.startedAtMs >= shiftMs(order) &&
      (tried?.ownerID !== order.ownerID || now - tried.atMs >= policy.retryMs);
  };
  function dropRelief(clientID, now) {
    const relief = reliefs.get(clientID);
    if (!relief) return;
    reliefs.delete(clientID);
    d.clear?.(relief);
    for (const id of relief.flightIDs) {
      if (d.state()?.flights[id]?.missionJourney?.ownerID === relief.ownerID) d.journeys.returnHome(id, relief.ownerID, now);
    }
  }
  // The relief follows the client like the order it replaces; true once every wing is on station at the client.
  function reliefOnStation(f, relief, target, now) {
    const guards = relief.flightIDs.map(id => d.state()?.flights[id]);
    if (!target?.anchorID || guards.some(g => !g || g.missionJourney?.ownerID !== relief.ownerID ||
        ["returning", "returned"].includes(g.missionJourney.status) || available(g) === false || !(power(g) > 0))) {
      dropRelief(f.flightID, now);
      return false;
    }
    if (guards.some(waiting)) return "wait"; // H-1: keep the relief this pass
    for (const g of guards) {
      const j = g.missionJourney;
      if ((j.destination?.systemID !== target.systemID || j.destination?.anchorID !== target.anchorID) &&
          !d.journeys.divert(g.flightID, relief.ownerID, target, now).success) {
        dropRelief(f.flightID, now);
        return false;
      }
    }
    return guards.every(g => g.missionJourney.status === "arrived" && !g.missionJourney.pending &&
      Number(g.currentSystemID) === Number(target.systemID) && g.missionJourney.destination.anchorID === target.anchorID &&
      (!f.materialized || g.materialized));
  }
  // The old wing goes for supplies and the relief becomes the client's order. If the old wing cannot start home yet
  // (release keeps it as 'releasing'), the relief waits in memory and takes over on that release.
  function handOver(f, relief, now, why) {
    reliefs.delete(f.flightID);
    const old = f.securityAssignment;
    release(f, now, "protection-returning-for-supplies");
    if (f.securityAssignment) { reliefs.set(f.flightID, relief); return false; }
    d.log?.info?.(`[LivingProtection] escort relief ${why} client=${f.flightID} system=${f.currentSystemID} ` +
      `old=${old.flightIDs.join(",")} new=${relief.flightIDs.join(",")}`);
    // CPL: the relief's own supplies clock starts at the hand-over, not when it was sent (its travel is not its shift).
    relief.startedAtMs = now; relief.startedSystemID = f.currentSystemID;
    f.securityAssignment = relief;
    d.mark(f);
    wakeFlights([f.flightID, ...relief.flightIDs]);
    return true;
  }

  function cover(f, now, demand = demandOf(f, now)) {
    const order = f.securityAssignment;
    if (!order) return false;
    if (order.engage) return fight(f, order, now);
    const shipment = Boolean(f.shipmentEscort);
    const singleWing = shipmentCall(f, order.kind || "traffic_escort", demand.reports);
    const patrolCall = order.flightIDs.some(id => {
      const guard = d.state()?.flights[id];
      return guard && patrolGuard(guard);
    });
    if (order.releasing) {
      // #404: a relief waiting on this hand-over (the old wing's return failed last time) takes over once it starts home.
      const relief = reliefs.get(f.flightID);
      if (relief) return handOver(f, relief, now, "on station") ? cover(f, now, demand) : false;
      release(f, now, "protection-returning-for-supplies");
      return false;
    }
    const target = d.destination(f);
    if (!shipment && (specialties.employer(f) || patrolCall) && now - order.startedAtMs >= shiftMs(order)) {
      // #404 B: at its supplies point the wing hands over instead of dropping the client. A client that no longer needs
      // cover is released as before; else the relief (sent by tick()) takes over once on station. With no relief the old
      // wing stays to its hard cap (its shift + maxAssignmentMs); a relief still on its way then takes over as it is.
      if (!needsCover(f, demand)) { release(f, now, "protection-returning-for-supplies"); return false; }
      const relief = reliefs.get(f.flightID);
      const onStation = relief ? reliefOnStation(f, relief, target, now) : false;
      if (onStation === "wait") return holdCover(f); // H-1: no release / supplies release on an unsettled stock read
      if (onStation) {
        return handOver(f, relief, now, "on station") ? cover(f, now, demand) : false;
      }
      if (now - order.startedAtMs >= shiftMs(order) + policy.maxAssignmentMs) {
        const late = reliefs.get(f.flightID);
        if (late) return handOver(f, late, now, "enroute at cap") ? cover(f, now, demand) : false;
        d.log?.info?.(`[LivingProtection] supplies release without relief client=${f.flightID} system=${f.currentSystemID} ` +
          `heldMs=${now - order.startedAtMs} wings=${order.flightIDs.join(",")} reliefAttempts=${reliefAttempts(f)}`);
        release(f, now, "protection-returning-for-supplies");
        return false;
      }
    }
    let guards = order.flightIDs.map(id => d.state().flights[id]).filter(Boolean);
    if (guards.some(waiting)) return holdCover(f); // H-1
    if (singleWing && target?.anchorID) {
      const surviving = guards.filter(g => g.missionJourney?.ownerID === order.ownerID &&
        !["returning", "returned"].includes(g.missionJourney.status) && !g.missionJourney.pending?.returning &&
        availableNow(g) && power(g) > 0 && specialties.guards(g, "traffic_escort") &&
        specialties.sameFaction(g, f, actors) && eligible(g, f, target, demand.reports, now, order.kind)).slice(0, 1);
      for (const guard of guards.filter(g => !surviving.includes(g))) {
        if (guard.missionJourney?.ownerID === order.ownerID) d.journeys.returnHome(guard.flightID, order.ownerID, now);
      }
      if (surviving.length !== order.flightIDs.length) {
        order.flightIDs = surviving.map(g => g.flightID); d.clear?.(order); d.mark(f);
      }
      guards = surviving;
      const coveredPower = guards.reduce((sum, g) => sum + power(g), 0);
      if (order.coveredPower !== coveredPower) { order.coveredPower = coveredPower; d.mark(f); }
    }
    // A patrol answers an attack on a pirate miner or hauler while it is out,
    // not only while it carries cargo; docking ends the call.
    const patrolled = patrolCall && patrolClient(f);
    let term = withdrawTerm(f, order, demand, target, guards, patrolled, shipment, singleWing, now, false);
    // #381: a preventive call (no report) is withdrawn only when a recoverable term has failed for the whole grace window; a
    // wing whose route or mandate blinks, no longer releases and re-calls the same wing.
    if (term && (SOFT_TERMS.has(term) || term === "not-working" && shortDock(f, now)) && order.preventive && !shipment && !demand.reports.length &&
        actors(f).some(a => a.role === "miner")) {
      order.softSinceMs ??= now;
      if (now - order.softSinceMs < policy.preventiveGraceMs) {
        term = withdrawTerm(f, order, demand, target, guards, patrolled, shipment, singleWing, now, true, shortDock(f, now));
      }
    } else if (order.softSinceMs != null) delete order.softSinceMs;
    if (term === "guard-wait") return holdCover(f);
    if (term) {
      release(f, now, "protection-withdrawn", term);
      return false;
    }
    for (const guard of guards) {
      const j = guard.missionJourney;
      if (j.destination.systemID !== target.systemID || j.destination.anchorID !== target.anchorID) {
        // Protection follows the operation, never a fleeing attacker. A new
        // highsec destination ends a lowsec assignment instead of a pursuit.
        const startedHighsec = securityBands
          .isHighsecSecurityStatus(d.system(order.startedSystemID)?.security ?? 1);
        const targetHighsec = securityBands
          .isHighsecSecurityStatus(d.system(target.systemID)?.security ?? 1);
        if (!shipment && !specialties.employer(guard) && !startedHighsec && targetHighsec) {
          release(f, now, "protection-ended-at-highsec");
          return false;
        }
        if (!d.journeys.divert(guard.flightID, order.ownerID, target, now).success) {
          if (shipment) {
            d.journeys.returnHome(guard.flightID, order.ownerID, now);
            guards = guards.filter(g => g !== guard);
            order.flightIDs = guards.map(g => g.flightID); d.clear?.(order); d.mark(f);
            continue;
          }
          release(f, now, "protection-route-unavailable");
          return false;
        }
      }
    }
    if (!guards.length) { release(f, now, "protection-route-unavailable"); return false; }
    const local = g => Number(g.currentSystemID) === Number(target.systemID) && (!f.materialized || g.materialized);
    const arrived = shipment ? guards.some(local) : guards.every(g => g.missionJourney.status === "arrived" && !g.missionJourney.pending &&
      g.currentSystemID === target.systemID && g.missionJourney.destination.anchorID === target.anchorID &&
      (!f.materialized || g.materialized));
    const status = arrived ? "protection-on-station" : "protection-enroute";
    if (f.securityStatus !== status) { f.securityStatus = status; d.mark(f); }
    // combat-w1: the client left the grid (jumped, docked, warped off): the escort stops fighting and follows it.
    if (arrived && d.clientGone && (!f.materialized || guards.some(g => g.materialized && Number(g.currentSystemID) !== Number(f.currentSystemID)))) {
      d.clientGone(guards, f, now);
    }
    if (arrived) d.engage?.(f, shipment ? guards.filter(local) : guards, order, now);
    return arrived;
  }

  function hold(f, now) {
    if (!vulnerable(f)) return false;
    const closing = f.phase === "docked" && f.freightJobID && d.freightJob?.(f.freightJobID);
    if (closing?.homeWorkReleaseAtMs && !closing.homeWorkReleasedAtMs) {
      // A refund can commit before its reply arrives. Its saved cancellation
      // intent owns the dock even if an escort becomes available meanwhile.
      f.securityStatus = f.lastTransitionReason = "waiting-for-home-work-release";
      f.nextTransitionAtMs = now + policy.retryMs; d.mark(f); return true;
    }
    const routeID = f.routeID;
    shipments.sync(f, now);
    // A completed delivery may assign its home leg here. The caller still
    // holds the old route object, so resume with the new route next time.
    if (f.routeID !== routeID) return true;
    if (f.securityAssignment?.engage) { cover(f, now); return false; }
    const demand = demandOf(f, now);
    if (!f.shipmentEscort && !demand.reports.length && !f.securityAssignment) return false;
    if (!f.shipmentEscort && !demand.reports.length && !f.securityAssignment?.preventive) {
      release(f, now, "threat-report-expired"); return false;
    }
    if (f.shipmentEscort?.returning && f.shipmentEscort.tripVersion === 1 &&
        !f.shipmentEscort.returnRouteAssigned && f.phase === "docked") {
      f.lastTransitionReason = "waiting-for-home-return-route";
      f.nextTransitionAtMs = now + policy.retryMs; d.mark(f); return true;
    }
    if (cover(f, now, demand)) return false;
    f.securityStatus = f.shipmentEscort ? "waiting-for-escort" :
      demand.unknown ? "waiting-for-threat-assessment" : "waiting-for-capable-protection";
    f.lastTransitionReason = f.securityStatus;
    f.nextTransitionAtMs = now + policy.retryMs;
    d.mark(f);
    return true;
  }

  // T2 (b29 perf, 20 Nov 2026): one dispatch is a job of four parts -- orders
  // (every flight), demand (one ranking), reserve (each attempt), finish (marks,
  // meetings, stats) -- in today's order. tick(now) runs the whole job in one
  // call, as before. dispatchSlice(now, budgetMs) runs it at most budgetMs per
  // call (at least one flight or attempt) and returns true while it has more;
  // the next call with the same now continues where it stopped. At 10k pilots the
  // one-call dispatch held the game thread 52 ms (p50) / 129 ms (max), every 10 s.
  //
  // Carried between calls: the flight list of the dispatch, the orphan-owner set
  // and the marks the orders part collected, the attempt rows, the cursor. A flight
  // removed or replaced since the listing is skipped; an attempt whose client
  // gained or lost an order in between is left to the next dispatch. Every write
  // uses the dispatch's now, as a one-call dispatch did.
  let dispatchJob = null;
  const sliceClock = d.sliceClock || (() => performance.now());
  function openDispatch(now) {
    return { now, flightsObject: d.state()?.flights, all: flights(), phase: "orders", index: 0,
      owners: null, marks: new Map(), attempts: null, resumed: false };
  }
  function dispatchOrdersStart(job) {
    const { all, now } = job;
    // #404: a relief whose client no longer holds a hand-over order is called off; the live ones keep their wings.
    for (const [clientID, relief] of reliefs) {
      const order = d.state()?.flights[clientID]?.securityAssignment;
      if (!order || order.engage || order.ownerID === relief.ownerID) dropRelief(clientID, now);
    }
    for (const [clientID, row] of reliefTries) {
      if (d.state()?.flights[clientID]?.securityAssignment?.ownerID !== row.ownerID) reliefTries.delete(clientID);
    }
    const owners = new Set([...all.map(f => f.securityAssignment?.ownerID), ...[...reliefs.values()].map(r => r.ownerID)]
      .filter(Boolean));
    // combat-w3: the live help calls own their wings' journeys (callManager); without this the orphan check below would send them home.
    for (const id of d.callOwnerIDs?.() || []) owners.add(id);
    escortDemandStats.preventiveOpen = 0;
    escortDemandStats.reportedOpen = 0;
    job.owners = owners;
  }
  function dispatchOrder(job, f) {
    const { now, owners, marks } = job;
    if (f.securityAssignment) escortDemandStats[f.securityAssignment.preventive ? "preventiveOpen" : "reportedOpen"] += 1;
    // T2 (measure only): the two per-flight calls of this loop, named in a tick profile.
    if (f.shipmentEscort || vulnerable(f)) section("livingProtection.orders.sync", () => shipments.sync(f, now));
    const journey = f.missionJourney;
    if (journey?.ownerID?.startsWith("protection:") && !owners.has(journey.ownerID)) {
      d.clear?.({ ownerID: journey.ownerID });
      d.journeys.returnHome(f.flightID, journey.ownerID, now);
    }
    if (f.securityReports?.some(r => now >= r.expiresAtMs)) {
      f.securityReports = f.securityReports.filter(r => now < r.expiresAtMs);
      invalidateReports();
      d.mark(f);
    }
    if (f.securityMarks?.length) {
      if (f.securityMarks.some(m => now >= m.expiresAtMs)) {
        f.securityMarks = f.securityMarks.filter(m => now < m.expiresAtMs); d.mark(f);
      }
      for (const m of f.securityMarks) {
        if (!marks.has(m.factionID)) marks.set(m.factionID, new Map());
        const byID = marks.get(m.factionID);
        byID.set(m.entityID, Math.max(byID.get(m.entityID) || 0, m.expiresAtMs));
      }
    }
    if (f.securityAssignment) section("livingProtection.orders.cover", () => cover(f, now));
  }
  function dispatchDemand(all, now) {
    const demands = all.filter(f => !f.securityAssignment && (warranted(f) || patrolClient(f)) && !f.encounterID &&
        (!f.missionJourney || f.shipmentEscort))
      .map(f => ({ f, demand: demandOf(f, now) }))
      .filter(({ f, demand }) => (!demand.unknown || f.shipmentEscort) && (demand.reports.length || warranted(f) && preventiveWarranted(f)))
      .sort((a, b) => b.demand.strength - a.demand.strength || a.f.flightID.localeCompare(b.f.flightID));
    // #404 B: an order at its supplies point that still needs cover asks for its relief here, once at a time. Round 2 (L2):
    // the test is cover()'s own needsCover, the one that holds the old wing to the cap, not the first-call filter above: a
    // belt miner holds its mining journey (and may be in an encounter) yet keeps its escort, so it must get its relief too.
    const reliefRows = all.filter(f => f.securityAssignment && reliefDue(f, now))
      .map(f => ({ f, demand: demandOf(f, now) }))
      .filter(({ f, demand }) => needsCover(f, demand))
      .sort((a, b) => b.demand.strength - a.demand.strength || a.f.flightID.localeCompare(b.f.flightID));
    // Reserve half the attempts for the strongest reports. Rotate the rest so
    // an unaffordable call cannot permanently starve every quieter operation.
    // #404 round 2 (L1, CPL): a relief keeps a covered client from becoming uncovered, so it ranks ahead of the background
    // (no-report) calls; the urgent report rows keep their half. Same per-tick budget.
    // CPL C2 (b): with background rows waiting, reliefs take at most half of the non-urgent slots (rounded up, so one
    // slot still goes to the relief); a share one group leaves unused flows to the other.
    const urgent = demands.filter(row => row.demand.reports.length)
      .slice(0, Math.ceil(policy.maxCallsPerTick / 2));
    const background = demands.filter(row => !urgent.includes(row));
    const rows = [...urgent];
    const open = policy.maxCallsPerTick - rows.length;
    const reliefShare = background.length ? Math.ceil(open / 2) : open;
    const count = Math.min(background.length, open - Math.min(reliefRows.length, reliefShare));
    const spare = Math.min(reliefRows.length, open - count);
    for (let i = 0; i < spare; i++) rows.push(reliefRows[(reliefCursor + i) % reliefRows.length]);
    reliefCursor = reliefRows.length ? (reliefCursor + spare) % reliefRows.length : 0;
    for (let i = 0; i < count; i++) rows.push(background[(demandCursor + i) % background.length]);
    demandCursor = background.length ? (demandCursor + count) % background.length : 0;
    escortDemandStats.demandRows = demands.length;
    escortDemandStats.waiting = demands.length - urgent.length - count;
    return rows;
  }
  function dispatchReserve({ f, demand }, now) {
    const ownerID = `protection:${f.flightID}:${now}`;
    // #404 B: a client that still holds an order is asking for that order's relief (see reliefDue).
    const relief = Boolean(f.securityAssignment);
    if (relief) reliefTries.set(f.flightID, { ownerID: f.securityAssignment.ownerID, n: reliefAttempts(f) + 1, atMs: now });
    const kind = !f.shipmentEscort && specialties.employer(f) && demand.reports.length ? "security_response" : "traffic_escort";
    const required = shipmentCall(f, kind, demand.reports) ? 1 : Math.max(1, requiredCover(f, demand));
    const engage = relief ? null : engagement(f, demand);
    if (engage) {
      engage.presentIDs = present(engage);
      if (!engage.presentIDs.length) return;
    }
    const callDestination = engage ? { systemID: engage.systemID, anchorID: engage.anchorID } : d.destination(f);
    const callOptions = { acceptPartial: Boolean(f.shipmentEscort) || !demand.reports.length,
      // A pirate miner that is not at cargo work was never anyone's call; only the patrols answer its reports.
      ...(f.shipmentEscort ? { acceptCandidate: g => specialties.sameFaction(g, f, actors) } :
        !warranted(f) && pirateClient(f) ? { acceptCandidate: patrolGuard } : {}) };
    // #404 A3: a wing a hard term parted from this client stays out of its calls for pairCooldownMs; others may answer.
    const accept = callOptions.acceptCandidate;
    const selected = reserve(f, callDestination, demand.reports, required, ownerID, kind, now, policy.maxFlightsPerCall,
      partedPairs.size ? { ...callOptions, acceptCandidate: g => !parted(f, g, now) && (!accept || accept(g)) } : callOptions);
    if (!selected.length && demand.reports.length && !relief) {
      logUnanswered(f, callDestination, demand.reports, required, kind, now, accept);
    }
    if (!relief) {
      if (selected.length) escortDemandStats.callsMade += 1;
      else {
        escortDemandStats.noWingMisses += 1;
        if (!demand.reports.length) escortDemandStats.noWingMissesPreventive += 1;
      }
    }
    if (selected.length && relief) {
      reliefs.set(f.flightID, { ownerID, kind, flightIDs: selected.map(g => g.flightID), startedAtMs: now,
        startedSystemID: f.currentSystemID, preventive: Boolean(f.shipmentEscort) || !demand.reports.length,
        coveredPower: selected.reduce((n, g) => n + power(g), 0) });
      d.log?.info?.(`[LivingProtection] escort relief sent client=${f.flightID} system=${f.currentSystemID} kind=${kind} ` +
        `required=${required} old=${f.securityAssignment.flightIDs.join(",")} wings chosen=${selected.map(g => g.flightID).join(",")}`);
    } else if (selected.length) {
      unansweredLogged.delete(f.flightID);
      d.log?.info?.(`[LivingProtection] help call made client=${f.flightID} system=${f.currentSystemID} ` +
        `attackerClass=${classText(attackerClass(demand.reports))} kind=${kind} required=${required} ` +
        `to=${callDestination?.systemID}/${callDestination?.anchorID} wings chosen=${selected.map(g => g.flightID).join(",")}`);
      f.securityAssignment = { ownerID, kind, flightIDs: selected.map(g => g.flightID),
        startedAtMs: now, startedSystemID: f.currentSystemID, preventive: Boolean(f.shipmentEscort) || !demand.reports.length,
        // Actual mustered power remains diagnostic. A shipment asks for
        // one wing; only reported-force cover is renewed against power.
        coveredPower: selected.reduce((n, g) => n + power(g), 0), ...(engage ? { engage } : {}) };
      f.securityStatus = "protection-enroute";
      d.mark(f);
    }
  }
  function dispatchFinish(all, marks, now) {
    // combat-w3: the attackers who escaped a help call stay marked for its faction 15 min (memory marks, current ship ids).
    for (const [factionID, ships] of d.callMarks?.(now) || []) {
      if (!marks.has(factionID)) marks.set(factionID, new Map());
      for (const [entityID, expires] of ships) marks.get(factionID).set(entityID, Math.max(marks.get(factionID).get(entityID) || 0, expires));
    }
    if (marks.size) section("livingProtection.marked", () => meetings(all, marks, now));
    escortDemandStats.atMs = now;
    if (now - escortDemandStats.freeSampledAtMs >= FREE_WING_SAMPLE_MS || escortDemandStats.freeEscortWings === null) {
      // Custody only (no supply preparation): a wing free of any job or order that escorts cargo.
      escortDemandStats.freeEscortWings = roster("traffic_escort").filter(g => unreserved(g, handoff(g))).length;
      escortDemandStats.freeSampledAtMs = now;
    }
  }
  // Runs the job until it ends (true never returned) or budgetMs is spent.
  function stepDispatch(job, budgetMs) {
    const budgeted = Number.isFinite(budgetMs), startedAt = budgeted ? sliceClock() : 0;
    const resumed = job.resumed;
    job.resumed = true;
    let worked = false;
    const spent = () => worked && budgeted && sliceClock() - startedAt >= budgetMs;
    // The first call of a job is exactly the old one-call dispatch; a later call
    // re-checks every flight against the population as it is now.
    const current = f => !resumed || d.state()?.flights?.[f.flightID] === f;
    const now = job.now;
    if (job.phase === "orders") {
      section("livingProtection.orders", () => {
        if (!job.owners) dispatchOrdersStart(job);
        for (; job.index < job.all.length; job.index++) {
          if (spent()) return;
          const f = job.all[job.index];
          if (!current(f)) continue;
          dispatchOrder(job, f);
          worked = true;
        }
        job.phase = "demand";
      });
      if (job.phase === "orders") return true;
    }
    if (job.phase === "demand") {
      if (spent()) return true;
      const all = resumed ? job.all.filter(current) : job.all;
      job.attempts = section("livingProtection.demand", () => dispatchDemand(all, now))
        .map(row => ({ ...row, order: row.f.securityAssignment?.ownerID || null }));
      job.index = 0; job.phase = "reserve"; worked = true;
    }
    if (job.phase === "reserve") {
      section("livingProtection.reserve", () => {
        for (; job.index < job.attempts.length; job.index++) {
          if (spent()) return;
          const row = job.attempts[job.index];
          if (resumed && (!current(row.f) || (row.f.securityAssignment?.ownerID || null) !== row.order)) continue;
          dispatchReserve(row, now);
          worked = true;
        }
        job.phase = "finish";
      });
      if (job.phase === "reserve") return true;
    }
    if (spent()) return true;
    dispatchFinish(resumed ? job.all.filter(current) : job.all, job.marks, now);
    job.phase = "done";
    return false;
  }

  function tick(now) {
    stepDispatch(openDispatch(now), Infinity);
  }
  function dispatchSlice(now, budgetMs = Infinity) {
    if (dispatchJob && (dispatchJob.now !== now || dispatchJob.flightsObject !== d.state()?.flights)) dispatchJob = null;
    dispatchJob ||= openDispatch(now);
    const more = stepDispatch(dispatchJob, budgetMs);
    if (!more) dispatchJob = null;
    return more;
  }

  // A marked attacker met on grid by a free patrol of that faction: the patrol
  // fights him where it is, under the same rules as the first fight.
  const markResponder = g => g.family === "police" && Boolean(g.materialized) && (patrolGuard(g) ||
    ["defence", "patrol"].includes(employer(g)?.specialty) || duty(g) === "faction_patrol");
  function meetings(all, marks, now) {
    let started = 0;
    for (const g of all) {
      if (started >= policy.maxCallsPerTick) break;
      if (g.securityAssignment || !markResponder(g)) continue;
      const factionID = identity(g).factionID, marked = marks.get(factionID);
      if (!marked || !d.meets) continue;
      if (!g.actorIDs?.length || !unreserved(g, handoff(g)) || d.pinned?.(g, now) || standbyRecovery.recovering(g) ||
          !availableNow(g) || !(power(g) > 0) || !assignments.ready(g, now, handoff(g))) continue;
      const met = d.meets(g, [...marked.keys()]);
      const anchorID = met.length ? d.destination(g)?.anchorID : null;
      if (!anchorID) continue;
      const systemID = Number(g.currentSystemID), ownerID = `protection:mark:${g.flightID}:${now}`;
      const kind = specialties.guards(g, "security_response") ? "security_response" : "traffic_escort";
      if (!assignments.claim(g, { ownerID, kind, destination: { systemID, anchorID }, holdPosition: true }, now, handoff(g)).success) continue;
      started++;
      g.securityAssignment = { ownerID, kind, flightIDs: [g.flightID], startedAtMs: now, startedSystemID: systemID,
        preventive: false, coveredPower: power(g),
        engage: { reportID: null, systemID, anchorID, attackerEntityIDs: met.slice(0, MAX_ATTACKERS), presentIDs: met.slice(0, MAX_ATTACKERS), factionID, marked: true } };
      g.securityStatus = "protection-enroute";
      d.mark(g);
      d.tourEngage?.(g, now);   // combat-w5 (C5): log tour->watch->engage, drop the peacetime tour
      // combat-w3: meeting a marked attacker opens a NEW call (this patrol is its first wing and holds the licence).
      d.callMeeting?.(factionID, g.flightID, ownerID, met, systemID, now);
      fight(g, g.securityAssignment, now);
    }
  }

  function park(now) {
    // Free wings wait at their actual corporate base, with journey custody
    // retained until arrival and an explicit handoff to the next dispatch.
    let released = 0;
    for (const guard of flights()) {
      if (employer(guard)) continue;
      const maintaining = standbyRecovery.recovering(guard);
      // Pirate police patrol their faction's space on the route they were issued,
      // so they never wait at a berth. A wing that parked under the old rule is
      // sent back to its route; a rearmed one resumes it. Only a short or
      // damaged wing visits its berth, as before.
      if (patrolGuard(guard)) {
        if (guard.missionJourney && !maintaining && !standby(guard)) continue;
        if (standby(guard) || maintaining && ready(guard, now)) {
          if (released >= policy.maxCallsPerTick) continue;
          released++;
          d.journeys.returnHome(guard.flightID, guard.missionJourney.ownerID, now);
          continue;
        }
        if (maintaining || !recovery.needed(guard) || !ready(guard, now)) continue;
      }
      // Healthy arrived wings keep their old cheap wait. Only a short/damaged
      // standby or our own docked recovery can re-enter assignment readiness.
      if (guard.missionJourney && !maintaining &&
          (!standby(guard) || guard.lowsecExpedition || !recovery.needed(guard))) continue;
      if (!ready(guard, now)) continue;
      const rearm = !maintaining && recovery.needed(guard);
      const home = rearm ? territories.forState(d.state()).base(identity(guard).corporationID,
        Number(actors(guard)[0]?.homeStationID)) : base(guard);
      if (home) assignments.claim(guard, {
        ownerID: `${rearm ? "standby-rearm" : "standby"}:${guard.flightID}`,
        kind: rearm ? standbyRecovery.KIND : "security_standby",
        destination: { systemID: home.systemID, anchorID: home.stationID },
      }, now, handoff(guard));
    }
  }

  function stop(now) {
    for (const f of flights()) {
      release(f, now, "protection-disabled");
      if (f.missionJourney?.kind === "security_standby" || standbyRecovery.recovering(f)) {
        d.journeys.returnHome(f.flightID, f.missionJourney.ownerID, now);
      }
    }
  }

  function response(encounter, destination, now, { virtual = false, acceptCandidate, admitCandidate, refusalCapped,
    maxCandidates } = {}) {
    const client = d.state()?.flights[encounter.defenderFlightID];
    if (!client || !virtual && encounter.distressBeaconActive !== true) return null;
    // Virtual distress counts every attacker; witnessed distress counts the grid.
    const attackerIDs = sideFlightIDs(encounter, "attacker");
    const opponents = attackerIDs.map(id => d.state().flights[id]);
    const attackers = opponents.filter(f => f && (virtual ||
      f.materialized && f.currentSystemID === destination.systemID));
    const strength = attackers.reduce((sum, f) => sum + threatPower(f), 0);
    report(client, { id: encounter.encounterID, source: virtual ? "distress-virtual" : "distress",
      ...destination, strength, replace: !virtual && client.securityReports?.some(r =>
        r.id === encounter.encounterID && r.source === "distress-virtual") }, now);
    // LU Combat Pilot Logic: a virtual encounter is an attack too (onAttack source=virtual, throttled there).
    // Every attacker of the encounter counts, not only the ones on the grid: a truly virtual encounter has none materialised.
    d.reportVirtualAttack?.(client, attackerIDs, Number(destination.systemID), now);
    if (strength <= 0) return null;
    const factions = createFactionReader(d.state(), d.getCorporationAffiliation);
    const selected = lowsecResponse.during(d.state(), encounter, () => duringSweep(() => reserve(client, destination, reportsFor(client, now), strength * 1.25,
      encounter.encounterID, "security_response", now, 1,
      { admitCandidate, refusalCapped, maxCandidates, requiresAdmission: guard => Boolean(lowsecResponseRoute(guard, destination, "security_response")),
        acceptCandidate: guard => opponents.every(attacker => factions.opponents(guard, attacker)) &&
        (!acceptCandidate || acceptCandidate(guard)) })));
    return selected[0] || null;
  }

  // b28 (police patrol areas, run4: 6 of 10 unanswered raids said only no-permitted-wing): which rule refused the
  // wings. Run once for a response whose one search saw no permitted wing at all (a rare miss), never on the hot path:
  // one pass over the security_response roster, each wing counted under the first rule that refused it.
  // faction/evidence/area = the mandate, range = an empire wing with no road within the lowsec jump limit,
  // route = mandate passed but no legal road, hostility = not an opponent of the attackers, busy = already on a job.
  function explainRefusals(encounter, destination, now) {
    const out = { wings: 0, faction: 0, evidence: 0, area: 0, range: 0, route: 0, hostility: 0, busy: 0, passed: 0 };
    const client = d.state()?.flights[encounter.defenderFlightID];
    if (!client) return out;
    const evidence = reportsFor(client, now);
    const opponents = sideFlightIDs(encounter, "attacker").map(id => d.state().flights[id]);
    const factions = createFactionReader(d.state(), d.getCorporationAffiliation);
    lowsecResponse.during(d.state(), encounter, () => duringSweep(() => {
      for (const guard of roster("security_response")) {
        if (guard === client) continue;
        out.wings++;
        const refusal = !unreserved(guard, handoff(guard)) ? "busy"
          : mandateRefusal(guard, client, destination, evidence, now, "security_response") ||
            (!eligibleRoute(guard, client, destination, "security_response") ? "route" :
              !opponents.every(attacker => factions.opponents(guard, attacker)) ? "hostility" : "passed");
        // A refusal with no counter of its own ("shipment": a shipment-escort call, which a security_response call never is)
        // counts under "area"; the mandate has no other reason that can reach this loop.
        out[Object.hasOwn(out, refusal) ? refusal : "area"]++;
      }
    }));
    return out;
  }

  function canJoinResponse(encounter, guard, now) {
    const client = d.state()?.flights[encounter.defenderFlightID];
    const evidence = client?.securityReports?.filter(r => r.id === encounter.encounterID && now < r.expiresAtMs) || [];
    const destination = guard.missionJourney?.destination;
    const factions = createFactionReader(d.state(), d.getCorporationAffiliation);
    if (!sideFlightIDs(encounter, "attacker").every(id => factions.opponents(guard, d.state()?.flights[id]))) return false;
    return Boolean(client && destination && evidence.length && evidence[0].strength > 0 &&
      d.available(guard) === true && power(guard) >= evidence[0].strength * 1.25 &&
      eligible(guard, client, destination, evidence, now, "security_response") && leavesHomeCovered(guard, [guard], destination, now));
  }

  const dispatch = now => section("livingProtection.dispatch", () => tick(now));
  const parking = now => section("livingProtection.park", () => park(now));
  function arrival(f, now) {
    if (f.shipmentEscort && !shipments.sync(f, now)) release(f, now, "shipment-trip-ended");
  }
  return { report, threat, hold, duringPass, tick: now => duringSweep(() => dispatch(now)),
    // T2: the same dispatch cut by budgetMs; true while it has more (same now next call).
    dispatchSlice: (now, budgetMs) => duringSweep(() => section("livingProtection.dispatch", () => dispatchSlice(now, budgetMs))),
    park: now => duringSweep(() => parking(now)),
    tickAndPark: now => duringSweep(() => { dispatch(now); parking(now); }),
    stop, response, explainRefusals, canJoinResponse, release, arrival, duty, eligible, eligibleRoute, reserve, power, identity, guardsFor,
    // #404: the relief waiting to take over a client's order (diagnostic; memory only).
    relief: clientID => reliefs.get(String(clientID)) || null,
    // b28 solo split (S4, SS-13): escort demand counters (memory only; no walk).
    escortDemand: () => ({ ...escortDemandStats }) };
}

module.exports = { POLICY, createProtection, shiftOffsetMs };
