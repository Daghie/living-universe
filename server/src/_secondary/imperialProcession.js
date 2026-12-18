"use strict";

// The Imperial Procession: an Avatar and six escorts parading around Amarr.
//
// An easter egg, and deliberately nothing more. The procession warps between
// the stations of the Amarr system, reforms on arrival, and locks any
// player it shares a grid with. It never hauls, mines, fights or answers to
// anything. Nothing in the economy, the Living Universe population plan or the
// conflict system knows it exists.
//
// It shoots exactly once and only in answer: shoot the parade and the flagship
// deletes you where you stand. See the Imperial Wrath below -- that is a
// synthesized doomsday, not a fitted gun, and the distinction is what keeps
// every property below true.
//
// Three properties are load-bearing and each is obtained a different way:
//
//   No Local presence, no pilots. The hulls are spawned through
//   spawnNpcBatchInSystem, which is unpiloted by construction -- see the
//   pilotCharacterID note in nativeNpcService.js. This is a property of that
//   spawn path, not something declared here, which is exactly why the
//   procession does not go through the Living Universe flight model: that model
//   mints an actor per hull and puts it in Local.
//
//   Locks but cannot open fire. The lock is taken directly through
//   scene.finalizeTargetLock, the same call RemoteRepShow uses, which involves
//   no weapon and no aggression. The hulls carry no gun at all and their
//   behaviour profile sets autoAggro false, so there are two independent
//   reasons they never start anything -- and the wrath does not weaken either
//   one, because it fits no module and arms no hull.
//
//   Costs nothing anywhere else. tickScene returns on an integer compare for
//   all 8,489 systems that are not Amarr, before it reads anything off the
//   scene. The lock sweep is throttled separately from the tick, because it is
//   the only part that scales with the number of players on grid.
//
// And it only exists while somebody is there to see it. The procession spawns
// when a player is in the system and is torn down again once the system has
// been empty for a grace period, so an unattended server flies nothing: seven
// capitals warping a circuit for nobody is pure tick cost, and this feature is
// worth exactly zero of it. The grace period is what stops a player jumping out
// and back from thrashing the spawn.
//
// Nothing stock is required here. Every engine dependency arrives through
// createImperialProcession, the way pirateMiningSkins.js takes its cosmetics
// service -- a _secondary module that reaches into the stock tree becomes a
// pinned exception in tests/fixtures/stockSecondaryImports.json, and that list
// is meant to shrink rather than grow.

const AMARR_SYSTEM_NAME = "Amarr";

// How long the formation holds at a station before warping to the next, timed
// from the moment the last hull lands rather than from the order to leave.
const DWELL_MS = 420_000;
// A destroyed procession is not rebuilt immediately, so a player who kills it
// gets to look at the empty grid for a while rather than watching it blink back.
const RESPAWN_DELAY_MS = 600_000;
// How long the system stays empty before the parade is packed away. Long enough
// that jumping out and straight back finds it still there, short enough that an
// idle server is not flying capitals for an audience of nobody.
const EMPTY_SYSTEM_GRACE_MS = 60_000;

// Where the formation sits relative to the station it is visiting.
const STATION_STANDOFF_METERS = 90_000;

// The formation, in formation-relative metres: `back` along the travel
// direction (negative is ahead), `right` across it, `up` out of the plane. The
// spacing is set off the hulls rather than by eye -- an Avatar is 6.8 km in
// radius and an Aeon 4.7 km, so anything tighter than about 18 km between
// neighbours has them overlapping.
//
// The flagship holds the centre, the two guards flank it abeam and slightly
// aft, and the four escorts box the pair in at the corners -- one pair ahead,
// one pair astern. Index order is the order the roster deals hulls out in:
// flagship, the two guards, then the four escorts.
const FORMATION_SLOTS = Object.freeze([
  Object.freeze({ back: 0, right: 0, up: 0 }),
  Object.freeze({ back: 6_000, right: -20_000, up: 0 }),
  Object.freeze({ back: 6_000, right: 20_000, up: 0 }),
  Object.freeze({ back: -22_000, right: -30_000, up: 0 }),
  Object.freeze({ back: -22_000, right: 30_000, up: 0 }),
  Object.freeze({ back: 34_000, right: -30_000, up: 0 }),
  Object.freeze({ back: 34_000, right: 30_000, up: 0 }),
]);

