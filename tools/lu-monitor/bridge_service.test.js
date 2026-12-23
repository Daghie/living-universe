/**
 * Tests for the in-server hire bridge, run against stub seams.
 *
 *   npm --prefix server run test:panel      # with the rest of the panel suite
 *   node --test tools/lu-monitor/bridge_service.test.js
 *
 * Every seam the service touches -- the contract service, the catalog, the
 * session registry, worldData, config -- is injected, so this loads no Living
 * Universe runtime, opens no database and needs no native build. What it proves
 * is the part that is ours: that a hire is turned into the right /hireling
 * argument text, that a missing session is refused before the game sees it, and
 * that the context tells the panel enough to grey out the impossible buttons.
 *
 * It does deliberately not re-test hiring itself. performHire hands off to
 * executeIndustrialHirelingCommand, which the mod's own verify scripts cover.
 */

"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { test } = require("node:test");

// Point the handshake at a scratch file before the module is loaded. These
// tests run inside the tree they are testing, quite possibly while that tree's
// server is up, and exec() clears a stale handshake on the way out. Left on the
// real path that unlinks the live server's file -- and since the token in it is
// the only copy, the panel's hire buttons stay dark until the server restarts.
// This bit them once; hence the belt and the braces.
const SCRATCH_HANDSHAKE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "lumonitor-test-")), "bridge.json",
);
process.env.EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE = SCRATCH_HANDSHAKE;

const inspector = require(path.join(
  __dirname, "..", "..", "server", "src", "space", "npc", "ambientTraffic", "livingUniverseInspector",
));

const service = require(path.join(
  __dirname, "..", "..", "server", "src", "_secondary", "luMonitor", "server",
));
const {
  buildContext, collectFits, collectPilots, collectRatCatalog, performAllianceSkirmish,
  performFcDuel, performMixedDuel,
  performClearRats, performClearWrecks, performDismiss,
  performHire, performOrder, performSpawnRats, performTeleport,
  ratCommandSucceeded, teleportCommandSucceeded,
  resolvePort, useLogger,
  DEFAULT_HANDSHAKE_PATH, handshakePath, handshakeBelongsToAnotherLiveProcess,
  removeHandshake, RAT_CLEAR_RADIUS_METERS, RAT_DELIVERIES,
  collectUniverse, collectRoutes, readUniverseSettings, applyUniverseSettings,
  invalidateUniverseCache,
  collectFitDetail, collectUniversePilots, describeVirtualFit, holdLabel, listHoldDefinitions,
  collectPilotSystems, collectFleets, collectConflicts, collectTerritory, collectIndustrialists,
  describeCorporationHome, pilotCarriesCargo,
  collectIndustry, cachedIndustry, collectLosses, cachedLosses, invalidateIndustryCache, INDUSTRY_CACHE_MS,
  summarizeIndustryReadiness, INDUSTRY_READINESS_CONTRACT,
  INDUSTRY_CACHE_MAX_ENTRIES,
  cachedIndustryAnswer, sendIndustryAnswer, industryBodyBytes, INDUSTRY_BODY_CACHE_MAX_BYTES,
  describeDepositCrew,
} = service.__testing;

// The real logger appends to server/logs/server.log in whichever tree this runs
// from, which a running server may be writing to at the same time.
useLogger({ debug() {}, warn() {}, err() {} });

// Every check below is a node:test case, so the panel suite reports and counts
// them alongside the other four panel files. The alias is kept because the 69
// call sites read as prose with it and the runner does not care what it is
// called.
const check = test;

// ---- stubs ----

function makeSession(overrides = {}) {
  return {
    characterID: 90000001,
    characterName: "Test Pilot",
    corporationID: 98000001,
    _space: { systemID: 30000142, shipID: 1001 },
    ...overrides,
  };
}

const CREW_PACKAGES = [
  {
    crewTypeID: "venture_crew",
    tier: 1,
    tierLabel: "I",
    name: "Venture Crew",
    composition: "3 Ventures, 1 Miasmos ore hauler",
    hullCount: 4,
    pricing: {
      mobilizationFeeISK: 5e6,
      refundableLossEscrowISK: 2.5e6,
      activePayrollISKPerHour: 250000,
      upfrontISK: 7.5e6,
    },
    security: { allowedSecurityClasses: ["highsec", "lowsec", "nullsec"] },
    threatDoctrine: { requiredCrewOvermatch: 3, maximumThreatBountyISK: 30000 },
    memberSlots: [
      { role: "miner", shipTypeName: "Venture" },
      { role: "miner", shipTypeName: "Venture" },
      { role: "miner", shipTypeName: "Venture" },
      { role: "hauler", shipTypeName: "Miasmos" },
    ],
  },
  {
    crewTypeID: "rorqual_industrial_division",
    tier: 6,
    tierLabel: "VI",
    name: "Rorqual Industrial Division",
    composition: "6 Hulks, 2 Skiffs, 1 Rorqual, 1 Orca, 2 Bustard heavy haulers",
    hullCount: 12,
    pricing: {
      mobilizationFeeISK: 2.5e9,
      refundableLossEscrowISK: 7.2e9,
      activePayrollISKPerHour: 7.2e7,
      upfrontISK: 9.7e9,
    },
    security: { allowedSecurityClasses: ["lowsec", "nullsec"] },
    threatDoctrine: { requiredCrewOvermatch: 1.75, maximumThreatBountyISK: 120000 },
    memberSlots: [{ role: "mining_support", shipTypeName: "Rorqual" }],
  },
];

// A slice of npcSpawnPools: two graded factions, and one whose deadspace pool
// is present but authored empty.
const SPAWN_POOLS = [
  { spawnPoolID: "guristas", name: "Guristas Standard Hostiles", entries: new Array(82).fill({}) },
  { spawnPoolID: "guristas_deadspace", name: "Guristas Deadspace", entries: new Array(59).fill({}) },
  { spawnPoolID: "guristas_officer", name: "Guristas Officers", entries: new Array(6).fill({}) },
  { spawnPoolID: "angels", name: "Angel Standard Hostiles", entries: new Array(78).fill({}) },
  { spawnPoolID: "angels_deadspace", name: "Angel Deadspace", entries: [] },
  { spawnPoolID: "concord_police", name: "CONCORD Police", entries: new Array(3).fill({}) },
];

function makeSeams(overrides = {}) {
  const calls = [];
  const seams = {
    calls,
    command: {
      executeIndustrialHirelingCommand(session, argumentText) {
        calls.push({ characterID: session.characterID, argumentText });
        return { success: true, message: `#1 commissioned for ${argumentText}` };
      },
      // Mirrors ORDER_ALIASES in industrialHirelingCommand.js: the verb
      // whitelist performOrder validates against.
      ORDER_ALIASES: {
        mine: "support_mining",
        haul: "haul_operation",
        follow: "follow_owner",
        standby: "standby",
        home: "return_home",
        withdraw: "emergency_withdraw",
      },
    },
    catalog: {
      listIndustrialMiningCrewPackages: () => CREW_PACKAGES,
      resolveIndustrialMiningCrewPackage: (id) =>
        CREW_PACKAGES.find((entry) => entry.crewTypeID === String(id || "").toLowerCase()) || null,
      resolveSecurityBand: (security) =>
        security >= 0.5 ? "highsec" : security > 0 ? "lowsec" : "nullsec",
    },
    contracts: {
      ROLE: { MINER: "miner", HAULER: "hauler" },
      getDefaultContractService: () => ({
        getMiningCrewFeatureState: () => ({ crewModeEnabled: true }),
        listForCharacter: () => ({
          success: true,
          data: { enabled: true, contracts: [{ state: "active" }, { state: "dismissed" }] },
        }),
      }),
    },
    structureLocation: {
      isDockedSession: (session) => session.docked === true,
      getDockedLocationID: () => 60003760,
      getDockedLocationKind: (session) => (session.docked === true ? "station" : "space"),
    },
    sessionRegistry: {
      getSessions: () => [makeSession({ docked: true })],
      findSessionByCharacterID: (id) =>
        (id === 90000001 ? makeSession({ docked: true }) : null),
    },
    worldData: {
      // ID-aware, because the fitting view now prints two systems on one card --
      // where the pilot is and where they are heading -- and a stub answering
      // "Jita" to both would pass a card that had them the wrong way round.
      getSolarSystemByID: (systemID) => (Number(systemID) === 30002659
        ? { solarSystemName: "Perold", security: 0.5 }
        : { solarSystemName: "Jita", security: 0.9 }),
    },
    // executeChatCommand's real answer shape: {handled, message}, and no
    // success flag anywhere. Reading the text is all the panel can do.
    chat: {
      executeChatCommand(session, commandLine) {
        calls.push({ characterID: session.characterID, commandLine });
        return { handled: true, message: "Spawned 5 hulls from Guristas Standard Hostiles: 5x Pithi Arrogator." };
      },
    },
    npcData: {
      listNpcSpawnPools: () => SPAWN_POOLS,
      // A virtual pilot names a profile, the profile names a loadout, and the
      // loadout carries the fit. Nothing is copied onto the actor row, which is
      // why the chain has to be walked rather than read.
      getNpcProfile: (profileID) => (
        String(profileID) === "profile-1"
          ? { profileID: "profile-1", shipTypeID: 587, loadoutID: "small_autocannon_frigate" }
          : null
      ),
      getNpcLoadout: (loadoutID) => (
        String(loadoutID) === "small_autocannon_frigate"
          ? {
            loadoutID: "small_autocannon_frigate",
            name: "Small Autocannon Frigate",
            modules: [
              { typeID: 484, quantity: 2 },
              { typeID: 12608, quantity: 1 },
              { typeID: 1352, quantity: 1 },
            ],
            charges: [{ typeID: 209, quantityPerModule: 200, singleton: false }],
          }
          : null
      ),
    },
    config: {
      industrialHirelingsEnabled: true,
      industrialMiningCrewsEnabled: true,
      industrialHirelingsMaxActivePerCharacter: 2,
      industrialHirelingsDefaultContractHours: 24,
    },
    ...makeFitSeams(),
  };
  return Object.assign(seams, overrides);
}

// ---- fit stubs ----
// Four seams, standing in for space/runtime, liveFittingState, npcEquipment and
// itemTypeRegistry. The flag numbers and the shape of a fitted item are the
// real ones -- SLOT_FAMILY_FLAGS and listContainerItems rows -- because getting
// a module into the right slot family is the only arithmetic this route does.

const FIT_SHIP_ENTITY = {
  kind: "ship", itemID: 1001, typeID: 587, itemName: "Test Pilot's Rifter",
  pilotCharacterID: 90000001, radius: 30, position: { x: 0, y: 0, z: 0 },
};
const FIT_TARGET_ENTITY = {
  kind: "ship", itemID: 2002, typeID: 17619, itemName: "Pithi Arrogator",
  nativeNpc: true, npcEntityType: "hostile", radius: 20,
  position: { x: 10_050, y: 0, z: 0 },
};

// itemID, typeID, flagID, categoryID. Flags 27/28 are high slots, 19 is a mid,
// 11 a low; the charge sits at its launcher's own flag, which is how the game
// store records a loaded module.
const FIT_ITEMS = [
  { itemID: 5001, typeID: 484, flagID: 27, categoryID: 7, quantity: 1 },
  { itemID: 5002, typeID: 484, flagID: 28, categoryID: 7, quantity: 1 },
  { itemID: 5003, typeID: 12608, flagID: 19, categoryID: 7, quantity: 1 },
  { itemID: 5004, typeID: 1352, flagID: 11, categoryID: 7, quantity: 1 },
  { itemID: 5005, typeID: 209, flagID: 27, categoryID: 8, quantity: 200 },
];

const FIT_SCENE = {
  getShipEntityForSession: () => FIT_SHIP_ENTITY,
  getEntityByID: (id) => (
    Number(id) === 2002 ? FIT_TARGET_ENTITY
      : Number(id) === 1001 ? FIT_SHIP_ENTITY : null
  ),
};

const FIT_TYPE_NAMES = {
  587: ["Rifter", "Frigate"],
  17619: ["Pithi Arrogator", "Frigate"],
  484: ["200mm AutoCannon II", "Projectile Weapon"],
  12608: ["Warp Scrambler II", "Warp Scrambler"],
  1352: ["Damage Control II", "Damage Control"],
  209: ["Fusion S", "Projectile Ammo"],
  2456: ["Light Missile Launcher I", "Missile Launcher Light"],
};

function makeFitSeams() {
  return {
    space: {
      getTargets: () => [2002],
      getSceneForSession: () => FIT_SCENE,
      // The runtime's own scene registry, keyed by solar system. A materialized
      // ambient pilot is found through this rather than through a session,
      // because it has no session -- it is an NPC with an entity.
      scenes: new Map([[30000142, FIT_SCENE]]),
    },
    fitting: {
      SLOT_FAMILY_FLAGS: {
        low: [11, 12, 13, 14, 15, 16, 17, 18],
        med: [19, 20, 21, 22, 23, 24, 25, 26],
        high: [27, 28, 29, 30, 31, 32, 33, 34],
        rig: [92, 93, 94, 95, 96, 97, 98, 99],
        subsystem: [125, 126, 127, 128, 129, 130, 131, 132],
        service: [164, 165, 166, 167, 168, 169, 170, 171],
      },
      listFittedItemsForLocation: (shipID) => (shipID === 1001 ? FIT_ITEMS : []),
      isFittedChargeItem: (item) => item.categoryID === 8,
      isFittedModuleItem: (item) => item.categoryID !== 8,
      isEffectivelyOnlineModule: (item) => item.itemID !== 5004,
      getItemModuleState: () => ({ damage: 0 }),
      getShipSlotCounts: () => ({ high: 4, med: 3, low: 3, rig: 3, subsystem: 0, service: 0 }),
      getShipHardpointCounts: () => ({ turret: 3, launcher: 2 }),
      // The three the cargo panel adds. The attribute IDs are the real ones:
      // 38 is capacity, 283 droneCapacity, 912 fleetHangarCapacity.
      getAttributeIDByNames: (name) => ({
        capacity: 38, droneCapacity: 283, fleetHangarCapacity: 912,
      }[name] || 0),
      buildShipResourceState: () => ({
        attributes: { 38: FITTED_CARGO_CAPACITY_M3, 283: 0, 912: 0 },
      }),
      getTypeAttributeValue: (_typeID, name) => (
        name === "capacity" ? HULL_CARGO_CAPACITY_M3 : 0
      ),
      // Ammo goes in a gun and not in a damage control, which is the whole of
      // what the loadout charge assignment needs to know.
      isChargeCompatibleWithModule: (moduleTypeID) => Number(moduleTypeID) === 484,
    },
    npcEquipment: {
      getNpcFittedModuleItems: () => [
        { itemID: 6001, typeID: 2456, flagID: 27, categoryID: 7 },
      ],
      getNpcLoadedChargeForModule: () => ({ typeID: 209, quantity: 40 }),
    },
    itemTypes: {
      resolveItemByTypeID: (typeID) => {
        const row = FIT_TYPE_NAMES[Number(typeID)];
        return row ? { typeID: Number(typeID), name: row[0], groupName: row[1] } : null;
      },
    },
    ...makeFittingViewSeams(),
  };
}

// ---- fitting view stubs ----
// The three seams the ring, the cargo panel and the pilot list add: the item
// store (what is in the holds), the special hold registry (which holds a hull
// has), and Living Universe's read-only inspection group (who is out there and
// what their doctrine puts on their hull).
//
// The numbers are chosen so the two capacity sources disagree: the fitted
// attribute map says 850 m3 where the bare hull type says 140. A test that used
// the same figure for both would pass whichever one the code read.
const FITTED_CARGO_CAPACITY_M3 = 850;
const HULL_CARGO_CAPACITY_M3 = 140;

// itemID 5005 is the ammo already fitted to a gun above; this is a separate
// stack sitting in the cargo hold, at flag 5.
const CARGO_ITEMS = [
  { itemID: 7001, typeID: 209, flagID: 5, quantity: 200, singleton: 0 },
];

const VIRTUAL_ACTOR = {
  actorID: "actor-1",
  shipTypeID: 587,
  profileID: "profile-1",
  doctrineID: "ambient_minmatar_roam_v1",
  role: "raider",
  flightID: "flight-1",
  currentSystemID: 30000142,
  pilot: { characterID: 98000001, characterName: "Aidonis Kaminen" },
};

const VIRTUAL_FLIGHT = {
  flightID: "flight-1",
  family: "pirate",
  phase: "virtual_transit",
  materialized: false,
  currentSystemID: 30000142,
  homeCorporationName: "Guristas Production",
  homeFactionName: "Guristas Pirates",
};

// BUILD FIXTURE ACTORS AND FLIGHTS THROUGH THESE, NOT BY HAND.
//
// Every field on the two constants above is one the runtime actually writes --
// `state.actors[...]` and `state.flights[...]` in livingUniverseRuntime.js
// `mintPlannedFlight`, plus the `pilot` identity attached by the pilot directory. A
// fixture written by hand tends to be written from what the code under test
// reads rather than from what the runtime produces, and then it asserts the
// reader is right no matter what it reads.
//
// That is not hypothetical here. The industry payload's crew rows read
// `actor.name` and `actor.shipName`, and a living actor has neither: the name is
// on `pilot.characterName` and the ship display name is derived, not stored. The
// fixture below invented both fields, so both bugs passed their own test until
// 2026-09-05. Overriding a real field is fine; adding one that is not on the
// base is the thing to stop and check.
const livingActor = (overrides = {}) => ({ ...VIRTUAL_ACTOR, ...overrides });
const livingFlight = (overrides = {}) => ({ ...VIRTUAL_FLIGHT, ...overrides });

function makeFittingViewSeams() {
  return {
    itemStore: {
      findShipItemById: (shipID) => (
        Number(shipID) === 1001 ? { itemID: 1001, typeID: 587, singleton: 1 } : null
      ),
      listContainerItems: (_owner, shipID, flagID) => (
        Number(shipID) === 1001 && Number(flagID) === 5 ? CARGO_ITEMS : []
      ),
      // A round of Fusion S is 0.0125 m3, which is the real figure.
      getInventoryItemUnitVolume: (item) => (Number(item.typeID) === 209 ? 0.0125 : 1),
    },
    specialShipHolds: {
      SPECIAL_SHIP_HOLD_DEFINITIONS: [
        { key: "generalMining", flagID: 134, attributeNames: ["generalMiningHoldCapacity"], attributeIDs: [1556] },
        { key: "fuel", flagID: 133, attributeNames: ["specialFuelBayCapacity"], attributeIDs: [1549] },
      ],
    },
    fittedShipProfile: {
      buildFittedItems: (shipItem, modules) => {
        // The real one auto-fits by slot family; the flags here are the ones
        // makeFitSeams' SLOT_FAMILY_FLAGS table already agrees with.
        const flagsByType = { 484: [27, 28], 12608: [19], 1352: [11] };
        const items = [];
        let nextItemID = shipItem.itemID + 1;
        for (const entry of modules || []) {
          const flags = flagsByType[Number(entry.typeID)] || [];
          for (let index = 0; index < (entry.quantity || 1); index += 1) {
            items.push({
              itemID: nextItemID, typeID: Number(entry.typeID),
              locationID: shipItem.itemID, flagID: flags[index] || 0,
              singleton: 1, stacksize: 1, moduleState: { online: true },
            });
            nextItemID += 1;
          }
        }
        return items;
      },
      resolveActorFittedProfile: () => ({
        source: "fitted",
        cargoCapacityM3: FITTED_CARGO_CAPACITY_M3,
        fleetHangarM3: 0,
        holdCapacities: { generalMining: 5000 },
        maxVelocity: 355, alignTimeSeconds: 3.4, warpSpeedAU: 5,
      }),
    },
    livingEconomy: {
      // The pilot's own manifest, which is what the panel asks for -- the
      // runtime decides whether this actor is the ship holding the flight's
      // freight, and these cases stand in for one that is.
      getActorCargo: () => [{ typeID: 209, quantity: 200, singleton: false }],
    },
    livingUniverse: {
      inspect: {
        getActorByID: (actorID) => (String(actorID) === "actor-1" ? VIRTUAL_ACTOR : null),
        getFlightByID: () => VIRTUAL_FLIGHT,
        getFlightForActor: () => VIRTUAL_FLIGHT,
        resolveActorPresence: () => ({
          solarSystemID: 30000142, stationID: null,
          state: "in_space_virtual", localVisible: true, assignment: "raiding",
        }),
        getActorShipDisplayName: () => "Guristas Production Raider",
        // A roamer: no route, so no destination. The cases that want one
        // override this.
        resolveFlightDestination: () => null,
        listPilots: () => ({
          pilots: [{ actor: VIRTUAL_ACTOR, flight: VIRTUAL_FLIGHT, systemID: 30000142 }],
          scanned: 1, matched: 1,
          facets: { roles: ["raider"], corporations: ["Guristas Production"], hullGroups: ["Frigate"] },
        }),
      },
      machines: {
        getActorMiningHold: () => [],
      },
    },
  };
}

// ---- the button issues the slash command, unchanged ----

check("a crew hire becomes 'hire crew <crewTypeID>'", () => {
  const seams = makeSeams();
  const result = performHire(seams, { characterID: 90000001, crewTypeID: "venture_crew" });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, true);
  assert.strictEqual(result.body.command, "/hireling hire crew venture_crew");
  assert.deepStrictEqual(seams.calls, [
    { characterID: 90000001, argumentText: "hire crew venture_crew" },
  ]);
});

check("a legacy hire becomes 'hire <role>'", () => {
  const seams = makeSeams();
  const result = performHire(seams, { characterID: 90000001, role: "hauler" });
  assert.strictEqual(result.body.command, "/hireling hire hauler");
  assert.deepStrictEqual(seams.calls, [
    { characterID: 90000001, argumentText: "hire hauler" },
  ]);
});

check("a refusal from the game keeps the game's own wording", () => {
  const seams = makeSeams();
  seams.command.executeIndustrialHirelingCommand = () => ({
    success: false,
    message: "Dock before commissioning a mining crew so the contract has a home station.",
  });
  const result = performHire(seams, { characterID: 90000001, crewTypeID: "venture_crew" });
  // 200, not 4xx: the request was fine, the answer was no.
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, false);
  assert.match(result.body.message, /^Dock before commissioning/);
});

// ---- refused before the game sees them ----

check("an offline character is refused with 409", () => {
  const seams = makeSeams();
  const result = performHire(seams, { characterID: 90000002, crewTypeID: "venture_crew" });
  assert.strictEqual(result.statusCode, 409);
  assert.strictEqual(result.body.success, false);
  assert.strictEqual(seams.calls.length, 0);
});

check("an unknown crew package never reaches the command", () => {
  const seams = makeSeams();
  const result = performHire(seams, { characterID: 90000001, crewTypeID: "battleship_crew" });
  assert.strictEqual(result.statusCode, 400);
  assert.strictEqual(seams.calls.length, 0);
});

check("a hire with neither crew nor role is refused", () => {
  const seams = makeSeams();
  assert.strictEqual(performHire(seams, { characterID: 90000001 }).statusCode, 400);
  assert.strictEqual(performHire(seams, {}).statusCode, 400);
  assert.strictEqual(seams.calls.length, 0);
});

check("a role the command does not take is refused", () => {
  const seams = makeSeams();
  const result = performHire(seams, { characterID: 90000001, role: "combat" });
  assert.strictEqual(result.statusCode, 400);
  assert.strictEqual(seams.calls.length, 0);
});

// ---- the order buttons issue the slash command, unchanged ----

check("an order becomes 'order <contract> <verb>'", () => {
  const seams = makeSeams();
  const result = performOrder(seams, {
    characterID: 90000001, contract: "#1", order: "follow",
  });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, true);
  assert.strictEqual(result.body.command, "/hireling order #1 follow");
  assert.deepStrictEqual(seams.calls, [
    { characterID: 90000001, argumentText: "order #1 follow" },
  ]);
});

check("an unknown order verb never reaches the command", () => {
  const seams = makeSeams();
  const result = performOrder(seams, {
    characterID: 90000001, contract: "#1", order: "selfdestruct",
  });
  assert.strictEqual(result.statusCode, 400);
  assert.strictEqual(seams.calls.length, 0);
});

check("a selector that would garble the command tokenizer is refused", () => {
  const seams = makeSeams();
  for (const contract of ["", "#1 mine", "a b", "x".repeat(80)]) {
    const result = performOrder(seams, {
      characterID: 90000001, contract, order: "follow",
    });
    assert.strictEqual(result.statusCode, 400, JSON.stringify(contract));
  }
  assert.strictEqual(seams.calls.length, 0);
});

check("an order for an offline character is refused with 409", () => {
  const seams = makeSeams();
  const result = performOrder(seams, {
    characterID: 90000002, contract: "#1", order: "follow",
  });
  assert.strictEqual(result.statusCode, 409);
  assert.strictEqual(seams.calls.length, 0);
});

// ---- the dismiss button frees a contract slot ----

check("a dismissal becomes 'dismiss <contract>'", () => {
  const seams = makeSeams();
  const result = performDismiss(seams, { characterID: 90000001, contract: "#2" });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, true);
  assert.strictEqual(result.body.command, "/hireling dismiss #2");
  assert.deepStrictEqual(seams.calls, [
    { characterID: 90000001, argumentText: "dismiss #2" },
  ]);
});

check("a dismissal selector is held to the same grammar as an order", () => {
  const seams = makeSeams();
  for (const contract of ["", "#1 mine", "a b", "x".repeat(80)]) {
    const result = performDismiss(seams, { characterID: 90000001, contract });
    assert.strictEqual(result.statusCode, 400, JSON.stringify(contract));
  }
  assert.strictEqual(seams.calls.length, 0);
});

check("a dismissal for an offline character is refused with 409", () => {
  const seams = makeSeams();
  const result = performDismiss(seams, { characterID: 90000002, contract: "#1" });
  assert.strictEqual(result.statusCode, 409);
  assert.strictEqual(seams.calls.length, 0);
});

check("a dismissal with no characterID never reaches the command", () => {
  const seams = makeSeams();
  assert.strictEqual(performDismiss(seams, { contract: "#1" }).statusCode, 400);
  assert.strictEqual(seams.calls.length, 0);
});

// A refusal is game state, not a protocol fault: cargo in transit blocks a
// stand-down, and the panel must show the server's wording rather than an error.
check("a refused dismissal is a 200 carrying the server's own message", () => {
  const seams = makeSeams();
  seams.command.executeIndustrialHirelingCommand = () => ({
    success: false,
    message: "That contract has reserved or in-transit cargo.",
  });
  const result = performDismiss(seams, { characterID: 90000001, contract: "#1" });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, false);
  assert.match(result.body.message, /in-transit cargo/);
});

// ---- the rat buttons issue the slash command, unchanged ----

check("a spawn becomes '/npc <amount> <pool>'", () => {
  const seams = makeSeams();
  const result = performSpawnRats(seams, {
    characterID: 90000001, poolID: "guristas", amount: 5, delivery: "beside",
  });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, true);
  assert.strictEqual(result.body.command, "/npc 5 guristas");
  assert.deepStrictEqual(seams.calls, [
    { characterID: 90000001, commandLine: "/npc 5 guristas" },
  ]);
});

check("the delivery picks the command, not an argument", () => {
  for (const [delivery, expected] of [
    ["beside", "/npc 3 angels"], ["warp", "/npcw 3 angels"], ["chase", "/wnpc 3 angels"],
  ]) {
    const seams = makeSeams();
    const result = performSpawnRats(seams, {
      characterID: 90000001, poolID: "angels", amount: 3, delivery,
    });
    assert.strictEqual(result.body.command, expected);
  }
});

check("each delivery holds its own cap", () => {
  const seams = makeSeams();
  // 50 beside you is allowed; 26 warped in is not, per the command's quoted limit.
  assert.strictEqual(performSpawnRats(seams, {
    characterID: 90000001, poolID: "guristas", amount: 50, delivery: "beside",
  }).statusCode, 200);
  assert.strictEqual(performSpawnRats(seams, {
    characterID: 90000001, poolID: "guristas", amount: 51, delivery: "beside",
  }).statusCode, 400);
  assert.strictEqual(performSpawnRats(seams, {
    characterID: 90000001, poolID: "guristas", amount: 26, delivery: "warp",
  }).statusCode, 400);
  assert.strictEqual(seams.calls.length, 1);
});

check("a pool this panel does not offer never reaches the command", () => {
  const seams = makeSeams();
  for (const poolID of ["", "concord_police", "guristas mine", "../etc", "x".repeat(80)]) {
    const result = performSpawnRats(seams, {
      characterID: 90000001, poolID, amount: 5, delivery: "beside",
    });
    assert.strictEqual(result.statusCode, 400, JSON.stringify(poolID));
  }
  assert.strictEqual(seams.calls.length, 0);
});

check("an empty pool is not offered, so its button is never drawn", () => {
  const seams = makeSeams();
  const angels = collectRatCatalog(seams).factions.find((f) => f.factionID === "angels");
  assert.ok(angels.grades.standard);
  assert.strictEqual(angels.grades.deadspace, undefined,
    "a pool with no authored entries would fail after the click");
  assert.strictEqual(performSpawnRats(seams, {
    characterID: 90000001, poolID: "angels_deadspace", amount: 5, delivery: "beside",
  }).statusCode, 400);
});

check("a spawn for an offline character is refused with 409", () => {
  const seams = makeSeams();
  const result = performSpawnRats(seams, {
    characterID: 90000002, poolID: "guristas", amount: 5, delivery: "beside",
  });
  assert.strictEqual(result.statusCode, 409);
  assert.strictEqual(seams.calls.length, 0);
});

check("a refusal keeps the command's own wording", () => {
  const seams = makeSeams();
  seams.chat.executeChatCommand = () => ({
    handled: true, message: "You must be in space before using /npc.",
  });
  const result = performSpawnRats(seams, {
    characterID: 90000001, poolID: "guristas", amount: 5, delivery: "beside",
  });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, false);
  assert.match(result.body.message, /^You must be in space/);
});

// executeChatCommand returns {handled, message} for every command it takes, so
// there is no success flag to read and the opening verb is the only signal.
check("success is read off the message, because that is all there is", () => {
  assert.strictEqual(ratCommandSucceeded("Spawned 5 hulls from Guristas: 5x Pithi."), true);
  assert.strictEqual(ratCommandSucceeded("Cleared 12 NPC controllers within 250 km."), true);
  for (const refusal of [
    "You must be in space before using /npc.",
    "NPC spawn failed: NPC_DEFINITION_INCOMPLETE.",
    "NPC profile or pool not found: guristas.",
    "NPC spawn count must be between 1 and 50.",
    "Usage: /npc [amount] [faction|profile|pool]",
    "",
  ]) {
    assert.strictEqual(ratCommandSucceeded(refusal), false, refusal);
  }
});

check("a clear is scoped to the grid or to the system, and nothing else", () => {
  const seams = makeSeams();
  assert.strictEqual(
    performClearRats(seams, { characterID: 90000001, scope: "grid" }).body.command,
    `/npcclear radius ${RAT_CLEAR_RADIUS_METERS} npc`);
  assert.strictEqual(
    performClearRats(seams, { characterID: 90000001, scope: "system" }).body.command,
    "/npcclear system npc");
  // Never "all": CONCORD is not this section's to remove.
  assert.strictEqual(performClearRats(seams, { characterID: 90000001, scope: "all" }).statusCode, 400);
  assert.strictEqual(performClearRats(seams, { characterID: 90000001, scope: "" }).statusCode, 400);
  assert.strictEqual(seams.calls.length, 2);
});

// EVE.js 0.12.9 made /npcclear async -- it clears controllers in chunks and
// yields between them -- and this route is the only panel button that sends it.
// Every other stub here answers synchronously, so nothing exercised the promise
// branch, and the panel spent the port reporting a refusal for a clear that had
// started: .success off an unsettled promise is undefined, which sent the
// wording fallback an empty message.
check("a clear whose handler answers asynchronously is still read as a success", async () => {
  const seams = makeSeams();
  seams.chat.executeChatCommand = () => Promise.resolve({
    handled: true, success: true, message: "Cleared 12 NPC controllers within 250 km.",
  });
  const result = await performClearRats(seams, { characterID: 90000001, scope: "grid" });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, true);
  assert.match(result.body.message, /^Cleared 12 NPC controllers/);
});

// The other half of the same contract: a synchronous handler must not be turned
// into a promise, because every other route here reads the result directly.
check("a synchronous handler still answers synchronously", () => {
  const seams = makeSeams();
  const result = performClearRats(seams, { characterID: 90000001, scope: "grid" });
  assert.strictEqual(typeof result.then, "undefined");
  assert.strictEqual(result.statusCode, 200);
});

check("a wreck clear is scoped to the grid or to the system, and nothing else", () => {
  const seams = makeSeams();
  assert.strictEqual(
    performClearWrecks(seams, { characterID: 90000001, scope: "grid" }).body.command,
    "/testclear");
  assert.strictEqual(
    performClearWrecks(seams, { characterID: 90000001, scope: "system" }).body.command,
    "/sysjunkclear");
  assert.strictEqual(performClearWrecks(seams, { characterID: 90000001, scope: "all" }).statusCode, 400);
  assert.strictEqual(performClearWrecks(seams, { characterID: 90000001, scope: "" }).statusCode, 400);
  assert.strictEqual(seams.calls.length, 2);
});

check("a wreck clear needs a logged-in character but no NPC catalog", () => {
  const seams = makeSeams();
  seams.npcData = null;
  // Unlike the rat routes, this one has nothing to do with spawn pools.
  assert.strictEqual(
    performClearWrecks(seams, { characterID: 90000001, scope: "grid" }).statusCode, 200);
  assert.strictEqual(
    performClearWrecks(seams, { characterID: 90000002, scope: "grid" }).statusCode, 409);

  const noChat = makeSeams();
  noChat.chat = null;
  assert.strictEqual(
    performClearWrecks(noChat, { characterID: 90000001, scope: "grid" }).statusCode, 400);
});

// ---- teleport ----
//
// The Fitting tab's one world-changing button: go and stand where the pilot you
// are looking at is standing. /solar owns every rule, so what these check is
// that the route hands it an unambiguous system and refuses before it gets
// there when it cannot.

check("a teleport goes through /solar, by system ID", () => {
  const seams = makeSeams();
  const result = performTeleport(seams, { characterID: 90000001, systemID: 30002659 });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.command, "/solar 30002659");
  assert.deepStrictEqual(seams.calls, [
    { characterID: 90000001, commandLine: "/solar 30002659" },
  ]);
});

check("a teleport with no system, or an unusable one, never reaches the command", () => {
  const seams = makeSeams();
  for (const systemID of [0, -30002659, "Perold", null, undefined]) {
    assert.strictEqual(
      performTeleport(seams, { characterID: 90000001, systemID }).statusCode, 400,
      String(systemID));
  }
  assert.strictEqual(performTeleport(seams, { systemID: 30002659 }).statusCode, 400);
  assert.strictEqual(seams.calls.length, 0);
});

check("a teleport for an offline character is refused with 409", () => {
  const seams = makeSeams();
  const result = performTeleport(seams, { characterID: 90000002, systemID: 30002659 });
  assert.strictEqual(result.statusCode, 409);
  assert.strictEqual(seams.calls.length, 0);

  const noChat = makeSeams();
  noChat.chat = null;
  assert.strictEqual(
    performTeleport(noChat, { characterID: 90000001, systemID: 30002659 }).statusCode, 400);
});

check("a refused jump keeps /solar's own wording, and is not drawn as a success", () => {
  const seams = makeSeams();
  seams.chat.executeChatCommand = () => ({
    handled: true, message: "Solar system not found: 30002659.",
  });
  const result = performTeleport(seams, { characterID: 90000001, systemID: 30002659 });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, false);
  assert.match(result.body.message, /^Solar system not found/);
});

check("a jump's success is read off /solar's opening verb, like a spawn's", () => {
  assert.strictEqual(
    teleportCommandSucceeded("Teleported to Perold (30002659) near station Perold V."), true);
  assert.strictEqual(teleportCommandSucceeded("Teleported to Jita (30000142)."), true);
  for (const refusal of [
    "Usage: /solar <system name>",
    "Select a character before using /solar.",
    "Solar system not found: 30002659.",
    "Solar system name is ambiguous: Oto.",
    "Active ship not found for this character.",
    "Solar-system jump failed.",
    "A solar-system jump is already in progress for this character.",
    // The one a rat spawn would have called a success.
    "Spawned 5 hulls from Guristas: 5x Pithi.",
    "",
  ]) {
    assert.strictEqual(teleportCommandSucceeded(refusal), false, refusal);
  }
});

check("rats degrade to an off switch when the tree has no NPC data", () => {
  const seams = makeSeams();
  seams.npcData = null;
  const catalog = collectRatCatalog(seams);
  assert.strictEqual(catalog.available, false);
  assert.ok(catalog.reason);
  assert.deepStrictEqual(catalog.factions, []);
  // And the routes refuse rather than throwing at the missing seam.
  assert.strictEqual(performSpawnRats(seams, {
    characterID: 90000001, poolID: "guristas", amount: 5, delivery: "beside",
  }).statusCode, 400);
  assert.strictEqual(performClearRats(seams, { characterID: 90000001, scope: "grid" }).statusCode, 400);

  const noChat = makeSeams();
  noChat.chat = null;
  assert.strictEqual(collectRatCatalog(noChat).available, false);
});

// listNpcSpawnPools() clones the whole table, and /context is polled every five
// seconds for twenty pool IDs out of it.
check("the pool table is read once a minute, not once a poll", () => {
  const seams = makeSeams();
  let reads = 0;
  seams.npcData.listNpcSpawnPools = () => { reads += 1; return SPAWN_POOLS; };
  const at = 1_700_000_000_000;
  collectRatCatalog(seams, at);
  collectRatCatalog(seams, at + 59_000);
  assert.strictEqual(reads, 1);
  collectRatCatalog(seams, at + 61_000);
  assert.strictEqual(reads, 2);
  // Cached per seams object, so nothing leaks between servers -- or tests.
  collectRatCatalog(makeSeams(), at);
  assert.strictEqual(reads, 2);
});

check("a pool read that throws is reported, not raised", () => {
  const seams = makeSeams();
  seams.npcData.listNpcSpawnPools = () => { throw new Error("static tables unavailable"); };
  const catalog = collectRatCatalog(seams);
  assert.strictEqual(catalog.available, false);
  assert.match(catalog.reason, /static tables unavailable/);
});

