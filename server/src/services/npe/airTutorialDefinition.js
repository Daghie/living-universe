"use strict";

// The AIR chapters in one table: the server graph, its client chapter graph under master 716,
// the checkpoints (graph 49 checkpoints are authored identifiers, not an increasing counter),
// the next chapter's checkpoint and the tasks the chapter's graph sets. Chapter selection,
// client graph permission and task ownership all read it.
const PHASES = Object.freeze([
  { graphID: 685, clientGraphID: 725, scene: "1.1", checkpoints: [0, 12], next: 16, operationID: 2423,
    tasks: ["board_ship", "ship_hud", "start_repairing", "balin_warping"] },
  { graphID: 686, clientGraphID: 726, scene: "1.2", checkpoints: [16], next: 44, operationID: 2433,
    tasks: ["frigates_arrived", "orbiting_balin", "fleet_arrived", "frigates_destroyed", "cruiser_destroyed", "player_engaged_battleship", "player_in_pod", "player_dead"] },
  { graphID: 695, clientGraphID: 717, scene: "1.3", checkpoints: [44, 85, 86, 87, 88], next: 45,
    tasks: ["1.3.01_wake-up", "1.3.02_acp_reward_introduction", "1.3.03_redeeming_introduction", "1.3.04_board_corvette", "1.3.05_undock"] },
  { graphID: 709, clientGraphID: 718, scene: "1.4", checkpoints: [45], next: 89, operationID: 2594, templateID: "evejs.air-tutorial:10461",
    tasks: ["1.4.01_item_retrieval"] },
  { graphID: 710, clientGraphID: 724, scene: "1.5", checkpoints: [89, 90, 46, 47, 48, 49, 55], next: 50,
    tasks: ["1.5.01_fitting_introduction", "1.5.02_online_module_attempt", "1.5.03_skill_introduction", "1.5.04_skill_point_introduction", "1.5.05_skill_plan_introduction", "1.5.06_online_module", "1.5.07_opportunities_mission_introduction"] },
  { graphID: 711, clientGraphID: 719, scene: "2.1", checkpoints: [50, 51, 52, 56, 53, 54], next: 57, operationID: 2674, templateID: "evejs.air-tutorial:9245",
    tasks: ["2.1.01_enter_mining_site", "2.1.02_mine_asteroid_1", "2.1.03_mine_asteroid_2", "2.1.04_mine_asteroid_3", "2.1.05_loot_wreck", "2.1.06_back_to_station"] },
  { graphID: 712, clientGraphID: 720, scene: "2.2", checkpoints: [57, 58, 59, 60, 62], next: 63,
    tasks: ["2.2.01_move_ore", "2.2.02_market_introduction", "2.2.03_wallet_introduction", "2.2.04_acp_goal_introduction", "2.2.05_undock"] },
  { graphID: 713, clientGraphID: 721, scene: "2.3", checkpoints: [63], next: 64,
    tasks: ["2.3.01_system_navigation_introduction"] },
  { graphID: 714, clientGraphID: 722, scene: "2.4", checkpoints: [64, 65, 66], next: 67,
    tasks: ["2.4.01_agent_introduction", "2.4.02_skill_plan_reminder", "2.4.03_opportunities_mission_reminder"] },
  { graphID: 715, clientGraphID: 723, scene: "2.5", checkpoints: [67, 91, 92], next: null,
    tasks: ["2.5.01_acp_reward_reminder", "2.5.02_help_section_introduction", "2.5.03_handoff"] },
].map(phase => Object.freeze({ ...phase, checkpoints: Object.freeze(phase.checkpoints), tasks: Object.freeze(phase.tasks) })));

const byGraph = new Map(PHASES.map(phase => [phase.graphID, phase]));
const byCheckpoint = new Map(PHASES.flatMap(phase => phase.checkpoints.map(checkpoint => [checkpoint, phase])));
// Tasks that are client UI only (a conversation, a window, a help page): the client completes
// them wherever the pilot is. 2.5.02 (graph 684) is the Agency help page, 2.5.03 (graph 705)
// the handoff conversation.
const UI_TASKS = new Set([
  "1.3.01_wake-up", "1.3.02_acp_reward_introduction", "1.3.03_redeeming_introduction",
  "1.5.05_skill_plan_introduction", "1.5.07_opportunities_mission_introduction",
  "2.4.02_skill_plan_reminder", "2.4.03_opportunities_mission_reminder",
  "2.5.02_help_section_introduction", "2.5.03_handoff",
]);

function phaseForGraph(graphID) { return byGraph.get(Number(graphID)); }
function phaseForCheckpoint(checkpoint) { return byCheckpoint.get(Number(checkpoint)); }
function ownsTask(graphID, task) { return phaseForGraph(graphID)?.tasks.includes(task) === true; }
function isUiTask(graphID, task) { return ownsTask(graphID, task) && UI_TASKS.has(task); }

module.exports = { PHASES, phaseForGraph, phaseForCheckpoint, ownsTask, isUiTask };
