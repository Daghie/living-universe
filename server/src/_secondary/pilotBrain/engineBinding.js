"use strict";

// The pilot brain (pilotBrain.js) wired to the server's dogma tables, NPC
// equipment and capacitor, through modApi. The NPC behaviour loop calls tick()
// after each controller tick and asks ownsPropulsion() before its own
// propulsion code touches a fitted module, and ownedModuleIDs() before its self
// lane or leaving-combat sweep touches one (npcModuleLanes.js); it calls
// standDown() for a hull whose controller is paused or that left the brain's
// care, so modules the brain started do not run on unattended; and escapeHold()
// before each think, so an escaping hull is not turned back.

const path = require("node:path");

const engine = require(path.join(__dirname, "..", "..", "modApi"));
const log = require(path.join(__dirname, "..", "..", "utils", "logger"));
const brainLib = require("./pilotBrain");

const CAPACITOR_NEED_ATTRIBUTE_FALLBACK = 6;
const byTypeID = new Map(); // typeID -> description | null
let capacitorNeedAttributeID = null;

function capacitorNeedAttribute() {
  if (capacitorNeedAttributeID === null) {
    capacitorNeedAttributeID = engine.liveFittingState.getAttributeIDByNames("capacitorNeed") || CAPACITOR_NEED_ATTRIBUTE_FALLBACK;
  }
  return capacitorNeedAttributeID;
}

function describeType(typeID) {
  if (byTypeID.has(typeID)) return byTypeID.get(typeID);
  const fitting = engine.liveFittingState;
  const classified = brainLib.classifyEffects(fitting.getTypeEffectRecords(typeID));
  const attributes = classified ? fitting.getTypeAttributeMap(typeID) || {} : {};
  const description = classified
    ? { ...classified, capNeed: Math.max(0, Number(attributes[capacitorNeedAttribute()]) || 0) }
    : null;
  byTypeID.set(typeID, description);
  return description;
}

// The pilotBrainEnabled setting (config/xeve.json): off, no hull is a brain hull.
let configModule;
function settingEnabled() {
  try {
    if (configModule === undefined) configModule = require(path.join(__dirname, "..", "..", "config"));
    return configModule.pilotBrainEnabled !== false;
  } catch (_) {
    return true;
  }
}

const brain = brainLib.createPilotBrain({
  enabled: settingEnabled,
  fittedModules: (entity) => engine.npcEquipment.getNpcFittedModuleItems(entity),
  describeFittedModule: (moduleItem) => describeType(Math.trunc(Number(moduleItem.typeID) || 0)),
  loadedChargeQuantity: (entity, moduleItem) => {
    const charge = engine.npcEquipment.getNpcLoadedChargeForModule(entity, moduleItem);
    if (!charge) return 0;
    return Math.max(0, Number(charge.quantity ?? charge.stacksize ?? 1) || 0);
  },
  capacitor: (entity) => ({
    ratio: engine.entityCapacitor.getEntityCapacitorRatio(entity),
    amount: engine.entityCapacitor.getEntityCapacitorAmount(entity),
    capacity: Math.max(0, Number(entity && entity.capacitorCapacity) || 0),
  }),
  maxLayers: (entity) => ({
    shield: Math.max(0, Number(entity && entity.shieldCapacity) || 0),
    armor: Math.max(0, Number(entity && entity.armorHP) || 0),
  }),
  // The scene tick recharges a ship's shield while passive recharge is on and
  // the hull has a recharge rate and a shield (space/runtime/scene/tick.js).
  shieldRegenerates: (entity) =>
    engine.runtimeState.passiveShieldRechargeEnabled !== false &&
    Number(entity && entity.shieldRechargeRate) > 0 &&
    Number(entity && entity.shieldCapacity) > 0,
  log,
});

module.exports = {
  isPilotBrainHull: brain.isPilotBrainHull,
  ownsPropulsion: brain.ownsPropulsion,
  ownedModuleIDs: brain.ownedModuleIDs,
  beginThink: brain.beginThink,
  endThink: brain.endThink,
  tick: brain.tick,
  standDown: brain.standDown,
  // An escaping hull's think is held: "leaving" | "safe" | null.
  escapeHold: brain.escapeHold,
  // A tick that threw: counted, and true when the hull has not logged this text yet.
  noteError: brainLib.noteError,
  // The opt-in and escape surface the corp's hullEscape reads (see coreBridge.js).
  enable: brainLib.enable,
  disable: brainLib.disable,
  isEnabledFor: brainLib.isEnabledFor,
  list: brainLib.listEnabled,
  stats: brainLib.getStats,
  THRESHOLDS: brainLib.THRESHOLDS,
  onEscapeEvent: brainLib.onEscapeEvent,
  escapeState: brainLib.escapeState,
  release: brainLib.release,
  ESCAPE_EVENT_TYPES: brainLib.ESCAPE_EVENT_TYPES,
  ESCAPE_END_REASONS: brainLib.ESCAPE_END_REASONS,
  __testing: { describeType },
};
