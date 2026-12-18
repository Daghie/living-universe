"use strict";

// Test-tree staging helper for `/population stage ... celestial` (Gridcheck E4/E5/E6): a staged LU
// flight is normally parked AT the gate it leaves by, where the escape ladder correctly jumps, so a
// "shot in open space" check is never valid. This picks a point beside a planet, belt or moon that is
// far from every stargate and station and from every other NPC, so the flight sits landed in open
// space. Pure geometry over the scene's static entities and a list of other ships; no engine calls
// (the caller teleports). No gameplay path uses it.

const MIN_GATE_METERS = 20_000;
const MIN_STATION_METERS = 15_000;
const SOLE_NPC_METERS = 10_000;
const BESIDE_METERS = 20_000;        // from the celestial's surface
const KIND_ORDER = ["planet", "asteroidBelt", "moon"];

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function nearest(entities, point) {
  let best = null;
  for (const entity of entities) {
    if (!entity || !entity.position) continue;
    const meters = distance(entity.position, point);
    if (!best || meters < best.meters) best = { itemID: entity.itemID, meters };
  }
  return best;
}

// staticEntities: the scene's static list; otherShips: positions of every other NPC ship in the scene
// ({ position }). Returns { point, anchorID, anchorKind, nearestGate, nearestStation } or null.
function pickCelestialPoint(staticEntities, otherShips = [], options = {}) {
  const minGate = options.minGateMeters || MIN_GATE_METERS;
  const minStation = options.minStationMeters || MIN_STATION_METERS;
  const soleNpc = options.soleNpcMeters || SOLE_NPC_METERS;
  const gates = staticEntities.filter((entity) => entity.kind === "stargate" && entity.position);
  const stations = staticEntities.filter((entity) => entity.kind === "station" && entity.position);
  const candidates = [];
  for (const kind of KIND_ORDER) {
    for (const entity of staticEntities) {
      if (entity.kind === kind && entity.position) candidates.push(entity);
    }
  }
  const directions = [{ x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }];
  for (const celestial of candidates) {
    const reach = (Number(celestial.radius) || 0) + BESIDE_METERS;
    for (const direction of directions) {
      const point = { x: celestial.position.x + direction.x * reach, y: celestial.position.y + direction.y * reach,
        z: celestial.position.z + direction.z * reach };
      const nearestGate = nearest(gates, point);
      const nearestStation = nearest(stations, point);
      if (nearestGate && nearestGate.meters < minGate) continue;
      if (nearestStation && nearestStation.meters < minStation) continue;
      if (otherShips.some((ship) => ship.position && distance(ship.position, point) < soleNpc)) continue;
      return { point, anchorID: celestial.itemID, anchorKind: celestial.kind, direction, nearestGate, nearestStation };
    }
  }
  return null;
}

// Where the pilot is put: `meters` (10-20 km) from the flight's point, along +x, facing it.
function pilotPointNear(point, meters = 15_000) {
  return { point: { x: point.x + meters, y: point.y, z: point.z }, direction: { x: -1, y: 0, z: 0 } };
}

// The flight's ships, side by side 300 m apart along +y from `point`.
function wingPoints(point, count) {
  return Array.from({ length: Math.max(0, count) }, (_, index) => ({ x: point.x, y: point.y + index * 300, z: point.z }));
}

// base-fix5: where a staged flight's hulls sit at a gate (`/population stage gate N S ...`). The spawn's own spot is
// ~3 km off the gate surface and, for several flights, the arrival spacing pushes later ones out (857 m .. 25 km seen for
// 6 flights). Every point here is 1.5-2.4 km off the gate SURFACE (inside the 2.5 km jump reach), on three shells around
// the gate centre, on rings at the gate's height and tilted +-30 / +-60 degrees, so a dozen-plus hulls fit. The points
// nearest `options.near` are taken first (the first hull's spawn spot, so the group stays on that side of the gate); a
// point is kept only if it is >= `spacing` m from every `avoid` point (hulls of earlier flights) and from each other. Pure geometry.
// gate: { position, radius }. Returns up to `count` points.
const GATE_SHELL_SURFACE_METERS = [1_500, 2_000, 2_400];
const GATE_RING_LATITUDES_DEGREES = [0, 30, -30, 60, -60];

function gateHoldPoints(gate, count, options = {}) {
  const wanted = Math.max(0, Math.trunc(Number(count) || 0));
  const spacing = Math.max(1, Number(options.spacing) || 1_500);
  const radius = Number(gate && gate.radius) > 0 ? Number(gate.radius) : GATE_UNKNOWN_RADIUS_METERS;
  const near = options.near || pilotPointAtGate(gate);
  const candidates = [];
  for (const surface of GATE_SHELL_SURFACE_METERS) {
    for (const latitude of GATE_RING_LATITUDES_DEGREES) {
      const reach = radius + surface;
      const lat = latitude * Math.PI / 180;
      const ring = reach * Math.cos(lat);
      const steps = Math.max(1, Math.floor(2 * Math.PI * ring / spacing));
      for (let step = 0; step < steps; step += 1) {
        const angle = 2 * Math.PI * step / steps;
        candidates.push({ x: gate.position.x + ring * Math.cos(angle), y: gate.position.y + ring * Math.sin(angle),
          z: gate.position.z + reach * Math.sin(lat) });
      }
    }
  }
  candidates.sort((a, b) => distance(a, near) - distance(b, near));
  const taken = [...(options.avoid || [])];
  const points = [];
  for (const point of candidates) {
    if (points.length >= wanted) break;
    if (taken.some((other) => distance(other, point) < spacing)) continue;
    taken.push(point);
    points.push(point);
  }
  return points;
}