check("the rat catalog rides along on the context the buttons already poll", () => {
  const context = buildContext(makeSeams(), 1_700_000_000_000);
  assert.strictEqual(context.rats.available, true);
  const guristas = context.rats.factions.find((f) => f.factionID === "guristas");
  assert.strictEqual(guristas.grades.officer.poolID, "guristas_officer");
  assert.strictEqual(guristas.grades.standard.entryCount, 82);
  // Only what this tree actually has: no Serpentis pools in the stub.
  assert.deepStrictEqual(context.rats.factions.map((f) => f.factionID), ["guristas", "angels"]);
  assert.deepStrictEqual(
    context.rats.deliveries.map((d) => d.command), ["npc", "npcw", "wnpc"]);
  assert.strictEqual(RAT_DELIVERIES.find((d) => d.deliveryID === "beside").maxAmount, 50);
});

// ---- the context the buttons are drawn from ----

check("the catalog carries pricing, bands and a hull tally", () => {
  const context = buildContext(makeSeams(), 1_700_000_000_000);
  const venture = context.catalog.find((entry) => entry.crewTypeID === "venture_crew");
  assert.strictEqual(venture.pricing.upfrontISK, 7.5e6);
  assert.deepStrictEqual(venture.allowedSecurityClasses, ["highsec", "lowsec", "nullsec"]);
  assert.deepStrictEqual(venture.hulls, [
    { shipTypeName: "Venture", role: "miner", count: 3 },
    { shipTypeName: "Miasmos", role: "hauler", count: 1 },
  ]);
  const rorqual = context.catalog.find((entry) => entry.crewTypeID.startsWith("rorqual"));
  assert.ok(!rorqual.allowedSecurityClasses.includes("highsec"));
});

check("a docked pilot reports its band, station and remaining allowance", () => {
  const [pilot] = collectPilots(makeSeams(), Date.now());
  assert.strictEqual(pilot.characterID, 90000001);
  assert.strictEqual(pilot.docked, true);
  assert.strictEqual(pilot.dockedLocationID, 60003760);
  assert.strictEqual(pilot.systemName, "Jita");
  assert.strictEqual(pilot.securityBand, "highsec");
  // Two contracts came back, but only the active one counts against the cap.
  assert.strictEqual(pilot.activeContracts, 1);
  assert.strictEqual(pilot.maxActiveContracts, 2);
  assert.strictEqual(pilot.atContractLimit, false);
});

check("an undocked pilot has no band, so no tier claims to be legal", () => {
  const seams = makeSeams();
  seams.sessionRegistry.getSessions = () => [makeSession({ docked: false })];
  const [pilot] = collectPilots(seams, Date.now());
  assert.strictEqual(pilot.docked, false);
  assert.strictEqual(pilot.dockedLocationID, 0);
  assert.strictEqual(pilot.securityBand, null);
});

check("the contract limit is reported as reached, not merely counted", () => {
  const seams = makeSeams();
  seams.contracts.getDefaultContractService = () => ({
    getMiningCrewFeatureState: () => ({ crewModeEnabled: true }),
    listForCharacter: () => ({
      success: true,
      data: { contracts: [{ state: "active" }, { state: "paused" }] },
    }),
  });
  const [pilot] = collectPilots(seams, Date.now());
  assert.strictEqual(pilot.activeContracts, 2);
  assert.strictEqual(pilot.atContractLimit, true);
});

check("a contract read that fails still lists the pilot", () => {
  const seams = makeSeams();
  seams.contracts.getDefaultContractService = () => ({
    listForCharacter: () => { throw new Error("store unavailable"); },
  });
  const [pilot] = collectPilots(seams, Date.now());
  assert.strictEqual(pilot.characterID, 90000001);
  assert.strictEqual(pilot.activeContracts, 0);
});

check("one session per character, however many transports it has", () => {
  const seams = makeSeams();
  seams.sessionRegistry.getSessions = () => [
    makeSession({ docked: true }),
    makeSession({ docked: true }),
    makeSession({ characterID: 90000009, characterName: "Aardvark", docked: false }),
  ];
  const pilots = collectPilots(seams, Date.now());
  assert.strictEqual(pilots.length, 2);
  // Sorted by name, so the chooser does not reshuffle between polls.
  assert.deepStrictEqual(pilots.map((p) => p.characterName), ["Aardvark", "Test Pilot"]);
});

check("legacy hiring is only off when crew mode is on and it is explicitly false", () => {
  const both = buildContext(makeSeams());
  assert.strictEqual(both.crewModeEnabled, true);
  assert.strictEqual(both.legacyHiringEnabled, true);

  const seams = makeSeams();
  seams.config.industrialMiningCrewsLegacyHiringEnabled = false;
  assert.strictEqual(buildContext(seams).legacyHiringEnabled, false);

  const crewsOff = makeSeams();
  crewsOff.config.industrialMiningCrewsLegacyHiringEnabled = false;
  crewsOff.contracts.getDefaultContractService = () => ({
    getMiningCrewFeatureState: () => ({ crewModeEnabled: false }),
    listForCharacter: () => ({ success: true, data: { contracts: [] } }),
  });
  const context = buildContext(crewsOff);
  assert.strictEqual(context.crewModeEnabled, false);
  assert.strictEqual(context.legacyHiringEnabled, true);
});

check("the switched-off state is reported, not hidden", () => {
  const seams = makeSeams();
  seams.config.industrialHirelingsEnabled = false;
  assert.strictEqual(buildContext(seams).hirelingsEnabled, false);
});

// ---- wiring ----

check("the port defaults clear of the panel and everything in RUNNING.md", () => {
  const previous = process.env.EVEJS_LU_MONITOR_BRIDGE_PORT;
  delete process.env.EVEJS_LU_MONITOR_BRIDGE_PORT;
  assert.strictEqual(resolvePort(), 26051);
  process.env.EVEJS_LU_MONITOR_BRIDGE_PORT = "26999";
  assert.strictEqual(resolvePort(), 26999);
  process.env.EVEJS_LU_MONITOR_BRIDGE_PORT = "nonsense";
  assert.strictEqual(resolvePort(), 26051);
  if (previous === undefined) delete process.env.EVEJS_LU_MONITOR_BRIDGE_PORT;
  else process.env.EVEJS_LU_MONITOR_BRIDGE_PORT = previous;
});

check("the loader contract is intact", () => {
  assert.strictEqual(service.enabled, true);
  assert.strictEqual(service.serviceName, "luMonitorBridge");
  assert.strictEqual(typeof service.exec, "function");
});

check("EVEJS_LU_MONITOR_BRIDGE=0 stops exec before it binds anything", () => {
  const previous = process.env.EVEJS_LU_MONITOR_BRIDGE;
  process.env.EVEJS_LU_MONITOR_BRIDGE = "0";
  assert.strictEqual(service.exec(), null);
  if (previous === undefined) delete process.env.EVEJS_LU_MONITOR_BRIDGE;
  else process.env.EVEJS_LU_MONITOR_BRIDGE = previous;
});

// ---- the handshake is somebody's lifeline ----

check("the handshake path is redirectable, and this run is redirected", () => {
  assert.strictEqual(handshakePath(), SCRATCH_HANDSHAKE);
  assert.notStrictEqual(handshakePath(), DEFAULT_HANDSHAKE_PATH);
  assert.ok(DEFAULT_HANDSHAKE_PATH.endsWith(path.join("_local", "luMonitor", "bridge.json")));
});

check("a handshake naming a live process is left alone", () => {
  // Our own pid is deliberately not protected: a restarting server has to be
  // able to replace its own file.
  fs.writeFileSync(SCRATCH_HANDSHAKE, JSON.stringify({ pid: process.pid, token: "x" }));
  assert.strictEqual(handshakeBelongsToAnotherLiveProcess(), false);
  assert.strictEqual(removeHandshake({ onlyIfOurs: true }), true);
  assert.strictEqual(fs.existsSync(SCRATCH_HANDSHAKE), false);

  // process.ppid is another live process, and standing in for a running server.
  fs.writeFileSync(SCRATCH_HANDSHAKE, JSON.stringify({ pid: process.ppid, token: "x" }));
  assert.strictEqual(handshakeBelongsToAnotherLiveProcess(), true);
  assert.strictEqual(removeHandshake({ onlyIfOurs: true }), false);
  assert.strictEqual(fs.existsSync(SCRATCH_HANDSHAKE), true,
    "a live server's handshake must survive somebody else's exec()");
});

check("a handshake from a dead process is cleared", () => {
  // A pid this high is not in use; if it somehow were, the test would fail
  // loudly rather than silently pass.
  fs.writeFileSync(SCRATCH_HANDSHAKE, JSON.stringify({ pid: 0x7ffffff0, token: "x" }));
  assert.strictEqual(handshakeBelongsToAnotherLiveProcess(), false);
  assert.strictEqual(removeHandshake({ onlyIfOurs: true }), true);
  assert.strictEqual(fs.existsSync(SCRATCH_HANDSHAKE), false);
});

check("an unlinking exec() cannot reach the real path from these tests", () => {
  const realPathBefore = fs.existsSync(DEFAULT_HANDSHAKE_PATH);
  const previous = process.env.EVEJS_LU_MONITOR_BRIDGE;
  process.env.EVEJS_LU_MONITOR_BRIDGE = "0";
  service.exec();
  if (previous === undefined) delete process.env.EVEJS_LU_MONITOR_BRIDGE;
  else process.env.EVEJS_LU_MONITOR_BRIDGE = previous;
  assert.strictEqual(fs.existsSync(DEFAULT_HANDSHAKE_PATH), realPathBefore,
    "running these tests must not change the tree's own handshake either way");
});

// ---- fits ----

check("a fit read names every module and puts it in the right slot family", () => {
  const seams = makeSeams();
  const result = collectFits(seams, 90000001);
  assert.strictEqual(result.available, true);
  assert.strictEqual(result.inSpace, true);
  assert.strictEqual(result.ship.typeName, "Rifter");
  assert.strictEqual(result.ship.moduleCount, 4);
  assert.deepStrictEqual(
    result.ship.slots.high.map((slot) => slot.typeName),
    ["200mm AutoCannon II", "200mm AutoCannon II"],
  );
  assert.strictEqual(result.ship.slots.med[0].typeName, "Warp Scrambler II");
  assert.strictEqual(result.ship.slots.low[0].typeName, "Damage Control II");
});

check("a loaded charge rides its own module rather than taking a slot", () => {
  const seams = makeSeams();
  const gun = collectFits(seams, 90000001).ship.slots.high[0];
  assert.strictEqual(gun.chargeName, "Fusion S");
  assert.strictEqual(gun.chargeQuantity, 200);
});

check("an offline module is reported offline", () => {
  const seams = makeSeams();
  const ship = collectFits(seams, 90000001).ship;
  assert.strictEqual(ship.slots.high[0].online, true);
  assert.strictEqual(ship.slots.low[0].online, false);
});

check("empty slots are the hull's count less what is in it", () => {
  const seams = makeSeams();
  const ship = collectFits(seams, 90000001).ship;
  // 4 high slots, 2 guns; 3 mid, 1 point; 3 low, 1 damage control; 3 rigs, none.
  assert.deepStrictEqual(
    [ship.emptySlots.high, ship.emptySlots.med, ship.emptySlots.low, ship.emptySlots.rig],
    [2, 2, 2, 3],
  );
});

check("a native NPC's fit comes from the NPC engine, not the game store", () => {
  // The rat has no inventory rows at all -- listFittedItemsForLocation would
  // answer with nothing -- so this proves the second source is the one used.
  const seams = makeSeams();
  const target = collectFits(seams, 90000001).targets[0];
  assert.strictEqual(target.nativeNpc, true);
  assert.strictEqual(target.npc, true);
  assert.strictEqual(target.slots.high[0].typeName, "Light Missile Launcher I");
  assert.strictEqual(target.slots.high[0].chargeName, "Fusion S");
});

check("a target's distance is surface to surface", () => {
  const seams = makeSeams();
  // 10,050 m between centres, less a 30 m and a 20 m radius.
  assert.strictEqual(collectFits(seams, 90000001).targets[0].distanceMeters, 10_000);
  assert.strictEqual(collectFits(seams, 90000001).ship.distanceMeters, 0);
});

check("a lock whose entity has already gone is dropped, not drawn", () => {
  const seams = makeSeams({
    space: {
      getTargets: () => [2002, 3003],
      getSceneForSession: () => ({
        getShipEntityForSession: () => FIT_SHIP_ENTITY,
        getEntityByID: (id) => (Number(id) === 2002 ? FIT_TARGET_ENTITY : null),
      }),
    },
  });
  assert.strictEqual(collectFits(seams, 90000001).targets.length, 1);
});

check("a docked character has no fit to read, and is told why", () => {
  const seams = makeSeams({
    space: {
      getTargets: () => [],
      getSceneForSession: () => null,
    },
  });
  const result = collectFits(seams, 90000001);
  assert.strictEqual(result.available, true);
  assert.strictEqual(result.inSpace, false);
  assert.match(result.reason, /not in space/);
});

check("a tree with no space runtime turns the fit card off rather than failing", () => {
  const seams = makeSeams({ space: null });
  const result = collectFits(seams, 90000001);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.available, false);
  assert.deepStrictEqual(result.targets, []);
});

// ---- the fitting view: cargo ----
// The three claims worth pinning: a hold's capacity comes off the fitted
// attribute map rather than the hull's own, a hull with no inventory says so
// instead of reporting an empty hold, and a hold the hull does not have is left
// out rather than shown at zero.

check("holds are listed general cargo first, then the specials, then drones", () => {
  const keys = listHoldDefinitions(makeSeams()).map((hold) => hold.key);
  assert.strictEqual(keys[0], "cargo");
  assert.deepStrictEqual(keys.slice(-2), ["drone", "fleet"]);
  assert.ok(keys.includes("generalMining"), "the special holds sit between the two");
});

check("every hold the real registry defines has a name a person would read", () => {
  // Against the real registry, not the stub: a hold added there later would
  // otherwise print its bare key on the card, which is the kind of thing that
  // ships because nobody flies the hull that has it.
  let registry;
  try {
    registry = require(path.join(
      __dirname, "..", "..", "server", "src", "services", "inventory",
      "specialShipHoldRegistry",
    )).SPECIAL_SHIP_HOLD_DEFINITIONS;
  } catch (_error) {
    return; // a stock tree without the registry has no holds to name
  }
  const listed = listHoldDefinitions({
    specialShipHolds: { SPECIAL_SHIP_HOLD_DEFINITIONS: registry },
  });
  assert.ok(listed.length >= registry.length, "every registry hold is listed");
  for (const hold of listed) {
    const label = holdLabel(hold.key);
    assert.notStrictEqual(label, hold.key, `hold "${hold.key}" has no label`);
    assert.match(label, /^[A-Z][a-z]/u, `hold "${hold.key}" reads as a key, not a name`);
  }
});

check("a hold's capacity is the fitted one, not the hull's", () => {
  // The stub's fitted map says 850 m3 where the bare hull type says 140. A
  // Miasmos with expanders is the real case; getting this backwards is how the
  // panel would under-report every hauler in the cluster.
  const seams = makeSeams();
  const detail = collectFitDetail(seams, { characterID: 90000001 });
  const cargo = detail.ship.cargo;
  assert.strictEqual(cargo.available, true);
  assert.strictEqual(cargo.capacitySource, "fitted");
  const hold = cargo.holds.find((entry) => entry.key === "cargo");
  assert.strictEqual(hold.capacityM3, 850);
  assert.deepStrictEqual(hold.items.map((item) => item.typeName), ["Fusion S"]);
  // 200 rounds at 0.0125 m3 each.
  assert.strictEqual(hold.usedM3, 2.5);
});

check("a hull with no ship item falls back to catalogue capacity and says so", () => {
  const seams = makeSeams();
  seams.itemStore.findShipItemById = () => null;
  const cargo = collectFitDetail(seams, { characterID: 90000001 }).ship.cargo;
  assert.strictEqual(cargo.capacitySource, "hull");
  assert.strictEqual(cargo.holds.find((entry) => entry.key === "cargo").capacityM3, 140);
});

check("a hold this hull does not have is left out rather than shown at zero", () => {
  const cargo = collectFitDetail(makeSeams(), { characterID: 90000001 }).ship.cargo;
  assert.ok(!cargo.holds.some((hold) => hold.key === "generalMining"),
    "a frigate has no ore hold, and an ore hold at 0 m3 would read as an empty one");
  assert.ok(cargo.holds.some((hold) => hold.key === "cargo"),
    "general cargo is the one hold that reads as empty rather than as absent");
});

check("a native NPC has no cargo to read, and that is not an empty hold", () => {
  const seams = makeSeams();
  const detail = collectFitDetail(seams, { characterID: 90000001, entityID: 2002 });
  assert.strictEqual(detail.ship.cargo.available, false);
  assert.match(detail.ship.cargo.reason, /no inventory/);
  assert.deepStrictEqual(detail.ship.cargo.holds, []);
});

// ---- the fitting view: addressing one ship ----

check("no entityID means your own ship", () => {
  const detail = collectFitDetail(makeSeams(), { characterID: 90000001 });
  assert.strictEqual(detail.ship.entityID, 1001);
  assert.strictEqual(detail.ship.mine, true);
});

check("a ship you have not locked is refused, not shown", () => {
  // The same line /fit draws. This route is the one to gate if the panel is
  // ever handed to players, so it must not be the loose one.
  const detail = collectFitDetail(makeSeams(), { characterID: 90000001, entityID: 4004 });
  assert.strictEqual(detail.ship, null);
  assert.match(detail.reason, /not locked/);
});

check("neither address given is a bad request rather than a blank ship", () => {
  const detail = collectFitDetail(makeSeams(), {});
  assert.strictEqual(detail.ok, false);
  assert.match(detail.reason, /actorID or a characterID/);
});

// ---- the fitting view: virtual pilots ----

check("a virtual pilot's fit is its doctrine's, slotted and charged", () => {
  const seams = makeSeams();
  const detail = collectFitDetail(seams, { actorID: "actor-1" });
  assert.strictEqual(detail.available, true);
  const ship = detail.ship;
  assert.strictEqual(ship.virtual, true);
  // Named, not left as an ID: this route is the only one that knows which
  // system the pilot is in, and the card's header prints it.
  assert.strictEqual(ship.systemName, "Jita");
  assert.strictEqual(ship.typeName, "Rifter");
  assert.strictEqual(ship.loadoutID, "small_autocannon_frigate");
  assert.deepStrictEqual(
    ship.slots.high.map((slot) => slot.typeName),
    ["200mm AutoCannon II", "200mm AutoCannon II"],
  );
  // The loadout lists its charges flat; which gun each belongs in is inferred
  // through the same compatibility check a player's drag would go through.
  assert.strictEqual(ship.slots.high[0].chargeName, "Fusion S");
  assert.strictEqual(ship.slots.low[0].chargeTypeID, 0,
    "a damage control accepts no charge and must not be given one");
});

check("a virtual module has no damage and no offline state, because it has none", () => {
  const ship = collectFitDetail(makeSeams(), { actorID: "actor-1" }).ship;
  assert.ok(ship.slots.high.every((slot) => slot.online === true && slot.damage === 0));
  assert.match(ship.fitNote, /would materialise/);
});

check("a materialized pilot takes the live path and gets the true fit", () => {
  // The one case where the two answers differ. The doctrine would say two
  // autocannons and no damage; the entity says four modules, one of them
  // offline. The entity has to win.
  const seams = makeSeams();
  seams.livingUniverse.inspect.getActorByID = () => ({
    actorID: "actor-live", shipTypeID: 587, profileID: "profile-1",
    liveEntityID: 1001, currentSystemID: 30000142, flightID: "flight-live",
  });
  seams.livingUniverse.inspect.getFlightForActor = () => ({
    flightID: "flight-live", currentSystemID: 30000142, materialized: true,
  });
  const ship = collectFitDetail(seams, { actorID: "actor-live" }).ship;
  assert.strictEqual(ship.virtual, false);
  assert.strictEqual(ship.moduleCount, 4);
  assert.strictEqual(ship.slots.low[0].online, false);
});

check("a doctrine that cannot be fitted names the error rather than blanking", () => {
  const seams = makeSeams();
  seams.fittedShipProfile.buildFittedItems = () => {
    throw new Error("no free slot for module type 484 on hull 587");
  };
  const ship = collectFitDetail(seams, { actorID: "actor-1" }).ship;
  assert.match(ship.fitError, /no free slot/);
  assert.strictEqual(ship.moduleCount, 0);
});

check("an actorID from an older population reads as unknown, not as an error", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.getActorByID = () => null;
  const detail = collectFitDetail(seams, { actorID: "gone" });
  assert.strictEqual(detail.ok, true);
  assert.strictEqual(detail.ship, null);
  assert.match(detail.reason, /No pilot with that id/);
});

// ---- the fitting view: virtual cargo ----

check("a hauler mid-job shows its manifest", () => {
  const ship = collectFitDetail(makeSeams(), { actorID: "actor-1" }).ship;
  const hold = ship.cargo.holds.find((entry) => entry.key === "cargo");
  assert.deepStrictEqual(hold.items.map((item) => item.typeName), ["Fusion S"]);
  assert.strictEqual(hold.capacityM3, 850);
  assert.strictEqual(ship.cargo.reason, null);
});

check("a virtual hauler shows fleet-hangar cargo separately from its cargo remainder", () => {
  const seams = makeSeams();
  const fitted = seams.fittedShipProfile.resolveActorFittedProfile();
  seams.fittedShipProfile.resolveActorFittedProfile = () => ({ ...fitted, fleetHangarM3: 62500 });
  seams.livingEconomy.getActorCargo = () => [
    { typeID: 209, quantity: 200, singleton: false, flagID: 155, hold: "fleetHangar" },
    { typeID: 209, quantity: 20, singleton: false, flagID: 5, hold: "cargo" },
  ];
  const cargo = collectFitDetail(seams, { actorID: "actor-1" }).ship.cargo;
  assert.deepStrictEqual(cargo.holds.find(hold => hold.flagID === 155).items.map(row => row.quantity), [200]);
  assert.deepStrictEqual(cargo.holds.find(hold => hold.flagID === 5).items.map(row => row.quantity), [20]);
  assert.strictEqual(cargo.holds.find(hold => hold.flagID === 155).label, "Fleet hangar");
});

check("a virtual hauler puts legally held freight in its named special hold", () => {
  const seams = makeSeams();
  seams.livingEconomy.getActorCargo = () => [
    { typeID: 209, quantity: 40, singleton: false, flagID: 134, hold: "generalMining" },
  ];
  const cargo = collectFitDetail(seams, { actorID: "actor-1" }).ship.cargo;
  assert.deepStrictEqual(cargo.holds.find(hold => hold.flagID === 134).items.map(row => row.quantity), [40]);
  assert.deepStrictEqual(cargo.holds.find(hold => hold.flagID === 5).items, []);
});

check("a pilot with no job says 'no manifest' rather than showing an empty hold", () => {
  const seams = makeSeams();
  seams.livingEconomy.getActorCargo = () => [];
  const cargo = collectFitDetail(seams, { actorID: "actor-1" }).ship.cargo;
  assert.match(cargo.reason, /no manifest/);
  // The hold is still listed, because the hull really does have one; what is
  // absent is any record of what is in it.
  assert.ok(cargo.holds.some((hold) => hold.key === "cargo"));
});

check("an escort beside a loaded hauler carries nothing of its own", () => {
  // The reported shape: a frontier convoy's manifest was a whole packaged
  // Maller, and the panel drew it in the cargo hold of each of the convoy's two
  // escort cruisers -- ten thousand cubic metres in a hold that holds four
  // hundred. The manifest is asked for per pilot now, so the ledger is what
  // decides, and this pins that the actor is the thing being asked about.
  const seams = makeSeams();
  seams.livingEconomy.getActorCargo = (actor) => (
    String(actor && actor.role) === "hauler"
      ? [{ typeID: 209, quantity: 200, singleton: false }]
      : []
  );
  const escort = { ...VIRTUAL_ACTOR, role: "escort" };
  seams.livingUniverse.inspect.getActorByID = () => escort;
  const cargo = collectFitDetail(seams, { actorID: "actor-1" }).ship.cargo;
  assert.match(cargo.reason, /no manifest/);
  assert.deepStrictEqual(
    cargo.holds.find((hold) => hold.key === "cargo").items, [],
  );
  // And the row-level pip agrees with the card, so a filtered list cannot
  // count one convoy's freight three times.
  assert.strictEqual(pilotCarriesCargo(seams, escort, VIRTUAL_FLIGHT), false);
  assert.strictEqual(
    pilotCarriesCargo(seams, { ...VIRTUAL_ACTOR, role: "hauler" }, VIRTUAL_FLIGHT), true,
  );
});

check("a miner's ore hold comes off its own mining hold, not the freight ledger", () => {
  const seams = makeSeams();
  seams.livingEconomy.getActorCargo = () => [];
  seams.livingUniverse.machines.getActorMiningHold = () => [{ typeID: 209, quantity: 40 }];
  const cargo = collectFitDetail(seams, { actorID: "actor-1" }).ship.cargo;
  const ore = cargo.holds.find((hold) => hold.key === "generalMining");
  assert.deepStrictEqual(ore.items.map((item) => item.typeName), ["Fusion S"]);
  assert.strictEqual(cargo.reason, null);
});

// ---- the fitting view: the cluster's pilots ----

check("the pilot list carries enough to draw a row without a second call", () => {
  const result = collectUniversePilots(makeSeams(), {});
  assert.strictEqual(result.available, true);
  const pilot = result.pilots[0];
  assert.strictEqual(pilot.actorID, "actor-1");
  assert.strictEqual(pilot.name, "Aidonis Kaminen");
  assert.strictEqual(pilot.shipTypeID, 587);
  assert.strictEqual(pilot.systemName, "Jita");
  assert.strictEqual(pilot.materialized, false);
  // The three the picker groups and filters on. The hull's group is an SDE read
  // and the job is the flight's, so neither is on the actor row itself.
  assert.strictEqual(pilot.shipGroupName, "Frigate");
  assert.strictEqual(pilot.assignment, "raiding");
  assert.strictEqual(pilot.role, "raider");
});

check("the picker's filters go to the runtime, not to what came back", () => {
  // The cap is the runtime's, so filtering here would report "no miners"
  // whenever the first hundred pilots it returned happened to be haulers.
  const seams = makeSeams();
  let asked = null;
  seams.livingUniverse.inspect.listPilots = (options) => {
    asked = options;
    return { pilots: [], scanned: 1, matched: 0, facets: { roles: [], corporations: [], hullGroups: [] } };
  };
  collectUniversePilots(seams, {
    text: "aidonis", systemID: 30000142, limit: 80,
    role: "miner", corporation: "Deep Core Mining", hullGroup: "Cruiser", presence: "virtual",
  });
  assert.strictEqual(asked.role, "miner");
  assert.strictEqual(asked.corporation, "Deep Core Mining");
  assert.strictEqual(asked.hullGroup, "Cruiser");
  assert.strictEqual(asked.presence, "virtual");
  assert.strictEqual(asked.text, "aidonis");
  // The hull's group is the one filter the runtime cannot resolve on its own:
  // it has no SDE dependency and this file does, so the resolver is handed in.
  assert.strictEqual(asked.describeHullGroup(587), "Frigate");
  assert.strictEqual(asked.describeHullGroup(999999), null);
});

check("the dropdowns' options come back with the list, and default to empty", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.listPilots = () => ({
    pilots: [], scanned: 1, matched: 0,
    facets: { roles: ["hauler", "miner"], corporations: ["Sarum"], hullGroups: ["Frigate"] },
  });
  assert.deepStrictEqual(collectUniversePilots(seams, {}).facets.roles, ["hauler", "miner"]);

  // An older runtime that does not report them leaves the page drawing empty
  // dropdowns rather than throwing on `facets.roles`.
  seams.livingUniverse.inspect.listPilots = () => ({ pilots: [], scanned: 0, matched: 0 });
  assert.deepStrictEqual(collectUniversePilots(seams, {}).facets,
    { roles: [], corporations: [], hullGroups: [] });
});

// ---- the fitting view: who is flying it ----

check("the detail card gets the pilot's job and where it ends, not just the hull", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.resolveFlightDestination = () => ({
    systemID: 30002659, stationID: 60004588, arrived: false,
  });
  const ship = collectFitDetail(seams, { actorID: "actor-1" }).ship;
  assert.strictEqual(ship.assignment, "raiding");
  assert.strictEqual(ship.destinationSystemName, "Perold");
  assert.strictEqual(ship.destinationArrived, false);
  assert.strictEqual(ship.corporationName, "Guristas Production");
  assert.strictEqual(ship.virtual, true);
  assert.strictEqual(ship.materialized, false);
  assert.strictEqual(ship.shipLabel, "Guristas Production Raider");
});

check("a pilot with no route has no destination rather than the system it sits in", () => {
  // A roamer, or a flight between assignments. Naming the current system here
  // would have the card claim the pilot is on its way to where it already is.
  const ship = collectFitDetail(makeSeams(), { actorID: "actor-1" }).ship;
  assert.strictEqual(ship.destinationSystemID, 0);
  assert.strictEqual(ship.destinationSystemName, null);
  // Empty rather than absent: the map draws a line from this and would have to
  // guard an undefined on every roamer in the cluster.
  assert.deepStrictEqual(ship.routeSystemIDs, []);
});

check("the run itself comes back, so the map can draw the line and not just the ends", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.resolveFlightDestination = () => ({
    systemID: 30002659,
    stationID: 60004588,
    arrived: false,
    systemIDs: [30000142, 30000144, 30002659],
  });
  const ship = collectFitDetail(seams, { actorID: "actor-1" }).ship;
  assert.deepStrictEqual(ship.routeSystemIDs, [30000142, 30000144, 30002659]);
  // The last waypoint and the destination are the same system, because the
  // runtime turns the run to face the way the flight is going before handing it
  // over. A map that had to re-derive that would need `direction`, which is not
  // on this side of the seam.
  assert.strictEqual(ship.routeSystemIDs.at(-1), ship.destinationSystemID);
});

check("a pilot names its corporation's id and the system it is based in", () => {
  // Three systems, and they are three different questions: where the pilot is,
  // where it is heading, and where it goes back to. The map rings all three.
  const seams = makeSeams();
  seams.livingUniverse.inspect.getFlightForActor = () => ({
    ...VIRTUAL_FLIGHT, homeCorporationID: 1000127, homeSystemID: 30002659,
    homeSystemName: "Perold",
  });
  const ship = collectFitDetail(seams, { actorID: "actor-1" }).ship;
  assert.strictEqual(ship.corporationID, 1000127);
  assert.strictEqual(ship.homeSystemID, 30002659);
  assert.strictEqual(ship.homeSystemName, "Perold");

  // A flight with neither falls back to the actor's own copy, and reports zero
  // rather than guessing at the system it happens to be in.
  const bare = collectFitDetail(makeSeams(), { actorID: "actor-1" }).ship;
  assert.strictEqual(bare.homeSystemID, 0);
});

// ---- where a filtered population is standing ----

check("no filter highlights nothing, rather than every system in the cluster", () => {
  // "Show me everywhere" is not a highlight, and walking the population to
  // decide that would be a walk per poll for no answer.
  const result = collectPilotSystems(makeSeams(), {});
  assert.strictEqual(result.available, true);
  assert.deepStrictEqual(result.systems, []);
  assert.strictEqual(result.matched, 0);
  assert.strictEqual(result.corporation, null);
});

check("a corporation's systems are tallied off the whole matched set, busiest first", () => {
  const seams = makeSeams();
  const flightIn = (systemID, homeSystemID) => ({
    ...VIRTUAL_FLIGHT, homeCorporationID: 1000127, homeSystemID,
  });
  let asked = null;
  seams.livingUniverse.inspect.listPilots = (query) => {
    asked = query;
    return {
      scanned: 4, matched: 4,
      pilots: [
        { actor: VIRTUAL_ACTOR, flight: flightIn(30000142, 30000142), systemID: 30000142 },
        { actor: VIRTUAL_ACTOR, flight: flightIn(30002659, 30000142), systemID: 30002659 },
        { actor: VIRTUAL_ACTOR, flight: flightIn(30002659, 30000142), systemID: 30002659 },
        { actor: VIRTUAL_ACTOR, flight: flightIn(30002659, 30002659), systemID: 30002659 },
      ],
    };
  };
  seams.corporations = {
    getCorporationPublicInfo: (corporationID) => (Number(corporationID) === 1000127
      ? { corporationID: 1000127, corporationName: "Guristas Production", solarSystemID: 30000142, stationID: 60003760 }
      : null),
  };

  const result = collectPilotSystems(seams, { corporation: "Guristas Production" });
  // The whole matched set, not a screenful of it: a capped walk is the bug this
  // route exists to avoid. An old runtime is walked by paging from zero rather
  // than by asking for one enormous page, because `listPilots` clamps its own
  // page and a large number came back silently truncated.
  assert.strictEqual(asked.offset, 0);
  assert.ok(asked.limit >= 4, "the fallback walk asked for less than the matched set");
  assert.strictEqual(asked.corporation, "Guristas Production");
  // Every one of these is `in_space_virtual` per the stub, so the split is all
  // on one side -- which is the point: the halves are quoted against the total
  // and have to agree with it.
  assert.deepStrictEqual(result.systems, [
    { systemID: 30002659, pilots: 3, inSpace: 3, materialized: 0, docked: 0 },
    { systemID: 30000142, pilots: 1, inSpace: 1, materialized: 0, docked: 0 },
  ]);
  // Where they are and where they are based are two different tallies, because
  // they are two different answers about the same four ships.
  assert.deepStrictEqual(result.homeSystems, [
    { systemID: 30000142, pilots: 3 },
    { systemID: 30002659, pilots: 1 },
  ]);
  assert.strictEqual(result.corporation.hqSystemID, 30000142);
  assert.strictEqual(result.corporation.hqSystemName, "Jita");
});

check("a hull or a role gets the systems and no headquarters, because it has none", () => {
  const seams = makeSeams();
  const result = collectPilotSystems(seams, { hullGroup: "Frigate" });
  assert.deepStrictEqual(result.systems,
    [{ systemID: 30000142, pilots: 1, inSpace: 1, materialized: 0, docked: 0 }]);
  assert.strictEqual(result.corporation, null);
});

check("a hub's tally splits docked from in space, so Local's count is explicable", () => {
  // The case this exists for: two hundred pilots indexed to Jita and nine in
  // Local. Docked pilots are deliberately absent from Local, so a bare total
  // reads as a broken Local rather than a full station.
  const seams = makeSeams();
  const dockedActor = { ...VIRTUAL_ACTOR, actorID: "actor-docked" };
  seams.livingUniverse.inspect.resolveActorPresence = (actor) => (
    String(actor.actorID) === "actor-docked"
      ? { solarSystemID: 30000142, stationID: 60003760,
          state: "docked_offline", localVisible: false, assignment: "available" }
      : { solarSystemID: 30000142, stationID: null,
          state: "in_space_virtual", localVisible: true, assignment: "raiding" }
  );
  seams.livingUniverse.inspect.listPilots = () => ({
    scanned: 4, matched: 4,
    pilots: [
      { actor: VIRTUAL_ACTOR, flight: VIRTUAL_FLIGHT, systemID: 30000142 },
      { actor: dockedActor, flight: VIRTUAL_FLIGHT, systemID: 30000142 },
      { actor: dockedActor, flight: VIRTUAL_FLIGHT, systemID: 30000142 },
      { actor: dockedActor, flight: VIRTUAL_FLIGHT, systemID: 30000142 },
    ],
  });

  const result = collectPilotSystems(seams, { hullGroup: "Frigate" });
  assert.deepStrictEqual(result.systems,
    [{ systemID: 30000142, pilots: 4, inSpace: 1, materialized: 0, docked: 3 }]);
  // The halves are the cluster-wide answer the bar prints, and they add up to
  // the total they are printed beside.
  assert.strictEqual(result.matchedInSpace, 1);
  assert.strictEqual(result.matchedDocked, 3);
  assert.strictEqual(result.matchedInSpace + result.matchedDocked, result.matched);
});

check("a materialized pilot counts as in space, not as its own third thing", () => {
  // Materialized and virtual are both in space and both in Local. The split is
  // docked-or-not, which is the question Local answers.
  const seams = makeSeams();
  seams.livingUniverse.inspect.resolveActorPresence = () => ({
    solarSystemID: 30000142, stationID: null,
    state: "in_space_materialized", localVisible: true, assignment: "raiding",
  });
  const result = collectPilotSystems(seams, { hullGroup: "Frigate" });
  assert.deepStrictEqual(result.systems,
    [{ systemID: 30000142, pilots: 1, inSpace: 1, materialized: 1, docked: 0 }]);
  assert.strictEqual(result.matchedInSpace, 1);
  // ...and it is still told apart from a virtual one, because the Territory
  // map draws the two as different glyphs and only this one is on a grid.
  assert.strictEqual(result.matchedMaterialized, 1);
});

check("a runtime that cannot say answers null, rather than nobody being docked", () => {
  // "We did not ask" and "none of them are docked" are different answers, and
  // the bar prints only one of them. An older runtime with no presence reader
  // still gets its highlight; it just loses the clause under it.
  const seams = makeSeams();
  delete seams.livingUniverse.inspect.resolveActorPresence;
  const result = collectPilotSystems(seams, { hullGroup: "Frigate" });
  assert.strictEqual(result.matchedInSpace, null);
  assert.strictEqual(result.matchedDocked, null);
  assert.strictEqual(result.matchedMaterialized, null);
  // The total survives, because that never depended on presence.
  assert.deepStrictEqual(result.systems,
    [{ systemID: 30000142, pilots: 1, inSpace: 0, materialized: 0, docked: 0 }]);
});

check("one pilot's unreadable presence costs the split that pilot, not the route", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.resolveActorPresence = (actor) => {
    if (String(actor.actorID) === "actor-bad") throw new Error("no presence");
    return { solarSystemID: 30000142, stationID: null,
      state: "in_space_virtual", localVisible: true, assignment: "raiding" };
  };
  seams.livingUniverse.inspect.listPilots = () => ({
    scanned: 2, matched: 2,
    pilots: [
      { actor: VIRTUAL_ACTOR, flight: VIRTUAL_FLIGHT, systemID: 30000142 },
      { actor: { ...VIRTUAL_ACTOR, actorID: "actor-bad" },
        flight: VIRTUAL_FLIGHT, systemID: 30000142 },
    ],
  });

  const result = collectPilotSystems(seams, { hullGroup: "Frigate" });
  // Counted in the total and in neither half, so the halves can never sum to
  // more than the number they are quoted against.
  assert.deepStrictEqual(result.systems,
    [{ systemID: 30000142, pilots: 2, inSpace: 1, materialized: 0, docked: 0 }]);
  assert.strictEqual(result.matched, 2);
  assert.strictEqual(result.matchedInSpace + result.matchedDocked, 1);
});

