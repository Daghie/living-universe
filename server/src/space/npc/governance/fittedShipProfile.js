"use strict";

// What a virtual ship actually is, rather than what its hull row says.
//
// Every align time, warp duration and cargo decision in the Living Universe used
// to come from one of two places, and both were wrong:
//
//   - `worldData.getMovementAttributesForType(typeID)` is the *catalogue* hull.
//     Base mass, base inertia, base velocity, no modules and no skills. Measured
//     across the doctrine registry on 2026-08-29, all 240 doctrines differed from
//     their own fitted state by more than 5% on both align time and velocity. The
//     median took 48% longer to align than the ship it was supposed to be, purely
//     because Spaceship Command V and Evasive Maneuvering V were never applied.
//   - `logisticsProfile.capacityM3` is a number somebody typed. The Tayra claimed
//     2.7x the cargo its fit holds; the Miasmos claimed 42,000 m3 of general cargo
//     against a real 550, while its 63,000 m3 ore hold was invisible.
//
// So this module builds the fitted state once per distinct (hull, fit, skills)
// and reads mass, agility, velocity, warp speed, the cargo hold, every special
// hold and the fleet hangar off the resulting dogma attribute map. The maths
// downstream never changed and did not need to -- `estimateWarpDurationMs` and
// friends already take a movement profile and do not care where it came from.
//
// Cost is one build per distinct fit, not per actor and emphatically not per
// tick: a 400-actor world has on the order of 100 distinct fits in it.
//
// The build is defensive on purpose. A doctrine whose module cannot be assigned a
// slot must not take the whole virtual world down, so a failure falls back to the
// catalogue hull, marks the profile `source: "hull"`, and records the reason in
// the diagnostics below. `tests/fittedShipProfile.test.js` fails on a non-empty
// fallback list across the whole registry, which is what stops the fallback from
// being a quiet return to the old behaviour.

const path = require("path");

const liveFittingState = require(path.join(
  __dirname,
  "../../../services/fitting/liveFittingState",
));
const {
  SPECIAL_SHIP_HOLD_DEFINITIONS,
} = require(path.join(__dirname, "../../../services/inventory/specialShipHoldRegistry"));
const worldData = require(path.join(__dirname, "../../worldData"));
const { ONE_AU_IN_METERS } = require(path.join(__dirname, "../npcWarpOrigins"));

// Same constant the live space runtime and `livingUniverseRuntime` both use.
const DESTINY_ALIGN_LOG_DENOMINATOR = Math.log(4);

// Synthetic ship item IDs for the throwaway fits built here. They exist only for
// the duration of one `buildShipResourceState` call and are never stored, but
// they have to be distinct within a call and must not look like a real item.
const SYNTHETIC_SHIP_ID_BASE = 850_000_000;
const SYNTHETIC_SHIP_ID_STRIDE = 512;

const ATTRIBUTE_WARP_SPEED_MULTIPLIER =
  liveFittingState.getAttributeIDByNames("warpSpeedMultiplier") || 600;
const ATTRIBUTE_BASE_WARP_SPEED =
  liveFittingState.getAttributeIDByNames("baseWarpSpeed") || 1281;
const ATTRIBUTE_FLEET_HANGAR_CAPACITY =
  liveFittingState.getAttributeIDByNames("fleetHangarCapacity") || 912;

const profileCache = new Map();
const diagnostics = {
  builds: 0,
  cacheHits: 0,
  fallbacks: [],
};
let syntheticOrdinal = 0;

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function readAttribute(attributes, attributeID, fallback = 0) {
  if (!attributes) {
    return fallback;
  }
  const value = attributes[String(attributeID)] !== undefined
    ? attributes[String(attributeID)]
    : attributes[attributeID];
  return toFiniteNumber(value, fallback);
}

// The attribute each special hold's capacity is published on. Resolved once,
// because `getAttributeIDByNames` is a registry lookup and there are twenty of
// them.
const SPECIAL_HOLD_ATTRIBUTES = (SPECIAL_SHIP_HOLD_DEFINITIONS || [])
  .map((definition) => {
    let attributeID = 0;
    for (const name of definition.attributeNames || []) {
      attributeID = liveFittingState.getAttributeIDByNames(name) || 0;
      if (attributeID) {
        break;
      }
    }
    return attributeID
      ? {
          key: definition.key,
          flagID: Number(definition.flagID),
          managedBy: definition.managedBy || null,
          attributeID,
        }
      : null;
  })
  .filter(Boolean);

