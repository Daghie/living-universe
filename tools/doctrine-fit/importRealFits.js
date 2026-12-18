#!/usr/bin/env node
"use strict";

// Turn real player fits into fits our doctrines can fly.
//
//   node tools/with-scratch-store.js --world tools/doctrine-fit/importRealFits.js
//   node tools/with-scratch-store.js --world tools/doctrine-fit/importRealFits.js --report
//   FITALL_LIBRARY=D:\somewhere\library.json node ... importRealFits.js
//
// The source is FitALL's `library.json`: 5,353 fits across 412 hulls, harvested
// from zkillboard killmails and ESI against SDE 3396210. They are real ships
// real players undocked in, and every slot is filled, which is the thing no fit
// this tree generates for itself has ever been.
//
// **This writes a data file and nothing else.** The catalogs read the file; they
// do not read the corpus, which lives outside the repository and is not
// something a server may depend on at runtime. Same shape as the imported
// doctrine authority in `governance/authority/`, and for the same reason.
//
// ## The two things a real fit needs before we can fly it
//
// **Bling.** 31% of the corpus is faction, deadspace, officer or storyline --
// players fly expensive ships, and `validateDoctrine` forbids a special grade at
// every band we author. So a blinged module is swapped for a tech-grade one in
// the same `groupID`: a Domination Inertial Stabilizers becomes the Tech II one,
// because group 762 is "Inertial Stabilizer" and its members are variations of
// each other. Size is matched on the name token where the module has one, so a
// Republic Fleet *Medium* Shield Extender cannot come back as a Small.
//
// **Tech level against the band.** Real fits are close to all Tech II -- a
// Badger off a killmail carries thirteen T2 modules -- and `civilian` and
// `standard` allow an industrial exactly zero. Rather than model the band rules
// here, the fit is tried as-is and then re-tried down-teched, and whichever
// passes `validateDoctrine` is kept. The rules stay in one place and this stays
// a search.
//
// ## Why the pilot's skills move too
//
// A real fit assumes the pilot who flew it, and a fit that validates here must
// still power on at spawn -- where `validateGovernedNpcDefinition` builds its
// own pilot with `derivePilotSkills`. So this calls that same function rather
// than composing a pilot of its own. Two pilots is what went wrong the first
// time: the importer widened the closure with the fitting skills at V, the
// spawn-time derivation dropped the ones no module requires, and eleven hulls
// validated here and were refused on grid there.
//
// ## What it deliberately does not do
//
// It does not choose which doctrine flies which fit. It emits candidates per
// hull and band, ranked, and the catalog picks the first one that suits its role
// -- because "a miner needs a mining laser" is a fact about the role and belongs
// beside the role, not in an importer.

const fs = require("fs");
const path = require("path");

// Read the catalogs as they are without a library, so regenerating over a bad
// one works. Set before any of them is required, because they read it on load.
process.env.REAL_FIT_LIBRARY_DISABLED = "1";

const ROOT = path.resolve(__dirname, "..", "..");
const OUT_PATH = path.join(
  ROOT, "server", "src", "space", "npc", "governance", "authority",
  "real-fit-library-v1.json",
);
// One machine's absolute path to a vendored copy of FitALL's output. Kept as a
// convenience default rather than pretended to be a repository path: the corpus
// is not in the tree, only the file this tool generates from it is. Override
// with FITALL_LIBRARY; provenance is in docs/SHIP-DOCTRINES.md.
const DEFAULT_LIBRARY = "G:\\Eve-SP-Lab\\vendor\\Elysian-FitALL V3\\data\\Fittings\\library.json";

const governance = require(path.join(
  ROOT, "server", "src", "space", "npc", "governance", "npcDoctrineGovernance",
));
const authoring = require(path.join(
  ROOT, "server", "src", "space", "npc", "governance", "doctrineAuthoring",
));
const liveFittingState = require(path.join(
  ROOT, "server", "src", "services", "fitting", "liveFittingState",
));
const itemTypeRegistry = require(path.join(
  ROOT, "server", "src", "services", "inventory", "itemTypeRegistry",
));

// How many fits to keep per hull and band. Enough that a role with a
// requirement -- a miner wanting a mining laser -- has somewhere to go when the
// best-scoring fit for the hull is a hauling one.
const CANDIDATES_PER_TARGET = 6;

// The slot families a doctrine cares about. `cargo` is whatever the pilot was
// carrying when it died, which is loot rather than a fit; the drone bay is
// authored on the doctrine already and is not ours to overwrite.
function slotFamily(flagID) {
  const flag = Math.trunc(Number(flagID) || 0);
  if (flag >= 11 && flag <= 18) return "low";
  if (flag >= 19 && flag <= 26) return "mid";
  if (flag >= 27 && flag <= 34) return "high";
  if (flag >= 92 && flag <= 94) return "rig";
  return "";
}

