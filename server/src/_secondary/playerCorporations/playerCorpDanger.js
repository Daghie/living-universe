"use strict";

// Corp pilots outside an LU Command op behave like faction pilots in danger
// (owner rule 6 Dec 2026, design CORP-DANGER-DESIGN r2). The faction path is
// reused, never rebuilt (order 62):
//
//   warnings   a second livingWorkerWarnings instance over the same
//              livingPilotEvents (module unedited). Its own npcTargeted /
//              npcUntargeted listener turns a lock on a corp member hull into
//              an onLock(proxy) call, because the hulls carry no
//              livingUniverseFlightID (the stamp is forbidden: it would enrol
//              them in LU protection / C1 / recovery / save paths).
//   eye        one memory-only facade per on-grid member hull
//              ({flightID:"corp:<char>", materialized:true, family, npcRole,
//              corporationID, currentSystemID}), facades in a Map by systemID:
//              one scene pass per watch, one lookup per event. Today's member
//              hulls outside ops are the idle mining squad, the haul view and
//              the combat view (player_corp_op is excluded: ops keep their own
//              escape, playerCorpCombatSquads allowEscape).
//   identity   corporation.warFactionID || factionID is READ as the corp's
//              danger identity (as memberWrecks.js:63 reads it); reds are
//              always WRITTEN under CORP_DANGER_FACTION_BASE + corporationID,
//              an id above every real faction/corp id, so a corp attack never
//              paints a faction red, holds no standings and is no war target.
//   feed       the first shot on a member hull emits calls.emitAttack (no call,
//              no filing, calls.js:75): the shared danger map turns the system
//              red for the corp id and the warnings feed sees the attack.
//   shots      hostility marking is gated on livingUniverseFlightID
//              (npcService.js:2496), so a corp hull makes nobody hostile: the
//              corp's own memory attacker set lives here (factionHostility
//              window), fed by controller.lastAggressedAtMs, read in the
//              existing 5 s presence polls.
//   escape     warning (lock / landing / local / shot) -> warp off through the
//              hull's own owner (the idle squad collects its hold first; the
//              haul/combat view stops drawing it); gone without a wreck =
//              sheltered. A scram pins it, a disruptor is burned out through
//              the runtime's own burnAway (never recoded). A hold suppresses
//              re-materialization IN THE SYSTEM IT FLED FROM only, until the
//              player leaves that system or WARNING_HOLD_MS after the last
//              warning: a corp pilot outside an op behaves like a faction
//              flight, which shelters where it was warned and flies normally
//              anywhere else (MA decision 7 Dec, FINAL-73 3rd variant).
//   hidden     the ONE answer to "is this member hidden, and where" is
//              isHeld(characterID, systemID): a hold is keyed by member +
//              systemID and no caller ever asks a member-wide question. Every
//              sibling caller goes through it: the idle on-grid accounting
//              (playerCorpIdlePresence), the idle squads' staged/restage
//              checks (playerCorpOpSquads), the haul/courier picture
//              (playerCorpHaulPresence), the combat view
//              (playerCorpCombatPresence), and the release paths here
//              (release / releaseSystem / pollSystem). A call without a
//              system asks nowhere and gets false (never a member-wide yes).
//   virtual    the danger map's plan is read for the off-grid miner pick and
//              the trip planner: red/blocked systems are skipped, all-red
//              waits, all-red past ALL_RED_MINE_MS mines the least-attacked.
//
// Memory only: no saved field, no row, no DB read (design "Save/persistence").
// Ticks cost one scene pass per watched system and a map lookup per event; at
// most 100 physical member hulls exist (MAX_IDLE_HULLS 50 + 25 haul + 25
// combat view), so the cap here is that same 100.

const { MEMBER_HULL_OPERATOR_KINDS } = require("./memberHullPresentation");
const dangerMapLib = require("../livingDangerMap");
// Engine pieces come through the named modApi domains (the _secondary boundary
// test forbids direct engine paths here); tests pass their own through deps.
const engineApi = () => require("../../modApi");

// Above every real faction and corporation id (factions ~5e5, corps < 1e8): a
// synthetic danger id can never be mistaken for a standing, war or bounty target.
const CORP_DANGER_FACTION_BASE = 10_000_000_000;
const MAX_HULLS = 100;
// The member hull operator kinds in danger: every drawn hull outside an op.
const DANGER_OPERATOR_KINDS = new Set(MEMBER_HULL_OPERATOR_KINDS.filter((kind) => kind !== "player_corp_op"));
const FAMILY_OF_KIND = Object.freeze({
  player_corp_idle: "miner", player_corp_haul: "hauler", player_corp_combat_view: "miner",
});
const ROLE_OF_KIND = Object.freeze({
  player_corp_idle: "miner", player_corp_haul: "hauler", player_corp_combat_view: "miner",
});
const PHASE_OF_KIND = Object.freeze({
  player_corp_idle: "duty", player_corp_haul: "hauling", player_corp_combat_view: "duty",
});

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function distance(a, b) {
  return Math.hypot((Number(a?.x) || 0) - (Number(b?.x) || 0),
    (Number(a?.y) || 0) - (Number(b?.y) || 0), (Number(a?.z) || 0) - (Number(b?.z) || 0));
}

