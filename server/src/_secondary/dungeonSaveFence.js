"use strict";

// Living Universe saves each table on its own (the direct lane), so a site row and the items it pays
// out can reach the disk at different moments. Stock saves everything in one group and needs no fence.
// These are the few places where a crash between two tables would lose or double goods. When the store
// saves in stock's group, flushTableSync refuses the call and the group already gives the guarantee.

function store() { return require("../gameStore"); }

function commit(tables, options, database = store()) {
  try {
    for (const table of [].concat(tables)) {
      const result = database.flushTableSync(table, options);
      if (!result || result.success !== true) {
        return { success: false, errorMsg: result?.errorMsg || "DUNGEON_RUNTIME_STATE_FLUSH_FAILED",
          timedOut: result?.timedOut === true };
      }
    }
    return { success: true };
  } catch (error) {
    if (error?.code === "GAMESTORE_SAVE_CALL_REFUSED") return { success: true, grouped: true };
    return { success: false, errorMsg: "DUNGEON_RUNTIME_STATE_FLUSH_FAILED", cause: error?.message,
      timedOut: error?.timedOut === true || error?.code === "PERSISTENCE_SYNC_WAIT_TIMEOUT" };
  }
}

// The fence of a durable dungeon mutation: null when the rows are saved, else the failure to return.
// A fence that timed out is pending, not failed: the batch stays queued and commits later, so the old
// rows are not written behind it. Dropping the cache makes the next read rebuild from the store.
function settleDiff(repo, table, { fail, dropCache }) {
  const saved = commit(table, undefined, repo);
  if (saved.success) return null;
  if (saved.timedOut) {
    dropCache();
    return { changed: 0, success: false, durable: false, errorMsg: saved.errorMsg, cause: saved.cause || null,
      rollback: { success: true, durable: false, skipped: true, reason: "timedOut" } };
  }
  const failure = fail(saved.errorMsg, saved.cause);
  const undone = commit(table, undefined, repo);
  if (failure.rollback) {
    failure.rollback.durable = undone.success;
    if (!undone.success) {
      failure.rollback.success = false;
      (failure.rollback.errors ||= []).push(`flush:${undone.errorMsg}`);
    }
  }
  return failure;
}

// Items, ISK and skills a node graph pays carry a receipt, but its key holds the graph's random id. The
// character row with that id is saved first, else a restart starts the graph anew and pays again. Each
// try blocks for the shared budget at most; the pauses between them do not block the game.
const GRAPH_REWARD_ATOMS = new Set([269, 363, 364]);
async function beforeGraphReward(atomID, database = store(), pause = ms => new Promise(done => setTimeout(done, ms))) {
  if (!GRAPH_REWARD_ATOMS.has(Number(atomID))) return;
  for (let left = 40; ; left -= 1) {
    const saved = commit("characters", {
      syncWaitMs: require("./persistenceSyncBudget").getSyncWaitMs(), caller: "nodegraph.reward",
    }, database);
    if (saved.success) return;
    if (!saved.timedOut || left <= 1) throw new Error(`NODEGRAPH_CHECKPOINT_FLUSH_FAILED: ${saved.errorMsg}`);
    await pause(250);
  }
}

// The saved row, not the one in memory: with separate saves the two differ until the fence.
function readSaved(table, pathArg) {
  const database = store();
  return typeof database.readDurable === "function" ? database.readDurable(table, pathArg) : null;
}

module.exports = { beforeGraphReward, commit, settleDiff, readSaved };