// Tech level and special grade are read through `classifyModuleType`, which is
// the classifier `validateDoctrine` itself uses, rather than off `metaGroupID`.
//
// That is not fastidiousness. `metaGroupID` is absent for most modules in this
// dataset -- it reads 0 for Power Diagnostic System II, Damage Control II and
// Large Shield Extender II alike -- so a normalizer built on it sees no Tech II
// anywhere and downgrades nothing, while the validator counts thirteen on the
// same Badger and refuses it. Two disagreeing opinions about what Tech II means
// is the whole of that bug, so there is now one.
function classify(typeID) {
  return governance.classifyModuleType(Math.trunc(Number(typeID) || 0));
}

const SIZE_TOKEN = /\b(Small|Medium|Large|X-Large|Capital)\b/i;

function sizeTokenOf(name) {
  const match = SIZE_TOKEN.exec(String(name || ""));
  return match ? match[1].toLowerCase() : "";
}

// A module's name with the tech numeral taken off, so "Kinetic Shield Amplifier
// II" and "Kinetic Shield Amplifier I" agree and can be recognised as the same
// module at two tech levels.
//
// This is what stops a downgrade from flattening a fit. Group 1000-odd is
// "Shield Amplifier" and holds the EM, kinetic, thermal and explosive ones
// together, so choosing by group alone turned a real Badger's EM/kinetic/thermal
// spread into four EM amplifiers -- a legal fit, a nonsense one, and precisely
// the "random modules" complaint this import exists to answer.
function baseNameOf(name) {
  return String(name || "").replace(/\s+(?:I|II)$/, "").trim().toLowerCase();
}

// Every published item indexed by group, built once. This is the substitution
// table and it is not authored: two modules in the same group are variations of
// the same module, which is exactly the relationship a downgrade needs.
let cachedGroupIndex = null;

function buildGroupIndex() {
  if (cachedGroupIndex) {
    return cachedGroupIndex;
  }
  const byGroup = new Map();
  for (let typeID = 1; typeID < 100000; typeID += 1) {
    const item = itemTypeRegistry.resolveItemByTypeID(typeID);
    if (!item || !item.groupID) {
      continue;
    }
    // Unpublished types are in the registry and are not things to fly --
    // `itemTypeIDByName` refuses them by name, which is where a substitution
    // that picked one surfaces: "50mm Steel Plates II" is a real row and a dead
    // module, and it reached a doctrine because this index did not ask.
    if (!item.published) {
      continue;
    }
    const classified = classify(typeID);
    if (!classified) {
      continue;
    }
    if (!byGroup.has(item.groupID)) {
      byGroup.set(item.groupID, []);
    }
    byGroup.get(item.groupID).push({
      typeID,
      name: String(item.name || ""),
      techTwo: Boolean(classified.techTwo),
      specialGrade: Boolean(classified.specialGrade),
    });
  }
  cachedGroupIndex = byGroup;
  return cachedGroupIndex;
}

const substitutionCache = new Map();

function unacceptable(candidate, allowTechTwo) {
  return candidate.specialGrade || (!allowTechTwo && candidate.techTwo);
}

// The tech-grade module standing in for a blinged or over-teched one. Returns 0
// when the group has no acceptable member, which fails the fit rather than
// dropping the module -- a fit with a hole in it is the thing this whole
// exercise exists to stop shipping.
function substituteModule(typeID, allowTechTwo) {
  const cacheKey = `${typeID}|${allowTechTwo ? 1 : 0}`;
  if (substitutionCache.has(cacheKey)) {
    return substitutionCache.get(cacheKey);
  }
  const classified = classify(typeID);
  const original = itemTypeRegistry.resolveItemByTypeID(typeID);
  // An unpublished module needs replacing for the same reason a blinged one
  // does: it is not a thing that can be flown. The corpus carries a few, because
  // a killmail records what was on the ship rather than what is still on sale.
  const needsSubstitute = Boolean(classified) && (
    !original || !original.published || unacceptable(classified, allowTechTwo)
  );
  let resolved = classified ? typeID : 0;
  if (needsSubstitute) {
    const item = original;
    const pool = (buildGroupIndex().get(item && item.groupID) || [])
      .filter((candidate) => !unacceptable(candidate, allowTechTwo));
    const wantedSize = sizeTokenOf(item && item.name);
    const sized = pool.filter((candidate) => sizeTokenOf(candidate.name) === wantedSize);
    const candidates = sized.length > 0 ? sized : pool;

    // Same module, other tech level, wherever the names say so. A faction
    // module carries a prefix its tech-grade twin does not -- "Domination
    // Inertial Stabilizers" against "Inertial Stabilizers II" -- so a suffix
    // match catches that case too, and group order is only the last resort.
    const wantedBase = baseNameOf(item && item.name);
    const sameModule = candidates.filter((candidate) => {
      const base = baseNameOf(candidate.name);
      return base === wantedBase || (base.length > 0 && wantedBase.endsWith(base));
    });
    const named = sameModule.length > 0 ? sameModule : candidates;

    // With Tech II allowed it is the best thing that is not bling; without, the
    // best thing that is not Tech II either.
    const preferred = allowTechTwo
      ? named.filter((candidate) => candidate.techTwo)
      : named.filter((candidate) => !candidate.techTwo);
    const pick = preferred[0] || named[0];
    resolved = pick ? pick.typeID : 0;
  }
  substitutionCache.set(cacheKey, resolved);
  return resolved;
}

