"use strict";

// Gas arrives as its named raw recipe input. The faction receipt owns real
// station custody; no refinery conversion, market buyer or ISK is invented.
function settleGasDeposit(deposit, corporationID, nowMs, d) {
  if (deposit.resourceFamily !== "gas") return false;
  if (deposit.status !== "pending") return true;
  if (!deposit.creditRawOre || Number(deposit.arrivalStationID) !== Number(deposit.destinationStationID))
    throw Error("GAS_DROPOFF_BERTH_UNVERIFIED");
  const items = (deposit.ore || []).map(row => ({ typeID: Number(row.typeID), quantity: Number(row.quantity) }))
    .sort((a, b) => a.typeID - b.typeID);
  if (!items.length || items.some(row => !d.gas(row.typeID) || !Number.isSafeInteger(row.quantity) || row.quantity <= 0))
    throw Error("GAS_DEPOSIT_ITEMS_INVALID");
  const wanted = { corporationID, stationID: Number(deposit.destinationStationID),
    token: `gas-deposit:${deposit.depositID}`, items };
  const plan = deposit.gasSettlement ||= wanted;
  const same = row => Number(row.corporationID) === Number(wanted.corporationID) &&
    Number(row.stationID) === wanted.stationID && JSON.stringify(row.items) === JSON.stringify(items);
  if (!same(plan)) throw Error("GAS_DEPOSIT_RECEIPT_CONFLICT");
  const receipt = d.pool.getOperation(plan.corporationID, plan.token);
  if (receipt && (receipt.status !== "credited" || !same(receipt))) throw Error("GAS_DEPOSIT_RECEIPT_CONFLICT");
  // Fence the source plan before the stock owner's exactly-once credit.
  d.checkpoint([{ collection: "miningDeposits", id: deposit.depositID }]);
  if (!receipt) {
    if (!d.pool.canCreditAt(plan.corporationID, plan.stationID)) throw Error("GAS_DESTINATION_NOT_AUTHORIZED");
    const result = d.pool.credit({ ...plan, depositID: deposit.depositID, arrivalStationID: deposit.arrivalStationID,
      nowMs, authority: "living-economy", reason: "harvested-faction-gas" });
    if (!result?.success) throw Error(result?.errorMsg || "GAS_STATION_CREDIT_PENDING");
  }
  const before = { ...deposit };
  Object.assign(deposit, { status: "delivered", deliveredAtMs: nowMs, settlement: "faction-raw-gas",
    grossMarketValue: 0, outputValuations: [], outputs: items, creditedTypeIDs: items.map(row => row.typeID), lastError: null });
  try { d.checkpoint([{ collection: "miningDeposits", id: deposit.depositID }]); }
  catch (error) {
    for (const key of Object.keys(deposit)) delete deposit[key]; Object.assign(deposit, before); throw error;
  }
  return true;
}

module.exports = { settleGasDeposit };
