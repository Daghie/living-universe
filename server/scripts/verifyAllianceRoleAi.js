"use strict";

// Role AI: the parts that need a real hull on a real grid.
//
// The decisions are unit tested on their own -- fleetTackleClaims,
// fleetLogiTargeting, fleetLeadership, and the role derivation in
// fleetMovementDoctrine. Those run against numbers and stubs, and they cannot
// answer the question that actually grounded the last two role features in
// this tree: does the *fit* still say what the doctrine claims it says?
//
// A tackler is a tackler because it carries a point on a frigate hull. Squeeze
// the fit for CPU, drop the scrambler, and every one of those unit tests stays
// green while the wing flies as brawlers. That is the failure this script
// exists to catch, and it needs dogma -- which means a spawned hull.
//
// Usage:
//   node server/scripts/verifyAllianceRoleAi.js
//
// Needs a generated world (`SetupEveJS.bat`); the game server can be running,
// because this only reads. See docs/RUNNING.md § The verify suite.

process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";
process.env.EVEJS_SKIP_NPC_STARTUP = "1";
process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "false";
process.env.EVEJS_LIVING_ECONOMY_ENABLED = "false";
process.env.EVEJS_GAMESTORE_OWNER_ROLE = process.env.EVEJS_GAMESTORE_OWNER_ROLE || "world";
process.env.EVEJS_PERSISTENCE_WORKER = process.env.EVEJS_PERSISTENCE_WORKER || "0";
process.env.EVEJS_LOG_LEVEL = process.env.EVEJS_LOG_LEVEL || "0";

const assert = require("node:assert/strict");
const path = require("path");

const PROBE_SYSTEM_ID = 30_000_142; // Jita

// What each of effort 2's doctrines has to derive to, and the module family
// that has to be the reason. Declared here rather than read off FLEET_INTENT so
// that a doctrine quietly losing its declaration fails this too.
const EXPECTED = Object.freeze([
  {
    profileID: "alliance_war_mixed_amarr_fri_tackle",
    role: "tackle",
    station: "tackle",
    families: ["warpScrambler", "stasisWebifier"],
  },
  {
    profileID: "alliance_war_mixed_caldari_fri_tackle",
    role: "tackle",
    station: "tackle",
    families: ["warpScrambler", "stasisWebifier"],
  },
  {
    profileID: "alliance_war_mixed_amarr_cru_logi",
    role: "logi",
    station: "line",
    families: [],
  },
  {
    profileID: "alliance_war_mixed_caldari_cru_logi",
    role: "logi",
    station: "line",
    families: [],
  },
]);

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

function main() {
  console.log("verifyAllianceRoleAi");

  const runtime = require(path.join(__dirname, "../src/space/runtime"));
  const npcService = require(path.join(__dirname, "../src/space/npc/npcService"));
  const npcEquipment = require(path.join(__dirname, "../src/space/npc/npcEquipment"));
  const doctrine = require(
    path.join(__dirname, "../src/_secondary/allianceAi/fleetMovementDoctrine"),
  );
  const warCatalog = require(
    path.join(__dirname, "../src/space/npc/governance/allianceWarDoctrineCatalog"),
  );

  // A scene, not a tick: everything below reads dogma off a spawned hull and
  // nothing needs the world to move.
  if (runtime._tickHandle) {
    clearInterval(runtime._tickHandle);
    runtime._tickHandle = null;
  }
  const scene = runtime.ensureScene(PROBE_SYSTEM_ID);
  if (!scene) {
    console.error(`no scene for system ${PROBE_SYSTEM_ID} -- is the world generated?`);
    process.exit(1);
  }

  EXPECTED.forEach((expected, index) => {
    let entity = null;
    let behaviorProfile = {};

    check(`${expected.profileID} spawns`, () => {
      const result = npcService.spawnNpcBatchInSystem(PROBE_SYSTEM_ID, {
        amount: 1,
        runtimeKind: "nativeCombat",
        profileID: expected.profileID,
        // Far enough apart that nothing decides to shoot anything.
        position: { x: index * 250_000, y: 0, z: 0 },
        radius: 0,
        anchorName: "RoleAiProbe",
      });
      const spawned = result && result.success === true && result.data
        ? (result.data.spawned || [])
        : [];
      assert.equal(spawned.length, 1, (result && result.errorMsg) || "spawned nothing");
      entity = spawned[0].entity ||
        scene.getEntityByID(Number(spawned[0].entityRecord && spawned[0].entityRecord.entityID));
      assert.ok(entity, "spawned but not on the scene");
      const controller = npcService.getControllerByEntityID(Number(entity.itemID));
      behaviorProfile = (controller && controller.behaviorProfile) || {};
    });

    if (!entity) return;

    check(`${expected.profileID} derives ${expected.role}`, () => {
      assert.equal(doctrine.resolveFleetRole(entity, behaviorProfile), expected.role);
      assert.equal(doctrine.resolveFleetStation(entity, behaviorProfile), expected.station);
    });

    check(`${expected.profileID} still carries what makes it that`, () => {
      const fitted = new Set(
        npcEquipment.getNpcHostileModules(entity)
          .map(({ definition }) => String(definition && definition.family || "")),
      );
      for (const family of expected.families) {
        assert.ok(fitted.has(family), `no ${family} on the fit any more`);
      }
      if (expected.role === "logi") {
        assert.ok(
          npcEquipment.getNpcAssistanceModules(entity).length > 0,
          "a logi with no remote reps is a logi by declaration only",
        );
      }
    });

    if (expected.role !== "tackle") return;

    check(`${expected.profileID} orbits inside its own point`, () => {
      // The band is what actually keeps a claim held. An orbit chosen off the
      // guns would sit outside scram range and the pinned ship would warp.
      const points = npcEquipment.getNpcHostileModules(entity)
        .filter(({ definition }) => String(definition && definition.family || "") === "warpScrambler")
        .map(({ moduleItem }) => npcEquipment.estimateNpcHostileEffectiveRange(entity, moduleItem))
        .filter((meters) => meters > 0);
      assert.ok(points.length > 0, "the scrambler declares no reach");
      const reachMeters = Math.min(...points);
      const plan = doctrine.resolveFleetSpread(entity, behaviorProfile, {});
      assert.ok(
        plan.orbitDistanceMeters > 0 && plan.orbitDistanceMeters <= reachMeters,
        `${plan.orbitDistanceMeters} m orbit on a ${Math.round(reachMeters)} m point`,
      );
      console.log(
        `        orbit ${plan.orbitDistanceMeters} m inside a ${Math.round(reachMeters)} m point`,
      );
    });
  });

  check("the mixed duel can field every role it advertises", () => {
    // The composition table and the doctrine catalog are two lists that have to
    // agree, and they meet nowhere else: a role advertised with no doctrine
    // behind it is a spawn refusal at the moment somebody presses the button.
    const known = new Set(
      warCatalog.getAllianceWarProfileRows().map((row) => String(row.profileID)),
    );
    const fcFleet = require(
      path.join(__dirname, "../src/_secondary/allianceAi/allianceFcFleet"),
    );
    const missing = [];
    for (const side of fcFleet.MIXED_SIDES) {
      for (const [shipClass, composition] of Object.entries(side.composition)) {
        for (const [role, profileID] of Object.entries(composition)) {
          if (!known.has(String(profileID))) {
            missing.push(`${side.key} ${shipClass} ${role} -> ${profileID}`);
          }
        }
      }
    }
    assert.equal(missing.length, 0, `no doctrine behind: ${missing.join(", ")}`);
  });

  console.log(failures === 0 ? "\nPASS" : `\nFAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
