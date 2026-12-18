"use strict";

const { ANOMIC_AGENT_LEVEL, isAnomicMission } = require("../config/securityMissionAnomic");

const ROSTER_SOURCE = { source: "EVE University", url: "https://wiki.eveuniversity.org/Anomic_missions" };

// These group IDs are present on the existing templates' native entity anchors.
// The NPC types resolve to existing entries in the server NPC catalogue.
const ROSTERS = {
  16087: { 31556: [34141, 1, "frigate"] },
  16089: { 27633: [34142, 1, "frigate"] },
  16090: { 28881: [34143, 1, "frigate"] },
  16091: { 30399: [34144, 1, "frigate"] },
  16092: { 30453: [34145, 1, "frigate"] },
  16093: { 31602: [34155, 1, "frigate"], 28139: [34154, 2, "frigate"] },
  16094: { 29862: [34183, 1, "frigate"], 30385: [34182, 2, "frigate"] },
  16095: { 30436: [34185, 1, "frigate"], 30432: [34184, 2, "frigate"] },
  16096: { 29302: [34187, 1, "frigate"], 31768: [34186, 2, "frigate"] },
  16152: { 28564: [34783, 1, "battlecruiser"] },
  16153: { 30787: [34785, 1, "cruiser"], 29554: [35646, 2, "frigate"] },
  16154: { 29195: [35689, 1, "frigate"], 29267: [35679, 1, "industrial"] },
  16168: { 29658: [36848, 1, "supercarrier"], 31217: [36846, 3, "fighter"], 29726: [36847, 3, "fighter"] },
};

function anomicAgentLevelEvidence() {
  return { fieldPath: "/missionLevel", value: ANOMIC_AGENT_LEVEL,
    evidenceClass: "CCP_official_agent_pool", sourceRefs: [{ source: "CCP",
      url: "https://www.eveonline.com/news/view/size-matters-introducing-burner-missions" }],
    validationTODO: "TODO: Validate offer frequency per agent. CCP assigns Burner missions to the level 4 Security pool." };
}

function buildPlan(key, waveIndex, trigger, spawnEntries, extra = {}) {
  return { key, waveIndex, trigger, spawnEntries, roomKey: spawnEntries[0].roomKey,
    amount: spawnEntries.length, spawnQuery: spawnEntries[0].profileID, ...extra };
}