function defaultSameGrid(a, b) {
  if (!a || !b) return false;
  return Math.abs((Number(a.x) || 0) - (Number(b.x) || 0)) <= 250_000 &&
    Math.abs((Number(a.y) || 0) - (Number(b.y) || 0)) <= 250_000 &&
    Math.abs((Number(a.z) || 0) - (Number(b.z) || 0)) <= 250_000;
}

// deps: getScene(systemID) -> scene|null (never loads), getCorporationRecord(id),
//   isLawful(systemID), on(name, fn) -> off (livingPilotEvents), onAttack(fn) -> off
//   (calls.onAttack.subscribe), emitAttack(event), controllerOf(entityID),
//   sceneNow(scene, fallbackMs), isFactionHostile(characterID, factionID, nowMs),
//   log (info/warn), pilot(fields) (livingPilotLog), sameGrid(a, b),
//   dangerMap (createDangerMap instance; default the shared one),
//   now(), hostilityMs, burnAway(scene, entity, point). Reused modules, overridable
//   for tests: thresholds (livingFlightEscape's table), createWorkerWarnings,
//   createWorkerEscape. Hull seams set later by the composition root:
//   setHullHooks({ shelterHull(facade) -> bool, resumeHull(facade), onResume(characterID) }).
function createPlayerCorpDanger(deps = {}) {
  const getScene = deps.getScene;
  if (typeof getScene !== "function") throw new TypeError("createPlayerCorpDanger requires getScene");
  // The faction workers' own threshold table and factories, shared, not copied.
  const thresholds = deps.thresholds || engineApi().livingFlightEscape;
  const { WARNING_HOLD_MS, SHOT_GRACE_MS, PREPARE_RADIUS_METERS } = thresholds;
  // The faction ladder's attacker cap (livingFlightEscape.MAX_ATTACKERS).
  const MAX_ATTACKERS = Number(deps.maxAttackers) > 0 ? Number(deps.maxAttackers)
    : (Number(thresholds.MAX_ATTACKERS) > 0 ? Number(thresholds.MAX_ATTACKERS) : 16);
  const createWorkerWarnings = typeof deps.createWorkerWarnings === "function"
    ? deps.createWorkerWarnings : (d) => engineApi().livingWorkerWarnings.createWorkerWarnings(d);
  const createWorkerEscape = typeof deps.createWorkerEscape === "function"
    ? deps.createWorkerEscape : (d) => engineApi().livingWorkerEscape.createWorkerEscape(d);
  const getCorporationRecord = typeof deps.getCorporationRecord === "function" ? deps.getCorporationRecord : () => null;
  const isLawful = typeof deps.isLawful === "function" ? deps.isLawful : () => false;
  const on = typeof deps.on === "function" ? deps.on : () => () => {};
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const pilotFields = typeof deps.pilot === "function" ? deps.pilot : () => {};
  const emitAttack = typeof deps.emitAttack === "function" ? deps.emitAttack : null;
  const controllerOf = typeof deps.controllerOf === "function" ? deps.controllerOf : () => null;
  const isFactionHostile = typeof deps.isFactionHostile === "function" ? deps.isFactionHostile : () => false;
  const sameGrid = typeof deps.sameGrid === "function" ? deps.sameGrid : defaultSameGrid;
  const sceneNowOf = typeof deps.sceneNow === "function" ? deps.sceneNow
    : (scene, fallback) => (scene && typeof scene.getCurrentSimTimeMs === "function" ? Number(scene.getCurrentSimTimeMs()) : fallback);
  // The faction runtime owns the window (livingHostilityMinutes, RV-73 F2):
  // never a copy of the number. The 60 s floor below is a safety minimum, not
  // the setting's value.
  const hostilityMs = Number(deps.hostilityMs) > 0 ? Number(deps.hostilityMs) : (() => {
    try {
      const window = Number(engineApi().factionHostilityRuntime.getHostilityWindowMs());
      return Number.isFinite(window) && window > 0 ? window : 60_000;
    } catch (_) {
      return 60_000;
    }
  })();
  const mapOf = () => (deps.dangerMap && typeof deps.dangerMap.isRed === "function" ? deps.dangerMap : dangerMapLib.shared());
  const worker = createWorkerEscape({
    scrambled: typeof deps.scrambled === "function" ? deps.scrambled : undefined,
  });

  // Hull seams, set by the composition root once the presences exist.
  let shelterHull = null;   // (facade) -> true when the hull was told to leave
  let resumeHull = null;    // (facade): the hold is gone, draw it again
  let onResume = null;      // (characterID) -> wake the owning presence

  const facades = new Map();        // flightID ("corp:<char>") -> facade
  const bySystem = new Map();       // systemID -> Set(flightID) of the last scan
  // "hidden where": a hold belongs to ONE member in ONE system (the system the
  // hull fled from). The key is `${characterID}:${systemID}`; no map below is
  // keyed by a member alone where the answer depends on the system.
  const holdKey = (characterID, systemID) => `${toPositiveInt(characterID, 0)}:${toPositiveInt(systemID, 0)}`;
  const holds = new Map();          // "characterID:systemID" -> { characterID, systemID, flightID, entityID, cause, untilMs, attackerIDs }
  const prepared = new Map();       // characterID -> { srcID, sinceMs }
  const episodes = new Map();       // characterID -> { startedAtMs, lastShotAtMs }
  const pendingEscapes = new Map(); // "characterID:systemID" -> { characterID, systemID, cause, srcID, untilMs }: owner could not take it off yet
  const attackerHostile = new Map(); // `${characterID}:${dangerID}` -> hostileUntilMs (wall)
  let detach = [];
  const counters = {
    scans: 0, facades: 0, locks: 0, prepares: 0, escapes: 0, holds: 0, resumes: 0, attacks: 0, burns: 0, pins: 0,
  };

  const dangerIDOf = (corporationID) => CORP_DANGER_FACTION_BASE + toPositiveInt(corporationID, 0);
  const isDangerID = (factionID) => Number(factionID) >= CORP_DANGER_FACTION_BASE;
  const corporationOfDangerID = (factionID) => (isDangerID(factionID) ? Number(factionID) - CORP_DANGER_FACTION_BASE : 0);
  const characterOf = (facade) => toPositiveInt(facade && facade.characterID, 0);

  // The corp's danger identity READ: its war faction, else its faction
  // (memberWrecks.js:63), 0 when unaligned. Reds are never written under it.
  function alignedFactionOf(corporationID) {
    try {
      const record = getCorporationRecord(toPositiveInt(corporationID, 0)) || {};
      return toPositiveInt(record.warFactionID, 0) || toPositiveInt(record.factionID, 0);
    } catch (_) {
      return 0;
    }
  }

  function warnLine(message) {
    try {
      if (log && typeof log.warn === "function") log.warn(message);
    } catch (_) { /* logging only */ }
  }

  // ---- facades: one per on-grid member hull, a Map by system ----------------

  function dropFacade(flightID) {
    const facade = facades.get(flightID);
    if (!facade) return;
    facades.delete(flightID);
    const set = bySystem.get(facade.currentSystemID);
    if (set) set.delete(flightID);
  }

  // The facade of one drawn member hull, refreshed in place (a re-presented
  // hull keeps its identity; a member's hull is one per member). The lock path
  // calls this with the entity the event named: one lookup, no scene pass.
  function ensureFacade(entity, systemID) {
    if (!entity || entity.nativeNpc !== true || !DANGER_OPERATOR_KINDS.has(entity.operatorKind)) return null;
    const id = toPositiveInt(systemID, 0);
    const characterID = toPositiveInt(entity.npcPilotCharacterID, 0);
    const corporationID = toPositiveInt(entity.corporationID, 0);
    if (!id || !characterID || !corporationID) return null;
    const flightID = `corp:${characterID}`;
    if (!facades.has(flightID) && facades.size >= MAX_HULLS) return null;
    let facade = facades.get(flightID);
    if (!facade) {
      facade = { flightID, characterID, entityID: 0, materialized: true,
        family: FAMILY_OF_KIND[entity.operatorKind], npcRole: ROLE_OF_KIND[entity.operatorKind],
        phase: PHASE_OF_KIND[entity.operatorKind], corporationID, currentSystemID: id,
        operatorKind: entity.operatorKind };
      facades.set(flightID, facade);
      counters.facades += 1;
    }
    facade.entityID = toPositiveInt(entity.itemID, 0);
    facade.corporationID = corporationID;
    facade.currentSystemID = id;
    facade.family = FAMILY_OF_KIND[entity.operatorKind];
    facade.npcRole = ROLE_OF_KIND[entity.operatorKind];
    facade.phase = PHASE_OF_KIND[entity.operatorKind];
    facade.operatorKind = entity.operatorKind;
    let set = bySystem.get(id);
    if (!set) { set = new Set(); bySystem.set(id, set); }
    set.add(flightID);
    return facade;
  }

  // One scene pass for the system: the drawn hulls with an operator kind in
  // danger and a member character (player_corp_op excluded).
  function scanSystem(systemID) {
    const id = toPositiveInt(systemID, 0);
    if (!id) return [];
    counters.scans += 1;
    const scene = getScene(id);
    const found = new Set();
    if (scene && scene.dynamicEntities instanceof Map) {
      for (const entity of scene.dynamicEntities.values()) {
        const facade = ensureFacade(entity, id);
        if (facade) found.add(facade.flightID);
      }
    }
    const prior = bySystem.get(id);
    if (prior) for (const flightID of [...prior]) if (!found.has(flightID)) dropFacade(flightID);
    if (found.size > 0) bySystem.set(id, found); else bySystem.delete(id);
    return [...found].map((flightID) => facades.get(flightID)).filter(Boolean);
  }

  const listFlights = (systemID) => scanSystem(systemID);

  function leadHull(facade) {
    if (!facade) return null;
    const scene = getScene(facade.currentSystemID);
    return (scene && typeof scene.getEntityByID === "function" ? scene.getEntityByID(facade.entityID) : null) || null;
  }

  const factionOf = (facade) => dangerIDOf(facade.corporationID);

  // The warnings' isMember: a player of the same corporation is a member
  // (aligned corps share one faction, so (ship, factionID) cannot tell corps apart).
  function isMember(ship, factionID) {
    const corporationID = corporationOfDangerID(factionID);
    return corporationID > 0 && toPositiveInt(ship && ship.corporationID, 0) === corporationID;
  }

  // The warnings' isHostile: a player who attacked this corp inside the
  // hostility window, or one hostile to the faction the corp is aligned to.
  function isHostile(characterID, factionID, nowMs) {
    const key = `${toPositiveInt(characterID, 0)}:${toPositiveInt(factionID, 0)}`;
    const until = attackerHostile.get(key);
    if (until !== undefined && until > nowMs) return true;
    const corporationID = corporationOfDangerID(factionID);
    if (corporationID > 0) {
      const aligned = alignedFactionOf(corporationID);
      if (aligned > 0) return isFactionHostile(toPositiveInt(characterID, 0), aligned, nowMs) === true;
      return false;
    }
    return isFactionHostile(toPositiveInt(characterID, 0), toPositiveInt(factionID, 0), nowMs) === true;
  }

  // ---- the escape entry -----------------------------------------------------

  function note(facade, decision, reason, targetID = 0) {
    try {
      if (log && typeof log.info === "function") {
        log.info(`[LivingFlee] flight=${facade.flightID} system=${facade.currentSystemID} decision=${decision} ` +
          `reason=${reason} target=${toPositiveInt(targetID, 0)}`);
      }
    } catch (_) { /* logging only */ }
  }

  function pilot(facade, to, reason, extra, from = facade && facade.phase) {
    try {
      pilotFields({ flightID: facade.flightID, entityID: facade.entityID || 0,
        systemID: facade.currentSystemID, from, to, reason, extra, scope: "involved" });
    } catch (_) { /* logging only */ }
  }

  // The faction ladder keeps the ships that warned or shot a flight (lock,
  // landing, local srcID and the shooter, capped at MAX_ATTACKERS) and stays
  // hidden while any of them is still in space in that system
  // (livingFlightEscape.js:356,475). The corp hold does the same.
  function addHoldAttacker(hold, sourceID) {
    const id = toPositiveInt(sourceID, 0);
    if (!hold || !id || hold.attackerIDs.includes(id)) return;
    hold.attackerIDs = [...hold.attackerIDs, id].slice(-MAX_ATTACKERS);
  }

  function setHold(facade, cause, at, sourceID = 0) {
    const characterID = characterOf(facade);
    const systemID = toPositiveInt(facade && facade.currentSystemID, 0);
    if (!characterID || !systemID) return null;
    const key = holdKey(characterID, systemID);
    const untilMs = at + WARNING_HOLD_MS;
    const existing = holds.get(key);
    if (existing) {
      existing.untilMs = Math.max(Number(existing.untilMs) || 0, untilMs);
      existing.entityID = facade.entityID || existing.entityID;
      addHoldAttacker(existing, sourceID);
      return existing;
    }
    const hold = { characterID, systemID, flightID: facade.flightID,
      entityID: facade.entityID || 0, cause, untilMs, attackerIDs: [] };
    holds.set(key, hold);
    counters.holds += 1;
    addHoldAttacker(hold, sourceID);
    return hold;
  }

  // The same test as the faction's attackersPresent: the recorded ship entity
  // in the hold's system, a drone counting as its source ship, a capsule gone.
  function attackersPresent(systemID, ids) {
    const scene = getScene(toPositiveInt(systemID, 0));
    if (!scene || typeof scene.getEntityByID !== "function") return [];
    return (ids || []).filter((id) => {
      const entity = scene.getEntityByID(toPositiveInt(id, 0));
      if (!entity) return false;
      const sourceID = typeof deps.sourceShipID === "function" ? toPositiveInt(deps.sourceShipID(entity), 0) : 0;
      const ship = sourceID ? scene.getEntityByID(sourceID) : entity;
      if (!ship) return false;
      if (typeof deps.isCapsuleTypeID === "function" && deps.isCapsuleTypeID(ship.typeID) === true) return false;
      return true;
    });
  }

  const holdAttackersPresent = (hold) => (hold && hold.attackerIDs.length > 0
    ? attackersPresent(hold.systemID, hold.attackerIDs).length > 0 : false);

  // Warning handled: leave now unless something holds the hull in place.
  // A scram pins it where it is (it is never fired back at); a disruptor is
  // burned out through the runtime's own burnAway, then the next poll retries.
  // Returns true when the hull was told to leave (its hold is set).
  function escapeFacade(facade, request = {}, nowMs = now()) {
    const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
    const characterID = characterOf(facade);
    if (!characterID || !facade.materialized) return false;
    const scene = getScene(facade.currentSystemID);
    const hull = scene && typeof scene.getEntityByID === "function" ? scene.getEntityByID(facade.entityID) : null;
    if (!hull) return false;
    // A repeat warning while held IN THIS SYSTEM only extends that hold (and
    // remembers a new source ship it names); a hold in another system never
    // keeps this hull from leaving here as it should.
    if (isHeld(characterID, facade.currentSystemID)) {
      setHold(facade, request.cause || "lock", at, request.srcID);
      return false;
    }
    const point = worker.pointOf(scene, [hull]);
    if (point.kind === "scram") {
      if (worker.step(facade.flightID)?.name !== "stay") {
        worker.setStep(facade.flightID, { name: "stay" });
        counters.pins += 1;
        note(facade, "stay", "pinned");
        pilot(facade, "pinned", "stay", { src: request.srcID || 0 });
      }
      return false;
    }
    if (point.kind === "disruptor") {
      const pointer = worker.nearestPointer(point, hull);
      if (pointer && typeof deps.burnAway === "function") {
        const dest = worker.burnOutPoint(hull, pointer);
        if (worker.step(facade.flightID)?.name !== "burnOut") {
          worker.setStep(facade.flightID, { name: "burnOut" });
          counters.burns += 1;
          note(facade, "burn-out", "fleeing-burn-out", pointer.source.id);
          pilot(facade, "burning", "burnOut", { src: pointer.source.id });
        }
        deps.burnAway(scene, hull, dest);
      }
      return false;
    }
    worker.setStep(facade.flightID, null);
    const hold = setHold(facade, request.cause || "lock", at, request.srcID);
    counters.escapes += 1;
    note(facade, "warp", `fleeing-${request.cause || "lock"}`);
    pilot(facade, "escaping", "warp", request.srcID ? { src: request.srcID } : undefined);
    const left = shelterHull ? shelterHull(facade) : false;
    if (!left) {
      // The owner could not take it off yet (a fleet hold is being handed
      // off, or no presence draws it): retried on the next watch OF THAT
      // SYSTEM, inside the warning window. The hold alone is not a shelter.
      if (hold) holds.delete(holdKey(characterID, hold.systemID));
      pendingEscapes.set(holdKey(characterID, facade.currentSystemID),
        { characterID, systemID: facade.currentSystemID, cause: request.cause || "lock",
          srcID: toPositiveInt(request.srcID, 0), untilMs: at + WARNING_HOLD_MS });
      return false;
    }
    pendingEscapes.delete(holdKey(characterID, facade.currentSystemID));
    return true;
  }

  // Highsec lock: stop and face the refuge; the hull leaves when pressed
  // (within PREPARE_RADIUS_METERS, pointed, or shot). Low/null leaves at once.
  function prepareFacade(facade, request = {}, nowMs = now()) {
    const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
    const characterID = characterOf(facade);
    if (!characterID || !facade.materialized) return false;
    if (!isLawful(facade.currentSystemID)) return escapeFacade(facade, request, at);
    if (isHeld(characterID, facade.currentSystemID)) return true;
    if (!prepared.has(characterID)) {
      prepared.set(characterID, { srcID: toPositiveInt(request.srcID, 0), sinceMs: at });
      counters.prepares += 1;
      note(facade, "prepare", request.cause || "lock", request.srcID || 0);
      pilot(facade, "alerted", request.cause || "lock", request.srcID ? { src: request.srcID } : undefined);
    }
    return true;
  }

  function unprepareFacade(facade) {
    const characterID = characterOf(facade);
    if (!characterID || !prepared.has(characterID)) return false;
    prepared.delete(characterID);
    pilot(facade, facade.phase, "resume");
    return true;
  }

  // ---- holds: resume when the system empties or the warning window ends -----

  // The hold of one member in one system, released (the hull may be drawn
  // again there). Another system's hold for the same member is untouched.
  function release(characterID, systemID, reason = "resume") {
    const id = toPositiveInt(characterID, 0);
    const key = holdKey(id, systemID);
    const hold = holds.get(key);
    if (!hold) return false;
    holds.delete(key);
    episodes.delete(id);
    pendingEscapes.delete(key);
    counters.resumes += 1;
    const facade = facades.get(hold.flightID) || { flightID: hold.flightID, characterID: id,
      entityID: hold.entityID, currentSystemID: hold.systemID, phase: "duty", corporationID: 0 };
    pilot(facade, facade.phase, reason, undefined, "sheltered");
    if (resumeHull) {
      try { resumeHull(facade); } catch (error) { warnLine(`[CorpDanger] resume ${hold.flightID} failed: ${error.message}`); }
    }
    if (onResume) {
      try { onResume(id); } catch (error) { warnLine(`[CorpDanger] wake ${id} failed: ${error.message}`); }
    }
    return true;
  }

  function releaseSystem(systemID, reason = "playerLeft") {
    const id = toPositiveInt(systemID, 0);
    const at = now();
    let woke = 0;
    for (const hold of [...holds.values()]) {
      if (hold.systemID !== id) continue;
      if (holdAttackersPresent(hold)) {
        // A bystander left; the locker or shooter is still in space there.
        hold.untilMs = Math.max(Number(hold.untilMs) || 0, at + WARNING_HOLD_MS);
        continue;
      }
      if (release(hold.characterID, hold.systemID, reason)) woke += 1;
    }
    return woke;
  }

  // THE "hidden where" query (see the header). A caller names the system it
  // draws or restages in; a call with no system asks nowhere and is false.
  const isHeld = (characterID, systemID) => holds.has(holdKey(characterID, systemID));
  const holdOf = (characterID, systemID) => holds.get(holdKey(characterID, systemID)) || null;

  // ---- the shot read (existing 5 s presence polls) --------------------------

  function markAttackerHostile(characterID, factionID, atMs) {
    const key = `${toPositiveInt(characterID, 0)}:${toPositiveInt(factionID, 0)}`;
    attackerHostile.set(key, Math.max(attackerHostile.get(key) || 0, atMs + hostilityMs));
    if (attackerHostile.size > 4_000) {
      const first = attackerHostile.keys().next().value;
      if (first !== undefined) attackerHostile.delete(first);
    }
  }

  // A hull the controller remembers being shot by, inside the shot grace:
  // the corp's danger is its own memory (no livingUniverseFlightID, so stock
  // hostility marking never fires for these hulls). The first shot of an
  // episode goes to calls.emitAttack once (no call, no filing).
  function checkShots(systemID, scene, flights) {
    const at = now();
    const sNow = sceneNowOf(scene, at);
    for (const facade of flights) {
      const controller = controllerOf(facade.entityID);
      const lastShot = Number(controller && controller.lastAggressedAtMs) || 0;
      if (!(lastShot > 0) || !(sNow - lastShot < SHOT_GRACE_MS)) continue;
      const attackerID = toPositiveInt(controller.lastAggressorID, 0);
      const attacker = attackerID && scene && typeof scene.getEntityByID === "function" ? scene.getEntityByID(attackerID) : null;
      const characterID = toPositiveInt(attacker && attacker.session && attacker.session.characterID, 0) ||
        toPositiveInt(attacker && attacker.pilotCharacterID, 0);
      const held = holds.get(holdKey(facade.characterID, facade.currentSystemID));
      if (held) addHoldAttacker(held, attackerID);
      const dangerID = dangerIDOf(facade.corporationID);
      const episode = episodes.get(facade.characterID);
      const fresh = !episode || sNow - (Number(episode.lastShotAtMs) || 0) >= WARNING_HOLD_MS;
      if (fresh) {
        episodes.set(facade.characterID, { startedAtMs: at, lastShotAtMs: sNow });
      } else {
        episode.lastShotAtMs = sNow;
      }
      if (characterID) {
        markAttackerHostile(characterID, dangerID, at);
        if (fresh && emitAttack) {
          counters.attacks += 1;
          try {
            emitAttack({ factionID: dangerID, systemID: toPositiveInt(systemID, 0),
              attackerCharacterID: characterID, attackerShipTypeID: toPositiveInt(attacker && attacker.typeID, 0) || undefined,
              atMs: at, source: "player" });
          } catch (error) { warnLine(`[CorpDanger] attack feed failed: ${error.message}`); }
        }
      }
      if (!isHeld(facade.characterID, facade.currentSystemID)) {
        // A shot always leaves, in highsec too.
        prepared.delete(facade.characterID);
        escapeFacade(facade, { cause: "shot", srcID: attackerID }, at);
      }
    }
  }

  // Highsec lock that was pressed: the locker is within the prepare radius,
  // the hull is pointed or shot, or the lock never released and the window ended.
  function checkPrepared(systemID, scene) {
    const at = now();
    for (const [characterID, prep] of [...prepared]) {
      const facade = facades.get(`corp:${characterID}`);
      if (!facade || facade.currentSystemID !== toPositiveInt(systemID, 0)) continue;
      const hull = scene && typeof scene.getEntityByID === "function" ? scene.getEntityByID(facade.entityID) : null;
      if (!hull) { prepared.delete(characterID); continue; }
      const locker = prep.srcID && typeof scene.getEntityByID === "function" ? scene.getEntityByID(prep.srcID) : null;
      const point = worker.pointOf(scene, [hull]);
      if ((locker && locker.position && distance(locker.position, hull.position) <= PREPARE_RADIUS_METERS) || point.kind) {
        prepared.delete(characterID);
        escapeFacade(facade, { cause: "lock", srcID: prep.srcID }, at);
        continue;
      }
      if (!locker && at - (Number(prep.sinceMs) || 0) >= WARNING_HOLD_MS) prepared.delete(characterID);
    }
  }

  // One watch of a system, run by the owner presence poll (idle squads, haul
  // view, combat view) for the systems it draws. Cheap: a pass over the
  // system's drawn hulls only while that system is watched.
  //
  // A sheltered hull that warps away disappears from the scene (the engine
  // removes it once its warp lands, npcBehaviorLoop.syncNpcWarpOff): that is
  // the shelter, NOT the end of it. A hold therefore ends only when the player
  // leaves the system or its own WARNING_HOLD_MS window ends -- never because
  // the system drew no hull this poll -- or the miner would be drawn again
  // while the player is still there (RV-73 F1). Holds and pending escapes
  // expire by their own clocks on every watch, wherever the member is drawn.
  function pollSystem(systemID) {
    const id = toPositiveInt(systemID, 0);
    if (!id) return 0;
    const scene = getScene(id);
    if (!scene) return 0;
    const at = now();
    for (const hold of [...holds.values()]) {
      if (hold.attackerIDs.length > 0) {
        // As the faction shelter: while any warning/shooter ship is still in
        // space THERE the hold stays; the moment none is left it ends, and
        // the window is renewed on every watch (its 60 s re-check).
        if (holdAttackersPresent(hold)) {
          hold.untilMs = Math.max(Number(hold.untilMs) || 0, at + WARNING_HOLD_MS);
          continue;
        }
        release(hold.characterID, hold.systemID, "holdOver");
        continue;
      }
      // No source known: the plain 60 s clock ends it.
      if (at >= hold.untilMs) release(hold.characterID, hold.systemID, "holdOver");
    }
    // An escape the owner could not take yet (a pending fleet hold) is
    // retried on every watch OF ITS OWN SYSTEM until it leaves or its window
    // ends; a watch elsewhere never warps the member out of another system.
    for (const [key, pending] of [...pendingEscapes]) {
      if (at >= pending.untilMs) { pendingEscapes.delete(key); continue; }
      if (pending.systemID !== id) continue;
      const facade = facades.get(`corp:${pending.characterID}`);
      if (!facade || facade.currentSystemID !== id) continue;
      escapeFacade(facade, { cause: pending.cause, srcID: pending.srcID }, at);
    }
    const watched = scene.sessions instanceof Map && scene.sessions.size > 0;
    if (!watched) {
      releaseSystem(id, "playerLeft");
      return 0;
    }
    const flights = scanSystem(id);
    // No hull drawn (the sheltered one warped off, or the presence is off):
    // the hold stays. Nothing more to watch in this system.
    if (!flights.length) return 0;
    checkShots(id, scene, flights);
    checkPrepared(id, scene);
    return flights.length;
  }

  // ---- the virtual reads (danger map) --------------------------------------

  // The ids a corp reads reds under: its own synthetic id and the faction it
  // is aligned to (read-only; reds are never written for the faction).
  function dangerFactionIDsOf(corporationID) {
    const own = dangerIDOf(corporationID);
    const aligned = alignedFactionOf(corporationID);
    return aligned > 0 && aligned !== own ? [own, aligned] : [own];
  }

  function isRedFor(corporationID, systemID, nowMs = now()) {
    const map = mapOf();
    const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
    for (const factionID of dangerFactionIDsOf(corporationID)) {
      if (map.isRed(factionID, toPositiveInt(systemID, 0), at)) return true;
    }
    return false;
  }

  const isBlocked = (systemID, nowMs = now()) => mapOf().isBlocked(toPositiveInt(systemID, 0)) === true;

  // The off-grid mining pick (design gap 3): skip red and blocked systems;
  // every allowed system red -> wait until the earliest expiry (or the 2 h
  // all-red cap); all red past ALL_RED_MINE_MS -> the least-recently-attacked.
  // Returns { mode: "go", systemID } | { mode: "wait", untilMs }
  //       | { mode: "allRedMine", systemID } | { mode: "none" }.
  function pickMining({ corporationID, candidates, nowMs = now() } = {}) {
    const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : now();
    const corporation = toPositiveInt(corporationID, 0);
    const listed = [...new Set((Array.isArray(candidates) ? candidates : []).map((id) => toPositiveInt(id, 0)).filter(Boolean))];
    if (!corporation || !listed.length) return { mode: "none" };
    const map = mapOf();
    const open = listed.filter((systemID) => !map.isBlocked(systemID));
    if (!open.length) return { mode: "wait", untilMs: at + dangerMapLib.BLOCKED_RECHECK_MS, blocked: true };
    const factions = dangerFactionIDsOf(corporation);
    const redUntil = (systemID) => {
      let until = 0;
      for (const factionID of factions) {
        const row = Number(map.redUntil(factionID, systemID, at)) || 0;
        if (row > until) until = row;
      }
      return until;
    };
    const green = open.filter((systemID) => redUntil(systemID) === 0);
    if (green.length) return { mode: "go", systemID: green[0] };
    // Every open system red for at least one of the corp's ids: when every one
    // of them has been red continuously for ALL_RED_MINE_MS, mine the
    // least-recently-attacked of them; else wait for the earliest expiry. The
    // map's own allRedSince gives the span start (a mixed own/aligned all-red
    // is conservative: it waits for the next expiry, never mines early).
    const allSince = Math.max(...factions.map((factionID) => Number(map.allRedSince(factionID, open, at)) || 0));
    if (!(allSince > 0)) return { mode: "wait", untilMs: at + dangerMapLib.SWEEP_MS };
    if (allSince > 0 && at - allSince >= dangerMapLib.ALL_RED_MINE_MS) {
      let pick = open[0];
      let oldest = Infinity;
      for (const systemID of open) {
        let last = Infinity;
        for (const factionID of factions) {
          const row = Number(map.lastAttackMs(factionID, systemID, at)) || 0;
          if (row > 0 && row < last) last = row;
        }
        if (last < oldest) { oldest = last; pick = systemID; }
      }
      return { mode: "allRedMine", systemID: pick };
    }
    let soonest = Infinity;
    for (const systemID of open) soonest = Math.min(soonest, redUntil(systemID) || Infinity);
    const capAt = allSince > 0 ? allSince + dangerMapLib.ALL_RED_MINE_MS : Infinity;
    return { mode: "wait", untilMs: Math.max(Math.min(soonest, capAt), at + dangerMapLib.SWEEP_MS) };
  }

  // ---- wiring ---------------------------------------------------------------

  // The npcTargeted event carries the live entities, not a system: the
  // player's session knows the scene it locked in. Declared below are the
  // other two sources (the entity itself, then the composition root's map).
  function eventSystemID(target, source) {
    return toPositiveInt(source && source.session && source.session._space && source.session._space.systemID, 0) ||
      toPositiveInt(target && (target.systemID || target.solarSystemID), 0) ||
      (typeof deps.systemOfEntity === "function" ? toPositiveInt(deps.systemOfEntity(target && target.itemID), 0) : 0);
  }

  // A lock on a member hull is not an LU flight lock (no livingUniverseFlightID):
  // the module holds the facade and asks the warnings instance itself. The raw
  // event still reaches warnings.attach()'s own onLock, which returns at its
  // first line (no livingUniverseFlightID), so nothing is handled twice.
  function onNpcTargeted(target, source, nowMs) {
    if (!target || !DANGER_OPERATOR_KINDS.has(target.operatorKind)) return;
    // A lock by the corp's OWN member is not danger (MA decision 7 Dec; the
    // same membership test landing/local use: isMember by corporationID).
    const corporationID = toPositiveInt(target.corporationID, 0);
    if (corporationID > 0 && toPositiveInt(source && source.corporationID, 0) === corporationID) return;
    const facade = ensureFacade(target, eventSystemID(target, source));
    if (!facade) return;
    counters.locks += 1;
    warnings.onLock({ livingUniverseFlightID: facade.flightID, npcRole: facade.npcRole, itemID: facade.entityID },
      source, nowMs);
  }

  function onNpcUntargeted(target, source) {
    if (!target || !DANGER_OPERATOR_KINDS.has(target.operatorKind)) return;
    const characterID = toPositiveInt(target.npcPilotCharacterID, 0);
    if (!characterID) return;
    const facade = facades.get(`corp:${characterID}`);
    if (!facade) return;
    warnings.onUnlock({ livingUniverseFlightID: facade.flightID, itemID: facade.entityID }, source);
  }

  const warnings = createWorkerWarnings({
    on: (name, fn) => on(name, fn),
    onAttack: typeof deps.onAttack === "function" ? (fn) => deps.onAttack(fn) : undefined,
    flightByID: (flightID) => facades.get(String(flightID)) || null,
    listFlights,
    leadHull,
    isLawful,
    factionOf,
    isHostile,
    isMember,
    onGrid: (ship, hull) => sameGrid(ship && ship.position, hull && hull.position),
    supportShipID: () => 0,
    escape: (facade, request, nowMs) => escapeFacade(facade, request, nowMs),
    prepare: (facade, request, nowMs) => prepareFacade(facade, request, nowMs),
    unprepare: (facade, nowMs) => unprepareFacade(facade),
    log: (fields) => pilotFields(fields),
    simNow: () => now(),
    wallNow: () => now(),
    activeFight: () => false,
    hostileOnGrid: () => false,
  });

  function attach() {
    if (detach.length) return;
    warnings.attach();
    detach.push(on("npcTargeted", onNpcTargeted));
    detach.push(on("npcUntargeted", onNpcUntargeted));
    detach.push(on("playerLeftSystem", (_ship, systemID) => releaseSystem(toPositiveInt(systemID, 0), "playerLeft")));
  }

  function shutdown() {
    for (const off of detach.splice(0)) {
      try { if (typeof off === "function") off(); } catch (_) { /* already gone */ }
    }
    warnings.shutdown();
    facades.clear();
    bySystem.clear();
    holds.clear();
    prepared.clear();
    episodes.clear();
    pendingEscapes.clear();
    attackerHostile.clear();
  }

  return Object.freeze({
    attach,
    shutdown,
    pollSystem,
    scanSystem,
    listFlights,
    escapeFacade,
    prepareFacade,
    unprepareFacade,
    release,
    releaseSystem,
    isHeld,
    holdOf,
    isRedFor,
    isBlocked,
    isHostile,
    pickMining,
    dangerFactionIDsOf,
    dangerIDOf,
    alignedFactionOf,
    setHullHooks(hooks = {}) {
      if (typeof hooks.shelterHull === "function") shelterHull = hooks.shelterHull;
      if (typeof hooks.resumeHull === "function") resumeHull = hooks.resumeHull;
      if (typeof hooks.onResume === "function") onResume = hooks.onResume;
    },
    facadeOf: (characterID) => facades.get(`corp:${toPositiveInt(characterID, 0)}`) || null,
    counters,
    sizes: () => ({ facades: facades.size, systems: bySystem.size, holds: holds.size,
      prepared: prepared.size, episodes: episodes.size, pending: pendingEscapes.size,
      attackers: attackerHostile.size }),
    _warnings: warnings,
  });
}

module.exports = {
  CORP_DANGER_FACTION_BASE, DANGER_OPERATOR_KINDS, createPlayerCorpDanger,
};
