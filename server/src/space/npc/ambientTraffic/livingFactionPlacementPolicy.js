"use strict";

// Faction-first placement is deliberately its own policy.  A flight family is
// a budget and a movement container; a role is the work one pilot performs in
// that container.  Keeping those axes separate is what lets the population
// retain its existing six family shares while adding the four roles that had
// no producer.

const path = require("path");
const roleTaxonomy = require(path.join(__dirname, "../governance/roleTaxonomy"));
const affiliations = require(path.join(__dirname, "./livingUniverseAffiliations"));
const empireEmployers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));

const ALLOCATION_POLICY_REVISION = 3;

const POPULATION_BLOCKS = Object.freeze([
  "travel", "hauling_market", "manufacturer", "mining_support_salvage", "combat",
]);
const COMBAT_ROLES = Object.freeze(["escort", "police", "highsec_pirate", "combat"]);
const COMBAT_FORMATION_SIZES = Object.freeze({
  escort: 3,
  police: 3,
  highsec_pirate: 4,
  combat: 3,
});
// Every role has an authored flight size policy.  The planner must not turn a
// remainder into an arbitrary one-to-four flight: a role pack is a declared
// operational unit, and its group must exist in the doctrine catalog.
const ROLE_PACK_SIZES = Object.freeze({
  shuttle: Object.freeze([1]),
  courier: Object.freeze([1]),
  market_operator: Object.freeze([1]),
  manufacturer: Object.freeze([2, 4]),
  hauler: Object.freeze([1, 3]),
  miner: Object.freeze([1, 4]),
  mining_support: Object.freeze([1, 4]),
  salvager: Object.freeze([1, 3]),
  escort: Object.freeze([3]),
  police: Object.freeze([3, 4]),
  highsec_pirate: Object.freeze([4]),
  combat: Object.freeze([3]),
});
const COMBAT_FORMATION_WEIGHTS = Object.freeze([14, 12, 8, 12]);
const SALVAGE_WING_ESCORTS = 2;
const BLOCK_ROLE_MEMBERS = Object.freeze({
  travel: Object.freeze(["shuttle", "courier"]),
  hauling_market: Object.freeze(["hauler", "market_operator"]),
  manufacturer: Object.freeze(["manufacturer"]),
  mining_support_salvage: Object.freeze(["miner", "mining_support", "salvager"]),
  combat: COMBAT_ROLES,
});

const ACTIVE_FACTION_IDS = Object.freeze([
  affiliations.FACTIONS.CALDARI_STATE.factionID,
  affiliations.FACTIONS.MINMATAR_REPUBLIC.factionID,
  affiliations.FACTIONS.AMARR_EMPIRE.factionID,
  affiliations.FACTIONS.GALLENTE_FEDERATION.factionID,
  affiliations.FACTIONS.GURISTAS_PIRATES.factionID,
  affiliations.FACTIONS.ANGEL_CARTEL.factionID,
  affiliations.FACTIONS.BLOOD_RAIDER_COVENANT.factionID,
  affiliations.FACTIONS.SANSHAS_NATION.factionID,
  affiliations.FACTIONS.SERPENTIS.factionID,
]);

const EMPIRE_FACTION_IDS = Object.freeze(ACTIVE_FACTION_IDS.slice(0, 4));
const PIRATE_FACTION_IDS = Object.freeze(ACTIVE_FACTION_IDS.slice(4));
// Native registry identities with owned stations. Registered HQ is not hosting:
// Malakim Zealots and Commando Guri own no stations in the installed reference
// and cannot be admitted through their borrowed HQ address. The real territory
// planner still requires legal security, connected routes and staging reach.
const PIRATE_EMPLOYERS = Object.freeze({
  500010: Object.freeze([1000127, 1000141]),
  500011: Object.freeze([1000138, 1000124, 1000133, 1000136]),
  500012: Object.freeze([1000134]),
  500019: Object.freeze([1000162, 1000161]),
  500020: Object.freeze([1000135, 1000157]),
});
const ACTIVE_FACTION_NAMES = Object.freeze(ACTIVE_FACTION_IDS.map(factionID => (
  Object.values(affiliations.FACTIONS).find(faction => faction.factionID === factionID)?.factionName ||
  String(factionID)
)));

const SUPPORTED_POPULATION_TIERS = Object.freeze([1_000, 2_000, 3_000, 4_000, 5_000]);
// Owner, 15 Nov 2026: above 5,000 the population moves in steps of 5,000. These
// sizes have recorded tables too. They were generated once from the formulas
// (`formulaPopulationTables`) and tests/populationSizeLadder.test.js holds them
// to those formulas, so a 20,000-pilot world neither runs the combat formation
// search at start-up nor can a later refactor move a remainder between factions.
const LARGE_POPULATION_TIERS = Object.freeze([10_000, 15_000, 20_000]);
const RECORDED_POPULATION_TIERS = Object.freeze([
  ...SUPPORTED_POPULATION_TIERS, ...LARGE_POPULATION_TIERS,
]);
const MINIMUM_POLICY_POPULATION = 400;

// These are the published #189 block totals. The two halved source blocks are
// intentionally represented by `ceilingHalf` below for non-tier fixtures;
// the supported tiers are recorded data so a later arithmetic refactor cannot
// silently move a remainder between named factions.
const FIXED_GLOBAL_BLOCK_TOTALS = Object.freeze({
  1_000: Object.freeze({ travel: 40, hauling_market: 138, manufacturer: 90,
    mining_support_salvage: 324, combat: 408 }),
  2_000: Object.freeze({ travel: 80, hauling_market: 298, manufacturer: 90,
    mining_support_salvage: 564, combat: 968 }),
  3_000: Object.freeze({ travel: 120, hauling_market: 458, manufacturer: 90,
    mining_support_salvage: 804, combat: 1_528 }),
  4_000: Object.freeze({ travel: 160, hauling_market: 618, manufacturer: 90,
    mining_support_salvage: 1_044, combat: 2_088 }),
  5_000: Object.freeze({ travel: 200, hauling_market: 778, manufacturer: 90,
    mining_support_salvage: 1_284, combat: 2_648 }),
  10_000: Object.freeze({ travel: 400, hauling_market: 1_578, manufacturer: 90,
    mining_support_salvage: 2_484, combat: 5_448 }),
  15_000: Object.freeze({ travel: 600, hauling_market: 2_378, manufacturer: 90,
    mining_support_salvage: 3_684, combat: 8_248 }),
  20_000: Object.freeze({ travel: 800, hauling_market: 3_178, manufacturer: 90,
    mining_support_salvage: 4_884, combat: 11_048 }),
});

const FIXED_MINING_SUPPORT_TOTALS = Object.freeze({
  1_000: 25,
  2_000: 45,
  3_000: 65,
  4_000: 84,
  5_000: 104,
  10_000: 203,
  15_000: 302,
  20_000: 400,
});