// Resolved by internal name rather than by type ID, the way pirateMiningSkins
// does, so a catalog rebuild that renumbers the material sets stays correct.
const SKIN_NAME_BY_PROFILE_ID = Object.freeze({
  imperial_procession_flagship: "Avatar Imperial Jubilee",
  imperial_procession_guard: "Aeon Crown and Swords",
  imperial_procession_escort: "Revelation Navy Issue Unbridled Glory",
});

// --- the Imperial Wrath ---------------------------------------------------
//
// Shoot anything in the parade and the flagship deletes you.
//
// This does not go through the stock superweapon path, and deliberately so.
// The hulls stay unarmed (see the header): the flagship carries no doomsday
// module, so there is no activation contract to satisfy and none of its terms
// apply -- no fuel, no capacitor, no highsec ban, no capital-only target rule.
// That last one is the point. The promise of the egg is that shooting the
// Empress's parade gets you deleted, and a frigate pilot has to be just as
// deleted as a dreadnought pilot. What is reused is what the player actually
// perceives: the Amarr doomsday FX and an ordinary damage application, so the
// killmail, the wreck and the notification all read the way they should.
const DOOMSDAY_FX_GUID = "effects.SuperWeaponAmarr";
const DOOMSDAY_FX_DURATION_MS = 10_000;
// The Amarr doomsday's lead-in: the beam winds up for six seconds before it
// connects. Damage lands on that beat rather than the moment of the order, so
// what the player sees and what kills them are the same event.
const DOOMSDAY_WINDUP_MS = 6_000;
// Judgment's type ID. Nothing is activated -- this only tells the client which
// weapon it is watching.
const DOOMSDAY_MODULE_TYPE_ID = 24_550;
// Not so much damage as arithmetic. Any hull, at any tank, including the ones
// a real doomsday is not allowed to touch.
const DOOMSDAY_DAMAGE = Object.freeze({
  em: 2_000_000,
  thermal: 0,
  kinetic: 0,
  explosive: 0,
});
// One shot, and then the parade carries on as though nothing had happened. The
// cooldown is what keeps that true: it is imperial disdain, not a turret.
const DOOMSDAY_COOLDOWN_MS = 60_000;

const FILETIME_TICKS_PER_MS = 10_000n;
const FILETIME_EPOCH_OFFSET = 116_444_736_000_000_000n;

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

// --- geometry -------------------------------------------------------------
//
// Pure and dependency-free, and exported so the formation can be checked
// without standing up an engine.

// The client reads a one-shot FX start time as a FILETIME, not as milliseconds.
// Sending raw sim time makes the doomsday look ancient and the client drops it
// before the sequencer starts.
function toFileTime(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  return BigInt(Math.trunc(numeric)) * FILETIME_TICKS_PER_MS + FILETIME_EPOCH_OFFSET;
}

function resolveFxStartTime(scene, whenMs) {
  if (typeof scene.toFileTimeFromSimMs === "function") {
    const fallback = typeof scene.getCurrentFileTime === "function"
      ? scene.getCurrentFileTime()
      : toFileTime(whenMs);
    return scene.toFileTimeFromSimMs(whenMs, fallback);
  }
  return toFileTime(whenMs);
}

function subtract(left, right) {
  return {
    x: toFiniteNumber(left && left.x) - toFiniteNumber(right && right.x),
    y: toFiniteNumber(left && left.y) - toFiniteNumber(right && right.y),
    z: toFiniteNumber(left && left.z) - toFiniteNumber(right && right.z),
  };
}

function magnitude(vector) {
  return Math.sqrt(
    toFiniteNumber(vector && vector.x) ** 2 +
    toFiniteNumber(vector && vector.y) ** 2 +
    toFiniteNumber(vector && vector.z) ** 2,
  );
}

function normalize(vector, fallback) {
  const length = magnitude(vector);
  if (!(length > 1e-6)) {
    return { ...fallback };
  }
  return {
    x: toFiniteNumber(vector.x) / length,
    y: toFiniteNumber(vector.y) / length,
    z: toFiniteNumber(vector.z) / length,
  };
}

function cross(left, right) {
  return {
    x: left.y * right.z - left.z * right.y,
    y: left.z * right.x - left.x * right.z,
    z: left.x * right.y - left.y * right.x,
  };
}

