"use strict";

// The 416 imported doctrine packages.
//
// **This catalog holds no fits.** It reads them out of
// `authority/current-doctrine-authority-v2.json`, resolves every hull, module,
// charge, drone and skill *by name* through `doctrineAuthoring`, and hands each
// record to `finalizeDoctrine` -- the same funnel the other four catalogs use.
// That shape is the point of the whole exercise: the authority file stays the
// source of truth, so the next candidate of it is a file swap and a re-run of
// the sweep rather than a merge against four hundred hand-transcribed fits.
//
// Nothing here was converted. Measured on 2026-08-29, before a line of this
// file existed: 301 distinct item references and 186 distinct skills, every one
// resolving by name through `itemTypeIDByName` to the exact type ID the
// authority file already carries beside it -- no ambiguity, no misses, no
// disagreements. So the import asserts the two agree rather than trusting
// either, and a future disagreement is a data defect that names itself instead
// of a fit that quietly flies the wrong gun.
//
// ## What is imported and what is not
//
// Imported: the fit, the pilot's skills with their provenance, and the package
// identity -- his ID, heritage, purpose, notes, source keys and per-record
// digest.
//
// **Spawnable, with one narrow owner.** Since 2026-08-29 all 416 packages
// contribute profile and loadout rows. Phase 2 additionally publishes one
// single-profile group for each of the 16 Manufacturer mobility doctrines.
// Those groups are not in a spawn pool or population plan: the research
// workflow alone creates one while preserving the existing industrial worker's
// identity and assigning its corporation-owned hull.
//
// ## Three things that are our choice rather than his data
//
// **Roles.** Six of his nine map onto ours without inventing anything.
// `Courier`, `Market Operator` and `Manufacturer` had no home and are now
// declared in `roleTaxonomy.js`; `Pirate` and `Pirate Fallback` both map to
// `highsec_pirate` and are told apart by `packageUseRule`, which is the field
// that says a fallback is never a second genesis grant.
//
// **Skill tier, not equipment band.** His `tier` lands on `skillTier`, the
// second axis declared for exactly this on 2026-08-29. It is not the equipment
// band: validating these 416 at each of our five bands collapses three of his
// four tiers into `elite`, which is what one axis costs.
//
// **The band is a ceiling, uniformly `elite`.** A band is a budget for what the
// hull may carry -- `maxTechTwoModules` and `maxRarityScore` -- rather than a
// claim about how rich this particular fit is, and all 416 fit inside `elite`
// with no special-grade module anywhere. Tightening it per package means
// deriving a band from a fit, which is deliberately deferred to the tracker.
//
// ## Two traps in front of anyone re-measuring this
//
// Both are now written up in `docs/SHIP-DOCTRINES.md`, and both produce a
// convincing false negative: validate a fit without its pilot's skills and 107
// of these fail on electrics, and leave a charge without a `moduleFlagIDs`
// selector and 152 collide. Neither is a broken fit.

const path = require("path");

const {
  deriveDefenseFlights,
  finalizeDoctrine,
  itemNameByTypeID,
  itemTypeIDByName,
} = require(path.join(__dirname, "./doctrineAuthoring"));
const {
  FALLBACK_PACKAGE_SUFFIX,
} = require(path.join(__dirname, "./doctrineFallbacks"));
// Our corrections to his data, applied on the way in so a newer candidate of the
// authority file cannot silently revert them. See that file's header for why
// they are not typed into the authority file or into this one.
const {
  applyPackageOverrides,
  getOverrideReport,
} = require(path.join(__dirname, "./packageDoctrineOverrides"));
const tacklerVariants = require(path.join(__dirname, "./tacklerVariants"));

const AUTHORITY_PATH = path.join(
  __dirname,
  "authority",
  "current-doctrine-authority-v2.json",
);

// Every fit in here is inside the elite budget and none carries a special-grade
// module. See the header for why this is one value rather than 416.
const EQUIPMENT_BAND = "elite";

// His role string -> ours. `Pirate Fallback` deliberately shares a role with
// `Pirate`: they are the same job flown under different supply rules, and the
// rule travels on the doctrine as `packageUseRule`.
const ROLE_BY_PACKAGE_ROLE = Object.freeze({
  Courier: "courier",
  // Generalist is mapped per episode kind in mapRole(), not here.
  Manufacturer: "manufacturer",
  "Market Operator": "market_operator",
  Miner: "miner",
  Pirate: "highsec_pirate",
  "Pirate Fallback": "highsec_pirate",
  Police: "police",
  Transporter: "hauler",
});