// Faction order is policy data: Caldari, Minmatar, Amarr, Gallente, Guristas,
// Angel, Blood Raiders, Sansha and Serpentis. The rows below are the exact
// generated tables for every supported tier. Extra pilots are assigned to
// named factions by these rows, never by a runtime cursor or cohort state.
const FIXED_FACTION_BLOCK_ROWS = Object.freeze({
  1_000: Object.freeze([
    [4, 15, 10, 36, 46], [4, 15, 10, 36, 46], [4, 15, 10, 36, 46],
    [4, 15, 10, 36, 46], [4, 15, 10, 36, 46], [5, 16, 10, 36, 44],
    [5, 15, 10, 36, 46], [5, 15, 10, 36, 45], [5, 17, 10, 36, 43],
  ].map(row => Object.freeze(row))),
  2_000: Object.freeze([
    [10, 33, 10, 63, 107], [10, 33, 10, 63, 107], [9, 33, 10, 63, 107],
    [9, 33, 10, 63, 107], [9, 33, 10, 62, 108], [9, 33, 10, 62, 108],
    [8, 34, 10, 62, 108], [8, 33, 10, 63, 108], [8, 33, 10, 63, 108],
  ].map(row => Object.freeze(row))),
  3_000: Object.freeze([
    [14, 51, 10, 90, 169], [14, 51, 10, 90, 169], [14, 51, 10, 89, 170],
    [13, 51, 10, 89, 170], [13, 51, 10, 89, 170], [13, 51, 10, 89, 170],
    [13, 51, 10, 89, 170], [13, 51, 10, 89, 170], [13, 50, 10, 90, 170],
  ].map(row => Object.freeze(row))),
  4_000: Object.freeze([
    [19, 68, 10, 116, 232], [19, 68, 10, 116, 232], [19, 68, 10, 116, 232],
    [18, 69, 10, 116, 232], [17, 69, 10, 116, 232], [17, 69, 10, 116, 232],
    [17, 69, 10, 116, 232], [17, 69, 10, 116, 232], [17, 69, 10, 116, 232],
  ].map(row => Object.freeze(row))),
  5_000: Object.freeze([
    [23, 87, 10, 142, 294], [23, 86, 10, 143, 294], [22, 87, 10, 143, 294],
    [22, 87, 10, 143, 294], [22, 87, 10, 143, 294], [22, 86, 10, 143, 294],
    [22, 86, 10, 143, 294], [22, 86, 10, 142, 295], [22, 86, 10, 142, 295],
  ].map(row => Object.freeze(row))),
  10_000: Object.freeze([
    [45, 176, 10, 276, 606], [45, 176, 10, 276, 606], [45, 176, 10, 276, 606],
    [45, 175, 10, 276, 605], [44, 175, 10, 276, 605], [44, 175, 10, 276, 605],
    [44, 175, 10, 276, 605], [44, 175, 10, 276, 605], [44, 175, 10, 276, 605],
  ].map(row => Object.freeze(row))),
  15_000: Object.freeze([
    [67, 265, 10, 410, 917], [67, 265, 10, 410, 917], [67, 264, 10, 410, 917],
    [67, 264, 10, 409, 917], [67, 264, 10, 409, 916], [67, 264, 10, 409, 916],
    [66, 264, 10, 409, 916], [66, 264, 10, 409, 916], [66, 264, 10, 409, 916],
  ].map(row => Object.freeze(row))),
  20_000: Object.freeze([
    [89, 354, 10, 543, 1_228], [89, 353, 10, 543, 1_228], [89, 353, 10, 543, 1_228],
    [89, 353, 10, 543, 1_228], [89, 353, 10, 543, 1_228], [89, 353, 10, 543, 1_227],
    [89, 353, 10, 542, 1_227], [89, 353, 10, 542, 1_227], [88, 353, 10, 542, 1_227],
  ].map(row => Object.freeze(row))),
});

// Mining support is a fixed named-faction table as well. Every row is at
// least one support pilot; these particular rows preserve the published 25,
// 45, 65, 84 and 104 global role totals (203, 302 and 400 at 10,000-20,000)
// without rotating the remainder.
const FIXED_MINING_SUPPORT_ROWS = Object.freeze({
  1_000: Object.freeze([3, 3, 3, 3, 3, 3, 3, 2, 2]),
  2_000: Object.freeze([5, 5, 5, 5, 5, 5, 5, 5, 5]),
  3_000: Object.freeze([8, 8, 7, 7, 7, 7, 7, 7, 7]),
  4_000: Object.freeze([10, 10, 10, 9, 9, 9, 9, 9, 9]),
  5_000: Object.freeze([12, 12, 12, 12, 12, 11, 11, 11, 11]),
  10_000: Object.freeze([23, 23, 23, 23, 23, 22, 22, 22, 22]),
  15_000: Object.freeze([34, 34, 34, 34, 34, 33, 33, 33, 33]),
  20_000: Object.freeze([45, 45, 45, 45, 44, 44, 44, 44, 44]),
});

// Combat quotas are a separate public policy surface for Agent 3. The 1,000
// table is issue #189's exact subdivision. Later tiers use fixed, recorded
// whole-number subdivisions with the same four formation columns: escort,
// police, four-ship gang and combat. These numbers are bookkeeping for
// deterministic population allocation, not a gameplay-balance claim.
//
// The gang column is a faction kind's four-ship formation. A pirate faction
// flies it as `highsec_pirate` raiders; an empire flies it as four-ship police
// patrols, so an empire's police quota is its police and gang columns together
// and it fields no raiders (`factionFieldsRole`).
const FIXED_COMBAT_ROLE_ROWS = Object.freeze({
  1_000: Object.freeze([
    [14, 12, 8, 12], [14, 12, 8, 12], [14, 12, 8, 12], [14, 12, 8, 12],
    [14, 12, 8, 12], [14, 9, 12, 9], [14, 12, 8, 12], [11, 9, 16, 9],
    [14, 12, 8, 9],
  ].map(row => Object.freeze(row))),
  2_000: Object.freeze([
    [32, 27, 24, 24], [32, 27, 24, 24], [32, 27, 24, 24], [32, 27, 24, 24],
    [35, 30, 16, 27], [35, 30, 16, 27], [35, 30, 16, 27], [35, 30, 16, 27],
    [35, 30, 16, 27],
  ].map(row => Object.freeze(row))),
  3_000: Object.freeze([
    [53, 42, 32, 42], [53, 42, 32, 42], [56, 45, 24, 45], [56, 45, 24, 45],
    [56, 45, 24, 45], [56, 45, 24, 45], [56, 45, 24, 45], [56, 45, 24, 45],
    [56, 45, 24, 45],
  ].map(row => Object.freeze(row))),
  4_000: Object.freeze([
    [71, 60, 44, 57], [71, 60, 44, 57], [71, 60, 44, 57], [71, 60, 44, 57],
    [71, 60, 44, 57], [71, 60, 44, 57], [71, 60, 44, 57], [71, 60, 44, 57],
    [71, 60, 44, 57],
  ].map(row => Object.freeze(row))),
  5_000: Object.freeze([
    [92, 75, 52, 75], [92, 75, 52, 75], [92, 75, 52, 75], [92, 75, 52, 75],
    [92, 75, 52, 75], [92, 75, 52, 75], [92, 75, 52, 75], [89, 75, 56, 75],
    [89, 75, 56, 75],
  ].map(row => Object.freeze(row))),
  10_000: Object.freeze([
    [188, 159, 100, 159], [188, 159, 100, 159], [188, 159, 100, 159], [185, 156, 108, 156],
    [185, 156, 108, 156], [185, 156, 108, 156], [185, 156, 108, 156], [185, 156, 108, 156],
    [185, 156, 108, 156],
  ].map(row => Object.freeze(row))),
  15_000: Object.freeze([
    [281, 240, 156, 240], [281, 240, 156, 240], [281, 240, 156, 240], [281, 240, 156, 240],
    [278, 237, 164, 237], [278, 237, 164, 237], [278, 237, 164, 237], [278, 237, 164, 237],
    [278, 237, 164, 237],
  ].map(row => Object.freeze(row))),
  20_000: Object.freeze([
    [374, 321, 212, 321], [374, 321, 212, 321], [374, 321, 212, 321], [374, 321, 212, 321],
    [374, 321, 212, 321], [377, 321, 208, 321], [377, 321, 208, 321], [377, 321, 208, 321],
    [377, 321, 208, 321],
  ].map(row => Object.freeze(row))),
});

function ceilingHalf(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new TypeError(`Cannot halve non-finite value ${value}`);
  return Math.ceil(number / 2);
}

