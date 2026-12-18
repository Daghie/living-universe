"use strict";

const { chanceOf } = require("./gankRules");
const { eligibleWings, pickFrom, pruneBlocked, READ_FAILED } = require("./gankEligibility");

// LU hostile-wing hunt state machine. Owner decision 2 Dec 2026: NO combat probes. A wing searches
// for the player with the PREVIOUS hunt logic (hunterIntel sightings and scans: public warp
// destinations, anomalies included, then look with the wing's own sensors), and the hunt commits
// only when a hull really sees the player.
// A factory over ports `d` so it runs without a world:
//   settings() enabled() rng() band(systemID) player(characterID) wings(systemID, now) allFlights()
//   claim(flight, op, now) scan(flight, op, player, now) moveTo(flight, op, candidate, now)
//   wingAt(flight, op, candidate, now) sighted(flight, op, player, now)
//   engage(flight, op, player, now) disengage(flight, op) engaging(flight, op) allowPod(flight, op, atMs)
//   contact(flight, op, player) grounded(flight, op) scannerName(flight) release(flight, op, now)
//   friendly(player, { flight }) (optional, issue 603: truthy = this wing never ganks this player;
//   "standing_read_failed" when the standings could not be read) mark(flight) log(...)
// The check is event-driven: arrivals call checkPlayer, and tick walks the few live ops.
// A hunt is flight.gankOp: hidden -> searching -> engaging, then ended with a result.
const ENGAGE_LIMIT_MS = 10 * 60_000;
// Fail-over: a wing that has been standing on a grid (not in warp) this long without reaching the
// target is bugged or lost, so the op ends. The clock only runs while the wing is on a grid.
const ENGAGE_CONTACT_MS = 60_000;
const ROLL_MEMORY_LIMIT = 2048;