// A doctrine may author a module's slots directly (`flagIDs: [27, 28]`) instead
// of a quantity, and when it does, the flag list *is* the quantity -- two flags
// mean two modules even though nothing says `quantity: 2`. This is the same rule
// `nativeNpcService.resolveAuthoredModuleQuantity` applies when it fits a real
// hull, and reading it wrong here would silently under-fit every mining doctrine
// in `industrialCrewDoctrineCatalog.js`.
function readExplicitFlags(moduleEntry) {
  const authored = Array.isArray(moduleEntry && moduleEntry.flagIDs)
    ? moduleEntry.flagIDs
    : (moduleEntry && moduleEntry.flagID !== undefined && moduleEntry.flagID !== null
      ? [moduleEntry.flagID]
      : []);
  return authored
    .map((value) => toPositiveInt(value, 0))
    .filter((value) => value > 0);
}

function resolveModuleQuantity(moduleEntry) {
  return Math.max(
    1,
    toPositiveInt(moduleEntry && moduleEntry.quantity, 0),
    readExplicitFlags(moduleEntry).length,
  );
}

// A fit is `[{ typeID, quantity | flagIDs }]` as the doctrine catalogs author it,
// and two doctrines with the same hull, the same fit and the same skills produce
// the same ship. That is the cache key.
function buildCacheKey(shipTypeID, modules, pilotSkills) {
  const fitKey = (Array.isArray(modules) ? modules : [])
    .map((entry) => `${toPositiveInt(entry && entry.typeID, 0)}x${resolveModuleQuantity(entry)}@${readExplicitFlags(entry).join("+")}`)
    .sort()
    .join(",");
  const skillKey = (Array.isArray(pilotSkills) ? pilotSkills : [])
    .map((entry) => `${toPositiveInt(entry && entry.typeID, 0)}:${toFiniteNumber(entry && entry.level, 0)}`)
    .sort()
    .join(",");
  return `${toPositiveInt(shipTypeID, 0)}|${fitKey}|${skillKey}`;
}

function buildSkillMap(pilotSkills) {
  const skillMap = new Map();
  for (const entry of Array.isArray(pilotSkills) ? pilotSkills : []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    if (!typeID) {
      continue;
    }
    const level = Math.max(0, Math.min(5, Math.trunc(toFiniteNumber(entry && entry.level, 0))));
    skillMap.set(typeID, {
      typeID,
      effectiveSkillLevel: level,
      trainedSkillLevel: level,
      skillLevel: level,
    });
  }
  return skillMap;
}

// Slot flags are assigned the same way the native NPC spawner assigns them:
// ask `selectAutoFitFlagForType` for the next free slot of the right family,
// with the modules placed so far as context. A module with nowhere to go is a
// doctrine defect rather than something to paper over, so it aborts the build.
function buildFittedItems(shipItem, modules) {
  const fittedItems = [];
  let nextItemID = shipItem.itemID + 1;
  for (const entry of Array.isArray(modules) ? modules : []) {
    const typeID = toPositiveInt(entry && entry.typeID, 0);
    if (!typeID) {
      continue;
    }
    const quantity = resolveModuleQuantity(entry);
    const explicitFlags = readExplicitFlags(entry);
    for (let index = 0; index < quantity; index += 1) {
      const flagID = explicitFlags[index] || liveFittingState.selectAutoFitFlagForType(
        shipItem,
        fittedItems,
        typeID,
      );
      if (!flagID) {
        throw new Error(
          `no free slot for module type ${typeID} on hull ${shipItem.typeID}`,
        );
      }
      fittedItems.push({
        itemID: nextItemID,
        typeID,
        locationID: shipItem.itemID,
        flagID,
        singleton: 1,
        stacksize: 1,
        moduleState: { online: true },
      });
      nextItemID += 1;
    }
  }
  return fittedItems;
}

