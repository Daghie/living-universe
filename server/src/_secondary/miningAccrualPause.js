"use strict";

// Owner decision (30 Oct 2026): a mining wing that flees and hides earns no ore while it hides.
// Mining pays from a window (op.miningStartedAtMs, manifest.virtualCheckpointAtMs) that only
// moves forward with the clock, so skipping the mining calls would pay the whole gap on resume.
// This keeps the episode's start in memory (the escape episode is memory only, nothing is
// saved) and, once the wing is mining at the belt again, moves the windows forward by the
// hidden time. A restart forgets the episode and accrual simply resumes.
function createMiningAccrualPause(d) {
  const since = new Map(); // flightID -> ms the pause began (episode start)

  const pausedSince = (flight, now) => {
    const started = d.episodeStartedAt(flight.flightID);
    if (started != null) {
      const kept = since.get(flight.flightID);
      since.set(flight.flightID, kept == null ? Number(started) : Math.min(kept, Number(started)));
      return true;
    }
    return false;
  };

  // Move every mining window the flight holds forward by spanMs (finite values only).
  function shift(flight, spanMs, now) {
    if (!(spanMs > 0)) return false;
    let changed = false;
    for (const op of [flight.lowsecExpedition, flight.miningSiteJourney, flight.gasExpedition, flight.knownSpaceIceExpedition]) {
      if (op && Number.isFinite(op.miningStartedAtMs)) { op.miningStartedAtMs += spanMs; changed = true; }
    }
    const manifest = flight.miningManifest;
    if (manifest && Number.isFinite(manifest.virtualCheckpointAtMs)) {
      manifest.virtualCheckpointAtMs = Math.min(now, manifest.virtualCheckpointAtMs + spanMs); changed = true;
    }
    if (changed) {
      d.mark?.(flight);
      // One line per pause end (Gridcheck reads flight= and extra), never per tick.
      d.log?.({ flightID: flight.flightID, entityID: 0, systemID: flight.currentSystemID, from: "hiding", to: "mining",
        reason: "accrual-resumed", extra: { pausedMs: spanMs }, scope: "involved" });
    }
    return changed;
  }

  // true = hiding or still flying back: the caller skips mining this tick (no write, no mark).
  // false = mining is allowed; the first call after the pause has moved the windows once.
  function gate(flight, now, { arrived = true } = {}) {
    if (pausedSince(flight, now)) return true;
    const began = since.get(flight.flightID);
    if (began == null) return false;
    if (!arrived) return true;
    since.delete(flight.flightID);
    shift(flight, Math.max(0, now - began), now);
    return false;
  }

  // A settle (trip limit, going home) while hiding or just after: pay only the time before the
  // pause. The pause then counts from now, so nothing is shifted twice.
  function settleShift(flight, now) {
    const hiding = pausedSince(flight, now);
    const began = since.get(flight.flightID);
    if (began == null) return false;
    const changed = shift(flight, Math.max(0, now - began), now);
    if (hiding) since.set(flight.flightID, now); else since.delete(flight.flightID);
    return changed;
  }

  return { gate, settleShift, forget: flightID => since.delete(flightID), clear: () => since.clear(), size: () => since.size };
}

module.exports = { createMiningAccrualPause };