// One corpus record's slot hardware, as the module list a doctrine takes: one
// entry per type, carrying the slots it occupies. Same shape
// `packageDoctrineCatalog` builds, so `flagIDs` is the quantity and the fit
// lands in the slots the player actually used.
function buildModules(record, allowTechTwo) {
  const byTypeID = new Map();
  for (const [rawTypeID, flagID] of record.fitData || []) {
    if (!slotFamily(flagID)) {
      continue;
    }
    const typeID = substituteModule(Math.trunc(Number(rawTypeID) || 0), allowTechTwo);
    if (typeID <= 0) {
      return null;
    }
    if (!byTypeID.has(typeID)) {
      byTypeID.set(typeID, {
        typeID,
        name: authoring.itemNameByTypeID(typeID),
        quantity: 0,
        flagIDs: [],
      });
    }
    const entry = byTypeID.get(typeID);
    entry.quantity += 1;
    entry.flagIDs.push(Math.trunc(Number(flagID) || 0));
  }
  const modules = [...byTypeID.values()];
  for (const entry of modules) {
    entry.flagIDs.sort((left, right) => left - right);
  }
  return modules.length > 0 ? modules : null;
}

// The pilot the spawn check will build for this fit, built by the spawn check's
// own function. Nothing here decides what a pilot knows.
function pilotSkillsFor(shipTypeID, modules) {
  return authoring.derivePilotSkills([
    shipTypeID,
    ...modules.map((entry) => Math.trunc(Number(entry && entry.typeID) || 0)),
  ]);
}

// Role and subprofile are named only because `validateDoctrine` demands a
// declared pair before it will look at the fit. Nothing about the band, CPU,
// powergrid or tech checks reads either, so one valid pair stands in for all of
// them and the catalog applies the real role later.
const PROBE_ROLE = "hauler";

// One probe, against the pilot the spawner will build. `npcDoctrineFitIntegrity`
// is what proves the two agree; this tool only has to ask the same question.
function validateCandidate(shipTypeID, band, modules) {
  const result = governance.validateDoctrine({
    doctrineID: "real-fit-import-probe",
    role: PROBE_ROLE,
    equipmentBand: band,
    shipTypeID,
    modules,
    pilotSkills: pilotSkillsFor(shipTypeID, modules),
  });
  return {
    ok: Boolean(result) && result.valid !== false && !result.errorMsg,
    errorMsg: (result && result.errorMsg) || "",
  };
}

function scoreOf(record) {
  const match = /score=(\d+)/.exec(String(record.description || ""));
  return match ? Number(match[1]) : 0;
}

function killmailOf(record) {
  const match = /killmail=(\d+)/.exec(String(record.description || ""));
  return match ? Number(match[1]) : 0;
}

// Try the fit as it was flown, then down-teched. Whichever validates first is
// the one we keep, and `downTeched` is recorded so a reader can tell a fit we
// took from a fit we altered.
function resolveCandidate(shipTypeID, band, record) {
  for (const allowTechTwo of [true, false]) {
    const modules = buildModules(record, allowTechTwo);
    if (!modules) {
      continue;
    }
    const verdict = validateCandidate(shipTypeID, band, modules);
    if (verdict.ok) {
      return { modules, downTeched: !allowTechTwo };
    }
  }
  return null;
}

