"use strict";

// Owner decision 17 Dec 2026 (Q1 = A): in 1.0 crimewatchLivingPilotCriminalEnabled ships DEFAULT ON.
// This file never sets the flag: it proves the SHIPPED default behaves as the player is told, and
// that every legal-target kind the code knows stays legal. (livingPilotCriminal.test.js sets the
// flag itself and keeps covering the logic; this one covers the default.)

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test, beforeEach, afterEach } = require("node:test");

const config = require(path.join(__dirname, "../src/config"));
const crimewatchState = require(path.join(__dirname, "../src/services/security/crimewatchState"));
const criminalTimer = require(path.join(__dirname, "../src/space/liveEvents/livingCriminalTimer"));
const warRuntime = require(path.join(__dirname, "../src/services/corporation/warRuntimeState"));
const characterState = require(path.join(__dirname, "../src/services/character/characterState"));

const T0 = 1_800_000_000_000;
const HIGHSEC = Object.freeze({ systemID: 30000142, system: { solarSystemID: 30000142, security: 0.9 } });
const LOWSEC = Object.freeze({ systemID: 30002000, system: { solarSystemID: 30002000, security: 0.3 } });
const NULLSEC = Object.freeze({ systemID: 30003000, system: { solarSystemID: 30003000, security: -0.2 } });
let nextCharacter = 94_200_000;
let nextItem = 996_000;

const player = () => {
  const characterID = nextCharacter++;
  return { itemID: characterID + 1, kind: "ship", session: { characterID } };
};
const luHull = (extra = {}) => ({
  itemID: nextItem++, kind: "ship", npcEntityType: "npc", nativeNpc: true,
  livingUniverseFlightID: "living_flight_9", ...extra,
});
const rat = () => ({ itemID: nextItem++, kind: "ship", npcEntityType: "npc", nativeNpc: true });
const flagged = (shooter, at = T0 + 5_000) =>
  crimewatchState.isCriminallyFlagged(shooter.session.characterID, at);

// NOTE: no flag is set here. Only the CONCORD-response switch is pinned to its shipped value, and
// restored afterwards, so a user's local file cannot make this test lie.
let savedResponse;
let savedFlag;
beforeEach(() => {
  savedFlag = config.crimewatchLivingPilotCriminalEnabled;
  savedResponse = config.crimewatchConcordResponseEnabled;
  crimewatchState.resetCrimewatchRuntimeCacheForTests();
  criminalTimer.resetForTests();
});
afterEach(() => {
  config.crimewatchLivingPilotCriminalEnabled = savedFlag;
  config.crimewatchConcordResponseEnabled = savedResponse;
});

test("shipped default: the flag is ON (schema and config/npc.json)", () => {
  const defs = config.getConfigDefinitions().filter(d => d.key === "crimewatchLivingPilotCriminalEnabled");
  assert.equal(defs.length, 1);
  assert.equal(defs[0].defaultValue, true);
  assert.equal(config.crimewatchLivingPilotCriminalEnabled, true);
  assert.equal(config.crimewatchConcordResponseEnabled, true);
  const shipped = require(path.join(__dirname, "../../config/npc.json"));
  assert.equal(shipped.crimewatch.crimewatchLivingPilotCriminalEnabled, true);
});

test("(a) default config: a player shooting an innocent LU hauler in high security is criminal", () => {
  const shooter = player();
  const result = crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull({ npcRole: "hauler" }), T0);
  assert.equal(flagged(shooter), true);
  assert.equal(result.data.reason, "HIGHSEC_LIVING_PILOT_AGGRESSION");
});

test("(a) default config: an LU hull attacking an innocent player is a criminal CONCORD answers", () => {
  const hull = luHull({ npcRole: "hauler" });
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, hull, player(), T0);
  assert.equal(criminalTimer.isCriminal(hull, T0 + 5_000), true);
});

test("(b) default config: every legal-target kind stays legal (no criminal flag)", () => {
  const cases = {
    "LU pirate": () => luHull({ livingUniversePirate: true }),
    "offensive module running": () => luHull({ npcRole: "escort",
      activeModuleEffects: new Map([[1, { targetID: 888_001, effectRecord: { isOffensive: true } }]]) }),
    "criminal LU hull": () => {
      const h = luHull();
      crimewatchState.recordHighSecCriminalAggression(HIGHSEC, h, player(), T0);
      return h;
    },
    "weapons timer (acted on a player)": () => {
      const h = luHull({ npcRole: "police" });
      crimewatchState.recordHighSecCriminalAggression(LOWSEC, h, player(), T0 + 1_000);
      return h;
    },
  };
  for (const [kind, make] of Object.entries(cases)) {
    const shooter = player();
    const hull = make();
    const result = crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, hull, T0 + 10_000);
    assert.equal(flagged(shooter, T0 + 15_000), false, kind);
    assert.notEqual(result && result.data && result.data.reason, "HIGHSEC_LIVING_PILOT_AGGRESSION", kind);
  }
});

test("(b) default config: return fire is legal for the victim only", () => {
  const victim = player();
  const hull = luHull({ npcRole: "police" });
  crimewatchState.recordHighSecCriminalAggression(LOWSEC, hull, victim, T0);
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, victim, hull, T0 + 120_000);
  assert.equal(flagged(victim, T0 + 125_000), false);
  const bystander = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, bystander, hull, T0 + 120_000);
  assert.equal(flagged(bystander, T0 + 125_000), true);
});

