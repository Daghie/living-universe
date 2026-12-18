"use strict";

// Pilot brain: stay alive and escape. Rules and the per-hull driver, with no
// engine imports: engineBinding.js hands it the engine's readers.
//
// NPC hulls that fly a player-saved fit carry real armor repairers, shield
// boosters, hardeners, capacitor boosters and propulsion modules. Stock's
// self-module lane runs the repairers, boosters and hardeners on "in combat",
// and its leaving-combat sweep cuts them at once; it never runs a capacitor
// booster or an assault damage control. This module decides, once per
// behaviour tick, which of those modules a hull should be running, and starts
// or stops them with the scene's own module primitives. On a brain hull the
// stock lanes leave every module the brain runs alone (ownedModuleIDs,
// ownsPropulsion), or each think would cut the cycle the brain started.
//
// It only ever acts on a hull that
//   - is a native NPC ship spawned from a governed (doctrine) loadout,
//   - carries an operator kind a feature has opted in with enable(kind),
//   - is marked by that feature as one the brain flies
//     (entity.pilotBrainHull === true): an operator kind can fly other hulls
//     too (a corp's mining-op miners and haulers share the corp op kind with
//     its combat hulls), and those keep their stock behaviour,
// and only while the `pilotBrainEnabled` setting is on. Stock rats and
// every other NPC run stock code.
//
// The rules (each one deterministic, thresholds in THRESHOLDS):
//   tank        a repairer runs while its layer is damaged: it starts below the
//               start fraction and stops once the layer is back at the stop
//               fraction; between the two it keeps doing what it does.
//   hardeners   active hardeners run while the hull is in a fight: it has a
//               target, or was aggressed or lost hit points within the fight
//               memory.
//   damage      an assault damage control has one long cycle and a long
//   control     cooldown, so it waits for real danger: the tank layer (armor
//               for an armor tank, shield for a shield tank) below its danger
//               fraction, or structure below its own. It stops at its cycle end
//               once the fight is over.
//   capacitor   a repair cycle is never started that the capacitor cannot
//               pay for (an ancillary repairer too: its charge only boosts the
//               repair, the server still takes the capacitor), and a starved
//               repairer turns propulsion off first. A repairer whose cost
//               exceeds the hull's whole capacitor can never run: it is set
//               aside and does not hold propulsion off.
//               A microwarpdrive drops below its capacitor floor, an
//               afterburner below its lower one; each comes back only above a
//               higher mark. A capacitor booster with charges runs while the
//               capacitor is low.
//   propulsion  only when the hull's behaviour profile carries the supervisor's
//               `useChasePropulsion` intent: on while the hull must close or
//               open range by more than a threshold, and while it flees; off
//               when it holds, stops, sits on its station in a line, warps
//               (aligning included), or has nothing to move against. An
//               afterburner also stays on while the hull orbits a target at
//               brawling range; a microwarpdrive is on demand only: it runs to
//               make range and never just to hold an orbit.
//               Fitted modules replace the synthetic chase tier for such hulls.
//
// Slice 2: self-preservation (escape), only when the hull's behaviour profile
// carries the owning feature's `allowEscape` flag:
//   danger      the tank nearly gone: shield below 20 % (and armor below 50 %)
//               on a shield tank, armor below 25 % on an armor tank, or
//               structure below 75 % whatever the tank. Once seen, the tank
//               layer's danger holds until it is 10 points above its mark (the
//               layer a fight moves up and down); the others only fall unless
//               repaired, so they need no margin.
//   leave       in danger, in a fight, not warp scrambled or disrupted and not
//               already in warp: the hull warps one grid box away from what
//               shoots it (scene.warpDynamicEntityToPoint, an aligned warp as
//               the stock warpOff order issues, without warpOff's removal on
//               landing). From then on the behaviour loop holds it: its stock
//               think does not run (weapons off, locks dropped, no order or
//               behaviour can turn it back) until the escape ends. A warp that
//               does not take ends it ("aborted"; an align still running is
//               stopped, so the hull is on grid under its stock think).
//   recover     at the safe spot, a hull whose tank comes back by itself
//               (shield recharge or a booster; a fitted armor repairer the
//               capacitor can run) waits until its tank layer is at 70 % with
//               every other layer at or above its danger mark (a shield tank's
//               armor no longer falling): ready to return, and not in danger.
//               Structure below its mark, or armor below its mark with no
//               repairer, does not come back: out of the fight. Where it goes
//               next is the owner's call; a hull it never releases is
//               handed back to its stock think after the claim timeout.
//               Shot at while still recovering, it moves on (same escape).
//   events      escaping, then at most one of ready / out, then exactly one
//               final event: aborted, unclaimed or ended (with a reason).

const THRESHOLDS = Object.freeze({
  // Layer fractions (1 = full).
  armorRepairStartBelow: 0.85,
  armorRepairStopAt: 0.995,
  shieldBoostStartBelow: 0.75,
  shieldBoostStopAt: 0.98,
  // Assault damage control: fires in real danger. The tank layer is the one the
  // hull's local repairer works on (else the layer with more hit points).
  damageControlArmorBelow: 0.35,
  damageControlShieldBelow: 0.25,
  damageControlStructureBelow: 0.9,
  // A hull counts as in a fight this long after it was aggressed or lost HP.
  fightMemoryMs: 15_000,
  // Capacitor fractions.
  capBoosterStartBelow: 0.4,
  capBoosterStopAt: 0.8,
  microwarpdriveCapOffBelow: 0.35,
  microwarpdriveCapOnAt: 0.5,
  afterburnerCapOffBelow: 0.2,
  afterburnerCapOnAt: 0.3,
  // Propulsion distances, metres. Orbit / follow: measured as surface distance
  // to the target against the wanted range (the profile's own chase distances
  // win when it sets them). Goto: distance to the goto point.
  closeOnMarginMeters: 10_000,
  closeOffMarginMeters: 3_000,
  openOnMeters: 8_000,
  openOffMeters: 3_000,
  gotoOnMeters: 8_000,
  gotoOffMeters: 2_000,
  // An orbit this tight is a brawler or tackler: it keeps its propulsion on.
  brawlOrbitMaxMeters: 12_000,
  // A refused activation is not retried for this long.
  activationRetryMs: 10_000,
  // Escape (allowEscape hulls only). Layer fractions: danger below these.
  escapeShieldTankShieldBelow: 0.2,
  escapeShieldTankArmorBelow: 0.5,
  escapeArmorTankArmorBelow: 0.25,
  escapeStructureBelow: 0.75,
  // The tank layer's danger, once seen, clears only this far above its mark
  // (hysteresis). Armor of a shield tank and structure only fall unless
  // repaired: they take no margin, and their ready marks are their danger marks.
  escapeClearMargin: 0.1,
  // Ready to return: the tank layer back at this fraction (above its danger
  // mark plus the margin), every other layer at or above its danger mark.
  returnTankLayerAt: 0.7,
  // How far the escape warp goes: one grid box (the stock warpOff distance).
  escapeWarpMeters: 7_864_320,
  // A warp order applies at the next Destiny tick: a hull not yet in WARP mode
  // this long after its order has had its align cancelled (scram, bubble).
  escapeAlignGraceMs: 3_000,
  // A hull still not off grid this long after its order gives up the escape.
  escapeLeaveTimeoutMs: 120_000,
  // A refused or aborted escape is not tried again for this long.
  escapeRetryMs: 10_000,
  // A hull that has not recovered this long after landing is out of the fight.
  recoverMaxMs: 300_000,
  // A hull reported ready or out that nobody released this long after is
  // released by the brain ("unclaimed") and back under stock control.
  claimTimeoutMs: 300_000,
});

