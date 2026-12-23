"use strict";

// b22 B5 / item 4 (SPEC-b22-B5-item4-r6-20261109, CPL fb0513c4): the shared hunt budget. Pure memory-only state: no world reads, timers,
// saves or logs. One live hunt per player (stable character ID); a hunt is SMALL (<= 2 combat gangs + 1 scout gang in total, help calls
// included, no replacements) or BIG (the native b20 hunt and help limits, no ceiling of its own).
//
//   prepare(args) -> { ok, mode } | { ok:false, reason }   read-only: nothing is stored, so a failed claim consumes nothing (row 9).
//   commit(prepared, claim)                                the one write: the lease, once the first real claim has succeeded.
//   get(P)                                                 the record (ONE Map.get per admission); smallOf(P) = it only if SMALL + live.
//   free / take / rejoin / spend                           the SMALL slots: (flightID, generation at claim, role).
//   huntEnded(P, huntID) + tryEnd(P, liveCalls, now)       END = coordinator ended AND no live same-faction call against P.
//   endCheck(...) / retire(now, max)                       the existing 2 s pass: leases only, and <= 32 retirement visits (cursor).
//
// Simulation time only. A deadline is compared, never recomputed (max of old and new), so a numeric clock rollback never shortens one,
// and a lease is released by END only, never by time.

const crypto = require("crypto");

const VERSION = 1;
const MAX_KEYS = 4096;
const SMALL_COMBAT = 2, SMALL_SCOUT = 1;
const MIN = 60_000;
const DEFAULTS = Object.freeze({ smallPercent: 80, smallCooldownMs: 30 * MIN, bigCooldownMs: 60 * MIN, bigMinGangPlayers: 2, bigMinClassRank: 2 });

const finite = value => typeof value === "number" && Number.isFinite(value);
const inRange = (value, lo, hi) => finite(value) && value >= lo && value <= hi;
// Invalid values fall back to the documented default, key by key (row 15).
function normalizeConfig(raw = {}) {
  const c = raw && typeof raw === "object" ? raw : {};
  return {
    smallPercent: inRange(c.smallPercent, 0, 100) ? c.smallPercent : DEFAULTS.smallPercent,
    smallCooldownMs: inRange(c.smallCooldownMs, 0, 7 * 24 * 60 * MIN) ? c.smallCooldownMs : DEFAULTS.smallCooldownMs,
    bigCooldownMs: inRange(c.bigCooldownMs, 0, 7 * 24 * 60 * MIN) ? c.bigCooldownMs : DEFAULTS.bigCooldownMs,
    bigMinGangPlayers: inRange(c.bigMinGangPlayers, 1, 64) && Number.isInteger(c.bigMinGangPlayers) ? c.bigMinGangPlayers : DEFAULTS.bigMinGangPlayers,
    bigMinClassRank: inRange(c.bigMinClassRank, 0, 5) && Number.isInteger(c.bigMinClassRank) ? c.bigMinClassRank : DEFAULTS.bigMinClassRank,
  };
}

// One hash per claim attempt (H6): the same sighting always draws the same number, so a retry cannot fish for BIG.
function unit(characterID, reportID) {
  return crypto.createHash("sha1").update(`${VERSION}:${characterID}:${reportID}`).digest().readUInt32BE(0) / 4294967296;
}

// The sortie claim of a gang (CPL ruling 1d): { actorID: stockGeneration } of its LIVE hulls, taken once when a slot is claimed (memory only,
// <= a few actors). stockGeneration moves only on a loss, a capsule loss, a settled-token draw (a new issue) and the base-only refits that issue a
// new hull; never on ammo, drones, damage or a top-up. A slot is SPENT only when a live hull's (actorID, stockGeneration) is not in its claim
// (a replacement hull or a new pilot); a hull that merely dies or leaves leaves the rest of the gang in the claim.
function sortieClaim(actorList) {
  const claim = {};
  for (const actor of actorList || []) if (actor && actor.actorID !== undefined) claim[actor.actorID] = Number(actor.stockGeneration) || 0;
  return claim;
}
const fits = (claim, current) => {
  for (const id of Object.keys(current || {})) if (!claim || claim[id] !== current[id]) return false;
  return true;
};

