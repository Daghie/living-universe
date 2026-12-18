"use strict";

// Crimewatch for Living Universe pilots (flag crimewatchLivingPilotCriminalEnabled): in high security a real
// player acting on an LU hull that is not a legal target is a criminal, and an LU hull acting on an innocent
// player is a criminal CONCORD answers. Rats and other NPCs never are. Off by default.

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test, beforeEach, afterEach } = require("node:test");

const config = require(path.join(__dirname, "../src/config"));
const crimewatchState = require(path.join(__dirname, "../src/services/security/crimewatchState"));
const criminalTimer = require(path.join(__dirname, "../src/space/liveEvents/livingCriminalTimer"));

const T0 = 1_800_000_000_000;
const HIGHSEC = Object.freeze({ systemID: 30000142, system: { solarSystemID: 30000142, security: 0.9 } });
const LOWSEC = Object.freeze({ systemID: 30002000, system: { solarSystemID: 30002000, security: 0.3 } });
let nextCharacter = 93_200_000;
let nextItem = 995_000;

const player = () => {
  const characterID = nextCharacter++;
  return { itemID: characterID + 1, kind: "ship", session: { characterID } };
};
const luHull = (extra = {}) => ({
  itemID: nextItem++, kind: "ship", npcEntityType: "npc", nativeNpc: true,
  livingUniverseFlightID: "living_flight_9", ...extra,
});
const rat = () => ({ itemID: nextItem++, kind: "ship", npcEntityType: "npc", nativeNpc: true });

let savedFlag;
let savedResponse;
beforeEach(() => {
  savedFlag = config.crimewatchLivingPilotCriminalEnabled;
  savedResponse = config.crimewatchConcordResponseEnabled;
  config.crimewatchLivingPilotCriminalEnabled = true;
  config.crimewatchConcordResponseEnabled = true;
  crimewatchState.resetCrimewatchRuntimeCacheForTests();
  criminalTimer.resetForTests();
});
afterEach(() => {
  config.crimewatchLivingPilotCriminalEnabled = savedFlag;
  config.crimewatchConcordResponseEnabled = savedResponse;
});

test("a player shooting an innocent LU hull in high security becomes criminal", () => {
  const shooter = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull(), T0);
  assert.equal(crimewatchState.isCriminallyFlagged(shooter.session.characterID, T0 + 5_000), true);
});

test("(a) an LU pirate hull is a legal target: its shooter is not flagged", () => {
  const shooter = player();
  const result = crimewatchState.recordHighSecCriminalAggression(
    HIGHSEC, shooter, luHull({ livingUniversePirate: true }), T0);
  assert.equal(crimewatchState.isCriminallyFlagged(shooter.session.characterID, T0 + 5_000), false);
  assert.equal(result.data.reason, "LIVING_PILOT_WEAPON_TIMER");
  assert.equal(crimewatchState.hasActiveWeaponTimer(shooter.session.characterID, T0 + 5_000), true);
});

test("(b) an LU hull with an offensive module running on another hull is a legal target", () => {
  const shooter = player();
  const escort = luHull({ npcRole: "escort",
    activeModuleEffects: new Map([[1, { targetID: 888_001, effectRecord: { isOffensive: true } }]]) });
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, escort, T0);
  assert.equal(crimewatchState.isCriminallyFlagged(shooter.session.characterID, T0 + 5_000), false);
});

test("(b) an LU hull that aggressed a player within its weapons timer is a legal target for anyone", () => {
  const hull = luHull({ npcRole: "police" });
  crimewatchState.recordHighSecCriminalAggression(LOWSEC, hull, player(), T0);
  const thirdParty = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, thirdParty, hull, T0 + 30_000);
  assert.equal(crimewatchState.isCriminallyFlagged(thirdParty.session.characterID, T0 + 35_000), false);
});

