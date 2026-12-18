"use strict";

// The store half of the three family-estate state modules.
//
// Each of these files used to bind the gameStore singleton at module scope —
// `const database = require("../../gameStore")` — with no factory, no setStore
// and no injection point. gameStore/index.js refuses to load inside a
// `node --test` process, so eleven read/write/update functions were untestable
// in the fast lane, and the two that matter most were the ones nobody could
// reach: the classification that decides whether a missing row is a FRESH
// estate or a BROKEN one, and the durable flush that decides whether a
// completed project survives a restart. Getting the first wrong looks exactly
// like a new world.
//
// Each module now exposes `createStateStore({ repo })`. Nothing here opens a
// database; the fake repository below is the whole backend.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const estateDir = path.join(repoRoot, "server/src/services/estate");
const projectState = require(path.join(estateDir, "familyEstateProjectState"));
const claimState = require(path.join(estateDir, "familyEstateClaimState"));
const prologueState = require(path.join(estateDir, "familyEstatePrologueState"));

// A tableRepository-shaped fake. `reads` is a queue of results so a test can
// stage a store failure; anything else answers from `documents`.
function createFakeRepo(options = {}) {
  const state = {
    documents: options.documents || {},
    ensured: [],
    writes: [],
    flushes: [],
    readResult: options.readResult || null,
    writeResult: options.writeResult || { success: true },
    flushResult: options.flushResult || { success: true },
  };
  return {
    state,
    ensureTable(table) {
      state.ensured.push(table);
      return { success: true };
    },
    read(table, pathArg) {
      if (state.readResult) return state.readResult;
      const document = state.documents[table];
      return document === undefined
        ? { success: false, errorMsg: "ENTRY_NOT_FOUND" }
        : { success: true, data: document };
    },
    write(table, pathArg, value) {
      state.writes.push({ table, path: pathArg, value });
      if (state.writeResult.success) {
        if (pathArg === "/") {
          state.documents[table] = value;
        } else {
          const key = pathArg.replace(/^\//, "");
          state.documents[table] = { ...(state.documents[table] || {}), [key]: value };
        }
      }
      return state.writeResult;
    },
    flushTableSync(table) {
      state.flushes.push(table);
      return state.flushResult;
    },
  };
}

// ---------------------------------------------------------------- projects --

test("an estate nobody has claimed reads as the default project state", () => {
  const repo = createFakeRepo();
  const store = projectState.createStateStore({ repo });

  const state = store.readState(1_000);

  assert.equal(state.version, projectState.SCHEMA_VERSION);
  assert.deepEqual(Object.keys(state.projects), Object.keys(projectState.PROJECT_DEFINITIONS));
  assert.equal(state.projects.stabilization.status, "available");
  assert.deepEqual(state.ledger, []);
  assert.deepEqual(repo.state.ensured, [projectState.TABLE_NAME]);
});

test("a store error that is not a missing row is raised, not read as a fresh estate", () => {
  // The distinction this whole seam exists for: ENTRY_NOT_FOUND is a new world,
  // anything else is a broken one, and quietly returning defaults for the second
  // would overwrite a live estate on the next write.
  const repo = createFakeRepo({ readResult: { success: false, errorMsg: "TABLE_CORRUPT" } });
  const store = projectState.createStateStore({ repo });

  assert.throws(() => store.readState(), (error) => {
    assert.equal(error.code, "TABLE_CORRUPT");
    return true;
  });
});

test("a store answering with nothing at all is still a classified failure", () => {
  const repo = createFakeRepo({ readResult: undefined });
  repo.read = () => undefined;
  const store = projectState.createStateStore({ repo });

  assert.throws(
    () => store.readState(),
    { code: "FAMILY_ESTATE_PROJECT_READ_FAILED" },
  );
});

test("a durable write is not reported successful until the flush lands", () => {
  const repo = createFakeRepo();
  repo.state.flushResult = { success: false, errorMsg: "FLUSH_REFUSED" };
  const store = projectState.createStateStore({ repo });

  const result = store.writeState(store.readState(1_000), 1_000, { durable: true });

  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "FLUSH_REFUSED");
  assert.equal(result.uncertain, true, "the caller must know the write may still be on disk");
  assert.deepEqual(repo.state.flushes, [projectState.TABLE_NAME]);
});

