"use strict";

// TEST ONLY (b28 lane A item 2, option B): prove escorted low-sec pick-ups and pirate home pick-ups in a staged run.
// b27 run4 saw 0 escorted pick-ups: every candidate was skipped (low-sec asks above the 1.1 band, pirate sellers
// outside the claim, busy wings). This hook makes ONE cheap, reachable candidate of each kind:
//
//   EVEJS_TEST_ESCORTED_PICKUP=auto[:<quantity>]
//
// Honoured only in a source checkout (shared gate _secondary/testOnlyEnv.js); unset = nothing at all (one cached
// read per process). Never a config key. While escorted routes are ON:
//   1. station trading notes (up to 32 per kind) targets it really tried to buy for (still needed after open bids, cash left),
//      empire and pirate apart (`noteNeed`, called from 21-stationTrading);
//   2. the stage 21-pickupProofHook picks, per kind, the first noted target whose station has a docked cargo hauler
//      of that faction, then the nearest NPC station in the target's own region that the pick-up rule can reach:
//        empire: a LOW-SEC system within 12 jumps over own high-sec + low-sec (the escorted route rule);
//        pirate: a system of the hauler's own home claim within 12 jumps over the claim (the home route, no wing);
//      and seeds ONE sell order there (daemon AdjustSeedStock, source "seed") at half the catalog anchor, so the ask
//      plus 1%/jump is far under the 1.1 low-sec band and the normal buy limit. At most 5 attempts per kind per world.
//   3. the normal station trading review then buys it through the normal reserve (wing, cap, danger, price, budget);
//      proof = '[MarketEscort] pickup ... kind=lowsec pirate=0' and '... kind=home pirate=1'.
// State (once per world): runtimeState.factionMarkets.pickupProof = { needs: { [key]: need }, seeded: { empire?, pirate? },
//   attempts: { empire, pirate } }.

const { readTestOnlyEnv } = require("../testOnlyEnv");

const ENV = "EVEJS_TEST_ESCORTED_PICKUP";
const DEFAULT_QUANTITY = 400;   // the seed reserve keeps ceil(1/4) for players; 300 stay buyable
const PRICE_SHARE = 0.5;
const MAX_NEEDS = 32; // per kind: one kind filling its table must never starve the other (review b29 first pass)
const MAX_ATTEMPTS = 5;
const MAX_JUMPS = 12;
const REARM_MS = 30 * 60_000;   // #594: a seeded target with no pick-up started after this much world time is re-armed
const KINDS = Object.freeze(["empire", "pirate"]);

let decided;
function readSpec(options = {}) {
  if (decided !== undefined && !options.env) return decided;
  const spec = readTestOnlyEnv(ENV, { ...options,
    describe: "auto[:<quantity>]",
    parse: raw => {
      const match = /^auto(?::(\d+))?$/.exec(raw);
      if (!match) return undefined;
      const quantity = match[1] === undefined ? DEFAULT_QUANTITY : Number(match[1]);
      return Number.isSafeInteger(quantity) && quantity > 0 ? { auto: true, quantity } : undefined;
    } });
  if (!options.env) decided = spec;
  return spec;
}

function stateOf(root) {
  const proof = (root.factionMarkets ||= {}).pickupProof ||= {};
  proof.needs ||= {};
  proof.seeded ||= {};
  proof.attempts ||= {};
  return proof;
}

// Station trading: a target it tried to buy for. Bounded; stops noting a kind once that kind is seeded.
function noteNeed(root, target, pirate) {
  const proof = stateOf(root);
  const kind = pirate ? "pirate" : "empire";
  if (proof.seeded[kind]) return false;
  const key = `${target.factionID}:${target.stationID}:${target.typeID}`;
  if (proof.needs[key] || proof.failed?.[key]) return false;
  let ofKind = 0;
  for (const need of Object.values(proof.needs)) if (need.kind === kind) ofKind += 1;
  if (ofKind >= MAX_NEEDS) return false;
  proof.needs[key] = { key, kind, factionID: Number(target.factionID), stationID: Number(target.stationID),
    typeID: Number(target.typeID), corporationID: Number(target.corporationID) || 0 };
  return true;
}