function createGankRuntime(d) {
  const active = new Map();          // flightID -> flight, only flights that carry a gankOp
  const lastRoll = new Map();        // characterID -> ms of the last roll (memory only)
  const stats = { rolls: 0, ganks: 0, failed: 0, killed: 0, done: 0, aborted: 0, notFound: 0,
    positiveStanding: 0, standingReadFailed: 0 };
  const friendly = typeof d.friendly === "function" ? d.friendly : null;
  let adoptedFor = null;

  const settings = () => d.settings();
  const on = () => (typeof d.enabled === "function" ? d.enabled() === true : true);

  // Rebuild the live set once per state object: a restart keeps saved ops, and the wing resumes the
  // search on its schedule.
  function adopt() {
    const key = typeof d.stateKey === "function" ? d.stateKey() : null;
    if (adoptedFor !== null && adoptedFor === key) return;
    adoptedFor = key;
    active.clear();
    for (const flight of d.allFlights()) if (flight && flight.gankOp) active.set(flight.flightID, flight);
  }

  function remember(characterID, now) {
    if (lastRoll.size >= ROLL_MEMORY_LIMIT) lastRoll.delete(lastRoll.keys().next().value);
    lastRoll.set(characterID, now);
  }

  function liveFor(characterID) {
    for (const flight of active.values()) if (flight.gankOp && flight.gankOp.characterID === characterID) return flight;
    return null;
  }

  // The one roll for one arrival. `only` restricts the wings (a wing that just arrived); otherwise
  // every wing in the system is a candidate, and a single roll decides for all of them.
  function checkPlayer(playerInfo, now, only = null) {
    if (!on() || !playerInfo) return { rolled: false, reason: "disabled" };
    adopt();
    const s = settings();
    const characterID = Number(playerInfo.characterID) || 0;
    if (!characterID) return { rolled: false, reason: "no-character" };
    const player = d.player(characterID);
    if (!player || player.present !== true || player.docked || player.cloaked || player.capsule) {
      return { rolled: false, reason: "player-not-targetable" };
    }
    const band = d.band(player.systemID);
    if (!band) return { rolled: false, reason: "band" };
    // A skipped roll is logged (low and null sec only, one line per arrival) so "why did nobody come"
    // has an answer.
    const skip = (reason, detail = "") => {
      if (!only) d.log(`gank no roll for character ${characterID} in ${player.systemID} (${band}): ${reason.replace(/[-_]/g, " ")}${detail}`);
      return { rolled: false, reason };
    };
    if (active.size >= s.maxLiveOps || liveFor(characterID)) return skip("busy");
    if (s.rollDebounceMs > 0 && lastRoll.has(characterID) && now - lastRoll.get(characterID) < s.rollDebounceMs) {
      return skip("debounce", ` (rolled ${Math.round((now - lastRoll.get(characterID)) / 1000)}s ago, guard ${Math.round(s.rollDebounceMs / 1000)}s)`);
    }
    const entries = only || d.wings(player.systemID, now);
    const { ok, refused, readFailed } = eligibleWings(entries, { ...player, characterID }, now, friendly);
    const chosen = pickFrom(ok, d.rng);
    // Issue 603: every wing that could have come flies for a faction that likes this player (or the
    // player's corporation), or its standings could not be read (refused as well, under its own
    // reason so the log is not misread).
    if (!chosen && refused > 0) {
      const liked = refused - readFailed;
      if (!liked) {
        stats.standingReadFailed += 1;
        return skip(READ_FAILED, ` (${readFailed} wing(s) refused: their faction's standing toward you could not be read)`);
      }
      stats.positiveStanding += 1;
      return skip("positive_standing", ` (${liked} wing(s) here fly for a faction with a standing above 0 toward you or your corporation` +
        `${readFailed ? `; ${readFailed} more refused, standing read failed` : ""})`);
    }
    if (!chosen) return skip("no-wing", ` (${entries.length} point-carrying combat wing(s) free here)`);
    remember(characterID, now);
    stats.rolls += 1;
    const percent = chanceOf(band, s);
    if (!(d.rng() * 100 < percent)) {
      if (!only) d.log(`gank roll failed for character ${characterID} in ${player.systemID} (${band}, ${percent}%)`);
      return { rolled: true, gank: false };
    }
    return { rolled: true, gank: start(chosen.flight, player, band, now) };
  }

  function start(flight, player, band, now) {
    const s = settings();
    const op = {
      id: `gank:${flight.flightID}:${now}`, flightID: flight.flightID, characterID: player.characterID,
      targetName: String(player.characterName || ""),
      scannerName: String((typeof d.scannerName === "function" && d.scannerName(flight)) || ""),
      shipID: player.shipID || 0, systemID: player.systemID, band,
      phase: "hidden", startedAtMs: now, searchStartsAtMs: now + s.hiddenMs,
    };
    // Claim first: a patrol scout's journey is handed over while the wing is still free of a gankOp.
    if (!d.claim(flight, op, now)) return false;
    flight.gankOp = op;
    active.set(flight.flightID, flight);
    stats.ganks += 1;
    d.mark(flight);
    d.log(`hostile wing ${op.id} rolled on character ${op.characterID} in ${op.systemID} (${band}, searching)`);
    return true;
  }

  function finish(flight, result, now) {
    const op = flight.gankOp;
    if (!op) { active.delete(flight.flightID); return; }
    try { d.disengage(flight, op); } catch (error) { d.log(`gank disengage failed: ${error.message}`); }
    const s = settings();
    if (s.cooldownMs > 0) {
      flight.gankBlockedUntil = { ...(flight.gankBlockedUntil || {}), [op.characterID]: now + s.cooldownMs };
    }
    delete flight.gankOp;
    active.delete(flight.flightID);
    pruneBlocked(flight, now);
    if (result === "killed") stats.killed += 1;
    else if (result === "done") stats.done += 1;
    else {
      stats.failed += 1; stats.aborted += 1;
      if (result === "lost:not_found") stats.notFound += 1;
    }
    try { d.release(flight, op, now); } catch (error) { d.log(`gank release failed: ${error.message}`); }
    d.mark(flight);
    d.log(`gank ${op.id} ended: ${result}`);
  }

  // The target cloaked, docked, jumped or logged out: give up, and never retry this arrival.
  function playerGone(characterID, now, reason = "left") {
    adopt();
    for (const flight of [...active.values()]) {
      if (flight.gankOp && flight.gankOp.characterID === Number(characterID)) finish(flight, `lost:${reason}`, now);
    }
  }

  // Issue 603: the standing guard holds at the moment of attack too. A standing that turned positive
  // during the search calls the hunt off, with the roll's own reason. One read at the search start
  // and one before the attack.
  function standingRefuses(flight, op, player, now, when) {
    const verdict = friendly ? friendly(player, { flight }) : false;
    if (!verdict) return false;
    const reason = verdict === READ_FAILED ? READ_FAILED : "positive_standing";
    if (reason === READ_FAILED) stats.standingReadFailed += 1;
    else stats.positiveStanding += 1;
    const why = reason === READ_FAILED ? "the standing with the wing's faction could not be read" :
      "has a positive standing with the wing's faction";
    d.log(`gank ${op.id} called off ${when}: character ${op.characterID} ${why} (${reason})`);
    finish(flight, `aborted:${reason}`, now);
    return true;
  }

  // ---- the search (the previous hunt logic; NO probes) ----------------------------------------------------
  function scan(flight, op, player, now) {
    if (typeof d.scan !== "function" || !player || !player.position) return [];
    let candidates = [];
    try { candidates = d.scan(flight, op, player, now) || []; } catch (error) {
      d.log(`gank ${op.id} scan failed: ${error.message}`);
      return [];
    }
    return candidates.filter(candidate => candidate && candidate.position && Number(candidate.anchorID) > 0);
  }

  // Send the wing to the current candidate. False when there is nowhere to send it.
  function moveToCurrent(flight, op, now) {
    const candidate = op.candidates[op.candidateIndex];
    if (!candidate) return false;
    op.candidateStartedAtMs = now;
    let moved = false;
    try { moved = typeof d.moveTo === "function" ? d.moveTo(flight, op, candidate, now) === true : true; } catch (error) {
      d.log(`gank ${op.id} move failed: ${error.message}`);
      moved = false;
    }
    d.mark(flight);
    if (!moved) return nextCandidate(flight, op, now);
    return true;
  }

  function nextCandidate(flight, op, now) {
    op.candidateIndex += 1;
    if (op.candidateIndex >= op.candidates.length) {
      d.log(`gank ${op.id} searched ${op.candidates.length} public destination(s) and found nobody`);
      finish(flight, "lost:not_found", now);
      return false;
    }
    return moveToCurrent(flight, op, now);
  }

  function beginSearch(flight, op, player, now) {
    const s = settings();
    const candidates = scan(flight, op, player, now);
    if (!candidates.length) {
      d.log(`gank ${op.id}: nothing public to search (a safe spot, or the wing is out of scan range)`);
      finish(flight, "lost:not_found", now);
      return false;
    }
    op.phase = "searching";
    op.candidates = candidates;
    op.candidateIndex = 0;
    op.searchEndsAtMs = now + s.searchMs;
    op.nextScanAtMs = now + s.scanIntervalMs;
    d.mark(flight);
    d.log(`gank ${op.id} searching ${candidates.length} public destination(s) in ${op.systemID}`);
    return moveToCurrent(flight, op, now);
  }

  function advance(flight, now) {
    const op = flight.gankOp;
    const player = d.player(op.characterID);
    const gone = !player || player.present !== true || player.systemID !== op.systemID;
    if (gone) return finish(flight, "lost:left", now);
    if (player.docked) return finish(flight, "lost:docked", now);
    if (player.cloaked) return finish(flight, "lost:cloaked", now);
    const s = settings();
    if (op.phase === "hidden") {
      if (now < op.searchStartsAtMs) return undefined;
      // A mark still in warp has no usable position: wait for the landing, then scan from here.
      if (player.warping) return undefined;
      if (standingRefuses(flight, op, player, now, "at the search start")) return undefined;
      beginSearch(flight, op, player, now);
      return undefined;
    }
    if (op.phase === "searching") {
      if (player.warping) return undefined;
      if (typeof d.sighted === "function" && d.sighted(flight, op, player, now) === true) {
        if (standingRefuses(flight, op, player, now, "before the attack")) return undefined;
        op.phase = "engaging";
        op.engageStartedAtMs = now;
        d.engage(flight, op, player, now);
        d.mark(flight);
        d.log(`gank ${op.id} sighted character ${op.characterID} and closed in`);
        return undefined;
      }
      // The previous logic re-scans on its own interval: a mark that moved is a new set of public
      // destinations. An empty set (a safe spot) ends the search.
      if (now >= op.nextScanAtMs) {
        op.nextScanAtMs = now + s.scanIntervalMs;
        const candidates = scan(flight, op, player, now);
        if (!candidates.length) {
          d.log(`gank ${op.id}: the mark left the public destinations and the wing lost it`);
          finish(flight, "lost:not_found", now);
          return undefined;
        }
        const current = op.candidates[op.candidateIndex];
        const index = current ? candidates.findIndex(candidate =>
          Number(candidate.anchorID) === Number(current.anchorID)) : 0;
        op.candidates = candidates;
        op.candidateIndex = Math.max(0, index);
        if (index < 0) { moveToCurrent(flight, op, now); return undefined; }
      }
      if (now >= op.searchEndsAtMs) {
        d.log(`gank ${op.id} search window closed`);
        finish(flight, "lost:not_found", now);
        return undefined;
      }
      const candidate = op.candidates[op.candidateIndex];
      if (!candidate) { nextCandidate(flight, op, now); return undefined; }
      const dwelled = now - op.candidateStartedAtMs >= s.dwellMs &&
        (typeof d.wingAt !== "function" || d.wingAt(flight, op, candidate, now) === true);
      const travelTimedOut = now - op.candidateStartedAtMs >= s.candidateTimeoutMs;
      if (dwelled || travelTimedOut) nextCandidate(flight, op, now);
      return undefined;
    }
    // engaging: the wing is on the player's grid (a sighting is what committed it). The hunt order
    // is kept fresh; contact, pod and timeout rules are the old ones.
    if (player.warping) return finish(flight, "lost:warp", now);
    if (typeof d.contact === "function") {
      if (d.contact(flight, op, player)) {
        if (!op.contactAtMs) { op.contactAtMs = now; d.mark(flight); }
        delete op.leftGridAtMs;
      } else if (op.contactAtMs) {
        // It reached the target and has since left the grid (it fled, or it is gone): the fight is
        // over after a minute.
        if (!op.leftGridAtMs) op.leftGridAtMs = now;
        else if (now - op.leftGridAtMs > ENGAGE_CONTACT_MS) return finish(flight, "done", now);
      }
    }
    // Contact is read first, so a wing that lands on the last tick still counts.
    if (!op.contactAtMs && typeof d.contact === "function") {
      const grounded = typeof d.grounded === "function" ? d.grounded(flight, op) : true;
      if (!grounded) delete op.groundedAtMs;                       // in warp or not here yet: the clock waits
      else if (!op.groundedAtMs) op.groundedAtMs = now;
      if (op.groundedAtMs && now - op.groundedAtMs > ENGAGE_CONTACT_MS) return finish(flight, "lost:no-contact", now);
    }
    if (player.capsule) {
      if (op.band !== "null") return finish(flight, "killed", now);     // low sec never takes the pod
      if (!op.podAllowedAtMs) {
        op.podAllowedAtMs = now + s.podDelayMs;                          // null sec: a few seconds of grace first
        d.allowPod(flight, op, op.podAllowedAtMs);
        d.mark(flight);
      }
    }
    if (now - op.engageStartedAtMs > ENGAGE_LIMIT_MS) return finish(flight, "done", now);
    if (d.engaging(flight, op) === false) {
      return finish(flight, op.contactAtMs || typeof d.contact !== "function" ? "done" : "lost:no-contact", now);
    }
    return undefined;
  }

  function tick(now) {
    if (!on()) return 0;
    adopt();
    let n = 0;
    for (const flight of [...active.values()]) {
      n += 1;
      try { advance(flight, now); } catch (error) {
        d.log(`gank op failed: ${error.stack || error.message}`);
        finish(flight, "failed:error", now);
      }
    }
    return n;
  }

  // Every op ends: the master switch was turned off, or the world is stopping.
  function cleanup(now) {
    adopt();
    for (const flight of [...active.values()]) finish(flight, "aborted:disabled", now);
    lastRoll.clear();
  }

  function describe() {
    return { live: active.size, stats: { ...stats } };
  }

  return { checkPlayer, playerGone, tick, cleanup, describe, liveFor, active, stats };
}

module.exports = { createGankRuntime, ENGAGE_LIMIT_MS, ENGAGE_CONTACT_MS };
