"use strict";

// The FC fleet: a fleet that flies like a fleet because one ship is the fleet.
//
// The brain's wings fight as ten individuals with the same orders. This is the
// other doctrine: one hull is the fleet commander, fitted with nothing but
// tank, and every other hull is the same ship with the same fit, anchored on
// the commander. What that buys on grid:
//
//   1  the FC hull is the max-tank fit,        allianceWarDoctrineCatalog.js
//      guns traded for tank and one mid for
//      a target painter
//   2  the line forms up on the FC              idleAnchorOrbit on anchorID
//   3  the FC flies as its slowest member      maxVelocity scaled per tick,
//      and crawls while stragglers close
//   4  formed up, each role flies its own      snipers hold slots in the main
//      geometry against a fixed address --     battle line, brawlers take their
//      never against where the enemy is now    wing's banded orbit, the FC takes
//                                              a flagship slot behind
//   5  the line shoots one called target,      the supervisor picks it; enemy
//      never the enemy FC until it is last     snipers first, then brawlers,
//                                              enemy FC last
//   5b the FC paints the target it called      one Target Painter II, lit on
//                                              the line's primary while the
//                                              fleet is engaged
//   6  the fleet's range is what its guns      read off a live line hull's
//      actually reach, not a declared number   own fitted weapons
//   7  every hull burns a 500MN microwarpdrive chase propulsion, on the
//      to form up and to reach its station     reposition distances
//
// Requirement four is the shape of the thing, and it is the second version of
// it. The first said "only the FC manoeuvres" and anchored every other hull on
// the commander with keep-at-range. That reads as a ball, and worse, it makes
// every hull's station a function of where an enemy hull is this second while
// the enemy runs the same function against us -- two fleets chasing each
// other, with the arrival fan, the midline staging and the prop-mod coast all
// corrections to that loop rather than removals of it.
//
// So the geometry moved out to the roles. Snipers stand in a line whose
// address is half the fighting range back from the midpoint between the two
// fleets: a symmetric function of two centroids, computed once, that both
// supervisors reach without coordinating. Nothing in the fighting postures
// holds station on the commander any more -- fleetBattleLine.js and
// fleetBrawlerWings.js own the geometry, and the fleet movement spec on the
// roadmap is the design authority for it.
//
// Every brawler takes its wing's banded orbit, whatever it weighs. Heavy hulls
// spent one revision flying a "van" instead -- a second, much shorter battle
// line in front of the main one -- because eight Abaddons ordered to orbit one
// Raven flew down a single wire, arrived nose-on and ground there. That turned
// out to be two fixable things rather than a reason for a formation: the engine
// closes in a straight line, which the fanned approach below already solves,
// and a battleship on a 500MN drive arrived still boosted with a turning circle
// several times the orbit it had been told to fly. `repositionPropRanges` cuts
// the drive on the hull's own stopping distance now, so a heavy brawler coasts
// into its orbit rather than ploughing through it, and the van is gone.
//
// Fleets exist here only through LU-Monitor's test button, which stages
// both alliances' FC fleets on the observer's grid and lets them fight. They
// are not fleet records: no cap, cooldown or ledger moves for them, and the
// war in Otosela and Uemon carries on around them. There is no virtual mode
// -- an FC fleet is an on-grid demonstration, and clearing the duel is how it
// ends. One duel at a time; the next press clears the last one first.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));

const battleLine = require(path.join(__dirname, "fleetBattleLine"));
const catalog = require(path.join(__dirname, "allianceCatalog"));
const combat = require(path.join(__dirname, "allianceCombat"));
const doctrine = require(path.join(__dirname, "fleetMovementDoctrine"));
const fleets = require(path.join(__dirname, "allianceFleets"));
const fleetRoster = require(path.join(__dirname, "fleetRoster"));
const leadership = require(path.join(__dirname, "fleetLeadership"));
const logiTargeting = require(path.join(__dirname, "fleetLogiTargeting"));
const tackleClaims = require(path.join(__dirname, "fleetTackleClaims"));
const targetValue = require(path.join(__dirname, "fleetTargetValue"));
const telemetry = require(path.join(__dirname, "fleetTelemetry"));
const wings = require(path.join(__dirname, "fleetBrawlerWings"));

const getFleetIntent = (...args) => engine.allianceWarDoctrineCatalog.getFleetIntent(...args);
const state = require(path.join(__dirname, "allianceState"));
const log = require(path.join(__dirname, "../../utils/logger"));

function getNpcService() {
  return engine.npcService;
}

// Lazily, like the service above: this file is required by the unit tests with
// a stubbed world, and the behaviour loop's require graph reaches the runtime.
function getOrbitBandThresholds(orbitDistanceMeters) {
  const resolveOrbitBandThresholds = (...args) => engine.npcBehaviorLoop.resolveOrbitBandThresholds(...args);
  return resolveOrbitBandThresholds(orbitDistanceMeters);
}

const OPERATOR_KIND = "allianceAi";

// One commander and five of the line a side by default; LU-Monitor can ask
// for as many of the line as it likes.
const FC_FLEET_LINE_SIZE = 5;

// The supervisor's pulse. Faster than the brain's five seconds because it is
// steering a fight, slower than the 100 ms space tick because everything it
// decides is measured in ship-lengths, not metres.
const FC_TICK_MS = 1_500;

// "Keep at range 100" on the commander. The engine flies it as an orbit,
// which reads the same from a grid away.
const ANCHOR_RANGE_METERS = 100;

// The line's afterburner hysteresis while anchoring: light it beyond 15 km
// from the FC, kill it inside 4 km and coast the rest of the way in.
const ANCHOR_PROP_ACTIVATE_METERS = 15_000;
const ANCHOR_PROP_DEACTIVATE_METERS = 4_000;

// A member inside this range of the FC counts as in tow. Wide on purpose --
// requirement seven says move like a fleet, not hold a parade formation.
const TOW_RANGE_METERS = 18_000;

// A fleet whose worst straggler is out past this mid-fight breaks off and
// re-forms on the FC before re-engaging.
const REGROUP_RANGE_METERS = 45_000;

// One straggler must not keep the whole fleet out of the fight forever.
const FORMING_TIMEOUT_MS = 90_000;

// A line's own address is laid once, when the fleet first has an enemy to
// fight, and never recomputed against a moving enemy -- that recomputation is
// the feedback loop the header describes. The one thing that re-lays it is a
// line with nothing in reach for this long, so a fleet whose opposite number
// died or left does not sit forever at an address that stopped meaning
// anything.
const LINE_RELAY_IDLE_MS = 15_000;

// How far a hull's slot must move before it is worth a fresh order.
//
// This was 500 m, which is most of a battleship-length past the point where the
// line stops looking like a line: the slot slides along the cruise axis at tens
// of metres a second, so a hull flew its goto, stopped dead, and stood still
// for the eight seconds it took the slot to earn a new order. Eight hulls doing
// that out of step is the ragged line. At 50 m a cruising slot earns a fresh
// order roughly every pass and the hull creeps after it instead, which is what
// a line under sail is supposed to look like. The cost is one order object per
// hull per 1.5 s -- the behaviour overrides, which are the expensive write, are
// still only touched on a posture change or a lapse.
const LINE_REPOST_DEADBAND_METERS = 50;

// Where the commander sits: behind the line's own last rank, out of the way
// and still on grid to be shot last.
const FC_FLAGSHIP_DEPTH_METERS = 6_000;

// While anyone is out of tow the FC crawls at this fraction of its speed so
// the line catches up; at full tow it flies at the slowest member's pace.
const FC_CATCHUP_SPEED_FACTOR = 0.15;

// The duel's geometry around the observer: fleets start 10 km apart by default,
// offset sideways so the button does not put the fight on top of the ship
// pressing it. Each fleet spawns as one tight cluster -- the FC on its side's
// centre and the line on a ring around it, everyone within a kilometre -- so the
// form-up is a shuffle into anchor range rather than a 20 km burn.
//
// The separation is what LU-Monitor's "Sides apart" box sets. Bounded
// rather than free: under half a kilometre the two fleets spawn inside each
// other, and past 200 km they are outside the aggression range the postures
// declare and neither side would ever call a target.
const DUEL_SEPARATION_METERS = 10_000;
const MIN_DUEL_SEPARATION_METERS = 500;
const MAX_DUEL_SEPARATION_METERS = 200_000;
const OBSERVER_STANDOFF_METERS = 15_000;
const LINE_CLUSTER_RADIUS_METERS = 400;

// How much of its own optimal a fleet fights at. Inside optimal rather than on
// the edge of it, so a hull that drifts a few hundred metres wide of station is
// still doing full damage rather than falling into falloff.
const ENGAGEMENT_OPTIMAL_FRACTION = 0.8;

// Bounds on the derived range, and what to use when there is nothing to derive
// from -- a line with no live hull left, or a tree with no static weapon data.
//
// The cap used to be 30 km, which is also SNIPER_RANGE_THRESHOLD_METERS -- the
// number that *makes* a hull a sniper. Every sniper fleet in the tree was
// therefore pinned at the cap: a 90 km rail fleet fought at 30 km and read as
// a brawler fleet with a longer form-up. The battle line cannot exist under
// that, so the cap is now past any authored doctrine's reach and only catches
// nonsense.
const MIN_ENGAGEMENT_RANGE_METERS = 500;
const MAX_ENGAGEMENT_RANGE_METERS = 150_000;
const DEFAULT_ENGAGEMENT_RANGE_METERS = 8_000;

// Form-up spacing. Hulls waiting on their commander all hold the same
// keep-at-range on it, converge on one shell and spend the wait shouldering
// each other off it. So the first hull of the line holds the base anchor range
// and every hull after it holds a step further out: 100, 120, 140, and so on.
// The step is what LU-Monitor's "Ship spacing" box sets; zero puts the
// whole line back on one sphere.
//
// This governs the form-up and the idle drift between calls only. Fighting
// stations are slots in the battle line, which is a formation the commander is
// not the centre of and a scalar keep-at-range cannot describe.
const FORMATION_RANGE_STEP_METERS = 20;
const MAX_FORMATION_RANGE_STEP_METERS = 5_000;

// Closing on a target directly: the commander does it for the whole fleet, and
// a line hull does it once its commander is dead and there is no formation left
// to hold. Margins over the engagement range, not absolutes, so every doctrine
// gets the same behaviour at its own range.
//
// A prop mod is for getting into position and nothing else, so the drive has to
// be out well before the hull arrives -- the last leg is coasted, and the ship
// settles into its orbit at hull speed.
//
// The old numbers were light at range + 10 km, cut at range + 2.5 km. That is a
// 7.5 km band, and two fleets closing on microwarpdrives ate it in about two
// seconds while their controllers were thinking once a second. Both commanders
// therefore arrived still boosted, at a speed whose turning circle was several
// times the orbit they had been told to fly, so each flew straight through the
// other and out the far side, opened the range back past the activate threshold
// and relit. That is the joust; at blaster optimals the pass goes through zero
// and reads as a head-on collision rather than a fly-by.
const REPOSITION_PROP_ACTIVATE_MARGIN_METERS = 20_000;
const REPOSITION_PROP_DEACTIVATE_MARGIN_METERS = 8_000;

// ...and a fixed cut cannot be right for every hull, because a battleship on a
// 500MN drive carries far more of the remaining gap after the drive goes out
// than a frigate on a 5MN one. So the cut is whichever is larger: the floor
// above, or this many seconds of the hull's own boosted pace.
const REPOSITION_COAST_SECONDS = 6;

// How far a hull's prop-mod cut must move before rewriting its overrides is
// worth the churn -- setBehaviorOverrides replaces the object wholesale. Used by
// the commander's resync and by every other hull's, which move for the same
// reason: the first orders go out before any drive is lit.
const PROP_RANGE_RESYNC_EPSILON_METERS = 500;

// A decided duel stays on grid this long -- the winners anchor back up on
// their commander, which is its own small demonstration -- then leaves.
const WRAPUP_MS = 60_000;

// Two postures, not three. The advancing posture existed to fan a fleet across
// the gap before it engaged; a battle line slot is an absolute point, so
// crossing the gap *is* flying to your station and there is nothing left for a
// separate phase to do.
const PHASE = Object.freeze({
  FORMING: "forming",
  ENGAGED: "engaged",
});

// The mixed-doctrine duel: Amarr against Caldari, and **one fleet per class and
// role** on each side rather than one fleet per side. Ask for battleship snipers,
// battleship brawlers, cruiser snipers and cruiser brawlers and you get four
// fleets a side, each with its own commander of its own class.
//
// One fleet per side was the first shape and it could not answer any of the
// questions a supervisor asks a fleet. A battleship rail line fights at 76 km
// and a cruiser blaster pack at 10; one battle line laid at one separation
// serves neither, one cruise speed drags the light hulls down to the heavy ones,
// and one called target is out of reach of half the fleet. Split per class and
// role, every one of those numbers is read off hulls that agree with each other.
//
// The two sides are not the POC's alliances -- the war is Caldari against
// Gallente, and this is a staged demonstration of mixed-range fleets -- so they
// carry no registry ownership, just two distinct combat-team keys and readable
// tickers. The Caldari commanders reuse the alliance FC hulls; the Amarr ones
// are authored in allianceWarDoctrineCatalog.js.
const MIXED_SIDES = Object.freeze([
  Object.freeze({
    key: "mixed_amarr",
    definition: Object.freeze({ allianceTicker: "AMRR", allianceName: "Amarr" }),
    corporationID: 0,
    allianceID: 0,
    composition: Object.freeze({
      [catalog.SHIP_CLASS.FRIGATE]: Object.freeze({
        fc: "alliance_war_mixed_amarr_fri_fc",
        tackle: "alliance_war_mixed_amarr_fri_tackle",
      }),
      [catalog.SHIP_CLASS.BATTLESHIP]: Object.freeze({
        fc: "alliance_war_mixed_amarr_bs_fc",
        sniper: "alliance_war_mixed_amarr_bs_sniper",
        brawler: "alliance_war_mixed_amarr_bs_brawler",
      }),
      [catalog.SHIP_CLASS.CRUISER]: Object.freeze({
        fc: "alliance_war_mixed_amarr_cru_fc",
        sniper: "alliance_war_mixed_amarr_cru_sniper",
        brawler: "alliance_war_mixed_amarr_cru_brawler",
        logi: "alliance_war_mixed_amarr_cru_logi",
      }),
    }),
  }),
  Object.freeze({
    key: "mixed_caldari",
    definition: Object.freeze({ allianceTicker: "CLDR", allianceName: "Caldari" }),
    corporationID: 0,
    allianceID: 0,
    composition: Object.freeze({
      [catalog.SHIP_CLASS.FRIGATE]: Object.freeze({
        fc: "alliance_war_fc_merlin",
        tackle: "alliance_war_mixed_caldari_fri_tackle",
      }),
      [catalog.SHIP_CLASS.BATTLESHIP]: Object.freeze({
        fc: "alliance_war_fc_rokh",
        sniper: "alliance_war_mixed_caldari_bs_sniper",
        brawler: "alliance_war_mixed_caldari_bs_brawler",
      }),
      [catalog.SHIP_CLASS.CRUISER]: Object.freeze({
        fc: "alliance_war_fc_moa",
        sniper: "alliance_war_mixed_caldari_cru_sniper",
        brawler: "alliance_war_mixed_caldari_cru_brawler",
        logi: "alliance_war_mixed_caldari_cru_logi",
      }),
    }),
  }),
]);

function mixedComposition(side, shipClass) {
  return (side && side.composition && side.composition[shipClass]) || null;
}

// The order of battle a side can be built from. Both orderings are load-bearing.
//
// Snipers before brawlers, because the engagement range the supervisor reads off
// the line is measured from the first hull it can read, and the whole point of
// the doctrine is snipers holding range while brawlers close -- a brawler
// measured first drags the back line in with it.
//
// Heaviest class first, because the commander flies the biggest hull the side
// brought: a battleship line anchored on a cruiser would out-tank its own FC.
//
// Effort 2 adds logi and tackle to the roles and frigates to the classes. The
// order stays back-to-front: line first, then the hulls that leave it. A
// tackle fleet staged in the middle of its side's lane would be flying through
// its own battle line on the way out.
const MIXED_ROLES = Object.freeze(["sniper", "logi", "brawler", "tackle"]);
const MIXED_CLASSES = Object.freeze([
  catalog.SHIP_CLASS.BATTLESHIP,
  catalog.SHIP_CLASS.CRUISER,
  catalog.SHIP_CLASS.FRIGATE,
]);
const MIXED_CLASS_LABEL = Object.freeze({
  [catalog.SHIP_CLASS.BATTLESHIP]: "Battleship",
  [catalog.SHIP_CLASS.CRUISER]: "Cruiser",
  [catalog.SHIP_CLASS.FRIGATE]: "Frigate",
});
const MIXED_ROLE_LABEL = Object.freeze({
  sniper: "Snipers",
  brawler: "Brawlers",
  logi: "Logi",
  tackle: "Tackle",
});

// One side can ask for this many hulls and no more. The panel clamps too, but
// the route is reachable without it, and a mistyped count is a stalled tick.
const MAX_MIXED_HULLS_PER_SIDE = 120;

