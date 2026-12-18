"use strict";

// Room-relative content offsets for dungeon templates.
//
// The runtime places every piece of a room's content (gates, environment
// props, containers, mining rocks, encounter NPCs, objective markers) at the
// room's world anchor plus the content's positionOffset
// (dungeonUniverseSiteService.resolveRoomWorldPositionForTemplate + offset),
// and the acceleration gate lands the pilot on that anchor (keeperService
// resolveExactGateDestinationPoint). Packs captured from golden logs write
// offsets that way. Packs compiled from the client's dungeon data
// (tools/ClientDungeonCompiler: booster sites, DED sites, ore anomalies, mission
// rocks) copy each object's position in the dungeon's own frame, where a later
// room's content sits at that room's position (client rooms are 31,457,280 m
// apart). Added to the room anchor, that put the content one room offset past
// it: a real client taking the Digital Plexus entry gate landed in empty space
// with the room's NPCs 31,466 km further on (client check, 2026-11-10).
//
// normalizeTemplateRoomFrameOffsets converts such offsets to room-relative.
// An offset counts as dungeon-frame when it lies nearer the room's own
// position than half the room's distance from the entry room; content placed
// relative to its room is never that far from it.

const ROOM_FRAME_MIN_DISTANCE_METERS = 1_000_000;

function toFinite(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function toVector(value) {
  if (Array.isArray(value)) {
    return { x: toFinite(value[0]), y: toFinite(value[1]), z: toFinite(value[2]) };
  }
  if (value && typeof value === "object") {
    return { x: toFinite(value.x), y: toFinite(value.y), z: toFinite(value.z) };
  }
  return null;
}

function length(vector) {
  return Math.hypot(vector.x, vector.y, vector.z);
}

// Room key -> the room's offset from the entry room, for rooms far enough
// from it to tell the two frames apart. The entry room is the one that starts
// active, else the first, as resolveRoomWorldPositionForTemplate picks it.
function buildRoomDeltas(template) {
  const profile = template && template.siteSceneProfile;
  const rooms = Array.isArray(profile && profile.roomProfiles)
    ? profile.roomProfiles.filter((room) => room && typeof room === "object")
    : [];
  if (rooms.length < 2) return null;
  const entry = rooms.find((room) => String(room.initialState || "").trim().toLowerCase() === "active") || rooms[0];
  const entryPosition = toVector(entry.position);
  if (!entryPosition) return null;
  const deltas = new Map();
  for (const room of rooms) {
    const key = String(room.roomKey || "").trim();
    const position = toVector(room.position);
    if (!key || !position) continue;
    const delta = { x: position.x - entryPosition.x, y: position.y - entryPosition.y, z: position.z - entryPosition.z };
    if (length(delta) >= ROOM_FRAME_MIN_DISTANCE_METERS) deltas.set(key, delta);
  }
  return deltas.size > 0 ? deltas : null;
}

function relativeOffset(offset, delta) {
  const vector = toVector(offset);
  if (!vector) return null;
  const shifted = { x: vector.x - delta.x, y: vector.y - delta.y, z: vector.z - delta.z };
  if (length(shifted) >= length(delta) / 2) return null;
  return Array.isArray(offset) ? [shifted.x, shifted.y, shifted.z] : { ...offset, ...shifted };
}

// Copies only what changes. roomKey is inherited down the tree, as an
// encounter's spawnEntries are placed at the encounter's room.
function convert(node, deltas, roomKey, stats) {
  if (Array.isArray(node)) {
    let changed = null;
    node.forEach((entry, index) => {
      const next = convert(entry, deltas, roomKey, stats);
      if (next !== entry) {
        if (!changed) changed = node.slice();
        changed[index] = next;
      }
    });
    return changed || node;
  }
  if (!node || typeof node !== "object") return node;
  const ownRoomKey = typeof node.roomKey === "string" && node.roomKey.trim() ? node.roomKey.trim() : roomKey;
  let changed = null;
  if (node.positionOffset && ownRoomKey && deltas.has(ownRoomKey)) {
    const relative = relativeOffset(node.positionOffset, deltas.get(ownRoomKey));
    if (relative) {
      changed = { ...node, positionOffset: relative };
      stats.converted += 1;
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "positionOffset" || !value || typeof value !== "object") continue;
    const next = convert(value, deltas, ownRoomKey, stats);
    if (next !== value) {
      if (!changed) changed = { ...node };
      changed[key] = next;
    }
  }
  return changed || node;
}

// Homefront's operation config (populationHints.homefront) is measured from the site: its pocket
// centre is the site plus roomOffset, and homefrontWorld turns an offset room-relative itself where
// a shared builder stands it on its room's anchor. Converting it here as well put its hack nodes and
// rocks one room short of the pocket, out of every pilot's reach.
function convertPopulationHints(hints, deltas, stats) {
  if (!Object.hasOwn(hints, "homefront")) return convert(hints, deltas, null, stats);
  const { homefront, ...rest } = hints;
  const next = convert(rest, deltas, null, stats);
  if (next === rest) return hints;
  return Object.fromEntries(Object.keys(hints).map((key) => [key, key === "homefront" ? homefront : next[key]]));
}

// template -> { template, converted }. The template comes back unchanged
// (the same object) when nothing needed converting.
function normalizeTemplateRoomFrameOffsets(template) {
  const deltas = buildRoomDeltas(template);
  if (!deltas) return { template, converted: 0 };
  const stats = { converted: 0 };
  let result = template;
  for (const key of ["populationHints", "siteSceneProfile"]) {
    const value = template[key];
    if (!value || typeof value !== "object") continue;
    const next = key === "populationHints"
      ? convertPopulationHints(value, deltas, stats)
      : convert(value, deltas, null, stats);
    if (next !== value) {
      if (result === template) result = { ...template };
      result[key] = next;
    }
  }
  return { template: result, converted: stats.converted };
}

module.exports = {
  ROOM_FRAME_MIN_DISTANCE_METERS,
  normalizeTemplateRoomFrameOffsets,
};
