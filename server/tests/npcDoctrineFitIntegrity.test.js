"use strict";

// Every authored fit in the tree, checked the way it will be checked at spawn.
//
// This is the test that did not exist. Fit validation lived in the verify
// suite, needed a generated database, and covered two catalogs -- one of them
// with empty options, which is why the cruiser traffic doctrines shipped with
// light launchers, light ammo and the light skill named on the pilot, and why
// four Serpentis Daredevil doctrines carried drones on a hull with no drone
// bay and silently never spawned.
//
// It runs in the fast lane because helpers/referenceData links the static
// tables the item registry needs. No database, no server, about two seconds.
//
// **This file is in both lanes.** Everything above the derivation block near the
// bottom is fast-lane legality checking. The derivation block needs a real scene
// and so runs only under `npm --prefix server run test:world`; it says so where
// it starts. Splitting the file would put the legality sweep and the derivation
// guard for the same doctrines in two places, which is how they drift.

// The derivation block at the bottom builds a real scene. Without this the
// world's own rats spawn into it and the probe hulls are no longer the only
// things on grid.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const governancePath = "server/src/space/npc/governance";

const {
  validateDoctrine,
  validateGovernedNpcDefinition,
} = require(path.join(repoRoot, governancePath, "npcDoctrineGovernance"));
const {
  STRICT_VALIDATION_OPTIONS,
} = require(path.join(repoRoot, governancePath, "doctrineAuthoring"));

// The list this test iterates is the registry, not a copy of it. It used to be
// four names typed out here, so a fifth catalog was uncovered until somebody
// remembered to come back and add it -- which is exactly what happened to the
// alliance war hulls, outside this sweep until they had grown from six fits to
// twenty-four. Registering a catalog is now what covers it, and the test below
// fails on a catalog file that was never registered.
const registryPath = path.join(repoRoot, governancePath, "npcCatalogRegistry");

function loadCatalogs() {
  return require(registryPath)
    .listAllDoctrines()
    .map((entry) => [entry.file, entry.doctrines]);
}

function describeFailures(failures) {
  return failures
    .map((entry) => `  ${entry.doctrineID}: ${entry.errorMsg} ${JSON.stringify(entry.data || {})}`)
    .join("\n");
}

test("every authored doctrine passes strict fit validation", { skip }, () => {
  const failures = [];
  let checked = 0;

  for (const [label, doctrines] of loadCatalogs()) {
    assert.ok(
      Array.isArray(doctrines) && doctrines.length > 0,
      `${label} exported no doctrines -- the sweep would pass vacuously`,
    );
    for (const doctrine of doctrines) {
      checked += 1;
      const result = validateDoctrine(doctrine, STRICT_VALIDATION_OPTIONS);
      if (!result.success) {
        failures.push({
          doctrineID: `${label}/${doctrine.doctrineID}`,
          errorMsg: result.errorMsg,
          data: result.data,
        });
      }
    }
  }

  assert.equal(
    failures.length,
    0,
    `${failures.length} of ${checked} doctrines would be refused at spawn:\n${describeFailures(failures)}`,
  );
});

// The half a registry cannot do for itself: notice a catalog that exists and
// was never registered. Without this the registry is just a nicer-looking
// hardcoded list.
test("every doctrine catalog in the tree is registered", { skip }, () => {
  const fs = require("fs");
  const governanceDir = path.join(repoRoot, governancePath);
  const onDisk = fs.readdirSync(governanceDir)
    .filter((name) => name.endsWith("DoctrineCatalog.js"))
    .sort();
  const registered = require(registryPath)
    .listDoctrineCatalogs()
    .map((catalog) => catalog.file)
    .sort();

  assert.ok(onDisk.length > 0, "no doctrine catalogs found -- this would pass vacuously");
  assert.deepEqual(
    registered,
    onDisk,
    "npcCatalogRegistry.js does not match the catalogs in " + governancePath +
      " -- a catalog nobody registered is a catalog nothing sweeps",
  );
});

