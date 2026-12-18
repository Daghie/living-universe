"use strict";

// Repair only the proven legacy system-hub substitution. The ore is already
// at arrivalStationID; changing this address creates no cargo movement.
// Any partial credit or committed split needs operator reconciliation instead.
function repairLanding(deposit, corporationID, d) {
  if (!d.employer(corporationID)?.pirate || !deposit.arrivalStationID ||
      Number(deposit.arrivalStationID) === Number(deposit.destinationStationID) ||
      ![undefined, "route-station"].includes(deposit.custodyMode)) return false;
  const arrival = d.station(deposit.arrivalStationID), destination = d.station(deposit.destinationStationID);
  if (!arrival || Number(arrival.systemID) !== Number(destination?.systemID)) {
    throw new Error("PIRATE_LANDING_ADDRESS_UNVERIFIED");
  }
  if (deposit.creditedTypeIDs?.length || (deposit.pirateOreSettlement && d.receipt(deposit.pirateOreSettlement))) {
    throw new Error("PIRATE_LANDING_RECEIPT_RECONCILIATION_REQUIRED");
  }
  deposit.destinationStationID = arrival.stationID;
  deposit.destinationSystemID = arrival.systemID;
  delete deposit.pirateOreSettlement;
  return true;
}

module.exports = { repairLanding };