// His subprofile string -> ours. Written out rather than slugged by rule so a
// new value in a later candidate fails loudly instead of inventing a subprofile
// the taxonomy has never heard of.
const SUBPROFILE_BY_PACKAGE_SUBPROFILE = Object.freeze({
  Courier: "courier",
  Escort: "escort",
  "Heavy Response": "heavy_response",
  "Ice Miner": "ice_miner",
  "Loot Scooper": "loot_scooper",
  "Lowsec Gatecamp": "lowsec_gatecamp",
  Manufacturer: "manufacturer",
  "Market Operator": "market_operator",
  // The Generalist packages are one pilot's finite episodes, with no standing job.
  "No permanent subprofile": "",
  "Anti-Pirate Response": "anti_pirate_response",
  "Ore Miner": "ore_miner",
  "Ratter / Security Patrol": "ratter_security_patrol",
  Roamer: "roamer",
  Salvager: "salvager",
  Transporter: "transporter",
});

// A drone with one of these purposes is launched to do something to another
// ship, so it belongs in a defence flight. A mining drone does not: it sits in
// the bay, is authored `active: false`, and a "flight" of them would be a
// flight ordered to shoot asteroids.
const LAUNCHED_DRONE_PURPOSES = Object.freeze(new Set([
  "combat",
  "defence",
  "primary combat damage",
  "remote repair",
]));

class DoctrinePackageImportError extends Error {
  constructor(message, data = {}) {
    super(message);
    this.name = "DoctrinePackageImportError";
    this.data = data;
  }
}

// The assertion that makes importing by name safe. His record carries both the
// name and the type ID; we resolve the name ourselves and refuse if the two
// disagree, so a rename or a renumber upstream stops the load with both numbers
// in the message rather than fitting a plausible wrong item.
function resolveAgreedTypeID(entry, context) {
  const name = String(entry && entry.name || "").trim();
  if (!name) {
    throw new DoctrinePackageImportError(`${context}: entry with no name`, { context, entry });
  }
  const resolved = itemTypeIDByName(name, context);
  const claimed = Math.trunc(Number(entry && entry.typeID) || 0);
  if (claimed > 0 && claimed !== resolved) {
    throw new DoctrinePackageImportError(
      `${context}: "${name}" is type ${resolved} here and ${claimed} in the authority file ` +
        `(${itemNameByTypeID(claimed) || "unknown to us"})`,
      { context, name, resolved, claimed },
    );
  }
  return resolved;
}

// His module rows are one per slot. Ours are one per type carrying the slots it
// occupies, which `expandAuthoredModules` reads directly -- so the fits land in
// the slots he authored rather than in plausible auto-fitted ones.
function buildModules(record, context) {
  const byTypeID = new Map();
  for (const entry of Array.isArray(record.modules) ? record.modules : []) {
    const typeID = resolveAgreedTypeID(entry, `${context} modules`);
    const flagID = Math.trunc(Number(entry && entry.flagID) || 0);
    const existing = byTypeID.get(typeID);
    if (existing) {
      existing.quantity += 1;
      if (flagID > 0) {
        existing.flagIDs.push(flagID);
      }
      continue;
    }
    byTypeID.set(typeID, {
      typeID,
      name: itemNameByTypeID(typeID),
      quantity: 1,
      flagIDs: flagID > 0 ? [flagID] : [],
    });
  }
  return [...byTypeID.values()].map((entry) => ({
    ...entry,
    flagIDs: entry.flagIDs.sort((left, right) => left - right),
  }));
}

