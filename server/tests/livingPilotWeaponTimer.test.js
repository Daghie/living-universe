"use strict";

// Shooting a Living Universe pilot gives the shooter the real 60 s weapons
// timer (owner Idea 6, 29 Oct 2026): no gate jump, no docking, like shooting a
// player in TQ. Belt rats and other NPCs still give none. Weapons timer only:
// no criminal flag, no security change.

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test, beforeEach } = require("node:test");

const crimewatchState = require(path.join(
  __dirname,
  "../src/services/security/crimewatchState",
));

const T0 = 1_800_000_000_000;
const SCENE = Object.freeze({ systemID: 30000142 });
let nextCharacter = 93_100_000;

function player() {
  const characterID = nextCharacter++;
  return { itemID: characterID + 1, kind: "ship", session: { characterID } };
}
const LU_HAULER = () => ({
  itemID: 990_001,
  kind: "ship",
  npcEntityType: "npc",
  nativeNpc: true,
  npcRole: "hauler",
  livingUniverseFlightID: "living_flight_1",
});
const BELT_RAT = () => ({
  itemID: 990_002,
  kind: "ship",
  npcEntityType: "npc",
  nativeNpc: true,
});

beforeEach(() => crimewatchState.resetCrimewatchRuntimeCacheForTests());

test("shooting an LU hull starts the weapons timer: active at +5 s, over at +61 s", () => {
  const shooter = player();
  const id = shooter.session.characterID;
  crimewatchState.recordHighSecCriminalAggression(SCENE, shooter, LU_HAULER(), T0);
  assert.equal(crimewatchState.hasActiveWeaponTimer(id, T0 + 5_000), true);
  assert.equal(crimewatchState.hasActiveWeaponTimer(id, T0 + 59_000), true);
  assert.equal(crimewatchState.hasActiveWeaponTimer(id, T0 + 61_000), false);
});

test("it is the weapons timer only: no criminal flag", () => {
  const shooter = player();
  const id = shooter.session.characterID;
  crimewatchState.recordHighSecCriminalAggression(SCENE, shooter, LU_HAULER(), T0);
  assert.equal(crimewatchState.isCriminallyFlagged(id, T0 + 5_000), false);
});

test("repeated shots refresh the 60 s", () => {
  const shooter = player();
  const id = shooter.session.characterID;
  crimewatchState.recordHighSecCriminalAggression(SCENE, shooter, LU_HAULER(), T0);
  crimewatchState.recordHighSecCriminalAggression(SCENE, shooter, LU_HAULER(), T0 + 40_000);
  assert.equal(crimewatchState.hasActiveWeaponTimer(id, T0 + 61_000), true);
  assert.equal(crimewatchState.hasActiveWeaponTimer(id, T0 + 101_000), false);
});

test("a drone or fighter shot counts for its owner (controller-shaped source)", () => {
  const owner = player();
  const droneSource = { ...owner, itemID: owner.itemID, kind: "ship", droneID: 5 };
  crimewatchState.recordHighSecCriminalAggression(SCENE, droneSource, LU_HAULER(), T0);
  assert.equal(
    crimewatchState.hasActiveWeaponTimer(owner.session.characterID, T0 + 5_000),
    true,
  );
});

test("shooting a belt rat gives no timer", () => {
  const shooter = player();
  crimewatchState.recordHighSecCriminalAggression(SCENE, shooter, BELT_RAT(), T0);
  assert.equal(
    crimewatchState.hasActiveWeaponTimer(shooter.session.characterID, T0 + 5_000),
    false,
  );
});

test("an NPC shooting an LU hull starts no timer and does not throw", () => {
  const result = crimewatchState.recordHighSecCriminalAggression(
    SCENE, BELT_RAT(), LU_HAULER(), T0,
  );
  assert.equal(result.success, true);
  assert.equal(result.data.applied, false);
});

test("jump and dock refusals key on hasActiveWeaponTimer (the gate and dock checks)", () => {
  const fs = require("fs");
  const src = fs.readFileSync(path.join(__dirname, "../src/space/transitions.js"), "utf8");
  assert.equal((src.match(/hasActiveWeaponTimer\(/g) || []).length >= 2, true);
});

test("volleys every cycle notify the client at most about once a second", () => {
  const shooter = player();
  const sent = [];
  shooter.session.sendNotification = (name) => sent.push(name);
  for (let i = 0; i < 20; i += 1) {
    crimewatchState.recordHighSecCriminalAggression(SCENE, shooter, LU_HAULER(), T0 + i * 100);
  }
  const weaponsNotes = sent.filter((n) => n === "OnWeaponsTimerUpdate").length;
  assert.ok(weaponsNotes >= 1 && weaponsNotes <= 3, `weapons notifications: ${weaponsNotes}`);
  assert.equal(
    crimewatchState.hasActiveWeaponTimer(shooter.session.characterID, T0 + 60_000),
    true,
  );
});

// ---- the LU hull's own weapons timer (TQ: any offensive module on a player or player property)

const lwt = require(path.join(__dirname, "../src/space/liveEvents/livingWeaponsTimer"));
const LU_PIRATE = () => ({
  itemID: 990_010, kind: "ship", npcEntityType: "npc", nativeNpc: true,
  livingUniverseFlightID: "living_flight_7",
});

test("an LU hull gets a 60 s memory-only weapons timer for hitting a player, refreshed by each activation", () => {
  lwt.resetForTests();
  const victim = player();
  const hull = LU_PIRATE();
  crimewatchState.recordHighSecCriminalAggression(SCENE, hull, victim, T0);
  assert.equal(lwt.hasWeaponsTimer(hull, T0 + 5_000), true);
  assert.equal(lwt.hasWeaponsTimer(hull, T0 + 61_000), false);
  crimewatchState.recordHighSecCriminalAggression(SCENE, hull, victim, T0 + 40_000);
  assert.equal(lwt.hasWeaponsTimer(hull, T0 + 61_000), true);
  assert.equal(lwt.weaponsTimerUntil(hull), T0 + 100_000);
});

test("the LU hull timer ignores NPC targets and non-LU hulls", () => {
  lwt.resetForTests();
  const owner = player();
  const hull = LU_PIRATE();
  const hull2 = { ...LU_PIRATE(), itemID: 990_011 };
  crimewatchState.recordHighSecCriminalAggression(SCENE, hull2, BELT_RAT(), T0);
  assert.equal(lwt.hasWeaponsTimer(hull2, T0 + 5_000), false);
  const beltRatAttacker = { ...BELT_RAT(), itemID: 990_012 };
  crimewatchState.recordHighSecCriminalAggression(SCENE, beltRatAttacker, owner, T0);
  assert.equal(lwt.hasWeaponsTimer(beltRatAttacker, T0 + 5_000), false);
});

test("the LU hull timer map stays bounded", () => {
  lwt.resetForTests();
  for (let i = 1; i <= 3 * lwt.SWEEP_AT; i += 1) lwt.note({ itemID: i }, T0 + i);
  // all entries are younger than 60 s, so none expire; but advancing time sweeps them
  lwt.note({ itemID: 99_999_999 }, T0 + 10 * 60_000);
  assert.ok(lwt.size() <= 3 * lwt.SWEEP_AT + 1);
  lwt.note({ itemID: 99_999_998 }, T0 + 20 * 60_000);
  assert.ok(lwt.size() < 10, `size after sweep: ${lwt.size()}`);
});
