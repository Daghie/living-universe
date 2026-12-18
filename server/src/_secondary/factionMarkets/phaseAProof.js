"use strict";

// TEST ONLY (b26, coordinator d617d0ef 17 Nov): prove market phase A imports live in a staged run.
// b25 shipped phase A OFF because no lasting-shortage key had an in-reach remote seller during the run.
//
//   EVEJS_TEST_PHASE_A_IMPORT=<factionID>:<stationID>:<typeID>[:<quantity>[:<price>]]
//   EVEJS_TEST_PHASE_A_IMPORT=auto[:<factionID or 0>[:<quantity>[:<price>]]]
//
// `auto` (no DB read needed to pick a key): once station trading has noted real empire shortages this run (the
// import shortage clocks), the hook picks the first of them, by key, whose home station has a docked cargo hauler of
// that faction and whose faction has an in-reach remote NPC station, and logs up to 5 candidates and its choice.
//
// Honoured only in a source checkout (shared gate _secondary/testOnlyEnv.js); unset = nothing at all (one cached
// read per process). Never a config key. While market imports are ON, the stage 21-phaseAProofHook:
//   1. marks the faction:station:type shortage clock as lasting (online clock pushed past the 24 h / test window), and
//      keeps it lasting until an import of that key has started;
//   2. once per world, seeds ONE remote sell order (daemon AdjustSeedStock, source "seed") at the nearest NPC station
//      of the nearest remote region of the faction's own high-sec territory within 12 jumps (the import reach);
//   3. logs the chain it can see for that key: import bought -> hauler on its way -> arrival (settled) -> any faction
//      sell row listed for the key at the home station afterwards.
// State (once per world): runtimeState.factionMarkets.phaseAProof.

const { readTestOnlyEnv } = require("../testOnlyEnv");

const ENV = "EVEJS_TEST_PHASE_A_IMPORT";
const DEFAULT_QUANTITY = 400;   // the seed reserve keeps ceil(1/4) for players; 300 stay buyable
const PRICE_SHARE = 0.5;        // default ask = half the catalog anchor: well under the buy limit at delivered price
const MAX_SEED_ATTEMPTS = 5;

let decided;
function readSpec(options = {}) {
  if (decided !== undefined && !options.env) return decided;
  const spec = readTestOnlyEnv(ENV, { ...options,
    describe: "<factionID>:<stationID>:<typeID>[:<quantity>[:<price>]] or auto[:<factionID or 0>[:<quantity>[:<price>]]]",
    parse: raw => {
      if (/^auto(:|$)/.test(raw)) {
        // auto[:<factionID or 0 = any>[:<quantity>[:<price>]]]
        const rest = raw.split(":").slice(1).map(Number);
        if (rest.length > 3 || (rest.length >= 1 && !(Number.isInteger(rest[0]) && rest[0] >= 0)) ||
            (rest.length >= 2 && !(Number.isInteger(rest[1]) && rest[1] > 0)) || (rest.length === 3 && !(rest[2] > 0))) return undefined;
        return { auto: true, factionID: rest[0] || 0, quantity: rest[1] || DEFAULT_QUANTITY, price: rest[2] || 0 };
      }
      const parts = raw.split(":").map(Number);
      if (parts.length < 3 || parts.length > 5 || parts.slice(0, 3).some(n => !Number.isInteger(n) || n <= 0)) return undefined;
      if (parts.length >= 4 && !(Number.isInteger(parts[3]) && parts[3] > 0)) return undefined;
      if (parts.length === 5 && !(parts[4] > 0)) return undefined;
      const [factionID, stationID, typeID, quantity = DEFAULT_QUANTITY, price = 0] = parts;
      return { factionID, stationID, typeID, quantity, price, key: `${factionID}:${stationID}:${typeID}` };
    } });
  if (!options.env) decided = spec;
  return spec;
}

// The seller: nearest remote region of the import reach, then the nearest system in it with an NPC station.
function pickSeller({ entry, regionOf, stationsForSystem }) {
  for (const { regionID } of entry?.regions || []) {
    const systems = [...(entry.systems || new Map())].filter(([systemID]) => Number(regionOf(systemID)) === Number(regionID))
      .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    for (const [systemID, jumps] of systems) {
      const station = (stationsForSystem(systemID) || []).map(row => Number(row.stationID)).filter(id => id > 0)
        .sort((a, b) => a - b)[0];
      if (station) return { stationID: station, systemID: Number(systemID), regionID: Number(regionID), jumps };
    }
  }
  return null;
}

// One pulse of the hook. Returns what it did (for the log and tests). `seed(request)` is the daemon call.
// `auto`: the first noted shortage key (sorted) with a docked faction hauler at home and an in-reach seller.
// The shortage clocks hold exactly the keys the import review saw as real short empire targets (still needed after
// open bids, no local purchase that solved it); a key whose need is met is deleted by that review.
function chooseAuto({ state, hasHauler, homeOf, imports, regionOf, stationsForSystem, log, onlyFactionID = 0 }) {
  const keys = Object.keys(state.factionMarkets?.importShortages || {}).sort();
  const fit = [];
  for (const key of keys) {
    const [factionID, stationID, typeID] = key.split(":").map(Number);
    if (onlyFactionID && factionID !== onlyFactionID) continue;
    const home = homeOf(stationID);
    if (!home || !hasHauler(factionID, stationID)) continue;
    const seller = pickSeller({ entry: imports.candidates(factionID, home.solarSystemID, home.regionID), regionOf, stationsForSystem });
    if (!seller) continue;
    fit.push({ factionID, stationID, typeID, key, jumps: seller.jumps });
    if (fit.length >= 5) break;
  }
  for (const row of fit) log(`[PhaseAProof] TEST ONLY: candidate key=${row.key} seller_jumps=${row.jumps}`);
  return fit[0] || null;
}

