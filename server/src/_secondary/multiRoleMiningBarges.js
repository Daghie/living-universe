"use strict";

const { fitActor } = require("./multiRoleMiningFits");
const AUTHORITY = "living-universe-mining-barges";
const tokenFor = actorID => `pilot-mining-barge:v1:${actorID}`;

// Owner, 4 October 2026: a mining pilot above entry tier that still flies an
// wrong tier hull on an existing world receives one free barge of its tier,
// fitted as its normal ore fit. It is delivered like the ice/gas sets: one
// receipted credit at the pilot's home station, never refilled, so the existing
// ore refit exchanges hull and fit at the next ore departure. The credit and its
// permanent actor token are one ledger write; the token is the receipt. Cohort,
// retirement and replacement rules are exactly the ice/gas sets' (frozen
// `miningKitMigration` cohort plus this boot's genesis pilots; a retirement's
// replacement identity is not in either, so it is granted nothing).
function oreFitItems(actor, resolveFit) {
  const ore = fitActor(actor, "ore");
  const fit = ore && resolveFit(ore);
  return fit && Number(ore.shipTypeID) > 0 && fit.items?.length ? fit.items : [];
}

function eligible(actor, entryShipTypeID, retainedShipTypeIDs) {
  const ore = actor.miningFits?.ore;
  return actor.role === "miner" && Number(ore?.shipTypeID) > 0 && Number(entryShipTypeID) > 0 &&
    Number(ore.shipTypeID) !== Number(entryShipTypeID) && Number(actor.shipTypeID) !== Number(ore.shipTypeID) &&
    !retainedShipTypeIDs.has(Number(actor.shipTypeID));
}

function grantMiningBarges({ state, actors, ledger, resolveFit, nowMs, entryShipTypeID,
  retainedShipTypeIDs = [], genesisActors = new Set() }) {
  const cohort = new Set(state.miningKitMigration?.actorIDs || []);
  const retained = new Set(retainedShipTypeIDs.map(Number));
  const history = new Map((ledger.factionResources?.listCustody() || [])
    .filter(row => row.authority === AUTHORITY).map(row => [row.token, row]));
  let bargesGranted = 0, bargeUnitsGranted = 0, bargesDeferred = 0;
  for (const actor of actors) {
    // Correct tier hulls, retained Hulks and entry pilots receive nothing.
    if (!eligible(actor, entryShipTypeID, retained)) continue;
    if (!cohort.has(actor.actorID) && !genesisActors.has(actor.actorID)) continue;
    if (actor.pendingIceDestruction || actor.retirementOperationID) continue;
    const token = tokenFor(actor.actorID);
    const prior = history.get(token) || ledger.deployments.getIssue(actor.corporationID, token);
    if (prior) {
      if (prior.status !== "credited" || prior.authority !== AUTHORITY || prior.actorID !== actor.actorID) {
        throw Error("MINING_BARGE_GRANT_COLLISION");
      }
      ledger.deployments.getIssue(prior.corporationID || actor.corporationID, token, { fence: true });
      continue;
    }
    const items = oreFitItems(actor, resolveFit);
    // Unresolvable fit or home: no receipt is written, so a later boot retries.
    if (!items.length || !(Number(actor.homeStationID) > 0)) { bargesDeferred++; continue; }
    const result = ledger.deployments.credit({ corporationID: Number(actor.corporationID),
      stationID: Number(actor.homeStationID), token, actorID: actor.actorID,
      shipTypeID: Number(actor.miningFits.ore.shipTypeID), items, nowMs,
      kind: "mining-barge", authority: AUTHORITY,
      reason: "Owner-approved one-time free tier barge for an existing pilot in a different hull" });
    if (!result.success) throw Error(result.errorMsg || "MINING_BARGE_GRANT_FAILED");
    if (!result.replayed) { bargesGranted++; bargeUnitsGranted += items.reduce((sum, row) => sum + row.quantity, 0); }
  }
  return { bargesGranted, bargeUnitsGranted, bargesDeferred };
}

module.exports = { AUTHORITY, tokenFor, grantMiningBarges };