test("an ordinary write is not flushed, and a durable one is", () => {
  const repo = createFakeRepo();
  const store = projectState.createStateStore({ repo });

  store.writeState(store.readState(1_000), 1_000);
  assert.deepEqual(repo.state.flushes, []);

  store.writeState(store.readState(1_000), 1_000, { durable: true });
  assert.deepEqual(repo.state.flushes, [projectState.TABLE_NAME]);
});

test("a failed write is reported with the store's own reason", () => {
  const repo = createFakeRepo({ writeResult: { success: false, errorMsg: "TABLE_LOCKED" } });
  const store = projectState.createStateStore({ repo });

  assert.deepEqual(store.writeState({}, 1_000), {
    success: false,
    errorMsg: "TABLE_LOCKED",
  });
});

test("updateState hands the updater a copy and persists what it returns", () => {
  const repo = createFakeRepo();
  const store = projectState.createStateStore({ repo });
  store.writeState(store.readState(1_000), 1_000);

  let handed = null;
  const result = store.updateState((draft) => {
    handed = draft;
    draft.projects.stabilization.status = "in_progress";
    return draft;
  }, 2_000);

  assert.equal(result.success, true);
  assert.equal(result.data.projects.stabilization.status, "in_progress");
  assert.equal(result.data.updatedAtMs, 2_000);

  handed.projects.stabilization.status = "mutated after the update";
  assert.equal(
    repo.state.documents[projectState.TABLE_NAME].projects.stabilization.status,
    "in_progress",
    "the updater's draft must be detached from what was stored",
  );
});

test("ensureState writes the normalized state back and returns it", () => {
  const repo = createFakeRepo();
  const store = projectState.createStateStore({ repo });

  const state = store.ensureState(5_000);

  assert.equal(state.updatedAtMs, 5_000);
  assert.equal(repo.state.writes.length, 1);
  assert.equal(repo.state.writes[0].path, "/");
});

test("ensureState returns the read state when the write fails, rather than throwing", () => {
  const repo = createFakeRepo({ writeResult: { success: false, errorMsg: "TABLE_LOCKED" } });
  const store = projectState.createStateStore({ repo });

  const state = store.ensureState(5_000);
  assert.equal(state.version, projectState.SCHEMA_VERSION);
});

// ------------------------------------------------------------------ claim --

test("a missing claim row is a fresh estate, whichever way the store says it", () => {
  for (const errorMsg of ["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"]) {
    const repo = createFakeRepo({ readResult: { success: false, errorMsg } });
    const store = claimState.createStateStore({ repo });

    const raw = store.readRawFamilyEstateClaimState();
    assert.deepEqual(raw, { raw: {}, missing: true }, `${errorMsg} means a new world`);
  }
});

test("any other claim read failure is a broken estate, and carries the store's reason", () => {
  const repo = createFakeRepo({ readResult: { success: false, errorMsg: "DISK_ERROR" } });
  const store = claimState.createStateStore({ repo });

  assert.throws(() => store.readRawFamilyEstateClaimState(), (error) => {
    assert.equal(error.code, "FAMILY_ESTATE_CLAIM_READ_FAILED");
    assert.equal(error.storeError, "DISK_ERROR");
    return true;
  });
});

test("a claim row that is not an object is refused rather than normalized away", () => {
  const repo = createFakeRepo({ readResult: { success: true, data: ["not", "a", "record"] } });
  const store = claimState.createStateStore({ repo });

  assert.throws(
    () => store.readRawFamilyEstateClaimState(),
    { code: "FAMILY_ESTATE_CLAIM_STATE_INVALID" },
  );
});

