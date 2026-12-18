"use strict";

// What a role is, declared once.
//
// A doctrine's `role` decides four separate things, and until this file existed
// they were decided in three separate tables in two files. `CAPABILITIES_BY_ROLE`
// in flightFamilies/roles.js said what a pilot can be given to do;
// `ROLE_CAPABILITIES` in livingUniversePilotDirectory.js said the same thing in
// the same words, copied; `ROLE_TITLES` beside it said what the pilot is called
// and listed six of the seven roles the other two tables agreed on. So every
// mining support pilot in the world was called "Independent Capsuleer", and
// nothing failed -- a missing title is a `||` away from a plausible one.
//
// The fourth thing is the one that does not exist yet. An imported doctrine
// package is matched on role, skill tier and subprofile together, and a matcher that
// finds no package is a matcher that throws. A role invented in a catalog and
// never declared anywhere is a hole in that match, discovered during an import
// rather than at the edit that caused it. So the taxonomy is declared, and
// `validateDoctrine` refuses a doctrine whose role is not in it.
//
// This file requires nothing, deliberately. It is the bottom of the graph:
// npcDoctrineGovernance, the pilot directory and the flight-family registry all
// read from it, and none of them can be read from it in turn.

// The equipment band, which is a guardrail rather than an axis.
//
// These are the values `resolveBandPolicy` in npcDoctrineGovernance.js switches
// on: a ceiling on what a hull may legally carry, enforced as
// `maxTechTwoModules`, `maxRarityScore` and `allowSpecialGrade`. Ordered
// cheapest to richest, because the ceiling ordering is meaningful.
//
// Read it as a ceiling and never as a measurement. The validator refuses a fit
// that *exceeds* its declared band and passes one far cheaper, so a band says
// what the fit may not go past, not where it sits -- which is why 157 of the 240
// authored doctrines declare `elite`, the band that refuses least.
//
// This used to be called the tier axis, and the header of this file used to say
// that tier and equipment band could not drift apart. That was written from the
// names rather than from any data, and it is wrong. Then, on 2026-09-01, the
// band stopped being a design axis at all: a pilot's skill picks the **hull**
// via SKILL_TIERS below, and the fit that comes with a hull is fixed. Deriving a
// real band from a fit was considered and dropped rather than deferred, because
// under that rule there is nothing for a derived band to decide.
const TIERS = Object.freeze([
  "civilian",
  "standard",
  "veteran",
  "elite",
  "named",
]);

// The skill tier axis, and it is the only one. The band above is a guardrail.
//
// A tier says which hull a pilot has earned the right to fly, and that is the
// whole of what it decides. A better pilot flies a *higher hull*; the fit that
// comes with a hull is fixed and does not get richer because the pilot is
// better. Settled 2026-09-01, which is what retired the band as a second axis.
//
// Measured against the 416 imported doctrine packages on 2026-08-29: across all
// 84 role/heritage groups spanning more than one tier, the hull changes at every
// step and never repeats -- shuttle, Condor, Crow, Buzzard for a Caldari
// courier. Validating those packages at each of our five bands collapses three
// of the four tiers into `elite`, which is what a single axis costs.
//
// Skills are not a third axis. They are derived from the hull and the fit, here
// by `doctrineAuthoring.deriveDoctrinePilotSkills` and in his data by the same
// rule -- every one of his skill rows is sourced `role:`, `prerequisite:` or
// `exact-fit-minimum:`, and none is sourced from the tier.
//
// Ordered greenest to most experienced.
const SKILL_TIERS = Object.freeze([
  "entry",
  "competent",
  "experienced",
  "specialist",
]);

// Where a role's subprofile is authored today.
//
// Nothing writes a bare `subprofile` field yet. The value already exists on
// every doctrine that has one -- it is the `operatingBand` of a miner, the
// `logisticsClass` of a hauler, the `supportClass` of a mining support hull --
// so the subprofile axis is read off the block the role already carries rather
// than duplicated into a new field nobody maintains.
const SUBPROFILE_SOURCES = Object.freeze({
  miningProfile: "operatingBand",
  logisticsProfile: "logisticsClass",
  miningSupportProfile: "supportClass",
});

const DEFAULT_ROLE = "traffic";
const DEFAULT_SHIP_DISPLAY_SUFFIX = "Shuttle";