test("every governed NPC in the tree can actually be spawned", { skip }, () => {
  // The call nativeNpcService makes for real. A failure here is a hull that
  // never materializes, which is invisible until someone notices the spawns
  // are missing.
  const {
    listNpcProfiles,
    getNpcLoadout,
  } = require(path.join(repoRoot, "server/src/space/npc/npcData"));

  const failures = [];
  let governed = 0;

  for (const profile of listNpcProfiles()) {
    const loadoutID = String(profile && profile.loadoutID || "").trim();
    if (!loadoutID) {
      continue;
    }
    const loadout = getNpcLoadout(loadoutID);
    if (!loadout) {
      continue;
    }
    const result = validateGovernedNpcDefinition({ profile, loadout });
    if (!result.success) {
      failures.push({
        doctrineID: `${profile.profileID} (${loadoutID})`,
        errorMsg: result.errorMsg,
        data: result.data,
      });
      continue;
    }
    if (result.data && result.data.governed) {
      governed += 1;
    }
  }

  assert.ok(governed > 0, "no governed NPC definitions found -- the sweep would pass vacuously");
  assert.equal(
    failures.length,
    0,
    `${failures.length} governed NPCs would be refused at spawn:\n${describeFailures(failures)}`,
  );
});

test("strict validation is the default, not something a doctrine opts into", { skip }, () => {
  const {
    normalizeGovernance,
  } = require(path.join(repoRoot, governancePath, "npcDoctrineGovernance"));

  assert.equal(normalizeGovernance({}).strictFitValidation, true);
  assert.equal(normalizeGovernance({ strictFitValidation: true }).strictFitValidation, true);
  // Opting out has to be deliberate and visible.
  assert.equal(normalizeGovernance({ strictFitValidation: false }).strictFitValidation, false);
});

test("an authored profile ID resolves exactly or not at all", { skip }, () => {
  const {
    resolveNpcSpawnPlan,
  } = require(path.join(repoRoot, "server/src/space/npc/npcSelection"));

  const exact = resolveNpcSpawnPlan("", {
    profileID: "parity_guristas_missile_battlecruiser",
    amount: 2,
  });
  assert.equal(exact.success, true);
  assert.equal(exact.data.selectionID, "parity_guristas_missile_battlecruiser");
  assert.equal(exact.data.definitions.length, 2);

  // One letter wrong. The fuzzy path would substring-match or fall through to
  // `fallbackProfileID` and spawn something unrelated; this must not.
  const typo = resolveNpcSpawnPlan("", {
    profileID: "parity_guristas_missile_battlecruser",
    amount: 2,
  });
  assert.equal(typo.success, false);
  assert.equal(typo.errorMsg, "PROFILE_ID_NOT_FOUND");
  assert.ok(
    typo.suggestions.includes("parity_guristas_missile_battlecruiser"),
    `expected the real ID among suggestions, got ${JSON.stringify(typo.suggestions)}`,
  );

  // A prefix of several real profiles resolves to none of them.
  const prefix = resolveNpcSpawnPlan("", { profileID: "parity_guristas", amount: 1 });
  assert.equal(prefix.success, false);

  // The human-facing fuzzy path is deliberately unchanged.
  const fuzzy = resolveNpcSpawnPlan("serpentis rear admiral", { amount: 1 });
  assert.equal(fuzzy.success, true);
  assert.equal(fuzzy.data.selectionName, "Serpentis Rear Admiral");
});