check("a corporation nobody can look up costs the HQ ring, not the highlight", () => {
  // A tree with no corporation table, or a corporation the table has never
  // heard of. The systems its ships are standing in are still known.
  const seams = makeSeams();
  const result = collectPilotSystems(seams, { corporation: "Guristas Production" });
  assert.strictEqual(result.corporation, null);
  assert.strictEqual(result.systems.length, 1);

  assert.strictEqual(describeCorporationHome(seams, 1000127), null);
  assert.strictEqual(describeCorporationHome({ ...seams, corporations: {
    getCorporationPublicInfo: () => { throw new Error("table is rebuilding"); },
  } }, 1000127), null);
  // A corporation on record with no station is not a corporation with an HQ in
  // system zero.
  assert.strictEqual(describeCorporationHome({ ...seams, corporations: {
    getCorporationPublicInfo: () => ({ corporationID: 1000127, solarSystemID: 0 }),
  } }, 1000127), null);
});

// ---- only the ships that are carrying something ----

check("carrying is the ledger, and either ledger counts", () => {
  const seams = makeSeams();
  // A hauler mid-run. makeSeams' livingEconomy stub always returns a manifest.
  assert.strictEqual(pilotCarriesCargo(seams, VIRTUAL_ACTOR, VIRTUAL_FLIGHT), true);

  // A roamer: no freight job, no ore.
  const empty = makeSeams();
  empty.livingEconomy.getActorCargo = () => [];
  assert.strictEqual(pilotCarriesCargo(empty, VIRTUAL_ACTOR, VIRTUAL_FLIGHT), false);

  // A miner mid-cycle carries in the other ledger, and that counts too.
  const miner = makeSeams();
  miner.livingEconomy.getActorCargo = () => [];
  miner.livingUniverse.machines.getActorMiningHold = () => [{ typeID: 1230, quantity: 400 }];
  assert.strictEqual(pilotCarriesCargo(miner, VIRTUAL_ACTOR, VIRTUAL_FLIGHT), true);

  // Neither ledger is required to exist, and one that throws is a pilot with
  // nothing rather than a route that fails.
  const broken = makeSeams();
  broken.livingEconomy.getActorCargo = () => { throw new Error("job table is rebuilding"); };
  broken.livingUniverse.machines.getActorMiningHold = () => { throw new Error("no machines"); };
  assert.strictEqual(pilotCarriesCargo(broken, VIRTUAL_ACTOR, VIRTUAL_FLIGHT), false);
  assert.strictEqual(pilotCarriesCargo({}, VIRTUAL_ACTOR, VIRTUAL_FLIGHT), false);
});

check("the cargo filter is applied before the cap, not to the page it returned", () => {
  // The bug this shape exists to avoid: three of the four pilots are empty, and
  // a page of two taken *before* filtering would return one row and call it the
  // whole answer.
  const seams = makeSeams();
  const loaded = { ...VIRTUAL_FLIGHT, flightID: "loaded" };
  const bare = { ...VIRTUAL_FLIGHT, flightID: "bare" };
  let asked = null;
  seams.livingUniverse.inspect.listPilots = (query) => {
    asked = query;
    return {
      scanned: 4, matched: 4,
      pilots: [
        { actor: VIRTUAL_ACTOR, flight: bare, systemID: 30000142 },
        { actor: VIRTUAL_ACTOR, flight: loaded, systemID: 30000142 },
        { actor: VIRTUAL_ACTOR, flight: bare, systemID: 30002659 },
        { actor: VIRTUAL_ACTOR, flight: loaded, systemID: 30002659 },
      ],
    };
  };
  seams.livingEconomy.getActorCargo = (_actor, flight) => (flight.flightID === "loaded"
    ? [{ typeID: 209, quantity: 200, singleton: false }]
    : []);

  const result = collectUniversePilots(seams, { hasCargo: true, limit: 2 });
  // The whole matched set is walked, because the runtime cannot apply this one.
  assert.strictEqual(asked.offset, 0);
  assert.ok(asked.limit >= 4, "the fallback walk asked for less than the matched set");
  assert.strictEqual(result.pilots.length, 2);
  assert.strictEqual(result.pilots.every((pilot) => pilot.carryingCargo), true);
  // Counted after the filter, so "showing 2 of 2" rather than "2 of 4".
  assert.strictEqual(result.matched, 2);
  assert.strictEqual(result.pages, 1);
});

check("the real inspector keeps all 1,001 pilots on the map and pages cargo beyond 1,000", () => {
  const inspector = require(path.join(__dirname,
    "../../server/src/space/npc/ambientTraffic/livingUniverseInspector"));
  const seams = makeSeams();
  const state = { actors: {}, flights: {} };
  for (let i = 0; i < 1001; i += 1) {
    const id = String(i).padStart(4, "0");
    const f = livingFlight({ flightID: `f-${id}`, homeSystemID: 30000142,
      currentSystemID: i === 1000 ? 30002659 : 30000142,
      phase: i % 2 || i === 1000 ? "docked" : "virtual_transit" });
    const a = livingActor({ actorID: `a-${id}`, flightID: f.flightID });
    state.actors[a.actorID] = a;
    state.flights[f.flightID] = f;
  }
  seams.livingUniverse.inspect.listPilots = (options) => inspector.listPilots(state, {}, options);
  seams.livingUniverse.inspect.resolveActorPresence = (actor) =>
    inspector.resolveActorPresence(state, actor, { resolveFlightAssignment: () => "freight" });
  seams.livingEconomy.getActorCargo = (actor) => Number(actor.actorID.slice(2)) >= 998
    ? [{ typeID: 209, quantity: 1 }] : [];
  seams.livingUniverse.machines.getActorMiningHold = () => [];
  const map = collectPilotSystems(seams, { role: "raider" });
  const allPilots = collectPilotSystems(seams, { all: true });
  assert.equal(allPilots.matched, map.matched);
  assert.deepEqual(allPilots.systems, map.systems);
  assert.strictEqual(map.matched, 1001);
  assert.strictEqual(map.systems.reduce((sum, row) => sum + row.pilots, 0), 1001);
  assert.strictEqual(map.systems.find(row => row.systemID === 30002659).pilots, 1);
  assert.strictEqual(map.matchedInSpace + map.matchedDocked, 1001);
  assert.strictEqual(map.homeSystems[0].pilots, 1001);
  state.actors["a-0000"].role = "miner";
  const second = collectUniversePilots(seams, { hasCargo: true, limit: 2, page: 1 });
  const first = collectUniversePilots(seams, { hasCargo: true, limit: 2 });
  assert.strictEqual(second.matched, 3);
  assert.strictEqual(second.page, 1);
  assert.strictEqual(new Set([...first.pilots, ...second.pilots].map(p => p.actorID)).size, 3);
  assert.ok([...first.pilots, ...second.pilots].some(p => p.actorID === "a-1000"));
  const cargoMap = collectPilotSystems(seams, { hasCargo: true });
  assert.strictEqual(cargoMap.matched, second.matched);
  assert.strictEqual(cargoMap.systems.reduce((sum, row) => sum + row.pilots, 0), second.matched);
  assert.deepStrictEqual(second.facets.roles, ["miner", "raider"]);
  const last = collectUniversePilots(seams, { limit: 500, page: 2 });
  assert.strictEqual(last.pilots.length, 1);
  assert.strictEqual(last.matched, 1001);
  assert.strictEqual(collectUniversePilots(seams, { hasCargo: true, limit: 2, page: 2 }).pilots.length, 0);
});

check("/pilots forwards the region and uncovered filters to the runtime, and names an empty uncovered list", () => {
  const seams = makeSeams();
  const asked = [];
  const inner = seams.livingUniverse.inspect.listPilots;
  seams.livingUniverse.inspect.listPilots = (options) => { asked.push(options); return inner(options); };
  collectUniversePilots(seams, { regionID: "10000002", uncovered: true });
  assert.strictEqual(asked[0].regionID, 10000002);
  assert.strictEqual(asked[0].uncovered, true);
  collectUniversePilots(seams, {});
  assert.strictEqual(asked[1].regionID, 0);
  assert.strictEqual(asked[1].uncovered, false);

  seams.livingUniverse.inspect.listPilots = () => ({ selectionVersion: 2, pilots: [], scanned: 5, matched: 0 });
  assert.match(collectUniversePilots(seams, { uncovered: true }).reason, /waiting for cover/);
});

// ---- the industrial half of the population ----

const WORKER = {
  pilotID: 2_126_000_001,
  characterID: 2_126_000_001,
  name: "Alden B. Chen",
  career: "researcher",
  corporationID: 1_000_127,
  stationID: 60_003_760,
  systemID: 30_002_659,
  securityBand: "highsec",
  manufacturingSlots: 6,
  scienceSlots: 7,
  researchProjectSlots: 2,
  skillTier: "competent",
  researchProfile: {
    policyRevision: 2,
    scope: "specialised",
    heritage: "caldari",
    activitySkillLevel: 2,
  },
  researchSpecialization: true,
  skills: { 3380: 5 },
  activity: "manufacturing",
  busy: true,
  jobs: [{
    jobID: "LEI-1", status: "running", activity: "manufacturing",
    activityGroup: "manufacturing", productTypeID: 2488,
    productTypeName: "Warrior II", runs: 40, endsAtMs: 1_770_000_600_000,
  }],
};

// The industry row and the actor deliberately have different legacy/ambient
// IDs. Their character ID is the compatibility join, while the actor ID is the
// authoritative Manufacturer identity exposed by the corrected Monitor read.
const MANUFACTURER_ACTOR = livingActor({
  actorID: "manufacturer-actor-1",
  role: "manufacturer",
  currentSystemID: 30_002_659,
  homeStationID: 60_003_760,
  corporationID: 1_000_127,
  pilot: { characterID: WORKER.characterID, characterName: WORKER.name },
});
const MANUFACTURER_FLIGHT = livingFlight({
  flightID: "manufacturer-flight-1",
  currentSystemID: 30_002_659,
  homeSystemID: 30_002_659,
  homeStationID: 60_003_760,
  homeCorporationID: 1_000_127,
  homeCorporationName: "Guristas Production",
  materialized: false,
});

function workforceSeams(overrides = {}) {
  const seams = makeSeams();
  seams.livingEconomy.listIndustrialists = () => ({
    workers: [WORKER], matched: 1, offset: 0, scanned: 1457,
    facets: { corporations: [1_000_127], activities: ["idle", "manufacturing"] },
  });
  seams.corporations = {
    getCorporationPublicInfo: () => ({
      corporationID: 1_000_127, corporationName: "Guristas Production",
    }),
  };
  seams.worldData.getStationByID = () => ({ stationName: "Perold V - Moon 1" });
  seams.livingUniverse.inspect.listPilots = (options = {}) => {
    const wantedRole = String(options.role || "").trim().toLowerCase();
    const manufacturer = { actor: MANUFACTURER_ACTOR, flight: MANUFACTURER_FLIGHT,
      systemID: 30_002_659 };
    const rows = wantedRole === "manufacturer"
      ? [manufacturer]
      : [{ actor: VIRTUAL_ACTOR, flight: VIRTUAL_FLIGHT, systemID: 30_000_142 }, manufacturer];
    return {
      selectionVersion: 2,
      pilots: rows,
      scanned: 2,
      matched: rows.length,
      offset: 0,
      facets: {
        roles: ["manufacturer", "researcher", "raider"],
        corporations: ["Guristas Production"],
        hullGroups: ["Frigate"],
      },
    };
  };
  return Object.assign(seams, overrides);
}

check("Manufacturer is one canonical Role option even when the actor facet is lowercase", () => {
  const result = collectUniversePilots(workforceSeams(), {});
  assert.ok(result.facets.roles.includes("Manufacturer"));
  assert.strictEqual(result.facets.roles.filter((role) =>
    String(role).toLowerCase() === "manufacturer").length, 1);
  assert.strictEqual(result.facets.roles.includes("Researcher"), false);

  // And is absent from a tree with no living economy, rather than offering a
  // filter that always answers "nobody".
  const bare = makeSeams();
  delete bare.livingEconomy.listIndustrialists;
  assert.strictEqual(
    collectUniversePilots(bare, {}).facets.roles.includes("Manufacturer"), false);
});

check("picking Manufacturer joins one authoritative actor to its industry projection", () => {
  const result = collectUniversePilots(workforceSeams(), { role: "Manufacturer" });
  assert.strictEqual(result.available, true);
  assert.strictEqual(result.matched, 1);
  assert.strictEqual(result.pilots.length, 1);
  assert.strictEqual(result.scanned, 1);
  assert.strictEqual(result.pendingMigration, 0);

  const [row] = result.pilots;
  assert.strictEqual(row.actorID, MANUFACTURER_ACTOR.actorID);
  assert.strictEqual(row.pilotID, WORKER.pilotID);
  assert.strictEqual(row.manufacturerIdentityID, "manufacturer:manufacturer-actor-1");
  assert.strictEqual(row.name, "Alden B. Chen");
  assert.strictEqual(row.role, "Manufacturer");
  assert.strictEqual(row.career, "manufacturer");
  assert.strictEqual(row.corporationName, "Guristas Production");
  assert.strictEqual(row.stationName, "Perold V - Moon 1");
  assert.strictEqual(row.systemName, "Perold");
  // The activity column is the job's own word plus what it is making, which is
  // a read off the job record rather than a busy/idle inference.
  assert.strictEqual(row.assignment, "building Warrior II ×40");
  assert.strictEqual(row.skillTier, "competent");
  assert.strictEqual(row.researchProjectSlots, 2);
  assert.strictEqual(row.scienceSlots, 7);
  assert.deepStrictEqual(row.researchProfile, WORKER.researchProfile);

  // The five ship columns are null, not zero. A zero align time reads as a
  // freighter that aligns instantly rather than as somebody with no ship.
  assert.strictEqual(row.physics, null);
  assert.strictEqual(row.shipLabel, null);
  assert.strictEqual(row.shipGroupName, null);

  // The dropdown still offers every role it offered, or picking Manufacturer
  // would leave Manufacturer as the only way back.
  assert.ok(result.facets.roles.length > 1);
  assert.deepStrictEqual(result.facets.activities, ["manufacturing"]);
});

check("the Presence slot filters the joined Manufacturer rows after the shared read", () => {
  let asked = null;
  const seams = workforceSeams();
  seams.livingEconomy.listIndustrialists = (options) => {
    asked = options;
    return { workers: [{ ...WORKER, activity: "copying", jobs: [], busy: false }],
      matched: 1, offset: 0, scanned: 1457, facets: {} };
  };
  const result = collectUniversePilots(seams, {
    role: "Manufacturer", presence: "copying", limit: 50, page: 0,
  });
  assert.strictEqual(result.matched, 1);
  assert.strictEqual(result.pilots[0].activity, "copying");
  // The shared projection is read once, then filtered/paged after identity
  // reconciliation. Passing page filters into the source would allow a legacy
  // projection to occupy a page before it was joined.
  assert.strictEqual(asked.limit, 1_000);
  assert.strictEqual(asked.offset, 0);
  assert.strictEqual(asked.activity, undefined);
});

check("one Manufacturer row survives duplicate projections and keeps research specialization", () => {
  const seams = workforceSeams();
  const originalPilots = seams.livingUniverse.inspect.listPilots;
  const originalWorkers = seams.livingEconomy.listIndustrialists;
  let actorReads = 0;
  let projectionReads = 0;
  seams.livingUniverse.inspect.listPilots = (...args) => {
    actorReads += 1;
    return originalPilots(...args);
  };
  const pendingRows = Array.from({ length: 112 }, (_unused, index) => ({
    ...WORKER,
    pilotID: 2_126_000_100 + index,
    characterID: 2_126_000_100 + index,
    name: `Legacy Manufacturer ${index + 1}`,
    manufacturerIdentityID: null,
    identityStatus: "migration-pending",
    countsAsPopulation: false,
  }));
  const duplicate = {
    ...WORKER,
    pilotID: 2_126_000_999,
    characterID: WORKER.characterID,
    name: "Legacy duplicate projection",
    manufacturerIdentityID: "manufacturer:legacy-duplicate",
    identityStatus: "migration-pending",
    countsAsPopulation: false,
  };
  seams.livingEconomy.listIndustrialists = (options) => {
    projectionReads += 1;
    const result = originalWorkers(options);
    return {
      ...result,
      workers: [WORKER, duplicate, ...pendingRows],
      matched: 114,
      scanned: 114,
    };
  };

  const result = collectUniversePilots(seams, { role: "manufacturer" });
  assert.strictEqual(actorReads, 1, "the authority population is read once");
  assert.strictEqual(projectionReads, 1, "the projection population is read once");
  assert.strictEqual(result.facets.roles.filter((role) =>
    String(role).toLowerCase() === "manufacturer").length, 1);
  assert.strictEqual(result.facets.roles.includes("Researcher"), false);
  assert.strictEqual(result.authoritativeCount, 1);
  assert.strictEqual(result.scanned, 1);
  assert.strictEqual(result.projectionScanned, 114);
  assert.strictEqual(result.pendingMigration, 113);
  assert.strictEqual(result.matched, 1);
  assert.strictEqual(result.pilots.length, 1);
  assert.strictEqual(result.pilots[0].role, "Manufacturer");
  assert.strictEqual(result.pilots[0].career, "manufacturer");
  assert.strictEqual(result.pilots[0].researchSpecialization, true);
  assert.strictEqual(result.pilots[0].manufacturerIdentityID,
    "manufacturer:manufacturer-actor-1");
});

check("a tree with no living economy says so rather than reporting an empty payroll", () => {
  const seams = makeSeams();
  delete seams.livingEconomy.listIndustrialists;
  const result = collectIndustrialists(seams, {});
  assert.strictEqual(result.available, false);
  assert.deepStrictEqual(result.workers, []);
  assert.match(result.reason, /no living economy/);

  const broken = workforceSeams();
  broken.livingEconomy.listIndustrialists = () => { throw new Error("mid-pulse"); };
  assert.match(collectIndustrialists(broken, {}).reason, /mid-pulse/);
});

// ---- where the fighting is ----

check("the conflict read names the systems and carries the clock and the caveat", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.listConflicts = () => [
    { encounterID: "e-1", systemID: 30002659, phase: "active", kind: "ambush",
      battleClass: "skirmish", shipCount: 6, observed: false,
      endsAtMs: 1_770_000_045_000, endsInSeconds: 45 },
    // A second fight in one system is a list, not a replacement: the map sums
    // the ships across them rather than painting whichever arrived last.
    { encounterID: "e-2", systemID: 30002659, phase: "resolving", kind: "gate_camp",
      battleClass: "brawl", shipCount: 3, observed: true,
      endsAtMs: 1_770_000_010_000, endsInSeconds: 10 },
  ];

  const result = collectConflicts(seams, 1_770_000_000_000);
  assert.strictEqual(result.available, true);
  assert.strictEqual(result.encounters.length, 2);
  // Named here rather than left as an ID: the hover has the star's name but the
  // fights arrive keyed by number.
  assert.strictEqual(result.encounters[0].systemName, "Perold");
  assert.strictEqual(result.encounters[0].endsInSeconds, 45);
  // Passed through rather than collapsed. Whether anybody is watching is the
  // caveat the map prints, because arriving is what makes a fight physical.
  assert.strictEqual(result.encounters[0].observed, false);
  assert.strictEqual(result.encounters[1].observed, true);
});

check("a fight with no system is dropped rather than painted on system zero", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.listConflicts = () => [
    { encounterID: "e-1", systemID: 0, kind: "ambush", shipCount: 4 },
    { encounterID: "e-2", systemID: 30000142, kind: "ambush", shipCount: 4 },
  ];
  const result = collectConflicts(seams, 1_770_000_000_000);
  assert.deepStrictEqual(result.encounters.map((row) => row.encounterID), ["e-2"]);
});

check("no conflict runtime, and a conflict pass that throws, both cost the overlay only", () => {
  // Two different wordings on purpose: a tree without the feature and a tree
  // whose conflict state failed mid-read call for different things from whoever
  // is reading, and "unavailable" for both would hide that.
  const missing = makeSeams();
  delete missing.livingUniverse.inspect.listConflicts;
  const absent = collectConflicts(missing, 1_770_000_000_000);
  assert.strictEqual(absent.ok, true);
  assert.strictEqual(absent.available, false);
  assert.deepStrictEqual(absent.encounters, []);
  assert.match(absent.reason, /no Living Universe conflict runtime/);

  const broken = makeSeams();
  broken.livingUniverse.inspect.listConflicts = () => { throw new Error("mid-pass"); };
  const failed = collectConflicts(broken, 1_770_000_000_000);
  assert.strictEqual(failed.available, false);
  assert.match(failed.reason, /mid-pass/);
});

// ---- the territorial read ----
//
// The collector's own job is the three joins the runtime cannot do for itself:
// system names, corporation names, and a guard's arrival time joined onto the
// operation it is covering. The ageing and the ranking belong to
// livingUniverseInspector and are asserted in
// server/tests/livingTerritorialActivity.test.js, so nothing here re-checks
// them -- two files asserting one projection is how the read model grew three
// copies the first time.

const TERRITORY_NOW = 1_770_000_000_000;

function makeTerritoryActivity(overrides = {}) {
  return {
    serverTime: TERRITORY_NOW,
    windowMs: 6 * 60 * 60 * 1_000,
    halfLifeMs: 60 * 60 * 1_000,
    eventWeights: { loss: 3, sighting: 2, threat: 2, hunt: 1 },
    areas: [{
      systemID: 30002659, weight: 4.5, losses: 1, sightings: 1, threatReports: 0, hunts: 0,
      lastActivityAtMs: TERRITORY_NOW - 60_000, ageMs: 60_000, corporationIDs: [1000001],
    }],
    areaCount: 1,
    hunts: [{
      huntID: "pirate-hunt:f-1:1", leaderFlightID: "f-1", corporationID: 1000001,
      status: "active", phase: "stalking", reason: "waiting-for-support-or-better-odds",
      startedAtMs: TERRITORY_NOW - 120_000, changedAtMs: TERRITORY_NOW - 60_000,
      untilMs: TERRITORY_NOW + 180_000, ageMs: 120_000,
      homeSystemID: 30000142, contactSystemID: 30002659,
      supportFlightIDs: [], supportCount: 0, retries: 0, initialHulls: 3,
      estimate: { strength: 12, reward: 4_000_000, score: 0.8 },
      contact: null,
      journey: {
        kind: "pirate_hunt", status: "outbound", stage: "travel",
        originSystemID: 30000142, destinationSystemID: 30002659,
        dueAtMs: TERRITORY_NOW + 30_000, etaMs: 30_000, jumpsRemaining: 1,
      },
      pursuit: null, trace: [],
    }],
    huntCount: 1, activeHuntCount: 1,
    protection: [{
      flightID: "f-hauler", corporationID: 1000001, systemID: 30002659,
      status: "protection-enroute", covered: true, guardFlightIDs: ["f-guard"],
      preventive: false, startedAtMs: TERRITORY_NOW - 30_000, escortKind: "traffic_escort",
      reports: [{
        id: "e-1", source: "distress", systemID: 30002659, routeID: "r-1",
        corporationID: 1000001, observedAtMs: TERRITORY_NOW - 30_000,
        expiresAtMs: TERRITORY_NOW + 30_000, ageMs: 30_000, expired: false, strength: 40,
      }],
      threatReportCount: 1, unknownThreat: false,
    }],
    protectionCount: 1, uncoveredCount: 0, unknownThreatCount: 0,
    sightings: [{
      heldByFlightID: "f-1", slot: "hunt", source: "gate", certainty: "confirmed",
      systemID: 30000142, exitSystemID: 30002659, locationKind: "gate",
      targetID: "actor-prey", targetCharacterID: 90000001, observerFlightID: "f-1",
      observerCorporationID: 1000001, shipTypeID: 621,
      observedAtMs: TERRITORY_NOW - 90_000, expiresAtMs: TERRITORY_NOW - 30_000,
      ageMs: 90_000, expired: true,
    }],
    sightingCount: 1, liveSightingCount: 0,
    diagnostics: [{
      flightID: "f-1", corporationID: 1000001, systemID: 30000142, phase: "in_space",
      materialized: true, role: "hunt-leader", huntID: "pirate-hunt:f-1:1",
      lastTransitionReason: "hunting-witnessed-off-route-gate", lastError: null,
    }],
    diagnosticCount: 1,
    forces: { available: 4, committed: 2, grounded: 1, total: 7 },
    forcesByCorporation: [
      { corporationID: 1000001, available: 4, committed: 2, grounded: 1, total: 7 },
    ],
    ...overrides,
  };
}

function makeTerritorySeams(overrides = {}) {
  const seams = makeSeams();
  seams.livingUniverse.inspect.listTerritorialActivity = () => makeTerritoryActivity();
  seams.livingUniverse.inspect.getFlightByID = (flightID) => (String(flightID) === "f-guard"
    ? {
      flightID: "f-guard", currentSystemID: 30000142,
      missionJourney: { status: "outbound", dueAtMs: TERRITORY_NOW + 45_000 },
    }
    : null);
  seams.livingUniverse.inspect.getCorporateTerritories = () => ({
    corporations: [{
      corporationID: 1000001, corporationName: null,
      registeredHQStationID: 60003760, operationalHQStationID: 60003761,
      headquartersReason: "Operational HQ scores higher for legal local resource and hauling access",
      bases: [
        { kind: "headquarters", stationID: 60003761, stationName: "Perold V - Moon 1",
          systemID: 30002659, permission: "owned", operatingSystemIDs: [30002659, 30000142],
          reason: "4 resource routes, 2 hauling routes within 4 jumps" },
        { kind: "outpost", stationID: 60003762, stationName: "Jita IV - Moon 4",
          systemID: 30000142, permission: "explicit-allied-hosting",
          hostingReason: "Allied corporation grants docking", operatingSystemIDs: [30000142],
          reason: "1 resource route, 1 hauling route within 4 jumps" },
      ],
      rejected: [], unselectedStationIDs: [],
    }],
  });
  seams.corporations = {
    getCorporationPublicInfo: (corporationID) => (Number(corporationID) === 1000001
      ? { corporationName: "Guristas Production", solarSystemID: 30002659, stationID: 60003760 }
      : null),
  };
  return Object.assign(seams, overrides);
}

check("the territorial read names its systems and corporations", () => {
  const result = collectTerritory(makeTerritorySeams(), {}, TERRITORY_NOW);
  assert.strictEqual(result.available, true);
  assert.strictEqual(result.areas[0].systemName, "Perold");
  assert.strictEqual(result.areas[0].security, 0.5);
  assert.strictEqual(result.hunts[0].corporationName, "Guristas Production");
  // The contact's system and the wing's destination are two different places
  // and both are named, because a card printing one ID and one name reads as a
  // bug in whichever half lost.
  assert.strictEqual(result.hunts[0].contactSystem.systemName, "Perold");
  assert.strictEqual(result.hunts[0].journey.origin.systemName, "Jita");
  assert.strictEqual(result.hunts[0].journey.destination.systemName, "Perold");
  // A witnessed gate transition names both ends: where it was seen and where it
  // went, which is the one sighting kind that says anything about the future.
  assert.strictEqual(result.sightings[0].systemName, "Jita");
  assert.strictEqual(result.sightings[0].exitSystem.systemName, "Perold");
});

check("pages polling /territory inside one window share a single walk", async () => {
  const { cachedTerritory, invalidateTerritoryCache } = service.__testing;
  invalidateTerritoryCache();
  const seams = makeTerritorySeams();
  let walks = 0;
  const list = seams.livingUniverse.inspect.listTerritorialActivity;
  seams.livingUniverse.inspect.listTerritorialActivity = (...args) => { walks += 1; return list(...args); };
  const first = await cachedTerritory(seams, {}, TERRITORY_NOW);
  const second = await cachedTerritory(seams, {}, TERRITORY_NOW + 1_000);
  assert.strictEqual(walks, 1, "a second page inside the window reuses the answer");
  assert.strictEqual(second.ageMs, 1_000);
  assert.strictEqual(second.areas[0].systemName, first.areas[0].systemName);
  await cachedTerritory(seams, { corporationID: 1000001 }, TERRITORY_NOW + 1_000);
  assert.strictEqual(walks, 2, "a different query is its own answer");
  // LU JOB M4d: past the window the last answer is shown with its age while the next walk runs in turns, off the request.
  const stale = await cachedTerritory(seams, {}, TERRITORY_NOW + 5_001);
  assert.strictEqual(stale.ageMs, 5_001);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(walks, 3, "past the window it walks again");
  assert.strictEqual((await cachedTerritory(seams, {}, TERRITORY_NOW + 5_002)).ageMs, 1, "and the next ask has the new answer");
  invalidateTerritoryCache();
});

check("LU JOB M4d: the territory answer built in steps (the runtime's pausable walk) equals the plain one, every step named", () => {
  const { collectTerritorySteps } = service.__testing;
  assert.strictEqual(typeof collectTerritorySteps, "function", "the territory answer is built by a pausable generator");
  const plain = collectTerritory(makeTerritorySeams(), {}, TERRITORY_NOW);
  const seams = makeTerritorySeams();
  seams.livingUniverse.inspect.listTerritorialActivity = () => { throw new Error("the plain walk must not run when the pausable one exists"); };
  seams.livingUniverse.inspect.listTerritorialActivitySteps = function* walk() {
    yield "territory-walk";
    yield "territory-walk";
    return makeTerritoryActivity();
  };
  const steps = collectTerritorySteps(seams, {}, TERRITORY_NOW);
  const names = [];
  let step = steps.next();
  while (!step.done) { names.push(step.value); step = steps.next(); }
  assert.deepStrictEqual(names, ["territory-walk", "territory-walk", "territory-activity", "territory-audit", "territory-bases", "territory-coverage"]);
  assert.deepStrictEqual(step.value, plain);
  const broken = makeTerritorySeams();
  broken.livingUniverse.inspect.listTerritorialActivitySteps = function* walk() { yield "territory-walk"; throw new Error("LIVING_UNIVERSE_STATE_REPLACED"); };
  const failed = collectTerritory(broken, {}, TERRITORY_NOW);
  assert.strictEqual(failed.available, false, "a walk whose world was replaced costs the tab, not the bridge");
  assert.match(failed.reason, /LIVING_UNIVERSE_STATE_REPLACED/);
});

check("the backup's own arrival time is joined onto the operation it is covering", () => {
  const result = collectTerritory(makeTerritorySeams(), {}, TERRITORY_NOW);
  const [guard] = result.protection[0].guards;
  assert.strictEqual(guard.flightID, "f-guard");
  assert.strictEqual(guard.etaMs, 45_000);
  assert.strictEqual(guard.arrived, false);
  assert.strictEqual(guard.systemName, "Jita");
});

check("a guard whose flight row has gone is unknown, not refused", () => {
  // A population resize takes flight rows with it. "We cannot say when" and
  // "nobody is coming" are different answers and the operator acts on them
  // differently, so a missing row drops out of the list rather than being
  // reported as an escort that will never arrive.
  const seams = makeTerritorySeams();
  seams.livingUniverse.inspect.getFlightByID = () => null;
  const result = collectTerritory(seams, {}, TERRITORY_NOW);
  assert.deepStrictEqual(result.protection[0].guards, []);
  assert.deepStrictEqual(result.protection[0].guardFlightIDs, ["f-guard"],
    "the guard is still named, so the row does not read as uncovered");
});

