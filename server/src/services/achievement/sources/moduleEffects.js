"use strict";

// Achievement sources for electronic warfare and remote assistance (see ./index.js), plus the duel offer.
//
// What counts as one application, from the 24.02 client text (fsd/localizationfsd, ContributionMethods):
//   Apply Stasis Webifier / Target Painter / Weapon Disruption / Warp Disruption / Warp Scrambler
//     "... for the specified amount of time", progression unit "seconds". A module cycle on another ship
//     contributes the cycle's full duration, the way the client's own Warp Scramble campaign method words it
//     ("each activation contributes its full expected duration, usually 5 seconds").
//   Apply an Energy Neutralizer / Nosferatu: "GJs neutralized" / "GJs drained", the capacitor the cycle
//     really removed from the target.
//   Apply a Remote Armor Repairer / Shield Booster: "armor / shield hit points restored", the hit points the
//     cycle really restored on another capsuleer's ship (a full-health target restores nothing).
//   Instigate Duels: "Challenge another Capsuleer to a Duel", "duels started".
// Only a capsuleer's own ship earns progress; the cycle is the unit, so a cycle reported twice counts once.
//
// The counters are whole numbers, so a cycle's fraction (a 3.6 s cycle, 12.4 GJ) is carried to the module's
// next cycle instead of being rounded away. The carry and the one-cycle guard live in memory on the module's
// effect state: a per-cycle receipt in the achievement state would add a stored value for every cycle of
// every module for as long as the module runs.
const METHOD_IDS = {
  APPLY_STASIS_WEBIFIER: "36ce7f44-f63b-5c59-92b6-b6428a614094",
  APPLY_TARGET_PAINTER: "f798c6c9-4b52-5f48-b882-5963379666c1",
  APPLY_WEAPON_DISRUPTION: "c5860253-d0d7-5c61-bc0d-b7572914cbf9",
  APPLY_WARP_DISRUPTION: "e69c2705-c452-55bf-85c5-0f9790731b96",
  APPLY_WARP_SCRAMBLER: "e02450c2-7f6c-5663-9f36-5465b93c8487",
  APPLY_ENERGY_NEUTRALIZER: "303c19ed-e560-5825-8718-2f46fd5414da",
  APPLY_ENERGY_NOSFERATU: "522d2009-3ca2-5cb2-85de-6a3af83d904c",
  APPLY_REMOTE_ARMOR_REPAIRER: "87391df3-0d93-5128-879c-84a7c75386a8",
  APPLY_REMOTE_SHIELD_BOOSTER: "f2c686bd-f6d4-591f-91c0-561dc05de1c0",
  INSTIGATE_DUELS: "a7bfa8ba-7474-512d-9dd7-e70bca742e40",
};

// hostileFamily (hostileModuleRuntime) -> method, and whether the unit is time or an amount.
const HOSTILE_METHODS = Object.freeze({
  stasisWebifier: { methodID: METHOD_IDS.APPLY_STASIS_WEBIFIER, byTime: true },
  targetPainter: { methodID: METHOD_IDS.APPLY_TARGET_PAINTER, byTime: true },
  warpDisruptor: { methodID: METHOD_IDS.APPLY_WARP_DISRUPTION, byTime: true },
  warpScrambler: { methodID: METHOD_IDS.APPLY_WARP_SCRAMBLER, byTime: true },
  // Tracking and guidance disruptors are the two Weapon Disruptors (both resist through the ship's
  // weapon disruption resistance).
  trackingDisruptor: { methodID: METHOD_IDS.APPLY_WEAPON_DISRUPTION, byTime: true },
  guidanceDisruptor: { methodID: METHOD_IDS.APPLY_WEAPON_DISRUPTION, byTime: true },
  energyNeutralizer: { methodID: METHOD_IDS.APPLY_ENERGY_NEUTRALIZER, byTime: false },
  energyNosferatu: { methodID: METHOD_IDS.APPLY_ENERGY_NOSFERATU, byTime: false },
});

// assistanceFamily (assistanceModuleRuntime) -> method.
const ASSISTANCE_METHODS = Object.freeze({
  remoteShield: METHOD_IDS.APPLY_REMOTE_SHIELD_BOOSTER,
  remoteArmor: METHOD_IDS.APPLY_REMOTE_ARMOR_REPAIRER,
});

const UNCHANGED = Object.freeze({ success: true, data: Object.freeze({ changed: false }) });
const EPSILON = 1e-9;
// Per module effect state: the cycle last counted and the fraction not yet credited.
const accruals = new WeakMap();

function common() {
  return require("./common");
}

