"use strict";

// A new crew's percentile is local to its faction. Saved crews carry their
// original doctrines; selection is called only while minting a new role pack.
function chooseHaulerBand(bands, index, total) {
  const midpoint = total > 0 ? (index + 0.5) * 100 : 0;
  return bands.find(band => band.upTo === undefined || midpoint <= band.upTo * total).group;
}

function countRolePacks(count, packSizes) {
  const descending = [...packSizes].sort((a, b) => b - a);
  let remaining = count, packs = 0;
  for (const size of descending) {
    packs += Math.floor(remaining / size);
    remaining %= size;
  }
  if (remaining) throw Error("FACTION_HAULER_PACK_MISSING:" + remaining);
  return packs;
}

function createFactionHaulerMix({ bands, getGroupID, expandGroup, getDoctrine, getProfileID, actorLoadout }) {
  function select(factionID, raceID, wanted) {
    const start = bands.findIndex(band => band.group === wanted);
    for (let index = start; index >= 0; index--) {
      const groupKey = bands[index].group, groupID = getGroupID(raceID, groupKey, factionID);
      const rows = groupID ? expandGroup(groupID) : [];
      if (rows.length) return { groupID, groupKey, rows, rung: bands[index].rung };
    }
    throw Error("FACTION_SMALL_HAULER_MISSING:" + factionID);
  }
  function smallDoctrine(actor) {
    return actor.haulerMixVersion === 1 ? getDoctrine(actor.haulerSmallDoctrineID) : null;
  }
  function genesisActor(actor) {
    const doctrine = smallDoctrine(actor);
    if (!doctrine) return actor;
    const candidate = { ...actor };
    actorLoadout.assignDoctrine(candidate, doctrine, { profileID: getProfileID(doctrine.doctrineID) });
    // The real pilot keeps both fits' required skills, including larger hulls.
    candidate.pilotSkills = actor.pilotSkills;
    return candidate;
  }
  function drawFallback(actor, draw, options) {
    const doctrine = smallDoctrine(actor);
    if (!doctrine || Number(doctrine.shipTypeID) === Number(actor.shipTypeID) && doctrine.doctrineID === actor.doctrineID) return false;
    const candidate = { ...actor };
    actorLoadout.swapToFallback(candidate, doctrine, { profileID: getProfileID(doctrine.doctrineID) });
    candidate.logisticsProfile = doctrine.logisticsProfile;
    if (draw(candidate, candidate.shipTypeID, options) !== "drawn") return false;
    Object.assign(actor, candidate);
    actorLoadout.notifyFit(actor);
    return true;
  }
  return { select, smallDoctrine, genesisActor, drawFallback };
}

module.exports = { chooseHaulerBand, countRolePacks, createFactionHaulerMix };