test("the alliance POC spawns the hulls its catalog names", { skip }, () => {
  // The POC picks four profile IDs by hand and balances a fight around their
  // bounties. If a rename moves one, the fight silently stops being the fight
  // the comments describe.
  const {
    getNpcProfile,
  } = require(path.join(repoRoot, "server/src/space/npc/npcData"));
  const catalog = require(path.join(
    repoRoot,
    "server/src/_secondary/allianceAi/allianceCatalog",
  ));

  for (const alliance of catalog.ALLIANCES) {
    for (const profileID of [alliance.raidProfileID, alliance.defenceProfileID]) {
      const profile = getNpcProfile(profileID);
      assert.ok(profile, `${alliance.key}: no profile "${profileID}"`);
      assert.ok(
        Number(profile.shipTypeID) > 0,
        `${alliance.key}: "${profileID}" has no hull`,
      );
    }
  }

  // Defence must out-weigh raid, which is the balance the POC is built on.
  for (const alliance of catalog.ALLIANCES) {
    const raid = getNpcProfile(alliance.raidProfileID);
    const defence = getNpcProfile(alliance.defenceProfileID);
    assert.ok(
      Number(defence.bounty) > Number(raid.bounty),
      `${alliance.key}: defence hull (${defence.bounty}) does not out-weigh raid (${raid.bounty})`,
    );
  }
});

// allianceFcFleet clears the commander's modules and points it at the target it
// called. That clearance is worth nothing unless the fit has a painter in it,
// and the failure is silent both ways: a commander with no painter flies the
// duel looking exactly the same, and strict validation is perfectly happy with
// a mid slot spent on more tank. So the fit is pinned here, once per FC.
test("every alliance FC fit carries the painter the supervisor lights", { skip }, () => {
  const warCatalog = require(path.join(repoRoot, governancePath, "allianceWarDoctrineCatalog"));

  // Which fits are commanders is declared by the catalog's FLEET_INTENT table,
  // not inferred from constant names. It used to be inferred, and it could not
  // be: `FC_LINE_ROKH` is a line fit wearing a commander-shaped name while
  // `MIXED_AMARR_BS_FC` carries the token at the other end, so the filter
  // returned fourteen where twelve were meant and grew an `FC_LINE_` special
  // case that would break on the next line fit added under that prefix.
  const fcLoadoutIDs = warCatalog.getCommandLoadoutIDs();
  // Ten racial commanders plus the three mixed-doctrine Amarr ones -- the
  // frigate commander arrived with effort 2's tackle fleet.
  assert.equal(fcLoadoutIDs.length, 13, "the declared commander set moved");

  const doctrines = warCatalog.getAllianceWarDoctrines();
  for (const loadoutID of fcLoadoutIDs) {
    const doctrine = doctrines.find((entry) => entry.loadoutID === loadoutID);
    assert.ok(doctrine, `no doctrine for FC loadout "${loadoutID}"`);
    const painters = (doctrine.modules || [])
      .filter((module) => String(module && module.name || "").includes("Target Painter"))
      .reduce((total, module) => total + Number(module.quantity || 0), 0);
    assert.ok(painters > 0, `${doctrine.doctrineID}: no target painter on the FC fit`);
  }
});