function buildHullProfile(shipTypeID, reason) {
  const movement = worldData.getMovementAttributesForType(shipTypeID) || {};
  const mass = toFiniteNumber(movement.mass, 0);
  const inertia = toFiniteNumber(movement.inertia, 0);
  const authoredAlign = toFiniteNumber(movement.alignTime, 0);
  const alignTimeSeconds = authoredAlign > 0
    ? authoredAlign
    : mass > 0 && inertia > 0
      ? (DESTINY_ALIGN_LOG_DENOMINATOR * mass * inertia) / 1_000_000
      : 20;
  return {
    typeID: toPositiveInt(shipTypeID, 0),
    typeName: String(movement.typeName || `type ${shipTypeID}`),
    source: "hull",
    fallbackReason: reason || null,
    mass,
    inertia,
    maxVelocity: Math.max(1, toFiniteNumber(movement.maxVelocity, 120)),
    alignTimeSeconds: Math.max(0.5, alignTimeSeconds),
    warpSpeedAU: Math.max(0.1, toFiniteNumber(movement.warpSpeedMultiplier, 3)),
    radius: toFiniteNumber(movement.radius, 50),
    // No fit was built, so there is no honest cargo number here. Zero reads as
    // "unknown" to `resolveCargoCapacity`, which then keeps the authored value.
    cargoCapacityM3: 0,
    fleetHangarM3: 0,
    holdCapacities: {},
  };
}

function buildFittedProfile(shipTypeID, modules, pilotSkills) {
  const hullTypeID = toPositiveInt(shipTypeID, 0);
  if (!hullTypeID) {
    return buildHullProfile(hullTypeID, "no hull type");
  }

  const movement = worldData.getMovementAttributesForType(hullTypeID) || {};
  syntheticOrdinal += 1;
  const shipItem = {
    itemID: SYNTHETIC_SHIP_ID_BASE + (syntheticOrdinal * SYNTHETIC_SHIP_ID_STRIDE),
    typeID: hullTypeID,
    singleton: 1,
    stacksize: 1,
  };

  let resourceState = null;
  try {
    const fittedItems = buildFittedItems(shipItem, modules);
    resourceState = liveFittingState.buildShipResourceState(0, shipItem, {
      fittedItems,
      skillMap: buildSkillMap(pilotSkills),
      // A pilot with no character has no implants, and an unfitted afterburner
      // must not start counting towards velocity.
      includeActiveImplantModifiers: false,
      assumeActiveShipModules: false,
    });
  } catch (error) {
    const reason = String((error && error.message) || error);
    diagnostics.fallbacks.push({ shipTypeID: hullTypeID, reason });
    return buildHullProfile(hullTypeID, reason);
  }

  const attributes = (resourceState && resourceState.attributes) || {};
  const mass = toFiniteNumber(resourceState.mass, 0) || toFiniteNumber(movement.mass, 0);
  const inertia = toFiniteNumber(resourceState.agility, 0) || toFiniteNumber(movement.inertia, 0);
  const maxVelocity = toFiniteNumber(resourceState.maxVelocity, 0) ||
    toFiniteNumber(movement.maxVelocity, 120);

  // Warp speed is the multiplier times the hull's own base warp speed, both read
  // off the *fitted* map. Reading the multiplier alone is how a hull with a
  // non-unit base warp speed ends up flying at the wrong speed.
  const multiplier = readAttribute(attributes, ATTRIBUTE_WARP_SPEED_MULTIPLIER, 0);
  const baseWarpSpeed = readAttribute(attributes, ATTRIBUTE_BASE_WARP_SPEED, 1);
  const warpSpeedAU = multiplier > 0
    ? multiplier * (baseWarpSpeed > 0 ? baseWarpSpeed : 1)
    : toFiniteNumber(movement.warpSpeedMultiplier, 3);

  const authoredAlign = toFiniteNumber(movement.alignTime, 0);
  const alignTimeSeconds = mass > 0 && inertia > 0
    ? (DESTINY_ALIGN_LOG_DENOMINATOR * mass * inertia) / 1_000_000
    : authoredAlign > 0
      ? authoredAlign
      : 20;

  const holdCapacities = {};
  for (const hold of SPECIAL_HOLD_ATTRIBUTES) {
    const capacity = readAttribute(attributes, hold.attributeID, 0);
    if (capacity > 0) {
      holdCapacities[hold.key] = capacity;
    }
  }
  const fleetHangarM3 = Math.max(
    toFiniteNumber(resourceState.fleetHangarCapacity, 0),
    readAttribute(attributes, ATTRIBUTE_FLEET_HANGAR_CAPACITY, 0),
  );

  diagnostics.builds += 1;
  return {
    typeID: hullTypeID,
    typeName: String(movement.typeName || `type ${hullTypeID}`),
    source: "fitted",
    fallbackReason: null,
    mass,
    inertia,
    maxVelocity: Math.max(1, maxVelocity),
    alignTimeSeconds: Math.max(0.5, alignTimeSeconds),
    warpSpeedAU: Math.max(0.1, warpSpeedAU),
    radius: toFiniteNumber(movement.radius, 50),
    cargoCapacityM3: Math.max(0, toFiniteNumber(resourceState.cargoCapacity, 0)),
    fleetHangarM3: Math.max(0, fleetHangarM3),
    holdCapacities,
  };
}

