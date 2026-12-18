"use strict";

// The old procedural painter supplied these identities and quantities. Keep
// its frozen last generation with the instance, never as a second live owner.
function createLegacy(d) {
  function snapshot(instance) {
    const template = d.template(instance.templateID);
    const ids = [...new Set(template?.resourceComposition?.gasTypeIDs || [])];
    const records = ids.map(d.type).filter(Boolean);
    if (!records.length) return [];
    const siteID = Number(instance.metadata?.siteID || instance.instanceID);
    const count = Math.max(records.length, d.count());
    const persisted = d.persisted(instance.solarSystemID);
    return Array.from({ length: count }, (_, index) => {
      const member = d.member(siteID, index, records[index % records.length]);
      const state = persisted[String(member.entityID)];
      return { ...member, remainingQuantity: state?.siteInstanceID && state.siteInstanceID !== instance.instanceID
        ? member.remainingQuantity : Math.max(0, Math.min(member.originalQuantity,
          state?.remainingQuantity ?? member.remainingQuantity)) };
    });
  }
  function build(instance, anchor) {
    const recorded = instance.spawnState?.miningRockRemainingByID || {};
    return (instance.spawnState?.gasLegacyMembers || []).map(member => {
      const remaining = Math.max(0, Math.min(member.originalQuantity,
        recorded[String(member.entityID)] ?? member.remainingQuantity));
      if (!remaining) return null;
      const entity = d.entity("gas", instance.solarSystemID,
        Number(instance.metadata.siteID), anchor.position, member,
        { generatedMiningSite: false, instanceID: instance.instanceID, siteID: instance.metadata.siteID });
      if (!entity) return null;
      return { ...entity, dungeonMaterializedSiteContent: true, dungeonMaterializedMiningRock: true,
        gasPersistentSource: true, dungeonSiteInstanceID: instance.instanceID,
        miningRemainingQuantity: remaining, miningOriginalQuantity: member.originalQuantity };
    }).filter(Boolean);
  }
  return { snapshot, build };
}
module.exports = { createLegacy };
