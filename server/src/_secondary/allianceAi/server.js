"use strict";

// Alliance AI proof of concept: two NPC alliances at war over two lowsec
// systems, each with a Fortizar home base, mining wings, a raid fleet and a
// reactive defence fleet.
//
// Auto-discovered by secondaryServiceLoader, which is the whole architectural
// point: this module needs no core file edits at all. docs/AGENT-LAYER.md
// argued that an agent layer belongs on this seam rather than inside Living
// Universe, and this is that argument built.
//
// What it demonstrates, in the order the requirements were written:
//
//   1  bots belonging to an alliance at war with another   allianceHome.js
//   2  spawning citadels                                   allianceHome.js
//   3  fleets with roles                                   allianceCatalog.js
//   4  fleet-versus-fleet combat at small scale            allianceCombat.js
//   5  reactive alliance thinking                          allianceBrain.js
//   6  alliance resource tracking from mining              allianceState.js
//
// **Off by default.** `xeve.allianceAi.allianceWarEnabled`, or EVEJS_ALLIANCE_AI=1
// for one run. It used to be on, on the grounds that a proof of concept nobody
// switches on proves nothing -- but the thing it switches on is a permanent war
// with visible gaps in it, and a normal player's server should not be running
// one it never asked for.
//
// Turning it off costs nothing that used to depend on it. LU-Monitor's three
// staged fights are demonstrations of the fleet doctrine rather than of the war,
// and all three now build their two sides out of the doctrine catalog: they work
// with the war stopped, and pick up the alliances' registry ownership when it
// happens to be running.

const path = require("path");

const config = require(path.join(__dirname, "../../config"));
const catalog = require(path.join(__dirname, "allianceCatalog"));
const state = require(path.join(__dirname, "allianceState"));
const brain = require(path.join(__dirname, "allianceBrain"));
const skirmish = require(path.join(__dirname, "allianceSkirmish"));
const fcFleet = require(path.join(__dirname, "allianceFcFleet"));
const log = require(path.join(__dirname, "../../utils/logger"));

// The one switch, read through the config layer so `config/xeve.json` records
// that the war exists and EVEJS_ALLIANCE_AI still overrides it for one run.
// Read at each call rather than captured, because `enabled` is evaluated when
// the loader requires this file and the tests flip the setting after that.
function isWarEnabled() {
  return config.allianceWarEnabled === true;
}

let runtimeState = null;
let tickHandle = null;
let deps = null;
let ticking = false;
let pendingMemberships = null;

function getState() {
  return runtimeState;
}

// One pass of the brain, wrapped so a throw inside a decision cannot kill the
// interval and silently stop the whole POC.
function pulse() {
  if (ticking) return;
  ticking = true;
  try {
    const nowMs = Date.now();
    if (pendingMemberships && Object.keys(pendingMemberships).length) {
      if (!runtimeState.bootstrapped) deps.home.bootstrapAlliances(runtimeState);
      if (!runtimeState.bootstrapped) return;
      for (const [key, corporationIDs] of Object.entries(pendingMemberships)) {
        const result = setDefenceMembership(key, corporationIDs);
        if (!result.success) throw new Error(`Defence membership ${key}: ${result.errorMsg}`);
        delete pendingMemberships[key];
      }
    }
    const report = brain.tick(runtimeState, nowMs, deps);
    if (report.spawned.length > 0) {
      for (const fleet of report.spawned) {
        log.debug(`[AllianceAI] ${fleet.allianceKey} raised ${fleet.role} ${fleet.fleetID}`);
      }
    }
    for (const delivery of report.delivered) {
      log.debug(
        `[AllianceAI] ${delivery.fleetID} delivered ${delivery.units} units (${Math.round(delivery.volumeM3)} m3)`,
      );
    }
    for (const fleetID of report.defencesDispatched) {
      log.info(`[AllianceAI] defence fleet ${fleetID} launched`);
    }
  } catch (error) {
    log.err(`[AllianceAI] tick failed: ${error.stack || error.message}`);
  } finally {
    ticking = false;
  }
}

function start() {
  runtimeState = state.createState({ nowMs: Date.now() });
  deps = brain.defaultDeps(runtimeState);
  pendingMemberships = process.env.EVEJS_ALLIANCE_DEFENCE_MEMBERSHIPS
    ? JSON.parse(process.env.EVEJS_ALLIANCE_DEFENCE_MEMBERSHIPS) : null;
  if (pendingMemberships && (Array.isArray(pendingMemberships) || typeof pendingMemberships !== "object")) {
    throw new Error("ALLIANCE_DEFENCE_MEMBERSHIPS_MUST_BE_AN_OBJECT");
  }

  log.info(
    `[AllianceAI] ${catalog.ALLIANCES.map((entry) => `${entry.allianceName} (${entry.homeSystemName})`).join(" vs ")}`,
  );

  // The first pass does the bootstrap -- registry alliances, corporations and
  // both fortizars -- so a failure there is reported once and retried on the
  // next tick rather than crashing the loader.
  pulse();

  // b23 L3: a slow run is named in the [TickGap] line (utils/mainThreadBlockLedger.wrapTimer).
  tickHandle = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("allianceAi.pulse", pulse), catalog.BRAIN_TICK_MS);
  if (typeof tickHandle.unref === "function") tickHandle.unref();
  return { stop };
}