// The one entry point. `modules` is a doctrine/loadout module list
// (`[{ typeID, quantity }]`) and `pilotSkills` is the actor's derived skill
// closure (`[{ typeID, level }]`).
function resolveFittedProfile({ shipTypeID, modules, pilotSkills } = {}) {
  const key = buildCacheKey(shipTypeID, modules, pilotSkills);
  const cached = profileCache.get(key);
  if (cached) {
    diagnostics.cacheHits += 1;
    return cached;
  }
  const profile = Object.freeze(buildFittedProfile(shipTypeID, modules, pilotSkills));
  profileCache.set(key, profile);
  return profile;
}

// The actor-facing form. An actor names a profile, the profile names a loadout,
// and the loadout carries the fit -- so nothing has to be copied onto the actor
// row for this to work, and an actor spawned before this existed resolves the
// same as one spawned after.
//
// `npcData` is required lazily because it is on this module's own consumers'
// require paths and pulling it in at the top would build a cycle.
function resolveActorLoadout(actor, options = {}) {
  const npcData = options.npcData ||
    require(path.join(__dirname, "../npcData"));
  const profileID = actor && actor.profileID;
  const npcProfile = profileID ? npcData.getNpcProfile(profileID) : null;
  const loadout = npcProfile && npcProfile.loadoutID
    ? npcData.getNpcLoadout(npcProfile.loadoutID)
    : null;
  return { npcProfile, loadout };
}

// The pilot's skill list: the actor's own if it carries one, otherwise the
// doctrine closure the loadout was governed with. Exported because more than
// the fitted profile needs it -- an unobserved miner's yield is computed from
// the same skills, and resolving them a second way is how the two paths drift.
function resolveActorPilotSkills(actor, options = {}) {
  const { loadout } = options.loadout !== undefined
    ? { loadout: options.loadout }
    : resolveActorLoadout(actor, options);
  return (actor && actor.pilotSkills) ||
    (loadout && loadout.governance && loadout.governance.pilotSkills) ||
    [];
}

// The same skills as a Dogma skill map, ready to hand any snapshot builder.
function resolveActorSkillMap(actor, options = {}) {
  return buildSkillMap(resolveActorPilotSkills(actor, options));
}

function resolveActorFittedProfile(actor, options = {}) {
  const { npcProfile, loadout } = resolveActorLoadout(actor, options);
  const shipTypeID = toPositiveInt(actor && actor.shipTypeID, 0) ||
    toPositiveInt(npcProfile && npcProfile.shipTypeID, 0);
  return resolveFittedProfile({
    shipTypeID,
    modules: (loadout && loadout.modules) || [],
    pilotSkills: resolveActorPilotSkills(actor, { ...options, loadout }),
  });
}

