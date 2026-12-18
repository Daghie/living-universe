"use strict";

// The actor-kind classification that decides whether a command burst has to
// clear a crimewatch weapon timer before it may pulse.
//
// This is the fast-lane half of a bug that had no coverage at all: every NPC
// command burst in the game was refused at activation, because runtime.js
// preflighted a crimewatch weapon timer and crimewatchState only keys state on
// player characters, so recordWeaponTimer answered CHARACTER_NOT_FOUND and the
// activation failed. A hired mining crew's Porpoise sat on grid with an online
// Mining Foreman Burst II and a full charge, boosting nobody, and said nothing
// about it.
//
// Both halves are covered: resolveNpcActorKind, the pure seam runtime.js and
// crimewatchState now decide through, and the real exemption predicate off
// runtime.js itself. The second one needs the isolated store helper and an
// idle runtime, and costs about 200 ms of require -- worth it, because the
// pure seam alone cannot catch the exemption being rewired around it.

// MUST precede every product import: gameStore refuses to load in a node:test
// process without this attestation, and the runtime pulls it in transitively.
// Imports the runtime without bringing the world up: no tick, no warm pass.
require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const { ENTITY_TYPE, resolveNpcActorKind } = require(path.join(
  __dirname,
  "../src/space/entityConstants",
));
const spaceRuntime = require(path.join(__dirname, "../src/space/runtime"));

const isCommandBurstWeaponTimerExempt =
  spaceRuntime._testing.isCommandBurstWeaponTimerExemptForTesting;

// The shapes nativeNpcService and the industrial crew doctrines actually
// produce. industrialCrewDoctrineCatalog.js authors every crew profile with
// entityType: "npc", and nativeNpcService copies it to entity.npcEntityType.
const CREW_PORPOISE = Object.freeze({
  itemID: 900_001,
  kind: "ship",
  typeID: 42244,
  nativeNpc: true,
  npcEntityType: "npc",
  entityType: "npc",
  npcPilotCharacterID: 777_001,
  corporationID: 1_000_002,
});
const BELT_RAT = Object.freeze({ itemID: 900_002, kind: "ship", npcEntityType: "npc" });
const CONCORD = Object.freeze({ itemID: 900_003, kind: "ship", npcEntityType: "concord" });
const PLAYER_SHIP = Object.freeze({
  itemID: 900_004,
  kind: "ship",
  session: { characterID: 90_000_001 },
});
const UNCLASSIFIABLE = Object.freeze({ itemID: 900_005, kind: "ship" });

test("crew hulls classify as NPC actors", () => {
  assert.equal(resolveNpcActorKind(CREW_PORPOISE), "npc");
  assert.equal(resolveNpcActorKind(BELT_RAT), "npc");
  assert.equal(resolveNpcActorKind(CONCORD), "concord");
});

test("a player ship is not an NPC actor", () => {
  // The player half of the classification needs a character lookup and lives
  // in crimewatchState. All this seam has to get right is not claiming a
  // piloted hull as an NPC, which would hand players a timer-free burst.
  assert.equal(resolveNpcActorKind(PLAYER_SHIP), null);
  assert.equal(resolveNpcActorKind(UNCLASSIFIABLE), null);
  assert.equal(resolveNpcActorKind(null), null);
});

test("the burst exemption covers crew hulls and nothing a player flies", () => {
  // The regression itself: before the fix this answered false for the
  // Porpoise, the preflight ran, crimewatch said CHARACTER_NOT_FOUND, and
  // activateGenericModule refused the burst.
  assert.equal(isCommandBurstWeaponTimerExempt(CREW_PORPOISE), true);
  assert.equal(isCommandBurstWeaponTimerExempt(BELT_RAT), true);
  assert.equal(isCommandBurstWeaponTimerExempt(CONCORD), true);
  // A player still serves their timer. This is the half that must not move.
  assert.equal(isCommandBurstWeaponTimerExempt(PLAYER_SHIP), false);
  // An entity that classifies as neither keeps its pre-fix behaviour rather
  // than silently opting into the exemption.
  assert.equal(isCommandBurstWeaponTimerExempt(UNCLASSIFIABLE), false);
  assert.equal(isCommandBurstWeaponTimerExempt(null), false);
});

test("the /rr presentation fleet keeps its own exemption clause", () => {
  // It predates the NPC rule and is deliberately separate, so a change to the
  // actor-kind check cannot quietly take it with it.
  assert.equal(
    isCommandBurstWeaponTimerExempt({
      itemID: 900_006,
      kind: "ship",
      nativeNpc: true,
      remoteRepairShowTransient: true,
      remoteRepairBurstAffinityGroupID: 1_500_000_123,
    }),
    true,
  );
});

test("entityType is read when npcEntityType is absent, and case does not matter", () => {
  // nativeNpcService copies the doctrine's entityType onto npcEntityType, but
  // not every construction path does, and the doctrines author it lower-case
  // while npcControlState has written it capitalised.
  assert.equal(resolveNpcActorKind({ entityType: "npc" }), "npc");
  assert.equal(resolveNpcActorKind({ entityType: " CONCORD " }), "concord");
  assert.equal(resolveNpcActorKind({ npcEntityType: "Npc" }), "npc");
});
