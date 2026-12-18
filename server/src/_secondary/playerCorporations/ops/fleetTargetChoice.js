"use strict";

// What each hull of a corp op fleet shoots (dynamicCorp; not from LU).
//
// The alliance AI's fleet supervisor (lib/vendor/lu/_secondary/allianceAi/
// allianceFcFleet.js) calls one primary and gives every line hull that one
// target, every brawler its wing's target, every tackler its claim. Two small
// hooks there ask this module, through the fleet record the op builds
// (lib/lu/playerCorpCombatSquads.js):
//
// - `preferInTier`: when the commander picks a primary, within a tier of the
//   existing order (back line, brawlers, commander) the target more of the
//   fleet can apply damage to now (sum of estimates), then in reach, then
//   nearest. The CEO's call is applied after it and always wins.
// - `planHullTargets`: each pass, the hulls that should shoot something other
//   than their default target (the call, their wing's target): a hull that
//   applies badly to its default takes the secondary when it applies well
//   there, else the valid foe it applies best to; it keeps a target while it
//   is still good enough (hysteresis); at least half of the hulls that can
//   apply to a target stay on it; and a dedicated EWAR hull (jammers, damps,
//   disruptors, no guns) is spread over the most dangerous foes no fleet mate
//   is already disrupting.
//
// Tacklers keep their claims, logi and the commander keep the call: they are
// never planned here. A hull held by a direct CEO order is not in the fleet,
// so the supervisor never orders it at all.

const { BRAWLER_WING_LEASH_METERS, resolveWingLeaderID } = require("../../allianceAi/fleetBrawlerWings");
const { targetTiers } = require("../../allianceAi/allianceFcFleet").external;
const { rosterRoleOf } = require("../../allianceAi/fleetRoster");
const {
  estimateApplication,
  profileFromSnapshots,
  reachOf,
  targetFacts,
} = require("./weaponApplication");

// Below this a hull applies badly to a target.
const POOR_APPLICATION = 0.35;
// Below this a hull cannot apply to a target at all (focus rule).
const CAN_APPLY = 0.05;
// A hull keeps its current target unless the alternative is this much better,
// and goes back to its default only once that is this far above poor.
const STICKY_MARGIN = 0.2;
// Sums of estimates closer than this (a quarter of one hull's worth) are a tie
// for the primary choice, broken by reach and distance.
const SUM_BUCKET = 0.25;
// A hull's weapons are read again after this long (ammo may have changed).
// A hull with nothing readable (no charge loaded yet, drones only) is retried
// after 5 s, then 10, 20, 40, and every 60 s after that, until it is readable.
const PROFILE_REFRESH_MS = 30_000;
const EMPTY_PROFILE_RETRY_MS = 5_000;
const EMPTY_PROFILE_RETRY_MAX_MS = 60_000;
// EWAR that stops a foe shooting: a hull fitted with these and no weapons is
// a dedicated EWAR hull. Webs, scramblers, painters and neuts stay on the
// hull's ordinary target (they help kill it).
const DISRUPTION_FAMILIES = new Set(["ecmJammer", "sensorDampener", "trackingDisruptor", "guidanceDisruptor"]);
// How far from its wing leader (else its commander) a hull that flies to its
// target may go after a foe of its own: the brawler wings' own target leash.
const LEASH_METERS = BRAWLER_WING_LEASH_METERS;
const HULL_SIZE_RANK = Object.freeze({ frigate: 1, destroyer: 2, cruiser: 3, battlecruiser: 4, battleship: 5, capital: 6 });

function toID(value) {
  const id = Math.trunc(Number(value) || 0);
  return id > 0 ? id : 0;
}

function roleIn(fleetRecord, entityID) {
  return rosterRoleOf(fleetRecord && fleetRecord.roster, entityID);
}

function closesOn(station) {
  return station === "melee" || station === "tackle";
}

// ---- pure decisions ----

/**
 * Candidates sorted by sum of estimates (bucketed), then in reach, then
 * nearest, then entity ID. sumOf(id) -> number, distanceOf(id) -> meters.
 */
