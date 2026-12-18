"use strict";
const path = require("path");
const employers = require(path.join(__dirname, "./factionProductionOwners"));

function createFactionDeployment(resources, access) {
  function attempt(run) {
    try { return run(); } catch (error) {
      if (["FACTION_STOCK_UNAVAILABLE", "FACTION_BASE_UNAUTHORIZED"].includes(error.message)) {
        return { success: false, errorMsg: error.message };
      }
      throw error;
    }
  }
  return {
    handles: corporationID => Boolean(employers.getEmployer(corporationID)),
    credit: details => attempt(() => resources.credit(details)),
    reserve: details => attempt(() => {
      if (!details.actorID || !details.items?.some(i => Number(i.typeID) === Number(details.shipTypeID) && Number(i.quantity) === 1)) {
        throw new Error("DEPLOYMENT_HULL_REQUIRED");
      }
      const result = resources.reserve(details);
      return { ...result, success: result.success && ["reserved", "issued"].includes(result.status) };
    }),
    settle: (details, status) => attempt(() => resources[{
      issued: "issue", cancelled: "cancel", lost: "lose", returned: "returnFit",
    }[status]](details)),
    transfer: details => attempt(() => resources.transfer(details)),
    settleTransfer: details => attempt(() => resources.settleTransfer(details)),
    getIssue: (corporationID, token) => resources.getOperation(corporationID, token),
    available: (corporationID, typeID, stationID) =>
      resources.available(employers.getEmployer(corporationID).factionID, typeID, stationID),
    safeReturnIssuedFit: details => attempt(() => resources.safeReturnIssuedFit(details)),
    safeReturnFreight: details => attempt(() => resources.safeReturnFreight(details)),
    rearm: details => attempt(() => {
      const op = resources.getOperation(details.corporationID, details.token);
      if (op?.status !== "issued") return { success: false, errorMsg: "ISSUED_FIT_REQUIRED" };
      if (!details.snapshotID) throw new Error("RECOVERY_IDENTITY_REQUIRED");
      const missing = op.items.map(item => ({ ...item, quantity: Math.max(0, item.quantity -
        Number(details.remainingItems?.find(i => Number(i.typeID) === item.typeID)?.quantity || 0)) })).filter(i => i.quantity);
      if (!missing.length) return { success: true };
      const recovery = { ...details, token: `rearm:${details.token}:${details.snapshotID}`, items: missing };
      return resources.transaction(() => { resources.reserve(recovery); return resources.consume(recovery); });
    }),
    // Faction ownership is shared; usable equipment is held at a specific base.
    get: corporationID => {
      const employer = employers.getEmployer(corporationID);
      return { corporationID: Number(corporationID), factionID: employer.factionID,
        shared: true, bases: {}, hulls: {}, operations: {}, issues: {}, receipts: [],
        ...resources.inspectCorporation(corporationID),
        authorizedStationIDs: access.stations().filter(b => b.corporationID === Number(corporationID)).map(b => b.stationID) };
    },
  };
}
module.exports = { createFactionDeployment };
