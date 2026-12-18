"use strict";
const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const { createProtection, POLICY } = require(path.join(__dirname, "livingProtection"));
const { holdReserve } = require(path.join(__dirname, "livingEmpirePopulation"));
const { employer, protectedFactionID } = require(path.join(__dirname, "livingSpecialtyProtection"));
const { createPirateProtectionAggression } = require("../../../_secondary/pirateProtectionAggression");
const { createProtectionCombat } = require(path.join(__dirname, "livingProtectionCombat"));
const hullClasses = require(path.join(__dirname, "livingHullClass"));
const { calls: combatCalls } = require("../../../_secondary/livingCombatPilots/calls");
const { createCallEngine } = require("../../../_secondary/livingCombatPilots/callEngine");

// The roles whose attack opens a help call (design sec 3 / Industry seam): every worker role. A fighter being shot fights by C1.
const CALL_VICTIM_ROLES = new Set(["hauler", "shuttle", "courier", "miner", "ice_miner", "mining_support", "salvager",
  "manufacturer", "researcher", "market_operator"]);

function createProtectionRuntime(d) {
  const combat = createProtectionCombat(d);
  // A guard corporation's coverage combat wing flies as role "combat" (livingFactionPlacementPolicy
  // combatWing) and patrols like its police wings: it fights, so it counts (owner rule, 28 Oct 2026).
  const GUARD_ROLES = ["police", "escort", "pirate"];
  // Only in a police wing: the guard corporation's own coverage combat wing, never a raider.
  const guardRole = (flight, actor) => GUARD_ROLES.includes(actor.role) || actor.role === "combat" && flight?.family === "police";
  const estimatePower = (flight, accepts) => {
    let liveByID;
    return d.actors(flight).reduce((sum, actor) => {
      if (actor.lastRecordedLossEntityID > 0 && actor.lastRecordedLossEntityID === actor.liveEntityID) return sum;
      if (!accepts(actor)) return sum;
      // A planning estimate, not the combat resolver. Larger fitted hulls and
      // surviving condition matter; unknown hull metadata cannot promise cover.
      const type = d.itemType(actor.shipTypeID);
      const mass = Number(type?.mass);
      if (!(mass > 0)) return sum;
      liveByID ||= new Map((d.live?.(flight) || []).map(entity => [entity.itemID, entity]));
      const live = liveByID.get(actor.liveEntityID);
      const condition = live?.conditionState || actor.shipCondition || {};
      const health = Math.max(0, 1 - Math.max(Number(condition.damage) || 0, Number(condition.armorDamage) || 0));
      return sum + Math.sqrt(mass / 1_000_000) * health;
    }, 0);
  };
  const power = flight => estimatePower(flight, actor => guardRole(flight, actor));
  // Distress counts fighting raiders too; guard selection keeps its own role filter.
  const threatPower = flight => estimatePower(flight, actor => !CALL_VICTIM_ROLES.has(actor.role));
  function destination(f) {
    if (f.shipmentEscort && f.missionJourney) {
      const j = f.missionJourney;
      const next = j.systemIDs?.[j.cursor + 1];
      return { systemID: Number(f.currentSystemID),
        anchorID: next ? Number(d.gate?.(f.currentSystemID, next)?.itemID) : Number(j.destination.anchorID) };
    }
    const route = d.route(f.routeID);
    if (!route) return null;
    const systemID = Number(f.currentSystemID);
    const anchorID = route.kind === "duty" ? route.dutyAnchorID : d.outgoingGate(route, f) ||
      route.endpointStationIDs?.[f.currentNodeIndex === 0 ? 0 : 1];
    return { systemID, anchorID: Number(anchorID) || null };
  }
  function prepare(flight, now) {
    if (flight.phase !== "docked" || Number(flight.currentSystemID) !== Number(flight.homeSystemID)) return false;
    const held = Boolean(d.holdSupply?.(flight, now));
    if (flight.protectionSupplyHold !== held) { flight.protectionSupplyHold = held; d.mark(flight); }
    if (held) return false;
    // Dock recovery paid for replenishment through the faction ledger. An old
    // travel snapshot must not restore spent magazines over that recovered fit.
    if (flight.journeyHullState) { delete flight.journeyHullState; d.mark(flight); }
    return true;
  }
  // A wing fights as its smallest combat hull.
  const hullClass = flight => hullClasses.lowest(d.actors(flight)
    .filter(actor => guardRole(flight, actor))
    .map(actor => (d.hullClassOf || hullClasses.classOf)(actor.shipTypeID)));
  // The help-call manager is built below (it needs the protection factory); these reach it lazily.
  let callEngine = null;
  const protection = createProtection({ ...d, ...combat, power, threatPower, hullClass, destination, prepare,
    routeSystems: f => d.route(f.routeID)?.systemIDs,
    reportVirtualAttack: (...args) => reportVirtualAttack(...args),
    callOwnerIDs: () => callEngine ? callEngine.manager.ownerIDs() : [],
    callOwnsRow: id => Boolean(callEngine && callEngine.manager.ownsRow(id)),
    callMarks: now => callEngine ? callEngine.manager.markedShips(now) : null,
    callMeeting: (...args) => callEngine ? callEngine.manager.meeting(...args) : null });
  // Within ONE hit (reportHit) a hull type is looked up once: the evidence row and the help call both read it.
  let hitTypes = null;
  const itemType = typeID => {
    if (!hitTypes) return d.itemType(typeID);
    if (!hitTypes.has(typeID)) hitTypes.set(typeID, d.itemType(typeID));
    return hitTypes.get(typeID);
  };
  const aggression = createPirateProtectionAggression({ ...d, itemType, report: protection.report,
    anchor: flight => destination(flight)?.anchorID,
    factionID: protectedFactionID, lifetimeMs: POLICY.maxAssignmentMs,
    attackerClass: (attacker, type) => (d.hullClassOf || hullClasses.classOf)(attacker.typeID, type), highestClass: hullClasses.highest });
  // LU Combat Pilot Logic seam (calls.js): the victim report above is what calls.report() files today.
  // The resolvers let a caller that has only ids (a worker's escape, a mission flight) report the same way.
  const liveActor = (flight, role) => {
    const state = d.state();
    const ids = flight?.actorIDs || [];
    let first = null;
    for (const id of ids) {
      const actor = state.actors[id];
      if (!(Number(actor?.liveEntityID) > 0)) continue;
      if (!role || actor.role === role) return actor;
      first ||= actor;
    }
    return first;
  };
  const shipOfCharacter = characterID => {
    const id = Number(characterID) || 0;
    if (!id) return 0;
    try {
      const session = require("../../../services/chat/sessionRegistry").findSessionByCharacterID(id);
      return Number(session?._space?.shipID ?? session?.shipID) || 0;
    } catch (_) { return 0; }
  };
  callEngine = createCallEngine({ state: d.state, journeys: d.journeys, protection, combat, itemType,
    hullClass: (typeID, type) => (d.hullClassOf || hullClasses.classOf)(typeID, type), highestClass: hullClasses.highest,
    live: d.live, scene: d.scene, entity: d.entity, guardsOf: d.guardsOf || (() => []), fleetOf: d.fleetOf || (() => 0),
    flightsInSystem: d.flightsInSystem || (() => []), neighbors: d.neighbors || (() => []),
    staticAnchors: d.staticAnchors || (() => []), rejoin: d.rejoinCall, releaseWing: d.releaseCallWing, huntBudget: d.huntBudget, generationOf: d.generationOf,
    trueSpeed: d.callTrueSpeed, estimatePath: d.estimatePath, now: simNow, log: d.log, onPlayerEvent: d.onPlayerEvent, plan: d.callPlan,
    sessions: require("../../../services/chat/sessionRegistry"), securityBands: require("../../securityBands"),
    weaponsTimer: require("../../liveEvents/livingWeaponsTimer"), friendsOf: require("../governance/factionFriendship").friendsOf });
  combatCalls.bind({
    manager: callEngine.manager,
    forward: aggression,
    resolveVictim(args) {
      const flight = d.state()?.flights[args.victimFlightID];
      const actor = flight && liveActor(flight, args.victimRole);
      return actor ? { itemID: Number(actor.liveEntityID), livingUniverseFlightID: flight.flightID,
        livingUniverseActorID: actor.actorID, systemID: Number(args.systemID) || Number(flight.currentSystemID),
        position: args.position } : null;
    },
    resolveAttacker(args) {
      const attackerFlight = args.attackerFlightID && d.state()?.flights[args.attackerFlightID];
      // The filing's attacker ids are SHIP item ids (the engine hit path). A character id is never one: a player is found
      // through its session's ship; when that cannot be resolved the report is emitted but not filed.
      const itemID = Number(args.attackerEntityID) || shipOfCharacter(args.attackerCharacterID) ||
        Number(attackerFlight && liveActor(attackerFlight)?.liveEntityID) || 0;
      return itemID > 0 ? { itemID, typeID: args.attackerShipTypeID, mass: args.mass } : null;
    },
  });
  // The engine's hit hook (npcService.noteNpcIncomingAggression) arrives here with live entities.
  // Every LU victim reports; nothing is filed for a victim the filing already refuses (same as before),
  // and the onAttack event goes out for the ones with a faction and an attacker identity.
  function reportHit(target, attacker, now, options = {}) {
    hitTypes = new Map();
    try { return reportHitOnce(target, attacker, now, options); } finally { hitTypes = null; }
  }
  function reportHitOnce(target, attacker, now, { playerCharacterID = 0 } = {}) {
    const state = d.state();
    const flight = state?.flights[target?.livingUniverseFlightID];
    const attackerFlightID = attacker?.livingUniverseFlightID;
    if (!flight || !(playerCharacterID || attackerFlightID)) return aggression(target, attacker, now);
    const actor = state.actors[target.livingUniverseActorID];
    const factionID = protectedFactionID(flight.homeCorporationID) || Number(actor?.factionID) || 0;
    // Whose attack opens a help call: a worker role (not in a scripted encounter -- that has its own distress path) shot by a
    // player or by an LU hull of another faction.
    const attackerActor = state.actors[attacker.livingUniverseActorID];
    const attackerFaction = attackerActor && Number(attackerActor.liveEntityID) === Number(attacker.itemID)
      ? Number(attackerActor.factionID) : Number(attacker.warFactionID || attacker.factionID) || 0;
    const callable = d.enabled() && CALL_VICTIM_ROLES.has(actor?.role) && !flight.encounterID && factionID > 0 &&
      (playerCharacterID > 0 || attackerFaction !== factionID);
    const result = combatCalls.report({ factionID, victimFlightID: flight.flightID, victimRole: actor?.role,
      ...(playerCharacterID ? { attackerCharacterID: playerCharacterID } : { attackerFlightID }),
      attackerShipTypeID: attacker.kind === "drone" ? shipTypeOfCharacter(playerCharacterID, target.systemID) || attacker.typeID : attacker.typeID,
      attackerEntityID: Number(attacker.itemID) || 0, systemID: Number(target.systemID), position: target.position,
      callable, atMs: now, victimEntity: target, attackerEntity: attacker });
    return result.filed;
  }
  // A police/escort/combat wing that left a fight under C1 (combat-w1) asks for help: it is the victim of a help call like a worker.
  // ctx = the attacker the fight named (entity id, owner id); systemID the grid.
  function fighterCall(flight, ctx, systemID) {
    // A pirate gang has no protected home corp: its hull actors' faction, as reportHit (F1 addendum 2, G1 fallback).
    const factionID = Number(flight.homeFactionID) || protectedFactionID(flight.homeCorporationID) ||
      (d.actors(flight) || []).map(actor => Number(actor?.factionID) || 0).find(id => id > 0) || 0;
    if (!d.enabled() || !factionID || flight.encounterID) return null;
    const entity = ctx.attackerEntityID ? d.entity({ currentSystemID: systemID }, ctx.attackerEntityID) : null;
    // A player: his own ship (it has a session), or whatever flies for him (a drone: his session's ship).
    const characterID = Number(ctx.attackerOwnerID) > 0 && (entity?.session || shipOfCharacter(ctx.attackerOwnerID))
      ? Number(ctx.attackerOwnerID) : 0;
    const attackerFlightID = characterID ? "" : entity?.livingUniverseFlightID;
    if (!characterID && !attackerFlightID) return null;
    const attackerActor = d.state()?.actors[entity?.livingUniverseActorID];
    if (!characterID && attackerActor && Number(attackerActor.factionID) === factionID) return null;
    return combatCalls.report({ factionID, victimFlightID: flight.flightID, victimRole: "fighter", leaver: true, callable: true,
      ...(characterID ? { attackerCharacterID: characterID } : { attackerFlightID }),
      attackerShipTypeID: entity ? (entity.kind === "drone" && characterID ? shipTypeOfCharacter(characterID, systemID) : entity.typeID) : 0,
      attackerEntityID: Number(ctx.attackerEntityID) || 0, systemID: Number(systemID),
      position: d.live(flight)[0]?.position, atMs: simNow() });
  }
  // A drone or fighter does the shooting; the call is sized by the pilot's own ship.
  function shipTypeOfCharacter(characterID, systemID) {
    const shipID = shipOfCharacter(characterID);
    return shipID ? Number(d.entity({ currentSystemID: systemID }, shipID)?.typeID) || 0 : 0;
  }
  // Virtual encounters (a distress response to a conflict that exists only on paper) tell the same
  // listeners. The attacker flights are the encounter's.
  function reportVirtualAttack(client, attackerFlightIDs, systemID, now) {
    const factionID = protectedFactionID(client?.homeCorporationID);
    if (!factionID) return;
    for (const attackerFlightID of attackerFlightIDs) {
      // A hull that is really in space is an 'npc' attacker (the hit hook reports it with the same throttle key);
      // one that exists only on paper is 'virtual'.
      const source = d.state()?.flights[attackerFlightID]?.materialized ? "npc" : "virtual";
      combatCalls.emitAttack({ factionID, systemID, attackerFlightID, source, atMs: now });
    }
  }

  // Owner rule, 29 Oct 2026: a coverage combat wing shot outside a help call fights fully when its combined strength
  // matches the attacker's ship (four frigates can match a cruiser), and otherwise escapes. Hull class does not count.
  function fightsAttacker(flightID, attacker) {
    const flight = d.state()?.flights?.[flightID];
    const type = d.itemType(attacker?.typeID);
    const mass = Number(type?.mass);
    if (!flight || !(mass > 0)) return true;
    return power(flight) >= Math.sqrt(mass / 1_000_000);
  }
  function witnessAndCalls(now) {
    for (const flight of Object.values(d.state()?.flights || {})) {
      if (!employer(flight) || !flight.materialized) continue;
      const contacts = combat.contacts(flight, now);
      if (!contacts.length) continue;
      const strength = contacts.reduce((sum, id) => {
        const entity = d.entity(flight, id);
        const mass = Number(d.itemType(entity?.typeID)?.mass);
        return sum + (mass > 0 ? Math.sqrt(mass / 1_000_000) : 0);
      }, 0);
      protection.report(flight, { id: `contact:${flight.flightID}:${Math.floor(now / 10_000)}`,
        source: "witness", ...destination(flight), strength, lifetimeMs: 60_000 }, now);
    }
    // The help calls' own clock (waves, camp expiry, end, marks): one entry per live call, world time.
    callEngine.manager.tick();
  }
  let staged = null;   // T2: the sliced tick in progress ({ now })
  return { ...protection, aggression, reportHit,
    // The help calls (callManager): a wing's journey ended or it materialised on grid -> it engages on its own.
    callArrived: flightID => callEngine.manager.wingArrived(flightID),
    callManager: callEngine.manager, fighterCall,
    shutdownCalls() { callEngine.shutdown(); combatCalls.bind({ manager: null }); },
    reportVirtualAttack, fightsAttacker, engage: combat.engage, clearCombat: combat.clear, engageAttackers: combat.engageAttackers,
    tick(now) {
      witnessAndCalls(now);
      protection.tickAndPark(now);
    },
    // T2 (b29 perf): the same tick for a sliced host pass. budgetMs is the slice
    // left (a number or a function giving it); the dispatch part is cut by it and
    // returns true while it has more, the next call (same now) continuing it. The
    // witness reports and the help-call clock run once at the start, parking once
    // at the end, as in tick().
    tickSlice(now, budgetMs = Infinity) {
      const left = () => (typeof budgetMs === "function" ? budgetMs() : budgetMs);
      if (!staged || staged.now !== now) {
        staged = { now };
        witnessAndCalls(now);
      }
      if (protection.dispatchSlice(now, left()) === true) return true;
      staged = null;
      protection.park(now);
      return false;
    },
    hold: (flight, now) => holdReserve(flight, now, d.mark) || (d.enabled() && protection.hold(flight, now)),
    loss(actor, source, context) {
      if (!d.enabled()) return;
      const f = d.state()?.flights[actor.flightID];
      if (!f) return;
      // The owner learns that its ship and cargo failed to arrive. It does not
      // thereby learn the attacker's strength or acquire permission to attack.
      const now = context.nowMs || simNow();
      const systemID = context.systemID || actor.currentSystemID;
      // An ambient kill has no encounter. The attack this flight, or a sister flight in the same
      // system, already measured is the same force: keep its strength rather than filing an
      // unknown that would block help calls.
      const measured = r => now < r.expiresAtMs && Number(r.systemID) === Number(systemID) && r.strength > 0 && r.source !== "loss";
      const latest = rows => rows.filter(measured).sort((a, b) => b.observedAtMs - a.observedAtMs)[0];
      const witnessed = f.securityReports?.find(r => context.encounterID && r.id === context.encounterID && now < r.expiresAtMs) ||
        latest(f.securityReports || []) || latest(protection.threat(f, now).reports);
      protection.report(f, { id: `loss:${actor.actorID}:${context.encounterID || now}`,
        source: "loss", systemID,
        strength: witnessed?.strength }, now);
    },
  };
}
module.exports = { createProtectionRuntime };