function rankCandidates(candidateIDs, { sumOf, distanceOf, reachMeters = Infinity }) {
  const rows = candidateIDs.map((entityID) => {
    const distance = Number(distanceOf(entityID));
    return {
      entityID,
      bucket: Math.floor((Number(sumOf(entityID)) || 0) / SUM_BUCKET + 1e-9),
      reachable: distance <= reachMeters ? 1 : 0,
      distance: Number.isFinite(distance) ? distance : Infinity,
    };
  });
  rows.sort((a, b) => (b.bucket - a.bucket) || (b.reachable - a.reachable) || (a.distance - b.distance) || (a.entityID - b.entityID));
  return rows.map((row) => row.entityID);
}

/**
 * The tier's pick when the fleet's estimates say something: 0 when no hull
 * has a readable fit or nobody can apply to anything in the tier, so the
 * supervisor's own pick (in reach, nearest) stands.
 */
function preferInTier(candidateIDs, { sumOf, distanceOf, reachMeters }) {
  if (candidateIDs.length === 0) return 0;
  const sums = new Map(candidateIDs.map((entityID) => [entityID, Number(sumOf(entityID)) || 0]));
  if (!candidateIDs.some((entityID) => sums.get(entityID) >= SUM_BUCKET)) return 0;
  return rankCandidates(candidateIDs, { sumOf: (entityID) => sums.get(entityID), distanceOf, reachMeters })[0] || 0;
}

/**
 * The per-hull plan, pure.
 *
 * hulls: [{ entityID, kind: "damage" | "ewar" | "unknown", defaultID }]
 *   ("unknown": no readable fit; never moved, counted as staying on its
 *   default by the focus rule).
 * primaryID, secondaryID: the fleet's calls this pass (secondaryID may be 0).
 * calledPrimaryID, calledSecondaryID: the CEO's calls (0 when none). A hull
 *   whose default is the CEO's primary and that can apply to it at all
 *   (CAN_APPLY) always shoots it.
 * freeFoeIDs: foes a hull may pick on its own (alive, rules of engagement
 *   allow them), in danger order (most dangerous first).
 * isValid(foeID): alive and still the op's to fight (a call, or a free foe).
 * estimate(entityID, foeID) -> [0,1] | null (null: the hull's fit is unknown).
 * distance(entityID, foeID) -> meters.
 * leash(entityID, foeID) -> true when the hull may go after that foe on its
 *   own (a hull that flies to its target stays near its wing or commander).
 * ewarReach(entityID, foeID) -> true when the hull's EWAR can be on it.
 * previous: Map(entityID -> the target it picked for itself last pass; a hull
 *   on its default has no entry).
 *
 * Returns Map(entityID -> targetID) for every planned hull (its default
 * included); only entries that differ from the default change an order.
 */
