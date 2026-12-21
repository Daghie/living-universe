"use strict";

// Op squads on grid. While somebody is in an op's staging system, its staged
// members fly there as real hulls: one managed mining fleet per batch, spawned
// through the same mining engine that flies hired crews
// (miningNpcOperations.spawnManagedIndustrialMiningCrew), under the operator
// kind "player_corp_op" and the op's ID instead of a contract. Each hull is
// the member itself: its character ID, corporation and actor, its active
// hull, and that rung's fit.
//
// The engine flies them: miners lock rocks and fill jetcans, haulers tractor
// the cans and deliver. Deliveries come here instead of LU stock (the fleet's
// onOreDelivered sink) and are credited to the op. When the system empties,
// the op recalls, or the squad moves belt, every hold is delivered the same
// way, every jetcan is emptied into the op, and the hulls go: the op mines
// on virtually (playerCorpOps.js) until somebody is back.
//
// Hull rungs become NPC profiles and loadouts through a runtime row source
// in the NPC catalog registry, built from the career doctrines. Haulers fly
// an op variant of their rung with a tractor beam where the hull takes one,
// because a hauler collects jetcans with it.
//
// A poll every POLL_MS runs only while an op is called: it materializes for
// an observer, virtualizes when the observer leaves, flushes delivered ore to
// the op row, and records a hull that vanished from the scene as lost.

const OPERATOR_KIND = "player_corp_op";
// b33 mining in view: a member's everyday mining, flown on grid while somebody
// is in its system. Idle squads are op-shaped records from deps.idle.
const IDLE_OPERATOR_KIND = "player_corp_idle";
const MAX_IDLE_HULLS = 50;
const PROFILE_PREFIX = "player_corp_member_";
const ROW_SOURCE_KEY = "playerCorpMemberHulls";
const POLL_MS = 5 * 1000;
const FLEET_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FLEET = 25;
const SPAWN_RETRY_MS = 30 * 1000;
const RESERVATION_PRIORITY = 40;
const TRACTOR_BEAM = "Small Tractor Beam I";