function main() {
  const args = process.argv.slice(2);
  const reportOnly = args.includes("--report");
  const libraryPath = process.env.FITALL_LIBRARY || DEFAULT_LIBRARY;

  if (!fs.existsSync(libraryPath)) {
    // The old message named a path and stopped, which told a second machine
    // nothing: not what the file is, not where to get it, and not that the
    // committed output already exists so nothing is actually broken.
    console.error(`No FitALL fit corpus at:\n  ${libraryPath}`);
    if (!process.env.FITALL_LIBRARY) {
      console.error(
        "\nThat is the default, and it is one machine's absolute path to a " +
        "vendored\ncopy of FitALL's output. Set FITALL_LIBRARY to your own " +
        "library.json:\n\n  FITALL_LIBRARY=D:\\somewhere\\library.json node ... " +
        "importRealFits.js",
      );
    }
    console.error(
      "\nThe corpus is FitALL's library.json: 5,353 fits across 412 hulls, " +
      "harvested\nfrom zkillboard killmails and ESI against SDE 3396210. It is " +
      "not in the\nrepository and never will be -- the *generated* file is the " +
      "artifact:\n\n  " + path.relative(ROOT, OUT_PATH).replace(/\\/g, "/") +
      "\n\nThat file is committed and is what the server reads, so nothing is " +
      "broken by\nthis failure. Only regeneration needs the corpus. See " +
      "docs/SHIP-DOCTRINES.md\n\"Where the real fits come from\".",
    );
    process.exit(2);
  }

  const corpus = JSON.parse(fs.readFileSync(libraryPath, "utf8"));
  const byShip = new Map();
  for (const record of corpus.records || []) {
    if (record.status !== "ok") {
      continue;
    }
    if (!byShip.has(record.shipName)) {
      byShip.set(record.shipName, []);
    }
    byShip.get(record.shipName).push(record);
  }

  // What the catalogs actually need, asked of the catalogs rather than guessed:
  // every distinct hull and band a doctrine is authored at today.
  const registry = require(path.join(
    ROOT, "server", "src", "space", "npc", "governance", "npcCatalogRegistry",
  ));
  const roleTaxonomy = require(path.join(
    ROOT, "server", "src", "space", "npc", "governance", "roleTaxonomy",
  ));
  const targets = new Map();
  for (const catalog of registry.listAllDoctrines()) {
    for (const doctrine of catalog.doctrines || []) {
      const band = roleTaxonomy.resolveDoctrineEquipmentBand(doctrine) || "";
      const hull = String(doctrine.hullName || "");
      if (!band || !hull) {
        continue;
      }
      const key = `${hull}|${band}`;
      if (!targets.has(key)) {
        targets.set(key, { hull, band, shipTypeID: doctrine.shipTypeID, doctrines: 0 });
      }
      targets.get(key).doctrines += 1;
    }
  }

  const records = [];
  const misses = [];
  for (const target of [...targets.values()].sort(
    (left, right) => left.hull.localeCompare(right.hull) || left.band.localeCompare(right.band),
  )) {
    const fits = (byShip.get(target.hull) || [])
      .slice()
      .sort((left, right) => scoreOf(right) - scoreOf(left));
    const candidates = [];
    for (const fit of fits) {
      if (candidates.length >= CANDIDATES_PER_TARGET) {
        break;
      }
      const resolved = resolveCandidate(target.shipTypeID, target.band, fit);
      if (!resolved) {
        continue;
      }
      candidates.push({
        killmailID: killmailOf(fit),
        score: scoreOf(fit),
        downTeched: resolved.downTeched,
        modules: resolved.modules,
      });
    }
    if (candidates.length === 0) {
      misses.push(target);
      continue;
    }
    records.push({
      hullName: target.hull,
      shipTypeID: target.shipTypeID,
      equipmentBand: target.band,
      doctrinesServed: target.doctrines,
      candidates,
    });
  }

  const covered = records.length;
  const total = targets.size;
  console.log(`targets (hull x band): ${total}`);
  console.log(`covered by at least one validating real fit: ${covered} (${(covered / total * 100).toFixed(1)}%)`);
  console.log(`down-teched candidates: ${records.reduce((n, r) => n + r.candidates.filter((c) => c.downTeched).length, 0)} of ${records.reduce((n, r) => n + r.candidates.length, 0)}`);
  if (misses.length > 0) {
    console.log(`\nno validating fit for ${misses.length} target(s):`);
    for (const miss of misses) {
      console.log(`  ${miss.hull} @ ${miss.band} (${miss.doctrines} doctrine(s))`);
    }
  }

  if (reportOnly) {
    return;
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    tool: "tools/doctrine-fit/importRealFits.js",
    source: {
      tool: corpus.tool,
      generatedAt: corpus.generatedAt,
      sdeBuild: corpus.sdeBuild,
      fittingCount: corpus.fittingCount,
    },
    candidatesPerTarget: CANDIDATES_PER_TARGET,
    records,
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`\nwrote ${path.relative(ROOT, OUT_PATH)}`);
}

main();
