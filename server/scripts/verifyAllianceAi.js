"use strict";

// Alliance AI proof of concept: the parts that need a real world to answer.
//
// Everything the brain decides is covered by tests/allianceAiBrain.test.js
// against stubs. This script covers what stubs cannot: that two registry
// alliances can be created without a character to own them, that a Fortizar
// can be seeded and brought online headlessly, and that both survive a second
// run without duplicating.

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Runs against a snapshot of the live game store by default, so it is safe
// with the server up: it writes two alliances, two corporations and two
// structures, none of which belong in a played world unless you asked for
// them, and a played world holds the persistence lease anyway.
//
// An empty scratch directory is not an option -- every solar system, NPC
// profile and structure type this server has lives inside the store, so an
// empty one yields zero systems and failures that look like bugs here.
// scripts/snapshotGameStore.js explains the VACUUM INTO that solves it.
//
// ALLIANCE_AI_VERIFY_LIVE=1 runs against the real store, which is how the two
// fortizars actually reach the world you play. Stop the server first.
const useLiveStore = process.env.ALLIANCE_AI_VERIFY_LIVE === "1";
let scratchDir = null;
if (!useLiveStore) {
  const { ensureSnapshot } = require(path.join(__dirname, "snapshotGameStore"));
  const snapshot = ensureSnapshot({
    label: "alliance-ai-verify",
    // Always fresh: the point of the rerun check is that it adopts records
    // this run created, and a reused snapshot already has them.
    maxAgeMs: 0,
  });
  if (!snapshot.success) {
    console.error(`cannot prepare a scratch world: ${snapshot.errorMsg}`);
    process.exit(1);
  }
  scratchDir = snapshot.dataDir;
  process.env.EVEJS_GAMESTORE_DATA_DIR = scratchDir;
  process.env.EVEJS_PERSISTENCE_WORKER = "0";
}

process.env.EVEJS_GAMESTORE_OWNER_ROLE =
  process.env.EVEJS_GAMESTORE_OWNER_ROLE || "world";
process.env.EVEJS_SKIP_NPC_STARTUP = "1";
process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "false";
process.env.EVEJS_LIVING_ECONOMY_ENABLED = "false";
process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";

const catalog = require(path.join(__dirname, "../src/_secondary/allianceAi/allianceCatalog"));
const allianceState = require(path.join(__dirname, "../src/_secondary/allianceAi/allianceState"));
const allianceHome = require(path.join(__dirname, "../src/_secondary/allianceAi/allianceHome"));
const corporationState = require(path.join(__dirname, "../src/services/corporation/corporationState"));
const structureState = require(path.join(__dirname, "../src/services/structure/structureState"));
const worldData = require(path.join(__dirname, "../src/space/worldData"));

let failures = 0;

function check(label, fn) {
  try {
    fn();
    console.log(`  ok    ${label}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${label}`);
    console.log(`        ${error.message}`);
  }
}

function verifyCatalog() {
  console.log("catalog");

  check("two alliances, distinct home systems", () => {
    assert.equal(catalog.ALLIANCES.length, 2);
    const systemIDs = new Set(catalog.ALLIANCES.map((entry) => entry.homeSystemID));
    assert.equal(systemIDs.size, 2);
  });

  check("home systems are real, lowsec, and adjacent", () => {
    worldData.ensureLoaded();
    const [first, second] = catalog.ALLIANCES;
    for (const definition of catalog.ALLIANCES) {
      const system = worldData.getSolarSystemByID(definition.homeSystemID);
      assert.ok(system, `${definition.homeSystemName} must exist`);
      assert.equal(system.solarSystemName, definition.homeSystemName);
      assert.ok(
        system.security > 0 && system.security < 0.45,
        `${system.solarSystemName} must be lowsec, got ${system.security.toFixed(2)}`,
      );
      const belts = worldData.getAsteroidBeltsForSystem(definition.homeSystemID) || [];
      assert.ok(
        belts.length >= catalog.FLEET_CAPS[catalog.ROLE.MINING],
        `${system.solarSystemName} needs a belt per mining fleet, has ${belts.length}`,
      );
    }
    const gates = worldData.getStargatesForSystem(first.homeSystemID) || [];
    const linked = gates.some(
      (gate) => Number(gate.destinationSolarSystemID) === second.homeSystemID,
    );
    assert.ok(linked, "home systems must be one jump apart");
  });

  check("defence out-guns raid, and the two sides are matched", () => {
    const npcData = require(path.join(__dirname, "../src/space/npc/npcData"));
    const bounty = (profileID) => {
      const profile = npcData.getNpcProfile(profileID);
      assert.ok(profile, `profile ${profileID} must exist`);
      return Number(profile.bounty) || 0;
    };
    const strengths = catalog.ALLIANCES.map((definition) => ({
      key: definition.key,
      raid: bounty(definition.raidProfileID) * catalog.RAID_FLEET_SIZE,
      defence: bounty(definition.defenceProfileID) * catalog.DEFENCE_FLEET_SIZE,
    }));
    for (const entry of strengths) {
      assert.ok(
        entry.defence > entry.raid,
        `${entry.key}: defence ${entry.defence} must out-gun raid ${entry.raid}`,
      );
      // A defence fleet that is ten times the raid is a rout, not a fight.
      assert.ok(
        entry.defence < entry.raid * 6,
        `${entry.key}: defence ${entry.defence} is too far above raid ${entry.raid}`,
      );
    }
    // Neither alliance may be able to grind the other down on hull quality.
    const raidSpread = Math.abs(strengths[0].raid - strengths[1].raid) /
      Math.max(strengths[0].raid, strengths[1].raid);
    const defenceSpread = Math.abs(strengths[0].defence - strengths[1].defence) /
      Math.max(strengths[0].defence, strengths[1].defence);
    assert.ok(raidSpread <= 0.1, `raid strength spread ${(raidSpread * 100).toFixed(1)}% must stay under 10%`);
    assert.ok(defenceSpread <= 0.1, `defence strength spread ${(defenceSpread * 100).toFixed(1)}% must stay under 10%`);
  });
}