check("a registered HQ that disagrees with the operational one is flagged", () => {
  const seams = makeTerritorySeams();
  seams.worldData.getStationByID = (stationID) => (Number(stationID) === 60003760
    ? { stationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant", solarSystemID: 30000142 }
    : null);
  const result = collectTerritory(seams, {}, TERRITORY_NOW);
  const [row] = result.territories;
  assert.strictEqual(row.corporationName, "Guristas Production");
  assert.strictEqual(row.headquartersDisagree, true);
  assert.match(row.headquartersReason, /scores higher/);
  // Hosting is named on the base rather than left as a permission string the
  // page has to know the vocabulary of.
  assert.strictEqual(row.bases[0].hosted, false);
  assert.strictEqual(row.bases[1].hosted, true);
  assert.strictEqual(row.bases[0].systemName, "Perold");
  // And the registered HQ is a *place*, not just an ID. The table could print
  // the number; the map has to put a marker somewhere, and a station ID is not
  // somewhere.
  assert.strictEqual(row.registeredHQSystemID, 30000142);
  assert.match(row.registeredHQStationName, /Caldari Navy Assembly Plant/);
});

check("hosting inside the empire and hosting outside it are two different facts", () => {
  // Inside an empire nearly every station belongs to a sister NPC corporation,
  // so "hosted" on its own marks almost every base and therefore marks nothing.
  // The map dashes the exception, and the exception is hosting that crosses a
  // faction line -- which only the corporation record can answer.
  const seams = makeTerritorySeams();
  seams.livingUniverse.inspect.getCorporateTerritories = () => ({
    corporations: [{
      corporationID: 1000001, corporationName: null, factionID: 500002,
      registeredHQStationID: 60003761, operationalHQStationID: 60003761,
      headquartersReason: "Local resource access",
      bases: [
        { kind: "headquarters", stationID: 60003761, systemID: 30002659,
          permission: "explicit-allied-hosting", ownerCorporationID: 1000002,
          hostingReason: "Same-faction station access", operatingSystemIDs: [30002659] },
        { kind: "outpost", stationID: 60003762, systemID: 30000142,
          permission: "explicit-allied-hosting", ownerCorporationID: 1000003,
          hostingReason: "Allied corporation grants docking", operatingSystemIDs: [30000142] },
        { kind: "outpost", stationID: 60003763, systemID: 30000142,
          permission: "owned", ownerCorporationID: 1000001, operatingSystemIDs: [30000142] },
      ],
      rejected: [], unselectedStationIDs: [],
    }],
  });
  seams.corporations = {
    getCorporationPublicInfo: (corporationID) => ({
      1000001: { corporationName: "Republic Mining", factionID: 500002 },
      1000002: { corporationName: "Brutor Tribe", factionID: 500002 },
      1000003: { corporationName: "Caldari Navy", factionID: 500001 },
    }[Number(corporationID)] || null),
  };
  const [row] = collectTerritory(seams, {}, TERRITORY_NOW).territories;
  assert.strictEqual(row.bases[0].hosted, true);
  assert.strictEqual(row.bases[0].hostedOutsideFaction, false, "a sister corporation's station");
  assert.strictEqual(row.bases[0].hostCorporationName, "Brutor Tribe");
  assert.strictEqual(row.bases[1].hostedOutsideFaction, true, "another empire's station");
  assert.strictEqual(row.bases[2].hosted, false);
  assert.strictEqual(row.bases[2].hostedOutsideFaction, false);
  assert.strictEqual(row.bases[2].hostCorporationName, null);
});

check("a host whose faction cannot be read is treated as outside", () => {
  // The cautious way round. Flagging a base an operator can then check is a
  // smaller failure than quietly calling a foreign station home.
  const seams = makeTerritorySeams();
  seams.corporations = { getCorporationPublicInfo: () => null };
  const [row] = collectTerritory(seams, {}, TERRITORY_NOW).territories;
  assert.strictEqual(row.bases[1].hostedOutsideFaction, true);
});

// ---- the fleets ----
// The population by flight, for the Territory map's fleet markers. The fixture
// is six flights of three corporations, built the way the runtime builds them:
// a miner on a mission journey with its escort, a pirate fighting that escort,
// a hauler walking a static route backwards, and a docked hauler with no job.

const FLEET_NOW = 1_780_000_000_000;

function makeFleetActor(actorID, shipTypeID, role) {
  return livingActor({ actorID, shipTypeID, role, flightID: null });
}

function makeFleetFlights() {
  return [
    livingFlight({
      flightID: "f-miner", family: "miner", phase: "mission_transit", materialized: false,
      currentSystemID: 30002659, homeCorporationID: 1000001, homeCorporationName: "Guristas Production",
      homeFactionName: "Guristas Pirates", homeSystemID: 30000142,
      actorIDs: ["a-1", "a-2"],
      nextTransitionAtMs: FLEET_NOW + 60_000,
      virtualTravel: { phase: "mission_transit", startedAtMs: FLEET_NOW - 20_000, arrivesAtMs: FLEET_NOW + 60_000, durationMs: 80_000 },
      missionJourney: { kind: "mining_expedition", status: "outbound", stage: "travel", cursor: 1,
        systemIDs: [30000142, 30002659, 30002510], destination: { systemID: 30002510 }, startedAtMs: FLEET_NOW - 300_000 },
      lowsecExpedition: { status: "outbound", typeID: 209, requestedUnits: 5000, deliveredUnits: 0,
        startedAtMs: FLEET_NOW - 300_000, escortFlightID: "f-escort", minerFlightID: "f-miner",
        site: { systemID: 30002510, anchorID: 7 } },
    }),
    livingFlight({
      flightID: "f-escort", family: "escort", phase: "duty_live", materialized: true,
      currentSystemID: 30002659, homeCorporationID: 1000002, homeCorporationName: "Deep Core Mining",
      actorIDs: ["a-3"], encounterID: "enc-1",
      missionJourney: { kind: "mining_escort", status: "outbound", cursor: 1,
        systemIDs: [30000142, 30002659, 30002510], destination: { systemID: 30002510 } },
      lowsecExpedition: { status: "outbound", escortFlightID: "f-escort", minerFlightID: "f-miner",
        site: { systemID: 30002510, anchorID: 7 } },
    }),
    livingFlight({
      flightID: "f-pirate", family: "pirate", phase: "warping_across_system", materialized: true,
      currentSystemID: 30002659, homeCorporationID: 1000009, homeCorporationName: "True Power",
      actorIDs: ["a-4", "a-5"], encounterID: "enc-1", roamingGroupID: "g-1", roamingPhase: "transit",
    }),
    livingFlight({
      // A static route walked backwards: node 1 of [A, B, C, D]
      // becomes node 2 in travel order. An asymmetric route catches mirroring.
      flightID: "f-hauler", family: "hauler", phase: "virtual_crossing", materialized: false,
      currentSystemID: 30002659, homeCorporationID: 1000001, homeCorporationName: "Guristas Production",
      actorIDs: ["a-6"], routeID: "r-1", currentNodeIndex: 1, direction: -1, freightJobID: "job-1",
      securityAssignment: { kind: "traffic_escort", flightIDs: ["f-escort"] },
      nextTransitionAtMs: FLEET_NOW + 30_000,
      virtualTravel: { phase: "virtual_crossing", startedAtMs: FLEET_NOW - 10_000, arrivesAtMs: FLEET_NOW + 30_000, durationMs: 40_000 },
    }),
    livingFlight({
      // Docked with no mission: a berth, not a fleet.
      flightID: "f-berth", family: "hauler", phase: "docked", materialized: false,
      currentSystemID: 30000142, homeCorporationID: 1000001, homeCorporationName: "Guristas Production",
      actorIDs: ["a-7"],
    }),
    livingFlight({
      // Docked *with* a mission: forming, and kept.
      flightID: "f-forming", family: "miner", phase: "docked", materialized: false,
      currentSystemID: 30000142, homeCorporationID: 1000001, homeCorporationName: "Guristas Production",
      actorIDs: ["a-8"], missionJourney: { kind: "mining_expedition", status: "outbound", cursor: 0,
        systemIDs: [30000142, 30002659], destination: { systemID: 30002659 } },
    }),
  ];
}

function makeFleetSeams() {
  const seams = makeSeams();
  const flights = makeFleetFlights();
  const actors = {
    "a-1": makeFleetActor("a-1", 587, "miner"), "a-2": makeFleetActor("a-2", 587, "lead"),
    "a-3": makeFleetActor("a-3", 17619, "lead"), "a-4": makeFleetActor("a-4", 17619, "lead"),
    "a-5": makeFleetActor("a-5", 17619, "wing"), "a-6": makeFleetActor("a-6", 587, "hauler"),
    "a-7": makeFleetActor("a-7", 587, "hauler"), "a-8": makeFleetActor("a-8", 587, "miner"),
  };
  seams.livingUniverse.inspect.listFlights = () => flights;
  seams.livingUniverse.inspect.getActorByID = (actorID) => actors[String(actorID)] || null;
  seams.livingUniverse.inspect.resolveActorPresence = () => ({ assignment: "mission_outbound" });
  // Use the real projection, so the bridge fixture cannot invent route order.
  const routes = new Map([["r-1", { kind: "network",
    systemIDs: [30000142, 30002659, 30002510, 30002053],
    endpointStationIDs: [60003760, 60008494],
  }]]);
  seams.livingUniverse.inspect.resolveFlightDestination = (flight) =>
    inspector.resolveFlightDestination(flight, routes);
  seams.livingUniverse.machines.getActorMiningHold = (actor) =>
    (actor.actorID === "a-1" ? [{ typeID: 209, quantity: 1_240 }] : []);
  return seams;
}

check("fleets are asked for by corporation, and nothing at all is nothing", () => {
  const seams = makeFleetSeams();
  // The rule /pilots/systems runs under: "every fleet everywhere" is a walk an
  // operator has to ask for by name.
  assert.deepStrictEqual(collectFleets(seams, {}, FLEET_NOW).fleets, []);
  const everyone = collectFleets(seams, { all: true }, FLEET_NOW);
  assert.strictEqual(everyone.available, true);
  // Six flights, one of them a docked hauler with no job -- a berth, not a fleet.
  assert.deepStrictEqual(everyone.fleets.map((row) => row.flightID).sort(),
    ["f-escort", "f-forming", "f-hauler", "f-miner", "f-pirate"]);
  // By name, and by ID, because the panel holds both.
  const byName = collectFleets(seams, { corporation: "Guristas Production" }, FLEET_NOW);
  assert.deepStrictEqual(byName.fleets.map((row) => row.flightID).sort(), ["f-forming", "f-hauler", "f-miner"]);
  const byID = collectFleets(seams, { corporation: "1000002" }, FLEET_NOW);
  assert.deepStrictEqual(byID.fleets.map((row) => row.flightID), ["f-escort"]);
  assert.strictEqual(byID.matched, 1);
});

check("a fleet row carries its route, its place on it, and the gate it is crossing", () => {
  const rows = collectFleets(makeFleetSeams(), { all: true }, FLEET_NOW).fleets;
  const miner = rows.find((row) => row.flightID === "f-miner");
  assert.deepStrictEqual(miner.routeSystemIDs, [30000142, 30002659, 30002510]);
  assert.strictEqual(miner.routeIndex, 1, "the mission journey's cursor is the system the flight is in");
  assert.strictEqual(miner.nextSystemID, 30002510);
  assert.strictEqual(miner.destinationSystemID, 30002510);
  assert.strictEqual(miner.virtualTravel.durationMs, 80_000);
  assert.strictEqual(miner.journey.kind, "mining_expedition");
  assert.strictEqual(miner.activity, "mission_outbound", "the runtime's own word, not one invented here");
  assert.strictEqual(miner.pilotCount, 2);

  // [A, B, C, D] reversed is [D, C, B, A]; original node 1 becomes node 2.
  const hauler = rows.find((row) => row.flightID === "f-hauler");
  assert.deepStrictEqual(hauler.routeSystemIDs, [30002053, 30002510, 30002659, 30000142]);
  assert.strictEqual(hauler.routeIndex, 2);
  assert.strictEqual(hauler.nextSystemID, 30000142);
  assert.strictEqual(hauler.freight, true);

  // A roamer with no route at all draws as a badge and nothing else.
  const pirate = rows.find((row) => row.flightID === "f-pirate");
  assert.deepStrictEqual(pirate.routeSystemIDs, []);
  assert.strictEqual(pirate.routeIndex, -1);
  assert.strictEqual(pirate.nextSystemID, 0);
  assert.strictEqual(pirate.roaming.phase, "transit");
});

check("a wing on grid shows the ore in its hulls, not the off-grid hold it left behind", () => {
  // #334: a watched wing mines into its hulls, and the off-grid hold is only brought up to
  // date when it leaves the grid. Read alone, the panel showed a mining wing's ore frozen.
  const seams = makeFleetSeams();
  seams.livingUniverse.machines.getActorHeldMiningOre = (actor) =>
    (actor.actorID === "a-1" ? [{ typeID: 209, quantity: 1_900 }] : []);
  const miner = collectFleets(seams, { all: true }, FLEET_NOW).fleets.find((row) => row.flightID === "f-miner");
  assert.deepStrictEqual(miner.ore, [{ typeID: 209, typeName: "Fusion S", quantity: 1_900 }]);
});

check("a virtual fleet row names the anchor it is at or heading to (positionAnchor), read-only; a materialized one names none", () => {
  const seams = makeFleetSeams();
  seams.livingUniverse.inspect.getFlightPositionAnchor = (flight) => (flight.flightID === "f-miner" ? { itemID: 60003760, kind: "station" } : null);
  const rows = collectFleets(seams, { all: true }, FLEET_NOW).fleets;
  assert.deepStrictEqual(rows.find((row) => row.flightID === "f-miner").positionAnchor, { itemID: 60003760, kind: "station" });
  assert.strictEqual(rows.find((row) => row.flightID === "f-escort").positionAnchor, null, "on a grid: nearestAnchor instead");
});

check("a materialized fleet row names the nearest anchor to its lead hull, read-only; an off-grid one names none", () => {
  const seams = makeFleetSeams();
  const station = { itemID: 60003760, kind: "station", position: { x: 5_000, y: 0, z: 0 } };
  const gate = { itemID: 50001, kind: "stargate", position: { x: 900_000, y: 0, z: 0 } };
  const ship = { itemID: 777, position: { x: 0, y: 0, z: 0 } };
  seams.space = { scenes: new Map([[30002659, { staticEntities: [gate, station, { itemID: 9, kind: "ship", position: { x: 1, y: 0, z: 0 } }],
    getEntityByID: (id) => (id === 777 ? ship : null) }]]) };
  const flights = seams.livingUniverse.inspect.listFlights();
  const escort = flights.find((flight) => flight.flightID === "f-escort");
  const before = JSON.stringify(escort);
  escort.leadEntityID = 777;
  escort.entityIDs = [777];
  const rows = collectFleets(seams, { all: true }, FLEET_NOW).fleets;
  assert.deepStrictEqual(rows.find((row) => row.flightID === "f-escort").nearestAnchor,
    { itemID: 60003760, kind: "station", distanceMeters: 5_000 });
  assert.strictEqual(rows.find((row) => row.flightID === "f-miner").nearestAnchor, null, "not on a grid");
  delete escort.leadEntityID; delete escort.entityIDs;
  assert.strictEqual(JSON.stringify(escort), before, "reading changed nothing");
});

check("a fleet row names its hulls and the fleets it flies with or against", () => {
  const rows = collectFleets(makeFleetSeams(), { all: true }, FLEET_NOW).fleets;
  const miner = rows.find((row) => row.flightID === "f-miner");
  // Hulls by catalogue name, roles as the actor carries them -- and the type
  // behind the name, which is what lets the panel draw the client's own icon
  // beside it rather than a column of words.
  assert.deepStrictEqual(miner.members.map((member) => [member.hull, member.role, member.shipTypeID]),
    [["Rifter", "miner", 587], ["Rifter", "lead", 587]]);
  // The ore held, summed by type, for the "1,240 Fusion S held" line.
  assert.deepStrictEqual(miner.ore, [{ typeID: 209, typeName: "Fusion S", quantity: 1_240 }]);
  assert.strictEqual(miner.expedition.escortFlightID, "f-escort");
  assert.strictEqual(miner.expedition.oreTypeName, "Fusion S");
  assert.strictEqual(miner.expedition.siteSystemID, 30002510);
  assert.strictEqual(miner.expedition.siteAnchorID, 7, "the site's anchor (belt) itemID, read-only, for a scenario's warpTo");
  assert.strictEqual(miner.expedition.beltID, 7, "the belt to warp to: the manifest's, else the site's");

  // The escort names the miner it is escorting from its own side of the fact.
  const escort = rows.find((row) => row.flightID === "f-escort");
  assert.strictEqual(escort.escortsFlightID, "f-miner");
  assert.strictEqual(escort.materialized, true);
  // Both sides of an encounter name each other, across corporations -- so an
  // Amarr commander sees the pirate the escort is fighting.
  assert.deepStrictEqual(escort.contactFlightIDs, ["f-pirate"]);
  const pirate = rows.find((row) => row.flightID === "f-pirate");
  assert.deepStrictEqual(pirate.contactFlightIDs, ["f-escort"]);
  assert.strictEqual(pirate.encounterID, "enc-1");
  // The hauler's ordered guard is named on the hauler. The guard itself still
  // names the miner, because the expedition is the operation it was borrowed
  // for and the traffic order is what it does on the way.
  const hauler = rows.find((row) => row.flightID === "f-hauler");
  assert.deepStrictEqual(hauler.guardFlightIDs, ["f-escort"]);

  // A docked flight with a mission is forming, and is kept.
  const forming = rows.find((row) => row.flightID === "f-forming");
  assert.strictEqual(forming.phase, "docked");
  assert.strictEqual(forming.routeIndex, 0);
});

check("an escort whose mining trip is over names the hauler it guards, not the old miner", () => {
  // The game keeps the closed trip on the escort after the miner's berth
  // releases it; a wing guarding a hauler then still read "Escorting" the miner.
  for (const status of ["complete", "lost", "cancelled"]) {
    const seams = makeFleetSeams();
    const escortFlight = seams.livingUniverse.inspect.listFlights().find((f) => f.flightID === "f-escort");
    escortFlight.lowsecExpedition.status = status;
    const rows = collectFleets(seams, { all: true }, FLEET_NOW).fleets;
    const escort = rows.find((row) => row.flightID === "f-escort");
    assert.strictEqual(escort.escortsFlightID, "f-hauler", `closed trip (${status}) is not named`);
  }
  // A closed trip with no other job names nothing.
  const seams = makeFleetSeams();
  const flights = seams.livingUniverse.inspect.listFlights();
  flights.find((f) => f.flightID === "f-escort").lowsecExpedition.status = "complete";
  delete flights.find((f) => f.flightID === "f-hauler").securityAssignment;
  const escort = collectFleets(seams, { all: true }, FLEET_NOW).fleets.find((row) => row.flightID === "f-escort");
  assert.strictEqual(escort.escortsFlightID, null);
});

check("a wing at work names the ore in the belt it chose, once per belt", () => {
  // The hold is empty for the whole duty -- the runtime settles it as one
  // transaction when the dwell expires -- so the belt's own composition is the
  // only thing that can say what a wing is cutting while you watch it.
  const seams = makeFleetSeams();
  const asked = [];
  seams.livingUniverse.machines.listFlightDutyOre = (flight) => {
    asked.push(String(flight.flightID));
    return [{ typeID: 209, remainingQuantity: 4_000 }];
  };
  const belt = { systemID: 30000142, beltID: 40_000_001, resourceFamily: "ore",
    completedAtMs: 0, cycleNumber: 3 };
  for (const flight of seams.livingUniverse.inspect.listFlights()) {
    if (flight.family === "miner") flight.miningManifest = { ...belt };
  }
  const rows = collectFleets(seams, { all: true }, FLEET_NOW).fleets;

  const miner = rows.find((row) => row.flightID === "f-miner");
  assert.deepStrictEqual(miner.duty.ore, [{ typeID: 209, typeName: "Fusion S" }]);
  // Two mining flights on the same belt is one read, not two: every read goes to
  // the game store, and a corporation's wings cluster onto a handful of belts.
  assert.strictEqual(asked.length, 1, "asked once per flight instead of per belt");
});

check("gas fleet reads use saved task and actual hold custody without touching finite sites", () => {
  const seams = makeFleetSeams(), flight = seams.livingUniverse.inspect.listFlights()[0];
  delete flight.lowsecExpedition;
  flight.phase = "mission_holding";
  flight.gasExpedition = { ownerID: "gas-task", status: "mining", typeID: 209, systemID: flight.currentSystemID,
    instanceID: 4, rotationIndex: 2, site: { siteID: 777, name: "Finite gas fixture" }, requestedUnits: 2000,
    deliveredUnits: 100, cargoLossReceipts: { death: 3 }, destinationStationID: 60003760,
    destinationSystemID: 30000142, lastError: "GAS_SITE_DEFENDERS_ACTIVE" };
  flight.missionJourney = { status: "arrived", destination: { systemID: flight.currentSystemID, anchorID: 777 } };
  flight.capsuleerTaskHold = { taskID: "gas:gas-task", holdUntilMs: FLEET_NOW + 3600000 };
  seams.gasSites = { findGasSites() { throw Error("fleet read discovered supply"); } };
  seams.livingUniverse.machines.listFlightDutyOre = () => { throw Error("gas is not a polled belt"); };
  const before = JSON.stringify(flight);
  const row = collectFleets(seams, { all: true }, FLEET_NOW).fleets.find(row => row.flightID === flight.flightID);
  assert.strictEqual(row.gas.heldUnits, 1240); assert.strictEqual(row.gas.requestedUnits, 2000);
  assert.strictEqual(row.gas.lostUnits, 3); assert.strictEqual(row.gas.deliveredUnits, 100);
  assert.strictEqual(row.gas.holdUntilMs, FLEET_NOW + 3600000); assert.strictEqual(row.gas.instanceID, 4);
  assert.strictEqual(row.gas.generation, 2); assert.strictEqual(row.gas.destinationStationID, 60003760);
  assert.strictEqual(row.gas.blocker, "GAS_SITE_DEFENDERS_ACTIVE");
  assert.strictEqual(row.gas.working, false); assert.strictEqual(row.duty, null, "a saved task hold pauses work");
  assert.strictEqual(JSON.stringify(flight), before, "inspection writes nothing");
  delete flight.capsuleerTaskHold;
  const working = collectFleets(seams, { all: true }, FLEET_NOW).fleets.find(row => row.flightID === flight.flightID);
  assert.strictEqual(working.gas.working, true);
  assert.deepStrictEqual([working.duty.anchorID, working.duty.anchorName, working.duty.resourceFamily], [777, "Finite gas fixture", "gas"]);
  flight.capsuleerGroupRecovery = { phase: "fallback" };
  const recovery = collectFleets(seams, { all: true }, FLEET_NOW).fleets.find(row => row.flightID === flight.flightID);
  assert.strictEqual(recovery.gas.working, false); assert.strictEqual(recovery.duty, null);
  assert.strictEqual(recovery.gas.crewRecoveryPhase, "fallback");
  delete flight.capsuleerGroupRecovery;
  flight.missionJourney.status = "outbound";
  const transit = collectFleets(seams, { all: true }, FLEET_NOW).fleets.find(row => row.flightID === flight.flightID);
  assert.strictEqual(transit.gas.working, false); assert.strictEqual(transit.duty, null);
  flight.gasExpedition.status = "returning";
  const returned = collectFleets(seams, { all: true }, FLEET_NOW + 1).fleets.find(row => row.flightID === flight.flightID);
  assert.strictEqual(returned.duty, null, "an underway wing does not send the operator back to its old cloud");
});

check("a settled duty stops claiming the wing is still cutting", () => {
  // Once the transaction has landed the wing has a hold, and the belt it was
  // cutting is last trip's fact. The panel reads the hold from there.
  const seams = makeFleetSeams();
  seams.livingUniverse.machines.listFlightDutyOre = () => [{ typeID: 209, remainingQuantity: 40 }];
  for (const flight of seams.livingUniverse.inspect.listFlights()) {
    if (flight.family === "miner") {
      flight.miningManifest = { systemID: 30000142, beltID: 40_000_001, resourceFamily: "ore",
        completedAtMs: FLEET_NOW - 1_000, cycleNumber: 3 };
    }
  }
  const miner = collectFleets(seams, { all: true }, FLEET_NOW).fleets
    .find((row) => row.flightID === "f-miner");
  assert.strictEqual(miner.duty.completed, true);
  assert.deepStrictEqual(miner.duty.ore, []);
});

check("a runtime without the belt read costs the ore line, not the duty", () => {
  const seams = makeFleetSeams();
  for (const flight of seams.livingUniverse.inspect.listFlights()) {
    if (flight.family === "miner") {
      flight.miningManifest = { systemID: 30000142, beltID: 40_000_001, resourceFamily: "ore",
        completedAtMs: 0, cycleNumber: 3 };
    }
  }
  const miner = collectFleets(seams, { all: true }, FLEET_NOW).fleets
    .find((row) => row.flightID === "f-miner");
  assert.strictEqual(miner.duty.anchorID, 40_000_001);
  assert.deepStrictEqual(miner.duty.ore, []);
});

check("a convoy's manifest is read once per flight, with the job's own value", () => {
  // Asked of the flight rather than of each hull. `getActorCargo` splits one
  // manifest across the freighters holding it, so summing that back up per
  // flight would be undoing arithmetic the runtime already did -- and the panel
  // would report a three-freighter convoy as carrying three times its job.
  const seams = makeFleetSeams();
  seams.livingEconomy = {
    getFlightCargo: (flight) => (flight.flightID === "f-hauler"
      ? [{ typeID: 209, quantity: 400 }, { typeID: 209, quantity: 600 }] : []),
    getFlightFreightRisk: (flight) => (flight.flightID === "f-hauler"
      ? { valueISK: 412_000_000, riskBand: "lowsec" } : null),
  };
  const rows = collectFleets(seams, { all: true }, FLEET_NOW).fleets;

  const hauler = rows.find((row) => row.flightID === "f-hauler");
  assert.deepStrictEqual(hauler.cargo,
    { items: [{ typeID: 209, typeName: "Fusion S", quantity: 1_000 }], valueISK: 412_000_000 });
  // A flight between jobs carries nothing and is worth nothing, which is not
  // the same claim as a manifest we could not read.
  const miner = rows.find((row) => row.flightID === "f-miner");
  assert.deepStrictEqual(miner.cargo, { items: [], valueISK: 0 });
});

check("a tree with no living economy still answers with fleets", () => {
  // The economy is a separate subsystem and can be off. A convoy then has no
  // manifest to show, and that costs the cargo line rather than the fleet.
  const seams = makeFleetSeams();
  seams.livingEconomy = null;
  const rows = collectFleets(seams, { all: true }, FLEET_NOW).fleets;
  assert.ok(rows.length > 0);
  assert.deepStrictEqual(rows.find((row) => row.flightID === "f-hauler").cargo,
    { items: [], valueISK: 0 });
});

check("a runtime that cannot list flights says so instead of drawing nothing", () => {
  const seams = makeFleetSeams();
  delete seams.livingUniverse.inspect.listFlights;
  const answer = collectFleets(seams, { all: true }, FLEET_NOW);
  assert.strictEqual(answer.available, false);
  assert.match(answer.reason, /does not list its flights/);
  // And no population at all is the same answer /pilots/systems gives.
  const bare = collectFleets(makeSeams({ livingUniverse: null }), { all: true }, FLEET_NOW);
  assert.strictEqual(bare.available, false);
  assert.match(bare.reason, /no Living Universe population/);
});

check("a registered HQ this world never built costs the marker, not the row", () => {
  // A corporation registered to a station the SDE has no record of. Drawing
  // nothing is right; drawing a marker on system zero is not.
  const seams = makeTerritorySeams();
  seams.worldData.getStationByID = () => null;
  const [row] = collectTerritory(seams, {}, TERRITORY_NOW).territories;
  assert.strictEqual(row.registeredHQSystemID, 0);
  assert.strictEqual(row.registeredHQStationName, null);
  assert.strictEqual(row.headquartersDisagree, true, "the disagreement still stands");
});

check("the systems a base may work reach the panel as a list, not as a count", () => {
  // The Territories table prints `operatingSystemIDs.length` and nothing else,
  // so the map is the first reader of the list itself. If anything between the
  // audit and the payload trimmed it, the table would carry on looking correct
  // and the map would draw nothing.
  const [row] = collectTerritory(makeTerritorySeams(), {}, TERRITORY_NOW).territories;
  assert.deepStrictEqual(row.bases[0].operatingSystemIDs, [30002659, 30000142]);
  assert.deepStrictEqual(row.bases[1].operatingSystemIDs, [30000142]);
  assert.strictEqual(row.bases[1].hostingReason, "Allied corporation grants docking");
});

check("a corporation that cannot re-ship its pilots carries that beside its forces", () => {
  const seams = makeTerritorySeams();
  seams.livingUniverse.inspect.getReplacementCoverageByCorporation = () => ({
    corporations: [{
      corporationID: 1000001, actors: 40, actorsWithHullGaps: 6, hullCoveragePercent: 85,
    }],
  });
  const result = collectTerritory(seams, {}, TERRITORY_NOW);
  const [row] = result.forcesByCorporation;
  assert.strictEqual(row.grounded, 1);
  assert.deepStrictEqual(row.shortfall, { pilots: 40, withHullGaps: 6, hullCoveragePercent: 85 });
});

check("no territorial runtime, and a walk that throws, both cost the tab only", () => {
  const missing = makeTerritorySeams();
  delete missing.livingUniverse.inspect.listTerritorialActivity;
  const absent = collectTerritory(missing, {}, TERRITORY_NOW);
  assert.strictEqual(absent.ok, true);
  assert.strictEqual(absent.available, false);
  assert.deepStrictEqual(absent.areas, []);
  assert.match(absent.reason, /no Living Universe territorial runtime/);

  const broken = makeTerritorySeams();
  broken.livingUniverse.inspect.listTerritorialActivity = () => { throw new Error("mid-resize"); };
  const failed = collectTerritory(broken, {}, TERRITORY_NOW);
  assert.strictEqual(failed.available, false);
  assert.match(failed.reason, /mid-resize/);
});

check("territories are optional context, so losing them keeps the activity", () => {
  const seams = makeTerritorySeams();
  seams.livingUniverse.inspect.getCorporateTerritories = () => { throw new Error("no audit"); };
  const result = collectTerritory(seams, {}, TERRITORY_NOW);
  assert.strictEqual(result.available, true);
  assert.deepStrictEqual(result.territories, []);
  assert.strictEqual(result.hunts.length, 1);
});

check("an older runtime's rows are paged out in full, not clipped by its own cap", () => {
  // The fallback branch, against a runtime that predates `selectionVersion` and
  // clamps every page to a thousand rows however large a limit it is handed.
  // Asking it for 100,000 got a thousand back, and the reductions below then
  // computed a complete-looking answer over a truncated set: the map painted
  // 1,000 of 1,001 and the missing pilot's system went dark.
  const inspector = require(path.join(__dirname,
    "../../server/src/space/npc/ambientTraffic/livingUniverseInspector"));
  const seams = makeSeams();
  const state = { actors: {}, flights: {} };
  for (let i = 0; i < 1001; i += 1) {
    const id = String(i).padStart(4, "0");
    const f = livingFlight({ flightID: `f-${id}`, homeSystemID: 30000142,
      currentSystemID: i === 1000 ? 30002659 : 30000142, phase: "docked" });
    const a = livingActor({ actorID: `a-${id}`, flightID: f.flightID });
    state.actors[a.actorID] = a;
    state.flights[f.flightID] = f;
  }
  // Rows and facets only -- no `selectionVersion`, no reductions, and a page
  // the far side clamps whatever it is asked for.
  seams.livingUniverse.inspect.listPilots = (options) => {
    const page = inspector.listPilots(state, {}, options);
    return { pilots: page.pilots, scanned: page.scanned, facets: page.facets };
  };
  seams.livingUniverse.inspect.resolveActorPresence = (actor) =>
    inspector.resolveActorPresence(state, actor, { resolveFlightAssignment: () => "freight" });
  seams.livingEconomy.getActorCargo = () => [];
  seams.livingUniverse.machines.getActorMiningHold = () => [];

  const map = collectPilotSystems(seams, { role: "raider" });
  assert.strictEqual(map.matched, 1001);
  assert.strictEqual(map.systems.reduce((sum, row) => sum + row.pilots, 0), 1001);
  assert.strictEqual(map.systems.find((row) => row.systemID === 30002659).pilots, 1);
});

check("paging a cargo-filtered list continues rather than restarting", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.listPilots = () => ({
    scanned: 3, matched: 3,
    pilots: [
      { actor: { ...VIRTUAL_ACTOR, actorID: "a" }, flight: VIRTUAL_FLIGHT, systemID: 30000142 },
      { actor: { ...VIRTUAL_ACTOR, actorID: "b" }, flight: VIRTUAL_FLIGHT, systemID: 30000142 },
      { actor: { ...VIRTUAL_ACTOR, actorID: "c" }, flight: VIRTUAL_FLIGHT, systemID: 30000142 },
    ],
  });
  const second = collectUniversePilots(seams, { hasCargo: true, limit: 2, page: 1 });
  assert.deepStrictEqual(second.pilots.map((pilot) => pilot.actorID), ["c"]);
  // The page served is the page asked for: on this path the paging is the
  // panel's own, so the runtime's offset is not the question.
  assert.strictEqual(second.page, 1);
  assert.strictEqual(second.pages, 2);
});

check("an empty result names the filter that emptied it", () => {
  const seams = makeSeams();
  seams.livingEconomy.getActorCargo = () => [];
  const result = collectUniversePilots(seams, { hasCargo: true });
  assert.strictEqual(result.pilots.length, 0);
  assert.match(result.reason, /carrying anything/);
  // Without the filter the same population is not empty, so the wording above
  // is not standing in for "no pilots at all".
  assert.strictEqual(collectUniversePilots(seams, {}).pilots.length, 1);
});

check("an unfiltered row still says whether it is loaded", () => {
  // The pip on the list is drawn from this, so it has to be there when nobody
  // asked to filter on it.
  const result = collectUniversePilots(makeSeams(), {});
  assert.strictEqual(result.pilots[0].carryingCargo, true);
});

check("the map can be asked where the loaded ships are, on its own", () => {
  const seams = makeSeams();
  const loaded = { ...VIRTUAL_FLIGHT, flightID: "loaded" };
  seams.livingUniverse.inspect.listPilots = () => ({
    scanned: 2, matched: 2,
    pilots: [
      { actor: VIRTUAL_ACTOR, flight: VIRTUAL_FLIGHT, systemID: 30000142 },
      { actor: VIRTUAL_ACTOR, flight: loaded, systemID: 30002659 },
    ],
  });
  seams.livingEconomy.getActorCargo = (_actor, flight) => (flight.flightID === "loaded"
    ? [{ typeID: 209, quantity: 200, singleton: false }]
    : []);

  // Cargo alone is a filter, so it paints the map without a role or a hull.
  const result = collectPilotSystems(seams, { hasCargo: true });
  assert.deepStrictEqual(result.systems,
    [{ systemID: 30002659, pilots: 1, inSpace: 1, materialized: 0, docked: 0 }]);
  assert.strictEqual(result.matched, 1);
});

check("a tree with no Living Universe says so rather than reporting an empty cluster", () => {
  const seams = makeSeams();
  seams.livingUniverse = null;
  const result = collectPilotSystems(seams, { role: "raider" });
  assert.strictEqual(result.available, false);
  assert.match(result.reason, /no Living Universe population/);
});

check("a capped search reports how many it matched, not just how many it drew", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.listPilots = () => ({
    pilots: [], scanned: 5000, matched: 812,
  });
  const result = collectUniversePilots(seams, { text: "hauler" });
  assert.strictEqual(result.matched, 812);
  assert.strictEqual(result.scanned, 5000);
  assert.match(result.reason, /No pilot matches/);
});

check("a page is the runtime's slice of the sorted set, not this file's", () => {
  // Paging here would page through whatever the cap returned, for ever. The
  // runtime holds the sorted match set, so the offset goes to it.
  const seams = makeSeams();
  let asked = null;
  seams.livingUniverse.inspect.listPilots = (options) => {
    asked = options;
    return { pilots: [], scanned: 5000, matched: 812, offset: options.offset };
  };
  const result = collectUniversePilots(seams, { limit: 100, page: 3 });
  assert.strictEqual(asked.offset, 300);
  assert.strictEqual(asked.limit, 100);
  assert.strictEqual(result.page, 3);
  assert.strictEqual(result.pageSize, 100);
  // Nine pages of a hundred, and the ninth is short. The page says "page 4 of
  // 9" off this, and Next stops rather than walking off the end.
  assert.strictEqual(result.pages, 9);
});

check("an older runtime that cannot page is reported at the page it served", () => {
  // Without `offset` support the runtime hands back page one every time.
  // Claiming to be on page four while showing page one is the one answer worse
  // than not paging at all.
  const seams = makeSeams();
  seams.livingUniverse.inspect.listPilots = () => ({
    pilots: [], scanned: 5000, matched: 812,
  });
  assert.strictEqual(collectUniversePilots(seams, { limit: 100, page: 3 }).page, 0);
});

check("a page past the last one says so rather than reading as an empty search", () => {
  const seams = makeSeams();
  seams.livingUniverse.inspect.listPilots = () => ({
    pilots: [], scanned: 5000, matched: 812, offset: 900,
  });
  const result = collectUniversePilots(seams, { limit: 100, page: 9 });
  assert.match(result.reason, /past the last one/);
});

check("a row carries the fitted ship's numbers, and says when they are the hull's", () => {
  // The catalogue hull is the wrong answer and measurably so: every doctrine in
  // the registry differs from its own fitted state, the median by 48% on align
  // time. A row that printed the hull as though it were the fit would be wrong
  // on every ship in the cluster.
  const physics = collectUniversePilots(makeSeams(), {}).pilots[0].physics;
  assert.strictEqual(physics.source, "fitted");
  assert.strictEqual(physics.alignSeconds, 3.4);
  assert.strictEqual(physics.warpAU, 5);
  // The ore hold is most of why a Miasmos is worth flying, and the general
  // cargo number alone hides it.
  assert.strictEqual(physics.specialHoldM3, 5000);

  const seams = makeSeams();
  seams.fittedShipProfile.resolveActorFittedProfile = () => ({
    source: "hull", cargoCapacityM3: 0, alignTimeSeconds: 20, warpSpeedAU: 3,
    maxVelocity: 120, holdCapacities: {},
  });
  assert.strictEqual(collectUniversePilots(seams, {}).pilots[0].physics.source, "hull");
});

check("a fit that cannot be built costs the row its physics, not the row", () => {
  const seams = makeSeams();
  seams.fittedShipProfile.resolveActorFittedProfile = () => {
    throw new Error("no free slot for module type 3244");
  };
  const result = collectUniversePilots(seams, {});
  assert.strictEqual(result.pilots.length, 1);
  assert.strictEqual(result.pilots[0].physics, null,
    "null reads as unknown; zero would read as a ship that carries nothing");
});

check("a tree with no Living Universe turns the pilot list off rather than failing", () => {
  const seams = makeSeams({ livingUniverse: null });
  const result = collectUniversePilots(seams, {});
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.available, false);
  assert.deepStrictEqual(result.pilots, []);
  assert.strictEqual(collectFitDetail(seams, { actorID: "actor-1" }).available, false);
});

// ---- the alliance skirmish button ----
//
// What is ours here is deciding whether the press is possible and where the
// fight goes. Staging the wings themselves belongs to allianceSkirmish.js, so
// the seam is stubbed and what is asserted is the arguments it is handed.

function makeSkirmishSeams(overrides = {}) {
  const staged = [];
  const seams = makeSeams({
    allianceAi: {
      staged,
      spawnSkirmish(options) {
        staged.push(options);
        return {
          success: true,
          cleared: 0,
          hullsPerSide: 5,
          engaged: 10,
          skirmish: {
            systemID: options.systemID,
            raid: { allianceName: "Otosela Compact", hulls: 5 },
            defence: { allianceName: "Uemon Directorate", hulls: 5 },
          },
        };
      },
    },
    space: {
      getTargets: () => [],
      getSceneForSession: () => ({
        systemID: 30000196,
        getShipEntityForSession: () => FIT_SHIP_ENTITY,
        getEntityByID: () => null,
      }),
    },
    ...overrides,
  });
  return seams;
}

check("a skirmish is staged on the character's own scene and position", () => {
  const seams = makeSkirmishSeams();
  const result = performAllianceSkirmish(seams, { characterID: 90000001 });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, true);
  assert.deepStrictEqual(seams.allianceAi.staged, [
    {
      systemID: 30000196,
      position: FIT_SHIP_ENTITY.position,
      hullsPerSide: undefined,
      shipClass: undefined,
      separationMeters: undefined,
    },
  ]);
  assert.match(result.body.message, /Otosela Compact raid \(5\)/);
  assert.match(result.body.message, /Uemon Directorate defence \(5\)/);
});

check("a tree with no alliance AI says so rather than throwing", () => {
  const seams = makeSkirmishSeams({ allianceAi: null });
  const result = performAllianceSkirmish(seams, { characterID: 90000001 });
  assert.strictEqual(result.statusCode, 400);
  assert.strictEqual(result.body.success, false);
  assert.match(result.body.message, /no alliance AI/);
});

check("a character who is not logged in is refused before the spawn", () => {
  const seams = makeSkirmishSeams();
  const result = performAllianceSkirmish(seams, { characterID: 90000002 });
  assert.strictEqual(result.statusCode, 409);
  assert.deepStrictEqual(seams.allianceAi.staged, []);
});

check("a docked character is refused, because a fight needs a grid", () => {
  const seams = makeSkirmishSeams({
    space: {
      getTargets: () => [],
      getSceneForSession: () => ({
        systemID: 30000196,
        getShipEntityForSession: () => null,
        getEntityByID: () => null,
      }),
    },
  });
  const result = performAllianceSkirmish(seams, { characterID: 90000001 });
  assert.strictEqual(result.statusCode, 409);
  assert.match(result.body.message, /not in space/);
  assert.deepStrictEqual(seams.allianceAi.staged, []);
});

check("a refused stage is reported in the alliance module's own words", () => {
  const seams = makeSkirmishSeams({
    allianceAi: {
      staged: [],
      spawnSkirmish: () => ({ success: false, errorMsg: "raid wing: SPAWN_REFUSED" }),
    },
  });
  const result = performAllianceSkirmish(seams, { characterID: 90000001 });
  assert.strictEqual(result.statusCode, 409);
  assert.match(result.body.message, /SPAWN_REFUSED/);
});

// ---- the FC fleet duel button ----
//
// Same division of labour as the skirmish: this bridge decides whether the
// press is possible and where the fleets go; allianceFcFleet.js owns the
// commanders, the anchoring and the fight.

function makeFcDuelSeams(overrides = {}) {
  const staged = [];
  return makeSeams({
    allianceAi: {
      staged,
      spawnFcDuel(options) {
        staged.push(options);
        return {
          success: true,
          cleared: 0,
          duel: {
            systemID: options.systemID,
            fleets: [
              { allianceName: "Otosela Compact", ticker: "OTSC", lineHulls: 5 },
              { allianceName: "Uemon Directorate", ticker: "UEMD", lineHulls: 5 },
            ],
          },
        };
      },
    },
    space: {
      getTargets: () => [],
      getSceneForSession: () => ({
        systemID: 30000196,
        getShipEntityForSession: () => FIT_SHIP_ENTITY,
        getEntityByID: () => null,
      }),
    },
    ...overrides,
  });
}

check("an FC duel is staged on the character's own scene and position", () => {
  const seams = makeFcDuelSeams();
  const result = performFcDuel(seams, { characterID: 90000001 });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, true);
  assert.deepStrictEqual(seams.allianceAi.staged, [
    {
      systemID: 30000196,
      position: FIT_SHIP_ENTITY.position,
      lineHullsPerSide: undefined,
      shipClass: undefined,
      separationMeters: undefined,
      stationStepMeters: undefined,
    },
  ]);
  assert.match(result.body.message, /Otosela Compact FC fleet \(1\+5\)/);
  assert.match(result.body.message, /Uemon Directorate FC fleet \(1\+5\)/);
});

check("an FC duel on a tree with no alliance AI says so rather than throwing", () => {
  const seams = makeFcDuelSeams({ allianceAi: null });
  const result = performFcDuel(seams, { characterID: 90000001 });
  assert.strictEqual(result.statusCode, 400);
  assert.match(result.body.message, /no alliance AI/);
});

check("an FC duel for an offline character is refused before the spawn", () => {
  const seams = makeFcDuelSeams();
  const result = performFcDuel(seams, { characterID: 90000002 });
  assert.strictEqual(result.statusCode, 409);
  assert.deepStrictEqual(seams.allianceAi.staged, []);
});

check("an FC duel for a docked character is refused, because fleets need a grid", () => {
  const seams = makeFcDuelSeams({
    space: {
      getTargets: () => [],
      getSceneForSession: () => ({
        systemID: 30000196,
        getShipEntityForSession: () => null,
        getEntityByID: () => null,
      }),
    },
  });
  const result = performFcDuel(seams, { characterID: 90000001 });
  assert.strictEqual(result.statusCode, 409);
  assert.match(result.body.message, /not in space/);
  assert.deepStrictEqual(seams.allianceAi.staged, []);
});