async function run({ spec, state, onlineMs, imports, home, regionOf, stationsForSystem, anchorPrice, seed,
  metrics = {}, trades = [], log = () => {}, markDirty = () => {}, hasHauler = () => false, homeOf = () => null,
  anchorOf = () => 0 }) {
  if (!spec || !imports) return { skipped: true };
  const markets = state.factionMarkets ||= {};
  if (spec.auto) {
    // The choice is kept with the proof state, so a restart continues with the same key.
    let chosen = markets.phaseAProof?.key ? markets.phaseAProof : null;
    if (!chosen) {
      const pick = chooseAuto({ state, hasHauler, homeOf, imports, regionOf, stationsForSystem, log, onlyFactionID: spec.factionID });
      if (!pick) return { waiting: true };
      markets.phaseAProof = { key: pick.key, factionID: pick.factionID, stationID: pick.stationID, typeID: pick.typeID,
        seedAttempts: 0, seen: {} };
      markDirty();
      log(`[PhaseAProof] TEST ONLY: auto-picked key=${pick.key}`);
      chosen = markets.phaseAProof;
    }
    spec = { factionID: chosen.factionID, stationID: chosen.stationID, typeID: chosen.typeID, quantity: spec.quantity,
      price: spec.price, key: chosen.key };
    home = homeOf(spec.stationID);
    anchorPrice = anchorOf(spec.typeID);
  }
  const proof = markets.phaseAProof ||= { key: spec.key, seedAttempts: 0, seen: {} };
  const done = { lasting: false, seeded: null };
  // 1. Keep the key lasting until an import of it has started.
  const started = trades.some(row => row?.marketImport && Number(row.destinationStationID) === spec.stationID &&
    Number(row.typeID) === spec.typeID);
  const clocks = markets.importShortages ||= {};
  if (!started) {
    // Not clamped at 0: on a fresh world the online clock is younger than the lasting window, and a clock that
    // starts before 0 is how the key becomes lasting at once (noteTarget accepts since <= online). 4h-run fix 17 Nov.
    const since = Number(onlineMs) - imports.lastingMs;
    const row = clocks[spec.key];
    if (!row || Number(row.since) > since) {
      clocks[spec.key] = { since, seen: Number(onlineMs) };
      done.lasting = true;
      markDirty();
      if (!proof.seen.lasting) { proof.seen.lasting = true; log(`[PhaseAProof] TEST ONLY: key=${spec.key} marked lasting (online clock)`); }
    }
  }
  // 2. Seed the remote seller once per world.
  if (!proof.seller && proof.seedAttempts < MAX_SEED_ATTEMPTS && home) {
    proof.seedAttempts += 1;
    markDirty();
    const seller = pickSeller({ entry: imports.candidates(spec.factionID, home.solarSystemID, home.regionID),
      regionOf, stationsForSystem });
    if (!seller) {
      log(`[PhaseAProof] TEST ONLY: key=${spec.key} no NPC station in the faction's import reach (attempt ${proof.seedAttempts})`);
    } else {
      const price = spec.price > 0 ? spec.price : Math.max(0.01, Math.round(Number(anchorPrice) * PRICE_SHARE * 100) / 100);
      try {
        await seed({ station_id: seller.stationID, type_id: spec.typeID, delta_quantity: spec.quantity, new_quantity: null,
          new_price: price, reason: "TEST ONLY phase A proof", adjustment_id: `phase-a-proof:${spec.key}`, allow_create: true });
        proof.seller = { ...seller, price, quantity: spec.quantity };
        done.seeded = proof.seller;
        log(`[PhaseAProof] TEST ONLY: seeded sell order key=${spec.key} seller_station=${seller.stationID} ` +
          `system=${seller.systemID} region=${seller.regionID} jumps=${seller.jumps} quantity=${spec.quantity} price=${price}`);
      } catch (error) {
        log(`[PhaseAProof] TEST ONLY: seed failed key=${spec.key} attempt=${proof.seedAttempts}: ${error.message}`);
      }
    }
  }
  // 3. Report the chain for this key once per step.
  for (const row of trades) {
    if (!row?.marketImport || Number(row.destinationStationID) !== spec.stationID || Number(row.typeID) !== spec.typeID) continue;
    // settled = the hauler delivered and the exchange credited the goods to faction stock at home (proof end).
    const step = row.status === "settled" ? "arrived-stock-credited" : row.status === "awaiting_collection" ? "bought" : row.status;
    const id = `${row.tradeID}:${step}`;
    if (proof.seen[id]) continue;
    proof.seen[id] = true;
    markDirty();
    log(`[PhaseAProof] TEST ONLY: import key=${spec.key} trade=${row.tradeID} step=${step} source_station=${row.stationID} ` +
      `quantity=${row.quantity} price=${row.price} imports_started=${Number(metrics.marketImportsStarted) || 0}`);
  }
  if (Object.keys(proof.seen).some(id => id.endsWith(":arrived-stock-credited"))) {
    for (const row of trades) {
      if (row?.kind !== "sell" || Number(row.stationID) !== spec.stationID || Number(row.typeID) !== spec.typeID) continue;
      const id = `${row.tradeID}:listed`;
      if (proof.seen[id]) continue;
      proof.seen[id] = true;
      markDirty();
      log(`[PhaseAProof] TEST ONLY: resale listing key=${spec.key} trade=${row.tradeID} quantity=${row.quantity} price=${row.price} status=${row.status}`);
    }
  }
  return done;
}

module.exports = { readSpec, pickSeller, chooseAuto, run, ENV, DEFAULT_QUANTITY, PRICE_SHARE, MAX_SEED_ATTEMPTS,
  _resetForTest: () => { decided = undefined; } };
