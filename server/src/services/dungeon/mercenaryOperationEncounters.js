"use strict";

// Authored patrols for EveJS. The client identifies the spawners, but their
// server-side compositions are absent from the installed data and public SDE.
const operationProfiles = new Map([
  [12356, [
    [76016, "mercenary_crow"], [76020, "mercenary_wolf"],
    [76023, "mercenary_rapier"], [86607, "gaffer_raven"],
  ]],
  [12367, [
    [86448, "obstructing_scavenger"], [86450, "collapsing_forager"],
    [86451, "siphoning_guardian"], [86454, "secure_emergence"],
  ]],
  [12368, [
    [86477, "paralyzing_pilum"], [86479, "parasomnia_pilum"],
    [86482, "parasomnia_toxotai"], [86703, "drifter_strike_cruiser"],
  ]],
  [12369, [
    [86459, "chained_servant"], [86458, "inescapable_succubus"],
    [86461, "exacting_phantasm"], [86462, "citizen_commander"],
  ]],
]);

function hasPatrols(template) {
  return template?.siteFamily === "mercenary_operation" && operationProfiles.has(template.sourceDungeonID);
}

function projectPopulationHints(template, hints) {
  if (!hasPatrols(template) || hints?.encounters?.length || hints?.encounter) return hints;
  const gate = template.siteSceneProfile?.gateProfiles?.find(row => row.roomKey === template.entryRoomKey);
  const roomKey = gate?.destinationRoomKey;
  if (!roomKey || roomKey === template.entryRoomKey) return hints;
  const [scout, wing, heavy, commander] = operationProfiles.get(template.sourceDungeonID);
  const formations = [[scout, wing], [scout, wing, heavy], [scout, wing, wing, heavy], [commander]];
  const ownerID = template.clientDungeonContent?.reactiveSpawners?.find(row => row.roomKey === roomKey)?.ownerID;
  const encounters = formations.map((formation, index) => {
    const waveIndex = index + 1;
    const key = `operation-wave-${waveIndex}`;
    const spawnEntries = formation.map(([typeID, profile], slot) => ({
      key: `${key}-ship-${slot + 1}`,
      typeID,
      spawnQuery: `parity_irregular_entities_${typeID}_${profile}`,
      entityKind: "npc",
      ownerID,
    }));
    return {
      key,
      roomKey,
      waveIndex,
      trigger: index === 0 ? "on_room_active" : "wave_cleared",
      ...(index > 0 ? { prerequisiteKey: `operation-wave-${index}` } : {}),
      spawnQuery: spawnEntries[0].spawnQuery,
      spawnEntries,
    };
  });
  return { ...hints, encounters };
}

module.exports = { hasPatrols, projectPopulationHints };
