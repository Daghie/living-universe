"use strict";

// Which hull a pilot's skill has earned it.
//
// Settled 2026-09-01: a pilot's skill tier decides the **hull**, and the fit
// that comes with a hull is whatever that hull's doctrine says. A better pilot
// does not get a richer fit on the same ship; it gets a bigger ship. That is the
// whole rule, and this file is where it becomes a hull lookup.
//
// The ladders are not authored here. All 416 imported doctrine packages carry a
// `skillTier`, and grouping them on role, heritage and subprofile yields **84
// complete four-rung ladders** -- measured 2026-09-01, every one of the 84 has
// all four tiers and no gaps. A Caldari police anti-pirate pilot climbs Kestrel,
// Caracal, Drake, Cerberus; a Guristas roamer climbs Worm, Gila, Alligator,
// Rattlesnake. That data is the answer to "what should a better pilot fly", and
// it was sitting in a catalog nothing read.
//
// WHY ONLY TWO ROLES CLIMB
//
// The population has six roles with pilots in it and only two of them are wired
// here. That is a finding rather than a shortcut, and it is the reason this file
// has a table instead of a rule.
//
// `police` and `highsec_pirate` have no job axis. Every police pilot is doing
// the same thing, so the only thing that can distinguish two of them is how good
// they are -- which is exactly what a tier ladder expresses. 136 of a 400-pilot
// population are one of these two.
//
// `hauler`, `miner` and `mining_support` already vary their hull, but along a
// **job** axis rather than a skill one. A hauler's `logisticsClass` is how big a
// hold the job needs, and `choosePopulationRouteSpec` filters the route pool on
// it (livingUniverseRuntime.js:1592-1603) -- so swapping a feeder hauler's
// Wreathe for a Fenrir because its pilot is a specialist leaves a freighter
// flying a route chosen for a feeder, with a `logisticsProfile` that now
// describes a ship it is not in. A miner's `operatingBand` is the same shape.
// Making those roles climb means deciding what a skill tier means *alongside* a
// job axis, which is a design question and not a lookup. Filed as its own item.
//
// `combat` stays out for a different reason: its Generalist packages are four copies of one frigate per
// heritage (the tier does not change the fit, settled 2026-08-29), and the role also holds the alliance-war
// line hulls, which no heritage ladder should override. Until #32 all 108 Generalist packages were filed
// under it, 36 of them Ventures with mining lasers and 36 cargo hulls; the role now follows the episode
// (packageDoctrineCatalog.js), so what is left here is the 36 combat episodes only.
//
// `shuttle`, `escort` and `salvager` have no package ladder at all.

const path = require("path");

const {
  normalizeRole,
  normalizeSkillTier,
  skillTierRank,
} = require(path.join(__dirname, "./roleTaxonomy"));

// His word for a heritage against ours for the same thing. A table rather than a
// slugging rule, because two of the five pirate keys differ only by a plural --
// ours are `angels` and `sanshas`, his are `angel` and `sansha` -- and a rule
// that gets that right is a rule that hides the next mismatch instead of failing
// on it. The import learned this lesson once already, when `Escort` went missing
// from a subprofile table and the explicit mapping is what caught it at load.
const HERITAGE_BY_RACE_ID = Object.freeze({
  1: "caldari",
  2: "minmatar",
  4: "amarr",
  8: "gallente",
});

const HERITAGE_BY_PIRATE_FACTION_KEY = Object.freeze({
  angels: "angel",
  blood: "blood",
  guristas: "guristas",
  sanshas: "sansha",
  serpentis: "serpentis",
});

// Which roles climb, and which rung of a role's several ladders they climb.
//
// A role can have more than one ladder per heritage -- police has four, one per
// subprofile -- so the subprofile has to be chosen rather than found. An actor
// that carries its own subprofile uses it when the role declares that one;
// otherwise it gets the default named here. Written down rather than "the first
// match wins", because the difference between a police pilot on the
// `heavy_response` ladder and one on `anti_pirate_response` is a Paladin against
// a Zealot, and nobody should have to read an iteration order to find that out.
const LADDER_ROLES = Object.freeze({
  police: Object.freeze({
    heritageFrom: "race",
    defaultSubprofile: "anti_pirate_response",
  }),
  highsec_pirate: Object.freeze({
    heritageFrom: "pirateFaction",
    defaultSubprofile: "roamer",
  }),
});

// A fallback is never issued as a primary -- his own use rule says so, and
// `doctrineFallbacks` already links each of the 80 to its primary. Letting one
// into the ladder index would make it drawable as a first hull, which is the one
// thing its record explicitly forbids.
const EXCLUDED_PACKAGE_ROLES = Object.freeze(new Set(["Pirate Fallback"]));

function normalizeKeyPart(value) {
  return String(value === undefined || value === null ? "" : value).trim().toLowerCase();
}