// The volume a hauler can move regardless of what it is carrying: the cargo hold
// plus the fleet hangar. Both take anything, which is what makes them the honest
// answer when the cargo is not yet known.
//
// This is deliberately *not* the sum of every hold. A Miasmos has 1,360 m3 of
// general cargo and a 63,000 m3 ore hold, and summing them would tell the economy
// it can move 64,360 m3 of ammunition.
function generalHaulCapacityM3(profile) {
  if (!profile || profile.source !== "fitted") {
    return 0;
  }
  return toFiniteNumber(profile.cargoCapacityM3, 0) +
    toFiniteNumber(profile.fleetHangarM3, 0);
}

// Every place on this hull a shipment can ride, as a list rather than a total.
//
// The distinction matters because a unit cannot be split across two holds: a
// Miasmos with 63,000 m3 of ore hold and 1,360 m3 of cargo carries fewer units of
// a 5,000 m3 item than the 64,360 m3 sum suggests. A total cannot express that
// and a list can, which is the whole reason the planner below exists.
//
// Order is the packing preference: the largest special hold first, then the fleet
// hangar, then cargo. Filling another bay before ordinary cargo is
// what leaves room for a second good on the same trip.
function listHaulHolds(profile) {
  if (!profile || profile.source !== "fitted") {
    return [];
  }
  const special = [];
  for (const hold of SPECIAL_HOLD_ATTRIBUTES) {
    const capacityM3 = toFiniteNumber((profile.holdCapacities || {})[hold.key], 0);
    if (capacityM3 > 0) {
      special.push({ key: hold.key, kind: "special", capacityM3, definition: hold });
    }
  }
  special.sort((left, right) => (
    right.capacityM3 - left.capacityM3 || left.key.localeCompare(right.key)
  ));
  const general = [];
  const fleetHangarM3 = toFiniteNumber(profile.fleetHangarM3, 0);
  if (fleetHangarM3 > 0) {
    general.push({
      key: "fleetHangar",
      kind: "general",
      capacityM3: fleetHangarM3,
      definition: null,
    });
  }
  const cargoCapacityM3 = toFiniteNumber(profile.cargoCapacityM3, 0);
  if (cargoCapacityM3 > 0) {
    general.push({ key: "cargo", kind: "general", capacityM3: cargoCapacityM3, definition: null });
  }
  return [...special, ...general];
}

// The holds this one item may legally ride in, in packing order. A general hold
// takes anything; a special hold is asked of the same registries the live
// inventory asks, and one managed by a subsystem we do not consult (fuel bays,
// for one) answers no rather than being assumed open -- over-stating a hauler is
// the failure that puts a shipment on a ship that cannot hold it.
function listHoldsForType(holds, typeID) {
  const itemTypeID = toPositiveInt(typeID, 0);
  return holds.filter((hold) => (
    hold.kind === "general" ||
    (itemTypeID > 0 && isTypeAllowedInHold(itemTypeID, hold.definition))
  ));
}

// The volume this hauler can move *of this item*: the general capacity, plus
// every special hold the item is legal in. A per-good maximum, and still the
// right answer to "could this ship take any of this at all".
function haulCapacityForTypeM3(profile, typeID) {
  const holds = listHaulHolds(profile);
  if (!profile || !toPositiveInt(typeID, 0)) {
    return generalHaulCapacityM3(profile);
  }
  return listHoldsForType(holds, typeID)
    .reduce((total, hold) => total + hold.capacityM3, 0);
}

// How many whole units of one good this hauler takes in a single trip.
//
// Not `capacity / volume`: each hold is floored separately, because a unit that
// straddles the boundary between the ore hold and the cargo hold does not exist.
// `fillFraction` is the caller's headroom, applied per hold for the same reason.
function maximumUnitsForTypeM3(profile, typeID, unitVolumeM3, options = {}) {
  const volume = Math.max(0.000001, toFiniteNumber(unitVolumeM3, 0));
  const fillFraction = Math.max(0, Math.min(1, toFiniteNumber(options.fillFraction, 1)));
  return listHoldsForType(listHaulHolds(profile), typeID)
    .reduce(
      (units, hold) => units + Math.floor((hold.capacityM3 * fillFraction) / volume),
      0,
    );
}