// Forward, right and up for a heading. The up reference swaps when the heading
// is close to vertical, because the cross product of two parallel vectors is
// zero and the basis would collapse -- stacking all seven hulls on one point.
function buildFormationBasis(direction) {
  const forward = normalize(direction, { x: 1, y: 0, z: 0 });
  const upReference = Math.abs(forward.y) >= 0.95
    ? { x: 1, y: 0, z: 0 }
    : { x: 0, y: 1, z: 0 };
  const right = normalize(cross(forward, upReference), { x: 0, y: 0, z: 1 });
  const up = normalize(cross(right, forward), upReference);
  return { forward, right, up };
}

// Where slot `index` sits, given the formation's centre and heading.
function resolveSlotPoint(centre, basis, index) {
  const slot = FORMATION_SLOTS[index % FORMATION_SLOTS.length];
  return {
    x: centre.x - basis.forward.x * slot.back + basis.right.x * slot.right + basis.up.x * slot.up,
    y: centre.y - basis.forward.y * slot.back + basis.right.y * slot.right + basis.up.y * slot.up,
    z: centre.z - basis.forward.z * slot.back + basis.right.z * slot.right + basis.up.z * slot.up,
  };
}

// The formation stands off the station rather than sitting on it, along the
// direction it will leave in, so the formation is never inside the model and
// the whole box is readable from the undock.
function resolveFormationCentre(stations, stationIndex) {
  const station = stations[stationIndex % stations.length];
  const next = stations[(stationIndex + 1) % stations.length];
  const heading = normalize(subtract(next.position, station.position), { x: 1, y: 0, z: 0 });
  return {
    x: station.position.x + heading.x * STATION_STANDOFF_METERS,
    y: station.position.y + heading.y * STATION_STANDOFF_METERS,
    z: station.position.z + heading.z * STATION_STANDOFF_METERS,
  };
}

/**
 * The procession runtime.
 *
 * @param {object} deps
 * @param {object} deps.worldData    getSolarSystems, getStationsForSystem
 * @param {object} deps.npcService   spawnNpcBatchInSystem, getControllerByEntityID
 * @param {object} deps.npcRuntime   warpBatchToPoints
 * @param {object} deps.npcStore     removeNativeEntityCascade
 * @param {object} deps.cosmetics    readCatalog, getSkinMaterialSetIDForSkin
 * @param {Function} deps.applyDamage
 *   applyWeaponDamageToTarget(scene, attacker, target, damage, whenMs, opts) --
 *   the engine's own damage choke point, so the doomsday leaves an ordinary
 *   killmail and wreck rather than a special case
 * @param {Array}  deps.roster       [{ profileID, amount }], in formation order
 * @param {object} deps.log          info, warn
 * @param {Function} deps.isEnabled  read per tick, so the flag can be flipped
 *                                   without a restart
 */
