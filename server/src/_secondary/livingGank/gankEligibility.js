"use strict";

// Which wing, if any, may hunt this player. Pure: the caller supplies the wings that already passed
// the capability check (a point in the doctrine; see wingCapability), and the player's situation.

function blockedUntil(flight, characterID) {
  const map = flight && flight.gankBlockedUntil;
  return map && typeof map === "object" ? Number(map[characterID]) || 0 : 0;
}

// A wing qualifies when it is not on a hunt already and is off cooldown for this player. The search
// itself (public destinations, anomalies included, sightings) decides whether it can find them.
function qualifies(entry, player, now) {
  const { flight } = entry || {};
  if (!flight) return false;
  if (flight.gankOp) return false;
  if (blockedUntil(flight, player.characterID) > now) return false;
  return true;
}

// Issue 603: what a friendly() check answers when the standings could not be read. Such a wing is refused too (the
// owner's rule is "never gank a friend", so an unknown standing does not count as hostile), under its own reason.
const READ_FAILED = "standing_read_failed";

// Issue 603: the faction a wing flies for: its home faction, else its faction, else its first pilot's. 0 = none known.
function factionOfWing(flight, actors = []) {
  return Number(flight && (flight.homeFactionID || flight.factionID)) || Number((actors && actors[0] || {}).factionID) || 0;
}

// Issue 603: a wing never ganks a player its faction likes. True when the player's RAW standing with the faction (as the
// Standings window shows it, skills not counted) is above zero, or the player's corporation's is. `standing` is the port
// { character(characterID, factionID), corporation(corporationID, factionID), positive(value) }; corporation answers 0
// for an NPC corporation, and positive is LU's standingSign.isPositiveStanding (the runtime passes it: a mod reaches no
// engine path itself), so exactly 0.0 and a float residue under its epsilon are not friendly: the gank may go ahead.
function friendlyStanding(standing, player, factionID) {
  if (!standing || !player || !(Number(factionID) > 0)) return false;
  const positive = typeof standing.positive === "function" ? standing.positive : value => Number(value) > 0;
  if (positive(standing.character(Number(player.characterID), Number(factionID)))) return true;
  const corporationID = Number(player.corporationID) || 0;
  return corporationID > 0 && typeof standing.corporation === "function" &&
    positive(standing.corporation(corporationID, Number(factionID)));
}

// The wings that qualify, without those whose faction is friendly to the player (`friendly(player, entry)`, injected;
// absent = no standing guard). `refused` counts the wings that the standing guard alone turned away; `readFailed` the
// part of them refused only because the standings read failed (friendly answers "standing_read_failed" for those).
function eligibleWings(entries, player, now, friendly = null) {
  const qualified = (entries || []).filter(entry => qualifies(entry, player, now));
  if (typeof friendly !== "function") return { ok: qualified, refused: 0, readFailed: 0 };
  const ok = [];
  let refused = 0;
  let readFailed = 0;
  for (const entry of qualified) {
    const verdict = friendly(player, entry);
    if (!verdict) { ok.push(entry); continue; }
    refused += 1;
    if (verdict === READ_FAILED) readFailed += 1;
  }
  return { ok, refused, readFailed };
}

// A random pick among the wings that qualify. `rng` is injected.
function pickFrom(ok, rng = Math.random) {
  if (!ok.length) return null;
  return ok[Math.min(ok.length - 1, Math.floor(rng() * ok.length))];
}

function pickWing(entries, player, now, rng = Math.random, friendly = null) {
  return pickFrom(eligibleWings(entries, player, now, friendly).ok, rng);
}

// Drops expired cooldown rows so the saved flight does not grow.
function pruneBlocked(flight, now) {
  const map = flight && flight.gankBlockedUntil;
  if (!map || typeof map !== "object") return false;
  let changed = false;
  for (const [id, until] of Object.entries(map)) {
    if (!(Number(until) > now)) { delete map[id]; changed = true; }
  }
  if (!Object.keys(map).length) { delete flight.gankBlockedUntil; changed = true; }
  return changed;
}

module.exports = { qualifies, pickWing, pickFrom, eligibleWings, factionOfWing, friendlyStanding, blockedUntil, pruneBlocked,
  READ_FAILED };
