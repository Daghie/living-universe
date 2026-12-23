"use strict";

// The memory-only half of the worker escape ladder (LU Industry Pilot Logic I2, owner Idea 3).
//
// livingFlightEscape decides and moves; this file keeps what must NOT be a field of the saved
// flight object (LU Performance, point 6): who asked a flight to leave, the 10-minute gate
// avoidance (also kept on the saved flight as fleeAvoid, PL-05s), the burn-out and jump-back progress, which flights shelter in which system. Every
// map is bounded, expires at read, and is never written to a row.
//
// It also reads what the attackers are doing to a hull (`pointKind`): a Warp Scrambler holds a
// ship where it is, a Warp Disruptor can be outrun, so the ladder needs to tell them apart. Today
// both are just `warpScrambleStatus > 0`.

const AVOID_GATE_MS = 10 * 60_000;
const BURN_OUT_MARGIN_METERS = 2_000;
const MAX_TRACKED = 4_000;
const FAMILY_SCRAM = "warpScrambler";
const FAMILY_DISRUPT = "warpDisruptor";

const distance = (a, b) => Math.hypot((a?.x || 0) - (b?.x || 0), (a?.y || 0) - (b?.y || 0), (a?.z || 0) - (b?.z || 0));

function createWorkerEscape(d = {}) {
  const requests = new Map();   // flightID -> { cause, srcID, atMs }
  const avoids = new Map();     // flightID -> { gateID, systemID, untilMs }
  const progress = new Map();   // flightID -> { step, since... } for the ladder step in progress
  const sheltered = new Map();  // systemID -> Set(flightID)
  const helpFiled = new Map();  // flightID -> startedAtMs of the episode that was reported

  function bound(map) {
    if (map.size <= MAX_TRACKED) return;
    let excess = map.size - MAX_TRACKED;
    for (const key of map.keys()) { map.delete(key); if (--excess <= 0) break; }
  }

  // ---- who asked a flight to leave (the entry's side map) --------------------------------------
  function request(flightID, cause, srcID, atMs) {
    requests.set(String(flightID), { cause, srcID: Number(srcID) || 0, atMs });
    bound(requests);
  }
  const take = flightID => {
    const key = String(flightID), value = requests.get(key);
    if (value) requests.delete(key);
    return value || null;
  };
  const hasRequest = flightID => requests.has(String(flightID));
  // The last warning that named a flight: a warning episode ends WARNING_HOLD_MS after it.
  const warned = new Map();
  function warn(flightID, nowMs) { warned.set(String(flightID), nowMs); bound(warned); }
  const lastWarn = flightID => warned.get(String(flightID)) || 0;

  // ---- ladder progress (burn-out target, jump-back started, logged steps) -----------------------
  const step = flightID => progress.get(String(flightID)) || null;
  function setStep(flightID, value) {
    if (value) { progress.set(String(flightID), value); bound(progress); } else progress.delete(String(flightID));
  }

  // ---- 10-minute gate avoidance (I2.9) ----------------------------------------------------------
  // `systemID` is the system the flight escaped from: for 10 minutes it does not jump back into it.
  // 1.0.2 PL-05s: the entry is also written on the saved flight (`fleeAvoid`, one small object, no new row), so a
  // restart does not forget it: a pilot that just fled a gate does not fly straight back once.
  function noteAvoid(flightID, gateID, systemID, nowMs) {
    const entry = { gateID: Number(gateID) || 0, systemID: Number(systemID) || 0, untilMs: nowMs + AVOID_GATE_MS };
    avoids.set(String(flightID), entry);
    bound(avoids);
    const flight = d.flightByID?.(flightID);
    if (flight && typeof flight === "object") { flight.fleeAvoid = { ...entry }; d.mark?.(flight); }
  }
  // The live entry, or null once it has run out. A map miss reads the saved flight (after a restart).
  function avoiding(flightID, nowMs) {
    const key = String(flightID);
    let entry = avoids.get(key);
    if (!entry) {
      const saved = d.flightByID?.(flightID)?.fleeAvoid;
      if (!saved || !(Number(saved.untilMs) > 0)) return null;
      entry = { gateID: Number(saved.gateID) || 0, systemID: Number(saved.systemID) || 0, untilMs: Number(saved.untilMs) };
      avoids.set(key, entry);
    }
    if (nowMs >= entry.untilMs) {
      avoids.delete(key);
      const flight = d.flightByID?.(flightID);
      if (flight && flight.fleeAvoid) { delete flight.fleeAvoid; d.mark?.(flight); }
      return null;
    }
    return entry;
  }
  function clearAvoid(flightID) {
    avoids.delete(String(flightID));
    const flight = d.flightByID?.(flightID);
    if (flight && flight.fleeAvoid) { delete flight.fleeAvoid; d.mark?.(flight); }
  }

  // ---- who shelters where, so a player leaving a system can wake exactly those flights -----------
  function noteSheltered(systemID, flightID) {
    const key = Number(systemID);
    let set = sheltered.get(key);
    if (!set) { set = new Set(); sheltered.set(key, set); }
    set.add(String(flightID));
    bound(sheltered);   // B5a PL-05: bounded like the other maps (a lost entry only costs the 60 s fallback wake)
  }
  function dropSheltered(systemID, flightID) {
    const key = Number(systemID), set = sheltered.get(key);
    if (!set) return;
    set.delete(String(flightID));
    if (set.size === 0) sheltered.delete(key);
  }
  const shelteredIn = systemID => [...(sheltered.get(Number(systemID)) || [])];

  // ---- help call: exactly one per attack episode per victim flight -------------------------------
  // `fileCall` is the adapter the runtime wires: the combat brain's calls.report when it exists,
  // today's protection.aggression filing otherwise.
  function helpCall(flight, ship, attacker, nowMs, episodeStartedAtMs) {
    const key = String(flight.flightID);
    if (helpFiled.get(key) === episodeStartedAtMs) return false;
    helpFiled.set(key, episodeStartedAtMs);
    bound(helpFiled);
    d.fileCall?.(flight, ship, attacker, nowMs);
    return true;
  }

  // ---- what is holding this hull (scram / disruptor) ----------------------------------------------
  // Reads the few records of incoming hostile effects on the ship. A scrambler wins over a
  // disruptor: it also stops the microwarpdrive and cannot be outrun to any use. A hull that is
  // scrambled by a derived attribute only (no record to read) counts as scrammed, as before.
  // Returns { kind: "scram" | "disruptor" | null, sources: [{ id, position, rangeMeters, radius }] }.
  function pointKind(scene, ship) {
    const out = { kind: null, sources: [] };
    if (!ship || !scene) return out;
    const records = ship.hostileModuleState && ship.hostileModuleState.incomingEffects instanceof Map
      ? [...ship.hostileModuleState.incomingEffects.values()] : [];
    let scram = false, disrupt = false;
    for (const record of records) {
      if (!record || !(Number(record.rangeMultiplier) > 0)) continue;
      if (record.family !== FAMILY_SCRAM && record.family !== FAMILY_DISRUPT) continue;
      if (record.family === FAMILY_SCRAM) scram = true; else disrupt = true;
      const source = scene.getEntityByID?.(Number(record.sourceBallID));
      if (!source || record.family !== FAMILY_DISRUPT) continue;
      const effect = source.activeModuleEffects instanceof Map
        ? source.activeModuleEffects.get(Number(record.moduleID)) : null;
      const range = (Number(effect?.hostileMaxRangeMeters) || 0) + (Number(effect?.hostileFalloffMeters) || 0);
      out.sources.push({ id: Number(source.itemID), position: source.position, radius: Number(source.radius) || 0,
        rangeMeters: range });
    }
    if (scram) out.kind = "scram";
    else if (disrupt) out.kind = "disruptor";
    else if (d.scrambled?.(ship)) out.kind = "scram";
    return out;
  }

  // Combined over every hull of the flight: scram wins, then disruptor.
  function pointOf(scene, ships) {
    let kind = null;
    const sources = new Map();
    for (const ship of ships) {
      const point = pointKind(scene, ship);
      if (point.kind === "scram") kind = "scram";
      else if (point.kind === "disruptor" && kind !== "scram") kind = "disruptor";
      for (const source of point.sources) sources.set(source.id, source);
    }
    return { kind, sources: [...sources.values()] };
  }

  // Nearest pointer still inside its range + margin of the lead hull, or null when the lead is clear.
  function nearestPointer(point, lead) {
    let best = null;
    for (const source of point.sources) {
      const surface = distance(lead.position, source.position) - source.radius - (Number(lead.radius) || 0);
      if (surface > source.rangeMeters + BURN_OUT_MARGIN_METERS) continue;
      if (!best || surface < best.surface) best = { source, surface };
    }
    return best;
  }

  // The straight line away from the pointer, far enough to be outside its range + margin.
  function burnOutPoint(lead, pointer) {
    const dx = lead.position.x - pointer.source.position.x, dy = lead.position.y - pointer.source.position.y,
      dz = lead.position.z - pointer.source.position.z;
    const length = Math.hypot(dx, dy, dz) || 1;
    const need = Math.max(0, pointer.source.rangeMeters + BURN_OUT_MARGIN_METERS - pointer.surface) + 5_000;
    return { x: lead.position.x + dx / length * need, y: lead.position.y + dy / length * need,
      z: lead.position.z + dz / length * need };
  }

  return { request, take, hasRequest, warn, lastWarn, step, setStep, noteAvoid, avoiding, clearAvoid, noteSheltered,
    dropSheltered, shelteredIn, helpCall, pointKind, pointOf, nearestPointer, burnOutPoint,
    forget(flightID) {
      const key = String(flightID);
      requests.delete(key); avoids.delete(key); progress.delete(key); helpFiled.delete(key); warned.delete(key);
      for (const [systemID, set] of sheltered) {
        if (set.delete(key) && set.size === 0) sheltered.delete(systemID);
      }
    },
    sizes: () => ({ requests: requests.size, avoids: avoids.size, progress: progress.size,
      sheltered: sheltered.size, helpFiled: helpFiled.size }) };
}

module.exports = { createWorkerEscape, AVOID_GATE_MS, BURN_OUT_MARGIN_METERS };
