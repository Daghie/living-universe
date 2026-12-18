"use strict";

// b25 TEST ONLY (raid-mix report, #443/#285): EVEJS_LIVING_CONFLICT_TEST_RAID_EMPIRE_LOWSEC=1 biases WHO the legacy
// raid lane attacks, so a short headless run can see the CURRENT empire lowsec response rules dispatch:
//   - every legacy attempt takes the civilian draw;
//   - the victim must be an empire (Amarr, Caldari, Gallente, Minmatar) hauler or miner standing in a lowsec
//     corridor system next to its own faction's highsec (a corridor entry for that empire with jumps 1 whose
//     entry system is that empire's highsec), i.e. a legal police road exists by the current rules;
//   - the weakest raider in reach attacks (lowest response power), so the 1.25x capability check can pass.
// No response rule changes (jurisdiction, corridor road, 5 jumps, 1.25x, budget). No such victim: no raid, as
// today. Honoured only in a real source checkout (testOnlyEnv); unset, the lane is byte-identical.
// Value "any" (b25 proof run for option B): the victim may stand in ANY lowsec system from which at most
// maxJumps lowsec systems (the victim's included, livingConflictEmpireLowsecResponseMaxJumps, 5) lead to its own
// faction's highsec: the reach of a response with livingConflictEmpireLowsecResponseAnyLowsec on. "1"/"true"
// keep the corridor rule above, so one run can mix both kinds of victim only with "any".

const NAME = "EVEJS_LIVING_CONFLICT_TEST_RAID_EMPIRE_LOWSEC";
const EMPIRE_FACTIONS = new Set([500001, 500002, 500003, 500004]);
let decided = null;

// null (off), "corridor" ("1"/"true") or "any".
function mode(options = {}) {
  if (decided !== null) return decided || null;
  const gate = require("./testOnlyEnv");
  const value = gate.readTestOnlyEnv(NAME, {
    parse: raw => {
      const text = String(raw).trim().toLowerCase();
      return ["1", "true"].includes(text) ? "corridor" : text === "any" ? "any" : undefined;
    },
    describe: "1, true or any", ...options });
  decided = value === "corridor" || value === "any" ? value : false;
  return decided || null;
}
function enabled(options = {}) { return mode(options) !== null; }

// Lowsec systems (the start included) needed to reach the faction's own highsec, at most maxJumps; memoised per
// corridors authority, faction and system (test-only: called per raid attempt for each civilian candidate).
const reachMemo = new WeakMap();
function reachesOwnHighsec(systemID, factionID, { corridors, rights }, maxJumps) {
  let memo = reachMemo.get(corridors);
  if (!memo) reachMemo.set(corridors, memo = new Map());
  const key = `${factionID}:${systemID}:${maxJumps}`;
  if (memo.has(key)) return memo.get(key);
  let found = false, frontier = [systemID], depth = 1;
  const seen = new Set(frontier);
  while (!found && frontier.length && depth <= maxJumps) {
    const next = [];
    for (const id of frontier) for (const n of corridors.graph.get(Number(id)) || []) {
      if (corridors.classify(n) === "highsec" && rights.permits(factionID, Number(n))) { found = true; break; }
      if (!seen.has(n) && corridors.classify(n) === "lowsec") { seen.add(n); next.push(n); }
    }
    frontier = next; depth += 1;
  }
  memo.set(key, found);
  return found;
}

// factionOf(flight) -> faction ID; corridors: livingLowsecCorridors.forWorld(world); rights: livingEmpireTerritory.forWorld(world).
function isVictim(flight, { factionOf, corridors, rights, mode: kind = "corridor", maxJumps = 5 }) {
  if (!flight || !["hauler", "miner"].includes(String(flight.family || ""))) return false;
  const factionID = Number(factionOf(flight));
  if (!EMPIRE_FACTIONS.has(factionID)) return false;
  const systemID = Number(flight.currentSystemID);
  if (corridors.classify(systemID) !== "lowsec") return false;
  if (kind === "any") return reachesOwnHighsec(systemID, factionID, { corridors, rights }, Math.max(1, Number(maxJumps) || 5));
  return corridors.corridorsFor(systemID).some(corridor => (corridor.entries || []).some(entry => (
    Number(entry.factionID) === factionID && Number(entry.jumps) === 1 &&
    rights.permits(factionID, Number(entry.entrySystemID))
  )));
}

module.exports = { NAME, enabled, mode, isVictim, resetForTests: () => { decided = null; } };
