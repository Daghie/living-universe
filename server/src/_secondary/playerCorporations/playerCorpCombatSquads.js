"use strict";

// Combat op squads on grid. While somebody watches the system a fleet op or a
// roam is in, its staged members fly there as real hulls and fight: each is
// the member's own hull (the Phase 8 member hull profiles), spawned under the
// operator kind "player_corp_op" with the op's ID, and flown as one fleet by
// the alliance AI's FC supervisor (allianceFcFleet.js `external`): the fleet
// forms on an elected commander, lays a line and shoots one called target.
// The corp's alliance fleets are untouched; this only reuses the supervisor.
//
// What the op fights is chosen here, never by the hulls: pirate NPCs near the
// op's anchor that its rules of engagement allow, plus the rats of the combat
// site a fleet op was sent to. Capsuleers are never on the list. Only those
// pirates are declared hostile to the op (a combat group pair), so the rest
// of the grid leaves the members alone as they leave it alone.
//
// Kills are credited to the op when a foe leaves a wreck and the members did
// most of its damage (the threat memory). Each hull has its member as eve.js
// pilot, so eve.js itself pays the bounty to that member and owns the wreck
// to it. A member hull
// that leaves a wreck is lost: the op books it (playerCorpOps markLostLive),
// which pods the member home and files its SRP claim. A hull that leaves
// without one is restaged.
//
// Anchors: a fleet op at a combat anomaly stands off its beacon, after
// materializing the site's rats; at an LU pirate camp it stands off the
// camp's hulls; holding a system, it stands off the watching player. A roam
// lands at the gate it came in by, and stands down when the dwell ends.

//
// The player can take hulls out of the fleet and order them one by one
// (playerCorpCombatControl.js), call a primary and a secondary for the hulls
// still in it, choose its formation, and send members home (Phase 10).

const combatRules = require("./playerCorpCombatOps");
const { createCombatControl, REJOIN_WARP_METERS, RETREAT_MIN_METERS } = require("./playerCorpCombatControl");
const { claimMemberWreck, wreckOf } = require("./salvage/memberWrecks");
const { memberHullIdentity } = require("./memberHullPresentation");

