"use strict";

// The order vocabulary an NPC understands.
//
// An order used to have no name and no shape. `normalizeManualOrder` spread
// whatever object it was handed straight through, and five separate places in
// npcBehaviorLoop.js re-read the raw order and each decided for itself what it
// meant: one cascade picked the target, another the movement mode, two more the
// weapon and lock permissions, and tickController held two early exits. Adding
// an order kind meant finding all five and agreeing with yourself in each --
// which is why "rep the called target" and "point that one" had nowhere to go.
//
// This module holds the whole vocabulary as a table, one row per kind. A row
// declares its target rule, its movement rule and its lane gates; the loop asks
// once, at the top of a think, and reads a resolved intent instead of the raw
// order. A new kind is a row here, not five edits there.
//
// It is deliberately free of scene, entity and controller: everything below is
// a pure function of the order and the behaviour profile, so the vocabulary can
// be asserted without a runtime. Resolving a target *entity* still belongs to
// the loop, which owns the scene -- but which rule to apply is this table's.

// ---------------------------------------------------------------------------
// Helpers. Local copies rather than a require of the loop: this module is the
// one below it, and a cycle here would be a require cycle through a 5,600-line
// file that constructs the world on import.
// ---------------------------------------------------------------------------

function toFiniteNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const parsed = Math.trunc(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeOrderKindKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

// A goto order's point is a position in space; anything short of three finite
// coordinates is no point at all. An orbit plane normal fits the same shape.
function normalizeOrderPoint(point) {
  if (!point || typeof point !== "object") {
    return null;
  }
  const x = Number(point.x);
  const y = Number(point.y);
  const z = Number(point.z);
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)
    ? { x, y, z }
    : null;
}