function ladderKey(role, heritage, subprofile) {
  return `${normalizeRole(role)}|${normalizeKeyPart(heritage)}|${normalizeKeyPart(subprofile)}`;
}

// Built once from the package catalog, and lazily, for the reason everything in
// this directory is lazy: reading it costs a 1.5 s build of 416 fits, and a
// caller that only wants to know whether a role climbs should not pay for that.
let cachedLadders = null;

function buildLadders() {
  if (cachedLadders) {
    return cachedLadders;
  }
  const { getPackageDoctrines } = require(path.join(__dirname, "./packageDoctrineCatalog"));
  const byKey = new Map();
  for (const doctrine of getPackageDoctrines()) {
    if (EXCLUDED_PACKAGE_ROLES.has(String(doctrine.packageRole || "").trim())) {
      continue;
    }
    const role = normalizeRole(doctrine.role);
    if (!LADDER_ROLES[role]) {
      continue;
    }
    const tier = normalizeSkillTier(doctrine.skillTier);
    if (skillTierRank(tier) < 0) {
      continue;
    }
    const key = ladderKey(role, doctrine.heritage, doctrine.subprofile);
    if (!byKey.has(key)) {
      byKey.set(key, new Map());
    }
    const rungs = byKey.get(key);
    // First wins, matching how every other index in this tree resolves a
    // duplicate, so a second package claiming a rung cannot silently displace
    // the one already there.
    if (!rungs.has(tier)) {
      rungs.set(tier, doctrine);
    }
  }
  cachedLadders = byKey;
  return cachedLadders;
}

function clearLadderCache() {
  cachedLadders = null;
}

// The heritage an actor's ladder is looked up under. Empty when the actor
// carries nothing to look it up by, which is a miss rather than a guess: a
// pirate with no faction key has no heritage, and handing it Guristas hulls
// because that is the first row would be inventing an affiliation.
function resolveActorHeritage(actor) {
  const definition = LADDER_ROLES[normalizeRole(actor && actor.role)];
  if (!definition) {
    return "";
  }
  if (definition.heritageFrom === "pirateFaction") {
    return HERITAGE_BY_PIRATE_FACTION_KEY[normalizeKeyPart(actor && actor.pirateFactionKey)] || "";
  }
  return HERITAGE_BY_RACE_ID[Math.trunc(Number(actor && actor.raceID) || 0)] || "";
}

function resolveActorSubprofile(actor) {
  const role = normalizeRole(actor && actor.role);
  const definition = LADDER_ROLES[role];
  if (!definition) {
    return "";
  }
  const authored = normalizeKeyPart(actor && actor.subprofile);
  if (authored && buildLadders().has(ladderKey(role, resolveActorHeritage(actor), authored))) {
    return authored;
  }
  return definition.defaultSubprofile;
}

function isLadderRole(role) {
  return Boolean(LADDER_ROLES[normalizeRole(role)]);
}

// The whole lookup, in the terms the runtime has: an actor, and the tier the
// population dealt it. Returns null wherever the answer is not knowable --
// unwired role, unknown heritage, no rung at that tier -- because every one of
// those means "leave this pilot in the hull the spawn group gave it", which is
// the behaviour the whole tree had before this file.
function resolveLadderDoctrineForActor(actor, skillTier) {
  if (actor?.loreFleetRevision === 1) {
    return require("./loreFleetLadder").resolveDoctrineForActor(actor, skillTier);
  }
  const tier = normalizeSkillTier(skillTier || (actor && actor.skillTier));
  if (skillTierRank(tier) < 0 || !isLadderRole(actor && actor.role)) {
    return null;
  }
  const heritage = resolveActorHeritage(actor);
  if (!heritage) {
    return null;
  }
  const rungs = buildLadders().get(
    ladderKey(actor.role, heritage, resolveActorSubprofile(actor)),
  );
  return (rungs && rungs.get(tier)) || null;
}

// Every ladder, for the tests that prove none of them has a gap and for a census
// that wants to print what the world can climb.
function listLadders() {
  return [...buildLadders().entries()].map(([key, rungs]) => {
    const [role, heritage, subprofile] = key.split("|");
    return {
      role,
      heritage,
      subprofile,
      rungs: Object.fromEntries(
        [...rungs.entries()].map(([tier, doctrine]) => [tier, doctrine.doctrineID]),
      ),
    };
  });
}

module.exports = {
  EXCLUDED_PACKAGE_ROLES,
  HERITAGE_BY_PIRATE_FACTION_KEY,
  HERITAGE_BY_RACE_ID,
  LADDER_ROLES,
  buildLadders,
  clearLadderCache,
  isLadderRole,
  listLadders,
  resolveActorHeritage,
  resolveActorSubprofile,
  resolveLadderDoctrineForActor,
};