function normalizePopulationTarget(populationTarget) {
  const target = Math.max(1, Math.trunc(Number(populationTarget) || 1));
  if (target < MINIMUM_POLICY_POPULATION) {
    throw new RangeError(`Population policy requires at least ${MINIMUM_POLICY_POPULATION} pilots; got ${target}`);
  }
  return target;
}

function calculatedGlobalBlockTotals(target) {
  // These are the original combined shuttle/courier and hauler/market blocks
  // after the resolved ceiling halving rule. At the published tiers the
  // source values are 80/275 through 400/1555, so 275/2 is 138, not 137.
  const travel = Math.max(18, ceilingHalf(Math.round(target * 8 / 100)));
  const haulingMarket = Math.max(18, ceilingHalf(Math.round(target * 32 / 100) - 45));
  const manufacturer = 90;
  const miningSupportSalvage = Math.round(target * 24 / 100 + 84);
  const combat = target - travel - haulingMarket - manufacturer - miningSupportSalvage;
  return { travel, hauling_market: haulingMarket, manufacturer,
    mining_support_salvage: miningSupportSalvage, combat };
}

function fixedOrCalculatedBlockTotals(target) {
  return FIXED_GLOBAL_BLOCK_TOTALS[target]
    ? { ...FIXED_GLOBAL_BLOCK_TOTALS[target] }
    : calculatedGlobalBlockTotals(target);
}

function apportionFixed(total) {
  const base = Math.floor(total / ACTIVE_FACTION_IDS.length);
  const remainder = total - base * ACTIVE_FACTION_IDS.length;
  return ACTIVE_FACTION_IDS.map((_factionID, index) => base + (index < remainder ? 1 : 0));
}

function weightedFixedSplit(total, weights = [14, 12, 8, 12], floors = []) {
  const floorTotal = floors.reduce((sum, floor) => sum + floor, 0);
  if (floorTotal > total) throw new RangeError(`Cannot fit fixed role floors into ${total}`);
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
  const remainderTotal = total - floorTotal;
  const counts = weights.map((weight, index) => (
    (floors[index] || 0) + Math.floor(remainderTotal * weight / weightTotal)
  ));
  let remaining = total - counts.reduce((sum, count) => sum + count, 0);
  const fractions = weights.map((weight, index) => ({
    index,
    fraction: remainderTotal * weight / weightTotal - (counts[index] - (floors[index] || 0)),
  })).sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  for (let index = 0; index < remaining; index += 1) counts[fractions[index].index] += 1;
  return counts;
}

// Owner Q10-S, 29 Oct 2026. Applied only by the opted-in lore population pass.
const LORE_POLICE_SHARES = Object.freeze({ anti_pirate_response: 40,
  ratter_security_patrol: 25, heavy_response: 20, escort: 15 });
// The owner's existing smallest/fastest choice also applies to lore wings.
function preferLoreTackler(candidate, current) {
  return !current || candidate.mass < current.mass ||
    (candidate.mass === current.mass && candidate.speed > current.speed);
}
function lorePoliceSubprofileTargets(total) {
  const entries = Object.entries(LORE_POLICE_SHARES);
  const counts = weightedFixedSplit(Math.max(0, Math.trunc(Number(total) || 0)), entries.map(([,weight]) => weight));
  return Object.fromEntries(entries.map(([name],index) => [name,counts[index]]));
}

// Allocate duties inside the inherited tier strata. Whole-wing tier deals are
// ordered in the planner; assigning contiguous duty blocks to actor IDs would
// otherwise put every specialist in patrol/logistics and none in heavy response.
function lorePoliceDuties(actors) {
  const remaining = lorePoliceSubprofileTargets(actors.length), names = Object.keys(LORE_POLICE_SHARES);
  const result = new Map(), strata = new Map();
  for (const actor of actors) {
    const held = actor.loreFleetRevision === 1 && actor.loreFleetSubprofile;
    if (Object.hasOwn(remaining, held)) {
      result.set(actor.actorID, held); remaining[held] -= 1;
    } else {
      const tier = roleTaxonomy.normalizeSkillTier(actor.skillTier);
      if (!strata.has(tier)) strata.set(tier, []);
      strata.get(tier).push(actor);
    }
  }
  for (const tier of ["specialist", "experienced", "competent", "entry", ""]) {
    const rows = (strata.get(tier) || []).sort((a,b) => String(a.actorID).localeCompare(String(b.actorID)));
    if (!rows.length) continue;
    const ideal = names.map(name => rows.length * LORE_POLICE_SHARES[name] / 100);
    const counts = names.map((name,index) => Math.max(0,Math.min(remaining[name],Math.floor(ideal[index]))));
    for (let total = counts.reduce((sum,count) => sum+count,0); total < rows.length; total++) {
      let best = -1;
      for (let index=0; index<names.length; index++) if (counts[index] < remaining[names[index]] &&
          (best < 0 || ideal[index]-counts[index] > ideal[best]-counts[best])) best=index;
      if (best < 0) throw new Error("LORE_POLICE_DUTY_QUOTA_EXHAUSTED");
      counts[best] += 1;
    }
    const carry = names.map(() => 0), assigned = names.map(() => 0);
    for (const actor of rows) {
      let best = -1;
      for (let index=0; index<names.length; index++) {
        carry[index] += counts[index];
        if (assigned[index] < counts[index] && (best<0 || carry[index]>carry[best])) best=index;
      }
      result.set(actor.actorID,names[best]); assigned[best] += 1; carry[best] -= rows.length;
    }
    names.forEach((name,index) => { remaining[name] -= counts[index]; });
  }
  return result;
}

// Owner #308 ("fair mix per faction"): lore-world miners and mining support are
// dealt 20/40/30/10 entry/competent/experienced/specialist inside each faction.
// Largest remainder, deterministic by actorID; pilots already holding a lore
// tier (`held` actor IDs) keep it and count against the target.
const LORE_ROLE_TIER_SHARES = Object.freeze({ entry: 20, competent: 40, experienced: 30, specialist: 10 });
function loreRoleTierDeal(actors, held = new Set()) {
  const names = Object.keys(LORE_ROLE_TIER_SHARES), result = new Map();
  const ideal = names.map(name => actors.length * LORE_ROLE_TIER_SHARES[name] / 100);
  const target = ideal.map(Math.floor);
  for (let total = target.reduce((sum, n) => sum + n, 0); total < actors.length; total++) {
    let best = 0;
    for (let i = 1; i < names.length; i++) if (ideal[i] - target[i] > ideal[best] - target[best]) best = i;
    target[best] += 1;
  }
  const need = new Map(names.map((name, i) => [name, target[i]])), free = [];
  const rows = [...actors].sort((a, b) => String(a.actorID).localeCompare(String(b.actorID)));
  for (const actor of rows) {
    const tier = held.has(actor.actorID) ? roleTaxonomy.normalizeSkillTier(actor.skillTier) : "";
    if (need.has(tier)) { result.set(actor.actorID, tier); need.set(tier, Math.max(0, need.get(tier) - 1)); }
    else free.push(actor);
  }
  for (const actor of free) {
    let best = names[0];
    for (const name of names) if (need.get(name) > need.get(best)) best = name;
    result.set(actor.actorID, best); need.set(best, Math.max(0, need.get(best) - 1));
  }
  return result;
}

function compareFormationCandidates(left, right) {
  if (!right) return true;
  if (left.score !== right.score) return left.score < right.score;
  if (left.absoluteError !== right.absoluteError) {
    return left.absoluteError < right.absoluteError;
  }
  // COMBAT_ROLES is the policy order. Earlier roles win an otherwise equal
  // allocation, which makes the result independent of object or map order.
  for (let index = 0; index < COMBAT_ROLES.length; index += 1) {
    if (left.formations[index] !== right.formations[index]) {
      return left.formations[index] > right.formations[index];
    }
  }
  return false;
}

