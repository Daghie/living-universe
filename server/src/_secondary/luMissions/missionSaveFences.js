"use strict";

// LU's save fences around stock's agent mission steps (port 261223.2).
//
// Why LU has them and stock does not: stock saves every table in one group per 2 s slot, so a crash can
// never keep one table of a step and lose the other. LU keeps its own save lane (row saves), which
// writes table by table. Without a fence a crash between two tables could keep "settlement paid, record
// dropped" and lose "mission completed", or the reverse: a lost reward or a mission to hand in twice.
// Every fence only waits for a save; none changes what a mission offers, asks or pays. If LU's lane ever
// saves a step's tables in one group, this file is the only place to change.

const path = require("path");

const MISSION_TABLE = "missionRuntimeState";
const gameStore = () => require(path.join(__dirname, "../../gameStore"));

function flush(table, errorMsg, options) {
  try {
    const result = gameStore().flushTableSync(table, options);
    if (result && result.success) return { success: true };
    const failure = { success: false, errorMsg: (result && result.errorMsg) || errorMsg };
    // #430a: a bounded fence that ran out of budget leaves its batch queued and owned by the save
    // worker. That is pending (the same step is retried later), never a lost write.
    if (require("../persistencePending").isPending(result)) {
      Object.assign(failure, { pending: true, busy: true, timedOut: result.timedOut === true });
    }
    return failure;
  } catch (_error) {
    return { success: false, errorMsg };
  }
}

/** `result` once `tables` (one name or a list, saved in that order) are on disk, else the save's failure. */
function fenced(tables, result, errorMsg) {
  if (!result || result.success !== true) return result;
  for (const table of Array.isArray(tables) ? tables : [tables]) {
    const saved = flush(table, errorMsg);
    if (!saved.success) return saved;
  }
  return result;
}

// ---- Accept ---------------------------------------------------------------------------------------
// The accept path is resumable: the offered identity and the final accepted row are re-fenced by the next
// Accept click, and every grant is idempotent by key. So its two fences wait from the #430a shared budget
// (bounded, may answer pending) instead of the ordinary 5 s, and a pending answer reaches the pilot as
// "click Accept again".
const MISSION_ACCEPT_RETRY_TEXT =
  "The agent's systems are still saving. The mission was not accepted yet; please click Accept again.";

function acceptFence(stage, errorMsg) {
  return flush(MISSION_TABLE, errorMsg, {
    syncWaitMs: require("../persistenceSyncBudget").getSyncWaitMs(),
    caller: `mission.accept.${stage}`,
  });
}

// A commit fence that answered pending leaves the row already "accepted" in memory, but the pilot was not
// told. Remember that record, so the retry answers acceptedNow and doAgentAction sends the journal change
// and the "accepted" notice, once. Memory only: after a restart the retry is stock's quiet repeat.
const pendingAcceptCommits = new Set();

/**
 * doAgentAction's Accept: stock's acceptMission between two save fences. The first keeps the offer's
 * number (the key of its cargo and gift grants) safe before anything is granted; the second keeps the
 * accepted mission safe before the pilot is told.
 */
function accept(characterID, agentRecord, acceptMission) {
  const identity = acceptFence("identity", "MISSION_OFFER_FLUSH_FAILED");
  if (!identity.success) return identity;
  const result = acceptMission(characterID, agentRecord);
  if (!result || result.success !== true || !result.data) return result;
  const key = `${characterID}:${agentRecord.agentID}:${result.data.missionSequence}`;
  const acceptedNow = result.acceptedNow === true || pendingAcceptCommits.has(key);
  if (!acceptedNow) return result;
  const commit = acceptFence("commit", "MISSION_ACCEPT_FLUSH_FAILED");
  if (!commit.success) {
    pendingAcceptCommits.add(key);
    return commit;
  }
  pendingAcceptCommits.delete(key);
  return { ...result, acceptedNow: true };
}

function isRetryableSave(result) {
  if (!result) return false;
  const reason = String(result.errorMsg || "");
  return result.pending === true || /^(FLUSH_PENDING|FLUSH_ERROR|WRITE_FAILED)$/.test(reason) ||
    /_(FLUSH_FAILED|NOT_DURABLE)$/.test(reason);
}

/**
 * A refused save is not a refused mission: the offer (or the accepted row) is still there. Keeps the
 * offer on screen and says so; null for every other refusal, where stock's idle talk answers.
 */
function acceptRetryConversation(result, missionRecord, buildOfferedConversation) {
  if (!isRetryableSave(result)) return null;
  require(path.join(__dirname, "../../utils/logger")).warn(
    `[MissionDebug] accept waits for a save reason=${result.errorMsg} pending=${result.pending === true} ` +
      `agent=${missionRecord && missionRecord.agentID}`);
  if (!missionRecord) return null;
  const conversation = buildOfferedConversation(missionRecord);
  return { ...conversation, agentSays: [MISSION_ACCEPT_RETRY_TEXT, conversation.agentSays[1]] };
}

module.exports = { MISSION_ACCEPT_RETRY_TEXT, MISSION_TABLE, accept, acceptRetryConversation, fenced };