// Every role in the tree, and what it means.
//
//   title              what the client shows on the pilot
//   capabilities       what the scheduler may hand this pilot
//   shipDisplaySuffix  what the hull is called in space
//   armedResponder     does it hold a hostility posture and shoot back
//   subprofiles        the declared values of this role's sub-axis
//   authorable         may a doctrine declare this role
const ROLE_DEFINITIONS = Object.freeze({
  // Not a doctrine role. An actor with no role at all reads as this one, which
  // is why it is declared: the fallback is a role like any other rather than a
  // string three separate lookups each miss in their own way.
  traffic: Object.freeze({
    title: "Independent Capsuleer",
    capabilities: Object.freeze(["traffic"]),
    shipDisplaySuffix: DEFAULT_SHIP_DISPLAY_SUFFIX,
    armedResponder: false,
    subprofiles: Object.freeze([]),
    authorable: false,
  }),
  shuttle: Object.freeze({
    title: "Independent Shuttle Pilot",
    capabilities: Object.freeze(["shuttle", "courier", "trade"]),
    shipDisplaySuffix: DEFAULT_SHIP_DISPLAY_SUFFIX,
    armedResponder: false,
    subprofiles: Object.freeze([]),
    authorable: true,
  }),
  hauler: Object.freeze({
    title: "Independent Freight Pilot",
    capabilities: Object.freeze(["freight", "courier", "trade", "shuttle"]),
    shipDisplaySuffix: "Freight Vessel",
    armedResponder: false,
    // logisticsProfile.logisticsClass, smallest hold to largest.
    subprofiles: Object.freeze([
      "feeder",
      "regional",
      "bulk",
      "secure",
      "ore_industrial",
      "deep_space_ore_transport",
      "trunk",
      // The imported packages' Transporter, which is general cargo rather than
      // one of the hold sizes above.
      "transporter",
    ]),
    authorable: true,
  }),
  // The three roles the imported doctrine packages arrived with and this tree
  // had no home for. All three are roles the economic layer needs anyway, and
  // the alternative was folding them into `shuttle` and `hauler` -- which would
  // have called a Buzzard pilot a shuttle pilot, and a market operator a
  // freight one. A role that exists and is not declared is a hole in a package
  // match, which is what this file exists to prevent.
  courier: Object.freeze({
    // Not `shuttle`. Our shuttle role does carry a `courier` capability, which
    // is the near miss that made this a judgement rather than an obvious call:
    // the capability is what the pilot may be given to do, and the role is who
    // they are. His courier ladder is shuttle, Condor, Crow, Buzzard -- three
    // frigates -- so the capability is shared and the role is not.
    title: "Independent Courier Pilot",
    capabilities: Object.freeze(["courier", "shuttle", "trade"]),
    shipDisplaySuffix: "Courier",
    armedResponder: false,
    subprofiles: Object.freeze(["courier"]),
    authorable: true,
  }),
  market_operator: Object.freeze({
    title: "Independent Market Operator",
    capabilities: Object.freeze(["trade", "courier", "shuttle"]),
    shipDisplaySuffix: "Trade Vessel",
    armedResponder: false,
    subprofiles: Object.freeze(["market_operator"]),
    authorable: true,
  }),
  manufacturer: Object.freeze({
    title: "Independent Manufacturer",
    capabilities: Object.freeze([
      "industry", "research_agent", "industrial_haul", "trade", "shuttle",
    ]),
    shipDisplaySuffix: "Industrial Vessel",
    armedResponder: false,
    subprofiles: Object.freeze(["manufacturer"]),
    authorable: true,
  }),
  escort: Object.freeze({
    title: "Corporate Escort Pilot",
    capabilities: Object.freeze(["escort", "patrol", "security_response", "courier"]),
    shipDisplaySuffix: "Escort",
    armedResponder: true,
    subprofiles: Object.freeze([]),
    authorable: true,
  }),
  police: Object.freeze({
    title: "Regional Security Patrol Pilot",
    capabilities: Object.freeze(["patrol", "security_response", "escort"]),
    shipDisplaySuffix: "Patrol",
    armedResponder: true,
    // What a police pilot is out doing. Empty until the imported packages
    // arrived with four of them; the 240 doctrines authored before declare
    // none, which stays legal.
    subprofiles: Object.freeze([
      "anti_pirate_response",
      "escort",
      "heavy_response",
      "ratter_security_patrol",
    ]),
    authorable: true,
  }),
  miner: Object.freeze({
    title: "Independent Mining Pilot",
    capabilities: Object.freeze(["mining", "resource_survey", "industrial_haul", "shuttle"]),
    shipDisplaySuffix: "Mining Vessel",
    armedResponder: false,
    // miningProfile.operatingBand, entry hull to exhumer.
    subprofiles: Object.freeze([
      "entry",
      "independent",
      "barge",
      "corporate",
      "lowsec",
      "exhumer",
      "exhumer_tank",
      "exhumer_yield",
      "ice_exhumer",
      // The imported packages split a miner by what they mine rather than by
      // which hull they have grown into, so these sit beside the operating
      // bands rather than replacing one of them.
      "ore_miner",
      "ice_miner",
    ]),
    authorable: true,
  }),
  mining_support: Object.freeze({
    // The title this role did not have. A mining support pilot read as
    // "Independent Capsuleer" for as long as the role existed, because
    // ROLE_TITLES was the one of the three tables that never learned about it.
    title: "Independent Mining Support Pilot",
    capabilities: Object.freeze(["mining_support", "industrial_haul", "fleet_boost", "shuttle"]),
    shipDisplaySuffix: "Mining Support",
    armedResponder: false,
    // miningSupportProfile.supportClass.
    subprofiles: Object.freeze(["porpoise", "orca", "rorqual_provisional"]),
    authorable: true,
  }),
  highsec_pirate: Object.freeze({
    // Overridden per pilot when the actor carries a faction name, so an Angel
    // roamer says Angel. Guristas is what one with no faction gets, because
    // that is the faction the Jita-area pirate population was authored as and
    // this string reaches the client.
    title: "Guristas Roaming Pilot",
    capabilities: Object.freeze(["raiding", "combat", "smuggling", "scouting"]),
    shipDisplaySuffix: "Roamer",
    armedResponder: false,
    // The imported packages' four pirate jobs. Both `Pirate` and
    // `Pirate Fallback` map onto this role and share these; what separates them
    // is the doctrine's `packageUseRule`, not its subprofile.
    subprofiles: Object.freeze([
      "roamer",
      "loot_scooper",
      "lowsec_gatecamp",
      "salvager",
    ]),
    authorable: true,
  }),
  combat: Object.freeze({
    // Alliance war line hulls and the industrial crews' combat escorts. These
    // are spawned into fights rather than scheduled as traffic, so the
    // capability list stays the bare role the fallback used to produce.
    title: "Corporate Combat Pilot",
    capabilities: Object.freeze(["combat"]),
    // Not a shuttle: a combat wing flies its doctrine hull (owner, 29 Oct 2026).
    shipDisplaySuffix: "Combat Wing",
    armedResponder: false,
    subprofiles: Object.freeze([]),
    authorable: true,
  }),
  salvager: Object.freeze({
    title: "Independent Salvage Pilot",
    capabilities: Object.freeze(["salvager"]),
    shipDisplaySuffix: "Salvage Vessel",
    armedResponder: false,
    subprofiles: Object.freeze([]),
    authorable: true,
  }),
});