check("a refused FC duel is reported in the alliance module's own words", () => {
  const seams = makeFcDuelSeams({
    allianceAi: {
      staged: [],
      spawnFcDuel: () => ({ success: false, errorMsg: "OTSC: FC hull: SPAWN_REFUSED" }),
    },
  });
  const result = performFcDuel(seams, { characterID: 90000001 });
  assert.strictEqual(result.statusCode, 409);
  assert.match(result.body.message, /SPAWN_REFUSED/);
});

// ---- the mixed doctrine duel button ----
//
// Same shape as the FC duel: the bridge owns where the fleets go, and the
// mixed spawner owns the composition. The class is the panel's fixed choice,
// not a free field.

function makeMixedDuelSeams(overrides = {}) {
  const staged = [];
  return makeSeams({
    allianceAi: {
      staged,
      spawnMixedDuel(options) {
        staged.push(options);
        return {
          success: true,
          cleared: 0,
          duel: {
            systemID: options.systemID,
            fleets: [
              { allianceName: "Amarr", lineHulls: 5 },
              { allianceName: "Caldari", lineHulls: 5 },
            ],
          },
        };
      },
    },
    space: {
      getTargets: () => [],
      getSceneForSession: () => ({
        systemID: 30000196,
        getShipEntityForSession: () => FIT_SHIP_ENTITY,
        getEntityByID: () => null,
      }),
    },
    ...overrides,
  });
}

check("a mixed duel is staged on the character's own scene and position", () => {
  const seams = makeMixedDuelSeams();
  const result = performMixedDuel(seams, { characterID: 90000001, shipClass: "battleship" });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.success, true);
  assert.deepStrictEqual(seams.allianceAi.staged, [
    {
      systemID: 30000196,
      position: FIT_SHIP_ENTITY.position,
      // No order of battle sent, so the spawner falls back to the old
      // symmetric split.
      sides: undefined,
      lineHullsPerSide: undefined,
      shipClass: "battleship",
      separationMeters: undefined,
    },
  ]);
  assert.match(result.body.message, /Amarr \(1\+5\)/);
  assert.match(result.body.message, /Caldari \(1\+5\)/);
});

// ACDF (issue 639): the bridge builds each side as a null-prototype map, so a "__proto__" key from a JSON body stays an own key.
// Expected values are built the same way so deepStrictEqual still compares prototypes (null on both sides).
function nullProto(value) {
  if (!value || typeof value !== "object") return value;
  const copy = Object.create(null);
  for (const [key, inner] of Object.entries(value)) copy[key] = nullProto(inner);
  return copy;
}

check("a mixed duel forwards each side's order of battle, and every key the spawner may refuse by name", () => {
  const seams = makeMixedDuelSeams();
  const result = performMixedDuel(seams, {
    characterID: 90000001,
    separationMeters: 30000,
    sides: [
      { battleship: { sniper: 5, brawler: 10 }, cruiser: { sniper: 5, brawler: 0 } },
      { cruiser: { brawler: 15 }, dreadnought: { brawler: 3 }, battleship: { tackle: 2 } },
    ],
  });
  assert.strictEqual(result.statusCode, 200);
  assert.deepStrictEqual(seams.allianceAi.staged[0].sides, [
    nullProto({ battleship: { sniper: 5, brawler: 10 }, cruiser: { sniper: 5 } }),
    // Unknown classes and roles are KEPT (ACDF, issue 639): dreadnought and the battleship tackle pair travel to the
    // spawner, which refuses them by name instead of the count going quietly missing. Zero counts are still dropped.
    nullProto({ cruiser: { brawler: 15 }, dreadnought: { brawler: 3 }, battleship: { tackle: 2 } }),
  ]);
  assert.strictEqual(seams.allianceAi.staged[0].separationMeters, 30000);
});

check("a mixed duel with only one side given still sends two", () => {
  const seams = makeMixedDuelSeams();
  performMixedDuel(seams, {
    characterID: 90000001,
    sides: [{ battleship: { sniper: 4 } }],
  });
  assert.deepStrictEqual(seams.allianceAi.staged[0].sides, [
    nullProto({ battleship: { sniper: 4 } }),
    nullProto({}),
  ]);
});

check("a mixed duel on a tree with no alliance AI says so rather than throwing", () => {
  const seams = makeMixedDuelSeams({ allianceAi: null });
  const result = performMixedDuel(seams, { characterID: 90000001 });
  assert.strictEqual(result.statusCode, 400);
  assert.match(result.body.message, /no alliance AI/);
});

// ---- the universe readout ----
// Living Universe, the living economy and the module host are all stubbed. What
// is under test is the translation: which of getStatus()'s many fields reach the
// panel, what a switched-off subsystem reports instead of a zero, and the
// settings write -- its revision guard, its refusals, and the difference between
// a config key and the one setting that is not one.

const UNIVERSE_STATUS = {
  enabled: true,
  populationTarget: 5000,
  actorCount: 4998,
  flightCount: 2789,
  materializedShips: 6,
  physicalBudget: { global: 6, limit: 120 },
  pilotPresence: {
    in_space_materialized: 6,
    in_space_virtual: 3190,
    docked_offline: 1800,
    offline: 2,
  },
  roles: { miner: 1200, hauler: 1550 },
  phases: { docked: 1800, duty: 213 },
  factions: { "Amarr Empire": 1200 },
  populationAllocation: {
    allocationPolicyRevision: 2,
    coveragePolicyApplied: true,
    coverage: {
      target: 5000,
      complete: true,
      roleCoverage: { required: 108, filled: 108 },
      roleCells: [{
        factionID: 500001, factionName: "Amarr Empire", role: "hauler",
        corporationID: 1000002, corporationName: "Caldari Hauling",
        operatingFamily: "hauler", targetActors: 20, actualActors: 20,
        shortfall: 0, fallbackActors: 2, fallbackReasons: { "same-faction fallback": 2 },
        policyReason: "same-faction role specialist", filled: true,
      }],
      missing: [],
    },
    migration: {
      allocationPolicyRevision: 2,
      pendingFlightKeys: [{ key: "future-flight" }],
      grandfatheredBusyFlightIDs: ["busy-flight"],
      pendingRetirementFlights: [{ flightID: "busy-flight", blockers: ["active freight"] }],
      lastReconciledAtMs: 1234,
    },
    pendingStockReturns: 3,
  },
  systems: { 30000142: 145, 30002200: 12 },
  localPilotCount: 3196,
  replacementHolds: { activeFlights: 2 },
  replacementCoverage: { covered: true },
  metrics: { passes: 900 },
  hostility: { enabled: true },
  campaigns: [],
  offGridAcceleration: { travelTimeMultiplier: 1 },
  // The real shape of livingConflictRuntime.getStatus(): `active` is the count
  // and `activeEncounters` beside it is the array of records. Stubbing both is
  // the point -- reading the array as the count coerces to zero and the card
  // says "no fights" during a war.
  conflict: {
    enabled: true,
    active: 47,
    activeEncounters: new Array(47).fill({ phase: "active" }),
    pendingEvidence: 3,
    nextEncounterInSeconds: 40,
    roaming: { enabled: true, groups: 96, activeCamps: 4, groupLimit: 96, campLimit: 6 },
  },
};

// A config stub with the three methods the settings authority uses. `written`
// records what saveConfig was handed, which is the only way to tell a save that
// happened from one that was reported.
function makeConfigStub(overrides = {}) {
  const values = {
    livingUniverseMaxMaterializedGlobal: 120,
    livingConflictRoamingEnabled: true,
    ...overrides.values,
  };
  const sources = {
    livingUniverseMaxMaterializedGlobal: "config/xeve.json",
    livingConflictRoamingEnabled: "default",
    ...overrides.sources,
  };
  const written = [];
  return Object.assign(values, {
    written,
    getConfigDefinitions: () => [
      { key: "livingUniverseMaxMaterializedGlobal", configFile: "xeve" },
      { key: "livingConflictRoamingEnabled", configFile: "xeve" },
      { key: "playerCorpRecruitmentRate", configFile: "xeve" },
    ],
    getConfigStateSnapshot: () => ({ sources }),
    saveConfig(rawValues, options) {
      if (overrides.refuse) {
        const error = new Error("refused");
        error.errors = [overrides.refuse];
        throw error;
      }
      written.push({ rawValues, options });
      Object.assign(values, rawValues);
    },
  });
}

function makeUniverseSeams(overrides = {}) {
  invalidateUniverseCache();
  const resized = [];
  return makeSeams({
    config: makeConfigStub(overrides.config),
    livingUniverse: {
      resized,
      getStatus: () => ({ ...UNIVERSE_STATUS, ...overrides.status }),
      resizePopulation(target) {
        resized.push(target);
        return { actorCount: target, flightCount: Math.trunc(target / 2) };
      },
    },
    livingEconomy: {
      getStatus: () => ({
        enabled: true, stations: 40, goods: 120, routes: 60,
        activeJobs: 31, pendingMiningDeposits: 4, stockRows: 900,
        lastPulseAtMs: 1, lastPulseError: null,
        industry: { activeJobs: 7, workforce: { careerCoverage: {
          required: 9, filled: 8, complete: false,
          allocatedManufacturerIdentities: 81,
          intrinsicallyCapableManufacturers: 81,
          intrinsicManufacturingCapableManufacturers: 81,
          intrinsicResearchCapableManufacturers: 81,
          manufacturersWithUsableIndustryWork: 34,
          workOperationalManufacturers: 0,
          workStatus: "unknown",
          workAvailabilityBlockers: ["NO_REAL_PRODUCTION_STATION_OR_WORK_PATH"],
          cells: [{
            factionID: 500001, targetPilots: 10, pilots: 9,
            allocatedManufacturerIdentities: 10, intrinsicallyCapable: 9,
            intrinsicManufacturingPilots: 9, intrinsicResearchPilots: 9,
            usableIndustryWorkPilots: 0, workOperationalPilots: 0,
            productionSlots: 47, researchSlots: 18,
            workStatus: "unavailable",
            workAvailabilityBlockers: {
              "NO_REAL_PRODUCTION_STATION_OR_WORK_PATH": 10,
            },
          }],
        } } },
        marketBatches: {},
      }),
    },
    moduleHost: {
      getDefaultLivingModuleHost: () => ({
        getStatus: () => ({
          moduleCount: 9, enabledCount: 7,
          modules: [{ id: "mining", enabled: true, gateKey: "x", sinceLastTickMs: 10 }],
        }),
      }),
    },
    ...overrides.seams,
  });
}

check("LU JOB M5c: past its window the panel's /universe serves the kept status and reads the next one as its own task", () => {
  const seams = makeUniverseSeams();
  let reads = 0, serial = 1;
  const getStatus = seams.livingUniverse.getStatus;
  seams.livingUniverse.getStatus = (...args) => { reads++; return getStatus(...args); };
  seams.livingUniverse.inspect = { getWorldSerial: () => serial };
  const tasks = [];
  const schedule = (task) => tasks.push(task);
  const ask = (nowMs) => collectUniverse(seams, nowMs, { offRequest: true, schedule });
  assert.strictEqual(ask(1_000).statusAgeMs, 0);
  assert.strictEqual(reads, 1, "no kept status: read at once");
  const kept = ask(33_000);
  assert.strictEqual(reads, 1, "past the 30 s window (+1.5 s poll slack) the request itself reads nothing (it was ~90 ms of a 105-125 ms answer at 10k)");
  assert.strictEqual(kept.statusAgeMs, 32_000, "the kept status, with its age");
  assert.strictEqual(kept.running, true);
  ask(33_001);
  assert.strictEqual(tasks.length, 1, "one read scheduled, however many requests arrive meanwhile");
  tasks.shift()();
  assert.strictEqual(reads, 2, "the next status is read in its own task");
  assert.strictEqual(ask(33_002).statusAgeMs, 2, "and served, aged from the request that asked for it");
  assert.strictEqual(service.__testing.universeStatusRefreshing(), false);
  // Older than the cap, or another world: read at once, as before.
  ask(33_000 + service.__testing.UNIVERSE_STATUS_STALE_MAX_MS);
  assert.strictEqual(reads, 3, "older than the cap: read at once");
  serial++;
  assert.strictEqual(ask(33_000 + service.__testing.UNIVERSE_STATUS_STALE_MAX_MS + 40_000).statusAgeMs, 0, "another world: read at once");
  assert.strictEqual(reads, 4);
  assert.strictEqual(tasks.length, 0);
  // Every other reader keeps the plain window rule.
  collectUniverse(seams, 33_000 + service.__testing.UNIVERSE_STATUS_STALE_MAX_MS + 80_000);
  assert.strictEqual(reads, 5);
  invalidateUniverseCache();
});

check("the universe readout carries the counts a player would ask for", () => {
  const universe = collectUniverse(makeUniverseSeams());
  assert.strictEqual(universe.running, true);
  assert.strictEqual(universe.population.actors, 4998);
  assert.strictEqual(universe.population.flights, 2789);
  assert.strictEqual(universe.population.materializedShips, 6);
  assert.strictEqual(universe.population.systemsWithPilots, 2);
  assert.strictEqual(universe.conflict.encounters, 47);
  assert.strictEqual(universe.conflict.activeCamps, 4);
  assert.strictEqual(universe.replacement.holds, 2);
  assert.strictEqual(universe.population.allocation.roleCoverage.filled, 108);
  assert.strictEqual(universe.population.allocation.roleCells[0].fallbackReasons["same-faction fallback"], 2);
  assert.strictEqual(universe.population.allocation.migration.pendingRetirementFlights[0].blockers[0], "active freight");
  assert.strictEqual(universe.economy.manufacturerCapacity.cells[0].productionSlots, 47);
  assert.strictEqual(universe.economy.manufacturerCapacity.cells[0].intrinsicManufacturingCapable, 9);
  assert.strictEqual(universe.economy.manufacturerCapacity.cells[0].usableIndustryWork, 0);
  assert.strictEqual(universe.economy.manufacturerCapacity.workStatus, "unknown");
});

check("presence splits physical from virtual rather than counting between-systems", () => {
  // dhaginator's companion has a "between systems" card because a crossing
  // pilot carries no system in his sidecar. Ours does -- virtual_crossing is
  // still in the system it left -- so that card would always read zero. The
  // split that no EVE client can answer is physical against virtual.
  const presence = collectUniverse(makeUniverseSeams()).population.presence;
  assert.strictEqual(presence.physical, 6);
  assert.strictEqual(presence.virtual, 3190);
  assert.strictEqual(presence.inSpace, 3196);
  assert.strictEqual(presence.docked, 1800);
  assert.strictEqual(presence.unassigned, 2);
});

check("the four cards his page holds for C4/C5 are counts here", () => {
  // Industry, corporation work, the public market and physical AI are gated in
  // his C3 candidate and print HELD. This tree shipped all four, so porting the
  // literal strings would have printed HELD over working systems.
  const universe = collectUniverse(makeUniverseSeams());
  assert.strictEqual(universe.economy.running, true);
  assert.strictEqual(universe.economy.activeJobs, 31);
  assert.strictEqual(universe.economy.industryJobs, 7);
  assert.strictEqual(universe.economy.stockRows, 900);
  assert.strictEqual(universe.modules.enabledCount, 7);
});

check("the universe readout projects the host's per-module counters, and zeros for a module that has none", () => {
  const metrics = { passes: 41, totalDurationMs: 123.5, lastDurationMs: 2.5, awaitingProducerPasses: 3, deferredPasses: 5, maxDeferralMs: 1800 };
  const status = { moduleCount: 2, enabledCount: 2, modules: [
    { id: "pirateHunts", enabled: true, gateKey: "x", sinceLastTickMs: 10, metrics },
    { id: "bare", enabled: true, gateKey: "y", sinceLastTickMs: null },
  ] };
  const universe = collectUniverse(makeUniverseSeams({ seams: {
    moduleHost: { getDefaultLivingModuleHost: () => ({ getStatus: () => status }) },
  } }));
  assert.deepStrictEqual(
    { ...universe.modules.modules[0] },
    { id: "pirateHunts", enabled: true, gateKey: "x", sinceLastTickMs: 10, ...metrics });
  assert.strictEqual(universe.modules.modules[1].passes, 0);
  assert.strictEqual(universe.modules.modules[1].maxDeferralMs, 0);
  assert.deepStrictEqual(Object.keys(metrics).sort(), ["awaitingProducerPasses", "deferredPasses", "lastDurationMs", "maxDeferralMs", "passes", "totalDurationMs"]);
  assert.strictEqual(status.modules[0].metrics, metrics, "read-only: the host's status object is not touched");
});

check("LU JOB M: the universe readout asks the module host for its own fields only (no module status walks)", () => {
  const asked = [];
  const status = { moduleCount: 1, enabledCount: 1, modules: [{ id: "livingUniverse", enabled: true, gateKey: "x", sinceLastTickMs: 1 }] };
  const universe = collectUniverse(makeUniverseSeams({ seams: {
    moduleHost: { getDefaultLivingModuleHost: () => ({ getStatus: (...args) => { asked.push(args); return status; } }) },
  } }));
  assert.strictEqual(asked.length, 1);
  assert.deepStrictEqual(asked[0][1], { details: false }, "details:false - the list never reads a module's detail");
  assert.strictEqual(universe.modules.modules[0].id, "livingUniverse");
});

check("LU JOB M (R7 MUST 1): golden - the universe 'modules' payload is byte-identical with details:false", () => {
  const { createLivingModuleHost } = require(path.join(
    __dirname, "..", "..", "server", "src", "space", "npc", "ambientTraffic", "livingModuleHost"));
  const host = createLivingModuleHost({ config: { aEnabled: true, bEnabled: false }, log: { warn() {}, info() {}, error() {} } });
  let walks = 0;
  host.register({ id: "a", gateKey: "aEnabled", order: 1, tick() {}, status() { walks += 1; return { census: "walked" }; } });
  host.register({ id: "b", gateKey: "bEnabled", order: 2, tick() {}, status() { walks += 1; return null; } });
  host.tickAll({}, 1_000);
  const withDetails = collectUniverse(makeUniverseSeams({ seams: {
    moduleHost: { getDefaultLivingModuleHost: () => ({ getStatus: (now) => host.getStatus(now) }) },
  } }), 5_000).modules;
  assert.strictEqual(walks, 2, "the old call asked both modules");
  const light = collectUniverse(makeUniverseSeams({ seams: {
    moduleHost: { getDefaultLivingModuleHost: () => host },
  } }), 5_000).modules;
  assert.strictEqual(walks, 2, "the Monitor's call asks no module");
  assert.strictEqual(JSON.stringify(light), JSON.stringify(withDetails));
});

check("an item failure reaches the Monitor while the economy continues reporting active work", () => {
  const stageFailures={miningSettlement:{failures:604,suppressedWarnings:1,bootAtMs:2000,failuresSinceBoot:0,
    lastFailure:{itemID:"deposit-7",error:"old custody failure",atMs:1000}},
    oreReprocessing:{failures:3,bootAtMs:2000,failuresSinceBoot:1,
      lastFailure:{itemID:"run-8",error:"refinery unavailable this boot",atMs:3000}}};
  const seams=makeUniverseSeams();
  const status=seams.livingEconomy.getStatus();
  seams.livingEconomy.getStatus=()=>({...status,stageFailures});
  const universe=collectUniverse(seams);
  assert.deepStrictEqual(universe.economy.stageFailures,stageFailures);
  assert.strictEqual(universe.economy.running,true);
  assert.strictEqual(universe.economy.activeJobs,31);
  assert.strictEqual(universe.economy.lastPulseError,null);
});

check("a switched-off economy reports why, not a zero", () => {
  const seams = makeUniverseSeams();
  seams.livingEconomy = { getStatus: () => ({ enabled: false }) };
  const universe = collectUniverse(seams);
  assert.strictEqual(universe.economy.running, false);
  assert.match(universe.economy.reason, /livingEconomyEnabled/);
});

check("an economy that throws does not take the whole readout with it", () => {
  const seams = makeUniverseSeams();
  seams.livingEconomy = { getStatus() { throw new Error("pulse exploded"); } };
  const universe = collectUniverse(seams);
  assert.strictEqual(universe.running, true);
  assert.strictEqual(universe.population.actors, 4998);
  assert.match(universe.economy.reason, /pulse exploded/);
});

check("Living Universe switched off is a state, not a failure", () => {
  const universe = collectUniverse(makeUniverseSeams({ status: { enabled: false } }));
  assert.strictEqual(universe.ok, true);
  assert.strictEqual(universe.running, false);
  assert.match(universe.reason, /livingUniverseEnabled/);
  // The memory card survives: a server that is up is worth measuring even with
  // no world in it.
  assert.ok(universe.process.rssBytes > 0);
});

check("a tree with no Living Universe says so", () => {
  const seams = makeUniverseSeams();
  seams.livingUniverse = null;
  const universe = collectUniverse(seams);
  assert.strictEqual(universe.running, false);
  assert.match(universe.reason, /no Living Universe runtime/);
});

check("getStatus is not walked twice inside the cache window", () => {
  // docs/BOT-PANEL.md is explicit that polling getStatus() is a bad idea: it
  // walks every actor and every flight on the tick thread. A page refreshing
  // every two seconds must not turn into that.
  const seams = makeUniverseSeams();
  let walks = 0;
  seams.livingUniverse = {
    getStatus: () => { walks += 1; return UNIVERSE_STATUS; },
  };
  collectUniverse(seams);
  collectUniverse(seams);
  collectUniverse(seams);
  assert.strictEqual(walks, 1);
});

check("readers that need no pilot work status skip its evidence, and reuse a fresh full walk", () => {
  // The settings form and the encounter feeds read the population target and
  // conflicts. Role-work evidence is most of a walk, and only the Universe tab
  // reads it.
  invalidateUniverseCache();
  const seams = makeUniverseSeams();
  const walks = [];
  seams.livingUniverse = {
    getStatus: (_nowMs, options) => { walks.push(options?.roleWork !== false); return UNIVERSE_STATUS; },
  };
  readUniverseSettings(seams);
  readUniverseSettings(seams);
  assert.deepStrictEqual(walks, [false], "one light walk per window");
  collectUniverse(seams);
  assert.deepStrictEqual(walks, [false, true], "the Universe tab still walks role work");
  invalidateUniverseCache();
  collectUniverse(seams);
  readUniverseSettings(seams);
  assert.deepStrictEqual(walks, [false, true, true], "a fresh full walk serves the light readers");
});

// ---- the route network ----

const ROUTE_SUMMARY = {
  generatedAtMs: 1,
  topology: {
    routes: 3, networkRoutes: 2, dutyRoutes: 1,
    systems: 2, stations: 2, gateLegs: 1,
    byRiskBand: { highsec: 2, lowsec: 1 },
  },
  traffic: [
    {
      routeID: "jita_perimeter", kind: "network", routeClass: "trunk", riskBand: "highsec",
      systemIDs: [30000142, 30002659], jumps: 1,
      flights: 2, pilots: 3, materialized: 2, docked: 1,
    },
    {
      routeID: "mining_jita", kind: "duty", routeClass: "ore", riskBand: "highsec",
      systemIDs: [30000142], jumps: 0,
      flights: 1, pilots: 1, materialized: 0, docked: 0,
    },
  ],
  destinations: [{ systemID: 30002659, flights: 2, pilots: 3, arrived: 1 }],
  flightsOnRoutes: 3, pilotsOnRoutes: 4,
  unrouted: { flights: 1, pilots: 1 },
};

function makeRouteSeams(overrides = {}) {
  const seams = makeUniverseSeams();
  seams.livingUniverse.inspect = {
    summarizeRoutes: () => ROUTE_SUMMARY,
    ...overrides,
  };
  return seams;
}

check("the route network comes back named, because IDs are not a readable page", () => {
  // The runtime counts and this file names: it has no SDE dependency and this
  // one does, so 30000142 is resolved here rather than printed at the operator.
  const routes = collectRoutes(makeRouteSeams());
  assert.strictEqual(routes.available, true);
  assert.strictEqual(routes.topology.gateLegs, 1);
  assert.strictEqual(routes.traffic[0].fromSystemName, "Jita");
  assert.strictEqual(routes.traffic[0].toSystemName, "Perold");
  assert.strictEqual(routes.traffic[0].endpointsDiffer, true);
  // A mining route is one system, so a card naming both ends would print it
  // twice.
  assert.strictEqual(routes.traffic[1].endpointsDiffer, false);
  assert.strictEqual(routes.destinations[0].systemName, "Perold");
  assert.strictEqual(routes.destinations[0].arrived, 1);
  assert.deepStrictEqual(routes.unrouted, { flights: 1, pilots: 1 });
});

check("the route walk is cached with the status walk, and cleared with it", () => {
  // It reads every flight, which is the same thread and the same reason
  // getStatus is cached. A settings write clears both, because a population
  // resize rebuilds every flight and the traffic on them with it.
  const seams = makeRouteSeams();
  let walks = 0;
  seams.livingUniverse.inspect.summarizeRoutes = () => { walks += 1; return ROUTE_SUMMARY; };
  collectRoutes(seams);
  collectRoutes(seams);
  assert.strictEqual(walks, 1);
  invalidateUniverseCache();
  collectRoutes(seams);
  assert.strictEqual(walks, 2);
});

check("the universe readout carries the routes, and a tree without them says nothing", () => {
  assert.strictEqual(collectUniverse(makeRouteSeams()).routes.available, true);
  // An older runtime with no route summary at all. Null rather than an empty
  // network, which would read as a world with no roads in it.
  assert.strictEqual(collectUniverse(makeUniverseSeams()).routes, null);
});

check("a route table that cannot be read costs the strip, not the tab", () => {
  const seams = makeRouteSeams({
    summarizeRoutes: () => { throw new Error("route index is rebuilding"); },
  });
  const universe = collectUniverse(seams);
  assert.strictEqual(universe.running, true, "the rest of the tab still answers");
  assert.strictEqual(universe.routes.available, false);
  assert.match(universe.routes.reason, /route index is rebuilding/);
});

check("the settings list says where each value came from", () => {
  const settings = readUniverseSettings(makeUniverseSeams());
  const byID = Object.fromEntries(settings.settings.map((entry) => [entry.id, entry]));
  assert.strictEqual(byID.populationTarget.value, 5000);
  assert.strictEqual(byID.maxMaterializedGlobal.value, 120);
  assert.strictEqual(byID.gateCampsEnabled.value, true);
  assert.strictEqual(byID.maxMaterializedGlobal.configFile, "config/xeve.json");
  // Population is not a config key at all: it is /population load's entry
  // point, because the key behind it is only read when the world is built.
  assert.strictEqual(byID.populationTarget.configKey, null);
  assert.strictEqual(byID.populationTarget.configFile, null);
});

check("a value an env var owns is marked as shadowed", () => {
  // saveConfig would write xeve.json and the running server would keep its
  // current value, because EVEJS_* beats everything the manager writes. Saying
  // so on the control is the difference between a confusing button and an
  // honest one.
  const seams = makeUniverseSeams({
    config: { sources: { livingUniverseMaxMaterializedGlobal: "env" } },
  });
  const setting = readUniverseSettings(seams).settings
    .find((entry) => entry.id === "maxMaterializedGlobal");
  assert.strictEqual(setting.source, "env");
  assert.strictEqual(setting.shadowed, true);
});

check("a config setting is written to its own domain file", () => {
  const seams = makeUniverseSeams();
  const before = readUniverseSettings(seams).revision;
  const result = applyUniverseSettings(seams, {
    expectedRevision: before,
    changes: { maxMaterializedGlobal: 240 },
  });
  assert.strictEqual(result.statusCode, 200);
  assert.strictEqual(result.body.ok, true);
  assert.deepStrictEqual(seams.config.written[0].rawValues,
    { livingUniverseMaxMaterializedGlobal: 240 });
  assert.deepStrictEqual(seams.config.written[0].options, { domains: ["xeve"] });
  // The reply carries the state after the write, so the page redraws from the
  // server rather than from what it hoped happened.
  assert.notStrictEqual(result.body.revision, before);
});

check("two config keys in one save are one file write", () => {
  const seams = makeUniverseSeams();
  applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { maxMaterializedGlobal: 60, gateCampsEnabled: false },
  });
  assert.strictEqual(seams.config.written.length, 1);
  assert.deepStrictEqual(seams.config.written[0].rawValues, {
    livingUniverseMaxMaterializedGlobal: 60,
    livingConflictRoamingEnabled: false,
  });
});

// C29: the Monitor's "Recruitment rate" (0.5x-10x, default 1x) over xeve.playerCorpRecruitmentRate.
check("C29 Recruitment rate reads 1x when the key is absent, and 0.5 is not rounded to a whole number", () => {
  const seams = makeUniverseSeams();
  const rate = () => readUniverseSettings(seams).settings.find((entry) => entry.id === "recruitmentRate");
  assert.strictEqual(rate().value, 1, "an old settings file without the key reads 1x");
  assert.strictEqual(rate().kind, "multiplier");
  assert.strictEqual(rate().control, "slider");
  assert.strictEqual(rate().minimum, 0.5);
  assert.strictEqual(rate().maximum, 10);
  assert.strictEqual(rate().step, 0.5);
  assert.strictEqual(rate().section, "Corporation recruitment");
  assert.strictEqual(typeof rate().summary, "string");
  assert.strictEqual(readUniverseSettings(seams).settings.find((entry) => entry.id === "skillTrainingSpeed").control, undefined);
  assert.strictEqual(rate().configKey, "playerCorpRecruitmentRate");
  assert.strictEqual(rate().configFile, "config/xeve.json");
  seams.config.playerCorpRecruitmentRate = 0.5;
  assert.strictEqual(rate().value, 0.5, "the half-rate is shown as 0.5, not truncated");
  seams.config.playerCorpRecruitmentRate = 1.3;
  assert.strictEqual(rate().value, 1.3, "an off-step saved value is kept without rounding");
  seams.config.playerCorpRecruitmentRate = 100;
  assert.strictEqual(rate().value, 10, "a hand-edited value out of range reads as the clamp");
});

check("C29 Recruitment rate writes 10x and 0.5x to its key; out-of-range is clamped, 0 / -1 / text refused", () => {
  const save = (value) => {
    const seams = makeUniverseSeams();
    const result = applyUniverseSettings(seams, {
      expectedRevision: readUniverseSettings(seams).revision,
      changes: { recruitmentRate: value },
    });
    return { result, written: seams.config.written.map((entry) => entry.rawValues) };
  };
  assert.deepStrictEqual(save(10).written, [{ playerCorpRecruitmentRate: 10 }]);
  assert.deepStrictEqual(save(0.5).written, [{ playerCorpRecruitmentRate: 0.5 }]);
  assert.deepStrictEqual(save(1.3).written, [{ playerCorpRecruitmentRate: 1.3 }], "off-step value still saves cleanly");
  assert.deepStrictEqual(save(100).written, [{ playerCorpRecruitmentRate: 10 }], "100 clamps to 10x");
  assert.deepStrictEqual(save(0.1).written, [{ playerCorpRecruitmentRate: 0.5 }], "0.1 clamps to 0.5x");
  for (const bad of [0, -1, "abc", "5", null, NaN]) {
    const { result, written } = save(bad);
    assert.deepStrictEqual(written, [], `${String(bad)} writes nothing`);
    assert.strictEqual(result.body.ok, false);
    assert.match(result.body.refused[0].error, /^Recruitment rate takes a positive/, String(bad));
  }
  // C34-R2 mutant n3: shadowed recruitmentRate is refused by applyUniverseSettings without writing config.
  const shadowedSeams = makeUniverseSeams();
  shadowedSeams.config.getConfigStateSnapshot = () => ({ sources: { playerCorpRecruitmentRate: "env" } });
  const shadowedResult = applyUniverseSettings(shadowedSeams, {
    expectedRevision: readUniverseSettings(shadowedSeams).revision,
    changes: { recruitmentRate: 2.5 },
  });
  assert.strictEqual(shadowedResult.body.ok, false);
  assert.strictEqual(shadowedResult.body.refused[0].id, "recruitmentRate");
  assert.match(shadowedResult.body.refused[0].error, /overridden by env/);
  assert.deepStrictEqual(shadowedSeams.config.written, [], "env-shadowed recruitmentRate writes nothing");
});

check("the population setting resizes the running world instead of writing config", () => {
  const seams = makeUniverseSeams();
  const result = applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { populationTarget: 2000 },
  });
  assert.strictEqual(result.statusCode, 200);
  assert.deepStrictEqual(seams.livingUniverse.resized, [2000]);
  assert.strictEqual(seams.config.written.length, 0);
  assert.match(result.body.applied[0].message, /2000 actors/);
});

// #393: the status window is 30 s, so a settings write that failed to drop the
// cache would show stale numbers for half a minute. These go through the real
// write paths, not invalidateUniverseCache() itself.
function countFullWalks(seams) {
  const state = { full: 0 };
  const inner = seams.livingUniverse.getStatus;
  seams.livingUniverse.getStatus = (nowMs, options) => {
    if (!options || options.roleWork !== false) state.full += 1;
    return inner(nowMs, options);
  };
  return state;
}

check("a saved config setting makes the next /universe read walk again, age 0 (#393)", () => {
  const seams = makeUniverseSeams();
  const walks = countFullWalks(seams);
  collectUniverse(seams);
  collectUniverse(seams);
  assert.strictEqual(walks.full, 1, "second read inside the window is shared");
  applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { maxMaterializedGlobal: 240 },
  });
  const after = collectUniverse(seams);
  assert.strictEqual(walks.full, 2, "the save dropped the cached walk");
  assert.strictEqual(after.statusAgeMs, 0);
});

check("a population resize makes the next /universe read walk again, age 0 (#393)", () => {
  const seams = makeUniverseSeams();
  const walks = countFullWalks(seams);
  collectUniverse(seams);
  applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { populationTarget: 2000 },
  });
  const after = collectUniverse(seams);
  assert.strictEqual(walks.full, 2, "the resize dropped the cached walk");
  assert.strictEqual(after.statusAgeMs, 0);
});

check("the population setting moves in whole thousands, and says so", () => {
  // The config schema refuses 1,234 for livingUniversePopulationSize; the panel
  // has to refuse it too, or an operator typing a value the page did not offer
  // gets it silently rounded by the runtime's own clamp.
  const seams = makeUniverseSeams();
  const result = applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { populationTarget: 1234 },
  });
  assert.strictEqual(result.body.ok, false);
  assert.match(result.body.refused[0].error, /steps of 1000/);
  assert.deepStrictEqual(seams.livingUniverse.resized, []);
  const population = readUniverseSettings(seams).settings
    .find((setting) => setting.id === "populationTarget");
  assert.strictEqual(population.step, 1000);
  assert.strictEqual(population.minimum, 1000);
  assert.deepStrictEqual(population.choices, [1000, 2000, 3000, 4000, 5000, 10000, 15000, 20000]);
});

check("above 5,000 the population moves in steps of 5,000, the same sizes the runtime allows", () => {
  // Owner, 15 Nov 2026: 10,000, 15,000 and 20,000 above 5,000. 7,000 is a whole
  // thousand but not a size, so it is refused by name before the runtime's clamp
  // could quietly snap it to 5,000.
  // server/tests/populationSizeLadder.test.js holds these against the schema
  // and the runtime's POPULATION_SIZES.
  const seams = makeUniverseSeams();
  const population = readUniverseSettings(seams).settings
    .find((setting) => setting.id === "populationTarget");
  assert.strictEqual(population.maximum, 20000);
  const refused = applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { populationTarget: 7000 },
  });
  assert.strictEqual(refused.body.ok, false);
  assert.match(refused.body.refused[0].error, /must be one of 1000, 2000, 3000, 4000, 5000, 10000, 15000, 20000/);
  assert.deepStrictEqual(seams.livingUniverse.resized, []);
  const accepted = applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { populationTarget: 20000 },
  });
  assert.strictEqual(accepted.body.ok, true);
  assert.deepStrictEqual(seams.livingUniverse.resized, [20000]);
});

check("a stale revision is refused with the current values attached", () => {
  const seams = makeUniverseSeams();
  const result = applyUniverseSettings(seams, {
    expectedRevision: "somebody-elses-revision",
    changes: { maxMaterializedGlobal: 240 },
  });
  assert.strictEqual(result.statusCode, 409);
  assert.strictEqual(result.body.error, "REVISION_CONFLICT");
  assert.strictEqual(seams.config.written.length, 0);
  // The page needs the current state to redraw from, or it just asks again
  // with the same stale revision.
  assert.ok(Array.isArray(result.body.settings));
  assert.ok(result.body.revision);
});

check("a missing revision is refused rather than assumed", () => {
  const seams = makeUniverseSeams();
  const result = applyUniverseSettings(seams, { changes: { maxMaterializedGlobal: 240 } });
  assert.strictEqual(result.statusCode, 400);
  assert.match(result.body.error, /expectedRevision/);
  assert.strictEqual(seams.config.written.length, 0);
});

check("the revision follows the values, so a slash command invalidates it", () => {
  // A counter kept in this process would reset on restart and would not notice
  // /population load changing the world under an open page. Hashing the values
  // catches both.
  const seams = makeUniverseSeams();
  const before = readUniverseSettings(seams).revision;
  seams.livingUniverse.getStatus = () => ({ ...UNIVERSE_STATUS, populationTarget: 400 });
  invalidateUniverseCache();
  assert.notStrictEqual(readUniverseSettings(seams).revision, before);
});

check("an out-of-range value is refused by name", () => {
  const seams = makeUniverseSeams();
  const result = applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { populationTarget: 99999 },
  });
  assert.strictEqual(result.body.ok, false);
  assert.match(result.body.refused[0].error, /between 1000 and 20000/);
  assert.deepStrictEqual(seams.livingUniverse.resized, []);
});

check("a config write the manager refuses is reported, not swallowed", () => {
  const seams = makeUniverseSeams({
    config: { refuse: "livingUniverseMaxMaterializedGlobal must be at most 2000." },
  });
  const result = applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { maxMaterializedGlobal: 240 },
  });
  assert.strictEqual(result.body.ok, false);
  assert.strictEqual(result.body.applied.length, 0);
  assert.match(result.body.refused[0].error, /at most 2000/);
});

check("a change to the value it already has is not a write", () => {
  const seams = makeUniverseSeams();
  const result = applyUniverseSettings(seams, {
    expectedRevision: readUniverseSettings(seams).revision,
    changes: { maxMaterializedGlobal: 120, gateCampsEnabled: true },
  });
  assert.strictEqual(result.body.ok, true);
  assert.deepStrictEqual(result.body.applied, []);
  assert.strictEqual(seams.config.written.length, 0);
});

