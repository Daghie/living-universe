"use strict";

// The calls seam of LU Combat Pilot Logic (design sec 3 / agreed with LU Industry Pilot Logic).
//
//   calls.report({ factionID, victimFlightID, victimRole, attackerCharacterID | attackerFlightID,
//                  attackerShipTypeID | mass, systemID, position, atMs })
//     A victim (any LU role) was attacked. Files the victim's evidence row (the pirate protection
//     aggression filing; the worker escape reads it), opens or joins the ONE help call of this attacker
//     against this faction (callManager.js; combat-w3) and emits onAttack with the call's id. A caller that
//     must not open a call (a fighter being shot, which fights by C1) passes callable: false.
//   calls.licence(flightID, characterID)
//     true when that flight's wing is on a LIVE call naming this player (H-admit reads it).
//   calls.onAttack.subscribe(fn) / .unsubscribe(fn)
//     fn({ factionID, systemID, attackerCharacterID | attackerFlightID, callID | null,
//          source: "player" | "npc" | "virtual", atMs }). Throttled: a new attacker+system emits at
//     once, a repeat only >= 60 s after the last emit for that attacker+faction+system. Memory only.
//   calls.emitAttack(event)  the same emitter without a victim filing (virtual encounters).
//
// The engine side (resolving ids to live entities, the filing itself) is bound by the running
// protection runtime through calls.bind(); a factory test passes its own deps.

const path = require("path");

const ATTACK_THROTTLE_MS = 60_000;
const MAX_THROTTLE_KEYS = 1024;

function createCalls(d = {}) {
  let binding = {
    forward: d.forward, resolveVictim: d.resolveVictim, resolveAttacker: d.resolveAttacker, manager: d.manager,
  };
  const now = typeof d.now === "function" ? d.now : Date.now;
  const listeners = new Set();
  // faction:attacker:system -> atMs of the last emit. Bounded: oldest first out.
  const lastEmit = new Map();

  function warn(message) {
    try { (d.log || require(path.join(__dirname, "../../utils/logger"))).warn(message); } catch (_) { /* logging only */ }
  }

  const onAttack = {
    subscribe(fn) {
      if (typeof fn !== "function") throw new Error("onAttack listener must be a function");
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    unsubscribe(fn) { return listeners.delete(fn); },
  };

  function attackerKey(event) {
    if (event.attackerCharacterID) return `c${event.attackerCharacterID}`;
    if (event.attackerFlightID) return `f${event.attackerFlightID}`;
    return null;
  }

  function throttled(event) {
    const key = `${event.factionID}:${attackerKey(event)}:${event.systemID}`;
    const last = lastEmit.get(key);
    if (last !== undefined && event.atMs - last < ATTACK_THROTTLE_MS && event.atMs >= last) return true;
    lastEmit.delete(key);
    lastEmit.set(key, event.atMs);
    if (lastEmit.size > MAX_THROTTLE_KEYS) {
      for (const [oldKey, at] of lastEmit) {
        if (lastEmit.size <= MAX_THROTTLE_KEYS / 2 || event.atMs - at < ATTACK_THROTTLE_MS) break;
        lastEmit.delete(oldKey);
      }
      // Still full of fresh keys: drop the oldest half rather than grow.
      for (const oldKey of lastEmit.keys()) {
        if (lastEmit.size <= MAX_THROTTLE_KEYS / 2) break;
        lastEmit.delete(oldKey);
      }
    }
    return false;
  }

  function emitAttack(input) {
    const attackerCharacterID = Number(input?.attackerCharacterID) || 0;
    const attackerFlightID = input?.attackerFlightID ? String(input.attackerFlightID) : "";
    const factionID = Number(input?.factionID) || 0;
    const systemID = Number(input?.systemID) || 0;
    if (!factionID || !systemID || (!attackerCharacterID && !attackerFlightID)) return false;
    const atMs = Number.isFinite(Number(input.atMs)) ? Number(input.atMs) : now();
    const event = { factionID, systemID };
    if (attackerCharacterID) event.attackerCharacterID = attackerCharacterID;
    else event.attackerFlightID = attackerFlightID;
    event.callID = input.callID ?? null;
    event.source = input.source || (attackerCharacterID ? "player" : "npc");
    event.atMs = atMs;
    if (throttled(event)) return false;
    for (const fn of [...listeners]) {
      try { fn(event); } catch (error) { warn(`[LivingCall] onAttack listener failed: ${error && error.message}`); }
    }
    return true;
  }

  function report(args) {
    const atMs = Number.isFinite(Number(args?.atMs)) ? Number(args.atMs) : now();
    const result = { filed: false, emitted: false, callID: null };
    if (!args || (!args.attackerCharacterID && !args.attackerFlightID)) return result;
    // Entities may be passed by the engine call site; otherwise the bound resolvers find them.
    const victim = args.victimEntity || (binding.resolveVictim ? binding.resolveVictim(args) : null);
    const attacker = args.attackerEntity || (binding.resolveAttacker ? binding.resolveAttacker(args) : null);
    if (victim && attacker && binding.forward) result.filed = Boolean(binding.forward(victim, attacker, atMs));
    // The call is the response: one per attack, whoever the victim (sim clock inside; atMs is only the event stamp).
    if (binding.manager && args.callable !== false) {
      const call = binding.manager.report({ ...args, atMs });
      result.callID = call.callID || null;
      if (call.refused) result.refused = call.refused;
    }
    result.emitted = emitAttack({ ...args, atMs, callID: result.callID });
    return result;
  }

  return {
    report, emitAttack, onAttack,
    callOfVictim: flightID => (binding.manager && binding.manager.callOfVictim(flightID)) || null,
    licence: (flightID, characterID) => Boolean(binding.manager && binding.manager.licence(flightID, characterID)),
    // The running protection runtime supplies the engine side; returns an unbind for tests.
    bind(next) {
      const previous = binding;
      binding = { ...binding, ...next };
      return () => { binding = previous; };
    },
    reset() { lastEmit.clear(); listeners.clear(); },
    _testing: { throttleSize: () => lastEmit.size },
  };
}

// The one shared instance (modApi.livingCombatPilots.calls): Industry subscribes to it, the
// protection runtime binds the engine side into it.
const calls = createCalls();

module.exports = { createCalls, calls, ATTACK_THROTTLE_MS, MAX_THROTTLE_KEYS };