function normalizeRole(role) {
  return String(role === undefined || role === null ? "" : role).trim().toLowerCase();
}

function getRoleDefinition(role) {
  return ROLE_DEFINITIONS[normalizeRole(role)] || null;
}

function isDeclaredRole(role) {
  return getRoleDefinition(role) !== null;
}

function isAuthorableRole(role) {
  const definition = getRoleDefinition(role);
  return definition !== null && definition.authorable === true;
}

function listRoles() {
  return Object.keys(ROLE_DEFINITIONS);
}

function listAuthorableRoles() {
  return listRoles().filter((role) => ROLE_DEFINITIONS[role].authorable === true);
}

// An actor with no role reads as `traffic`; an actor with a role nobody
// declared reads as itself, which is what the flight-family registry did before
// this file and is the behaviour a bare `[role]` capability list depends on.
function resolveRole(role) {
  const normalized = normalizeRole(role);
  return normalized || DEFAULT_ROLE;
}

function getRoleTitle(role) {
  const definition = getRoleDefinition(role);
  return definition ? definition.title : ROLE_DEFINITIONS[DEFAULT_ROLE].title;
}

function getRoleCapabilities(role) {
  const definition = getRoleDefinition(role);
  return definition ? [...definition.capabilities] : [resolveRole(role)];
}

function getShipDisplaySuffix(role) {
  const definition = getRoleDefinition(role);
  return definition ? definition.shipDisplaySuffix : DEFAULT_SHIP_DISPLAY_SUFFIX;
}

function isArmedResponder(role) {
  const definition = getRoleDefinition(role);
  return definition ? definition.armedResponder === true : false;
}

