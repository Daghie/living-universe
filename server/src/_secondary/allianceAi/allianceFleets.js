"use strict";

// Fleets: hulls in space when someone is watching, records in memory when
// nobody is.
//
// The POC follows Living Universe's own discipline rather than holding ~50
// hulls alive in two systems forever. A fleet is always a record; it grows
// hulls when a player enters its system and drops them when the last one
// leaves. Everything a fleet achieves while unobserved -- ore mined, damage
// traded -- is modelled on its record, so the alliance ledger still moves in
// an empty world.
//
// The two spawn paths, and why they differ:
//
//   Mining fleets go through miningNpcOperations.spawnManagedMiningFleet,
//   because that is the only thing here that makes an NPC actually run a
//   mining laser on a real asteroid. It comes with a threat scanner that
//   retreats the wing when it is shot, which is exactly what this POC must
//   not do -- see holdMiningGround.
//
//   Combat fleets go through npcService.spawnNpcBatchInSystem with an
//   explicit profile, because a raid or a defence wing is a known list of
//   hulls rather than a doctrine roll, and because that is the call that lets
//   behaviour overrides be set per hull.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));

const catalog = require(path.join(__dirname, "allianceCatalog"));
const state = require(path.join(__dirname, "allianceState"));
const log = require(path.join(__dirname, "../../utils/logger"));

const { FLEET_STATE } = state;

function lazy(modulePath) {
  let cached = null;
  return () => {
    if (!cached) cached = require(path.join(__dirname, modulePath));
    return cached;
  };
}

const getSpaceRuntime = () => engine.space;
const getNpcService = () => engine.npcService;
const getThreatMemory = () => engine.npcThreatMemory;
const getMiningOperations = () => engine.miningNpcOperations;
const getWorldData = () => engine.worldData;
const getStructureState = () => engine.structureState;
// Lazy on purpose: allianceCombat is a sibling that reasons about fleets, so
// requiring it at module scope would be a cycle.
const getAllianceCombat = lazy("allianceCombat");

const OPERATOR_KIND = "allianceAi";

// Ore mined per hull per minute while unobserved. A rough stand-in for a real
// mining cycle, chosen so a three-hull wing fills its hold in a few minutes
// and the ledger visibly moves during a demo.
const VIRTUAL_ORE_M3_PER_HULL_PER_MINUTE = 900;

// Veldspar. The POC tracks volume and units rather than a realistic ore mix;
// what is being tested is that deliveries reach the alliance, not that the
// asteroid table was sampled correctly.
const VIRTUAL_ORE_TYPE_ID = 1230;

function getScene(systemID) {
  const runtime = getSpaceRuntime();
  if (!runtime || !(runtime.scenes instanceof Map)) return null;
  return runtime.scenes.get(Number(systemID) || 0) || null;
}

// Observation is polled rather than pushed. The extension host declares
// space.scene.observed, but nothing in the tree ever fires it -- the seam
// pilot that would have was reverted -- so a listener would be a silent no-op.
// This mirrors what livingUniverseRuntime does for the same question.
function isSystemObserved(systemID) {
  const scene = getScene(systemID);
  return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
}

function ensureScene(systemID) {
  const runtime = getSpaceRuntime();
  if (!runtime || typeof runtime.ensureScene !== "function") return null;
  try {
    return runtime.ensureScene(Number(systemID) || 0);
  } catch (error) {
    log.warn(`[AllianceAI] ensureScene(${systemID}) failed: ${error.message}`);
    return null;
  }
}

// Belts are how mining fleets are spread out: one wing per belt, so three
// wings in a system do not stack on the same rock.
function pickBelt(systemID, index) {
  const belts = getWorldData().getAsteroidBeltsForSystem(Number(systemID) || 0) || [];
  if (belts.length <= 0) return null;
  return belts[index % belts.length] || null;
}

function getFortizarPosition(alliance) {
  return structurePosition(alliance.fortizarStructureID);
}

// Where a fortizar is, by ID. A raid stands on the *enemy's* structure, which
// this module has no alliance record for -- the brain writes the ID onto the
// fleet when it dispatches the raid, and this reads it back. The fallback is
// the catalog offset, which is where both alliances anchor in their own
// systems, so a raid still lands on the right spot if the structure lookup
// fails.
function structurePosition(structureID) {
  const structure = Number(structureID)
    ? getStructureState().getStructureByID(Number(structureID))
    : null;
  if (structure && structure.position) return { ...structure.position };
  return { ...catalog.FORTIZAR_OFFSET_METERS };
}

