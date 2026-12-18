"use strict";

// Server-side listeners for a corporation's headquarters moving. Stock code
// has no event for it: corpStationMgr.MoveCorpHQHere writes the record and
// notifies clients. A mod registers here to follow the move; a listener that
// throws is logged and does not undo the move or stop the others.

const listeners = new Map();

function registerHeadquartersListener(listenerID, listener) {
  const id = String(listenerID || "").trim();
  if (!id || typeof listener !== "function") {
    return { success: false, errorMsg: "HEADQUARTERS_LISTENER_INVALID" };
  }
  listeners.set(id, listener);
  return { success: true };
}

function unregisterHeadquartersListener(listenerID) {
  return listeners.delete(String(listenerID || "").trim());
}

function notifyHeadquartersMoved(event = {}) {
  let failures = 0;
  for (const [id, listener] of listeners) {
    try {
      listener({ ...event });
    } catch (error) {
      failures += 1;
      try {
        require("../../utils/logger").warn(
          `[CorpHeadquarters] listener ${id} failed for corporation ${event.corporationID}: ${error.message}`,
        );
      } catch (_) {
        // Logging is best effort.
      }
    }
  }
  return { notified: listeners.size, failures };
}

module.exports = {
  notifyHeadquartersMoved,
  registerHeadquartersListener,
  unregisterHeadquartersListener,
};
