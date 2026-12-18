"use strict";

// b26 review F2/F2a: what a route flight does at a gate when its next system is a live Incursion
// system (owner 3A: never in, wait docked). Pure: the runtime (livingUniverseRuntime
// incursionAtGate) applies the answer.
//
// Inputs: the route's systemIDs, the flight's node index and direction, isBlocked(systemID), and
// hasStation(nodeIndex) (the route end has an endpoint station). The direction may point off the
// route at an end (advanceNetwork then flips it itself); the way the flight would really fly next
// is taken from that.
//
// Answers { action, direction }:
//   go    the next system is not blocked (direction unchanged)
//   back  fly the route the other way; `direction` makes advanceNetwork's next node the way back,
//         which is never blocked
//   dock  at a route end whose only way on is blocked: dock at that end's station. `direction` is
//         set so settleAtStation's flip leaves the docked flight facing the Incursion (the dock
//         hold then keeps it docked)
//   hold  nowhere allowed to go: wait here, direction unchanged
// The direction is always SET, never toggled, so a retry gives the same answer (no oscillation).
function decideAtGate({ systemIDs, nodeIndex, direction, isBlocked, hasStation }) {
  const ids = Array.isArray(systemIDs) ? systemIDs : [];
  const cur = Math.trunc(Number(nodeIndex));
  const dir = Number(direction) === -1 ? -1 : 1;
  const inRange = (index) => index >= 0 && index < ids.length;
  if (!inRange(cur) || ids.length < 2) return { action: "go", direction: dir };
  // The way it flies next: off the route at an end means advanceNetwork turns it round.
  const way = inRange(cur + dir) ? dir : -dir;
  if (!isBlocked(ids[cur + way])) return { action: "go", direction: dir };
  const back = cur - way;
  if (inRange(back) && !isBlocked(ids[back])) return { action: "back", direction: -way };
  if ((cur === 0 || cur === ids.length - 1) && hasStation(cur)) return { action: "dock", direction: -way };
  return { action: "hold", direction: dir };
}

// advanceNetwork's own next-node rule (for tests and callers that check where a flight lands).
function nextNodeIndex(length, nodeIndex, direction) {
  let next = nodeIndex + direction;
  if (next < 0 || next >= length) next = nodeIndex - direction;
  return next;
}

module.exports = { decideAtGate, nextNodeIndex };
