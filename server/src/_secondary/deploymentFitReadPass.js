"use strict";

// One synchronous departure pass shares immutable NPC metadata and the fit
// implied by the actor's complete fitting fields. Custody and crew are never
// cached here. A refit changes the key; the next pass rereads the catalogs.
function createDeploymentFitReadPass({ npcData, resolveFit }) {
  const profiles = new Map(), loadouts = new Map(), fits = new Map();
  const read = (cache, id, get) => {
    if (!cache.has(id)) cache.set(id, get(id));
    return cache.get(id);
  };
  const reads = {
    getNpcProfile: id => read(profiles, id, value => npcData.getNpcProfile(value)),
    getNpcLoadout: id => read(loadouts, id, value => npcData.getNpcLoadout(value)),
  };
  return actor => {
    if (!actor) return null;
    if (!fits.has(actor.profileID)) fits.set(actor.profileID, new Map());
    const byProfile = fits.get(actor.profileID);
    const key = JSON.stringify([actor.shipTypeID, actor.doctrineID, actor.role,
      actor.equipmentBand, actor.droneBay, actor.pilotSkills]);
    if (!byProfile.has(key)) byProfile.set(key, resolveFit(actor, reads));
    return byProfile.get(key);
  };
}

module.exports = { createDeploymentFitReadPass };