const { claimMemberWreck, wreckOf } = require("./salvage/memberWrecks");

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createOpSquads(deps = {}) {
  const { ladders, miningOps, getScene } = deps;
  for (const [name, value] of Object.entries({ ladders, miningOps, getScene })) {
    if (!value) throw new TypeError(`createOpSquads requires ${name}`);
  }
  const doctrineAuthoring = deps.doctrineAuthoring || null;
  const registry = deps.registry || null;
  const physicalBudget = deps.physicalBudget || null;
  const getCorporationRecord = typeof deps.getCorporationRecord === "function" ? deps.getCorporationRecord : () => null;
  const recordLoss = typeof deps.recordLoss === "function" ? deps.recordLoss : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const setRepeating = deps.setRepeating || ((fn, ms) => {
    const handle = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpOpSquads", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearRepeating = deps.clearRepeating || ((handle) => clearInterval(handle));
  const log = deps.log || null;
  // idle: { enabled(), listIdleOps(), creditOre(corporationID, opID,
  // byCharacter), markLost?(corporationID, opID, characterID) }. The ore of an
  // idle squad is credited to the member's corp window, never to an op.
  const idle = deps.idle || null;
  // Danger seam (73, playerCorpDanger): a sheltered member's idle hulls are
  // gone on purpose until the hold lifts, and a held member is not restaged.
  // The hold is per member + system (the one "hidden where" query): only the
  // system the member fled from skips it; another system flies it normally.
  const danger = deps.danger && typeof deps.danger.isHeld === "function" ? deps.danger : null;
  const isHeld = (characterID, systemID) => Boolean(danger) &&
    danger.isHeld(toPositiveInt(characterID, 0), toPositiveInt(systemID, 0)) === true;
  // A manual warp-off order for an idle hull (the same npc order the haul view
  // leaves by); absent in tests without the npc service.
  const npc = deps.npc || null;
  const idleEnabled = () => Boolean(idle && typeof idle.listIdleOps === "function" && (typeof idle.enabled !== "function" || idle.enabled()));
  function listIdle() {
    if (!idleEnabled()) return [];
    return (idle.listIdleOps() || []).map((op) => ({ ...op, idle: true }));
  }
  const isIdleID = (opID) => String(opID).includes("-idle-");
  const kindOfOp = (op) => (op && (op.idle || isIdleID(op.opID)) ? IDLE_OPERATOR_KIND : OPERATOR_KIND);
  function idleHullCount() {
    let count = 0;
    for (const [opID, state] of live) {
      if (!isIdleID(opID)) continue;
      for (const fleet of state.fleets) count += fleet.characterByEntity.size;
    }
    return count;
  }
  // memberWrecks: { claim(...) } (lib/salvage/memberWrecks): a lost hull's
  // wreck back to the member and the corp.
  const memberWrecks = deps.memberWrecks || null;
  // combat hulls only, passed on to the combat squads
  // (lib/careers/memberFlightSkills). Mining hulls fly the authored skills:
  // luFleetCore's mining yield ignores entity.skillMap.
  const flightSkills = deps.flightSkills || null;
  let ops = deps.ops || null;
  // G1 (pt1-rally): ONE hull per pilot at an op grid. When this module spawns a member's squad hull, the hull the
  // member's corp flight already drew there is taken off first (flownHull.take; no loss, the flight is not killed).
  // Playtest-2 D F2: { materialize(scene, systemID, siteID) -> true | false | null } stands an ore anomaly's rocks
  // up in the scene (the hirelings' own step); null: the id is not an anomaly (a belt), false: it could not be.
  const oreSite = deps.oreSite && typeof deps.oreSite.materialize === "function" ? deps.oreSite : null;
  const flownHull = deps.flownHull && typeof deps.flownHull.take === "function" ? deps.flownHull : null;
  // F2: the live pose of the member's drawn flown hull in this scene (null when none), and the hand-back on stand-down.
  const flownPose = (scene, characterID) => {
    if (!flownHull || typeof flownHull.entityID !== "function") return null;
    try {
      const entityID = toPositiveInt(flownHull.entityID(toPositiveInt(characterID, 0)), 0);
      const entity = entityID && scene && scene.getEntityByID(entityID);
      return entity && entity.position ? poseOf(entity) : null;
    } catch (_) { return null; }
  };
  const poseOf = (entity) => ({
    position: { x: entity.position.x, y: entity.position.y, z: entity.position.z },
    ...(entity.direction ? { direction: { x: entity.direction.x, y: entity.direction.y, z: entity.direction.z } } : {}),
  });
  const handBackFlown = (characterID, pose) => {
    if (!flownHull || typeof flownHull.handBack !== "function" || !pose) return false;
    try { return flownHull.handBack(toPositiveInt(characterID, 0), pose) === true; } catch (_) { return false; }
  };
  const takeFlownHull = (characterID) => {
    if (!flownHull) return false;
    try { return flownHull.take(toPositiveInt(characterID, 0)) === true; } catch (_) { return false; }
  };
  // Fleet ops and roams fly through the combat squads
  // (playerCorpCombatSquads.js), built with this module's profileFor.
  // flightSkills goes to the combat squads.
  const combat = typeof deps.createCombat === "function" ? deps.createCombat({ profileFor, flightSkills, takeFlownHull }) : null;
  const isCombat = (op) => Boolean(combat && op && op.type && op.type !== "mining");

  // opID -> { opID, corporationID, systemID, beltID, fleets: [{ fleetID,
  // reservationID, entityByCharacter: Map, characterByEntity: Map }],
  // nextSpawnAtMs, lastError }
  const live = new Map();
  // opID -> { [characterID]: { [typeID]: units } } delivered, not yet on the row.
  const delivered = new Map();
  // Item 23: the characters (real capsuleers, not squad members) whose own jettisoned
  // cans the op's haulers carried, per op: their ore is credited to them as contributors.
  const contributors = new Map();
  // foreignCans: { ownerOf(entity, corporationID) -> characterID|0, isOre(typeID), returnOre(characterID, lines) }
  // from the wiring; absent = op haulers collect their own cans only.
  const foreignCans = deps.foreignCans && typeof deps.foreignCans.ownerOf === "function" &&
    typeof deps.foreignCans.isOre === "function" ? deps.foreignCans : null;
  let poller = null;
  // ladders are per corp (each rung flies the corp's own saved
  // fit), so the rows are too: corporationID -> { profiles, loadouts, byHull }.
  const rowsByCorp = new Map();
  let sourceRegistered = false;
  let reservationSerial = 0;

  // ---- profiles ----

  // the industrialist's hulls are the haulers now.
  function hauls(careerRole) {
    return careerRole === "hauler" || careerRole === "industrialist";
  }

  function managedRoleOf(careerRole) {
    if (careerRole === "miner") return "miner";
    if (hauls(careerRole)) return "hauler";
    return "combat";
  }

  // The op fit of a hauler rung: its own fit plus a tractor beam, when the
  // hull takes one. Anything else flies its rung's doctrine as it is.
  function opDoctrineFor(entry) {
    const { doctrine, careerRole } = entry;
    if (!hauls(careerRole) || !doctrineAuthoring) return doctrine;
    try {
      return doctrineAuthoring.defineDoctrine({
        doctrineID: `${doctrine.doctrineID}_op`,
        role: doctrine.role,
        equipmentBand: doctrine.equipmentBand || "standard",
        hull: doctrine.hullName,
        modules: [...namedModules(doctrine), TRACTOR_BEAM],
      });
    } catch (error) {
      if (log) log.info(`[PlayerCorpOps] ${doctrine.hullName} flies ops without a tractor beam: ${error.message}`);
      return doctrine;
    }
  }

  // Module names for re-authoring a fit by name.
  function namedModules(doctrine) {
    const out = [];
    for (const module of doctrine.modules || []) {
      const name = doctrineAuthoring.itemNameByTypeID
        ? doctrineAuthoring.itemNameByTypeID(module.typeID)
        : null;
      if (!name) throw new Error(`no name for module ${module.typeID}`);
      out.push(`${name} x${Math.max(1, Math.trunc(Number(module.quantity) || 1))}`);
    }
    return out;
  }

  function buildRows(corporationID) {
    const profiles = [];
    const loadouts = [];
    const byHull = new Map();
    for (const entry of ladders.listHullDoctrines(corporationID)) {
      const doctrine = opDoctrineFor(entry);
      const profileID = `${PROFILE_PREFIX}${entry.doctrine.doctrineID}`;
      const loadoutID = `${profileID}_loadout`;
      const miningRole = managedRoleOf(entry.careerRole);
      profiles.push({
        profileID,
        name: `Corporation Member ${doctrine.hullName}`,
        description: "A player corporation member's own hull, flying an op.",
        aliases: [],
        entityType: "npc",
        shipTypeID: doctrine.shipTypeID,
        presentationTypeID: doctrine.shipTypeID,
        presentationName: doctrine.hullName,
        corporationID: 1000129,
        allianceID: 0,
        factionID: 500014,
        // npc_mining_response_fleet auto-aggresses players and flies home when
        // idle: hired escorts survive it only because their escort fleet's
        // tick overrides it, and an op's mining fleet has none.
        behaviorProfileID: "npc_passive_idle",
        loadoutID,
        lootTableID: "parity_diamond_entities_pending_loot",
        shipNameTemplate: doctrine.hullName,
        securityStatus: 0,
        // A member's own hull is no rat: without bountyAuthored the zero reads
        // as unset, gets a hull-size bounty, and the crew spawner refuses it.
        bounty: 0,
        bountyAuthored: true,
        spawnDistanceMeters: miningRole === "hauler" ? 16_000 : 12_000,
        preferredTargetMode: "invoker",
        miningRole,
        hostileResponseThreshold: -5,
        friendlyResponseThreshold: 5,
      });
      loadouts.push({
        loadoutID,
        name: profileID,
        modules: JSON.parse(JSON.stringify(doctrine.modules || [])),
        charges: JSON.parse(JSON.stringify(doctrine.charges || [])),
        droneBay: JSON.parse(JSON.stringify(doctrine.droneBay || [])),
        defenseFlights: JSON.parse(JSON.stringify(doctrine.defenseFlights || [])),
        governance: {
          enabled: true,
          doctrineID: doctrine.doctrineID,
          doctrineRevision: 1,
          role: doctrine.role,
          equipmentBand: doctrine.equipmentBand || "standard",
          validationProfile: "player_corp_member_v1",
          strictFitValidation: true,
          procurementPolicy: "player_corp_member",
          recoverabilityPolicyID: "player_corp_member_v1",
          fittedModuleDropChance: 0,
          cargoSurvivalChance: 0.5,
          pilotSkills: JSON.parse(JSON.stringify(doctrine.pilotSkills || [])),
          // Read by the FC supervisor on combat ops (a logi hull reps).
          ...(doctrine.fleetRole ? { fleetRole: doctrine.fleetRole } : {}),
          ...(doctrine.engagementRangeMeters ? { engagementRangeMeters: doctrine.engagementRangeMeters } : {}),
        },
      });
      byHull.set(toPositiveInt(entry.doctrine.shipTypeID, 0), { profileID, miningRole });
    }
    return { profiles, loadouts, byHull };
  }

  // one row source for every corp's rows. Registering it again
  // bumps the registry's revision, so npcData re-reads the rows.
  function publishRows() {
    if (!registry || typeof registry.registerRuntimeNpcRowSource !== "function") return { success: true };
    const all = [...rowsByCorp.values()];
    const registered = registry.registerRuntimeNpcRowSource({
      key: ROW_SOURCE_KEY,
      getRows: (tableName) => (tableName === "npcProfiles"
        ? all.flatMap((rows) => rows.profiles)
        : tableName === "npcLoadouts" ? all.flatMap((rows) => rows.loadouts) : []),
    });
    if (!registered || registered.success !== true) return registered || { success: false, errorMsg: "NPC_ROW_SOURCE_INVALID" };
    sourceRegistered = true;
    return { success: true };
  }

  // A corp's member hull rows, built and published on first use.
  function rowsFor(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID || !ladders.isAvailable()) return null;
    if (rowsByCorp.has(corpID)) return rowsByCorp.get(corpID);
    const rows = buildRows(corpID);
    rowsByCorp.set(corpID, rows);
    const published = publishRows();
    if (!published.success && log) log.warn(`[PlayerCorpOps] member hull rows not registered: ${published.errorMsg}`);
    return rows;
  }

  // A corp's fittings changed: its rows are rebuilt on next use.
  if (typeof ladders.onChange === "function") {
    ladders.onChange((corporationID) => {
      if (rowsByCorp.delete(toPositiveInt(corporationID, 0))) publishRows();
    });
  }

  // Registers the member hull rows of every corp with a called op.
  // Idempotent.
  function registerProfiles() {
    if (!ladders.isAvailable()) return { success: false, errorMsg: "PLAYER_CORP_LADDERS_UNAVAILABLE" };
    const called = ops && typeof ops.listCalledOps === "function" ? ops.listCalledOps() : [];
    for (const op of called) rowsFor(op && op.corporationID);
    if (!sourceRegistered) {
      const published = publishRows();
      if (!published.success) return published;
    }
    let profiles = 0;
    for (const rows of rowsByCorp.values()) profiles += rows.byHull.size;
    return { success: true, data: { profiles } };
  }

  // { profileID, miningRole } of a member hull type in a corp, or null.
  function profileFor(shipTypeID, corporationID) {
    const rows = rowsFor(corporationID);
    return (rows && rows.byHull.get(toPositiveInt(shipTypeID, 0))) || null;
  }

  // ---- materializing ----

  function observed(scene) {
    return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  }

  function stateOf(opID) {
    return live.get(opID) || null;
  }

  function boundCharacters(state) {
    const out = new Set();
    for (const fleet of state ? state.fleets : []) for (const id of fleet.entityByCharacter.keys()) out.add(id);
    return out;
  }

  // Diagnostics (rally batch 1b): one INFO line per op, pilot and reason, never per poll.
  const notedOnce = new Set();
  function noteOnce(key, text) {
    if (!log || notedOnce.has(key)) return;
    notedOnce.add(key);
    log.info(text);
  }

  function rosterFor(op, attendees) {
    const corporation = getCorporationRecord(op.corporationID) || {};
    const roster = [];
    for (const attendee of attendees) {
      const hull = profileFor(attendee.shipTypeID, op.corporationID);
      if (!hull) {
        noteOnce(`${op.opID}:${attendee.characterID}:profile`,
          `[PlayerCorpOps] ${op.opID} roster dropout: ${attendee.characterID} (ship type ${attendee.shipTypeID} has no hull profile), not spawned`);
        continue;
      }
      const needsIssuedMiningFit = hull.miningRole === "miner" && attendee.issuedHullItemID;
      const issuedMiner = needsIssuedMiningFit ? deps.readIssuedMiningFit?.(op, attendee) : null;
      if (needsIssuedMiningFit && !issuedMiner) return null;
      // No livingUniverseActorID: a hull with one belongs to capsuleer
      // recovery, which refuses to remove it without its own owner (so a
      // stand-down left every hull behind) and needs its outcome to kill it.
      // This op books the member's losses itself.
      roster.push({
        memberID: String(attendee.characterID),
        // The engine refuses a role its profile does not declare, so the
        // hull decides; an overridden slot only regroups the member's squad.
        role: hull.miningRole,
        profileID: hull.profileID,
        ...(issuedMiner ? { issuedMiner } : {}),
        pilotIdentity: {
          characterID: toPositiveInt(attendee.characterID, 0),
          characterName: attendee.name,
          corporationID: toPositiveInt(op.corporationID, 0),
          allianceID: toPositiveInt(corporation.allianceID, 0),
          warFactionID: 0,
        },
      });
    }
    return roster;
  }

  // Spawns the staged members who are not on grid yet, as one fleet. A batch
  // needs a miner (the engine's rule for a mining fleet).
  function materialize(op, scene, nowMs, paidRecovery = null) {
    let state = stateOf(op.opID);
    const beltID = currentBelt(op);
    // Waiting for the CEO's order: nobody to fly.
    if (!beltID) return null;
    if (state && state.beltID !== beltID) {
      const moved = virtualize(op, "moved belt");
      if (moved.pending) return null;
      keepForFlush(op.opID, moved.byCharacter);
      state = null;
    }
    if (state && state.nextSpawnAtMs > nowMs) return null;
    const bound = boundCharacters(state);
    // A member sheltering from danger in THIS system does not fly here until
    // its hold lifts (playerCorpDanger); it stays staged and comes back on a
    // later poll. A hold in another system never keeps it off this op.
    for (const attendee of Object.values(op.attendees || {})) {
      if (attendee.state !== "staged" || bound.has(toPositiveInt(attendee.characterID, 0))) continue;
      if (isHeld(attendee.characterID, op.staging.solarSystemID)) {
        noteOnce(`${op.opID}:${attendee.characterID}:held`, `[PlayerCorpOps] ${op.opID} staged ${attendee.characterID} not spawned: sheltering from danger in this system`);
      } else if (paidRecovery && !paidRecovery.has(attendee.characterID)) {
        noteOnce(`${op.opID}:${attendee.characterID}:recovery`, `[PlayerCorpOps] ${op.opID} staged ${attendee.characterID} not spawned: not part of the paid-mining recovery`);
      }
    }
    const waiting = Object.values(op.attendees || {})
      .filter((attendee) => attendee.state === "staged" && !bound.has(toPositiveInt(attendee.characterID, 0)) &&
        !isHeld(attendee.characterID, op.staging.solarSystemID) && (!paidRecovery || paidRecovery.has(attendee.characterID)))
      .slice(0, op.idle ? Math.max(0, Math.min(MAX_FLEET, MAX_IDLE_HULLS - idleHullCount())) : MAX_FLEET);
    if (waiting.length === 0) return null;
    const roster = rosterFor(op, waiting);
    if (!roster) return remember(op, beltID, nowMs, "PLAYER_CORP_MINER_ISSUED_HULL_PENDING");
    if (paidRecovery && roster.length !== paidRecovery.size) return remember(op, beltID, nowMs, "PAID_MINING_ROSTER_CHANGED");
    if (!roster.some((member) => member.role === "miner")) {
      if (!state || state.fleets.length === 0) return null;
      // A late hauler or escort cannot fly a fleet of its own, so the op
      // comes off grid with its ore and back as one batch.
      const rebatch = virtualize(op, "rebatch");
      if (rebatch.pending) return null;
      keepForFlush(op.opID, rebatch.byCharacter);
      return materialize(op, scene, nowMs);
    }
    // P8: an ordered ore site that expired is no place to stand: the op moves to another site (or home) first.
    const siteCheck = checkSiteExpired(op, scene, beltID);
    if (siteCheck) return remember(op, beltID, nowMs, siteCheck);
    if (oreSite && oreSite.materialize(scene, toPositiveInt(op.staging.solarSystemID, 0), beltID) === false) {
      return remember(op, beltID, nowMs, "ORE_SITE_NOT_MATERIALIZED");
    }
    const center = scene.getEntityByID(beltID);
    if (!center || !center.position) return remember(op, beltID, nowMs, "STAGING_BELT_NOT_IN_SCENE");
    // The squad hull replaces the flown one (G1); taken only when the spawn is really about to run.
    const takeFlownForRoster = () => { for (const member of roster) takeFlownHull(member.memberID); };
    // F2: the squad hull is spawned AT the flown hull's pose (no warp-in); the flown hull is taken after the spawn.
    const takeoverPoses = new Map();
    for (const member of roster) {
      const pose = flownPose(scene, member.memberID);
      if (pose) takeoverPoses.set(toPositiveInt(member.memberID, 0), pose);
    }
    const kind = kindOfOp(op);
    const reservationID = `${kind}:${op.opID}:${(reservationSerial += 1)}`;
    if (physicalBudget) {
      const reserved = physicalBudget.reserve({
        reservationID,
        ownerKind: kind,
        ownerID: op.opID,
        systemID: op.staging.solarSystemID,
        shipCount: roster.length,
        priority: RESERVATION_PRIORITY,
      });
      if (!reserved || reserved.success !== true) return remember(op, beltID, nowMs, `PHYSICAL_BUDGET_${reserved && reserved.reason}`);
    }
    const spawned = miningOps.spawnManagedIndustrialMiningCrew(scene, {
      operatorKind: kind,
      operatorID: op.opID,
      fleetKind: "mining",
      source: kind,
      targetShipID: beltID,
      centerTarget: center,
      roster,
      paidRecovery,
      takeoverPoses,
      cargoOwnerID: toPositiveInt(op.corporationID, 0),
      cargoCorporationID: toPositiveInt(op.corporationID, 0),
      cargoTransient: false,
      // Who the crew answers to: with that pilot's own ship on grid it holds
      // the belt against a rat it only sees (resolveManagedCrewGuardian).
      createdByCharacterID: toPositiveInt((getCorporationRecord(op.corporationID) || {}).ceoID, 0) ||
        toPositiveInt(op.createdBy, 0),
      departureStationIDs: [],
      onGridSupport: true,
      expiresAtMs: nowMs + FLEET_LIFETIME_MS,
      onOreDelivered: (delivery) => onDelivered(op.opID, delivery),
      ...(foreignCans && kind === OPERATOR_KIND ? {
        foreignCanOwner: (entity) => foreignCans.ownerOf(entity, toPositiveInt(op.corporationID, 0)),
        foreignCanIsOre: (typeID) => foreignCans.isOre(typeID),
      } : {}),
    });
    if (!spawned || spawned.success !== true) {
      if (physicalBudget) physicalBudget.release(reservationID);
      return remember(op, beltID, nowMs, spawned && spawned.errorMsg || "SPAWN_FAILED");
    }
    const fleet = {
      fleetID: toPositiveInt(spawned.data.fleetRecord && spawned.data.fleetRecord.fleetID, 0),
      reservationID,
      entityByCharacter: new Map(),
      characterByEntity: new Map(),
      ownerByEntity: new Map(), // also the hulls that died: their jetcans are still the ore of their miners
      roleByEntity: new Map(),
    };
    for (const binding of spawned.data.memberBindings || []) {
      const characterID = toPositiveInt(binding.memberID, 0);
      const entityID = toPositiveInt(binding.entityID, 0);
      if (!characterID || !entityID) continue;
      fleet.entityByCharacter.set(characterID, entityID);
      fleet.characterByEntity.set(entityID, characterID);
      fleet.ownerByEntity.set(entityID, characterID);
      fleet.roleByEntity.set(entityID, binding.role);
    }
    state = state || { opID: op.opID, corporationID: op.corporationID, systemID: op.staging.solarSystemID, beltID, fleets: [], nextSpawnAtMs: 0, lastError: null };
    state.fleets.push(fleet);
    if (paidRecovery) state.draining = "nobody watching";
    state.lastError = null;
    live.set(op.opID, state);
    takeFlownForRoster();   // after a successful spawn: a failed spawn leaves the flown hull as it is (no flicker)
    if (log) log.info(`[PlayerCorpOps] ${op.opID} on grid: ${fleet.entityByCharacter.size} hull(s) at belt ${beltID} (fleet ${fleet.fleetID}) characters=${[...fleet.entityByCharacter.keys()].join(",")}`);
    // Squad orders given while virtual apply to the new hulls.
    reapplyOrders(op, fleet);
    return fleet;
  }

  // P8 / LU 1.0.1 B2: the op's ore site is gone (strict read, ops.siteExpired). The op then moves to another site or
  // home through its own order path; the next poll drains the live hulls (ore handed to the op) before they leave.
  // null = the site is fine (or the op has no check); else the reason string.
  function checkSiteExpired(op, scene, beltID) {
    if (op.idle || !ops || typeof ops.siteExpired !== "function") return null;
    const stale = scene.getEntityByID(beltID);
    const gone = ops.siteExpired({
      corporationID: op.corporationID, opID: op.opID, beltID,
      ...(stale && stale.position ? { position: { x: stale.position.x, y: stale.position.y, z: stale.position.z } } : {}),
    });
    if (gone && gone.success === false) return `SITE_EXPIRED_${gone.errorMsg}`;
    if (gone && gone.data && gone.data.expired) return "SITE_EXPIRED";
    return null;
  }

  function remember(op, beltID, nowMs, errorMsg) {
    const state = stateOf(op.opID) || { opID: op.opID, corporationID: op.corporationID, systemID: op.staging.solarSystemID, beltID, fleets: [] };
    state.nextSpawnAtMs = nowMs + SPAWN_RETRY_MS;
    if (state.lastError !== errorMsg && log) log.warn(`[PlayerCorpOps] ${op.opID} could not materialize: ${errorMsg}`);
    state.lastError = errorMsg;
    live.set(op.opID, state);
    return null;
  }

  function currentBelt(op) {
    // A called op's hulls fly only on the CEO's go order, a mine order with a
    // belt; until then the squad waits at the rally point and nobody spawns.
    // An idle squad has no order: it mines the belt it is posted at.
    const miner = op.squads && op.squads.miner;
    const order = miner && miner.order;
    if (!op.idle && (!order || order.kind !== "mine")) return 0;
    return toPositiveInt(order && order.beltID, 0) || toPositiveInt(op.staging.beltID, 0);
  }

  function owner(op) {
    return { operatorKind: kindOfOp(op), operatorID: op.opID };
  }

  // Every hold delivered and every jetcan emptied into the op's buffer, then
  // the hulls removed and the ships released from the budget.
  function virtualize(op, why) {
    const state = stateOf(op.opID);
    if (!state) return { byCharacter: {} };
    const scene = getScene(state.systemID);
    // Idle presence retains its synchronous generic-body/window contract.
    // The paid issued-hull drain and durable op cursor belong only to a
    // real called operation, never to a synthetic idle group.
    const calledOp = kindOfOp(op) === OPERATOR_KIND;
    if (calledOp && why !== "server stopping" && why !== "op over" && typeof miningOps.requestManagedMiningFleetHandoff === "function") {
      state.draining = why;
      let pending = false;
      for (const fleet of state.fleets) {
        const ready = miningOps.requestManagedMiningFleetHandoff(scene, fleet.fleetID, owner(op));
        if (ready?.success !== true || ready.data?.pending) pending = true;
      }
      if (pending) return { byCharacter: {}, pending: true };
    }
    for (const fleet of state.fleets) {
      if (typeof miningOps.collectManagedFleetOre === "function") {
        const collected = miningOps.collectManagedFleetOre(scene, fleet.fleetID, { ...owner(op), nowMs: now(), trigger: "player_corp_op_recall" });
        if (collected?.pending) return { byCharacter: {}, pending: true };
        for (const jetcan of collected && collected.success && collected.data ? collected.data.jetcans || [] : []) {
          const characterID = fleet.ownerByEntity.get(toPositiveInt(jetcan.minerEntityID, 0)) || 0;
          credit(op.opID, characterID, jetcan.lines);
        }
      }
    }
    if (calledOp && why === "nobody watching" && ops?.completeMiningObservationHandoff) {
      // Every fleet is paid-idle and its ore is accepted. Keep the exact
      // boundary and the live reservation until the virtual cursor is saved.
      state.virtualBoundaryAtMs ??= now();
      const sealed = ops.completeMiningObservationHandoff(op.corporationID, op.opID, state.virtualBoundaryAtMs);
      if (!sealed.success || !sealed.durable) return { byCharacter: {}, pending: true };
    }
    // F2: the flown hulls redraw where the squad hulls stood.
    for (const fleet of state.fleets) {
      for (const [characterID, entityID] of fleet.entityByCharacter) {
        const entity = scene && scene.getEntityByID(entityID);
        if (entity && entity.position) handBackFlown(characterID, poseOf(entity));
      }
    }
    if (physicalBudget) for (const fleet of state.fleets) physicalBudget.release(fleet.reservationID);
    miningOps.destroyManagedMiningFleetsByOwner({ ...owner(op), reason: `player_corp_op_${String(why || "stand_down").replace(/\s+/g, "_")}` });
    live.delete(op.opID);
    if (log) log.info(`[PlayerCorpOps] ${op.opID} off grid (${why})`);
    return { byCharacter: drain(op.opID) };
  }

  // ---- ore ----

  function credit(opID, characterID, lines) {
    const byCharacter = delivered.get(opID) || {};
    const key = String(toPositiveInt(characterID, 0));
    const held = byCharacter[key] || {};
    for (const line of Array.isArray(lines) ? lines : []) {
      const typeID = toPositiveInt(line && line.typeID, 0);
      const units = toPositiveInt(line && line.units, 0);
      if (typeID && units) held[typeID] = (held[typeID] || 0) + units;
    }
    byCharacter[key] = held;
    delivered.set(opID, byCharacter);
  }

  function markContributor(opID, characterID) {
    const keys = contributors.get(opID) || new Set();
    keys.add(String(characterID));
    contributors.set(opID, keys);
  }

  // R4: his ore is credited to the op BY RECEIPT KEY (durable, once) and only then is the custody
  // receipt closed; until then it stays open, so a crash re-credits it at restart instead of losing it.
  // true = taken over here (credited, or left open for the op's own recovery tick); false = no keyed
  // path wired (then the memory path below carries it as before).
  function settleShare(opID, share, given) {
    if (!share || !share.key || !ops || typeof ops.creditContributorReceipt !== "function" ||
        !foreignCans || typeof foreignCans.closeReceipt !== "function") return false;
    const lines = given.map((line) => ({ typeID: line.typeID, units: line.units }));
    let outcome = null;
    try {
      outcome = ops.creditContributorReceipt({ key: share.key, characterID: share.characterID, corporationID: share.corporationID, opID: share.opID || opID, lines });
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] ${opID} receipt ${share.key} credit failed: ${error.message}`);
    }
    if (outcome && outcome.success === true) {
      foreignCans.closeReceipt(share.key);
    } else if (outcome && outcome.terminal === true && typeof foreignCans.returnOre === "function") {
      // The op is gone: his hangar, once (keyed by the receipt); a hangar that is not ready leaves it open.
      const back = foreignCans.returnOre(toPositiveInt(share.characterID, 0), lines, share.key);
      if (back && back.success === true) foreignCans.closeReceipt(share.key);
    }
    return true;
  }

  function onDelivered(opID, delivery) {
    if (delivery?.corpOp) {
      return delivery.corpOp.opID === opID && ops?.creditMiningDelivery?.(delivery) || { success: false };
    }
    const state = stateOf(opID);
    let characterID = 0;
    for (const fleet of state ? state.fleets : []) {
      characterID = fleet.ownerByEntity.get(toPositiveInt(delivery && delivery.sourceEntityID, 0)) || characterID;
    }
    // Item 23: ore the hauler took from a member pilot's own can is his, not the hauler's:
    // taken off the hold's lines, credited to him as a contributor, the rest as before.
    const lines = (Array.isArray(delivery && delivery.lines) ? delivery.lines : []).map((line) => ({ ...line }));
    for (const share of Array.isArray(delivery && delivery.externalShares) ? delivery.externalShares : []) {
      const given = [];
      for (const owed of share.lines || []) {
        const line = lines.find((entry) => toPositiveInt(entry.typeID, 0) === toPositiveInt(owed.typeID, 0));
        const units = Math.min(toPositiveInt(owed.units, 0), line ? toPositiveInt(line.units, 0) : 0);
        if (!line || units <= 0) continue;
        line.units -= units;
        given.push({ typeID: owed.typeID, units });
      }
      if (given.length > 0 && !settleShare(opID, share, given)) {
        credit(opID, share.characterID, given);
        markContributor(opID, share.characterID);
      }
    }
    credit(opID, characterID, lines);
    return { success: true };
  }

  // { [characterID]: { ore: [{ typeID, quantity }] } }, emptied.
  function drain(opID) {
    const byCharacter = delivered.get(opID) || {};
    delivered.delete(opID);
    const named = contributors.get(opID);
    const out = {};
    for (const [characterID, held] of Object.entries(byCharacter)) {
      out[characterID] = {
        ore: Object.entries(held).map(([typeID, quantity]) => ({ typeID: toPositiveInt(typeID, 0), quantity })),
        ...(named && named.has(characterID) ? { contributor: true } : {}),
      };
    }
    return out;
  }

  // ---- orders ----

  function entitiesIn(op, state, squadID) {
    const out = [];
    for (const fleet of state ? state.fleets : []) {
      for (const [characterID, entityID] of fleet.entityByCharacter) {
        const attendee = op.attendees[characterID];
        if (attendee && attendee.squadID === squadID) out.push({ fleetID: fleet.fleetID, entityID });
      }
    }
    return out;
  }

  function engineOrder(order) {
    if (order.kind === "standby") return { kind: "stop" };
    if (order.kind === "mine" && order.targetID) return { kind: "mine", targetID: order.targetID };
    return { kind: "resume" };
  }

  function sendOrders(op, targets, order) {
    const byFleet = new Map();
    for (const target of targets) {
      if (!byFleet.has(target.fleetID)) byFleet.set(target.fleetID, []);
      byFleet.get(target.fleetID).push(target.entityID);
    }
    const results = [];
    for (const [fleetID, entityIDs] of byFleet) {
      results.push(miningOps.setManagedCrewShipOrders(fleetID, entityIDs, order, { ...owner(op), nowMs: now() }));
    }
    const ok = results.filter((result) => result && result.success);
    if (ok.length === 0 && results.length > 0) return results[0];
    // crewShipOrders.setShipOrders answers { entityIDs, skippedIDs } per fleet.
    const entityIDs = ok.flatMap((result) => (result.data && result.data.entityIDs) || []);
    return {
      success: true,
      data: {
        applied: entityIDs.length,
        entityIDs,
        skippedIDs: ok.flatMap((result) => (result.data && result.data.skippedIDs) || []),
      },
    };
  }

  // A squad's order on the hulls it has on grid. A mine order on another belt
  // moves the op there: the hulls stand down and respawn at it.
  function orderSquad(op, squadID, order) {
    if (isCombat(op)) return combat.orderSquad(op, squadID, order);
    const state = stateOf(op.opID);
    if (!state || state.fleets.length === 0) return { success: false, errorMsg: "PLAYER_CORP_OP_NOT_LIVE" };
    if (state.draining) return { success: false, errorMsg: "PLAYER_CORP_MINING_CYCLE_PENDING" };
    if (order.kind === "mine" && order.beltID && toPositiveInt(order.beltID, 0) !== state.beltID) {
      const moved = virtualize(op, "moved belt");
      if (!moved.pending) keepForFlush(op.opID, moved.byCharacter);
      return { success: true, data: { movedToBelt: order.beltID, pending: Boolean(moved.pending) } };
    }
    if (order.kind === "mine" && order.targetID) {
      const scene = getScene(state.systemID);
      const rock = scene && scene.getEntityByID(order.targetID);
      if (!rock || rock.kind !== "asteroid") return { success: false, errorMsg: "PLAYER_CORP_OP_TARGET_NOT_ROCK" };
    }
    const targets = entitiesIn(op, state, squadID);
    if (targets.length === 0) return { success: false, errorMsg: "PLAYER_CORP_OP_NOT_LIVE" };
    return sendOrders(op, targets, engineOrder(order));
  }

  function keepForFlush(opID, byCharacter) {
    for (const [characterID, entry] of Object.entries(byCharacter || {})) {
      credit(opID, characterID, (entry.ore || []).map((line) => ({ typeID: line.typeID, units: line.quantity })));
      if (entry && entry.contributor === true) markContributor(opID, characterID);
    }
  }

  function reapplyOrders(op, fleet) {
    for (const squad of Object.values(op.squads || {})) {
      if (!squad.order || (squad.order.kind !== "standby" && !(squad.order.kind === "mine" && squad.order.targetID))) continue;
      const targets = [];
      for (const [characterID, entityID] of fleet.entityByCharacter) {
        const attendee = op.attendees[characterID];
        if (attendee && attendee.squadID === squad.squadID) targets.push({ fleetID: fleet.fleetID, entityID });
      }
      if (targets.length > 0) sendOrders(op, targets, engineOrder(squad.order));
    }
  }

  // request: { ships: [entityID], order, targetID?, point? } for live hulls.
  function shipOrder(op, request = {}) {
    if (isCombat(op)) return combat.shipOrder(op, request);
    const state = stateOf(op.opID);
    if (!state) return { success: false, errorMsg: "PLAYER_CORP_OP_NOT_LIVE" };
    const wanted = new Set((Array.isArray(request.ships) ? request.ships : []).map((id) => toPositiveInt(id, 0)).filter(Boolean));
    const targets = [];
    for (const fleet of state.fleets) {
      for (const entityID of fleet.characterByEntity.keys()) if (wanted.has(entityID)) targets.push({ fleetID: fleet.fleetID, entityID });
    }
    if (targets.length === 0) return { success: false, errorMsg: "PLAYER_CORP_OP_SHIPS_NOT_FOUND" };
    const order = { kind: String(request.order || "") };
    if (request.targetID) order.targetID = toPositiveInt(request.targetID, 0);
    if (request.point) order.point = request.point;
    return sendOrders(op, targets, order);
  }

  // ---- the poll ----

  function pollOne(op, nowMs) {
    // The operation's pinned virtual receipt must finish before a live hull
    // may accept orders or mine the same interval.
    if (op.pendingMiningChunk) return;
    if (isCombat(op)) return combat.pollOne(op, nowMs);
    const state = stateOf(op.opID);
    if (kindOfOp(op) === OPERATOR_KIND) {
      if (miningOps.hasPendingCorpHandoff?.(op.opID, nowMs)) return;
      const prior = miningOps.readPriorCorpMining?.(op.opID, op.staging.solarSystemID);
      if (prior && !prior.success) return;
      if (prior?.data?.length && !state?.fleets.length) {
        const byPilot = new Map();
        for (const row of prior.data) {
          if (!byPilot.has(row.characterID)) byPilot.set(row.characterID, []);
          byPilot.get(row.characterID).push(row);
        }
        materialize(op, prior.scene, nowMs, byPilot);
        return;
      }
    }
    const scene = getScene(op.staging.solarSystemID);
    // The danger watch of the system this squad is drawn in (playerCorpDanger):
    // a lock, an attack or a shot asks the held hulls to leave here.
    if (typeof deps.dangerPoll === "function" && state) {
      try { deps.dangerPoll(state.systemID); } catch (_) { /* the poll's own checks */ }
    }
    // A queued recall can restore already-paid work above. It cannot spawn
    // a fresh mining body after the previous one delivered its cargo.
    const returning = op.status === "returning" || Boolean(op.returnAfterCondition);
    const wanted = !returning && (op.status === "rallying" || op.status === "running") && observed(scene);
    if (!wanted || state?.draining) {
      if (state && state.fleets.length > 0) {
        const off = virtualize(op, state.draining || (returning ? "recalled" : "nobody watching"));
        if (!off.pending) keepForFlush(op.opID, off.byCharacter);
      } else if (state) {
        live.delete(op.opID);
      }
      return;
    }
    if (state) checkLosses(op, state, scene, nowMs);
    // LU 1.0.1 B2: live hulls on a site that despawned are handed off BEFORE the site cleanup can reach them. The
    // check runs even with nobody waiting to spawn (materialize returns early then). A refused move retries next poll.
    if (state && state.fleets.length > 0 && state.beltID) {
      const siteCheck = checkSiteExpired(op, scene, state.beltID);
      if (siteCheck) {
        noteOnce(`${op.opID}:${state.beltID}:live:${siteCheck}`, `[PlayerCorpOps] ${op.opID} live hulls at belt ${state.beltID}: ${siteCheck}`);
        return;
      }
    }
    materialize(op, scene, nowMs);
  }

  // A bound hull the scene no longer has: with a wreck it was destroyed, so
  // the member's ship is lost (the pod goes home) and it leaves the op.
  // Without one the engine removed it for some other reason; the member is
  // still staged and comes back on grid after the retry delay.
  function checkLosses(op, state, scene, nowMs) {
    for (const fleet of state.fleets) {
      for (const [entityID, characterID] of [...fleet.characterByEntity]) {
        if (scene.getEntityByID(entityID)) continue;
        fleet.characterByEntity.delete(entityID);
        fleet.entityByCharacter.delete(characterID);
        const wreck = wreckOf(scene, entityID);
        if (!wreck) {
          // A hull sheltered from danger is gone on purpose: no restage while
          // its hold lasts here (playerCorpDanger materializes it again when
          // clear). A hold in another system does not explain this absence.
          if (isHeld(characterID, state.systemID)) continue;
          state.nextSpawnAtMs = nowMs + SPAWN_RETRY_MS;
          if (log) log.warn(`[PlayerCorpOps] ${op.opID} hull ${entityID} of ${characterID} left the scene without a wreck; restaged`);
          continue;
        }
        try {
          // The rest of this poll reads this snapshot: never respawn the loss.
          if (op.attendees[characterID]) op.attendees[characterID] = { ...op.attendees[characterID], state: "lost" };
          if (op.idle) {
            if (idle && typeof idle.markLost === "function") idle.markLost(op.corporationID, op.opID, characterID);
          } else if (ops) {
            const booked = ops.markLost(op.corporationID, op.opID, characterID);
            if (booked && booked.success === false && log) log.warn(`[PlayerCorpOps] ${op.opID} loss of ${characterID} not booked: ${booked.errorMsg}`);
          }
          if (recordLoss) {
            recordLoss({ characterID, solarSystemID: state.systemID, key: `op:${op.opID}:${characterID}` });
          }
        } finally {
          // After the loss is booked, so the claim can never undo it; and even
          // if booking threw, since no later poll sees this hull again.
          claimMemberWreck({ memberWrecks, op, wreck, characterID, scene, log });
        }
      }
    }
  }

  function poll() {
    if (!ops && !idleEnabled()) return;
    const nowMs = now();
    const idleOps = listIdle();
    const calledOps = [...(ops ? ops.listCalledOps() : []), ...idleOps];
    const seen = new Set();
    for (const op of calledOps) {
      seen.add(op.opID);
      try {
        pollOne(op, nowMs);
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] ${op.opID} squad poll failed: ${error.message}`);
      }
    }
    // Ops that closed or were cancelled with hulls still out.
    for (const [opID, state] of [...live]) {
      if (seen.has(opID)) continue;
      // An idle squad whose member moved on: its ore is kept for the flush below.
      const off = virtualize({ opID, corporationID: state.corporationID, staging: { solarSystemID: state.systemID } }, "op over");
      if (isIdleID(opID)) keepForFlush(opID, off.byCharacter);
    }
    if (combat) combat.sweep(seen);
    for (const [opID] of [...delivered]) {
      const byCharacter = drain(opID);
      if (Object.keys(byCharacter).length === 0) continue;
      const credited = isIdleID(opID)
        ? (idle && typeof idle.creditOre === "function" ? idle.creditOre(corporationOf(opID), opID, byCharacter) : null)
        : ops.creditLiveOre(corporationOf(opID), opID, byCharacter);
      if (credited && credited.errorMsg === "PLAYER_CORP_OP_NOT_FOUND") {
        // Item 23: a member pilot's own ore is never lost with the op: it goes to his hangar (kept and
        // retried while the hangar cannot take it). Everything else is dropped as before.
        const stay = {};
        const dropped = {};
        for (const [characterID, entry] of Object.entries(byCharacter)) {
          const ore = entry && entry.contributor === true && Array.isArray(entry.ore) ? entry.ore : [];
          if (!ore.length || !foreignCans || typeof foreignCans.returnOre !== "function") { dropped[characterID] = entry; continue; }
          const back = foreignCans.returnOre(toPositiveInt(characterID, 0), ore.map((line) => ({ typeID: line.typeID, units: line.quantity })));
          if (!back || back.success !== true) stay[characterID] = entry;
        }
        if (Object.keys(stay).length) keepForFlush(opID, stay);
        if (Object.keys(dropped).length && log) log.warn(`[PlayerCorpOps] ${opID} closed before ${JSON.stringify(dropped)} reached it; dropped`);
      } else if (!credited || credited.success !== true) {
        keepForFlush(opID, byCharacter);
      }
    }
    // listIdleOps is part of the stop test: idle squads keep the poll alive.
    if (calledOps.length === 0 && live.size === 0 && delivered.size === 0 && !(combat && combat.hasWork())) stopPolling();
  }

  function corporationOf(opID) {
    return toPositiveInt(String(opID).split("-")[0], 0);
  }

  function startPolling() {
    if (poller) return;
    // b23 L3: a slow run is named in the [TickGap] line (utils/mainThreadBlockLedger.wrapTimer).
    poller = setRepeating(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorpOps.squadPoll", () => {
      try {
        poll();
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] squad poll failed: ${error.message}`);
      }
    }), POLL_MS);
  }

  function stopPolling() {
    if (!poller) return;
    clearRepeating(poller);
    poller = null;
  }

  // ---- the ops hooks ----

  function onCalled() {
    registerProfiles();
    startPolling();
  }

  // An idle candidate appeared: start the poll (it stops itself when nothing is left).
  function wake() {
    if (idleEnabled()) startPolling();
  }

  // A member was held (op call, kit, trip): its idle hull is virtualized and
  // its ore credited at once, so it never has two hulls. The rest of its
  // group respawns on the next poll.
  function releaseMember(characterID) {
    const id = toPositiveInt(characterID, 0);
    for (const [opID, state] of [...live]) {
      if (!isIdleID(opID)) continue;
      if (!state.fleets.some((fleet) => fleet.entityByCharacter.has(id))) continue;
      const off = virtualize({ opID, corporationID: state.corporationID, staging: { solarSystemID: state.systemID }, idle: true }, "member held");
      if (idle && typeof idle.creditOre === "function" && Object.keys(off.byCharacter).length > 0) {
        idle.creditOre(toPositiveInt(state.corporationID, 0), opID, off.byCharacter);
      }
    }
  }

  // A danger warning on an idle hull (playerCorpDanger): collect the fleet
  // hold FIRST, so the ore mined on grid is credited and never lost with the
  // picture (design answer 7), then warp the hull off. The member stays
  // staged; its hold (playerCorpDanger) keeps it off the grid until clear.
  // { success, data: { sheltered } }, or pending while a fleet hold is handed
  // off (the danger side retries on its next watch).
  function shelterIdle(characterID) {
    const id = toPositiveInt(characterID, 0);
    let sheltered = 0;
    for (const [opID, state] of [...live]) {
      if (!isIdleID(opID)) continue;
      const scene = getScene(state.systemID);
      for (const fleet of state.fleets) {
        const entityID = fleet.entityByCharacter.get(id);
        if (!entityID) continue;
        if (typeof miningOps.collectManagedFleetOre === "function") {
          const collected = miningOps.collectManagedFleetOre(scene, fleet.fleetID, {
            operatorKind: IDLE_OPERATOR_KIND, operatorID: opID, nowMs: now(), trigger: "player_corp_danger",
          });
          if (collected && collected.pending) return { success: false, pending: true, errorMsg: "PLAYER_CORP_MINING_CYCLE_PENDING" };
          for (const jetcan of collected && collected.success && collected.data ? collected.data.jetcans || [] : []) {
            credit(opID, fleet.ownerByEntity.get(toPositiveInt(jetcan.minerEntityID, 0)) || 0, jetcan.lines);
          }
        }
        if (npc && typeof npc.issueManualOrder === "function") npc.issueManualOrder(entityID, { type: "warpOff" });
        sheltered += 1;
      }
    }
    return { success: sheltered > 0, data: { sheltered } };
  }

  // Whether a member has an idle hull on grid right now.
  function hasIdleHull(characterID) {
    const id = toPositiveInt(characterID, 0);
    for (const [opID, state] of live) {
      if (!isIdleID(opID)) continue;
      if (state.fleets.some((fleet) => fleet.entityByCharacter.has(id))) return true;
    }
    return false;
  }

  function onRoster() {
    startPolling();
  }

  function onClosed(op) {
    if (isCombat(op)) return combat.onClosed(op);
    if (stateOf(op.opID)) virtualize(op, "op over");
  }

  function isLive(op) {
    if (isCombat(op)) return combat.isLive(op);
    const state = stateOf(op.opID);
    return Boolean(state && state.fleets.length > 0);
  }

  function isDrainingMining(op) {
    if (op.type !== "mining") return false;
    const state = stateOf(op.opID);
    return Boolean(state?.draining && state.fleets.length > 0);
  }

  // Fleet-wide calls and formations, for combat ops only.
  function fleetOrder(op, request = {}) {
    if (!isCombat(op)) return { success: false, errorMsg: "PLAYER_CORP_OP_ORDER_INVALID" };
    return combat.fleetOrder(op, request);
  }

  // Members sent home leave the grid; a live mining squad cannot spare them.
  function leave(op, characterIDs) {
    if (isCombat(op)) return combat.leave(op, characterIDs);
    return isLive(op) ? { success: false, errorMsg: "PLAYER_CORP_OP_MINERS_LIVE" } : { success: true, data: { leaving: 0 } };
  }

  // The op's recall: everything on grid comes off with its ore.
  function standDown(op) {
    if (isCombat(op)) return combat.standDown(op);
    const off = isLive(op) ? virtualize(op, "recalled") : { byCharacter: drain(op.opID) };
    if (off.pending) return { success: false, errorMsg: "PLAYER_CORP_MINING_CYCLE_PENDING" };
    return { success: true, data: off };
  }

  function describe(op) {
    if (isCombat(op)) return combat.describe(op);
    const state = stateOf(op.opID);
    if (!state) return { live: false };
    const ships = [];
    for (const fleet of state.fleets) {
      for (const [entityID, characterID] of fleet.characterByEntity) {
        const attendee = op.attendees[characterID] || {};
        ships.push({ entityID, characterID, squadID: attendee.squadID || null, role: fleet.roleByEntity.get(entityID) || null, fleetID: fleet.fleetID });
      }
    }
    return {
      live: ships.length > 0,
      beltID: state.beltID,
      systemID: state.systemID,
      fleetIDs: state.fleets.map((fleet) => fleet.fleetID),
      ships,
      error: state.lastError || null,
    };
  }

  // G1: is this member on grid in one of this module's squads (mining fleets or the combat squads)?
  function holds(characterID) {
    const id = toPositiveInt(characterID, 0);
    if (!id) return false;
    for (const state of live.values()) if (boundCharacters(state).has(id)) return true;
    return Boolean(combat && typeof combat.holds === "function" && combat.holds(id));
  }

  function attach(opsService) {
    ops = opsService || null;
    if (combat) combat.attach(ops);
    if (ops && ops.listCalledOps().length > 0) {
      registerProfiles();
      startPolling();
    }
  }

  function stop() {
    stopPolling();
    if (combat) combat.stop();
    for (const [opID, state] of [...live]) {
      virtualize({ opID, corporationID: state.corporationID, staging: { solarSystemID: state.systemID } }, "server stopping");
    }
  }

  return Object.freeze({
    OPERATOR_KIND,
    attach,
    departurePending: (op, characterID) => isCombat(op) && combat.departurePending(op, characterID),
    describe,
    fleetOrder,
    hasPendingMiningRecovery: (op, atMs) => op.type === "mining" &&
      (isDrainingMining(op) || miningOps.hasPendingMiningRecovery?.(op.opID, atMs) === true),
    isDrainingMining,
    isLive,
    leave,
    onCalled,
    onClosed,
    onRoster,
    orderSquad,
    poll,
    registerProfiles,
    shipOrder,
    standDown,
    stop,
    wake,
    releaseMember,
    holds,
    hasIdleHull,
    shelterIdle,
  });
}

module.exports = {
  IDLE_OPERATOR_KIND,
  MAX_IDLE_HULLS,
  OPERATOR_KIND,
  POLL_MS,
  ROW_SOURCE_KEY,
  SPAWN_RETRY_MS,
  createOpSquads,
};