const KIND = Object.freeze({
  ARMOR_REPAIR: "armorRepair",
  SHIELD_BOOST: "shieldBoost",
  HARDENER: "hardener",
  DAMAGE_CONTROL: "damageControl",
  CAP_BOOSTER: "capBooster",
  AFTERBURNER: "afterburner",
  MICROWARPDRIVE: "microwarpdrive",
});

// Active (category 1) dogma effect name -> module kind. Lower case.
const EFFECT_KINDS = Object.freeze({
  armorrepair: KIND.ARMOR_REPAIR,
  fueledarmorrepair: KIND.ARMOR_REPAIR,
  shieldboosting: KIND.SHIELD_BOOST,
  fueledshieldboosting: KIND.SHIELD_BOOST,
  powerbooster: KIND.CAP_BOOSTER,
  adaptivearmorhardener: KIND.HARDENER,
  modulebonusassaultdamagecontrol: KIND.DAMAGE_CONTROL,
  modulebonusafterburner: KIND.AFTERBURNER,
  modulebonusmicrowarpdrive: KIND.MICROWARPDRIVE,
});
// Armor / shield hardeners: modifyActiveArmorResonancePostPercent,
// modifyActiveShieldResonancePostPercent and older "...AndNullifyPassive..." names.
const HARDENER_EFFECT = /^modifyactive(armor|shield)resonance/;
// Ancillary repairers: a loaded charge (paste, cap booster) boosts the repair;
// the server still takes the module's capacitor need on every activation.
const FUELED_EFFECTS = new Set(["fueledarmorrepair", "fueledshieldboosting"]);

const PROPULSION_KINDS = new Set([KIND.AFTERBURNER, KIND.MICROWARPDRIVE]);
const REPAIR_KINDS = new Set([KIND.ARMOR_REPAIR, KIND.SHIELD_BOOST]);
// Manual orders that are not a fight: the hull leaves, aligns or goes home.
const NON_COMBAT_ORDERS = new Set(["stop", "warpoff", "align", "returnhome"]);

