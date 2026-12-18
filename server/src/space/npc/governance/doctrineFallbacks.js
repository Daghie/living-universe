"use strict";

// What a pilot flies when it cannot be given its own fit back.
//
// Before this file a ship loss incremented `actor.replacementCount` and the
// pilot returned in the doctrine it started with, which for most of the world is
// the best fit its role has. Losing a Machariel and undocking in a Machariel is
// not a loss, it is a respawn, and nothing anywhere in `governance/` or
// `livingUniverseRuntime.js` said otherwise -- grepping for `fallbackDoctrine`,
// `fallbackFit` or `downgrade` returned nothing at all.
//
// The imported doctrine packages make this mandatory rather than merely good.
// 80 of the 416 carry the package role `Pirate Fallback`, one per `Pirate`
// primary, and their own use rule says what they are for: "Never a second
// genesis grant. Used only as the corporation-owned lawful fallback when a
// Pirate primary replacement cannot be supplied." Without the relationship
// declared, those 80 records read as 80 duplicates of the 80 primaries -- a
// fifth of the import, imported and wasted.
//
// The relationship is resolved here rather than on the doctrine itself because
// it is the one doctrine field that points at another doctrine. `defineDoctrine`
// builds one at a time, out of a catalog that is still loading, and cannot see
// the other 655.
//
// WHAT "NO RICHER THAN THE PRIMARY" TURNED OUT TO MEAN
//
// The obvious reading -- fewer T2 modules, a lower rarity score, the two numbers
// `resolveBandPolicy` already computes -- is false in his data, and measuring it
// is what turned this from an afternoon into a decision. Across the 80 imported
// pairs on 2026-08-29:
//
//   fallback has more T2 modules      27 of 80
//   fallback has a higher rarity      52 of 80
//   fallback costs more (base price)  18 of 80
//   fallback hull costs more          12 of 80
//   fallback hull is a richer meta     0 of 80
//
// The first three fail for the same reason, and it is a real one rather than
// sloppy data: a fallback is a *plainer hull*, and a plainer hull leaves room in
// the budget for a proportionally better fit. A Dramiel with 12.06 of rarity on
// it falls back to a Rifter with 13.83, and the Rifter is unambiguously the
// poorer ship. Base price does not rescue it either, because the SDE's
// `basePrice` is a stale CCP field and not a market price -- it prices an
// Ashimmu at 36M and a Harbinger at 40.4M, which is backwards by roughly a
// factor of ten against any real market.
//
// What holds across all 80 without exception is the hull's meta group: faction
// hulls fall back to Tech I hulls, and a fallback never climbs. So that is the
// rule, together with the equipment band the doctrine declares for itself. The
// module-level metrics are deliberately not checked; a rule that 52 of 80
// imported records break is a rule about our taste, not about the data.

const path = require("path");

const {
  getTypeAttributeValue,
} = require(path.join(__dirname, "../../../services/fitting/liveFittingState"));
const {
  TIERS,
  resolveDoctrineEquipmentBand,
} = require(path.join(__dirname, "./roleTaxonomy"));

// His identifier convention, and it is exact: every one of the 80 fallbacks is
// its primary's `packageID` with this appended, and every one of them matches
// its primary on role, heritage, skill tier and subprofile as well. Two
// independent spellings of the same relationship agreeing 80 times is what makes
// deriving it safe rather than a guess.
const FALLBACK_PACKAGE_SUFFIX = "-fallback";

class DoctrineFallbackError extends Error {
  constructor(message, data = {}) {
    super(message);
    this.name = "DoctrineFallbackError";
    this.data = data;
  }
}

function normalizeDoctrineID(value) {
  return String(value === undefined || value === null ? "" : value).trim();
}

function resolveDoctrineFallbackID(doctrine) {
  return normalizeDoctrineID(doctrine && doctrine.fallbackDoctrineID);
}

// Cheapest to richest, so "no richer" is an index comparison. An undeclared
// band ranks -1 and compares as poorer than everything, which is the safe
// direction: an unbanded fallback is never rejected for being too rich.
function equipmentBandRank(doctrine) {
  return TIERS.indexOf(resolveDoctrineEquipmentBand(doctrine));
}