function offsetPosition(position, index, spacingMeters = 6_000) {
  return {
    x: (Number(position.x) || 0) + index * spacingMeters,
    y: Number(position.y) || 0,
    z: (Number(position.z) || 0) + index * spacingMeters,
  };
}

// ---------------------------------------------------------------------------
// Materialization
// ---------------------------------------------------------------------------

function materializeCombatFleet(alliance, fleet, nowMs) {
  const profileID = catalog.getCombatProfileID(alliance.definition, fleet.role);
  if (!profileID) return false;

  const scene = ensureScene(fleet.systemID);
  if (!scene) return false;

  // Both combat roles stand on a fortizar: the defence wing on its own, the
  // raid on the one it crossed a system to hit. `targetStructureID` is the
  // enemy structure the brain sent this raid to; without it a fleet anchors at
  // home. The raid lands further out than the defenders sit, so the two wings
  // do not spawn inside each other -- 24 km apart, well inside the 180 km
  // aggression range both carry.
  const raidingAway = fleet.role === catalog.ROLE.RAID && Number(fleet.targetStructureID) > 0;
  const anchor = raidingAway
    ? structurePosition(fleet.targetStructureID)
    : getFortizarPosition(alliance);

  const result = getNpcService().spawnNpcBatchInSystem(fleet.systemID, {
    // profileID, not profileQuery: these are authored constants from
    // allianceCatalog.js, so a stale one must fail loudly rather than partial-
    // match its way to some other faction's hull.
    profileID,
    amount: catalog.getFleetSize(fleet.role),
    position: offsetPosition(anchor, raidingAway ? 3 : 1, 8_000),
    anchorName: `${alliance.definition.allianceTicker} ${fleet.role}`,
    transient: true,
    runtimeKind: "nativeCombat",
    // Both halves of the POC have to be one operator, or nothing can shoot
    // anything: the engine only lets two NPC hulls fire on each other when both
    // controllers allow friendly NPC targets *and* carry the same non-empty
    // operatorKind. Combat fleets used to pass none, which is why a raid read
    // its target wing as friendly -- see allianceCombat.allowAllianceFire.
    //
    // Carrying an operator kind also means these hulls now qualify for the
    // engine's combat-dormancy sweep, where before they were exempt purely
    // because the field was blank. `EXTERNALLY_MANAGED_OPERATOR_KINDS` in
    // npcCombatDormancy.js exempts allianceAi deliberately instead.
    operatorKind: OPERATOR_KIND,
    operatorID: `${alliance.key}:${fleet.fleetID}`,
    // Nothing here is aimed at the player. The POC is two alliances fighting
    // each other; a capsuleer watching is scenery.
    preferredTargetID: 0,
    // Without these the hulls are rats, not alliance ships.
    //
    // The profile carries its own identity, and the profiles picked for their
    // hulls and their balance are pirate ones: parity_serpentis_rear_admiral
    // is corporationID 1000135 (Serpentis Corporation), allianceID 0,
    // factionID 500020, bounty 950,000. So the alliance existed on the
    // Fortizar and nowhere else, and its fleets showed up as Serpentis
    // pirates with a bounty on them.
    //
    // The overrides move ownership to the alliance's own corporation and
    // alliance, and drop the faction so nothing reads them as a pirate bloc.
    // What they cannot do is give a hull a pilot: nativeNpcService writes
    // pilotCharacterID = 0 unconditionally, so these are alliance-owned
    // ships without a person in them. Names in Local need the Living
    // Universe pilot directory, which is a larger piece of work.
    corporationIDOverride: alliance.corporationID || 0,
    allianceIDOverride: alliance.allianceID || 0,
    warFactionIDOverride: 0,
    slimNameOverride: `${alliance.definition.allianceTicker} ${
      fleet.role === catalog.ROLE.RAID ? "Raider" : "Defender"
    }`,
  });
  if (!result || result.success !== true || !result.data) {
    return failMaterialization(
      fleet,
      nowMs,
      (result && result.errorMsg) || "SPAWN_REFUSED",
    );
  }

  // `spawnedEntityIDs` is the batch spawn's own answer to "which hulls did I
  // just make", added because reading the wrong field here does not fail
  // loudly: it yields an empty list, the fleet never counts as materialized,
  // and syncPresence spawns it again on the next tick -- forever. That is what
  // put ninety Serpentis battleships around a Fortizar the first time this ran
  // on a real grid. The fallback walks `spawned` for an older npcService.
  fleet.entityIDs = Array.isArray(result.data.spawnedEntityIDs)
    ? result.data.spawnedEntityIDs.map((value) => Number(value) || 0).filter(Boolean)
    : extractSpawnedEntityIDs(result.data.spawned);

  if (fleet.entityIDs.length <= 0) {
    // Hulls may exist even though we cannot address them. Leaving them is how
    // the runaway compounded, so take the loss and back off.
    rollbackSpawn(result.data.spawned);
    return failMaterialization(fleet, nowMs, "SPAWN_RETURNED_NO_ADDRESSABLE_HULLS");
  }

  // Configure the hulls the moment they exist, rather than waiting for a
  // target. engageFleet only runs when both sides are materialized, so a raid
  // that lands before its prey -- or whose prey never spawns -- used to sit
  // on the belt with the spawn's own defaults: aggressionRangeMeters 90000
  // and no permission to shoot another NPC. The engagement log called it
  // `decision=idle reason=no_candidate gate=friendly`, which is a raid fleet
  // parked next to the wing it came to kill.
  const combat = getAllianceCombat();
  // Which side these hulls are on, before they are given permission to shoot.
  // The order matters: the overrides below turn autoAggro on, and an untagged
  // hull with autoAggro picks the nearest NPC -- which, the instant a wing
  // spawns, is the hull beside it in the same wing.
  combat.tagCombatTeam(fleet.entityIDs, alliance.key);
  combat.applyOverrides(fleet.entityIDs, combat.combatOverrides(fleet.role));

  fleet.materialized = true;
  fleet.lastMaterializedAtMs = nowMs;
  fleet.materializeFailures = 0;
  return true;
}