// How many formation searches this process has run. The search costs about the
// cube of a faction's combat total; the recorded tables exist so that start-up
// at a recorded size runs none beyond the one-time table check.
let formationSearchCount = 0;

function allocateCombatFormationCounts(combatTotal) {
  formationSearchCount += 1;
  // Search the finite set of whole-formation combinations. The role weights
  // are the bookkeeping preference; the selected combination minimizes the
  // squared pilot-count error against those weights, then absolute error.
  const total = Math.trunc(Number(combatTotal));
  const minimum = SALVAGE_WING_ESCORTS + COMBAT_ROLES.reduce(
    (sum, role) => sum + COMBAT_FORMATION_SIZES[role],
    0,
  );
  if (!Number.isInteger(total) || total < minimum) {
    throw new RangeError(`Combat quota ${combatTotal} cannot contain four complete formations`);
  }
  const weightTotal = COMBAT_FORMATION_WEIGHTS.reduce((sum, weight) => sum + weight, 0);
  const targetPilots = COMBAT_FORMATION_WEIGHTS.map(weight => (
    (total - SALVAGE_WING_ESCORTS) * weight / weightTotal
  ));
  let best = null;
  for (let raider = 1; raider <= Math.floor((total - minimum + 4) / 4); raider += 1) {
    for (let combat = 1; combat <= Math.floor((total - SALVAGE_WING_ESCORTS -
      COMBAT_FORMATION_SIZES.highsec_pirate * raider - 6) / 3); combat += 1) {
      const escortAndPolicePilots = total - SALVAGE_WING_ESCORTS -
        COMBAT_FORMATION_SIZES.highsec_pirate * raider -
        COMBAT_FORMATION_SIZES.combat * combat;
      if (escortAndPolicePilots < 6 || escortAndPolicePilots % 3 !== 0) continue;
      const escortAndPoliceFormations = escortAndPolicePilots / 3;
      for (let escort = 1; escort < escortAndPoliceFormations; escort += 1) {
        const police = escortAndPoliceFormations - escort;
        const formations = [escort, police, raider, combat];
        const pilots = [3 * escort, 3 * police, 4 * raider, 3 * combat];
        const score = pilots.reduce((sum, count, index) => (
          sum + (count - targetPilots[index]) ** 2
        ), 0);
        const absoluteError = pilots.reduce((sum, count, index) => (
          sum + Math.abs(count - targetPilots[index])
        ), 0);
        const candidate = { formations, pilots, score, absoluteError };
        if (compareFormationCandidates(candidate, best)) best = candidate;
      }
    }
  }
  if (!best) throw new Error(`No complete combat formation allocation for ${total} pilots`);
  return Object.freeze({
    total,
    formations: Object.freeze(Object.fromEntries(COMBAT_ROLES.map((role, index) => [
      role, best.formations[index],
    ]))),
    roleCounts: Object.freeze({
      escort: SALVAGE_WING_ESCORTS + best.pilots[0],
      police: best.pilots[1],
      highsec_pirate: best.pilots[2],
      combat: best.pilots[3],
    }),
  });
}

function blockRow(values) {
  if (!Array.isArray(values) || values.length !== POPULATION_BLOCKS.length) {
    throw new Error(`Invalid faction block row: ${JSON.stringify(values)}`);
  }
  return Object.freeze(Object.fromEntries(POPULATION_BLOCKS.map((block, index) => [block, values[index]])));
}

function buildFactionBlockRows(target, blocks) {
  const fixed = FIXED_FACTION_BLOCK_ROWS[target];
  if (fixed) {
    if (fixed.length !== ACTIVE_FACTION_IDS.length) {
      throw new Error(`Invalid fixed faction block table at ${target}`);
    }
    return fixed.map(blockRow);
  }
  return ACTIVE_FACTION_IDS.map((_factionID, index) => blockRow(
    POPULATION_BLOCKS.map(block => apportionFixed(blocks[block])[index]),
  ));
}

function buildMiningSupportRows(target, total) {
  const fixed = FIXED_MINING_SUPPORT_ROWS[target];
  if (fixed) {
    if (fixed.length !== ACTIVE_FACTION_IDS.length) {
      throw new Error(`Invalid fixed mining-support table at ${target}`);
    }
    return [...fixed];
  }
  return apportionFixed(total);
}

function isEmpireFaction(factionID) {
  return EMPIRE_FACTION_IDS.includes(Number(factionID));
}

// Whether a faction's kind fields a role at all. Every faction fields every
// role except that an empire has no raiders.
function factionFieldsRole(factionID, role) {
  return !(role === "highsec_pirate" && isEmpireFaction(factionID));
}

// The role a formation column is flown as by this faction's kind.
function columnRole(factionID, columnIndex) {
  const role = COMBAT_ROLES[columnIndex];
  return role === "highsec_pirate" && isEmpireFaction(factionID) ? "police" : role;
}

// The formation sizes a faction's kind flies a combat role in.
function combatFormationSizes(factionID, role) {
  const sizes = COMBAT_ROLES.flatMap((columnRoleName, index) => (
    columnRole(factionID, index) === role ? [COMBAT_FORMATION_SIZES[columnRoleName]] : []
  ));
  return Object.freeze([...new Set(sizes)].sort((left, right) => left - right));
}

function combatQuotaRow(values, factionID) {
  if (!Array.isArray(values) || values.length !== COMBAT_ROLES.length) {
    throw new Error(`Invalid faction combat quota row: ${JSON.stringify(values)}`);
  }
  const pilots = Object.fromEntries(COMBAT_ROLES.map(role => [role, 0]));
  const formations = Object.fromEntries(COMBAT_ROLES.map(role => [role, []]));
  COMBAT_ROLES.forEach((columnRoleName, index) => {
    const role = columnRole(factionID, index);
    const size = COMBAT_FORMATION_SIZES[columnRoleName];
    const salvageEscorts = columnRoleName === "escort" ? SALVAGE_WING_ESCORTS : 0;
    pilots[role] += values[index];
    // Below 1,000 pilots the split is not whole formations and is never
    // emitted; only the pilot counts are policy there.
    const count = Math.floor((values[index] - salvageEscorts) / size);
    if (count > 0) formations[role].push(Object.freeze({ size, count }));
  });
  return Object.freeze({
    ...pilots,
    formations: Object.freeze(Object.fromEntries(Object.entries(formations)
      .map(([role, entries]) => [role, Object.freeze(entries)]))),
  });
}

function formationPilots(role, entries) {
  return (role === "escort" ? SALVAGE_WING_ESCORTS : 0) +
    (entries || []).reduce((sum, entry) => sum + entry.size * entry.count, 0);
}

function combatFormationCount(role, pilotCount) {
  const count = Math.trunc(Number(pilotCount));
  const salvageEscorts = role === "escort" ? SALVAGE_WING_ESCORTS : 0;
  const formationPilots = count - salvageEscorts;
  const size = COMBAT_FORMATION_SIZES[role];
  if (!size || !Number.isInteger(count) || formationPilots < size || formationPilots % size !== 0) {
    throw new Error(`${role} combat quota ${pilotCount} is not made of complete formations`);
  }
  return formationPilots / size;
}

function validateCombatQuotaValues(values, context) {
  const errors = [];
  for (const role of COMBAT_ROLES) {
    try {
      combatFormationCount(role, values[COMBAT_ROLES.indexOf(role)]);
    } catch (error) {
      errors.push(`${context}/${role}: ${error.message}`);
    }
  }
  return errors;
}

