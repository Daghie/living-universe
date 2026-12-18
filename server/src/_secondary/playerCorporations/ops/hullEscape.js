"use strict";

// A combat op hull about to die warps off, recovers and comes back (or goes
// home): luFleetCore's pilot brain escape (CONTRACT.md section 15, contract
// 1.2). The brain decides when a hull leaves and when it is fit to return; the
// op decides what happens next (lib/lu/playerCorpCombatSquads.js).
//
// This module is the one place that talks to core about it:
// - available(): core reports contract minor 2 or more, its pilot brain is on
//   and offers the escape calls, and the mod's settings allow it
//   (`opHullEscape`, and `pilotBrain`, which opts the op kind in at all). With
//   an older core nothing changes.
// - withFlag(overrides): the behaviour flag a hull under AI control carries.
//   setBehaviorOverrides replaces the whole override object, so every write for
//   such a hull must carry it, or the escape ends ("flag-withdrawn").
// - state(entityID) / release(entityID): core's escapeState and release,
//   never throwing.
// - subscribe(listener): core's escape events for the op kind; each listener
//   call is guarded, so a throw is logged once and breaks nothing.

const OPERATOR_KIND = "player_corp_op";
const CONTRACT_MINOR_ESCAPE = 2;

function percent(fraction) {
  const value = Number(fraction);
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 100)));
}

// "<member> warped out at <shield>% shield", from the event's hp snapshot.
function escapeLine(name, hp) {
  return `${name} warped out at ${percent(hp && hp.shield)}% shield`;
}

function damagedLine(name) {
  return `${name} left the fight damaged`;
}

/**
 * deps: getCore() -> core or null; coreHas(feature) -> bool;
 * settings() -> { opHullEscape, pilotBrain }; log.
 */
function createHullEscape(deps = {}) {
  const getCore = typeof deps.getCore === "function" ? deps.getCore : () => null;
  const coreHas = typeof deps.coreHas === "function" ? deps.coreHas : () => false;
  const settings = typeof deps.settings === "function" ? deps.settings : () => ({});
  const kind = deps.kind || OPERATOR_KIND;
  const log = deps.log || null;
  const warned = new Set();

  function warnOnce(text) {
    if (warned.has(text)) return;
    if (warned.size > 200) warned.clear();
    warned.add(text);
    if (log) log.warn(`[PlayerCorpOps] ${text}`);
  }

  function brain() {
    const core = getCore();
    if (!core || !(Number(core.contractMinor) >= CONTRACT_MINOR_ESCAPE)) return null;
    if (Number(core.contractMajor) > 1) return null;
    const pilotBrain = core.pilotBrain;
    if (!pilotBrain || typeof pilotBrain.onEscapeEvent !== "function" ||
      typeof pilotBrain.escapeState !== "function" || typeof pilotBrain.release !== "function") return null;
    return pilotBrain;
  }

  // { available, reason }: reason, when not available, is "setting_off" (the
  // mod's opHullEscape setting), "core_too_old" (no luFleetCore offering
  // contract 1.2) or "pilot_brain_off" (the pilot brain is off: the mod's
  // pilotBrain setting, core's own setting, or its patches unhealthy).
  function status() {
    const wanted = settings() || {};
    if (wanted.opHullEscape === false) return { available: false, reason: "setting_off" };
    const pilotBrain = brain();
    if (!pilotBrain) return { available: false, reason: "core_too_old" };
    if (wanted.pilotBrain === false || !coreHas("pilotBrain")) return { available: false, reason: "pilot_brain_off" };
    try {
      if (typeof pilotBrain.isEnabledFor === "function" && pilotBrain.isEnabledFor(kind) !== true) {
        return { available: false, reason: "pilot_brain_off" };
      }
    } catch (_) {
      return { available: false, reason: "pilot_brain_off" };
    }
    return { available: true, reason: null };
  }

  function available() {
    return status().available;
  }

  function state(entityID) {
    const pilotBrain = brain();
    if (!pilotBrain) return null;
    try {
      return pilotBrain.escapeState(entityID) || null;
    } catch (error) {
      warnOnce(`escape state of a hull unreadable: ${error && error.message}`);
      return null;
    }
  }

  function release(entityID) {
    const pilotBrain = brain();
    if (!pilotBrain) return false;
    try {
      return pilotBrain.release(entityID) === true;
    } catch (error) {
      warnOnce(`escape release failed: ${error && error.message}`);
      return false;
    }
  }

  // -> unsubscribe(), or null when core offers no escape.
  function subscribe(listener) {
    const pilotBrain = brain();
    if (!pilotBrain || typeof listener !== "function") return null;
    const guarded = (event) => {
      try {
        listener(event);
      } catch (error) {
        warnOnce(`escape event ${event && event.type} not handled: ${error && error.message}`);
      }
    };
    try {
      const unsubscribe = pilotBrain.onEscapeEvent(kind, guarded);
      return typeof unsubscribe === "function" ? unsubscribe : () => false;
    } catch (error) {
      warnOnce(`escape events not offered: ${error && error.message}`);
      return null;
    }
  }

  function withFlag(overrides) {
    return { ...overrides, allowEscape: true };
  }

  return Object.freeze({ available, status, state, release, subscribe, withFlag, kind });
}

module.exports = {
  CONTRACT_MINOR_ESCAPE,
  OPERATOR_KIND,
  createHullEscape,
  damagedLine,
  escapeLine,
  percent,
};