// base-fix5: where the pilot is put at a gate (`/population stage gate N S ... busiest`). The parked hulls sit at the gate
// (gateHoldPoints, 1.5-2.4 km off its surface); the pilot used to be put at a fixed +x point, which on a big gate (radius
// ~12 km) is a gate diameter (~28 km) from them. Now the pilot lands on the sphere radius + 1.5 km around the gate (inside
// the 2.5 km jump reach) 3-5 km from the FIRST parked hull, as far as it can from the other hulls (never closer than
// 1.5 km to any), so the hulls are near and lockable. Candidates: the first hull's direction from the gate centre rotated
// about the gate to either side, about three axes, at several angles. If none is 3-5 km from the first hull and clear of
// the others, the nearest clear one within 9 km; no hull given, or nothing clear: the old +x point.
// Pure geometry. gate: { position, radius }; hulls: [{ x, y, z }].
const PILOT_SURFACE_METERS = 1_500;
const PILOT_CHORD_METERS = 4_000;
const PILOT_MIN_FIRST_METERS = 3_000;
const PILOT_MAX_FIRST_METERS = 5_000;
const PILOT_FAR_FIRST_METERS = 9_000;
const PILOT_MIN_ANY_METERS = 1_500;
const GATE_UNKNOWN_RADIUS_METERS = 1_500;   // the pilot is put 3 km from the centre when the radius is unknown

function pilotPointBesideHull(gate, hulls) {
  const first = Array.isArray(hulls) ? hulls[0] : null;
  if (!first) return pilotPointAtGate(gate);
  const radius = Number(gate && gate.radius) > 0 ? Number(gate.radius) : GATE_UNKNOWN_RADIUS_METERS;
  const reach = radius + PILOT_SURFACE_METERS;
  const c = gate.position;
  let u = { x: first.x - c.x, y: first.y - c.y, z: first.z - c.z };
  const length = Math.hypot(u.x, u.y, u.z);
  if (!(length > 0)) return pilotPointAtGate(gate);
  u = { x: u.x / length, y: u.y / length, z: u.z / length };
  const cross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
  const axes = [];
  for (const unit of [{ x: 0, y: 0, z: 1 }, { x: 0, y: 1, z: 0 }, { x: 1, y: 0, z: 0 }]) {
    const k = cross(u, unit);
    const n = Math.hypot(k.x, k.y, k.z);
    if (n > 1e-6) axes.push({ x: k.x / n, y: k.y / n, z: k.z / n });
  }
  const theta = 2 * Math.asin(Math.min(1, PILOT_CHORD_METERS / 2 / reach));
  const candidates = [];
  for (const turn of [1, -1, 0.75, -0.75, 1.25, -1.25, 1.5, -1.5, 2, -2]) {
    for (const axis of axes) {
      const angle = theta * turn, cos = Math.cos(angle), sin = Math.sin(angle);
      const k = cross(axis, u);   // axis is perpendicular to u: Rodrigues without the dot term
      const point = { x: c.x + reach * (u.x * cos + k.x * sin), y: c.y + reach * (u.y * cos + k.y * sin), z: c.z + reach * (u.z * cos + k.z * sin) };
      const others = hulls.slice(1).map((hull) => distance(point, hull));
      candidates.push({ point, toFirst: distance(point, first), nearestOther: others.length ? Math.min(...others) : Infinity });
    }
  }
  const clear = candidates.filter((c2) => c2.toFirst >= PILOT_MIN_ANY_METERS && c2.nearestOther >= PILOT_MIN_ANY_METERS);
  const inRange = clear.filter((c2) => c2.toFirst >= PILOT_MIN_FIRST_METERS && c2.toFirst <= PILOT_MAX_FIRST_METERS);
  if (inRange.length > 0) return inRange.sort((a, b) => b.nearestOther - a.nearestOther)[0].point;
  const near = clear.filter((c2) => c2.toFirst <= PILOT_FAR_FIRST_METERS);
  if (near.length > 0) return near.sort((a, b) => a.toFirst - b.toFirst)[0].point;
  return pilotPointAtGate(gate);
}

// The point the caller's ship is put at beside a gate (livingUniverse.js `stage gate ... busiest`).
function pilotPointAtGate(gate) {
  return { x: gate.position.x + (Number(gate.radius) > 0 ? Number(gate.radius) + 1_500 : 3_000), y: gate.position.y, z: gate.position.z };
}

module.exports = { pickCelestialPoint, pilotPointNear, wingPoints, gateHoldPoints, pilotPointBesideHull, pilotPointAtGate, MIN_GATE_METERS, MIN_STATION_METERS, SOLE_NPC_METERS, BESIDE_METERS };
