"use strict";

// +510 global missions P2: the saved chain progress writer, registered with the LU missions framework as a
// generator that never offers anything (claims() is false) and only listens to the stock lifecycle events.
//
// On 'completed' the just-completed part is added to the pilot's progress at that agent; on 'quit' or
// 'declined' (or an accepted part running out of time) the chain at that agent is marked closed and completed parts stay completed. The event does
// not name the mission, so the entry is the newest history row of that agent with the matching status
// (the stock runtime unshifts it before it notifies). A mission that is not a chain part costs one
// snapshot read and no write.
//
// The catalogue (chains.defaultIndex) decides membership, the order and the next part; this module only
// persists "these parts are done at this agent" and "this chain was quit/declined here".

const chains = require("./chains");

const STATUSES = Object.freeze({
  completed: ["completed"],
  declined: ["declined"],
  quit: ["quit", "expired"],
  // An accepted part that ran out of time: the runtime's own listener-only event (an expired offer is not one).
  accepted_expired: ["expired"],
});

function createChainProgressRecorder({ engine, log = null, now = () => Date.now() }) {
  const counters = { completed: 0, quit: 0, declined: 0, notChain: 0, faults: 0 };

  function warn(line) {
    if (log && typeof log.warn === "function") log.warn(`[LuMissions] chain progress: ${line}`);
  }

  function onEvent(event) {
    const rawName = String(event && event.event || "");
    if (!Object.prototype.hasOwnProperty.call(STATUSES, rawName)) return;
    const eventName = rawName === "accepted_expired" ? "quit" : rawName;
    if (!chains.chainsEnabled()) return;
    const characterID = Number(event.characterID);
    const agentID = Number(event.agentID);
    if (!(characterID > 0) || !(agentID > 0)) return;
    try {
      const index = chains.defaultIndex();
      if (!index || !index.ok) return;
      const snapshot = engine.missionRuntimeState.getCharacterStateSnapshot(characterID);
      const history = snapshot && Array.isArray(snapshot.history) ? snapshot.history : [];
      const entry = history.find((row) => Number(row && row.agentID) === agentID &&
        STATUSES[rawName].includes(String(row && row.runtimeStatus || "").toLowerCase()));
      if (!entry || !index.byContentID.has(Number(entry.contentID))) {
        counters.notChain += 1;
        return;
      }
      const written = engine.missionRuntimeState.mutateCharacterState(characterID, (characterState) => {
        if (!characterState.luMissionChainProgressByAgentID ||
            typeof characterState.luMissionChainProgressByAgentID !== "object" ||
            Array.isArray(characterState.luMissionChainProgressByAgentID)) {
          characterState.luMissionChainProgressByAgentID = {};
        }
        const root = characterState.luMissionChainProgressByAgentID;
        const key = String(agentID);
        root[key] = chains.recordProgress(root[key], { missionID: entry.contentID, event: eventName,
          nowMs: now(), index });
        return root[key];
      });
      if (!written || !written.success) {
        counters.faults += 1;
        warn(`write refused char=${characterID} agent=${agentID}: ${written && written.errorMsg}`);
        return;
      }
      counters[eventName] += 1;
      // The stock completion flush ran before this listener; make the new row durable here, the same way
      // the runtime flushes its own lifecycle transitions.
      try {
        engine.gameStore.flushTableSync("missionRuntimeState");
      } catch (_error) {
        warn("progress flush failed; the row stays in the write cache");
      }
    } catch (error) {
      counters.faults += 1;
      warn(`${eventName} char=${characterID} agent=${agentID}: ${error.message}`);
    }
  }

  return {
    kind: "luMissionChains",
    claims: () => false,
    offer: () => null,
    onEvent,
    stats: () => ({ ...counters, enabled: chains.chainsEnabled() }),
  };
}

module.exports = { createChainProgressRecorder };