function verifyBootstrap() {
  console.log("bootstrap");

  const state = allianceState.createState({ nowMs: Date.now() });
  const results = allianceHome.bootstrapAlliances(state);

  check("every alliance reached a home", () => {
    for (const entry of results) {
      assert.ok(
        entry.success,
        `${entry.key} failed at ${entry.stage}: ${entry.errorMsg}`,
      );
    }
    assert.equal(results.length, 2);
  });

  check("registry alliances exist and own their corporations", () => {
    for (const alliance of allianceState.listAlliances(state)) {
      assert.ok(alliance.allianceID > 0, `${alliance.key} has no allianceID`);
      const record = corporationState.getAllianceRecord(alliance.allianceID);
      assert.ok(record, `${alliance.key} alliance record must be readable`);
      assert.equal(record.allianceName, alliance.definition.allianceName);
      assert.equal(record.shortName, alliance.definition.allianceTicker);
      assert.ok(
        record.memberCorporationIDs.includes(alliance.corporationID),
        `${alliance.key} corporation must be a member of its alliance`,
      );
      const corporation = corporationState.getCorporationRecord(alliance.corporationID);
      assert.ok(corporation, `${alliance.key} corporation must exist`);
      assert.equal(Number(corporation.allianceID), alliance.allianceID);
    }
  });

  check("each alliance has an online fortizar at home", () => {
    const { STRUCTURE_STATE } = require(path.join(__dirname, "../src/services/structure/structureConstants"));
    for (const alliance of allianceState.listAlliances(state)) {
      assert.ok(alliance.fortizarStructureID > 0, `${alliance.key} has no fortizar`);
      const structure = structureState.getStructureByID(alliance.fortizarStructureID);
      assert.ok(structure, `${alliance.key} fortizar must be readable`);
      assert.equal(Number(structure.typeID), catalog.FORTIZAR_TYPE_ID);
      assert.equal(Number(structure.solarSystemID), alliance.homeSystemID);
      assert.equal(Number(structure.ownerCorpID), alliance.corporationID);
      assert.equal(Number(structure.allianceID), alliance.allianceID);
      assert.equal(
        Number(structure.state),
        STRUCTURE_STATE.SHIELD_VULNERABLE,
        `${alliance.key} fortizar must be online, not unanchored`,
      );
    }
  });

  check("a second bootstrap adopts rather than duplicates", () => {
    const second = allianceState.createState({ nowMs: Date.now() });
    const again = allianceHome.bootstrapAlliances(second);
    for (const entry of again) {
      assert.ok(entry.success, `${entry.key} failed on rerun: ${entry.errorMsg}`);
      assert.equal(entry.created.corporation, false, `${entry.key} minted a second corporation`);
      assert.equal(entry.created.alliance, false, `${entry.key} minted a second alliance`);
      assert.equal(entry.created.fortizar, false, `${entry.key} anchored a second fortizar`);
    }
    for (const key of ["kaalakiota_compact", "uemon_directorate"]) {
      const first = allianceState.getAlliance(state, key);
      const repeat = allianceState.getAlliance(second, key);
      assert.equal(repeat.allianceID, first.allianceID);
      assert.equal(repeat.corporationID, first.corporationID);
      assert.equal(repeat.fortizarStructureID, first.fortizarStructureID);
    }
  });

  return state;
}

