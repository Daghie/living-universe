"use strict";

const { settingsFromConfig, bandOf } = require("./gankRules");
const { createGankRuntime } = require("./gankRuntime");
const { factionOfWing, friendlyStanding, READ_FAILED } = require("./gankEligibility");
const { createWingCapability } = require("./wingCapability");
const { candidatesFor, SIGHT_RANGE_METERS } = require("./playerSearch");
const { isScout, patrolOwner } = require("../pirateScouts");

// LU hostile-wing hunt, wired to the engine. Owner decision 2 Dec 2026: NO combat probes; the wing
// searches for the player with the PREVIOUS hunt logic (hunterIntel sightings/scans: public warp
// destinations incl. anomalies, then its own 250 km sensors) and commits only on a real sighting.
// Everything the engine owns reaches this file through modApi or through the ports the living
// runtime passes in `d`:
//   config() state() mark(flight) actors(flight) listFlights(systemID) allFlights() assignments (ready)
//   journeys {assign, redirect, returnHome} space() huntOrders simNow() log(...)
//   standing { character(characterID, factionID), corporation(corporationID, factionID) } (issue 603: raw standings)
// Off unless livingUniverseGankEnabled: no listener is attached and the tick returns at once.
const api = () => require("../../modApi");
const GRID_HALF_BOX_METERS = 3_932_160;       // see livingRatters/ratterWiring.js
const CAPSULE_GROUP_ID = 29;
const FIRST_WORMHOLE_SYSTEM_ID = 31_000_000;
const TACKLE_LANDING_METERS = 10_000;         // the whole wing lands this far out: close enough to point and shoot at once
const RESPONSE_LANDING_METERS = 10_000;
const WARP_WINDOW_MS = 5 * 60_000;
const SIGHT_PRECISE_MS = 10_000;              // hunterIntel's precise lifetime for a sighting
const SIGHT_REPORT_MS = 60_000;               // hunterIntel's report lifetime
const ARRIVAL_METERS = 50_000;                // a candidate counts as visited this close to its anchor

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const len = v => Math.hypot(v.x, v.y, v.z);
const toward = (from, to, meters) => {
  const v = sub(to, from); const n = len(v) || 1;
  return { x: from.x + (v.x / n) * meters, y: from.y + (v.y / n) * meters, z: from.z + (v.z / n) * meters };
};