/**
 * Turn one side's requested counts into the batches the spawner will fly.
 *
 * `order` is `{ battleship: { sniper, brawler }, cruiser: { sniper, brawler } }`
 * in any state of completeness. Unknown classes and roles are dropped, counts
 * are floored at zero, and the running total is capped at
 * MAX_MIXED_HULLS_PER_SIDE, so the batches are always something the engine can
 * actually put on grid. The cap counts line hulls only -- each batch also brings
 * a commander, so a side at the cap puts a handful of hulls more than that on
 * grid.
 */
function mixedBatchPlan(order) {
  const batches = [];
  let total = 0;
  for (const role of MIXED_ROLES) {
    for (const shipClass of MIXED_CLASSES) {
      const asked = (order && order[shipClass]) || {};
      const amount = Math.min(
        Math.max(0, Math.trunc(Number(asked[role]) || 0)),
        MAX_MIXED_HULLS_PER_SIDE - total,
      );
      if (amount <= 0) continue;
      batches.push({ shipClass, role, amount });
      total += amount;
    }
  }
  // No `commanderClass`: there is no single commander for a side any more. Each
  // batch becomes its own fleet with a commander of its own class, so the
  // question "which hull does the FC fly" is answered per fleet by
  // `spawnMixedFleet` and not once per side here.
  return { batches, total };
}

// The old symmetric request -- one class, one count a side, split half snipers
// and half brawlers -- expressed as an order of battle. /mixedduel is reachable
// without the panel in front of it and callers still send this shape.
function symmetricMixedOrder(lineHulls, shipClass) {
  const snipers = Math.ceil(lineHulls / 2);
  return { [shipClass]: { sniper: snipers, brawler: Math.max(0, lineHulls - snipers) } };
}

// What one side brought, in words: "5 battleship snipers, 10 cruiser brawlers".
function describeBatches(batches) {
  return batches
    .map((batch) => `${batch.amount} ${MIXED_CLASS_LABEL[batch.shipClass].toLowerCase()} ` +
      `${MIXED_ROLE_LABEL[batch.role].toLowerCase()}`)
    .join(", ");
}

let liveDuel = null;
let tickHandle = null;
let ticking = false;

// Scene access, injectable so the unit tests can drive the supervisor
// against a fake grid the way allianceSkirmish's tests stub npcService.
let resolveScene = (systemID) => fleets.getScene(systemID);

