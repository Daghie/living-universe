"use strict";

const api = require("../modApi");
let changedIDs;
function defaultChangedDoctrineIDs() {
  return changedIDs ||= new Set(api.gunHullDroneDoctrineIDs);
}
let doctrines;
function changedDoctrine(id) {
  if (!doctrines) {
    const ids = defaultChangedDoctrineIDs();
    doctrines = new Map(api.npcCatalogRegistry.listAllDoctrines()
      .flatMap(c => c.doctrines).filter(d => ids.has(d.doctrineID)).map(d => [d.doctrineID, d]));
  }
  return doctrines.get(id);
}

function widenSkills(actor, doctrine) {
  const skills = new Map((actor.pilotSkills || []).map(s => [Number(s.typeID), s]));
  for (const skill of doctrine.pilotSkills || []) {
    const previous = skills.get(Number(skill.typeID));
    if (!previous || Number(previous.level) < Number(skill.level)) skills.set(Number(skill.typeID),
      { ...skill, sources: [...new Set([...(previous?.sources || []), ...(skill.sources || [])])] });
  }
  actor.pilotSkills = [...skills.values()];
}

// Startup only, before the ordinary population durability fence and stock draw.
// No ledger writes: the doctrine becomes the next request, while current
// custody continues to describe exactly what an already-flying pilot holds.
function upgradeDroneBays({ state, resolveDoctrine = changedDoctrine, changedDoctrineIDs = defaultChangedDoctrineIDs(),
  getIssue, markActorDirty }) {
  let changed = 0;
  for (const actor of Object.values(state.actors || {})) {
    if (actor.gunHullDronesRevision === 1) continue;
    let touched = false;
    if (changedDoctrineIDs.has(actor.doctrineID) && !(actor.droneBay || []).length) {
      const doctrine = resolveDoctrine(actor.doctrineID);
      if (doctrine?.droneBay?.length) {
        actor.droneBay = structuredClone(doctrine.droneBay);
        widenSkills(actor, doctrine);
        if (actor.stockDrawn && actor.stockReservationID) {
          const issue = getIssue(actor.corporationID, actor.stockReservationID);
          if (["issued", "reserved"].includes(issue?.status)) {
            actor.remainingDroneBay = require("./deploymentDroneShortage").remainingBay(actor.droneBay, issue.items);
          }
        }
        touched = true;
      }
    }
    if (changedDoctrineIDs.has(actor.primaryDoctrineID) && !(actor.primaryDroneBay || []).length) {
      const doctrine = resolveDoctrine(actor.primaryDoctrineID);
      if (doctrine?.droneBay?.length) {
        actor.primaryDroneBay = structuredClone(doctrine.droneBay);
        widenSkills(actor, doctrine);
        touched = true;
      }
    }
    if (touched) {
      actor.gunHullDronesRevision = 1;
      markActorDirty(actor);
      changed++;
    }
  }
  return { changed };
}

module.exports = { upgradeDroneBays };