test("ensure rewrites a claim row that is stale, and leaves a current one alone", () => {
  const repo = createFakeRepo();
  const store = claimState.createStateStore({ repo });

  const first = store.ensureFamilyEstateClaimState({ structureID: 700 });
  assert.equal(repo.state.writes.length, 1, "a missing row is written");
  assert.equal(first.structureID, 700);

  store.ensureFamilyEstateClaimState({ structureID: 700 });
  assert.equal(repo.state.writes.length, 1, "a current row is not rewritten");
});

test("a failed claim write is raised, because the caller believed it persisted", () => {
  const repo = createFakeRepo({ writeResult: { success: false, errorMsg: "TABLE_LOCKED" } });
  const store = claimState.createStateStore({ repo });

  assert.throws(
    () => store.ensureFamilyEstateClaimState({ structureID: 700 }),
    { code: "TABLE_LOCKED" },
  );
});

test("updating a claim persists the updater's result", () => {
  const repo = createFakeRepo();
  const store = claimState.createStateStore({ repo });
  store.ensureFamilyEstateClaimState({ structureID: 700 });

  const result = store.updateFamilyEstateClaimState((draft) => {
    claimState.appendHistory(draft, { action: "claimed", detail: "by the heir" });
    return draft;
  }, { structureID: 700 });

  assert.equal(result.success, true);
  assert.equal(result.data.history.at(-1).action, "claimed");
  assert.equal(
    repo.state.documents[claimState.FAMILY_ESTATE_CLAIM_TABLE].history.at(-1).action,
    "claimed",
  );
});

// --------------------------------------------------------------- prologue --

test("a prologue record is written under its own character key, not at the root", () => {
  const repo = createFakeRepo();
  const store = prologueState.createStateStore({ repo });

  const result = store.writePrologueRecord(90_000_001, { stage: "arrival" });

  assert.equal(result.success, true);
  assert.equal(repo.state.writes[0].path, "/90000001");
  assert.equal(repo.state.writes[0].table, prologueState.FAMILY_ESTATE_PROLOGUE_TABLE);
});

test("a prologue write without a resolvable character is refused, not written", () => {
  const repo = createFakeRepo();
  const store = prologueState.createStateStore({ repo });

  for (const characterID of [0, -1, null, undefined, "not a character"]) {
    const result = store.writePrologueRecord(characterID, {});
    assert.deepEqual(result, {
      success: false,
      errorMsg: "FAMILY_ESTATE_PROLOGUE_CHARACTER_REQUIRED",
    });
  }
  assert.deepEqual(repo.state.writes, [], "nothing reached the store");
});

test("a character with no prologue reads as a default record", () => {
  const repo = createFakeRepo();
  const store = prologueState.createStateStore({ repo });

  const record = store.readPrologueRecord(90_000_002);
  assert.equal(record.characterID, 90_000_002);
  assert.deepEqual(record.history, []);
});

test("a prologue update round-trips through the character key", () => {
  const repo = createFakeRepo();
  const store = prologueState.createStateStore({ repo });

  store.writePrologueRecord(90_000_003, {});
  const result = store.updatePrologueRecord(90_000_003, (draft) => {
    prologueState.appendHistory(draft, "briefed", "by the executor", 1_000);
    return draft;
  });

  assert.equal(result.success, true);
  assert.equal(result.data.history.at(-1).action, "briefed");
  assert.equal(store.readPrologueRecord(90_000_003).history.at(-1).detail, "by the executor");
});

// ------------------------------------------------------------------ seams --

test("requiring these modules opens no database", () => {
  // The point of the whole item: the default store is memoized and lazy, so the
  // gameStore singleton is not touched until a production caller asks for it.
  // This file has already required all three and driven them through fakes.
  for (const module of [projectState, claimState, prologueState]) {
    assert.equal(typeof module.createStateStore, "function");
  }
});
