/**
 * Tests for the in-server hire bridge, run against stub seams.
 *
 *   node test_bridge_service.js
 *
 * Every seam the service touches -- the contract service, the catalog, the
 * session registry, worldData, config -- is injected, so this loads no Living
 * Universe module, opens no database and needs no native build. What it proves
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

// Point the handshake at a scratch file before the module is loaded. These
// tests run inside the tree they are testing, quite possibly while that tree's
// server is up, and exec() clears a stale handshake on the way out. Left on the
// real path that unlinks the live server's file -- and since the token in it is
// the only copy, the panel's hire buttons stay dark until the server restarts.
// This bit them once; hence the belt and the braces.
const SCRATCH_HANDSHAKE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "crewpanel-test-")), "bridge.json",
);
process.env.EVEJS_CREW_PANEL_BRIDGE_HANDSHAKE = SCRATCH_HANDSHAKE;

const service = require(path.join(
  __dirname, "..", "..", "server", "src", "_secondary", "crewPanel", "server",
));
const {
  buildContext, collectPilots, performHire, resolvePort, useLogger,
  DEFAULT_HANDSHAKE_PATH, handshakePath, handshakeBelongsToAnotherLiveProcess,
  removeHandshake,
} = service.__testing;

// The real logger appends to server/logs/server.log in whichever tree this runs
// from, which a running server may be writing to at the same time.
useLogger({ debug() {}, warn() {}, err() {} });

let checks = 0;
function check(name, run) {
  run();
  checks += 1;
  process.stdout.write(`ok  ${name}\n`);
}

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

function makeSeams(overrides = {}) {
  const calls = [];
  const seams = {
    calls,
    command: {
      executeIndustrialHirelingCommand(session, argumentText) {
        calls.push({ characterID: session.characterID, argumentText });
        return { success: true, message: `#1 commissioned for ${argumentText}` };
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
      getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.9 }),
    },
    config: {
      industrialHirelingsEnabled: true,
      industrialMiningCrewsEnabled: true,
      industrialHirelingsMaxActivePerCharacter: 2,
      industrialHirelingsDefaultContractHours: 24,
    },
  };
  return Object.assign(seams, overrides);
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
  const previous = process.env.EVEJS_CREW_PANEL_BRIDGE_PORT;
  delete process.env.EVEJS_CREW_PANEL_BRIDGE_PORT;
  assert.strictEqual(resolvePort(), 26051);
  process.env.EVEJS_CREW_PANEL_BRIDGE_PORT = "26999";
  assert.strictEqual(resolvePort(), 26999);
  process.env.EVEJS_CREW_PANEL_BRIDGE_PORT = "nonsense";
  assert.strictEqual(resolvePort(), 26051);
  if (previous === undefined) delete process.env.EVEJS_CREW_PANEL_BRIDGE_PORT;
  else process.env.EVEJS_CREW_PANEL_BRIDGE_PORT = previous;
});

check("the loader contract is intact", () => {
  assert.strictEqual(service.enabled, true);
  assert.strictEqual(service.serviceName, "crewPanelBridge");
  assert.strictEqual(typeof service.exec, "function");
});

check("EVEJS_CREW_PANEL_BRIDGE=0 stops exec before it binds anything", () => {
  const previous = process.env.EVEJS_CREW_PANEL_BRIDGE;
  process.env.EVEJS_CREW_PANEL_BRIDGE = "0";
  assert.strictEqual(service.exec(), null);
  if (previous === undefined) delete process.env.EVEJS_CREW_PANEL_BRIDGE;
  else process.env.EVEJS_CREW_PANEL_BRIDGE = previous;
});

// ---- the handshake is somebody's lifeline ----

check("the handshake path is redirectable, and this run is redirected", () => {
  assert.strictEqual(handshakePath(), SCRATCH_HANDSHAKE);
  assert.notStrictEqual(handshakePath(), DEFAULT_HANDSHAKE_PATH);
  assert.ok(DEFAULT_HANDSHAKE_PATH.endsWith(path.join("_local", "crewPanel", "bridge.json")));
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
  const previous = process.env.EVEJS_CREW_PANEL_BRIDGE;
  process.env.EVEJS_CREW_PANEL_BRIDGE = "0";
  service.exec();
  if (previous === undefined) delete process.env.EVEJS_CREW_PANEL_BRIDGE;
  else process.env.EVEJS_CREW_PANEL_BRIDGE = previous;
  assert.strictEqual(fs.existsSync(DEFAULT_HANDSHAKE_PATH), realPathBefore,
    "running these tests must not change the tree's own handshake either way");
});

process.stdout.write(`\n${checks} checks passed\n`);