test("(c) return fire: an LU hull that aggressed this player is a legal target for that player only", () => {
  const victim = player();
  const hull = luHull({ npcRole: "police" });
  crimewatchState.recordHighSecCriminalAggression(LOWSEC, hull, victim, T0);
  // Two minutes later: weapons timer gone, no module running. The victim may still answer it ...
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, victim, hull, T0 + 120_000);
  assert.equal(crimewatchState.isCriminallyFlagged(victim.session.characterID, T0 + 125_000), false);
  // ... a bystander may not.
  const bystander = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, bystander, hull, T0 + 120_000);
  assert.equal(crimewatchState.isCriminallyFlagged(bystander.session.characterID, T0 + 125_000), true);
});

test("unchanged: a peaceful non-pirate LU hull (miner, hauler, police, idle escort) stays protected", () => {
  for (const extra of [
    { npcRole: "miner" }, { npcRole: "hauler" }, { npcRole: "police" },
    { npcRole: "escort", activeModuleEffects: new Map([[1, { targetID: 0, effectRecord: { isOffensive: false } }]]) },
    // (a pirate-faction miner is NOT protected any more: round 2 F1, see livingPilotCriminalDefault.test.js)
  ]) {
    const shooter = player();
    crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull(extra), T0);
    assert.equal(crimewatchState.isCriminallyFlagged(shooter.session.characterID, T0 + 5_000), true,
      JSON.stringify(extra.npcRole));
  }
});

test("flag off: no criminal flag for shooting a peaceful LU hull, and no LU hull becomes criminal", () => {
  config.crimewatchLivingPilotCriminalEnabled = false;
  const shooter = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull({ npcRole: "miner" }), T0);
  assert.equal(crimewatchState.isCriminallyFlagged(shooter.session.characterID, T0 + 5_000), false);
  const hull = luHull();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, hull, player(), T0);
  assert.equal(criminalTimer.isCriminal(hull, T0 + 5_000), false);
});

test("low security and the flag off keep the weapons timer only", () => {
  const lowShooter = player();
  crimewatchState.recordHighSecCriminalAggression(LOWSEC, lowShooter, luHull(), T0);
  assert.equal(crimewatchState.isCriminallyFlagged(lowShooter.session.characterID, T0 + 5_000), false);
  assert.equal(crimewatchState.hasActiveWeaponTimer(lowShooter.session.characterID, T0 + 5_000), true);

  config.crimewatchLivingPilotCriminalEnabled = false;
  const shooter = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull(), T0);
  assert.equal(crimewatchState.isCriminallyFlagged(shooter.session.characterID, T0 + 5_000), false);
});

test("a belt rat is never a criminal-flag target", () => {
  const shooter = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, rat(), T0);
  assert.equal(crimewatchState.isCriminallyFlagged(shooter.session.characterID, T0 + 5_000), false);
});

test("an LU hull acting on an innocent player becomes a criminal hull and CONCORD is scheduled", () => {
  const victim = player();
  const hull = luHull();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, hull, victim, T0);
  assert.equal(criminalTimer.isCriminal(hull, T0 + 5_000), true);
  assert.equal(criminalTimer.isCriminal(hull, T0 + 16 * 60_000), false);
  assert.equal(crimewatchState.isCriminallyFlagged(victim.session.characterID, T0 + 5_000), false);
});

test("a criminal LU hull is a legal target: its shooter is not flagged", () => {
  const victim = player();
  const hull = luHull();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, hull, victim, T0);
  const defender = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, defender, hull, T0 + 10_000);
  assert.equal(crimewatchState.isCriminallyFlagged(defender.session.characterID, T0 + 15_000), false);
});

test("an LU hull acting on a player in low security, or on its own corporation, is not a criminal", () => {
  const victim = player();
  const lowHull = luHull();
  crimewatchState.recordHighSecCriminalAggression(LOWSEC, lowHull, victim, T0);
  assert.equal(criminalTimer.isCriminal(lowHull, T0 + 5_000), false);

  const ratAttacker = rat();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, ratAttacker, victim, T0);
  assert.equal(criminalTimer.isCriminal(ratAttacker, T0 + 5_000), false);
});