// #594 (b29): run8 seeded the empire proof seller and then nothing said why it was never bought. Station trading now
// reports each reason the seeded target is not bought, and this logs it ONCE per reason (counted after that) while the
// seeded row waits. The set of reasons is fixed and small, so `misses` stays bounded.
const keyOf = target => `${target.factionID}:${target.stationID}:${target.typeID}`;
function seededRow(root, target, pirate) {
  const row = root?.factionMarkets?.pickupProof?.seeded?.[pirate ? "pirate" : "empire"];
  return row && !row.startedAtMs && row.key === keyOf(target) ? row : null;
}
// The seeded seller station for this target, or 0.
function seededSeller(root, target, pirate) {
  return Number(seededRow(root, target, pirate)?.sellerStationID) || 0;
}
// `sellerStationID` (optional) names the ask the reason is about; another seller's reasons are not the proof's.
function noteMiss(root, target, pirate, reason, { sellerStationID = 0, log = () => {} } = {}) {
  const row = seededRow(root, target, pirate);
  if (!row || (Number(sellerStationID) && Number(sellerStationID) !== Number(row.sellerStationID))) return false;
  const misses = row.misses ||= {};
  const seen = Number(misses[reason]) || 0;
  misses[reason] = seen + 1;
  if (seen) return false;
  log(`[PickupProof] TEST ONLY: seeded kind=${pirate ? "pirate" : "empire"} not bought: reason=${reason} ` +
    `faction=${target.factionID} target_station=${target.stationID} type=${target.typeID} seller_station=${row.sellerStationID}`);
  return true;
}

// #594: station trading reserved a pick-up for the seeded target (its [MarketEscort] pickup line follows): the proof
// of that kind is running, so it is never re-armed.
function noteStarted(root, target, pirate, nowMs) {
  const row = seededRow(root, target, pirate);
  if (!row) return false;
  row.startedAtMs = Number(nowMs) || 1;
  return true;
}

// The nearest station in `regionID` among `systems` (Map system -> jumps) that passes `systemOk`, never `notStationID`.
function nearestSeller({ systems, regionID, regionOf, stationsForSystem, systemOk, notStationID }) {
  const rows = [...systems].filter(([systemID, jumps]) => jumps <= MAX_JUMPS && Number(regionOf(systemID)) === Number(regionID) &&
    systemOk(Number(systemID))).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  for (const [systemID, jumps] of rows) {
    const stationID = (stationsForSystem(systemID) || []).map(row => Number(row.stationID))
      .filter(id => id > 0 && id !== Number(notStationID)).sort((a, b) => a - b)[0];
    if (stationID) return { stationID, systemID: Number(systemID), jumps };
  }
  return null;
}

