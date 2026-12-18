"use strict";

// A researched contract for the two native Onslaught aliases, not a title-based heuristic.
// Geometry and names stay native; the rescue sequence is visible in our TQ capture and video.
const { buildEnvironmentProp } = require("./anomalyPackCompiler");
const CAPABILITY = "security-mission-rescue-objective-v1";
const CAPTURE = "2026-10-02_20-32-31_onslaught-unknown";
const SOURCES = [
  { source: "TQ_screenshot_capture", captureID: CAPTURE,
    files: ["004_p1-w1_wreck.png", "006_p1-w1_overview.png", "007_p1-w2_overview.png",
      "008_p1-w3_overview.png", "012_p1-w4_overview.png", "014_p1-w5_wreck.png"] },
  { sourceURL: "https://www.youtube.com/watch?v=Tl9K33r9yMc", source: "owner_supplied_video_and_initial_tracker_screenshot" },
  { sourceURL: "https://wiki.eveuniversity.org/index.php?title=Onslaught&oldid=231192", source: "wiki_walkthrough" },
];

function buildOnslaught(missionID, dungeonID, ir, profiles, todo) {
  if (![15168, 15170].includes(Number(missionID)) || dungeonID !== 4257) return null;
  const required = (objectID, typeID) => {
    const object = ir.objects.find((row) => row.objectID === objectID && row.typeID === typeID && row.roomID === 22341);
    if (!object) throw new Error(`Onslaught native object ${objectID}/${typeID} changed`);
    return object;
  };
  const survey = required(970962, 29213);
  const outpost = required(970864, 16840);
  required(970863, 32404);
  required(1007583, 2928);
  const containers = [survey, outpost].map((object) => ({
    ...buildEnvironmentProp(object), key: `onslaught:${object.objectID}`, contentKey: `onslaught:${object.objectID}`,
    count: 1, role: "mission_rescue", label: object.objectName,
    suppressSlimName: false, dunObjectNameID: object.objectNameID,
    explicitLoot: object === survey ? [{ typeID: 25885, quantity: 4 }] : [],
    persistsAfterResponse: true,
  }));
  if (survey.objectName !== "Survey Post" || outpost.objectName !== "Mining Outpost") {
    throw new Error("Onslaught authored structure names are missing or changed");
  }
  // TQ screenshots show 3 Infesters, then 1+1, 1+1, and 3 Infesters+1 Splinter.
  // The final wreck view has 14 drones (10 Infesters, 4 Splinters), hence final 2+1.
  const rosters = [[3, 0], [1, 1], [1, 1], [3, 1], [2, 1]];
  const anchors = ir.entityAnchors;
  if (!anchors.length) throw new Error("Onslaught native NPC anchors missing");
  const encounters = rosters.map(([infesters, splinters], index) => {
    const key = `security-wave:${index + 1}`;
    const anchor = anchors[index % anchors.length];
    const entries = [
      ...Array(infesters).fill("Infester Alvi"), ...Array(splinters).fill("Splinter Alvi"),
    ].map((name, ordinal, names) => {
      const profile = profiles.exact.get(name.toLowerCase());
      if (!profile || ![3750, 18087].includes(profile.shipTypeID)) throw new Error(`Onslaught NPC identity unresolved: ${name}`);
      const angle = ordinal * 2 * Math.PI / names.length;
      return { key: `${key}:${ordinal + 1}`, entityKind: "npc", role: "security_mission_hostile",
        profileID: profile.profileID, typeID: profile.shipTypeID, label: "Mining Drone", slimName: "Mining Drone", factionKey: "rogue_drones",
        hullClass: "frigate", positionOffset: { x: anchor.positionOffset.x + Math.cos(angle) * 500,
          y: anchor.positionOffset.y, z: anchor.positionOffset.z + Math.sin(angle) * 500 },
        exactAnchor: structuredClone(anchor), placementPolicyRef: "/defaults/spawnPlacement",
        evidenceClass: "TQ_screenshot_observation", sourceRefs: SOURCES };
    });
    return { key, roomKey: survey.roomKey, waveIndex: index + 1, amount: entries.length,
      trigger: index === 0 ? "mission_rescue_pickup" : index === 3 ? "mission_rescue_delivery" : "wave_cleared",
      ...([1, 2, 4].includes(index) ? { prerequisiteKey: `security-wave:${index}` } : {}),
      spawnQuery: "parity_infester_alvi", spawnEntries: entries, sourceAnchorKeys: [anchor.key] };
  });
  const rescueObjective = { version: 1, kind: "container_transfer_then_combat", sourceObjectID: survey.objectID,
    destinationObjectID: outpost.objectID, typeID: 25885, quantity: 4, approachRangeMeters: 2500,
    encounterKeys: encounters.map((row) => row.key),
    popups: { approachedAtMs: { titleID: 120906, textID: 124870 }, pickedUpAtMs: { titleID: 120907, textID: 124871 },
      deliveredAtMs: { titleID: 120904, textID: 124868 }, completedAtMs: { titleID: 120905, textID: 124869 } } };
  todo("/populationHints/rescueObjective/approachRangeMeters", 2500, "native_range_provisional_interpretation", SOURCES,
    "Validate approach tracker transition against live packets. Native Survey Post guard aggressionRange is 2500; using it as the surface approach threshold is provisional.");
  todo("/populationHints/rescueObjective/encounterKeys", rescueObjective.encounterKeys, "TQ_sequence_wiki_completion", SOURCES,
    "Validate exact completion and tracker transitions live. Delivery plus clearance of every authored wave is the baseline; the initial Approach is video-observed, while later RemoveItemFromContainer and DropItemInMissionContainer stages use verified supported-client contracts provisionally.");
  todo("/populationHints/rescueObjective/popups", rescueObjective.popups, "native_text_TQ_sequence", SOURCES,
    "Validate exact popup timing, title binding and once-per-instance replay; native texts and observed screenshot sequence are preserved.");
  encounters.forEach((plan, index) => {
    todo(`/populationHints/encounters/${index}/trigger`, plan.trigger, "TQ_sequence_wiki_trigger", SOURCES,
      "Validate exact live event/delay. Pickup and delivery branches follow the walkthrough; intervening reinforcements provisionally follow prior-wave clearance, with no added delay.");
    todo(`/populationHints/encounters/${index}/spawnEntries`, plan.spawnEntries, "TQ_observation_provisional_reuse", SOURCES,
      "Captured roster is one run, not the full randomized range. Final 2 Infesters + 1 Splinter is inferred by subtracting earlier waves from the 14 wrecks; validate both aliases and type IDs live. Native anchors reuse the shared 500m spread; per-wave anchor assignment is provisional.");
  });
  todo("/populationHints/environmentProps", { excludedInitialObjectIDs: [970863, 1007583], outpostObjectID: 970864 },
    "native_flags_TQ_initial_overview", SOURCES,
    "Validate later replacement/special object lifecycle. Conditional Cilis Leglise hull 970863 is not initial content. Co-located fortified colony 1007583 is retained raw but suppressed to match the two visible initial structures; replacement timing remains unverified.");
  todo("/populationHints/onslaughtDustCloud", null, "unimplemented_wiki_behavior", SOURCES,
    "TODO BACKLOG: Implement and validate dust-cloud damage to ships/drones. Native weather is retained, but exact pulse amounts, timing, area, activation and stop events are not yet captured.");
  return { containers, encounters, rescueObjective,
    excludedProps: new Set([970962, 970864, 970863, 1007583]),
    completion: { objectiveMode: "rescue_then_combat", completeOnEncounterClear: false,
      completeObjectiveOnEncounterClear: false, requiresMechanics: [CAPABILITY] },
    arrivalPopup: { titleID: 120903, textID: 124866 } };
}

module.exports = { buildOnslaught, CAPABILITY };