function planTargets({
  hulls = [],
  primaryID = 0,
  secondaryID = 0,
  calledPrimaryID = 0,
  calledSecondaryID = 0,
  freeFoeIDs = [],
  isValid = () => false,
  estimate = () => null,
  distance = () => Infinity,
  leash = () => true,
  ewarReach = () => true,
  previous = new Map(),
}) {
  const chosen = new Map();
  const est = (entityID, foeID) => (foeID ? estimate(entityID, foeID) : 0) || 0;
  const mayChase = (entityID, foeID) => foeID === toID(calledSecondaryID) || leash(entityID, foeID);
  const unknown = new Set(hulls.filter((hull) => hull.kind === "unknown").map((hull) => hull.entityID));

  const damage = hulls.filter((hull) => hull.kind === "damage").sort((a, b) => a.entityID - b.entityID);
  for (const hull of damage) {
    const { entityID } = hull;
    const defaultID = toID(hull.defaultID);
    if (defaultID && estimate(entityID, defaultID) === null) {
      unknown.add(entityID);
      continue;
    }
    const onDefault = est(entityID, defaultID);
    // The CEO's primary binds every hull that can hit it at all.
    if (defaultID && defaultID === toID(calledPrimaryID) && onDefault >= CAN_APPLY) {
      chosen.set(entityID, defaultID);
      continue;
    }
    // The best target of its own: the secondary when it applies well there,
    // else the free foe it applies best to (nearest on a tie).
    let alternative = 0;
    if (secondaryID && secondaryID !== defaultID && isValid(secondaryID) && mayChase(entityID, secondaryID) &&
        est(entityID, secondaryID) >= POOR_APPLICATION) {
      alternative = secondaryID;
    } else {
      let bestEstimate = 0;
      let bestDistance = Infinity;
      for (const foeID of freeFoeIDs) {
        if (foeID === defaultID || !leash(entityID, foeID)) continue;
        const value = est(entityID, foeID);
        const gap = distance(entityID, foeID);
        if (value > bestEstimate || (alternative && value === bestEstimate && gap < bestDistance)) {
          alternative = foeID;
          bestEstimate = value;
          bestDistance = gap;
        }
      }
    }
    // Held only while the hull can still hit it: a hull whose own pick fell
    // below CAN_APPLY drops it and is decided as a hull on its default.
    const prev = toID(previous.get(entityID));
    const held = prev && prev !== defaultID && isValid(prev) && mayChase(entityID, prev) &&
      est(entityID, prev) >= CAN_APPLY ? prev : 0;
    if (held) {
      // Off its default: back only once the default is clearly usable again,
      // or clearly better than what it holds; to another target of its own
      // only when that is clearly better.
      const onHeld = est(entityID, held);
      if (defaultID && (onDefault >= POOR_APPLICATION + STICKY_MARGIN || onDefault >= onHeld + STICKY_MARGIN)) {
        chosen.set(entityID, defaultID);
      } else if (alternative && alternative !== held && est(entityID, alternative) >= onHeld + STICKY_MARGIN) {
        chosen.set(entityID, alternative);
      } else {
        chosen.set(entityID, held);
      }
      continue;
    }
    // On its default: leave it only when it applies badly there and the
    // alternative is clearly better (anything at all when it cannot hit the
    // default).
    if (defaultID && onDefault >= POOR_APPLICATION) {
      chosen.set(entityID, defaultID);
      continue;
    }
    const need = onDefault < CAN_APPLY ? 0 : onDefault + STICKY_MARGIN;
    const onAlternative = est(entityID, alternative);
    chosen.set(entityID, alternative && onAlternative > 0 && onAlternative >= need ? alternative : defaultID);
  }

  // Focus: of the hulls that can apply to a default target, at least half
  // stay on it. The ones that apply best to it go back first.
  // A hull with an unknown fit stays on its default, so it counts as staying.
  const groups = new Map();
  for (const hull of hulls) {
    const defaultID = toID(hull.defaultID);
    if (!defaultID) continue;
    const isUnknown = unknown.has(hull.entityID);
    if (!isUnknown && (hull.kind !== "damage" || !chosen.has(hull.entityID))) continue;
    if (!isUnknown && est(hull.entityID, defaultID) < CAN_APPLY) continue;
    if (!groups.has(defaultID)) groups.set(defaultID, []);
    groups.get(defaultID).push({ entityID: hull.entityID, isUnknown });
  }
  for (const [defaultID, entries] of groups) {
    const need = Math.ceil(entries.length / 2);
    let staying = entries.filter((entry) => entry.isUnknown || chosen.get(entry.entityID) === defaultID).length;
    const members = entries.filter((entry) => !entry.isUnknown).map((entry) => entry.entityID);
    const away = members
      .filter((entityID) => chosen.get(entityID) !== defaultID)
      .sort((a, b) => (est(b, defaultID) - est(a, defaultID)) || (a - b));
    for (const entityID of away) {
      if (staying >= need) break;
      chosen.set(entityID, defaultID);
      staying += 1;
    }
  }

  // EWAR: each disruptor hull on its own most dangerous foe, not the primary
  // while another is left, not one a fleet mate already disrupts.
  const ewar = hulls.filter((hull) => hull.kind === "ewar").sort((a, b) => a.entityID - b.entityID);
  const taken = new Set();
  const pending = [];
  for (const hull of ewar) {
    const prev = toID(previous.get(hull.entityID));
    if (prev && prev !== primaryID && !taken.has(prev) && isValid(prev) && ewarReach(hull.entityID, prev)) {
      chosen.set(hull.entityID, prev);
      taken.add(prev);
    } else {
      pending.push(hull);
    }
  }
  for (const hull of pending) {
    const pick = freeFoeIDs.find((foeID) => foeID !== primaryID && !taken.has(foeID) && ewarReach(hull.entityID, foeID)) || 0;
    if (pick) taken.add(pick);
    chosen.set(hull.entityID, pick || toID(hull.defaultID));
  }
  return chosen;
}

