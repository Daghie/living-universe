"use strict";

// What a fleet decided, on one line, every few seconds.
//
// Two duels were read end to end off the log and neither could answer half the
// questions the role-AI work is gated on. The 130-hull fight at 11:37Z on
// 2026-08-27 produced fifteen `[AllianceAI]` lines in eight minutes, every one
// of them about a fleet launching or failing to materialize. Everything else in
// the log is hull-level -- `[FightLoss]`, `[NpcEngage]`, `[NpcController]`,
// `[NpcDestruction]` -- so the log said what each hull did and nothing at all
// about what the fleet decided.
//
// What that cost, concretely:
//
//   "Did logi rep the ship the enemy FC called?" -- wayfinder ticket 002 is
//   gated on it. fleetLogiTargeting.js ranks on need x value and printed
//   neither the rank nor the call it was answering.
//
//   "Was the FC the last hull standing on the losing side?" -- ticket 001.
//   Derivable from `[FightLoss]` only once something says which entity ID is
//   the commander, and nothing did. `fc=` below is that something.
//
//   "Did a rep actually land?" -- the assistance lane ran at 0.9-3.3 ms/tick
//   all fight, which proves the lane was busy and not that anything healed.
//   `repApplied=` is the applied amount, tallied by space/combat/repairLedger.js
//   off the number the assistance runtime already computed and threw away.
//
//   "Did the tackle claims reshuffle when a primary died?" -- `claims=` is the
//   count of live claims, and it moves when the deal does.
//
// One line per fleet per five seconds is the budget. Fifteen lines in eight
// minutes leaves room for it several times over, and the line sits at the same
// info level `[FightLoss] fight` uses so a run can be judged after the fact
// rather than only while somebody is watching the grid.
//
// Pure by design, like fightLossRecord.js: handed an already-resolved snapshot
// rather than reaching into a scene, so the unit lane can assert what the line
// says without building a world.

// The pulse. Slower than the supervisor's own 1.5 s, because a fleet's decisions
// do not turn over three times a second and a log nobody can read is the thing
// this exists to fix.
const FLEET_STATE_INTERVAL_MS = 5_000;

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toText(value, fallback = "") {
  const text = String(value === undefined || value === null ? "" : value).trim();
  return text || fallback;
}

// Spaces in a fleet label would split one field into three for anything reading
// the line with `awk`, so the label travels as one token.
function toToken(value, fallback = "unknown") {
  return toText(value, fallback).replace(/\s+/g, "-");
}

// An entity ID or the word for not having one. `0` would read as an entity and
// an empty value would read as a broken line.
function entityField(value) {
  const entityID = toInt(value, 0);
  return entityID > 0 ? String(entityID) : "none";
}

// Repair amounts run to five figures over a five-second window and nobody cares
// about the decimals.
function amountField(value) {
  const amount = Number(value) || 0;
  return String(Math.round(Number.isFinite(amount) ? Math.max(0, amount) : 0));
}

/**
 * Is this fleet due a state line?
 *
 * `lastAtMs` of 0 means it has never printed one, which is always due -- a fleet
 * that engages and dies inside one interval still says what it was doing.
 */
function isStateLineDue(lastAtMs, nowMs, intervalMs = FLEET_STATE_INTERVAL_MS) {
  const last = toInt(lastAtMs, 0);
  if (last <= 0) {
    return true;
  }
  const now = toInt(nowMs, 0);
  const interval = Math.max(0, toInt(intervalMs, FLEET_STATE_INTERVAL_MS));
  return now - last >= interval;
}

/**
 * One fleet's state as a log line.
 *
 * `logi` and `tackle` are omitted for a fleet that has neither, rather than
 * printed empty: a twelve-fleet grid would otherwise carry `rep=none claims=0`
 * on every line of it, and the fields that are there would be harder to see.
 */
function describeFleetState({
  sceneKey = "",
  label = "",
  sideIndex = 0,
  shipClass = null,
  role = null,
  phase = "",
  fcEntityID = 0,
  fcAlive = false,
  aliveCount = 0,
  targetEntityID = 0,
  logi = null,
  tackle = null,
} = {}) {
  const fields = [
    `scene=${toText(sceneKey, "unknown")}`,
    `fleet=${toToken(label)}`,
    `side=${toInt(sideIndex, 0)}`,
    `class=${toToken(shipClass, "mixed")}`,
    `role=${toToken(role, "line")}`,
    `phase=${toToken(phase, "unknown")}`,
    // The commander, named so a reader can find it in the `[FightLoss] kill`
    // lines. This is the whole of what ticket 001 was missing.
    `fc=${entityField(fcEntityID)}`,
    `fcAlive=${fcAlive ? "yes" : "no"}`,
    `alive=${Math.max(0, toInt(aliveCount, 0))}`,
    // The primary. Cross-referenced against the enemy's `rep=`, this is what
    // answers ticket 002 without anyone watching the grid.
    `call=${entityField(targetEntityID)}`,
  ];

  if (logi) {
    const applied = logi.applied || {};
    fields.push(
      `logi=${Math.max(0, toInt(logi.count, 0))}`,
      `rep=${entityField(logi.targetEntityID)}`,
      // Since the last line, not since the fight started: a running total
      // climbs whatever the logi are doing now, which is the one thing this
      // has to be able to say.
      `repApplied=${amountField(applied.amount)}`,
      `repCycles=${Math.max(0, toInt(applied.cycles, 0))}`,
      `repHulls=${Math.max(0, toInt(applied.reppers, 0))}`,
    );
  }

  if (tackle) {
    fields.push(
      `tacklers=${Math.max(0, toInt(tackle.tacklerCount, 0))}`,
      `claims=${Math.max(0, toInt(tackle.claimCount, 0))}`,
    );
  }

  return `[FleetState] ${fields.join(" ")}`;
}

module.exports = {
  FLEET_STATE_INTERVAL_MS,
  isStateLineDue,
  describeFleetState,
};