// The hull IDs out of a batch spawn.
//
// npcService now answers `data.spawnedEntityIDs` for exactly this, so
// materializeCombatFleet reads that and this is the fallback for a `spawned`
// array on its own. nativeNpcService builds one entry per hull shaped
// { entity, controller, entityRecord, shipItem, virtualizedRuntime }: the ID is
// entry.entity.itemID, or entry.entityRecord.entityID when the spawn was
// virtualized and there is no runtime ball to read.
//
// Kept exported because reading it wrongly is silent -- an empty list is
// indistinguishable from a refused spawn -- and silence here is what let a
// respawn loop fill a grid.
function extractSpawnedEntityIDs(spawned) {
  return (spawned || [])
    .map((entry) => Number(
      (entry && entry.entity && entry.entity.itemID) ||
      // `entityID` is the real key on a store record. `itemID` never was, so a
      // virtualized spawn used to fall through to 0 here.
      (entry && entry.entityRecord && entry.entityRecord.entityID) ||
      (entry && entry.entityRecord && entry.entityRecord.itemID) ||
      0,
    ))
    .filter(Boolean);
}

// A spawn that cannot be tracked has to be undone, or the hulls stay on grid
// with nothing driving them and nothing counting them.
function rollbackSpawn(spawned) {
  const npcService = getNpcService();
  for (const entityID of extractSpawnedEntityIDs(spawned)) {
    try {
      // Naming the reason keeps these hulls out of the fight record. A caller
      // that names none prints `reason=unspecified` on its destruction lines,
      // which used to say `reason=combat` and read as a kill.
      npcService.destroyNpcControllerByEntityID(entityID, {
        destructionReason: "spawn-rollback",
      });
    } catch (_error) {
      // Best effort: a hull we cannot address is one we cannot clean up.
    }
  }
}

// Materialization is allowed to fail -- a scene may not be ready, a spawn may
// be refused by a budget. What it is not allowed to do is fail every tick
// forever while leaving wreckage behind. Each failure pushes the next attempt
// further out, so a broken fleet costs one spawn a minute instead of one
// every five seconds.
const MATERIALIZE_BACKOFF_MS = 15_000;
const MATERIALIZE_BACKOFF_MAX_MS = 300_000;