// The traffic catalog's loot tables and cargo profiles were the last hand-typed
// type IDs in the governance directory: eighteen `{ typeID: 15331, ... }` entries
// naming nine items with nothing on the line saying which
// (2026-08-28-traffic-loot-tables-are-still-type-ids). They are authored by name
// now, and unlike the fits there is no validator with an opinion about them -- a
// wrong loot type ID just drops the wrong item into a wreck. So the guard is that
// every number in them came from the registry and still round-trips to a real
// published item.
test("every traffic loot and cargo entry names a real item", { skip }, () => {
  const traffic = require(path.join(repoRoot, governancePath, "trafficDoctrineCatalog"));
  const {
    itemNameByTypeID,
    itemTypeIDByName,
  } = require(path.join(repoRoot, governancePath, "doctrineAuthoring"));

  const entries = [
    ...traffic.TRAFFIC_LOOT_TABLES.flatMap((table) => (table.entries || []).map((entry) => ({
      where: `loot table ${table.lootTableID}`,
      entry,
    }))),
    ...Object.entries(traffic.CARGO_PROFILES).flatMap(([role, rows]) => rows.map((entry) => ({
      where: `cargo profile ${role}`,
      entry,
    }))),
  ];

  // Eighteen entries across three loot tables and five non-empty cargo roles. A
  // count, because a table quietly emptied by a bad edit would otherwise pass
  // every assertion below by having nothing to check.
  assert.equal(entries.length, 18, "the traffic loot/cargo entry count moved");

  for (const { where, entry } of entries) {
    assert.ok(
      Number.isInteger(entry.typeID) && entry.typeID > 0,
      `${where}: typeID ${entry.typeID} did not resolve -- a name in LOOT_TYPES is wrong`,
    );
    // The round trip is the real check: a number that resolves to a name that
    // resolves back to a different number means the constant is lying.
    const name = itemNameByTypeID(entry.typeID);
    assert.ok(name, `${where}: type ${entry.typeID} is not a published item`);
    assert.equal(
      itemTypeIDByName(name),
      entry.typeID,
      `${where}: "${name}" does not round-trip to ${entry.typeID}`,
    );
    assert.ok(
      Number(entry.maxQuantity) >= Number(entry.minQuantity) &&
        Number(entry.minQuantity) > 0,
      `${where}: "${name}" has a quantity range of ${entry.minQuantity}..${entry.maxQuantity}`,
    );
  }
});

// Reading either table is what resolves it, so both must be memoised -- rebuilt
// per read they would resolve nine names on every spawn that rolls loot.
test("the loot and cargo tables are built once", { skip }, () => {
  const traffic = require(path.join(repoRoot, governancePath, "trafficDoctrineCatalog"));

  assert.equal(traffic.TRAFFIC_LOOT_TABLES, traffic.TRAFFIC_LOOT_TABLES);
  assert.equal(traffic.CARGO_PROFILES, traffic.CARGO_PROFILES);
  assert.equal(traffic.getTrafficLootTables(), traffic.TRAFFIC_LOOT_TABLES);
  assert.equal(traffic.getCargoProfiles(), traffic.CARGO_PROFILES);
});

// ---------------------------------------------------------------------------
// What the fit derives to, which is not what validation checks
// ---------------------------------------------------------------------------
//
// Everything above proves a fit is *legal*. None of it has any notion of range,
// and range is what decides what a fleet-context hull does: fleetMovementDoctrine
// reads the role off the fitted guns, so a charge swap can move a whole fleet
// from the back line into the melee with every assertion above still green.
//
// That was the longest-standing uncertainty in two sessions running -- "is this
// Rokh a brawler or a sniper" could only be answered by writing a throwaway
// probe and reading it. This is the probe, as a guard.
//
// It costs a real scene, because reach only exists once the hull does: it comes
// off the dogma of a fitted module with its charge in it. That puts everything
// below here in the **world lane** -- `npm --prefix server run test:world` --
// and the fast lane skips it with a line saying so.
const world = require("./helpers/referenceData").linkWorldData();
const skipWorld = world.available ? false : world.reason;

const PROBE_SYSTEM_ID = 30_000_196; // Otosela
// The margin every declared role must clear. The tightest declared fit today is
// the Abaddon brawler at 7.4 km under the threshold; anything inside 5 km is a
// fit one ammo change from re-roling, and should be argued for rather than
// arrived at.
const REQUIRED_ROLE_MARGIN_METERS = 5_000;

