"use strict";

const path = require("path");
const { sameHuntTarget } = require(path.join(__dirname, "pirateHuntTarget"));
const { createFlightAssignments } = require(path.join(__dirname, "livingFlightAssignments"));
const { isScout, patrolOwner } = require("../../../_secondary/pirateScouts");
const LIMITS = Object.freeze({ durationMs: 300000, stalkMs: 10000,
  cooldownMs: 120000, maxSupport: 3, maxCandidates: 64, maxHops: 6 });
const copy = value => JSON.parse(JSON.stringify(value));

// Pick recent evidence, without estimating loot or the odds of winning. This was a module of its
// own with one caller, which passed it an argument it did not take; the ranking it decides is the
// coordinator's, so it lives beside the two places that rank.
function judgeReport(report, now) {
  if (!report || report.source === "local" || report.expiresAtMs <= now) return null;
  return { score: Number(report.observedAtMs) || 0 };
}

function createPirateHuntCoordinator(d) {
  const assignments = createFlightAssignments({ journeys: d.journeys,
    available: f => d.available(f), pinned: (f, now) => d.pinned?.(f, now) });
  // What an order carries as its target has to be an entity the receiving scene can look up, so
  // it is resolved at the moment the order is written rather than stored back onto the report.
  const targetID = report => (d.targetEntityID ? d.targetEntityID(report) : report.targetID);
  const canTarget = (flight, report) => !d.canTarget || d.canTarget(flight, report);
  // Narrower than canTarget, and it only keeps a report off the extra target list: false ends no hunt.
  const isPrey = (flight, report) => (d.isPrey ? d.isPrey(flight, report) : canTarget(flight, report));
  const handoff = f => ({ handoffOwnerID: patrolOwner(f) });
  function note(leader, phase, reason, now) {
    const h = leader.pirateHunt;
    if (h.phase === phase && h.reason === reason) return;
    Object.assign(h, { phase, reason, changedAtMs: now });
    h.trace = [...(h.trace || []), { atMs: now, phase, reason }].slice(-24);
    d.log(leader, reason);
    d.mark(leader);
  }
  function members(leader) {
    return [leader, ...leader.pirateHunt.supportIDs.map(d.flight).filter(Boolean)];
  }
  function issue(leader, now) {
    const h = leader.pirateHunt;
    if (!Array.isArray(h.scoutIDs)) h.scoutIDs =
      (d.scouts ? d.scouts(leader) : leader.actorIDs).slice(0, 2);
    for (const f of members(leader)) {
      const report = h.scoutTargets?.[f.flightID] || h.report;
      d.order(f, {
      huntID: h.id, mode: h.phase === "committed" ? "committed" : f === leader ? "stalking" : "staging",
      scoutIDs: f === leader ? h.scoutIDs : [], tackleIDs: h.tackleIDs || [],
      attackReleased: h.attackReleased === true, rendezvous: h.rendezvous || null,
      targetID: targetID(report), report,
      untilMs: h.phase === "committed" ? now + 60000 : Math.min(h.untilMs, h.report.expiresAtMs),
      });
    }
  }
  // b22 B5 item 4: the budget (sharedHuntBudget) is optional; without one every hunt is native, as before. A SMALL hunt's id ends in
  // ':small:' (no new saved field); its player is the report's own targetCharacterID.
  const SMALL_TAG = ":small:";
  const budget = d.budget || null;
  const playerOf = report => report && Number(report.targetCharacterID) > 0 && !report.targetActorID && !report.targetFlightID &&
    !report.targetNpcCorporationID ? Number(report.targetCharacterID) : 0;
  const isSmall = h => String(h && h.id || "").endsWith(SMALL_TAG);
  const roleOf = f => isScout(f) ? "scout" : "combat";
  const liveCalls = (P, faction) => d.liveCalls ? d.liveCalls(P, faction) : 0;
  // END = the coordinator has ended the hunt AND no live same-faction call against P remains (the budget decides).
  function budgetEnded(leader, h, now) {
    if (!budget) return;
    const P = playerOf(h.report);
    if (!P) return;
    const rec = budget.get(P);
    if (rec && rec.lease && rec.huntID === h.id) {
      for (const f of members(leader)) budget.spend(rec, f.flightID);
      budget.huntEnded(P, h.id);
      budget.tryEnd(P, liveCalls(P, rec.faction), now);
    }
    // the extra scout targets' secondary leases end with the hunt (their own closing state: live calls against them)
    for (const r of Object.values(h.scoutTargets || {})) {
      const P2 = playerOf(r), rec2 = P2 && P2 !== P ? budget.get(P2) : null;
      if (rec2 && rec2.lease && rec2.huntID === h.id) { budget.huntEnded(P2, h.id); budget.tryEnd(P2, liveCalls(P2, rec2.faction), now); }
    }
  }
  // C-W2: the budget is memory only. On a freshly loaded world rebuild it from the saved hunt rows (after the SMALL
  // retire): a BIG hunt still out gets its lease back, an ended hunt the rest of its cooldown.
  function restoreBudget(flights, now) {
    if (!budget) return;
    for (const f of flights) for (const h of [f.lastPirateHunt, f.pirateHunt]) {
      const P = h && playerOf(h.report);
      if (!P) continue;
      const live = h === f.pirateHunt && h.phase !== "returning";
      if (live && isSmall(h)) continue;
      const faction = d.factionOf ? d.factionOf(f) : 0;
      budget.restore(P, { mode: isSmall(h) ? "small" : "big", faction, huntID: h.id, leaderFlightID: f.flightID,
        // A saved end time is never missing (null would read as "still out") and never ahead of the clock.
        startedAtMs: h.startedAtMs, endedAtMs: live ? null : Math.min(now, Number(h.changedAtMs ?? h.startedAtMs) || 0), now });
      if (!live) continue;
      for (const report of Object.values(h.scoutTargets || {})) {
        const P2 = playerOf(report);
        if (P2 && P2 !== P) budget.claimSecondary(P2, { faction, huntID: h.id, leaderFlightID: f.flightID, now });
      }
    }
  }
  function end(leader, reason, now) {
    const h = leader.pirateHunt;
    if (!h || h.phase === "returning") return;
    note(leader, "returning", reason, now);
    budgetEnded(leader, h, now);
    for (const f of members(leader)) {
      d.order(f, { mode: "returning", targetID: targetID(h.report), report: h.report });
      d.clear(f, now);
      if (f.missionJourney?.ownerID === h.id) d.journeys.returnHome(f.flightID, h.id, now);
      f.huntCooldownUntilMs = now + LIMITS.cooldownMs;
      d.mark(f);
    }
  }
  function destination(report) {
    const systemID = report.source === "gate" ? report.location?.exitSystemID : report.systemID;
    if (!d.safe(systemID)) return null;
    return d.anchor(systemID, report);
  }
  function viable(flight, target) {
    if (d.permits && (!target || !d.permits(flight, target.systemID))) return false;
    const path = target && d.journeys.pathTo(flight.currentSystemID, target.systemID);
    const back = target && d.journeys.pathTo(target.systemID,
      flight.missionJourney?.home.systemID || flight.currentSystemID);
    return Boolean(path && back && path.length <= LIMITS.maxHops + 1 &&
      back.length <= (isScout(flight) ? 25 : LIMITS.maxHops + 1) && path.every(d.safe) && back.every(d.safe));
  }
  // opts.shared: the reports come from the faction-shared index, so the observer need not be this leader (item 4).
  function start(leader, reports, now, opts = {}) {
    if (d.permits && !d.permits(leader, leader.currentSystemID)) return false;
    if (!reports.some(r => r.source !== "local" && r.expiresAtMs > now)) return false;
    if (leader.pirateHunt || leader.huntLeaderID ||
        now < (leader.huntCooldownUntilMs || 0) || !assignments.ready(leader, now, handoff(leader))) return false;
    const index = d.huntIndex ? d.huntIndex() : null;   // D1: the pass's hunt count and held targets, not a scan per attempt
    if ((index ? index.count : d.flights().filter(f => f.pirateHunt).length) >= 32) return false;
    const home = d.affiliation(leader);
    const ranked = reports.map(report => ({ report, value: judgeReport(report, now) }))
      .filter(r => r.value && canTarget(leader, r.report) && (opts.shared === true || r.report.observerFlightID === leader.flightID) &&
        r.report.observedAtMs > (leader.huntCancelledAtMs || 0))
      .sort((a, b) => b.value.score - a.value.score);
    if (!ranked.length) return false;
    // the home-defender keep-back runs after ranking (same result: false either way), so a leader with nothing to hunt never scans
    if (!isScout(leader) && d.atHome(leader) && !d.flights().some(f => f !== leader && !f.huntLeaderID &&
        d.atHome(f) && d.affiliation(f).corporationID === home.corporationID &&
        d.affiliation(f).baseID === home.baseID && assignments.ready(f, now))) return false;
    for (const { report, value } of ranked) {
      if (index ? index.active.has("i:" + report.targetID) || Boolean(report.targetActorID && index.active.has("a:" + report.targetActorID))
        : d.flights().some(f => f.pirateHunt && f.pirateHunt.phase !== "returning" &&
          sameHuntTarget(f.pirateHunt.report, report))) continue;
      const target = destination(report);
      if (!target || !viable(leader, target)) continue;
      // Item 4: the mode is drawn once, here, just before the first real claim; prepare() stores nothing, so a failed claim consumes none.
      const P = budget ? playerOf(report) : 0;
      let verdict = null;
      if (P) {
        verdict = budget.prepare({ characterID: P, reportID: `${report.observerFlightID}:${report.observedAtMs}:${report.systemID}`,
          own: opts.shared !== true, bigGate: () => d.bigGate ? d.bigGate(report) === true : false, now });
        if (!verdict.ok) continue;
      } else if (opts.shared === true) continue;   // the shared index carries players only
      const id = `pirate-hunt:${leader.flightID}:${now}${verdict && verdict.mode === "small" ? SMALL_TAG : ""}`;
      // Reserve the scout at its current public staging anchor. Its sensors
      // alone decide whether an in-system warp destination is actionable.
      const stage = d.anchor(leader.currentSystemID, report);
      if (!stage || !assignments.claim(leader,
        { ownerID: id, kind: "pirate_hunt", destination: stage, holdPosition: true, preserveHome: isScout(leader) }, now, handoff(leader)).success) continue;
      leader.pirateHunt = { id, report: copy(report), value, startedAtMs: now,
        untilMs: now + LIMITS.durationMs, supportIDs: [], retries: 0, phase: "new",
        scoutIDs: d.scouts ? d.scouts(leader).slice(0, 2) : leader.actorIDs.slice(0, 2),
        initialHulls: d.hulls(leader), homeSystemID: leader.currentSystemID };
      leader.huntLeaderID = leader.flightID;
      if (verdict) budget.commit(verdict, { characterID: P, faction: d.factionOf ? d.factionOf(leader) : 0, huntID: id,
        leaderFlightID: leader.flightID, leaderRole: roleOf(leader), leaderGen: d.generationOf ? d.generationOf(leader) : 0, now });
      leader.huntTravel = { untilMs: now + LIMITS.durationMs, jumps: 0, observedAtMs: 0 };
      leader.huntReport = copy(report);
      note(leader, "stalking", "scout-discovery", now);
      issue(leader, now);
      return true;
    }
    return false;
  }
  function requestSupport(leader, target, now) {
    const h = leader.pirateHunt;
    const affiliation = d.affiliation(leader);
    const dedicated = isScout(leader);
    const pool = d.flights().filter(f => f !== leader && !f.huntLeaderID &&
      (!dedicated || !isScout(f)) && assignments.ready(f, now));
    const defendersByBase = new Map();
    const baseKey = f => { const a = d.affiliation(f); return `${a.corporationID}:${a.baseID}`; };
    for (const f of pool) if (d.atHome(f)) {
      const key = baseKey(f);
      defendersByBase.set(key, (defendersByBase.get(key) || 0) + 1);
    }
    const candidates = pool.filter(f => {
      const a = d.affiliation(f);
      return (a.corporationID === affiliation.corporationID ||
        (affiliation.allianceID > 0 && a.allianceID === affiliation.allianceID)) &&
        (h.targets || [h.report]).every(report => canTarget(f, report));
    }).map(f => ({ f, hops: dedicated ? d.journeys.pathTo(f.currentSystemID, target.systemID)?.length ?? Infinity : 0 }))
      .sort((a, b) => a.hops - b.hops || Number(d.affiliation(b.f).corporationID === affiliation.corporationID) -
        Number(d.affiliation(a.f).corporationID === affiliation.corporationID) || a.f.flightID.localeCompare(b.f.flightID))
      .map(c => c.f);
    const needed = dedicated ? d.targetStrength(h.targets || [h.report]) * 1.5 : Infinity;
    let strength = dedicated ? h.supportIDs.map(d.flight).filter(f => f && !isScout(f))
      .reduce((sum, f) => sum + d.strength(f), 0) : 0;
    let combatCount = dedicated ? h.supportIDs.map(d.flight).filter(f => f && !isScout(f)).length : h.supportIDs.length;
    let examined = 0;
    const small = budget && isSmall(h) ? budget.smallOf(playerOf(h.report)) : null;
    for (const candidate of candidates) {
      if (++examined > LIMITS.maxCandidates || combatCount >= (dedicated ? 6 : LIMITS.maxSupport) || strength >= needed) break;
      if (small && budget.free(small).combat <= 0) break;   // SMALL: no free combat slot, nothing is reserved
      // Keep at least one uncommitted flight for this corporation at this base.
      const key = baseKey(candidate);
      const homeCount = defendersByBase.get(key) || 0;
      if ((d.atHome(candidate) && homeCount < 2) || !viable(candidate, target)) continue;
      const stage = d.stagingAnchor && !h.report.virtual ? d.stagingAnchor(target.systemID, h.report) : target;
      if (!stage) continue;
      const result = assignments.claim(candidate,
        { ownerID: h.id, kind: "pirate_hunt_support", destination: stage }, now);
      if (!result.success) continue;
      if (small) budget.take(small, candidate.flightID, "combat", d.generationOf ? d.generationOf(candidate) : 0, h.id);
      candidate.huntLeaderID = leader.flightID;
      if (d.atHome(candidate)) defendersByBase.set(key, homeCount - 1);
      candidate.receivedHuntReport = copy(h.report);
      h.supportIDs.push(candidate.flightID);
      combatCount++;
      h.initialHulls += d.hulls(candidate);
      if (dedicated) strength += d.strength(candidate);
      d.order(candidate, { mode: "staging", targetID: targetID(h.report), report: h.report });
      d.mark(candidate);
      note(leader, h.phase, `support-reserved:${candidate.flightID}`, now);
    }
    if (!h.supportIDs.length) note(leader, h.phase, "support-declined-or-home-defense", now);
  }
  function requestScouts(leader, target, now) {
    const h = leader.pirateHunt;
    const targets = (h.targets || []).filter(r => !sameHuntTarget(r, h.report));
    h.scoutTargets ||= {};
    const assigned = new Set(Object.values(h.scoutTargets).map(r => r.targetActorID || r.targetID));
    const a = d.affiliation(leader);
    const small = budget && isSmall(h) ? budget.smallOf(playerOf(h.report)) : null;
    if (small && budget.free(small).scout <= 0) return;   // SMALL: one scout gang in total
    const candidates = d.flights().filter(f => isScout(f) && f !== leader && !f.huntLeaderID &&
      assignments.ready(f, now, handoff(f)) && (d.affiliation(f).corporationID === a.corporationID ||
      (a.allianceID > 0 && d.affiliation(f).allianceID === a.allianceID)))
      .map(f => ({ f, path: d.journeys.pathTo(f.currentSystemID, target.systemID) }))
      .filter(c => c.path && c.path.length <= 3).sort((a, b) => a.path.length - b.path.length);
    for (const report of targets.slice(0, 4)) {
      if (Object.keys(h.scoutTargets).length >= 4 || (small && budget.free(small).scout <= 0)) break;
      if (assigned.has(report.targetActorID || report.targetID)) continue;
      // one hunt per player: a player already hunted by another hunt is not assigned a gang (CPL note 1)
      const P2 = budget ? playerOf(report) : 0;
      if (P2 && P2 !== playerOf(h.report) && budget.isHunted(P2) && budget.get(P2).huntID !== h.id) continue;
      for (const { f } of candidates) {
        if (f.huntLeaderID || !canTarget(f, report) || !viable(f, target)) continue;
        if (!assignments.claim(f, { ownerID: h.id, kind: "pirate_hunt_support", destination: target, preserveHome: true }, now, handoff(f)).success) continue;
        if (small) budget.take(small, f.flightID, "scout", d.generationOf ? d.generationOf(f) : 0, h.id);
        f.huntLeaderID = leader.flightID;
        h.supportIDs.push(f.flightID);
        h.scoutTargets[f.flightID] = copy(report);
        if (P2 && P2 !== playerOf(h.report)) budget.claimSecondary(P2, { faction: d.factionOf ? d.factionOf(leader) : 0, huntID: h.id, leaderFlightID: leader.flightID, now });
        d.mark(f);
        break;
      }
    }
  }
  function update(leader, reports, now) {
    const h = leader.pirateHunt;
    if (!h) return;
    if (h.phase === "returning") {
      for (const f of members(leader)) d.order(f, { mode: "returning", targetID: targetID(h.report), report: h.report });
      if (members(leader).every(f => f.missionJourney?.ownerID !== h.id)) {
        for (const f of members(leader)) { f.huntLeaderID = null; d.order(f, null); d.mark(f); }
        leader.lastPirateHunt = copy(h);
        leader.pirateHunt = null;
        d.mark(leader);
      }
      return;
    }
    if (members(leader).some(f => !canTarget(f, h.report) ||
        h.scoutTargets?.[f.flightID] && !canTarget(f, h.scoutTargets[f.flightID]))) {
      return end(leader, "own-faction-or-unresolved-target", now);
    }
    const newer = reports.filter(r => sameHuntTarget(r, h.report) && r.source !== "local" &&
      r.expiresAtMs > now && (r.observedAtMs > h.report.observedAtMs ||
      (r.observedAtMs === h.report.observedAtMs && r.source === "gate" && h.report.source !== "gate")))
      .sort((a, b) => b.observedAtMs - a.observedAtMs)[0];
    if (newer) { h.report = copy(newer); h.value = judgeReport(newer, now) || h.value; }
    const target = destination(h.report);
    if (d.permits && (!target || !d.permits(leader, target.systemID) || !d.permits(leader, leader.currentSystemID))) {
      return end(leader, "outside-lowsec-assignment", now);
    }
    if (!target || (leader.missionJourney && !d.safe(leader.currentSystemID))) return end(leader, "highsec-or-no-actionable-location", now);
    let ships = members(leader);
    const visible = ships.some(f => d.near(f, h.report, now));
    if ((h.phase !== "committed" && (now >= h.untilMs || (leader.huntTravel?.jumps || 0) >= LIMITS.maxHops)) ||
        (h.report.expiresAtMs <= now && !(h.phase === "committed" && visible))) {
      return end(leader, "evidence-or-expedition-budget-exhausted", now);
    }
    if (!ships.some(f => f.missionJourney?.ownerID === h.id)) return end(leader, "fleet-lost", now);
    if (!leader.missionJourney && h.phase !== "committed") return end(leader, "scout-lost", now);
    leader.huntReport = copy(h.report);
    if (isScout(leader)) {
      const known = [h.report, ...reports.filter(r => r.source === "sighting" &&
        r.systemID === h.report.systemID && r.expiresAtMs > now && ships.every(f => isPrey(f, r)))];
      h.targets = [...new Map(known.map(r => [r.targetActorID || r.targetID, r])).values()].slice(0, 16);
      for (const [id, previous] of Object.entries(h.scoutTargets || {})) {
        const newer = h.targets.find(r => sameHuntTarget(r, previous));
        if (newer) h.scoutTargets[id] = copy(newer);
      }
    }
    if (leader.missionJourney && h.report.source === "gate" && h.report.systemID === leader.currentSystemID &&
        target.systemID !== leader.currentSystemID) {
      if (!d.follow(leader, h.report, now)) return end(leader, "pursuit-route-declined", now);
    }
    if (leader.missionJourney && !viable(leader, target)) return end(leader, "no-bounded-return", now);
    if ((isScout(leader) ? visible : h.phase !== "committed" && now - h.startedAtMs >= LIMITS.stalkMs) && now >= (h.nextSupportAtMs || 0)) {
      requestSupport(leader, target, now);
      if (isScout(leader)) requestScouts(leader, target, now);
      h.nextSupportAtMs = now + 15000;
      ships = members(leader);
    }
    for (const f of ships.slice(1)) {
      f.receivedHuntReport = copy(h.report);
      if (f.missionJourney?.ownerID === h.id && viable(f, target) &&
          (f.missionJourney.pending?.destination || f.missionJourney.destination).systemID !== target.systemID) {
        const stage = d.stagingAnchor && !h.report.virtual ? d.stagingAnchor(target.systemID, h.report) : target;
        if (stage) d.journeys.divert(f.flightID, h.id, stage, now);
      }
    }
    const ready = ships.filter(f => (d.ready || d.near)(f, h.report, now));
    const tacklers = ready.filter(f => d.tackle(f, h.report, now));
    // Tacklers are named from the hulls that carry a point when the seam can say
    // which those are (owner, 28 Oct 2026); scouts may be any hull.
    const tackleHulls = f => (d.tacklers ? d.tacklers(f) : d.scouts ? d.scouts(f) : f.actorIDs);
    const selected = isScout(leader) ? tacklers.filter(isScout).flatMap(f => tackleHulls(f).slice(0, 1)) :
      tacklers.length ? tackleHulls(tacklers[0]).slice(0, 2) : [];
    if (h.phase === "committed" && !h.attackReleased && selected.length &&
        (!h.tackleIDs?.length || (d.alive && !h.tackleIDs.some(id => d.alive(ships, id))))) {
      h.tackleIDs = selected;
    }
    if (h.phase !== "committed" && (isScout(leader) || now - h.startedAtMs >= LIMITS.stalkMs) && visible &&
        selected.length && (isScout(leader) ? ships.some(f => f !== leader && !isScout(f) &&
          (d.inSystem ? d.inSystem(f, h.report) : f.currentSystemID === h.report.systemID)) : ready.some(f => f !== leader))) {
      h.tackleIDs = selected;
      note(leader, "committed", "confirmed-nearby-support-and-fitted-tackle", now);
    } else if (h.phase !== "committed") note(leader, "stalking", "waiting-for-support-and-tackle", now);
    if (h.phase === "committed") {
      if (isScout(leader)) h.tackleIDs = [...new Set([...(h.tackleIDs || []), ...selected])];
      const point = d.tackled?.(ships, h.report, now);
      if (point) { h.attackReleased = true; h.rendezvous = copy(point); }
    }
    issue(leader, now);
    d.mark(leader);
  }
  return { start, update, end, viable, restoreBudget };
}

module.exports = { createPirateHuntCoordinator, judgeReport, LIMITS };