function stop() {
  if (tickHandle) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
  // Hulls belong to the scene, not to us; leaving them would strand NPCs with
  // nothing driving them. A test skirmish is hulls too, and it is not in any
  // fleet record, so it has to be named separately. The FC duel likewise.
  skirmish.clearSkirmish();
  fcFleet.clearFcDuel();
  if (runtimeState && deps) {
    for (const alliance of state.listAlliances(runtimeState)) {
      for (const fleet of state.listFleets(alliance)) {
        if (fleet.materialized) deps.fleets.dematerializeFleet(alliance, fleet);
      }
    }
  }
  runtimeState = null;
}

// LU may not have loaded its population when secondary services start. Keep
// retrying until return orders can be placed on the restored journey rows.
function standDownDefences() {
  const defence = require(path.join(__dirname, "allianceDefenceRuntime")).createDefenceRuntime(null);
  const recall = () => {
    try {
      if (!defence.recallAll(Date.now())) return false;
      if (tickHandle) clearInterval(tickHandle);
      tickHandle = null;
      return true;
    } catch (error) {
      log.err(`[AllianceAI] defence stand-down failed: ${error.message}`);
      return false;
    }
  };
  if (!recall()) {
    tickHandle = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("allianceAi.recall", recall), catalog.BRAIN_TICK_MS);
    tickHandle.unref?.();
  }
  return { stop };
}

// Readable state for an inspection command or a panel. Everything the POC
// claims to track is in here, which is what makes requirement six checkable
// rather than asserted.
function summarize() {
  if (!runtimeState) return { enabled: false, alliances: [] };
  return {
    enabled: true,
    startedAtMs: runtimeState.startedAtMs,
    bootstrapped: runtimeState.bootstrapped,
    strategy: deps.defence.summarize(),
    alliances: state.listAlliances(runtimeState).map(state.summarizeAlliance),
  };
}

function setDefenceMembership(allianceKey, corporationIDs) {
  const alliance = runtimeState && state.getAlliance(runtimeState, allianceKey);
  if (!alliance || !Array.isArray(corporationIDs)) {
    return { success: false, errorMsg: "ALLIANCE_AND_CORPORATION_IDS_REQUIRED" };
  }
  return deps.defence.setMembership(alliance, corporationIDs);
}

// Two wings on the caller's grid, fighting, now. The war carries on around it
// when there is a war; see allianceSkirmish.js for why this is not a fleet
// record.
//
// `runtimeState` is passed for what it is worth and is null with the war off:
// the wings then spawn unowned, and everything else about them is identical.
// Half-bootstrapped state is the one case worth refusing, because the registry
// records are mid-flight and the hulls would carry half of them.
function spawnSkirmish(options = {}) {
  if (runtimeState && runtimeState.bootstrapped !== true) {
    return {
      success: false,
      errorMsg: "the alliance AI has not finished bootstrapping its alliances yet",
    };
  }
  return skirmish.spawnSkirmish(runtimeState, options);
}

// Both alliances' FC fleets on the caller's grid: one max-tank commander and
// a line that anchors on it, forms up, and fights as one. allianceFcFleet.js
// is the doctrine and the supervisor.
function spawnFcDuel(options = {}) {
  if (runtimeState && runtimeState.bootstrapped !== true) {
    return {
      success: false,
      errorMsg: "the alliance AI has not finished bootstrapping its alliances yet",
    };
  }
  return fcFleet.spawnFcDuel(runtimeState, options);
}

// Amarr against Caldari, each side a commander plus a line mixing snipers and
// brawlers. A demonstration of the fleet-movement doctrine's role bands, not a
// fight between the POC's alliances, so it needs no war state -- only the
// alliance AI module to be present.
function spawnMixedDuel(options = {}) {
  return fcFleet.spawnMixedDuel(options);
}

module.exports = {
  // The module always loads -- LU-Monitor's spawn routes call into it and
  // they no longer need a war. What the setting gates is whether `exec` starts
  // one, so the loader's own skip line is not the gate any more.
  enabled: true,
  serviceName: "allianceAi",
  exec() {
    if (!isWarEnabled()) {
      log.debug("[AllianceAI] the alliance war is off (xeve.allianceWarEnabled)");
      return standDownDefences();
    }
    return start();
  },
  summarize,
  getState,
  setDefenceMembership,
  spawnSkirmish,
  clearSkirmish: skirmish.clearSkirmish,
  describeSkirmish: skirmish.describeSkirmish,
  spawnFcDuel,
  clearFcDuel: fcFleet.clearFcDuel,
  describeFcDuel: fcFleet.describeFcDuel,
  spawnMixedDuel,
  clearMixedDuel: fcFleet.clearMixedDuel,
  __testing: { pulse, start, stop, isWarEnabled },
};
