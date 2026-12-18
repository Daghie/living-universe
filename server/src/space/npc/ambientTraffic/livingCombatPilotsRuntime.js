"use strict";

// The engine side of C1 (combat-w1): wakes a shot LU flight, asks the group brain whether the group is strong enough
// against everything hostile on the grid, and carries the verdict out on the hulls (posture, fighter escape, distress).
// The pure parts live in _secondary/livingCombatPilots (groupAssess, gridSnapshot, combatPilots, fighterEscape); this file
// is the only one that touches scenes, controllers and flights. Built once per living runtime (livingUniverseRuntime),
// everything it keeps is in memory and bounded; nothing is written on a saved flight or actor.
//
//   onHit(target, attackerEntityID, now, attackerOwnerID)   replaces the early-out chain noteNpcIncomingAggression ->
//                                    promoteLivingFlightRetaliation -> refreshRepeatedAggression (bug R1: that early-out
//                                    measured lastAggressedAtMs AFTER the note had stamped it, so a hull already promoted by
//                                    presence never got its first wake). Idempotent: a flight is woken once per attacker per
//                                    quiet window; hulls already awake are only re-aimed.
//   landing(systemID, now)           something landed on the grid (LU flight / player / friendly wing): engaged groups re-think.
//   startAllowed(entity, target)     a predator group about to pick a NEW player target asks the C1 check first. Its own side
//                                    is only the hulls that will really attack (b20, see countsForStart).

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const npcFightFlying = require(path.join(__dirname, "../npcFightFlying"));
const npcThreatMemory = require(path.join(__dirname, "../npcThreatMemory"));
const { getNpcCombatPort } = require(path.join(__dirname, "../npcScenePort"));
const { createGroupAssess } = require("../../../_secondary/livingCombatPilots/groupAssess");
const { createGridSnapshot } = require("../../../_secondary/livingCombatPilots/gridSnapshot");
const { createCombatPilots } = require("../../../_secondary/livingCombatPilots/combatPilots");
// EveJS 261028.1 deleted destiny/visibility/constants; LU keeps the 250 km bubble radius it used
// as its same-grid reach.
const BUBBLE_RADIUS_METERS = 250_000;
const hostilityClasses = require(path.join(__dirname, "../npcHostilityClasses"));

const WAKE_WINDOW_MS = 2_000;       // the old sliding early-out window, now per (flight, attacker)
const MAX_WAKES = 256;
const MAX_AGGRESSOR_ENTITIES = 64;
const FIGHTER_ROLES = new Set(["police", "escort", "combat"]);
// Pirates (decision of LU Combat Pilot Logic, 30 Oct 2026, option A; owner answer 30 Oct: HOLD, LEAVE IF HOPELESS): the C1 LEAVE
// check applies to every pirate gang EXCEPT the hulls of an active pirate hunt (the scout that stalks, the support wings sent to
// it) WHILE the hunt's staged backup is still coming: like a help-call wing they skip it, because a lone scout is outmatched ON
// PURPOSE until its backup lands (pirateHuntWorld). With no backup coming, or once the hunt has cleared, C1 applies again. The
// 'start' check applies to every non-hunt home raider, including a solo hull without a roaming group (b20 home-report).
// Active hunt leaders/support retain start-exempt; their hunt owns its strength and rate limits. Reporting alone never
// authorizes combat. The historical start: "gangs" default now covers those home hulls; outside home keeps its existing skip.
// start: false switches it off.
const PIRATES_DEFAULT = Object.freeze({ leave: true, start: "gangs" });
// b20 start check (SPEC-start-check-real-attackers-20261103, owner 03 Nov 2026: passive escorts do NOT count when a camp or gang
// decides to START). Pirate-employed workers never count as attackers, whatever their posture.
const { HOME_REPORT_WORKER_ROLES: WORKER_ROLES, homeReportExempt, homePoliceFlight } = require("./hunterReportRelay");
const START_ADMIT_MS = 1_000;        // one admission per counted hull per start window (= the brain's COALESCE_MS)
const START_LOG_FLIGHTS = 8;         // the counted-flights line names at most this many flights, then a count
// SPEC-journey-leave-holds-fire (b20): a leaving wing flies to ONE shared point this far from its centre, straight away from its
// attacker (the behaviour loop's own flee warp distance, npcBehaviorLoop NPC_FLEE_WARP_DISTANCE_METERS).
const LEAVE_FLEE_METERS = 10_000_000_000;
// The episode end reasons after which a journey hull gets its posture's own awake set back (it was still on the leave set).
const LEAVE_END_REARM = new Set(["left-grid", "group-ended"]);