function buildCombatQuotaRows(target, blockRows) {
  const fixed = FIXED_COMBAT_ROLE_ROWS[target];
  if (fixed) {
    if (fixed.length !== ACTIVE_FACTION_IDS.length) {
      throw new Error(`Invalid fixed combat quota table at ${target}`);
    }
    return fixed.map((values, index) => combatQuotaRow(values, ACTIVE_FACTION_IDS[index]));
  }
  // The formation search is a pure function of one faction's combat total and
  // costs about the cube of it, so it runs once per distinct total, not once per
  // role column of every faction (it used to run 4 x 9 times).
  const searched = new Map();
  const searchedRoleCounts = (combatTotal) => {
    if (!searched.has(combatTotal)) {
      searched.set(combatTotal, allocateCombatFormationCounts(combatTotal).roleCounts);
    }
    return searched.get(combatTotal);
  };
  return blockRows.map((row, index) => combatQuotaRow(target >= 1_000 && row.combat >= 15
    ? COMBAT_ROLES.map(role => searchedRoleCounts(row.combat)[role])
    : weightedFixedSplit(row.combat, [14, 12, 8, 12], [3, 1, 1, 1]), ACTIVE_FACTION_IDS[index]));
}

function buildFactionRoleRows(blockRows, miningSupportRows, combatRows) {
  return blockRows.map((blocks, index) => {
    const combat = combatRows[index];
    return Object.freeze({
      shuttle: blocks.travel - 1,
      courier: 1,
      hauler: blocks.hauling_market - 1,
      market_operator: 1,
      manufacturer: blocks.manufacturer,
      miner: blocks.mining_support_salvage - miningSupportRows[index] - 1,
      mining_support: miningSupportRows[index],
      salvager: 1,
      escort: combat.escort,
      police: combat.police,
      highsec_pirate: combat.highsec_pirate,
      combat: combat.combat,
    });
  });
}

function sumRoleRows(rows) {
  const totals = Object.fromEntries(ROLE_SET.map(role => [role, 0]));
  for (const row of rows) {
    for (const role of ROLE_SET) totals[role] += row[role];
  }
  return totals;
}

// A pure function of one integer that searches formation combinations and then
// validates the whole table. The Monitor's status asks it on every read and
// the census asks it again per role cell (b22 A1b), so the frozen result is shared.
const allocationDataByTarget = new Map();
// b29 perf M6: time spent computing allocation data (the combat formation search), for the
// start-up timing line. Cache hits cost nothing and are not counted.
const allocationSearch = { computations: 0, totalMs: 0, maximumMs: 0, lastTarget: 0 };
function allocationSearchStats() {
  return { ...allocationSearch };
}
function buildPopulationAllocationData(populationTarget) {
  const target = normalizePopulationTarget(populationTarget);
  if (allocationDataByTarget.has(target)) return allocationDataByTarget.get(target);
  const searchStartedAt = performance.now();
  const data = computePopulationAllocationData(populationTarget);
  const searchMs = performance.now() - searchStartedAt;
  allocationSearch.computations += 1;
  allocationSearch.totalMs += searchMs;
  allocationSearch.maximumMs = Math.max(allocationSearch.maximumMs, searchMs);
  allocationSearch.lastTarget = target;
  if (allocationDataByTarget.size >= 8) allocationDataByTarget.clear();
  allocationDataByTarget.set(target, data);
  return data;
}

function calculatedMiningSupportTotal(target) {
  return Math.round(target * 0.01975 + 5.25);
}

// The tables the formulas give for one size, ignoring every recorded table: the
// source the 10,000/15,000/20,000 tables were generated from, and what the test
// compares them with. Runs the formation search once per distinct combat total.
function formulaPopulationTables(populationTarget) {
  const target = normalizePopulationTarget(populationTarget);
  const blocks = calculatedGlobalBlockTotals(target);
  const shares = Object.fromEntries(POPULATION_BLOCKS.map(block => [block, apportionFixed(blocks[block])]));
  const blockRows = ACTIVE_FACTION_IDS.map((_factionID, index) => (
    POPULATION_BLOCKS.map(block => shares[block][index])
  ));
  const miningSupportTotal = calculatedMiningSupportTotal(target);
  const searched = new Map();
  const combatRows = blockRows.map((row) => {
    const combatTotal = row[POPULATION_BLOCKS.indexOf("combat")];
    if (!searched.has(combatTotal)) {
      searched.set(combatTotal, allocateCombatFormationCounts(combatTotal).roleCounts);
    }
    return COMBAT_ROLES.map(role => searched.get(combatTotal)[role]);
  });
  return {
    target,
    blocks,
    miningSupportTotal,
    blockRows,
    miningSupportRows: apportionFixed(miningSupportTotal),
    combatRows,
  };
}

function computePopulationAllocationData(populationTarget) {
  const target = normalizePopulationTarget(populationTarget);
  const blocks = fixedOrCalculatedBlockTotals(target);
  const blockRows = buildFactionBlockRows(target, blocks);
  const miningSupportRows = buildMiningSupportRows(target, calculatedMiningSupportTotal(target));
  const combatRows = buildCombatQuotaRows(target, blockRows);
  const roleRows = buildFactionRoleRows(blockRows, miningSupportRows, combatRows);
  const factions = Object.fromEntries(ACTIVE_FACTION_IDS.map((factionID, index) => [
    factionID, roleRows[index],
  ]));
  const factionBlocks = Object.fromEntries(ACTIVE_FACTION_IDS.map((factionID, index) => [
    factionID,
    Object.freeze({ factionID, factionName: ACTIVE_FACTION_NAMES[index],
      total: Object.values(blockRows[index]).reduce((sum, count) => sum + count, 0),
      ...blockRows[index] }),
  ]));
  const combatQuotas = Object.fromEntries(ACTIVE_FACTION_IDS.map((factionID, index) => [
    factionID,
    Object.freeze({ factionID, factionName: ACTIVE_FACTION_NAMES[index],
      combatBlock: blockRows[index].combat, ...combatRows[index] }),
  ]));
  const data = {
    target,
    blocks: Object.freeze({ ...blocks }),
    roles: Object.freeze(sumRoleRows(roleRows)),
    factions: Object.freeze(factions),
    factionBlocks: Object.freeze(factionBlocks),
    combatQuotas: Object.freeze(combatQuotas),
  };
  validatePopulationAllocation(data);
  return Object.freeze(data);
}

function populationRoleBudgets(populationTarget) {
  const data = buildPopulationAllocationData(populationTarget);
  return Object.freeze({ target: data.target, blocks: data.blocks, roles: data.roles });
}

function populationFactionRoleTargets(populationTarget) {
  return buildPopulationAllocationData(populationTarget);
}

function factionCombatQuotas(populationTarget) {
  return populationFactionRoleTargets(populationTarget).combatQuotas;
}

const getFactionCombatQuotas = factionCombatQuotas;

// The assignment container is intentionally an existing family.  These are
// role paths, not new global family targets, so the current population shares
// and ships-per-flight remain the authority for the budget.
const ROLE_OPERATING_FAMILY = Object.freeze({
  shuttle: "hauler",
  hauler: "hauler",
  courier: "hauler",
  market_operator: "hauler",
  manufacturer: "hauler",
  escort: "convoy",
  police: "police",
  miner: "miner",
  mining_support: "miner",
  highsec_pirate: "pirate",
  combat: "police",
  salvager: "salvage",
});

// `choices()` needs the corporation's own legal family.  It may differ from
// the movement family above: a defence corporation supplies a combat pilot in
// a police-sized flight, while its legal territory is still defence work.
const ROLE_TERRITORY_FAMILY = Object.freeze({
  shuttle: "hauler",
  hauler: "hauler",
  courier: "hauler",
  market_operator: "hauler",
  manufacturer: "hauler",
  escort: "escort",
  police: "police",
  miner: "miner",
  mining_support: "miner",
  highsec_pirate: "police",
  combat: "defence",
  salvager: "salvage",
});

