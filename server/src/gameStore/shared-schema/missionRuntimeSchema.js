// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");
const { missionRecordNode, missionIdentityFields } = require("./missionRecordNodes");

function map(property, table, fields, children = [], valueProperty = null) {
  return { property, kind: "map", valueProperty, node: { table, fields, children } };
}

const version = ["version", "format_version", "int"];
const lastUpdated = ["lastUpdatedAtMs", "last_updated_at_ms", "real"];
const agent = ["agentID", "agent_id", "int"];
const sequence = ["missionSequence", "mission_sequence", "int"];
const template = ["missionTemplateID", "template_id", "text"];
const content = ["contentID", "content_id", "intOrText"];
const issuedCount = ["issuedCompletedCount", "issued_completed_count", "int"];
const counter = ["counterKey", "counter_key", "text"];
const faction = ["factionID", "faction_id", "int"];
const level = ["missionLevel", "mission_level", "int"];

function epicArcProgress() {
  return object("epicArcProgress", "mission_epic_progress", [version], [
    map("missionStatusByArcID", "mission_epic_arcs", [], [
      map("missions", "mission_epic_arc_statuses", [
        ["missionID", "mission_id", "intOrText"],
        ["acceptedDate", "accepted_filetime", "decimalOrEmpty"], ["completedDate", "completed_filetime", "decimalOrEmpty"],
        ["quitDate", "quit_filetime", "decimalOrEmpty"], ["nameID", "name_id", "int"], agent, sequence, template, lastUpdated,
      ]),
    ], "missions"),
    map("completedArcsByID", "mission_completed_epic_arcs", [
      ["epicArcID", "arc_id", "int"], ["completedMissionID", "completed_mission_id", "intOrText"],
      ["completedAtFileTime", "completed_filetime", "decimalOrEmpty"], ["replayUntilFileTime", "replay_until_filetime", "decimalOrEmpty"],
      agent, sequence, template, lastUpdated,
    ]),
  ]);
}

function storylineProgress() {
  const offerFields = [
    agent, counter, faction, level, ["level", "legacy_mission_level", "int"], sequence, issuedCount, content, template,
    ["status", "status", "text"], ["offeredAtFileTime", "offered_filetime", "decimalOrEmpty"],
    ["expiresAtFileTime", "expires_filetime", "decimalOrEmpty"], ["declinedAtFileTime", "declined_filetime", "decimalOrEmpty"],
    ["expiredAtFileTime", "expired_filetime", "decimalOrEmpty"], ["closedAtFileTime", "closed_filetime", "decimalOrEmpty"], lastUpdated,
  ];
  const milestone = map("issuedMilestonesByCounterKey", "mission_storyline_milestones", [
    counter, issuedCount, ["issuedAtFileTime", "issued_filetime", "decimalOrEmpty"],
    agent, sequence, content, template, lastUpdated,
  ]);
  // Earlier builds stored the issued count directly under the counter key.
  milestone.node.scalarFallback = true;
  return object("storylineProgress", "mission_storyline_progress", [version], [
    map("countersByFactionAndLevel", "mission_storyline_counters", [
      faction, level, ["level", "legacy_mission_level", "int"], ["completedCount", "completed_count", "int"],
      ["lastMissionSequence", "latest_sequence", "int"], ["lastAgentID", "latest_agent_id", "int"],
      ["lastSolarSystemID", "latest_system_id", "int"], ["lastContentID", "latest_content_id", "intOrText"],
      ["lastMissionTemplateID", "latest_template_id", "text"], ["lastCompletedAtFileTime", "latest_completed_filetime", "decimalOrEmpty"], lastUpdated,
    ]),
    milestone,
    ...[
      ["pendingOffersByAgentID", "pending"], ["declinedOffersByAgentID", "declined"], ["expiredOffersByAgentID", "expired"],
    ].map(([property, status]) => map(property, `mission_storyline_${status}_offers`, offerFields)),
  ]);
}

// +510 global missions P2 (2 Dec 2026): connected-chain progress, next to the career chains and saved the
// same way (one additive root per pilot). Completed parts are a set of content IDs; the catalogue's chain
// list gives the order. The active mission record is untouched: one content ID is one fixed part.
function luMissionChainProgress() {
  return map("luMissionChainProgressByAgentID", "mission_lu_chain_progress",
    [version, ["closedStatus", "closed_status", "text"], lastUpdated], [
      scalarCollection("completedMissionIDs", "mission_lu_chain_entries", "mission_id", "array", "intOrText"),
    ]);
}

function careerAgentChains() {
  return [
    map("careerChainProgressByAgentID", "mission_career_chains", [["closedStatus", "closed_status", "text"]], [
      scalarCollection("completedMissionIDs", "mission_career_chain_entries", "mission_id", "array", "intOrText"),
    ]),
  ];
}

function scalarRoot(key, table, column) {
  return { when: `NEW.key = '${key}'`, valueProperty: "value", node: { table, fields: [["value", column, "int"]] } };
}

// includeLuChains: the +510 missions P2 chain progress root (mission_lu_chain_progress/_entries).
// Off, the generated SQL is exactly the stock 815d5c261 text (the typed-schema pin test proves the
// addition is scoped to this root and nothing else moved).
function missionRuntimeSchema({ includeLuChains = true } = {}) {
  return nestedRecordSchema("missionRuntimeState", [
    scalarRoot("version", "mission_runtime_metadata", "format_version"),
    scalarRoot("nextMissionSequence", "mission_runtime_allocator", "next_mission_sequence"),
    ...numericGroupRoots("charactersByID", "owner_character_id", {
      table: "mission_characters",
      fields: [["characterID", "character_id", "int"], lastUpdated],
      children: [
        scalarCollection("missionSelectionCursorByAgentID", "mission_selection_cursors", "cursor", "map"),
        scalarCollection("lastOfferedMissionIDByAgentID", "mission_last_offered", "content_id", "map", "intOrText"),
        scalarCollection("declineTimersByAgentID", "mission_decline_timers", "replay_until_filetime", "map", "filetimeWithLegacy"),
        scalarCollection("completedCareerAgentIDs", "mission_completed_career_agents", "completed", "map", "bool"),
        { property: "missionsByAgentID", kind: "map", node: missionRecordNode("mission_active") },
        { property: "history", kind: "array", node: {
          table: "mission_history",
          fields: [
            ...missionIdentityFields, ["runtimeStatus", "runtime_status", "text"], lastUpdated,
            ["completedAtFileTime", "completed_filetime", "filetimeWithLegacy"],
          ],
        } },
        ...(includeLuChains ? [luMissionChainProgress()] : []),
        ...careerAgentChains(),
        epicArcProgress(),
        storylineProgress(),
        map("electionMissionOutbox", "mission_election_outbox", [
          ["seasonID", "season_id", "int"], ["index", "step_index", "int"],
          ["candidateKey", "candidate_key", "text"], ["completedAtMs", "completed_at_ms", "int"],
        ]),
        object("warpathMissionChallenge", "mission_warpath_challenges", [
          version, ["startsAtMs", "starts_at_ms", "int"], ["endsAtMs", "ends_at_ms", "int"],
          ["receivedAtMs", "received_at_ms", "int"], ["claims", "claims", "int"], ["count", "progress_count", "int"],
          ["points", "points", "int"], ["readyAtMs", "ready_at_ms", "int"],
        ]),
      ],
    }),
  ]);
}

module.exports = { missionRuntimeSchema };
