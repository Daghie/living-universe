"use strict";

function emptyShelf(ledger, actor) {
  const corporationID = Number(actor.corporationID);
  const view = ledger.deployments.get(corporationID);
  if (view.shared) {
    const items = Object.entries(view.bases[Number(actor.homeStationID)] || {}).filter(([, quantity]) => quantity > 0)
      .map(([typeID, quantity]) => ({ typeID: Number(typeID), quantity }));
    if (items.length) {
      const request = { corporationID, stationID: Number(actor.homeStationID), token: `test-empty:${actor.actorID}`, items };
      ledger.factionResources.reserve(request);
      ledger.factionResources.consume(request);
    }
    return;
  }
  for (const [station, stock] of Object.entries(ledger.deployments.get(corporationID).bases)) {
    const items = Object.entries(stock).filter(([, quantity]) => quantity > 0)
      .map(([typeID, quantity]) => ({ typeID: Number(typeID), quantity }));
    if (!items.length) continue;
    ledger.deployments.transfer({
      corporationID, stationID: Number(station), destinationStationID: 999,
      token: `test-empty:${station}`, items,
    });
  }
}

function deliverFit(ledger, actor) {
  const corporationID = Number(actor.corporationID);
  const op = Object.values(ledger.deployments.get(corporationID).operations)
    .find(entry => entry.actorID === actor.actorID && entry.items);
  if (!op) throw new Error("Test actor has no issued fit");
  ledger.deployments.credit({ corporationID, stationID: Number(actor.homeStationID),
    token: `test-replacement:${actor.actorID}`, items: op.items,
  });
}

module.exports = { emptyShelf, deliverFit };