// ---- Industry: the gather-to-build chain, corporation by corporation ----
//
// Three seams joined into one payload, and every case here is about the join
// rather than about any one of them. The economy projection is stubbed as a
// literal because the real one needs the space world; what is proved is what
// this file owns -- that a corporation gets its name from the best of three
// sources, that replacement coverage lands on the right corporation, that a
// deposit is attributed to the pilots who flew it, and that a missing seam
// costs the tab a section rather than the payload.

const INDUSTRY_PROJECTION = Object.freeze({
  running: true,
  serverTime: 1_700_000_000_000,
  stockCache: { ready: true, rows: 4_120, catalogKeys: 4_120 },
  totals: {
    corporations: 2, stations: 3, activeJobs: 2, jobsCompleted: 9,
    outputUnitsProduced: 1_400, inputUnitsConsumed: 96_000,
    workforce: { total: 12, busy: 3 },
    blueprints: { originals: 4, copies: 7, copyRunsAvailable: 210 },
    oreUnitsMined: 88_000, miningRuns: 6, mineralUnitsRefined: 12_000,
    pendingMiningDeposits: 1,
  },
  corporations: [
    {
      corporationID: 1000127, stationCount: 2, hqStationID: 60003760,
      stations: [
        { stationID: 60003760, systemID: 30000142, name: "Jita IV-4", hubTier: "regional" },
        { stationID: 60004588, systemID: 30002510, name: "Rens VI-8", hubTier: "border" },
      ],
      materials: { types: 7, typesStocked: 5, units: 240_000, valueISK: 4.2e9, targetUnits: 360_000, fillPercent: 66 },
      products: { types: 12, typesStocked: 9, units: 3_100, valueISK: 8.5e9, targetUnits: 4_000, fillPercent: 77 },
      activeJobs: 2, stalledJobs: 1, jobsCompleted: 9, jobsBuiltLastDay: 3, unitsBuiltLastDay: 600,
      gathering: { deposits: 4, pendingDeposits: 1, oreUnits: 61_000, oreVolumeM3: 6_100 },
    },
    {
      corporationID: 1000045, stationCount: 1, hqStationID: 60011866,
      stations: [{ stationID: 60011866, systemID: 30002659, name: "Dodixie IX-20", hubTier: "regional" }],
      materials: { types: 3, typesStocked: 0, units: 0, valueISK: 0, targetUnits: 0, fillPercent: 100 },
      products: { types: 2, typesStocked: 0, units: 0, valueISK: 0, targetUnits: 0, fillPercent: 100 },
      activeJobs: 0, stalledJobs: 0, jobsCompleted: 0, jobsBuiltLastDay: 0, unitsBuiltLastDay: 0,
      gathering: { deposits: 0, pendingDeposits: 0, oreUnits: 0, oreVolumeM3: 0 },
    },
  ],
  detail: null,
});

function industryDetailFor(corporationID) {
  return {
    corporationID,
    known: true,
    stations: [{ stationID: 60003760, systemID: 30000142, name: "Jita IV-4", hubTier: "regional" }],
    materials: [{ typeID: 34, typeName: "Tritanium", category: "low_mineral", quantity: 180_000, target: 200_000, valueISK: 765_000, stations: 1 }],
    products: [{ typeID: 587, typeName: "Rifter", category: "ship", quantity: 12, target: 20, valueISK: 4.8e8, stations: 1 }],
    building: [{ jobID: "IJ-9", status: "running", activity: "manufacturing", productTypeName: "Rifter", runs: 4, quantity: 4, stationID: 60003760, pilotName: "Anen Osobnyk", remainingMs: 620_000, endsAtMs: 1_700_000_620_000, lastError: null, outputValueISK: 1.6e8, completedAtMs: 0 }],
    built: [{ jobID: "IJ-4", status: "completed", activity: "manufacturing", productTypeName: "Antimatter Charge S", runs: 1, quantity: 12_000, stationID: 60003760, pilotName: "Anen Osobnyk", completedAtMs: 1_699_999_000_000, outputValueISK: 4.5e5, remainingMs: null, lastError: null }],
    gathered: [{ depositID: "LEM-7", status: "pending", source: "virtual_belt", assignedFlightID: "flight-mining-1", oreUnits: 14_000, oreVolumeM3: 1_400, createdAtMs: 1_699_999_500_000, ore: [{ typeID: 1230, typeName: "Veldspar", quantity: 14_000 }] }],
    gatheredByOre: [{ typeID: 1230, typeName: "Veldspar", units: 61_000, deposits: 4, pendingUnits: 14_000 }],
    demands: [{ demandID: "RD-2", status: "pending", shipName: "Rifter", shipTypeID: 587, stationID: 60003760, requestedUnits: 14, fulfilledUnits: 3, createdAtMs: 1_699_998_000_000, encounterID: "enc-9" }],
  };
}

// The full Industry seam set: the economy projection, the per-corporation
// replacement audit, and a corporation table that knows one of the two.
function makeIndustrySeams(overrides = {}) {
  const seams = makeSeams();
  seams.livingEconomy = {
    ...seams.livingEconomy,
    asked: [],
    getIndustryProjection(options) {
      // The mission accessor the Requests view rides in on is a function, so it
      // is checked once (below) and kept out of the option-shape assertions.
      const { requestSources, ...asked } = options || {};
      assert.strictEqual(typeof (requestSources && requestSources.getMission), "function");
      seams.livingEconomy.asked.push(asked);
      const corporationID = Number(options && options.corporationID) || 0;
      return {
        ...INDUSTRY_PROJECTION,
        detail: corporationID > 0 ? industryDetailFor(corporationID) : null,
      };
    },
  };
  seams.livingUniverse = {
    ...seams.livingUniverse,
    inspect: {
      ...seams.livingUniverse.inspect,
      getFlightByID: (flightID) => (String(flightID) === "flight-mining-1"
        ? livingFlight({
          flightID: "flight-mining-1", family: "miner",
          actorIDs: ["miner-1", "miner-2"],
        })
        : null),
      getActorByID: (actorID) => (String(actorID).startsWith("miner-")
        ? livingActor({
          actorID: String(actorID),
          role: "miner",
          shipTypeID: 32_880,
          flightID: "flight-mining-1",
          corporationID: 1000127,
          corporationName: "Guristas Production",
          pilot: {
            characterID: 98_000_000 + Number(String(actorID).slice(-1)),
            characterName: "Miner " + String(actorID).slice(-1),
          },
        })
        : null),
      getActorShipDisplayName: (actor) => (
        String(actor && actor.corporationName || "Independent") + " Miner"
      ),
      // The loss log, as the runtime hands it over: IDs for the system and the
      // killer, and no security. Naming both is this file's job.
      listShipLosses: ({ corporationID = 0 } = {}, nowMs = 1_700_000_000_000) => {
        const rows = [
          {
            lostAtMs: nowMs - 240_000, actorID: "hauler-9", pilotName: "Ranno Vekkander",
            pilotCharacterID: 98_000_009, role: "hauler", shipTypeID: 648, shipName: "Badger",
            corporationID: 1000127, corporationName: "Guristas Production", factionName: "Guristas Pirates",
            homeStationID: 60003760, systemID: 30002659, cause: "conflict", encounterID: "enc-9",
            encounterKind: "regional_campaign_engagement", campaignName: "Guristas raid",
            opponentName: "Caldari Navy", killerCharacterID: 0,
          },
          {
            lostAtMs: nowMs - 3_600_000, actorID: "escort-4", pilotName: "Kirtan Osimo",
            pilotCharacterID: 98_000_004, role: "escort", shipTypeID: 587, shipName: null,
            corporationID: 1000127, corporationName: "Guristas Production", factionName: "Guristas Pirates",
            homeStationID: 60003760, systemID: 30000142, cause: "physical", encounterID: "flight-loss:f:1",
            encounterKind: null, campaignName: null, opponentName: null, killerCharacterID: 90000001,
          },
          {
            lostAtMs: nowMs - 2 * 86_400_000, actorID: "miner-7", pilotName: "Sefa Deteis",
            pilotCharacterID: 98_000_007, role: "miner", shipTypeID: 17478, shipName: "Retriever",
            corporationID: 1000045, corporationName: "Dodixie Freight", factionName: "Gallente Federation",
            homeStationID: 60011866, systemID: 30002659, cause: "physical", encounterID: "flight-loss:g:1",
            encounterKind: null, campaignName: null, opponentName: null, killerCharacterID: 0,
          },
        ].filter((row) => !corporationID || row.corporationID === corporationID);
        return {
          losses: rows, total: rows.length,
          lastDay: rows.filter((row) => row.lostAtMs >= nowMs - 86_400_000).length,
          playerCredited: rows.filter((row) => row.killerCharacterID > 0).length,
          limit: 500, retentionMs: 30 * 86_400_000,
        };
      },
      getReplacementCoverageByCorporation: () => ({
        ageMs: 12_000,
        auditDurationMs: 4.5,
        corporations: [{
          corporationID: 1000127, corporationName: "Guristas Production",
          actors: 40, actorsFullyCovered: 34, actorsWithGaps: 6, actorsWithHullGaps: 2,
          coveragePercent: 85, hullCoveragePercent: 95, missingTypeCount: 2,
          missing: [
            { typeID: 587, kind: "hull", actors: 2, quantity: 2 },
            { typeID: 222, kind: "charge", actors: 6, quantity: 3_600 },
          ],
        }],
      }),
    },
  };
  seams.corporations = {
    getCorporationPublicInfo: (corporationID) => (Number(corporationID) === 1000127
      ? {
        corporationID: 1000127, corporationName: "Guristas Production",
        solarSystemID: 30000142, stationID: 60003760,
      }
      : null),
  };
  // The audit names type IDs and nothing else, so the ammunition in the missing
  // list has to come off the registry. Extended here rather than in the shared
  // fit table, which the ring cases assert the whole of.
  const INDUSTRY_TYPE_NAMES = { ...FIT_TYPE_NAMES, 222: ["Antimatter Charge S", "Hybrid Charge"] };
  seams.itemTypes = {
    resolveItemByTypeID: (typeID) => {
      const row = INDUSTRY_TYPE_NAMES[Number(typeID)];
      return row ? { typeID: Number(typeID), name: row[0], groupName: row[1] } : null;
    },
  };
  return { ...seams, ...overrides };
}

check("Industry forwards the bounded pirate capture and invalidates its cache by a scalar revision", () => {
  invalidateIndustryCache();
  const seams = makeIndustrySeams();
  let revision = 1, reads = 0, revisionReads = 0;
  const capture = { available: true, revision, recordedAtMs: 1000, factions: [] };
  seams.livingUniverse.inspect.getPirateMiningSupplyStatus = () => { reads++; return capture; };
  seams.livingUniverse.inspect.getPirateMiningSupplyRevision = () => { revisionReads++; return revision; };
  const project = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = options => {
    assert.strictEqual(options.requestSources.pirateSupply, capture);
    return project(options);
  };
  cachedIndustry(seams, { nowMs: 2000 });
  for (let i = 1; i <= 9; i++) cachedIndustry(seams, { nowMs: 2000 + i });
  assert.strictEqual(reads, 1, "cache hits do not copy the trip capture or scan flights");
  assert.strictEqual(revisionReads, 10);
  revision++;
  cachedIndustry(seams, { nowMs: 2010 });
  assert.strictEqual(reads, 2, "new dispatch evidence refreshes inside the five-second cache window");
  invalidateIndustryCache();
});

check("LU JOB M3: each part of an Industry build is a named phase in the capture", () => {
  const ledger = require(path.join(__dirname, "..", "..", "server", "src", "utils", "mainThreadBlockLedger"));
  invalidateIndustryCache();
  ledger.takeTelemetryWindow();
  cachedIndustry(makeIndustrySeams(), { nowMs: 3000 });
  const labels = ledger.takeTelemetryWindow().phases.map((row) => row.label);
  for (const part of ["build", "projection", "revisions"]) {
    assert.ok(labels.includes(`luMonitor.industry:${part}`), `${part}: ${labels.join(",")}`);
  }
  invalidateIndustryCache();
});

check("LU JOB M4a: inside the panel's 120 s floor a moved revision does not rebuild; without the floor it does", () => {
  const floor = service.__testing.INDUSTRY_MIN_REBUILD_MS;
  assert.strictEqual(floor, 120_000);
  for (const [minRebuildMs, expected] of [[floor, [1, 1]], [0, [1, 2]]]) {
    invalidateIndustryCache();
    const seams = makeIndustrySeams();
    let revision = 1, builds = 0;
    seams.livingUniverse.inspect.getPirateMiningSupplyRevision = () => revision;
    const project = seams.livingEconomy.getIndustryProjection;
    seams.livingEconomy.getIndustryProjection = options => { builds++; return project(options); };
    const seen = [];
    cachedIndustry(seams, { nowMs: 10_000, minRebuildMs });
    seen.push(builds);
    revision++;
    const served = cachedIndustry(seams, { nowMs: 10_000 + 60_000, minRebuildMs });
    seen.push(builds);
    if (minRebuildMs) assert.strictEqual(served.ageMs, 60_000, "the served answer says how old it is");
    assert.deepStrictEqual(seen, expected, `minRebuildMs=${minRebuildMs}`);
  }
  invalidateIndustryCache();
});

check("LU JOB M4a: past the floor the last answer is served, labelled, while the next is built in turns off the request (R8 MUST 1)", async () => {
  assert.strictEqual(typeof service.__testing.collectIndustrySteps, "function", "the Industry build is a pausable generator");
  const floor = service.__testing.INDUSTRY_MIN_REBUILD_MS;
  invalidateIndustryCache();
  const seams = makeIndustrySeams();
  let revision = 1, builds = 0;
  seams.livingUniverse.inspect.getPirateMiningSupplyRevision = () => revision;
  const project = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = options => { builds++; return project(options); };
  // One pause point per turn: a clock that says the slice budget is spent after every step.
  const sliced = (steps, options) => {
    let clock = 0;
    return require("../../server/src/_secondary/slicedRun").runSliced(steps, { ...options, budgetMs: 1, now: () => (clock += 1) });
  };
  const first = cachedIndustry(seams, { nowMs: 10_000, minRebuildMs: floor, sliced });
  assert.strictEqual(builds, 1);
  revision++;
  const stale = cachedIndustry(seams, { nowMs: 10_000 + floor + 1, minRebuildMs: floor, sliced });
  assert.strictEqual(builds, 1, "the request itself builds nothing");
  assert.strictEqual(stale.indexRefreshing, true, "the #578 shape: the last built answer, labelled");
  assert.strictEqual(stale.ageMs, floor + 1);
  assert.strictEqual(stale.indexAgeMs, floor + 1);
  assert.deepStrictEqual(stale.factions, first.factions, "the last built answer");
  cachedIndustry(seams, { nowMs: 10_000 + floor + 2, minRebuildMs: floor, sliced });
  await service.__testing.industryRefreshing("0:0");
  assert.strictEqual(builds, 2, "one refresh for the two reads that arrived while it ran");
  const refresh = service.__testing.industryLastRefresh();
  assert.strictEqual(refresh.stored, true);
  assert.ok(refresh.turns >= 6, `the build ran as separate turns (one per part), not one block: ${refresh.turns}`);
  const fresh = cachedIndustry(seams, { nowMs: 10_000 + floor + 5_000, minRebuildMs: floor, sliced });
  assert.strictEqual(builds, 2, "the refreshed answer is served");
  assert.strictEqual(fresh.ageMs, 5_000 - 1, "aged from when its refresh started");
  assert.strictEqual(fresh.indexRefreshing, undefined);
  // The paused build gives the plain build's answer.
  const stepsAnswer = (() => {
    const steps = service.__testing.collectIndustrySteps(seams, { nowMs: 77_000 });
    for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
  })();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(stepsAnswer)), JSON.parse(JSON.stringify(collectIndustry(seams, { nowMs: 77_000 }))), "paused == plain");
  invalidateIndustryCache();
});

check("Industry corporation and station joins offer a pause after at most 32 lookups", () => {
  const seams = makeIndustrySeams();
  const corporations = Array.from({ length: 160 }, (_, index) => ({
    corporationID: 1_000_000 + index,
    stations: Array.from({ length: index === 0 ? 500 : 3 }, (_, stationIndex) => ({
      stationID: 60_000_000 + index * 1_000 + stationIndex,
      systemID: 30_000_000 + index * 1_000 + stationIndex,
    })),
  }));
  seams.livingEconomy.getIndustryProjection = () => ({
    running: true,
    factions: [{ factionID: 500001, factionName: "Caldari State", corporations }],
  });
  let lookups = 0;
  seams.corporations.getCorporationPublicInfo = corporationID => {
    lookups++;
    return { corporationName: "Company " + corporationID, solarSystemID: 1 };
  };
  seams.worldData.getSolarSystemByID = systemID => {
    if (systemID !== 1) lookups++;
    return { solarSystemName: "System " + systemID, security: 0.8 };
  };

  const options = { nowMs: 99_000, lossLog: null };
  const steps = service.__testing.collectIndustrySteps(seams, options);
  let largestBatch = 0;
  let previous = 0;
  let step;
  do {
    step = steps.next();
    largestBatch = Math.max(largestBatch, lookups - previous);
    previous = lookups;
  } while (!step.done);

  const answer = step.value;
  assert.strictEqual(answer.corporations.length, corporations.length);
  assert.strictEqual(answer.corporations[0].corporationName, "Company 1000000");
  assert.strictEqual(answer.corporations[0].stations.length, 500);
  assert.strictEqual(answer.corporations[0].stations[499].systemName, "System 30000499");
  assert.strictEqual(answer.corporations[0].stations[499].security, 0.8);
  assert.deepStrictEqual(answer, collectIndustry(seams, options));
  assert.ok(largestBatch <= 32, "largest uninterrupted join batch counted " + largestBatch + " lookups");
});

check("LU JOB M4a: the floor never serves another world's industry: replaced state, settings epoch, a refresh begun before (R8 MUST 3)", async () => {
  assert.strictEqual(typeof service.__testing.industryLastRefresh, "function", "the off-request refresh is inspectable");
  const floor = service.__testing.INDUSTRY_MIN_REBUILD_MS;
  invalidateIndustryCache();
  const seams = makeIndustrySeams();
  let serial = 1, builds = 0;
  seams.livingUniverse.inspect.getWorldSerial = () => serial;
  const project = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = options => { builds++; return project(options); };
  cachedIndustry(seams, { nowMs: 10_000, minRebuildMs: floor });
  assert.strictEqual(cachedIndustry(seams, { nowMs: 20_000, minRebuildMs: floor }).ageMs, 10_000);
  assert.strictEqual(builds, 1, "inside the floor, same world: served");
  serial++;
  const afterReset = cachedIndustry(seams, { nowMs: 20_001, minRebuildMs: floor });
  assert.strictEqual(builds, 2, "a replaced world state: built again, inside the floor");
  assert.strictEqual(afterReset.ageMs, 0);
  assert.strictEqual(afterReset.indexRefreshing, undefined);
  service.__testing.invalidateUniverseCache();
  assert.strictEqual(cachedIndustry(seams, { nowMs: 20_002, minRebuildMs: floor }).ageMs, 0);
  assert.strictEqual(builds, 3, "a settings epoch change (resize, settings save): built again");
  assert.strictEqual(cachedIndustry(makeIndustrySeams(), { nowMs: 20_002, minRebuildMs: floor }).ageMs, 0, "another seam set never reads this one's answer");
  assert.strictEqual(cachedIndustry(seams, { nowMs: 20_002, minRebuildMs: floor }).ageMs, 0);
  assert.strictEqual(builds, 4, "and its own answer replaced the entry: this one builds again");
  // A refresh in flight when the world is replaced never stores its answer.
  cachedIndustry(seams, { nowMs: 20_002 + floor, minRebuildMs: floor });
  const running = service.__testing.industryRefreshing("0:0");
  assert.ok(running, "past the floor a refresh runs off the request");
  serial++;
  await running;
  assert.strictEqual(service.__testing.industryLastRefresh().stored, false, "the old world's refresh is not stored");
  const newWorld = cachedIndustry(seams, { nowMs: 20_003 + floor, minRebuildMs: floor });
  assert.strictEqual(newWorld.ageMs, 0, "the new world's read builds its own answer");
  invalidateIndustryCache();
});

// LU JOB M5a (R14 FINAL 10k read): at 10k the economy's index is refreshing at every poll, so every answer is a previous-index one.
function refreshingIndustrySeams(indexAgeMs = 4_000) {
  const seams = makeIndustrySeams();
  const counts = { builds: 0, revision: 1 };
  seams.livingUniverse.inspect.getPirateMiningSupplyRevision = () => counts.revision;
  const project = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = options => {
    counts.builds++;
    return { ...project(options), indexRefreshing: true, indexAgeMs };
  };
  return { seams, counts };
}

check("LU JOB M5a: a previous-index answer is kept for the panel: under the floor it is served labelled, never rebuilt on the request", () => {
  const floor = service.__testing.INDUSTRY_MIN_REBUILD_MS;
  invalidateIndustryCache();
  const { seams, counts } = refreshingIndustrySeams(4_000);
  const first = cachedIndustry(seams, { nowMs: 10_000, minRebuildMs: floor });
  assert.strictEqual(counts.builds, 1);
  assert.strictEqual(first.indexRefreshing, true);
  counts.revision++;
  const kept = cachedIndustry(seams, { nowMs: 40_000, minRebuildMs: floor });
  assert.strictEqual(counts.builds, 1, "the next panel poll is served the kept answer (it rebuilt on every poll: 12 of 12 at 10k)");
  assert.strictEqual(kept.indexRefreshing, true, "still labelled as what it is");
  assert.strictEqual(kept.indexAgeMs, 4_000 + 30_000, "its index's age, grown by the time it was kept");
  assert.strictEqual(kept.ageMs, 30_000);
  assert.deepStrictEqual(kept.factions, first.factions);
  // Any other caller reads past the kept answer (it never serves as a fresh one) and leaves it for the panel.
  const strict = cachedIndustry(seams, { nowMs: 40_001 });
  assert.strictEqual(counts.builds, 2, "a caller without the floor builds");
  assert.strictEqual(strict.ageMs, 0);
  assert.strictEqual(cachedIndustry(seams, { nowMs: 40_002, minRebuildMs: floor }).indexAgeMs, 4_000 + 30_002);
  assert.strictEqual(counts.builds, 2, "the panel's kept answer is still there");
  invalidateIndustryCache();
});

check("LU JOB M5a: past the floor a previous-index refresh is stored and restarts the floor: one refresh per floor, off the request", async () => {
  const floor = service.__testing.INDUSTRY_MIN_REBUILD_MS;
  invalidateIndustryCache();
  const { seams, counts } = refreshingIndustrySeams(4_000);
  const sliced = (steps, options) => {
    let clock = 0;
    return require("../../server/src/_secondary/slicedRun").runSliced(steps, { ...options, budgetMs: 1, now: () => (clock += 1) });
  };
  cachedIndustry(seams, { nowMs: 10_000, minRebuildMs: floor, sliced });
  counts.revision++;
  const stale = cachedIndustry(seams, { nowMs: 10_000 + floor + 1, minRebuildMs: floor, sliced });
  assert.strictEqual(counts.builds, 1, "past the floor the request itself builds nothing");
  assert.strictEqual(stale.indexRefreshing, true);
  assert.strictEqual(stale.indexAgeMs, 4_000 + floor + 1);
  await service.__testing.industryRefreshing("0:0");
  assert.strictEqual(counts.builds, 2, "one refresh, off the request");
  const refresh = service.__testing.industryLastRefresh();
  assert.strictEqual(refresh.stored, true, "a previous-index answer is stored, marked");
  assert.ok(Array.isArray(refresh.maxTurnPhases), "the slowest turn's pause points are kept");
  const next = cachedIndustry(seams, { nowMs: 10_000 + floor + 5_000, minRebuildMs: floor, sliced });
  assert.strictEqual(counts.builds, 2, "served from the refreshed entry");
  assert.strictEqual(next.indexRefreshing, true);
  assert.strictEqual(next.indexAgeMs, 4_000 + 5_000 - 1, "the refreshed answer's own index age");
  assert.strictEqual(service.__testing.industryRefreshing("0:0"), null, "the floor restarted: no refresh at every read past the old one");
  invalidateIndustryCache();
});

check("LU JOB M5 (R14 MUST 1): with nothing to show the panel's read answers warming at once and builds in turns off the request", async () => {
  const floor = service.__testing.INDUSTRY_MIN_REBUILD_MS;
  invalidateIndustryCache();
  const seams = makeIndustrySeams();
  let builds = 0;
  const project = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = options => { builds++; return project(options); };
  const sliced = (steps, options) => {
    let clock = 0;
    return require("../../server/src/_secondary/slicedRun").runSliced(steps, { ...options, budgetMs: 1, now: () => (clock += 1) });
  };
  const panel = (nowMs) => cachedIndustryAnswer(seams, { nowMs, minRebuildMs: floor, warmOffRequest: true, sliced });
  const first = panel(10_000);
  assert.strictEqual(builds, 0, "the first read builds nothing on the request (it built the whole answer there)");
  assert.strictEqual(first.entry, null, "a warming answer is never kept");
  assert.strictEqual(first.answer.warming, true);
  assert.strictEqual(first.answer.running, false, "so the panel shows its snapshot and asks again");
  assert.strictEqual(first.answer.factions.length, 9);
  assert.ok(first.answer.factions.every(row => row.state === "warming"));
  panel(10_001);
  await service.__testing.industryRefreshing("0:0");
  assert.strictEqual(builds, 1, "one build, in turns, for both reads");
  assert.ok(service.__testing.industryLastRefresh().turns >= 6, "as separate turns");
  const built = panel(15_000);
  assert.strictEqual(builds, 1);
  assert.strictEqual(built.answer.running, true, "the next read gets the built answer");
  assert.strictEqual(built.answer.ageMs, 5_000);
  // Past the 300 s stale cap there is nothing to show again: warming, not a build on the request.
  const old = panel(10_000 + 300_001);
  assert.strictEqual(old.answer.warming, true);
  assert.strictEqual(builds, 1);
  await service.__testing.industryRefreshing("0:0");
  assert.strictEqual(builds, 2);
  // Without the option (readiness, direct callers) the read builds at once, as before.
  invalidateIndustryCache();
  assert.strictEqual(cachedIndustryAnswer(seams, { nowMs: 20_000, minRebuildMs: floor }).answer.running, true);
  assert.strictEqual(builds, 3);
  invalidateIndustryCache();
});

check("LU JOB M5 (R14 SHOULD 3): 3 failed off-request builds in a row show an error state with the last error, logged once; a good build clears it", async () => {
  const floor = service.__testing.INDUSTRY_MIN_REBUILD_MS;
  assert.strictEqual(service.__testing.INDUSTRY_REFRESH_FAILURES_MAX, 3);
  invalidateIndustryCache();
  const seams = makeIndustrySeams();
  let builds = 0;
  const project = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = options => { builds++; return project(options); };
  const failing = () => Promise.reject(new Error("refresh failed: disk busy"));
  const working = (steps, options) => {
    let clock = 0;
    return require("../../server/src/_secondary/slicedRun").runSliced(steps, { ...options, budgetMs: 1, now: () => (clock += 1) });
  };
  const panel = (nowMs, sliced) => cachedIndustryAnswer(seams, { nowMs, minRebuildMs: floor, warmOffRequest: true, sliced }).answer;
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.strictEqual(panel(10_000 + attempt, failing).warming, true, `try ${attempt}: still warming`);
    await service.__testing.industryRefreshing("0:0");
  }
  const failed = panel(20_000, failing);
  assert.strictEqual(failed.warming, undefined, "after 3 failures in a row it is no longer 'warming' (it was, for ever)");
  assert.strictEqual(failed.running, false);
  assert.match(failed.reason, /3 tries in a row failed.*refresh failed: disk busy/);
  assert.ok(failed.factions.every(row => row.state === "error"));
  await service.__testing.industryRefreshing("0:0");                     // it keeps trying, in turns
  assert.strictEqual(service.__testing.industryRefreshFailure("0:0").count, 4);
  assert.strictEqual(service.__testing.industryRefreshFailure("0:0").logs, 1, "one error line for the run, not one per try");
  assert.strictEqual(builds, 0, "never built on the request");
  panel(21_000, working);
  await service.__testing.industryRefreshing("0:0");
  assert.strictEqual(service.__testing.industryRefreshFailure("0:0"), null, "a stored build clears the run");
  assert.strictEqual(panel(22_000, working).running, true);
  invalidateIndustryCache();
});

check("Industry passes the projection's daily totals through to the panel (#307)", () => {
  const seams = makeIndustrySeams();
  const project = seams.livingEconomy.getIndustryProjection;
  const history = { available: true, reason: null, onlineMs: 1, dailyTotals: [{ totalID: "1:500001:587:manufacturing" }] };
  seams.livingEconomy.getIndustryProjection = options => ({ ...project(options), industryHistory: history });
  assert.deepStrictEqual(collectIndustry(seams, { nowMs: 1_700_000_000_000 }).industryHistory, history);
  seams.livingEconomy.getIndustryProjection = project;
  assert.strictEqual(collectIndustry(seams, { nowMs: 1_700_000_000_000 }).industryHistory, null,
    "an older economy without history reads as absent, which the panel calls unavailable");
});

check("the summary names every corporation and does not fetch a detail nobody asked for", () => {
  const seams = makeIndustrySeams();
  const result = collectIndustry(seams, { nowMs: 1_700_000_000_000 });
  assert.strictEqual(result.running, true);
  assert.strictEqual(result.detail, null);
  assert.deepStrictEqual(seams.livingEconomy.asked, [
    { corporationID: 0, nowMs: 1_700_000_000_000, stationRows: false, heavySections: [], allowStale: true },
  ]);
  assert.strictEqual(result.corporations.length, 2);
  // The corporation table is the first authority for a name.
  assert.strictEqual(result.corporations[0].corporationName, "Guristas Production");
  assert.strictEqual(result.corporations[0].hqSystemName, "Jita");
  assert.strictEqual(result.corporations[0].hqIsRegistered, true);
  // And a corporation the table has never heard of still gets a name, off the
  // economy's own owner ID, rather than being dropped from the list.
  assert.strictEqual(result.corporations[1].corporationName, "Corporation 1000045");
  assert.strictEqual(result.corporations[1].hqStationID, 60011866);
  assert.strictEqual(result.corporations[1].hqIsRegistered, false);
});

check("the current bridge contract keeps nine faction rows and faction detail", () => {
  const seams = makeIndustrySeams();
  const originalCoverage = seams.livingUniverse.inspect.getReplacementCoverageByCorporation;
  seams.livingUniverse.inspect.getReplacementCoverageByCorporation = nowMs => {
    const current = originalCoverage(nowMs);
    current.actorCount = 5_000;
    current.corporations[0].actors = 4_999;
    current.corporations.push({
      corporationID: 1000999,
      corporationName: "Guristas Logistics",
      factionID: 500010,
      factionName: "Guristas Pirates",
      mappingSource: "fixture-corporations-table",
      mappingStatus: "known",
      actors: 1,
      actorsFullyCovered: 1,
      actorsWithGaps: 0,
      actorsWithHullGaps: 0,
      coveragePercent: 100,
      hullCoveragePercent: 100,
      missingTypeCount: 0,
      missing: [],
    });
    return current;
  };
  const emptyStock = {
    available: true, types: 0, typesStocked: 0, units: 0, valueISK: 0,
    targetUnits: 0, fillPercent: 100,
  };
  const factionNames = [
    [500001, "Caldari State"], [500002, "Minmatar Republic"],
    [500003, "Amarr Empire"], [500004, "Gallente Federation"],
    [500010, "Guristas Pirates"], [500011, "Angel Cartel"],
    [500012, "Blood Raider Covenant"], [500019, "Sansha's Nation"],
    [500020, "Serpentis"],
  ];
  seams.livingEconomy.getIndustryProjection = (options) => {
    const { requestSources: _requestSources, ...asked } = options || {};
    seams.livingEconomy.asked.push(asked);
    return {
      ...INDUSTRY_PROJECTION,
      totals: { ...INDUSTRY_PROJECTION.totals, corporations: 1 },
      corporations: undefined,
      sources: { routes: { state: "unavailable" },
        factionStock: { state: "available", stationRows: 1 } },
      reconciliation: { uniqueSourceRows: { industryJobs: 1 } },
      factions: factionNames.map(([factionID, factionName]) => ({
        factionID, factionName, state: factionID === 500010 ? "available" : "empty",
        stationCount: factionID === 500010 ? 1 : 0,
        corporations: factionID === 500010
          ? [{ corporationID: 1000127, stations: 1, activeJobs: 1 }]
          : [],
        materials: { ...emptyStock }, products: { ...emptyStock },
        activeJobs: factionID === 500010 ? 1 : 0,
        gathering: { deposits: 0, pendingDeposits: 0, oreUnits: 0, oreVolumeM3: 0 },
        workforce: {}, blockers: factionID === 500010
          ? ["PIRATE_LOGISTICS_ROUTE_SOURCE_UNAVAILABLE"] : [],
      })),
      detail: options.factionID === 500010
        ? {
            ...industryDetailFor(1000127),
            factionID: 500010,
            factionName: "Guristas Pirates",
            corporationID: null,
            corporations: [{ corporationID: 1000127 }],
            factionStations: industryDetailFor(1000127).stations,
            blockers: ["PIRATE_LOGISTICS_ROUTE_SOURCE_UNAVAILABLE"],
          }
        : null,
    };
  };
  const result = collectIndustry(seams, {
    factionID: 500010,
    nowMs: 1_700_000_000_000,
  });
  assert.strictEqual(result.factions.length, 9);
  assert.strictEqual(result.factions.some(row => row.factionID === 500014), false);
  assert.deepStrictEqual(seams.livingEconomy.asked, [{
    factionID: 500010,
    corporationID: 0,
    nowMs: 1_700_000_000_000,
    stationRows: false,
    heavySections: [],
    allowStale: true,
  }]);
  assert.strictEqual(result.detail.factionID, 500010);
  assert.strictEqual(result.detail.corporationID, null);
  assert.deepStrictEqual(result.detail.corporations.map(row => row.corporationID),
    [1000127, 1000999],
    "a replacement-responsible corporation remains visible without owning an industry station");
  assert.strictEqual(result.reconciliation.uniqueSourceRows.industryJobs, 1);
  assert.strictEqual(result.reconciliation.monitorJoins.replacementActors, 5_000);
  assert.strictEqual(result.work.monitorJoinCounts.replacementActors, 5_000);
  assert.strictEqual(result.totals.corporations, 2);
});

check("the industry readiness receipt is bounded and contains live source counts", () => {
  const payload = collectIndustry(makeIndustrySeams(), {
    corporationID: 1000127,
    nowMs: 1_700_000_000_000,
  });
  payload.detail.privateRows = Array.from({ length: 10_000 }, (_entry, index) => ({
    index,
    secret: "not part of the readiness receipt",
  }));
  payload.detail.factionID = 500001;
  payload.sources = {
    ...payload.sources,
    factionStock: {
      ...payload.sources.factionStock,
      stationRows: 3,
      aggregateRowsExcluded: 2,
    },
  };
  const receipt = summarizeIndustryReadiness(payload, 500001);
  assert.strictEqual(receipt.source, "live");
  assert.strictEqual(receipt.readiness.contract, INDUSTRY_READINESS_CONTRACT);
  assert.strictEqual(receipt.readiness.factionRows, payload.factions.length);
  assert.strictEqual(receipt.readiness.totalStations, 3);
  assert.strictEqual(receipt.readiness.stationStockRows, 3);
  assert.strictEqual(receipt.readiness.aggregateStockRowsExcluded, 2);
  assert.strictEqual(receipt.readiness.selectedFactionID, 500001);
  assert.strictEqual(receipt.readiness.selectedKnown, true);
  assert.strictEqual(receipt.readiness.selectedStations, 1);
  assert.strictEqual(receipt.readiness.selectedCorporations, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 2_048);
  assert.strictEqual(JSON.stringify(receipt).includes("privateRows"), false);
});

