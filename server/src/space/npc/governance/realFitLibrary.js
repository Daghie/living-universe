"use strict";

// Real player fits, for doctrines that would otherwise generate their own.
//
// The fits in `authority/real-fit-library-v1.json` came off killmails: real
// ships real players undocked in, with every slot filled and the modules in the
// slots their owner actually used. `tools/doctrine-fit/importRealFits.js` wrote
// that file, and the header there explains what it had to normalize -- bling
// down to tech grade, and Tech II down to Tech I wherever the equipment band
// forbids it.
//
// **This module holds no fits and no opinions about hulls.** It is a lookup:
// given a hull, a band and a role, hand back the module list of the best real
// fit that suits, or nothing. A caller that gets nothing keeps the fit it
// already had, which is what makes adopting this reversible one doctrine at a
// time rather than all at once.
//
// ## Why the role is asked for
//
// The corpus is keyed by hull, and a hull does not imply a job. Most of the time
// it nearly does -- a Retriever off a killmail is mining, because that is what
// Retrievers do -- but an Orca is a fleet booster to one player and a freight
// hauler to the next, and taking the freight one would leave a doctrine whose
// `miningSupportProfile` promises a foreman burst it does not carry.
//
// So a role may declare module groups it cannot do its job without, and a
// candidate lacking them is passed over for the next. This is the same check
// `reviewPackageFits.js` calls "a purpose the fit does not deliver", applied
// before the fit is adopted instead of reported on afterwards.

const fs = require("fs");
const path = require("path");

const LIBRARY_PATH = path.join(__dirname, "authority", "real-fit-library-v1.json");

const {
  normalizeRole,
} = require(path.join(__dirname, "./roleTaxonomy"));
const {
  resolveItemByTypeID,
} = require(path.join(__dirname, "../../../services/inventory/itemTypeRegistry"));

// What a role cannot do its job without, as item group IDs.
//
// Groups rather than names, because a group is the thing the SDE actually
// asserts: 464 holds every strip miner and ice harvester, 54 every mining laser,
// 1770 every mining foreman burst. A role absent from this table accepts any
// fit for its hull, which is the right default -- a police Caracal has no module
// it must carry, it just has to be a Caracal that works.
//
// ## The shape: AND across the entries, OR inside one
//
// Each role maps to a list of REQUIREMENTS, and each requirement is a list of
// group IDs that satisfy it. A candidate must satisfy **every** requirement, and
// **any** group inside one satisfies it.
//
// It was a flat list of group IDs until 2026-09-01, tested with `.some()`, which
// could only ever express "one of these". That was right for `miner` and could
// not express `mining_support`, whose two needs are independent -- adding a
// second group to the flat list would have *widened* the check to "a burst or a
// tractor beam" and accepted strictly more fits, which is the opposite of the
// intent. The nesting is what makes the second requirement mean AND.
const REQUIRED_GROUP_SETS_BY_ROLE = Object.freeze({
  // A mining laser, a strip miner or an ice harvester. Any of the three is
  // mining; none of them is a Retriever someone was hauling ore in.
  miner: Object.freeze([Object.freeze([54, 464, 483])]),
  // A mining foreman burst, and separately a tractor beam. The support hulls
  // exist to run a burst, and to pull the jetcans their wing throws.
  //
  // 650 is a requirement of its own because the tractor beam is not decoration
  // on this role, it is a code path: `miningNpcOperations.js:4158` resolves the
  // module by its SDE effect name `tractorBeamCan` and `:4791` returns early when
  // the hauler has none, so a support flight with no tractor beam silently stops
  // collecting ore and nothing reports it. The authored Orca and Porpoise
  // doctrines both fit one deliberately; the first real fits adopted for those
  // hulls did not, and that is the regression
  // `verifyLivingUniversePhysicalBehavior:438` caught.
  //
  // Measured 2026-09-01 against `real-fit-library-v1.json`: of 6 `orca|elite`
  // candidates 5 carry a burst and **none** carries a tractor beam, and the same
  // for 6 of 6 `porpoise|veteran`. So today this rejects every candidate for both
  // hulls and both doctrines keep their authored fit -- which is the designed
  // outcome, not a workaround. A real booster fit that also tractors will be
  // adopted the moment the corpus offers one.
  mining_support: Object.freeze([Object.freeze([1770]), Object.freeze([650])]),
});

// There is no pilot to carry alongside the fit, and there was one here.
//
// A real fit was flown by a real pilot with real fitting skills, so adopting
// one used to mean adding those six skills to the doctrine by hand -- without
// them a Caldari police Caracal landed at 627 of 625 CPU and refused to build.
// All six are part of the derived pilot every doctrine gets now, so an adopted
// fit and an authored one are flown by the same person and nothing has to
// travel with the modules.

let cachedLibrary = null;