function createGank(d) {
  const config = () => (typeof d.config === "function" ? d.config() : {}) || {};
  const settings = () => settingsFromConfig(config());
  const enabled = () => api().subsystemGates.isEnabled("livingUniverse.gank", config());
  const nowMs = () => d.simNow();
  const detach = [];
  const seen = new Map();            // characterID -> systemID of the last arrival event (a hint, never trusted)

  // ---- the player ---------------------------------------------------------------------------------------
  function scenes() {
    const runtime = d.space();
    return runtime && runtime.scenes instanceof Map ? runtime.scenes : new Map();
  }
  function findShip(characterID) {
    const id = Number(characterID);
    const hint = seen.get(id);
    const order = hint && scenes().has(hint) ? [scenes().get(hint), ...scenes().values()] : [...scenes().values()];
    for (const scene of order) {
      if (!scene || !(scene.sessions instanceof Map) || !scene.sessions.size) continue;
      for (const session of scene.sessions.values()) {
        if (Number(session && session.characterID) !== id) continue;
        const ship = scene.getShipEntityForSession ? scene.getShipEntityForSession(session) : null;
        if (ship && !ship.isDestroyed) return { scene, ship, session };
      }
    }
    return null;
  }
  const onGrid = (a, b) => Math.abs(a.x - b.x) <= GRID_HALF_BOX_METERS && Math.abs(a.y - b.y) <= GRID_HALF_BOX_METERS &&
    Math.abs(a.z - b.z) <= GRID_HALF_BOX_METERS;
  function player(characterID) {
    const found = findShip(characterID);
    if (!found) return null;
    const { scene, ship, session } = found;
    // The session is the authority on where the character is: a jump or dock updates it before the old scene lets go.
    const sessionSystem = Number(session && (session.solarsystemid2 || session.solarSystemID)) || 0;
    const systemID = sessionSystem || Number(scene.systemID) || 0;
    const docked = Number(session && (session.stationid || session.stationID)) > 0;
    const cloaked = Boolean(api().shipCloak && api().shipCloak.isEntityCloaked && api().shipCloak.isEntityCloaked(ship));
    const position = ship.position && Number.isFinite(ship.position.x) ? { x: ship.position.x, y: ship.position.y, z: ship.position.z } : null;
    return {
      characterID: Number(characterID), characterName: String((found.session && (found.session.characterName || found.session.userName)) || ship.itemName || ""),
      shipID: Number(ship.itemID) || 0, systemID, present: true, docked, cloaked,
      corporationID: Number(session && (session.corporationID || session.corpid)) || 0,   // issue 603: the standing guard
      capsule: Number(ship.groupID) === CAPSULE_GROUP_ID, position, bubbleID: ship.bubbleID || null,
      // Aligning for or in warp. A ship in warp has no usable fix (its position is where the warp began),
      // so no search starts, continues or commits on one.
      warping: ship.mode === "WARP" || Boolean(ship.pendingWarp),
    };
  }
  const band = systemID => {
    const id = Number(systemID);
    if (!(id > 0) || id >= FIRST_WORMHOLE_SYSTEM_ID) return null;
    const system = api().worldData.getSolarSystemByID(id);
    return system ? bandOf(system.security) : null;
  };

  // ---- the wings -----------------------------------------------------------------------------------------
  // No probe launcher and no synthetic probe: a wing can hunt when its doctrine carries a point (the old
  // probe kit's capability half) and it is a combat / high-sec-pirate wing. Police wings never hunt players.
  const doctrineIndex = new Map();
  function doctrineOf(actor) {
    if (!doctrineIndex.size) {
      for (const catalog of api().npcCatalogRegistry.listAllDoctrines()) {
        for (const doctrine of catalog.doctrines || []) {
          const id = doctrine && (doctrine.doctrineID || doctrine.id);
          if (id && !doctrineIndex.has(String(id))) doctrineIndex.set(String(id), doctrine);
        }
      }
    }
    return doctrineIndex.get(String(actor && actor.doctrineID || "")) || null;
  }
  const capability = createWingCapability({ doctrineOf });
  const tacklerIDs = flight => capability.tacklerIDs(flight, d.actors(flight));

  // Free, or a patrol scout standing at its patrol point (the hunt pipeline's own handoff rule): roaming
  // and patrolling wings are part of the pool, not only the idle ones.
  const ready = (flight, now) => d.assignments.ready(flight, now, isScout(flight) ? { handoffOwnerID: patrolOwner(flight) } : {});
  function wings(systemID, now) {
    const out = [];
    for (const flight of d.listFlights(systemID)) {
      if (!flight || flight.gankOp || !ready(flight, now)) continue;
      if (capability.capable(flight, d.actors(flight))) out.push({ flight });
    }
    return out;
  }

  // Issue 603: never on a player whose raw standing (or whose player corporation's) with the wing's
  // faction is above 0. A failed read refuses too (a friend is never hunted), under its own reason.
  function friendly(target, entry) {
    if (!d.standing || !target) return false;
    const flight = entry && entry.flight;
    try {
      const factionID = factionOfWing(flight) || (flight ? factionOfWing(null, d.actors(flight)) : 0);
      return friendlyStanding(d.standing, target, factionID);
    } catch (error) {
      d.log(`gank standing read failed for character ${target.characterID}: ${error.message}`);
      return READ_FAILED;
    }
  }

  // ---- on grid --------------------------------------------------------------------------------------------
  // The pilot who "flies" the search: the first point-carrying hull of the wing.
  function scannerName(flight) {
    const actor = d.actors(flight).find(candidate => capability.isTackler(candidate));
    return actor && actor.pilot && actor.pilot.characterName ? String(actor.pilot.characterName) : "";
  }
  const liveEntities = flight => (typeof d.liveEntities === "function" ? d.liveEntities(flight) : []);
  function stageFor(op, position) {
    const anchors = api().worldData.getStaticSceneForSystem(op.systemID) || [];
    let best = null; let bestDistance = Infinity;
    for (const anchor of anchors) {
      if (!anchor || !anchor.position || !(Number(anchor.itemID) || Number(anchor.stationID))) continue;
      const distance = len(sub(anchor.position, position));
      if (distance < bestDistance) { best = anchor; bestDistance = distance; }
    }
    return best ? { systemID: op.systemID, anchorID: Number(best.itemID || best.stationID), position: best.position } : null;
  }
  // The order every hull of the wing follows: the hunt's own "committed" order, which makes the tackler
  // warp in, burn to the target and point it, and sends the rest after it (pirateHuntMovement/npcTackle).
  // The report is a SIGHTING at the player's position (the wing is on their grid); no probe is involved.
  function writeOrder(flight, op, target, now) {
    const stage = op.stage && op.stage.position ? op.stage.position : target.position;
    const report = {
      source: "sighting", systemID: op.systemID, targetID: target.shipID, observedAtMs: now,
      preciseUntilMs: now + SIGHT_PRECISE_MS, expiresAtMs: now + SIGHT_REPORT_MS,
      targetCharacterID: Number(op.characterID) || 0, targetFlightID: null, targetActorID: null,
      targetNpcCorporationID: 0, typeID: null,
      location: { position: { ...target.position } },
    };
    const order = {
      huntID: op.id, mode: "committed", tackleIDs: tacklerIDs(flight), attackReleased: true, scoutIDs: [],
      targetID: target.shipID, report,
      rendezvous: { position: toward(target.position, stage, RESPONSE_LANDING_METERS), observedAtMs: now },
      untilMs: now + WARP_WINDOW_MS,
    };
    // Without this the order's deadline is on the wrong clock and reads as long expired: the wing "retreats" at once.
    d.huntOrders.set(flight, typeof d.sceneOrder === "function" ? d.sceneOrder(flight, order, now) : order);
  }
  // A sighting is the commitment: the wing is already on the player's grid (250 km is on grid), so the
  // tackler's own run closes in (pirateHuntMovement) and the rest follow. No warp onto the mark is
  // invented and no probe fix is used.
  function engage(flight, op, target, now) {
    op.stage = stageFor(op, target.position);
    d.mark(flight);
    writeOrder(flight, op, target, now);
  }
  // Called every tick while engaging: keep the target's fix fresh, and say whether the fight is still on.
  function engaging(flight, op) {
    const now = nowMs();
    const target = player(op.characterID);
    if (target && target.position && !target.capsule) writeOrder(flight, op, target, now);
    if (liveEntities(flight).length) return true;
    const journey = flight.missionJourney;
    return Boolean(journey && journey.ownerID === op.id && journey.status !== "returned" && journey.status !== "returning");
  }
  function disengage(flight) {
    d.huntOrders.set(flight, null);
    for (const entity of liveEntities(flight)) delete entity.gankPodUnlockSimMs;
  }
  function allowPod(flight, op, atMs) {
    const delay = Math.max(0, Number(atMs) - nowMs());
    for (const entity of liveEntities(flight)) {
      const scene = scenes().get(Number(entity.systemID) || op.systemID);
      const sceneNow = scene && scene.getCurrentSimTimeMs ? scene.getCurrentSimTimeMs() : Date.now();
      entity.gankPodUnlockSimMs = sceneNow + delay;
    }
  }
  function release(flight, op, now) {
    if (flight.missionJourney && flight.missionJourney.ownerID === op.id) d.journeys.returnHome(flight.flightID, op.id, now);
  }

  // ---- the search (the previous hunt logic; NO probes) ----------------------------------------------------
  // Where the wing is for its own scan: its live hulls, else the anchor of the journey it is holding.
  function wingPosition(flight, scene) {
    const live = liveEntities(flight).find(entity => entity && entity.position);
    if (live) return live.position;
    const journey = flight.missionJourney;
    const anchorID = Number(journey && journey.destination && journey.destination.anchorID) || 0;
    if (!anchorID) return null;
    const anchor = (scene.staticEntities || []).find(entity => Number(entity.itemID || entity.stationID) === anchorID) ||
      (api().worldData.getStaticSceneForSystem(Number(flight.currentSystemID)) || [])
        .find(entity => Number(entity.itemID || entity.stationID) === anchorID);
    return anchor && anchor.position && Number.isFinite(anchor.position.x) ? anchor.position : null;
  }
  // The scan: public warp destinations consistent with the mark's range and bearing, anomalies included.
  // It cannot turn a safe spot into a destination and exposes no coordinates.
  function scan(flight, op, playerInfo, now) {
    const scene = scenes().get(Number(op.systemID));
    if (!scene || !playerInfo || !playerInfo.position) return [];
    const origin = wingPosition(flight, scene);
    if (!origin) return [];
    return candidatesFor({ origin, target: playerInfo.position, locations: scene.staticEntities || [] });
  }
  // Send the wing to a candidate with the hunt's own journey machinery (a real warp/transit, and the
  // hulls stand up in an observed system). A patrol scout's handed-over journey is redirected in place.
  function moveTo(flight, op, candidate, now) {
    if (!candidate || !candidate.position || !(Number(candidate.anchorID) > 0)) return false;
    // The mission journeys expose the same call as `divert` (`redirect` is its local name).
    const divert = d.journeys.divert || d.journeys.redirect;
    if (typeof divert !== "function") return false;
    const result = divert(flight.flightID, op.id,
      { systemID: op.systemID, anchorID: Number(candidate.anchorID) }, now);
    if (!result || result.success !== true) {
      d.log(`gank ${op.id} cannot send wing ${flight.flightID} to anchor ${candidate.anchorID}: ${result && result.errorMsg || "unknown"}`);
      return false;
    }
    if (typeof d.materialize === "function") d.materialize(flight.flightID);
    d.mark(flight);
    return true;
  }
  // Has the wing reached the candidate? Live hulls near the anchor, or a holding journey that arrived there.
  function wingAt(flight, op, candidate, now) {
    const hulls = liveEntities(flight);
    if (hulls.length) return hulls.some(entity => entity && entity.position &&
      len(sub(entity.position, candidate.position)) <= ARRIVAL_METERS);
    const journey = flight.missionJourney;
    return Boolean(journey && journey.ownerID === op.id && journey.status === "arrived" &&
      Number(journey.destination && journey.destination.anchorID) === Number(candidate.anchorID));
  }
  // A real sighting: one of the wing's own hulls is within hunterIntel's 250 km sight range of the mark.
  function sighted(flight, op, playerInfo, now) {
    if (!playerInfo || !playerInfo.position || playerInfo.docked || playerInfo.cloaked || playerInfo.warping) return false;
    for (const entity of liveEntities(flight)) {
      if (!entity || !entity.position || entity.mode === "WARP" || entity.pendingWarp) continue;
      if (entity.bubbleID && playerInfo.bubbleID && entity.bubbleID !== playerInfo.bubbleID) continue;
      if (len(sub(entity.position, playerInfo.position)) <= SIGHT_RANGE_METERS) return true;
    }
    return false;
  }

  // Custody is the gankOp itself (see livingFlightAssignments.unreserved). A patrol scout also holds a
  // patrol journey: it is handed over to the op, kept where it stands, so the patrol cannot walk it off.
  function claim(flight, op, now) {
    const journey = flight.missionJourney;
    if (!journey) {
      // A free wing (a roamer, a camper, an idler) is parked on a hold in the target's system for the
      // whole search. Without a journey the roaming kernel keeps flying it and it is elsewhere later.
      const target = player(op.characterID);
      const stage = target && target.position ? stageFor(op, target.position) : null;
      if (!stage) return false;
      op.stage = stage;
      const result = d.assignments.claim(flight, { ownerID: op.id, kind: "pirate_gank",
        destination: { systemID: stage.systemID, anchorID: stage.anchorID }, holdPosition: true }, now);
      if (!result.success) d.log(`gank ${op.id} could not hold wing ${flight.flightID}: ${result.errorMsg || "unknown"}`);
      return result.success === true;
    }
    const owner = patrolOwner(flight);
    if (!owner || !journey.destination) return false;
    return d.assignments.claim(flight, { ownerID: op.id, kind: "pirate_gank", destination: journey.destination,
      holdPosition: true, preserveHome: true }, now, { handoffOwnerID: owner }).success === true;
  }
  // Has any hull of the wing reached the target's grid.
  function contact(flight, op, target) {
    if (!target || !target.position) return false;
    return liveEntities(flight).some(entity => entity && entity.position && onGrid(entity.position, target.position));
  }

  // ---- the runtime ----------------------------------------------------------------------------------------
  const runtime = createGankRuntime({
    settings, enabled, rng: Math.random, band, player, wings,
    allFlights: () => Object.values((d.state() || {}).flights || {}),
    stateKey: () => d.state(),
    claim, scan, moveTo, wingAt, sighted,
    contact, grounded: (flight) => {
      const hulls = liveEntities(flight);
      return hulls.length > 0 && hulls.every(entity => entity && entity.mode !== "WARP" && !entity.pendingWarp);
    },
    scannerName, friendly,
    release, mark: d.mark, log: (...p) => d.log(p.join(" ")),
    engage, disengage, engaging, allowPod,
  });

  // ---- events ---------------------------------------------------------------------------------------------
  const characterOf = ship => Number(ship && ship.session && ship.session.characterID) || Number(ship && ship.characterID) || 0;
  function onPlayerArrived(ship, systemID) {
    const characterID = characterOf(ship);
    if (!characterID) return;
    seen.set(characterID, Number(systemID) || 0);
    if (seen.size > 4096) seen.delete(seen.keys().next().value);
    runtime.checkPlayer({ characterID }, nowMs());
  }
  function onWingArrived(flight) {
    if (!enabled() || !flight || flight.gankOp || !ready(flight, nowMs())) return;
    const systemID = Number(flight.currentSystemID) || 0;
    const scene = scenes().get(systemID);
    if (!scene || !(scene.sessions instanceof Map) || !scene.sessions.size) return;
    if (!capability.capable(flight, d.actors(flight))) return;
    const now = nowMs();
    let n = 0;
    for (const session of scene.sessions.values()) {
      if (++n > 8) break;
      const characterID = Number(session && session.characterID) || 0;
      if (characterID) runtime.checkPlayer({ characterID }, now, [{ flight }]);
    }
  }
  function attach() {
    if (detach.length || !enabled()) return;
    const events = api().livingPilotEvents;
    detach.push(events.on("playerLandedOnGrid", (ship, systemID) => onPlayerArrived(ship, systemID)));
    detach.push(events.on("playerEnteredSystem", (ship, systemID) => onPlayerArrived(ship, systemID)));
    detach.push(events.on("playerLeftSystem", ship => runtime.playerGone(characterOf(ship), nowMs(), "left")));
    detach.push(events.on("playerDocked", ship => runtime.playerGone(characterOf(ship), nowMs(), "docked")));
    // A wing that arrives where a player already is gets the same single roll.
    for (const subscribe of [d.onFlightArrived, d.onFlightMaterialized]) {
      if (typeof subscribe === "function") detach.push(subscribe(payload => onWingArrived(payload && payload.flight)));
    }
  }
  function stop() {
    for (const off of detach.splice(0)) { try { off(); } catch (_) { /* already gone */ } }
  }
  function cleanup(now = nowMs()) {
    stop();
    runtime.cleanup(now);
  }

  return {
    runtime, capability, attach, stop, cleanup, onWingArrived, onPlayerArrived, friendly, describe: runtime.describe,
    tick(now) {
      if (!enabled()) { if (detach.length || runtime.active.size) cleanup(now); return 0; }
      attach();
      return runtime.tick(now);
    },
  };
}

module.exports = { createGank };