const ROLE_SPECIALTY = Object.freeze({
  shuttle: "industry",
  hauler: "industry",
  courier: "industry",
  market_operator: "industry",
  manufacturer: "industry",
  escort: "escort",
  police: "patrol",
  miner: "mining",
  mining_support: "mining",
  highsec_pirate: "patrol",
  combat: "defence",
  salvager: "mining",
});

// Coverage packs are whole flights.  A pack can satisfy several role cells
// only when all of those roles share the same suitable corporation class.
// The resulting actors keep the existing family size: 3 for logistics,
// convoy and police; 4 for mining, raiding and an empire's four-ship police.
const COVERAGE_PACKS = Object.freeze([
  Object.freeze({
    key: "industryNetwork",
    group: "coverageIndustryNetwork",
    family: "hauler",
    roles: Object.freeze(["shuttle", "courier", "market_operator"]),
    reason: "industry employer covers civilian travel, courier and market work",
  }),
  Object.freeze({
    key: "industryProduction",
    group: "coverageIndustryProduction",
    family: "hauler",
    roles: Object.freeze(["manufacturer", "hauler", "hauler"]),
    reason: "industry employer covers production and freight work",
  }),
  Object.freeze({
    key: "miningWing",
    group: "coverageMiningWing",
    pirateGroup: "coverageMiningPirateWing",
    family: "miner",
    roles: Object.freeze(["miner", "mining_support", "miner", "miner"]),
    pirateMiningWings: 4,
    pirateMiningEscort: true,
    reason: "mining employer covers extraction and foreman support",
  }),
  Object.freeze({
    key: "salvageWing",
    group: "coverageSalvageWing",
    family: "salvage",
    roles: Object.freeze(["salvager"]),
    size: 3,
    composition: Object.freeze(["salvager", "escort", "escort"]),
    reason: "mining employer covers wreck recovery",
  }),
  Object.freeze({
    key: "escortWing",
    group: "coverageEscortWing",
    family: "convoy",
    roles: Object.freeze(["escort", "escort", "escort"]),
    reason: "escort corps protects the existing convoy budget",
  }),
  Object.freeze({
    key: "policeWing",
    group: "coveragePoliceWing",
    family: "police",
    roles: Object.freeze(["police", "police", "police"]),
    reason: "patrol corps runs the security route",
  }),
  Object.freeze({
    key: "combatWing",
    group: "coverageCombatWing",
    family: "police",
    roles: Object.freeze(["combat", "combat", "combat"]),
    reason: "defence corps runs the combat response route",
  }),
  Object.freeze({
    key: "raiderWing",
    group: "coverageRaiderWing",
    family: "pirate",
    roles: Object.freeze(["highsec_pirate", "highsec_pirate", "highsec_pirate", "highsec_pirate"]),
    reason: "pirate employer runs a faction-aligned raider route",
    // An empire fields no raiders; its four-ship formation is a police patrol.
    empire: Object.freeze({
      group: "rolePack_police_4",
      family: "police",
      roles: Object.freeze(["police", "police", "police", "police"]),
      reason: "patrol corps runs a four-ship security route",
    }),
  }),
]);

const ROLE_SET = Object.freeze(roleTaxonomy.listAuthorableRoles());
const ROLE_SET_LOOKUP = new Set(ROLE_SET);

function validatePopulationAllocation(data) {
  const errors = [];
  const integer = value => Number.isInteger(value);
  const roleKeys = Object.keys(data.roles || {}).sort();
  const expectedRoleKeys = [...ROLE_SET].sort();
  if (data.target < MINIMUM_POLICY_POPULATION || !integer(data.target)) {
    errors.push(`invalid target ${data.target}`);
  }
  if (JSON.stringify(roleKeys) !== JSON.stringify(expectedRoleKeys)) {
    errors.push(`role keys ${roleKeys.join(",")} do not match ${expectedRoleKeys.join(",")}`);
  }
  for (const block of POPULATION_BLOCKS) {
    if (!integer(data.blocks?.[block]) || data.blocks[block] < 0) {
      errors.push(`invalid global block ${block}=${data.blocks?.[block]}`);
    }
    const roleTotal = (BLOCK_ROLE_MEMBERS[block] || []).reduce(
      (sum, role) => sum + Number(data.roles?.[role] || 0),
      0,
    );
    if (roleTotal !== data.blocks?.[block]) {
      errors.push(`global ${block}=${data.blocks?.[block]} but roles total ${roleTotal}`);
    }
  }
  const factionKeys = Object.keys(data.factions || {});
  if (factionKeys.length !== ACTIVE_FACTION_IDS.length) {
    errors.push(`expected ${ACTIVE_FACTION_IDS.length} faction rows, got ${factionKeys.length}`);
  }
  const globalRoleTotals = Object.fromEntries(ROLE_SET.map(role => [role, 0]));
  let globalTotal = 0;
  for (let index = 0; index < ACTIVE_FACTION_IDS.length; index += 1) {
    const factionID = ACTIVE_FACTION_IDS[index];
    const roleRow = data.factions?.[factionID];
    const blockRow = data.factionBlocks?.[factionID];
    const combatRow = data.combatQuotas?.[factionID];
    if (!roleRow || !blockRow || !combatRow) {
      errors.push(`missing faction policy row ${factionID}`);
      continue;
    }
    for (const role of ROLE_SET) {
      const count = roleRow[role];
      if (!integer(count) || count < 0) errors.push(`invalid ${factionID}/${role}=${count}`);
      globalRoleTotals[role] += Number(count || 0);
    }
    for (const role of ["courier", "market_operator", "manufacturer", "miner",
      "mining_support", "salvager", ...COMBAT_ROLES]) {
      if (!factionFieldsRole(factionID, role)) {
        if (roleRow[role] !== 0) errors.push(`${factionID} fields ${role}, which its kind does not`);
      } else if (roleRow[role] < 1) errors.push(`missing ${factionID}/${role} floor`);
    }
    if (roleRow.manufacturer !== 10) errors.push(`manufacturer floor drift at ${factionID}`);
    const factionTotal = Object.values(roleRow).reduce((sum, count) => sum + count, 0);
    const blockTotal = POPULATION_BLOCKS.reduce((sum, block) => sum + blockRow[block], 0);
    if (factionTotal !== blockTotal || blockTotal !== blockRow.total) {
      errors.push(`faction ${factionID} totals ${factionTotal}/${blockTotal}/${blockRow.total}`);
    }
    for (const block of POPULATION_BLOCKS) {
      const roleTotal = BLOCK_ROLE_MEMBERS[block].reduce((sum, role) => sum + roleRow[role], 0);
      if (roleTotal !== blockRow[block]) {
        errors.push(`faction ${factionID} ${block}=${blockRow[block]} but roles total ${roleTotal}`);
      }
    }
    const combatTotal = COMBAT_ROLES.reduce((sum, role) => sum + combatRow[role], 0);
    if (combatTotal !== blockRow.combat || combatRow.combatBlock !== undefined &&
        combatRow.combatBlock !== blockRow.combat) {
      errors.push(`combat quota drift at ${factionID}`);
    }
    for (const role of COMBAT_ROLES) {
      if (combatRow[role] !== roleRow[role]) errors.push(`combat role drift at ${factionID}/${role}`);
    }
    if (data.target >= 1_000) {
      for (const role of COMBAT_ROLES) {
        const entries = combatRow.formations?.[role] || [];
        if (formationPilots(role, entries) !== combatRow[role]) {
          errors.push(`${data.target}/${factionID}/${role}: ${combatRow[role]} is not made of complete formations`);
        }
        if (factionFieldsRole(factionID, role) && !entries.some(entry => entry.count >= 1)) {
          errors.push(`${data.target}/${factionID}/${role}: no complete formation`);
        }
      }
    }
    globalTotal += factionTotal;
  }
  if (globalTotal !== data.target) errors.push(`faction total ${globalTotal} != target ${data.target}`);
  for (const role of ROLE_SET) {
    if (globalRoleTotals[role] !== data.roles[role]) {
      errors.push(`role total ${role}=${globalRoleTotals[role]} != ${data.roles[role]}`);
    }
  }
  errors.push(...validateFixedTables());
  if (errors.length > 0) {
    throw new Error(`Living Universe population allocation is invalid:\n${errors.join("\n")}`);
  }
  return true;
}