function finite(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function clamp01(value, fallback) {
  return Math.min(1, Math.max(0, finite(value, fallback)));
}

function distance(left, right) {
  if (!left || !right) return null;
  const dx = finite(left.x) - finite(right.x);
  const dy = finite(left.y) - finite(right.y);
  const dz = finite(left.z) - finite(right.z);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

// [{name, effectCategoryID}] or names -> {kind, effectName, fueled} | null.
// Only active effects count: a passive or online effect needs no activation.
function classifyEffects(effects) {
  for (const effect of effects || []) {
    const name = typeof effect === "string" ? effect : effect && effect.name;
    const category = typeof effect === "string" ? 1 : finite(effect && effect.effectCategoryID, 1);
    if (!name || category !== 1) continue;
    const lower = String(name).trim().toLowerCase();
    const kind = EFFECT_KINDS[lower] || (HARDENER_EFFECT.test(lower) ? KIND.HARDENER : null);
    if (kind) return { kind, effectName: String(name).trim(), fueled: FUELED_EFFECTS.has(lower) };
  }
  return null;
}

// ---- rules (pure) ----

function layerFractions(conditionState) {
  const state = conditionState || {};
  return {
    shield: clamp01(state.shieldCharge, 1),
    armor: 1 - clamp01(state.armorDamage, 0),
    structure: 1 - clamp01(state.damage, 0),
  };
}

// Which layer is the hull's tank: the one its fitted local repairer works on;
// with both kinds or neither, the layer with more hit points (armor on a tie).
// kinds: module kinds; maxLayers: {shield, armor} hit points.
function resolveTankLayer(kinds, maxLayers) {
  const list = Array.from(kinds || []);
  const armor = list.includes(KIND.ARMOR_REPAIR);
  const shield = list.includes(KIND.SHIELD_BOOST);
  if (armor && !shield) return "armor";
  if (shield && !armor) return "shield";
  return finite(maxLayers && maxLayers.shield, 0) > finite(maxLayers && maxLayers.armor, 0) ? "shield" : "armor";
}

// Real danger for the assault damage control: structure below 90 %, or the
// tank layer below its fraction.
function isInDanger(layers, tankLayer, t = THRESHOLDS) {
  const state = layers || {};
  if (finite(state.structure, 1) < t.damageControlStructureBelow) return true;
  return tankLayer === "shield"
    ? finite(state.shield, 1) < t.damageControlShieldBelow
    : finite(state.armor, 1) < t.damageControlArmorBelow;
}

// Should a repairer of this kind run? Hysteresis: a running one stops only at
// the stop fraction, an idle one starts only below the start fraction.
function wantsRepair(kind, layers, running, t = THRESHOLDS) {
  const level = kind === KIND.ARMOR_REPAIR ? layers.armor : layers.shield;
  const startBelow = kind === KIND.ARMOR_REPAIR ? t.armorRepairStartBelow : t.shieldBoostStartBelow;
  const stopAt = kind === KIND.ARMOR_REPAIR ? t.armorRepairStopAt : t.shieldBoostStopAt;
  return running ? level < stopAt : level < startBelow;
}

function isInFight({ hasTarget, nowMs, lastAggressedAtMs, lastDamagedAtMs }, t = THRESHOLDS) {
  if (hasTarget) return true;
  const since = Math.max(finite(lastAggressedAtMs, 0), finite(lastDamagedAtMs, 0));
  return since > 0 && finite(nowMs, 0) - since < t.fightMemoryMs;
}

function wantsCapBooster(capRatio, running, hasCharge, t = THRESHOLDS) {
  if (!hasCharge) return false;
  return running ? capRatio < t.capBoosterStopAt : capRatio < t.capBoosterStartBelow;
}

function capAllowsPropulsion(kind, capRatio, running, t = THRESHOLDS) {
  const offBelow = kind === KIND.MICROWARPDRIVE ? t.microwarpdriveCapOffBelow : t.afterburnerCapOffBelow;
  const onAt = kind === KIND.MICROWARPDRIVE ? t.microwarpdriveCapOnAt : t.afterburnerCapOnAt;
  return running ? capRatio >= offBelow : capRatio >= onAt;
}

// Why the hull's movement calls for propulsion, or null. `running` is whether
// a propulsion module is on now: inside every band the answer is "keep doing
// what you do".
//   "range"  range to make (close, open, goto, flee): any module, MWD first
//   "brawl"  a tight orbit held at speed: an afterburner only. A
//            microwarpdrive is an on-demand module (most fits are not cap
//            stable with it on), so it never runs just to hold an orbit.
// movement = {
//   allowed       the profile's useChasePropulsion intent
//   blocked       a non-combat order, warp (aligning too), or no movement at all
//   mode          "orbit" | "follow" | "goto" | "flee" | "hold" | "stop"
//   hasTarget, surfaceDistanceMeters, desiredRangeMeters,
//   activateMeters, deactivateMeters   (profile chase distances, optional)
//   gotoDistanceMeters                 (goto mode)
// }
function propulsionNeed(movement, running, t = THRESHOLDS) {
  const m = movement || {};
  if (!m.allowed || m.blocked) return null;
  const mode = String(m.mode || "");
  if (mode === "hold" || mode === "stop") return null;
  if (mode === "flee") return "range";
  if (mode === "goto") {
    const gap = m.gotoDistanceMeters;
    if (gap === null || gap === undefined) return null;
    if (gap > t.gotoOnMeters) return "range";
    if (gap <= t.gotoOffMeters) return null;
    return running ? "range" : null;
  }
  // orbit / follow need something to move against.
  if (!m.hasTarget || m.surfaceDistanceMeters === null || m.surfaceDistanceMeters === undefined) return null;
  const gap = finite(m.surfaceDistanceMeters, 0);
  const want = Math.max(0, finite(m.desiredRangeMeters, 0));
  const activateMeters = m.activateMeters > 0 ? m.activateMeters : want + t.closeOnMarginMeters;
  const deactivateMeters = Math.min(
    activateMeters,
    m.deactivateMeters > 0 ? m.deactivateMeters : want + t.closeOffMarginMeters,
  );
  if (gap > activateMeters) return "range"; // closing
  const tooClose = want - gap;
  if (tooClose > t.openOnMeters) return "range"; // opening
  if (running && tooClose > t.openOffMeters) return "range";
  if (running && gap > deactivateMeters) return "range"; // still closing
  if (mode === "orbit" && want <= t.brawlOrbitMaxMeters) return "brawl"; // brawl / tackle orbit
  return null;
}

function propulsionWanted(movement, running, t = THRESHOLDS) {
  return propulsionNeed(movement, running, t) !== null;
}

// ---- escape rules (pure) ----

// The danger mark of each layer for a tank: {shield, armor, structure}
// (null: that layer is no escape reason for this tank).
function escapeMarks(tankLayer, t = THRESHOLDS) {
  return tankLayer === "shield"
    ? { shield: t.escapeShieldTankShieldBelow, armor: t.escapeShieldTankArmorBelow, structure: t.escapeStructureBelow }
    : { shield: null, armor: t.escapeArmorTankArmorBelow, structure: t.escapeStructureBelow };
}

// Is the hull about to die? -> "structure" | "armor" | "shield" | null.
// wasInDanger: the answer last think; while it holds, the tank layer's mark
// moves up by the clear margin, so a tank hovering at its mark does not flip in
// and out of danger.
function escapeDanger(layers, tankLayer, wasInDanger, t = THRESHOLDS) {
  const state = layers || {};
  const marks = escapeMarks(tankLayer, t);
  const margin = (layer) => (wasInDanger && layer === (tankLayer === "shield" ? "shield" : "armor") ? t.escapeClearMargin : 0);
  for (const layer of ["structure", "armor", "shield"]) {
    if (marks[layer] === null) continue;
    if (finite(state[layer], 1) < marks[layer] + margin(layer)) return layer;
  }
  return null;
}

// What keeps the hull from warping now, or null. warp = {
//   activeWarp   in warp proper,
//   warpBound    in WARP mode (aligning included) or a warp order queued,
//   scrambled    the scene's own warp gate (scram, point, fighter tackle, ESS
//                field, post-jump scramble); null when the scene cannot tell
// }
function escapeBlocker(warp) {
  const w = warp || {};
  if (w.activeWarp || w.warpBound) return "in-warp";
  if (w.scrambled === null || w.scrambled === undefined) return "scramble-unknown";
  if (w.scrambled) return "warp-scrambled";
  return null;
}

// At the safe spot: { outcome: "ready" | "out" | null (keep waiting), reason }.
// state = { layers, tankLayer, armorRepair (a usable local armor repairer),
//           shieldRegen (shield recharges, or a shield booster), armorFalling,
//           recoveringMs }
function recoveryOutcome(state, t = THRESHOLDS) {
  const s = state || {};
  const layers = s.layers || {};
  const shield = finite(layers.shield, 1);
  const armor = finite(layers.armor, 1);
  const structure = finite(layers.structure, 1);
  const shieldTank = s.tankLayer === "shield";
  const marks = escapeMarks(s.tankLayer, t);
  // Nothing the brain runs repairs structure.
  if (structure < marks.structure) return { outcome: "out", reason: "structure" };
  // An armor tank needs its repairer; a shield tank needs one only for armor below its mark.
  if (!s.armorRepair && (!shieldTank || armor < marks.armor)) return { outcome: "out", reason: "armor" };
  if (shieldTank && shield < t.returnTankLayerAt && !s.shieldRegen) return { outcome: "out", reason: "shield" };
  const tankLevel = shieldTank ? shield : armor;
  const steady = !(shieldTank && s.armorFalling);
  if (tankLevel >= t.returnTankLayerAt && armor >= marks.armor && steady) return { outcome: "ready", reason: "recovered" };
  if (finite(s.recoveringMs, 0) >= t.recoverMaxMs) return { outcome: "out", reason: "timeout" };
  return { outcome: null, reason: null };
}

// Where the escape warp goes: `meters` from `position`, straight away from the
// threat, else straight ahead (the quickest align), else along +x.
function escapePoint(position, threatPosition, direction, meters) {
  const origin = position || { x: 0, y: 0, z: 0 };
  const unit = (vector) => {
    if (!vector) return null;
    const v = { x: finite(vector.x), y: finite(vector.y), z: finite(vector.z) };
    const length = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    return length > 1e-9 ? { x: v.x / length, y: v.y / length, z: v.z / length } : null;
  };
  const away = threatPosition
    ? unit({ x: finite(origin.x) - finite(threatPosition.x), y: finite(origin.y) - finite(threatPosition.y), z: finite(origin.z) - finite(threatPosition.z) })
    : null;
  const along = away || unit(direction) || { x: 1, y: 0, z: 0 };
  return {
    x: finite(origin.x) + along.x * meters,
    y: finite(origin.y) + along.y * meters,
    z: finite(origin.z) + along.z * meters,
  };
}

// snapshot = {
//   nowMs, layers: {shield, armor, structure}, tankLayer: "armor" | "shield",
//   cap: {ratio, amount}, inFight, inWarp,
//   movement (see propulsionWanted),
//   modules: [{moduleID, kind, running, stopping, capNeed, hasCharge, retryAtMs,
//              unusable}],   unusable: a repairer that needs more than the
//                            hull's whole capacitor; never started, never starved
// }
// -> { activate: [{moduleID, kind, reason}], deactivate: [{moduleID, kind, reason, defer}] }
function decide(snapshot, t = THRESHOLDS) {
  const out = { activate: [], deactivate: [] };
  const nowMs = finite(snapshot.nowMs, 0);
  const capRatio = clamp01(snapshot.cap && snapshot.cap.ratio, 1);
  const capAmount = Math.max(0, finite(snapshot.cap && snapshot.cap.amount, 0));
  const layers = snapshot.layers || { shield: 1, armor: 1, structure: 1 };
  const modules = Array.isArray(snapshot.modules) ? snapshot.modules : [];
  // Nothing starts in warp (the scene refuses it); stops still go through.
  const canStart = (module) => !snapshot.inWarp && !module.running && !module.stopping && !(finite(module.retryAtMs, 0) > nowMs);
  let tankStarved = false;
  let capLeft = capAmount;

  for (const module of modules) {
    if (REPAIR_KINDS.has(module.kind)) {
      const want = wantsRepair(module.kind, layers, module.running, t);
      if (!want && module.running) {
        // Let the cycle in flight land; it stops at its boundary.
        out.deactivate.push({ moduleID: module.moduleID, kind: module.kind, reason: "layer-full", defer: true });
      } else if (want && canStart(module) && !module.unusable) {
        const need = Math.max(0, finite(module.capNeed, 0));
        if (need > capLeft) {
          tankStarved = true;
        } else {
          capLeft -= need;
          out.activate.push({ moduleID: module.moduleID, kind: module.kind, reason: "layer-damaged" });
        }
      }
    } else if (module.kind === KIND.HARDENER || module.kind === KIND.DAMAGE_CONTROL) {
      const reason = module.kind === KIND.DAMAGE_CONTROL ? "in-danger" : "in-fight";
      const wantStart = module.kind === KIND.DAMAGE_CONTROL
        ? isInDanger(layers, snapshot.tankLayer, t)
        : Boolean(snapshot.inFight);
      if (wantStart && canStart(module)) {
        out.activate.push({ moduleID: module.moduleID, kind: module.kind, reason });
      } else if (!snapshot.inFight && module.running) {
        out.deactivate.push({ moduleID: module.moduleID, kind: module.kind, reason: "out-of-fight", defer: true });
      }
    } else if (module.kind === KIND.CAP_BOOSTER) {
      const want = wantsCapBooster(capRatio, module.running, Boolean(module.hasCharge), t);
      if (want && canStart(module)) {
        out.activate.push({ moduleID: module.moduleID, kind: module.kind, reason: "cap-low" });
      } else if (!want && module.running) {
        out.deactivate.push({ moduleID: module.moduleID, kind: module.kind, reason: "cap-ok", defer: true });
      }
    }
  }

  // Propulsion: at most one module; drop it first when the tank is starved.
  const propulsion = modules.filter((module) => PROPULSION_KINDS.has(module.kind));
  if (propulsion.length > 0) {
    const anyRunning = propulsion.some((module) => module.running);
    const need = tankStarved ? null : propulsionNeed(snapshot.movement, anyRunning, t);
    const wanted = need !== null;
    let chosen = null;
    if (wanted) {
      // A brawl orbit is afterburner work; making range may use either.
      const kinds = need === "brawl" ? [KIND.AFTERBURNER] : [KIND.MICROWARPDRIVE, KIND.AFTERBURNER];
      // Keep the one already running while the capacitor allows it; else the
      // first allowed kind in that order.
      chosen = propulsion.find((module) => module.running && kinds.includes(module.kind) && capAllowsPropulsion(module.kind, capRatio, true, t)) ||
        kinds
          .map((kind) => propulsion.find((module) => module.kind === kind && capAllowsPropulsion(kind, capRatio, false, t)))
          .find(Boolean) ||
        null;
    }
    const reasonFor = (module) => tankStarved ? "tank-needs-cap"
      : !wanted ? "no-range-to-make"
        : need === "brawl" && module.kind === KIND.MICROWARPDRIVE ? "no-range-to-make"
          : "cap-low";
    for (const module of propulsion) {
      if (module.running && module !== chosen) {
        out.deactivate.push({ moduleID: module.moduleID, kind: module.kind, reason: reasonFor(module), defer: false });
      }
    }
    // A switch waits for the old module to go: one propulsion module at a time.
    const switching = propulsion.some((module) => (module.running && module !== chosen) || module.stopping);
    if (chosen && !chosen.running && !switching && canStart(chosen)) {
      out.activate.push({ moduleID: chosen.moduleID, kind: chosen.kind, reason: "make-range" });
    }
  }
  return out;
}

// What the NPC behaviour loop hands the brain each tick -> the movement
// part of the snapshot.
function describeMovement(entity, context = {}) {
  const profile = context.behaviorProfile || {};
  const order = context.manualOrder || null;
  const directive = context.movementDirective || {};
  const mode = String(directive.movementMode || profile.movementMode || "orbit").trim().toLowerCase();
  const orderType = String(order && order.type || "").trim().toLowerCase();
  const target = context.target || null;
  const gotoPoint = directive.gotoPoint || (order && order.gotoPoint) || null;
  const surface = context.surfaceDistanceMeters;
  // A warp request puts the ball in WARP mode at once (effectStamp -1 while it
  // aligns); stock code issues warps on its own (retreat, leash), not only on
  // an order, and propulsion has no business in either.
  const warpBound = Boolean(context.inWarp) || String(entity && entity.mode || "").trim().toUpperCase() === "WARP";
  return {
    allowed: profile.useChasePropulsion === true,
    // An escaping hull is warping off or sitting at its safe spot.
    blocked: warpBound || NON_COMBAT_ORDERS.has(orderType) || Boolean(context.escaping),
    mode,
    hasTarget: Boolean(target),
    surfaceDistanceMeters: surface === null || surface === undefined ? null : finite(surface, null),
    desiredRangeMeters: mode === "follow"
      ? finite(directive.followRangeMeters, 0)
      : finite(directive.orbitDistanceMeters, 0),
    activateMeters: finite(profile.chasePropulsionActivateDistanceMeters, 0),
    deactivateMeters: finite(profile.chasePropulsionDeactivateDistanceMeters, 0),
    gotoDistanceMeters: mode === "goto" && gotoPoint ? distance(entity && entity.position, gotoPoint) : null,
  };
}

// ---- opt-in registry and stats (one per process) ----

const enabledKinds = new Set();
const stats = {
  ticks: 0, activations: 0, deactivations: 0, refused: 0, errors: 0,
  // Escape: warps started, warps that did not take, hulls ready to return,
  // hulls out of the fight, subscriber calls that threw.
  escapes: 0, escapeAborts: 0, returns: 0, outs: 0, unclaimed: 0, listenerErrors: 0,
};
// Hulls the brain has started modules on: itemID -> {kind, isLive(), stop(reason)}.
// Only these are stood down when a controller pauses or the brain is switched off.
const running = new Map();
// A hull that left its scene (destroyed, despawned) is never ticked again, so
// its record is swept on a later tick instead of keeping the dead entity alive.
const RUNNING_SWEEP_INTERVAL_MS = 30_000;
let runningSweptAtMs = 0;

function sweepRunning(nowMs) {
  if (Math.abs(finite(nowMs, 0) - runningSweptAtMs) < RUNNING_SWEEP_INTERVAL_MS) return;
  runningSweptAtMs = finite(nowMs, 0);
  for (const [entityID, record] of Array.from(running)) {
    if (!record.isLive()) running.delete(entityID);
  }
  for (const entityID of Array.from(escapes.keys())) liveEscape(entityID);
}

// ---- escape state and events (one per process) ----
//
// Escaping hulls: itemID -> record. The record holds the hull and its scene
// through WeakRefs only, so a destroyed hull is never kept alive by it; a
// record whose hull is gone from its scene is dropped the first time anything
// looks at it (a read, the hold check, the sweep).
const escapes = new Map();
// operatorKind -> Set(listener)
const escapeListeners = new Map();
// Per escape: "escaping" first, then at most one of "ready" / "out", then
// exactly one final event: "aborted", "unclaimed" or "ended".
const ESCAPE_EVENT_TYPES = Object.freeze(["escaping", "aborted", "ready", "out", "unclaimed", "ended"]);
// Why an escape "ended" (the owner's release, or the hull left the brain's hands).
const ESCAPE_END_REASONS = Object.freeze(["released", "paused", "disabled", "flag-withdrawn", "left-care", "left-scene", "destroyed"]);
const warnedListenerErrors = new Set();
let deliverLater = (fn) => setImmediate(fn);
let escapeLog = null; // {debug, warn}: set by the first driver

function escapeHull(record) {
  const entity = record.entityRef.deref();
  const scene = record.sceneRef.deref();
  if (!entity || !scene) return null;
  if (typeof scene.getEntityByID === "function" && scene.getEntityByID(record.entityID) !== entity) return null;
  return entity;
}

function liveEscape(entityID) {
  const record = escapes.get(entityID);
  if (!record) return null;
  if (escapeHull(record)) return record;
  // Gone from its scene: destroyed when its last known structure was gone (or
  // the hull object, still reachable, shows none left), else despawned / moved.
  const entity = record.entityRef.deref();
  const structure = entity ? layerFractions(entity.conditionState).structure : finite(record.lastLayers && record.lastLayers.structure, 1);
  dropEscape(entityID, structure <= 1e-6 ? "destroyed" : "left-scene");
  return null;
}

// Ends an escape that has not had its final event, with "ended" and a reason
// from ESCAPE_END_REASONS. False when the hull was not escaping.
function dropEscape(entityID, reason) {
  const record = escapes.get(entityID);
  if (!record) return false;
  escapes.delete(entityID);
  emitEscapeEvent(record, "ended", reason, record.lastLayers, Date.now());
  return true;
}

function hpOf(layers) {
  return Object.freeze({
    shield: finite(layers && layers.shield, 1),
    armor: finite(layers && layers.armor, 1),
    structure: finite(layers && layers.structure, 1),
  });
}

// The owning feature's per-hull read: null when the hull is not escaping (never
// was, released, aborted, destroyed, paused, kind disabled).
function escapeState(entityID) {
  const record = liveEscape(Math.trunc(finite(entityID, 0)));
  if (!record) return null;
  return Object.freeze({
    entityID: record.entityID,
    operatorKind: record.operatorKind,
    operatorID: record.operatorID,
    phase: record.phase, // "leaving" | "recovering" | "ready" | "out"
    reason: record.reason, // why it left: "armor" | "structure"
    outcome: record.outcome, // ready / out: "recovered" | "armor" | "structure" | "shield" | "timeout"
    startedAtMs: record.startedAtMs,
    landedAtMs: record.landedAtMs,
    reportedAtMs: record.reportedAtMs, // when ready / out was sent; the claim timeout runs from here
    relocations: record.relocations, // times it moved on from a safe spot where it was shot at
    hp: record.hp, // when it decided to leave
  });
}

// The owning feature takes the hull back: its stock think runs again from its
// next think, with whatever orders and behaviour the owner gives it.
function release(entityID) {
  return dropEscape(Math.trunc(finite(entityID, 0)), "released");
}

// listener(event) for every escape event of that operator kind's hulls;
// returns the unsubscribe function. Events are plain data and are delivered
// after the think (setImmediate), each call in its own try/catch.
function onEscapeEvent(kind, listener) {
  const name = normalizeKind(kind);
  if (typeof listener !== "function") throw new Error("PILOT_BRAIN_LISTENER_REQUIRED");
  if (!escapeListeners.has(name)) escapeListeners.set(name, new Set());
  escapeListeners.get(name).add(listener);
  return () => {
    const set = escapeListeners.get(name);
    if (!set) return false;
    const removed = set.delete(listener);
    if (set.size === 0) escapeListeners.delete(name);
    return removed;
  };
}

function emitEscapeEvent(record, type, reason, layers, nowMs) {
  const event = Object.freeze({
    type,
    entityID: record.entityID,
    operatorKind: record.operatorKind,
    operatorID: record.operatorID,
    reason,
    hp: hpOf(layers),
    atMs: finite(nowMs, 0),
  });
  if (escapeLog) escapeLog.debug(`pilot brain: hull ${record.entityID} (${record.operatorKind}) ${type}: ${reason}`);
  const set = escapeListeners.get(record.operatorKind);
  if (!set || set.size === 0) return event;
  for (const listener of Array.from(set)) {
    deliverLater(() => {
      try {
        listener(event);
      } catch (error) {
        stats.listenerErrors += 1;
        const text = `${record.operatorKind}:${error && error.message}`;
        if (!warnedListenerErrors.has(text) && escapeLog) {
          if (warnedListenerErrors.size >= WARNED_ERRORS_MAX) warnedListenerErrors.clear();
          warnedListenerErrors.add(text);
          escapeLog.warn(`pilot brain: an escape listener of ${record.operatorKind} threw: ${error && error.message} (logged once)`);
        }
      }
    });
  }
  return event;
}
// A failing hull is logged once per error text, not once per tick.
const WARNED_ERRORS_MAX = 500;
const warnedErrors = new Set();

function normalizeKind(kind) {
  const text = String(kind === undefined || kind === null ? "" : kind).trim();
  if (!text) throw new Error("PILOT_BRAIN_KIND_REQUIRED");
  return text;
}

function enable(kind) {
  enabledKinds.add(normalizeKind(kind));
}

function disable(kind) {
  const name = normalizeKind(kind);
  enabledKinds.delete(name);
  // Hulls of that kind stop running their modules now: nothing will tick them.
  for (const record of Array.from(running.values())) {
    if (record.kind === name) record.stop("disabled");
  }
  // Its escaping hulls are held no more: their stock think runs again.
  for (const [entityID, record] of Array.from(escapes)) {
    if (record.operatorKind === name) dropEscape(entityID, "disabled");
  }
}

function isEnabledFor(kind) {
  return enabledKinds.has(String(kind || "").trim());
}

function listEnabled() {
  return Array.from(enabledKinds);
}

function getStats() {
  return { kinds: listEnabled(), ...stats, escaping: escapes.size };
}

// A tick (or stand-down) that threw for a hull: counted always; returns true
// when this hull has not yet logged this error text, so a bad hull cannot
// flood the log at one line per tick.
function noteError(entityID, error) {
  stats.errors += 1;
  const text = String(error && error.message ? error.message : error);
  const key = `${entityID}:${text}`;
  if (warnedErrors.has(key)) return false;
  if (warnedErrors.size >= WARNED_ERRORS_MAX) warnedErrors.clear();
  warnedErrors.add(key);
  return true;
}

function resetForTests() {
  enabledKinds.clear();
  running.clear();
  runningSweptAtMs = 0;
  warnedErrors.clear();
  for (const key of Object.keys(stats)) stats[key] = 0;
  escapes.clear();
  escapeListeners.clear();
  warnedListenerErrors.clear();
  deliverLater = (fn) => setImmediate(fn);
}

// Tests deliver escape events synchronously.
function setEscapeDeliveryForTests(fn) {
  deliverLater = typeof fn === "function" ? fn : (job) => setImmediate(job);
}

// ---- driving one hull ----
//
// deps = {
//   enabled() -> false while the pilotBrainEnabled setting is off,
//   describeFittedModule(moduleItem) -> {kind, effectName, fueled, capNeed} | null,
//   fittedModules(entity) -> moduleItem[],
//   loadedChargeQuantity(entity, moduleItem) -> number,
//   capacitor(entity) -> {ratio, amount, capacity},
//   maxLayers(entity) -> {shield, armor} hit points (optional),
//   shieldRegenerates(entity) -> bool (optional; else the hull's
//     shieldRechargeRate and shieldCapacity are both above 0),
//   log -> {info, warn, debug?},
// }
function createPilotBrain(deps) {
  const descriptions = new WeakMap(); // entity -> {key, modules}
  const log = deps.log
    ? { warn: (line) => deps.log.warn(line), debug: (line) => (typeof deps.log.debug === "function" ? deps.log.debug(line) : undefined) }
    : null;
  if (log && !escapeLog) escapeLog = log;
  // The hull being thought for, and its classified fit while that think runs.
  // One slot, cleared by endThink: nothing outlives the think, so a refit,
  // a dead hull or a respawn that reuses an itemID can never be served stale.
  let thinking = null;
  let thinkModules = null;
  const warned = new Set();

  function kindInCare(kind) {
    return Boolean(kind) && isEnabledFor(kind);
  }

  function isPilotBrainHull(entity) {
    if (deps.enabled() === false) return false;
    if (!entity || entity.kind !== "ship" || entity.nativeNpc !== true || !entity.npcDoctrineID) return false;
    if (entity.pilotBrainHull !== true) return false;
    return kindInCare(String(entity.operatorKind || "").trim());
  }

  // One controller think of one hull, called by the NPC behaviour loop: beginThink
  // before the stock behaviour tick, endThink once the brain has run. Between
  // them the hull's fit is scanned at most once, however many of the guards
  // (ownsPropulsion), the run and tick() ask. Outside a think nothing is
  // remembered, so every call there scans afresh. Both are a field write.
  function beginThink(entity) {
    thinking = entity || null;
    thinkModules = null;
  }

  function endThink() {
    thinking = null;
    thinkModules = null;
  }

  // The hull's brain-run modules: one fit scan per think; the classification
  // behind it is recomputed only when the fit changes.
  function brainModules(entity) {
    if (thinkModules && thinking === entity) return thinkModules;
    const modules = scanBrainModules(entity);
    if (thinking === entity) thinkModules = modules;
    return modules;
  }

  function scanBrainModules(entity) {
    const items = deps.fittedModules(entity) || [];
    const key = items.map((item) => `${item && item.itemID}:${item && item.typeID}`).join(",");
    const cached = descriptions.get(entity);
    if (cached && cached.key === key) return cached.modules;
    const modules = [];
    for (const moduleItem of items) {
      const description = moduleItem ? deps.describeFittedModule(moduleItem) : null;
      if (!description) continue;
      modules.push({
        moduleID: Math.trunc(finite(moduleItem.itemID, 0)),
        moduleItem,
        ...description,
      });
    }
    descriptions.set(entity, { key, modules });
    return modules;
  }

  function ownsPropulsion(entity) {
    return isPilotBrainHull(entity) && brainModules(entity).some((module) => PROPULSION_KINDS.has(module.kind));
  }

  // The module IDs the brain runs on this hull, for stock's self lane and
  // leaving-combat sweep to leave alone; null for a hull not in its care.
  function ownedModuleIDs(entity) {
    if (!isPilotBrainHull(entity)) return null;
    const modules = brainModules(entity);
    return modules.length > 0 ? new Set(modules.map((module) => module.moduleID)) : null;
  }

  function memoryOf(controller) {
    if (!controller.pilotBrain) {
      controller.pilotBrain = { lastLayers: null, lastDamagedAtMs: 0, retryAtMs: {}, unusableLogged: {} };
    }
    return controller.pilotBrain;
  }

  function tick(scene, entity, controller, nowMs, context = {}) {
    if (!scene || !entity || !controller || !isPilotBrainHull(entity)) return null;
    if (typeof scene.getEntityByID === "function" && scene.getEntityByID(entity.itemID) !== entity) return null;
    const modules = brainModules(entity);
    // Nothing to run and no escape to watch for: no work at all (slice 1's return).
    if (modules.length === 0 && !allowsEscape(context.behaviorProfile)) return null;
    const memory = memoryOf(controller);

    const layers = layerFractions(entity.conditionState);
    const last = memory.lastLayers;
    if (last && (layers.shield < last.shield - 1e-6 || layers.armor < last.armor - 1e-6 || layers.structure < finite(last.structure, 1) - 1e-6)) {
      memory.lastDamagedAtMs = nowMs;
    }
    memory.lastLayers = layers;

    const cap = deps.capacitor(entity);
    const capacity = Math.max(0, finite(cap && cap.capacity, 0));
    const tankLayer = resolveTankLayer(modules.map((module) => module.kind), deps.maxLayers ? deps.maxLayers(entity) : null);
    const inFight = isInFight({
      hasTarget: Boolean(context.target),
      nowMs,
      lastAggressedAtMs: controller.lastAggressedAtMs,
      lastDamagedAtMs: memory.lastDamagedAtMs,
    });
    // Self-preservation first: whether the hull is escaping decides what its
    // propulsion may do this tick.
    const escaping = escapeStep(scene, entity, controller, nowMs, context, {
      memory, modules, layers, tankLayer, inFight, capacity,
    });

    if (modules.length === 0) {
      sweepRunning(nowMs);
      return null;
    }
    stats.ticks += 1;

    const active = entity.activeModuleEffects instanceof Map ? entity.activeModuleEffects : new Map();
    const snapshotModules = modules.map((module) => {
      const effect = active.get(module.moduleID) || null;
      const stopping = Boolean(effect && finite(effect.deactivateAtMs, 0) > 0);
      const charges = module.kind === KIND.CAP_BOOSTER ? finite(deps.loadedChargeQuantity(entity, module.moduleItem), 0) : 0;
      // The server takes a repairer's capacitor need whatever is loaded in it.
      const capNeed = finite(module.capNeed, 0);
      // A need above the hull's whole capacitor can never be paid.
      const unusable = REPAIR_KINDS.has(module.kind) && capacity > 0 && capNeed > capacity + 1e-6;
      if (unusable && !memory.unusableLogged[module.moduleID]) {
        memory.unusableLogged[module.moduleID] = true;
        if (deps.log) {
          deps.log.warn(`pilot brain: ${module.kind} type ${module.moduleItem && module.moduleItem.typeID} on hull ${entity.itemID} needs ${capNeed} GJ, more than the hull's whole capacitor (${capacity}); set aside`);
        }
      }
      return {
        moduleID: module.moduleID,
        kind: module.kind,
        running: Boolean(effect) && !stopping,
        stopping,
        capNeed,
        unusable,
        hasCharge: charges > 0,
        retryAtMs: finite(memory.retryAtMs[module.moduleID], 0),
      };
    });

    const snapshot = {
      nowMs,
      layers,
      tankLayer,
      cap,
      inFight,
      inWarp: Boolean(context.inWarp),
      movement: describeMovement(entity, escaping ? { ...context, escaping: true } : context),
      modules: snapshotModules,
    };
    const plan = decide(snapshot);
    apply(scene, entity, context.pseudoSession, modules, memory, plan, nowMs);
    track(scene, entity, context.pseudoSession, modules);
    sweepRunning(nowMs);
    return plan;
  }

  // ---- escape (slice 2) ----

  function allowsEscape(behaviorProfile) {
    return Boolean(behaviorProfile) && behaviorProfile.allowEscape === true;
  }

  // The warp facts the escape rules read. Scramble: the scene's own warp gate
  // (scene.isShipWarpScrambled), null when the scene has none.
  function warpFacts(scene, entity, context) {
    return {
      activeWarp: Boolean(context.inWarp),
      warpBound: String(entity.mode || "").trim().toUpperCase() === "WARP" ||
        (typeof scene.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity) === true),
      scrambled: typeof scene.isShipWarpScrambled === "function" ? scene.isShipWarpScrambled(entity) === true : null,
    };
  }

  function shieldRegenerates(entity) {
    if (typeof deps.shieldRegenerates === "function") return deps.shieldRegenerates(entity) === true;
    return finite(entity.shieldRechargeRate, 0) > 0 && finite(entity.shieldCapacity, 0) > 0;
  }

  // Order a warp one grid box away from the threat. True when the scene took it.
  function orderEscapeWarp(scene, entity, controller, nowMs, context, state) {
    const threatID = Math.trunc(finite(controller.lastAggressorID, 0));
    const aggressor = threatID > 0 && typeof scene.getEntityByID === "function" ? scene.getEntityByID(threatID) : null;
    const threat = aggressor || context.target || null;
    const point = escapePoint(entity.position, threat && threat.position, entity.direction, THRESHOLDS.escapeWarpMeters);
    let result;
    try {
      result = typeof scene.warpDynamicEntityToPoint === "function"
        ? scene.warpDynamicEntityToPoint(entity, point)
        : { success: false, errorMsg: "NO_WARP_PRIMITIVE" };
    } catch (error) {
      noteError(entity.itemID, error);
      result = { success: false, errorMsg: `THREW: ${error && error.message}` };
    }
    if (!(result && result.success === true)) {
      state.memory.escapeRetryAtMs = nowMs + THRESHOLDS.escapeRetryMs;
      if (log) log.debug(`pilot brain: hull ${entity.itemID} escape warp refused (${(result && result.errorMsg) || "NO_RESULT"})`);
      return false;
    }
    // Its next think comes at once: the hold drops its weapons and locks.
    controller.nextThinkAtMs = 0;
    return true;
  }

  function startEscape(scene, entity, controller, nowMs, context, state, reason) {
    if (!orderEscapeWarp(scene, entity, controller, nowMs, context, state)) return false;
    const record = {
      entityID: entity.itemID,
      operatorKind: String(entity.operatorKind || "").trim(),
      operatorID: entity.operatorID ?? controller.operatorID ?? null,
      phase: "leaving",
      reason,
      outcome: null,
      startedAtMs: nowMs,
      legStartedAtMs: nowMs, // this warp leg (the first, or a move on from a safe spot)
      landedAtMs: null,
      reportedAtMs: null,
      relocations: 0,
      sawWarp: false,
      from: entity.position ? { x: finite(entity.position.x), y: finite(entity.position.y), z: finite(entity.position.z) } : null,
      lastArmor: state.layers.armor,
      lastLayers: state.layers,
      hp: hpOf(state.layers),
      entityRef: new WeakRef(entity),
      sceneRef: new WeakRef(scene),
    };
    escapes.set(entity.itemID, record);
    stats.escapes += 1;
    emitEscapeEvent(record, "escaping", reason, state.layers, nowMs);
    return true;
  }

  // Ends an escape whose warp did not take. A hull still aligning (or with its
  // warp order still queued) is stopped through the scene's own stop, which
  // cancels an align and, queued after it, a queued warp; a hull in warp proper
  // is never aborted (nothing pulls it out; it lands and the escape goes on).
  // After this the hull is on grid, under its stock think from the next think.
  function abortEscape(scene, entity, context, record, state, nowMs, why, cancelWarp) {
    if (cancelWarp) {
      try {
        if (typeof scene.stopShipEntity === "function") scene.stopShipEntity(entity, { reason: "escapeAborted" });
        else if (typeof scene.stop === "function") scene.stop(context.pseudoSession);
      } catch (error) {
        noteError(entity.itemID, error);
      }
    }
    escapes.delete(record.entityID);
    state.memory.escapeRetryAtMs = nowMs + THRESHOLDS.escapeRetryMs;
    stats.escapeAborts += 1;
    emitEscapeEvent(record, "aborted", why, state.layers, nowMs);
  }

  // One escape step for a brain hull; returns true while the hull is escaping.
  // state = {memory, modules, layers, tankLayer, inFight, capacity}
  function escapeStep(scene, entity, controller, nowMs, context, state) {
    const memory = state.memory;
    let record = liveEscape(entity.itemID);
    if (record && escapeHull(record) !== entity) record = null;
    if (!allowsEscape(context.behaviorProfile)) {
      // The owner withdrew the flag (or never set it): the hull is its own.
      if (record) dropEscape(entity.itemID, "flag-withdrawn");
      memory.escapeDanger = false;
      return false;
    }
    if (record) record.lastLayers = state.layers;
    const danger = escapeDanger(state.layers, state.tankLayer, memory.escapeDanger === true);
    memory.escapeDanger = Boolean(danger);
    // Asked only when needed: the scramble check is the scene's warp gate.
    let facts = null;
    const warp = () => facts || (facts = warpFacts(scene, entity, context));

    if (record && record.phase === "leaving") {
      // Far from where it started counts as having warped too, in case no
      // think fell inside the warp itself.
      const moved = record.from && entity.position ? distance(record.from, entity.position) : 0;
      if (warp().activeWarp || moved > THRESHOLDS.escapeWarpMeters / 2) record.sawWarp = true;
      if (warp().activeWarp) {
        // In warp: nothing to do but wait.
      } else if (warp().warpBound) {
        // Still aligning.
        if (nowMs - record.legStartedAtMs > THRESHOLDS.escapeLeaveTimeoutMs) abortEscape(scene, entity, context, record, state, nowMs, "timeout", true);
      } else if (record.sawWarp) {
        record.phase = "recovering";
        record.landedAtMs = nowMs;
        record.lastArmor = state.layers.armor;
        if (log) log.debug(`pilot brain: hull ${entity.itemID} landed off grid; recovering`);
      } else if (nowMs - record.legStartedAtMs >= THRESHOLDS.escapeAlignGraceMs) {
        // Out of WARP mode without ever warping: its align was stopped.
        abortEscape(scene, entity, context, record, state, nowMs, warp().scrambled ? "warp-scrambled" : "warp-cancelled", false);
      }
      // Landed: judged at its safe spot from this think on.
      if (record.phase === "leaving" || !escapes.has(entity.itemID)) return escapes.has(entity.itemID);
    }

    if (record) {
      // At the safe spot, still recovering. Shot at there and in danger: it
      // moves on, as part of the same escape (no new "escaping" event). Once
      // reported ready or out the hull is its owner's and stays put.
      const shotHere = finite(memory.lastDamagedAtMs, 0) > finite(record.landedAtMs, 0);
      if (record.phase === "recovering" && danger && shotHere &&
        nowMs >= finite(memory.escapeRetryAtMs, 0) && !escapeBlocker(warp())) {
        if (orderEscapeWarp(scene, entity, controller, nowMs, context, state)) {
          record.phase = "leaving";
          record.legStartedAtMs = nowMs;
          record.sawWarp = false;
          record.from = entity.position ? { x: finite(entity.position.x), y: finite(entity.position.y), z: finite(entity.position.z) } : null;
          record.relocations += 1;
          if (log) log.debug(`pilot brain: hull ${entity.itemID} shot at its safe spot; moving on (${record.relocations})`);
          return true;
        }
      }
      if (record.phase === "recovering") {
        const armorRepair = state.modules.some((module) => module.kind === KIND.ARMOR_REPAIR &&
          !(state.capacity > 0 && finite(module.capNeed, 0) > state.capacity + 1e-6));
        const shieldRegen = shieldRegenerates(entity) || state.modules.some((module) => module.kind === KIND.SHIELD_BOOST &&
          !(state.capacity > 0 && finite(module.capNeed, 0) > state.capacity + 1e-6));
        const result = recoveryOutcome({
          layers: state.layers,
          tankLayer: state.tankLayer,
          armorRepair,
          shieldRegen,
          armorFalling: state.layers.armor < record.lastArmor - 1e-6,
          recoveringMs: nowMs - finite(record.landedAtMs, nowMs),
        });
        if (result.outcome) {
          record.phase = result.outcome;
          record.outcome = result.reason;
          record.reportedAtMs = nowMs;
          if (result.outcome === "ready") stats.returns += 1;
          else stats.outs += 1;
          emitEscapeEvent(record, result.outcome, result.reason, state.layers, nowMs);
        }
      }
      record.lastArmor = state.layers.armor;
      // Reported and never released: hand it back to its stock think.
      if ((record.phase === "ready" || record.phase === "out") &&
        nowMs - finite(record.reportedAtMs, nowMs) >= THRESHOLDS.claimTimeoutMs) {
        escapes.delete(record.entityID);
        stats.unclaimed += 1;
        memory.escapeRetryAtMs = nowMs + THRESHOLDS.escapeRetryMs;
        emitEscapeEvent(record, "unclaimed", record.phase, state.layers, nowMs);
        return false;
      }
      return true;
    }

    // In the fight.
    if (!danger || !state.inFight) return false;
    if (nowMs < finite(memory.escapeRetryAtMs, 0)) return false;
    if (escapeBlocker(warp())) return false;
    return startEscape(scene, entity, controller, nowMs, context, state, danger);
  }

  // Asked by the behaviour loop before the hull's stock think: "leaving" (warping
  // off: do not stop the ship), "safe" (at its safe spot: hold it still), or
  // null (think as usual). An escape whose hull left the brain's care, or whose
  // owner withdrew allowEscape, ends here. Never scans the fit. behaviorProfile:
  // the hull's effective profile, or a function returning it (read only when
  // the hull is escaping).
  function escapeHold(entity, behaviorProfile) {
    if (escapes.size === 0 || !entity) return null;
    const record = liveEscape(entity.itemID);
    if (!record) return null;
    if (escapeHull(record) !== entity) return null;
    if (!isPilotBrainHull(entity)) {
      dropEscape(entity.itemID, "left-care");
      return null;
    }
    if (!allowsEscape(typeof behaviorProfile === "function" ? behaviorProfile() : behaviorProfile)) {
      dropEscape(entity.itemID, "flag-withdrawn");
      return null;
    }
    return record.phase === "leaving" ? "leaving" : "safe";
  }

  // Is this entity still the one its scene holds under its id?
  function isLiveIn(scene, entity) {
    return Boolean(scene) && (typeof scene.getEntityByID !== "function" || scene.getEntityByID(entity.itemID) === entity);
  }

  // Remember a hull while any of its brain modules is on, so it can be stood
  // down when nothing ticks it any more. The hull and its scene are held
  // through WeakRefs, as escape records are: the sweep only runs on a brain
  // tick, so after the last brain hull dies nothing else would let them go.
  function track(scene, entity, pseudoSession, modules) {
    const active = entity.activeModuleEffects instanceof Map ? entity.activeModuleEffects : null;
    const any = Boolean(active) && modules.some((module) => active.has(module.moduleID));
    if (!any) {
      running.delete(entity.itemID);
      return;
    }
    const entityRef = new WeakRef(entity);
    const sceneRef = new WeakRef(scene);
    const entityID = entity.itemID;
    running.set(entityID, {
      kind: String(entity.operatorKind || "").trim(),
      isLive: () => {
        const hull = entityRef.deref();
        const where = sceneRef.deref();
        return Boolean(hull && where) && isLiveIn(where, hull);
      },
      stop: (reason) => {
        const hull = entityRef.deref();
        const where = sceneRef.deref();
        if (!hull || !where) {
          running.delete(entityID);
          return 0;
        }
        return standDownHull(where, hull, pseudoSession, reason);
      },
    });
  }

  // Stop one brain module through the scene; true when the scene took it.
  function deactivateModule(scene, pseudoSession, module, defer) {
    const options = { reason: "npc", deferUntilCycle: defer === true };
    const result = PROPULSION_KINDS.has(module.kind)
      ? scene.deactivatePropulsionModule(pseudoSession, module.moduleID, options)
      : scene.deactivateGenericModule(pseudoSession, module.moduleID, options);
    if (!(result && result.success !== false)) return false;
    stats.deactivations += 1;
    return true;
  }

  // Stop propulsion at once and every other module the brain runs at its cycle
  // end (a cycle in flight still lands). Used when the hull's controller will
  // not think again (paused, combat deactivated), or the brain is switched off.
  // A hull that already left its scene is only forgotten.
  function standDownHull(scene, entity, pseudoSession, reason) {
    running.delete(entity.itemID);
    const active = entity.activeModuleEffects instanceof Map ? entity.activeModuleEffects : null;
    if (!active || !isLiveIn(scene, entity)) return 0;
    let stopped = 0;
    for (const module of brainModules(entity)) {
      const effect = active.get(module.moduleID);
      if (!effect || finite(effect.deactivateAtMs, 0) > 0) continue;
      try {
        if (deactivateModule(scene, pseudoSession, module, !PROPULSION_KINDS.has(module.kind))) stopped += 1;
      } catch (error) {
        if (noteError(entity.itemID, error) && deps.log) {
          deps.log.warn(`pilot brain: stand down (${reason}) of ${module.kind} on hull ${entity.itemID} failed: ${error && error.message}`);
        }
      }
    }
    return stopped;
  }

  // The hull's controller is paused, its combat deactivated, or it left the
  // brain's care (setting off, kind disabled): stop what the brain started.
  // Cheap for every other hull: one map lookup.
  function standDown(entityID, reason) {
    // A paused or ungoverned hull is held no more (one map lookup when none is).
    if (escapes.size > 0) {
      dropEscape(entityID, reason === "controller-paused" ? "paused" : reason === "disabled" ? "disabled" : "left-care");
    }
    const record = running.get(entityID);
    if (!record) return false;
    record.stop(reason || "stand-down");
    return true;
  }

  // Each step is guarded on its own: one module the scene throws on must not
  // keep the others from starting or stopping, nor the hull from being tracked.
  function apply(scene, entity, pseudoSession, modules, memory, plan, nowMs) {
    const byID = new Map(modules.map((module) => [module.moduleID, module]));
    for (const step of plan.deactivate) {
      const module = byID.get(step.moduleID);
      if (!module) continue;
      try {
        deactivateModule(scene, pseudoSession, module, step.defer === true);
      } catch (error) {
        if (noteError(entity.itemID, error) && deps.log) {
          deps.log.warn(`pilot brain: stop of ${module.kind} on hull ${entity.itemID} failed: ${error && error.message}`);
        }
      }
    }
    for (const step of plan.activate) {
      const module = byID.get(step.moduleID);
      if (!module) continue;
      let result;
      try {
        result = PROPULSION_KINDS.has(module.kind)
          ? scene.activatePropulsionModule(pseudoSession, module.moduleItem, module.effectName, { repeat: null })
          : scene.activateGenericModule(pseudoSession, module.moduleItem, module.effectName || null, {});
      } catch (error) {
        // Counted as an error, then backed off and logged like a refusal.
        noteError(entity.itemID, error);
        result = { success: false, errorMsg: `THREW: ${error && error.message}` };
      }
      if (result && result.success === true) {
        stats.activations += 1;
        delete memory.retryAtMs[module.moduleID];
        continue;
      }
      stats.refused += 1;
      memory.retryAtMs[module.moduleID] = nowMs + THRESHOLDS.activationRetryMs;
      const errorMsg = String((result && result.errorMsg) || "NO_RESULT");
      const warnKey = `${module.moduleItem && module.moduleItem.typeID}:${errorMsg}`;
      if (!warned.has(warnKey) && deps.log) {
        warned.add(warnKey);
        deps.log.warn(`pilot brain: ${module.kind} type ${module.moduleItem && module.moduleItem.typeID} on hull ${entity.itemID} refused (${errorMsg}); retrying in ${THRESHOLDS.activationRetryMs / 1000} s`);
      }
    }
  }

  return { isPilotBrainHull, ownsPropulsion, ownedModuleIDs, brainModules, beginThink, endThink, tick, standDown, escapeHold };
}

module.exports = {
  KIND,
  THRESHOLDS,
  ESCAPE_END_REASONS,
  ESCAPE_EVENT_TYPES,
  capAllowsPropulsion,
  classifyEffects,
  createPilotBrain,
  decide,
  describeMovement,
  disable,
  enable,
  escapeBlocker,
  escapeDanger,
  escapeMarks,
  escapePoint,
  escapeState,
  getStats,
  isEnabledFor,
  isInDanger,
  isInFight,
  layerFractions,
  listEnabled,
  noteError,
  onEscapeEvent,
  propulsionNeed,
  propulsionWanted,
  recoveryOutcome,
  release,
  resetForTests,
  resolveTankLayer,
  setEscapeDeliveryForTests,
  wantsCapBooster,
  wantsRepair,
};