check("the request list is joined to crews and names here, and the readiness receipt does not grow", () => {
  const seams = makeIndustrySeams();
  const block = {
    contract: 1, limitPerKind: 50, corporationID: null, total: 2, shown: 2, more: 0,
    kinds: {}, joins: { crews: "pending" }, unattributedRows: 0, satisfiedInputsHidden: 0,
    rows: [
      {
        requestID: "freight:LEF-1", kind: "freight", typeID: 222, typeName: "Type 222",
        sourceStationID: 60003760, sourceStationName: null, sourceSystemID: 0,
        destinationStationID: 60011866, destinationStationName: "Already Named",
        destinationSystemID: 30002659, corporationID: 1000127, corporationName: "From The Economy",
        assignment: { state: "assigned", count: 1, items: [{
          kind: "freight_job", jobID: "LEF-1", flightID: "flight-h", sourceStationID: 60003760,
          sourceStationName: null,
        }] },
      },
      {
        requestID: "procurement:1", kind: "procurement", typeID: 587, typeName: "Rifter",
        sourceStationID: 0, sourceSystemID: 0, destinationStationID: 0, destinationSystemID: 0,
        corporationID: 1000045, corporationName: null,
        assignment: { state: "not_assigned_by_design", reason: "MARKET_ORDER_FILLED_BY_ANY_SELLER",
          count: 0, items: [] },
      },
    ],
  };
  const crewAsked = [];
  seams.livingUniverse.inspect.getFlightByID = (flightID) => {
    crewAsked.push(flightID);
    return { flightID, family: "convoy", actorIDs: ["actor-h1"] };
  };
  seams.livingUniverse.inspect.getActorByID = () => ({
    actorID: "actor-h1", role: "escort", corporationID: 1000127,
    pilot: { characterName: "Kirtan Osimo" },
  });
  seams.worldData.getStationByID = (stationID) => (Number(stationID) === 60003760
    ? { stationName: "Jita IV - Moon 4" } : null);
  const projected = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = (options) => {
    const answer = projected(options);
    return answer.detail ? { ...answer, detail: { ...answer.detail, requests: block } } : answer;
  };
  const payload = collectIndustry(seams, { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  const requests = payload.detail.requests;
  assert.strictEqual(crewAsked.filter(id => id === "flight-h").length, 1,
    "the request's flight is joined once (the deposit crews ask for their own)");
  const freight = requests.rows.find(row => row.kind === "freight");
  assert.strictEqual(freight.assignment.items[0].crewState, "joined");
  assert.deepStrictEqual(freight.assignment.items[0].crew.pilots.map(pilot => pilot.name), ["Kirtan Osimo"]);
  assert.strictEqual(freight.sourceStationName, "Jita IV - Moon 4");
  assert.strictEqual(freight.assignment.items[0].sourceStationName, "Jita IV - Moon 4");
  assert.strictEqual(freight.destinationStationName, "Already Named", "a name the projection had is kept");
  assert.strictEqual(freight.corporationName, "Guristas Production",
    "the corporation table is the first authority for a name");
  assert.strictEqual(freight.destinationSystemName, "Perold");
  assert.strictEqual(freight.typeName, "Antimatter Charge S", "a placeholder type name is replaced off the registry");
  assert.strictEqual(requests.rows[1].assignment.state, "not_assigned_by_design");
  assert.strictEqual(requests.joins.crews, "joined");

  // The receipt reads the same fields it always did and stays bounded.
  payload.detail.factionID = 500001;
  const receipt = summarizeIndustryReadiness(payload, 500001);
  assert.deepStrictEqual(Object.keys(receipt.readiness).sort(), [
    "aggregateStockRowsExcluded", "contract", "factionRows", "selectedCorporations",
    "selectedFactionID", "selectedKnown", "selectedStations", "stationStockRows",
    "totalCorporations", "totalStations",
  ]);
  assert.strictEqual(JSON.stringify(receipt).includes("requests"), false);
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 2_048);
});

check("replacement coverage lands on its own corporation and nowhere else", () => {
  const result = collectIndustry(makeIndustrySeams(), { nowMs: 1_700_000_000_000 });
  assert.deepStrictEqual(result.corporations[0].catalogueCoverage, {
    pilots: 40, covered: 34, withGaps: 6, withHullGaps: 2,
    coveragePercent: 85, hullCoveragePercent: 95, missingTypeCount: 2,
  });
  // A station-owning corporation with no pilots is "nothing to cover", not
  // "fully covered" -- 100% would read as a supplied fleet that does not exist.
  assert.strictEqual(result.corporations[1].replacement, null);
  assert.strictEqual(result.corporations[0].replacement, null, "catalogue recognition is not a current pilot shortfall");
  assert.strictEqual(result.corporations[0].replacementNeeds.state, "unavailable");
  assert.strictEqual(result.coverage.available, true);
  assert.strictEqual(result.coverage.ageMs, 12_000);
});

check("current replacement needs remain separate from catalogue coverage and reach the industry source once", () => {
  const seams = makeIndustrySeams();
  const source = { actors: [], revision: "r1" };
  let reads = 0;
  seams.livingUniverse.inspect.getReplacementNeedsSource = () => { reads++; return source; };
  const needs = { state: "available", pilots: 40, waitingDestroyed: 3, destroyedMissingHull: 1, survivorRearm: 2,
    firstIssue: 1, missingTypeCount: 4 };
  seams.livingEconomy.getIndustryProjection = options => {
    assert.strictEqual(options.requestSources.replacementSource, source);
    return { ...INDUSTRY_PROJECTION, corporations: INDUSTRY_PROJECTION.corporations.map(row => ({ ...row,
      replacementNeeds: row.corporationID === 1000127 ? needs : { ...needs, pilots: 0, waitingDestroyed: 0, survivorRearm: 0, firstIssue: 0 } })) };
  };
  const result = collectIndustry(seams, { nowMs: 1_700_000_000_000 });
  assert.strictEqual(reads, 1);
  assert.strictEqual(result.corporations[0].replacement.withGaps, 3);
  assert.strictEqual(result.corporations[0].replacement.withHullGaps, 1, "only pilots actually short a hull");
  assert.strictEqual(result.corporations[0].replacement.survivorRearm, 2);
  assert.strictEqual(result.corporations[0].catalogueCoverage.withGaps, 6);
});

check("asking for one corporation gets its detail, its crew and its shortfall", () => {
  const seams = makeIndustrySeams();
  const result = collectIndustry(seams, { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  assert.deepStrictEqual(seams.livingEconomy.asked, [
    { corporationID: 1000127, nowMs: 1_700_000_000_000, stationRows: false, heavySections: [], allowStale: true },
  ]);
  assert.strictEqual(result.detail.corporationName, "Guristas Production");
  assert.strictEqual(result.detail.materials[0].typeName, "Tritanium");
  assert.strictEqual(result.detail.building[0].productTypeName, "Rifter");
  assert.strictEqual(result.detail.built[0].quantity, 12_000);
  // The deposit records a flight; the crew join says who was in it.
  assert.deepStrictEqual(
    result.detail.gathered[0].crew.pilots.map((pilot) => pilot.name),
    ["Miner 1", "Miner 2"],
  );
  assert.strictEqual(result.detail.gathered[0].crew.crewSize, 2);
  assert.strictEqual(result.detail.gathered[0].crew.corporationName, "Guristas Production");
  // The audit names type IDs; the item registry names the types.
  assert.deepStrictEqual(result.detail.catalogueMissing.map((row) => row.typeName),
    ["Rifter", "Antimatter Charge S"]);
  assert.deepStrictEqual(result.detail.catalogueMissing[1],
    { typeID: 222, typeName: "Antimatter Charge S", kind: "charge", pilots: 6, quantity: 3_600 });
});

check("a deposit whose flight is gone says so instead of naming a pilot", () => {
  const seams = makeIndustrySeams();
  // A population resize reconciles flights away. The deposit stays.
  seams.livingUniverse.inspect.getFlightByID = () => null;
  const result = collectIndustry(seams, { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  assert.strictEqual(result.detail.gathered[0].crew, null);
  // And the ore is still attributed and still counted.
  assert.strictEqual(result.detail.gathered[0].oreUnits, 14_000);

  // A flight that survived with no actors left in it is the other half of the
  // same case, and is not the same answer as "no flight".
  const standDown = makeIndustrySeams();
  standDown.livingUniverse.inspect.getActorByID = () => null;
  const second = collectIndustry(standDown, { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  assert.deepStrictEqual(second.detail.gathered[0].crew.pilots, []);
  assert.strictEqual(second.detail.gathered[0].crew.crewSize, 2);
});

check("a hired crew's delivery is a hired crew, not a flight that went missing", () => {
  // `notifyCustodyDelivery` writes `assignedFlightID: ""` on purpose: the miners
  // are a managed NPC fleet in a real scene, not a living-universe flight row.
  // Read as "no flight" that would print as a lost flight on every player crew's
  // ore, which is the commonest delivery on a played server.
  const seams = makeIndustrySeams();
  const detail = industryDetailFor(1000127);
  detail.gathered[0].assignedFlightID = "";
  detail.gathered[0].sourceFleetID = 4242;
  detail.gathered[0].depositID = "LEM-CUSTODY-9001:1:1";
  seams.livingEconomy.getIndustryProjection = () => ({ ...INDUSTRY_PROJECTION, detail });

  const crew = collectIndustry(seams, { corporationID: 1000127 }).detail.gathered[0].crew;
  assert.strictEqual(crew.kind, "hired_crew");
  assert.strictEqual(crew.fleetID, 4242);
  assert.deepStrictEqual(crew.pilots, []);
});

check("a crew bigger than the row is truncated, and says how many it truncated", () => {
  const seams = makeIndustrySeams();
  const actorIDs = Array.from({ length: 12 }, (_unused, index) => "miner-" + index);
  seams.livingUniverse.inspect.getFlightByID = () => livingFlight({
    flightID: "flight-mining-1", family: "miner", actorIDs,
  });
  const result = collectIndustry(seams, { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  assert.strictEqual(result.detail.gathered[0].crew.pilots.length, 6);
  assert.strictEqual(result.detail.gathered[0].crew.crewSize, 12);
});

check("no living universe costs the coverage section, not the tab", () => {
  const seams = makeIndustrySeams();
  seams.livingUniverse = null;
  const result = collectIndustry(seams, { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  assert.strictEqual(result.running, true);
  assert.strictEqual(result.coverage.available, false);
  assert.strictEqual(result.corporations[0].replacement, null);
  assert.deepStrictEqual(result.detail.missing, []);
  // Everything the economy owns is still there.
  assert.strictEqual(result.detail.materials.length, 1);
  assert.strictEqual(result.detail.gathered[0].crew, null);
});

check("an audit that throws is reported on the payload rather than losing the tab", () => {
  const seams = makeIndustrySeams();
  seams.livingUniverse.inspect.getReplacementCoverageByCorporation = () => {
    throw new Error("the population is being resized");
  };
  const result = collectIndustry(seams, { nowMs: 1_700_000_000_000 });
  assert.strictEqual(result.running, true);
  assert.match(result.coverage.error, /being resized/);
  assert.strictEqual(result.corporations[0].replacement, null);
});

check("no economy runtime, a disabled economy and a throwing one all read as not running", () => {
  const bare = makeIndustrySeams();
  bare.livingEconomy = null;
  const unavailable = collectIndustry(bare, {});
  assert.strictEqual(unavailable.running, false);
  assert.match(unavailable.reason, /no Living Universe economy runtime/);
  assert.strictEqual(unavailable.factions.length, 9);
  assert.strictEqual(unavailable.factions.some(row => row.factionID === 500014), false);

  const off = makeIndustrySeams();
  off.livingEconomy = {
    getIndustryProjection: () => ({ running: false, reason: "the living economy is off" }),
  };
  const disabled = collectIndustry(off, {});
  assert.strictEqual(disabled.running, false);
  assert.match(disabled.reason, /is off/);
  assert.strictEqual(disabled.factions.length, 9);

  const broken = makeIndustrySeams();
  broken.livingEconomy = {
    getIndustryProjection: () => { throw new Error("state is mid-reset"); },
  };
  const result = collectIndustry(broken, {});
  assert.strictEqual(result.running, false);
  assert.match(result.reason, /mid-reset/);
  assert.deepStrictEqual(result.corporations, []);
  assert.strictEqual(result.factions.length, 9);
  assert.ok(result.factions.every(row => row.state === "error"));
});

check("a corporation the economy does not model is answered, not left blank", () => {
  const seams = makeIndustrySeams();
  seams.livingEconomy.getIndustryProjection = () => ({ ...INDUSTRY_PROJECTION, detail: { known: false } });
  const result = collectIndustry(seams, { corporationID: 98765432 });
  assert.strictEqual(result.detail.known, false);
  assert.strictEqual(result.detail.corporationID, 98765432);
  assert.strictEqual(result.detail.corporationName, "Corporation 98765432");
});

check("a corporation's losses are named, secured and counted for the badge", () => {
  const seams = makeIndustrySeams();
  const result = collectIndustry(seams, { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  // The summary rows carry the badge counts, one pass over the ring for all.
  const [guristas, dodixie] = result.corporations;
  assert.deepStrictEqual(guristas.losses, { total: 2, lastDay: 2 });
  assert.deepStrictEqual(dodixie.losses, { total: 1, lastDay: 0 });

  const lost = result.detail.lost;
  assert.strictEqual(lost.available, true);
  assert.strictEqual(lost.total, 2, "the detail is this corporation's alone");
  assert.strictEqual(lost.playerCredited, 1);
  const [campaign, grid] = lost.rows;
  // The system is named and secured from the SDE, which the runtime does not read.
  assert.strictEqual(campaign.systemName, "Perold");
  assert.strictEqual(campaign.security, 0.5);
  assert.strictEqual(campaign.campaignName, "Guristas raid");
  assert.strictEqual(campaign.killerName, null);
  // A hull the runtime could not name comes off the type registry.
  assert.strictEqual(grid.shipName, "Rifter");
  // The killer is named off the session registry when logged in, else by ID.
  assert.strictEqual(grid.killerName, "Test Pilot");
  const ghost = makeIndustrySeams();
  ghost.sessionRegistry = { getSessions: () => [] };
  assert.strictEqual(
    collectIndustry(ghost, { corporationID: 1000127 }).detail.lost.rows[1].killerName,
    "Character 90000001",
  );
});

check("every station on the payload carries its system's security", () => {
  const result = collectIndustry(makeIndustrySeams(), { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  const [jita, rens] = result.corporations[0].stations;
  assert.strictEqual(jita.systemName, "Jita");
  assert.strictEqual(jita.security, 0.9);
  assert.strictEqual(rens.name, "Rens VI-8", "the economy's own fields survive the decoration");
  assert.strictEqual(result.detail.stations[0].security, 0.9);
});

check("a runtime without the loss log costs the tab that view and nothing else", () => {
  const seams = makeIndustrySeams();
  delete seams.livingUniverse.inspect.listShipLosses;
  const result = collectIndustry(seams, { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  assert.strictEqual(result.corporations[0].losses, null, "null, which is not zero losses");
  assert.strictEqual(result.detail.lost.available, false);
  assert.deepStrictEqual(result.detail.lost.rows, []);
  assert.strictEqual(result.detail.building.length, 1, "the rest of the detail is untouched");

  const throwing = makeIndustrySeams();
  throwing.livingUniverse.inspect.listShipLosses = () => { throw new Error("mid-reset"); };
  const broken = collectIndustry(throwing, { corporationID: 1000127, nowMs: 1_700_000_000_000 });
  assert.strictEqual(broken.detail.lost.available, false);
  assert.match(broken.detail.lost.error, /mid-reset/);
  assert.strictEqual(broken.running, true);
});

check("#578: the per-station rows are off by default, asked for with stationRows, and cached apart from the default answer", () => {
  const seams = makeIndustrySeams();
  invalidateIndustryCache();
  const slim = cachedIndustry(seams, { factionID: 500010, nowMs: 1_700_000_000_000 });
  assert.strictEqual(seams.livingEconomy.asked[0].stationRows, false, "the Monitor's default read asks for no station rows");
  const full = cachedIndustry(seams, { factionID: 500010, stationRows: true, nowMs: 1_700_000_001_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "the full-rows answer is its own cache entry, never served from the default one");
  assert.strictEqual(seams.livingEconomy.asked[1].stationRows, true);
  cachedIndustry(seams, { factionID: 500010, nowMs: 1_700_000_002_000 });
  cachedIndustry(seams, { factionID: 500010, stationRows: true, nowMs: 1_700_000_002_500 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "both entries are then hits (one entry per key, replaced, not a growing map)");
  assert.ok(slim && full);
  // Anything but the literal `true` (a string, 1) is the default.
  cachedIndustry(seams, { factionID: 500011, stationRows: "1", nowMs: 1_700_000_003_000 });
  assert.strictEqual(seams.livingEconomy.asked[2].stationRows, false);
  invalidateIndustryCache();
});

check("#578 L4: custody / receipts / stockBalances are left out by default; one can be asked for, a page at a time, and is cached apart", () => {
  const seams = makeIndustrySeams();
  invalidateIndustryCache();
  cachedIndustry(seams, { factionID: 500010, nowMs: 1_700_000_000_000 });
  assert.deepStrictEqual(seams.livingEconomy.asked[0].heavySections, [], "the default read asks for none of them");
  assert.ok(!("sectionOffset" in seams.livingEconomy.asked[0]) && !("sectionLimit" in seams.livingEconomy.asked[0]));
  cachedIndustry(seams, { factionID: 500010, detail: "custody", sectionOffset: "200", sectionLimit: "100", nowMs: 1_700_000_001_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "a section page is its own cache entry");
  assert.deepStrictEqual([seams.livingEconomy.asked[1].heavySections, seams.livingEconomy.asked[1].sectionOffset, seams.livingEconomy.asked[1].sectionLimit],
    [["custody"], "200", "100"]);
  cachedIndustry(seams, { factionID: 500010, detail: "custody", sectionOffset: "300", sectionLimit: "100", nowMs: 1_700_000_001_500 });
  assert.strictEqual(seams.livingEconomy.asked.length, 3, "another page is another entry");
  cachedIndustry(seams, { factionID: 500010, detail: "custody", sectionOffset: "200", sectionLimit: "100", nowMs: 1_700_000_002_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 3, "the first page is a hit");
  // Anything that is not one of the three sections is the default read.
  cachedIndustry(seams, { factionID: 500011, detail: "hulls", sectionOffset: "5", nowMs: 1_700_000_003_000 });
  assert.deepStrictEqual(seams.livingEconomy.asked[3].heavySections, []);
  assert.ok(!("sectionOffset" in seams.livingEconomy.asked[3]));
  invalidateIndustryCache();
});

check("#578 cold measure: while a refresh is under way the last built answer is served again (labelled, with its age) instead of recomputing the join", () => {
  const seams = makeIndustrySeams();
  let revision = 1, refreshing = false;
  seams.livingEconomy.getIndustrySourceRevision = () => ({ economy: revision });
  const inner = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = (options) => {
    const answer = inner(options);
    return refreshing ? { ...answer, indexRefreshing: true, indexAgeMs: 123 } : answer;
  };
  invalidateIndustryCache();
  const T = 1_700_000_000_000;
  const built = cachedIndustry(seams, { factionID: 500010, nowMs: T });
  assert.ok(!("indexRefreshing" in built));
  assert.strictEqual(seams.livingEconomy.asked.length, 1);

  revision = 2; refreshing = true;                              // stock moved; the economy is rebuilding its index
  const first = cachedIndustry(seams, { factionID: 500010, nowMs: T + 1_000 });
  assert.strictEqual(first.indexRefreshing, true);
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "the first refreshing poll asks the economy");

  const second = cachedIndustry(seams, { factionID: 500010, nowMs: T + 3_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "the next poll is served from the last built answer: no new join");
  assert.strictEqual(second.indexRefreshing, true, "and says so");
  assert.strictEqual(second.indexAgeMs, 3_000, "with the age of that answer");
  assert.deepStrictEqual(second.factions, built.factions, "same content as the last built answer");

  cachedIndustry(seams, { factionID: 500010, nowMs: T + 12_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "#578 F1: 11 s after the refreshing answer it is still reused (30 s window, not 10 s)");
  cachedIndustry(seams, { factionID: 500010, nowMs: T + 31_500 });
  assert.strictEqual(seams.livingEconomy.asked.length, 3, "after 30 s the economy is asked again");

  refreshing = false;                                           // the rebuild landed
  cachedIndustry(seams, { factionID: 500010, nowMs: T + 45_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 3, "inside the 30 s window the labelled last answer is still served (it says so)");
  const landed = cachedIndustry(seams, { factionID: 500010, nowMs: T + 62_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 4);
  assert.ok(!("indexRefreshing" in landed), "the real answer is back, unlabelled");
  const hit = cachedIndustry(seams, { factionID: 500010, nowMs: T + 63_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 4, "and cached as usual");
  assert.ok(!("indexRefreshing" in hit));

  // The last built answer is never served once it is 60 s old, whatever a refresh says.
  revision = 3; refreshing = true;
  cachedIndustry(seams, { factionID: 500010, nowMs: T + 117_000 });                // asks (no refreshing answer yet for this entry; it is 55 s old)
  assert.strictEqual(seams.livingEconomy.asked.length, 5);
  cachedIndustry(seams, { factionID: 500010, nowMs: T + 123_000 });                // within 30 s of the refreshing answer, but 61 s old: too old to reuse
  assert.strictEqual(seams.livingEconomy.asked.length, 6, "too old: ask again");
  invalidateIndustryCache();
});

function fakeIndustryResponse() {
  const chunks = [];
  return {
    chunks, statusCode: 0, headers: null,
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    write(chunk) { chunks.push(Buffer.from(chunk)); },
    end(chunk) { if (chunk !== undefined) chunks.push(Buffer.from(chunk)); },
    body() { return Buffer.concat(chunks); },
  };
}

check("#578 F1: a cached industry answer is serialized once per cache entry; every send parses to the same answer and only the per-call tail changes", () => {
  const seams = makeIndustrySeams();
  let revision = 1, refreshing = false;
  seams.livingEconomy.getIndustrySourceRevision = () => ({ economy: revision });
  const inner = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = (options) => {
    const answer = inner(options);
    return refreshing ? { ...answer, indexRefreshing: true, indexAgeMs: 123 } : answer;
  };
  invalidateIndustryCache();
  const T = 1_700_000_000_000;
  const send = (nowMs) => {
    const { answer, entry } = cachedIndustryAnswer(seams, { factionID: 500010, nowMs });
    const response = fakeIndustryResponse();
    sendIndustryAnswer(response, entry, answer);
    const body = response.body();
    assert.strictEqual(response.statusCode, 200);
    assert.strictEqual(Number(response.headers["Content-Length"]), body.length, "Content-Length is the bytes sent");
    assert.deepStrictEqual(JSON.parse(body.toString("utf8")), JSON.parse(JSON.stringify(answer)), "the body says exactly what the answer says");
    return { answer, entry, response };
  };
  const built = send(T);                                          // fresh build: serialized now, kept on the entry
  assert.strictEqual(built.response.headers["X-LU-Body-Reused"], "0");
  assert.ok(Buffer.isBuffer(built.entry.bodyHead));
  const head = built.entry.bodyHead;
  assert.match(built.response.headers["X-LU-Body-Ms"], /^\d+\.\d\d$/);

  const hit = send(T + 2_000);                                    // same revision: the same body, new ageMs in the tail
  assert.strictEqual(hit.entry, built.entry);
  assert.strictEqual(hit.response.headers["X-LU-Body-Reused"], "1");
  assert.strictEqual(hit.entry.bodyHead, head, "the payload was not serialized again");
  assert.strictEqual(JSON.parse(hit.response.body().toString("utf8")).ageMs, 2_000);

  revision = 2; refreshing = true;                               // first refreshing poll: a previous-index answer, never cached
  const { answer: first, entry: none } = cachedIndustryAnswer(seams, { factionID: 500010, nowMs: T + 3_000 });
  assert.strictEqual(none, null);
  assert.strictEqual(first.indexRefreshing, true);
  const reused = send(T + 5_000);                                 // the last built answer again, labelled, from the same body
  assert.strictEqual(reused.entry, built.entry);
  assert.strictEqual(reused.response.headers["X-LU-Body-Reused"], "1");
  const parsed = JSON.parse(reused.response.body().toString("utf8"));
  assert.strictEqual(parsed.indexRefreshing, true);
  assert.strictEqual(parsed.indexAgeMs, 5_000);
  assert.deepStrictEqual(parsed.factions, JSON.parse(JSON.stringify(built.answer.factions)));

  refreshing = false;                                             // the rebuild landed: a new entry with its own body (asked again after the 30 s window)
  const landed = send(T + 40_000);
  assert.notStrictEqual(landed.entry, built.entry);
  assert.strictEqual(landed.response.headers["X-LU-Body-Reused"], "0");
  assert.ok(!("indexRefreshing" in JSON.parse(landed.response.body().toString("utf8"))), "the new body has no stale label");
  assert.ok(industryBodyBytes() <= INDUSTRY_BODY_CACHE_MAX_BYTES);
  invalidateIndustryCache();
  assert.strictEqual(industryBodyBytes(), 0, "the bodies go with the cache");
});

check("#578 F1: the per-call tail is right for an empty payload and for a payload carrying its own copy of a per-call key", () => {
  for (const payload of [{}, { ageMs: 999, indexRefreshing: false, factions: [{ factionID: 1, name: "A \u00e9 \"q\"" }] }]) {
    const entry = { key: "x", payload };
    const answer = { ...payload, ageMs: 7, cacheMs: 1, cacheEntries: 1, cacheMaximumEntries: 32 };
    const response = fakeIndustryResponse();
    sendIndustryAnswer(response, entry, answer);
    assert.deepStrictEqual(JSON.parse(response.body().toString("utf8")), answer);
    assert.strictEqual(Number(response.headers["Content-Length"]), response.body().length);
  }
});

check("#578 cold measure (c): the first-read 'warming' answer says so and is never cached", () => {
  const seams = makeIndustrySeams();
  let warming = true;
  const inner = seams.livingEconomy.getIndustryProjection;
  seams.livingEconomy.getIndustryProjection = (options) => (warming
    ? (seams.livingEconomy.asked.push({ cold: true }), { running: false, warming: true, reason: "the industry index is being built", serverTime: 1, factions: [{ factionID: 500001, state: "warming" }], detail: null })
    : inner(options));
  invalidateIndustryCache();
  const first = cachedIndustry(seams, { factionID: 500010, nowMs: 1_700_000_000_000 });
  assert.strictEqual(first.running, false);
  assert.strictEqual(first.warming, true);
  assert.deepStrictEqual(first.corporations, []);
  cachedIndustry(seams, { factionID: 500010, nowMs: 1_700_000_001_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "asked again, not served from the cache");
  warming = false;
  const real = cachedIndustry(seams, { factionID: 500010, nowMs: 1_700_000_002_000 });
  assert.strictEqual(real.running, true);
  assert.ok(!("warming" in real));
  invalidateIndustryCache();
});

check("#578: an answer from the previous index is labelled and never cached under the new revision", () => {
  const seams = makeIndustrySeams();
  const inner = seams.livingEconomy.getIndustryProjection;
  let refreshing = true;
  seams.livingEconomy.getIndustryProjection = (options) => {
    const answer = inner(options);
    return refreshing ? { ...answer, indexRefreshing: true, indexAgeMs: 900 } : answer;
  };
  invalidateIndustryCache();
  const stale = cachedIndustry(seams, { nowMs: 1_700_000_000_000 });
  assert.strictEqual(stale.indexRefreshing, true);
  assert.strictEqual(stale.indexAgeMs, 900);
  cachedIndustry(seams, { nowMs: 1_700_000_001_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "a refreshing answer is asked again, not served from the cache");
  refreshing = false;
  const fresh = cachedIndustry(seams, { nowMs: 1_700_000_002_000 });
  assert.ok(!("indexRefreshing" in fresh));
  cachedIndustry(seams, { nowMs: 1_700_000_003_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 3, "the real answer is cached as before");
  invalidateIndustryCache();
});

check("the route's projection is walked once per window, and per corporation", () => {
  const seams = makeIndustrySeams();
  invalidateIndustryCache();
  const first = cachedIndustry(seams, { nowMs: 1_700_000_000_000 });
  assert.strictEqual(first.ageMs, 0);
  assert.strictEqual(first.cacheMs, INDUSTRY_CACHE_MS);

  // Inside the window, the same walk. The projection walks every station's stock
  // for every owner on the thread that owns the 100 ms tick, so a page polling
  // every two seconds must not turn into that walk every two seconds.
  const second = cachedIndustry(seams, { nowMs: 1_700_000_002_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 1);
  assert.strictEqual(second.ageMs, 2_000);

  // A different corporation is a different answer, inside the window or not.
  // Handing back the previous one's tables under the newly highlighted row is
  // the bug this key exists to stop.
  const picked = cachedIndustry(seams, {
    corporationID: 1000127, nowMs: 1_700_000_002_500,
  });
  assert.strictEqual(seams.livingEconomy.asked.length, 2);
  assert.strictEqual(picked.detail.corporationID, 1000127);
  assert.strictEqual(picked.ageMs, 0);

  // And past the window it walks again.
  cachedIndustry(seams, { corporationID: 1000127, nowMs: 1_700_000_020_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 3);
  invalidateIndustryCache();
});

check("the cluster loss list names every corporation's losses and joins the pilot's flight", () => {
  const seams = makeIndustrySeams();
  const result = collectLosses(seams, { nowMs: 1_700_000_000_000 });
  assert.strictEqual(result.available, true);
  assert.strictEqual(result.total, 3, "unfiltered: both corporations");
  assert.deepStrictEqual(result.rows.map((row) => row.corporationID), [1000127, 1000127, 1000045]);
  const [campaign, grid, retriever] = result.rows;
  assert.strictEqual(campaign.systemName, "Perold");
  assert.strictEqual(grid.shipName, "Rifter", "an unnamed hull comes off the type registry");
  assert.strictEqual(grid.killerName, "Test Pilot");
  // The actor is gone for these two; a live one names the flight it flies in.
  assert.strictEqual(campaign.flightID, null);
  seams.livingUniverse.inspect.getActorByID = (actorID) => (actorID === "hauler-9"
    ? livingActor({ actorID: "hauler-9", role: "hauler", flightID: "flight-haul-9" }) : null);
  assert.strictEqual(collectLosses(seams, { nowMs: 1_700_000_000_000 }).rows[0].flightID, "flight-haul-9");
  assert.strictEqual(retriever.systemName, "Perold");
  assert.strictEqual(collectLosses(seams, { limit: 1, nowMs: 1_700_000_000_000 }).rows.length, 1);
});

check("#578: while the industry index is being built the price read says so, is not the 'economy is off' answer, and is not cached", () => {
  const seams = makeIndustrySeams();
  invalidateIndustryCache();
  let warming = true;
  const calls = [];
  seams.livingEconomy.listReplacementCostsByLoss = (options) => { calls.push(options); return warming ? { warming: true } : new Map(); };
  const first = collectLosses(seams, { nowMs: 1_700_000_000_000 });
  assert.ok(first.rows.every((row) => !row.replacement || row.replacement.available !== true));
  const read = require("../../server/src/_secondary/luMonitor/server").__testing.cachedReplacementCosts(seams, 1_700_000_000_000);
  assert.strictEqual(read.warming, true);
  assert.match(read.reason, /being computed/);
  const answer = collectLosses(seams, { nowMs: 1_700_000_000_000, replacementCosts: read });
  assert.deepStrictEqual(answer.replacementCosts, { available: false, reason: read.reason, warming: true }, "the answer carries the warming flag the page reads");
  assert.doesNotMatch(read.reason, /economy is off/);
  const before = calls.length;
  require("../../server/src/_secondary/luMonitor/server").__testing.cachedReplacementCosts(seams, 1_700_000_001_000);
  assert.strictEqual(calls.length, before + 1, "a warming answer is asked again, not served from the cache");
  warming = false;
  const real = require("../../server/src/_secondary/luMonitor/server").__testing.cachedReplacementCosts(seams, 1_700_000_002_000);
  assert.strictEqual(real.available, true);
  invalidateIndustryCache();
});

check("a runtime without the loss log, or one that throws, says so rather than listing nothing", () => {
  const seams = makeIndustrySeams();
  delete seams.livingUniverse.inspect.listShipLosses;
  const absent = collectLosses(seams, {});
  assert.strictEqual(absent.available, false);
  assert.match(absent.reason, /keeps no loss log/);

  const throwing = makeIndustrySeams();
  throwing.livingUniverse.inspect.listShipLosses = () => { throw new Error("mid-reset"); };
  const broken = collectLosses(throwing, {});
  assert.strictEqual(broken.available, false);
  assert.match(broken.reason, /mid-reset/);
});

check("/industry and /losses share one read of the ring per window", () => {
  const seams = makeIndustrySeams();
  const inner = seams.livingUniverse.inspect.listShipLosses;
  const unfiltered = [];
  seams.livingUniverse.inspect.listShipLosses = (options = {}, nowMs) => {
    if (!options.corporationID) unfiltered.push(nowMs);
    return inner(options, nowMs);
  };
  invalidateIndustryCache();
  cachedIndustry(seams, { nowMs: 1_700_000_000_000 });
  const listed = cachedLosses(seams, { nowMs: 1_700_000_001_000 });
  assert.strictEqual(unfiltered.length, 1, "the list reuses the badges' read");
  assert.strictEqual(listed.rows.length, 3);
  assert.strictEqual(listed.ageMs, 1_000);
  cachedLosses(seams, { nowMs: 1_700_000_002_000 });
  assert.strictEqual(unfiltered.length, 1, "and a second poll inside the window reads nothing");
  cachedLosses(seams, { nowMs: 1_700_000_020_000 });
  assert.strictEqual(unfiltered.length, 2, "past the window it reads once more");
});

check("industry cache switches factions and refreshes in-window source mutations", () => {
  const seams = makeIndustrySeams();
  let economyRevision = 40;
  let factionStockRevision = 7;
  let populationRevision = 12;
  let facilityRevision = 9;
  let permissionRevision = 1;
  let marketRevision = "ready:1";
  let coverageRevision = "2:aaaa";
  let lossRevision = "8:8:1000";
  let territoryRevision = "40:cccc";
  seams.livingEconomy.getIndustrySourceRevision = () => ({
    economy: economyRevision,
    factionStock: factionStockRevision,
    population: populationRevision,
    facilities: facilityRevision,
    permissions: permissionRevision,
    marketStock: marketRevision,
  });
  seams.livingUniverse.inspect.getReplacementCoverageRevision = () => coverageRevision;
  seams.livingUniverse.inspect.getIndustryLossRevision = () => lossRevision;
  seams.livingUniverse.inspect.getIndustryTerritoryRevision = () => territoryRevision;
  invalidateIndustryCache();

  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_000_000 });
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_001_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 1,
    "an unchanged faction and source revision reuse the selection");

  cachedIndustry(seams, { factionID: 500002, nowMs: 1_700_000_001_500 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2,
    "a faction switch has its own cache key");

  economyRevision += 1;
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_002_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 3,
    "a job/deposit/demand/blueprint mutation refreshes before the age window");

  factionStockRevision += 1;
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_002_100 });
  assert.strictEqual(seams.livingEconomy.asked.length, 4,
    "a faction balance/custody mutation refreshes before the age window");

  populationRevision += 1;
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_002_200 });
  assert.strictEqual(seams.livingEconomy.asked.length, 5,
    "an identity/home/work mutation refreshes before the age window");

  facilityRevision += 1;
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_002_300 });
  assert.strictEqual(seams.livingEconomy.asked.length, 6,
    "a catalog facility mutation refreshes before the age window");

  permissionRevision += 1;
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_002_350 });
  assert.strictEqual(seams.livingEconomy.asked.length, 7,
    "a permissions-contract revision refreshes before the age window");

  marketRevision = "ready:2";
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_002_400 });
  assert.strictEqual(seams.livingEconomy.asked.length, 8,
    "a public-market source revision refreshes without redefining faction stock");

  // The universe-derived revisions (coverage, losses, territory) are read at most once a
  // second, so each of these mutations lands a second after the last read.
  coverageRevision = "2:bbbb";
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_003_100 });
  assert.strictEqual(seams.livingEconomy.asked.length, 9,
    "same-count ownership changes invalidate the replacement join");

  lossRevision = "9:8:2000";
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_004_200 });
  assert.strictEqual(seams.livingEconomy.asked.length, 10,
    "a same-size loss-ring mutation invalidates loss and demand joins");

  territoryRevision = "40:dddd";
  cachedIndustry(seams, { factionID: 500001, nowMs: 1_700_000_005_300 });
  assert.strictEqual(seams.livingEconomy.asked.length, 11,
    "same-count facility/territory reassignment invalidates corporation decoration");

  let latest = null;
  for (let index = 0; index < INDUSTRY_CACHE_MAX_ENTRIES + 4; index += 1) {
    latest = cachedIndustry(seams, {
      factionID: 500001,
      corporationID: 20_000_000 + index,
      nowMs: 1_700_000_003_000,
    });
  }
  assert.strictEqual(latest.cacheEntries, INDUSTRY_CACHE_MAX_ENTRIES);
  invalidateIndustryCache();
});

check("a cache hit does not re-walk the universe revisions on every request", () => {
  // Coverage hashes every actor, territory stringifies every flight and loss hashes the
  // ring. Reading them per request, hits included, made a 5 s poll an O(actors) cost.
  const seams = makeIndustrySeams();
  const calls = { coverage: 0, losses: 0, territory: 0 };
  let coverageRevision = "2:aaaa";
  seams.livingUniverse.inspect.getReplacementCoverageRevision = () => { calls.coverage += 1; return coverageRevision; };
  seams.livingUniverse.inspect.getIndustryLossRevision = () => { calls.losses += 1; return "8:8:1000"; };
  seams.livingUniverse.inspect.getIndustryTerritoryRevision = () => { calls.territory += 1; return "40:cccc"; };
  invalidateIndustryCache();
  const T = 1_700_000_100_000;
  cachedIndustry(seams, { factionID: 500001, nowMs: T });
  const afterBuild = { ...calls };
  for (const offset of [100, 200, 300, 500, 900]) {
    cachedIndustry(seams, { factionID: 500001, nowMs: T + offset });
  }
  assert.deepStrictEqual(calls, afterBuild, "hits inside the recheck interval do no universe walk");
  assert.strictEqual(seams.livingEconomy.asked.length, 1);

  // A real mutation is seen on the first request after the interval, and rebuilds.
  coverageRevision = "2:bbbb";
  cachedIndustry(seams, { factionID: 500001, nowMs: T + 1_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "the mutation invalidates the selection");
  assert.strictEqual(calls.coverage, afterBuild.coverage + 1);

  // The next poll of a steady five-second cadence is a hit, with one read in the interval.
  const before = { ...calls };
  cachedIndustry(seams, { factionID: 500001, nowMs: T + 1_000 + 5_000 });
  assert.strictEqual(seams.livingEconomy.asked.length, 2, "a poll five seconds on reuses the answer");
  assert.strictEqual(calls.coverage, before.coverage + 1);

  // A settings write drops the memo with the cache.
  invalidateIndustryCache();
  cachedIndustry(seams, { factionID: 500001, nowMs: T + 6_100 });
  assert.strictEqual(seams.livingEconomy.asked.length, 3);
  invalidateIndustryCache();
});

check("describeDepositCrew needs the inspect seam and refuses to guess without it", () => {
  assert.strictEqual(describeDepositCrew({}, "flight-mining-1"), null);
  assert.strictEqual(describeDepositCrew({ livingUniverse: {} }, "flight-mining-1"), null);
  const throwing = {
    livingUniverse: { inspect: { getFlightByID: () => { throw new Error("no state"); } } },
  };
  assert.strictEqual(describeDepositCrew(throwing, "flight-mining-1"), null);
});

check("a delivery's crew is named from the pilot identity, not a field actors lack", () => {
  // Recent Deliveries printed `living_actor_3809` for every pilot, because it
  // read `actor.name` and a living actor has no such field. The name is on the
  // identity, minted and persisted, and it is what the Pilots page reads.
  const actors = {
    living_actor_1: livingActor({
      actorID: "living_actor_1",
      role: "miner",
      shipTypeID: 32_880,
      corporationID: 1000127,
      corporationName: "Deep Core Mining Inc.",
      pilot: { characterID: 98_000_001, characterName: "Aardvark Vanderfoot" },
    }),
    // No identity minted yet: the row degrades to the ID rather than blanking,
    // the same way the panel's own fallback does.
    living_actor_2: livingActor({
      actorID: "living_actor_2", role: "miner", pilot: null,
    }),
  };
  const seams = {
    livingUniverse: {
      inspect: {
        getFlightByID: () => livingFlight({
          flightID: "flight-mining-1",
          family: "mining",
          actorIDs: ["living_actor_1", "living_actor_2"],
        }),
        getActorByID: (actorID) => actors[actorID] || null,
        getActorShipDisplayName: (actor) => (
          String(actor && actor.corporationName || "Independent") + " Miner"
        ),
      },
    },
  };

  const crew = describeDepositCrew(seams, "flight-mining-1");
  assert.deepStrictEqual(crew.pilots.map((entry) => entry.name),
    ["Aardvark Vanderfoot", "living_actor_2"]);
  assert.strictEqual(crew.corporationName, "Deep Core Mining Inc.");
  assert.strictEqual(crew.crewSize, 2);

  // The ship name is derived from the seam, never read off the actor: nothing in
  // the runtime writes `actor.shipName`, so reading it made this column null for
  // every pilot that has ever appeared in it.
  assert.deepStrictEqual(crew.pilots.map((entry) => entry.shipName),
    ["Deep Core Mining Inc. Miner", "Independent Miner"]);
});

check("a crew row survives a seam with no ship-name derivation", () => {
  // `getActorShipDisplayName` is one of the optional lookups: an operator tool
  // wired without it gets a crew row missing a column, not a 500.
  const seams = {
    livingUniverse: {
      inspect: {
        getFlightByID: () => livingFlight({
          flightID: "flight-mining-1", actorIDs: ["living_actor_1"],
        }),
        getActorByID: () => livingActor({ actorID: "living_actor_1", role: "miner" }),
      },
    },
  };
  const crew = describeDepositCrew(seams, "flight-mining-1");
  assert.strictEqual(crew.pilots.length, 1);
  assert.strictEqual(crew.pilots[0].shipName, null);
});

check("panel trusts explicit success even when reply wording suggests the opposite", () => {
  for (const [success, message] of [[false, "Spawned 5 hulls."], [true, "Request accepted."]]) {
    const seams = makeSeams();
    seams.chat.executeChatCommand = () => ({ handled: true, success, message });
    const result = performSpawnRats(seams, {
      characterID: 90000001, poolID: "guristas", amount: 5, delivery: "beside",
    });
    assert.strictEqual(result.body.success, success);
    assert.strictEqual(result.body.message, message);
  }
});

// ---- the activity feed ----
//
// /events merges five records the runtime already keeps, each with its own
// clock. What is ours is the merge: the order, the three filters, the refs in
// server IDs, and that reading them changes none of them.

const EVENTS_NOW = 1_770_000_000_000;

// One state object every stub below reads from and hands back unchanged, so a
// read that wrote to what it was given shows up in the deep compare.
function makeEventWorld() {
  return {
    losses: [{
      actorID: "actor-1", pilotName: "Aidonis Kaminen", corporationID: 1000001,
      corporationName: "Guristas Production", systemID: 30002659, shipTypeID: 587,
      shipName: null, lostAtMs: EVENTS_NOW - 10_000, killerCharacterID: 0, opponentName: "Caldari Navy",
    }],
    hunts: [{
      huntID: "pirate-hunt:f-1:1", leaderFlightID: "f-1", corporationID: 1000001,
      status: "active", phase: "stalking", contactSystemID: 30002659, homeSystemID: 30000142,
      trace: [
        { atMs: EVENTS_NOW - 50_000, phase: "scouting", reason: "scout-discovery", ageMs: 50_000 },
        { atMs: EVENTS_NOW - 20_000, phase: "stalking", reason: "support-reserved:f-2", ageMs: 20_000 },
      ],
    }],
    encounters: [{
      encounterID: "LUC-00000007", targetSystemID: 30000142, phase: "active", kind: "pirate_interdiction",
      battleClass: "skirmish", attackerFlightID: "f-1", defenderFlightID: "f-9", plannedShipCount: 6,
      scheduledAtMs: EVENTS_NOW - 40_000, startsAtMs: EVENTS_NOW - 35_000, startedAtMs: EVENTS_NOW - 30_000,
      endsAtMs: EVENTS_NOW + 60_000,
    }],
    contracts: [{
      contractID: "hc-1", serial: 1, crewName: "Venture Crew #1", packageName: "Venture Crew",
      state: "active", order: "support_mining", currentSystemID: 30000142,
      createdAtMs: EVENTS_NOW - 60_000, lastDeliveryAtMs: EVENTS_NOW - 5_000,
      lastDeliveryStationID: 60003760, updatedAtMs: EVENTS_NOW - 5_000,
    }],
    operations: {
      red: {
        ownerID: "alliance-defence:red:1", allianceKey: "red", status: "returned",
        destination: { systemID: 30002659 }, flightIDs: ["f-7"],
        startedAtMs: EVENTS_NOW - 45_000, endedAtMs: EVENTS_NOW - 15_000,
      },
    },
  };
}

function makeEventSeams(world = makeEventWorld(), reads = {}) {
  invalidateIndustryCache();
  invalidateUniverseCache();
  service.__testing.invalidateEventsCache();
  const count = (name) => { reads[name] = (reads[name] || 0) + 1; };
  const seams = makeSeams();
  seams.livingUniverse.inspect.listShipLosses = () => {
    count("losses");
    return { losses: world.losses, total: world.losses.length };
  };
  seams.livingUniverse.inspect.listTerritorialActivity = () => {
    count("hunts");
    return { hunts: world.hunts };
  };
  seams.livingUniverse.inspect.getActorByID = (actorID) =>
    (String(actorID) === "actor-1" ? { actorID: "actor-1", flightID: "flight-1" } : null);
  seams.livingUniverse.getStatus = () => {
    count("status");
    return { conflict: { activeEncounters: world.encounters } };
  };
  seams.contracts.getDefaultContractService = () => ({
    listActiveContracts: () => {
      count("contracts");
      return { success: true, data: { contracts: world.contracts } };
    },
  });
  seams.allianceAi = {
    summarize: () => {
      count("war");
      return {
        enabled: true,
        alliances: [{ key: "red", allianceTicker: "RED", allianceName: "Red Ascendancy" }],
        strategy: { operations: world.operations },
      };
    },
  };
  seams.corporations = {
    getCorporationPublicInfo: (id) => (Number(id) === 1000001 ? { corporationName: "Guristas Production" } : null),
  };
  seams.worldData.getStationByID = (id) => (Number(id) === 60003760 ? { stationName: "Jita IV - Moon 4" } : null);
  return seams;
}

check("the feed merges its five sources newest first, with refs in server IDs", () => {
  const result = service.__testing.collectEvents(makeEventSeams(), { nowMs: EVENTS_NOW });
  assert.strictEqual(result.available, true);
  const times = result.events.map((event) => event.atMs);
  assert.deepStrictEqual(times, [...times].sort((a, b) => b - a), "newest first");
  assert.deepStrictEqual(new Set(result.events.map((event) => event.kind)),
    new Set(["loss", "hunt", "engagement", "crew", "war"]));

  const loss = result.events.find((event) => event.kind === "loss");
  assert.strictEqual(loss.text, "{0} of {2} lost a Rifter in {1} to Caldari Navy");
  assert.deepStrictEqual(loss.refs, [
    { type: "pilot", id: "actor-1", name: "Aidonis Kaminen" },
    { type: "system", id: 30002659, name: "Perold" },
    { type: "corp", id: 1000001, name: "Guristas Production" },
    // Named from its home corporation and its kind, with the flight ID kept for the link.
    { type: "fleet", id: "flight-1", name: "Guristas Production raiders" },
  ]);
  const step = result.events.find((event) => event.kind === "hunt" && event.atMs === EVENTS_NOW - 20_000);
  assert.deepStrictEqual(step.refs.map((ref) => ref.type + ":" + ref.id),
    ["hunt:pirate-hunt:f-1:1", "fleet:f-1", "corp:1000001", "system:30002659"]);
  const fight = result.events.find((event) => event.kind === "engagement");
  assert.strictEqual(fight.atMs, EVENTS_NOW - 30_000, "an engagement is placed at its start");
  assert.match(fight.text, /\{1\} against \{2\}/);
  const delivered = result.events.find((event) => event.key === "crew:hc-1:delivered:" + (EVENTS_NOW - 5_000));
  assert.strictEqual(delivered.text, "{0} delivered to Jita IV - Moon 4");
  assert.deepStrictEqual(delivered.refs[0], { type: "crew", id: "hc-1", name: "Venture Crew #1" });
  // The update time equals the delivery, so it is not a second event.
  assert.ok(!result.events.some((event) => event.key.startsWith("crew:hc-1:updated")));
  const war = result.events.filter((event) => event.kind === "war").map((event) => event.text);
  assert.deepStrictEqual(war, [
    "Red Ascendancy's defence of {0} ended: returned",
    "Red Ascendancy sent 1 fleets to defend {0}",
  ]);
  assert.match(result.sources.engagement.reason, /Only engagements under way/);
  assert.strictEqual(result.cursor, EVENTS_NOW - 5_000);
});

check("the feed honours since, kinds and limit", () => {
  const seams = makeEventSeams();
  const since = service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW, since: EVENTS_NOW - 20_000 });
  assert.ok(since.events.every((event) => event.atMs > EVENTS_NOW - 20_000), "since is exclusive");
  assert.deepStrictEqual(since.events.map((event) => event.kind).sort(), ["crew", "loss", "war"]);

  const kinds = service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW, kinds: "hunt,nonsense" });
  assert.deepStrictEqual(kinds.kinds, ["hunt"]);
  assert.deepStrictEqual(Object.keys(kinds.sources), ["hunt"]);
  assert.ok(kinds.events.length === 2 && kinds.events.every((event) => event.kind === "hunt"));

  const limited = service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW, limit: 2 });
  assert.strictEqual(limited.events.length, 2);
  assert.strictEqual(limited.truncated, true);
  assert.strictEqual(limited.cursor, limited.events[0].atMs);

  const quiet = service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW, since: EVENTS_NOW });
  assert.deepStrictEqual(quiet.events, []);
  assert.strictEqual(quiet.cursor, EVENTS_NOW, "nothing new keeps the cursor where it was");
});

check("reading the feed writes nothing to what it reads", () => {
  const world = makeEventWorld();
  const before = JSON.parse(JSON.stringify(world));
  const seams = makeEventSeams(world);
  service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW });
  service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW + 1_000, since: EVENTS_NOW - 30_000, kinds: "loss,war" });
  assert.deepStrictEqual(world, before);
});

check("LU JOB M4d: GET /events reads its sources in turns, serves the last ones meanwhile, and shows the same feed", async () => {
  const { collectEvents, collectEventsSliced, eventSourcesLastBuild } = service.__testing;
  assert.strictEqual(typeof collectEventsSliced, "function", "the route's reader exists");
  const plain = collectEvents(makeEventSeams(), { nowMs: EVENTS_NOW });
  const reads = {};
  const world = makeEventWorld();
  const seams = makeEventSeams(world, reads);
  let pauses = 0;
  seams.livingUniverse.inspect.listTerritorialActivitySteps = function* walk() {
    reads.hunts = (reads.hunts || 0) + 1;
    for (let pause = 0; pause < 30; pause += 1) { pauses += 1; yield "territory-walk"; }
    return { hunts: world.hunts };
  };
  let clock = 0;
  const oneStepPerTurn = (steps, options) =>
    require("../../server/src/_secondary/slicedRun").runSliced(steps, { ...options, budgetMs: 1, now: () => (clock += 1) });
  const ask = (options) => collectEventsSliced(seams, options, { sliced: oneStepPerTurn });
  const first = await ask({ nowMs: EVENTS_NOW });
  assert.deepStrictEqual(first, plain, "the same answer, key for key, as the plain read");
  assert.ok(eventSourcesLastBuild().turns >= 31, `the hunt walk ran in turns: ${eventSourcesLastBuild().turns}`);
  assert.strictEqual(pauses, 30);
  await ask({ nowMs: EVENTS_NOW + 1_000, since: EVENTS_NOW - 20_000 });
  assert.deepStrictEqual(reads, { losses: 1, hunts: 1, status: 1, contracts: 1, war: 1 }, "one read per window");
  // Past the window: the last sources at once, with their age, while one read builds the next.
  world.losses.push({ ...world.losses[0], lossID: "late-loss", lostAtMs: EVENTS_NOW + 1_500 });
  const stale = await ask({ nowMs: EVENTS_NOW + 2 * INDUSTRY_CACHE_MS });
  assert.strictEqual(stale.ageMs, 2 * INDUSTRY_CACHE_MS);
  assert.deepStrictEqual(stale.events, first.events, "the caller is not made to wait");
  await ask({ nowMs: EVENTS_NOW + 2 * INDUSTRY_CACHE_MS + 1 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(reads.hunts, 2, "one read was started for the two asks");
  const fresh = await ask({ nowMs: EVENTS_NOW + 2 * INDUSTRY_CACHE_MS + 2 });
  assert.strictEqual(fresh.ageMs, 2);
  assert.strictEqual(fresh.events.length, first.events.length + 1, "the next ask has what happened since");
  assert.strictEqual(fresh.cursor, EVENTS_NOW + 1_500);
});

check("the feed reads each source once per cache window, however often it is asked", () => {
  const reads = {};
  const seams = makeEventSeams(makeEventWorld(), reads);
  service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW });
  service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW + 1_000, since: EVENTS_NOW - 20_000 });
  assert.deepStrictEqual(reads, { losses: 1, hunts: 1, status: 1, contracts: 1, war: 1 });
  // Two short windows on: the other sources rebuild; the status walk is on the
  // long 30 s window since #393, so it is still shared.
  service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW + 2 * INDUSTRY_CACHE_MS });
  assert.deepStrictEqual(reads, { losses: 2, hunts: 2, status: 1, contracts: 2, war: 2 });
  // Past the status window: one new status walk.
  service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW + 40_000 });
  assert.strictEqual(reads.status, 2);
});