function failMaterialization(fleet, nowMs, reason) {
  fleet.materialized = false;
  fleet.entityIDs = [];
  fleet.materializeFailures = (Number(fleet.materializeFailures) || 0) + 1;
  fleet.materializeRetryAtMs = nowMs + Math.min(
    MATERIALIZE_BACKOFF_MAX_MS,
    MATERIALIZE_BACKOFF_MS * fleet.materializeFailures,
  );
  log.warn(
    `[AllianceAI] ${fleet.fleetID} could not materialize (${reason}); ` +
    `retry in ${Math.round((fleet.materializeRetryAtMs - nowMs) / 1000)}s`,
  );
  return false;
}

function materializeMiningFleet(alliance, fleet, nowMs) {
  const scene = ensureScene(fleet.systemID);
  if (!scene) return false;

  const belt = fleet.targetBeltID
    ? getWorldData().getAsteroidBeltByID(fleet.targetBeltID)
    : null;

  const result = getMiningOperations().spawnManagedMiningFleet(scene, {
    operatorKind: OPERATOR_KIND,
    operatorID: `${alliance.key}:${fleet.fleetID}`,
    minerAmount: catalog.MINING_FLEET_MINERS,
    haulerAmount: catalog.MINING_FLEET_HAULERS,
    minerQuery: alliance.definition.miningProfileQuery,
    centerTarget: belt || undefined,
    systemID: fleet.systemID,
  });
  if (!result || result.success !== true || !result.data) {
    return failMaterialization(
      fleet,
      nowMs,
      (result && result.errorMsg) || "MINING_SPAWN_FAILED",
    );
  }

  // spawnManagedMiningFleet answers { fleetRecord, entityIDs } -- one flat
  // list, and the fleet's ID on the record rather than beside it.
  fleet.miningFleetID = Number(
    result.data.fleetRecord && result.data.fleetRecord.fleetID,
  ) || 0;
  fleet.entityIDs = (result.data.entityIDs || [])
    .map((value) => Number(value) || 0)
    .filter(Boolean);

  if (fleet.entityIDs.length <= 0 || !fleet.miningFleetID) {
    // The wing owns its own hulls, so hand it back whole rather than
    // destroying entities underneath it.
    if (fleet.miningFleetID) {
      try {
        getMiningOperations().destroyManagedMiningFleet(fleet.miningFleetID, {
          operatorKind: OPERATOR_KIND,
          operatorID: `${alliance.key}:${fleet.fleetID}`,
        });
      } catch (_error) {
        // Nothing else to try.
      }
      fleet.miningFleetID = 0;
    }
    return failMaterialization(fleet, nowMs, "MINING_SPAWN_RETURNED_NO_HULLS");
  }

  // Mining wings are not raid targets any more -- raids go for the enemy
  // fortizar -- but a wing still has to be a legal target for anything that
  // does come for it, and it still has to be on its alliance's side so nothing
  // friendly reads it as prey. The wing keeps its passive fit and its passive
  // orders either way.
  getAllianceCombat().tagCombatTeam(fleet.entityIDs, alliance.key);
  getAllianceCombat().allowAllianceFire(fleet.entityIDs);

  fleet.materialized = true;
  fleet.lastMaterializedAtMs = nowMs;
  fleet.materializeFailures = 0;
  return true;
}

function materializeFleet(alliance, fleet, nowMs) {
  if (fleet.materialized || fleet.state === FLEET_STATE.LOST) return false;
  // A fleet in transit is between systems by definition and has nothing to
  // stand on.
  if (fleet.state === FLEET_STATE.TRANSITING) return false;
  // Still serving a backoff from a failed attempt.
  if (nowMs < (Number(fleet.materializeRetryAtMs) || 0)) return false;

  return fleet.role === catalog.ROLE.MINING
    ? materializeMiningFleet(alliance, fleet, nowMs)
    : materializeCombatFleet(alliance, fleet, nowMs);
}

function dematerializeFleet(alliance, fleet, options = {}) {
  if (!fleet.materialized) return false;

  // Ore in a real hold has to reach the record before the hulls go away, or a
  // player leaving the system quietly destroys the wing's work.
  if (fleet.role === catalog.ROLE.MINING && options.settleCargo !== false) {
    collectMiningCargo(alliance, fleet);
  }

  if (fleet.role === catalog.ROLE.MINING && fleet.miningFleetID) {
    try {
      getMiningOperations().destroyManagedMiningFleet(fleet.miningFleetID, {
        operatorKind: OPERATOR_KIND,
        operatorID: `${alliance.key}:${fleet.fleetID}`,
      });
    } catch (error) {
      log.warn(`[AllianceAI] ${fleet.fleetID} despawn failed: ${error.message}`);
    }
    fleet.miningFleetID = 0;
  } else {
    const npcService = getNpcService();
    for (const entityID of fleet.entityIDs) {
      try {
        npcService.destroyNpcControllerByEntityID(entityID, {
          destructionReason: "fleet-despawn",
        });
      } catch (_error) {
        // A hull that is already gone is the expected case here.
      }
    }
  }

  fleet.entityIDs = [];
  fleet.materialized = false;
  return true;
}