// The recorded tables are constants, so they are checked once per process, not
// on every allocation build: the check for 2,000-5,000 runs the formation search
// for all 36 rows. The 10,000-20,000 rows get the structural checks only here;
// their search equivalence is tests/populationSizeLadder.test.js (about 0.3 s of
// search, measured 19 Nov, that a start-up does not need to pay).
let fixedTableErrors = null;
function validateFixedTables() {
  if (fixedTableErrors) return fixedTableErrors;
  const errors = [];
  const integer = value => Number.isInteger(value);
  for (const target of RECORDED_POPULATION_TIERS) {
    const rows = FIXED_FACTION_BLOCK_ROWS[target];
    const support = FIXED_MINING_SUPPORT_ROWS[target];
    const combat = FIXED_COMBAT_ROLE_ROWS[target];
    if (!rows || rows.length !== ACTIVE_FACTION_IDS.length ||
        !support || support.length !== ACTIVE_FACTION_IDS.length ||
        !combat || combat.length !== ACTIVE_FACTION_IDS.length ||
        !FIXED_GLOBAL_BLOCK_TOTALS[target] || !integer(FIXED_MINING_SUPPORT_TOTALS[target])) {
      errors.push(`incomplete fixed policy table at ${target}`);
      continue;
    }
    for (let index = 0; index < ACTIVE_FACTION_IDS.length; index += 1) {
      if (rows[index].some(value => !integer(value) || value < 0)) {
        errors.push(`invalid fixed block data at ${target}/${ACTIVE_FACTION_IDS[index]}`);
      }
      if (!integer(support[index]) || support[index] < 1) {
        errors.push(`invalid fixed mining-support data at ${target}/${ACTIVE_FACTION_IDS[index]}`);
      }
      if (combat[index].some(value => !integer(value) || value < 1)) {
        errors.push(`invalid fixed combat data at ${target}/${ACTIVE_FACTION_IDS[index]}`);
      }
      if (target >= 1_000) {
        errors.push(...validateCombatQuotaValues(
          combat[index],
          `${target}/${ACTIVE_FACTION_IDS[index]}`,
        ));
      }
      if (target >= 2_000 && SUPPORTED_POPULATION_TIERS.includes(target)) {
        const expected = allocateCombatFormationCounts(rows[index][POPULATION_BLOCKS.indexOf("combat")]).roleCounts;
        COMBAT_ROLES.forEach((role, roleIndex) => {
          if (combat[index][roleIndex] !== expected[role]) {
            errors.push(`fixed ${target}/${ACTIVE_FACTION_IDS[index]}/${role} does not match deterministic formation allocation`);
          }
        });
      }
    }
    for (const [columnIndex, block] of POPULATION_BLOCKS.entries()) {
      const total = rows.reduce((sum, row) => sum + row[columnIndex], 0);
      if (total !== FIXED_GLOBAL_BLOCK_TOTALS[target][block]) {
        errors.push(`fixed ${target}/${block} total ${total} != ${FIXED_GLOBAL_BLOCK_TOTALS[target][block]}`);
      }
    }
    const supportTotal = support.reduce((sum, count) => sum + count, 0);
    if (supportTotal !== FIXED_MINING_SUPPORT_TOTALS[target]) {
      errors.push(`fixed ${target}/mining_support total ${supportTotal} != ${FIXED_MINING_SUPPORT_TOTALS[target]}`);
    }
    for (let index = 0; index < ACTIVE_FACTION_IDS.length; index += 1) {
      const combatTotal = combat[index].reduce((sum, count) => sum + count, 0);
      if (combatTotal !== rows[index][POPULATION_BLOCKS.indexOf("combat")]) {
        errors.push(`fixed combat block drift at ${target}/${ACTIVE_FACTION_IDS[index]}`);
      }
    }
  }
  fixedTableErrors = Object.freeze(errors);
  return fixedTableErrors;
}

function toPositiveInt(value, fallback = 0) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : fallback;
}

function canonicalCorporation(corporationID) {
  const numeric = toPositiveInt(corporationID, 0);
  return empireEmployers.getEmployer(numeric) || affiliations.CORPORATIONS[numeric] || null;
}

function pirateCorporationForFaction(factionID, role) {
  const roster = PIRATE_EMPLOYERS[Number(factionID)] || [];
  const index = Math.max(0, ROLE_SET.indexOf(role));
  const corporationID = roster[index % roster.length] || 0;
  return corporationID ? canonicalCorporation(corporationID) : null;
}

function roleSpecialty(role) {
  return ROLE_SPECIALTY[role] || "industry";
}

function rolePolicy(factionID, role) {
  const numericFactionID = toPositiveInt(factionID, 0);
  const normalizedRole = String(role || "").trim().toLowerCase();
  if (!ROLE_SET_LOOKUP.has(normalizedRole)) return null;
  const pirate = PIRATE_FACTION_IDS.includes(numericFactionID);
  const corporation = pirate
    ? pirateCorporationForFaction(numericFactionID, normalizedRole)
    : empireEmployers.forSpecialty(numericFactionID, roleSpecialty(normalizedRole));
  if (!corporation) return null;
  const fallbackCorporation = pirate
    ? corporation
    : normalizedRole === "escort"
      ? empireEmployers.forSpecialty(numericFactionID, "mining")
      : empireEmployers.forSpecialty(numericFactionID, "industry");
  const weights = [{
    corporationID: corporation.corporationID,
    weight: pirate ? 1 : 3,
    reason: pirate ? "native same-faction employer; owned-base and connected-route checks remain required" : "same-faction role specialist",
  }];
  if (pirate) {
    for (const corporationID of PIRATE_EMPLOYERS[numericFactionID] || []) {
      if (corporationID !== corporation.corporationID) weights.push({ corporationID, weight: 1,
        reason: "native same-faction generalist; mixed flights retain one employer" });
    }
  }
  if (fallbackCorporation && fallbackCorporation.corporationID !== corporation.corporationID) {
    weights.push({
      corporationID: fallbackCorporation.corporationID,
      weight: 1,
      reason: `same-faction fallback from ${corporation.corporationName}`,
    });
  }
  const fallbackReason = pirate
    ? "deterministic native faction roster; missing legal bases or work remain explicit blockers"
    : `${roleSpecialty(normalizedRole)} specialist with weighted same-faction fallback; foreign employers are excluded`;
  // A pirate employer does not turn every job into a patrol. The requested
  // territory family is the role's work family for all factions; the planner
  // may retain a pilot at the corporation's legal pirate stronghold when that
  // faction has no role-specific host, but that fallback remains visibly
  // blocked until a real work path is assigned.
  const territoryFamily = ROLE_TERRITORY_FAMILY[normalizedRole];
  return Object.freeze({
    factionID: numericFactionID,
    role: normalizedRole,
    operatingFamily: ROLE_OPERATING_FAMILY[normalizedRole],
    territoryFamily,
    specialty: roleSpecialty(normalizedRole),
    weights: Object.freeze(weights.map(entry => Object.freeze(entry))),
    fallbackCorporationID: fallbackCorporation?.corporationID || corporation.corporationID,
    fallbackReason,
    corporationID: corporation.corporationID,
  });
}

