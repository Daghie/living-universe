"use strict";

// /corpmember, as chatCommands hands it over: the developer shortcuts (off
// unless playerCorpDevCommandsEnabled), then the NPC debug view, then the
// corp's own command.

const path = require("node:path");

// [subcommand, optional second word] pairs that are developer-only: they
// create members, ISK or applicants out of nothing.
const DEV_SUBCOMMANDS = Object.freeze([
  ["add"], ["ladder", "seed"], ["stock"], ["pay"], ["fund"], ["lose"], ["recruit", "pulse"], ["sim", "money"], ["sim", "risk"], ["npcdebug"], ["haul"], ["drop"],
]);

const STATE_MESSAGES = Object.freeze({
  waiting: "Corporation members are starting up with the server; try again in a few seconds.",
  starting: "Corporation members are starting up with the server; try again in a few seconds.",
  failed: "Corporation members failed to start on this server; the server log has the reason.",
});

function isDevCommand(argumentText) {
  const words = String(argumentText || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  return DEV_SUBCOMMANDS.some((pattern) => pattern.every((word, index) => words[index] === word));
}

function executeCorpMemberSlash(session, argumentText) {
  const server = require("./server");
  const state = server.getState();
  if (STATE_MESSAGES[state]) return { success: false, message: STATE_MESSAGES[state] };
  const { settings } = require("./config").loadSettings();
  if (isDevCommand(argumentText) && settings.devCommands !== true) {
    return {
      success: false,
      message: "That /corpmember command is a developer shortcut and is off on this server (playerCorpDevCommandsEnabled).",
    };
  }
  const runtime = server.getRuntime();
  const dev = require("./devCommands");
  const ours = dev.executeDevCommand(session, argumentText, {
    service: runtime && runtime.service,
    resolveTypeID: (name) => (runtime ? runtime.resolveTypeID(name) : 0),
    typeName: (typeID) => (runtime ? runtime.typeName(typeID) : null),
    devHaul: runtime && runtime.devHaul ? runtime.devHaul : null,
    devDrop: runtime && runtime.devDrop ? runtime.devDrop : null,
  });
  if (ours) return ours;
  const engine = require(path.join(__dirname, "..", "..", "modApi"));
  const getScene = (systemID) => {
    const scenes = engine.space.scenes;
    return scenes && typeof scenes.get === "function" ? scenes.get(systemID) || null : null;
  };
  const debug = dev.executeNpcDebug(argumentText, {
    npcService: engine.npcService,
    getScene,
    relationOf: (controller, entity) => {
      const targetID = Number(controller.preferredTargetID || controller.currentTargetID) || 0;
      if (!targetID) return "-";
      const scene = getScene(Number(controller.systemID) || 0);
      const target = scene ? scene.getEntityByID(targetID) : null;
      const targetController = engine.npcService.getControllerByEntityID(targetID);
      return `${targetID}:${engine.npcCombatRelations.between(entity, target, controller, targetController) || "none"}`;
    },
  });
  if (debug) return debug;
  return require("./playerCorpMemberCommand").executeCorpMemberCommand(session, argumentText);
}

module.exports = { DEV_SUBCOMMANDS, executeCorpMemberSlash, isDevCommand };