function distanceBetween(a, b) {
  if (!a || !b) return Infinity;
  const dx = (Number(a.x) || 0) - (Number(b.x) || 0);
  const dy = (Number(a.y) || 0) - (Number(b.y) || 0);
  const dz = (Number(a.z) || 0) - (Number(b.z) || 0);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function getEntity(scene, entityID) {
  if (!scene || typeof scene.getEntityByID !== "function") return null;
  return scene.getEntityByID(Number(entityID) || 0) || null;
}

// ---------------------------------------------------------------------------
// How far this fleet can actually shoot
// ---------------------------------------------------------------------------

// This used to be a table of hand-written ranges, one per alliance per hull
// class, and the numbers did not match the fits they were meant to describe.
// Void L on a Neutron Blaster Cannon II reaches 10.4 km all in -- 5.4 km of
// optimal and 5 km of falloff -- while the Caldari battleship line was told to
// hold 12 km. So a Gallente fleet spent the whole fight parked a few hundred
// metres outside its own maximum range, locked on, guns loaded, unable to fire
// a shot that could land. The same gap sat in every class below dreadnought,
// because a rail fleet's declared standoff was always longer than a blaster
// fleet's entire reach.
//
// A declared number cannot drift from a fit it is never checked against, so
// stop declaring it. `buildNpcWeaponModuleSnapshot` resolves what a specific
// hull's specific gun does with the charge in it and the skills of the pilot
// flying it, which is why this reads a live hull off the grid rather than the
// authored module list.
// Injectable for the same reason the scene resolver is: the unit tests drive
// this against a fake grid whose hulls have no fitted modules to read.
let resolveEquipment = () => engine.npcEquipment;

// The shortest-ranged weapon on a line hull. Shortest rather than longest: the
// fleet's station has to be somewhere every gun on the hull can reach, and a
// fit whose guns disagree should fight at the range of the ones that would
// otherwise be idle.
//
// Taken across `entityIDs` -- the fleet's snipers, when the roster knows which
// they are -- and reduced by the median, so one odd fit in a mixed line does
// not set the line's address. It used to be the first hull with readable guns
// and rely on snipers spawning first, which made spawn order load-bearing.
function measureLineWeaponRange(scene, fleet, entityIDs = null) {
  let equipment = null;
  try {
    equipment = resolveEquipment();
  } catch (_error) {
    // No NPC equipment module reachable -- nothing to measure against.
    return { optimalMeters: 0, reachMeters: 0 };
  }

  const measured = [];
  for (const entityID of entityIDs || liveMemberIDs(scene, fleet)) {
    const entity = getEntity(scene, entityID);
    if (!entity) continue;

    let optimalMeters = 0;
    let reachMeters = 0;
    try {
      for (const moduleItem of equipment.getNpcWeaponModules(entity) || []) {
        const snapshot = equipment.buildNpcWeaponModuleSnapshot(entity, moduleItem);
        const reach = Math.max(
          0,
          Number(equipment.estimateNpcWeaponEffectiveRange(entity, moduleItem)) || 0,
        );
        if (reach <= 0) continue;
        // Missiles carry no optimal, only a flight range, so their reach is
        // the only number there is to fight at.
        const optimal = Math.max(0, Number(snapshot && snapshot.optimalRange) || 0) || reach;
        if (optimalMeters === 0 || optimal < optimalMeters) optimalMeters = optimal;
        if (reachMeters === 0 || reach < reachMeters) reachMeters = reach;
      }
    } catch (_error) {
      // A hull the equipment layer cannot read is one to skip, not one to
      // fail the duel over.
      continue;
    }
    if (optimalMeters > 0) measured.push({ optimalMeters, reachMeters });
  }
  if (measured.length <= 0) return { optimalMeters: 0, reachMeters: 0 };
  measured.sort((left, right) => left.optimalMeters - right.optimalMeters);
  return measured[Math.floor(measured.length / 2)];
}

// The range this fleet's own doctrines asked for, if any did.
//
// Read off the hulls that hold the line, because that is whose range it is.
// A fleet whose doctrines disagree takes the shortest of them -- the same rule
// the separation between two fleets already follows, and for the same reason:
// the number has to be one every hull in the formation can shoot at.
function authoredEngagementRangeMeters(fleet, members) {
  const npcService = getNpcService();
  const authored = (members.length > 0 ? members : fleet.memberEntityIDs)
    .map((entityID) => Number(
      memberBehaviorProfile(npcService.getControllerByEntityID(entityID)).engagementRangeMeters,
    ) || 0)
    .filter((meters) => meters > 0);
  return authored.length > 0 ? Math.min(...authored) : 0;
}

// What the fleet's line holds against whatever it is shooting. Measured once
// and kept: a line's address should not move because a hull died.
//
// Read off the snipers when the roster knows which they are, and off the whole
// fleet before that -- nothing has engaged yet, so every hull is the sample it
// has. A fleet with no snipers in it at all (all brawlers) falls back the same
// way, and gets a knife-fight number, which is the right answer for it.
function resolveEngagementRangeMeters(scene, fleet) {
  if (Number(fleet.engagementRangeMeters) > 0) return fleet.engagementRangeMeters;

  const roster = fleet.roster;
  const members = ((roster && roster.sniperIDs) || [])
    .filter((entityID) => getEntity(scene, entityID));
  // The doctrine's own `engagementRange`, if it authored one. Effort 1 speced
  // this override and never built it; this is where the promise is paid. It
  // wins over the measurement because it exists for exactly the case the
  // measurement gets wrong -- a fleet meant to hold a range its guns do not
  // imply -- and it is still clamped like any other number here.
  const authored = authoredEngagementRangeMeters(fleet, members);
  const { optimalMeters } = authored > 0
    ? { optimalMeters: 0 }
    : measureLineWeaponRange(scene, fleet, members.length > 0 ? members : null);
  const derived = authored > 0
    ? authored
    : (optimalMeters > 0
      ? optimalMeters * ENGAGEMENT_OPTIMAL_FRACTION
      : DEFAULT_ENGAGEMENT_RANGE_METERS);
  fleet.engagementRangeMeters = Math.round(
    Math.max(
      MIN_ENGAGEMENT_RANGE_METERS,
      Math.min(MAX_ENGAGEMENT_RANGE_METERS, derived),
    ),
  );
  return fleet.engagementRangeMeters;
}

// The two distances that decide when a hull closing on something under its own
// power is allowed to burn its prop mod. `boostedSpeed` is what the hull is
// currently capable of, drive included, and is what makes the cut scale with
// the class flying it; zero -- nothing measured yet -- falls back to the floor.
//
// `agilitySeconds` is the hull's own velocity time constant, `mass x inertia /
// 1e6`, which the engine already computes and hangs on the entity. It is the
// number the coast has wanted all along: EVE's motion model decays an
// unthrusted hull as `v0 . e^(-t/tau)`, so a hull that cuts its drive covers
// about `speed x tau` more metres before it is flying at hull pace again. A
// Rokh under a 500MN drive is about 10 seconds of tau against a frigate's 3,
// which is the whole difference between a battleship settling into its orbit
// and a battleship arriving at four times orbital speed and ploughing straight
// through it -- the faceplant the van was invented to route around.
//
// REPOSITION_COAST_SECONDS is the fallback for a hull with no agility on it,
// and the fixed floor still applies underneath both.
//
// The activate distance is always at least one deactivate margin further out
// than the cut, so the band cannot collapse on a fast hull and chatter the
// drive on and off across a single threshold.
function repositionPropRanges(engagementRangeMeters, boostedSpeed, agilitySeconds = 0) {
  const speed = Math.max(0, Number(boostedSpeed) || 0);
  const tau = Math.max(0, Number(agilitySeconds) || 0) || REPOSITION_COAST_SECONDS;
  const deactivateMeters = engagementRangeMeters + Math.max(
    REPOSITION_PROP_DEACTIVATE_MARGIN_METERS,
    speed * tau,
  );
  const activateMeters = Math.max(
    deactivateMeters + REPOSITION_PROP_DEACTIVATE_MARGIN_METERS,
    engagementRangeMeters + REPOSITION_PROP_ACTIVATE_MARGIN_METERS,
  );
  return { activateMeters, deactivateMeters };
}

// A hull's own coasting constant, and what a fleet member is currently capable
// of with its drive lit.
//
// The boosted speed is the live `maxVelocity`, which the engine rebuilds every
// time dogma refreshes -- lighting the microwarpdrive is exactly that -- so it
// reads unboosted before the drive is up and boosted afterwards. That is the
// defect this pair exists to close: a brawler's thresholds used to be computed
// once, off the unboosted number, and then never rewritten, so the 8 km floor
// won every time and no hull ever coasted on its own stopping distance. The
// highest figure seen for a hull is kept, because that is the one the drive
// will be flying at when the cut matters.
function hullAgilitySeconds(scene, entityID) {
  const entity = getEntity(scene, entityID);
  return Math.max(0, Number(entity && entity.agilitySeconds) || 0);
}

function memberBoostedSpeed(scene, fleet, entityID) {
  const entity = getEntity(scene, entityID);
  const live = Math.max(0, Number(entity && entity.maxVelocity) || 0);
  if (!fleet.boostedSpeeds) fleet.boostedSpeeds = {};
  const seen = Math.max(0, Number(fleet.boostedSpeeds[entityID]) || 0);
  const best = Math.max(live, seen);
  if (best > 0) fleet.boostedSpeeds[entityID] = best;
  return best;
}

// The pair above, for one fleet member, which is what every order site wants.
function repositionPropRangesForHull(scene, fleet, entityID, rangeMeters) {
  return repositionPropRanges(
    rangeMeters,
    memberBoostedSpeed(scene, fleet, entityID),
    hullAgilitySeconds(scene, entityID),
  );
}

// Has this hull's prop-mod band moved far enough to be worth rewriting?
//
// It moves exactly once in a normal fight, and that once is the whole point: the
// first orders go out before anything has lit a drive, so they carry the
// unboosted speed and the floor. One pass later the drive is up, maxVelocity has
// tripled, and the cut wants to be kilometres further out. Without this the
// hull keeps the floor for the rest of the fight and arrives hot -- which is
// what `syncFcPropulsionRanges` already does for the commander, on the same
// epsilon and for the same reason.
//
// Guarded rather than written every pass because setBehaviorOverrides replaces
// the override object wholesale, and a fleet does not need that churn at 1.5 s.
function propRangesMoved(scene, fleet, entityID, rangeMeters) {
  const { deactivateMeters } = repositionPropRangesForHull(scene, fleet, entityID, rangeMeters);
  if (!fleet.memberPropDeactivateMeters) fleet.memberPropDeactivateMeters = {};
  const applied = Number(fleet.memberPropDeactivateMeters[entityID]) || 0;
  if (Math.abs(deactivateMeters - applied) <= PROP_RANGE_RESYNC_EPSILON_METERS) return false;
  fleet.memberPropDeactivateMeters[entityID] = deactivateMeters;
  return true;
}

// What the commander is currently capable of with its drive lit. applyFcSpeed
// keeps this reading honest across the clamp it writes onto maxVelocity, so
// prefer it; before the first pass has measured anything there is nothing to
// scale by and the floor stands.
function fcBoostedSpeed(scene, fleet) {
  const measured = Number(fleet.fcUnclampedSpeed) || 0;
  if (measured > 0) return measured;
  const fc = getEntity(scene, fleet.fcEntityID);
  return Number(fc && fc.maxVelocity) || 0;
}

// ---------------------------------------------------------------------------
// Postures
// ---------------------------------------------------------------------------

// Nothing in either posture ever names the player class: the duel is a
// demonstration and the observer is scenery, exactly as the POC promises.
function memberFormingOverrides(anchorRangeMeters = ANCHOR_RANGE_METERS) {
  return {
    autoAggro: false,
    autoActivateWeapons: false,
    autoAggroTargetClasses: [],
    proximityAggroTargetClasses: [],
    allowFriendlyNpcTargets: true,
    returnToHomeWhenIdle: false,
    idleAnchorOrbit: true,
    idleAnchorOrbitDistanceMeters: anchorRangeMeters,
    useChasePropulsion: true,
    chasePropulsionActivateDistanceMeters: ANCHOR_PROP_ACTIVATE_METERS,
    chasePropulsionDeactivateDistanceMeters: ANCHOR_PROP_DEACTIVATE_METERS,
    thinkIntervalMs: 1_000,
    aggressionRangeMeters: 250_000,
  };
}

function fcFormingOverrides() {
  return {
    autoAggro: false,
    autoActivateWeapons: false,
    autoAggroTargetClasses: [],
    proximityAggroTargetClasses: [],
    allowFriendlyNpcTargets: true,
    returnToHomeWhenIdle: false,
    movementMode: "hold",
    thinkIntervalMs: 1_000,
    aggressionRangeMeters: 250_000,
  };
}

// Every fighting hull now closes on something of its own -- a slot for the
// line, a wing target for a brawler -- so the prop-mod thresholds are always
// the reposition ones, measured against the hull's own target. The formation
// thresholds went with the formation.
//
// `rangeMeters` is what the hull is trying to end up at: the line's separation
// for a sniper, its own banded orbit radius for a brawler. `closing` is the
// hull's own prop-mod band, resolved by the caller off its speed and agility --
// passed in rather than derived here, because the caller is the only thing that
// knows which hull this is.
function memberEngagedOverrides(
  rangeMeters,
  anchorRangeMeters = ANCHOR_RANGE_METERS,
  closing = repositionPropRanges(rangeMeters, 0),
) {
  return {
    // autoAggro stays off in combat too: the supervisor calls every target,
    // which is the whole of requirement five.
    autoAggro: false,
    autoActivateWeapons: true,
    autoAggroTargetClasses: ["npc"],
    proximityAggroTargetClasses: [],
    allowFriendlyNpcTargets: true,
    returnToHomeWhenIdle: false,
    // Between the called target dying and the next call, a hull's manual
    // order self-clears and it drifts back toward its commander.
    idleAnchorOrbit: true,
    idleAnchorOrbitDistanceMeters: anchorRangeMeters,
    useChasePropulsion: true,
    chasePropulsionActivateDistanceMeters: closing.activateMeters,
    chasePropulsionDeactivateDistanceMeters: closing.deactivateMeters,
    orbitDistanceMeters: rangeMeters,
    thinkIntervalMs: 1_000,
    aggressionRangeMeters: 250_000,
  };
}

// The commander flies to a flagship slot behind the line and holds it, and
// burns its own microwarpdrive to get there, because a commander that cannot
// keep up with its own line is a commander sitting alone in the middle of the
// field. It burns it to *arrive*, on the closing distances above, and coasts
// the last leg rather than overshooting a station it then has to fly back to.
//
// It is also cleared to run its modules. That flag used to be false, on the
// grounds that the fit had no guns to activate. It still has none -- what it
// has is one target painter, and `autoActivateWeapons` is the gate the
// behaviour loop puts in front of *every* offensive module, the hostile
// families included. Turning it on for a hull with eight empty hardpoints
// clears exactly one module, and `syncNpcWeapons` still finds nothing to fire.
function fcEngagedOverrides(rangeMeters, boostedSpeed = 0, agilitySeconds = 0) {
  const closing = repositionPropRanges(rangeMeters, boostedSpeed, agilitySeconds);
  return {
    autoAggro: false,
    autoActivateWeapons: true,
    autoAggroTargetClasses: [],
    proximityAggroTargetClasses: [],
    allowFriendlyNpcTargets: true,
    returnToHomeWhenIdle: false,
    useChasePropulsion: true,
    chasePropulsionActivateDistanceMeters: closing.activateMeters,
    chasePropulsionDeactivateDistanceMeters: closing.deactivateMeters,
    orbitDistanceMeters: rangeMeters,
    thinkIntervalMs: 1_000,
    aggressionRangeMeters: 250_000,
  };
}

// ---------------------------------------------------------------------------
// Fleet bookkeeping
// ---------------------------------------------------------------------------

function liveMemberIDs(scene, fleet) {
  // Player corp ops: a hull its op has let go for now (memberAway) is skipped.
  return fleet.memberEntityIDs.filter((entityID) => Boolean(getEntity(scene, entityID)) && !memberAway(fleet, entityID));
}

// Player corp ops: a hull a player corp op has let go for now -- luFleetCore's
// pilot brain is flying it off grid to recover (playerCorporations/ops/hullEscape). The
// supervisor treats it as gone: no orders, no overrides, no slot, no vote, and
// a commander that left is replaced as a dead one is. Alliance fleets set no
// `isAway` hook.
function memberAway(fleet, entityID) {
  return Boolean(fleet) && typeof fleet.isAway === "function" && fleet.isAway(Number(entityID) || 0) === true;
}

// Player corp ops: every behaviour-override write for a fleet hull goes through
// here, so a player corp op can add the escape flag (`overridesFor`, see
// playerCorporations/playerCorpCombatSquads.js) to all of them; setBehaviorOverrides
// replaces the whole object, so one write without it would end an escape.
// Alliance fleets set no hook and write what they always wrote.
function writeOverrides(npcService, fleet, entityID, overrides) {
  const written = typeof fleet.overridesFor === "function"
    ? fleet.overridesFor(entityID, overrides) || overrides
    : overrides;
  return npcService.setBehaviorOverrides(entityID, written);
}

// How far past the base range this particular hull sits. Assigned once at spawn
// off the line's own order and then kept on the fleet, because deriving it from
// a live index would re-shuffle every survivor's station each time a hull died
// -- ten ships all re-picking a new sphere to fly to is exactly the scrum the
// stagger exists to avoid.
function stationOffsetMeters(fleet, entityID) {
  const offset = Number(fleet.stationOffsets && fleet.stationOffsets[entityID]);
  return Number.isFinite(offset) && offset > 0 ? offset : 0;
}

function stationRangeMeters(fleet, entityID, baseMeters) {
  return baseMeters + stationOffsetMeters(fleet, entityID);
}

// The fleet-movement doctrine, asked per hull once and kept. The seed is the
// hull's spawn slot, fixed on the fleet the way stationOffsets are and for the
// same reason: a live index would re-deal every survivor's band each time a
// hull died. The context flag is the doctrine's whole activation gate --
// nothing outside a fleet formation sets it, so belt rats and ambient traffic
// cannot inherit this by accident.
//
// Cached because the derivation walks the hull's fitted modules, and a fleet
// that re-derived every hull's role on every 1.5 s pass would spend the tick
// budget answering a question whose answer cannot change.
// What a hull's own doctrine declares about how it flies in a fleet, folded
// into the behaviour profile the movement doctrine reads.
//
// The two live in different places for a reason that has nothing to do with
// fleets: a behaviour profile is a *shared* row -- a dozen hulls fly
// `serpentis_large_blaster_brawler` -- while the fleet fields belong to the
// doctrine, which is one fit. So the merge happens here, at the one point that
// asks the question, rather than by duplicating the fields onto every profile
// row that a fleet doctrine happens to reference.
//
// `command: true` is the FC-hull preference the leader election reads. It is
// the flag that already meant "this fit is built to lead" -- gunless, all
// tank, cleared to paint -- so it is the one the election should be reading
// rather than a second flag beside it saying the same thing.
function memberBehaviorProfile(controller) {
  const behaviorProfile = (controller && controller.behaviorProfile) || {};
  const intent = getFleetIntent(controller && controller.profileID) || {};
  const authored = memberDoctrineFleetFields(controller);
  const fleetRole = authored.fleetRole || intent.fleetRole || null;
  const fc = authored.fc === true || intent.command === true;
  const engagementRangeMeters = Math.max(0, Number(authored.engagementRangeMeters) || 0);
  return {
    ...behaviorProfile,
    ...(fleetRole ? { fleetRole } : {}),
    ...(fc ? { fc: true } : {}),
    ...(engagementRangeMeters > 0 ? { engagementRangeMeters } : {}),
  };
}

// What the hull's own doctrine declared, off the loadout it spawned with. The
// authored field wins over the profile table above it: a doctrine saying
// `fleetRole: "tackle"` is the author's intent, and FLEET_INTENT is a
// declaration *about* fits that the doctrine sweep checks rather than a second
// place to author them.
function memberDoctrineFleetFields(controller) {
  const snapshot = controller && controller.definitionSnapshot;
  const governance = snapshot && snapshot.loadout && snapshot.loadout.governance;
  return governance && typeof governance === "object" ? governance : {};
}

function memberDoctrinePlan(scene, fleet, entityID) {
  if (!fleet.doctrinePlans) fleet.doctrinePlans = {};
  if (fleet.doctrinePlans[entityID] !== undefined) {
    return fleet.doctrinePlans[entityID];
  }
  const entity = getEntity(scene, entityID);
  if (!entity) return null;
  const controller = getNpcService().getControllerByEntityID(entityID);
  // A formation an external fleet asked for (player corp ops); alliance
  // fleets never set one.
  const roleOverride = fleet.roleOverrides && fleet.roleOverrides[entityID];
  const behaviorProfile = memberBehaviorProfile(controller);
  const plan = doctrine.resolveFleetMovementPlan(
    entity,
    roleOverride ? { ...behaviorProfile, fleetRole: roleOverride } : behaviorProfile,
    (fleet.doctrineSeeds && fleet.doctrineSeeds[entityID]) || {},
    { fleetFormation: true },
  );
  fleet.doctrinePlans[entityID] = plan;
  return plan;
}

// ---------------------------------------------------------------------------
// Who flies what
// ---------------------------------------------------------------------------

// The fleet cut into its roles, with each hull's place in its role's formation
// fixed here and never re-dealt. A death leaves a gap in the line and a hole in
// a wing; re-numbering the survivors instead would send every one of them to a
// new address at once, which is the scrum the whole design exists to avoid,
// arriving through a different door.
//
// Built once, on the pass that first engages, off the hulls alive at that
// moment. Nothing joins a fleet mid-duel.
//
// The cut itself is fleetRoster's, shared with the harness that measures it --
// the supervisor's part is only which hulls are in the fleet and where their
// plans come from.
function ensureRoster(scene, fleet) {
  if (fleet.roster) return fleet.roster;
  fleet.roster = fleetRoster.buildFleetRoster(
    liveMemberIDs(scene, fleet),
    (entityID) => memberDoctrinePlan(scene, fleet, entityID),
  );
  return fleet.roster;
}

// What a hull is for, which is the tier the target calls sort on.
function rosterRole(fleet, entityID) {
  return fleetRoster.rosterRoleOf(fleet.roster, entityID);
}

// Where a hull stands, which is what decides the order it gets.
//
// Read off the role rather than off wing membership. Those two answers were
// equal while there were three roles and two stations; tackle is a third
// station and a tackler is in no wing, so the old derivation would have filed
// every tackler into the battle line.
function rosterStation(fleet, entityID) {
  if (!fleet.roster) return "melee";
  return doctrine.stationForRole(rosterRole(fleet, entityID));
}

// What this hull can absorb before it dies, which is the only thing the leader
// election ranks on once no doctrine has claimed the job.
function memberToughness(scene, entityID) {
  const entity = getEntity(scene, entityID);
  if (!entity) return 0;
  const layers = engine.damage.getEntityMaxHealthLayers(entity);
  return (Number(layers.shield) || 0) +
    (Number(layers.armor) || 0) +
    (Number(layers.structure) || 0);
}

// Who leads this fleet now.
//
// The POC designated a commander at spawn and had no answer for its death: the
// fleet lost its call, its flagship slot and its coherence permanently, which
// is the single most visible thing wrong with a watched fight. The election
// reruns only when the sitting leader is gone -- see fleetLeadership for why
// rerunning it every pass would be worse than not having one.
//
// A promoted member keeps its place in the roster and simply stops being
// ordered as a line hull. Its slot becomes a gap, the same gap any other death
// leaves, rather than a re-deal of everybody's address.
function ensureFleetLeader(scene, fleet) {
  if (fcAlive(scene, fleet)) return fleet.fcEntityID;

  const npcService = getNpcService();
  const elected = leadership.electFleetLeader(
    liveMemberIDs(scene, fleet).map((entityID) => {
      const controller = npcService.getControllerByEntityID(entityID);
      return {
        entityID,
        station: rosterStation(fleet, entityID),
        effectiveHitpoints: memberToughness(scene, entityID),
        fc: memberBehaviorProfile(controller).fc === true,
      };
    }),
    0,
  );
  if (elected <= 0 || elected === fleet.fcEntityID) return fleet.fcEntityID;

  log.info(
    `[AllianceAI] ${fleet.label || fleet.ticker}: commander down, ${elected} takes the fleet`,
  );
  fleet.fcEntityID = elected;
  // The new commander flies as its slowest member from here, and the speed
  // clamp is a factor off numbers captured at spawn -- so the old FC's are
  // wrong for this hull and have to go.
  fleet.fcBaseSpeed = Number(fleet.baseSpeeds[elected]) || 0;
  fleet.fcUnclampedSpeed = 0;
  fleet.fcAppliedSpeed = 0;
  fleet.fcPropDeactivateMeters = 0;
  return elected;
}

// The average position of a set of live hulls. The line's address is derived
// from two of these and nothing else.
function centroidOf(scene, entityIDs) {
  let x = 0;
  let y = 0;
  let z = 0;
  let count = 0;
  for (const entityID of entityIDs) {
    const entity = getEntity(scene, entityID);
    if (!entity || !entity.position) continue;
    x += Number(entity.position.x) || 0;
    y += Number(entity.position.y) || 0;
    z += Number(entity.position.z) || 0;
    count += 1;
  }
  return count > 0 ? { x: x / count, y: y / count, z: z / count } : null;
}

// Where a fleet is measured from when the main line is laid: its snipers if it
// has any, else everything it has left. A fleet of pure brawlers still has a
// position, and the enemy's line has to be laid against something.
function fleetCentroid(scene, fleet) {
  const roster = fleet.roster;
  const snipers = roster && roster.sniperIDs.length > 0
    ? roster.sniperIDs.filter((entityID) => getEntity(scene, entityID))
    : [];
  return centroidOf(scene, snipers.length > 0 ? snipers : allLiveIDs(scene, fleet));
}

function fcAlive(scene, fleet) {
  // Player corp ops: a commander its op let go for now counts as gone.
  return Boolean(getEntity(scene, fleet.fcEntityID)) && !memberAway(fleet, fleet.fcEntityID);
}

function fleetAlive(scene, fleet) {
  return fcAlive(scene, fleet) || liveMemberIDs(scene, fleet).length > 0;
}

function allLiveIDs(scene, fleet) {
  const ids = liveMemberIDs(scene, fleet);
  if (fcAlive(scene, fleet)) ids.push(fleet.fcEntityID);
  return ids;
}

function pruneDead(scene, fleet) {
  fleet.memberEntityIDs = liveMemberIDs(scene, fleet);
}

// Unboosted hull speeds, read once per hull before any afterburner has had a
// chance to inflate maxVelocity. This is what "fly as your slowest member"
// is measured against.
function captureBaseSpeeds(scene, fleet) {
  for (const entityID of [fleet.fcEntityID, ...fleet.memberEntityIDs]) {
    if (fleet.baseSpeeds[entityID]) continue;
    const entity = getEntity(scene, entityID);
    const speed = Number(entity && entity.maxVelocity) || 0;
    if (speed > 0) fleet.baseSpeeds[entityID] = speed;
  }
  if (!fleet.fcBaseSpeed && fleet.baseSpeeds[fleet.fcEntityID]) {
    fleet.fcBaseSpeed = fleet.baseSpeeds[fleet.fcEntityID];
  }
}

function slowestMemberSpeed(scene, fleet) {
  let slowest = 0;
  for (const entityID of liveMemberIDs(scene, fleet)) {
    const speed = Number(fleet.baseSpeeds[entityID]) || 0;
    if (speed > 0 && (slowest === 0 || speed < slowest)) slowest = speed;
  }
  return slowest;
}

// How far the worst straggler is from the commander. Infinity-free: with no
// FC or no members there is nobody to straggle.
function worstStragglerDistanceMeters(scene, fleet) {
  const fc = getEntity(scene, fleet.fcEntityID);
  if (!fc || !fc.position) return 0;
  let worst = 0;
  for (const entityID of liveMemberIDs(scene, fleet)) {
    const member = getEntity(scene, entityID);
    if (!member || !member.position) continue;
    const gap = distanceBetween(member.position, fc.position);
    if (gap > worst) worst = gap;
  }
  return worst;
}

function isFormed(scene, fleet) {
  // A fleet that has lost its commander has nothing to form on; it fights
  // with what it has.
  if (!fcAlive(scene, fleet)) return true;
  return worstStragglerDistanceMeters(scene, fleet) <= TOW_RANGE_METERS;
}

// ---------------------------------------------------------------------------
// Posture changes
// ---------------------------------------------------------------------------

// Anchor and slate, through the order channel rather than by writing controller
// fields from out here.
//
// Both have to survive a posture change, which is why they were never
// behaviourOverrides -- setBehaviorOverrides replaces that object wholesale.
// They used to be raw field writes instead, which made this file a third way to
// command an NPC that nothing in the engine could see. npcOrders owns them now.
function setAnchor(entityID, anchorEntityID) {
  const result = getNpcService().setControllerAnchor(entityID, anchorEntityID);
  return Boolean(result && result.success);
}

function clearStandingOrders(entityID) {
  const result = getNpcService().clearManualOrder(entityID);
  return Boolean(result && result.success);
}

// One order covers both jobs a hull in an engaged FC fleet can have.
//
// A hull holding a station in the battle line flies `goto` its own point while
// its guns and its lock stay on the target named here -- that split is what
// makes a line of ships shooting sideways possible, and it is the same shape
// the advance posture used before the line replaced it. A brawler gets the
// plain form: orbit the ship named here, at its own banded radius, in its own
// plane.
//
// No `movementAnchorID`. It is still an engine primitive and manual orders
// still carry it; the doctrine stopped building formations out of it, because
// a scalar keep-at-range cannot say "third from the left".
function issueAttackOrder(entityID, targetEntityID, options = {}) {
  const allowWeapons = options.allowWeapons === true;
  const gotoPoint = options.gotoPoint || null;
  getNpcService().issueManualOrder(entityID, {
    type: "attack",
    targetID: targetEntityID,
    movementMode: gotoPoint ? "goto" : "orbit",
    ...(gotoPoint ? { gotoPoint } : {}),
    // A hull that takes its own orbit on the call flies the doctrine's
    // well-separated plane, not the near-shared itemID-derived one.
    ...(options.orbitPlaneNormal
      ? {
        orbitPlaneNormal: options.orbitPlaneNormal,
        orbitDirection: Number(options.orbitDirection) || 1,
      }
      : {}),
    orbitDistanceMeters: Math.max(0, Number(options.orbitDistanceMeters) || 0),
    // Who to help, which is a separate question from who to shoot: a logi
    // holding the line still has its guns on the fleet's call while its reps
    // are on whichever friendly the enemy is primarying. The engine's
    // assistance lane reads this and treats it as a preference, not a
    // command -- a named friendly that has died or drifted out of rep range
    // hands the lane straight back to its own nearest-in-need sweep.
    assistTargetID: Math.max(0, Math.trunc(Number(options.assistTargetID) || 0)),
    allowWeapons,
    keepLock: allowWeapons,
  });
}

function enterForming(scene, fleet, nowMs) {
  const npcService = getNpcService();
  fleet.phase = PHASE.FORMING;
  fleet.formingStartedAtMs = nowMs;
  fleet.targetEntityID = 0;

  combat.tagCombatTeam(allLiveIDs(scene, fleet), fleet.allianceKey);
  for (const entityID of liveMemberIDs(scene, fleet)) {
    setAnchor(entityID, fleet.fcEntityID);
    clearStandingOrders(entityID);
    writeOverrides( // Player corp ops: through the fleet's overridesFor hook
      npcService,
      fleet,
      entityID,
      memberFormingOverrides(stationRangeMeters(fleet, entityID, ANCHOR_RANGE_METERS)),
    );
    npcService.wakeNpcController(entityID, 0);
  }
  if (fcAlive(scene, fleet)) {
    clearStandingOrders(fleet.fcEntityID);
    writeOverrides(npcService, fleet, fleet.fcEntityID, fcFormingOverrides()); // player corp ops
    npcService.wakeNpcController(fleet.fcEntityID, 0);
  }
}

// Requirement five, in three tiers: the enemy's **line** dies first, its
// brawlers after them, and only the last ship standing may be the enemy
// commander.
//
// The line calls this; the melee wings call their own in fleetBrawlerWings, off
// their own nearest-first ladder, because a brawler fights what is in front of
// it. So this is the sniper line's call and the ladder is written for snipers:
// a sniper's opposite number is the enemy's sniper line, and it works through
// that before it drops to the brawlers.
//
// It used to be the other way round -- brawlers first -- which was written for
// the van, a short-range formation that met the enemy's brawlers near the
// midpoint and had them in reach anyway. With the van gone the tier order is
// the back line's problem alone, and for a back line "shoot the enemy's back
// line" is the call that matters: enemy snipers are the hulls that can hurt us
// from where they stand, and the ones our own brawlers are least likely to be
// on already.
//
// Within a tier a candidate the caller can actually reach beats a nearer one it
// cannot; if none is in reach, the nearest stands.
// Which tier of the call a role belongs to. The back line is the hulls that
// hurt ours from where they stand; everything else is the melee, and a tackler
// diving at the line is part of the melee whatever else it is.
function isBackLineRole(role) {
  return role === "sniper" || role === "logi";
}

// Player corp ops: the enemy in the tiers a call is picked from (was inline in
// pickTarget): back line, then brawlers, then the commander while alive.
// Exported on `external` so a corp op's target choice reads the same tiers.
function targetTiers(scene, enemy) {
  const brawlers = [];
  const line = [];
  for (const entityID of liveMemberIDs(scene, enemy)) {
    (isBackLineRole(rosterRole(enemy, entityID)) ? line : brawlers).push(entityID);
  }
  const tiers = [line, brawlers];
  if (fcAlive(scene, enemy)) tiers.push([enemy.fcEntityID]);
  return tiers;
}

// Player corp ops: the fleet's `preferInTier` hook's pick, else 0. A hook that
// throws picks nothing, as planHullTargets.
function preferredInTier(scene, fleet, tier, from, reachMeters) {
  if (typeof fleet.preferInTier !== "function") return 0;
  try {
    return Number(fleet.preferInTier(scene, tier, { from, reachMeters, fleet })) || 0;
  } catch (error) {
    warnTargetHook(fleet, "target not preferred", error);
    return 0;
  }
}

// Player corp ops: one warning per fleet and message, as the target hooks run
// every supervisor pass.
function warnTargetHook(fleet, what, error) {
  const key = `${what}: ${error && error.message}`;
  if (fleet.targetHookWarning === key) return;
  fleet.targetHookWarning = key;
  log.warn(`[AllianceFC] ${fleet.label || "fleet"} ${key}`);
}

function pickTarget(scene, fleet, enemy) {
  const from = (fleet.line && fleet.line.lineCenter) ||
    fleetCentroid(scene, fleet) ||
    (getEntity(scene, fleet.fcEntityID) || {}).position;
  const reachMeters = resolveEngagementRangeMeters(scene, fleet);

  // Player corp ops: the tier building moved into targetTiers (above), unchanged.
  for (const tier of targetTiers(scene, enemy)) {
    // Player corp ops: a player corp op's fleet prefers, within the tier, the
    // target more of it can apply damage to (playerCorporations/ops/fleetTargetChoice); 0
    // keeps the pick below. Alliance fleets set no hook.
    const preferred = preferredInTier(scene, fleet, tier, from, reachMeters);
    if (preferred > 0 && getEntity(scene, preferred)) return preferred;
    let nearest = 0;
    let nearestGap = Infinity;
    let reachable = 0;
    let reachableGap = Infinity;
    for (const entityID of tier) {
      const candidate = getEntity(scene, entityID);
      if (!candidate) continue;
      const gap = distanceBetween(from, candidate.position);
      if (gap < nearestGap) {
        nearest = entityID;
        nearestGap = gap;
      }
      if (gap <= reachMeters && gap < reachableGap) {
        reachable = entityID;
        reachableGap = gap;
      }
    }
    if (reachable) return reachable;
    if (nearest) return nearest;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Laying the line
// ---------------------------------------------------------------------------

// The one computation the whole sniper doctrine rests on, and the one that is
// deliberately never repeated against a moving enemy.
//
// The midpoint between the two fleets' centroids is a symmetric function of
// two positions: both supervisors reach the same point from the same inputs,
// so neither is aiming at where the other currently stands and there is no
// loop for two fleets to chase each other around. Each fleet then stands half
// the separation back from it, on its own side, which puts the two lines
// exactly `separationMeters` apart.
//
// The separation is the shorter fleet's own fighting range, so both fleets can
// shoot. Reading the enemy's range means reading the enemy's fits, which is
// omniscient -- accepted for NPC against NPC, and a fleet with nothing
// readable on the other side keeps its own number.
function layBattleLine(scene, fleet, enemy, nowMs) {
  const ourCenter = fleetCentroid(scene, fleet);
  if (!ourCenter) return null;
  const theirCenter = fleetCentroid(scene, enemy);
  if (!theirCenter) return null;

  const separationMeters = Math.max(
    MIN_ENGAGEMENT_RANGE_METERS,
    battleLine.resolveSeparationMeters(
      resolveEngagementRangeMeters(scene, fleet),
      resolveEngagementRangeMeters(scene, enemy),
    ),
  );
  const midpoint = battleLine.resolveMidpoint(ourCenter, theirCenter);
  fleet.line = {
    midpoint,
    separationMeters,
    lineCenter: battleLine.resolveLineCenter(midpoint, ourCenter, separationMeters),
    // Where the enemy line is *expected* to form, not where the enemy is. It is
    // only ever used as a bearing, and a bearing taken off a live position is
    // the loop again.
    enemyCenter: battleLine.resolveLineCenter(midpoint, theirCenter, separationMeters),
    laidAtMs: nowMs,
    lastContactAtMs: nowMs,
  };
  return fleet.line;
}

// Has the line anything left to shoot from where it stands? The only thing that
// re-lays it, so a fleet whose opposite number died or left does not sit forever
// at an address that stopped meaning anything.
function lineHasContact(scene, fleet, enemy) {
  const laid = fleet.line;
  if (!laid) return false;
  for (const entityID of allLiveIDs(scene, enemy)) {
    const entity = getEntity(scene, entityID);
    if (!entity || !entity.position) continue;
    if (distanceBetween(laid.lineCenter, entity.position) <= laid.separationMeters) {
      return true;
    }
  }
  return false;
}

// The unboosted pace of the slowest hull holding a slot anywhere in a fleet.
function slowestStationSpeed(scene, fleet) {
  const roster = fleet.roster;
  const candidates = roster
    ? [...roster.sniperIDs, ...roster.logiIDs]
    : liveMemberIDs(scene, fleet);
  let slowest = 0;
  for (const entityID of candidates) {
    if (!getEntity(scene, entityID)) continue;
    const speed = Number(fleet.baseSpeeds[entityID]) || 0;
    if (speed > 0 && (slowest === 0 || speed < slowest)) slowest = speed;
  }
  return slowest;
}

// How fast every line on the grid sails.
//
// This used to be a fraction of the fleet's *own* slowest sniper, which is one
// of the two things that stopped the lines looking parallel. The cruise is a
// triangle wave whose period is 4 x leg / speed, so an Apocalypse line at 141
// m/s and a Rokh line at 111 m/s ran periods 384 seconds apart: they left the
// centre together, and a couple of minutes later one was reversing while the
// other was still outbound. Same axis, different phase, and the lines slid past
// each other instead of sailing together.
//
// So the number both supervisors feed the wave has to be one both of them
// compute identically. The slowest station-holder on the grid is that number --
// symmetric in the two fleets, so `min(ours, theirs)` reads the same from
// either side -- and it is still slow enough that no hull's station outruns it.
function lineCruiseSpeedMetersPerSecond(scene, fleet, enemy) {
  const ours = slowestStationSpeed(scene, fleet);
  const theirs = enemy ? slowestStationSpeed(scene, enemy) : 0;
  const slowest = ours > 0 && theirs > 0 ? Math.min(ours, theirs) : (ours || theirs);
  return slowest * battleLine.CRUISE_SPEED_FRACTION;
}

// A fleet that holds nobody's line and exists to hold up somebody else's.
//
// Effort 1 splits a side into one fleet per class and role, so the logi arrive
// as a fleet of their own with their own commander and no snipers in it. Left
// to itself such a fleet did what every fleet does: took the enemy fleet most
// like itself -- their logi -- laid a line at the midpoint between the two rep
// wings, and sailed out to meet them. Both battle lines ended up behind their
// own logi, which is the opposite of the formation, and the two logi wings
// spent the fight rep range apart from each other with nothing either could
// usefully do.
//
// Asked of the roster rather than of the spawner's label, because the roster is
// what the orders are actually built from. Before a fleet engages it has no
// roster, and the label is the only thing there is to go on.
function isSupportFleet(fleet) {
  const roster = fleet.roster;
  if (roster) {
    return roster.logiIDs.length > 0 && roster.sniperIDs.length <= 0;
  }
  return String(fleet.role || "") === "logi";
}

// The friendly line a support fleet stands behind: the first sniper fleet still
// alive on its own side, in the duel's own fleet order, which is heaviest class
// first. So cruiser logi fall in behind the battleship line rather than behind
// whichever line happens to be nearest -- the heavy line is the one that cannot
// disengage and the one whose loss decides the fight.
function resolveLineAnchor(scene, duel, fleet) {
  for (const other of duel.fleets) {
    if (other === fleet) continue;
    if (other.sideIndex !== fleet.sideIndex) continue;
    if (isSupportFleet(other)) continue;
    if (!fleetAlive(scene, other)) continue;
    // A line it has not laid yet is still the line it will stand behind: the
    // anchors are steered first, so by the time the rep wing is ordered on this
    // same pass its anchor has engaged and has an address.
    const hasLine = other.roster ? other.roster.sniperIDs.length > 0 : other.role === "sniper";
    if (hasLine) return other;
  }
  return null;
}

// A support fleet's line *is* its anchor's line. Copied over rather than laid,
// so everything downstream that reads `fleet.line` -- the target call's vantage
// point, the separation the orbit ranges come off, the idle re-lay -- reads the
// line the fleet is actually standing on. `lastContactAtMs` is kept so a fleet
// that adopts a line does not read as freshly out of contact.
function adoptAnchorLine(fleet, anchorLine, nowMs) {
  const previous = fleet.line;
  fleet.line = {
    midpoint: anchorLine.midpoint,
    separationMeters: anchorLine.separationMeters,
    lineCenter: anchorLine.lineCenter,
    enemyCenter: anchorLine.enemyCenter,
    laidAtMs: nowMs,
    lastContactAtMs: previous ? previous.lastContactAtMs : nowMs,
  };
  return fleet.line;
}

// The line, the logi rank behind it and the commander's flagship slot, all
// resolved for this pass. Slot counts come off the roster and never shrink, so
// a hull's address does not move when the hull beside it dies.
//
// Every formation takes the same cruise speed, so the whole fleet -- line, logi
// and flagship -- slides along the axis as one body rather than three
// formations drifting apart at their own paces.
//
// `anchorPlan` is a friendly sniper line's plan, present only for a fleet that
// has logi and no line of its own to hold. Everything it needs is taken from
// that plan rather than recomputed -- see `planTrailingFormation` for why the
// cruise offset in particular cannot be recomputed -- so the rep wing, and the
// commander behind it, ride the line they exist to hold up.
function resolveLinePlans(scene, fleet, enemy, nowMs, anchorPlan = null) {
  const line = fleet.line;
  const roster = fleet.roster;
  if (!line || !roster) return null;

  if (anchorPlan && isSupportFleet(fleet)) {
    return {
      // The anchor's own line stands in for a line this fleet does not have.
      // Nothing but the flagship slot reads it: a support fleet has no sniper
      // holding a slot of its own, which is what makes it a support fleet.
      snipers: anchorPlan,
      trailingDepthMeters: battleLine.resolveTrailingDepthMeters(
        anchorPlan,
        battleLine.LOGI_RANK_DEPTH_METERS,
      ),
      logi: battleLine.planTrailingFormation(anchorPlan, roster.logiIDs.length),
      // Behind its own rep wing, not behind the anchor's line: a commander
      // dropped at the anchor's flagship depth would be sitting in the other
      // commander's slot, and its own logi would be in front of it.
      flagship: battleLine.resolveLineStation(
        { ...anchorPlan, filesPerRank: 1, fileSpacingMeters: 0 },
        0,
        battleLine.resolveTrailingDepthMeters(
          anchorPlan,
          battleLine.LOGI_RANK_DEPTH_METERS + FC_FLAGSHIP_DEPTH_METERS,
        ),
      ),
    };
  }

  const cruiseSpeedMetersPerSecond = lineCruiseSpeedMetersPerSecond(scene, fleet, enemy);
  const shared = {
    lineCenter: line.lineCenter,
    enemyCenter: line.enemyCenter,
    separationMeters: line.separationMeters,
    nowMs,
    cruiseSpeedMetersPerSecond,
  };
  const snipers = battleLine.planBattleLine({
    ...shared,
    count: Math.max(1, roster.sniperIDs.length),
  });
  return {
    snipers,
    trailingDepthMeters: battleLine.resolveTrailingDepthMeters(
      snipers,
      battleLine.LOGI_RANK_DEPTH_METERS,
    ),
    logi: roster.logiIDs.length > 0
      ? battleLine.planBattleLine({ ...shared, count: roster.logiIDs.length })
      : null,
    // The commander sits on the line's centre line, behind everything. A plan
    // of one file puts it there without a slot of its own.
    flagship: battleLine.resolveLineStation(
      { ...snipers, filesPerRank: 1, fileSpacingMeters: 0 },
      0,
      battleLine.resolveTrailingDepthMeters(snipers, FC_FLAGSHIP_DEPTH_METERS),
    ),
  };
}

// The enemy sorted into the three tiers a brawler wing picks from.
function enemyRoleBuckets(scene, enemy) {
  ensureRoster(scene, enemy);
  const brawlerIDs = [];
  const lineIDs = [];
  for (const entityID of liveMemberIDs(scene, enemy)) {
    (isBackLineRole(rosterRole(enemy, entityID)) ? lineIDs : brawlerIDs).push(entityID);
  }
  return {
    brawlerIDs,
    lineIDs,
    commanderID: fcAlive(scene, enemy) ? enemy.fcEntityID : 0,
  };
}

function engage(scene, fleet, enemy, nowMs) {
  // Both rosters: the calls and the wings each read the enemy's roles, and a
  // fleet that has not engaged yet has no roster to read.
  ensureRoster(scene, fleet);
  ensureRoster(scene, enemy);

  const targetEntityID = pickTarget(scene, fleet, enemy);
  if (!targetEntityID) return false;

  fleet.phase = PHASE.ENGAGED;
  fleet.targetEntityID = targetEntityID;
  if (!fleet.line) layBattleLine(scene, fleet, enemy, nowMs);
  fleet.fcPropDeactivateMeters = repositionPropRanges(
    fleetStandoffMeters(scene, fleet),
    fcBoostedSpeed(scene, fleet),
    hullAgilitySeconds(scene, fleet.fcEntityID),
  ).deactivateMeters;

  combat.tagCombatTeam(allLiveIDs(scene, fleet), fleet.allianceKey);
  syncFleetOrders(scene, fleet, enemy, nowMs, true);
  return true;
}

// What the line is trying to end up at: the separation once it has been laid,
// the fleet's own fighting range before that.
function fleetStandoffMeters(scene, fleet) {
  return fleet.line && fleet.line.separationMeters > 0
    ? fleet.line.separationMeters
    : resolveEngagementRangeMeters(scene, fleet);
}

// Does this hull need anything said to it this pass, and if so how much.
//
// The engine clears a manual order the moment its target dies, so a hull
// between calls is a hull with no order; and a sailing line moves every slot a
// little on every pass. Neither is worth re-posting the whole fleet for, so an
// order is rewritten only when the hull has no order, when its target changed,
// when it wants a goto point and did not have one (or the other way round), or
// when the point it is flying to moved past the deadband. Behaviour overrides --
// which replace the override object wholesale -- are written only on a posture
// change, a lapse, or a prop-mod band that has genuinely moved.
//
// The prop-mod check happens *before* the deadband rather than after, and the
// order matters: a hull settled on its station is exactly the hull the deadband
// returns early for, and it is also the hull whose drive has just come up and
// whose thresholds are now stale. Checked after, the resync never ran.
//
// This used to be three copies of that ladder -- station, brawler, flagship --
// written out longhand with just enough difference in shape that fixing one was
// not fixing the others, and the prop-mod resync was added to two of them in the
// wrong place before a test caught it. One ladder, three callers.
//
// `point` null means "this hull wants no goto point", which is how a brawler
// inside its band asks for a plain orbit.
function resolveOrderRefresh(order, targetEntityID, point, options = {}) {
  const force = options.force === true;
  const propMoved = options.propMoved === true;
  const wantsPoint = Boolean(point);
  // A changed rep target lapses the order the same way a changed gun target
  // does. It only ever differs for logi, and a logi still repping the hull the
  // enemy stopped shooting two calls ago is the defect this whole channel
  // exists to remove.
  const assistTargetID = Math.max(0, Math.trunc(Number(options.assistTargetID) || 0));
  const lapsed = !order ||
    Number(order.targetID) !== targetEntityID ||
    (Number(order.assistTargetID) || 0) !== assistTargetID ||
    Boolean(order.gotoPoint) !== wantsPoint;
  if (force || lapsed || propMoved) {
    return { post: true, writeOverrides: true };
  }
  // Settled on the right target in the right mode. The only thing left that can
  // have moved is the point itself, and a hull with no point has nothing to say.
  return {
    post: wantsPoint &&
      distanceBetween(order.gotoPoint, point) > LINE_REPOST_DEADBAND_METERS,
    writeOverrides: false,
  };
}

// A hull holding a slot: goto its own point, guns on the call.
function postStationOrder(
  scene,
  fleet,
  entityID,
  targetEntityID,
  point,
  rangeMeters,
  force,
  assistTargetID = 0,
) {
  const npcService = getNpcService();
  const controller = npcService.getControllerByEntityID(entityID);
  if (!controller) return false;

  const refresh = resolveOrderRefresh(controller.manualOrder, targetEntityID, point, {
    force,
    propMoved: propRangesMoved(scene, fleet, entityID, rangeMeters),
    assistTargetID,
  });
  if (!refresh.post) return false;
  if (refresh.writeOverrides) {
    writeOverrides( // Player corp ops: through the fleet's overridesFor hook
      npcService,
      fleet,
      entityID,
      memberEngagedOverrides(
        rangeMeters,
        stationRangeMeters(fleet, entityID, ANCHOR_RANGE_METERS),
        repositionPropRangesForHull(scene, fleet, entityID, rangeMeters),
      ),
    );
  }
  issueAttackOrder(entityID, targetEntityID, {
    orbitDistanceMeters: rangeMeters,
    allowWeapons: true,
    gotoPoint: point,
    assistTargetID,
  });
  npcService.wakeNpcController(entityID, 0);
  return true;
}

// Where a melee brawler aims while it is still closing, and why it is not the
// target's own position.
//
// Handed a plain orbit order for a target further out than the band,
// `syncNpcMovement` does not fly an orbit at all -- it issues `followBall`,
// which is a straight line to a keep-at-range point and a full stop when it
// gets there. Five hulls of a wing on the same target therefore fly down one
// wire nose to tail, arrive nose-on and sit facing the thing they are shooting
// until a later think decides they are near enough to hand back to ORBIT. That
// is the conga and the faceplant, and both are the engine doing exactly what it
// was asked.
//
// So the approach stops being the engine's problem. Each hull is sent to its
// own point on its own orbit sphere, one lead angle around from where it stands
// -- a different plane and a different radius per hull, straight off the
// doctrine's existing spread -- so a wing fans out on the way in and arrives
// abeam and already moving across the target rather than into it. The orbit
// order takes over at the band, where the engine would have used ORBIT anyway.
const BRAWLER_APPROACH_LEAD_RADIANS = Math.PI / 3;

function normalizeVector(vector, fallback) {
  const length = Math.sqrt(
    ((Number(vector && vector.x) || 0) ** 2) +
    ((Number(vector && vector.y) || 0) ** 2) +
    ((Number(vector && vector.z) || 0) ** 2),
  );
  if (!(length > 0)) return { ...fallback };
  return {
    x: (Number(vector.x) || 0) / length,
    y: (Number(vector.y) || 0) / length,
    z: (Number(vector.z) || 0) / length,
  };
}

function crossProduct(a, b) {
  return {
    x: (a.y * b.z) - (a.z * b.y),
    y: (a.z * b.x) - (a.x * b.z),
    z: (a.x * b.y) - (a.y * b.x),
  };
}

function brawlerApproachPoint(hullPosition, targetPosition, plan, radiusMeters) {
  // Radially outward from the target toward the hull: the near side of the
  // sphere, so the approach is the short way round rather than a lap.
  const radial = normalizeVector(
    {
      x: (Number(hullPosition.x) || 0) - (Number(targetPosition.x) || 0),
      y: (Number(hullPosition.y) || 0) - (Number(targetPosition.y) || 0),
      z: (Number(hullPosition.z) || 0) - (Number(targetPosition.z) || 0),
    },
    { x: 1, y: 0, z: 0 },
  );
  // The tangent in this hull's own orbit plane, in its own direction. Two hulls
  // sharing a position still get different points, because the doctrine gave
  // them different planes.
  const planeNormal = normalizeVector(plan && plan.orbitPlaneNormal, { x: 0, y: 1, z: 0 });
  let tangent = crossProduct(planeNormal, radial);
  const tangentLength = Math.sqrt((tangent.x ** 2) + (tangent.y ** 2) + (tangent.z ** 2));
  if (!(tangentLength > 1e-6)) {
    // The hull is sitting on its own orbit axis. Any tangent will do.
    tangent = crossProduct({ x: 0, y: 0, z: 1 }, radial);
  }
  tangent = normalizeVector(tangent, { x: 0, y: 0, z: 1 });
  const direction = Number(plan && plan.orbitDirection) < 0 ? -1 : 1;
  const lead = BRAWLER_APPROACH_LEAD_RADIANS;
  const along = Math.cos(lead);
  const across = Math.sin(lead) * direction;
  return {
    x: (Number(targetPosition.x) || 0) + (((radial.x * along) + (tangent.x * across)) * radiusMeters),
    y: (Number(targetPosition.y) || 0) + (((radial.y * along) + (tangent.y * across)) * radiusMeters),
    z: (Number(targetPosition.z) || 0) + (((radial.z * along) + (tangent.z * across)) * radiusMeters),
  };
}

// A melee brawler's order names its wing's target and nothing else about the
// fleet. Inside its band it orbits at its own radius in its own well-separated
// plane -- the one part of the first doctrine that worked, kept verbatim.
// Outside it, it flies the fanned approach above.
//
// The hand-over distance is the engine's own, asked for rather than restated:
// `resolveOrbitBandThresholds` is where syncNpcMovement decides to switch from
// followBall to ORBIT, so handing over at `settleMeters` means the orbit order
// we post is one the engine will actually fly as an orbit rather than
// immediately turning back into a straight-line close. This used to be a second
// copy of `radius + Math.max(1_000, radius * 0.2)`, retyped out of the loop
// body, in a file that has to agree with stock EveJS across upstream releases.
function postBrawlerOrder(scene, fleet, entityID, targetEntityID, force) {
  const npcService = getNpcService();
  const controller = npcService.getControllerByEntityID(entityID);
  if (!controller) return false;

  const entity = getEntity(scene, entityID);
  const target = getEntity(scene, targetEntityID);
  const plan = memberDoctrinePlan(scene, fleet, entityID);
  const rangeMeters = Number(plan && plan.orbitDistanceMeters) ||
    resolveEngagementRangeMeters(scene, fleet);

  const { settleMeters } = getOrbitBandThresholds(rangeMeters);
  const gap = entity && target
    ? distanceBetween(entity.position, target.position)
    : 0;
  const closing = Boolean(entity && target && entity.position && target.position) &&
    gap > settleMeters;
  const point = closing
    ? brawlerApproachPoint(entity.position, target.position, plan, rangeMeters)
    : null;

  // `point` is null once the hull is inside its band, so the shared ladder reads
  // "settled into the orbit, nothing to say". Still closing, the approach point
  // rides the target and is re-posted on the same deadband the lines use.
  const refresh = resolveOrderRefresh(controller.manualOrder, targetEntityID, point, {
    force,
    propMoved: propRangesMoved(scene, fleet, entityID, rangeMeters),
  });
  if (!refresh.post) return false;
  if (refresh.writeOverrides) {
    writeOverrides( // Player corp ops: through the fleet's overridesFor hook
      npcService,
      fleet,
      entityID,
      memberEngagedOverrides(
        rangeMeters,
        stationRangeMeters(fleet, entityID, ANCHOR_RANGE_METERS),
        repositionPropRangesForHull(scene, fleet, entityID, rangeMeters),
      ),
    );
  }
  issueAttackOrder(entityID, targetEntityID, {
    orbitDistanceMeters: rangeMeters,
    allowWeapons: true,
    ...(closing ? { gotoPoint: point } : {}),
    ...(plan && !closing
      ? { orbitPlaneNormal: plan.orbitPlaneNormal, orbitDirection: plan.orbitDirection }
      : {}),
  });
  npcService.wakeNpcController(entityID, 0);
  return true;
}

// The commander, on its flagship slot behind the line. Same deadband as the
// line it is following, and the same target: the FC paints what it called, so
// the whole line's damage lands on a bigger signature than the hull really has.
// `allowWeapons` is the manual order's own override and wins over the profile
// flag, so both have to say yes -- it read false here for as long as the FC fit
// carried nothing to point at anything.
function postFlagshipOrder(scene, fleet, targetEntityID, point, force) {
  const npcService = getNpcService();
  const controller = npcService.getControllerByEntityID(fleet.fcEntityID);
  if (!controller) return false;

  // No prop-mod term: the commander's bands come off fcEngagedOverrides below
  // rather than off the per-hull reposition ranges the line uses.
  const refresh = resolveOrderRefresh(controller.manualOrder, targetEntityID, point, { force });
  if (!refresh.post) return false;
  const rangeMeters = fleetStandoffMeters(scene, fleet);
  if (refresh.writeOverrides) {
    writeOverrides( // Player corp ops: through the fleet's overridesFor hook
      npcService,
      fleet,
      fleet.fcEntityID,
      fcEngagedOverrides(
        rangeMeters,
        fcBoostedSpeed(scene, fleet),
        hullAgilitySeconds(scene, fleet.fcEntityID),
      ),
    );
  }
  issueAttackOrder(fleet.fcEntityID, targetEntityID, {
    orbitDistanceMeters: rangeMeters,
    allowWeapons: true,
    gotoPoint: point,
  });
  npcService.wakeNpcController(fleet.fcEntityID, 0);
  return true;
}

// One pass over an engaged fleet: the wings re-pick, the line re-stations, the
// commander follows it. `force` is a posture change, and writes everything.
//
// The cost is one sweep of the fleet plus one sweep of the enemy per wing --
// O(n) plus O(n/5 x enemies), with no pairwise term anywhere. That is the
// budget FLEET-SCALE keeps finding regressions against.
// Which enemy each of this fleet's tacklers chases.
//
// Recomputed every pass rather than kept, because it is a pure function of who
// is still alive and the fleet's current call -- and because the claims have
// to survive the commander dying, which means nothing about them may be stored
// on the commander. Reshuffling as hostiles die is accepted: at watch scale a
// tackler swapping claims is invisible.
//
// The enemy commander is excluded until it is the last hull of its fleet, the
// same protection convention the target call follows. A tackler is exactly the
// hull that would otherwise pin an FC in the opening seconds and end the fight
// before it started.
//
// The enemy's own tacklers are excluded on the same "until there is nothing
// else" terms, and for a blunter reason: a point on one buys nothing. That is
// `roleFor`'s whole job here -- the claim module ranks the hostiles by what
// they are worth, and the roles come off the enemy's roster, which the
// supervisor built on the pass it engaged and never rebuilds.
function resolveTackleAssignment(scene, fleet, enemy, primaryTargetID) {
  const roster = fleet.roster;
  const tacklerIDs = roster
    // Player corp ops: and not let go by its op (memberAway).
    ? roster.tackleIDs.filter((entityID) => getEntity(scene, entityID) && !memberAway(fleet, entityID))
    : [];
  if (tacklerIDs.length <= 0) return {};

  const hostileIDs = liveMemberIDs(scene, enemy);
  return tackleClaims.resolveTackleClaims({
    tacklerIDs,
    hostileIDs: hostileIDs.length > 0
      ? hostileIDs
      : (fcAlive(scene, enemy) ? [enemy.fcEntityID] : []),
    primaryTargetID,
    roleFor: (entityID) => rosterRole(enemy, entityID),
  });
}

// The one friendly this fleet's logi hold their reps on.
//
// `enemyCalledTargetIDs` is every primary every enemy fleet on the grid has
// called -- read straight off their supervisors, which is the same omniscience
// the battle line's separation already accepts and far cheaper than a
// broadcast channel that would die with our own FC.
//
// `friendlyMemberIDs` is the whole **side**, not this fleet. The spec said
// fleet, and that was written before effort 1 split a side into one fleet per
// class and role: under that split a logi fleet contains nothing but logi, so
// a fleet-scoped sweep would have them repping each other while the battle
// line they exist to hold up burned. The side is what "their own fleet" meant
// when it was written, and it is still narrower than the grid-wide
// same-faction sweep the engine does on its own -- which is what the scoping
// was there to replace.
//
// `friendlyRoleFor` is why the side-wide sweep needs a lookup rather than a
// roster: a hull's role lives on the roster of *its own* fleet, so a logi fleet
// asking "what is that battleship worth" has to be handed the side's answer.
// Without it every hull outside the asking fleet read as the default and the
// reps went to whoever was furthest down -- in practice a tackle frigate out on
// its claim with the whole enemy line's overspill on it.
function resolveFleetRepTarget(
  scene,
  fleet,
  enemyCalledTargetIDs,
  friendlyMemberIDs,
  friendlyRoleFor,
) {
  const roster = fleet.roster;
  if (!roster || roster.logiIDs.length <= 0) return 0;
  return logiTargeting.resolveLogiTarget({
    fleetMemberIDs: friendlyMemberIDs.length > 0 ? friendlyMemberIDs : allLiveIDs(scene, fleet),
    enemyCalledTargetIDs,
    needRatioFor: (entityID) => worstDamageRatio(getEntity(scene, entityID)),
    roleFor: friendlyRoleFor || ((entityID) => rosterRole(fleet, entityID)),
  });
}

// How badly a hull needs reps, on the engine's own 0-to-1 scale, taken as the
// worst of its three layers. The engine's assistance lane asks this per rep
// *family* -- a shield booster reads the shield, an armour rep the armour --
// but the fleet only has to answer "who is worst off", and a hull deep in
// armour is worse off than one down a third of its shields whatever is fitted
// to help it.
function worstDamageRatio(entity) {
  if (!entity) return 0;
  const conditionState = (entity.conditionState && typeof entity.conditionState === "object")
    ? entity.conditionState
    : {};
  const clamp = (value) => Math.min(1, Math.max(0, Number(value) || 0));
  return Math.max(
    1 - clamp(conditionState.shieldCharge === undefined ? 1 : conditionState.shieldCharge),
    clamp(conditionState.armorDamage),
    clamp(conditionState.damage),
  );
}

// Player corp ops: what a melee hull shoots by default -- an external caller's
// target, else its wing's, else the fleet's call. Unchanged from the inline
// expression it replaces in syncFleetOrders.
function meleeDefaultTargetID(scene, fleet, roster, entityID, targetEntityID) {
  const calledID = Number(fleet.calledTargetID) || 0;
  return (calledID > 0 && getEntity(scene, calledID) ? calledID : 0) ||
    Number(fleet.wingTargets[roster.wingIndexByEntityID[entityID]]) || targetEntityID;
}

// Player corp ops: the per-hull plan from the fleet's `planHullTargets` hook
// (player corp ops), as entityID -> targetID. Tacklers keep their claims, so
// they are never asked; a hook that throws plans nothing.
function planHullTargets(scene, fleet, enemy, roster, targetEntityID) {
  if (typeof fleet.planHullTargets !== "function") return {};
  try {
    return fleet.planHullTargets(scene, {
      fleet,
      enemy,
      primaryID: targetEntityID,
      stationOf: (entityID) => rosterStation(fleet, entityID),
      defaultTargetOf: (entityID) => {
        const station = rosterStation(fleet, entityID);
        if (station === "tackle") return Number(fleet.tackleClaims[entityID]) || 0;
        if (station === "melee") return meleeDefaultTargetID(scene, fleet, roster, entityID, targetEntityID);
        return targetEntityID;
      },
    }) || {};
  } catch (error) {
    warnTargetHook(fleet, "hull targets not planned", error);
    return {};
  }
}

// Player corp ops: a planned hull target that is still on the grid, else 0.
function hullTargetOf(scene, hullTargets, entityID) {
  const targetID = Number(hullTargets && hullTargets[entityID]) || 0;
  return targetID > 0 && getEntity(scene, targetID) ? targetID : 0;
}

function syncFleetOrders(scene, fleet, enemy, nowMs, force = false, allies = {}) {
  const roster = ensureRoster(scene, fleet);
  const plans = resolveLinePlans(scene, fleet, enemy, nowMs, allies.anchorPlan || null);
  // Kept on the fleet so the support fleets on the same side can stand behind
  // this line without recomputing it. Recomputing is the one thing they must not
  // do: the cruise offset is a function of a speed derived from a fleet's own
  // opposite number, and two formations that derive it separately slide out of
  // phase within a leg.
  fleet.linePlans = plans;
  const targetEntityID = Number(fleet.targetEntityID) || 0;

  fleet.wingTargets = roster.wings.length > 0
    ? wings.resolveWingTargets(
      scene,
      roster.wings,
      enemyRoleBuckets(scene, enemy),
      fleet.wingTargets || {},
    )
    : {};
  fleet.tackleClaims = resolveTackleAssignment(scene, fleet, enemy, targetEntityID);
  fleet.logiTargetID = resolveFleetRepTarget(
    scene,
    fleet,
    allies.enemyCalledTargetIDs || [],
    allies.friendlyMemberIDs || [],
    allies.friendlyRoleFor || null,
  );

  // Player corp ops: hulls a player corp op sends at something other than their
  // default target (playerCorporations/ops/fleetTargetChoice); alliance fleets set no hook.
  const hullTargets = planHullTargets(scene, fleet, enemy, roster, targetEntityID);

  for (const entityID of liveMemberIDs(scene, fleet)) {
    // A member promoted to commander is ordered as the flagship below, not as
    // the line hull it used to be. Its slot stays empty -- the same gap any
    // other death leaves.
    if (entityID === fleet.fcEntityID) continue;

    // Between calls a hull with no order drifts back toward its commander
    // rather than stopping dead where it stands.
    setAnchor(entityID, fleet.fcEntityID);

    const station = rosterStation(fleet, entityID);
    if (station === "tackle") {
      // A tackler's target is its claim, not the fleet's call: it left the
      // formation to hold this one hull down and its orbit is that hull at
      // point range. It falls back to the melee's pick only when it has no
      // claim, which means the enemy has nothing left to claim.
      const claimID = Number(fleet.tackleClaims[entityID]) || 0;
      if (claimID > 0) {
        postBrawlerOrder(scene, fleet, entityID, claimID, force);
      }
      continue;
    }
    if (station === "melee") {
      // A target an external fleet's player called (player corp ops) beats
      // the wing's own pick, which is leashed to the wing; alliance fleets
      // never set one.
      // Player corp ops: the default moved to meleeDefaultTargetID; a planned
      // hull target comes first.
      const wingTargetID = hullTargetOf(scene, hullTargets, entityID) ||
        meleeDefaultTargetID(scene, fleet, roster, entityID, targetEntityID);
      if (wingTargetID > 0) {
        postBrawlerOrder(scene, fleet, entityID, wingTargetID, force);
      }
      continue;
    }
    if (!plans) continue;
    // Player corp ops: a planned hull target first, else the call.
    const lineTargetID = hullTargetOf(scene, hullTargets, entityID) || targetEntityID;
    if (lineTargetID <= 0) continue;
    const point = roster.logiSlots[entityID] !== undefined && plans.logi
      ? battleLine.resolveLineStation(
        plans.logi,
        roster.logiSlots[entityID],
        plans.trailingDepthMeters,
      )
      : battleLine.resolveLineStation(plans.snipers, roster.lineSlots[entityID]);
    postStationOrder(
      scene,
      fleet,
      entityID,
      lineTargetID, // player corp ops
      point,
      fleet.line.separationMeters,
      force,
      // Only logi carry reps, so only logi are told who to hold them on. A
      // sniper handed an assist target would ignore it -- the assistance lane
      // reads it and a sniper has no assistance modules -- but saying it would
      // make the order churn every time the enemy switched primary.
      roster.logiSlots[entityID] !== undefined ? Number(fleet.logiTargetID) || 0 : 0,
    );
  }

  if (fcAlive(scene, fleet) && plans && targetEntityID > 0) {
    postFlagshipOrder(scene, fleet, targetEntityID, plans.flagship, force);
  }
}

// Requirement three: the commander never outruns its line, and crawls while
// anyone is out of tow. Reapplied every pass because a dogma refresh rebuilds
// maxVelocity from the fit.
//
// This used to write the unboosted number straight onto the hull, which was
// correct only while the FC had no prop mod: the moment it got a
// microwarpdrive, every pass overwrote the boost and the commander flew at hull
// speed with its drive lit. So the clamp is a *factor* now. Both speeds it is
// derived from are the unboosted ones captured at spawn, so the ratio is the
// same whether or not anything is burning; it is applied to whatever the hull
// is currently capable of.
//
// The engine rebuilds maxVelocity whenever dogma refreshes -- activating the
// microwarpdrive is exactly that -- so a value we did not write ourselves is a
// fresh reading of the hull's own pace, prop mod included, and becomes the new
// thing the factor scales. Without that check the factor would compound against
// its own output every 1.5 seconds and walk the commander to a standstill.
function applyFcSpeed(scene, fleet) {
  // Player corp ops: never clamp a commander its op let go for now (fcAlive).
  const fc = fcAlive(scene, fleet) ? getEntity(scene, fleet.fcEntityID) : null;
  if (!fc) return;

  const current = Number(fc.maxVelocity) || 0;
  if (current > 0 && Math.abs(current - (Number(fleet.fcAppliedSpeed) || 0)) > 0.5) {
    fleet.fcUnclampedSpeed = current;
  }
  const unclamped = Number(fleet.fcUnclampedSpeed) || current;
  if (unclamped <= 0) return;

  const slowest = slowestMemberSpeed(scene, fleet);
  const fcBase = Number(fleet.fcBaseSpeed) || 0;
  let factor = slowest > 0 && fcBase > 0 && slowest < fcBase ? slowest / fcBase : 1;
  if (worstStragglerDistanceMeters(scene, fleet) > TOW_RANGE_METERS) {
    factor *= FC_CATCHUP_SPEED_FACTOR;
  }

  const speed = Math.max(1, unclamped * factor);
  fc.maxVelocity = speed;
  fleet.fcAppliedSpeed = speed;
}

// How far out the commander cuts its drive depends on how fast the drive makes
// it go, and that is not known when the orders are first posted -- the hull has
// not lit it yet, so `engage` writes the floor. applyFcSpeed learns the boosted
// number on the first pass that sees it, so the thresholds are recomputed here
// and re-posted when they have genuinely moved. `propRangesMoved` does the same
// job for every other hull in the fleet, on the same epsilon.
function syncFcPropulsionRanges(scene, fleet) {
  if (fleet.phase !== PHASE.ENGAGED || !fcAlive(scene, fleet)) return;

  const rangeMeters = fleetStandoffMeters(scene, fleet);
  const { deactivateMeters } = repositionPropRanges(
    rangeMeters,
    fcBoostedSpeed(scene, fleet),
    hullAgilitySeconds(scene, fleet.fcEntityID),
  );
  const applied = Number(fleet.fcPropDeactivateMeters) || 0;
  if (Math.abs(deactivateMeters - applied) <= PROP_RANGE_RESYNC_EPSILON_METERS) return;

  fleet.fcPropDeactivateMeters = deactivateMeters;
  writeOverrides( // Player corp ops: through the fleet's overridesFor hook
    getNpcService(),
    fleet,
    fleet.fcEntityID,
    fcEngagedOverrides(
      rangeMeters,
      fcBoostedSpeed(scene, fleet),
      hullAgilitySeconds(scene, fleet.fcEntityID),
    ),
  );
}

// ---------------------------------------------------------------------------
// The supervisor
// ---------------------------------------------------------------------------

function superviseFleet(scene, fleet, enemy, nowMs, allies = {}) {
  // Re-tagged every pass for the same reason engageFleet re-tags: a rebuilt
  // controller that lost its team is a hull that shoots its wingman.
  combat.tagCombatTeam(allLiveIDs(scene, fleet), fleet.allianceKey);
  captureBaseSpeeds(scene, fleet);
  // Before anything else this pass: a fleet with no commander gets one, so the
  // call, the flagship slot and the anchor all have somewhere to land.
  ensureFleetLeader(scene, fleet);

  // A support fleet takes its address from the friendly line it stands behind,
  // every pass and before anything reads it -- including the engage below,
  // which would otherwise lay a line of its own on the pass it forms up and
  // send the rep wing out to the midpoint for one pass before this replaced it.
  if (allies.anchorLine) {
    adoptAnchorLine(fleet, allies.anchorLine, nowMs);
  }

  // Down to the enemy commander and nothing else. There is no reason to dress
  // a line for that, and every reason not to: a fleet that breaks off to
  // re-form the moment its last target dies stops shooting, waits for its worst
  // straggler to close, and gives the one ship still standing the whole of
  // FORMING_TIMEOUT_MS as a reprieve. On afterburners that read as a surviving
  // commander sitting unshot for minutes.
  const mopUp = liveMemberIDs(scene, enemy).length === 0 && fcAlive(scene, enemy);

  if (fleet.phase === PHASE.FORMING) {
    const formedUp = isFormed(scene, fleet);
    const waitedOut = nowMs - fleet.formingStartedAtMs > FORMING_TIMEOUT_MS;
    if ((formedUp || waitedOut || mopUp) && fleetAlive(scene, enemy)) {
      // No separate advance: a battle line slot is an absolute point, so
      // crossing the gap is flying to your station and engaging is the same
      // order posted at the same moment.
      engage(scene, fleet, enemy, nowMs);
    }
    return;
  }

  // Engaged. A fleet that has scattered breaks off and re-forms -- but not
  // during a mop-up, and in practice rarely otherwise: the only way past the
  // regroup range is a hull that never reached its station, and the line's
  // stations are all within its own width of each other.
  if (
    !mopUp &&
    fcAlive(scene, fleet) &&
    worstStragglerDistanceMeters(scene, fleet) > REGROUP_RANGE_METERS
  ) {
    enterForming(scene, fleet, nowMs);
    return;
  }

  // A line with nothing in reach for long enough re-lays against wherever the
  // fight has actually got to. This is the only recomputation of the line's
  // address, and the idle window is what keeps it from becoming the chase loop
  // again. A support fleet is exempt: its address is its anchor's, adopted
  // above, and a rep wing has nothing of its own in reach by design.
  if (fleet.line && !allies.anchorLine) {
    if (lineHasContact(scene, fleet, enemy)) {
      fleet.line.lastContactAtMs = nowMs;
    } else if (nowMs - fleet.line.lastContactAtMs > LINE_RELAY_IDLE_MS) {
      layBattleLine(scene, fleet, enemy, nowMs);
    }
  }

  const target = getEntity(scene, fleet.targetEntityID);
  const targetIsEnemyFc = fleet.targetEntityID === enemy.fcEntityID;
  const enemyLineAlive = liveMemberIDs(scene, enemy).length > 0;
  // A dead target needs a new call; so does an enemy FC called early -- which
  // happens when the FC was genuinely last and the enemy then... stayed dead.
  // The guard is for the target dying, not for un-calling a live one.
  if (!target || (targetIsEnemyFc && enemyLineAlive)) {
    fleet.targetEntityID = pickTarget(scene, fleet, enemy);
  }
  syncFleetOrders(scene, fleet, enemy, nowMs, false, allies);
  applyFcSpeed(scene, fleet);
  syncFcPropulsionRanges(scene, fleet);
}

// ---------------------------------------------------------------------------
// Who fights whom
// ---------------------------------------------------------------------------

// A duel is two *sides*, and a side is one or more fleets. The single-class FC
// duel puts one fleet on each; the mixed duel puts one per class-and-role, each
// with its own commander, because a battleship sniper line and a cruiser brawler
// pack have nothing in common -- not their range, not their geometry, not their
// pace -- and a single FC steering both steers neither.
//
// So every fleet needs an opposite number, and it wants the enemy fleet most
// like itself: **same class first**, then same role. A battleship sniper line
// whose opposite number is dead would rather turn on the enemy's battleship
// brawlers than on their cruiser snipers -- same hull weight means the same
// fight at the same pace, and the class match is the thing the request named.
// Failing both, it takes the nearest live enemy fleet, because a fleet with
// nothing to fight is a fleet standing still.
const OPPONENT_PREFERENCE = Object.freeze([
  (fleet, other) => other.shipClass === fleet.shipClass && other.role === fleet.role,
  (fleet, other) => other.shipClass === fleet.shipClass,
  (fleet, other) => other.role === fleet.role,
]);

// The most valuable enemy fleet on the grid: their logi before their line,
// their line before their brawlers, nearest breaking a tie. What a tackle fleet
// takes instead of an opposite number of its own kind.
function mostValuableFleet(scene, fleet, candidates) {
  const best = candidates.reduce(
    (highest, other) => Math.max(highest, targetValue.roleValueOf(other.role)),
    0,
  );
  return nearestFleet(
    scene,
    fleet,
    candidates.filter((other) => targetValue.roleValueOf(other.role) === best),
  );
}

// #9: who hunts an enemy tackle fleet. Nothing took the enemy's tackle as its opposite number while anything else of
// theirs stood, so twenty frigates flew free through a whole fight. Now each live tackle fleet is hunted by exactly one
// friendly line fleet, the lightest first (lightest class, brawlers before snipers, then duel order -- never distance, so
// the choice cannot flip between passes), and at least one line fleet is always left on the main fight. A support fleet
// is never a hunter: it stands behind a line. Pure function of who is alive: nothing stored, one pass over the duel's
// fleets (at most a dozen), no per-entity work.
const HUNTER_ROLE_ORDER = Object.freeze({ brawler: 0, sniper: 1 });
function tackleHunted(scene, duel, fleet) {
  if (targetValue.isLowValueRole(fleet.role) || isSupportFleet(fleet)) return null;
  const line = duel.fleets.filter((other) => (
    other.sideIndex === fleet.sideIndex && fleetAlive(scene, other) &&
    !isSupportFleet(other) && !targetValue.isLowValueRole(other.role)
  ));
  if (line.length < 2 || !line.includes(fleet)) return null;
  const tackle = duel.fleets.filter((other) => (
    other.sideIndex !== fleet.sideIndex && targetValue.isLowValueRole(other.role) && fleetAlive(scene, other)
  ));
  if (tackle.length <= 0) return null;
  // The line a support fleet stands behind (resolveLineAnchor) is never taken off the main fight: the logi would follow it.
  const anchor = line.find((other) => (other.roster ? other.roster.sniperIDs.length > 0 : other.role === "sniper"));
  const hunters = [...line].sort((left, right) => (
    (left === anchor) - (right === anchor) ||
    MIXED_CLASSES.indexOf(right.shipClass) - MIXED_CLASSES.indexOf(left.shipClass) ||
    (HUNTER_ROLE_ORDER[left.role] ?? 2) - (HUNTER_ROLE_ORDER[right.role] ?? 2) ||
    duel.fleets.indexOf(left) - duel.fleets.indexOf(right)
  )).slice(0, line.length - 1);
  const index = hunters.indexOf(fleet);
  return index >= 0 && index < tackle.length ? tackle[index] : null;
}

function resolveOpposingFleet(scene, duel, fleet) {
  const alive = duel.fleets.filter((other) => (
    other !== fleet &&
    other.sideIndex !== fleet.sideIndex &&
    fleetAlive(scene, other)
  ));
  if (alive.length <= 0) return null;

  const hunted = tackleHunted(scene, duel, fleet);
  if (hunted) return hunted;

  // Apart from its one hunter above, nobody's opposite number is the enemy's tackle while anything else of
  // theirs is standing. A tackle fleet carries almost no damage, so a fleet
  // pointed at one spends the fight shooting the cheapest hulls on the field --
  // and under the same-class-same-role rule above, the fleet that got pointed at
  // them was always the tacklers, who then held each other down all fight for
  // no effect on either side. Killing tackle is a role of its own and does not
  // exist yet; when their tackle is all that is left, the filter falls away and
  // they are fought like anything else.
  const worthwhile = alive.filter((other) => !targetValue.isLowValueRole(other.role));
  const candidates = worthwhile.length > 0 ? worthwhile : alive;

  // A tackler's job is to be where the points are worth spending, which is
  // never on its own kind: it takes the most valuable enemy fleet instead of
  // the one most like itself.
  if (targetValue.isLowValueRole(fleet.role)) {
    return mostValuableFleet(scene, fleet, candidates);
  }

  for (const matches of OPPONENT_PREFERENCE) {
    const matched = candidates.filter((other) => matches(fleet, other));
    if (matched.length === 1) return matched[0];
    if (matched.length > 1) return nearestFleet(scene, fleet, matched);
  }
  return nearestFleet(scene, fleet, candidates);
}

function nearestFleet(scene, fleet, candidates) {
  const from = fleetCentroid(scene, fleet);
  if (!from) return candidates[0];
  let best = candidates[0];
  let bestGap = Infinity;
  for (const other of candidates) {
    const centre = fleetCentroid(scene, other);
    if (!centre) continue;
    const gap = distanceBetween(from, centre);
    if (gap < bestGap) {
      best = other;
      bestGap = gap;
    }
  }
  return best;
}

function sideFleets(duel, sideIndex) {
  return duel.fleets.filter((fleet) => fleet.sideIndex === sideIndex);
}

// What every hull on one side is for, as one function of entity ID.
//
// Roles live per fleet, on the roster that fleet built when it engaged, and a
// side is several fleets. A commander is not on any roster -- it is not a member
// of its own fleet's line -- and reads as the top value rather than as the
// default, because a fleet that loses its commander loses its call and its
// anchor and pays a leader election out of its own line.
function sideRoleLookup(scene, duel, sideIndex) {
  const roleByEntityID = new Map();
  for (const fleet of sideFleets(duel, sideIndex)) {
    for (const entityID of liveMemberIDs(scene, fleet)) {
      roleByEntityID.set(entityID, rosterRole(fleet, entityID));
    }
    if (fcAlive(scene, fleet)) {
      roleByEntityID.set(fleet.fcEntityID, "commander");
    }
  }
  return (entityID) => (
    roleByEntityID.get(Math.trunc(Number(entityID) || 0)) || targetValue.DEFAULT_ROLE
  );
}

// One fleet's state on one line, at most once every FLEET_STATE_INTERVAL_MS.
//
// Hung here rather than inside superviseFleet because everything it reports is
// settled by the end of a pass -- the call, the claims and the rep target are
// all recomputed in syncFleetOrders -- and because a fleet with no opponent is
// never supervised at all, yet is exactly the fleet a reader wants explained.
//
// Best effort: this is a log line hanging off a fight in progress, and nothing
// it does is worth losing a pass of the supervisor over.
function logFleetState(scene, duel, fleet, nowMs) {
  if (!telemetry.isStateLineDue(fleet.lastStateLogAtMs, nowMs)) return;
  fleet.lastStateLogAtMs = nowMs;
  try {
    const roster = fleet.roster;
    const logiIDs = roster ? roster.logiIDs : [];
    const tackleIDs = roster ? roster.tackleIDs : [];
    log.info(telemetry.describeFleetState({
      sceneKey: scene.sceneKey || String(duel.systemID || ""),
      label: fleet.label,
      sideIndex: fleet.sideIndex,
      shipClass: fleet.shipClass,
      role: fleet.role,
      phase: fleet.phase,
      fcEntityID: fleet.fcEntityID,
      fcAlive: fcAlive(scene, fleet),
      aliveCount: liveMemberIDs(scene, fleet).length,
      targetEntityID: fleet.targetEntityID,
      // Drained rather than read, so the amount is what landed since the last
      // line. The drain is scoped to this fleet's own logi, which is why a
      // player repairing a hauler two systems away never lands in it.
      logi: logiIDs.length > 0
        ? {
          count: logiIDs.length,
          targetEntityID: fleet.logiTargetID,
          applied: engine.repairLedger.drainRepairs(logiIDs, nowMs),
        }
        : null,
      tackle: tackleIDs.length > 0
        ? {
          tacklerCount: tackleIDs.length,
          claimCount: Object.keys(fleet.tackleClaims || {}).length,
        }
        : null,
    }));
  } catch (error) {
    log.warn(`[AllianceAI] fleet state line failed: ${error.message}`);
  }
}

function superviseDuel(nowMs) {
  const duel = liveDuel;
  if (!duel) return;

  const scene = resolveScene(duel.systemID);
  if (!scene) {
    // The system unloaded under the duel. Nothing to steer, nothing to watch.
    clearFcDuel();
    return;
  }

  for (const fleet of duel.fleets) pruneDead(scene, fleet);

  if (duel.endedAtMs > 0) {
    if (nowMs - duel.endedAtMs >= WRAPUP_MS) clearFcDuel();
    return;
  }

  // A side is beaten when every fleet on it is gone, not when one of them is.
  const survivors = [0, 1].map(
    (sideIndex) => sideFleets(duel, sideIndex).filter((fleet) => fleetAlive(scene, fleet)),
  );
  if (survivors[0].length <= 0 || survivors[1].length <= 0) {
    duel.endedAtMs = nowMs;
    const winning = survivors[0].length > 0 ? survivors[0] : survivors[1];
    duel.winnerKey = winning.length > 0 ? winning[0].allianceKey : null;
    log.info(
      `[AllianceAI] ${duel.kind || "FC duel"} decided: ` +
      `${winning.length > 0 ? `${winning[0].ticker} holds the field` : "mutual destruction"}` +
      ` after ${Math.round((nowMs - duel.startedAtMs) / 1000)}s`,
    );
    // The survivors anchor back up on their own commanders, then the wrap-up
    // timer clears the field.
    for (const fleet of winning) enterForming(scene, fleet, nowMs);
    return;
  }

  // Opponents are resolved for the whole pass before any fleet is steered, so
  // every fleet reads the same grid rather than one already half re-ordered by
  // its neighbour's pass.
  const enemyByFleet = new Map();
  for (const fleet of [...survivors[0], ...survivors[1]]) {
    const enemy = resolveOpposingFleet(scene, duel, fleet);
    if (enemy) enemyByFleet.set(fleet, enemy);
  }

  // A support fleet does not get an opposite number of its own. It stands behind
  // a friendly line and fights whatever that line fights -- otherwise the
  // "enemy fleet most like itself" rule hands the logi the enemy's logi, and the
  // two rep wings hold their own private duel out in front of both battle lines.
  const anchorByFleet = new Map();
  for (const fleet of [...enemyByFleet.keys()]) {
    if (!isSupportFleet(fleet)) continue;
    const anchor = resolveLineAnchor(scene, duel, fleet);
    if (!anchor) continue;
    anchorByFleet.set(fleet, anchor);
    const anchorEnemy = enemyByFleet.get(anchor);
    if (anchorEnemy) enemyByFleet.set(fleet, anchorEnemy);
  }
  // Every call every fleet on the grid is holding, and every hull each side
  // still has, read once before anything is re-ordered. Logi need both: the
  // enemy's calls to know who is being shot, their own side's roll to know who
  // they may rep. Gathered fleet by fleet mid-pass, half of it would be this
  // pass's answer and half the last one's.
  const callsBySideIndex = [0, 1].map((sideIndex) => sideFleets(duel, sideIndex)
    .map((fleet) => Number(fleet.targetEntityID) || 0)
    .filter((entityID) => entityID > 0));
  const hullsBySideIndex = [0, 1].map((sideIndex) => sideFleets(duel, sideIndex)
    .flatMap((fleet) => allLiveIDs(scene, fleet)));
  // What every hull on each side is for, in one lookup per side. A hull's role
  // lives on its own fleet's roster, and the logi are in a fleet of their own,
  // so this is the only way one of them can tell a battleship from a tackle
  // frigate when it decides where the reps go.
  const rolesBySideIndex = [0, 1].map((sideIndex) => sideRoleLookup(scene, duel, sideIndex));

  // Anchored fleets are steered last, so a rep wing reads the line plan its
  // anchor posted on this pass rather than the one from a pass and a half ago.
  const ordered = [...enemyByFleet.keys()].sort(
    (left, right) => Number(anchorByFleet.has(left)) - Number(anchorByFleet.has(right)),
  );
  for (const fleet of ordered) {
    const otherSideIndex = fleet.sideIndex === 0 ? 1 : 0;
    const anchor = anchorByFleet.get(fleet) || null;
    superviseFleet(scene, fleet, enemyByFleet.get(fleet), nowMs, {
      enemyCalledTargetIDs: callsBySideIndex[otherSideIndex],
      friendlyMemberIDs: hullsBySideIndex[fleet.sideIndex],
      friendlyRoleFor: rolesBySideIndex[fleet.sideIndex],
      anchorLine: anchor ? anchor.line : null,
      anchorPlan: anchor && anchor.linePlans ? anchor.linePlans.snipers : null,
    });
  }

  // After the steering, so the line reports the call and the claims this pass
  // settled on rather than the previous pass's. Every live fleet, not just the
  // ones that got an opponent: a fleet standing idle for want of one is the
  // thing a reader most needs the log to explain.
  for (const fleet of [...survivors[0], ...survivors[1]]) {
    logFleetState(scene, duel, fleet, nowMs);
  }
}

function tick() {
  if (ticking) return;
  ticking = true;
  try {
    if (!liveDuel) {
      stopTicking();
      return;
    }
    superviseDuel(Date.now());
  } catch (error) {
    log.err(`[AllianceAI] FC duel tick failed: ${error.stack || error.message}`);
  } finally {
    ticking = false;
  }
}

function startTicking() {
  if (tickHandle) return;
  tickHandle = setInterval(tick, FC_TICK_MS);
  if (typeof tickHandle.unref === "function") tickHandle.unref();
}

function stopTicking() {
  if (!tickHandle) return;
  clearInterval(tickHandle);
  tickHandle = null;
}

// ---------------------------------------------------------------------------
// Spawning and clearing
// ---------------------------------------------------------------------------

function destroyHulls(entityIDs) {
  const npcService = getNpcService();
  let destroyed = 0;
  for (const entityID of entityIDs || []) {
    try {
      npcService.destroyNpcControllerByEntityID(entityID, {
        destructionReason: "duel-cleared",
      });
      destroyed += 1;
    } catch (_error) {
      // A hull we cannot address is one we cannot clean up.
    }
  }
  return destroyed;
}

function spawnBatch(alliance, profileID, amount, systemID, position, slimName, spawnStateOverrides) {
  const result = getNpcService().spawnNpcBatchInSystem(systemID, {
    profileID,
    amount,
    position,
    spawnStateOverrides,
    anchorName: `${alliance.definition.allianceTicker} FC fleet`,
    transient: true,
    runtimeKind: "nativeCombat",
    operatorKind: OPERATOR_KIND,
    operatorID: `${alliance.key}:fcFleet`,
    preferredTargetID: 0,
    corporationIDOverride: alliance.corporationID || 0,
    allianceIDOverride: alliance.allianceID || 0,
    warFactionIDOverride: 0,
    slimNameOverride: slimName,
  });
  if (!result || result.success !== true || !result.data) {
    return { success: false, errorMsg: (result && result.errorMsg) || "SPAWN_REFUSED" };
  }
  const entityIDs = Array.isArray(result.data.spawnedEntityIDs)
    ? result.data.spawnedEntityIDs.map((value) => Number(value) || 0).filter(Boolean)
    : fleets.extractSpawnedEntityIDs(result.data.spawned);
  if (entityIDs.length <= 0) {
    destroyHulls(fleets.extractSpawnedEntityIDs(result.data.spawned));
    return { success: false, errorMsg: "SPAWN_RETURNED_NO_ADDRESSABLE_HULLS" };
  }
  return { success: true, entityIDs };
}

// The line's spawn positions: a ring around the commander, everyone within a
// kilometre of everyone else. Explicit spawnStateOverrides bypass the engine's
// default jitter-and-spacing scatter.
function lineSpawnStates(fcPosition, count) {
  const states = [];
  for (let index = 0; index < count; index += 1) {
    const angle = (2 * Math.PI * index) / Math.max(1, count);
    states.push({
      position: {
        x: fcPosition.x + Math.cos(angle) * LINE_CLUSTER_RADIUS_METERS,
        y: fcPosition.y,
        z: fcPosition.z + Math.sin(angle) * LINE_CLUSTER_RADIUS_METERS,
      },
    });
  }
  return states;
}

function spawnFleetSide(
  alliance,
  sideIndex,
  systemID,
  observerPosition,
  lineHulls,
  shipClass,
  separationMeters,
) {
  const ticker = alliance.definition.allianceTicker;
  const profiles = catalog.getFcProfileIDs(alliance.definition, shipClass);
  if (!profiles) {
    return { success: false, errorMsg: `no ${shipClass} FC doctrine for ${alliance.key}` };
  }
  const direction = sideIndex === 0 ? -1 : 1;
  const fcPosition = {
    x: (Number(observerPosition.x) || 0) + direction * (separationMeters / 2),
    y: Number(observerPosition.y) || 0,
    z: (Number(observerPosition.z) || 0) + OBSERVER_STANDOFF_METERS,
  };

  const fc = spawnBatch(
    alliance,
    profiles.fc,
    1,
    systemID,
    fcPosition,
    `${ticker} Fleet Commander`,
    [{ position: fcPosition }],
  );
  if (!fc.success) {
    return { success: false, errorMsg: `FC hull: ${fc.errorMsg}` };
  }

  const line = spawnBatch(
    alliance,
    profiles.line,
    lineHulls,
    systemID,
    fcPosition,
    `${ticker} FC Fleet`,
    lineSpawnStates(fcPosition, lineHulls),
  );
  if (!line.success) {
    destroyHulls(fc.entityIDs);
    return { success: false, errorMsg: `line: ${line.errorMsg}` };
  }

  return { success: true, fcEntityID: fc.entityIDs[0], memberEntityIDs: line.entityIDs };
}

function describeFcDuel() {
  if (!liveDuel) return null;
  const scene = resolveScene(liveDuel.systemID);
  return {
    systemID: liveDuel.systemID,
    shipClass: liveDuel.shipClass,
    separationMeters: liveDuel.separationMeters,
    stationStepMeters: liveDuel.stationStepMeters,
    startedAtMs: liveDuel.startedAtMs,
    endedAtMs: liveDuel.endedAtMs,
    winnerKey: liveDuel.winnerKey,
    // One row per fleet, and a side can now field several: the mixed duel
    // raises one fleet per class-and-role, each with its own commander, so a
    // caller reading this back gets four rows a side rather than one.
    fleets: liveDuel.fleets.map((fleet) => ({
      sideIndex: fleet.sideIndex,
      allianceKey: fleet.allianceKey,
      allianceName: fleet.allianceName,
      ticker: fleet.ticker,
      // What this fleet is: `battleship`/`sniper` and so on. The FC duel's one
      // fleet a side carries its class and a null role, because its line is one
      // class by construction and whatever role its fit reads as.
      shipClass: fleet.shipClass || null,
      role: fleet.role || null,
      label: fleet.label || fleet.ticker,
      phase: fleet.phase,
      compositionText: fleet.compositionText || "",
      fcAlive: scene ? fcAlive(scene, fleet) : null,
      lineHulls: scene ? liveMemberIDs(scene, fleet).length : fleet.memberEntityIDs.length,
      engagementRangeMeters: fleet.engagementRangeMeters,
    })),
  };
}

// One fleet record. Both duels build theirs here so the supervisor cannot find
// a field on one and not the other -- the FC duel and the mixed duel drifted
// apart on exactly that before, and `van: null` was the tell.
//
// `stationOffsets` and `doctrineSeeds` are keyed off this fleet's *own* spawn
// order, which is why they are built here rather than by the caller: the orbit
// plane spread is a spherical-Fibonacci deal over `batchTotal`, so a fleet of
// five wants a batch total of five. Under one big mixed fleet those seeds were
// dealt over every hull on the side, which spread four separate formations'
// planes as though they were one.
function buildFleetRecord({
  sideIndex,
  allianceKey,
  allianceName,
  ticker,
  label,
  shipClass = null,
  role = null,
  compositionText = "",
  fcEntityID,
  memberEntityIDs,
  stationStepMeters,
  nowMs,
}) {
  return {
    sideIndex,
    allianceKey,
    allianceName,
    ticker,
    label: label || ticker,
    shipClass,
    role,
    compositionText,
    fcEntityID,
    memberEntityIDs,
    // Each hull's own station, fixed here off the spawn order so that losing
    // one does not move anybody else.
    stationOffsets: Object.fromEntries(
      memberEntityIDs.map((entityID, hullIndex) => [entityID, hullIndex * stationStepMeters]),
    ),
    // The movement doctrine's per-hull seed, fixed off the same spawn order and
    // for the same reason the stations are.
    doctrineSeeds: Object.fromEntries(
      memberEntityIDs.map((entityID, hullIndex) => [
        entityID,
        { batchIndex: hullIndex + 1, batchTotal: memberEntityIDs.length },
      ]),
    ),
    // Zero until a live hull is measured, which needs the fleet on grid.
    engagementRangeMeters: 0,
    phase: PHASE.FORMING,
    formingStartedAtMs: nowMs,
    targetEntityID: 0,
    // Filled on the pass that first engages: the role roster and its fixed
    // slots, the line's address, and what each wing is shooting.
    roster: null,
    line: null,
    wingTargets: {},
    // Which enemy each tackler is holding, and the one friendly the logi are
    // repping. Both are recomputed per pass; they live on the record so the
    // duel report and the harness can read them without re-deriving.
    tackleClaims: {},
    logiTargetID: 0,
    // When this fleet last printed a `[FleetState]` line. Zero means never,
    // which is always due, so a fleet that engages and dies inside one interval
    // still says what it was doing.
    lastStateLogAtMs: 0,
    fcPropDeactivateMeters: 0,
    baseSpeeds: {},
    boostedSpeeds: {},
    memberPropDeactivateMeters: {},
    fcBaseSpeed: 0,
    fcUnclampedSpeed: 0,
    fcAppliedSpeed: 0,
  };
}

/**
 * Remove whatever the last duel left on grid. Returns the hull count.
 */
function clearFcDuel() {
  stopTicking();
  if (!liveDuel) return 0;
  const cleared = destroyHulls(
    liveDuel.fleets.flatMap((fleet) => [fleet.fcEntityID, ...fleet.memberEntityIDs]),
  );
  liveDuel = null;
  return cleared;
}

/**
 * Stage both alliances' FC fleets on one grid and let them fight.
 *
 * `runtimeState` is the POC's own state, and it is optional. With the war
 * running the hulls are owned by the same registry corporations and alliances
 * the brain's wings are, so the two fleets read as the two alliances on the
 * overview; with it stopped they are two unowned sides flying the same authored
 * doctrine, which is all a demonstration of the doctrine needs. See
 * `allianceState.listStagingSides`.
 */
function spawnFcDuel(runtimeState = null, options = {}) {
  const systemID = Number(options.systemID) || 0;
  const position = options.position;
  if (!systemID || !position) {
    return { success: false, errorMsg: "a systemID and a position are required" };
  }

  const alliances = state.listStagingSides(runtimeState);

  const cleared = clearFcDuel();

  const lineHulls = Math.max(1, Number(options.lineHullsPerSide) || FC_FLEET_LINE_SIZE);
  const shipClass = catalog.normalizeShipClass(options.shipClass);

  // Both numbers come from LU-Monitor, and both are clamped here rather
  // than at the panel: the route is reachable without the panel in front of it.
  const separationMeters = Math.round(Math.max(
    MIN_DUEL_SEPARATION_METERS,
    Math.min(
      MAX_DUEL_SEPARATION_METERS,
      Number(options.separationMeters) || DUEL_SEPARATION_METERS,
    ),
  ));
  const requestedStep = Number(options.stationStepMeters);
  const stationStepMeters = Math.round(Math.max(
    0,
    Math.min(
      MAX_FORMATION_RANGE_STEP_METERS,
      Number.isFinite(requestedStep) && requestedStep >= 0
        ? requestedStep
        : FORMATION_RANGE_STEP_METERS,
    ),
  ));

  const sides = [];
  for (let index = 0; index < 2; index += 1) {
    const side = spawnFleetSide(
      alliances[index],
      index,
      systemID,
      position,
      lineHulls,
      shipClass,
      separationMeters,
    );
    if (!side.success) {
      // Half a duel is a fleet with nothing to fight and nothing steering it.
      for (const staged of sides) {
        destroyHulls([staged.fcEntityID, ...staged.memberEntityIDs]);
      }
      return {
        success: false,
        errorMsg: `${alliances[index].definition.allianceTicker}: ${side.errorMsg}`,
        cleared,
      };
    }
    sides.push(side);
  }

  const nowMs = Date.now();
  liveDuel = {
    systemID,
    shipClass,
    kind: "FC duel",
    separationMeters,
    stationStepMeters,
    startedAtMs: nowMs,
    endedAtMs: 0,
    winnerKey: null,
    // One fleet a side. The FC duel's line is one class and one role by
    // construction, so there is nothing here to split -- which is the case the
    // per-class split was asked to leave alone.
    fleets: sides.map((side, index) => buildFleetRecord({
      sideIndex: index,
      allianceKey: alliances[index].key,
      allianceName: alliances[index].definition.allianceName,
      ticker: alliances[index].definition.allianceTicker,
      shipClass,
      fcEntityID: side.fcEntityID,
      memberEntityIDs: side.memberEntityIDs,
      stationStepMeters,
      nowMs,
    })),
  };

  const scene = resolveScene(systemID);
  for (const fleet of liveDuel.fleets) {
    captureBaseSpeeds(scene, fleet);
    enterForming(scene, fleet, nowMs);
  }
  startTicking();

  log.info(
    `[AllianceAI] FC duel in ${systemID}: ` +
    liveDuel.fleets
      .map((fleet) => `${fleet.ticker} 1+${fleet.memberEntityIDs.length}`)
      .join(" vs ") +
    `, ${Math.round(separationMeters / 100) / 10} km apart, ` +
    `${stationStepMeters} m between stations` +
    (cleared > 0 ? ` (cleared ${cleared} from the last one)` : ""),
  );

  return { success: true, cleared, duel: describeFcDuel() };
}

// ---------------------------------------------------------------------------
// The mixed-doctrine duel
// ---------------------------------------------------------------------------

// How far apart one side's own fleets stage. Each class-and-role fleet is its
// own cluster with its own commander, so they need room to form up without
// shuffling through each other -- and they want to be near enough that the fight
// is still one fight on one grid. Well clear of LINE_CLUSTER_RADIUS_METERS,
// nowhere near the separation between the two sides.
const SUBFLEET_STAGING_STEP_METERS = 4_000;

// One fleet of the mixed duel: a tank-only commander of this fleet's own class,
// plus the hulls of one class-and-role batch anchored on it.
//
// This used to be one commander per *side* over a line that mixed every class
// and role the caller asked for. That fleet had no single answer to any of the
// questions the supervisor asks it: a battleship sniper line fights at 76 km and
// a cruiser brawler pack at 10, they sail at different paces, and one battle line
// laid at one separation cannot serve both. So the split is per batch, and each
// batch gets a commander flying its own class rather than the heaviest hull on
// the side -- a cruiser fleet anchored on a battleship FC would out-tank the
// line it leads and outrun it in the bargain.
function spawnMixedFleet(
  side,
  sideIndex,
  fleetIndex,
  fleetCount,
  batch,
  systemID,
  observerPosition,
  separationMeters,
) {
  const ticker = side.definition.allianceTicker;
  const composition = mixedComposition(side, batch.shipClass);
  const profileID = composition && composition[batch.role];
  if (!composition || !profileID) {
    return {
      success: false,
      errorMsg: `no ${batch.shipClass} ${batch.role} doctrine for ${side.key}`,
    };
  }

  const direction = sideIndex === 0 ? -1 : 1;
  // Fleets fan out along Z, centred on the side's own staging point, so the
  // whole order of battle stays symmetric about the observer however many
  // fleets a side brought.
  const laneOffset = (fleetIndex - ((fleetCount - 1) / 2)) * SUBFLEET_STAGING_STEP_METERS;
  const fcPosition = {
    x: (Number(observerPosition.x) || 0) + direction * (separationMeters / 2),
    y: Number(observerPosition.y) || 0,
    z: (Number(observerPosition.z) || 0) + OBSERVER_STANDOFF_METERS + laneOffset,
  };

  const label =
    `${MIXED_CLASS_LABEL[batch.shipClass]} ${MIXED_ROLE_LABEL[batch.role]}`;

  const fc = spawnBatch(
    side,
    composition.fc,
    1,
    systemID,
    fcPosition,
    `${ticker} ${label} Commander`,
    [{ position: fcPosition }],
  );
  if (!fc.success) {
    return { success: false, errorMsg: `${label} FC hull: ${fc.errorMsg}` };
  }

  const spawned = spawnBatch(
    side,
    profileID,
    batch.amount,
    systemID,
    fcPosition,
    `${ticker} ${label}`,
    lineSpawnStates(fcPosition, batch.amount),
  );
  if (!spawned.success) {
    destroyHulls(fc.entityIDs);
    return { success: false, errorMsg: `${label}: ${spawned.errorMsg}` };
  }

  return {
    success: true,
    fcEntityID: fc.entityIDs[0],
    memberEntityIDs: spawned.entityIDs,
    shipClass: batch.shipClass,
    role: batch.role,
    label,
    compositionText: `${batch.amount} ${label.toLowerCase()}`,
  };
}

// Every fleet one side brings, in the plan's order. Snipers before brawlers and
// the heaviest class first, which is the order `mixedBatchPlan` already returns
// them in -- it no longer decides which hull the commander flies, because every
// fleet now has a commander of its own class, but it still decides which fleet
// stages nearest the middle of the side's lane.
function spawnMixedSide(side, sideIndex, systemID, observerPosition, plan, separationMeters) {
  const fleets = [];
  for (let index = 0; index < plan.batches.length; index += 1) {
    const staged = spawnMixedFleet(
      side,
      sideIndex,
      index,
      plan.batches.length,
      plan.batches[index],
      systemID,
      observerPosition,
      separationMeters,
    );
    if (!staged.success) {
      for (const built of fleets) {
        destroyHulls([built.fcEntityID, ...built.memberEntityIDs]);
      }
      return { success: false, errorMsg: staged.errorMsg };
    }
    fleets.push(staged);
  }
  if (fleets.length <= 0) {
    return { success: false, errorMsg: "no fleets in the order of battle" };
  }
  return { success: true, fleets };
}

/**
 * Stage Amarr against Caldari on the observer's grid, **one fleet per class and
 * role**, each with a commander of its own class.
 *
 * `options.sides` is the order of battle, left side first: two entries of
 * `{ battleship: { sniper, brawler }, cruiser: { sniper, brawler } }`. Left is
 * always Amarr and right is always Caldari, and the two sides need not match --
 * five sniper battleships and ten brawler cruisers against fifteen sniper
 * battleships is a legal fight. Callers that predate the per-role counts can
 * still send `lineHullsPerSide` and `shipClass` for the old symmetric split.
 *
 * Four asked-for batches a side is four fleets a side and four commanders, so a
 * full order of battle puts eight fleets on grid. Each one forms up in its own
 * lane, lays its own battle line at its own range, and calls its own target --
 * preferring the enemy fleet of its own class, so battleship snipers end up
 * shooting battleship snipers rather than whatever is nearest.
 *
 * It is a demonstration of the fleet-movement doctrine's role bands, not a
 * fight between the POC's alliances -- the two sides are unowned, tagged on two
 * distinct combat teams, and the war carries on around them. One staged fight
 * at a time, shared with the FC duel: the next press clears the last one first.
 */
function spawnMixedDuel(options = {}) {
  const systemID = Number(options.systemID) || 0;
  const position = options.position;
  if (!systemID || !position) {
    return { success: false, errorMsg: "a systemID and a position are required" };
  }

  const asked = Array.isArray(options.sides) ? options.sides : null;
  let orders;
  if (asked) {
    orders = [asked[0] || {}, asked[1] || {}];
  } else {
    const lineHulls = Math.max(1, Number(options.lineHullsPerSide) || FC_FLEET_LINE_SIZE);
    const shipClass = catalog.normalizeShipClass(options.shipClass);
    if (shipClass !== catalog.SHIP_CLASS.BATTLESHIP && shipClass !== catalog.SHIP_CLASS.CRUISER) {
      return {
        success: false,
        errorMsg: `the mixed doctrine is authored for battleships and cruisers, not ${shipClass}`,
      };
    }
    const order = symmetricMixedOrder(lineHulls, shipClass);
    orders = [order, order];
  }

  // Refuse a class or role there is no doctrine for, by name (issue 639); mixedBatchPlan would
  // otherwise skip it without a word.
  const unknown = [];
  orders.forEach((order) => {
    for (const [shipClass, counts] of Object.entries(order || {})) {
      const classKnown = MIXED_CLASSES.includes(shipClass);
      for (const [role, raw] of Object.entries(counts && typeof counts === "object" ? counts : {})) {
        if (Math.trunc(Number(raw) || 0) <= 0) continue;
        if (!classKnown || !MIXED_ROLES.includes(role)) unknown.push(`${shipClass}.${role}`);
      }
    }
  });
  if (unknown.length > 0) {
    return {
      success: false,
      errorMsg: `no mixed doctrine for ${[...new Set(unknown)].join(", ")} -- classes: ${MIXED_CLASSES.join(", ")}; ` +
        `roles: ${MIXED_ROLES.join(", ")}`,
    };
  }

  const plans = orders.map(mixedBatchPlan);
  const emptySide = plans.findIndex((plan) => plan.total <= 0);
  if (emptySide >= 0) {
    return {
      success: false,
      errorMsg: `${MIXED_SIDES[emptySide].definition.allianceName} has no hulls in it -- ` +
        "each side needs at least one sniper or brawler",
    };
  }

  // Nothing is destroyed until the request is known to be answerable, so a
  // typo cannot cost the fight already on grid.
  const cleared = clearFcDuel();

  const separationMeters = Math.round(Math.max(
    MIN_DUEL_SEPARATION_METERS,
    Math.min(
      MAX_DUEL_SEPARATION_METERS,
      Number(options.separationMeters) || DUEL_SEPARATION_METERS,
    ),
  ));
  const requestedStep = Number(options.stationStepMeters);
  const stationStepMeters = Math.round(Math.max(
    0,
    Math.min(
      MAX_FORMATION_RANGE_STEP_METERS,
      Number.isFinite(requestedStep) && requestedStep >= 0
        ? requestedStep
        : FORMATION_RANGE_STEP_METERS,
    ),
  ));

  const sides = [];
  for (let index = 0; index < 2; index += 1) {
    const side = spawnMixedSide(
      MIXED_SIDES[index],
      index,
      systemID,
      position,
      plans[index],
      separationMeters,
    );
    if (!side.success) {
      // Half a duel is a fleet with nothing to fight and nothing steering it.
      for (const staged of sides.flatMap((entry) => entry.fleets)) {
        destroyHulls([staged.fcEntityID, ...staged.memberEntityIDs]);
      }
      return {
        success: false,
        errorMsg: `${MIXED_SIDES[index].definition.allianceTicker}: ${side.errorMsg}`,
        cleared,
      };
    }
    sides.push(side);
  }

  const nowMs = Date.now();
  liveDuel = {
    systemID,
    // The heaviest hull on the field, for the one-word summary; the per-fleet
    // rows are what actually say who brought what.
    shipClass: MIXED_CLASSES.find(
      (candidate) => plans.some(
        (plan) => plan.batches.some((batch) => batch.shipClass === candidate),
      ),
    ) || catalog.SHIP_CLASS.BATTLESHIP,
    kind: "Mixed doctrine duel",
    separationMeters,
    stationStepMeters,
    startedAtMs: nowMs,
    endedAtMs: 0,
    winnerKey: null,
    // Flattened across both sides. `sideIndex` is what keeps them apart, and it
    // is the only thing the supervisor uses to decide who may shoot whom.
    fleets: sides.flatMap((side, index) => side.fleets.map((staged) => buildFleetRecord({
      sideIndex: index,
      allianceKey: MIXED_SIDES[index].key,
      allianceName: MIXED_SIDES[index].definition.allianceName,
      ticker: MIXED_SIDES[index].definition.allianceTicker,
      label: staged.label,
      shipClass: staged.shipClass,
      role: staged.role,
      compositionText: staged.compositionText,
      fcEntityID: staged.fcEntityID,
      memberEntityIDs: staged.memberEntityIDs,
      stationStepMeters,
      nowMs,
    }))),
  };

  const scene = resolveScene(systemID);
  for (const fleet of liveDuel.fleets) {
    captureBaseSpeeds(scene, fleet);
    enterForming(scene, fleet, nowMs);
  }
  startTicking();

  log.info(
    `[AllianceAI] mixed doctrine duel in ${systemID}: ` +
    [0, 1]
      .map((sideIndex) => {
        const fleets = liveDuel.fleets.filter((fleet) => fleet.sideIndex === sideIndex);
        return `${MIXED_SIDES[sideIndex].definition.allianceTicker} ` +
          `${fleets.length} fleets (${describeBatches(plans[sideIndex].batches)})`;
      })
      .join(" vs ") +
    `, ${Math.round(separationMeters / 100) / 10} km apart` +
    (cleared > 0 ? ` (cleared ${cleared} from the last one)` : ""),
  );

  return { success: true, cleared, duel: describeFcDuel() };
}

module.exports = {
  FC_FLEET_LINE_SIZE,
  FC_TICK_MS,
  ANCHOR_RANGE_METERS,
  FORMATION_RANGE_STEP_METERS,
  MAX_FORMATION_RANGE_STEP_METERS,
  DUEL_SEPARATION_METERS,
  MIN_DUEL_SEPARATION_METERS,
  MAX_DUEL_SEPARATION_METERS,
  ENGAGEMENT_OPTIMAL_FRACTION,
  DEFAULT_ENGAGEMENT_RANGE_METERS,
  REPOSITION_PROP_ACTIVATE_MARGIN_METERS,
  REPOSITION_PROP_DEACTIVATE_MARGIN_METERS,
  REPOSITION_COAST_SECONDS,
  TOW_RANGE_METERS,
  REGROUP_RANGE_METERS,
  PHASE,
  spawnFcDuel,
  clearFcDuel,
  describeFcDuel,
  MIXED_SIDES,
  MIXED_ROLES,
  MIXED_CLASSES,
  MAX_MIXED_HULLS_PER_SIDE,
  spawnMixedDuel,
  clearMixedDuel: clearFcDuel,
  // The supervisor alone, for a fleet someone else spawns and ticks: player
  // corp combat ops fly their members' hulls on it. Nothing here touches the
  // duel, its timer or the alliances.
  external: Object.freeze({
    PHASE,
    FC_TICK_MS,
    FORMATION_RANGE_STEP_METERS,
    buildFleetRecord,
    ensureFleetLeader,
    enterForming,
    superviseFleet,
    targetTiers, // Player corp ops: see targetTiers
  }),
  __testing: {
    tick,
    superviseDuel,
    resolveOpposingFleet,
    pickTarget,
    repositionPropRanges,
    enterForming,
    engage,
    syncFleetOrders,
    ensureRoster,
    superviseFleet, // Player corp ops: the escape tests drive whole passes
    liveMemberIDs, // player corp ops
    fcAlive, // player corp ops
    layBattleLine,
    resolveLinePlans,
    isSupportFleet,
    resolveLineAnchor,
    sideRoleLookup,
    logFleetState,
    lineHasContact,
    rosterStation,
    ensureFleetLeader,
    lineCruiseSpeedMetersPerSecond,
    brawlerApproachPoint,
    applyFcSpeed,
    isFormed,
    measureLineWeaponRange,
    resolveEngagementRangeMeters,
    memberFormingOverrides,
    memberEngagedOverrides,
    fcFormingOverrides,
    fcEngagedOverrides,
    getLiveDuel: () => liveDuel,
    setSceneResolver(resolver) {
      resolveScene = resolver || ((systemID) => fleets.getScene(systemID));
    },
    setEquipmentResolver(resolver) {
      resolveEquipment = resolver
        || (() => engine.npcEquipment);
    },
    reset() {
      stopTicking();
      liveDuel = null;
    },
  },
};