function validatePolicy() {
  const errors = [];
  const roles = roleTaxonomy.listAuthorableRoles();
  for (const role of ROLE_SET) {
    if (!roles.includes(role)) errors.push(`unknown authorable role ${role}`);
  }
  for (const factionID of ACTIVE_FACTION_IDS) {
    for (const role of ROLE_SET) {
      const row = rolePolicy(factionID, role);
      if (!row || !row.weights.some(entry => entry.weight > 0)) {
        errors.push(`missing positive same-faction policy for ${factionID}/${role}`);
        continue;
      }
      for (const entry of row.weights) {
        const corporation = canonicalCorporation(entry.corporationID);
        if (!corporation || corporation.factionID !== factionID) {
          errors.push(`foreign or unknown corporation ${entry.corporationID} for ${factionID}/${role}`);
        }
      }
      const fallback = canonicalCorporation(row.fallbackCorporationID);
      if (!fallback || fallback.factionID !== factionID) {
        errors.push(`foreign or unknown fallback ${row.fallbackCorporationID} for ${factionID}/${role}`);
      }
    }
  }
  for (const target of RECORDED_POPULATION_TIERS) {
    try {
      buildPopulationAllocationData(target);
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (errors.length > 0) {
    throw new Error(`Living Universe faction placement policy is invalid:\n${errors.join("\n")}`);
  }
  return true;
}

function chooseCorporation(factionID, role, _seed = "") {
  const row = rolePolicy(factionID, role);
  if (!row) return null;
  for (const entry of row.weights) {
    if (Number(entry.weight) > 0) return entry.corporationID;
  }
  return row.fallbackCorporationID;
}

function chooseShareFaction(family, index, _total = 0) {
  const normalizedIndex = Math.max(0, Math.trunc(Number(index) || 0));
  // Pirate mining is already reserved as four whole headquarters wings per
  // pirate faction in the coverage floor. Keep the ordinary miner share on
  // empire mining territories, where its existing low-security and ice bands
  // can fall back to a legal local ore route without creating a second pirate
  // mining roster.
  const candidates = family === "miner" ? EMPIRE_FACTION_IDS : ACTIVE_FACTION_IDS;
  // The first remainder always belongs to the first named faction. This is
  // deliberately independent of world seed, time, revision and call order.
  return candidates[normalizedIndex % candidates.length];
}

function listCoverageRows() {
  const rows = [];
  for (const factionID of ACTIVE_FACTION_IDS) {
    for (const basePack of COVERAGE_PACKS) {
      const pack = isEmpireFaction(factionID) && basePack.empire
        ? { ...basePack, ...basePack.empire }
        : basePack;
      const roles = [...new Set(pack.roles)];
      const primaryRole = roles[0];
      const policy = rolePolicy(factionID, primaryRole);
      rows.push(Object.freeze({
        key: `${factionID}:${pack.key}`,
        factionID,
        corporationID: policy.corporationID,
        family: pack.family,
        coverageGroup: PIRATE_FACTION_IDS.includes(factionID) && pack.pirateGroup
          ? pack.pirateGroup
          : pack.group,
        roles: Object.freeze(roles),
        roleSequence: pack.composition || pack.roles,
        size: pack.size || pack.roles.length,
        pirateMiningWings: PIRATE_FACTION_IDS.includes(factionID)
          ? Math.max(1, Number(pack.pirateMiningWings) || 1) : 1,
        pirateMiningEscort: PIRATE_FACTION_IDS.includes(factionID) && pack.pirateMiningEscort === true,
        reason: pack.reason,
        coverageIndex: rows.length,
      }));
    }
  }
  return Object.freeze(rows);
}

function listCoveredCorporationIDs() {
  return [...new Set(ACTIVE_FACTION_IDS.flatMap(factionID => ROLE_SET.map(role => (
    rolePolicy(factionID, role).corporationID
  ))))];
}

function corporationFamilies(corporationID) {
  const factionID = canonicalCorporation(corporationID)?.factionID || 0;
  // Legal stronghold allocation is distinct from usable work (#244). Every
  // selected pirate employer is a generalist; a patrol berth cannot fabricate
  // an economic contract, but must remain available while that work is blocked.
  if ((PIRATE_EMPLOYERS[factionID] || []).includes(Number(corporationID))) {
    return [...new Set([...Object.values(ROLE_OPERATING_FAMILY),
      ...Object.values(ROLE_TERRITORY_FAMILY), "pirate"])];
  }
  const roles = ROLE_SET.filter(role => factionFieldsRole(factionID, role) &&
    rolePolicy(factionID, role)?.corporationID === Number(corporationID));
  return [...new Set(roles.flatMap(role => [
    ROLE_OPERATING_FAMILY[role],
    rolePolicy(factionID, role)?.territoryFamily,
  ]).filter(Boolean))];
}

function getShareRole(family) {
  if (family === "defence") return "combat";
  if (family === "escort") return "escort";
  return Object.entries(ROLE_OPERATING_FAMILY).find(([, value]) => value === family)?.[0] || "hauler";
}

function isCorporationSuitableForRole(corporationID, factionID, role) {
  const policy = rolePolicy(factionID, role);
  return Boolean(policy && policy.weights.some(entry => Number(entry.corporationID) === Number(corporationID)));
}

function listCareerPolicies() {
  return ACTIVE_FACTION_IDS.map(factionID => ({
    factionID,
    role: "manufacturer",
    career: "manufacturer",
    targetPilots: 10,
    corporationID: rolePolicy(factionID, "manufacturer").corporationID,
    reason: "ten production-capable manufacturer identities per faction; research is a specialization",
  }));
}

validatePolicy();

module.exports = {
  allocationSearchStats,
  LORE_POLICE_SHARES,
  preferLoreTackler,
  lorePoliceSubprofileTargets,
  lorePoliceDuties,
  loreRoleTierDeal,
  LORE_ROLE_TIER_SHARES,
  ACTIVE_FACTION_IDS,
  ACTIVE_FACTION_NAMES,
  ALLOCATION_POLICY_REVISION,
  COVERAGE_PACKS,
  COMBAT_FORMATION_SIZES,
  COMBAT_ROLES,
  EMPIRE_FACTION_IDS,
  FIXED_COMBAT_ROLE_ROWS,
  FIXED_FACTION_BLOCK_ROWS,
  FIXED_GLOBAL_BLOCK_TOTALS,
  FIXED_MINING_SUPPORT_ROWS,
  FIXED_MINING_SUPPORT_TOTALS,
  PIRATE_FACTION_IDS,
  PIRATE_EMPLOYERS,
  ROLE_PACK_SIZES,
  ROLE_OPERATING_FAMILY,
  ROLE_SPECIALTY,
  ROLE_TERRITORY_FAMILY,
  chooseCorporation,
  chooseShareFaction,
  allocateCombatFormationCounts,
  combatFormationCount,
  combatFormationSizes,
  corporationFamilies,
  factionFieldsRole,
  ceilingHalf,
  factionCombatQuotas,
  getFactionCombatQuotas,
  getShareRole,
  isCorporationSuitableForRole,
  listCareerPolicies,
  listCoverageRows,
  listCoveredCorporationIDs,
  populationFactionRoleTargets,
  populationRoleBudgets,
  rolePolicy,
  roleSpecialty,
  SUPPORTED_POPULATION_TIERS,
  LARGE_POPULATION_TIERS,
  RECORDED_POPULATION_TIERS,
  formulaPopulationTables,
  formationSearchCount: () => formationSearchCount,
  validatePolicy,
};