function listArmedResponderRoles() {
  return listRoles().filter((role) => ROLE_DEFINITIONS[role].armedResponder === true);
}

function normalizeTier(tier) {
  return String(tier === undefined || tier === null ? "" : tier).trim().toLowerCase();
}

function isDeclaredTier(tier) {
  return TIERS.includes(normalizeTier(tier));
}

// The band a doctrine declares, whichever of the two names it declares it under.
//
// `wealthBand` is the imported authority's spelling for the same field, and it
// survives in this tree in exactly one place. A second spelling is what a
// grep-based audit of "who reads the band" misses -- and that audit gets run,
// because the band's blast radius is the question every change to it starts
// with. Reading it through here makes the answer a definition instead of a grep.
//
// Returns "" for a doctrine that declares no band, which is legal: the band is a
// ceiling, and a doctrine with no ceiling declared is checked against the
// default policy rather than refused.
//
// WHERE THE LINE IS. Every read of an **authored** doctrine's band comes through
// here -- the validator, the governance normaliser, the fallback comparison, the
// living-universe catalog and the hull ladder. A read of an already-normalised
// `governance.equipmentBand` or of an actor's own `equipmentBand` does not:
// those are this function's output one hop downstream, and there is no second
// spelling left in them to miss.
function resolveDoctrineEquipmentBand(doctrine) {
  return normalizeTier(doctrine && (doctrine.equipmentBand || doctrine.wealthBand));
}

function normalizeSkillTier(skillTier) {
  return String(skillTier === undefined || skillTier === null ? "" : skillTier)
    .trim()
    .toLowerCase();
}

function listSkillTiers() {
  return [...SKILL_TIERS];
}

// An unset skill tier is legal. The 240 doctrines authored before this axis
// existed do not declare one, and a doctrine that never says which pilot has
// earned it is a doctrine any pilot may fly -- which is the behaviour those 240
// have today. A *wrong* value is the failure worth catching.
function isDeclaredSkillTier(skillTier) {
  const normalized = normalizeSkillTier(skillTier);
  return normalized === "" || SKILL_TIERS.includes(normalized);
}

// Where a doctrine's skill tier is ranked, weakest first, for a stock draw that
// has to answer "may this pilot be issued this hull". -1 for an unset tier, so
// an undeclared doctrine sorts below every declared one rather than above them.
function skillTierRank(skillTier) {
  return SKILL_TIERS.indexOf(normalizeSkillTier(skillTier));
}

function resolveDoctrineSkillTier(doctrine) {
  return normalizeSkillTier(doctrine && doctrine.skillTier);
}

function listSubprofiles(role) {
  const definition = getRoleDefinition(role);
  return definition ? [...definition.subprofiles] : [];
}

function isDeclaredSubprofile(role, subprofile) {
  const normalized = normalizeRole(subprofile);
  if (!normalized) {
    return true;
  }
  const definition = getRoleDefinition(role);
  return definition ? definition.subprofiles.includes(normalized) : false;
}

// The subprofile a doctrine already carries, without it having to say so twice.
// An explicit `subprofile` wins; otherwise whichever of the three profile
// blocks the role authors supplies it.
function resolveDoctrineSubprofile(doctrine) {
  const authored = normalizeRole(doctrine && doctrine.subprofile);
  if (authored) {
    return authored;
  }
  for (const [blockName, fieldName] of Object.entries(SUBPROFILE_SOURCES)) {
    const block = doctrine && doctrine[blockName];
    if (block && typeof block === "object") {
      const value = normalizeRole(block[fieldName]);
      if (value) {
        return value;
      }
    }
  }
  return "";
}

module.exports = {
  DEFAULT_ROLE,
  DEFAULT_SHIP_DISPLAY_SUFFIX,
  ROLE_DEFINITIONS,
  SKILL_TIERS,
  SUBPROFILE_SOURCES,
  TIERS,
  getRoleCapabilities,
  getRoleDefinition,
  getRoleTitle,
  getShipDisplaySuffix,
  isArmedResponder,
  isAuthorableRole,
  isDeclaredRole,
  isDeclaredSkillTier,
  isDeclaredSubprofile,
  isDeclaredTier,
  listArmedResponderRoles,
  listAuthorableRoles,
  listRoles,
  listSkillTiers,
  listSubprofiles,
  normalizeRole,
  normalizeSkillTier,
  normalizeTier,
  resolveDoctrineEquipmentBand,
  resolveDoctrineSkillTier,
  resolveDoctrineSubprofile,
  resolveRole,
  skillTierRank,
};