// A shipment against every hold at once, rather than one good against one total.
//
// `lines` is `[{ typeID, quantity, unitVolumeM3 }]`. Each line is placed into the
// holds it is legal in, largest special first, and whatever will not fit rolls
// into another trip -- so a run that is too big for the ship returns the number
// of trips it takes instead of silently being clamped to one.
//
// `maximumTrips` bounds the answer. A line whose single unit fits nowhere on this
// hull comes back in `unplaced` rather than looping forever, because "this ship
// cannot carry this at all" is a real answer the caller has to be able to act on.
function planManifest(profile, lines, options = {}) {
  const holds = listHaulHolds(profile);
  const fillFraction = Math.max(0, Math.min(1, toFiniteNumber(options.fillFraction, 1)));
  const maximumTrips = Math.max(1, toPositiveInt(options.maximumTrips, 32));
  const remaining = (Array.isArray(lines) ? lines : [])
    .map((line) => ({
      typeID: toPositiveInt(line && line.typeID, 0),
      quantity: Math.max(0, Math.trunc(toFiniteNumber(line && line.quantity, 0))),
      unitVolumeM3: Math.max(0.000001, toFiniteNumber(line && line.unitVolumeM3, 0)),
    }))
    .filter((line) => line.typeID > 0 && line.quantity > 0);

  const holdsByLine = remaining.map((line) => listHoldsForType(holds, line.typeID));
  const trips = [];
  while (remaining.some((line) => line.quantity > 0) && trips.length < maximumTrips) {
    const freeByHold = new Map(
      holds.map((hold) => [hold.key, hold.capacityM3 * fillFraction]),
    );
    const assignments = [];
    let placedUnits = 0;
    for (let index = 0; index < remaining.length; index += 1) {
      const line = remaining[index];
      for (const hold of holdsByLine[index]) {
        if (line.quantity <= 0) break;
        const freeM3 = toFiniteNumber(freeByHold.get(hold.key), 0);
        const units = Math.min(line.quantity, Math.floor(freeM3 / line.unitVolumeM3));
        if (units <= 0) continue;
        const volumeM3 = units * line.unitVolumeM3;
        freeByHold.set(hold.key, freeM3 - volumeM3);
        assignments.push({
          typeID: line.typeID,
          hold: hold.key,
          holdKind: hold.kind,
          quantity: units,
          volumeM3,
        });
        line.quantity -= units;
        placedUnits += units;
      }
    }
    // Nothing moved, so another trip would place nothing either.
    if (placedUnits <= 0) break;
    trips.push({
      assignments,
      volumeM3: assignments.reduce((total, entry) => total + entry.volumeM3, 0),
    });
  }

  const unplaced = remaining
    .filter((line) => line.quantity > 0)
    .map((line) => ({ typeID: line.typeID, quantity: line.quantity }));
  return {
    holds,
    trips,
    tripCount: trips.length,
    unplaced,
    complete: unplaced.length <= 0,
  };
}

function isTypeAllowedInHold(typeID, hold) {
  try {
    if (hold.managedBy === "mining") {
      const miningInventory = require(path.join(
        __dirname,
        "../../../services/mining/miningInventory",
      ));
      return miningInventory.isItemTypeAllowedInHoldFlag(typeID, hold.flagID) === true;
    }
    if (hold.managedBy) {
      return false;
    }
    const specialHolds = require(path.join(
      __dirname,
      "../../../services/inventory/specialShipHoldRegistry",
    ));
    return specialHolds.isSpecialShipHoldItemAllowed(typeID, hold.flagID) === true;
  } catch (error) {
    return false;
  }
}

// The acceleration/cruise/deceleration warp model, which is the same one the
// live space runtime's official warp reference profile uses. It lived in
// `livingUniverseRuntime` and is here now because the route planner needs the
// identical answer -- a route priced by one model and flown by another is a
// route whose estimate is wrong by construction.
//
// Expanding `destiny/simulation/warp.js`: warp factor is `warpSpeedAU / 0.001`,
// acceleration is `factor / 1000` floored at 0.001, deceleration is
// `factor / 3000` floored at 0.001 and capped at 2.0. Those reduce to exactly the
// two constants below.
const WARP_DROPOUT_SPEED_MAX_MS = 100;