// ---- the op's adapter: reads the grid, keeps the caches ----

/**
 * deps:
 *   equipment() -> the EveJS server's npcEquipment (lazy; throws or null: no
 *     estimates, and the fleet flies as before).
 *   now() -> ms.
 */
function createFleetTargeting(deps = {}) {
  const resolveEquipment = typeof deps.equipment === "function" ? deps.equipment : () => null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  // A fit cache: entityID -> { weapons, reach, disruptor, ewarRange,
  // readAtMs, emptyReads }. Each op fleet has its own (hooksFor), so one
  // fleet's pass never evicts another's hulls; this one serves direct calls.
  const sharedFits = new Map();

  function readFit(entity) {
    let equipment = null;
    try {
      equipment = resolveEquipment();
    } catch (_error) {
      equipment = null;
    }
    const fit = { weapons: [], reach: 0, disruptor: false, ewarRange: 0 };
    if (!equipment || !entity) return fit;
    try {
      const snapshots = (equipment.getNpcWeaponModules(entity) || [])
        .map((moduleItem) => equipment.buildNpcWeaponModuleSnapshot(entity, moduleItem));
      fit.weapons = profileFromSnapshots(snapshots);
      fit.reach = reachOf(fit.weapons);
    } catch (_error) {
      fit.weapons = [];
    }
    try {
      for (const entry of equipment.getNpcHostileModules(entity) || []) {
        const family = String(entry && entry.definition && entry.definition.family || "");
        if (!DISRUPTION_FAMILIES.has(family)) continue;
        fit.disruptor = true;
        const range = Number(equipment.estimateNpcHostileEffectiveRange(entity, entry.moduleItem)) || 0;
        if (range > 0 && (fit.ewarRange === 0 || range < fit.ewarRange)) fit.ewarRange = range;
      }
    } catch (_error) {
      fit.disruptor = false;
    }
    return fit;
  }

  // How long an unreadable fit is kept before it is read again.
  function emptyRetryMs(emptyReads) {
    return Math.min(EMPTY_PROFILE_RETRY_MAX_MS, EMPTY_PROFILE_RETRY_MS * (2 ** Math.max(0, emptyReads - 1)));
  }

  // A hull's fit, read at most every PROFILE_REFRESH_MS (backing off while
  // there is nothing to read).
  function fitOf(fits, scene, entityID) {
    const nowMs = now();
    const cached = fits.get(entityID);
    if (cached) {
      const age = nowMs - cached.readAtMs;
      const stale = cached.weapons.length === 0 && !cached.disruptor
        ? age >= emptyRetryMs(cached.emptyReads)
        : age >= PROFILE_REFRESH_MS;
      if (!stale) return cached;
    }
    const read = readFit(scene.getEntityByID(entityID));
    const empty = read.weapons.length === 0 && !read.disruptor;
    const emptyReads = empty ? ((cached && cached.emptyReads) || 0) + 1 : 0;
    const fit = { ...read, readAtMs: nowMs, emptyReads };
    fits.set(entityID, fit);
    return fit;
  }

  // Drops the fleet's hulls that are no longer in it.
  function forget(fits, liveIDs) {
    for (const entityID of [...fits.keys()]) if (!liveIDs.has(entityID)) fits.delete(entityID);
  }

  function estimateFor(fits, scene, entityID, foeID, closes) {
    const fit = fitOf(fits, scene, entityID);
    if (fit.weapons.length === 0) return null;
    const shooter = scene.getEntityByID(entityID);
    const target = scene.getEntityByID(foeID);
    if (!shooter || !target) return 0;
    return estimateApplication(fit.weapons, targetFacts(shooter, target), { closes });
  }

  function surfaceDistance(scene, fromID, toIDValue) {
    const from = scene.getEntityByID(fromID);
    const to = scene.getEntityByID(toIDValue);
    return from && to ? targetFacts(from, to).distance : Infinity;
  }

  function liveIDs(scene, ids) {
    return (ids || []).map(toID).filter((entityID) => entityID && scene.getEntityByID(entityID));
  }

  function centroid(scene, ids) {
    let x = 0;
    let y = 0;
    let z = 0;
    let n = 0;
    for (const entityID of ids) {
      const entity = scene.getEntityByID(entityID);
      if (!entity || !entity.position) continue;
      x += Number(entity.position.x) || 0;
      y += Number(entity.position.y) || 0;
      z += Number(entity.position.z) || 0;
      n += 1;
    }
    return n > 0 ? { x: x / n, y: y / n, z: z / n } : null;
  }

  function pointDistance(scene, point, entityID) {
    const entity = scene.getEntityByID(entityID);
    if (!point || !entity || !entity.position) return Infinity;
    return Math.hypot(
      (Number(entity.position.x) || 0) - point.x,
      (Number(entity.position.y) || 0) - point.y,
      (Number(entity.position.z) || 0) - point.z,
    );
  }

  // The fleet's own hulls on the grid, less any its op let go for now (an
  // escaping hull, `fleet.isAway`, lib/ops/hullEscape).
  function fleetIDs(scene, fleet) {
    const away = typeof fleet.isAway === "function" ? fleet.isAway : () => false;
    return liveIDs(scene, fleet.memberEntityIDs).filter((entityID) => away(entityID) !== true);
  }

  // The fleet's damage dealers: every live member but tacklers and logi,
  // with whether it closes on its target.
  function shooters(scene, fleet) {
    return fleetIDs(scene, fleet)
      .map((entityID) => {
        const role = entityID === toID(fleet.fcEntityID) ? "commander" : roleIn(fleet, entityID);
        return { entityID, role, closes: role === "brawler" };
      })
      .filter((hull) => hull.role !== "tackle" && hull.role !== "logi");
  }

  // Sum over the fleet of how well each hull applies to a foe; null when no
  // hull has a readable fit.
  // estimateOf(entityID, foeID, closes) -> [0,1] | null.
  function applicationSum(estimateOf, hulls, foeID) {
    let sum = 0;
    let known = false;
    for (const hull of hulls) {
      const value = estimateOf(hull.entityID, foeID, hull.closes);
      if (value === null) continue;
      known = true;
      sum += value;
    }
    return known ? sum : null;
  }

  // estimateFor, remembered for one pass (a hull's closing stance does not
  // change within it), so a pair is scored once however often it is asked.
  function passEstimates(fits, scene) {
    const memo = new Map();
    return (entityID, foeID, closes) => {
      const key = `${entityID}:${foeID}`;
      if (!memo.has(key)) memo.set(key, estimateFor(fits, scene, entityID, foeID, closes));
      return memo.get(key);
    };
  }

  /**
   * The two hooks for one op fleet. context() -> { calls: { primaryID,
   * secondaryID }, allowed(foeID) -> rules of engagement allow it, sizeOf(foeID)
   * -> hull size word }, read every pass.
   */
  function hooksFor(context) {
    // entityID -> the target it picked for itself last pass (no entry while
    // it is on its default, so an old default is never held).
    const previous = new Map();
    // This fleet's own fit cache.
    const fits = new Map();
    const last = { secondaryID: 0, scene: null };

    function preferInTierHook(scene, tier, { from, reachMeters, fleet }) {
      const hulls = shooters(scene, fleet);
      if (hulls.length === 0) return 0;
      // Only a foe the rules of engagement allow, or one the CEO called.
      const ctx = context() || {};
      const calls = ctx.calls || {};
      const allowed = typeof ctx.allowed === "function" ? ctx.allowed : () => true;
      const calledIDs = new Set([toID(calls.primaryID), toID(calls.secondaryID)].filter(Boolean));
      const candidates = liveIDs(scene, tier).filter((foeID) => calledIDs.has(foeID) || allowed(foeID));
      const estimateOf = passEstimates(fits, scene);
      return preferInTier(candidates, {
        sumOf: (foeID) => applicationSum(estimateOf, hulls, foeID) || 0,
        distanceOf: (foeID) => pointDistance(scene, from, foeID),
        reachMeters: Number(reachMeters) > 0 ? Number(reachMeters) : Infinity,
      });
    }

    function planHook(scene, { fleet, enemy, primaryID, stationOf, defaultTargetOf }) {
      const ctx = context() || {};
      const estimateOf = passEstimates(fits, scene);
      const calls = ctx.calls || {};
      const allowed = typeof ctx.allowed === "function" ? ctx.allowed : () => true;
      const sizeOf = typeof ctx.sizeOf === "function" ? ctx.sizeOf : () => null;
      const members = new Set(fleetIDs(scene, fleet));
      forget(fits, members);
      for (const entityID of [...previous.keys()]) if (!members.has(entityID)) previous.delete(entityID);

      const primary = toID(primaryID);
      const enemyIDs = new Set(liveIDs(scene, enemy && enemy.memberEntityIDs));
      if (toID(enemy && enemy.fcEntityID) && scene.getEntityByID(enemy.fcEntityID)) enemyIDs.add(toID(enemy.fcEntityID));
      const calledSecondary = toID(calls.secondaryID) && enemyIDs.has(toID(calls.secondaryID)) ? toID(calls.secondaryID) : 0;
      const calledPrimary = toID(calls.primaryID) && toID(calls.primaryID) === primary ? primary : 0;
      const freeIDs = [...enemyIDs].filter((foeID) => allowed(foeID));
      const isValid = (foeID) => enemyIDs.has(foeID) &&
        (foeID === primary || foeID === calledSecondary || allowed(foeID));

      // Danger order: the supervisor's tiers (back line first), then the
      // bigger hull, then nearest the fleet.
      const center = (fleet.line && fleet.line.lineCenter) || centroid(scene, [...members]);
      const tierIndex = new Map();
      targetTiers(scene, enemy).forEach((tier, index) => tier.forEach((entityID) => tierIndex.set(entityID, index)));
      const danger = freeIDs
        .map((foeID) => ({
          foeID,
          tier: tierIndex.has(foeID) ? tierIndex.get(foeID) : 9,
          size: HULL_SIZE_RANK[sizeOf(foeID)] || 0,
          distance: pointDistance(scene, center, foeID),
        }))
        .sort((a, b) => (a.tier - b.tier) || (b.size - a.size) || (a.distance - b.distance) || (a.foeID - b.foeID))
        .map((row) => row.foeID);

      // The secondary: the CEO's, else the next best by the primary's order.
      const hulls = [];
      const stations = new Map();
      for (const entityID of members) {
        if (entityID === toID(fleet.fcEntityID)) continue;
        const station = stationOf(entityID);
        const role = roleIn(fleet, entityID);
        if (station === "tackle" || role === "logi") continue;
        const fit = fitOf(fits, scene, entityID);
        const kind = fit.weapons.length > 0 ? "damage" : fit.disruptor ? "ewar" : "unknown";
        stations.set(entityID, station);
        hulls.push({ entityID, kind, defaultID: toID(defaultTargetOf(entityID)), closes: closesOn(station) });
      }
      let secondary = calledSecondary;
      if (!secondary) {
        const shootersNow = hulls.filter((hull) => hull.kind === "damage");
        const reach = Number(fleet.engagementRangeMeters) > 0 ? Number(fleet.engagementRangeMeters) : Infinity;
        for (const tier of targetTiers(scene, enemy)) {
          const candidates = tier.filter((foeID) => foeID !== primary && allowed(foeID));
          if (candidates.length === 0) continue;
          secondary = rankCandidates(candidates, {
            sumOf: (foeID) => applicationSum(estimateOf, shootersNow, foeID) || 0,
            distanceOf: (foeID) => pointDistance(scene, center, foeID),
            reachMeters: reach,
          })[0] || 0;
          if (secondary) break;
        }
      }
      last.secondaryID = secondary;
      last.scene = scene;

      const closes = (entityID) => closesOn(stations.get(entityID));
      // A hull that flies to its target stays within the leash of its wing
      // leader, else its commander; one holding a station is scored where it
      // stands and needs none.
      const fcEntity = scene.getEntityByID(toID(fleet.fcEntityID));
      const roster = fleet.roster || {};
      const leashFrom = (entityID) => {
        const wingIndex = roster.wingIndexByEntityID ? roster.wingIndexByEntityID[entityID] : undefined;
        const wing = wingIndex !== undefined && Array.isArray(roster.wings) ? roster.wings[wingIndex] : null;
        const leaderID = wing ? resolveWingLeaderID(scene, wing.memberIDs) : 0;
        const leader = leaderID ? scene.getEntityByID(leaderID) : null;
        return (leader && leader.position) || (fcEntity && fcEntity.position) || null;
      };
      const leash = (entityID, foeID) => !closes(entityID) || pointDistance(scene, leashFrom(entityID), foeID) <= LEASH_METERS;
      const chosen = planTargets({
        hulls,
        primaryID: primary,
        secondaryID: secondary,
        calledPrimaryID: calledPrimary,
        calledSecondaryID: calledSecondary,
        freeFoeIDs: danger,
        isValid,
        estimate: (entityID, foeID) => estimateOf(entityID, foeID, closes(entityID)),
        distance: (entityID, foeID) => surfaceDistance(scene, entityID, foeID),
        leash,
        // EWAR on a foe within the module's range of where the hull keeps
        // (its station, where it stands now; for a hull that flies to its
        // target, the leash and then the module's range once there).
        ewarReach: (entityID, foeID) => {
          if (closes(entityID)) return leash(entityID, foeID);
          const range = fitOf(fits, scene, entityID).ewarRange;
          return range > 0 && surfaceDistance(scene, entityID, foeID) <= range;
        },
        previous,
      });
      const out = {};
      for (const hull of hulls) {
        const targetID = chosen.get(hull.entityID);
        if (targetID && targetID !== hull.defaultID) {
          previous.set(hull.entityID, targetID);
          out[hull.entityID] = targetID;
        } else {
          previous.delete(hull.entityID);
        }
      }
      return out;
    }

    return {
      preferInTier: preferInTierHook,
      planHullTargets: planHook,
      // Only while that foe is still on the grid (the cache is refreshed only
      // while the fleet is engaged).
      secondaryID: () => (last.scene && last.scene.getEntityByID(last.secondaryID) ? last.secondaryID : 0),
    };
  }

  return {
    hooksFor,
    fitOf: (scene, entityID) => fitOf(sharedFits, scene, entityID),
    estimateFor: (scene, entityID, foeID, closes) => estimateFor(sharedFits, scene, entityID, foeID, closes),
  };
}

module.exports = {
  CAN_APPLY,
  DISRUPTION_FAMILIES,
  EMPTY_PROFILE_RETRY_MAX_MS,
  EMPTY_PROFILE_RETRY_MS,
  LEASH_METERS,
  POOR_APPLICATION,
  PROFILE_REFRESH_MS,
  STICKY_MARGIN,
  SUM_BUCKET,
  createFleetTargeting,
  planTargets,
  preferInTier,
  rankCandidates,
};