// One pulse. `hauler(need)` -> the docked cargo hauler flight at the need's station, or null;
// `homeOf(stationID)` -> { solarSystemID, regionID }; `empireReach(factionID, systemID)` and
// `claimReach(flight, systemID)` -> Map system -> jumps (claimReach null when the corporation has no claim);
// `lowsec(systemID)`; `seed(request)` is the daemon call. Returns { seeded: [...] } for the log and tests.
// #594 (b29): the seeded case was one-shot (seeded[kind] never cleared), so one unlucky target ended the proof.
// `nowMs` (world time) re-arms a kind whose seeded target started no pick-up within REARM_MS: that target goes to
// `failed` (never chosen or noted again) and the next attempt (still at most MAX_ATTEMPTS) picks another.
// `openBid(need)` skips a target an open procurement bid already covers (station trading would not buy for it).
async function run({ spec, state, hauler, homeOf, empireReach, claimReach, lowsec, regionOf, stationsForSystem, anchorOf,
  seed, nowMs = 0, openBid = () => false, log = () => {}, markDirty = () => {} }) {
  if (!spec) return { skipped: true };
  const proof = stateOf(state);
  const done = { seeded: [] };
  for (const kind of KINDS) {
    const seeded = proof.seeded[kind];
    if (seeded) {
      if (seeded.startedAtMs || !(nowMs > 0)) continue;
      if (!(Number(seeded.seededAtMs) > 0)) { seeded.seededAtMs = nowMs; markDirty(); continue; }
      if (nowMs - Number(seeded.seededAtMs) < REARM_MS || (Number(proof.attempts[kind]) || 0) >= MAX_ATTEMPTS) continue;
      proof.failed ||= {};
      proof.failed[seeded.key] = { kind, misses: seeded.misses || {} };
      delete proof.needs[seeded.key];
      delete proof.seeded[kind];
      markDirty();
      log(`[PickupProof] TEST ONLY: re-arm kind=${kind}: no pick-up started for ${seeded.key} within ` +
        `${REARM_MS / 60_000} world min; misses=${JSON.stringify(seeded.misses || {})} attempt=${proof.attempts[kind] || 0}/${MAX_ATTEMPTS}`);
    }
    if ((Number(proof.attempts[kind]) || 0) >= MAX_ATTEMPTS) continue;
    let chosen = null;
    for (const need of Object.values(proof.needs).filter(row => row.kind === kind).sort((a, b) => a.key < b.key ? -1 : 1)) {
      if (proof.failed?.[need.key] || openBid(need)) continue;
      const flight = hauler(need);
      const home = flight && homeOf(need.stationID);
      if (!home) continue;
      const systems = kind === "empire" ? empireReach(need.factionID, home.solarSystemID) : claimReach(flight, home.solarSystemID);
      if (!systems || !systems.size) continue;
      const seller = nearestSeller({ systems, regionID: home.regionID, regionOf, stationsForSystem, notStationID: need.stationID,
        systemOk: kind === "empire" ? id => lowsec(id) : () => true });
      if (seller) { chosen = { need, seller }; break; }
    }
    if (!chosen) continue;
    proof.attempts[kind] = (Number(proof.attempts[kind]) || 0) + 1;
    markDirty();
    const { need, seller } = chosen;
    const price = Math.max(0.01, Math.round(Number(anchorOf(need.typeID)) * PRICE_SHARE * 100) / 100);
    try {
      await seed({ station_id: seller.stationID, type_id: need.typeID, delta_quantity: spec.quantity, new_quantity: null,
        new_price: price, reason: `TEST ONLY ${kind} pick-up proof`, adjustment_id: `pickup-proof:${kind}:${need.key}`, allow_create: true });
      proof.seeded[kind] = { key: need.key, factionID: need.factionID, stationID: need.stationID, typeID: need.typeID,
        sellerStationID: seller.stationID, systemID: seller.systemID, jumps: seller.jumps, quantity: spec.quantity, price,
        ...(nowMs > 0 ? { seededAtMs: nowMs } : {}) };
      done.seeded.push({ kind, ...proof.seeded[kind] });
      log(`[PickupProof] TEST ONLY: seeded kind=${kind} faction=${need.factionID} target_station=${need.stationID} ` +
        `type=${need.typeID} seller_station=${seller.stationID} system=${seller.systemID} jumps=${seller.jumps} ` +
        `quantity=${spec.quantity} price=${price}`);
    } catch (error) {
      log(`[PickupProof] TEST ONLY: seed failed kind=${kind} key=${need.key} attempt=${proof.attempts[kind]}: ${error.message}`);
    }
  }
  return done;
}

module.exports = { readSpec, noteNeed, noteMiss, noteStarted, seededSeller, nearestSeller, run, stateOf, ENV, DEFAULT_QUANTITY,
  PRICE_SHARE, MAX_NEEDS, MAX_ATTEMPTS, REARM_MS, _resetForTest: () => { decided = undefined; } };