function spawnProbe(profileID, index) {
  const runtime = require(path.join(repoRoot, "server/src/space/runtime"));
  const npcService = require(path.join(repoRoot, "server/src/space/npc/npcService"));
  const scene = runtime.ensureScene(PROBE_SYSTEM_ID);
  const result = npcService.spawnNpcBatchInSystem(PROBE_SYSTEM_ID, {
    amount: 1,
    runtimeKind: "nativeCombat",
    profileID,
    // Far enough apart that nothing decides to shoot anything: the probe reads
    // dogma, not a fight.
    position: { x: index * 250_000, y: 0, z: 0 },
    radius: 0,
    anchorName: "DoctrineDerivationProbe",
  });
  const spawned = result && result.success === true && result.data
    ? (result.data.spawned || [])
    : [];
  assert.equal(
    spawned.length,
    1,
    `${profileID}: ${(result && result.errorMsg) || "spawned nothing"}`,
  );
  const entity = spawned[0].entity ||
    scene.getEntityByID(Number(spawned[0].entityRecord && spawned[0].entityRecord.entityID));
  assert.ok(entity, `${profileID}: spawned but not on the scene`);
  const controller = npcService.getControllerByEntityID(Number(entity.itemID));
  return { entity, behaviorProfile: (controller && controller.behaviorProfile) || {} };
}

test("every declared fleet role is the role its fit derives to", { skip: skipWorld }, () => {
  const warCatalog = require(path.join(repoRoot, governancePath, "allianceWarDoctrineCatalog"));
  const { describeEntityReach, formatReachLine } = require(path.join(
    repoRoot,
    "server/src/_secondary/allianceAi/fleetReachReport",
  ));

  const declared = Object.entries(warCatalog.FLEET_INTENT)
    .filter(([, intent]) => intent.fleetRole !== null);
  assert.ok(declared.length > 0, "no doctrine declares a fleet role -- this would pass vacuously");

  const failures = [];
  declared.forEach(([profileID, intent], index) => {
    const { entity, behaviorProfile } = spawnProbe(profileID, index);
    const report = describeEntityReach(entity, behaviorProfile);
    if (report.role !== intent.fleetRole) {
      failures.push(
        `${profileID}: declared ${intent.fleetRole}, derives ${report.role}\n` +
        `      ${formatReachLine(report)}`,
      );
      return;
    }
    // Right answer, too close to the line to stay right. A fit sitting inside
    // the margin is one charge change from silently re-roling its fleet.
    //
    // Only the range-decided roles have a margin at all. Logi and tackle are
    // decided by what the hull carries -- a remote rep, a point on a light
    // hull -- and the report says so with a null rather than a zero, which
    // this used to read as "zero metres of margin" and fail.
    if (report.marginMeters === null) {
      return;
    }
    if (Math.abs(report.marginMeters) < REQUIRED_ROLE_MARGIN_METERS) {
      failures.push(
        `${profileID}: ${intent.fleetRole} by only ${Math.round(report.marginMeters)} m\n` +
        `      ${formatReachLine(report)}`,
      );
    }
  });

  assert.equal(
    failures.length,
    0,
    `${failures.length} of ${declared.length} declared roles do not hold:\n  ${failures.join("\n  ")}`,
  );
});

// The Rokh sniper is the fit whose comment was backwards for as long as it
// existed, and the reason it was easy to get wrong is that the fit is a sniper
// on a number no one reads: optimal + falloff. Its guns are accurate to well
// under the threshold it clears.
test("the Caldari battleship sniper is a sniper on falloff, not on optimal", { skip: skipWorld }, () => {
  const { describeEntityReach } = require(path.join(
    repoRoot,
    "server/src/_secondary/allianceAi/fleetReachReport",
  ));
  const { entity, behaviorProfile } = spawnProbe("alliance_war_mixed_caldari_bs_sniper", 90);
  const report = describeEntityReach(entity, behaviorProfile);

  assert.equal(report.role, "sniper");
  assert.ok(
    report.weapons.length > 0 &&
    report.weapons[0].optimalMeters < report.sniperThresholdMeters,
    `optimal ${report.weapons[0] && report.weapons[0].optimalMeters} m is no longer inside the ` +
    "threshold -- the charge comment in allianceWarDoctrineCatalog.js describes a trade that has " +
    "stopped being made",
  );
  assert.ok(
    report.medianReachMeters > report.sniperThresholdMeters,
    "the fit no longer clears the sniper threshold at all",
  );
});