function createSharedHuntBudget(options = {}) {
  const config = () => normalizeConfig(options.config ? options.config() : {});
  const maxKeys = options.maxKeys > 0 ? options.maxKeys : MAX_KEYS;
  const records = options.records || new Map();   // characterID -> record; the ONE map, hard capped (options.records: a test counts its reads)
  const leased = new Set();     // characterIDs that hold a live lease (the only keys the END check visits)
  let cursor = null;            // persistent retirement iterator over `records` (H1)

  function prepare({ characterID, reportID, own = false, bigGate = null, now = 0 }) {
    const key = Number(characterID) || 0;
    if (!(key > 0)) return { ok: false, reason: "no-player" };
    const rec = records.get(key);                       // the one Map.get
    if (rec && rec.lease) return { ok: false, reason: "live" };
    if (!rec && records.size >= maxKeys) return { ok: false, reason: "capacity" };
    const cfg = config();
    if (!own) {
      if (rec && now < rec.smallUntil) return { ok: false, reason: "cooldown" };
      return { ok: true, mode: "small", cfg };
    }
    // Own sighting: 80/20, BIG only through the gates. The cooldown gates shared-origin SMALL only.
    const wantsBig = unit(key, reportID) * 100 >= cfg.smallPercent;
    const big = wantsBig && !(rec && now < rec.bigUntil) && typeof bigGate === "function" && bigGate() === true;
    return { ok: true, mode: big ? "big" : "small", cfg };
  }

  function commit(prepared, { characterID, faction, huntID, leaderFlightID, leaderRole, leaderGen, now = 0 }) {
    const key = Number(characterID);
    let rec = records.get(key);
    if (!rec) { rec = { key, smallUntil: 0, bigUntil: 0 }; records.set(key, rec); }
    Object.assign(rec, { mode: prepared.mode, lease: true, faction, huntID, leaderFlightID, coordEnded: false, cfg: prepared.cfg,
      claimedAtMs: now, slots: prepared.mode === "small" ? [{ flightID: String(leaderFlightID), claim: norm(leaderGen),
        role: leaderRole === "scout" ? "scout" : "combat", ownerID: huntID, spent: false }] : [] });
    leased.add(key);
    return rec;
  }

  // A hunt's extra scout target (CPL note 1): one hunt per player covers every player a hunt assigns a gang to. The lease is a
  // 'secondary' one (no slots, no cooldown at END) held under the primary hunt's id; refused when the player is already hunted.
  function claimSecondary(characterID, { faction, huntID, leaderFlightID, now = 0 }) {
    const key = Number(characterID) || 0;
    if (!(key > 0)) return false;
    let rec = records.get(key);
    if (rec && rec.lease) return rec.huntID === huntID;
    if (!rec) { if (records.size >= maxKeys) return false; rec = { key, smallUntil: 0, bigUntil: 0 }; records.set(key, rec); }
    Object.assign(rec, { mode: "secondary", lease: true, faction, huntID, leaderFlightID, coordEnded: false, cfg: config(), claimedAtMs: now, slots: [] });
    leased.add(key);
    return true;
  }
  // C-W2: after a restart, from a saved hunt row. endedAtMs null = the hunt is still out (its lease back, no slots); else the
  // cooldown it left, counted from the time it turned home. Nothing is stored for a cooldown already over.
  function restore(characterID, { mode, faction, huntID, leaderFlightID, startedAtMs, endedAtMs = null, now = 0 }) {
    const key = Number(characterID) || 0;
    if (!(key > 0)) return false;
    const cfg = config();
    const until = endedAtMs === null ? 0 : (Number(endedAtMs) || 0) + (mode === "small" ? cfg.smallCooldownMs : cfg.bigCooldownMs);
    if (endedAtMs !== null && until <= now) return false;
    let rec = records.get(key);
    if (!rec) { if (records.size >= maxKeys) return false; rec = { key, smallUntil: 0, bigUntil: 0 }; records.set(key, rec); }
    if (endedAtMs !== null) {
      if (mode === "small") rec.smallUntil = Math.max(rec.smallUntil, until); else rec.bigUntil = Math.max(rec.bigUntil, until);
      return true;
    }
    if (rec.lease) return rec.huntID === huntID;
    Object.assign(rec, { mode, lease: true, faction, huntID, leaderFlightID, coordEnded: false, cfg, claimedAtMs: startedAtMs, slots: [] });
    leased.add(key);
    return true;
  }
  const isHunted = characterID => { const rec = records.get(Number(characterID)); return Boolean(rec && rec.lease); };

  const get = characterID => records.get(Number(characterID));
  const smallOf = characterID => { const rec = records.get(Number(characterID)); return rec && rec.lease && rec.mode === "small" ? rec : null; };

  function free(rec) {
    let combat = SMALL_COMBAT, scout = SMALL_SCOUT;
    for (const slot of rec.slots) if (slot.role === "scout") scout--; else combat--;
    return { combat: Math.max(0, combat), scout: Math.max(0, scout) };
  }
  const slotOf = (rec, flightID) => rec.slots.find(s => s.flightID === String(flightID));
  // A free slot of this role; the same hull in the same sortie asking again keeps its own slot. A spent slot or a new generation
  // (a recovered or replacement hull) never gets one: that IS the owner's 'no replacement'.
  const norm = claim => ({ ...(claim && typeof claim === "object" ? claim : {}) });
  // the same gang asking again: still inside its claim -> kept; a replacement hull / new pilot -> spent for good (no refill)
  function admit(slot, current) {
    if (slot.spent) return false;
    if (!fits(slot.claim, current)) { slot.spent = true; return false; }
    return true;
  }
  function take(rec, flightID, role, current, ownerID) {
    const own = slotOf(rec, flightID);
    if (own) return admit(own, current);
    const left = free(rec);
    if ((role === "scout" ? left.scout : left.combat) <= 0) return false;
    rec.slots.push({ flightID: String(flightID), claim: norm(current), role: role === "scout" ? "scout" : "combat", ownerID: ownerID || null, spent: false });
    return true;
  }
  function rejoin(rec, flightID, current) {
    const own = slotOf(rec, flightID);
    return Boolean(own) && admit(own, current);
  }
  function spend(rec, flightID) {
    const own = slotOf(rec, flightID);
    if (own) own.spent = true;
  }

  const huntEnded = (characterID, huntID) => {
    const rec = records.get(Number(characterID));
    if (rec && rec.lease && (huntID === undefined || rec.huntID === huntID)) rec.coordEnded = true;
  };
  // END: coordinator ended AND no live same-faction call against P. Releases the lease and sets the deadline on the same record.
  function tryEnd(characterID, liveCalls, now = 0) {
    const key = Number(characterID);
    const rec = records.get(key);
    if (!rec || !rec.lease || !rec.coordEnded || liveCalls > 0) return false;
    rec.lease = false; leased.delete(key);
    if (rec.mode === "secondary") { /* no cooldown: it was never a hunt of its own */ }
    else if (rec.mode === "small") rec.smallUntil = Math.max(rec.smallUntil, now + rec.cfg.smallCooldownMs);
    else rec.bigUntil = Math.max(rec.bigUntil, now + rec.cfg.bigCooldownMs);
    rec.slots = [];
    return true;
  }
  // The 2 s pass: visits live leases only. `huntAlive(rec)` is the fail-safe for a hunt that vanished without an end call.
  function endCheck(now, liveCallsOf, huntAlive, slotNow) {
    let visits = 0;
    for (const key of [...leased]) {
      const rec = records.get(key);
      visits++;
      if (!rec.coordEnded && huntAlive && !huntAlive(rec)) rec.coordEnded = true;
      // H3: <= 3 slots per lease: a gang that returned, died, withdrew or got a replacement hull / new pilot is spent
      if (slotNow && rec.mode === "small") for (const slot of rec.slots) if (!slot.spent) {
        const current = slotNow(slot);
        if (current === null || !fits(slot.claim, current)) slot.spent = true;
      }
      if (rec.coordEnded) tryEnd(key, liveCallsOf(key, rec.faction), now);
    }
    return visits;
  }
  // <= max visits per call, resumed where the last call stopped; a record with no lease and expired deadlines is deleted.
  function retire(now, max = 32) {
    let visits = 0;
    while (visits < max) {
      if (!cursor) cursor = records.keys();
      const next = cursor.next();
      if (next.done) { cursor = null; break; }
      visits++;
      const rec = records.get(next.value);
      if (rec && !rec.lease && now >= rec.smallUntil && now >= rec.bigUntil) records.delete(next.value);
    }
    return visits;
  }
  const reset = () => { records.clear(); leased.clear(); cursor = null; };

  return { prepare, commit, claimSecondary, restore, isHunted, get, smallOf, free, take, rejoin, spend, huntEnded, tryEnd, endCheck, retire, reset,
    get size() { return records.size; }, liveLeases: () => leased.size, config };
}

module.exports = { createSharedHuntBudget, sortieClaim, normalizeConfig, DEFAULTS, MAX_KEYS, SMALL_COMBAT, SMALL_SCOUT, VERSION };
