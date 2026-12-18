"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createExploreSettings } = require("../src/_secondary/playerCorporations/explore/exploreSettings");

const CORP = 98000001;
function make() {
  const rows = {};
  const repo = { read: (t, p) => ({ success: true, data: rows[p] }), write: (t, p, v) => { rows[p] = v; return { success: true }; } };
  const getCorporationRecord = (id) => (id === CORP ? { ceoID: 1 } : null);
  return { rows, make: () => createExploreSettings({ getCorporationRecord, repo }) };
}

test("defaults to 1 jump and 6 systems", () => {
  assert.deepEqual(make().make().of(CORP), { jumps: 1, maxSystems: 6 });
});
test("only the CEO sets it, and it is kept", () => {
  const { make: build } = make();
  const settings = build();
  assert.equal(settings.set({ corporationID: CORP, characterID: 2, jumps: 3 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.deepEqual(settings.set({ corporationID: CORP, characterID: 1, jumps: 3 }).data, { jumps: 3, maxSystems: 6 });
  assert.deepEqual(settings.set({ corporationID: CORP, characterID: 1, maxSystems: 12 }).data, { jumps: 3, maxSystems: 12 });
});
test("survives a restart", () => {
  const w = make();
  w.make().set({ corporationID: CORP, characterID: 1, jumps: 2 });
  assert.equal(w.make().of(CORP).jumps, 2);
});
test("rejects values out of range", () => {
  const settings = make().make();
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, jumps: 9 }).errorMsg, "PLAYER_CORP_EXPLORE_JUMPS_INVALID");
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, maxSystems: 0 }).errorMsg, "PLAYER_CORP_EXPLORE_SYSTEMS_INVALID");
});
test("an unreadable row is read again and never written over", () => {
  let broken = true;
  const rows = { [`/explore/${CORP}`]: { jumps: 3, maxSystems: 12 } };
  const repo = {
    read: (t, p) => {
      if (broken) throw new Error("store busy");
      return { success: true, data: rows[p] };
    },
    write: (t, p, v) => { rows[p] = v; return { success: true }; },
  };
  const settings = createExploreSettings({ getCorporationRecord: (id) => (id === CORP ? { ceoID: 1 } : null), repo });
  assert.deepEqual(settings.of(CORP), { jumps: 1, maxSystems: 6 });
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, jumps: 4 }).errorMsg, "PLAYER_CORP_EXPLORE_NOT_SAVED");
  assert.equal(rows[`/explore/${CORP}`].maxSystems, 12, "the saved cap is kept");
  broken = false;
  assert.deepEqual(settings.set({ corporationID: CORP, characterID: 1, jumps: 4 }).data, { jumps: 4, maxSystems: 12 });
});
test("callers get copies, and blanks or booleans are refused", () => {
  const settings = make().make();
  settings.of(CORP).jumps = 5;
  settings.set({ corporationID: CORP, characterID: 1, maxSystems: 8 }).data.maxSystems = 15;
  assert.deepEqual(settings.of(CORP), { jumps: 1, maxSystems: 8 });
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, jumps: "" }).errorMsg, "PLAYER_CORP_EXPLORE_JUMPS_INVALID");
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, jumps: false }).errorMsg, "PLAYER_CORP_EXPLORE_JUMPS_INVALID");
  assert.equal(settings.set({ corporationID: CORP, characterID: 1, maxSystems: true }).errorMsg, "PLAYER_CORP_EXPLORE_SYSTEMS_INVALID");
});