// Read lazily, and tolerate absence. The file is generated from a corpus that
// lives outside this repository, so a checkout that has never run the importer
// is a normal state and must not be a crash -- it is simply a world where every
// doctrine keeps its authored fit.
function loadLibrary() {
  if (cachedLibrary) {
    return cachedLibrary;
  }
  let payload = null;
  // The importer asks the catalogs which hulls and bands to cover, and the
  // catalogs ask this file for their fits -- so regenerating the library while a
  // bad one is on disk fails inside the tool that exists to replace it. The
  // importer sets this, and gets the catalogs as they are without any library at
  // all, which is the state it is generating *from*.
  if (process.env.REAL_FIT_LIBRARY_DISABLED === "1") {
    cachedLibrary = { payload: null, byKey: new Map() };
    return cachedLibrary;
  }
  try {
    payload = JSON.parse(fs.readFileSync(LIBRARY_PATH, "utf8"));
  } catch (_error) {
    payload = null;
  }
  const byKey = new Map();
  for (const record of (payload && payload.records) || []) {
    const key = libraryKey(record.hullName, record.equipmentBand);
    if (key && !byKey.has(key)) {
      byKey.set(key, record);
    }
  }
  cachedLibrary = { payload, byKey };
  return cachedLibrary;
}

function clearLibraryCache() {
  cachedLibrary = null;
}

function libraryKey(hullName, equipmentBand) {
  const hull = String(hullName || "").trim().toLowerCase();
  const band = String(equipmentBand || "").trim().toLowerCase();
  return hull && band ? `${hull}|${band}` : "";
}

function groupIDOf(typeID) {
  const item = resolveItemByTypeID(Math.trunc(Number(typeID) || 0));
  return item ? Math.trunc(Number(item.groupID) || 0) : 0;
}

// Ice against ore, and the only signal this dataset offers for it is the name.
//
// Group 464 is "Strip Miner" and holds the ice harvesters beside the ore strip
// miners, so the group cannot tell them apart; the required-skill closure comes
// back empty for both. Meanwhile the distinction is real and load-bearing -- the
// first Mackinaw this library offered was somebody's ore fit, and adopting it
// gave an `ice_exhumer` doctrine with `resourceFamily: "ice"` two strip miners
// and no ice harvester.
//
// So it is matched on the name, deliberately and with the reason written down,
// rather than left wrong because the tidier signal does not exist here.
const ICE_MODULE_PATTERN = /\bIce Harvester\b/i;

function candidateHarvestsIce(candidate) {
  return (candidate.modules || []).some((entry) => ICE_MODULE_PATTERN.test(String(entry.name || "")));
}

function candidateSatisfiesRole(candidate, role, resourceFamily) {
  const requirements = REQUIRED_GROUP_SETS_BY_ROLE[normalizeRole(role)];
  if (!requirements || requirements.length === 0) {
    return true;
  }
  const groups = new Set((candidate.modules || []).map((entry) => groupIDOf(entry.typeID)));
  // Every requirement, any group within it. See the table's own header.
  const satisfiesAll = requirements.every(
    (groupIDs) => groupIDs.some((groupID) => groups.has(groupID)),
  );
  if (!satisfiesAll) {
    return false;
  }
  const family = String(resourceFamily || "").trim().toLowerCase();
  if (family === "ice") {
    return candidateHarvestsIce(candidate);
  }
  if (family === "ore") {
    return !candidateHarvestsIce(candidate);
  }
  return true;
}

// The module list a doctrine should fly, in the shape `defineDoctrine` takes:
// objects carrying a name, a quantity and the slot flags the fit occupies.
// `parseQuantifiedName` passes an object straight through, so the flags survive
// onto the module and the fit lands where its owner put it rather than in
// whichever slot the auto-fitter picks first.
//
// Returns null wherever there is no answer -- no library, no fit for that hull
// and band, or none that suits the role.
function resolveRealFitModules({ hullName, equipmentBand, role, resourceFamily } = {}) {
  const record = loadLibrary().byKey.get(libraryKey(hullName, equipmentBand));
  if (!record) {
    return null;
  }
  const candidate = (record.candidates || []).find(
    (entry) => candidateSatisfiesRole(entry, role, resourceFamily),
  );
  if (!candidate) {
    return null;
  }
  return (candidate.modules || []).map((entry) => ({
    name: entry.name,
    quantity: entry.quantity,
    flagIDs: [...(entry.flagIDs || [])],
  }));
}

function hasRealFit(hullName, equipmentBand) {
  return loadLibrary().byKey.has(libraryKey(hullName, equipmentBand));
}

// What the library covers, for the tests and for a census that wants to say how
// much of the world is flying a real fit.
function describeLibrary() {
  const { payload, byKey } = loadLibrary();
  return {
    present: Boolean(payload),
    generatedAt: (payload && payload.generatedAt) || "",
    source: (payload && payload.source) || null,
    targets: byKey.size,
    candidates: [...byKey.values()].reduce(
      (total, record) => total + (record.candidates || []).length,
      0,
    ),
  };
}

module.exports = {
  LIBRARY_PATH,
  REQUIRED_GROUP_SETS_BY_ROLE,
  clearLibraryCache,
  describeLibrary,
  hasRealFit,
  resolveRealFitModules,
};
