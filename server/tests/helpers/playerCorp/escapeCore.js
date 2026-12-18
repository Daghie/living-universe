"use strict";

// A stand-in for luFleetCore's pilot brain escape (contract 1.2): the test sets
// a hull's escape state and emits its events, as the brain would.

const { createHullEscape } = require("../../../src/_secondary/playerCorporations/ops/hullEscape");

function fakeCore({ minor = 2 } = {}) {
  const listeners = new Set();
  const states = new Map();
  const released = [];
  const core = {
    contractMajor: 1,
    contractMinor: minor,
    pilotBrain: {
      isEnabledFor: (kind) => kind === "player_corp_op",
      onEscapeEvent: (kind, listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      escapeState: (entityID) => states.get(entityID) || null,
      release: (entityID) => {
        released.push(entityID);
        const had = states.delete(entityID);
        if (had) core.emit({ type: "ended", entityID, reason: "released" });
        return had;
      },
    },
    listeners,
    states,
    released,
    // event: { type, entityID, operatorID?, reason?, hp? }
    emit(event) {
      const full = Object.freeze({ operatorKind: "player_corp_op", operatorID: null, reason: null, hp: { shield: 1, armor: 1, structure: 1 }, atMs: 0, ...event });
      for (const listener of [...listeners]) listener(full);
    },
    // The brain takes a hull: escaping, with its state, then the event.
    escape(entityID, operatorID, hp = { shield: 0.18, armor: 1, structure: 1 }) {
      states.set(entityID, { entityID, phase: "leaving", operatorID, hp });
      core.emit({ type: "escaping", entityID, operatorID, reason: "shield", hp });
    },
  };
  return core;
}

function escapeFor(core, settings = {}) {
  return createHullEscape({
    getCore: () => core,
    coreHas: (feature) => Boolean(core) && feature === "pilotBrain",
    settings: () => settings,
    log: { warn: () => {} },
  });
}

module.exports = { escapeFor, fakeCore };