const OPERATOR_KIND = "player_corp_op";
const MAX_HULLS = 25;
const SPAWN_RETRY_MS = 30 * 1000;
const RESERVATION_PRIORITY = 40;
// Pirates this close to the anchor are the op's to fight.
const FOE_RANGE_METERS = 150_000;
const SPAWN_STANDOFF_METERS = 20_000;
const GATE_STANDOFF_METERS = 12_000;
const SPAWN_RING_METERS = 1_500;
// Polls in a row with no site rat left before a site counts as cleared.
const CLEAR_CONFIRM_POLLS = 2;
// A member sent home warps out and leaves the grid; one whose warp never
// starts is taken off after this long.
const LEAVE_TIMEOUT_MS = 90 * 1000;
const FORMATIONS = Object.freeze(["doctrine", "line", "brawl"]);
// a ready hull with no fleet on grid waits this long for a mate
// still away (inside the pilot brain's 5 minute claim timeout).
const READY_WAIT_MS = 3 * 60 * 1000;
// a hull this far from its fleet under no order is a stray and is
// brought back: the distance the CEO's retreat warps at least ("not at the
// fight"), far beyond anything a formation or a chase spreads to, and well
// short of the 7,864 km an escape warps.
const STRAY_METERS = RETREAT_MIN_METERS;
const TEAM_PREFIX = "player-corp-op:";
const FOE_GROUP_PREFIX = "player-corp-foe:";
// #482 switch (owner exception 17 Nov, LU Monitor #530): fleetOpFoeTagsEnabled, read per call,
// default on. Off: foes are tagged on their controller only, as before #482 (no entity tag, no
// re-tag of a rebuilt controller or a re-created entity).
function foeTagsEnabled() {
  try { return require("../../config").fleetOpFoeTagsEnabled !== false; } catch (_error) { return true; }
}
// Operator kinds that are never the op's to fight, whatever their faction.
const NOT_FOES = new Set(["player_corp_op", "industrial_hireling", "allianceAi"]);
// A member on standby holds where it is with its guns off.
const STANDBY_OVERRIDES = Object.freeze({
  autoAggro: false,
  autoActivateWeapons: false,
  autoAggroTargetClasses: [],
  proximityAggroTargetClasses: [],
  returnToHomeWhenIdle: false,
  movementMode: "hold",
  thinkIntervalMs: 1_000,
});

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function distance(left, right) {
  if (!left || !right) return Infinity;
  const dx = (Number(left.x) || 0) - (Number(right.x) || 0);
  const dy = (Number(left.y) || 0) - (Number(right.y) || 0);
  const dz = (Number(left.z) || 0) - (Number(right.z) || 0);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function offset(position, dx, dz = 0) {
  return { x: (Number(position.x) || 0) + dx, y: Number(position.y) || 0, z: (Number(position.z) || 0) + dz };
}

function teamKeyOf(opID) {
  return `${TEAM_PREFIX}${opID}`;
}

// What tagCombatTeam stamps on the op's hulls for that team key.
function teamGroupOf(opID) {
  return `alliance-ai:${teamKeyOf(opID)}`;
}

function foeGroupOf(opID) {
  return `${FOE_GROUP_PREFIX}${opID}`;
}

function createCombatSquads(deps = {}) {
  const { getScene, npc, fc, profileFor } = deps;
  for (const [name, value] of Object.entries({ getScene, npc, fc, profileFor })) {
    if (!value) throw new TypeError(`createCombatSquads requires ${name}`);
  }
  const relations = deps.relations || null;
  const threatMemory = deps.threatMemory || null;
  const isPirateNpc = typeof deps.isPirateNpc === "function" ? deps.isPirateNpc : () => false;
  const physicalBudget = deps.physicalBudget || null;
  // sites: { materialize(scene, instanceID) -> { position } | null,
  // isActive(instanceID), encountersCleared(instanceID) }
  const sites = deps.sites || null;
  const stargates = typeof deps.stargates === "function" ? deps.stargates : () => [];
  const hullSizeOf = typeof deps.hullSizeOf === "function" ? deps.hullSizeOf : () => null;
  const getCorporationRecord = typeof deps.getCorporationRecord === "function" ? deps.getCorporationRecord : () => null;
  const systemName = typeof deps.systemName === "function" ? deps.systemName : (id) => String(id);
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const setRepeating = deps.setRepeating || ((fn, ms) => {
    const handle = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpCombatSquads", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearRepeating = deps.clearRepeating || ((handle) => clearInterval(handle));
  const log = deps.log || null;
  // per-hull target choice (lib/ops/fleetTargetChoice
  // createFleetTargeting); without it the fleet flies as LU's did.
  const targeting = deps.targeting || null;
  // luFleetCore's pilot brain escape (lib/ops/hullEscape
  // createHullEscape); without it, or with a core older than contract 1.2,
  // no op hull ever leaves on its own.
  const escape = deps.escape || null;
  let unsubscribeEscape = null;
  // memberWrecks: { claim({ wreckID, characterID, corporationID, scene }) }
  // (lib/salvage/memberWrecks): a lost hull's wreck back to member and corp.
  const memberWrecks = deps.memberWrecks || null;
  // Salvage bookmarks (lib/salvage): a member files its own kill's wreck.
  const salvage = deps.salvage || null;
  // To Hack bookmarks (lib/explore/siteBookmarks): a site whose rats are dead
  // but whose cans still need an explorer is handed to the explorers.
  // toHack: { bookmarkSite({ corporationID, characterID, systemID, position,
  // name, siteKey, siteID, instanceID }) }; sites.hackLeft(scene, instanceID)
  // counts the cans left. clearScanned({ corporationID, siteID }) deletes the
  // site's Combat Sites bookmark once the fleet is done with it.
  const toHack = deps.toHack || null;
  // flightSkills.apply(entity, { characterID, corporationID,
  // shipTypeID }) puts the member's own trained skills on the hull
  // (lib/careers/memberFlightSkills); without it hulls fly the authored skills.
  const flightSkills = deps.flightSkills || null;
  // G1 (pt1-rally): the squad hull replaces the hull the member's corp flight drew (one hull per pilot).
  const takeFlownHull = typeof deps.takeFlownHull === "function" ? deps.takeFlownHull : () => false;
  let ops = deps.ops || null;
  // celestials(systemID) -> [{ itemID, position, radius }]: where a retreat
  // and a member sent home warp to.
  const celestials = typeof deps.celestials === "function" ? deps.celestials : () => [];
  const control = createCombatControl({
    npc,
    warp: typeof deps.warp === "function" ? deps.warp : undefined,
    celestials,
    now,
    log,
  });

  // opID -> state; see newState.
  const live = new Map();
  // opID -> Map(characterID -> "Name (Hull)"): staged members whose hull has
  // no profile (no saved fit of the corp flies it). They stay off grid; the
  // op says so (describe) and the log warns once per member.
  const unfitted = new Map();
  let ticker = null;
  let reservationSerial = 0;

  // ---- where an op fights ----

  function observed(scene) {
    return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  }

  // { systemID, routeIndex, wanted }: a fleet op fights at staging from the
  // rally on; a roam is on grid at staging while it rallies and in each
  // system for that stop's dwell.
  function placeOf(op) {
    if (op.type === "roam") {
      const route = op.route || {};
      const systemIDs = Array.isArray(route.systemIDs) ? route.systemIDs : [];
      const routeIndex = op.status === "rallying" ? 0 : toPositiveInt(route.index, 0);
      const systemID = toPositiveInt(systemIDs[Math.min(routeIndex, Math.max(0, systemIDs.length - 1))], 0) ||
        op.staging.solarSystemID;
      const wanted = op.status === "rallying" || (op.status === "running" && route.phase === "dwell");
      return { systemID, routeIndex, wanted };
    }
    return { systemID: op.staging.solarSystemID, routeIndex: 0, wanted: op.status === "rallying" || op.status === "running" };
  }

  function observerPosition(scene) {
    for (const session of scene.sessions.values()) {
      const shipID = toPositiveInt(session && session._space && session._space.shipID, 0);
      const ship = shipID ? scene.getEntityByID(shipID) : null;
      if (ship && ship.position) return ship.position;
    }
    return null;
  }

  // { kind, position, siteInstanceID?, flightID? } or null.
  function resolveAnchor(op, scene, place) {
    if (op.type === "roam") {
      const route = op.route || {};
      const systemIDs = route.systemIDs || [];
      const cameFrom = place.routeIndex > 0 ? toPositiveInt(systemIDs[place.routeIndex - 1], 0) : 0;
      const goingTo = toPositiveInt(systemIDs[place.routeIndex + 1], 0);
      const gates = stargates(place.systemID) || [];
      const gate = gates.find((entry) => toPositiveInt(entry && entry.destinationSolarSystemID, 0) === (cameFrom || goingTo)) || gates[0];
      if (gate && gate.position) return { kind: "gate", gateID: toPositiveInt(gate.itemID, 0), position: gate.position, standoff: GATE_STANDOFF_METERS };
    }
    const target = op.type === "fleet" ? op.target || {} : {};
    if (target.kind === "rat_site" && target.instanceID && sites) {
      const site = sites.materialize(scene, target.instanceID);
      if (site && site.position) return { kind: "site", position: site.position, siteInstanceID: toPositiveInt(target.instanceID, 0), standoff: SPAWN_STANDOFF_METERS };
    }
    if (target.kind === "hostile_site" && target.flightID) {
      const camp = flightCentroid(scene, String(target.flightID));
      if (camp) return { kind: "camp", position: camp, flightID: String(target.flightID), standoff: SPAWN_STANDOFF_METERS };
    }
    const watcher = observerPosition(scene);
    return watcher ? { kind: "hold", position: watcher, standoff: SPAWN_STANDOFF_METERS } : null;
  }

  function flightCentroid(scene, flightID) {
    let x = 0, y = 0, z = 0, count = 0;
    for (const entity of dynamicEntities(scene)) {
      if (!entity || String(entity.livingUniverseFlightID || "") !== flightID || !entity.position) continue;
      x += Number(entity.position.x) || 0;
      y += Number(entity.position.y) || 0;
      z += Number(entity.position.z) || 0;
      count += 1;
    }
    return count > 0 ? { x: x / count, y: y / count, z: z / count } : null;
  }

  function dynamicEntities(scene) {
    return scene && scene.dynamicEntities instanceof Map ? scene.dynamicEntities.values() : [];
  }

  // ---- materializing ----

  function newState(op, place, anchor) {
    const state = {
      opID: op.opID,
      corporationID: op.corporationID,
      systemID: place.systemID,
      routeIndex: place.routeIndex,
      anchor,
      reservations: [],
      entityByCharacter: new Map(),
      characterByEntity: new Map(),
      squadByEntity: new Map(),
      squadOrders: squadOrdersOf(op),
      roe: op.roe || combatRules.DEFAULT_ROE,
      fleet: null,
      fleetKey: "",
      enemy: null,
      enemyKey: "",
      // foeID -> { name, typeID, bounty, hullSize, ours, others, topCharacterID, called }
      foes: new Map(),
      // foeID -> the entity the op tagged, kept so the tag can be cleared once
      // the foe has left the grid alive.
      tagged: new Map(),
      kills: 0,
      emptyPolls: 0,
      announcedIndex: -1,
      nextSpawnAtMs: 0,
      lastError: null,
      // entityID -> the player's order (playerCorpCombatControl); out of the fleet.
      held: new Map(),
      // entityID -> { characterID, untilMs }: members sent home, warping out.
      leaving: new Map(),
      calls: { primaryID: 0, secondaryID: 0 },
      // the fleet's target hooks (installTargeting).
      targetHooks: null,
      formation: formationOf(op),
      // escape. escapeOn: the op lets its hulls escape (op.escape,
      // default on); away: entityID -> { characterID, phase } for hulls the
      // pilot brain is flying off grid, out of the fleet until it hands them
      // back; opStatus: the op's status at the last poll.
      escapeOn: op.escape !== false,
      away: new Map(),
      opStatus: op.status,
      // ready hulls waiting for a mate (entityID -> since), and
      // strays already logged.
      waiting: new Map(),
      strays: new Set(),
      // where a rejoining hull goes when the commander is no lead
      // (set below, once the state exists).
      fleetPointFor: null,
    };
    state.fleetPointFor = (scene, exceptID) => fleetPoint(state, scene, exceptID);
    return state;
  }

  function formationOf(op) {
    return FORMATIONS.includes(op && op.formation) ? op.formation : "doctrine";
  }

  function squadOrdersOf(op) {
    const out = {};
    for (const squad of Object.values(op.squads || {})) {
      out[squad.squadID] = squad.order && squad.order.kind === "standby" ? "standby" : "engage";
    }
    return out;
  }

  function materialize(op, scene, place, nowMs) {
    let state = live.get(op.opID) || null;
    if (state && state.nextSpawnAtMs > nowMs) return null;
    const leavingCharacters = state ? new Set([...state.leaving.values()].map((entry) => entry.characterID)) : new Set();
    const staged = Object.values(op.attendees || {})
      .filter((attendee) => attendee.state === "staged" && !attendee.pendingLiveLoss &&
        !(state && state.entityByCharacter.has(toPositiveInt(attendee.characterID, 0))))
      .filter((attendee) => !leavingCharacters.has(toPositiveInt(attendee.characterID, 0)));
    noteUnfitted(op, staged.filter((attendee) => !profileFor(attendee.shipTypeID, op.corporationID)));
    const waiting = staged
      .filter((attendee) => profileFor(attendee.shipTypeID, op.corporationID))
      .slice(0, Math.max(0, MAX_HULLS - (state ? state.entityByCharacter.size : 0)));
    if (waiting.length === 0) return null;
    if (!state) {
      const anchor = resolveAnchor(op, scene, place);
      if (!anchor) return remember(op, place, null, nowMs, "NO_ANCHOR");
      state = newState(op, place, anchor);
      live.set(op.opID, state);
      if (relations) relations.set(teamGroupOf(op.opID), foeGroupOf(op.opID), "hostile");
    }
    const reservationID = `${OPERATOR_KIND}:${op.opID}:combat:${(reservationSerial += 1)}`;
    if (physicalBudget) {
      const reserved = physicalBudget.reserve({
        reservationID,
        ownerKind: OPERATOR_KIND,
        ownerID: op.opID,
        systemID: place.systemID,
        shipCount: waiting.length,
        priority: RESERVATION_PRIORITY,
      });
      if (!reserved || reserved.success !== true) return remember(op, place, state, nowMs, `PHYSICAL_BUDGET_${reserved && reserved.reason}`);
    }
    const corporation = getCorporationRecord(op.corporationID) || {};
    const base = offset(state.anchor.position, state.anchor.standoff || SPAWN_STANDOFF_METERS);
    let spawned = 0;
    let lastError = null;
    waiting.forEach((attendee, index) => {
      const angle = (2 * Math.PI * index) / Math.max(1, waiting.length);
      const position = offset(base, Math.cos(angle) * SPAWN_RING_METERS, Math.sin(angle) * SPAWN_RING_METERS);
      const characterID = toPositiveInt(attendee.characterID, 0);
      const condition = attendee.issuedHullItemID ? deps.readIssuedHullCondition?.(op, attendee) : null;
      const issuedFit = attendee.issuedHullItemID ? deps.readIssuedHullFit?.(op, attendee) : null;
      if (attendee.issuedHullItemID && (!condition || (deps.readIssuedHullFit && !issuedFit))) {
        lastError = "ISSUED_HULL_CONDITION_UNAVAILABLE";
        return;
      }
      try { takeFlownHull(characterID); } catch (_) { /* the flight just stays as it is */ }
      const result = npc.spawnNpcBatchInSystem(place.systemID, {
        profileID: profileFor(attendee.shipTypeID, op.corporationID).profileID,
        amount: 1,
        position,
        spawnStateOverrides: [{ position }],
        ...(condition ? { initialCondition: condition, skipInitialBehaviorTick: true } : {}),
        ...(issuedFit ? { issuedCombatFit: issuedFit } : {}),
        anchorName: String(op.name || "Corporation op"),
        transient: true,
        runtimeKind: "nativeCombat",
        operatorKind: OPERATOR_KIND,
        operatorID: op.opID,
        preferredTargetID: 0,
        // Owned by the member, not the NPC profile corp (memberHullPresentation).
        ...memberHullIdentity({ characterID, corporationID: op.corporationID, allianceID: corporation.allianceID }),
        slimNameOverride: attendee.name,
      });
      const entityID = toPositiveInt(result && result.success && result.data && (result.data.spawnedEntityIDs || [])[0], 0);
      const entity = entityID ? scene.getEntityByID(entityID) : null;
      if (!entity) {
        lastError = (result && result.errorMsg) || "SPAWN_FAILED";
        return;
      }
      // The member flies it. No livingUniverseActorID: capsuleer recovery
      // would own the hull and refuse to remove or kill it (Phase 8).
      if (issuedFit) Object.defineProperty(entity, 'issuedCombatStock', { value: {
        original: issuedFit.ammoRows, rootRoute: issuedFit.rootRoute, pending: null, spent: {},
      } });
      if (issuedFit && deps.acceptIssuedAmmoAction) Object.defineProperty(entity, 'issuedAmmoAction', {
        value: (requests, acknowledge = false, dispatch) => {
          const active = ops?.getOp?.(op.corporationID, op.opID);
          const pilot = active?.attendees[characterID];
          const belongs = state.entityByCharacter.get(characterID) === entityID ||
            state.leaving.get(entityID)?.characterID === characterID;
          return (belongs && live.get(op.opID) === state && scene.getEntityByID(entityID) === entity &&
            pilot?.issuedHullItemID === attendee.issuedHullItemID && !pilot.pendingLiveLoss &&
            !active.returnAfterCondition && !active.returnAfterCombatCredit && observed(scene) &&
            ['staged', 'returning'].includes(pilot.state) &&
            deps.acceptIssuedAmmoAction(active, pilot, entity, requests, acknowledge, dispatch)) || false;
        },
      });
      if (issuedFit && deps.persistIssuedFlight) Object.defineProperty(entity, "persistIssuedFlight", {
        value: (token, cursor) => {
          const active = ops?.getOp?.(op.corporationID, op.opID);
          const pilot = active?.attendees[characterID];
          const current = state.entityByCharacter.get(characterID) === entityID ||
            state.leaving.get(entityID)?.characterID === characterID;
          const detached = pilot?.pendingLiveLoss?.waitingIssuedFlights === true;
          return pilot?.issuedHullItemID === attendee.issuedHullItemID &&
            (detached || current && live.get(op.opID) === state && scene.getEntityByID(entityID) === entity && !pilot.pendingLiveLoss) &&
            deps.persistIssuedFlight(active, pilot, entity, token, cursor);
        },
      });
      entity.npcPilotCharacterID = characterID;
      // eve.js's own pilot field: kills, killmails, wrecks, bounties and the
      // hull's skills go to the member, as for any real pilot. eve.js resets
      // it to 0 when it (re)presents a native NPC, so the poll reapplies it.
      entity.pilotCharacterID = characterID;
      // the op's id on the hull, so luFleetCore's escape events
      // (operatorID) name the op; eve.js carries none onto the entity.
      entity.operatorID = op.opID;
      if (issuedFit) Object.defineProperty(entity, "captureIssuedVictory", {
        value: (lossScene, target, receipt, appliedDamage) => {
          if (scene !== lossScene || live.get(op.opID) !== state ||
              state.entityByCharacter.get(characterID) !== entityID ||
              scene.getEntityByID(entityID) !== entity || scene.getEntityByID(target.itemID) !== target) return null;
          const paidFlight = receipt?.dispatch?.scope?.kind === "missile" && receipt?.dispatch?.flight &&
            receipt.opID === op.opID && receipt.characterID === characterID && receipt.dispatch.scope.targetID === target.itemID;
          if (paidFlight && !state.foes.has(target.itemID)) adoptFoe(state, scene, target.itemID);
          trackDamage(state, scene);
          const foe = state.foes.get(target.itemID);
          if (!foe) return null;
          const ours = foe.ours + (paidFlight ? Math.max(0, Number(appliedDamage) || 0) : 0);
          if (!(ours > 0 && ours >= foe.others || ours === 0 && foe.others === 0 && (foe.called || paidFlight))) return null;
          return { name: foe.name, typeID: foe.typeID, bounty: foe.bounty, origin: foe.origin,
            killerCharacterID: foe.topCharacterID || characterID };
        },
      });
      // A combat hull: the pilot brain runs its fitted tank and propulsion and
      // may warp it out. The corp's other hulls of this operator kind (mining
      // op miners and haulers, explorers, salvagers, PI) carry no mark.
      entity.pilotBrainHull = true;
      // and the member's trained skills fly it, not the doctrine's
      // all-V authoring skills.
      if (flightSkills) flightSkills.apply(entity, { scene, characterID, corporationID: op.corporationID, shipTypeID: entity.typeID });
      entity.itemName = attendee.name;
      entity.slimName = attendee.name;
      state.entityByCharacter.set(characterID, entityID);
      state.characterByEntity.set(entityID, characterID);
      state.squadByEntity.set(entityID, attendee.squadID || attendee.slot || null);
      deps.deliverRecoveredDischarge?.(op, attendee, entity, scene);
      if (attendee.issuedHullItemID && ops?.markLostLive) {
        // Runtime-only port bound to this exact projection and pilot.
        Object.defineProperty(entity, "captureIssuedOpCasualty", {
          value: (lossScene, cleanup) => {
            const belongs = state.entityByCharacter.get(characterID) === entityID ||
              state.leaving.get(entityID)?.characterID === characterID;
            if (lossScene !== scene || live.get(op.opID) !== state || scene.getEntityByID(entityID) !== entity ||
                !belongs || !(Number(entity.conditionState?.damage) >= 1)) {
              return { success: false, errorMsg: "PLAYER_CORP_LIVE_LOSS_WRONG_PROJECTION" };
            }
            let waitingIssuedFlights = false;
            if (entity.issuedAmmoAction) {
              const current = ops.getOp(op.corporationID, op.opID);
              const existing = current?.attendees[characterID];
              if (!existing) return { success: false, errorMsg: "PLAYER_CORP_LIVE_AMMO_PENDING" };
              if (!existing.pendingLiveLoss && !deps.settleIssuedAmmoHandoff?.(current, existing, entity)) {
                if (!deps.settleIssuedAmmoHandoff?.(current, existing, entity, true)) {
                  return { success: false, errorMsg: "PLAYER_CORP_LIVE_AMMO_PENDING" };
                }
                waitingIssuedFlights = true;
              }
            }
            return ops.markLostLive(op.corporationID, op.opID, characterID,
              { captureIssuedItemID: attendee.issuedHullItemID, cleanup, waitingIssuedFlights });
          },
        });
      }
      spawned += 1;
    });
    if (spawned === 0) {
      if (physicalBudget) physicalBudget.release(reservationID);
      return remember(op, place, state, nowMs, lastError || "SPAWN_FAILED");
    }
    state.reservations.push(reservationID);
    state.lastError = lastError;
    if (log) log.info(`[PlayerCorpOps] ${op.opID} on grid in ${systemName(place.systemID)}: ${spawned} combat hull(s) at the ${state.anchor.kind}`);
    rebuildFleet(state, scene, nowMs, true);
    ensureTicking();
    return state;
  }

  // Records the staged members with no profile for their hull, warning once
  // for each newly found one.
  function noteUnfitted(op, attendees) {
    const before = unfitted.get(op.opID) || new Map();
    const found = new Map();
    for (const attendee of attendees) {
      const characterID = toPositiveInt(attendee.characterID, 0);
      const label = `${attendee.name || characterID} (${attendee.shipName || attendee.shipTypeID})`;
      found.set(characterID, label);
      if (!before.has(characterID) && log) {
        log.warn(`[PlayerCorpOps] ${op.opID} ${label} stays off grid: the corp has no saved fit for that ship`);
      }
    }
    if (found.size > 0) unfitted.set(op.opID, found);
    else unfitted.delete(op.opID);
  }

  function unfittedError(opID) {
    const missing = unfitted.get(opID);
    if (!missing || missing.size === 0) return null;
    return `No saved fit for: ${[...missing.values()].join(", ")}. They stay off grid.`;
  }

  function remember(op, place, stateArg, nowMs, errorMsg) {
    const state = stateArg || live.get(op.opID) || null;
    if (state) {
      if (state.lastError !== errorMsg && log) log.warn(`[PlayerCorpOps] ${op.opID} could not materialize combat hulls: ${errorMsg}`);
      state.lastError = errorMsg;
      state.nextSpawnAtMs = nowMs + SPAWN_RETRY_MS;
    } else if (log) {
      log.warn(`[PlayerCorpOps] ${op.opID} could not materialize combat hulls in ${systemName(place.systemID)}: ${errorMsg}`);
    }
    return null;
  }

  // The FC fleet is the hulls whose squad engages. Rebuilt whenever that set
  // changes: the supervisor fixes its roster on the pass that first engages,
  // and nothing joins a fleet record after that.
  function rebuildFleet(state, scene, nowMs, force = false) {
    const engaged = [];
    const standby = [];
    for (const entityID of state.characterByEntity.keys()) {
      if (!scene.getEntityByID(entityID)) continue;
      // The player's hulls fly the player's orders, outside the fleet.
      if (state.held.has(entityID)) continue;
      // so does a hull the pilot brain is flying off grid.
      if (isAway(state, entityID)) continue;
      const squadID = state.squadByEntity.get(entityID);
      (state.squadOrders[squadID] === "standby" ? standby : engaged).push(entityID);
    }
    engaged.sort((a, b) => a - b);
    const key = `${state.formation}:${engaged.join(",")}`;
    if (!force && key === state.fleetKey) return;
    const previous = state.fleet;
    const previousIDs = state.fleetKey.split(":")[1] || "";
    state.fleetKey = key;
    for (const entityID of standby) {
      npc.clearManualOrder(entityID);
      npc.setBehaviorOverrides(entityID, flagFor(state, entityID, { ...STANDBY_OVERRIDES })); // flagFor
      npc.wakeNpcController(entityID, 0);
    }
    if (engaged.length === 0) {
      state.fleet = null;
      return;
    }
    // Hulls left or rejoined an engaged fleet, its commander still in it: the
    // fleet keeps fighting, as after a death, instead of forming up again.
    // The roster is re-cut on the next pass. A rejoining hull is handed back
    // only once it is close to the commander (playerCorpCombatControl.js), so
    // the FC has no straggler to re-form on.
    if (!force && previous && previous.phase === fc.PHASE.ENGAGED && previous.formation === state.formation &&
        engaged.includes(previous.fcEntityID)) {
      const before = new Set(previousIDs.split(",").filter(Boolean).map(Number));
      const joined = engaged.filter((entityID) => !before.has(entityID));
      previous.memberEntityIDs = engaged;
      if (joined.length > 0) previous.roleOverrides = formationRoles(state, engaged);
      previous.roster = null;
      previous.wingTargets = {};
      return;
    }
    const corporation = getCorporationRecord(state.corporationID) || {};
    const ticker = String(corporation.tickerName || corporation.ticker || "CORP");
    const fleet = fc.buildFleetRecord({
      sideIndex: 0,
      allianceKey: teamKeyOf(state.opID),
      allianceName: String(corporation.corporationName || ticker),
      ticker,
      label: `${ticker} ${state.opID}`,
      fcEntityID: 0,
      memberEntityIDs: engaged,
      stationStepMeters: fc.FORMATION_RANGE_STEP_METERS,
      nowMs,
    });
    fleet.formation = state.formation;
    fleet.roleOverrides = formationRoles(state, engaged);
    installTargeting(state, fleet);
    installEscape(state, fleet);
    fc.ensureFleetLeader(scene, fleet);
    fc.enterForming(scene, fleet, nowMs);
    state.fleet = fleet;
  }

  // the supervisor's two target hooks (allianceFcFleet pickTarget
  // and syncFleetOrders) on the op's fleet record. Free picks are foes the
  // rules of engagement allow; the CEO's calls are always valid.
  function installTargeting(state, fleet) {
    if (!targeting) return;
    const hooks = targeting.hooksFor(() => ({
      calls: state.calls,
      allowed: (foeID) => {
        const foe = state.foes.get(foeID);
        return Boolean(foe) &&
          combatRules.roeAllows(state.roe, { player: false, hostile: true, hullSize: foe.hullSize }).allowed === true;
      },
      sizeOf: (foeID) => (state.foes.get(foeID) || {}).hullSize || null,
    }));
    fleet.preferInTier = hooks.preferInTier;
    fleet.planHullTargets = hooks.planHullTargets;
    state.targetHooks = hooks;
  }

  // ---- dynamicCorp: escape (lib/ops/hullEscape) ----

  // Whether core offers escape, read once per supervisor pass, poll or event
  // (beginEscapePass) rather than on every per-hull question of the pass.
  let escapeCached = null;

  function beginEscapePass() {
    escapeCached = Boolean(escape) && escape.available() === true;
  }

  function endEscapePass() {
    escapeCached = null;
  }

  // Runs fn as one escape pass: availability is read once, and always cleared.
  function inEscapePass(fn) {
    beginEscapePass();
    try {
      return fn();
    } finally {
      endEscapePass();
    }
  }

  function escapeLive() {
    if (escapeCached !== null) return escapeCached;
    return Boolean(escape) && escape.available() === true;
  }

  function escapeOn(state) {
    return state.escapeOn !== false && escapeLive();
  }

  // The brain has this hull escaping now (its record exists).
  function brainHas(entityID) {
    return escapeLive() && escape.state(entityID) !== null;
  }

  // Out of the fleet: the pilot brain is flying this hull, or it was dropped
  // mid-warp and has not landed yet (bringBack). Skipped by every pass and poll.
  function isAway(state, entityID) {
    return state.away.has(entityID) || brainHas(entityID);
  }

  // A hull held by the CEO's own order (not a rejoin after an escape).
  function ceoHolds(state, entityID) {
    const held = state.held.get(entityID);
    return Boolean(held) && held.fromEscape !== true;
  }

  // The overrides a write for this hull carries: the escape flag for a hull
  // under the op's AI on an op that allows escape, never for a hull the CEO
  // holds (playerCorpCombatControl writes those itself, without it). A hull
  // the brain is flying keeps the flag on any write, so no stray write ends it.
  function flagFor(state, entityID, overrides) {
    if (state.held.has(entityID)) return overrides;
    if (escapeOn(state) || brainHas(entityID)) return escape.withFlag(overrides);
    return overrides;
  }

  // The supervisor's two escape hooks (allianceFcFleet memberAway and
  // writeOverrides) on the op's fleet record.
  function installEscape(state, fleet) {
    if (!escape) return;
    fleet.isAway = (entityID) => isAway(state, entityID);
    fleet.overridesFor = (entityID, overrides) => flagFor(state, entityID, overrides);
  }

  // Another hull of the op is on grid with the fleet: what a recovered hull
  // rejoins. One rejoining from an escape counts (it is on its way back).
  function fleetOnGrid(state, scene, exceptID) {
    for (const entityID of state.characterByEntity.keys()) {
      if (entityID === exceptID || isAway(state, entityID) || !scene.getEntityByID(entityID)) continue;
      return true;
    }
    return false;
  }

  function warping(scene, entity) {
    return Boolean(entity) && (String(entity.mode || "").toUpperCase() === "WARP" ||
      (typeof scene.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity) === true));
  }

  // Takes a hull out of the fleet while the pilot brain flies it. A commander
  // that left is replaced as a dead one is, so the fleet keeps fighting. A hull
  // the CEO holds stays the CEO's.
  function markAway(state, scene, entityID, phase, nowMs) {
    if (ceoHolds(state, entityID)) return false;
    const wasAway = state.away.has(entityID);
    state.away.set(entityID, { ...(state.away.get(entityID) || {}), characterID: state.characterByEntity.get(entityID) || 0, phase: phase || "leaving" });
    if (wasAway) return false;
    control.release(state, entityID);
    if (state.fleet && state.fleet.fcEntityID === entityID) fc.ensureFleetLeader(scene, state.fleet);
    rebuildFleet(state, scene, nowMs);
    return true;
  }

  // Where the fleet is, for a hull coming back: its commander (when that is
  // another hull on grid with it), else the other hulls' middle, else the
  // op's anchor.
  function fleetPoint(state, scene, exceptID) {
    const fcID = state.fleet ? state.fleet.fcEntityID : 0;
    if (fcID && fcID !== exceptID && !isAway(state, fcID) && !state.held.has(fcID)) {
      const lead = scene.getEntityByID(fcID);
      if (lead && lead.position) return lead.position;
    }
    let x = 0, y = 0, z = 0, count = 0;
    for (const entityID of state.characterByEntity.keys()) {
      if (entityID === exceptID || isAway(state, entityID) || state.held.has(entityID)) continue;
      const entity = scene.getEntityByID(entityID);
      if (!entity || !entity.position) continue;
      x += Number(entity.position.x) || 0;
      y += Number(entity.position.y) || 0;
      z += Number(entity.position.z) || 0;
      count += 1;
    }
    if (count > 0) return { x: x / count, y: y / count, z: z / count };
    return (state.anchor && state.anchor.position) || null;
  }

  // A hull far from the fleet and under nobody's order: the rejoin warp of a
  // recovered hull, or home when there is no fleet on grid to rejoin.
  function fetchBack(state, scene, entityID, nowMs) {
    if (fleetOnGrid(state, scene, entityID)) control.rejoinFromEscape(state, entityID, nowMs);
    else sendHomeFromGrid(state, state.characterByEntity.get(entityID), false);
  }

  // A hull the pilot brain gave back without being released by the op
  // (aborted, unclaimed, its controller paused, ...), or one the op dropped:
  // back under the op. A hull still aligning or in warp stays out of the fleet
  // ("landing") until it has landed or its warp was cancelled; then one on grid
  // rejoins the fleet, one at its safe spot warps back (or goes home).
  function bringBack(state, scene, entityID, nowMs) {
    const entity = scene ? scene.getEntityByID(entityID) : null;
    if (!entity || !state.characterByEntity.has(entityID)) {
      state.away.delete(entityID);
      return;
    }
    if (ceoHolds(state, entityID)) {
      state.away.delete(entityID);
      return;
    }
    if (warping(scene, entity)) {
      state.away.set(entityID, { ...(state.away.get(entityID) || {}), characterID: state.characterByEntity.get(entityID) || 0, phase: "landing" });
      return;
    }
    state.away.delete(entityID);
    const from = fleetPoint(state, scene, entityID);
    if (from && distance(entity.position, from) > REJOIN_WARP_METERS) fetchBack(state, scene, entityID, nowMs);
    if (live.has(state.opID)) rebuildFleet(state, scene, nowMs);
  }

  // Each tick and poll: who the pilot brain is flying now, and hulls dropped
  // mid-warp that have landed since. True when that changed.
  function syncAway(state, scene, nowMs) {
    let changed = false;
    for (const entityID of [...state.characterByEntity.keys()]) {
      // A hull sent home can end the op, which takes this state with it.
      if (!live.has(state.opID)) return true;
      const brain = escapeLive() ? escape.state(entityID) : null; // read once
      if (brain !== null) {
        if (markAway(state, scene, entityID, brain.phase, nowMs)) changed = true;
      } else if (state.away.has(entityID)) {
        const before = state.away.get(entityID);
        bringBack(state, scene, entityID, nowMs);
        if (state.away.get(entityID) !== before) changed = true;
      }
    }
    return changed;
  }

  // The safety net, once a poll: a live hull of the op that nobody flies
  // (not away, not held by an order, not on its way home) and that is farther
  // than STRAY_METERS from the op's anchor and from every hull still near the
  // anchor is brought back as a recovered hull is. Measured from the anchor's
  // group, not the fleet's middle, so one stray never makes the others look
  // stray.
  function fetchStrays(state, scene, nowMs) {
    const anchor = state.anchor && state.anchor.position;
    if (!anchor) return;
    const home = [anchor];
    for (const entityID of state.characterByEntity.keys()) {
      if (isAway(state, entityID) || state.held.has(entityID)) continue;
      const entity = scene.getEntityByID(entityID);
      if (entity && entity.position && distance(entity.position, anchor) <= STRAY_METERS) home.push(entity.position);
    }
    for (const entityID of [...state.characterByEntity.keys()]) {
      if (!live.has(state.opID)) return;
      if (isAway(state, entityID) || state.held.has(entityID)) continue;
      const entity = scene.getEntityByID(entityID);
      if (!entity || !entity.position || warping(scene, entity)) continue;
      const gap = Math.min(...home.map((point) => distance(entity.position, point)));
      if (gap <= STRAY_METERS) {
        state.strays.delete(entityID);
        continue;
      }
      if (!state.strays.has(entityID)) {
        state.strays.add(entityID);
        if (log) log.warn(`[PlayerCorpOps] ${state.opID} hull ${entityID} is ${Math.round(gap / 1000)} km from its fleet under no order; bringing it back`);
      }
      fetchBack(state, scene, entityID, nowMs);
      if (live.has(state.opID)) rebuildFleet(state, scene, nowMs);
    }
  }

  // A member's hull leaves the op and flies home, keeping what it earned:
  // the op's send-home path (playerCorpOps sendHomeFromGrid), which warps the
  // hull out through leave() below.
  function sendHomeFromGrid(state, characterID, damaged) {
    if (!characterID) return;
    const opLike = { opID: state.opID, corporationID: state.corporationID };
    if (ops && typeof ops.sendHomeFromGrid === "function") {
      const sent = ops.sendHomeFromGrid(state.corporationID, state.opID, [characterID], { damaged });
      if (sent && sent.success !== false) return;
      if (log) log.warn(`[PlayerCorpOps] ${state.opID} ${characterID} not sent home: ${sent && sent.errorMsg}`);
    }
    if (live.has(state.opID)) leave(opLike, [characterID]);
  }

  // The op whose hull an escape event names: by the operatorID stamped at
  // spawn, else by a scan of the live ops.
  function stateOfHull(event) {
    const entityID = toPositiveInt(event && event.entityID, 0);
    const byID = event && event.operatorID !== null && event.operatorID !== undefined ? live.get(String(event.operatorID)) : null;
    if (byID && byID.characterByEntity.has(entityID)) return byID;
    for (const state of live.values()) if (state.characterByEntity.has(entityID)) return state;
    return null;
  }

  // Another attendee of the op the brain still flies (leaving, recovering or
  // ready), other than these hulls.
  function othersAway(state, exceptIDs) {
    for (const entityID of state.characterByEntity.keys()) {
      if (exceptIDs.has(entityID)) continue;
      if (brainHas(entityID)) return true;
    }
    return false;
  }

  // A ready hull with no fleet on grid. With another hull of the op still
  // away on a running op it waits, claimed and not released, for a mate to be
  // ready too (they rejoin together at the op's anchor) or for READY_WAIT_MS;
  // a lone hull goes home.
  function onReady(state, scene, entityID, nowMs) {
    if (fleetOnGrid(state, scene, entityID)) {
      rejoinNow(state, scene, [entityID, ...state.waiting.keys()], nowMs);
      return;
    }
    const waitingIDs = [...state.waiting.keys()].filter((id) => brainHas(id));
    if (waitingIDs.length > 0) {
      rejoinNow(state, scene, [entityID, ...waitingIDs], nowMs);
      return;
    }
    if (state.opStatus === "running" && othersAway(state, new Set([entityID]))) {
      state.waiting.set(entityID, nowMs);
      return;
    }
    goHome(state, entityID);
  }

  // The brain's hull is the op's again: no longer waiting, claimed or away.
  function letGo(state, entityID) {
    state.waiting.delete(entityID);
    escape.release(entityID);
    state.away.delete(entityID);
  }

  function rejoinNow(state, scene, entityIDs, nowMs) {
    for (const id of new Set(entityIDs)) {
      letGo(state, id);
      control.rejoinFromEscape(state, id, nowMs);
    }
    if (live.has(state.opID)) rebuildFleet(state, scene, nowMs);
  }

  function goHome(state, entityID) {
    letGo(state, entityID);
    sendHomeFromGrid(state, state.characterByEntity.get(entityID), false);
  }

  // Each tick: waiting ready hulls whose wait is over, or whose fleet is back.
  function tickWaiting(state, scene, nowMs) {
    for (const [entityID, sinceMs] of [...state.waiting]) {
      if (!live.has(state.opID)) return;
      if (!brainHas(entityID) || !state.characterByEntity.has(entityID)) {
        state.waiting.delete(entityID);
        continue;
      }
      if (fleetOnGrid(state, scene, entityID)) rejoinNow(state, scene, [entityID], nowMs);
      else if (nowMs - sinceMs >= READY_WAIT_MS || !othersAway(state, new Set(state.waiting.keys()))) goHome(state, entityID);
    }
  }

  function onEscapeEvent(event) {
    const entityID = toPositiveInt(event && event.entityID, 0);
    if (!entityID) return;
    const state = stateOfHull(event);
    if (!state) {
      // Nobody's hull any more: hand it back rather than leave it held.
      if (event.type === "ready" || event.type === "out") escape.release(entityID);
      return;
    }
    // No scene: nothing is released, so the brain keeps the hull and its
    // claim timeout ("unclaimed") hands it back to a later event or pass.
    const scene = getScene(state.systemID);
    if (!scene) return;
    inEscapePass(() => handleEscapeEvent(state, scene, entityID, event));
  }

  function handleEscapeEvent(state, scene, entityID, event) {
    const nowMs = now();
    const characterID = state.characterByEntity.get(entityID);
    // Delivered after the think: the brain may have let go since (a CEO
    // order released it, or it was aborted). Then only the books are kept.
    const stale = ["escaping", "ready", "out"].includes(event.type) && !brainHas(entityID);
    switch (event.type) {
      case "escaping": {
        if (!stale) markAway(state, scene, entityID, "leaving", nowMs);
        if (ops && typeof ops.noteEscape === "function") ops.noteEscape(state.corporationID, state.opID, characterID, { hp: event.hp });
        break;
      }
      case "ready": {
        if (stale || ceoHolds(state, entityID)) {
          if (!ceoHolds(state, entityID) && state.away.has(entityID)) bringBack(state, scene, entityID, nowMs);
          else state.away.delete(entityID);
          // the CEO's order wins; a hull the brain still has is let go.
          if (!stale) escape.release(entityID);
          break;
        }
        onReady(state, scene, entityID, nowMs);
        break;
      }
      case "out": {
        if (stale) break;
        letGo(state, entityID);
        sendHomeFromGrid(state, characterID, true);
        break;
      }
      case "aborted":
      case "unclaimed":
        state.waiting.delete(entityID);
        bringBack(state, scene, entityID, nowMs);
        break;
      case "ended":
        state.waiting.delete(entityID);
        // released: the op did it and already acted. destroyed / left-scene:
        // the poll's loss check books the hull once (checkLosses).
        if (event.reason === "released" || event.reason === "destroyed" || event.reason === "left-scene") {
          if ((state.away.get(entityID) || {}).phase !== "landing") state.away.delete(entityID);
        } else {
          bringBack(state, scene, entityID, nowMs);
        }
        break;
      default:
        break;
    }
  }

  function ensureSubscribed() {
    if (unsubscribeEscape || !escapeLive()) return;
    unsubscribeEscape = escape.subscribe(onEscapeEvent);
  }

  // The op's escape switch moved: every hull under its AI gets the flag on, or
  // off, now rather than at its next posture change. Off stops every escape
  // in progress (a hull still in warp lands first: bringBack).
  function reflag(state, scene, nowMs) {
    if (!escapeOn(state)) {
      for (const entityID of [...state.characterByEntity.keys()]) {
        if (!brainHas(entityID) && !state.away.has(entityID)) continue;
        state.waiting.delete(entityID);
        escape.release(entityID);
        bringBack(state, scene, entityID, nowMs);
      }
    }
    for (const entityID of state.characterByEntity.keys()) {
      if (state.held.has(entityID) || isAway(state, entityID) || !scene.getEntityByID(entityID)) continue;
      const controller = npc.getControllerByEntityID(entityID);
      const current = controller && controller.behaviorOverrides;
      if (!current || typeof current !== "object") continue;
      const next = { ...current };
      delete next.allowEscape;
      npc.setBehaviorOverrides(entityID, flagFor(state, entityID, next));
    }
  }

  // The FC's stations by formation: "doctrine" leaves each hull its doctrine's
  // role; "line" puts every gun on the battle line, "brawl" every gun in the
  // melee wings. Logi stay logi and the tackle squad tackles in both.
  function formationRoles(state, entityIDs) {
    if (state.formation === "doctrine") return null;
    const gunRole = state.formation === "line" ? "sniper" : "brawler";
    const roles = {};
    for (const entityID of entityIDs) {
      const squadID = state.squadByEntity.get(entityID);
      roles[entityID] = squadID === "logi" ? "logi" : squadID === "tackle" ? "tackle" : gunRole;
    }
    return roles;
  }

  // ---- foes ----

  function isFoe(state, entity, controller) {
    if (!entity || !controller || state.characterByEntity.has(toPositiveInt(entity.itemID, 0))) return false;
    if (NOT_FOES.has(String(controller.operatorKind || ""))) return false;
    // LU pilots other than pirates (traders, miners, alliance pilots).
    if (entity.livingUniverseFlightID && entity.livingUniversePirate !== true) return false;
    if (!claimable(state, entity, controller)) return false;
    const siteRat = isSiteRat(state, entity);
    if (!siteRat && !isPirateNpc(entity, controller)) return false;
    if (!siteRat && distance(entity.position, state.anchor.position) > FOE_RANGE_METERS) return false;
    return combatRules.roeAllows(state.roe, { player: false, hostile: true, hullSize: hullSizeOf(entity.typeID) }).allowed === true;
  }

  // The group npcCombatRelations reads: the controller's, else the entity's.
  function combatGroupOf(entity, controller) {
    return String((controller && controller.combatGroupID) || (entity && entity.combatGroupID) || "");
  }

  // Free for this op: no group yet, or already this op's foe group.
  function claimable(state, entity, controller) {
    const group = combatGroupOf(entity, controller);
    return !group || group === foeGroupOf(state.opID);
  }

  // A foe is tagged with the op's foe group on its controller and on its
  // entity. A rebuilt controller loses its tag but the entity keeps it, and
  // npcCombatRelations falls back to the entity's group, so the foe stays
  // hostile to the op's team and no other op can claim it in between.
  function tagFoe(state, entityID, entity, controller) {
    const ours = foeGroupOf(state.opID);
    let changed = false;
    if (controller && controller.combatGroupID !== ours) { controller.combatGroupID = ours; changed = true; }
    if (foeTagsEnabled() && entity.combatGroupID !== ours) { entity.combatGroupID = ours; changed = true; }
    state.tagged.set(entityID, entity);
    if (changed) wakeSquadHulls(state);
  }

  // Clears only this op's tag; another owner's group is left alone.
  function untagFoe(state, ours, entity, controller) {
    let changed = false;
    if (controller && controller.combatGroupID === ours) { controller.combatGroupID = null; changed = true; }
    if (entity && entity.combatGroupID === ours) { entity.combatGroupID = null; changed = true; }
    if (changed) wakeSquadHulls(state);
  }

  // #506: a settled fight re-thinks only every 3-4.25 s (EveJS 261115.2), so a
  // foe that gains or loses the op's tag mid-fight must reach the op's hulls on
  // their next think, exactly as a target change does. Waking is cheap and rare:
  // tagFoe only changes a tag when a foe is new or its controller was rebuilt.
  function wakeSquadHulls(state) {
    // Only live hulls with a controller: wakeNpcController would otherwise
    // materialize a destroyed hull from the store (guard from PR #739 2114b5f20).
    for (const entityID of state.characterByEntity.keys()) {
      if (!isAway(state, entityID) && npc.getControllerByEntityID(entityID)) npc.wakeNpcController(entityID, 0);
    }
  }

  // The live body, not its later wreck, owns dungeon provenance. Capture once
  // for this foe's existing lifetime, before tagging/callback-bearing owners.
  // A missing field is an ordinary non-site NPC; malformed present metadata
  // stays unknown rather than becoming a proven outside-site zero.
  function foeOrigin(entityID, entity) {
    const instance = Object.hasOwn(entity, "dungeonSiteInstanceID") ? entity.dungeonSiteInstanceID
      : "dungeonSiteInstanceID" in entity ? null : 0;
    return Number.isSafeInteger(entityID) && entityID > 0 && entity.itemID === entityID &&
      Number.isSafeInteger(instance) && instance >= 0
      ? Object.freeze({ entityID, dungeonSiteInstanceID: instance }) : null;
  }

  function addFoe(state, entityID, entity, controller) {
    const origin = foeOrigin(entityID, entity);
    if (claimable(state, entity, controller)) tagFoe(state, entityID, entity, controller);
    state.foes.set(entityID, {
      name: String(entity.itemName || entity.slimName || entity.typeID),
      typeID: toPositiveInt(entity.typeID, 0),
      bounty: Math.max(0, Number(entity.bounty) || 0),
      hullSize: hullSizeOf(entity.typeID),
      flightID: entity.livingUniverseFlightID ? String(entity.livingUniverseFlightID) : null,
      origin,
      ours: 0,
      others: 0,
      topCharacterID: 0,
      called: false,
    });
  }

  // The player's own call on a ship the op does not count yet: any pirate NPC
  // on the grid, whatever the rules of engagement say of its size or range.
  // Never a capsuleer, an LU pilot other than a pirate, or a corp's own.
  function adoptFoe(state, scene, entityID) {
    if (state.foes.has(entityID)) return true;
    const entity = scene.getEntityByID(entityID);
    const controller = entity ? npc.getControllerByEntityID(entityID) : null;
    if (!entity || entity.kind !== "ship" || !controller || state.characterByEntity.has(entityID)) return false;
    if (entity.session) return false;
    if (NOT_FOES.has(String(controller.operatorKind || ""))) return false;
    if (entity.livingUniverseFlightID && entity.livingUniversePirate !== true) return false;
    if (!claimable(state, entity, controller)) return false;
    if (!isSiteRat(state, entity) && !isPirateNpc(entity, controller)) return false;
    addFoe(state, entityID, entity, controller);
    state.enemyKey = "";
    return true;
  }

  function isSiteRat(state, entity) {
    return Boolean(state.anchor.siteInstanceID) &&
      toPositiveInt(entity && entity.dungeonSiteInstanceID, 0) === state.anchor.siteInstanceID;
  }

  // Once a poll: who the op is fighting now. Each foe is declared hostile to
  // the op's team, so it fights back; the rest of the grid is untouched.
  function scanFoes(state, scene, nowMs) {
    const found = [];
    let siteRats = 0;
    for (const entity of dynamicEntities(scene)) {
      const entityID = toPositiveInt(entity && entity.itemID, 0);
      if (!entityID) continue;
      if (state.foes.has(entityID)) {
        // An entity re-created under the same itemID carries no tag; the
        // controller is read only on that rare path.
        if (!entity.combatGroupID && foeTagsEnabled()) {
          const controller = npc.getControllerByEntityID(entityID);
          if (claimable(state, entity, controller)) tagFoe(state, entityID, entity, controller);
        }
        found.push(entityID);
        if (isSiteRat(state, entity)) siteRats += 1;
        continue;
      }
      const controller = npc.getControllerByEntityID(entityID);
      if (!isFoe(state, entity, controller)) continue;
      addFoe(state, entityID, entity, controller);
      found.push(entityID);
      if (isSiteRat(state, entity)) siteRats += 1;
    }
    found.sort((a, b) => a - b);
    const key = found.join(",");
    if (key !== state.enemyKey) {
      const before = new Set(state.enemy ? state.enemy.memberEntityIDs : []);
      state.enemyKey = key;
      state.enemy = found.length > 0
        ? fc.buildFleetRecord({
          sideIndex: 1,
          allianceKey: foeGroupOf(state.opID),
          allianceName: "Hostiles",
          ticker: "HOST",
          label: `Hostiles of ${state.opID}`,
          fcEntityID: 0,
          memberEntityIDs: found,
          stationStepMeters: 0,
          nowMs,
        })
        : null;
      // A new enemy somewhere else: the old line's address means nothing.
      if (state.fleet && !found.some((id) => before.has(id))) state.fleet.line = null;
    }
    return { foes: found.length, siteRats };
  }

  // Each tick: how much of each foe's damage taken came from the op.
  function trackDamage(state, scene) {
    const sceneNowMs = typeof scene.getCurrentSimTimeMs === "function" ? scene.getCurrentSimTimeMs() : now();
    const called = new Set();
    if (state.fleet && state.fleet.targetEntityID) called.add(state.fleet.targetEntityID);
    for (const entityID of state.characterByEntity.keys()) {
      const controller = npc.getControllerByEntityID(entityID);
      const targetID = toPositiveInt(controller && controller.manualOrder && controller.manualOrder.targetID, 0);
      if (targetID) called.add(targetID);
    }
    for (const [foeID, foe] of state.foes) {
      if (!scene.getEntityByID(foeID)) continue;
      if (called.has(foeID)) foe.called = true;
      if (!threatMemory) continue;
      const controller = npc.getControllerByEntityID(foeID);
      let ours = 0;
      let others = 0;
      let top = null;
      for (const entry of threatMemory.threats(controller, sceneNowMs) || []) {
        const damage = Math.max(0, Number(entry.damageDone) || 0);
        const characterID = state.characterByEntity.get(toPositiveInt(entry.targetID, 0));
        if (characterID) {
          ours += damage;
          if (!top || damage > top.damage) top = { characterID, damage };
        } else {
          others += damage;
        }
      }
      // The memory forgets after a minute; keep the most it ever showed.
      if (ours >= foe.ours) {
        foe.ours = ours;
        if (top) foe.topCharacterID = top.characterID;
      }
      foe.others = Math.max(foe.others, others);
    }
  }

  // Foes gone since the last poll: a wreck or confirmed sentry death the op did most of the damage to
  // (or, unread by the memory, the op's called target nobody else shot) is a
  // kill at the foe's bounty.
  function collectKills(state, scene) {
    const kills = [];
    for (const [foeID, foe] of [...state.foes]) {
      if (scene.getEntityByID(foeID)) continue;
      state.foes.delete(foeID);
      // A foe that left the grid alive must not carry the op's tag elsewhere,
      // where it would bar every other op from it.
      const tagged = state.tagged.get(foeID);
      if (tagged) {
        untagFoe(state, foeGroupOf(state.opID), tagged, npc.getControllerByEntityID(foeID));
        state.tagged.delete(foeID);
      }
      const wreck = wreckOf(scene, foeID);
      if (wreck && deps.ownsIssuedVictory?.(state.opID, wreck.itemID)) continue;
      const sentryAttackerID = tagged?.sentryCombatAttackerID;
      const sentryDeath = Number.isSafeInteger(sentryAttackerID) && sentryAttackerID > 0 && foe.origin?.dungeonSiteInstanceID > 0 &&
        foe.origin.dungeonSiteInstanceID === state.anchor.siteInstanceID && tagged.itemID === foe.origin.entityID;
      if (!wreck && !sentryDeath) continue;
      const ours = foe.ours > 0 && foe.ours >= foe.others;
      const unread = foe.ours === 0 && foe.others === 0 && foe.called;
      const sentryKiller = sentryDeath ? state.characterByEntity.get(sentryAttackerID) : null;
      if (!ours && !(unread && (wreck || sentryKiller))) continue;
      kills.push({
        name: foe.name,
        typeID: foe.typeID,
        bounty: foe.bounty,
        hullSize: foe.hullSize,
        flightID: foe.flightID,
        origin: foe.origin,
        killerCharacterID: foe.topCharacterID || sentryKiller || 0,
        wreck,
      });
    }
    state.kills += kills.length;
    return kills;
  }

  // Salvage bookmarks: one per site, made only once the site is clear (the
  // last rat of the last wave dead), so a salvager never warps into a fight.
  // The first wreck eve.js gives to one of the op's members (it did the most
  // damage) names the member who bookmarks it. A site's bookmark sits on the
  // site itself and is keyed by the site alone, so ops after the first file
  // nothing new; a camp or a roam stop has no site, its first wreck marks
  // the spot.
  function rememberWreck(op, state, kills) {
    if (state.salvageAt) return;
    const kill = kills.find((entry) => {
      const ownerID = toPositiveInt(entry.wreck && entry.wreck.ownerID, 0);
      return ownerID && op.attendees[ownerID] && entry.wreck.position;
    });
    if (!kill) return;
    const anchor = state.anchor || {};
    const onSite = Boolean(anchor.siteInstanceID && anchor.position);
    const where = anchor.flightID ? `camp:${anchor.flightID}`
      : `${anchor.kind || "grid"}:${state.systemID}:${state.routeIndex ?? 0}`;
    state.salvageAt = {
      corporationID: op.corporationID,
      characterID: toPositiveInt(kill.wreck.ownerID, 0),
      systemID: state.systemID,
      position: { ...(onSite ? anchor.position : kill.wreck.position) },
      name: op.type === "fleet" && op.target && op.target.name ? op.target.name : `${systemName(state.systemID)} wrecks`,
      siteKey: onSite ? `site:${anchor.siteInstanceID}` : `${op.opID}:${where}`,
    };
  }

  function bookmarkSite(state) {
    if (!salvage || typeof salvage.bookmarkSite !== "function" || !state.salvageAt || state.salvageBookmarked) return;
    const made = salvage.bookmarkSite(state.salvageAt);
    if (made && made.success) state.salvageBookmarked = true;
  }

  // The rats are dead but eve.js keeps the site open for its cans (AEGIS and
  // booster sites, or any site with hackable cans): the explorers take it from
  // To Hack. One bookmark per site. True when cans hold the site open, which
  // also makes it done for salvage: no wave is left, only the hack.
  function handToExplorers(op, state, scene) {
    const anchor = state.anchor || {};
    if (!toHack || !sites || typeof sites.hackLeft !== "function") return false;
    if (!anchor.siteInstanceID || !anchor.position || op.type !== "fleet") return false;
    let left = 0;
    try {
      left = Number(sites.hackLeft(scene, anchor.siteInstanceID)) || 0;
    } catch (error) {
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} cans of site ${anchor.siteInstanceID} unreadable: ${error.message}`);
      return false;
    }
    if (left <= 0) return false;
    if (state.toHackBookmarked) return true;
    const characterID = (state.salvageAt && state.salvageAt.characterID) ||
      toPositiveInt(Object.keys(op.attendees || {})[0], 0);
    if (!characterID) return true;
    const made = toHack.bookmarkSite({
      corporationID: op.corporationID,
      characterID,
      systemID: state.systemID,
      position: { ...anchor.position },
      name: `${op.target && op.target.name ? op.target.name : "Combat site"} (cans)`,
      siteKey: `to-hack:${anchor.siteInstanceID}`,
      siteID: op.target && op.target.siteID ? op.target.siteID : null,
      instanceID: anchor.siteInstanceID,
    });
    if (made && made.success) state.toHackBookmarked = true;
    return true;
  }

  // The fleet cleared a scanned combat signature (or handed its cans on): its
  // Combat Sites bookmark has done its work and is deleted, once per op.
  function clearScanned(op, state) {
    if (state.scannedCleared || !toHack || typeof toHack.clearScanned !== "function") return;
    const siteID = op.target && op.target.siteID;
    if (!siteID || op.type !== "fleet") return;
    const done = toHack.clearScanned({ corporationID: op.corporationID, siteID });
    if (done && done.success) state.scannedCleared = true;
  }

  // ---- the poll ----

  // Called from playerCorpOpSquads' poll for every called combat op.
  function captureRecalledVictory(op, scene, target, receipt, appliedDamage) {
    const origin = foeOrigin(target.itemID, target);
    const controller = npc.getControllerByEntityID(target.itemID);
    if (!origin || !controller || receipt.opID !== op.opID || origin.dungeonSiteInstanceID !== receipt.dispatch.scope.siteInstanceID ||
        !claimable(op, target, controller) || !isPirateNpc(target, controller)) return null;
    let ours = Math.max(0, Number(appliedDamage) || 0);
    let others = 0;
    for (const entry of threatMemory?.threats(controller, scene.getCurrentSimTimeMs()) || []) {
      const damage = Math.max(0, Number(entry.damageDone) || 0);
      if (scene.getEntityByID(entry.targetID)?.operatorID === op.opID) ours += damage;
      else others += damage;
    }
    if (ours < others) return null;
    return { name: String(target.itemName || target.slimName || target.typeID), typeID: toPositiveInt(target.typeID, 0),
      bounty: Math.max(0, Number(target.bounty) || 0), origin, killerCharacterID: receipt.characterID };
  }

  function pollOne(op, nowMs) {
    const place = placeOf(op);
    const scene = getScene(place.systemID);
    let state = live.get(op.opID) || null;
    const wanted = place.wanted && observed(scene);
    if (!state && place.wanted && op.returnAfterCondition) {
      const recovering = deps.resumeColdRecall?.(op, scene,
        (flightScene, target, receipt, damage) => captureRecalledVictory(op, flightScene, target, receipt, damage));
      // An arriving observer must not create a second source hull while the
      // original ordinary paid flight is still owned by detached recall.
      if (recovering) return;
    }
    if (scene && deps.resumeDetachedIssuedFlights) {
      for (const attendee of Object.values(op.attendees)) {
        if (attendee.pendingLiveLoss?.waitingIssuedFlights) deps.resumeDetachedIssuedFlights(op, attendee, scene);
      }
    }
    if (scene && state?.systemID === place.systemID) {
      for (const [entityID, characterID] of state.characterByEntity) {
        const body = scene.getEntityByID(entityID);
        const attendee = op.attendees[characterID];
        if (body && attendee) deps.deliverRecoveredDischarge?.(op, attendee, body, scene);
      }
    }
    if (state && (!wanted || state.systemID !== place.systemID || state.routeIndex !== place.routeIndex)) {
      const why = op.status === "returning" ? "recalled"
        : wanted || (op.type === "roam" && op.route && op.route.phase === "jump") ? "moved on"
          : "nobody watching";
      // The last observer may leave after a real death but before this poll.
      // Deliver that captured kill before discarding its live scope; it is
      // not evidence that the dungeon or a delayed next wave is complete.
      if (why === "nobody watching" && scene && state.systemID === place.systemID && state.routeIndex === place.routeIndex) {
        const casualty = checkLosses(op, state, scene, nowMs);
        if (casualty.pending || casualty.ended) return;
        const kills = collectKills(state, scene);
        rememberWreck(op, state, kills);
        if ((kills.length > 0 || state.pendingCombatReport) && !report(op, state, kills, false)) return;
        if (!checkpointIssuedHulls(op, state, scene)) return;
      } else if (state.pendingCombatReport && !report(op, state, [], false)) return;
      virtualize(op.opID, why);
      state = null;
    }
    if (!wanted) return;
    if (state) {
      state.squadOrders = squadOrdersOf(op);
      state.roe = op.roe || state.roe;
      state.formation = formationOf(op);
      state.opStatus = op.status;
      // the CEO switched escape on or off for this op.
      if (state.escapeOn !== (op.escape !== false)) {
        state.escapeOn = op.escape !== false;
        if (escape) {
          inEscapePass(() => reflag(state, scene, nowMs));
        }
      }
      // A member moved to another squad on the op (join) flies with it.
      for (const [entityID, characterID] of state.characterByEntity) {
        const attendee = op.attendees[characterID];
        if (attendee && attendee.squadID) state.squadByEntity.set(entityID, attendee.squadID);
      }
      const lost = checkLosses(op, state, scene, nowMs);
      if (lost.pending || lost.ended) return;
      keepPilots(state, scene);
      if (escape) {
        // who the brain flies, then the strays safety net.
        inEscapePass(() => {
          syncAway(state, scene, nowMs);
          if (live.has(op.opID)) fetchStrays(state, scene, nowMs);
        });
      }
      if (!live.has(op.opID)) return; // a hull sent home may end the op
      const kills = collectKills(state, scene);
      rememberWreck(op, state, kills);
      const seen = scanFoes(state, scene, nowMs);
      const done = siteCleared(op, state);
      const handedOff = !done && op.type === "fleet" && op.status === "running" &&
        toHack && seen.siteRats === 0 && state.anchor.siteInstanceID &&
        sites?.encountersCleared?.(state.anchor.siteInstanceID) === true && handToExplorers(op, state, scene);
      const cleared = Boolean(done || handedOff);
      if (cleared) {
        bookmarkSite(state);
        // A hand-off keeps its Combat Sites bookmark until To Hack has the
        // site, so a failed filing does not lose it from both folders.
        if (done || state.toHackBookmarked) clearScanned(op, state);
      }
      if (kills.length > 0 || cleared || state.pendingCombatReport || announceDue(op, state)) {
        // ops may stand the op down from inside this call (a cleared site
        // sends the fleet home), which removes this state: read nothing after.
        report(op, state, kills, cleared);
        if (!live.has(op.opID)) return;
      }
      rebuildFleet(state, scene, nowMs);
    }
    materialize(op, scene, place, nowMs);
    state = live.get(op.opID);
    if (state && announceDue(op, state)) report(op, state, [], false);
  }

  function announceDue(op, state) {
    return op.type === "roam" && op.status === "running" && op.route && op.route.phase === "dwell" &&
      state.announcedIndex !== op.route.index && state.characterByEntity.size > 0;
  }

  function report(op, state, kills, cleared) {
    if (!ops || typeof ops.creditLiveCombat !== "function") return true;
    const announcing = announceDue(op, state);
    const prior = state.pendingCombatReport;
    const text = prior?.text || (op.type === "roam" ? `${systemName(state.systemID)}: fought on grid` : undefined);
    // The op receives plain evidence, so a refused write does not keep a wreck entity alive.
    const pending = {
      kills: [...(prior?.kills || []), ...kills.map(({ wreck, ...kill }) => kill)],
      cleared: Boolean(prior?.cleared || cleared),
      text,
    };
    state.pendingCombatReport = pending;
    const credited = ops.creditLiveCombat(op.corporationID, op.opID, pending);
    if (credited?.success !== true) {
      if (log) log.warn(`[PlayerCorpOps] ${op.opID} live combat credit pending: ${credited?.errorMsg || "unconfirmed"}`);
      return false;
    }
    if (state.pendingCombatReport === pending) state.pendingCombatReport = null;
    if (announcing) state.announcedIndex = op.route.index;
    return true;
  }

  // Dungeon waves can leave gaps on grid. Let the dungeon owner finish the
  // instance. Pirate camps have no dungeon owner or reinforcement waves.
  function siteCleared(op, state) {
    if (op.type !== "fleet" || op.status !== "running") return false;
    const target = op.target || {};
    if (state.anchor.siteInstanceID) {
      return Boolean(sites && typeof sites.isActive === "function" && !sites.isActive(state.anchor.siteInstanceID));
    }
    if (target.kind === "hostile_site" && state.anchor.flightID) {
      const left = [...state.foes.values()].some((foe) => foe.flightID === state.anchor.flightID);
      state.emptyPolls = state.kills > 0 && !left ? state.emptyPolls + 1 : 0;
      return state.emptyPolls >= CLEAR_CONFIRM_POLLS;
    }
    return false;
  }

  // eve.js sets a native NPC's pilotCharacterID back to 0 when it presents
  // the entity again (re-materialising a stored controller), so each poll
  // puts the member back as the pilot.
  function keepPilots(state, scene) {
    for (const [entityID, characterID] of state.characterByEntity) {
      const entity = scene.getEntityByID(entityID);
      if (entity && entity.pilotCharacterID !== characterID) entity.pilotCharacterID = characterID;
      // The display identity (the slim's charID) and the owner the client's
      // capsuleer checks read: a re-presented native hull loses them.
      if (entity && entity.npcPilotCharacterID !== characterID) entity.npcPilotCharacterID = characterID;
      if (entity && entity.ownerID !== characterID) entity.ownerID = characterID;
      // and the op's id (escape events), should eve.js reset it.
      if (entity && entity.operatorID !== state.opID) entity.operatorID = state.opID;
      // and the pilot brain's combat-hull mark.
      if (entity && entity.pilotBrainHull !== true) entity.pilotBrainHull = true;
      // cheap (decides again only on a ladder change or once a
      // minute): follows the member's training and the fit's verdict.
      if (entity && flightSkills) flightSkills.apply(entity, { scene, characterID, corporationID: state.corporationID, shipTypeID: entity.typeID });
    }
  }

  // A bound hull the scene no longer has: lost with a wreck, else restaged.
  function checkLosses(op, state, scene, nowMs) {
    let changed = false;
    for (const [entityID, characterID] of [...state.characterByEntity]) {
      if (scene.getEntityByID(entityID)) continue;
      const wreck = wreckOf(scene, entityID);
      if (wreck || op.attendees[characterID]?.pendingLiveLoss) {
        const booked = ops?.markLostLive?.(op.corporationID, op.opID, characterID);
        if (booked?.success === false || booked?.data?.pending) {
          if (log) log.warn(`[PlayerCorpOps] ${op.opID} loss of ${characterID} pending: ${booked.errorMsg}`);
          if (changed) state.fleetKey = "";
          return { ended: false, pending: true };
        }
        // Same-poll materialization reads this roster copy.
        if (op.attendees[characterID]) op.attendees[characterID] = { ...op.attendees[characterID], state: "lost" };
        if (wreck) claimMemberWreck({ memberWrecks, op, wreck, characterID, scene, log });
      }
      state.characterByEntity.delete(entityID);
      state.entityByCharacter.delete(characterID);
      state.squadByEntity.delete(entityID);
      control.release(state, entityID);
      state.away.delete(entityID); // lost or gone, not escaping
      state.waiting.delete(entityID);
      state.strays.delete(entityID);
      changed = true;
      if (!wreck && op.attendees[characterID]?.state !== "lost") {
        state.nextSpawnAtMs = nowMs + SPAWN_RETRY_MS;
        if (log) log.warn(`[PlayerCorpOps] ${op.opID} hull ${entityID} of ${characterID} left the scene without a wreck; restaged`);
      }
      if (!live.has(op.opID)) return { ended: true };
    }
    if (changed) state.fleetKey = "";
    return { ended: false };
  }

  // ---- the supervisor tick ----

  function tick() {
    const nowMs = now();
    inEscapePass(() => tickAll(nowMs)); // one availability read per pass
    if (live.size === 0) stopTicking();
  }

  function tickAll(nowMs) {
    for (const state of [...live.values()]) {
      const scene = getScene(state.systemID);
      if (!scene) continue;
      try {
        trackDamage(state, scene);
        tickLeaving(state, scene, nowMs);
        // hulls the pilot brain took or gave back since the last pass.
        if (escape && syncAway(state, scene, nowMs) && !live.has(state.opID)) continue;
        if (escape && state.waiting.size > 0) tickWaiting(state, scene, nowMs);
        if (!live.has(state.opID)) continue;
        if (state.held.size > 0) {
          const out = { stranded: [] };
          const released = control.tick(state, scene, nowMs, out);
          if (released.length > 0) rebuildFleet(state, scene, nowMs);
          // back from an escape and unable to warp to the fleet.
          for (const entityID of out.stranded) {
            if (!live.has(state.opID)) break; // a send-home can end the op
            sendHomeFromGrid(state, state.characterByEntity.get(entityID), false);
          }
          if (!live.has(state.opID)) continue;
        }
        if (!state.fleet) continue;
        const enemyAlive = state.enemy && state.enemy.memberEntityIDs.some((id) => scene.getEntityByID(id));
        if (enemyAlive) {
          applyCalls(state, scene);
          fc.superviseFleet(scene, state.fleet, state.enemy, nowMs);
          applyCalls(state, scene);
        } else if (state.fleet.phase !== fc.PHASE.FORMING) {
          fc.enterForming(scene, state.fleet, nowMs);
        }
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] ${state.opID} combat tick failed: ${error.message}`);
      }
    }
  }

  // The player's primary holds the fleet's guns while it lives; then the
  // secondary takes its place. The supervisor calls its own target only when
  // the player has called none.
  function applyCalls(state, scene) {
    const calls = state.calls;
    if (calls.primaryID && !scene.getEntityByID(calls.primaryID)) {
      calls.primaryID = calls.secondaryID && scene.getEntityByID(calls.secondaryID) ? calls.secondaryID : 0;
      calls.secondaryID = 0;
    }
    if (calls.secondaryID && !scene.getEntityByID(calls.secondaryID)) calls.secondaryID = 0;
    if (!state.fleet) return;
    // Brawler wings shoot their wing's own pick, leashed to the wing, not the
    // fleet's target: the FC reads calledTargetID to put them on the call.
    state.fleet.calledTargetID = calls.primaryID || 0;
    if (calls.primaryID && state.fleet.phase === fc.PHASE.ENGAGED) {
      state.fleet.targetEntityID = calls.primaryID;
    }
  }

  // Members sent home: off the grid once their warp has gone, or after a
  // while if it never could.
  function tickLeaving(state, scene, nowMs) {
    for (const [entityID, entry] of [...state.leaving]) {
      const entity = scene.getEntityByID(entityID);
      // Committed to a warp: in mode WARP, or its order waits in the scene's movement queue (EveJS 261028).
      const warping = entity && (String(entity.mode || "").toUpperCase() === "WARP" ||
        (typeof scene.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity)));
      if (entity && (warping || nowMs < entry.leaveAtMs) && nowMs < entry.untilMs) continue;
      if (!entity) {
        state.leaving.delete(entityID);
        continue;
      }
      if (entry.conditionRetryAtMs > nowMs) continue;
      try {
        const op = ops?.getOp?.(state.corporationID, state.opID);
        const attendee = op?.attendees[entry.characterID];
        if (attendee?.issuedHullItemID && !attendee.pendingLiveLoss &&
            deps.checkpointIssuedHullConditions?.(op, [{ attendee, conditionState: entity.conditionState, body: entity }]) !== true) {
          entry.conditionRetryAtMs = nowMs + SPAWN_RETRY_MS;
          continue;
        }
        const retired = npc.destroyNpcControllerByEntityID(entityID, { destructionReason: "player_corp_op_member_home" });
        if (retired?.success === false && scene.getEntityByID(entityID)) {
          entry.conditionRetryAtMs = nowMs + SPAWN_RETRY_MS;
          continue;
        }
        state.leaving.delete(entityID);
      } catch (error) {
        entry.conditionRetryAtMs = nowMs + SPAWN_RETRY_MS;
        if (log) log.warn(`[PlayerCorpOps] ${state.opID} hull ${entityID} not removed: ${error.message}`);
      }
    }
  }

  function ensureTicking() {
    ensureSubscribed();
    if (ticker) return;
    ticker = setRepeating(tick, fc.FC_TICK_MS);
  }

  function stopTicking() {
    if (!ticker) return;
    clearRepeating(ticker);
    ticker = null;
  }

  // ---- standing down ----

  function virtualize(opID, why) {
    const state = live.get(opID);
    if (!state) return;
    live.delete(opID);
    const scene = getScene(state.systemID);
    // A held spot or a roam stop never reports cleared: its wrecks are
    // bookmarked when the fleet leaves with nothing left to fight there.
    const anchor = state.anchor || {};
    if (!anchor.siteInstanceID && !anchor.flightID && state.foes.size === 0) bookmarkSite(state);
    for (const entityID of [...state.characterByEntity.keys(), ...state.leaving.keys()]) {
      // an escaping hull is the op's again first, then goes with
      // the rest.
      if (escapeLive() && escape.state(entityID)) escape.release(entityID);
      try {
        npc.destroyNpcControllerByEntityID(entityID, { destructionReason: "player_corp_op_stand_down" });
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] ${opID} hull ${entityID} not removed: ${error.message}`);
      }
    }
    const ours = foeGroupOf(opID);
    for (const [foeID, tagged] of state.tagged) {
      const entity = scene ? scene.getEntityByID(foeID) : null;
      untagFoe(state, ours, entity || tagged, entity ? npc.getControllerByEntityID(foeID) : null);
    }
    if (relations) relations.set(teamGroupOf(opID), foeGroupOf(opID), null);
    if (physicalBudget) for (const reservationID of state.reservations) physicalBudget.release(reservationID);
    if (log) log.info(`[PlayerCorpOps] ${opID} combat hulls off grid (${why})`);
    if (live.size === 0) stopTicking();
  }

  // ---- the squads hooks (through playerCorpOpSquads) ----

  function orderSquad(op, squadID, order) {
    const state = live.get(op.opID);
    if (!state || state.characterByEntity.size === 0) return { success: false, errorMsg: "PLAYER_CORP_OP_NOT_LIVE" };
    state.squadOrders = squadOrdersOf(op);
    state.squadOrders[squadID] = order.kind === "standby" ? "standby" : "engage";
    const scene = getScene(state.systemID);
    if (scene) rebuildFleet(state, scene, now());
    const applied = [...state.squadByEntity.values()].filter((id) => id === squadID).length;
    return { success: true, data: { applied } };
  }

  // Orders for single hulls, from the grid view: the hulls leave the fleet
  // and fly the order until resumed (playerCorpCombatControl.js). Without
  // ships, an "attack" calls the fleet's primary, as in Phase 9.
  // request: { order, ships?: [entityID], targetID?, point?, rangeMeters?, queue? }
  function shipOrder(op, request = {}) {
    const state = live.get(op.opID);
    if (!state || state.characterByEntity.size === 0) return { success: false, errorMsg: "PLAYER_CORP_OP_NOT_LIVE" };
    const scene = getScene(state.systemID);
    if (!scene) return { success: false, errorMsg: "PLAYER_CORP_OP_NOT_LIVE" };
    const kind = String(request.order || "").toLowerCase();
    const ships = Array.isArray(request.ships) ? request.ships.map((id) => toPositiveInt(id, 0)).filter(Boolean) : [];
    if (ships.length === 0 && kind === "attack") return fleetOrder(op, { order: "primary", targetID: request.targetID });
    if (ships.length === 0) return { success: false, errorMsg: "PLAYER_CORP_OP_SHIPS_REQUIRED" };
    const targetID = toPositiveInt(request.targetID, 0);
    if ((kind === "attack" || kind === "tackle") && !adoptFoe(state, scene, targetID)) {
      return { success: false, errorMsg: "PLAYER_CORP_OP_TARGET_INVALID" };
    }
    const nowMs = now();
    // the CEO's order wins over an escape. "resume" on a hull
    // that is away brings it back to the fleet as a recovered hull; any other
    // order releases it once the order has been applied to it (a refused order
    // leaves the escape as it was).
    const rejoining = [];
    const awayBefore = new Set();
    if (escape) {
      inEscapePass(() => {
        for (const entityID of ships) {
          if (!state.characterByEntity.has(entityID) || !isAway(state, entityID)) continue;
          if (kind === "resume") {
            letGo(state, entityID);
            control.rejoinFromEscape(state, entityID, nowMs);
            rejoining.push(entityID);
          } else {
            awayBefore.add(entityID);
          }
        }
      });
    }
    const result = control.order(state, scene, ships, { ...request, order: kind }, nowMs);
    if (!result.error && (kind === "attack" || kind === "tackle")) {
      for (const id of result.applied) {
        const pilot = op.attendees[state.characterByEntity.get(id)];
        const body = scene.getEntityByID(id);
        if (pilot && body) deps.cancelRetargetedDischarge?.(op, pilot, body, targetID);
      }
    }
    if (!result.error) {
      for (const entityID of result.applied) {
        if (!awayBefore.has(entityID)) continue;
        letGo(state, entityID);
      }
    }
    if (result.error) return { success: false, errorMsg: result.error };
    if (result.applied.length > 0 || rejoining.length > 0) { // rejoining
      if (state.enemyKey === "") scanFoes(state, scene, nowMs);
      // Out of the fleet now, before the supervisor orders them again; a
      // resumed hull already at the fleet is back in it now too.
      rebuildFleet(state, scene, nowMs);
      const released = control.tick(state, scene, nowMs);
      if (released.length > 0) rebuildFleet(state, scene, nowMs);
    }
    return {
      success: true,
      data: {
        applied: result.applied.length,
        entityIDs: result.applied,
        skippedIDs: result.skipped.map((entry) => entry.entityID),
        skipped: result.skipped,
      },
    };
  }

  // Fleet-wide: the primary and secondary calls, and the formation.
  // request: { order: primary|secondary|clear|formation, targetID?, formation? }
  function fleetOrder(op, request = {}) {
    const kind = String(request.order || "").toLowerCase();
    const state = live.get(op.opID);
    if (kind === "formation") {
      if (!FORMATIONS.includes(String(request.formation || ""))) return { success: false, errorMsg: "PLAYER_CORP_OP_FORMATION_INVALID" };
      if (!state) return { success: true, data: { applied: 0, live: false } };
      state.formation = String(request.formation);
      const scene = getScene(state.systemID);
      if (scene) rebuildFleet(state, scene, now());
      return { success: true, data: { applied: state.fleet ? state.fleet.memberEntityIDs.length : 0, live: true } };
    }
    if (!state || state.characterByEntity.size === 0) return { success: false, errorMsg: "PLAYER_CORP_OP_NOT_LIVE" };
    const scene = getScene(state.systemID);
    if (!scene) return { success: false, errorMsg: "PLAYER_CORP_OP_NOT_LIVE" };
    if (kind === "clear") {
      state.calls = { primaryID: 0, secondaryID: 0 };
      return { success: true, data: { applied: 0 } };
    }
    if (kind !== "primary" && kind !== "secondary") return { success: false, errorMsg: "PLAYER_CORP_OP_ORDER_INVALID" };
    const targetID = toPositiveInt(request.targetID, 0);
    if (!adoptFoe(state, scene, targetID)) return { success: false, errorMsg: "PLAYER_CORP_OP_TARGET_INVALID" };
    if (state.enemyKey === "") scanFoes(state, scene, now());
    if (kind === "primary") {
      if (state.calls.secondaryID === targetID) state.calls.secondaryID = 0;
      state.calls.primaryID = targetID;
      const foe = state.foes.get(targetID);
      if (foe) foe.called = true;
    } else {
      if (state.calls.primaryID === targetID) return { success: false, errorMsg: "PLAYER_CORP_OP_ALREADY_PRIMARY" };
      state.calls.secondaryID = targetID;
    }
    applyCalls(state, scene);
    const fleetIDs = state.fleet ? [...state.fleet.memberEntityIDs] : [];
    return { success: true, data: { applied: fleetIDs.length, entityIDs: fleetIDs, skippedIDs: [] } };
  }

  // Members sent home: their hulls warp out of the fight and leave the grid.
  function leave(op, characterIDs = []) {
    const state = live.get(op.opID);
    if (!state) return { success: true, data: { leaving: 0 } };
    const scene = getScene(state.systemID);
    const nowMs = now();
    let leaving = 0;
    for (const characterID of characterIDs.map((id) => toPositiveInt(id, 0))) {
      const entityID = state.entityByCharacter.get(characterID);
      if (!entityID) continue;
      // an escaping hull is released first; it goes home without
      // the escape flag (STANDBY_OVERRIDES below).
      if (escape && isAway(state, entityID)) escape.release(entityID);
      state.away.delete(entityID);
      control.release(state, entityID);
      state.entityByCharacter.delete(characterID);
      state.characterByEntity.delete(entityID);
      state.squadByEntity.delete(entityID);
      state.leaving.set(entityID, { characterID, leaveAtMs: nowMs + 5_000, untilMs: nowMs + LEAVE_TIMEOUT_MS });
      leaving += 1;
      if (!scene) continue;
      const entity = scene.getEntityByID(entityID);
      const out = entity ? nearestWarpOut(state, entity) : null;
      npc.clearManualOrder(entityID);
      npc.setBehaviorOverrides(entityID, { ...STANDBY_OVERRIDES });
      if (out && typeof deps.warp === "function") {
        npc.pauseNpcController(entityID, "player_corp_op_member_home");
        const warped = deps.warp(entityID, out);
        if (!warped || warped.success !== true) npc.activateNpcController(entityID, 0);
      }
    }
    if (scene && leaving > 0) rebuildFleet(state, scene, nowMs);
    return { success: true, data: { leaving } };
  }

  // A point off the celestial nearest the hull that is far enough to warp to.
  function nearestWarpOut(state, entity) {
    let best = null;
    let bestMeters = Infinity;
    for (const celestial of celestials(state.systemID) || []) {
      if (!celestial || !celestial.position) continue;
      const meters = distance(celestial.position, entity.position);
      if (meters < 1_000_000 || meters >= bestMeters) continue;
      best = celestial;
      bestMeters = meters;
    }
    if (!best) return null;
    const away = (Number(best.radius) || 0) + 5_000;
    const scale = away / bestMeters;
    return {
      x: best.position.x + (entity.position.x - best.position.x) * scale,
      y: best.position.y + (entity.position.y - best.position.y) * scale,
      z: best.position.z + (entity.position.z - best.position.z) * scale,
    };
  }

  function checkpointIssuedHulls(op, state, scene) {
    if (!scene) return true;
    const issued = [];
    const capture = (entityID, characterID) => {
      const attendee = op.attendees[characterID];
      if (!attendee?.issuedHullItemID) return;
      const body = scene.getEntityByID(entityID);
      if (body) issued.push({ attendee, conditionState: body.conditionState, body });
    };
    for (const [entityID, characterID] of state.characterByEntity) capture(entityID, characterID);
    for (const [entityID, entry] of state.leaving) capture(entityID, entry.characterID);
    return issued.length === 0 || deps.checkpointIssuedHullConditions?.(op, issued) === true;
  }

  function standDown(op) {
    const state = live.get(op.opID);
    if (state && !checkpointIssuedHulls(op, state, getScene(state.systemID))) {
      return { success: false, errorMsg: "PLAYER_CORP_ISSUED_CONDITION_PENDING" };
    }
    virtualize(op.opID, "recalled");
    return { success: true, data: { byCharacter: {} } };
  }

  function isLive(op) {
    const state = live.get(op.opID);
    return Boolean(state && state.characterByEntity.size > 0);
  }

  function onClosed(op) {
    unfitted.delete(op.opID);
    virtualize(op.opID, "op over");
  }

  // Ops the squads poll no longer lists (closed, cancelled) still on grid.
  function sweep(seenOpIDs) {
    for (const opID of [...unfitted.keys()]) if (!seenOpIDs.has(opID)) unfitted.delete(opID);
    for (const opID of [...live.keys()]) if (!seenOpIDs.has(opID)) virtualize(opID, "op over");
  }

  function hasWork() {
    return live.size > 0;
  }

  function describe(op) {
    const state = live.get(op.opID);
    const missing = unfittedError(op.opID);
    if (!state) return missing ? { live: false, error: missing } : { live: false };
    const ships = [];
    for (const [entityID, characterID] of state.characterByEntity) {
      ships.push({
        entityID,
        characterID,
        squadID: state.squadByEntity.get(entityID) || null,
        role: "combat",
        fleetID: null,
        ...control.describeHull(state, entityID),
        escape: escapeOf(state, entityID),
      });
    }
    const position = state.anchor.position || {};
    return {
      live: ships.length > 0,
      systemID: state.systemID,
      anchor: state.anchor.kind,
      anchorPosition: { x: Number(position.x) || 0, y: Number(position.y) || 0, z: Number(position.z) || 0 },
      phase: state.fleet ? state.fleet.phase : null,
      commanderID: state.fleet ? state.fleet.fcEntityID || 0 : 0,
      targetEntityID: state.fleet ? state.fleet.targetEntityID || 0 : 0,
      primaryID: state.calls.primaryID || 0,
      secondaryID: state.calls.secondaryID || 0,
      // the secondary the fleet used last pass (the CEO's, else
      // the commander's pick).
      fleetSecondaryID: state.targetHooks && state.fleet ? state.targetHooks.secondaryID() || 0 : 0,
      formation: state.formation,
      escapeOn: escapeOn(state), // the op's hulls escape now
      away: state.away.size,
      foes: state.foes.size,
      foeIDs: [...state.foes.keys()],
      kills: state.kills,
      fleetIDs: [],
      ships,
      leaving: state.leaving.size,
      error: [state.lastError, missing].filter(Boolean).join(" ") || null,
    };
  }

  // what a hull's escape is doing, for the window and the
  // hulls command: the pilot brain's phase, "rejoining" on its way back, else null.
  function escapeOf(state, entityID) {
    const current = escapeLive() ? escape.state(entityID) : null;
    if (current) return current.phase;
    const away = state.away.get(entityID);
    if (away) return away.phase;
    const held = state.held.get(entityID);
    return held && held.fromEscape ? "rejoining" : null;
  }

  function attach(opsService) {
    ops = opsService || null;
    ensureSubscribed();
  }

  function stop() {
    for (const opID of [...live.keys()]) virtualize(opID, "server stopping");
    stopTicking();
    // escape events stop with the squads.
    if (unsubscribeEscape) {
      try {
        unsubscribeEscape();
      } catch (_) {
        // core went first
      }
      unsubscribeEscape = null;
    }
  }

  // G1: is this member on grid in one of the combat squads (live hull or still leaving)?
  function holds(characterID) {
    const id = toPositiveInt(characterID, 0);
    if (!id) return false;
    for (const state of live.values()) {
      if (state.entityByCharacter.has(id)) return true;
      for (const entry of state.leaving.values()) if (entry.characterID === id) return true;
    }
    return false;
  }

  return Object.freeze({
    attach,
    holds,
    departurePending(op, characterID) {
      const state = live.get(op.opID);
      if (!state) return false;
      for (const entry of state.leaving.values()) if (entry.characterID === characterID) return true;
      return false;
    },
    describe,
    fleetOrder,
    hasWork,
    isLive,
    leave,
    onClosed,
    orderSquad,
    pollOne,
    shipOrder,
    standDown,
    stop,
    sweep,
    tick,
  });
}

module.exports = {
  FOE_RANGE_METERS,
  FORMATIONS,
  createCombatSquads,
  foeGroupOf,
  teamGroupOf,
};
