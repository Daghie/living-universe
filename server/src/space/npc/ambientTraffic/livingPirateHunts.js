"use strict";

// Pirate hunts: scouts find prey, the coordinator decides whether a hunt is worth mounting, and
// the orders it issues are read by the NPC behaviour loop.
//
// ONE SET OF HUNTS PER INSTANCE, WHICH IT WAS NOT BEFORE. The coordinator, the virtual intel,
// the discovery cursor and the per-tick frame used to be five module-scope `let`s, so two hunts
// staged in one process shared a cursor and a coordinator and no test could describe two worlds
// at once. Same model as livingUniverseRuntime and livingEconomyRuntime beside it: named seams
// with lazy defaults, and getDefaultPirateHunts() so production wiring does not change.
//
// The dependency bag below is built once per instance rather than every time the living state
// object changes identity. It reads the tick's world through `frame`, which is the only thing
// that is replaced per tick.
//
// The one seam still shared between instances is pirateHuntOrders, which keeps its own
// process-wide map; inject `orders` to give an instance its own.

const path = require("path");
const { createPirateHuntCoordinator } = require(path.join(__dirname, "pirateHuntCoordinator"));
const { createHuntRateGuard } = require(path.join(__dirname, "pirateHuntRateGuard"));
const { createVirtualHunterIntel, groupPreyBySystem } = require(path.join(__dirname, "virtualHunterIntel"));
const { virtualHuntLocation } = require(path.join(__dirname, "virtualHuntLocation"));
const { huntTargetEntityID, sameHuntTarget } = require(path.join(__dirname, "pirateHuntTarget"));
const { isScout, patrolScouts, hullStrength, chooseScoutAnchor } = require("../../../_secondary/pirateScouts");
const { createFlightAssignments } = require("./livingFlightAssignments");
const { fightRoles } = require("../../../_secondary/livingCombatPilots/fightRoles");
const { sortieClaim } = require("../../../_secondary/livingCombatPilots/sharedHuntBudget");
const { createFactionReader, canHuntReport } = require("./livingConflictFactions");
const { sceneTime, rebaseReport, rebaseOrder } = require("./livingHuntClock");
const { wakeNpcController } = require("../npcThinkWake");

// What a hull's hunt order means for its next think: the order changed for it only if one of these did.
// The coordinator re-issues every member's order on each update with a fresh untilMs and report, so those
// two (and anything else re-stamped per update) are not part of it. tackleIDs reach a hull as its role.
// The rendezvous is re-copied each update while the target is held, with the tackler's moving position and
// observedAtMs: only where it is (system, tackler or anchor) counts, never position or time.
const rendezvousKey = point => point
  ? [Number(point.systemID) || 0, Number(point.entityID) || Number(point.anchorID) || 0]
  : null;
const huntOrderKey = order => order
  ? JSON.stringify([order.huntID || "", order.mode, Number(order.targetID) || 0, order.role || "",
    order.attackReleased === true, rendezvousKey(order.rendezvous)])
  : "";

// The hulls that may be sent in to hold a mark: only those carrying a point.
// No fallback to any live hull -- a web-only hull named tackler holds nobody.
function pickTacklers(live, points) {
  return (Array.isArray(live) ? live : []).filter(e => points(e).length > 0);
}

