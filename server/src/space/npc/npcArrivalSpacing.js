"use strict";

// Pending arrivals share the scene, including warps that have not landed yet.
// Weak ownership lets unloading a scene release all its reservations.
const reservations = new WeakMap();
const CLEARANCE = 200;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const radius = entity => Math.max(0, Number(entity?.radius) || 0);

function reserveArrivalPoints(scope, ships, desired, now, options = {}) {
  if (!ships.length) return [];
  let pending = reservations.get(scope);
  if (!pending) { pending = new Map(); reservations.set(scope, pending); }
  for (const [id, entry] of pending) if (entry.until <= now || entry.at > now) pending.delete(id);
  const ownIDs = new Set(ships.map(s => s.itemID));
  const occupied = [...pending].filter(([id]) => !ownIDs.has(id)).map(([, entry]) => entry);
  for (const entity of scope.dynamicEntities?.values() || []) {
    // A hull in warp proper (EveJS 261028: mode WARP past its align) holds no point; one still aligning does.
    const inWarp = entity.mode === "WARP" && Number(entity.effectStamp) >= 0;
    if (!ownIDs.has(entity.itemID) && entity.kind === "ship" && entity.position && !inWarp) {
      occupied.push({ position: entity.position, radius: radius(entity) });
    }
  }
  for (const anchor of scope.staticEntities || (scope.position ? [scope] : [])) {
    if (anchor.position && radius(anchor) > 0 &&
        (anchor === scope || anchor.kind === "station" || anchor.kind === "stargate" || anchor.stationID)) {
      // Authored docking ports may be inside a model's coarse bounding sphere.
      // Keep their existing clearance instead of treating that sphere as a wall.
      const clearanceRadius = options.preserveAnchorClearance
        ? Math.max(0, Math.min(radius(anchor), ...desired.map((p, i) =>
          distance(p, anchor.position) - radius(ships[i]) - CLEARANCE - 1)))
        : radius(anchor);
      occupied.push({ position: anchor.position, radius: clearanceRadius });
    }
  }
  // Retain the formation's shape, enlarging it only when the hulls require it.
  const origin = desired[0];
  let scale = 1;
  let coincident = false;
  const hullSpacing = 2 * Math.max(...ships.map(radius)) + CLEARANCE + 1;
  for (let i = 0; i < ships.length; i++) for (let j = 0; j < i; j++) {
    const gap = distance(desired[i], desired[j]);
    if (gap === 0) coincident = true;
    if (gap > 0) scale = Math.max(scale, (radius(ships[i]) + radius(ships[j]) + CLEARANCE + 1) / gap);
  }
  const points = desired.map((p, i) => coincident ? {
    x: origin.x, y: origin.y + i * hullSpacing, z: origin.z,
  } : ({
    x: origin.x + (p.x - origin.x) * scale,
    y: origin.y + (p.y - origin.y) * scale,
    z: origin.z + (p.z - origin.z) * scale,
  }));
  const step = Math.max(2000, ...points.map((p, i) => 2 * (distance(p, origin) + radius(ships[i])) + CLEARANCE));
  // A translated gang stays together. Try the original point first, then a
  // bounded square spiral; crowded gates cost approach distance, never overlap.
  for (let attempt = 0; attempt < 256; attempt++) {
    const ring = Math.ceil((Math.sqrt(attempt + 1) - 1) / 2);
    const side = Math.max(1, ring * 2), index = attempt - (2 * ring - 1) ** 2;
    const edge = Math.floor(index / side), along = index % side;
    const y = attempt === 0 ? 0 : [ring, ring - along, -ring, -ring + along][edge];
    const z = attempt === 0 ? 0 : [-ring + along, ring, ring - along, -ring][edge];
    const candidate = points.map(p => ({ x: p.x, y: p.y + y * step, z: p.z + z * step }));
    if (candidate.some((p, i) => occupied.some(o => distance(p, o.position) < radius(ships[i]) + o.radius + CLEARANCE))) continue;
    candidate.forEach((position, i) => pending.set(ships[i].itemID,
      { position, radius: radius(ships[i]), at: now, until: now + 120000 }));
    return candidate;
  }
  throw new Error("NPC_ARRIVAL_SPACE_EXHAUSTED");
}

module.exports = { reserveArrivalPoints };
