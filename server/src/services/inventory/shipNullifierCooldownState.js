"use strict";

function normalizeShipNullifierCooldowns(value) {
  if (!Number.isFinite(value?.savedAtWallclockMs) || value.savedAtWallclockMs < 0 ||
      !Number.isFinite(value.timeDilation) || value.timeDilation <= 0 || value.timeDilation > 1 ||
      !value.remainingByModuleID || typeof value.remainingByModuleID !== "object" ||
      Array.isArray(value.remainingByModuleID)) {
    return null;
  }
  const entries = Object.entries(value.remainingByModuleID).filter(([key, remainingMs]) => {
    const moduleID = Number(key);
    return Number.isSafeInteger(moduleID) && moduleID > 0 && String(moduleID) === key &&
      Number.isFinite(remainingMs) && remainingMs > 0;
  });
  return entries.length === 0 ? null : {
    savedAtWallclockMs: value.savedAtWallclockMs,
    timeDilation: value.timeDilation,
    remainingByModuleID: Object.fromEntries(entries),
  };
}

module.exports = { normalizeShipNullifierCooldowns };