function positive(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function isNpcEntity(entity) {
  const entityType = String(entity && entity.npcEntityType || "").trim().toLowerCase();
  return Boolean(entity && (entity.nativeNpc === true || entity.nativeNpcOccupied === true)) ||
    entityType === "npc" || entityType === "concord";
}

// The capsuleer flying a scene ship, or 0 (NPCs, drones, structures and abandoned ships have none).
function pilotCharacterID(entity) {
  if (!entity || String(entity.kind || "").toLowerCase() !== "ship" || isNpcEntity(entity)) {
    return 0;
  }
  const session = entity.session;
  return positive(
    entity.pilotCharacterID,
    positive(entity.characterID, positive(session && (session.characterID || session.charid))),
  );
}

function sceneSystemID(scene, source) {
  return positive(scene && scene.systemID, positive(source && (source.systemID || source.solarSystemID)));
}

function buildTargetIdentity(target, characterID) {
  const { helpers } = common();
  let record = null;
  try {
    record = require("../../character/characterState").getCharacterRecord(characterID);
  } catch (error) {
    record = null;
  }
  const session = target.session || {};
  return helpers.buildIdentityValues(
    characterID,
    positive(record && record.corporationID, positive(target.corporationID, positive(session.corporationID || session.corpid))),
    positive(record && record.allianceID, positive(target.allianceID, positive(session.allianceID || session.allianceid))),
    helpers.resolveMilitiaFactionID(characterID, positive(target.warFactionID, positive(session.warFactionID))),
  );
}

// Credits `amount / unitSize` to the module's counter once per cycle. Returns the result of the record, or
// UNCHANGED when the cycle added less than a whole unit (the fraction waits for the next cycle).
function creditCycle(effectState, nowMs, amount, unitSize, record) {
  const cycleAtMs = Number(nowMs);
  const slot = accruals.get(effectState) || { cycleAtMs: NaN, carry: 0 };
  if (slot.cycleAtMs === cycleAtMs) {
    return UNCHANGED;
  }
  slot.cycleAtMs = cycleAtMs;
  const total = slot.carry + amount / unitSize;
  const units = Math.floor(total + EPSILON);
  if (units < 1) {
    slot.carry = total;
    accruals.set(effectState, slot);
    return UNCHANGED;
  }
  const result = record(units);
  // A refused write keeps the units for the next cycle instead of losing them.
  slot.carry = result && result.success ? Math.max(0, total - units) : total;
  accruals.set(effectState, slot);
  return result || UNCHANGED;
}

// One cycle of a hostile module (webifier, painter, scrambler, disruptor, neutralizer, nosferatu) on
// `target`. `effective` says the cycle landed (in range, target not immune); `appliedAmount` is the
// capacitor a neutralizer or nosferatu really took.
function recordHostileModuleCycle({ scene, source, target, effectState, effective = true, appliedAmount = 0, nowMs } = {}) {
  try {
    const spec = effectState && HOSTILE_METHODS[effectState.hostileFamily];
    if (!spec) {
      return UNCHANGED;
    }
    const characterID = pilotCharacterID(source);
    if (!characterID || !target || target === source || String(target.kind || "").toLowerCase() !== "ship") {
      return UNCHANGED;
    }
    const amount = spec.byTime ? Number(effectState.durationMs) : Number(appliedAmount);
    if (!(amount > 0) || (spec.byTime && effective !== true)) {
      return UNCHANGED;
    }
    const { helpers, state } = common();
    return creditCycle(effectState, nowMs, amount, spec.byTime ? 1000 : 1, (units) =>
      state.recordContribution(characterID, spec.methodID, {
        delta: units,
        valuesByType: helpers.buildLocationValues(sceneSystemID(scene, source)),
      }));
  } catch (error) {
    return UNCHANGED;
  }
}

// One cycle of a remote armor repairer or shield booster that restored `restoredAmount` hit points on
// another capsuleer's ship.
function recordRemoteAssistanceCycle({ scene, source, target, effectState, restoredAmount = 0, nowMs } = {}) {
  try {
    const methodID = effectState && ASSISTANCE_METHODS[effectState.assistanceFamily];
    const characterID = methodID ? pilotCharacterID(source) : 0;
    const targetCharacterID = characterID ? pilotCharacterID(target) : 0;
    if (!targetCharacterID || targetCharacterID === characterID || target === source || !(Number(restoredAmount) > 0)) {
      return UNCHANGED;
    }
    const { helpers, state } = common();
    return creditCycle(effectState, nowMs, Number(restoredAmount), 1, (units) =>
      state.recordContribution(characterID, methodID, {
        delta: units,
        valuesByType: helpers.buildLocationValues(sceneSystemID(scene, source)),
        valuesByKey: {
          target_ship: helpers.buildShipValues(target),
          target_identity: buildTargetIdentity(target, targetCharacterID),
        },
      }));
  } catch (error) {
    return UNCHANGED;
  }
}

// A duel challenge that was delivered to another capsuleer. The receipt names the offer (challenger,
// challenged and its unique expiry), so the same offer never counts twice.
function recordDuelInstigation(characterID, targetCharacterID, offerKey) {
  const challengerID = positive(characterID);
  const challengedID = positive(targetCharacterID);
  if (!challengerID || !challengedID || challengerID === challengedID || !offerKey) {
    return UNCHANGED;
  }
  return common().helpers.recordCompletedOutcome(challengerID, METHOD_IDS.INSTIGATE_DUELS,
    `duel-offer:${challengerID}:${challengedID}:${offerKey}`);
}

module.exports = {
  METHOD_IDS,
  recordHostileModuleCycle,
  recordRemoteAssistanceCycle,
  recordDuelInstigation,
};