function createPirateHunts(options = {}) {
  // b26 (owner 16 Nov): pirates do not hunt, scout or path through a live Incursion system (danger
  // map blocked set, _secondary/livingIncursionAvoid). One Set lookup; empty set = no change.
  // Resolved once per instance, inside the factory (no module-scope state).
  let dangerMapModule = null;
  const incursionBlocked = systemID =>
    (dangerMapModule || (dangerMapModule = require("../../../_secondary/livingDangerMap"))).shared().isBlocked(systemID);
  // Lazy seams. Between them these reach the space runtime, the game store and the dungeon site
  // service, so requiring any of them at module load is what kept this module out of the fast
  // lane. They resolve on the first tick and memoise.
  let seams = null;
  function deps() {
    if (seams) return seams;
    const behaviour = options.hunterIntel ? null : require(path.join(__dirname, "../npcBehaviorLoop"));
    seams = {
      runtime: options.runtime || require(path.join(__dirname, "livingUniverseRuntime")),
      world: options.world || require(path.join(__dirname, "../../worldData")),
      policy: options.policy || require(path.join(__dirname, "../npcEngagementPolicy")),
      hunterIntel: options.hunterIntel || behaviour.hunterIntel,
      registry: options.registry || require(path.join(__dirname, "../npcRegistry")),
      equipment: options.equipment || require(path.join(__dirname, "../pirateHuntEquipment")),
      orders: options.orders || require(path.join(__dirname, "../pirateHuntOrders")),
      deployments: options.deployments ||
        require(path.join(__dirname, "livingLowsecDeployments")),
      sites: options.sites ||
        require(path.join(__dirname, "../../../services/dungeon/dungeonUniverseSiteService")),
      npcEquipment: options.npcEquipment || require(path.join(__dirname, "../npcEquipment")),
      type: options.type || (id => require("../../../services/inventory/itemTypeRegistry").resolveItemByTypeID(id)),
      transition: options.transition || require(path.join(__dirname, "../livingCombatTransition")),
      log: options.log || require(path.join(__dirname, "../../../utils/logger")),
      // b22 B5 item 4
      bands: options.bands || require(path.join(__dirname, "../../securityBands")),
      fleetOf: options.fleetOf || (id => require("../../../services/fleets/fleetRuntime").getFleetForCharacter(id)),
      sharedReports: options.readFactionReports || ((f, now) => require(path.join(__dirname, "hunterReportRelay")).readFactionReports(f, now)),
    };
    return seams;
  }

  // Natural hunt starts only (the Gridcheck trigger calls the coordinator itself): per pirate faction and per
  // system start caps, memory only. A scout with no live report has nothing to start from, so it is not asked.
  const rateGuard = createHuntRateGuard(options.huntRate);
  const hasLiveReport = (f, nowMs) => reports(f).some(r => r.source !== "local" && r.expiresAtMs > nowMs);
  // `evidence` (item 4): the reports this start is chosen from (the flight's own, or the faction-shared ones); the guard is asked on
  // that evidence and the caller records only a successful start.
  const mayStartHunt = (flight, nowMs, state, evidence = null) => {
    if (options.huntStartAllowed && options.huntStartAllowed(flight, nowMs, state) === false) return false;
    if (!(evidence ? evidence.some(r => r.source !== "local" && r.expiresAtMs > nowMs) : hasLiveReport(flight, nowMs))) return true;
    const refusal = rateGuard.check(frame.factions.faction(flight), flight.currentSystemID, nowMs);
    if (!refusal) return true;
    if (rateGuard.shouldTell(refusal, nowMs)) deps().log.info(`[PirateHunt] ${flight.flightID}: refused rate-guard ${refusal.scope}`);
    return false;
  };

  // Everything the current tick knows. Replaced wholesale each tick; the bag below reads it.
  let frame = null;
  let coordinator = null;
  let virtualIntel = null;
  let previousState = null;
  let cursor = 0;
  // b22 B5 item 4: the one shared hunt budget (the runtime's, or injected); absent = every hunt is native, as before.
  const budgetOf = () => options.budget !== undefined ? options.budget : deps().runtime.huntBudget || null;
  let retireSmall = false;
  const stats = { sharedAttempts: 0, sharedStarts: 0 };   // item 4 counters (tests, Monitor-free)
  // D1 (Perf): what start() needs to know about the live hunts, built from the flights the pass already holds, at most once per pass (and
  // once more after a start succeeds): their count and the targets they hold. start() no longer scans the population per attempt.
  function huntIndex() {
    if (frame.huntIndex) return frame.huntIndex;
    let count = 0; const active = new Set();
    for (const f of frame.flights) {
      const h = f.pirateHunt;
      if (!h) continue;
      count++;
      if (h.phase !== "returning" && h.report) { active.add("i:" + h.report.targetID); if (h.report.targetActorID) active.add("a:" + h.report.targetActorID); }
    }
    return (frame.huntIndex = { count, active });
  }
  // C32: every hunt, scout and pursuit candidate is judged on the legal low/null road, flight independent
  // (piratePathTo), the same road the later assign takes; null only when no legal road exists. Pirate-only callers.
  const pathTo = (from, to) => {
    const key = `${from}:${to}`;
    if (!frame.paths.has(key)) {
      const journeys = deps().runtime.journeys;
      frame.paths.set(key, journeys.piratePathTo ? journeys.piratePathTo(from, to) : journeys.pathTo(from, to));
    }
    return frame.paths.get(key);
  };
  const supplied = f => {
    if (!frame.available.has(f.flightID)) frame.available.set(f.flightID,
      deps().runtime.machines.isFlightAssignmentSupplied(f));
    return frame.available.get(f.flightID);
  };
  const typeStrength = id => {
    if (!frame.strengths.has(id)) frame.strengths.set(id, hullStrength(deps().type(id)));
    return frame.strengths.get(id);
  };

  const actors = f => (f.actorIDs || []).map(id => frame.state.actors[id]).filter(a => a &&
    !(f.missionJourney?.casualties || []).includes(a.actorID));
  const entities = f => (f.entityIDs || [])
    .map(id => frame.space.scenes.get(f.currentSystemID)?.getEntityByID(id)).filter(Boolean);
  const issued = a => {
    const issue = a.stockReservationID &&
      frame.ledger.deployments.getIssue(a.corporationID, a.stockReservationID);
    return issue?.status === "issued" && issue.actorID === a.actorID &&
      Number(issue.shipTypeID) === Number(a.shipTypeID) ? issue : null;
  };
  const anchorsFor = systemID => {
    if (!frame.anchors.has(systemID)) {
      const moon = deps().sites.listLowsecMiningSites(systemID).map(site => site.anchor);
      frame.anchors.set(systemID,
        new Map([...deps().world.getStaticSceneForSystem(systemID), ...moon]
          .map(a => [Number(a.itemID || a.stationID), a])));
    }
    return frame.anchors.get(systemID);
  };
  // Prey by system, built at most once a tick and shared with virtualHunterIntel, which used to
  // build the same map itself: the tick's one pass over the population.
  const preyBySystem = () => (frame.prey ||= groupPreyBySystem(frame.allFlights));
  // The intel's own filters, shared so the anchor is chosen by what the intel can actually report:
  // prey must be fully supplied, and not friendly to the observing scout.
  const preySupplied = f => actors(f).length > 0 && actors(f).every(issued);
  // Owner rule of 02 Nov 2026 (ends the 1 Nov stopgap that made no pirate-employed miner prey): the reader's
  // opponents() is friend-aware, so the Angel / Guristas / Serpentis trio never hunt each other, while Blood
  // Raiders and Sansha hunt every other faction's miners and are hunted by all.
  const friendly = (a, b) => {
    const left = actors(a)[0], right = actors(b)[0];
    return left && right && (left.corporationID === right.corporationID ||
      !frame.factions.opponents(a, b) ||
      (Number(left.pilot?.allianceID) > 0 && left.pilot.allianceID === right.pilot?.allianceID));
  };
  // Where the reportable prey in one system sit now, anchorID -> prey flights, by the same
  // virtualHuntLocation the intel compares against. Once per system per tick; a crowded system is read
  // to PREY_SCAN_CAP flights. Friendliness depends on the scout, so it is applied when a scout asks.
  const PREY_SCAN_CAP = 64;
  const preyAt = systemID => {
    if (!frame.preyAnchors.has(systemID)) {
      const byAnchor = new Map(), prey = preyBySystem().get(systemID) || [];
      for (let i = 0; i < Math.min(PREY_SCAN_CAP, prey.length); i++) {
        const at = preySupplied(prey[i]) && location(prey[i], frame.nowMs);
        if (!at) continue;
        if (!byAnchor.has(at.anchorID)) byAnchor.set(at.anchorID, []);
        byAnchor.get(at.anchorID).push(prey[i]);
      }
      frame.preyAnchors.set(systemID, byAnchor);
    }
    return frame.preyAnchors.get(systemID);
  };
  // anchorID -> how many of that prey this scout could report. Without a scout (the Gridcheck trigger)
  // every supplied prey counts.
  const preyCountsFor = (systemID, scout) => {
    const counts = new Map();
    for (const [anchorID, list] of preyAt(systemID)) {
      const n = scout ? list.reduce((sum, prey) => sum + (friendly(scout, prey) ? 0 : 1), 0) : list.length;
      if (n > 0) counts.set(anchorID, n);
    }
    return counts;
  };
  // One line per scout per reason, so a scout that cannot patrol says why once instead of every pass.
  // A successful claim (reason null) clears it, so the next refusal is told again.
  const scoutRefusals = new Map();
  const noteScoutRefusal = (f, reason) => {
    if (!reason) { scoutRefusals.delete(f.flightID); return; }
    if (scoutRefusals.get(f.flightID) === reason) return;
    scoutRefusals.set(f.flightID, reason);
    deps().log.info(`[PirateHunt] ${f.flightID}: scout patrol not started: ${reason}`);
  };
  // The anchor a scout is sent to hold in a system (patrol claims and the Gridcheck scout trigger).
  // The gate fallback rotates with the scout's last visit to the system (f.scoutVisits holds the time of
  // each claim), so a scout coming back usually holds a different gate (the turn is that time in seconds, mod the gate count); no new saved field. Without a scout: first gate.
  const scoutAnchorFor = (systemID, scout = null) => {
    // Scouts of one corporation and alliance see the same prey, so the answer is cached per (system, turn,
    // corporation, alliance), not per scout.
    const observer = scout && actors(scout)[0];
    const turn = Math.floor(Number(scout?.scoutVisits?.[systemID]) / 1000) || 0,
      key = `${systemID}:${turn}:${observer?.corporationID || 0}:${observer?.pilot?.allianceID || 0}`;
    if (!frame.scoutAnchors.has(key)) {
      const anchor = chooseScoutAnchor({ anchors: anchorsFor(systemID).values(), preyCounts: preyCountsFor(systemID, observer ? scout : null), turn,
        siteAnchors: deps().sites.listLowsecMiningSites(systemID).map(site => site.anchor) });
      frame.scoutAnchors.set(key, anchor && { systemID, anchorID: Number(anchor.itemID || anchor.stationID) });
    }
    return frame.scoutAnchors.get(key);
  };
  const location = (f, now) => virtualHuntLocation(f, now, {
    route: id => deps().runtime.plan.getRouteDefinition(id),
    anchor(systemID, id) {
      return anchorsFor(systemID).get(Number(id));
    },
  });
  // The live entity behind a report, resolved on every read. Entity IDs change at
  // materialisation; the actor on the report does not.
  const targetEntity = (f, report) => {
    const id = huntTargetEntityID(report, frame.state.actors);
    return id ? frame.space.scenes.get(f.currentSystemID)?.getEntityByID(id) : null;
  };
  const virtualNear = (f, report, now) => {
    if (!report.virtual || report.expiresAtMs <= now || f.materialized ||
      f.missionJourney?.status !== "arrived") return false;
    const prey = frame.state.flights[report.targetFlightID];
    if (!prey || prey.materialized || prey.currentSystemID !== f.currentSystemID) return false;
    const here = location(f, now), there = location(prey, now);
    return Boolean(here && there && here.anchorID === there.anchorID &&
      here.anchorID === report.location?.anchorID);
  };
  // In warp proper (EveJS 261028: mode WARP past its align), where warpState was set before.
  const inWarp = e => e.mode === "WARP" && Number(e.effectStamp) >= 0;
  const observing = (f, report, now) => {
    const target = targetEntity(f, report);
    const sceneNowMs = sceneTime(frame.space.scenes.get(f.currentSystemID), now);
    return entities(f).filter(e => !inWarp(e) && deps().hunterIntel.canSee(e, target, sceneNowMs));
  };
  const reports = f => {
    const sceneNowMs = sceneTime(frame.space.scenes.get(f.currentSystemID), frame.nowMs);
    return [...[f.huntReport, f.receivedHuntReport].filter(Boolean), ...entities(f).flatMap(e => {
      const c = deps().registry.getControllerByEntityID(e.itemID);
      return c ? deps().hunterIntel.fresh(c, sceneNowMs)
        .map(report => rebaseReport(report, sceneNowMs, frame.nowMs)) : [];
    })];
  };
  // Owner rule of 02 Nov 2026: a sighted hull is prey by the same friend-aware reader as canTarget, so the
  // natural start, the scout's hold and extra targets ask one question with friendly() above.
  const isPrey = (f, r) => canHuntReport(frame.state, f, r, frame.factions, targetEntity(f, r));
  const preyReports = f => reports(f).filter(r => r.source !== "local" && isPrey(f, r));

  function buildCoordinator() {
    const { runtime, world, policy, registry, equipment, orders } = deps();
    // An actor whose issued, online, undamaged fit carries a point.
    const issuedPoint = a => {
      const issue = issued(a);
      if (!issue) return false;
      return (a.shipEquipment?.modules || issue.items).some(item =>
        item.moduleState?.online !== false && item.moduleState?.online !== 0 &&
        Number(item.moduleState?.damage || 0) < 1 &&
        equipment.isPoint(deps().npcEquipment
          .resolveNpcHostileModuleDefinition({ typeID: item.typeID })));
    };
    const budget = budgetOf();
    return createPirateHuntCoordinator({
      budget, factionOf: f => frame.factions.faction(f), huntIndex,
      generationOf: f => sortieClaim(actors(f)),
      liveCalls: (characterID, faction) => runtime.protection?.callManager?.liveCallsAgainst?.(characterID, faction) || 0,
      // BIG gate: low/null AND (a cruiser-or-larger hull on the report OR a fleet of enough players). The report's own ship type and
      // one fleet lookup only: no fit, SDE or session work (H6).
      bigGate(report) {
        if (!deps().bands.isHuntingGround(report.systemID)) return false;
        const cfg = budget.config();
        const rank = require(path.join(__dirname, "livingHullClass")).classOf(report.typeID)?.rank;
        if (Number.isInteger(rank) && rank >= cfg.bigMinClassRank) return true;
        return Number(deps().fleetOf(report.targetCharacterID)?.members?.size) >= cfg.bigMinGangPlayers;
      },
      flights: () => frame.flights, flight: id => frame.state.flights[id],
      safe: systemID => policy.isHuntingGround(systemID) && !incursionBlocked(systemID),
      permits: (flight, id) => deps().deployments.permitsHunt(flight, id, world),
      journeys: { ...runtime.journeys, pathTo }, follow: (...args) => runtime.machines.followFlightHuntGate(...args),
      mark: f => runtime.persistence.markFlightDirty(f, { actors: false }),
      log: (f, reason) => {
        const label = reason === "outside-lowsec-assignment" && f.capsuleerGroupRecovery ? "leader-lost" : reason;
        deps().log.info(`[PirateHunt] ${f.flightID}: ${label}`);
      },
      targetEntityID: report => huntTargetEntityID(report, frame.state.actors),
      canTarget: (flight, report) => canHuntReport(frame.state, flight, report, frame.factions, targetEntity(flight, report)),
      isPrey,
      affiliation(f) {
        const a = actors(f)[0];
        return { corporationID: Number(a?.corporationID || a?.pilot?.corporationID) || 0,
          allianceID: Number(a?.allianceID || a?.pilot?.allianceID) || 0,
          baseID: Number(a?.homeStationID) || 0 };
      },
      hulls: f => actors(f).length,
      strength: f => actors(f).reduce((sum, a) => sum + typeStrength(a.shipTypeID), 0),
      targetStrength: reports => reports.reduce((sum, r) => sum +
        (r.observedHullTypes || [r.typeID]).reduce((n, id) => n + typeStrength(id), 0), 0),
      inSystem: (f, report) => f.currentSystemID === report.systemID &&
        !["docked", "destroyed"].includes(f.phase),
      atHome: f => Number(world.getStationByID(actors(f)[0]?.homeStationID)?.solarSystemID) ===
        Number(f.currentSystemID),
      pinned: (f, now) => runtime.machines.isFlightPinnedByCombat(frame.space, f, now),
      available: supplied,
      anchor(systemID, report) {
        const anchors = world.getStaticSceneForSystem(systemID)
          .filter(a => a.kind === "stargate" || a.kind === "station" || a.stationID);
        const gate = report?.source === "gate" ? world.getStargatesForSystem(systemID)
          .find(a => a.destinationSolarSystemID === report.systemID) : null;
        const observedAnchor = report?.systemID === systemID && report.location?.anchorID
          ? anchorsFor(systemID).get(Number(report.location.anchorID)) : null;
        const chosen = gate || observedAnchor || anchors[0];
        return chosen ? { systemID, anchorID: Number(chosen.itemID || chosen.stationID) } : null;
      },
      stagingAnchor(systemID, report) {
        const anchors = world.getStaticSceneForSystem(systemID);
        const observed = report.systemID === systemID ? report.location?.position ||
          anchors.find(a => Number(a.itemID) === Number(report.location?.anchorID))?.position : null;
        const avoid = [observed, ...(report.systemID === systemID ? report.location?.candidates || [] : [])
          .map(c => c.position)].filter(Boolean);
        const candidates = anchors.filter(a => a.stationID ||
          ["stargate", "station", "planet", "asteroidBelt"].includes(a.kind));
        // Virtual meetings already take place at a public anchor. Physical
        // reinforcements wait off the reported grid until tackle calls them in.
        const stage = report.virtual ? anchorsFor(systemID).get(Number(report.location?.anchorID)) :
          candidates.find(a => avoid.every(p => Math.hypot(a.position.x - p.x,
            a.position.y - p.y, a.position.z - p.z) > 500000));
        return stage ? { systemID, anchorID: Number(stage.itemID || stage.stationID) } : null;
      },
      scouts(f) {
        const live = entities(f);
        if (live.length) {
          const fitted = live.filter(e => equipment.points(e).length);
          return (fitted.length ? fitted : live).slice(0, 2).map(e => e.livingUniverseActorID || e.itemID);
        }
        return actors(f).slice(0, 2).map(a => a.actorID);
      },
      // Owner, 28 Oct 2026: a tackler is a hull that really carries a point.
      // Scouts may be any hull; the hull sent in to hold the mark may not.
      tacklers(f) {
        const live = entities(f);
        if (live.length) {
          return pickTacklers(live, e => equipment.points(e)).slice(0, 2)
            .map(e => e.livingUniverseActorID || e.itemID);
        }
        return actors(f).filter(issuedPoint).slice(0, 2).map(a => a.actorID);
      },
      ready: (f, report) => f.currentSystemID === report.systemID &&
        f.missionJourney?.status === "arrived" && !f.missionJourney.pending,
      alive: (ships, id) => ships.some(f => actors(f).some(a => a.actorID === id) ||
        entities(f).some(e => e.itemID === id)),
      tackled(ships, report, now) {
        for (const f of ships) for (const e of observing(f, report, now)) {
          const target = targetEntity(f, report);
          if (equipment.points(e).some(p => {
            const effect = e.activeModuleEffects?.get(p.moduleItem.itemID);
            return effect && Number(effect.targetID) === Number(target?.itemID);
          })) return { position: { ...e.position }, systemID: f.currentSystemID,
            entityID: e.itemID, observedAtMs: now };
        }
        // Virtual combat retains its existing resolver; there is no fabricated
        // physical scrambler cycle when neither flight has hulls in a scene.
        return report.virtual && ships.some(f => virtualNear(f, report, now))
          ? { systemID: report.systemID, anchorID: report.location?.anchorID, observedAtMs: now } : null;
      },
      near(f, report, now) {
        if (f.missionJourney?.status !== "arrived") return false;
        return virtualNear(f, report, now) || observing(f, report, now).length > 0;
      },
      tackle: (f, report, now) => virtualNear(f, report, now)
        ? actors(f).some(issuedPoint)
        : f.currentSystemID === report.systemID &&
          entities(f).some(e => !inWarp(e) && equipment.points(e).length > 0),
      order(f, order) {
        const sceneNowMs = sceneTime(frame.space.scenes.get(f.currentSystemID), frame.nowMs);
        const live = entities(f);
        const hadLiveOrder = live.some(entity => orders.live?.(entity, sceneNowMs));
        const before = new Map(live.map(entity => [entity.itemID, huntOrderKey(orders.get(entity, sceneNowMs))]));
        orders.set(f, order && rebaseOrder(order, frame.nowMs, sceneNowMs));
        for (const entity of live) {
          const effective = orders.get(entity, sceneNowMs);
          // Port 261115.2: a settled fight re-checks only every 3-4.25 s, so a hull whose hunt order really
          // changed (mode, target, role) thinks now; the same order re-set each hunt tick wakes nobody.
          if (huntOrderKey(effective) !== before.get(entity.itemID)) {
            wakeNpcController(registry.getControllerByEntityID(entity.itemID));
          }
          // Living Universe #400: a late live hunt supersedes a camp's C4 role and tackler slot.
          if (!hadLiveOrder && order && effective && effective.mode !== "returning" && !f.encounterID) fightRoles.leave(entity.itemID);
          if (!["stalking", "committed", "returning"].includes(effective?.mode)) continue;
          const controller = registry.getControllerByEntityID(entity.itemID);
          if (controller?.runtimeKind === "nativeAmbient") deps().transition.promote({
            controller, entity, arm: false,
          });
        }
      },
      clear(f, now) {
        f.huntReport = null; f.receivedHuntReport = null; f.huntCancelledAtMs = now;
        const sceneNowMs = sceneTime(frame.space.scenes.get(f.currentSystemID), now);
        for (const e of entities(f)) {
          const c = registry.getControllerByEntityID(e.itemID);
          if (c) deps().hunterIntel.clear(c, sceneNowMs);
        }
      },
    });
  }

  function buildVirtualIntel() {
    const { runtime, policy } = deps();
    return createVirtualHunterIntel({
      safe: systemID => policy.isHuntingGround(systemID) && !incursionBlocked(systemID), location,
      supplied: preySupplied,
      actor: f => actors(f)[0],
      actors,
      friendly,
      affiliation: f => ({ observerCorporationID: Number(actors(f)[0]?.corporationID) || 0,
        observerAllianceID: Number(actors(f)[0]?.pilot?.allianceID) || 0 }),
      publish(f, report) {
        f.huntReport = report;
        runtime.persistence.markFlightDirty(f, { actors: false });
      },
    });
  }

  function tick({ runtime: space, nowMs, pass }, enabled = true) {
    const state = pass.get("livingState");
    if (!state) return;
    const { runtime, policy, orders } = deps();
    orders.enable(enabled);
    const allFlights = Object.values(state.flights || {});
    const flights = allFlights.filter(f => f.family === "pirate");
    frame = { space, state, flights, allFlights, nowMs, huntIndex: null, available: new Map(), anchors: new Map(), paths: new Map(), strengths: new Map(),
      prey: null, preyAnchors: new Map(), scoutAnchors: new Map(),
      factions: createFactionReader(state, options.getCorporationAffiliation),
      ledger: runtime.machines.getCorporationStockLedger() };
    if (!coordinator) { coordinator = buildCoordinator(); virtualIntel = buildVirtualIntel(); }
    // Discovery rotates through the population, so the cursor belongs to one world's flight list.
    if (state !== previousState) {
      previousState = state; cursor = 0; rateGuard.reset(); retireSmall = true;
      // a new living state is a new world (reload, rebuilt test world): the runtime's memory-only leases belong to the old one
      if (options.budget === undefined) budgetOf()?.reset();
    }
    orders.reset(state, (report, now) => {
      if (report.source !== "gate" || policy.isHuntingGround(report.location?.exitSystemID)) return;
      for (const f of frame.flights) if (sameHuntTarget(f.pirateHunt?.report, report)) {
        const a = actors(f)[0];
        if (report.observerFlightID !== f.flightID &&
            !(report.observerCorporationID > 0 && report.observerCorporationID === Number(a?.corporationID)) &&
            !(report.observerAllianceID > 0 && report.observerAllianceID === Number(a?.allianceID || a?.pilot?.allianceID))) continue;
        coordinator.end(f, "witnessed-highsec-exit", now);
      }
    });
    if (!enabled) { refuseRequests("pirate hunts are disabled"); endRequests.clear(); disable(nowMs); return; }
    const scouts = flights.filter(isScout);
    const assignments = createFlightAssignments({ journeys: runtime.journeys, available: supplied,
      pinned: (f, now) => runtime.machines.isFlightPinnedByCombat(space, f, now) });
    const patrol = {
      journeys: runtime.journeys, claim: assignments.claim, path: pathTo,
      pinned: (f, now) => runtime.machines.isFlightPinnedByCombat(space, f, now),
      contact: f => preyReports(f).some(r => r.expiresAtMs > nowMs),
      safe: (f, id) => policy.isHuntingGround(id) && !incursionBlocked(id) && deps().deployments.permitsHunt(f, id, deps().world),
      pathSafe: id => policy.isHuntingGround(id) && !incursionBlocked(id),
      blocked: id => deps().deployments.transitBlocked?.(id, deps().world) === true || incursionBlocked(id),
      // The hunt rule itself, asked as if the scout already stood there. Home is its journey's, or
      // where it stands now for a fresh leg. viable() accepts all hunting ground, including ground
      // no pirate may route through, so that refusal is added here.
      viableHome(f, id) {
        const homeID = f.missionJourney?.home?.systemID || f.currentSystemID;
        const there = Object.assign(Object.create(f), { currentSystemID: id, missionJourney: { home: { systemID: homeID } } });
        return coordinator.viable(there, { systemID: id }) && !(pathTo(id, homeID) || []).some(system => patrol.blocked(system));
      },
      region: id => Number(deps().world.getSolarSystemByID?.(id)?.regionID) || 0,
      anchor: scoutAnchorFor,
      refused: noteScoutRefusal,
      mark: f => runtime.persistence.markFlightDirty(f, { actors: false }),
    };
    serviceRequests({ space, state, nowMs, assignments, patrol });
    patrolScouts(flights, nowMs, patrol);
    for (const f of scouts) if (!f.huntLeaderID && f.missionJourney?.stage === "holding") {
      for (const entity of entities(f)) {
        const controller = deps().registry.getControllerByEntityID(entity.itemID);
        if (controller?.runtimeKind === "nativeAmbient") deps().transition.promote({ controller, entity, arm: false });
      }
    }
    const virtual = virtualIntel.tick(allFlights, flights, nowMs, preyBySystem());
    state.metrics.virtualHuntObservations =
      (state.metrics.virtualHuntObservations || 0) + virtual.reports.size;
    state.metrics.virtualHuntComparisons = virtual.comparisons;
    // Hunts the combat pilots gave up on (a hunt hull outmatched with no backup coming): ended through the coordinator's own end.
    for (const [leaderID, { reason, stillHopeless }] of endRequests) {
      const leader = frame.state.flights[leaderID];
      if (leader && leader.pirateHunt && (typeof stillHopeless !== "function" || stillHopeless())) coordinator.end(leader, reason, nowMs);
    }
    endRequests.clear();
    const budget = budgetOf();
    // Item 4 (C4, H7): a SMALL hunt found at load has no lease (the budget is memory only): it is retired home, once, never resumed.
    if (retireSmall) {
      retireSmall = false;
      if (budget) for (const f of flights) {
        const h = f.pirateHunt;
        if (h && String(h.id).endsWith(":small:") && budget.get(h.report?.targetCharacterID)?.huntID !== h.id) {
          coordinator.end(f, "small-hunt-retired-on-restart", nowMs);
        }
      }
      coordinator.restoreBudget(flights, nowMs);
    }
    // Always service active hunts; only discovery rotates through the population.
    for (const f of flights) if (f.pirateHunt) coordinator.update(f, reports(f), nowMs);
    if (budget) {   // the existing pass: END checks for live leases only, <= 32 retirement visits (H1, H2)
      budget.endCheck(nowMs, (characterID, faction) => runtime.protection?.callManager?.liveCallsAgainst?.(characterID, faction) || 0,
        rec => frame.state.flights[rec.leaderFlightID]?.pirateHunt?.id === rec.huntID,
        slot => {   // H3: a gang's slot is spent when its journey ended (returned, destroyed, withdrawn) or a replacement hull / new pilot is on it
          const f = frame.state.flights[slot.flightID], j = f && f.missionJourney;
          if (!f) return null;
          if (slot.ownerID && (!j || j.ownerID !== slot.ownerID || j.status === "returning" || j.status === "returned" || j.pending?.returning)) return null;
          return sortieClaim(actors(f));
        });
      budget.retire(nowMs, 32);
    }
    const sharedByFaction = new Map();   // H5: the shared index is read at most once per faction per pass
    // D1: filtered ONCE per faction per pass: a report whose player is already hunted (or refused by the budget: a live lease or the SMALL
    // cooldown; one Map.get, no hash) can never start a hunt, so it is dropped before any start() ranking. Steady state = an empty list.
    const sharedFor = f => {
      const faction = frame.factions.faction(f);
      if (!sharedByFaction.has(faction)) {
        const idx = huntIndex();
        sharedByFaction.set(faction, deps().sharedReports(f, nowMs).filter(r => {
          const P = Number(r.targetCharacterID);
          if (!(P > 0) || r.targetActorID || r.targetFlightID) return false;
          if (idx.active.has("i:" + r.targetID)) return false;
          const rec = budget.get(P);
          return !(rec && (rec.lease || nowMs < rec.smallUntil));
        }));
      }
      return sharedByFaction.get(faction);
    };
    let sharedAttempts = 0;   // (cumulative counters below: stats())   // D1: at most 4 shared start() calls per pass in total; a faction that started one is done for the pass
    const sharedDone = new Set();
    // Item 4 (CPL ruling): with the budget on, ONE rotating population of every pirate flight (scouts and ordinary gangs, so the shared
    // index is read by ordinary consumers too), <= 32 visits per pass in total, one persistent cursor. Own-sighting starts stay
    // with the scouts when any exist (as before); a shared sighting can start a SMALL hunt from any visited flight.
    const discover = budget || !scouts.length ? flights : scouts;
    for (let count = 0; count < Math.min(32, discover.length); count++) {
      const f = discover[cursor++ % discover.length];
      // Rate-guard seam (LU Mining, 1 Nov 2026): production passes no huntStartAllowed, so every discovery may
      // start a hunt as before. A per-faction hunts-per-sim-hour cap or per-system cooldown plugs in here.
      if (f.pirateHunt) continue;
      if ((!budget || !scouts.length || isScout(f)) && mayStartHunt(f, nowMs, frame.state) && coordinator.start(f, preyReports(f), nowMs)) {
        rateGuard.record(frame.factions.faction(f), f.currentSystemID, nowMs);
        frame.huntIndex = null;
        continue;
      }
      // Item 4: a sighting any same-faction pirate filed (the faction-shared index) can start a SMALL hunt, from the flight we are visiting.
      if (!budget) continue;
      const faction = frame.factions.faction(f);
      if (sharedAttempts >= 4 || sharedDone.has(faction)) continue;
      const shared = sharedFor(f);
      if (shared.length && mayStartHunt(f, nowMs, frame.state, shared)) {
        sharedAttempts++; stats.sharedAttempts++;
        if (coordinator.start(f, shared, nowMs, { shared: true })) {
          stats.sharedStarts++;
          rateGuard.record(faction, f.currentSystemID, nowMs);
          sharedDone.add(faction); frame.huntIndex = null;
        }
      }
    }
    // The prey map and the anchors chosen from it belong to this tick: nothing of it is kept between ticks.
    frame.prey = null; frame.allFlights = null; frame.preyAnchors = new Map(); frame.scoutAnchors = new Map();
    frame.paths.clear();
  }

  // On-demand work for the Gridcheck lu plugin (/trigger fleet|hunt|materialize). A request
  // runs at the start of the next hunt tick, inside its frame, with the coordinator,
  // assignments and patrol seams discovery uses, so a trigger meets the same gates.
  // Ported from upstream 45793f32 (feat/evejs-e2e-phase5); nothing queues unless a caller asks.
  const requests = [];
  // combat-w1: end requests from the combat pilots (leader flightID -> reason), served at the start of the next hunt tick.
  // One entry per active hunt at most (the coordinator caps hunts at 32), cleared every tick and when hunts are disabled.
  const endRequests = new Map();
  // stillHopeless (optional) is asked at the tick: false drops the request (the hunt gained backup in between).
  function requestEnd(leaderFlightID, reason, stillHopeless = null) {
    if (endRequests.size < 64 || endRequests.has(String(leaderFlightID))) {
      endRequests.set(String(leaderFlightID), { reason: String(reason), stillHopeless });
    }
  }
  function requestInTick(run) {
    return new Promise((resolve, reject) => requests.push({ run, resolve, reject }));
  }
  function refuseRequests(reason) {
    for (const r of requests.splice(0)) r.reject(new Error(reason));
  }
  function serviceRequests({ space, state, nowMs, assignments, patrol }) {
    if (!requests.length) return;
    const { registry, hunterIntel, runtime } = deps();
    for (const r of requests.splice(0)) {
      try {
        r.resolve(r.run({ space, state, nowMs, flights: frame.flights, coordinator, assignments, patrol,
          reports, entities, registry, hunterIntel, journeys: runtime.journeys }));
      } catch (error) {
        r.reject(error);
      }
    }
  }

  function disable(now) {
    deps().orders.enable(false);
    if (!frame || !coordinator) return;
    const { runtime } = deps();
    for (const f of frame.flights) if (f.missionJourney?.kind === "pirate_scout_patrol") {
      runtime.journeys.returnHome(f.flightID, f.missionJourney.ownerID, now);
    }
    for (const leader of frame.flights) if (leader.pirateHunt) {
      coordinator.end(leader, "hunts-disabled", now);
      const h = leader.pirateHunt;
      for (const id of [leader.flightID, ...h.supportIDs]) {
        const f = frame.state.flights[id];
        if (f) { f.huntLeaderID = null; runtime.persistence.markFlightDirty(f, { actors: false }); }
      }
      leader.lastPirateHunt = h;
      leader.pirateHunt = null;
      runtime.persistence.markFlightDirty(leader, { actors: false });
    }
  }

  function stop({ runtime: space, nowMs }) {
    const { livingState } = deps().runtime.pass.open(nowMs);
    // The pass protocol is duck-typed on has/get/set, and one slot is all a disabling tick reads.
    tick({ runtime: space, nowMs, pass: new Map([["livingState", livingState]]) }, false);
  }

  return { tick, disable, stop, stats: () => ({ ...stats }), requestInTick, requestEnd, pendingEnds: () => endRequests.size };
}

// Production wiring reaches this module through the livingModules descriptor and still gets
// exactly one instance, built on first use.
let defaultHunts = null;
function getDefaultPirateHunts() {
  if (!defaultHunts) defaultHunts = createPirateHunts();
  return defaultHunts;
}

module.exports = {
  // Port 261115.2 test seam: what counts as a changed hunt order for the wake.
  huntOrderKey,
  pickTacklers,
  createPirateHunts,
  getDefaultPirateHunts,
  tick: (context, enabled = true) => getDefaultPirateHunts().tick(context, enabled),
  disable: now => getDefaultPirateHunts().disable(now),
  stop: context => getDefaultPirateHunts().stop(context),
  requestInTick: run => getDefaultPirateHunts().requestInTick(run),
  requestEnd: (leaderFlightID, reason, stillHopeless) => getDefaultPirateHunts().requestEnd(leaderFlightID, reason, stillHopeless),
};