function createCombatPilotsRuntime(d) {
  const policy = d.policy, transition = d.transition;
  const POSTURE = policy.POSTURE;
  const wakes = new Map();                 // flightID -> { attackerEntityID, atMs }
  const aggressorEntities = new Map();     // characterID -> attacker ship entity (last seen), bounded
  const stayingFlights = new Set();        // flightIDs whose fighter escape plan is 'staying' (scrammed), see escapeChanged
  const hitContext = { hitFlightID: null, attackerEntityID: 0, attackerOwnerID: 0, nowMs: 0 };
  const originalPosture = new WeakMap();   // entity -> posture before a leave verdict
  const counters = { hullVisits: 0, wakes: 0, hits: 0 };
  let detach = [];

  const groupAssessor = createGroupAssess({
    itemMass: typeID => Number(d.itemType(typeID)?.mass),
    hullRank: typeID => d.hullClass(typeID)?.rank ?? null,
  });
  // b20 roaming-newcomer (SPEC-roaming-newcomer-joins-verdict, design case d 'a friendly wing lands', LU Fights alignment): the
  // brain applies a verdict only when it CHANGES, so a wing that landed where its group re-assessed to the SAME verdict was never
  // told (Sansha 1352 sat dormant beside its group's fight, then scattered). Every fight-mode assessment passes through here: the
  // hulls the group's last assessment did not count are the newcomers, and an unchanged verdict is carried onto them (a changed
  // one reaches every hull through apply). Memory only, one entry per group, cleared with the grid.
  const counted = new Map();   // "system:faction" -> { hulls: WeakSet of the hull entities counted last, anchor: one of them }
  let judging = null;          // { systemID, factionID } of the fight-mode snapshot the brain assesses next (same call)
  const assessor = { ...groupAssessor, assess(snap) {
    const result = groupAssessor.assess(snap);
    const group = judging;
    judging = null;
    if (group && snap && Array.isArray(snap.own)) carryVerdict(group, snap, result);
    return result;
  } };

  const scene = systemID => d.scene(systemID);
  // The clock rule (LU Logic, 31 Oct 2026). ON-GRID fight timing is real time: the 1 s coalescing, the 60 s quiet window, the 2 s
  // wake window and the stamps handed to the controllers are about what the player sees (wallNow). OFF-GRID world deadlines
  // are world time (simNow): the distress report's expiry and the flight's escape plan and schedule times, so a Gridcheck
  // /clock/advance moves them with every other flight timer. The aggression timer and the weapons timer are read on the clock
  // they were stamped on (see below), not through either.
  const wallNow = () => d.wallNow();

  function flightFaction(entity, flight) {
    return Number(entity?.warFactionID) || (flight ? Number(d.flightFactionID(flight)) || 0 : 0);
  }

  const isPirate = entity => entity.livingUniversePirate === true || policy.resolvePosture(entity) === POSTURE.PREDATOR ||
    originalPosture.get(entity) === POSTURE.PREDATOR;
  // THE ONE PLACE the pirate hunt exemption is decided. Owner answer 30 Oct 2026 (HOLD, LEAVE IF HOPELESS): the scout/tackle of an
  // active pirate hunt, and the support wings sent to it, hold their prey and skip the C1 leave check ONLY while the hunt's staged
  // backup is still coming. With no backup coming (none staged, or it was cancelled, lost or destroyed) the normal check runs,
  // and a hopeless fight is left (logged reason=hunt-no-backup). The hunt's phases in the coordinator are stalking, committed
  // and returning ('staging' is an order mode; tests use it as a phase too); a returning hunt is over.
  const ACTIVE_HUNT_PHASES = new Set(["stalking", "staging", "committed"]);
  function huntOf(flight) {
    if (!flight) return null;
    const own = flight.pirateHunt;
    const hunt = own || (flight.missionJourney?.kind === "pirate_hunt_support" ? d.flight(flight.huntLeaderID)?.pirateHunt : null);
    return hunt && ACTIVE_HUNT_PHASES.has(hunt.phase) ? hunt : null;
  }
  // Another support wing of the same hunt that is alive, still on the hunt's journey and NOT here yet. One that is already on
  // this grid is counted in the group's power by the check itself (fighters()), so it is no longer 'coming': with it counted the
  // group is weighed normally. One that is materialised in the system but not on this grid yet (still warping in) is coming.
  function huntBackupComing(flight, hunt) {
    return (hunt.supportIDs || []).some(id => {
      if (id === flight.flightID) return false;
      const support = d.flight(id);
      if (!support || support.phase === "destroyed" || support.missionJourney?.ownerID !== hunt.id ||
          support.missionJourney.status === "lost") return false;
      return !(support.materialized === true && Number(support.currentSystemID) === Number(flight.currentSystemID) &&
        flightsShareGrid(flight, support));
    });
  }
  const isActiveHuntFlight = flight => huntOf(flight) !== null;
  const huntHolds = flight => {
    const hunt = huntOf(flight);
    return Boolean(hunt) && huntBackupComing(flight, hunt);
  };
  const inActiveHunt = entity => isActiveHuntFlight(d.flight(entity && entity.livingUniverseFlightID));
  // A pirate hull that leaves with no backup coming is a hunt hull that gives up: its guns and point go off (the leave posture, as
  // for a police wing) and the hunt is ended through its coordinator (the existing return home), so 'leave if hopeless' is true.
  const givesUpHunt = entity => isPirate(entity) && pirates.leave && inActiveHunt(entity) && !inHunt(entity);
  function endHuntOf(flight, reason) {
    const leader = flight.pirateHunt ? flight : d.flight(flight.huntLeaderID);
    // The hunt tick re-asks before it ends anything: a hunt that gained backup in between (or ended by itself) is left alone.
    const stillHopeless = () => { const hunt = huntOf(flight); return Boolean(hunt) && !huntBackupComing(flight, hunt); };
    if (leader && leader.pirateHunt && typeof d.endHunt === "function") d.endHunt(leader, reason, stillHopeless);
  }
  const inHunt = entity => huntHolds(d.flight(entity && entity.livingUniverseFlightID));
  const pirates = { ...PIRATES_DEFAULT, ...(d.pirates || {}) };
  // Hunt hulls with backup coming skip the check (logged once: reason=hunt-exempt); all other pirates leave like a police wing.
  // An escort never leaves because it is outmatched: it fights while its client escapes, and stops when the client is gone
  // (design sec 2, escort row).
  const isEscort = entity => String(entity && entity.npcRole || "") === "escort";
  // A hunt hull held by a warp SCRAMBLER (status >= 2) cannot leave (TQ; W1 rule: scram -> stay and fight). A disruptor alone (1)
  // still lets it burn away. (combat-w4, 4c)
  const scrammed = entity => (Number(d.scrambleStatus?.(entity)) || 0) >= 2;
  const mayLeave = entity => !isEscort(entity) && (!isPirate(entity) || (pirates.leave && !inHunt(entity) &&
    !(inActiveHunt(entity) && scrammed(entity))));
  // The flight-level escape (dock / warp / burnOut) runs in tickNativePhysical, which a mission-journey flight never reaches
  // (missionJourneys.tick owns it). Such a flight leaves the way it always did: its hulls run (hull-level flee posture, guns off).
  const byPlan = flight => !(flight && flight.missionJourney);

  // ---- the leave episode (SPEC-journey-leave-holds-fire, b20; AMENDMENT 1 + IPL shared flee point ruling) ---------------
  // Every C1 LEAVE (plan or journey) flags its hulls c1Leaving: the behaviour loop then locks nothing, fires nothing and launches
  // no drone for them (escapeDropsTarget) until they are off the grid, the leave ends, or a scrambler holds the wing (it then
  // stays and fights, owner A 4 Nov 2026). combatEscape keeps its movement meaning (a plan flight's escape flies its hulls); a
  // JOURNEY flight has no plan, so the loop flies its hulls out together to the episode's one shared flee point. The episode is
  // held by the loop (npcBehaviorLoop c1Leaves, a WeakMap per hull): memory only, no saved field, no dirty mark, no timer; it ends
  // in the exits below (fight, release, escape end, dropGrid) or lazily where the loop reads it (off the grid, group gone).
  const leaves = () => d.leaves || require(path.join(__dirname, "../npcBehaviorLoop"));
  // #375 (b21.x): only wing-mates still on the leaving grid count. A hull in warp (or landed elsewhere in the system) dragged
  // the centre millions of km off, so a hull left behind was 'off the grid' on its first read and its leave ended at once
  // (left-grid) while it sat there. The grid is the one of `anchor` (the hull the leave is decided for); alone, its own position.
  const LEAVE_GRID_METERS = 250_000;   // npcBehaviorLoop C1_LEAVE_GRID_METERS (one bubble)
  const warping = (sc, e) => (typeof leaves().isEntityWarping === "function" ? leaves().isEntityWarping(e, sc)
    : String(e.mode || "").toUpperCase() === "WARP");
  function wingCentre(sc, flight, anchor = null) {
    let n = 0; const c = { x: 0, y: 0, z: 0 };
    const hulls = ((flight && flight.entityIDs) || []).map(id => sc && sc.getEntityByID(id)).filter(e => e && e.position && !warping(sc, e));
    const ref = (anchor && anchor.position && !warping(sc, anchor) ? anchor : hulls[0])?.position;
    for (const e of hulls) {
      const p = e.position;
      if (ref && Math.hypot((Number(p.x) || 0) - (Number(ref.x) || 0), (Number(p.y) || 0) - (Number(ref.y) || 0),
        (Number(p.z) || 0) - (Number(ref.z) || 0)) > LEAVE_GRID_METERS) continue;
      c.x += Number(p.x) || 0; c.y += Number(p.y) || 0; c.z += Number(p.z) || 0; n += 1;
    }
    return n ? { x: c.x / n, y: c.y / n, z: c.z / n } : null;
  }
  function fleePointFrom(centre, threat) {
    if (!centre || !threat) return null;
    const away = { x: centre.x - (Number(threat.x) || 0), y: centre.y - (Number(threat.y) || 0), z: centre.z - (Number(threat.z) || 0) };
    const m = Math.hypot(away.x, away.y, away.z);
    if (!(m > 0)) return null;
    return { x: centre.x + away.x / m * LEAVE_FLEE_METERS, y: centre.y + away.y / m * LEAVE_FLEE_METERS,
      z: centre.z + away.z / m * LEAVE_FLEE_METERS };
  }
  // The flight's live episode on this grid, or a new one (computed once per leave episode: centre, shared point, attacker).
  function leaveEpisode(flight, systemID, factionID, attackerEntityID, anchor = null) {
    const sc = scene(systemID);
    for (const id of flight.entityIDs || []) {
      const live = leaves().c1LeaveLive(sc && sc.getEntityByID(id));
      if (live && live.flightID === flight.flightID) return live;
    }
    const centre = wingCentre(sc, flight, anchor);
    const attacker = (attackerEntityID && sc && sc.getEntityByID(attackerEntityID)) || null;
    return { flightID: flight.flightID, systemID: Number(systemID), factionID, position: centre,
      fleePoint: fleePointFrom(centre, attacker && attacker.position), attackerID: Number(attackerEntityID) || 0,
      journey: !byPlan(flight), hulls: [], staying: false, woken: false, logged: false,
      live: () => brain.verdictOf(Number(systemID), factionID) === "leave",
      onEnd: leaveEnded, onStay: leaveStay };
  }
  // A hull joins its wing's episode (true when it was not in it yet).
  function joinLeave(entity, episode) {
    if (!entity || !episode || leaves().c1LeaveOf(entity) === episode) return false;
    if (!episode.hulls.includes(entity)) episode.hulls.push(entity);
    return leaves().beginC1Leave(entity, episode);
  }
  const endLeave = (entity, reason) => leaves().endC1Leave(entity, reason);
  // The flag came down: one pilot-log line per episode; a journey hull gets its own posture back (and, off the grid, its
  // posture's awake set instead of the leave set, so it fights a new valid target there).
  function leaveEnded(entity, reason, episode) {
    if (!episode.logged) {
      episode.logged = true;
      try { d.log({ flightID: episode.flightID, entityID: Number(entity.itemID) || 0, systemID: episode.systemID,
        from: "leave", to: "left", reason, involved: true }); } catch (_) { /* logging only */ }
    }
    if (!episode.journey) return;
    restorePosture(entity);
    const controller = LEAVE_END_REARM.has(reason) ? d.npc().getControllerByEntityID(Number(entity.itemID) || 0) : null;
    // Landed off the grid: the combat leash measures from where the leave warp landed (combat-w5 H-leash rule for a landed
    // fighter warp), so the hull neither walks back to the grid it left nor is 'beyond leash' for a new valid target there.
    if (controller && reason === "left-grid" && entity.position) controller.homePosition = { ...entity.position };
    if (controller && controller.runtimeKind === "nativeCombat") {
      transition.rearm({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides,
        overrides: policy.getPromotionOverrides(entity) });
    }
  }
  // A scrambler holds a hull of a leaving journey wing (or let go): the WHOLE wing stays and fights, then leaves together.
  function leaveStay(held, episode) {
    let lead = null;
    for (const entity of episode.hulls) {
      if (leaves().c1LeaveOf(entity) !== episode) continue;
      lead = lead || entity;
      const controller = d.npc().getControllerByEntityID(Number(entity.itemID) || 0);
      if (!controller || controller.runtimeKind !== "nativeCombat") continue;
      transition.rearm({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides,
        overrides: held ? fightOverrides(entity) : policy.getLeaveOverrides() });
    }
    if (lead) {
      try { d.log({ flightID: episode.flightID, entityID: Number(lead.itemID) || 0, systemID: episode.systemID,
        from: held ? "leave" : "stay", to: held ? "stay" : "leave", reason: held ? "scrammed" : "scram-dropped", involved: true }); }
      catch (_) { /* logging only */ }
    }
  }

  function isFighter(entity) {
    return Boolean(entity && entity.livingUniverseFlightID) &&
      (FIGHTER_ROLES.has(String(entity.npcRole || "")) || isPirate(entity));   // (a pirate on the leave posture is still a pirate)
  }

  // ---- the start check's own side (b20) ---------------------------------------------------------------------------------
  // Only the hulls that will really attack count when a predator group decides to START: the faction's pirate predator hulls
  // on the grid (pirate employer + predator posture, never a worker), and a hull already awake whose OWN target admission takes
  // the arriving player (an escort awake against another player would not shoot this one). Both O(1) tests run before any
  // admission call; the admission answer is kept per hull for START_ADMIT_MS (a WeakMap slot per hull, so it goes with it).
  // The hit, landing and friendly-wing paths are not filtered: once a fight has started every friend on the grid counts.
  const admits = typeof d.admits === "function" ? d.admits
    : (entity, target) => require(path.join(__dirname, "../npcBehaviorLoop")).admitsCombatTarget(entity, target);
  const startAdmission = new WeakMap();   // hull entity -> { targetID, atMs, allow }
  let startContext = null;                // { asker, arriving, gridKey, nowMs } while startAllowed asks the brain
  function isPredatorHull(hull) {
    const entity = hull.entity;
    if (!entity || homeReportExempt(hull.flight, entity, hull.controller, d.escape.active(hull.flightID))) return false;
    return (hull.posture === POSTURE.PREDATOR || originalPosture.get(entity) === POSTURE.PREDATOR) &&
      hostilityClasses.isPirateNpc(entity, hull.controller);
  }
  // b22 B2 / #392: a pirate-faction police wing in its own home (RESPONDER, never PREDATOR) counts for the would-win start
  // check once awake, like a predator hull. Its hull's own admission is NOT asked (that would ask the start check again).
  function isHomePoliceFlight(flight, entity) {
    if (flight?.family !== "police" || homeReportExempt(flight)) return false;
    const systemID = d.entitySystemID(entity);
    return d.home ? d.home(flight, systemID) === true : homePoliceFlight(flight, systemID);
  }
  function isHomePoliceHull(hull) {
    const entity = hull.entity;
    return Boolean(entity) && hull.awake === true && hull.posture === POSTURE.RESPONDER &&
      isHomePoliceFlight(hull.flight, entity) &&
      !homeReportExempt(hull.flight, entity, hull.controller, d.escape.active(hull.flightID));
  }
  function admitsArriving(hull, ship, nowMs) {
    const targetID = Number(ship.itemID) || 0;
    const slot = startAdmission.get(hull.entity);
    if (slot && slot.targetID === targetID && nowMs >= slot.atMs && nowMs - slot.atMs < START_ADMIT_MS) return slot.allow;
    // (written before the call: an admission that asks a start check again reads 'no' here instead of recursing)
    const entry = { targetID, atMs: nowMs, allow: false };
    startAdmission.set(hull.entity, entry);
    try { entry.allow = admits(hull.entity, ship) === true; } catch (_) { entry.allow = false; }
    return entry.allow;
  }
  function countsForStart(hull, ctx) {
    if (isPredatorHull(hull) || isHomePoliceHull(hull)) return true;
    if (!hull.awake || !ctx.arriving || WORKER_ROLES.has(String(hull.role || ""))) return false;
    return admitsArriving(hull, ctx.arriving, ctx.nowMs);
  }
  function snapshot(args) {
    judging = args.mode === "fight" ? { systemID: Number(args.systemID) || 0, factionID: Number(args.factionID) || 0 } : null;
    const snap = grid.snapshot(args);
    const ctx = startContext;
    if (args.mode !== "start" || !ctx || !snap || !Array.isArray(snap.own) || snap.own.length === 0) return snap;
    const arrivingID = Number(ctx.arriving?.session?.characterID || ctx.arriving?.session?.charid) || 0;
    // A friendly candidate is not licensed by the group's strength against somebody else (or an empty hostile side).
    // Reuse this snapshot's existing standing/timer/aggressor filtering and the brain's normal start cache.
    const candidateHostile = !ctx.home || !arrivingID || snap.hostile.some(player => player.characterID === arrivingID);
    return { ...snap, own: candidateHostile ? snap.own.filter(hull => countsForStart(hull, ctx)) : [],
      filtered: true, gridKey: ctx.gridKey, asker: ctx.asker };
  }
  function startFlightsLine(change, snapshot) {
    const ids = [...new Set(snapshot.own.map(hull => hull.flightID))];
    const shown = ids.slice(0, START_LOG_FLIGHTS).join(",") || "none";
    const rest = ids.length > START_LOG_FLIGHTS ? `(+${ids.length - START_LOG_FLIGHTS})` : "";
    try {
      d.info(`[CombatPilots] start ${change.verdict === "start" ? "allow" : "hold"} system=${change.systemID} faction=${change.factionID} ` +
        `grid=${snapshot.gridKey || "none"} counted=${ids.length} flights=${shown}${rest}`);
    } catch (_) { /* logging only */ }
  }

  function condition(entity) {
    const c = entity?.conditionState || {};
    return { damage: Number(c.damage) || 0, armorDamage: Number(c.armorDamage) || 0 };
  }

  // ---- the grid ------------------------------------------------------------------------------------------------------
  // A system is not a grid (design sec 2: grid = scene bubble). Live finding, Gridcheck c1-* 31 Oct 2026: nine patrol wings
  // parked at a station were counted as 'own' of a fight at the gate (own=87.9 instead of ~3) and woken with it. Two entities
  // share a grid when they sit in the same bubble (when both have one) and within one bubble radius of each other; the same
  // rule the protection cover uses for 'on its own grid'. A missing position or bubble counts as 'together': that is only the
  // fallback for test fakes that carry no coordinates - every live scene entity has both.
  function onGrid(anchor, other) {
    if (!anchor || !other) return true;
    if (anchor.bubbleID && other.bubbleID && anchor.bubbleID !== other.bubbleID) return false;
    const a = anchor.position, b = other.position;
    if (!a || !b) return true;
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= BUBBLE_RADIUS_METERS;
  }
  const anchorOf = (sc, anchorEntityID) => (anchorEntityID && sc.getEntityByID(anchorEntityID)) || null;
  function firstHullOf(flight) {
    const sc = scene(Number(flight && flight.currentSystemID));
    for (const id of (flight && flight.entityIDs) || []) {
      const entity = sc && sc.getEntityByID(id);
      if (entity) return entity;
    }
    return null;
  }
  function flightsShareGrid(a, b) {
    return onGrid(firstHullOf(a), firstHullOf(b));
  }

  // The group's armed hulls on the anchor's grid: every materialised fighter flight of the faction there.
  function fighters(systemID, factionID, anchorEntityID = 0) {
    const sc = scene(systemID);
    if (!sc) return [];
    const anchor = anchorOf(sc, anchorEntityID);
    const hulls = [];
    for (const flight of d.listFlights(systemID)) {
      if (!flight || flight.materialized !== true) continue;
      for (const entityID of flight.entityIDs || []) {
        const entity = sc.getEntityByID(entityID);
        counters.hullVisits += 1;
        if (!isFighter(entity)) continue;
        if (flightFaction(entity, flight) !== factionID) continue;
        if (!onGrid(anchor, entity)) continue;
        const controller = d.npc().getControllerByEntityID(entityID);
        if (!controller) continue;
        hulls.push({ entityID, flightID: flight.flightID, typeID: entity.typeID, ...condition(entity),
          role: entity.npcRole, posture: policy.resolvePosture(entity), callOrder: Boolean(controller.manualOrder),
          awake: controller.runtimeKind === "nativeCombat", entity, controller, flight });
      }
    }
    return hulls;
  }

  function playerRecord(characterID, ship) {
    let fleetID = 0;
    try { fleetID = Number(d.fleetOf(characterID)) || 0; } catch (_) { fleetID = 0; }
    return { characterID, fleetID, entityID: ship.itemID, typeID: ship.typeID, ...condition(ship) };
  }

  function players(systemID, anchorEntityID = 0, sceneOverride = null) {
    const sc = sceneOverride || scene(systemID);
    if (!sc) return [];
    const anchor = anchorOf(sc, anchorEntityID);
    const byCharacter = new Map();
    if (sc.sessions instanceof Map) {
      for (const session of sc.sessions.values()) {
        const characterID = Number(session && session.characterID) || 0;
        const ship = characterID && sc.getShipEntityForSession ? sc.getShipEntityForSession(session) : null;
        if (ship && onGrid(anchor, ship)) byCharacter.set(characterID, playerRecord(characterID, ship));
      }
    }
    // A named aggressor whose ship is not found through its session still counts (its entity was handed to onHit).
    for (const [characterID, ship] of aggressorEntities) {
      if (!byCharacter.has(characterID) && Number(ship.systemID) === Number(systemID) && sc.getEntityByID(ship.itemID) &&
          onGrid(anchor, ship)) {
        byCharacter.set(characterID, playerRecord(characterID, ship));
      }
    }
    return [...byCharacter.values()];
  }

  const grid = createGridSnapshot({
    fighters, players,
    // The faction aggression timer is stamped by factionHostilityRuntime.markHostile on its own default (real) clock and read
    // by npcBehaviorLoop the same way: no time handed in, so the check reads the clock the timer was written on.
    timerHostile: (characterID, factionID) => d.hostility.isAggressionHostile(characterID, factionID),
    friendly: (characterID, factionID) => d.friendly(characterID, factionID),
    lawful: systemID => policy.isLawfulSpace(systemID),
  });

  // ---- carrying a verdict out --------------------------------------------------------------------------------------

  // The pilot log drops a state a hull is already in. A hull that fights, goes quiet and fights again would lose its second
  // fight line, so the end of the first one is written down when the second begins.
  const lastState = new WeakMap();   // entity -> last verdict logged for it
  function pilotLog(hull, from, to, reason, extra) {
    if (hull.entity && ["fight", "leave"].includes(to)) {
      const last = lastState.get(hull.entity);
      if (last === to) d.log({ flightID: hull.flightID, entityID: hull.entityID, systemID: hull.flight.currentSystemID,
        from: last, to: "idle", reason: "quiet", involved: true });
      lastState.set(hull.entity, to);
    }
    d.log({ flightID: hull.flightID, entityID: hull.entityID, systemID: hull.flight.currentSystemID,
      from, to, reason, involved: true, extra });
  }

  function setPosture(entity, posture) {
    if (policy.resolvePosture(entity) === posture) return false;
    if (!originalPosture.has(entity)) originalPosture.set(entity, policy.resolvePosture(entity));
    entity.npcEngagementPosture = posture;
    return true;
  }

  function restorePosture(entity) {
    if (originalPosture.has(entity)) {
      const posture = originalPosture.get(entity);
      originalPosture.delete(entity);
      if (posture) entity.npcEngagementPosture = posture;
    }
  }

  function aim(hull, ctx) {
    transition.promote({ controller: hull.controller, entity: hull.entity,
      setBehaviorOverrides: d.npc().setBehaviorOverrides,
      attackerEntityID: ctx.attackerEntityID, attackerOwnerID: ctx.attackerOwnerID, nowMs: ctx.nowMs });
  }

  // Owner finding F1 (3 Nov 2026): a hull that decided to FIGHT takes the fighting set whatever its posture. The promotion table
  // gives every posture but RESPONDER the bystander run (movementMode flee), and a roaming pirate wing in a system it may not
  // hunt flies BYSTANDER: three of its four hulls flee-warped 10,000,000 km off the fight they had just chosen. Installed by
  // rearm AFTER promote, so the claim's previousOverrides still holds the hull's own set and release() hands it back; the
  // posture itself is never changed here.
  const fightOverrides = entity => policy.getPromotionOverrides({ ...entity, npcEngagementPosture: POSTURE.RESPONDER });
  // The fight flag (runtime only, never saved): while it is set the behaviour loop starts no warp for the hull
  // (npcBehaviorLoop.beginNpcWarpToPoint) and the flight's combat pin holds the wing together (livingUniverseRuntime). Cleared
  // by every exit: leave, releaseCombat, transition.release, the end of an escape plan, the pin's release, the hull's removal.
  function armForFight(hull) {
    const { entity, controller } = hull;
    if (controller.manualOrder || controller.runtimeKind !== "nativeCombat") return;
    transition.rearm({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides, overrides: fightOverrides(entity) });
    entity.c1Fight = true;
  }

  function fightHull(hull, ctx) {
    const { entity } = hull;
    endLeave(entity, "fight");
    entity.combatEscape = false;
    restorePosture(entity);
    // The coverage combat wing flies as a bystander until it has decided to fight; once it has, it keeps the responder
    // posture (owner rule 29 Oct 2026, as before).
    if (hull.role === "combat" && ![POSTURE.RESPONDER, POSTURE.PREDATOR].includes(policy.resolvePosture(entity))) {
      entity.npcEngagementPosture = POSTURE.RESPONDER;
    }
    if (ctx.attackerEntityID) aim(hull, ctx);
    armForFight(hull);
  }

  function leaveHull(hull, episode) {
    const { entity, controller } = hull;
    entity.c1Fight = false;
    entity.combatEscape = byPlan(hull.flight);
    const joined = joinLeave(entity, episode);
    // A pirate leaves by its flight's escape plan alone: its posture and guns stay as they are (it is still a gang under fire,
    // and a hunt that starts on the same hulls keeps its point and weapons live). A pirate on a JOURNEY has no plan: it leaves
    // like a police wing, by its hulls' flee (AMENDMENT 1: gang 0835 orbited its attacker for 5 min after its leave line).
    if (isPirate(entity) && !givesUpHunt(entity) && byPlan(hull.flight)) return;
    // A journey hull already in this leave (or held by a scrambler) keeps its set: no second posture change or rearm.
    if (!joined && episode && episode.journey) return;
    setPosture(entity, POSTURE.BYSTANDER);
    if (controller.runtimeKind === "nativeCombat") {
      transition.rearm({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides,
        overrides: policy.getLeaveOverrides() });
    }
  }

  function distress(flight, hostilePower, systemID, ctx = null) {
    // combat-w3: the wing that left also asks for the attacker's help call (it rejoins the first wave that lands).
    if (ctx && d.fighterCall) {
      try { d.fighterCall(flight, ctx, systemID); } catch (error) { d.warn(`[CombatPilots] call report failed flight=${flight.flightID}: ${error && error.message}`); }
    }
    try {
      d.reportDistress(flight, { id: `distress:${flight.flightID}:${systemID}`, source: "distress", systemID,
        strength: hostilePower }, simNow());
    } catch (error) { d.warn(`[CombatPilots] distress report failed flight=${flight.flightID}: ${error && error.message}`); }
  }

  const aggressorOf = new Map();   // "system:faction" -> { entityID, ownerID } so a landing-triggered flip can aim

  // A leaving flight turned to FIGHT (the group's verdict flipped while its hulls were still on the grid: C5). The plan ends, and
  // IPL N6: its pending escape warps of hulls not in WARP yet are stopped and the warp plan dropped, so an aligning hull does not
  // warp off and split the wing; a hull already in warp lands and is not recalled.
  function cancelEscapeForFight(flight) {
    const flightID = flight && flight.flightID;
    if (!flightID || !d.escape.active(flightID)) return;
    d.escape.cancel(flightID, "fight");
    if (typeof d.stopPending === "function") {
      try { d.stopPending(flight); } catch (error) { d.warn(`[CombatPilots] stop pending failed flight=${flightID}: ${error && error.message}`); }
    }
  }

  // ---- a wing that lands into its group's verdict (b20 roaming-newcomer) ---------------------------------------------------
  // An out-of-corridor pirate hull (a pirate on the BYSTANDER posture: it may not hunt here) wakes the pirate way, on its own
  // awake set; the promotion table would hand it the bystander run (movementMode flee), the lock-then-nbl-flee scatter of
  // Sansha 1352 / Guristas 0830 (SPEC rule 2; entity.livingUniversePirate itself is never changed, IPL N4).
  function wake(hull, ctx) {
    transition.promote({ controller: hull.controller, entity: hull.entity, arm: !isPirate(hull.entity),
      setBehaviorOverrides: d.npc().setBehaviorOverrides, attackerEntityID: ctx.attackerEntityID,
      attackerOwnerID: ctx.attackerOwnerID, nowMs: ctx.nowMs });
  }

  // The group re-assessed with the landing wing counted (one assessment per landing) and kept its verdict: the newcomers take it.
  // FIGHT: they join (fightHull, aimed at the group's attacker). LEAVE: they hold fire and leave with the group (their own flight's
  // escape plan, or a journey wing's shared flee point). One pilot line per hull (reason=landing).
  function carryVerdict({ systemID, factionID }, snap, result) {
    if (!systemID || !factionID) return;
    const key = `${systemID}:${factionID}`;
    const before = counted.get(key);
    const hulls = new WeakSet();
    for (const hull of snap.own) if (hull.entity) hulls.add(hull.entity);
    if (!before && counted.size >= MAX_WAKES) counted.delete(counted.keys().next().value);
    counted.set(key, { hulls, anchor: (snap.own.find(hull => hull.entity) || {}).entity || null });
    const verdict = brain.verdictOf(systemID, factionID);
    if (!before || !verdict || verdict !== result.verdict) return;   // first judgement or a change: apply reaches every hull
    const newcomers = snap.own.filter(hull => hull.entity && !before.hulls.has(hull.entity) && !hull.callOrder);
    if (!newcomers.length) return;
    const aggressor = aggressorOf.get(key) || {};
    const ctx = { attackerEntityID: aggressor.entityID || 0, attackerOwnerID: aggressor.ownerID || 0, nowMs: wallNow() };
    const extra = { own: Number(result.own).toFixed(1), hostile: Number(result.hostile).toFixed(1), n: result.n };
    const episodes = new Map();
    for (const hull of newcomers) {
      if (verdict === "fight") {
        cancelEscapeForFight(hull.flight);
        wake(hull, ctx);
        fightHull(hull, ctx);
        pilotLog(hull, "idle", "fight", "landing", extra);
        continue;
      }
      if (!mayLeave(hull.entity) || hull.entity.c1Leaving === true) continue;
      if (!episodes.has(hull.flightID)) episodes.set(hull.flightID, leaveEpisode(hull.flight, systemID, factionID, ctx.attackerEntityID, hull.entity));
      const episode = episodes.get(hull.flightID);
      wake(hull, ctx);
      leaveHull(hull, episode);
      if (episode.journey) episode.woken = true;
      pilotLog(hull, "idle", "leave", "landing", extra);
    }
    for (const flightID of episodes.keys()) {
      const flight = d.flight(flightID);
      if (flight && byPlan(flight) && !d.escape.active(flightID) && d.escape.order(flight, simNow(), { reason: "assess" })) {
        d.nudge(flight, simNow());
      }
    }
  }

  function apply(change) {
    const { systemID, factionID, kind, previous, verdict, snapshot, nowMs } = change;
    const from = previous || "idle";
    const extra = { own: change.own.toFixed(1), hostile: change.hostile.toFixed(1), n: change.n,
      ...(change.trigger === "damage" ? { trigger: "damage" } : {}) };   // F1c: a worn-down fight that re-judged
    if (kind === "start") {
      if (snapshot.filtered) { extra.grid = snapshot.gridKey || ""; startFlightsLine(change, snapshot); }
      if (verdict === "hold" && snapshot.own.length === 0 && snapshot.asker) {
        // Nobody on the grid would really attack (b20 E1): the asker's flight writes the one hold line.
        const asker = snapshot.asker, flight = d.flight(asker.livingUniverseFlightID);
        if (flight) pilotLog({ entity: asker, entityID: asker.itemID, flightID: flight.flightID, flight }, "idle", "hold", "assess", extra);
      } else if (verdict === "hold") {
        // One line per flight (the first hull's), not one per hull: a 4-hull camp is one decision.
        const seenHold = new Set();
        for (const hull of snapshot.own) {
          if (seenHold.has(hull.flightID)) continue;
          seenHold.add(hull.flightID);
          pilotLog(hull, "idle", "hold", "assess", extra);
        }
      } else if (snapshot.own[0]) {
        // Every start decision is readable in the log (an allow was silent before): one line for the group's first hull.
        pilotLog(snapshot.own[0], "idle", "allow", "assess", extra);
      }
      return;
    }
    const aggressor = aggressorOf.get(`${systemID}:${factionID}`) || {};
    const ctx = { attackerEntityID: aggressor.entityID || 0, attackerOwnerID: aggressor.ownerID || 0, nowMs: nowMs || wallNow() };
    const seenFlights = new Set();
    const episodes = new Map();   // flightID -> its leave episode (one per leaving flight)
    for (const hull of snapshot.own) {
      if (hull.callOrder) {
        // Help-call wings skip the check and always fight (owner, 29 Oct 2026).
        pilotLog(hull, from, "fight", "call", extra);
        continue;
      }
      if (verdict === "fight") {
        // Every group hull fights, awake or not: friends on the grid join in.
        cancelEscapeForFight(hull.flight);
        fightHull(hull, ctx);
        pilotLog(hull, from, "fight", "assess", extra);
      } else {
        // Leave: the flights that are in the fight (the one shot, or awake already) run.
        if (!mayLeave(hull.entity)) {
          // A hull of an active hunt skips the check like a help-call wing; the verdict line says why.
          if (isPirate(hull.entity) && pirates.leave && inHunt(hull.entity)) pilotLog(hull, from, "fight", "hunt-exempt", extra);
          else if (isEscort(hull.entity)) pilotLog(hull, from, "fight", "escort", extra);
          else if (isPirate(hull.entity) && scrammed(hull.entity)) pilotLog(hull, from, "fight", "scrammed", extra);
          continue;
        }
        const engaged = hull.flightID === hitContext.hitFlightID || hull.awake || hull.controller.runtimeKind === "nativeCombat";
        if (!engaged) continue;
        if (!episodes.has(hull.flightID)) episodes.set(hull.flightID, leaveEpisode(hull.flight, systemID, factionID, ctx.attackerEntityID, hull.entity));
        leaveHull(hull, episodes.get(hull.flightID));
        const giveUp = givesUpHunt(hull.entity);
        pilotLog(hull, from, "leave", giveUp ? "hunt-no-backup" : "assess", extra);
        if (giveUp) endHuntOf(hull.flight, "hopeless-no-backup");
        if (!seenFlights.has(hull.flightID)) {
          seenFlights.add(hull.flightID);
          if (byPlan(hull.flight) && d.escape.order(hull.flight, simNow(), { reason: "assess" })) d.nudge(hull.flight, simNow());
          // A police patrol or combat wing that leaves calls for help (existing protection path). A pirate gang calls its faction
          // the same way (coordinator 3 Nov 2026, F1 addendum 2); a hunt hull that gives up does not (its hunt ends instead).
          const calls = hull.role === "police" || hull.role === "escort" || hull.role === "combat" || (isPirate(hull.entity) && !giveUp);
          if (calls) distress(hull.flight, change.hostile, systemID, ctx);
        }
      }
    }
  }

  const brain = createCombatPilots({
    assessor, snapshot, apply, now: wallNow, log: { warn: message => d.warn(message) },
    schedule: d.schedule,
  });

  // ---- the hit ------------------------------------------------------------------------------------------------------

  function remember(map, key, value, cap) {
    map.delete(key);
    map.set(key, value);
    if (map.size > cap) map.delete(map.keys().next().value);
  }

  function onHit(targetEntity, attackerEntityID, now, attackerOwnerID = 0) {
    const flightID = targetEntity && targetEntity.livingUniverseFlightID;
    const targetEntityID = Number(targetEntity && targetEntity.itemID) || 0;
    if (!flightID || !targetEntityID) return [];
    attach();   // listeners go up with the first hit and come down in shutdown()
    const sourceController = d.npc().getControllerByEntityID(targetEntityID);
    if (!sourceController) return [];
    const systemID = Number(sourceController.systemID) || Number(targetEntity.systemID) || 0;
    if (!systemID) return [];
    const flight = d.flight(flightID);
    if (!flight) return [];
    counters.hits += 1;
    const sc = scene(systemID);
    const normalizedNow = Math.max(0, Number.isFinite(Number(now)) ? Number(now) : wallNow());
    const attackerEntity = sc && sc.getEntityByID(attackerEntityID);
    // C4: who shot whom and who tackled a friend, for the group's primary and hold-fire (event data, kept in fightRoles).
    npcFightFlying.noteHit(sc, targetEntity, attackerEntity);
    if (attackerOwnerID && attackerEntity) remember(aggressorEntities, attackerOwnerID, attackerEntity, MAX_AGGRESSOR_ENTITIES);

    // C1: the group's verdict (first hit judged at once; later hits only refresh the record).
    const factionID = flightFaction(targetEntity, flight);
    Object.assign(hitContext, { hitFlightID: flightID, attackerEntityID: Number(attackerEntityID) || 0,
      attackerOwnerID: Number(attackerOwnerID) || 0, nowMs: normalizedNow });
    if (factionID && isFighter(targetEntity)) {
      remember(aggressorOf, `${systemID}:${factionID}`, { entityID: hitContext.attackerEntityID, ownerID: hitContext.attackerOwnerID }, MAX_WAKES);
    }
    let verdict = null;
    try {
      verdict = factionID && isFighter(targetEntity)
        ? brain.hit({ systemID, factionID, aggressor: attackerOwnerID || attackerEntityID, hullID: targetEntityID, hullObject: targetEntity, nowMs: wallNow() }) : null;
    } finally { hitContext.hitFlightID = null; }

    // Idempotent wake: one flight-wide pass per (flight, attacker) per quiet window.
    const known = wakes.get(flightID);
    // (The controller itself is compared too: a new hull can reuse a flight id and an entity id.)
    const repeat = known && known.attackerEntityID === Number(attackerEntityID) && known.controller === sourceController &&
      normalizedNow - known.atMs >= 0 && normalizedNow - known.atMs < WAKE_WINDOW_MS && sourceController.runtimeKind === "nativeCombat";
    if (repeat) {
      known.atMs = normalizedNow;
      // #83: the early-out keeps the hot path O(1), but the wingmates' lastAggressedAtMs must keep
      // moving or their threat memory (60 s) lapses mid-fight and they stop admitting an aggressor
      // the tackled hull still counts. The hit hull is stamped by noteIncomingAggression before this
      // call; walk the whole flight once a minute so every hull's stamp stays inside its window.
      if (transition.flightStampsDue(sourceController, normalizedNow)) {
        for (const entityID of flight.entityIDs || []) {
          const controller = d.npc().getControllerByEntityID(entityID);
          const entity = sc && sc.getEntityByID(entityID);
          if (!controller || !entity) continue;
          transition.promote({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides,
            attackerEntityID, attackerOwnerID, nowMs: normalizedNow });
        }
        transition.noteFlightStampsRefreshed(sourceController, normalizedNow);
      }
      return [];
    }
    remember(wakes, flightID, { attackerEntityID: Number(attackerEntityID) || 0, atMs: normalizedNow, systemID, controller: sourceController }, MAX_WAKES);
    counters.wakes += 1;

    const promoted = [];
    let newlyAwake = 0;
    const leaving = verdict === "leave" && mayLeave(targetEntity);
    // A journey wing already woken into its leave and not held by a scrambler: nothing to wake, promote or re-arm (LU Perf W:
    // a leaving hull shot every 100 ms costs no promote). A held (scrammed) wing is promoted and fights as before.
    const journeyLeave = leaving && !byPlan(flight) && isFighter(targetEntity) ? leaves().c1LeaveLive(targetEntity) : null;
    const journeyHeld = Boolean(journeyLeave) && leaves().c1LeaveHeld(journeyLeave);
    if (journeyLeave && journeyLeave.woken && !journeyHeld) return [];
    // A wing whose escape plan stays to fight (scrammed) keeps fighting on a later hit: no leave flag, posture or rearm (R5).
    const sendAway = leaving && !stayingFlights.has(flightID) && !journeyHeld;
    const episode = sendAway ? (journeyLeave || leaveEpisode(flight, systemID, factionID, attackerEntityID, targetEntity)) : null;
    for (const entityID of flight.entityIDs || []) {
      const controller = d.npc().getControllerByEntityID(entityID);
      const entity = sc && sc.getEntityByID(entityID);
      if (!controller || !entity) continue;
      const asleep = controller.runtimeKind === "nativeAmbient";
      const hull = { entityID, flightID, flight, entity, controller, role: entity.npcRole, posture: policy.resolvePosture(entity),
        callOrder: Boolean(controller.manualOrder) };
      // A hull the verdict sends away takes the leaving posture before it is woken.
      if (sendAway && !hull.callOrder && isFighter(entity)) {
        if (!isPirate(entity) || givesUpHunt(entity) || !byPlan(flight)) setPosture(entity, POSTURE.BYSTANDER);
        entity.combatEscape = byPlan(flight);
        joinLeave(entity, episode);
      }
      transition.promote({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides,
        attackerEntityID, attackerOwnerID, nowMs: normalizedNow });
      // F1: a hull of a flight that is fighting is woken with the fighting set, not the promotion table's run.
      if (verdict === "fight" && !hull.callOrder && isFighter(entity)) armForFight(hull);
      if (sendAway && !hull.callOrder && isFighter(entity) && (!isPirate(entity) || givesUpHunt(entity) || !byPlan(flight))) {
        transition.rearm({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides,
          overrides: policy.getLeaveOverrides() });
      }
      if (asleep) {
        newlyAwake += 1;
        d.log({ flightID, entityID, systemID, from: "dormant", to: "awake", reason: "shot", involved: true });
      }
      promoted.push(entityID);
    }
    // #83: the flight was really walked (stamps refreshed), so the 2 s early-out above stays O(1)
    // until the next 60 s due-walk.
    transition.noteFlightStampsRefreshed(sourceController, normalizedNow);
    if (episode && episode.journey) episode.woken = true;
    if (leaving && byPlan(flight) && isFighter(targetEntity) && !d.escape.active(flightID) && !sourceController.manualOrder) {
      // Verdict stays 'leave' for the whole fight: a flight that finished one escape and is shot again runs again.
      if (d.escape.order(flight, simNow(), { reason: "assess" })) d.nudge(flight, simNow());
    }
    // The other half of the pair with [LivingHostility]: whether being SHOT woke the flight. Printed when something
    // changed (a hull woke) or when the wake had to be redone after a quiet spell.
    {
      d.info(`[LivingRetaliation] flight=${String(flightID)} target=${targetEntityID} attacker=${Number(attackerEntityID) || 0} ` +
        `attackerOwner=${Number(attackerOwnerID) || 0} system=${systemID} promoted=${promoted.length}`);
    }
    return promoted;
  }

  // ---- an out-of-corridor pirate gang armed by a faction aggression timer (b20 roaming-newcomer, SPEC rule 2 + AMENDMENT 1) ----
  // Called by the hostility sync (livingUniverseRuntime syncHostilityPostures) instead of the promotion table, for a pirate gang
  // flight that may not hunt where it is (pirate=false) while a player in its system holds the faction's aggression timer: roaming
  // AND passing gangs alike. It answers like an in-corridor gang ANSWERING an aggressor (CPL pick): the timer holder ON the grid of
  // its dormant hulls is that aggressor, the group is judged once and fights or leaves together (apply). The corridor limit holds:
  // no timer holder on that grid -> no answer, the hulls stay dormant and lock nothing. A wing landing where its group already holds
  // a verdict takes the landing re-assessment instead (case d, carryVerdict). Costs nothing once the hulls are awake: the sync's
  // next pass finds no dormant hull (LU Perf 3: no extra assess per timer refresh).
  // LU Perf condition 5: one answer per flight per group episode. While the group's verdict lives, a flight already answered is
  // not answered again on the sync's next pass (even if a hull of it stays dormant): no landing / hit, no assessment per timer
  // refresh. The episode ends with the group (quiet, dropped grid): the next pass may answer anew. Memory only, capped.
  const answered = new Map();   // flightID -> "system:faction" of the group it answered
  function answerTimer(flight) {
    const systemID = Number(flight && flight.currentSystemID) || 0;
    const sc = systemID && flight.materialized === true ? scene(systemID) : null;
    if (!sc) return null;
    const hulls = [];
    let anchor = null;
    for (const entityID of flight.entityIDs || []) {
      const entity = sc.getEntityByID(entityID);
      const controller = entity && d.npc().getControllerByEntityID(entityID);
      if (!controller || !isFighter(entity)) continue;
      hulls.push({ entityID, flightID: flight.flightID, flight, entity, controller, role: entity.npcRole,
        posture: policy.resolvePosture(entity), callOrder: Boolean(controller.manualOrder) });
      if (!anchor && controller.runtimeKind === "nativeAmbient") anchor = entity;
    }
    if (!anchor) return null;
    const factionID = flightFaction(anchor, flight);
    if (!factionID) return null;
    const key = `${systemID}:${factionID}`;
    if (answered.get(flight.flightID) === key && brain.verdictOf(systemID, factionID) !== null) return brain.verdictOf(systemID, factionID);
    const holder = players(systemID, anchor.itemID).find(p => d.hostility.isAggressionHostile(p.characterID, factionID));
    if (!holder) return null;
    attach();
    const nowMs = wallNow();
    remember(answered, flight.flightID, key, MAX_WAKES);
    const group = counted.get(key);
    if (brain.verdictOf(systemID, factionID) !== null && group && group.anchor && sc.getEntityByID(group.anchor.itemID) &&
        onGrid(group.anchor, anchor)) {
      brain.landing(systemID, nowMs);   // landed into its group's verdict: one re-assessment with this wing counted
      return brain.verdictOf(systemID, factionID);
    }
    remember(aggressorOf, key, { entityID: Number(holder.entityID) || 0, ownerID: holder.characterID }, MAX_WAKES);
    Object.assign(hitContext, { hitFlightID: flight.flightID, attackerEntityID: Number(holder.entityID) || 0,
      attackerOwnerID: holder.characterID, nowMs });
    let verdict = null;
    try {
      verdict = brain.hit({ systemID, factionID, aggressor: holder.characterID, hullID: Number(anchor.itemID) || 0,
        hullObject: anchor, nowMs });
    } finally { hitContext.hitFlightID = null; }
    if (verdict !== "fight" && verdict !== "leave") return verdict;
    const ctx = { attackerEntityID: Number(holder.entityID) || 0, attackerOwnerID: holder.characterID, nowMs };
    for (const hull of hulls) {
      if (hull.controller.runtimeKind !== "nativeAmbient" || !onGrid(anchor, hull.entity)) continue;
      const leaving = hull.entity.c1Leaving === true;
      wake(hull, ctx);   // (the timer holder is its threat, fight or leave: a journey leave flies away from it)
      if (verdict === "fight" && !hull.callOrder) armForFight(hull);
      if (leaving && !hull.callOrder && (!isPirate(hull.entity) || givesUpHunt(hull.entity) || !byPlan(flight))) {
        transition.rearm({ controller: hull.controller, entity: hull.entity, setBehaviorOverrides: d.npc().setBehaviorOverrides,
          overrides: policy.getLeaveOverrides() });
        const episode = leaves().c1LeaveLive(hull.entity);
        if (episode && episode.journey) episode.woken = true;
      }
      d.log({ flightID: flight.flightID, entityID: hull.entityID, systemID, from: "dormant", to: "awake", reason: "timer", involved: true });
    }
    return verdict;
  }

  // processRoamingFlight (livingUniverseRuntime): a roaming wing that joined its group's FIGHT is held like a pinned wing until it
  // is hot (IPL N3: no projection or cleanup move mid-fight). Only while a hull carries the fight flag, the group's verdict is still
  // FIGHT and the group's attacker is on that hull's grid (IPL N2); every other way out clears the flag as before. LU Perf 1: one
  // verdictOf read per flight per tick, and none when no hull carries the flag.
  function fightHolds(flight, entities) {
    const hull = (entities || []).find(entity => entity && entity.c1Fight === true);
    if (!hull) return false;
    const systemID = Number(flight && flight.currentSystemID) || 0;
    const factionID = flightFaction(hull, flight);
    if (brain.verdictOf(systemID, factionID) !== "fight") return false;
    const aggressor = aggressorOf.get(`${systemID}:${factionID}`);
    const sc = scene(systemID);
    const attacker = aggressor && aggressor.entityID && sc ? sc.getEntityByID(aggressor.entityID) : null;
    return Boolean(attacker) && onGrid(hull, attacker);
  }

  // ---- an escort whose client left the grid -----------------------------------------------------------------------------

  // Design sec 2, escort row: the escort fights while its client escapes; once the client has jumped, docked or warped off
  // the grid it stops fighting and its escort journey (protection cover re-diverts it to the client) takes it along.
  // Called from the protection cover tick for the guards of a client that is no longer on their grid.
  function releaseCombat(flightID, reason, keeps = null) {
    const flight = d.flight(flightID);
    const sc = flight && scene(Number(flight.currentSystemID));
    if (!flight || !sc) return 0;
    let released = 0;
    for (const entityID of flight.entityIDs || []) {
      const controller = d.npc().getControllerByEntityID(entityID);
      const entity = sc.getEntityByID(entityID);
      if (!controller || !entity || controller.manualOrder || controller.runtimeKind !== "nativeCombat") continue;
      if (keeps && keeps(controller, entity, sc)) continue;
      d.clearThreats(controller);
      controller.currentTargetID = 0; controller.preferredTargetID = 0; controller.lastAggressedAtMs = 0;
      // #354: drop the hull's OWN locks (active and pending) through the normal clearTargets path before it is handed back to
      // ambient flight. Ambient flight never clears them, and a hull that still holds a lock is combat-pinned, so the released
      // escort could not start its journey while the player stayed. Incoming locks on this hull are not touched.
      getNpcCombatPort(sc).clearTargets(entity, { notifySelf: false, notifyTarget: true });
      transition.rearm({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides, overrides: policy.getLeaveOverrides() });
      endLeave(entity, reason);
      entity.combatEscape = false;
      entity.c1Fight = false;
      transition.relinquish(controller);
      controller.runtimeKind = "nativeAmbient";
      d.log({ flightID, entityID, systemID: flight.currentSystemID, from: "fight", to: "released", reason, involved: true });
      released += 1;
    }
    if (released) { wakes.delete(flightID); if (d.escape.active(flightID)) d.escape.cancel(flightID, reason); }
    return released;
  }

  // #378 (b21.y, owner: release the call wing promptly after the kill): a help call whose attacker lost his ship ends at once
  // (callManager endCall "destroyed"), but its wing's hulls still held the aggression of his last hit, and the journey's combat
  // pin (LUR isFlightPinnedByCombat) kept the wing on the grid for that 60 s grace: the wing idled ~45 s beside his pod, which LU
  // never shoots. The call's end releases them now, the escort way (releaseCombat: threats, own locks, fight flag, claim), so
  // the journey home flies on its next step. Kept (CPL conditions, 08 Nov): the whole wing while a call member flies a ship
  // that is not a capsule on its grid (he re-shipped: the fight is not over); a hull someone OUTSIDE the call is still in a fight
  // with (a live threat whose pilot is not a call member, or a lock on such a pilot); a hull in a live C1 leave (its own exit
  // ends it); a hull under a manual order (an item 14 escort stay is one: releaseCombat never touches those). Cost: one pass over
  // the grid's sessions and O(hulls x their own threats/locks), once per call end.
  const CAPSULE_GROUP_ID = 29;
  function memberShipOnGrid(sc, members, anchor) {
    if (!(sc.sessions instanceof Map) || typeof sc.getShipEntityForSession !== "function") return false;
    for (const session of sc.sessions.values()) {
      if (!members.has(Number(session && session.characterID) || 0)) continue;
      const ship = sc.getShipEntityForSession(session);
      if (ship && Number(ship.groupID) !== CAPSULE_GROUP_ID && onGrid(anchor, ship)) return true;
    }
    return false;
  }
  function releaseCallWing(flightID, memberIDs, reason = "attacker-destroyed") {
    const members = new Set((memberIDs || []).map(Number).filter(id => id > 0));
    const flight = d.flight(flightID);
    const sc = flight && scene(Number(flight.currentSystemID));
    if (!sc || memberShipOnGrid(sc, members, firstHullOf(flight))) return 0;
    // An outsider is a pilot not in the call, or a ship still on the grid that no call member flies (an NPC). A threat with no
    // pilot on it whose ship is gone (the attacker's dead hull) is nobody's fight any more.
    const outsider = (ownerID, shipID) => {
      if (Number(ownerID) > 0) return !members.has(Number(ownerID));
      const ship = shipID ? sc.getEntityByID(shipID) : null;
      return Boolean(ship) && !members.has(npcThreatMemory.ownerID(ship));
    };
    return releaseCombat(flightID, reason, (controller, entity) => {
      if (entity.c1Leaving === true) return true;
      const sceneNowMs = Number(sc.getCurrentSimTimeMs?.()) || wallNow();
      if (npcThreatMemory.threats(controller, sceneNowMs).some(threat => outsider(threat.ownerID, threat.targetID))) return true;
      if (!(entity.lockedTargets instanceof Map)) return false;
      for (const targetID of entity.lockedTargets.keys()) {
        const target = sc.getEntityByID(targetID);
        const pilotID = target ? npcThreatMemory.ownerID(target) : 0;
        if (pilotID && !members.has(pilotID)) return true;   // locked on a pilot (ship or drone) who is not in the call
      }
      return false;
    });
  }

  function escortClientGone(guards, client) {
    let released = 0;
    for (const guard of guards || []) {
      if (!guard || guard.materialized !== true) continue;
      if (client.materialized && Number(client.currentSystemID) === Number(guard.currentSystemID)) continue;
      released += releaseCombat(guard.flightID, "client-gone");
    }
    return released;
  }

  // A mining-expedition escort whose miner has left the escort's grid (docked, gated out, warped off, or not there at all)
  // stops fighting an empty belt: its combat is released and its journey (owned by missionJourneys, which this never
  // touches: status, stage, cursor and owner stay as they are) goes on. Read-only on flight.lowsecExpedition
  // (minerFlightID, ownerID, status). Called from the flight's own tick, once per tick, O(1).
  const EXPEDITION_CLOSED = new Set(["complete", "lost", "cancelled", "returning"]);
  function expeditionEscortTick(flight) {
    const op = flight && flight.lowsecExpedition;
    if (!op || !op.minerFlightID || flight.materialized !== true || flight.family === "miner") return 0;
    if (EXPEDITION_CLOSED.has(op.status)) return 0;
    const miner = d.flight(op.minerFlightID);
    const here = Number(flight.currentSystemID);
    const together = miner && miner.lowsecExpedition && miner.lowsecExpedition.ownerID === op.ownerID &&
      miner.materialized === true && Number(miner.currentSystemID) === here && miner.phase !== "docked";
    return together ? 0 : releaseCombat(flight.flightID, "client-gone");
  }

  // ---- re-check events -----------------------------------------------------------------------------------------------

  function landing(systemID, nowMs = wallNow()) {
    return brain.landing(Number(systemID) || 0, nowMs);
  }

  // `opts.arriving`: the ship that just landed (entity). It is handed to the check as an extra hostile, and the 'fight'
  // shortcut is kept only for a ship that is already a known aggressor of the group.
  const lastSkip = new Map();   // flightID -> last skip reason logged (bounded)
  function inHome(flight, entity) {
    if (!flight || flight.family !== "pirate") return false;
    const systemID = d.entitySystemID(entity);
    if (d.home) return d.home(flight, systemID) === true;
    if (!flight.doctrineFactionKey) return false;
    return require("./livingLowsecDeployments").permitsHunt(flight, systemID, require("../../worldData"), true);
  }
  function startAllowed(entity, nowOrOpts, optsArg) {
    const opts = (nowOrOpts && typeof nowOrOpts === "object") ? nowOrOpts : (optsArg || {});
    const now = (typeof nowOrOpts === "number") ? nowOrOpts : wallNow();
    const flightID = entity && entity.livingUniverseFlightID;
    // A camp engage (arriving ship given) that skips the check says so in the log, with the reason.
    // Once per (flight, reason) change, never per pick / think (the pilot log has a small per-flight budget).
    const skipped = reason => {
      if (opts.arriving && !opts.quiet && entity && lastSkip.get(flightID) !== reason) {
        if (lastSkip.size >= 256) lastSkip.clear();
        lastSkip.set(flightID, reason);
        try { d.log({ flightID, entityID: entity.itemID, systemID: d.entitySystemID(entity), from: "idle", to: "allow", reason, involved: true }); } catch (_) { /* logging only */ }
      }
      return true;
    };
    if (!flightID || !isFighter(entity)) return skipped("not-fighter");
    const flight = d.flight(flightID);
    const pirate = isPirate(entity), homePolice = !pirate && isHomePoliceFlight(flight, entity);
    const home = homePolice || (pirate && inHome(flight, entity));
    if ((pirate || homePolice) && home && homeReportExempt(flight, entity,
      d.npc().getControllerByEntityID(entity.itemID), d.escape.active(flightID))) return false;
    if (pirate && (!pirates.start || inActiveHunt(entity) ||
      (pirates.start === "gangs" && !flight?.roamingGroupID && !home))) return skipped("start-exempt");
    const systemID = d.entitySystemID(entity);
    const factionID = flightFaction(entity, flight);
    if (!systemID || !factionID) return skipped("no-faction");
    const arrivingShip = opts.arriving || null;
    const arrivingID = arrivingShip ? (Number(arrivingShip.session && (arrivingShip.session.characterID || arrivingShip.session.charid)) || 0) : 0;
    const verdict = brain.verdictOf(systemID, factionID);
    if (verdict === "leave") return false;
    if (verdict === "fight" && (!arrivingShip || (arrivingID && brain.isAggressor(systemID, factionID, arrivingID)))) return skipped("known-aggressor");
    const extraHostile = arrivingID ? [playerRecord(arrivingID, arrivingShip)] : null;
    const gridKey = String(entity.bubbleID || "");
    const outer = startContext;
    startContext = { asker: entity, arriving: arrivingShip, gridKey, nowMs: now, home };
    try {
      return brain.startCheck({ systemID, factionID, anchorEntityID: Number(entity.itemID) || 0, gridKey, nowMs: now, extraHostile });
    } finally { startContext = outer; }
  }

  // The hostility sweep's question for a police flight (b22 B2): is it home police, and is a non-friendly player on ITS grid?
  // null = not home police (the sweep does nothing new). O(1) for every other flight; one players() pass for a home-police one.
  function homePoliceState(flight, sc = null) {
    if (flight?.family !== "police") return null;
    const systemID = Number(flight.currentSystemID) || 0;
    sc = sc || scene(systemID);
    const anchor = sc && (flight.entityIDs || []).map(id => sc.getEntityByID(id)).find(Boolean);
    if (!systemID || !anchor || !isHomePoliceFlight(flight, anchor)) return null;
    attach();   // listen for landings: the sweep alone runs every 5 s, HN1 wants the fight within 2 s of landing
    const factionID = flightFaction(anchor, flight);
    const near = players(systemID, anchor.itemID, sc).some(player => {
      try { return !d.friendly(player.characterID, factionID); } catch (_) { return false; }
    });
    return { playerOnGrid: near };
  }

  // HN1 (CPL fb0513c4): a player who LANDS on a home-police wing's grid arms that wing at once, on the landing event. The sweep
  // (5 s cadence) keeps it armed and later releases it. Same promotion the sweep makes (RESPONDER overrides, armed, no PREDATOR).
  function armHomePolice(systemID) {
    const sc = scene(Number(systemID));
    if (!sc) return 0;
    let armed = 0;
    for (const flight of d.listFlights(Number(systemID)) || []) {
      if (flight?.family !== "police" || flight.materialized !== true || flight.encounterID) continue;
      if (!homePoliceState(flight, sc)?.playerOnGrid) continue;
      for (const entityID of flight.entityIDs || []) {
        const controller = d.npc().getControllerByEntityID(entityID), entity = sc.getEntityByID(entityID);
        if (!controller || !entity || controller.runtimeKind !== "nativeAmbient") continue;
        transition.promote({ controller, entity, arm: true, setBehaviorOverrides: d.npc().setBehaviorOverrides });
        controller.homePoliceArmed = true;
        armed += 1;
      }
    }
    return armed;
  }

  function dropGrid(systemID) {
    // The C1 groups of this grid are gone: so are the leave flags of their hulls (a flee that never started, LU Fights C7/C10).
    const sc = scene(Number(systemID));
    if (sc) {
      for (const flight of d.listFlights(Number(systemID)) || []) {
        for (const id of (flight && flight.entityIDs) || []) {
          const entity = sc.getEntityByID(id);
          if (entity && entity.c1Leaving === true) endLeave(entity, "group-ended");
        }
      }
    }
    brain.dropGrid(systemID);
    for (const key of [...counted.keys()]) if (key.startsWith(`${systemID}:`)) counted.delete(key);
    for (const [flightID, key] of answered) if (key.startsWith(`${systemID}:`)) answered.delete(flightID);
    npcFightFlying.dropSystem(systemID);
    for (const key of [...aggressorOf.keys()]) if (key.startsWith(`${systemID}:`)) aggressorOf.delete(key);
    for (const [characterID, ship] of aggressorEntities) if (Number(ship.systemID) === Number(systemID)) aggressorEntities.delete(characterID);
    for (const [flightID, wake] of wakes) if (wake.systemID === Number(systemID)) wakes.delete(flightID);
  }

  // A fighter escape plan ended or changed: the hulls go back to their own posture, or fight (scrammed: stay).
  function escapeChanged(flightID, state, reason = "") {
    // The flights whose plan stays to fight (scrammed): onHit leaves their hulls fighting (ADDENDUM 1, 04 Nov). One entry per
    // plan at most, removed when it leaves again or ends, so it is bounded by the escape's own plan cap.
    if (state === "staying") stayingFlights.add(flightID); else stayingFlights.delete(flightID);
    const flight = d.flight(flightID);
    const sc = flight && scene(Number(flight.currentSystemID));
    if (!flight || !sc) return;
    for (const entityID of flight.entityIDs || []) {
      const entity = sc.getEntityByID(entityID);
      const controller = entity && d.npc().getControllerByEntityID(entityID);
      if (!entity || !controller) continue;
      if (state !== "staying") entity.c1Fight = false;
      // The plan ended: so does the leave (its landing at a celestial or dock = landed; any other end by its own reason).
      if (state === "ended") endLeave(entity, ["warp", "dock"].includes(reason) ? "landed" : (reason || "ended"));
      // A scrammed (staying) pirate FIGHTS like any hull (R5, CPL ruling 3 Nov 2026): it takes the common staying branch below
      // (guns on, responder set). Leaving / ended keep the pirate rule: only the escape flag changes, posture and guns stay.
      if (isPirate(entity) && state !== "staying") { entity.combatEscape = state === "leaving"; continue; }
      if (state === "staying") {
        // Scrambled: keep fighting - the guns come back on and the hull stops running.
        entity.combatEscape = false;
        if (controller.runtimeKind === "nativeCombat") {
          transition.rearm({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides,
            overrides: { ...policy.getPromotionOverrides({ ...entity, npcEngagementPosture: POSTURE.RESPONDER }) } });
        }
      } else if (state === "leaving") {
        entity.combatEscape = true;
        if (controller.runtimeKind === "nativeCombat") {
          transition.rearm({ controller, entity, setBehaviorOverrides: d.npc().setBehaviorOverrides,
            overrides: policy.getLeaveOverrides() });
        }
      } else {
        entity.combatEscape = false;
        restorePosture(entity);
      }
    }
  }

  // ---- landing listeners (events, never polling) -----------------------------------------------------------------------

  function attach() {
    if (detach.length) return;
    detach.push(d.onFlightArrived(event => landing(event && event.systemID)));
    detach.push(d.onPlayerLanded((_ship, systemID) => { armHomePolice(systemID); landing(systemID); }));
    detach.push(d.onPlayerLeft((_ship, systemID) => {
      const sc = scene(Number(systemID));
      if (!sc || !(sc.sessions instanceof Map) || sc.sessions.size === 0) dropGrid(Number(systemID));
    }));
  }

  // combat-w3: a wing that left a fight and was called back by its attacker's help call fights again (escape cancelled, guns on).
  function rejoinCall(flight) {
    if (d.escape.active(flight.flightID)) d.escape.cancel(flight.flightID, "call");
    const sc = scene(Number(flight.currentSystemID));
    if (!sc) return;
    for (const entityID of flight.entityIDs || []) {
      const entity = sc.getEntityByID(entityID), controller = d.npc().getControllerByEntityID(entityID);
      if (!entity || !controller) continue;
      fightHull({ entity, controller, role: String(entity.npcRole || ""), flight, flightID: flight.flightID },
        { attackerEntityID: 0, attackerOwnerID: 0, nowMs: wallNow() });
    }
  }

  function shutdown() {
    for (const off of detach.splice(0)) { try { off(); } catch (_) { /* already gone */ } }
    brain.reset();
    wakes.clear(); aggressorEntities.clear(); aggressorOf.clear(); counted.clear(); answered.clear();
  }

  // Is this flight exempt from the C1 leave check: an active pirate hunt whose staged backup is still coming?
  function huntExempt(flight) {
    const entity = flight && flight.entityIDs && scene(Number(flight.currentSystemID))?.getEntityByID(flight.entityIDs[0]);
    return Boolean(entity && isPirate(entity) && huntHolds(flight));
  }

  return { onHit, landing, answerTimer, homePoliceState, fightHolds, startAllowed, rejoinCall, huntExempt, dropGrid, escapeChanged, releaseCombat, releaseCallWing, escortClientGone, expeditionEscortTick, attach, shutdown, brain, counters,
    sizes: () => ({ groups: brain.size(), wakes: wakes.size, aggressors: aggressorEntities.size, aggressorOf: aggressorOf.size }) };
}

module.exports = { createCombatPilotsRuntime, WAKE_WINDOW_MS };