function applyAnomicMissionEncounters(template, npcProfiles) {
  const mission = template.securityMission;
  if (!isAnomicMission(mission.missionID)) return template;
  const hints = template.populationHints;
  const roster = ROSTERS[mission.missionID];
  const profilesByType = new Map((npcProfiles || []).map((profile) => [profile.shipTypeID, profile]));
  const roomProfiles = template.siteSceneProfile.roomProfiles;
  const entryRoom = roomProfiles.find((room) => room.roomKey === template.entryRoomKey);
  const seenGroups = new Set();
  const anchoredEntries = hints.entityAnchors.flatMap((anchor) => {
    const row = roster[anchor.npcGroupingID];
    const profile = row && profilesByType.get(row[0]);
    const room = roomProfiles.find((candidate) => candidate.roomKey === anchor.roomKey);
    if (!profile || !room) throw new Error(`Unresolved Anomic anchor ${template.templateID}:${anchor.npcGroupingID}`);
    seenGroups.add(anchor.npcGroupingID);
    const [typeID, count, hullClass] = row;
    const guard = hints.guardCommands.find((entry) => entry.objectID === anchor.objectID)?.sourceFields;
    const behaviorOverrides = {};
    if (guard?.aggressionRange > 0) behaviorOverrides.aggressionRangeMeters = guard.aggressionRange;
    if (guard?.orbitRange > 0) behaviorOverrides.orbitDistanceMeters = guard.orbitRange;
    const center = Object.fromEntries(["x", "y", "z"].map((axis, index) => [axis,
      anchor.positionOffset[axis] - (room.position[index] - entryRoom.position[index])]));
    return Array.from({ length: count }, (_, index) => {
      const angle = index * 2 * Math.PI / count;
      const positionOffset = count === 1 ? center : { x: center.x + 500 * Math.cos(angle),
        y: center.y, z: center.z + 500 * Math.sin(angle) };
      return { key: `${anchor.key}:burner:${index + 1}`, roomKey: anchor.roomKey,
        entityKind: "npc", role: "security_mission_hostile", typeID, hullClass,
        profileID: profile.profileID, label: profile.name, positionOffset, exactAnchor: anchor,
        ...(Object.keys(behaviorOverrides).length ? { behaviorOverrides } : {}),
        evidenceClass: "native_anchor_reviewed_roster", sourceRefs: [ROSTER_SOURCE] };
    });
  });
  if (seenGroups.size !== Object.keys(roster).length) throw new Error(`Missing Anomic anchor in ${template.templateID}`);

  let objectivePlans;
  const optionalPlans = [];
  if (mission.missionID === 16168) {
    const carrier = anchoredEntries.find((entry) => entry.typeID === 36848);
    const fighterWaves = (typeID) => [...Map.groupBy(
      anchoredEntries.filter((entry) => entry.typeID === typeID),
      (entry) => entry.exactAnchor.objectID,
    ).entries()].sort(([left], [right]) => left - right).map(([, entries]) => entries);
    const firstFighters = fighterWaves(36846);
    const secondFighters = fighterWaves(36847);
    if (!carrier || firstFighters.length !== 3 || secondFighters.length !== 3) {
      throw new Error(`Invalid Caldari Anomic carrier and wave anchors in ${template.templateID}`);
    }
    const waves = firstFighters.flatMap((fighters, index) => [fighters, secondFighters[index]]);
    optionalPlans.push(buildPlan("anomic-carrier", 1, "on_room_active", [{ ...carrier, passive: true }]));
    objectivePlans = waves.map((entries, index) => buildPlan(`security-wave:${index + 1}`, index + 1,
      index === 0 ? "on_room_active" : "wave_cleared", entries,
      index === 0 ? {} : { prerequisiteKey: `security-wave:${index}` }));
  } else {
    objectivePlans = [buildPlan("security-wave:1", 1, "on_room_active", anchoredEntries)];
  }

  if (mission.missionID === 16152) {
    const activeSentries = hints.sentryGuns.filter((entry) => entry.objectTriggerSpawn === true);
    hints.objectiveMarkers = activeSentries.map(({ key, roomKey, positionOffset }) => ({ key, roomKey, positionOffset }));
    for (const sentry of activeSentries) {
      const profile = profilesByType.get(sentry.typeID);
      if (!profile) throw new Error(`Missing Anomic sentry profile ${sentry.typeID}`);
      optionalPlans.push(buildPlan(sentry.key, 1, "proximity", [{ ...sentry, profileID: profile.profileID }], {
        proximityTargetKey: sentry.key, proximityRangeMeters: 10000,
      }));
    }
  }

  const completion = { objectiveMode: "destroy_all_encounters", completeObjectiveOnEncounterClear: true,
    encounterKeys: objectivePlans.map((plan) => plan.key), evidenceClass: "reviewed_anomic_roster" };
  const encounters = [...objectivePlans, ...optionalPlans];
  hints.encounters = encounters;
  hints.encounter = encounters[0];
  hints.completion = completion;
  hints.populationAuthority = "native_anchor_reviewed_roster";
  hints.exactContentCaps.encounterNpcs = Math.max(...encounters.map((plan) => plan.amount));
  hints.exactContentCaps.encounterNpcsByPlan = Object.fromEntries(encounters.map(({ key, amount }) => [key, amount]));
  mission.objective = { native: mission.nativeMission.killMission, ...completion };
  mission.validationTODOs = mission.validationTODOs.filter(({ fieldPath }) =>
    !/^\/populationHints\/(encounter|encounters|completion)(\/|$)/.test(fieldPath));
  mission.validationTODOs.push({ fieldPath: "/populationHints/encounters", value: encounters.map(({ key, trigger, amount }) => ({ key, trigger, amount })),
    evidenceClass: "native_anchor_reviewed_roster", sourceRefs: [ROSTER_SOURCE],
    validationTODO: "TODO: Verify support-ship repairs, NPC tuning, exact reinforcement timing, carrier departure and sentry behavior in live play." });
  return template;
}

module.exports = { anomicAgentLevelEvidence, applyAnomicMissionEncounters };
