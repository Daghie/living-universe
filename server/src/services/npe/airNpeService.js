"use strict";

const path = require("path");
const BaseService = require(path.join(__dirname, "../baseService"));
const log = require(path.join(__dirname, "../../utils/logger"));
const AIR_NPE_NODE_GRAPH_ID = 49;
const {
  getCharacterTutorialSnapshot,
  isAirNpeEnabled,
  markCharacterTutorialSkipped,
} = require(path.join(__dirname, "./tutorialRuntime"));

function resolveCharacterID(args, session) {
  const directArg = Array.isArray(args) ? Number(args[0]) : NaN;
  if (Number.isFinite(directArg) && Math.trunc(directArg) > 0) {
    return Math.trunc(directArg);
  }
  return Number(session && (session.charid || session.characterID || 0)) || 0;
}

function getCharacterAirNpeCheckpoint(characterID) {
  const record = require("../character/characterState").getCharacterRecord(characterID);
  return Number(record && record.serverNodeGraphCheckpoints && record.serverNodeGraphCheckpoints[AIR_NPE_NODE_GRAPH_ID]) || 0;
}

class AirNpeService extends BaseService {
  constructor() {
    super("air_npe");
  }

  Handle_is_air_npe_enabled(args, session, kwargs) {
    log.debug("[AirNpeService] is_air_npe_enabled called");
    return isAirNpeEnabled();
  }

  Handle_get_air_npe_state(args, session) {
    log.debug("[AirNPE] get_air_npe_state called");
    return getCharacterTutorialSnapshot(resolveCharacterID(args, session))
      .airNpeState;
  }

  // New in 24.02 (storylines/client/airnpe.py _get_air_npe_checkpoint): the pilot's
  // checkpoint in the AIR NPE node graph (49). The client maps it to a scene with
  // get_scene_from_checkpoint and treats an unknown checkpoint as scene 1.1.
  Handle_get_air_npe_checkpoint_for_player(args, session) {
    log.debug("[AirNPE] get_air_npe_checkpoint_for_player called");
    return getCharacterAirNpeCheckpoint(resolveCharacterID([], session));
  }

  Handle_skip_air_npe(args, session) {
    const charId = resolveCharacterID(args, session);
    if (charId !== Number(session && (session.charid || session.characterID || 0))) return null;
    const skipResult = markCharacterTutorialSkipped(charId);
    if (
      skipResult.success &&
      skipResult.changed &&
      session &&
      typeof session.sendNotification === "function"
    ) {
      session.sendNotification("OnAirNpeStateChanged", "charid", [
        charId,
        skipResult.snapshot.airNpeState,
      ]);
    }
    return null;
  }
  async afterCallResponse(method, session, context = {}) {
    if (method === "skip_air_npe") await require("./tutorialLifecycle").flushPending();
    if (method === "get_air_npe_state" && resolveCharacterID(context.args, session) === Number(session?.charid || session?.characterID || 0)) {
      try { await require("./airNpeRuntime").ensureForSession(session); }
      catch (error) { log.warn(`[AirNPE] resume failed: ${error.message}`); }
    }
  }
}

module.exports = AirNpeService;
