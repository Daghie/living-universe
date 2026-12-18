"use strict";

// What the corp needs from the managed-fleet layer, answered from LU's own
// engine. On plain EveJS the Dynamic Corp mod reached these through the
// luFleetCore mod (its "core"); LU has the same engine natively, so this
// builds the same surface from modApi and the corp's code reads it unchanged:
//
//   engine      miningNpcOperations: managed fleets for op squads
//   budget      npcPhysicalBudget: the NPC ship cap
//   identity    the pilot directory, chat runtime and synthetic employee
//               projection that put members in Local, corp chat and the
//               corporation's member list
//   standIn     stand-in sessions for members acting through the server's
//               own player entry points (services/_shared/syntheticPilotStandIn)
//   services    the server's ServiceManager (lookup), once exec() has it
//   doctrine    doctrineAuthoring
//   pilotBrain  _secondary/pilotBrain: op hulls run their fitted tank and warp
//               off before they die (ops/hullEscape reads it)
//
// Not offered yet, so the corp's code takes the path it has for their
// absence: member hull salvage into the member's real ship, and the ice
// field, gas site and scan helpers.

const path = require("node:path");

const engineApi = require(path.join(__dirname, "..", "..", "modApi"));

const FEATURES = new Set(["engine", "budget", "identity", "standIn", "services", "doctrine", "pilotBrain"]);
const OPERATOR_KIND = "player_corp_op";

let serviceManager = null;
let core = null;
let brain; // undefined until asked; null when it cannot load

// The pilot brain with the corp's operator kind opted in, or null if it failed to
// load (the corp then reports escape unavailable).
function resolveBrain() {
  if (brain === undefined) {
    try {
      brain = require(path.join(__dirname, "..", "pilotBrain", "engineBinding"));
      brain.enable(OPERATOR_KIND);
    } catch (_) {
      brain = null;
    }
  }
  return brain;
}

// The server's ServiceManager, from the corp's exec(runtimeContext).
function setServiceManager(manager) {
  serviceManager = manager && typeof manager.lookup === "function" ? manager : null;
}

function getCore() {
  if (core) return core;
  core = Object.freeze({
    version: "lu",
    contractMajor: 1,
    contractMinor: 4,
    ready: Promise.resolve(null),
    available: (feature) => FEATURES.has(String(feature)) &&
      (feature !== "services" || serviceManager !== null) &&
      (feature !== "pilotBrain" || resolveBrain() !== null),
    get pilotBrain() { return resolveBrain(); },
    get engine() { return engineApi.miningNpcOperations; },
    get budget() { return engineApi.npcPhysicalBudget; },
    get npcCatalogRegistry() { return engineApi.npcCatalogRegistry; },
    get doctrine() { return engineApi.doctrineAuthoring; },
    get standIn() {
      const standIn = engineApi.syntheticPilotStandIn;
      return {
        registerProvider: standIn.registerProvider,
        createSession: standIn.createSession,
        isServed: standIn.isServed,
        supportsStructures: standIn.SUPPORTS_STRUCTURES,
      };
    },
    services: {
      lookup: (name) => (serviceManager ? serviceManager.lookup(name) : null),
    },
  });
  return core;
}

function coreHas(feature) {
  return getCore().available(feature);
}

// { pilotDirectory, chatRuntime, guests, projection, interim } as the member
// service takes them: LU's own identity layer. The station guest list is the
// shared module the LU pilot presence feeds the same way.
function resolveIdentity() {
  return {
    pilotDirectory: engineApi.livingUniversePilotDirectory,
    chatRuntime: require(path.join(__dirname, "..", "chat", "chatRuntime")),
    guests: engineApi.stationGuestLists,
    projection: engineApi.corpReadOnlyEmployeeProjection,
    interim: false,
  };
}

function resolveDoctrineAuthoring() {
  return engineApi.doctrineAuthoring;
}

// The slash command goes through chatCommands' own /corpmember route.
function resolveCommands() {
  return null;
}

// Nothing to register: LU's operator tags and member ID range are its own. The op kind is
// opted in to the pilot brain here, at the corp's start, so op hulls run their fitted tank
// even when nothing asks for escape (playerCorpOpHullEscapeEnabled off never reads the brain).
function registerWithCore() {
  resolveBrain();
  return [];
}

function coreReady() {
  return Promise.resolve(null);
}

module.exports = {
  OPERATOR_KIND,
  coreHas,
  coreReady,
  getCore,
  registerWithCore,
  resolveCommands,
  resolveDoctrineAuthoring,
  resolveIdentity,
  setServiceManager,
};
