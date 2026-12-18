"use strict";

// The client's void system range (V-001 to V-200 sit at its start). A void system is private,
// instanced space: no Local, no map entry, no bookmarks, no cloaking, and none of the universe's own
// sites.
const VOID_SYSTEM_ID_MIN = 34_000_000;
const VOID_SYSTEM_ID_END = 35_000_000;

// Takes numbers only, so callers holding a string ID convert it first.
function isVoidSystemID(systemID) {
  return Number.isInteger(systemID) && systemID >= VOID_SYSTEM_ID_MIN && systemID < VOID_SYSTEM_ID_END;
}

// Whether a session's pilot is in a void system, read the way the services read a session's system.
function isSessionInVoidSystem(session) {
  return isVoidSystemID(Number(session?._space?.systemID || session?.solarsystemid2 || session?.solarsystemid));
}

// The client's shared rule is_bookmarking_suppressed (eveuniverse/solar_systems.py) covers void
// systems, and no client screen checks it, so the server refuses.
const VOID_BOOKMARK_REFUSAL = "You cannot create bookmarks in this system.";

// CannotScanInVoidSpace: the directional scan refusal. The client's rule
// is_directional_scanner_suppressed covers void systems and refuses before it asks the server,
// with this notice on screen; the client has no message of its own for void space, so the server
// sends the same text for a scan that comes anyway.
const CANNOT_SCAN_IN_VOID_SPACE = "Unknown local interference prevents normal sensor operation in system";

module.exports = { isVoidSystemID, isSessionInVoidSystem, VOID_BOOKMARK_REFUSAL, CANNOT_SCAN_IN_VOID_SPACE };