// Tech I is 0 and every faction, officer and Tech II grade is above it, so the
// raw attribute is already the ordering this needs. A hull the registry has
// nothing for ranks 0, which is what an unlinked reference store gives every
// hull -- so with no registry every pair compares equal and nothing is rejected.
function hullMetaGroupRank(shipTypeID) {
  const value = Number(getTypeAttributeValue(Math.trunc(Number(shipTypeID) || 0), "metaGroupID"));
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

// The problems with one primary/fallback pair, returned rather than thrown so a
// sweep can report all of them at once.
function checkFallbackPair(primary, fallback) {
  const problems = [];
  const primaryID = normalizeDoctrineID(primary && primary.doctrineID);
  const fallbackID = normalizeDoctrineID(fallback && fallback.doctrineID);
  const note = (reason, detail) => problems.push({
    doctrineID: primaryID,
    fallbackDoctrineID: fallbackID,
    reason,
    detail,
  });

  if (primaryID && fallbackID && primaryID === fallbackID) {
    note("FALLBACK_IS_SELF", "a doctrine cannot be its own fallback");
    return problems;
  }

  // One step, and no chains. His rule is that a fallback is never itself issued
  // as a primary, so it has nothing to fall back to; ours is the same statement
  // made checkable, and it is also what makes a cycle impossible without walking
  // the graph.
  if (resolveDoctrineFallbackID(fallback)) {
    note(
      "FALLBACK_HAS_ITS_OWN_FALLBACK",
      `${fallbackID} declares ${resolveDoctrineFallbackID(fallback)} -- a fallback is not issued as a primary, so it has nothing to fall to`,
    );
  }

  const primaryRole = String(primary && primary.role || "").trim().toLowerCase();
  const fallbackRole = String(fallback && fallback.role || "").trim().toLowerCase();
  if (primaryRole !== fallbackRole) {
    note("FALLBACK_ROLE_MISMATCH", `${primaryRole || "(none)"} -> ${fallbackRole || "(none)"}`);
  }

  // The subprofile is what the pilot is out doing. A roamer that loses its ship
  // is still a roamer, and every one of the 80 imported pairs agrees.
  const primarySub = String(primary && primary.subprofile || "").trim().toLowerCase();
  const fallbackSub = String(fallback && fallback.subprofile || "").trim().toLowerCase();
  if (primarySub !== fallbackSub) {
    note("FALLBACK_SUBPROFILE_MISMATCH", `${primarySub || "(none)"} -> ${fallbackSub || "(none)"}`);
  }

  const primaryBand = equipmentBandRank(primary);
  const fallbackBand = equipmentBandRank(fallback);
  if (fallbackBand > primaryBand) {
    note(
      "FALLBACK_BAND_RICHER",
      `${resolveDoctrineEquipmentBand(primary) || "(none)"} -> ` +
        `${resolveDoctrineEquipmentBand(fallback) || "(none)"}`,
    );
  }

  const primaryHull = hullMetaGroupRank(primary && primary.shipTypeID);
  const fallbackHull = hullMetaGroupRank(fallback && fallback.shipTypeID);
  if (fallbackHull > primaryHull) {
    note(
      "FALLBACK_HULL_RICHER",
      `${primary && primary.hullName || primary && primary.shipTypeID} (meta ${primaryHull}) -> ` +
        `${fallback && fallback.hullName || fallback && fallback.shipTypeID} (meta ${fallbackHull})`,
    );
  }

  return problems;
}

// ---------------------------------------------------------------------------
// The registry-wide index
// ---------------------------------------------------------------------------

// Built once from every catalog. `npcCatalogRegistry` is required lazily for the
// reason everything in this directory is: it loads five catalogs, and a caller
// that only wants to ask whether one doctrine has a fallback should not pay for
// 656 fits.
let cachedIndex = null;

function buildFallbackIndex() {
  if (cachedIndex) {
    return cachedIndex;
  }
  const { listAllDoctrines } = require(path.join(__dirname, "./npcCatalogRegistry"));
  const doctrinesByID = new Map();
  for (const catalog of listAllDoctrines()) {
    for (const doctrine of catalog.doctrines || []) {
      const doctrineID = normalizeDoctrineID(doctrine && doctrine.doctrineID);
      // First wins, matching how npcData indexes duplicate row IDs.
      if (doctrineID && !doctrinesByID.has(doctrineID)) {
        doctrinesByID.set(doctrineID, doctrine);
      }
    }
  }

  const fallbackIDByDoctrineID = new Map();
  const unresolved = [];
  for (const [doctrineID, doctrine] of doctrinesByID) {
    const fallbackID = resolveDoctrineFallbackID(doctrine);
    if (!fallbackID) {
      continue;
    }
    if (!doctrinesByID.has(fallbackID)) {
      unresolved.push({
        doctrineID,
        fallbackDoctrineID: fallbackID,
        reason: "FALLBACK_NOT_FOUND",
        detail: "no doctrine in any registered catalog has that ID",
      });
      continue;
    }
    fallbackIDByDoctrineID.set(doctrineID, fallbackID);
  }

  cachedIndex = { doctrinesByID, fallbackIDByDoctrineID, unresolved };
  return cachedIndex;
}

function clearFallbackIndexCache() {
  cachedIndex = null;
}

function resolveFallbackDoctrineID(doctrineID) {
  const index = buildFallbackIndex();
  const id = normalizeDoctrineID(doctrineID);
  // A wing tackler's variant (packageDoctrineCatalog) falls back with its rung.
  const rungID = normalizeDoctrineID(index.doctrinesByID.get(id) && index.doctrinesByID.get(id).tacklerOf);
  return index.fallbackIDByDoctrineID.get(id) || (rungID ? index.fallbackIDByDoctrineID.get(rungID) : null) || null;
}

function resolveFallbackDoctrine(doctrineID) {
  const fallbackID = resolveFallbackDoctrineID(doctrineID);
  return fallbackID ? buildFallbackIndex().doctrinesByID.get(fallbackID) || null : null;
}

function hasFallbackDoctrine(doctrineID) {
  return resolveFallbackDoctrineID(doctrineID) !== null;
}

function listFallbackPairs() {
  const index = buildFallbackIndex();
  return [...index.fallbackIDByDoctrineID.entries()].map(([doctrineID, fallbackID]) => ({
    primary: index.doctrinesByID.get(doctrineID),
    fallback: index.doctrinesByID.get(fallbackID),
  }));
}

// Every problem in the tree, for the sweep test. An unresolvable ID is reported
// beside a pair that resolved and then failed a rule, because from the reader's
// side they are the same kind of mistake.
function checkAllFallbacks() {
  const index = buildFallbackIndex();
  const problems = [...index.unresolved];
  for (const { primary, fallback } of listFallbackPairs()) {
    problems.push(...checkFallbackPair(primary, fallback));
  }
  return problems;
}

// ---------------------------------------------------------------------------
// The pilot has to be able to fly both
// ---------------------------------------------------------------------------

// A pilot's skills are derived from its fit, so a pilot derived from the primary
// alone cannot legally undock in the fallback. His genesis builds the skill list
// to cover both packages for exactly this reason
// (law33IdentityGenesisAuthority.js:122-124).
//
// This merges the two doctrines' finished `pilotSkills` lists rather than
// re-deriving a closure over both fits, and the difference is not cosmetic. Each
// catalog derives its own skills with its own options: the imported packages use
// `{ floor: 1, common: false, droneSkills: false }` plus his per-skill overrides,
// precisely so his four tiers do not collapse into one, while the four authored
// catalogs use the default floor of 4 and the common support skills. A
// re-derivation here would have to guess which set of options to use and would
// be wrong for at least one catalog -- measured on the first imported pair, it
// produced 17 skills against the primary's own 30, silently dropping every one
// of his overrides.
//
// So: the level is the higher of the two, and provenance is unioned, which is
// what "this pilot can fly both" means without a second opinion about how either
// list should have been built.
function mergePilotSkillLists(...lists) {
  const byTypeID = new Map();
  for (const list of lists) {
    for (const entry of Array.isArray(list) ? list : []) {
      const typeID = Math.trunc(Number(entry && entry.typeID) || 0);
      if (typeID <= 0) {
        continue;
      }
      const level = Math.max(1, Math.min(5, Math.trunc(Number(entry.level) || 0)));
      const existing = byTypeID.get(typeID);
      const sources = new Set([
        ...(existing ? existing.sources : []),
        ...(Array.isArray(entry.sources) ? entry.sources : []),
      ]);
      byTypeID.set(typeID, {
        typeID,
        level: Math.max(level, existing ? existing.level : 0),
        name: String((existing && existing.name) || entry.name || `Skill ${typeID}`),
        sources: [...sources],
      });
    }
  }
  return [...byTypeID.values()]
    // Absent rather than empty, matching what `derivePilotSkills` returns: an
    // empty array reads as provenance that was lost rather than never had.
    .map(({ sources, ...rest }) => (sources.length > 0 ? { ...rest, sources } : rest))
    .sort((left, right) => left.typeID - right.typeID);
}

function derivePilotSkillsForPair(primary, fallback) {
  return mergePilotSkillLists(
    primary && primary.pilotSkills,
    fallback && fallback.pilotSkills,
  );
}

// What the runtime asks for: the skills a pilot with this doctrine needs in
// order to fly its fallback too. Returns the doctrine's own list unchanged when
// there is no fallback, so the caller has no branch to write.
function derivePilotSkillsWithFallback(doctrine) {
  const fallback = resolveFallbackDoctrine(doctrine && doctrine.doctrineID);
  if (!fallback) {
    return Array.isArray(doctrine && doctrine.pilotSkills) ? doctrine.pilotSkills : [];
  }
  return derivePilotSkillsForPair(doctrine, fallback);
}

module.exports = {
  DoctrineFallbackError,
  FALLBACK_PACKAGE_SUFFIX,
  buildFallbackIndex,
  checkAllFallbacks,
  checkFallbackPair,
  clearFallbackIndexCache,
  mergePilotSkillLists,
  derivePilotSkillsForPair,
  derivePilotSkillsWithFallback,
  equipmentBandRank,
  hasFallbackDoctrine,
  hullMetaGroupRank,
  listFallbackPairs,
  resolveDoctrineFallbackID,
  resolveFallbackDoctrine,
  resolveFallbackDoctrineID,
};