function estimateWarpDurationMs(distanceMeters, movement) {
  const totalDistance = Math.max(0, toFiniteNumber(distanceMeters, 0));
  const warpSpeedAU = Math.max(0.1, toFiniteNumber(movement && movement.warpSpeedAU, 3));
  const maxVelocity = Math.max(1, toFiniteNumber(movement && movement.maxVelocity, 120));
  const dropoutSpeedMs = Math.max(Math.min(maxVelocity / 2, WARP_DROPOUT_SPEED_MAX_MS), 1);
  const kAccel = warpSpeedAU;
  const kDecel = Math.min(warpSpeedAU / 3, 2);
  let maxWarpSpeedMs = warpSpeedAU * ONE_AU_IN_METERS;
  let accelDistance = maxWarpSpeedMs / kAccel;
  let decelDistance = maxWarpSpeedMs / kDecel;
  const minimumDistance = accelDistance + decelDistance;
  let cruiseTimeSeconds = 0;
  if (minimumDistance > totalDistance) {
    maxWarpSpeedMs = (totalDistance * kAccel * kDecel) /
      Math.max(kAccel + kDecel, 0.001);
    accelDistance = maxWarpSpeedMs / kAccel;
    decelDistance = maxWarpSpeedMs / kDecel;
  } else {
    cruiseTimeSeconds = Math.max(0, totalDistance - accelDistance - decelDistance) /
      maxWarpSpeedMs;
  }
  const accelTimeSeconds = Math.log(Math.max(maxWarpSpeedMs / kAccel, 1)) / kAccel;
  const decelTimeSeconds = Math.log(Math.max(maxWarpSpeedMs / dropoutSpeedMs, 1)) / kDecel;
  return Math.max(1_000, Math.ceil(
    (accelTimeSeconds + cruiseTimeSeconds + decelTimeSeconds) * 1_000,
  ));
}

// What one gate-to-gate jump costs this hull: align, warp the typical in-system
// distance, and cross the gate.
//
// The distance is an average. This is the fallback path now:
// `livingEconomyRouteGeometry` resolves a route's real gate-to-gate legs and the
// route planner prices those when it has them, so this answers only for a route
// whose geometry could not be resolved or when
// `livingUniverseRouteGateGeometryEnabled` is off.
function estimateJumpSeconds(profile, options = {}) {
  const typicalWarpAU = Math.max(1, toFiniteNumber(options.typicalWarpAU, 20));
  const gateCrossingSeconds = Math.max(0, toFiniteNumber(options.gateCrossingSeconds, 18));
  const alignSeconds = Math.max(0.5, toFiniteNumber(profile && profile.alignTimeSeconds, 20));
  const warpSeconds = estimateWarpDurationMs(
    typicalWarpAU * ONE_AU_IN_METERS,
    profile,
  ) / 1_000;
  return alignSeconds + warpSeconds + gateCrossingSeconds;
}

function clearFittedProfileCache() {
  profileCache.clear();
  diagnostics.builds = 0;
  diagnostics.cacheHits = 0;
  diagnostics.fallbacks = [];
}

function getFittedProfileDiagnostics() {
  return {
    builds: diagnostics.builds,
    cacheHits: diagnostics.cacheHits,
    cachedProfiles: profileCache.size,
    fallbacks: [...diagnostics.fallbacks],
  };
}

module.exports = {
  DESTINY_ALIGN_LOG_DENOMINATOR,
  SPECIAL_HOLD_ATTRIBUTES,
  WARP_DROPOUT_SPEED_MAX_MS,
  estimateWarpDurationMs,
  estimateJumpSeconds,
  buildFittedItems,
  buildSkillMap,
  resolveFittedProfile,
  resolveActorFittedProfile,
  resolveActorPilotSkills,
  resolveActorSkillMap,
  generalHaulCapacityM3,
  haulCapacityForTypeM3,
  listHaulHolds,
  maximumUnitsForTypeM3,
  planManifest,
  clearFittedProfileCache,
  getFittedProfileDiagnostics,
};
