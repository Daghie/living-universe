"use strict";

// One hunt target, read through one function.
//
// A report names its prey more than once and only one of those names is stable. `targetID` is
// what the observer saw -- an entity itemID on grid, the string `virtual:<actorID>` when the
// sighting came off the travel clock instead of a scene -- and entity IDs are handed out afresh
// when a virtual flight materialises. `targetActorID` is the pilot, which survives that.
//
// So nothing patches a stored report back into shape once per tick. Every read that wants a live
// entity asks here and gets the actor's current hull when the actor still has one, falling back
// to the observed id when it does not.

function huntTargetEntityID(report, actors) {
  if (!report) return 0;
  const live = report.targetActorID ? Number(actors?.[report.targetActorID]?.liveEntityID) : 0;
  if (Number.isFinite(live) && live > 0) return live;
  const observed = Number(report.targetID);
  return Number.isFinite(observed) && observed > 0 ? observed : 0;
}

// Two sightings of one prey. A report written before materialisation matches one written after
// only through the actor, which is why both halves are here and neither alone is enough.
function sameHuntTarget(a, b) {
  if (!a || !b) return false;
  return a.targetID === b.targetID ||
    Boolean(a.targetActorID && a.targetActorID === b.targetActorID);
}

module.exports = { huntTargetEntityID, sameHuntTarget };
