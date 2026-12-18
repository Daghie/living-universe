"use strict";

const { kitItems } = require("./multiRoleMiningFits");
const AUTHORITY = "living-universe-mining-kits";
const tokenFor = (actorID, family) => `pilot-mining-kit:v1:${actorID}:${family}`;

// Initial-world equipment and the owner's explicit existing-world correction
// share permanent per-slot tokens. Loss, retirement, employer changes and
// later resets cannot refill them. Ordinary factories/freight own all later sets.
function grantMiningKits({ state, actors, ledger, resolveFit, nowMs, genesisActors = new Set() }) {
  const eligible = new Set(state.miningKitMigration?.actorIDs || []);
  const history = new Map((ledger.factionResources?.listCustody() || [])
    .filter(row => row.authority === AUTHORITY).map(row => [row.token, row]));
  let kitsGranted = 0, kitUnitsGranted = 0;
  for (const actor of actors) {
    if (!eligible.has(actor.actorID) && !genesisActors.has(actor.actorID)) continue;
    if (actor.pendingIceDestruction || actor.retirementOperationID) continue;
    for (const family of ["ice", "gas"]) {
      const items = kitItems(actor, family, resolveFit);
      if (!items.length) continue;
      const token = tokenFor(actor.actorID, family);
      const prior = history.get(token) || ledger.deployments.getIssue(actor.corporationID, token);
      if (prior) {
        if (prior.status !== "credited" || prior.authority !== AUTHORITY || prior.actorID !== actor.actorID) {
          throw Error("MINING_KIT_GRANT_COLLISION");
        }
        ledger.deployments.getIssue(prior.corporationID || actor.corporationID, token, { fence: true });
        continue;
      }
      const result = ledger.deployments.credit({ corporationID: Number(actor.corporationID),
        stationID: Number(actor.homeStationID), token, actorID: actor.actorID,
        shipTypeID: Number(actor.miningFits[family].shipTypeID), items, nowMs,
        kind: "mining-kit", authority: AUTHORITY,
        reason: "Owner-approved one-time ore/ice/gas mining equipment allocation" });
      if (!result.success) throw Error(result.errorMsg || "MINING_KIT_GRANT_FAILED");
      if (!result.replayed) { kitsGranted++; kitUnitsGranted += items.reduce((sum, row) => sum + row.quantity, 0); }
    }
  }
  return { kitsGranted, kitUnitsGranted };
}

module.exports = { AUTHORITY, tokenFor, grantMiningKits };