// His charge rows are one per loaded slot and carry the slot's own flag. Ours
// take `moduleFlagIDs` -- the selector whose absence is the second of the two
// traps in the header. Rows for the same charge at the same per-module quantity
// collapse into one entry naming every slot it loads into.
function buildCharges(record, context) {
  const byKey = new Map();
  for (const entry of Array.isArray(record.charges) ? record.charges : []) {
    const typeID = resolveAgreedTypeID(entry, `${context} charges`);
    const quantity = Math.max(1, Math.trunc(Number(entry && entry.quantity) || 1));
    const flagID = Math.trunc(Number(entry && entry.flagID) || 0);
    if (flagID <= 0) {
      throw new DoctrinePackageImportError(
        `${context}: charge "${entry.name}" names no slot, which would bind it to every ` +
          "compatible module on the hull",
        { context, typeID },
      );
    }
    const key = `${typeID}|${quantity}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.moduleFlagIDs.push(flagID);
      continue;
    }
    byKey.set(key, {
      typeID,
      name: itemNameByTypeID(typeID),
      quantityPerModule: quantity,
      moduleFlagIDs: [flagID],
    });
  }
  return [...byKey.values()].map((entry) => ({
    ...entry,
    moduleFlagIDs: entry.moduleFlagIDs.sort((left, right) => left - right),
  }));
}

function buildDroneBay(record, context) {
  return (Array.isArray(record.drones) ? record.drones : []).map((entry) => {
    const typeID = resolveAgreedTypeID(entry, `${context} drones`);
    const purpose = String(entry && entry.purpose || "").trim().toLowerCase();
    return {
      typeID,
      name: itemNameByTypeID(typeID),
      quantity: Math.max(1, Math.trunc(Number(entry && entry.quantity) || 1)),
      // Our own bays spell this `defense`; his says what the drones are for in
      // more detail, and the detail is worth keeping. Anything launched reads
      // as defence to the engine.
      role: LAUNCHED_DRONE_PURPOSES.has(purpose) ? "defense" : "utility",
      purpose,
      active: entry.active === true,
    };
  });
}

// The Drones skill, which is what decides how many of a bay actually get out.
const DRONES_SKILL_NAME = "Drones";

// 216 of the 416 carry drones and none authors a flight, which strict
// validation refuses. That looked like 216 pieces of work and was never even
// the 21 distinct loadouts it was priced at: his rows already say what each
// drone is for and whether it is flown, so the flight derives from the bay by
// the same rule every other catalog uses.
//
// One thing that rule cannot know here. Every other catalog trains its pilots
// to Drones V, so a flight is only ever capped by the hull's bandwidth. These
// pilots are trained to the level his package assigns, and an entry-tier
// Gallente ratter carries three Hobgoblins on Drones II -- three in the bay,
// two in space, which is ordinary in EVE and refused by
// `NPC_DOCTRINE_DRONE_CONTROL_SKILL_INSUFFICIENT`. So the derived flights are
// then trimmed to what the pilot can hold control of, in bay order, and a
// flight left with nothing to launch is dropped rather than authored empty.
function buildDefenseFlights(shipTypeID, droneBay, dronesLevel) {
  const launched = droneBay.filter((entry) => (
    entry.active === true && LAUNCHED_DRONE_PURPOSES.has(entry.purpose)
  ));
  if (launched.length === 0) {
    return [];
  }
  const derived = deriveDefenseFlights(shipTypeID, launched);
  let remaining = Math.max(0, Math.min(5, Math.trunc(Number(dronesLevel) || 0)));
  const trimmed = [];
  for (const flight of derived) {
    const launchCount = Math.min(flight.launchCount, remaining);
    if (launchCount <= 0) {
      break;
    }
    trimmed.push({ ...flight, launchCount });
    remaining -= launchCount;
  }
  return trimmed;
}

// His `assignedSkills` become `extra` overrides, by name, carrying his own
// `sources` -- `role:courier`, `prerequisite:3452`, `item:672`. That is a
// resolved prerequisite tree per fit and is one of the three reasons the data
// is worth having; `finalizeDoctrine` grew the `{ level, sources }` override
// shape on 2026-08-28 for exactly this.
function buildSkillOverrides(record, context) {
  const extra = {};
  for (const entry of Array.isArray(record.assignedSkills) ? record.assignedSkills : []) {
    const name = String(entry && entry.skillName || "").trim();
    if (!name) {
      continue;
    }
    const resolved = itemTypeIDByName(name, `${context} assignedSkills`);
    const claimed = Math.trunc(Number(entry && entry.skillTypeID) || 0);
    if (claimed > 0 && claimed !== resolved) {
      throw new DoctrinePackageImportError(
        `${context}: skill "${name}" is type ${resolved} here and ${claimed} in the ` +
          "authority file",
        { context, name, resolved, claimed },
      );
    }
    const level = Math.max(1, Math.min(5, Math.trunc(Number(entry && entry.level) || 0)));
    const sources = (Array.isArray(entry && entry.sources) ? entry.sources : [])
      .map((source) => String(source || "").trim())
      .filter(Boolean);
    const existing = extra[name];
    extra[name] = {
      level: Math.max(level, existing ? existing.level : 0),
      sources: [...new Set([...(existing ? existing.sources : []), ...sources])],
    };
  }
  return extra;
}

// #32: a Generalist is one pilot doing finite episodes, and the authority file ships three packages per heritage and
// tier -- a combat frigate, a cargo hull and a Venture with mining lasers. They were all filed as `combat`, so the
// mining and hauling hulls read as alliance-war line hulls. The role follows the episode kind the package id names;
// an id that names none stops the load rather than guessing.
const ROLE_BY_GENERALIST_EPISODE = Object.freeze({ combat: "combat", hauling: "hauler", mining: "miner" });

function mapRole(record) {
  if (String(record.role || "").trim() === "Generalist") {
    const episode = /-(combat|hauling|mining)-episode$/.exec(String(record.id || ""))?.[1];
    if (!episode) {
      throw new DoctrinePackageImportError(
        `${record.id}: a Generalist package must name its episode (combat, hauling or mining) so it gets a role`,
        { packageID: record.id, packageRole: record.role },
      );
    }
    return ROLE_BY_GENERALIST_EPISODE[episode];
  }
  const role = ROLE_BY_PACKAGE_ROLE[String(record.role || "").trim()];
  if (!role) {
    throw new DoctrinePackageImportError(
      `${record.id}: role "${record.role}" has no mapping -- add one here and declare it in ` +
        "roleTaxonomy.js",
      { packageID: record.id, packageRole: record.role },
    );
  }
  return role;
}

function mapSubprofile(record) {
  const key = String(record.subprofile || "").trim();
  if (!key) {
    return "";
  }
  const subprofile = SUBPROFILE_BY_PACKAGE_SUBPROFILE[key];
  if (subprofile === undefined) {
    throw new DoctrinePackageImportError(
      `${record.id}: subprofile "${key}" has no mapping -- add one here and declare it on the ` +
        "role in roleTaxonomy.js",
      { packageID: record.id, packageSubprofile: key },
    );
  }
  return subprofile;
}

// A doctrine ID that is legible in a log line and cannot collide with the four
// existing catalogs. His own package ID travels beside it as `packageID`, so
// nothing is lost by prefixing.
function doctrineIDForPackage(record) {
  return `package_${String(record.id || "").trim().replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`;
}

function buildDoctrine(record, packageUseRules) {
  const context = String(record.id || "package");
  const shipTypeID = resolveAgreedTypeID(record.hull, `${context} hull`);
  const modules = buildModules(record, context);
  const charges = buildCharges(record, context);
  const droneBay = buildDroneBay(record, context);
  const packageRole = String(record.role || "").trim();
  const skillOverrides = buildSkillOverrides(record, context);
  const dronesLevel = skillOverrides[DRONES_SKILL_NAME]
    ? skillOverrides[DRONES_SKILL_NAME].level
    : 0;

  const doctrine = {
    doctrineID: doctrineIDForPackage(record),
    role: mapRole(record),
    equipmentBand: EQUIPMENT_BAND,
    skillTier: String(record.tier || "").trim().toLowerCase(),
    shipTypeID,
    hullName: itemNameByTypeID(shipTypeID),
    modules,
    charges,
    droneBay,
    defenseFlights: buildDefenseFlights(shipTypeID, droneBay, dronesLevel),
    // Replaced wholesale by the derived closure in finalizeDoctrine; present so
    // that a record with nothing assigned still reads as a doctrine.
    pilotSkills: [],
    heritage: String(record.heritage || "").trim(),
    packageID: String(record.id || "").trim(),
    packageRole,
    packageDigest: String(record.doctrineDigest || "").trim(),
    purpose: String(record.purpose || "").trim(),
    gameplayNotes: Object.freeze([...(Array.isArray(record.gameplayNotes)
      ? record.gameplayNotes
      : [])]),
    sourceKeys: Object.freeze([...(Array.isArray(record.sourceKeys) ? record.sourceKeys : [])]),
  };

  const subprofile = mapSubprofile(record);
  if (subprofile) {
    doctrine.subprofile = subprofile;
  }
  // Three of the four rules are keyed on his role alone; `Police Heavy Response`
  // is keyed on the role and the subprofile together, which is why the more
  // specific key is tried first. Looking up the role alone silently dropped it,
  // and the rule it drops is the one saying a Police Heavy Response may fall
  // back to an ordinary T1 battleship when Navy supply does not exist.
  const useRule = packageUseRules[`${packageRole} ${String(record.subprofile || "").trim()}`.trim()]
    || packageUseRules[packageRole];
  if (useRule) {
    doctrine.packageUseRule = useRule;
  }

  return finalizeDoctrine(doctrine, {
    pilotSkills: {
      // His levels, not ours. The default floor raises every derived skill to
      // 4, which would flatten his four tiers into one -- the average level
      // climbs 1.77 to 3.43 across them, and that gradient is the ladder these
      // packages exist to express. The common support skills come off for the
      // same reason: he assigns CPU Management and Power Grid Management at the
      // level his pilot has actually trained, and overwriting them with 5 would
      // hand every entry-tier pilot an elite capacitor.
      floor: 1,
      common: false,
      droneSkills: false,
      extra: skillOverrides,
    },
  });
}

// ---------------------------------------------------------------------------
// The fallback relationship, declared on the way in
// ---------------------------------------------------------------------------

// 80 of the 416 records carry the role `Pirate Fallback`, one for each `Pirate`
// primary. Their own use rule says what they are: "Never a second genesis grant.
// Used only as the corporation-owned lawful fallback when a Pirate primary
// replacement cannot be supplied."
//
// So they are not 80 more doctrines to hand out. Imported without the
// relationship they read as near-duplicates of the 80 primaries -- same role,
// same heritage, same tier, same subprofile, a different hull -- and a fifth of
// the import would be data nothing could use. Declaring it here is the whole
// difference, and it costs a string.
//
// His identifiers make the link exact rather than inferred: every fallback is
// its primary's package ID with `-fallback` on the end, and every one of the 80
// also matches its primary on all four taxonomy axes. Two independent spellings
// agreeing 80 times is why this is derived rather than hand-mapped.
const PRIMARY_PACKAGE_ROLE_WITH_FALLBACK = "Pirate";
const FALLBACK_PACKAGE_ROLE = "Pirate Fallback";

function linkFallbackDoctrines(doctrines) {
  const doctrineIDByPackageID = new Map(
    doctrines.map((doctrine) => [doctrine.packageID, doctrine.doctrineID]),
  );
  const missing = [];
  const linked = doctrines.map((doctrine) => {
    if (doctrine.packageRole !== PRIMARY_PACKAGE_ROLE_WITH_FALLBACK) {
      return doctrine;
    }
    const fallbackPackageID = `${doctrine.packageID}${FALLBACK_PACKAGE_SUFFIX}`;
    const fallbackDoctrineID = doctrineIDByPackageID.get(fallbackPackageID);
    if (!fallbackDoctrineID) {
      missing.push(doctrine.packageID);
      return doctrine;
    }
    return Object.freeze({ ...doctrine, fallbackDoctrineID });
  });

  // His genesis throws when a Pirate has no fallback package
  // (law33IdentityGenesisAuthority.js:100), and the reason to copy that rather
  // than shrug is that the alternative failure is silent: a pirate with no
  // fallback simply comes back in the same faction hull forever, which is the
  // behaviour this whole file exists to end.
  if (missing.length > 0) {
    throw new DoctrinePackageImportError(
      `${missing.length} Pirate package(s) have no ${FALLBACK_PACKAGE_SUFFIX} record: ${missing.join(", ")}`,
      { missing, reason: "PIRATE_FALLBACK_MISSING" },
    );
  }
  return linked;
}

let cachedDoctrines = null;
let cachedAuthority = null;
let catalogStore = null;

// Read lazily, and once. This module is on `npcCatalogRegistry`'s list, which
// is on `npcData`'s require path -- parsing 3.4 MB of JSON and building 416
// fits at require time would undo the laziness every catalog here was given.
function readAuthority() {
  if (!cachedAuthority) {
    cachedAuthority = require(AUTHORITY_PATH);
  }
  return cachedAuthority;
}

// The wing tackler's fit for each ladder rung (governance/tacklerVariants.js):
// the first candidate that is a legal fit wins -- with the web, else without --
// and a rung whose hull cannot carry a scram at all gets none. `tacklerOf` names
// the rung, which is how the population pass finds it, and how doctrineFallbacks
// gives it the rung's fallback hull. Kept out of getPackageDoctrines on purpose:
// that list is his import, counted and laddered as such, and these are ours.
let cachedTacklerVariants = null;
function getPackageTacklerVariants() {
  if (cachedTacklerVariants) return cachedTacklerVariants;
  const authority = readAuthority();
  const records = applyPackageOverrides(Array.isArray(authority.records) ? authority.records : []);
  cachedTacklerVariants = Object.freeze(buildTacklerVariants(records, authority.packageUseRules || {})
    .map((variant) => Object.freeze(variant)));
  return cachedTacklerVariants;
}

function buildTacklerVariants(records, packageUseRules) {
  const variants = [];
  for (const record of records) {
    if (!tacklerVariants.isTacklerRung(record)) continue;
    let midSlots = 0;
    try {
      const shipTypeID = resolveAgreedTypeID(record.hull, `${record.id} hull`);
      const { getShipBaseAttributeValue } = require(path.join(
        __dirname, "../../../services/fitting/liveFittingState"));
      midSlots = Math.trunc(Number(getShipBaseAttributeValue(shipTypeID, "medSlots")) || 0);
    } catch {
      continue;
    }
    const candidates = tacklerVariants.tacklerVariantRecords(record, {
      typeIDByName: (name) => itemTypeIDByName(name, "tackler variant module"),
      midSlots,
    });
    for (const candidate of candidates) {
      let doctrine = null;
      try {
        doctrine = buildDoctrine(candidate, packageUseRules);
      } catch {
        continue;
      }
      variants.push({ ...doctrine, tacklerOf: doctrineIDForPackage(record) });
      break;
    }
  }
  return variants;
}

function getPackageDoctrines() {
  if (cachedDoctrines) {
    return cachedDoctrines;
  }
  const authority = readAuthority();
  const stored = catalogStore ? catalogStore.load() : null;
  if (stored) {
    // A build leaves the override layer's report behind (getOverrideReport), and that pass is a
    // couple of milliseconds; run it so a stored catalog leaves the same state a build would.
    applyPackageOverrides(Array.isArray(authority.records) ? authority.records : []);
    cachedDoctrines = stored;
    return cachedDoctrines;
  }
  const packageUseRules = authority.packageUseRules || {};
  const built = [];
  const records = applyPackageOverrides(
    Array.isArray(authority.records) ? authority.records : [],
  );
  for (const record of records) {
    built.push(buildDoctrine(record, packageUseRules));
  }
  cachedDoctrines = Object.freeze(linkFallbackDoctrines(built));
  if (catalogStore) catalogStore.save(cachedDoctrines);
  return cachedDoctrines;
}

// The test lanes lend the catalog a store that outlives one process
// (server/tests/helpers/doctrineCatalogCache.js): every test file is its own process, and the
// build is about a second. A server has no store and builds the catalog as it always has.
function setCatalogStore(store) {
  catalogStore = store || null;
}

// What the authority file says about itself: which candidate this is, what it
// was built against, and the digest that makes "did his data change" a diff.
// Read without building a single fit.
function getAuthorityProvenance() {
  const authority = readAuthority();
  return Object.freeze({
    schema: authority.schema,
    date: authority.date,
    status: authority.status,
    evejsVersion: authority.evejsVersion,
    clientBuild: authority.clientBuild,
    recordCount: Array.isArray(authority.records) ? authority.records.length : 0,
    universeDigest: authority.currentPackageUniverseDigest,
    composition: authority.composition,
    packageUseRules: authority.packageUseRules,
    sourceLibraries: authority.sourceLibraries,
  });
}

// ---------------------------------------------------------------------------
// The NPC rows.
//
// Everything below turns the 416 doctrines above into `npcProfiles` and
// `npcLoadouts` rows, which is what makes them spawnable by name. It is the
// small half of the item that asked for it; the hard half is upstream and is
// deliberately not here.

const PACKAGE_DOCTRINE_REVISION = "package_import_v1";
const PACKAGE_VALIDATION_PROFILE = "package_strict_v1";

// **Every one of these 416 fits is a brawler.** Measured on 2026-08-29 by
// reading all of them: there is no artillery and no beam laser in the catalog,
// the only railguns are five fits loaded with the shortest-range hybrid charge,
// and no `purpose` anywhere states an engagement envelope. So the behaviour
// mapping has no ranged option to offer and does not pretend to -- whether that
// is the world wanted is an open question on the tracker.
//
// Keyed on our role, with the non-shooting subprofiles pulled out first: a
// Police escort is a logistics cruiser and a Miner is a barge, and neither
// wants a brawler's aggression.
const BEHAVIOR_PROFILE_BY_SUBPROFILE = Object.freeze({
  escort: "npc_auto_aggro_guard",
  ore_miner: "npc_passive_idle",
  ice_miner: "npc_passive_idle",
});

const BEHAVIOR_PROFILE_BY_ROLE = Object.freeze({
  combat: "npc_brawler",
  highsec_pirate: "npc_brawler",
  police: "npc_concord_police",
  miner: "npc_passive_idle",
  hauler: "npc_passive_idle",
  courier: "npc_passive_idle",
  manufacturer: "npc_passive_idle",
  market_operator: "npc_passive_idle",
});

// A hull that fights is spawned inside the range it fights at; a hull that
// hauls is spawned further out because nothing is going to shoot it on arrival.
const COMBAT_SPAWN_DISTANCE_METERS = 12_000;
const CIVILIAN_SPAWN_DISTANCE_METERS = 16_000;

const CIVILIAN_ROLES = Object.freeze(new Set([
  "hauler", "courier", "manufacturer", "market_operator", "miner",
]));

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function behaviorProfileFor(doctrine) {
  return BEHAVIOR_PROFILE_BY_SUBPROFILE[doctrine.subprofile || ""]
    || BEHAVIOR_PROFILE_BY_ROLE[doctrine.role]
    || "npc_passive_idle";
}

// "Police Caldari Anti Pirate Response (experienced)" out of
// "police-caldari-anti-pirate-response-experienced". Legible in a log line and
// in the chat spawn command, which is the only place a human reads it.
function displayNameForPackage(doctrine) {
  const words = String(doctrine.packageID || "")
    .split("-")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  return words.join(" ");
}

function buildLoadoutRow(doctrine) {
  return {
    loadoutID: doctrine.doctrineID,
    name: displayNameForPackage(doctrine),
    modules: cloneValue(doctrine.modules),
    charges: cloneValue(doctrine.charges),
    droneBay: cloneValue(doctrine.droneBay),
    defenseFlights: cloneValue(doctrine.defenseFlights),
    governance: {
      enabled: true,
      doctrineID: doctrine.doctrineID,
      doctrineRevision: PACKAGE_DOCTRINE_REVISION,
      role: doctrine.role,
      equipmentBand: doctrine.equipmentBand,
      skillTier: doctrine.skillTier,
      validationProfile: PACKAGE_VALIDATION_PROFILE,
      strictFitValidation: true,
      // Under the ownership decision of 2026-08-29 (Option C) a hull belongs to
      // the corporation that issued it and a pilot owns nothing. The stock
      // ledger that would make that true does not exist yet, so this names the
      // policy without a ledger behind it -- see the corp-stock item.
      procurementPolicy: "corporation_issued",
      recoverabilityPolicyID: "package_governed_v1",
      fittedModuleDropChance: 0,
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
      cargoSurvivalChance: 0,
      pilotSkills: cloneValue(doctrine.pilotSkills),
    },
  };
}

function buildProfileRow(doctrine) {
  const name = displayNameForPackage(doctrine);
  return {
    profileID: doctrine.doctrineID,
    name,
    description: `Imported doctrine package: ${doctrine.purpose}`,
    // **Deliberately none.** `resolveNpcProfile` fuzzy-matches on the ID, the
    // name and every alias, and 416 rows of aliases would shadow the spawn
    // names a human already types in chat. The exact `profileID` is how
    // spawning code addresses these, which is the same rule the rest of the
    // tree follows.
    aliases: [],
    entityType: "npc",
    shipTypeID: doctrine.shipTypeID,
    presentationTypeID: doctrine.shipTypeID,
    presentationName: name,
    // Unowned, and it has to stay that way until something owns it. A
    // non-zero corporation here would make every one of these read as a member
    // of a corporation that has never heard of them, which is how the alliance
    // war profiles once showed two warring alliances to the client as Serpentis
    // and Guristas.
    corporationID: 0,
    allianceID: 0,
    factionID: 0,
    // No faction means no faction weapon allow-list to match against, and every
    // family in npcHardwareCatalog is one. This says the fit is guaranteed by
    // the strict validation the sweep runs over all 416 instead.
    hardwareFamily: "governedDoctrine",
    behaviorProfileID: behaviorProfileFor(doctrine),
    loadoutID: doctrine.doctrineID,
    lootTableID: "parity_diamond_entities_pending_loot",
    shipNameTemplate: doctrine.hullName,
    securityStatus: 0,
    // Zero on all 416, pirates included. A bounty is a balance decision about a
    // population that does not exist yet, and picking one here would set it as
    // a side effect of making the rows exist.
    bounty: 0,
    spawnDistanceMeters: CIVILIAN_ROLES.has(doctrine.role)
      ? CIVILIAN_SPAWN_DISTANCE_METERS
      : COMBAT_SPAWN_DISTANCE_METERS,
    preferredTargetMode: "invoker",
    hostileResponseThreshold: -5,
    friendlyResponseThreshold: 5,
    capitalNpc: false,
    capitalClassID: null,
    // His own axes, carried onto the row so a spawner can select on them
    // without going back to the doctrine.
    packageID: doctrine.packageID,
    packageRole: doctrine.packageRole,
    heritage: doctrine.heritage,
    skillTier: doctrine.skillTier,
  };
}

// Built once and handed back by identity. `npcData` compares row identity to
// decide whether its index is stale, and the registry memoises on top of this --
// but a source that cloned on every call would rebuild 416 rows behind that
// memo on the first read of each table for nothing.
let cachedProfileRows = null;
let cachedLoadoutRows = null;
let cachedManufacturerSpawnGroupRows = null;

function getPackageProfileRows() {
  if (!cachedProfileRows) {
    cachedProfileRows = Object.freeze(
      getPackageDoctrines().map((doctrine) => Object.freeze(buildProfileRow(doctrine))),
    );
  }
  return cachedProfileRows;
}

function getPackageLoadoutRows() {
  if (!cachedLoadoutRows) {
    cachedLoadoutRows = Object.freeze(
      getPackageDoctrines().map((doctrine) => Object.freeze(buildLoadoutRow(doctrine))),
    );
  }
  return cachedLoadoutRows;
}

// The tackler variants' own rows, a row source of their own so the import's
// rows stay exactly his 416.
let cachedTacklerRows = null;
function getPackageTacklerGeneratedRows(tableName) {
  cachedTacklerRows ||= {
    npcProfiles: Object.freeze(getPackageTacklerVariants().map((d) => Object.freeze(buildProfileRow(d)))),
    npcLoadouts: Object.freeze(getPackageTacklerVariants().map((d) => Object.freeze(buildLoadoutRow(d)))),
  };
  return cachedTacklerRows[tableName] || [];
}

function getPackageGeneratedRows(tableName) {
  if (tableName === "npcSpawnGroups") {
    if (!cachedManufacturerSpawnGroupRows) {
      cachedManufacturerSpawnGroupRows = Object.freeze(
        getPackageDoctrines().filter((doctrine) => doctrine.role === "manufacturer")
          .map((doctrine) => Object.freeze({
            spawnGroupID: `research_${doctrine.doctrineID}`,
            name: displayNameForPackage(doctrine), entityType: "npc", aliases: [],
            entries: Object.freeze([Object.freeze({ profileID: doctrine.doctrineID, count: 1 })]),
          })),
      );
    }
    return cachedManufacturerSpawnGroupRows;
  }
  if (tableName === "npcProfiles") {
    return getPackageProfileRows();
  }
  if (tableName === "npcLoadouts") {
    return getPackageLoadoutRows();
  }
  return [];
}

module.exports = {
  getPackageTacklerVariants,
  getPackageTacklerGeneratedRows,
  AUTHORITY_PATH,
  DoctrinePackageImportError,
  EQUIPMENT_BAND,
  FALLBACK_PACKAGE_ROLE,
  PRIMARY_PACKAGE_ROLE_WITH_FALLBACK,
  PACKAGE_DOCTRINE_REVISION,
  PACKAGE_VALIDATION_PROFILE,
  ROLE_BY_PACKAGE_ROLE,
  SUBPROFILE_BY_PACKAGE_SUBPROFILE,
  getAuthorityProvenance,
  // Re-exported so "which of these fits are ours rather than his" is answerable
  // from the catalog a reader already has.
  getOverrideReport,
  getPackageDoctrines,
  getPackageGeneratedRows,
  getPackageLoadoutRows,
  getPackageProfileRows,
  setCatalogStore,
};