// ---------------------------------------------------------------------------
// Mining
// ---------------------------------------------------------------------------

// The requirement is that a mining fleet does not warp off when it is shot --
// tackle, simulated by refusal. Raids go for the enemy fortizar rather than for
// ore wings now, so the thing shooting a wing is a player or a rat, and a wing
// that panics off its rock is a wing the brain has lost track of either way.
//
// spawnManagedMiningFleet's wings retreat by design: shouldManagedDefenseRetreat
// pulls the whole wing to its origin the moment any hull takes armour or
// structure damage, or drops below 65% shield. That is right for a crew a
// player is paying for and wrong for this.
//
// Rather than thread a flag through the eight retreat call sites in a
// 9,750-line file that is also one of the two mixed line-ending files in the
// tree, the fleet is supervised from outside: any wing that has talked itself
// into leaving is put back on the rock. An external controller correcting the
// state it owns is a smaller change than a core edit, and it cannot be missed
// by a retreat path added later.
const RETREAT_STATES = new Set(["panic", "aggressed", "returning_to_site", "hauling", "haulereturn"]);

function holdMiningGround(alliance, fleet) {
  if (!fleet.materialized || !fleet.miningFleetID) return false;
  const operations = getMiningOperations();
  const record = operations.getManagedMiningFleet(fleet.miningFleetID, {
    operatorKind: OPERATOR_KIND,
    operatorID: `${alliance.key}:${fleet.fleetID}`,
  });
  if (!record) return false;

  // Hauling home is a decision this module makes, not one the wing makes for
  // itself, so a wing that started hauling on its own is corrected too.
  if (!RETREAT_STATES.has(String(record.state || ""))) return false;
  if (fleet.state === FLEET_STATE.RETURNING) return false;

  record.state = "mining";
  record.responseTargetID = 0;
  record.resumeAtMs = 0;
  record.retreatSitePosition = null;
  record.defenseDroneLossDetected = false;
  return true;
}

function collectMiningCargo(alliance, fleet) {
  if (!fleet.miningFleetID) return null;
  const scene = getScene(fleet.systemID);
  if (!scene) return null;
  let settled = null;
  try {
    settled = getMiningOperations().settleManagedMiningFleetCargo(
      scene,
      fleet.miningFleetID,
      { operatorKind: OPERATOR_KIND, operatorID: `${alliance.key}:${fleet.fleetID}` },
    );
  } catch (error) {
    log.warn(`[AllianceAI] ${fleet.fleetID} cargo settle failed: ${error.message}`);
    return null;
  }
  const items = (settled && settled.data && settled.data.items) || [];
  for (const item of items) {
    const typeID = String(Number(item.typeID) || 0);
    const quantity = Number(item.quantity) || 0;
    if (!Number(typeID) || quantity <= 0) continue;
    fleet.cargo[typeID] = (Number(fleet.cargo[typeID]) || 0) + quantity;
  }
  const volume = Number(settled && settled.data && settled.data.volumeM3) || 0;
  fleet.cargoVolumeM3 += volume;
  return settled;
}

// What a wing digs up while nobody is looking. Deliberately simple: rate times
// elapsed time, capped by the hold. The alternative is a second mining
// simulation running against asteroids no one can see.
function accrueVirtualOre(fleet, elapsedMs) {
  if (fleet.materialized) return 0;
  if (fleet.state !== FLEET_STATE.ACTIVE) return 0;
  const hulls = catalog.MINING_FLEET_MINERS;
  const minutes = Math.max(0, elapsedMs) / 60_000;
  const mined = hulls * VIRTUAL_ORE_M3_PER_HULL_PER_MINUTE * minutes;
  if (mined <= 0) return 0;

  const room = Math.max(0, catalog.MINING_HAUL_THRESHOLD_M3 - fleet.cargoVolumeM3);
  const accepted = Math.min(mined, room);
  if (accepted <= 0) return 0;

  const key = String(VIRTUAL_ORE_TYPE_ID);
  // Veldspar is 0.1 m3 a unit.
  const units = Math.round(accepted / 0.1);
  fleet.cargo[key] = (Number(fleet.cargo[key]) || 0) + units;
  fleet.cargoVolumeM3 += accepted;
  return accepted;
}

