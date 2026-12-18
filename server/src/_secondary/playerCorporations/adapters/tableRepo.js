"use strict";

// A repository for one of LU Corp's gameStore tables, owned by
// service:playerCorporations (gameStore/tableOwnership.js). Strict: a write to
// any other table throws. The table is opened on first use. A test may pass
// its own in-memory store instead of the server's gameStore; that store is
// used as it is.

const path = require("node:path");

const OWNER_DOMAIN = "service:playerCorporations";
const TABLE_NAME = "playerCorpMembers";

function createTableRepo(gameStore, options = {}) {
  const engine = require(path.join(__dirname, "..", "..", "..", "modApi"));
  const table = options.table || TABLE_NAME;
  const serverStore = !gameStore || gameStore === engine.gameStore;
  const repo = serverStore
    ? engine.tableRepository.createTableRepository(OWNER_DOMAIN, { strict: true })
    : gameStore;
  const ensureTable = serverStore ? (name) => engine.gameStore.ensureTable(name) : (name) => gameStore.ensureTable(name);
  let ensured = false;

  function guard(name, { write = false } = {}) {
    if (name !== table) throw new Error(`playerCorporations repo only serves ${table}, not ${name}`);
    if (ensured || !write) return;
    // Opened on the first write; a read of a table not opened yet finds nothing.
    const exists = typeof repo.tableExists === "function" ? repo.tableExists(table) : true;
    if (!exists && typeof ensureTable === "function") ensureTable(table);
    ensured = true;
  }

  return Object.freeze({
    read(name, pathArg) {
      guard(name);
      return repo.read(name, pathArg);
    },
    isDurableFenceQueueEnabled() {
      return typeof repo.isDurableFenceQueueEnabled === "function" && repo.isDurableFenceQueueEnabled() === true;
    },
    getTableJournalEpoch(name) {
      guard(name);
      if (typeof repo.getTableJournalEpoch !== "function") throw new Error("CAREER_JOURNAL_EPOCH_UNSUPPORTED");
      return repo.getTableJournalEpoch(name);
    },
    getTableJournalMark(name) {
      guard(name);
      if (typeof repo.getTableJournalMark !== "function") throw new Error("CAREER_JOURNAL_MARK_UNSUPPORTED");
      return repo.getTableJournalMark(name);
    },
    waitForTableFlush(name) {
      guard(name);
      if (typeof repo.waitForTableFlush !== "function") return Promise.reject(new Error("TABLE_FLUSH_WAITER_UNSUPPORTED"));
      return repo.waitForTableFlush(name);
    },
    write(name, pathArg, value, writeOptions) {
      guard(name, { write: true });
      return repo.write(name, pathArg, value, writeOptions);
    },
    remove(name, pathArg) {
      guard(name, { write: true });
      return repo.remove(name, pathArg);
    },
    flushTableSync(name, options) {
      guard(name);
      return typeof repo.flushTableSync === "function" ? repo.flushTableSync(name, options) : { success: true };
    },
    // The table's written rows handed to the save journal without waiting
    // (gameStore/durableHandoff.handoffFence): { success, durable } or
    // { success, pending } (the worker still holds an earlier batch: retry
    // later). A test store with neither flush counts as durable.
    handoffFence(name) {
      guard(name);
      if (typeof repo.flushTableAsync !== "function" && typeof repo.flushTableSync !== "function") {
        return { success: true, durable: true };
      }
      return engine.durableHandoff.handoffFence(repo, name);
    },
    // Manufacturing project credit (jobs/projectProgress) proves its retry
    // intent from the saved row and the table revision. A store without them
    // keeps the method absent, so that code refuses rather than guesses.
    ...(typeof repo.readPersisted === "function" ? { readPersisted(name, pathArg) {
      guard(name);
      return repo.readPersisted(name, pathArg);
    } } : {}),
    ...(typeof repo.getTableMutationRevision === "function" ? { getTableMutationRevision(name) {
      guard(name);
      return repo.getTableMutationRevision(name);
    } } : {}),
    ...(typeof repo.flushTableAsync === "function" ? { flushTableAsync(name, flushOptions) {
      guard(name);
      return repo.flushTableAsync(name, flushOptions);
    } } : {}),
  });
}

module.exports = { OWNER_DOMAIN, TABLE_NAME, createTableRepo };
