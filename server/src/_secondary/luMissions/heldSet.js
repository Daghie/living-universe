"use strict";

// Mission builder v1 (#565): a small bounded set of "pilot:agent" keys, oldest dropped first. The generators use it
// to know which accepted missions are theirs when a lifecycle event arrives (the stock record is already gone when
// 'quit' arrives), so each can count its own quits. In memory, per process; after a restart the key is gone, so
// closedMissionID() names the mission from the pilot's saved history instead.

// The content ID of the newest history row at this agent if it ended as `status`, else 0. The stock runtime writes
// the row before it sends 'quit' or 'completed'.
function closedMissionID(readHistory, characterID, agentID, status) {
  if (typeof readHistory !== "function") return 0;
  const entry = (readHistory(characterID) || []).find((row) => row && Number(row.agentID) === Number(agentID));
  return entry && entry.runtimeStatus === status ? Number(entry.contentID) || 0 : 0;
}

function createHeldSet({ max = 10000 } = {}) {
  const keys = new Set();
  return {
    add(key) {
      keys.delete(key);
      keys.add(key);
      while (keys.size > max) keys.delete(keys.values().next().value);
    },
    delete: (key) => keys.delete(key),
    has: (key) => keys.has(key),
    size: () => keys.size,
  };
}

module.exports = { closedMissionID, createHeldSet };
