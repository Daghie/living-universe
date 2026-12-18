"use strict";

// What a hired crew's pilots can see, for LU Command's grid awareness and grid
// view. A crew has real hulls only while a player watches its system; then this
// reads the live scene. Otherwise the crew has no grid, and the snapshot is
// built from what Living Universe believes is in the system, marked simulated.
// docs/CLIENT-UI-DELIVERY.md

const GRID_RADIUS_METERS = 250000;
const SNAPSHOT_RADIUS_METERS = 150000;
const MAX_SNAPSHOT_ENTITIES = 80;
const MAX_SNAPSHOT_ROCKS = 40;
const MAX_HOLD_ORES = 8;
const SYSTEM_CACHE_MS = 10000;
// A crew's grid is drawn around one point that stays put while its hulls move, so a
// ship sent across the grid moves on the map and the rocks stay where they are. The
// point follows the crew only when its centre drifts this far: a warp to a new site, or
// most of the crew sent across the grid. Well inside the 45 km the map draws, since a
// crew that landed 59 km from its old point was drawn pinned to the rim.
const ORIGIN_DRIFT_METERS = 20000;
const MAX_ORIGINS = 64;
const MINING_STATES = new Set(["mining", "hauling", "haulereturn"]);
const THREAT_STATES = new Set(["defending", "aggressed", "panic", "retreating"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function round(value, places = 1) {
  const scale = 10 ** places;
  return Math.round((Number(value) || 0) * scale) / scale;
}

function vector(value) {
  return {
    x: Number(value && value.x) || 0,
    y: Number(value && value.y) || 0,
    z: Number(value && value.z) || 0,
  };
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function centroid(entities) {
  const sum = { x: 0, y: 0, z: 0 };
  for (const entity of entities) {
    const position = vector(entity.position);
    sum.x += position.x;
    sum.y += position.y;
    sum.z += position.z;
  }
  const count = Math.max(1, entities.length);
  return { x: sum.x / count, y: sum.y / count, z: sum.z / count };
}

function health(entity) {
  const condition = entity && entity.conditionState || {};
  const clamp = (value) => Math.max(0, Math.min(1, value));
  return {
    sh: round(clamp(condition.shieldCharge === undefined ? 1 : Number(condition.shieldCharge)), 2),
    ar: round(clamp(1 - (Number(condition.armorDamage) || 0)), 2),
    hu: round(clamp(1 - (Number(condition.damage) || 0)), 2),
  };
}

// Relative to the crew, from above: east is +x, north is +y, in km.
function planar(position, origin) {
  return { x: round((position.x - origin.x) / 1000, 2), y: round((position.z - origin.z) / 1000, 2) };
}

// How a crew's pilots read another ship. Hostile is the crew's own trigger: a
// pirate with a bounty, the ships that make it retreat. Players and other NPCs
// are neutral; the employer is "you".
function classifyShip(entity, ownerID) {
  const pilot = entity.session && toPositiveInt(entity.session.characterID, 0);
  if (pilot && pilot === ownerID) return "you";
  if (entity.nativeNpc === true && Number(entity.bounty) > 0) return "hostile";
  return "neutral";
}

function seededUnit(seed) {
  const value = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return value - Math.floor(value);
}

function createCrewGrid(deps) {
  const {
    getScene,
    listMiningFleets,
    cargoState,
    typeName,
    mineableRemaining,
    listFlights,
    readBeltRows,
    getConfig,
    // Optional: the ore a rock yields, an item type's volume in m3, and the hull's
    // order from LU Command (crewShipOrders.describeShipOrder).
    mineableYieldTypeID = () => 0,
    typeVolume = () => 0,
    shipOrderOf = () => null,
    // Optional: how long the warp a hull is in lasts, in ms (the Destiny warp curve).
    warpDurationMs = () => 0,
    // Optional: a hull's ore by type, { [typeID]: units }.
    oreUnits = () => ({}),
    now = () => Date.now(),
  } = deps;
  const systemCache = new Map();
  // Fleet (or contract) -> the point its grid is drawn around. Owned here, one entry
  // per crew that has been looked at, dropped oldest first past MAX_ORIGINS, and
  // moved when the crew's centre drifts ORIGIN_DRIFT_METERS from it.
  const origins = new Map();

  function originFor(key, centre) {
    const held = origins.get(key);
    if (held && distance(held, centre) <= ORIGIN_DRIFT_METERS) return held;
    origins.delete(key);
    origins.set(key, { ...centre });
    if (origins.size > MAX_ORIGINS) origins.delete(origins.keys().next().value);
    return origins.get(key);
  }

  function cached(key, build) {
    const nowMs = now();
    const hit = systemCache.get(key);
    if (hit && nowMs - hit.atMs < SYSTEM_CACHE_MS) return hit.value;
    const value = build();
    systemCache.set(key, { atMs: nowMs, value });
    if (systemCache.size > 64) systemCache.delete(systemCache.keys().next().value);
    return value;
  }

  function scanRangeMeters() {
    const config = getConfig() || {};
    return toPositiveInt(config.miningNpcManagedDefenseScanRangeMeters, 100000);
  }

  // The crew's live hulls, or null while it is virtual. Persisted entity IDs can
  // outlive their hulls, so only IDs the scene still holds count.
  function liveCrew(contract) {
    const systemID = toPositiveInt(contract.assignedSystemID, 0) ||
      toPositiveInt(contract.navigation && contract.navigation.currentSystemID, 0);
    const scene = systemID ? getScene(systemID) : null;
    if (!scene || typeof scene.getEntityByID !== "function") return null;
    const ids = Array.isArray(contract.runtimeEntityIDs) ? contract.runtimeEntityIDs : [];
    const entities = ids.map((id) => scene.getEntityByID(toPositiveInt(id, 0))).filter(Boolean);
    if (entities.length === 0) return null;
    const fleetID = toPositiveInt(contract.runtimeFleetID, 0);
    const fleet = (listMiningFleets(systemID) || []).find((entry) => entry &&
      (entry.fleetID === fleetID ||
        (entry.operatorKind === "industrial_hireling" && String(entry.operatorID) === String(contract.contractID)))) || null;
    // The grid is centred on the miners: the hauler shuttles to the station and back.
    const haulers = new Set((fleet && fleet.haulerEntityIDs || []).map((id) => toPositiveInt(id, 0)));
    const workers = entities.filter((entity) => !haulers.has(entity.itemID));
    const centre = centroid(workers.length > 0 ? workers : entities);
    return {
      systemID,
      scene,
      entities,
      centre,
      origin: originFor(fleetID || String(contract.contractID), centre),
      ids: new Set(entities.map((entity) => entity.itemID)),
      haulers,
      fleet,
    };
  }

  function hold(live) {
    if (!live.fleet) return null;
    const holders = [
      ...(live.fleet.miningWorkerEntityIDs || []),
      ...(live.fleet.haulerEntityIDs || []),
    ];
    let used = 0;
    let capacity = 0;
    const units = new Map();
    for (const id of holders) {
      const entity = live.scene.getEntityByID(toPositiveInt(id, 0));
      if (!entity) continue;
      const state = cargoState(entity);
      if (!state) continue;
      used += Math.max(0, Number(state.usedVolumeM3) || 0);
      capacity += Math.max(0, Number(state.capacityM3) || 0);
      for (const [typeID, quantity] of Object.entries(oreUnits(entity) || {})) {
        const key = toPositiveInt(typeID, 0);
        if (key) units.set(key, (units.get(key) || 0) + Math.max(0, Number(quantity) || 0));
      }
    }
    if (capacity <= 0) return null;
    // What the holds carry, most by volume first: the card draws a few as icons.
    const ore = [...units].filter(([, quantity]) => quantity > 0).map(([typeID, quantity]) => ({
      typeID,
      name: typeName(typeID) || null,
      units: Math.round(quantity),
      m3: Math.round(quantity * (Number(typeVolume(typeID)) || 0)),
    })).sort((a, b) => b.m3 - a.m3 || b.units - a.units).slice(0, MAX_HOLD_ORES);
    return { usedM3: Math.round(used), capacityM3: Math.round(capacity), fraction: round(used / capacity, 3), ore };
  }

  // Ships near the crew. The crew's bubble holds everything it can interact with.
  function nearbyShips(live, origin, radius) {
    const lead = live.lead || live.entities[0];
    const pool = typeof live.scene.getDynamicEntitiesInBubble === "function" && lead.bubbleID
      ? live.scene.getDynamicEntitiesInBubble(lead.bubbleID) || []
      : [...(live.scene.dynamicEntities ? live.scene.dynamicEntities.values() : [])];
    const ships = [];
    for (const entity of pool) {
      if (!entity || entity.kind !== "ship" || live.ids.has(entity.itemID)) continue;
      const position = vector(entity.position);
      const meters = distance(position, origin);
      if (meters <= radius) ships.push({ entity, position, meters });
    }
    return ships;
  }

  function nearbyRocks(live, origin, radius) {
    const pool = typeof live.scene.getBubbleScopedStaticEntitiesForPosition === "function"
      ? live.scene.getBubbleScopedStaticEntitiesForPosition(origin) || []
      : live.scene.staticEntities || [];
    const rocks = [];
    for (const entity of pool) {
      if (!entity || entity.kind !== "asteroid") continue;
      // null: the scene's mining cache knows the rock and it is not ore (decoration);
      // undefined: the scene has no cache yet, so the rock counts.
      const remaining = mineableRemaining(live.scene, entity.itemID);
      if (remaining === null || (remaining !== undefined && remaining <= 0)) continue;
      const position = vector(entity.position);
      const meters = distance(position, origin);
      if (meters <= radius) rocks.push({ entity, position, meters, remaining });
    }
    return rocks;
  }

  // The crew's warp while all its working hulls are in one: from and to in metres,
  // as far along as the lead hull is. Null while any of them is still on a grid.
  function warpOf(live) {
    const workers = live.entities.filter((entity) => !live.haulers.has(entity.itemID));
    const hulls = workers.length > 0 ? workers : live.entities;
    if (!hulls.every((entity) => String(entity.mode || "").toUpperCase() === "WARP")) return null;
    // EveJS 261028 keeps a warp on the Ball (mode WARP, effectStamp >= 0 once it has left its
    // align) and its context on warpDestination: where it started, and when in sim time. Until
    // the align ends there is no warp to draw, as before.
    const ball = hulls[0];
    if (!(Number(ball.effectStamp) >= 0)) return null;
    const state = ball.warpDestination;
    const target = ball.targetPoint || (state && (state.targetPoint || state.rawDestination));
    if (!state || !state.origin || !target) return null;
    const durationMs = Math.max(0, Number(warpDurationMs(ball)) || 0);
    const sceneMs = typeof live.scene.getCurrentSimTimeMs === "function" ? Number(live.scene.getCurrentSimTimeMs()) : 0;
    const nowMs = sceneMs || now();
    const startMs = Number(state.activatedAtMs);
    const elapsedMs = Number.isFinite(startMs) ? nowMs - startMs : 0;
    const point = (value) => [value.x, value.y, value.z].map((axis) => Math.round(axis));
    return {
      from: point(vector(state.origin)),
      to: point(vector(target)),
      progress: durationMs > 0 ? round(Math.max(0, Math.min(1, elapsedMs / durationMs)), 3) : 0,
      seconds: round(durationMs / 1000, 1),
    };
  }

  // A few numbers per crew for the 4 s poll: what is on its grid and how full it is.
  function summarize(contract, ownerID) {
    const live = liveCrew(contract);
    if (!live) return null;
    const origin = live.centre;
    const summary = {
      live: true,
      present: live.entities.length,
      hostile: 0,
      neutral: 0,
      rocks: 0,
      nearestHostileKm: null,
      fleetState: live.fleet ? String(live.fleet.state || "") : null,
      haulerState: live.fleet ? String(live.fleet.supportHaulerState || "") : null,
      underAttack: Boolean(live.fleet && THREAT_STATES.has(String(live.fleet.state || ""))),
      hold: hold(live),
      inWarp: live.entities.every((entity) => String(entity.mode || "").toUpperCase() === "WARP"),
      warp: warpOf(live),
    };
    for (const ship of nearbyShips(live, origin, GRID_RADIUS_METERS)) {
      const kind = classifyShip(ship.entity, ownerID);
      if (kind === "hostile") {
        summary.hostile += 1;
        const km = round(ship.meters / 1000, 1);
        if (summary.nearestHostileKm === null || km < summary.nearestHostileKm) summary.nearestHostileKm = km;
      } else if (kind === "neutral") {
        summary.neutral += 1;
      }
    }
    if (live.fleet && String(contract.contractKind || "") !== "combat_crew") {
      summary.rocks = nearbyRocks(live, origin, GRID_RADIUS_METERS).length;
    }
    return summary;
  }

  function describeShip(entity) {
    return String(entity.itemName || typeName(entity.typeID) || "Ship");
  }

  // A hull's own hold, 0..1, or null when it carries none.
  function holdFraction(entity) {
    const state = cargoState(entity);
    const capacity = Math.max(0, Number(state && state.capacityM3) || 0);
    return capacity > 0 ? round(Math.max(0, Number(state.usedVolumeM3) || 0) / capacity, 3) : null;
  }

  // A rock's ore and what is left of it, when the scene's mining cache knows it.
  function rockOre(scene, rock) {
    const yieldTypeID = toPositiveInt(mineableYieldTypeID(scene, rock.entity.itemID), 0);
    const ore = {
      typeID: yieldTypeID || toPositiveInt(rock.entity.typeID, 0) || null,
      name: (yieldTypeID && typeName(yieldTypeID)) || typeName(rock.entity.typeID) || "Asteroid",
      remaining: rock.remaining === undefined ? null : rock.remaining,
    };
    const volume = yieldTypeID ? Number(typeVolume(yieldTypeID)) || 0 : 0;
    ore.remainingM3 = ore.remaining !== null && volume > 0 ? Math.round(ore.remaining * volume) : null;
    return ore;
  }

  function liveSnapshot(contract, ownerID, live) {
    const origin = live.origin;
    const fleet = live.fleet;
    const mining = Boolean(fleet && MINING_STATES.has(String(fleet.state || "")));
    const targets = fleet && fleet.assignedAsteroidIDsByMinerID || {};
    const entities = [];
    // A combat op's hulls carry their squad and the player's order on them.
    const shipInfo = contract.shipInfo instanceof Map ? contract.shipInfo : null;
    const combat = contract.combat || null;
    for (const entity of live.entities) {
      const velocity = vector(entity.velocity);
      const target = mining ? toPositiveInt(targets[entity.itemID], 0) : 0;
      const info = shipInfo ? shipInfo.get(entity.itemID) || null : null;
      let order = fleet ? shipOrderOf(fleet, entity.itemID) : info && info.order ? { ...info.order } : null;
      if (order && order.point) order.point = planar(order.point, origin);
      entities.push({
        kind: "own",
        id: entity.itemID,
        name: describeShip(entity),
        type: typeName(entity.typeID),
        typeID: toPositiveInt(entity.typeID, 0) || null,
        ...planar(vector(entity.position), origin),
        vx: round(velocity.x / 1000, 3),
        vy: round(velocity.z / 1000, 3),
        ...health(entity),
        role: live.haulers.has(entity.itemID) || (info && info.role === "hauler") ? "hauler" : "ship",
        targetID: target || null,
        warping: String(entity.mode || "").toUpperCase() === "WARP",
        hold: holdFraction(entity),
        order,
        ...(info ? {
          squad: info.squad,
          squadTag: info.squadTag,
          characterID: info.characterID,
          held: info.held,
          shootingID: info.shootingID,
          repairingID: info.repairingID,
        } : {}),
      });
    }
    const ships = nearbyShips(live, origin, SNAPSHOT_RADIUS_METERS)
      .sort((a, b) => a.meters - b.meters)
      .slice(0, MAX_SNAPSHOT_ENTITIES);
    for (const ship of ships) {
      const velocity = vector(ship.entity.velocity);
      const foe = Boolean(combat && combat.foeIDs && combat.foeIDs.has(ship.entity.itemID));
      const call = combat && ship.entity.itemID === combat.primaryID ? "primary"
        : combat && ship.entity.itemID === combat.secondaryID ? "secondary" : null;
      entities.push({
        kind: foe ? "hostile" : classifyShip(ship.entity, ownerID),
        ...(combat ? { foe, call } : {}),
        id: ship.entity.itemID,
        name: describeShip(ship.entity),
        type: typeName(ship.entity.typeID),
        typeID: toPositiveInt(ship.entity.typeID, 0) || null,
        ...planar(ship.position, origin),
        vx: round(velocity.x / 1000, 3),
        vy: round(velocity.z / 1000, 3),
        km: round(ship.meters / 1000, 1),
        ...health(ship.entity),
      });
    }
    if (String(contract.contractKind || "") !== "combat_crew") {
      const rocks = nearbyRocks(live, origin, SNAPSHOT_RADIUS_METERS)
        .sort((a, b) => a.meters - b.meters)
        .slice(0, MAX_SNAPSHOT_ROCKS);
      for (const rock of rocks) {
        const ore = rockOre(live.scene, rock);
        entities.push({
          kind: "rock",
          id: rock.entity.itemID,
          name: ore.name,
          typeID: ore.typeID,
          ...planar(rock.position, origin),
          km: round(rock.meters / 1000, 1),
          radius: Math.round(Number(rock.entity.radius) || 0),
          remaining: ore.remaining,
          remainingM3: ore.remainingM3,
        });
      }
    }
    return {
      live: true,
      systemID: live.systemID,
      fleetState: fleet ? String(fleet.state || "") : null,
      haulerState: fleet ? String(fleet.supportHaulerState || "") : null,
      hold: hold(live),
      scanRangeKm: Math.round(scanRangeMeters() / 1000),
      ...(combat ? { combat: combatSummary(combat) } : {}),
      entities,
    };
  }

  function combatSummary(combat) {
    const { foeIDs, ...rest } = combat;
    return rest;
  }

  // LU traffic in the system, placed around the crew by a seed. The positions are
  // not real: the crew is virtual and nothing in the system has a grid near it.
  function simulatedSnapshot(contract, systemID) {
    const entities = [];
    const hulls = Math.max(1, toPositiveInt(contract.hullCount, 0),
      Array.isArray(contract.members) ? contract.members.length : 0);
    const members = Array.isArray(contract.members) ? contract.members : [];
    for (let index = 0; index < hulls; index += 1) {
      const angle = index * 1.7 + 0.4;
      const member = members[index] || null;
      const typeID = toPositiveInt(member && member.shipTypeID, 0);
      // An op member is named by its character, so off-grid orders can pick it.
      const characterID = toPositiveInt(member && member.characterID, 0);
      entities.push({
        kind: "own",
        id: characterID || index + 1,
        name: String(member && member.pilotName || `Hull ${index + 1}`),
        type: typeID ? typeName(typeID) : null,
        typeID: typeID || null,
        x: round(Math.cos(angle) * 3.5, 2),
        y: round(Math.sin(angle) * 3.5, 2),
        sh: 1, ar: 1, hu: 1,
        role: "ship",
        ...(characterID ? { characterID, squad: member.squad || null, squadTag: member.squadTag || null } : {}),
      });
    }
    const flights = cached(`flights:${systemID}`, () => (listFlights() || [])
      .filter((flight) => flight && toPositiveInt(flight.currentSystemID, 0) === systemID)
      .map((flight) => ({
        flightID: String(flight.flightID || ""),
        family: String(flight.family || "traffic"),
        phase: String(flight.phase || ""),
        size: Array.isArray(flight.actorIDs) ? flight.actorIDs.length : 0,
      })));
    for (const flight of flights.slice(0, MAX_SNAPSHOT_ENTITIES)) {
      let seed = 0;
      for (const char of flight.flightID) seed = (seed * 31 + char.charCodeAt(0)) % 100003;
      const angle = seededUnit(seed) * Math.PI * 2;
      const km = 25 + seededUnit(seed + 1) * 120;
      entities.push({
        kind: flight.family === "pirate" ? "hostile" : "neutral",
        id: flight.flightID,
        name: `LU ${flight.family} flight`,
        type: flight.size > 0 ? `${flight.size} pilots, ${flight.phase || "in system"}` : flight.phase,
        x: round(Math.cos(angle) * km, 2),
        y: round(Math.sin(angle) * km, 2),
        km: round(km, 1),
        sh: 1, ar: 1, hu: 1,
      });
    }
    const beltID = toPositiveInt(contract.assignedSiteID, 0);
    const belt = beltID ? beltState(systemID, beltID) : null;
    const rockCount = belt && belt.rocks !== null ? belt.rocks : (beltID ? 14 : 0);
    for (let index = 0; index < Math.min(MAX_SNAPSHOT_ROCKS, rockCount); index += 1) {
      const angle = seededUnit(beltID + index * 7) * Math.PI * 2;
      const km = 2 + seededUnit(beltID + index * 13) * 11;
      entities.push({
        kind: "rock",
        id: index + 1,
        name: "Asteroid",
        x: round(Math.cos(angle) * km, 2),
        y: round(Math.sin(angle) * km, 2),
        km: round(km, 1),
      });
    }
    return {
      live: false,
      systemID,
      fleetState: null,
      hold: null,
      scanRangeKm: Math.round(scanRangeMeters() / 1000),
      flightsInSystem: flights.length,
      ...(contract.combat ? { combat: combatSummary(contract.combat) } : {}),
      entities,
    };
  }

  function snapshot(contract, ownerID, systemID) {
    const live = liveCrew(contract);
    return live ? liveSnapshot(contract, ownerID, live) : simulatedSnapshot(contract, systemID);
  }

  // The grid around the pilot's own ship, for a grid with no crew of theirs on it:
  // the same live reply with no hulls of theirs. Null when the ship is not in space.
  function pilotSnapshot(systemID, shipID, ownerID) {
    const scene = systemID ? getScene(systemID) : null;
    const ship = scene && typeof scene.getEntityByID === "function" ? scene.getEntityByID(toPositiveInt(shipID, 0)) : null;
    if (!ship) return null;
    const centre = vector(ship.position);
    return liveSnapshot({}, ownerID, {
      systemID,
      scene,
      entities: [],
      lead: ship,
      centre,
      origin: originFor(`pilot:${ownerID}`, centre),
      ids: new Set(),
      haulers: new Set(),
      fleet: null,
    });
  }

  // What an order for single hulls needs: the crew's scene, fleet and hulls, and the
  // grid's own km mapped back to space. Null while the crew is virtual.
  function orderContext(contract) {
    const live = liveCrew(contract);
    if (!live) return null;
    const origin = live.origin;
    return {
      scene: live.scene,
      fleet: live.fleet,
      ids: live.ids,
      haulers: live.haulers,
      origin,
      // Grid km east (x) and north (y) of the origin, at the origin's height.
      pointAt: (x, y) => ({ x: origin.x + Number(x) * 1000, y: origin.y, z: origin.z + Number(y) * 1000 }),
      metersFromOrigin: (entity) => distance(vector(entity && entity.position), origin),
    };
  }

  // What is left of a belt, from the saved rock rows. A belt nobody has mined
  // has no rows yet, so it reads as unknown, which is full.
  function beltState(systemID, beltID) {
    const bySystem = cached(`belts:${systemID}`, () => {
      const sums = new Map();
      const rows = readBeltRows(systemID) || {};
      for (const row of Object.values(rows)) {
        const id = toPositiveInt(row && row.beltID, 0);
        if (!id) continue;
        const sum = sums.get(id) || { original: 0, remaining: 0, rocks: 0 };
        const original = Math.max(0, Number(row.originalQuantity) || 0);
        const remaining = Math.max(0, Number(row.remainingQuantity) || 0);
        sum.original += original;
        sum.remaining += remaining;
        if (remaining > 0) sum.rocks += 1;
        sums.set(id, sum);
      }
      return sums;
    });
    const sum = bySystem.get(beltID);
    if (!sum || sum.original <= 0) return { remaining: null, rocks: null };
    return { remaining: round(sum.remaining / sum.original, 3), rocks: sum.rocks };
  }

  return { summarize, snapshot, pilotSnapshot, beltState, orderContext };
}

module.exports = {
  GRID_RADIUS_METERS,
  SNAPSHOT_RADIUS_METERS,
  classifyShip,
  createCrewGrid,
};