function createImperialProcession({
  worldData,
  npcService,
  npcRuntime,
  npcStore,
  cosmetics,
  applyDamage,
  roster,
  log,
  isEnabled,
}) {
  let cachedSystemID;
  let cachedStations;
  const cachedMaterialSetIDByProfileID = new Map();

  // Resolved by name, once. Every caller is inside a tick that already returned
  // for every other system, so this is read once per process and then compared
  // against an integer.
  function resolveAmarrSystemID() {
    if (cachedSystemID !== undefined) {
      return cachedSystemID;
    }
    const systems = worldData.getSolarSystems();
    const list = Array.isArray(systems) ? systems : Object.values(systems || {});
    const matches = list.filter(
      (entry) => String(entry && (entry.solarSystemName || entry.name)) === AMARR_SYSTEM_NAME,
    );
    if (matches.length !== 1) {
      log.warn(
        `[ImperialProcession] Disabled: expected exactly one system named ` +
        `"${AMARR_SYSTEM_NAME}", found ${matches.length}.`,
      );
      cachedSystemID = 0;
      return cachedSystemID;
    }
    cachedSystemID = toInt(matches[0].solarSystemID || matches[0].systemID, 0);
    return cachedSystemID;
  }

  // Stations in a fixed order, so the circuit is the same every run rather than
  // one that depends on world-data iteration order.
  function resolveStations() {
    if (cachedStations !== undefined) {
      return cachedStations;
    }
    const systemID = resolveAmarrSystemID();
    if (!systemID) {
      cachedStations = [];
      return cachedStations;
    }
    cachedStations = (worldData.getStationsForSystem(systemID) || [])
      .filter((station) => station && station.position)
      .map((station) => ({
        stationID: toInt(station.stationID, 0),
        position: {
          x: toFiniteNumber(station.position.x),
          y: toFiniteNumber(station.position.y),
          z: toFiniteNumber(station.position.z),
        },
      }))
      .sort((left, right) => left.stationID - right.stationID);
    if (cachedStations.length < 2) {
      log.warn(
        `[ImperialProcession] Disabled: ${AMARR_SYSTEM_NAME} has ` +
        `${cachedStations.length} usable station(s); the circuit needs at least two.`,
      );
    }
    return cachedStations;
  }

  function resolveMaterialSetID(profileID, shipTypeID) {
    if (cachedMaterialSetIDByProfileID.has(profileID)) {
      return cachedMaterialSetIDByProfileID.get(profileID);
    }
    const skinName = SKIN_NAME_BY_PROFILE_ID[profileID] || "";
    let materialSetID = null;
    const catalog = cosmetics.readCatalog();
    const skins = catalog && catalog.skinsBySkinID ? catalog.skinsBySkinID : {};
    for (const skin of Object.values(skins)) {
      if (
        String((skin && skin.internalName) || "") === skinName &&
        Array.isArray(skin.shipTypeIDs) &&
        skin.shipTypeIDs.includes(toInt(shipTypeID, 0))
      ) {
        materialSetID = cosmetics.getSkinMaterialSetIDForSkin(skin.skinID) || null;
        break;
      }
    }
    if (!materialSetID) {
      log.warn(`[ImperialProcession] No SKIN material for "${skinName}"; hull flies stock paint.`);
    }
    cachedMaterialSetIDByProfileID.set(profileID, materialSetID);
    return materialSetID;
  }

  // Spawn one roster entry, painted, into its formation slots.
  //
  // Broadcast is suppressed for the spawn itself and issued once afterwards, so
  // no observer ever receives the addball for an unpainted hull -- a client that
  // saw the stock paint first would keep it.
  function spawnRosterEntry(scene, rosterEntry, centre, basis, slotOffset) {
    const spawnStateOverrides = [];
    for (let index = 0; index < rosterEntry.amount; index += 1) {
      spawnStateOverrides.push({
        position: resolveSlotPoint(centre, basis, slotOffset + index),
        direction: { ...basis.forward },
      });
    }

    const result = npcService.spawnNpcBatchInSystem(scene.systemID, {
      profileID: rosterEntry.profileID,
      amount: rosterEntry.amount,
      // The batch needs an anchor to resolve a spawn context at all -- without
      // one it refuses with ANCHOR_REQUIRED, and spawnStateOverrides alone does
      // not supply it. The formation centre is the anchor; the overrides then
      // place each hull in its own slot around it.
      position: { ...centre },
      direction: { ...basis.forward },
      anchorName: "Imperial Procession",
      spawnStateOverrides,
      transient: true,
      broadcast: false,
    });
    if (!result || result.success !== true || !result.data) {
      log.warn(
        `[ImperialProcession] Spawn of ${rosterEntry.profileID} failed: ` +
        `${(result && result.errorMsg) || "unknown"}.`,
      );
      return [];
    }

    const spawnedEntities = [];
    const entries = [];
    for (const spawned of result.data.spawned || []) {
      const entity = spawned && spawned.entity;
      if (!entity) {
        continue;
      }
      const materialSetID = resolveMaterialSetID(rosterEntry.profileID, entity.typeID);
      if (materialSetID) {
        entity.skinMaterialSetID = materialSetID;
        if (spawned.entityRecord) {
          spawned.entityRecord.skinMaterialSetID = materialSetID;
        }
      }
      spawnedEntities.push(entity);
      entries.push({ entityID: toInt(entity.itemID, 0) });
    }

    if (spawnedEntities.length > 0 && typeof scene.broadcastAddBalls === "function") {
      scene.broadcastAddBalls(spawnedEntities, null, {
        freshAcquire: true,
        minimumLeadFromCurrentHistory: 2,
        publisherPath: "imperialProcession.spawnRosterEntry",
      });
    }
    return entries;
  }

  function spawnProcession(scene, nowMs) {
    const stations = resolveStations();
    if (stations.length < 2) {
      return null;
    }
    const stationIndex = 0;
    const centre = resolveFormationCentre(stations, stationIndex);
    const basis = buildFormationBasis(subtract(
      stations[(stationIndex + 1) % stations.length].position,
      stations[stationIndex].position,
    ));

    const entries = [];
    for (const rosterEntry of roster) {
      entries.push(...spawnRosterEntry(scene, rosterEntry, centre, basis, entries.length));
    }
    if (entries.length === 0) {
      return null;
    }

    log.info(`[ImperialProcession] ${entries.length} hulls on parade in ${AMARR_SYSTEM_NAME}.`);
    return {
      entries,
      // The roster deals the flagship out first, and it is the only hull that
      // answers for the rest of them.
      flagshipEntityID: toInt(entries[0] && entries[0].entityID, 0),
      stationIndex,
      // Spawned in place rather than warped in, so the dwell starts now.
      arrivesAtMs: nowMs,
      parked: false,
      nextWarpAtMs: nowMs + DWELL_MS,
      // Aggression recorded before the parade existed is somebody else's
      // quarrel, so the wrath starts its memory here.
      doomsdayHandledAtMs: nowMs,
      doomsdayReadyAtMs: 0,
      pendingDoomsday: null,
      respawnAtMs: 0,
    };
  }

  function warpToNextStation(scene, controller, nowMs) {
    const stations = resolveStations();
    if (stations.length < 2) {
      return;
    }
    const nextIndex = (controller.stationIndex + 1) % stations.length;
    const centre = resolveFormationCentre(stations, nextIndex);
    const basis = buildFormationBasis(subtract(
      stations[nextIndex].position,
      stations[controller.stationIndex].position,
    ));

    const result = npcRuntime.warpBatchToPoints(
      controller.entries.map((entry, index) => ({
        entityID: entry.entityID,
        point: resolveSlotPoint(centre, basis, index),
      })),
      { groupWake: true },
    );
    if (!result || result.success !== true) {
      // A refused warp is not worth abandoning the parade over: hold position
      // and try the next station on the next dwell.
      log.warn(
        `[ImperialProcession] Warp refused (${(result && result.errorMsg) || "unknown"}); holding.`,
      );
      controller.arrivesAtMs = nowMs;
      controller.nextWarpAtMs = nowMs + DWELL_MS;
      return;
    }
    // The dwell is time spent parked, so it is measured from arrival rather
    // than from the order to leave. A capital crossing between two Amarr
    // stations can burn most of a dwell in warp, and clocking it from here
    // would have the formation re-form and immediately align out again.
    controller.arrivesAtMs = Math.max(
      nowMs,
      toFiniteNumber(result.data && result.data.commonWakeAtMs, nowMs),
    );
    controller.parked = false;
    controller.stationIndex = nextIndex;
    controller.nextWarpAtMs = controller.arrivesAtMs + DWELL_MS;
  }

  // Everyone in the system, which is the audience the parade exists for and the
  // thing that decides whether it exists at all. Native NPCs are unpiloted, so a
  // character ID is what separates a player from the rest of the scene.
  function listPlayersInSystem(scene) {
    if (!(scene.dynamicEntities instanceof Map)) {
      return [];
    }
    const players = [];
    for (const candidate of scene.dynamicEntities.values()) {
      if (candidate && candidate.kind === "ship" && toInt(candidate.characterID, 0) > 0) {
        players.push(candidate);
      }
    }
    return players;
  }

  // Pack the parade away. Both halves are needed and in this order: the scene
  // drops the ball so observers see it go, the native store drops the record so
  // the entity ID is not left dangling.
  function despawnProcession(scene, controller, nowMs) {
    for (const entry of controller.entries) {
      const entityID = toInt(entry && entry.entityID, 0);
      if (entityID <= 0) {
        continue;
      }
      if (scene.getEntityByID(entityID) && typeof scene.removeDynamicEntity === "function") {
        scene.removeDynamicEntity(entityID, { nowMs });
      }
      npcStore.removeNativeEntityCascade(entityID);
    }
    log.info(`[ImperialProcession] ${AMARR_SYSTEM_NAME} is empty; the parade stands down.`);
  }

  // Every player sharing the grid is locked by every hull. No aggression is
  // recorded and no module is activated: finalizeTargetLock is the whole of it.
  // Every player sharing the grid is locked by every hull. No aggression is
  // recorded and no module is activated: finalizeTargetLock is the whole of it.
  //
  // The lock has to survive the engine's own sweep or the player watches it
  // flicker: validateEntityTargetLocks re-checks every lock against the hull's
  // *live* targeting range and strips the ones that fail, whereas
  // finalizeTargetLock does not. Taking a lock this sweep that the engine drops
  // on the same tick, then taking it again three seconds later, is a lock/unlock
  // loop, so the same live-range check is applied here before asking for it.
  // Park the formation the moment it lands.
  //
  // A completed warp leaves the hull with its destination still set as a target
  // point, so the movement solver keeps nudging it the last few metres onto the
  // slot -- and because every hull has a *different* slot, each one turns its
  // own way and the parade's facing fans out while it is supposed to be sitting
  // still. Stopping clears the target point without touching direction, so the
  // formation holds the heading it arrived on until it is time to leave, which
  // is the only moment the hulls should be turning.
  function settleFormation(scene, controller) {
    if (typeof scene.stopShipEntity !== "function") {
      return;
    }
    for (const entry of controller.entries) {
      const entity = scene.getEntityByID(entry.entityID);
      if (entity) {
        scene.stopShipEntity(entity, { reason: "imperial_procession_parked" });
      }
    }
  }

  // Whoever shot the parade most recently, and when.
  //
  // Read off the engine's own NPC threat memory rather than hooked into the
  // damage path: being shot already writes lastAggressorID onto every NPC
  // controller, so polling seven of them costs nothing and leaves the damage
  // choke point with no easter-egg branch in it.
  function findFreshAggressor(controller, sinceMs) {
    if (typeof npcService.getControllerByEntityID !== "function") {
      return null;
    }
    let latest = null;
    for (const entry of controller.entries) {
      const npcController = npcService.getControllerByEntityID(entry.entityID);
      if (!npcController) {
        continue;
      }
      const atMs = toFiniteNumber(npcController.lastAggressedAtMs, 0);
      const aggressorID = toInt(npcController.lastAggressorID, 0);
      if (aggressorID <= 0 || atMs <= sinceMs) {
        continue;
      }
      if (!latest || atMs > latest.atMs) {
        latest = { aggressorID, atMs };
      }
    }
    return latest;
  }

  // The beam. Only the FX goes out here -- the damage lands on the lead-in beat
  // in landDoomsday, which is the thing the player is actually watching.
  function fireDoomsday(scene, controller, flagship, target, nowMs) {
    if (typeof scene.broadcastSpecialFx !== "function") {
      return false;
    }
    scene.broadcastSpecialFx(
      flagship.itemID,
      DOOMSDAY_FX_GUID,
      {
        moduleTypeID: DOOMSDAY_MODULE_TYPE_ID,
        targetID: target.itemID,
        isOffensive: true,
        start: true,
        active: false,
        duration: DOOMSDAY_FX_DURATION_MS,
        // Keep the one-shot on the presented held-future lane, or the client
        // rewinds over it exactly as it fires.
        useCurrentStamp: true,
        minimumLeadFromCurrentHistory: 2,
        maximumLeadFromCurrentHistory: 2,
        maximumHistorySafeLeadOverride: 2,
        historyLeadUsesPresentedSessionStamp: true,
        historyLeadPresentedMaximumFutureLead: 2,
        startTime: resolveFxStartTime(scene, nowMs),
      },
      flagship,
    );
    controller.pendingDoomsday = {
      targetID: toInt(target.itemID, 0),
      landsAtMs: nowMs + DOOMSDAY_WINDUP_MS,
    };
    log.info(
      `[ImperialProcession] The flagship answers ${target.itemID} with the Imperial Wrath.`,
    );
    return true;
  }

  function landDoomsday(scene, controller, nowMs) {
    const pending = controller.pendingDoomsday;
    controller.pendingDoomsday = null;
    if (typeof applyDamage !== "function") {
      return;
    }
    const flagship = scene.getEntityByID(toInt(controller.flagshipEntityID, 0));
    const target = scene.getEntityByID(toInt(pending.targetID, 0));
    // Warped out, docked or already dead between the order and the beat. The
    // Empress does not chase.
    if (!flagship || !target) {
      return;
    }
    applyDamage(scene, flagship, target, { ...DOOMSDAY_DAMAGE }, nowMs, {
      alignLethalDamageToDestruction: true,
      damageSource: "imperial_procession_doomsday",
      superweaponFamily: "doomsday",
    });
  }

  // One shot, and then the parade carries on as though nothing had happened.
  function tickRetaliation(scene, controller, nowMs) {
    if (controller.pendingDoomsday) {
      if (toFiniteNumber(controller.pendingDoomsday.landsAtMs, 0) <= nowMs) {
        landDoomsday(scene, controller, nowMs);
      }
      return;
    }
    if (toFiniteNumber(controller.doomsdayReadyAtMs, 0) > nowMs) {
      return;
    }

    const aggressor = findFreshAggressor(
      controller,
      toFiniteNumber(controller.doomsdayHandledAtMs, 0),
    );
    if (!aggressor) {
      return;
    }
    controller.doomsdayHandledAtMs = aggressor.atMs;

    const flagship = scene.getEntityByID(toInt(controller.flagshipEntityID, 0));
    const target = scene.getEntityByID(aggressor.aggressorID);
    if (!flagship || !target) {
      return;
    }
    if (fireDoomsday(scene, controller, flagship, target, nowMs)) {
      controller.doomsdayReadyAtMs = nowMs + DOOMSDAY_COOLDOWN_MS;
    }
  }

  function tickScene(scene, nowMs) {
    // The guard that makes this free for the rest of the universe. isEnabled is
    // checked first so a disabled procession reads nothing at all, and
    // resolveAmarrSystemID is memoised after its first call.
    if (!isEnabled() || !scene || toInt(scene.systemID, 0) !== resolveAmarrSystemID()) {
      return;
    }

    const controller = scene.imperialProcession || null;
    const flying = controller && Array.isArray(controller.entries);

    if (flying) {
      controller.entries = controller.entries.filter(
        (entry) => Boolean(scene.getEntityByID(entry.entityID)),
      );
      if (controller.entries.length === 0) {
        // Killed, or never fully materialised. Stand down and come back later.
        scene.imperialProcession = { respawnAtMs: nowMs + RESPAWN_DELAY_MS };
        return;
      }
    }

    const players = listPlayersInSystem(scene);

    if (flying) {
      if (players.length === 0) {
        // Nobody watching. Hold everything -- no warp, no locks -- and pack up
        // once the grace period is out. Cleared rather than given a respawn
        // delay, because an empty system is not a death: the next arrival gets
        // the parade immediately.
        controller.emptySinceMs = toFiniteNumber(controller.emptySinceMs, 0) || nowMs;
        if (nowMs - controller.emptySinceMs >= EMPTY_SYSTEM_GRACE_MS) {
          despawnProcession(scene, controller, nowMs);
          scene.imperialProcession = null;
        }
        return;
      }
      controller.emptySinceMs = 0;

      if (toFiniteNumber(controller.nextWarpAtMs, 0) <= nowMs) {
        warpToNextStation(scene, controller, nowMs);
      }
      const inTransit = toFiniteNumber(controller.arrivesAtMs, 0) > nowMs;
      if (!inTransit && controller.parked !== true) {
        settleFormation(scene, controller);
        controller.parked = true;
      }

      // Every tick rather than on the sweep clock: a doomsday that answers six
      // seconds late is a bug report. It is seven map lookups, and only while
      // somebody is in the system to have shot at.
      tickRetaliation(scene, controller, nowMs);
      return;
    }

    // Nothing flying. The parade is for somebody, so it waits for one.
    if (players.length === 0) {
      return;
    }
    if (toFiniteNumber(controller && controller.respawnAtMs, 0) > nowMs) {
      return;
    }
    scene.imperialProcession =
      spawnProcession(scene, nowMs) || { respawnAtMs: nowMs + RESPAWN_DELAY_MS };
  }

  return {
    tickScene,
    _testing: {
      listPlayersInSystem,
      resolveAmarrSystemID,
      resolveMaterialSetID,
      resolveStations,
    },
  };
}

module.exports = {
  AMARR_SYSTEM_NAME,
  DOOMSDAY_COOLDOWN_MS,
  DOOMSDAY_DAMAGE,
  DOOMSDAY_FX_GUID,
  DOOMSDAY_WINDUP_MS,
  DWELL_MS,
  EMPTY_SYSTEM_GRACE_MS,
  FORMATION_SLOTS,
  RESPAWN_DELAY_MS,
  SKIN_NAME_BY_PROFILE_ID,
  STATION_STANDOFF_METERS,
  buildFormationBasis,
  createImperialProcession,
  resolveFormationCentre,
  resolveSlotPoint,
};