check("a tree with none of the feed's sources says so rather than answering empty", () => {
  invalidateIndustryCache();
  invalidateUniverseCache();
  service.__testing.invalidateEventsCache();
  const seams = makeSeams();
  seams.livingUniverse = { inspect: {} };
  seams.contracts.getDefaultContractService = () => ({
    listActiveContracts: () => ({ success: false, errorMsg: "INDUSTRIAL_HIRELINGS_DISABLED" }),
  });
  const result = service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW });
  assert.strictEqual(result.available, false);
  assert.match(result.reason, /None of the feed's sources/);
  assert.match(result.sources.crew.reason, /Crew hiring is off/);
  assert.match(result.sources.war.reason, /not present/);
  assert.deepStrictEqual(result.events, []);
});

// ---- the doctrine list ----

const DOCTRINE_TYPES = {
  587: ["Rifter", "Frigate"],
  629: ["Rupture", "Cruiser"],
  17478: ["Retriever", "Mining Barge"],
  484: ["200mm AutoCannon II", "Projectile Weapon"],
  2873: ["125mm Gatling AutoCannon II", "Projectile Weapon"],
  2961: ["720mm Howitzer Artillery II", "Projectile Weapon"],
  17482: ["Strip Miner I", "Strip Miner"],
};
const CHARGE_SIZES = { 484: 1, 2873: 1, 2961: 2 };

function makeDoctrineSeams({ walks = { count: 0 }, profiles = true } = {}) {
  service.__testing.invalidateDoctrinesCache();
  const seams = makeSeams();
  seams.itemTypes = {
    resolveItemByTypeID: (typeID) => {
      const row = DOCTRINE_TYPES[Number(typeID)];
      return row ? { typeID: Number(typeID), name: row[0], groupName: row[1] } : null;
    },
  };
  seams.fitting.getTypeAttributeValue = (typeID, name) =>
    (name === "chargeSize" ? CHARGE_SIZES[Number(typeID)] || null : 0);
  seams.fittedShipProfile = profiles ? {
    resolveFittedProfile: ({ shipTypeID }) => (Number(shipTypeID) === 17478
      ? { source: "hull", fallbackReason: "missing charge" }
      : { source: "fitted", fallbackReason: null }),
  } : null;
  seams.npcCatalogs = {
    listDoctrineCatalogs: () => [{
      key: "traffic",
      getDoctrines: () => {
        walks.count += 1;
        return [
          { doctrineID: "rupture_skirmish", shipTypeID: 629, hullName: "Rupture", role: "raider",
            modules: [{ typeID: 2873, quantity: 3, name: "125mm Gatling AutoCannon II" }] },
          { doctrineID: "rupture_line", shipTypeID: 629, hullName: "Rupture",
            modules: [{ typeID: 2961, quantity: 3, name: "720mm Howitzer Artillery II" }] },
          { doctrineID: "rifter_roam", shipTypeID: 587, hullName: "Rifter",
            modules: [{ typeID: 484, quantity: 2, name: "200mm AutoCannon II" }] },
          { doctrineID: "belt_retriever", shipTypeID: 17478, hullName: "Retriever",
            modules: [{ typeID: 17482, quantity: 2, name: "Strip Miner I" }] },
        ];
      },
    }],
  };
  return seams;
}

check("the doctrine lint flags a cruiser with small turrets and a hull-number fallback", async () => {
  const result = await service.__testing.cachedDoctrines(makeDoctrineSeams(), EVENTS_NOW);
  assert.strictEqual(result.available, true);
  const byID = Object.fromEntries(result.doctrines.map((row) => [row.doctrineID, row]));
  assert.deepStrictEqual(byID.rupture_skirmish.lint, [{
    rule: "weapon-size",
    message: "Hull is a Cruiser, which mounts medium weapons; 3x 125mm Gatling AutoCannon II are small turrets",
  }]);
  assert.strictEqual(byID.rupture_skirmish.hullClass, "Cruiser");
  assert.deepStrictEqual(byID.rupture_line.lint, [], "medium guns on a cruiser are right");
  assert.deepStrictEqual(byID.rifter_roam.lint, [], "small guns on a frigate are right");
  // A barge has no weapon expectation, so only the second rule speaks.
  assert.deepStrictEqual(byID.belt_retriever.lint, [{
    rule: "hull-numbers", message: "Falls back to hull numbers: missing charge",
  }]);
  assert.strictEqual(result.flagged, 2);
});

check("a doctrine's pilot count is null, never zero, when no walk counts it", async () => {
  const result = await service.__testing.cachedDoctrines(makeDoctrineSeams(), EVENTS_NOW);
  assert.ok(result.doctrines.every((row) => row.pilotCount === null));
  assert.strictEqual(result.pilotCounts.available, false);
  assert.match(result.pilotCounts.reason, /no Living Universe population/);

  const loading = makeDoctrineSeams();
  loading.livingUniverse.inspect.isReady = () => false;
  loading.livingUniverse.inspect.listFlights = () => { throw new Error("must not walk"); };
  const early = await service.__testing.cachedDoctrines(loading, EVENTS_NOW);
  assert.ok(early.doctrines.every((row) => row.pilotCount === null));
  assert.match(early.pilotCounts.reason, /not loaded yet/);
});

// Five pilots in two flights, one of them with no doctrine and one whose actor
// row has gone: the tally counts what each actor says it flies.
function withDoctrinePopulation(seams, walks = { flights: 0, actors: 0 }) {
  const actors = {
    "a-1": { actorID: "a-1", doctrineID: "rupture_skirmish" },
    "a-2": { actorID: "a-2", doctrineID: "rupture_skirmish" },
    "a-3": { actorID: "a-3", doctrineID: "rifter_roam" },
    "a-4": { actorID: "a-4", doctrineID: null },
  };
  seams.livingUniverse.inspect.isReady = () => true;
  seams.livingUniverse.inspect.listFlights = () => {
    walks.flights += 1;
    return [{ flightID: "f-1", actorIDs: ["a-1", "a-2", "a-3"] }, { flightID: "f-2", actorIDs: ["a-4", "a-gone"] }];
  };
  seams.livingUniverse.inspect.getActorByID = (actorID) => {
    walks.actors += 1;
    return actors[actorID] || null;
  };
  return { seams, walks, actors };
}

check("the doctrine tally counts who flies each doctrine, and zero is a real zero", async () => {
  const { seams, actors } = withDoctrinePopulation(makeDoctrineSeams());
  const before = JSON.parse(JSON.stringify(actors));
  const result = await service.__testing.cachedDoctrines(seams, EVENTS_NOW);
  const byID = Object.fromEntries(result.doctrines.map((row) => [row.doctrineID, row.pilotCount]));
  assert.deepStrictEqual(byID, { rupture_skirmish: 2, rupture_line: 0, rifter_roam: 1, belt_retriever: 0 });
  assert.strictEqual(result.pilotCounts.available, true);
  assert.strictEqual(result.pilotCounts.pilots, 4, "the missing actor is not a pilot");
  assert.deepStrictEqual(actors, before, "counting writes nothing");
});

check("the doctrine tally walks at most once per cache window, apart from the catalog walk", async () => {
  const catalog = { count: 0 };
  const { seams, walks, actors } = withDoctrinePopulation(makeDoctrineSeams({ walks: catalog }));
  await service.__testing.cachedDoctrines(seams, EVENTS_NOW);
  await service.__testing.cachedDoctrines(seams, EVENTS_NOW + 1_000);
  assert.strictEqual(walks.flights, 1, "inside the window the tally is reused");
  actors["a-3"].doctrineID = "rupture_skirmish";
  const later = await service.__testing.cachedDoctrines(seams, EVENTS_NOW + INDUSTRY_CACHE_MS + 1);
  assert.strictEqual(walks.flights, 2, "past the window it walks again");
  assert.strictEqual(catalog.count, 1, "while the catalogs are still walked only once");
  assert.strictEqual(later.doctrines.find((row) => row.doctrineID === "rupture_skirmish").pilotCount, 3);
});

// The shipped world's size: about 5,000 pilots in 2,800 flights. A work count
// rather than a time, so the test holds on a loaded machine; the time is
// printed for the record.
check("the doctrine tally is one keyed lookup per member, at the shipped world's size", async () => {
  const seams = makeDoctrineSeams();
  const actors = {};
  const flights = [];
  for (let flight = 0; flight < 2_800; flight += 1) {
    const actorIDs = [];
    for (let member = 0; member < (flight % 5 === 0 ? 3 : 2); member += 1) {
      const actorID = `a-${flight}-${member}`;
      actors[actorID] = { actorID, doctrineID: flight % 2 ? "rupture_line" : "rifter_roam" };
      actorIDs.push(actorID);
    }
    flights.push({ flightID: `f-${flight}`, actorIDs });
  }
  let lookups = 0;
  seams.livingUniverse.inspect.listFlights = () => flights;
  seams.livingUniverse.inspect.getActorByID = (actorID) => { lookups += 1; return actors[actorID] || null; };
  await service.__testing.cachedDoctrines(seams, EVENTS_NOW);
  service.__testing.invalidateDoctrinesCache();
  lookups = 0;
  const started = process.hrtime.bigint();
  const result = await service.__testing.cachedDoctrines(seams, EVENTS_NOW);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.strictEqual(lookups, Object.keys(actors).length, "one lookup per member, no rescans");
  assert.strictEqual(result.pilotCounts.pilots, Object.keys(actors).length);
  console.log(`  doctrine tally over ${Object.keys(actors).length} pilots (with the catalog walk): ${elapsedMs.toFixed(1)} ms`);
});

// ---- fight-ended events ----

check("ended engagements join the feed in time order, as the engagement kind", () => {
  const seams = makeEventSeams();
  const resolved = [{
    encounterID: "LUC-00000003", targetSystemID: 30002659, battleClass: "skirmish",
    attackerFlightID: "f-1", defenderFlightID: "f-9", victimCount: 2, resolvedAtMs: EVENTS_NOW - 25_000,
  }];
  let asked = 0;
  seams.livingUniverse.inspect.listResolvedEncounters = () => { asked += 1; return { encounters: resolved }; };
  const result = service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW, kinds: "engagement" });
  assert.deepStrictEqual(result.events.map((event) => event.key),
    ["engagement:LUC-00000003:ended", "engagement:LUC-00000007:started"], "newest first across both records");
  const ended = result.events[0];
  assert.strictEqual(ended.atMs, EVENTS_NOW - 25_000, "an ended engagement is placed at its end");
  assert.strictEqual(ended.text, "Engagement ended in {0}: skirmish, 2 ships lost, {1} against {2}");
  assert.deepStrictEqual(ended.refs.map((ref) => ref.type + ":" + ref.id),
    ["system:30002659", "fleet:f-1", "fleet:f-9"]);
  assert.strictEqual(result.sources.engagement.reason, null, "the under-way-only caveat goes");
  service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW + 1_000 });
  assert.strictEqual(asked, 1, "read once per window with the other sources");
  const since = service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW + 2_000, since: EVENTS_NOW - 26_000, kinds: "engagement" });
  assert.deepStrictEqual(since.events.map((event) => event.key), ["engagement:LUC-00000003:ended"]);
});

check("a called-off engagement says in one line why it did not happen", () => {
  const seams = makeEventSeams();
  seams.livingUniverse.inspect.listResolvedEncounters = () => ({ encounters: [{
    encounterID: "LUC-00000004", targetSystemID: 30002659, battleClass: "skirmish",
    attackerFlightID: "f-1", defenderFlightID: "f-9", victimCount: 0, resolvedAtMs: EVENTS_NOW - 20_000,
    resolutionReason: "called-off", calledOffReason: "attacker-spawn-failed",
  }] });
  const result = service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW, kinds: "engagement" });
  const calledOff = result.events.find((event) => event.key === "engagement:LUC-00000004:ended");
  assert.strictEqual(calledOff.text, "Engagement called off in {0}: attacker couldn't launch");
  assert.deepStrictEqual(calledOff.refs.map((ref) => ref.type + ":" + ref.id),
    ["system:30002659", "fleet:f-1", "fleet:f-9"]);
});

check("every call-off reason the conflict runtime records has words, and a new one names itself (#286)", () => {
  const seams = makeEventSeams();
  const reasons = ["attacker-late", "attacker-diverted", "same-faction", "friendly-faction", "called-off", "brand-new-reason", null];
  seams.livingUniverse.inspect.listResolvedEncounters = () => ({ encounters: reasons.map((reason, index) => ({
    encounterID: `LUC-1${index}`, targetSystemID: 30002659, victimCount: 0, resolvedAtMs: EVENTS_NOW - 20_000 + index,
    resolutionReason: "called-off", calledOffReason: reason,
  })) });
  const result = service.__testing.collectEvents(seams, { nowMs: EVENTS_NOW, kinds: "engagement" });
  const text = index => result.events.find((event) => event.key === `engagement:LUC-1${index}:ended`).text
    .replace("Engagement called off in {0}: ", "");
  assert.deepStrictEqual(reasons.map((_, index) => text(index)), [
    "the attackers did not arrive in time",
    "the attackers were sent elsewhere",
    "both sides now work for the same faction",
    "the two sides are friendly factions",
    "it was called off with no reason given",
    "it could not go ahead (brand-new-reason)",
    "it could not go ahead",
  ]);
});

// ---- one fleet by flight ID ----

function makeLookupSeams() {
  invalidateUniverseCache();
  invalidateIndustryCache();
  const seams = makeFleetSeams();
  const flights = seams.livingUniverse.inspect.listFlights();
  const inspect = seams.livingUniverse.inspect;
  inspect.getFlightByID = (flightID) => flights.find((flight) => flight.flightID === flightID) || null;
  const actorByID = inspect.getActorByID;
  inspect.getActorByID = (actorID) => (actorID === "a-9"
    ? { actorID: "a-9", flightID: "f-sunk" } : actorByID(actorID));
  inspect.listShipLosses = () => ({ losses: [{ actorID: "a-9", systemID: 30002510, lostAtMs: FLEET_NOW - 5_000 }],
    total: 1 });
  seams.livingUniverse.getStatus = () => ({ conflict: { activeEncounters: [{
    encounterID: "enc-1", phase: "staging", startsAtMs: FLEET_NOW + 90_000,
    attackerFlightID: "f-pirate", defenderFlightID: "f-escort",
    attackerFlightIDs: ["f-pirate"], defenderFlightIDs: ["f-escort"],
  }] } });
  return seams;
}

check("a fleet is looked up by ID whether it is out, docked, lost or gone", () => {
  const { lookupFleet } = service.__testing;
  const seams = makeLookupSeams();
  // Docked with no job: /fleets leaves it out, so a link to it never resolved.
  const berth = lookupFleet(seams, "f-berth", FLEET_NOW);
  assert.strictEqual(berth.status, "docked");
  assert.strictEqual(berth.systemID, 30000142);
  assert.strictEqual(berth.fleet.flightID, "f-berth");

  const escort = lookupFleet(seams, "f-escort", FLEET_NOW);
  assert.strictEqual(escort.status, "active");
  assert.deepStrictEqual(escort.fleet.encounter, { phase: "staging", startsAtMs: FLEET_NOW + 90_000, side: "defender" });
  assert.deepStrictEqual(escort.fleet.contactFlightIDs, ["f-pirate"], "its fight, without a walk of the population");
  assert.strictEqual(escort.fleet.escortsFlightID, "f-miner");
  assert.strictEqual(lookupFleet(seams, "f-pirate", FLEET_NOW).fleet.encounter.side, "attacker");

  const sunk = lookupFleet(seams, "f-sunk", FLEET_NOW);
  assert.deepStrictEqual([sunk.status, sunk.systemID, sunk.fleet], ["lost", 30002510, null]);
  assert.strictEqual(lookupFleet(seams, "nobody", FLEET_NOW).status, "gone");
});

check("fleet list and lookup project the journey home and last error without changing the flight", () => {
  const { lookupFleet } = service.__testing;
  const seams = makeLookupSeams();
  const flights = seams.livingUniverse.inspect.listFlights();
  const flight = flights.find(row => row.flightID === "f-miner");
  flight.missionJourney.home = { systemID: 30002510, anchorID: 60008494 };
  flight.lastError = "NO_REACHABLE_CANDIDATE";
  const before = JSON.stringify(flights);
  const listed = collectFleets(seams, { all: true }, FLEET_NOW).fleets.find(row => row.flightID === flight.flightID);
  const lookedUp = lookupFleet(seams, flight.flightID, FLEET_NOW).fleet;
  for (const row of [listed, lookedUp]) {
    assert.deepStrictEqual(row.journey.home, { systemID: 30002510 });
    assert.strictEqual(row.lastError, "NO_REACHABLE_CANDIDATE");
    assert.strictEqual(row.homeSystemID, 30000142, "the journey home is its own saved location");
    row.journey.home.systemID = 1;
  }
  const bare = lookupFleet(seams, "f-berth", FLEET_NOW).fleet;
  assert.strictEqual(bare.journey, null);
  assert.strictEqual(bare.lastError, null);
  assert.strictEqual(lookupFleet(seams, "f-escort", FLEET_NOW).fleet.journey.home, null);
  assert.strictEqual(JSON.stringify(flights), before, "reads and edits to projected rows do not write to live flights");
});

check("a fleet row says which side of its fight it is on, and whether the fight has begun", () => {
  const rows = collectFleets(makeLookupSeams(), { all: true }, FLEET_NOW).fleets;
  const escort = rows.find((row) => row.flightID === "f-escort");
  assert.deepStrictEqual(escort.encounter, { phase: "staging", startsAtMs: FLEET_NOW + 90_000, side: "defender" });
  assert.strictEqual(rows.find((row) => row.flightID === "f-miner").encounter, null);
});

check("a fleet is named from its home corporation and its kind", () => {
  const { describeFleetName } = service.__testing;
  const flights = makeFleetFlights();
  const byID = (id) => flights.find((flight) => flight.flightID === id);
  assert.strictEqual(describeFleetName(makeSeams(), byID("f-miner")), "Guristas Production miners");
  assert.strictEqual(describeFleetName(makeSeams(), byID("f-pirate")), "True Power raiders");
  assert.strictEqual(describeFleetName(makeSeams(), { ...byID("f-pirate"), roamingPhase: "camping" }),
    "True Power gate camp");
});

check("a runtime without the resolved read keeps the caveat that ended fights arrive as losses", () => {
  const result = service.__testing.collectEvents(makeEventSeams(), { nowMs: EVENTS_NOW, kinds: "engagement" });
  assert.match(result.sources.engagement.reason, /Only engagements under way/);
});

// ---- replacement cost on the cluster-wide loss list ----

function withReplacementCosts(seams, costs, calls = []) {
  seams.livingEconomy.listReplacementCostsByLoss = (options) => { calls.push(options); return costs; };
  return calls;
}

check("every corporation's losses carry their replacement cost, from one economy read", () => {
  const seams = makeIndustrySeams();
  const calls = withReplacementCosts(seams, new Map([
    ["enc-9:hauler-9", { demandID: "RD-2", status: "pending", valueISK: 3.2e7, requestedUnits: 14, fulfilledUnits: 3 }],
    // Recorded without an actor: the loss still finds it.
    ["flight-loss:g:1:", { demandID: "RD-5", status: "fulfilled", valueISK: 2.1e7, requestedUnits: 9, fulfilledUnits: 9 }],
  ]));
  const result = collectLosses(seams, { nowMs: 1_700_000_000_000 });
  assert.strictEqual(calls.length, 1, "one read for every corporation, not one per corporation");
  assert.strictEqual(calls[0].allowStale, true, "#578: the Monitor price read never builds the industry index in one piece");
  assert.deepStrictEqual(result.replacementCosts, { available: true, reason: null });
  const [hauler, escort, retriever] = result.rows;
  assert.strictEqual(hauler.replacement.valueISK, 3.2e7);
  assert.strictEqual(escort.replacement, null, "no demand raised is null, not zero");
  assert.strictEqual(retriever.corporationID, 1000045, "a second corporation's loss is joined too");
  assert.strictEqual(retriever.replacement.status, "fulfilled");
});

check("a loss list whose costs cannot be read says so rather than pricing nothing", () => {
  const seams = makeIndustrySeams();
  const absent = collectLosses(seams, { nowMs: 1_700_000_000_000 });
  assert.strictEqual(absent.replacementCosts.available, false);
  assert.match(absent.replacementCosts.reason, /cannot price losses/);
  assert.ok(absent.rows.every((row) => row.replacement === null));

  withReplacementCosts(seams, null);
  assert.match(collectLosses(seams, {}).replacementCosts.reason, /economy is off/);
  seams.livingEconomy.listReplacementCostsByLoss = () => { throw new Error("mid-reset"); };
  assert.match(collectLosses(seams, {}).replacementCosts.reason, /mid-reset/);
});

check("/losses reads the costs once per window, beside the ring", () => {
  const seams = makeIndustrySeams();
  const calls = withReplacementCosts(seams, new Map());
  invalidateIndustryCache();
  cachedLosses(seams, { nowMs: 1_700_000_000_000 });
  cachedLosses(seams, { nowMs: 1_700_000_002_000 });
  assert.strictEqual(calls.length, 1);
  cachedLosses(seams, { nowMs: 1_700_000_020_000 });
  assert.strictEqual(calls.length, 2);
  invalidateIndustryCache();
});

check("the catalogs are walked once, and a second request reuses the walk", async () => {
  const walks = { count: 0 };
  const seams = makeDoctrineSeams({ walks });
  const [first, second] = await Promise.all([
    service.__testing.cachedDoctrines(seams, EVENTS_NOW),
    service.__testing.cachedDoctrines(seams, EVENTS_NOW),
  ]);
  const third = await service.__testing.cachedDoctrines(seams, EVENTS_NOW + 60_000);
  assert.strictEqual(walks.count, 1);
  assert.strictEqual(first.total, 4);
  assert.strictEqual(second.total, 4);
  assert.strictEqual(third.ageMs, 60_000);
});

check("a missing check is named rather than read as a clean fit", async () => {
  const noProfiles = await service.__testing.cachedDoctrines(makeDoctrineSeams({ profiles: false }), EVENTS_NOW);
  assert.strictEqual(noProfiles.checks.hullNumbers.available, false);
  assert.ok(!noProfiles.doctrines.some((row) => row.lint.some((entry) => entry.rule === "hull-numbers")));

  service.__testing.invalidateDoctrinesCache();
  const bare = makeSeams();
  bare.npcCatalogs = null;
  const none = await service.__testing.cachedDoctrines(bare, EVENTS_NOW);
  assert.strictEqual(none.available, false);
  assert.match(none.reason, /cannot reach its doctrine catalogs/);
});


// Use the config manager's real layers: source labels are never injected.
const { SOURCES, settingSourceConfig } = require("../../server/tests/helpers/settingSourceConfig");
for (const { layer, source, shadowed } of SOURCES) {
  check("real config source " + layer + " is disclosed on both Monitor controls", (t) => {
    const f = settingSourceConfig(t, layer);
    const settings = readUniverseSettings({ config: f.config }).settings;
    for (const id of ["maxMaterializedGlobal", "gateCampsEnabled"]) {
      const setting = settings.find((entry) => entry.id === id);
      assert.strictEqual(f.config.getConfigStateSnapshot().sources[setting.configKey], source);
      assert.strictEqual(setting.source, source);
      assert.strictEqual(setting.shadowed, shadowed);
      assert.strictEqual(setting.value, f.config[setting.configKey]);
    }
    if (layer === "profile") assert.deepStrictEqual(
      fs.readFileSync(path.join(f.rootDir, source)),
      fs.readFileSync(path.join(__dirname, "../../evejs.config.x-eve.json")),
      "the actual shipped profile is exercised byte for byte",
    );
  });
  for (const [id, key] of [["maxMaterializedGlobal", "livingUniverseMaxMaterializedGlobal"], ["gateCampsEnabled", "livingConflictRoamingEnabled"]]) {
    check("real config source " + layer + " " + (shadowed ? "refuses ignored " : "persists ") + id + " writes", (t) => {
      const f = settingSourceConfig(t, layer);
      const seams = { config: f.config };
      const before = f.bytes();
      const previous = f.config[key];
      const value = typeof previous === "boolean" ? !previous : previous + 1;
      const result = applyUniverseSettings(seams, {
        expectedRevision: readUniverseSettings(seams).revision,
        changes: { [id]: value },
      });
      assert.strictEqual(result.body.ok, !shadowed);
      if (shadowed) {
        assert.deepStrictEqual(result.body.applied, []);
        assert.strictEqual(result.body.refused.length, 1);
        assert.strictEqual(result.body.refused[0].id, id);
        assert.ok(result.body.refused[0].error.includes(source));
        assert.deepStrictEqual(f.bytes(), before, "no file is created or changed for an ignored save");
        assert.strictEqual(f.make()[key], previous);
      } else {
        assert.deepStrictEqual(result.body.refused, []);
        assert.strictEqual(result.body.applied.length, 1);
        assert.strictEqual(f.make()[key], value, "a writable source still persists across reloads");
      }
    });
  }
}