function normalizeTriState(value) {
  return value === undefined || value === null ? null : value === true;
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------
//
// Every row answers the same four questions, and nothing outside this file gets
// to answer them differently.
//
//   target        what the order names, and how the loop must judge it
//                   "combat"   a hull to shoot: isValidCombatTarget applies
//                   "movement" a thing in space to fly against; a ship still
//                              has to be a legal combat target
//                   "assist"   a friendly to help; never a combat target
//                   "none"     the order names nothing
//   onMissing     what to do when a named target is not in the scene
//                   "behavior" drop the order and fall back to the profile
//                   "idle"     hold the order and acquire nothing
//   movementMode  the mode this kind implies, before the order's own
//                 `movementMode` field and the profile's default
//   lanes         weapons / hostiles / lock. `null` means "not this kind's
//                 call" -- weapons falls through to the profile's
//                 autoActivateWeapons, hostiles follows whatever weapons
//                 resolved to, lock defaults to on.
//
// The assistance lane is in that triple too, as `assist`, and it is the one
// that answers to nothing else. Remote reps and remote cap are not offensive,
// so no profile flag switches them off: they resolve on unless an order says
// `allowAssist: false` or a row grows an `assist: false` of its own. Reps used
// to ride `weapons`, which meant a hull carrying `autoActivateWeapons: false`
// because it has no guns also refused to run its remote shield booster -- the
// same trap that flag already set for target painters, one lane over.
//
// `standaloneMovement` marks the kinds that fly with no combat target at all.
// Without it a hull that acquires nothing is torn down and sent home, which is
// correct for an attack order whose target died and wrong for a goto.
//
// Two more flags are present only on the rows that set them, because they are
// each true of exactly one or two kinds:
//
//   warpFollows        this kind may chase its target into warp (follow only)
//   commandsEngagement an NPC under this kind may shoot another NPC, because a
//                      server-side operator said so -- a GM command or a hired
//                      escort wing. Autonomous aggro never gets there.
//
// `holdsPosition` is the narrower question the idle path asks: this hull
// acquired nothing, so should it stay where its order put it, or go home? A
// hull told to attack a ship it cannot legally shoot waits; a hull told to hold
// fire does not, because holding fire is a posture and not a destination.

const ORDER_KINDS = Object.freeze({
  attack: {
    kind: "attack",
    aliases: ["attack"],
    target: "combat",
    onMissing: "behavior",
    movementMode: null,
    standaloneMovement: false,
    holdsPosition: true,
    commandsEngagement: true,
    earlyExit: null,
    lanes: { weapons: null, hostiles: null, lock: true },
  },
  orbit: {
    kind: "orbit",
    aliases: ["orbit"],
    target: "movement",
    onMissing: "idle",
    movementMode: "orbit",
    standaloneMovement: false,
    holdsPosition: true,
    earlyExit: null,
    lanes: { weapons: false, hostiles: false, lock: false },
  },
  follow: {
    kind: "follow",
    aliases: ["follow"],
    target: "movement",
    onMissing: "idle",
    movementMode: "follow",
    standaloneMovement: false,
    holdsPosition: true,
    // The one order in the game that lets an NPC warp after a player.
    warpFollows: true,
    earlyExit: null,
    lanes: { weapons: false, hostiles: false, lock: false },
  },
  // Fly to a place. Until this row existed "goto" was a movement *mode* that
  // only worked bolted to an attack order -- the battle line's hulls fly `goto`
  // their station while their guns stay on the called target. A goto on its own
  // now means what it says, and is the one kind that moves without a target.
  goto: {
    kind: "goto",
    aliases: ["goto", "moveto", "warpto"],
    target: "none",
    onMissing: "idle",
    movementMode: "goto",
    standaloneMovement: true,
    holdsPosition: true,
    earlyExit: null,
    lanes: { weapons: false, hostiles: false, lock: false },
  },
  holdFire: {
    kind: "holdFire",
    aliases: ["holdfire", "ceasefire"],
    target: "combat",
    onMissing: "behavior",
    movementMode: null,
    standaloneMovement: false,
    holdsPosition: false,
    earlyExit: null,
    lanes: { weapons: false, hostiles: false, lock: true },
  },
  stop: {
    kind: "stop",
    aliases: ["stop", "halt"],
    target: "none",
    onMissing: "idle",
    movementMode: null,
    standaloneMovement: false,
    holdsPosition: false,
    earlyExit: "stop",
    lanes: { weapons: null, hostiles: null, lock: false },
  },
  returnHome: {
    kind: "returnHome",
    aliases: ["returnhome", "gohome"],
    target: "none",
    onMissing: "idle",
    movementMode: null,
    standaloneMovement: false,
    holdsPosition: false,
    earlyExit: "returnHome",
    lanes: { weapons: null, hostiles: null, lock: false },
  },
  // 261108.1: leave the grid by warp, one grid bubble box away from awayFromPosition (or
  // straight ahead), and be removed once landed (npcBehaviorLoop.syncNpcWarpOff). Career
  // friends and the AIR fleet battle's transport.
  warpOff: {
    kind: "warpOff",
    aliases: ["warpoff"],
    target: "none",
    onMissing: "idle",
    movementMode: null,
    standaloneMovement: false,
    holdsPosition: false,
    earlyExit: "warpOff",
    lanes: { weapons: false, hostiles: false, lock: false },
  },
  // 261108.1: turn toward `direction` and speed up along it, as a pilot aligning for a warp
  // (npcBehaviorLoop.syncNpcAlign; the AIR rescue fleet). Ends itself once the NPC has warped.
  align: {
    kind: "align",
    aliases: ["align"],
    target: "none",
    onMissing: "idle",
    movementMode: null,
    standaloneMovement: false,
    holdsPosition: false,
    earlyExit: "align",
    lanes: { weapons: false, hostiles: false, lock: false },
  },
  // 261115.2: a scripted NPC (the AIR tutorial's scene ships) is moved, targeted and fitted by
  // its scene alone (dungeonUniverseSiteService issues it); tickControllerBehavior leaves it as
  // it is and resolveDesiredTarget names nothing. It keeps whatever target the scene gave it.
  scripted: {
    kind: "scripted",
    aliases: ["scripted"],
    target: "none",
    onMissing: "idle",
    movementMode: null,
    standaloneMovement: false,
    holdsPosition: true,
    earlyExit: null,
    lanes: { weapons: false, hostiles: false, lock: false },
  },
  // Rep a named friendly. The engine has had an assistance lane for as long as
  // it has had logistics hulls, but nothing could point it: it picked the
  // nearest friendly in need and the order never reached it. This row names one
  // and the lane prefers it while it still needs the help.
  repair: {
    kind: "repair",
    aliases: ["repair", "rep", "logi", "assist"],
    target: "assist",
    onMissing: "idle",
    movementMode: "follow",
    standaloneMovement: true,
    holdsPosition: true,
    earlyExit: null,
    lanes: { weapons: false, hostiles: false, lock: false },
  },
  // Hold a named hull down without shooting it. Guns off, EWAR on -- the one
  // combination the old vocabulary could not express, because a single
  // `allowWeapons` gated the offensive lane and the hostile lane together.
  tackle: {
    kind: "tackle",
    aliases: ["tackle", "point", "scram", "web"],
    target: "combat",
    onMissing: "behavior",
    movementMode: null,
    standaloneMovement: false,
    holdsPosition: true,
    commandsEngagement: true,
    earlyExit: null,
    lanes: { weapons: false, hostiles: true, lock: true },
  },
});

// Orders that clear whatever is standing rather than replacing it.
const RESUME_ALIASES = Object.freeze(["resume", "resumebehavior", "clear", "none"]);

const ALIAS_TO_KIND = (() => {
  const table = new Map();
  for (const row of Object.values(ORDER_KINDS)) {
    for (const alias of row.aliases) {
      table.set(alias, row.kind);
    }
  }
  return table;
})();

const ORDER_KIND_LIST = Object.freeze(Object.keys(ORDER_KINDS));

/** The kind an order names, or null if it names none this engine knows. */
function resolveOrderKind(type) {
  return ALIAS_TO_KIND.get(normalizeOrderKindKey(type)) || null;
}

/** True when the order means "forget the standing order", not "do this". */
function isResumeOrder(type) {
  return RESUME_ALIASES.includes(normalizeOrderKindKey(type));
}

function rowFor(kind) {
  return ORDER_KINDS[kind] || null;
}

/** May a hull under this order chase what it is following into warp? */
function orderWarpFollows(order) {
  const row = order ? rowFor(order.type) : null;
  return Boolean(row && row.warpFollows);
}

/**
 * Does this order make an NPC-on-NPC shot legal?
 *
 * Both hulls being NPC-class normally settles it: they do not shoot each other
 * unless a mutual handshake says they may, and a hired escort and an arbitrary
 * rat can never have one. An ordered engagement came from an operator, so it
 * outranks the handshake.
 */
function orderCommandsEngagement(order) {
  const row = order ? rowFor(order.type) : null;
  return Boolean(row && row.commandsEngagement);
}

// ---------------------------------------------------------------------------
// Normalizing
// ---------------------------------------------------------------------------

/**
 * An order as the engine holds it: a closed set of fields, every one of them
 * already the type the loop expects.
 *
 * The shape is closed on purpose. It used to be `{ ...order }` with a handful
 * of fields corrected on top, so any caller could put anything on a controller
 * and any future reader could start depending on it without a declaration
 * anywhere. Adding a field to an order now means adding it here.
 *
 * Returns null for no order, for a resume, and for a kind this engine does not
 * have a row for -- all three of which mean "no standing order".
 */
function normalizeOrder(order) {
  if (!order || typeof order !== "object") {
    return null;
  }
  const kind = resolveOrderKind(order.type);
  if (!kind) {
    return null;
  }

  return {
    type: kind,
    targetID: toPositiveInt(order.targetID, 0),
    // Who to help. Separate from targetID because a logi hull under fire can be
    // told to rep one ship while its own lane still judges hostility by another.
    assistTargetID: toPositiveInt(order.assistTargetID, 0),
    movementMode: String(order.movementMode || "").trim().toLowerCase() || null,
    gotoPoint: normalizeOrderPoint(order.gotoPoint),
    // Orbit in an assigned plane rather than the itemID-derived one.
    orbitPlaneNormal: normalizeOrderPoint(order.orbitPlaneNormal),
    orbitDirection: Math.sign(toFiniteNumber(order.orbitDirection, 0)),
    orbitDistanceMeters: Math.max(0, toFiniteNumber(order.orbitDistanceMeters, 0)),
    followRangeMeters: Math.max(0, toFiniteNumber(order.followRangeMeters, 0)),
    // Fly relative to one entity while shooting another.
    movementAnchorID: toPositiveInt(order.movementAnchorID, 0),
    movementAnchorRangeMeters: Math.max(
      0,
      toFiniteNumber(order.movementAnchorRangeMeters, 0),
    ),
    warpFollowRangeMeters: Math.max(
      0,
      toFiniteNumber(order.warpFollowRangeMeters, 0),
    ),
    // Where a warp-follow lands relative to its target: this far off, on the side the hull comes from (0: right beside it, as always).
    warpArrivalRangeMeters: Math.max(
      0,
      toFiniteNumber(order.warpArrivalRangeMeters, 0),
    ),
    allowWeapons: normalizeTriState(order.allowWeapons),
    // The gate that used to be spelled `allowWeapons` for EWAR too. Left null
    // by every existing caller, which is what keeps them behaving as before.
    allowHostiles: normalizeTriState(order.allowHostiles),
    // "Do not rep anyone", for the caller that means it. No caller does yet.
    allowAssist: normalizeTriState(order.allowAssist),
    keepLock: normalizeTriState(order.keepLock),
    allowPodKill: normalizeTriState(order.allowPodKill),
    // Fly this order as the wing's tackler (true) or as an ordinary hull even
    // though the wing named it its tackler (false). Null: the wing decides.
    tackle: normalizeTriState(order.tackle),
    // 261108.1 fields. afterWarp: wait while this hull or its target is still in warp (the AIR
    // fleet battle; 261115.2 removed that battle and its wait, so nothing reads it). awayFromPosition: where a warpOff leaves from. direction: an align's heading.
    afterWarp: order.afterWarp === true,
    awayFromPosition: normalizeOrderPoint(order.awayFromPosition),
    direction: normalizeOrderPoint(order.direction),
  };
}

// ---------------------------------------------------------------------------
// Resolving
// ---------------------------------------------------------------------------

function resolveMovement(order, row, behaviorProfile = {}) {
  const orderMode = order && order.movementMode ? order.movementMode : null;
  const kindMode = row && row.movementMode ? row.movementMode : null;
  // combat-w1 H-posture: an attack order means "fight". A hull a bystander promotion left on "flee" (npcEngagementPolicy)
  // would otherwise fly away from the target it was ordered to engage; the profile's flee is only its default.
  const profileMode = !orderMode && !kindMode && row && row.kind === "attack" &&
    String(behaviorProfile.movementMode || "").trim().toLowerCase() === "flee" ? "orbit" : behaviorProfile.movementMode;
  return {
    movementMode: String(
      orderMode || kindMode || profileMode || "orbit",
    ).trim().toLowerCase(),
    // Only an order can say "fly to a point"; profiles never carry one.
    gotoPoint: (order && order.gotoPoint) || null,
    orbitPlaneNormal: (order && order.orbitPlaneNormal) || null,
    orbitDirection: Math.sign(toFiniteNumber(order && order.orbitDirection, 0)),
    orbitDistanceMeters: Math.max(
      0,
      toFiniteNumber(
        order && order.orbitDistanceMeters > 0
          ? order.orbitDistanceMeters
          : behaviorProfile.orbitDistanceMeters,
        0,
      ),
    ),
    followRangeMeters: Math.max(
      0,
      toFiniteNumber(
        order && order.followRangeMeters > 0
          ? order.followRangeMeters
          : behaviorProfile.followRangeMeters,
        0,
      ),
    ),
  };
}

function resolveLanes(order, row, behaviorProfile = {}) {
  const rowLanes = (row && row.lanes) || {
    weapons: null,
    hostiles: null,
    assist: null,
    lock: null,
  };

  const weapons =
    order && order.allowWeapons !== null
      ? order.allowWeapons === true
      : rowLanes.weapons !== null
        ? rowLanes.weapons === true
        : behaviorProfile.autoActivateWeapons !== false;

  // Hostiles follow weapons unless the kind or the order splits them. That
  // default is what every order written before tackle existed assumed.
  const hostiles =
    order && order.allowHostiles !== null
      ? order.allowHostiles === true
      : rowLanes.hostiles !== null
        ? rowLanes.hostiles === true
        : weapons;

  // Reps answer to the order and to nothing else. No row sets `assist` today,
  // which is the point: every kind reps, including `holdFire`, because holding
  // fire is a decision about guns.
  const assist =
    order && order.allowAssist !== null
      ? order.allowAssist === true
      : rowLanes.assist === null || rowLanes.assist === undefined
        ? true
        : rowLanes.assist === true;

  const lock =
    !order
      ? true
      : order.keepLock !== null
        ? order.keepLock === true
        : rowLanes.lock === true;

  return { weapons, hostiles, assist, lock };
}

/**
 * One think's worth of order, resolved.
 *
 * `tickController` calls this once and reads the result; nothing below it
 * re-interprets `controller.manualOrder`. Target *entity* resolution still
 * happens in the loop against the scene, but `targetRule` and `onMissing` say
 * which rule to apply, so that cascade is a lookup rather than a chain of
 * type comparisons.
 */
function resolveOrderIntent(order, behaviorProfile = {}) {
  const row = order ? rowFor(order.type) : null;
  return {
    kind: row ? row.kind : null,
    order: order || null,
    targetID: order ? order.targetID : 0,
    assistTargetID: order ? order.assistTargetID : 0,
    targetRule: row ? row.target : "none",
    onMissing: row ? row.onMissing : "idle",
    standaloneMovement: Boolean(row && row.standaloneMovement),
    holdsPosition: Boolean(row && row.holdsPosition),
    earlyExit: row ? row.earlyExit : null,
    movement: resolveMovement(order, row, behaviorProfile),
    lanes: resolveLanes(order, row, behaviorProfile),
    allowPodKill:
      order && order.allowPodKill !== null
        ? order.allowPodKill === true
        : behaviorProfile.allowPodKill === true,
  };
}

/**
 * True when the order names a thing in space it wants this hull pointed at --
 * the test the idle path uses to decide whether a hull that acquired nothing
 * should stop where it is or be sent home.
 */
function namesLiveSubject(intent) {
  if (!intent || !intent.kind) {
    return false;
  }
  if (intent.targetRule === "assist") {
    return intent.assistTargetID > 0;
  }
  if (intent.targetRule === "none") {
    return intent.kind === "goto" && Boolean(intent.movement.gotoPoint);
  }
  return intent.targetID > 0;
}

module.exports = {
  ORDER_KINDS,
  ORDER_KIND_LIST,
  normalizeOrder,
  resolveOrderKind,
  resolveOrderIntent,
  isResumeOrder,
  namesLiveSubject,
  orderWarpFollows,
  orderCommandsEngagement,
  __testing: {
    normalizeOrderPoint,
    resolveMovement,
    resolveLanes,
  },
};