test("(b) default config: at war with the hull's corporation, or the same corporation, is legal", () => {
  const originalWar = warRuntime.findActiveWarBetweenCharacterAndCorporation;
  const originalRecord = characterState.getCharacterRecord;
  const atWar = player();
  const mate = player();
  const stranger = player();
  try {
    warRuntime.findActiveWarBetweenCharacterAndCorporation = (id, corp) =>
      (id === atWar.session.characterID && corp === 98_000_777 ? { warID: 1 } : null);
    characterState.getCharacterRecord = id =>
      (id === mate.session.characterID ? { characterID: id, corporationID: 98_000_777 } : originalRecord(id));
    for (const shooter of [atWar, mate, stranger]) {
      crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull({ corporationID: 98_000_777 }), T0);
    }
  } finally {
    warRuntime.findActiveWarBetweenCharacterAndCorporation = originalWar;
    characterState.getCharacterRecord = originalRecord;
  }
  assert.equal(flagged(atWar), false, "war");
  assert.equal(flagged(mate), false, "own corporation");
  assert.equal(flagged(stranger), true, "control: a stranger is criminal");
});

test("(b) default config: an LU hull acting on a suspect/criminal player is not a criminal", () => {
  const first = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, first, luHull(), T0);
  const hull = luHull();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, hull, first, T0 + 5_000);
  assert.equal(criminalTimer.isCriminal(hull, T0 + 6_000), false);
});

test("(b) default config: low and null security are never criminal, in either direction", () => {
  for (const space of [LOWSEC, NULLSEC]) {
    const shooter = player();
    crimewatchState.recordHighSecCriminalAggression(space, shooter, luHull({ npcRole: "hauler" }), T0);
    assert.equal(flagged(shooter), false, String(space.system.security));
    const hull = luHull();
    crimewatchState.recordHighSecCriminalAggression(space, hull, player(), T0);
    assert.equal(criminalTimer.isCriminal(hull, T0 + 5_000), false, String(space.system.security));
  }
});

test("(c) default config: rats and other NPCs are never affected", () => {
  const shooter = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, rat(), T0);
  assert.equal(flagged(shooter), false);
  const attacker = rat();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, attacker, player(), T0);
  assert.equal(criminalTimer.isCriminal(attacker, T0 + 5_000), false);
});

test("(d) crimewatchConcordResponseEnabled=false still disables it", () => {
  config.crimewatchConcordResponseEnabled = false;
  const shooter = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull({ npcRole: "hauler" }), T0);
  assert.equal(flagged(shooter), false);
  const hull = luHull();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, hull, player(), T0);
  assert.equal(criminalTimer.isCriminal(hull, T0 + 5_000), false);
});

// Round 2 (reviewer F1): every hull of a pirate faction is a legal target in high security, whatever its job.
test("(F1) default config: a pirate-faction LU hull is legal in every role, miners included", () => {
  for (const npcRole of ["miner", "mining_support", "industrial", "hauler", "escort"]) {
    const shooter = player();
    const result = crimewatchState.recordHighSecCriminalAggression(
      HIGHSEC, shooter, luHull({ npcRole, warFactionID: 500010 }), T0);   // Guristas
    assert.equal(flagged(shooter), false, npcRole);
    assert.notEqual(result && result.data && result.data.reason, "HIGHSEC_LIVING_PILOT_AGGRESSION", npcRole);
  }
  // control: the same roles without a pirate faction stay protected
  const shooter = player();
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, shooter, luHull({ npcRole: "miner" }), T0);
  assert.equal(flagged(shooter), true);
});

// Round 2 (reviewer F2): limited engagement for the hull that was shot.
test("(F2) default config: an LU hull may answer the player who acted on it, for 5 minutes", () => {
  const attacker = player();
  const bystander = player();
  const escort = luHull({ npcRole: "escort",
    activeModuleEffects: new Map([[1, { targetID: 888_001, effectRecord: { isOffensive: true } }]]) });
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, attacker, escort, T0);
  assert.equal(flagged(attacker), false, "shooting an engaged escort is legal");
  // the escort fires back at the player who shot it: no crime
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, escort, attacker, T0 + 10_000);
  assert.equal(criminalTimer.isCriminal(escort, T0 + 15_000), false, "return fire at the attacker");
  // an innocent bystander is still protected: acting on them makes the hull criminal
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, escort, bystander, T0 + 20_000);
  assert.equal(criminalTimer.isCriminal(escort, T0 + 25_000), true, "control: bystander");
});

test("(F2) default config: the hull's right to answer ends after 5 minutes", () => {
  const attacker = player();
  const hull = luHull({ npcRole: "escort",
    activeModuleEffects: new Map([[1, { targetID: 888_001, effectRecord: { isOffensive: true } }]]) });
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, attacker, hull, T0);
  crimewatchState.recordHighSecCriminalAggression(HIGHSEC, hull, attacker, T0 + criminalTimer.ENGAGEMENT_MS + 1_000);
  assert.equal(criminalTimer.isCriminal(hull, T0 + criminalTimer.ENGAGEMENT_MS + 2_000), true);
});

test("(F2) the attacker record stays bounded per hull", () => {
  const hull = { itemID: 77_000_002 };
  for (let c = 1; c <= 3 * criminalTimer.MAX_VICTIMS; c += 1) criminalTimer.noteAttacker(hull, c, T0 + c);
  const last = 3 * criminalTimer.MAX_VICTIMS;
  assert.equal(criminalTimer.wasAttackedBy(hull, 1, T0 + last), false, "oldest dropped");
  assert.equal(criminalTimer.wasAttackedBy(hull, last, T0 + last), true);
  assert.equal(criminalTimer.wasAttackedBy(hull, last, T0 + last + criminalTimer.ENGAGEMENT_MS + 1), false);
});
