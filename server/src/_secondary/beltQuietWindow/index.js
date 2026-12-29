"use strict";

// Belt rats leave a freshly visited belt alone for a while (owner order: at least 15 minutes, cannot
// be shortened), and a cleared belt refills counted from the moment its rats were last seen alive.
// space/npc/beltRatRuntime.js is stock's and asks here at three places. What spawns is stock's.

// THE switch: false = stock's timing (rats at once, cooldown from the last spawn, LU pilots start nothing).
const LU_BELT_TIMING = true;

const MIN_FIRST_VISIT_DELAY_MS = 900_000;
const windows = new WeakMap(); // stock belt state -> window

function windowOf(state) {
  let row = windows.get(state);
  if (!row) {
    row = { firstVisitedAtMs: null, eligibleAtMs: Number.NEGATIVE_INFINITY,
      lastSeenActiveAtMs: Number.NEGATIVE_INFINITY, lastClearedAtMs: Number.NEGATIVE_INFINITY };
    windows.set(state, row);
  }
  return row;
}

function delayBound(read, key, fallback) {
  const value = Number(read(key));
  return Math.max(MIN_FIRST_VISIT_DELAY_MS, Number.isFinite(value) ? Math.trunc(value) : fallback);
}

function resolveDelayMs({ read, random }) {
  const minMs = delayBound(read, "asteroidBeltNpcRatFirstVisitDelayMinMs", 900_000);
  const maxMs = Math.max(minMs, delayBound(read, "asteroidBeltNpcRatFirstVisitDelayMaxMs", 1_200_000));
  return minMs === maxMs ? minMs : minMs + Math.floor(random() * ((maxMs - minMs) + 1));
}

// tools: { read(key) -> config value, random() -> 0..1 }
function noteVisit(state, nowMs, tools) {
  const row = windowOf(state);
  if (row.firstVisitedAtMs === null) {
    row.firstVisitedAtMs = nowMs;
    row.eligibleAtMs = nowMs + resolveDelayMs(tools);
  }
  return row;
}

// The answer to give instead of a spawn while the belt is quiet, else null.
function gate(state, nowMs, tools) {
  if (!LU_BELT_TIMING) return null;
  const row = noteVisit(state, nowMs, tools);
  return nowMs < row.eligibleAtMs
    ? { success: true, spawned: false, reason: "FIRST_VISIT_DELAY", eligibleAtMs: row.eligibleAtMs }
    : null;
}

// When the respawn cooldown starts: the last spawn, or the last time a later-cleared group was seen.
function cooldownStartMs(state, activeGroups, nowMs) {
  if (!LU_BELT_TIMING) return state.lastSpawnAtMs;
  const row = windowOf(state);
  row.lastSeenActiveAtMs = Math.max(row.lastSeenActiveAtMs, state.lastSpawnAtMs);
  if (activeGroups > 0) {
    row.lastSeenActiveAtMs = nowMs;
  } else if (row.lastSeenActiveAtMs > row.lastClearedAtMs) {
    row.lastClearedAtMs = row.lastSeenActiveAtMs;
  }
  return Math.max(state.lastSpawnAtMs, row.lastClearedAtMs);
}

function isLivingPilotVisitor(ship) {
  return Boolean(
    ship && ship.kind === "ship" && ship.nativeNpc === true &&
    ship.livingUniverseFlightID && ship.livingUniversePirate !== true &&
    ship.position && ship.mode !== "WARP" && !ship.removed && !ship.destroyed
  );
}

function playerInSystem(scene) {
  for (const ship of scene.dynamicEntities.values()) {
    if (ship?.kind === "ship" && ship.nativeNpc !== true && ship.session && !ship.removed && !ship.destroyed) return true;
  }
  return false;
}

// Living Universe pilots at a belt start its window too, while a player is in the system.
function noteLivingPilots(scene, anchors, isAtAnchor, stateOf, nowMs, tools) {
  if (!LU_BELT_TIMING || anchors.length === 0 || !playerInSystem(scene)) return;
  for (const ship of scene.dynamicEntities.values()) {
    if (!isLivingPilotVisitor(ship)) continue;
    for (const anchor of anchors) if (isAtAnchor(ship, anchor)) noteVisit(stateOf(anchor), nowMs, tools);
  }
}

module.exports = { LU_BELT_TIMING, MIN_FIRST_VISIT_DELAY_MS, cooldownStartMs, gate, isLivingPilotVisitor, noteLivingPilots, noteVisit,
  resolveDelayMs, windowOf };