// Everything above proves the world can be built. This runs the real brain
// against it -- the real catalog, state, travel and combat modules, no stubs
// -- with both systems unobserved, which is how the POC spends most of its
// life.
//
// Nothing here materializes a hull, and for a while nothing anywhere did: this
// function ran ten simulated minutes and passed with no ship existing, which is
// how three defects reached a player who flew out to look. The observed half now
// lives in `server/tests/allianceAiMaterialization.test.js` -- real scene, real
// hulls, injected session -- and runs in the fast lane, so
// `npm --prefix server test` is the check for anything about materialization,
// identity overrides or the presence loop. Keep this one about the paper half.
function verifySimulation(bootstrappedState) {
  console.log("simulation");

  const brain = require(path.join(__dirname, "../src/_secondary/allianceAi/allianceBrain"));
  const deps = brain.defaultDeps(bootstrappedState);
  let nowMs = Date.now();

  // Ten minutes of alliance life at the real tick rate.
  const ticks = Math.ceil((10 * 60_000) / catalog.BRAIN_TICK_MS);
  const report = { spawned: 0, delivered: 0, defences: 0 };
  for (let index = 0; index < ticks; index += 1) {
    nowMs += catalog.BRAIN_TICK_MS;
    const pass = brain.tick(bootstrappedState, nowMs, deps);
    report.spawned += pass.spawned.length;
    report.delivered += pass.delivered.length;
    report.defences += pass.defencesDispatched.length;
  }

  check("mining fleets stay at cap without inventing combat losses", () => {
    for (const alliance of allianceState.listAlliances(bootstrappedState)) {
      const cap = catalog.FLEET_CAPS[catalog.ROLE.MINING];
      // Not an equality check on raids. Ten minutes of war kills wings, and a
      // wing that just died is deliberately held back for its cooldown, so a
      // shortfall at any given instant is the design working. What must hold is
      // that the alliance keeps raising fleets: more than the standing set it
      // started with.
      assert.ok(
        allianceState.countLiveFleets(alliance, catalog.ROLE.MINING) <= cap,
        `${alliance.key} exceeded its mining cap`,
      );
      assert.equal(alliance.stats.fleetsSpawned, cap + catalog.FLEET_CAPS[catalog.ROLE.RAID]);
    }
  });

  check("ore reached both alliance ledgers", () => {
    for (const alliance of allianceState.listAlliances(bootstrappedState)) {
      assert.ok(
        alliance.totalOreUnits > 0,
        `${alliance.key} mined nothing in ten minutes`,
      );
      assert.ok(alliance.deliveryCount > 0, `${alliance.key} delivered nothing`);
    }
  });

  check("both alliances raided each other", () => {
    for (const alliance of allianceState.listAlliances(bootstrappedState)) {
      assert.ok(
        alliance.stats.raidsDispatched > 0,
        `${alliance.key} never raided`,
      );
    }
  });

  check("unmapped alliances cannot raise free defensive ships or settle virtual losses", () => {
    for (const alliance of allianceState.listAlliances(bootstrappedState)) {
      assert.equal(alliance.stats.defencesDispatched, 0);
    }
    const losses = allianceState
      .listAlliances(bootstrappedState)
      .reduce((sum, alliance) => sum + alliance.stats.fleetsLost, 0);
    assert.equal(losses, 0);
  });

  check("mining wings are left out of it", () => {
    // Raids go for structures now, so the only thing that kills an ore wing is
    // something outside this POC. A wing that dies here is a raid that went
    // hunting again.
    for (const alliance of allianceState.listAlliances(bootstrappedState)) {
      const live = allianceState.countLiveFleets(alliance, catalog.ROLE.MINING);
      assert.equal(
        live,
        catalog.FLEET_CAPS[catalog.ROLE.MINING],
        `${alliance.key} is short of mining wings: ${live}`,
      );
    }
  });

  check("neither alliance ran away with it", () => {
    const [first, second] = allianceState.listAlliances(bootstrappedState);
    const ratio = (first.totalOreUnits + 1) / (second.totalOreUnits + 1);
    assert.ok(
      ratio > 0.2 && ratio < 5,
      `one alliance dominated: ore ratio ${ratio.toFixed(2)}`,
    );
  });

  for (const alliance of allianceState.listAlliances(bootstrappedState)) {
    const summary = allianceState.summarizeAlliance(alliance);
    console.log(
      `        ${summary.allianceTicker} ore=${summary.totalOreUnits} units ` +
        `deliveries=${summary.deliveryCount} raids=${summary.stats.raidsDispatched} ` +
        `defences=${summary.stats.defencesDispatched} lost=${summary.stats.fleetsLost}`,
    );
  }
}

function main() {
  console.log(`verifyAllianceAi (${useLiveStore ? "live store" : "scratch store"})`);
  verifyCatalog();
  const bootstrapped = verifyBootstrap();
  verifySimulation(bootstrapped);
  console.log(failures === 0 ? "\nPASS" : `\nFAIL (${failures})`);
  if (scratchDir) {
    try {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    } catch (_error) {
      // A leftover temp directory is not worth failing a passing run over.
    }
  }
  process.exit(failures === 0 ? 0 : 1);
}

main();