// Delivery is the whole point of requirement six: ore only becomes alliance
// property when the wing reaches its own fortizar.
function deliverCargo(alliance, fleet) {
  if (fleet.cargoVolumeM3 <= 0) return null;
  const credited = state.creditResources(alliance, fleet.cargo, {
    volumeM3: fleet.cargoVolumeM3,
  });
  fleet.cargo = {};
  fleet.cargoVolumeM3 = 0;
  return credited;
}

// ---------------------------------------------------------------------------
// Losses
// ---------------------------------------------------------------------------

// A materialized fleet whose hulls are gone from the scene has been killed.
// An unobserved fleet cannot lose hulls this way; its losses are decided by
// allianceCombat when it resolves an engagement on paper.
function reconcileFleetLosses(alliance, fleet, nowMs) {
  if (!fleet.materialized || fleet.entityIDs.length <= 0) return 0;
  const scene = getScene(fleet.systemID);
  if (!scene || typeof scene.getEntityByID !== "function") return 0;

  const surviving = fleet.entityIDs.filter((entityID) => Boolean(scene.getEntityByID(entityID)));
  const lost = fleet.entityIDs.length - surviving.length;
  if (lost > 0) {
    alliance.stats.hullsLost += lost;
    fleet.entityIDs = surviving;
  }
  if (surviving.length <= 0) {
    fleet.materialized = false;
    state.markFleetLost(alliance, fleet, nowMs);
  }
  return lost;
}

// Who is shooting this fleet, if anyone. Every hull's threat memory, heaviest attacker first,
// which is the honest answer to "is my alliance under attack at home" and the trigger
// requirement five is built on. Taking the top of the list rather than the last shot is what
// aims the response at the ship actually killing the fleet.
function detectAggression(alliance, fleet, nowMs) {
  if (!fleet.materialized || fleet.entityIDs.length <= 0) return null;
  const npcService = getNpcService();
  for (const entityID of fleet.entityIDs) {
    let controller = null;
    try {
      controller = npcService.getControllerByEntityID(entityID);
    } catch (_error) {
      continue;
    }
    for (const threat of getThreatMemory().threats(controller, nowMs)) {
      if (!getScene(fleet.systemID)?.getEntityByID(threat.targetID)) continue;
      fleet.lastAttackedAtMs = nowMs;
      fleet.lastAggressorEntityID = threat.targetID;
      return { entityID, aggressorEntityID: threat.targetID };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Presence
// ---------------------------------------------------------------------------

// One pass over every fleet, bringing hulls in and out to match who is
// watching. Called from the brain tick.
function syncPresence(allianceState, nowMs) {
  const changes = { materialized: 0, dematerialized: 0 };
  for (const alliance of state.listAlliances(allianceState)) {
    for (const fleet of state.listFleets(alliance)) {
      if (fleet.state === FLEET_STATE.LOST) continue;
      const observed = isSystemObserved(fleet.systemID);
      if (observed && !fleet.materialized && fleet.state !== FLEET_STATE.TRANSITING) {
        if (materializeFleet(alliance, fleet, nowMs)) changes.materialized += 1;
      } else if (!observed && fleet.materialized) {
        if (dematerializeFleet(alliance, fleet)) changes.dematerialized += 1;
      }
    }
  }
  return changes;
}

module.exports = {
  OPERATOR_KIND,
  VIRTUAL_ORE_TYPE_ID,
  VIRTUAL_ORE_M3_PER_HULL_PER_MINUTE,
  RETREAT_STATES,
  MATERIALIZE_BACKOFF_MS,
  extractSpawnedEntityIDs,
  failMaterialization,
  isSystemObserved,
  ensureScene,
  getScene,
  pickBelt,
  getFortizarPosition,
  structurePosition,
  materializeFleet,
  dematerializeFleet,
  holdMiningGround,
  collectMiningCargo,
  accrueVirtualOre,
  deliverCargo,
  reconcileFleetLosses,
  detectAggression,
  syncPresence,
};
