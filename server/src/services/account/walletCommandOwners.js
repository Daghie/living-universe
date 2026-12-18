"use strict";

// The characters and corporations a wallet command touches, by command type. The wallet process
// uses it to publish their records after a command; the game uses it to send the wallet process
// any owner it has not seen yet.
function touchedOwnerIDs(commandType, payload = {}) {
  if (commandType === "character.transfer-isk") {
    return {
      characterIDs: [payload.fromCharId, payload.toCharId],
      corporationIDs: [],
    };
  }
  if (commandType === "corporation.transfer-isk") {
    return {
      characterIDs: [],
      corporationIDs: [
        payload.fromCorporationID,
        payload.toCorporationID,
      ],
    };
  }
  if (commandType === "corporation.liquidate-to-character") {
    return {
      characterIDs: [payload.toCharacterID],
      corporationIDs: [payload.fromCorporationID],
    };
  }
  if (commandType === "corporation.distribute-isk") {
    const allocations = Array.isArray(payload.allocations)
      ? payload.allocations
      : [];
    return {
      characterIDs: allocations
        .filter((allocation) => allocation && allocation.kind === "character")
        .map((allocation) => allocation.ownerID),
      corporationIDs: [
        payload.sourceCorporationID,
        ...allocations
          .filter((allocation) =>
            allocation && allocation.kind === "corporation")
          .map((allocation) => allocation.ownerID),
      ],
    };
  }
  if (String(commandType).startsWith("character.")) {
    return { characterIDs: [payload.charId], corporationIDs: [] };
  }
  if (String(commandType).startsWith("corporation.")) {
    return { characterIDs: [], corporationIDs: [payload.corporationID] };
  }
  return { characterIDs: [], corporationIDs: [] };
}

module.exports = { touchedOwnerIDs };