test("an LU hull acting on a suspect or criminal player is not a criminal", () => {
  const first = player();
  const second = player();
  // first becomes criminal by shooting an LU hull, then a second LU hull may act on first
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, first, luHull(), T0);
  const hull = luHull();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, hull, first, T0 + 5_000);
  assert.equal(criminalTimer.isCriminal(hull, T0 + 6_000), false);
  assert.ok(second);
});

test("the criminal-hull map stays bounded", () => {
  for (let i = 1; i <= 3 * criminalTimer.SWEEP_AT; i += 1) criminalTimer.note({ itemID: i }, T0 + i);
  criminalTimer.note({ itemID: 99_999_999 }, T0 + 60 * 60_000);
  criminalTimer.note({ itemID: 99_999_998 }, T0 + 120 * 60_000);
  assert.ok(criminalTimer.size() < 10, `size after sweep: ${criminalTimer.size()}`);
});

test("(c) return fire: an LU hull that hit a player's drone may be answered by the drone's owner", () => {
  const characterState = require(path.join(__dirname, "../src/services/character/characterState"));
  const original = characterState.getCharacterRecord;
  const owner = player();
  const ownerID = owner.session.characterID;
  const drone = { itemID: nextItem++, kind: "drone", ownerID };
  const hull = luHull({ npcRole: "police" });
  try {
    characterState.getCharacterRecord = id => (id === ownerID ? { characterID: ownerID } : original(id));
    crimewatchState.recordHighSecCriminalAggression(LOWSEC, hull, drone, T0);
  } finally {
    characterState.getCharacterRecord = original;
  }
  assert.equal(criminalTimer.aggressedCharacter(hull, ownerID, T0 + 120_000), true);
});

test("the return-fire record stays bounded per hull and expires after 5 minutes", () => {
  const hull = { itemID: 77_000_001 };
  for (let c = 1; c <= 3 * criminalTimer.MAX_VICTIMS; c += 1) criminalTimer.noteVictim(hull, c, T0 + c);
  const last = 3 * criminalTimer.MAX_VICTIMS;
  assert.equal(criminalTimer.aggressedCharacter(hull, 1, T0 + last), false, "oldest victim dropped");
  assert.equal(criminalTimer.aggressedCharacter(hull, last, T0 + last), true);
  assert.equal(criminalTimer.aggressedCharacter(hull, last, T0 + last + criminalTimer.ENGAGEMENT_MS + 1), false);
});

test("flag off: a criminal player in a capsule keeps every criminal restriction (stock rule)", () => {
  const characterState = require(path.join(__dirname, "../src/services/character/characterState"));
  const original = characterState.getActiveShipRecord;
  const shooter = player();
  const id = shooter.session.characterID;
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull(), T0);
  config.crimewatchLivingPilotCriminalEnabled = false;
  let asked = 0;
  try {
    characterState.getActiveShipRecord = () => { asked += 1; return { typeID: 670 }; };   // the capsule
    assert.equal(crimewatchState.isCriminallyFlagged(id, T0 + 5_000), true);
    assert.equal(asked, 0, "flag off must not even look at the active ship");
  } finally {
    characterState.getActiveShipRecord = original;
  }
});

test("flag on: the criminal timer's restrictions stop at a capsule: the pod may warp, dock and jump", () => {
  const characterState = require(path.join(__dirname, "../src/services/character/characterState"));
  const original = characterState.getActiveShipRecord;
  const shooter = player();
  const id = shooter.session.characterID;
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull(), T0);
  try {
    characterState.getActiveShipRecord = () => ({ typeID: 601 });   // a ship: still restricted
    assert.equal(crimewatchState.isCriminallyFlagged(id, T0 + 5_000), true);
    characterState.getActiveShipRecord = () => ({ typeID: 670 });   // the capsule
    assert.equal(crimewatchState.isCriminallyFlagged(id, T0 + 5_000), false);
  } finally {
    characterState.getActiveShipRecord = original;
  }
});
