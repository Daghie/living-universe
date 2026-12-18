"use strict";

// Supply missions: credit the delivered goods to the FACTION's station stock.
//
// The faction stock ledger (livingFactionResources) credits through an LU employer corporation and refuses any
// other corporation id (FACTION_IDENTITY_REQUIRED). A supply row names the corporation of the agent that gave the
// mission, which is the employer for a board offer (the requirement's own corporation) but an ordinary NPC
// corporation for the agent of the test lever (and for any row whose agent is not an employer): the pilot was paid,
// then every settlement logged "delivery stock credit failed ... FACTION_IDENTITY_REQUIRED" and the goods never
// reached the faction. So the credit goes to an employer of the row's FACTION: the named corporation when it is an
// employer, else the first non-pirate employer of that faction that may hold stock at the station (the same
// authorization every other credit uses). No employer can credit the station: the refusal is reported, as before.

function resolveCreditCorporation({ corporationID, factionID, stationID, getEmployer, employers, canCreditAt }) {
  const named = getEmployer(corporationID);
  if (named) return Number(named.corporationID);
  const faction = Number(factionID);
  if (!(faction > 0)) return null;
  for (const employer of employers) {
    if (employer.pirate || Number(employer.factionID) !== faction) continue;
    if (canCreditAt(employer.corporationID, stationID)) return Number(employer.corporationID);
  }
  return null;
}

/** `ledger()` answers the corporation stock ledger (its factionResources); `owners` is factionProductionOwners. */
function createStockCredit({ ledger, owners }) {
  return function creditStock({ corporationID, factionID, stationID, typeID, quantity, token, nowMs }) {
    const resources = ledger().factionResources;
    const creditCorporationID = resolveCreditCorporation({
      corporationID, factionID, stationID,
      getEmployer: owners.getEmployer,
      employers: owners.EMPLOYERS,
      canCreditAt: (candidate, station) => resources.canCreditAt(candidate, station),
    });
    if (!creditCorporationID) throw new Error("FACTION_BASE_UNAUTHORIZED");
    return resources.credit({ corporationID: creditCorporationID, stationID, token, items: [{ typeID, quantity }],
      authority: "lu-mission-delivery", nowMs });
  };
}

module.exports = { resolveCreditCorporation, createStockCredit };
