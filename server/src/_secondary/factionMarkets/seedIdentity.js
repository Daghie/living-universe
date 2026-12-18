"use strict";

// Owner, 17 Dec 2026: LU leaves a market seed exactly as installed, unless the seed is POSITIVELY LU's own
// Standard Market. A new world is recorded "seed left as installed" at creation (localPricingPolicy); at its
// first start this asks the market daemon who the seed is (ConsolidateStations with no moves and dry_run,
// which writes nothing and answers foreign_seed, decided by the daemon's is_lu_own_seed). Only an explicit
// foreign_seed:false answer makes the seed LU's own: then the world gets the marks the old rule gave every new
// world (starter shop price lock, start stock, seed stations). Anything else - foreign, an answer without the
// field (an old daemon), an unsupported RPC - stays "left as installed" (fail closed). A transient daemon error
// records nothing and asks again at the next start. Old worlds have no flag and are never asked.

const starterVendor = require("./starterVendor");
const seedStations = require("./seedStations");

const UNSUPPORTED = /unsupported market RPC method|unknown method|method not found|unknown RPC|unsupported method/i;

function needsIdentity(policy) {
  return Boolean(policy && policy.enabled === true && policy.seedLeftAsInstalled === true && !policy.seedIdentity);
}

function markAsLuSeed(policy, nowMs) {
  delete policy.seedLeftAsInstalled;
  policy.starterVendorRevision = starterVendor.REVISION;
  policy.starterVendorPriceRevision = starterVendor.PRICE_REVISION;
  policy.seedStationsRevision = seedStations.REVISION;
  policy.seedIdentity = { status: "lu-standard-market", atMs: nowMs };
}

function createSeedIdentity({ call, persist, log }) {
  let pending = null;
  return async function ensureSeedIdentity({ state, nowMs }) {
    const policy = state && state.localPricingPolicy;
    if (!needsIdentity(policy)) return policy?.seedIdentity || null;
    if (pending) return pending;
    pending = (async () => {
      let identity;
      try {
        const answer = await call("ConsolidateStations", { moves: [], dry_run: true });
        identity = answer && answer.foreign_seed === false
          ? { status: "lu-standard-market", atMs: nowMs }
          : { status: "foreign", atMs: nowMs, reason: "not-identified-as-lu" };
      } catch (error) {
        const message = String(error && error.message || error);
        if (UNSUPPORTED.test(message) || error?.code === -32601) {
          identity = { status: "foreign", atMs: nowMs, reason: "daemon-too-old" };
        } else {
          log.warn("[LivingEconomy] seed identity not read (" + message + "); the seed stays as installed, asking again next start");
          return null;
        }
      }
      const before = { ...policy };
      if (identity.status === "lu-standard-market") markAsLuSeed(policy, nowMs); else policy.seedIdentity = identity;
      let saved = false;
      try { saved = persist(nowMs) === true; } catch { saved = false; }
      if (!saved) {
        for (const key of Object.keys(policy)) delete policy[key];
        Object.assign(policy, before);
        log.warn("[LivingEconomy] seed identity not saved; the seed stays as installed, asking again next start");
        return null;
      }
      log.info("[LivingEconomy] market seed identified: " + identity.status +
        (identity.status === "foreign" ? " (left exactly as installed)" : ""));
      return identity;
    })();
    try { return await pending; } finally { pending = null; }
  };
}

module.exports = { needsIdentity, createSeedIdentity };
