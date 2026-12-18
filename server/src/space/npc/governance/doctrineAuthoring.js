"use strict";

// Writing a ship fit that is the fit you meant.
//
// `validateDoctrine` in npcDoctrineGovernance.js proves a fit is *legal*: the
// modules fit the slots, the hardpoints exist, CPU and powergrid balance, the
// charges go in something that takes them. It cannot prove a fit is the one you
// intended, because a cruiser carrying frigate guns is perfectly legal. It just
// does nothing. That has now happened twice in this tree -- the escort wings in
// industrialCrewDoctrineCatalog.js flew with light launchers and small
// railguns, and commit 397dd4d fixed the same mistake in the cruiser traffic
// doctrines, where the launcher, the ammo and the pilot's named skill were all
// the light variant on a hull that wanted heavies.
//
// Both times the cause was the same: a fit is authored as bare type IDs, and a
// type ID is a number nobody can read. This module removes the number from the
// authoring surface.
//
//   defineDoctrine({
//     doctrineID: "jita_escort_veteran_caracal_v1",
//     role: "escort",
//     equipmentBand: "veteran",
//     hull: "Caracal",
//     modules: ["Heavy Missile Launcher II x5", "Ballistic Control System II"],
//     charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x100" },
//   })
//
// Three error classes stop existing rather than getting caught:
//
//   Wrong hull or module. Names are resolved against the item registry at
//   require time, so an unknown or ambiguous name throws while the file is
//   loading, naming the file and the line's text. There is no way to write a
//   type ID that does not match the thing you called it.
//
//   Missing or wrong pilot skills. The skill closure is *derived* from the
//   hull, modules, charges and drones by collectRequiredSkillClosure -- the
//   same function that used to check a hand-written list. Authors write
//   deliberate overrides ("Drones 5 because this flight is five drones") and
//   nothing else. A fit cannot want a skill its pilot lacks, and a skill name
//   cannot drift from its type ID, because neither is typed by hand.
//
//   Missing charge selectors. Charges are keyed by the module they load into,
//   so the moduleTypeIDs selector strict validation demands is generated
//   rather than remembered.
//
// Every doctrine is validated under full strict options at build time. A
// doctrine that would be refused at spawn refuses to load instead, which turns
// a silent grounded wing into a server that will not start.

const path = require("path");

const {
  resolveItemByName,
  resolveItemByTypeID,
} = require(path.join(__dirname, "../../../services/inventory/itemTypeRegistry"));
const {
  TABLE,
  readStaticRows,
} = require(path.join(__dirname, "../../../services/_shared/referenceData"));
const {
  collectRequiredSkillClosure,
  validateDoctrine,
} = require(path.join(__dirname, "./npcDoctrineGovernance"));
const {
  getShipBaseAttributeValue,
  getTypeAttributeValue,
  isChargeCompatibleWithModule,
} = require(path.join(__dirname, "../../../services/fitting/liveFittingState"));
const {
  resolveDoctrineSkillTier,
  resolveDoctrineSubprofile,
} = require(path.join(__dirname, "./roleTaxonomy"));

const STRICT_VALIDATION_OPTIONS = Object.freeze({
  requireChargeSelectors: true,
  requireDefenseFlightMetadata: true,
  requirePilotSkills: true,
  requirePilotSkillNameParity: true,
});

// ---------------------------------------------------------------------------
// What a doctrine may say
// ---------------------------------------------------------------------------

// Both authoring entry points used to end in `...passthrough` -- every key the
// builder did not recognise, copied onto the doctrine unread. That is generous
// in exactly the wrong direction: `equipementBand` spelled with the extra `e`
// is not a rejected doctrine, it is a doctrine with no band at all and a stray
// field beside it, and `pilotSkils` is a skill override that silently does
// nothing. Nothing in 240 doctrines would have said so.
//
// So the surface is declared. A key not on one of these lists is a load-time
// error naming the doctrine and the key.

// Consumed by the builder itself and never copied through.
const SPEC_BUILD_FIELDS = Object.freeze([
  "charges",
  "defenseFlights",
  "droneBay",
  "drones",
  "hull",
  "modules",
  "pilotSkills",
  "shipTypeID",
  "validationOptions",
]);

// Typed and rewritten on the way through -- see buildFleetFields.
const SPEC_FLEET_FIELDS = Object.freeze([
  "engagementRange",
  "fc",
  "fleetRole",
]);

// Carried onto the doctrine as authored. Everything here has a reader
// somewhere; adding a field means adding it here and meaning it.
const SPEC_METADATA_FIELDS = Object.freeze([
  "bounty",
  "corporationID",
  "corporationName",
  "doctrineID",
  "doctrineRevision",
  "equipmentBand",
  "factionID",
  "factionKey",
  "factionName",
  // What an imported doctrine package carries beside its fit. These come off
  // `authority/current-doctrine-authority-v2.json` and are the reason the data
  // is worth having rather than incidental to it -- so they are declared here
  // and travel on the doctrine rather than being dropped at the door. See
  // packageDoctrineCatalog.js.
  //
  //   heritage         which faction's version of a fit this is. We carry race
  //                    and faction on the actor and never on the doctrine, so
  //                    without this a doctrine cannot say it is the Amarr one.
  //   packageID        his stable identifier, unchanged, so a later candidate
  //                    of the same file diffs against this one.
  //   packageRole      his role string before our taxonomy renamed it.
  //                    `Pirate` and `Pirate Fallback` map to the same role here
  //                    and are not the same package.
  //   packageUseRule   the sentence that says how the package may be issued.
  //                    Without it the 80 Pirate Fallback records read as
  //                    duplicates of the 80 Pirate ones.
  //   packageDigest    his per-record hash. Makes "did his data change between
  //                    candidates" a diff rather than a review.
  //   purpose          one line of intent.
  //   gameplayNotes    what a player would notice about flying it.
  //   sourceKeys       which fit libraries the loadout came from.
  // The doctrine a pilot drops to when it cannot be given this one back.
  //
  // A doctrine ID rather than a fit, because a fallback is a doctrine in its own
  // right -- the 80 `Pirate Fallback` packages are authored, validated and
  // addressable exactly like the 80 primaries they hang off. Resolving it is a
  // cross-doctrine question and cannot happen here, where one doctrine is built
  // at a time and the catalogs have not finished loading; `doctrineFallbacks.js`
  // owns the resolution and the "no richer than the primary" rule.
  "fallbackDoctrineID",
  "gameplayNotes",
  "heritage",
  // What `defineDoctrine` already writes onto every doctrine it builds. It was
  // never declared because only that path produced it, so a catalog going
  // through `finalizeDoctrine` instead could not spell its hull's name without
  // being refused for a field the tree writes itself.
  "hullName",
  "loadoutID",
  "packageDigest",
  "packageID",
  "packageRole",
  "packageUseRule",
  "logisticsProfile",
  "miningProfile",
  "miningSupportProfile",
  "name",
  "provisional",
  "purpose",
  "raceID",
  "recoveryPolicy",
  "regionalDefenseVariants",
  "role",
  "securityStatus",
  "shipNameTemplate",
  "sourceKeys",
  // The role taxonomy's fourth axis: which hull the pilot has earned the right
  // to fly. Not the equipment band, which is what the hull carries. Optional --
  // a doctrine that does not declare one may be flown by any pilot.
  "skillTier",
  // The role taxonomy's third axis. Derived from the profile block the role
  // already carries when it is not authored outright.
  "subprofile",
  "survivabilityProfile",
  "validationProfile",
  "weight",
]);

const KNOWN_SPEC_FIELDS = Object.freeze(new Set([
  ...SPEC_BUILD_FIELDS,
  ...SPEC_FLEET_FIELDS,
  ...SPEC_METADATA_FIELDS,
]));

function suggestSpecField(unknownKey) {
  const target = String(unknownKey || "").toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const known of KNOWN_SPEC_FIELDS) {
    const candidate = known.toLowerCase();
    let shared = 0;
    for (let index = 0; index < Math.min(candidate.length, target.length); index += 1) {
      if (candidate[index] !== target[index]) {
        break;
      }
      shared += 1;
    }
    if (shared > bestScore) {
      bestScore = shared;
      best = known;
    }
  }
  return bestScore >= 4 ? best : null;
}

function assertKnownSpecFields(spec, doctrineID) {
  const unknown = Object.keys(spec || {}).filter((key) => !KNOWN_SPEC_FIELDS.has(key));
  if (unknown.length === 0) {
    return;
  }
  const described = unknown.map((key) => {
    const suggestion = suggestSpecField(key);
    return suggestion ? `${key} (did you mean ${suggestion}?)` : key;
  });
  throw new DoctrineAuthoringError(
    `${doctrineID || "doctrine"}: ${unknown.length} field(s) no doctrine declares: ` +
      `${described.join(", ")} -- add it to SPEC_METADATA_FIELDS if it is real`,
    { doctrineID, unknown, reason: "UNKNOWN_DOCTRINE_FIELD" },
  );
}

// A pilot flying a corporation-issued doctrine hull is competent, not a
// rookie. The floor is what every derived skill is raised to; anything the fit
// actually demands above it wins.
const DEFAULT_SKILL_LEVEL_FLOOR = 4;

const SKILL_CATEGORY_ID = 16;

// The support skills no fit lists as a requirement and every fit needs. None
// of these appear in a module's `requiredSkill` chain, so the derived closure
// alone leaves a pilot who cannot power the fit: commit 397dd4d had to add CPU
// Management and Power Grid Management to every cruiser doctrine by hand
// because "the fits need [them] and none of them declared" them.
//
// Levels match the convention industrialCrewDoctrineCatalog.js established.
//
// The last four are the skills that decide whether a fit powers on at all --
// they cut a module's CPU or powergrid draw rather than adding a capability,
// so no module lists them and the derived closure never contains them. Leaving
// them out is what made the two validators disagree: a doctrine could author
// Advanced Weapon Upgrades V, `defineDoctrine` would size the fit against it,
// and the spawn-time derivation would drop it as a skill the closure does not
// contain -- 657 of 665 governed pilots had none of it. Eleven real-fit hulls
// built cleanly and were then refused at spawn on powergrid by between 1.7%
// and 5.4%, which is what -2%/level on turret powergrid is worth.
const COMMON_PILOT_SKILL_LEVELS = Object.freeze({
  "Spaceship Command": 5,
  "CPU Management": 5,
  "Power Grid Management": 5,
  "Capacitor Management": 5,
  "Capacitor Systems Operation": 5,
  "Shield Operation": 5,
  "Shield Management": 5,
  "Tactical Shield Manipulation": 4,
  Navigation: 5,
  "Evasive Maneuvering": 5,
  "Weapon Upgrades": 5,
  "Advanced Weapon Upgrades": 5,
  "Shield Upgrades": 5,
  "Energy Grid Upgrades": 5,
});

// Added automatically to any doctrine that carries a drone bay. Drone control
// count is the one that grounds a flight: launching five drones needs Drones V
// whatever the drones themselves require.
const DEFENSE_DRONE_PILOT_SKILL_LEVELS = Object.freeze({
  Drones: 5,
  "Drone Interfacing": 4,
  "Drone Durability": 4,
  "Drone Navigation": 4,
  "Light Drone Operation": 5,
  "Medium Drone Operation": 5,
  "Heavy Drone Operation": 5,
});

class DoctrineAuthoringError extends Error {
  constructor(message, data = {}) {
    super(message);
    this.name = "DoctrineAuthoringError";
    this.data = data;
  }
}

// "Heavy Missile Launcher II x5" -> { name, quantity }. The suffix is the only
// grammar here; everything else is the item's own name, spelled the way the
// registry spells it.
function parseQuantifiedName(entry) {
  if (entry && typeof entry === "object") {
    return {
      name: String(entry.name || "").trim(),
      quantity: Math.max(1, Math.trunc(Number(entry.quantity) || 1)),
      rest: entry,
    };
  }
  const text = String(entry || "").trim();
  const match = text.match(/^(.*?)\s*[x*]\s*(\d+)$/i);
  if (match) {
    return {
      name: match[1].trim(),
      quantity: Math.max(1, Math.trunc(Number(match[2]) || 1)),
      rest: {},
    };
  }
  return { name: text, quantity: 1, rest: {} };
}

function describeContext(context) {
  return context ? ` in ${context}` : "";
}

function normalizeItemNameForComparison(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// An exact-name index, because the registry's own lookup cannot serve this.
//
// `resolveItemByName` is built for a player typing into chat: it falls back to
// substring matching, and it treats an exact name shared by several rows as
// ambiguous. Both are wrong here. The tree carries unpublished duplicates of
// most hulls -- five rows normalize to "caracal", four of them the `♦ Caracal`
// placeholders -- so asking for the Caracal by name is ambiguous even though
// exactly one published ship has that name.
//
// So: index the static table once, keyed by normalized name, and keep the
// published rows apart from the unpublished ones. A name that matches exactly
// one published item resolves. Anything else throws.
let cachedNameIndex = null;

function buildNameIndex() {
  if (cachedNameIndex) {
    return cachedNameIndex;
  }
  const published = new Map();
  const unpublished = new Map();
  for (const row of readStaticRows(TABLE.ITEM_TYPES) || []) {
    const typeID = Number(row && row.typeID) || 0;
    const name = String(row && row.name || "").trim();
    if (typeID <= 0 || !name) {
      continue;
    }
    const key = normalizeItemNameForComparison(name);
    // The static rows spell `published` a few ways depending on vintage; only
    // an explicit falsy value means unpublished.
    const isPublished = row.published === undefined || row.published === null
      ? true
      : Boolean(row.published);
    const bucket = isPublished ? published : unpublished;
    if (!bucket.has(key)) {
      bucket.set(key, []);
    }
    bucket.get(key).push({ typeID, name });
  }
  cachedNameIndex = { published, unpublished };
  return cachedNameIndex;
}

// Is there an item registry at all?
//
// Static reference data is generated, not in git, so a fresh checkout, a
// tooling script or a unit test that has not linked it sees an empty table.
// Resolving names against nothing would make every catalog in the tree throw
// on require, which would be a worse failure than the one this module exists
// to prevent -- the tree could not be loaded to be inspected.
//
// So: with a registry, every check below is strict. Without one, there is
// nothing to check and the derived work is skipped rather than failed.
function hasItemRegistry() {
  return buildNameIndex().published.size > 0;
}

// The one place a name becomes a number. Everything else in this module goes
// through here, so "unknown item" has exactly one error message and one place
// to improve it.
//
// A bare number is refused: type IDs are what this module takes off the
// authoring surface.
function itemTypeIDByName(name, context = "") {
  const trimmed = String(name || "").trim();
  if (!trimmed) {
    throw new DoctrineAuthoringError(
      `empty item name${describeContext(context)}`,
      { context },
    );
  }
  if (/^\d+$/.test(trimmed)) {
    throw new DoctrineAuthoringError(
      `"${trimmed}"${describeContext(context)} is a type ID, not a name -- author fits by name`,
      { name: trimmed, context, reason: "TYPE_ID_NOT_A_NAME" },
    );
  }

  const key = normalizeItemNameForComparison(trimmed);
  const index = buildNameIndex();
  const matches = index.published.get(key) || [];

  if (matches.length === 1) {
    return matches[0].typeID;
  }

  if (matches.length > 1) {
    throw new DoctrineAuthoringError(
      `"${trimmed}"${describeContext(context)} names ${matches.length} published items: ` +
        matches.map((entry) => `${entry.name} (${entry.typeID})`).join(", "),
      {
        name: trimmed,
        context,
        reason: "AMBIGUOUS_PUBLISHED_NAME",
        suggestions: matches.map((entry) => `${entry.name} (${entry.typeID})`),
      },
    );
  }

  // Nothing published under that name. Say whether an unpublished row has it,
  // then fall back to the registry's fuzzy search purely for the "did you
  // mean" line -- its answer is never accepted as the resolution.
  const unpublishedMatches = index.unpublished.get(key) || [];
  if (unpublishedMatches.length > 0) {
    throw new DoctrineAuthoringError(
      `"${trimmed}"${describeContext(context)} is unpublished ` +
        `(${unpublishedMatches.map((entry) => entry.typeID).join(", ")}) -- not something to fly`,
      { name: trimmed, context, reason: "ITEM_UNPUBLISHED" },
    );
  }

  const fuzzy = resolveItemByName(trimmed);
  const suggestions = fuzzy && Array.isArray(fuzzy.suggestions)
    ? fuzzy.suggestions.slice(0, 5)
    : [];
  const closest = fuzzy && fuzzy.success && fuzzy.match
    ? [`${fuzzy.match.name} (${fuzzy.match.typeID})`]
    : suggestions;
  throw new DoctrineAuthoringError(
    `no published item named "${trimmed}"${describeContext(context)}` +
      (closest.length ? `; did you mean ${closest.join(", ")}?` : ""),
    { name: trimmed, context, reason: "ITEM_NOT_FOUND", suggestions: closest },
  );
}

function itemNameByTypeID(typeID) {
  const itemType = resolveItemByTypeID(Number(typeID) || 0);
  return itemType && itemType.name ? String(itemType.name) : null;
}

// ---------------------------------------------------------------------------
// Type constant tables
// ---------------------------------------------------------------------------

// For catalogs that keep a `TYPE` table of named constants. Writing
//
//   defineTypes({ RAILGUN_125MM_II: "125mm Railgun II" })
//
// yields the same frozen `{ RAILGUN_125MM_II: 10680 }` the catalogs use today,
// except the number came from the registry instead of somebody's memory. Every
// unresolved name is reported at once rather than one per run.
function defineTypes(namesByConstant, context = "defineTypes") {
  const resolved = {};
  const failures = [];
  for (const [constantName, itemName] of Object.entries(namesByConstant || {})) {
    try {
      resolved[constantName] = itemTypeIDByName(itemName, `${context}.${constantName}`);
    } catch (error) {
      failures.push(`${constantName}: ${error.message}`);
    }
  }
  if (failures.length > 0) {
    throw new DoctrineAuthoringError(
      `${failures.length} unresolved item name(s) in ${context}:\n  ${failures.join("\n  ")}`,
      { failures },
    );
  }
  return Object.freeze(resolved);
}

// The same table, resolved on first read rather than at require time.
//
// `defineTypes` needs an item registry, and a catalog's `TYPE` table is
// declared at module scope -- so the eager version would resolve a hundred
// names the moment anything required the file, which is the import cost every
// catalog in this directory was made lazy to avoid. Worse, a process with no
// generated static data could no longer require the module at all.
//
// So: a getter per constant, and the whole table resolved together on the first
// one that is read. Resolving together rather than per-key is what keeps
// `defineTypes`'s one genuinely useful property -- every unresolved name is
// reported at once, not one per run.
//
// With no registry every constant reads 0, which is the contract `defineDoctrine`
// and `finalizeDoctrine` already keep: inert and honest, rather than throwing on
// a tree that merely wants to be inspected.
function defineLazyTypes(namesByConstant, context = "defineLazyTypes") {
  const constantNames = Object.keys(namesByConstant || {});
  let resolved = null;
  function resolveAll() {
    if (!resolved) {
      resolved = hasItemRegistry()
        ? defineTypes(namesByConstant, context)
        : Object.freeze(Object.fromEntries(constantNames.map((key) => [key, 0])));
    }
    return resolved;
  }
  const table = {};
  for (const constantName of constantNames) {
    Object.defineProperty(table, constantName, {
      enumerable: true,
      get: () => resolveAll()[constantName],
    });
  }
  return Object.freeze(table);
}

// ---------------------------------------------------------------------------
// Constant-name parity, for the hand-written tables that already exist
// ---------------------------------------------------------------------------

// Converting every catalog to `defineTypes` at once is a bigger change than
// the guarantee needs. This gives the existing `TYPE = { NAME: 1234 }` tables
// the same protection from a test: assert that each constant's *identifier*
// describes the item its number resolves to.
//
// `RAILGUN_125MM_II` and "125mm Railgun II" are the same words in a different
// order with different punctuation, so both sides collapse to a sorted bag of
// tokens. Digits split away from letters ("125mm" -> 125, mm) and the spelled
// numbers EVE writes as digits are folded ("ONE_MN" -> 1 mn).
const NUMBER_PHRASES = Object.freeze([
  ["one hundred", "100"],
  ["five hundred", "500"],
  ["ten", "10"],
  ["one", "1"],
  ["two", "2"],
  ["three", "3"],
  ["four", "4"],
  ["five", "5"],
  ["six", "6"],
  ["seven", "7"],
  ["eight", "8"],
  ["nine", "9"],
]);

function tokenizeForParity(text) {
  let normalized = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  for (const [phrase, digits] of NUMBER_PHRASES) {
    normalized = normalized.replace(new RegExp(`\\b${phrase}\\b`, "g"), digits);
  }
  return normalized
    // Split runs of digits away from runs of letters: "125mm" -> "125 mm".
    .replace(/(\d)([a-z])/g, "$1 $2")
    .replace(/([a-z])(\d)/g, "$1 $2")
    .split(/\s+/)
    .filter(Boolean)
    .sort();
}

function constantNameMatchesItemName(constantName, itemName) {
  const left = tokenizeForParity(constantName);
  const right = tokenizeForParity(itemName);
  return left.length === right.length && left.every((token, index) => token === right[index]);
}

// Returns the problems rather than throwing, so a test can report all of them.
//
// `expectedNames` is the escape hatch for constants that are deliberate
// shorthand -- SIMPLE_ASTEROID_CRYSTAL_A_II for "Simple Asteroid Mining
// Crystal Type A II". It still pins the exact name, so an override says "this
// identifier is short for that item", not "stop checking this one".
function checkTypeConstantNames(typeTable, expectedNames = {}) {
  const problems = [];
  for (const [constantName, typeID] of Object.entries(typeTable || {})) {
    const actualName = itemNameByTypeID(typeID);
    if (!actualName) {
      problems.push({
        constantName,
        typeID,
        reason: "TYPE_ID_NOT_IN_REGISTRY",
        actualName: null,
      });
      continue;
    }
    const override = expectedNames[constantName];
    if (override !== undefined) {
      if (String(override).trim().toLowerCase() !== actualName.toLowerCase()) {
        problems.push({
          constantName,
          typeID,
          reason: "OVERRIDE_NAME_MISMATCH",
          actualName,
          expectedName: String(override),
        });
      }
      continue;
    }
    if (!constantNameMatchesItemName(constantName, actualName)) {
      problems.push({
        constantName,
        typeID,
        reason: "CONSTANT_NAME_MISMATCH",
        actualName,
        // What to paste into the override map if the identifier is meant to be
        // shorthand rather than wrong.
        suggestedOverride: `${constantName}: ${JSON.stringify(actualName)},`,
      });
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Pilot skills, derived
// ---------------------------------------------------------------------------

// An override's level, and where it came from.
//
// A skill override is written `{ "Drones": 5 }` and means "this fit needs
// Drones V for a reason the fit itself does not state". The reason is the part
// worth keeping, and there was nowhere to put it: an imported doctrine package
// carries a per-skill `sources: ["prerequisite:3452"]` saying which
// prerequisite chain demanded the level, and against a bare number that
// provenance had to be dropped on the floor or smuggled through the passthrough
// the schema now closes.
//
// So an override may be a number, or `{ level, sources }`. Both spellings mean
// the same level; only the second says why.
function normalizeSkillOverride(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      level: Math.max(1, Math.min(5, Math.trunc(Number(value.level) || 0))),
      sources: (Array.isArray(value.sources) ? value.sources : [])
        .map((entry) => String(entry || "").trim())
        .filter(Boolean),
    };
  }
  return {
    level: Math.max(1, Math.min(5, Math.trunc(Number(value) || 0))),
    sources: [],
  };
}

// The closure of everything the hull, modules, charges and drones require,
// raised to a floor, with explicit overrides on top. Names come from the
// registry, so `requirePilotSkillNameParity` cannot fail against this output
// and a rename upstream cannot leave a stale string behind.
function derivePilotSkills(typeIDs, options = {}) {
  const levelFloor = Math.max(
    1,
    Math.min(5, Math.trunc(Number(options.levelFloor) || DEFAULT_SKILL_LEVEL_FLOOR)),
  );
  const levels = collectRequiredSkillClosure(
    (Array.isArray(typeIDs) ? typeIDs : []).filter((typeID) => Number(typeID) > 0),
  );

  // Overrides are written by name for the same reason fits are. Later entries
  // win only by being higher; nothing here can lower what the fit demands.
  const namedLevels = hasItemRegistry()
    ? {
      ...(options.common === false ? {} : COMMON_PILOT_SKILL_LEVELS),
      ...(options.withDroneSkills === true ? DEFENSE_DRONE_PILOT_SKILL_LEVELS : {}),
      ...(options.extraSkills || {}),
    }
    : {};
  const sourcesByTypeID = new Map();
  for (const [skillName, override] of Object.entries(namedLevels)) {
    const skillTypeID = itemTypeIDByName(skillName, "pilotSkills override");
    const skillType = resolveItemByTypeID(skillTypeID);
    if (!skillType || Number(skillType.categoryID) !== SKILL_CATEGORY_ID) {
      throw new DoctrineAuthoringError(
        `"${skillName}" is not a skill (category ${skillType && skillType.categoryID})`,
        { skillName, skillTypeID },
      );
    }
    const { level, sources } = normalizeSkillOverride(override);
    levels.set(skillTypeID, Math.max(level, levels.get(skillTypeID) || 0));
    if (sources.length > 0) {
      sourcesByTypeID.set(skillTypeID, [
        ...new Set([...(sourcesByTypeID.get(skillTypeID) || []), ...sources]),
      ]);
    }
  }

  // Skills a loadout already authored as `{ typeID, level }`.
  //
  // These may *raise* a level and may not introduce a skill. Raising is real
  // intent worth keeping -- a secure transport doctrine means Transport Ships
  // V, not the IV the hull merely requires. Introducing is how the mistakes
  // got in: the Cormorant salvager authored type 33096 as "Caldari Destroyer"
  // when 33096 is Caldari Battlecruiser, a skill that fit has no use for.
  //
  // So an authored entry the derived closure does not already contain is
  // dropped. A skill genuinely needed beyond the closure goes through
  // `extraSkills`, by name, where it cannot be the wrong one silently.
  for (const entry of Array.isArray(options.authoredSkills) ? options.authoredSkills : []) {
    const skillTypeID = Math.trunc(Number(entry && entry.typeID) || 0);
    const level = Math.max(1, Math.min(5, Math.trunc(Number(entry && entry.level) || 0)));
    if (skillTypeID > 0 && level > 0 && levels.has(skillTypeID)) {
      levels.set(skillTypeID, Math.max(level, levels.get(skillTypeID)));
    }
  }

  for (const [skillTypeID, level] of levels.entries()) {
    levels.set(skillTypeID, Math.max(level, levelFloor));
  }

  return [...levels.entries()]
    .map(([typeID, level]) => {
      const sources = sourcesByTypeID.get(typeID) || [];
      return {
        typeID,
        level,
        name: itemNameByTypeID(typeID) || `Skill ${typeID}`,
        // Absent rather than empty: a skill the fit derived on its own has no
        // provenance to record, and an empty array would read as one that lost
        // it.
        ...(sources.length > 0 ? { sources } : {}),
      };
    })
    .sort((left, right) => left.typeID - right.typeID);
}

// ---------------------------------------------------------------------------
// defineDoctrine
// ---------------------------------------------------------------------------

function buildModules(entries, context) {
  const modules = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const { name, quantity, rest } = parseQuantifiedName(entry);
    const typeID = itemTypeIDByName(name, `${context} modules`);
    modules.push({
      ...rest,
      typeID,
      quantity,
      name: itemNameByTypeID(typeID),
    });
  }
  return modules;
}

// NOT ALL CHARGES ARE AMMUNITION, AND THE COUNT IS THE TELL.
//
// A gun that eats its charge wants a magazine: a hundred rounds per launcher is
// a normal load, and that is what every ammo-carrying doctrine in this tree
// authors. A laser does not eat its crystal — it degrades one and keeps firing,
// and a pilot carries a handful of spares. Authoring both the same way is how
// Amarr wrecks came to drop stacks of 100 and 120 frequency crystals, which is
// not a fit anybody would fly and is visible to a player the moment they open
// the wreck.
//
// Category 8 (Charge) group IDs, read from the SDE rather than remembered:
// 86 Frequency Crystal, 374 Advanced Beam Laser Crystal, 375 Advanced Pulse
// Laser Crystal, 482 Mining Crystal, 663 Mercoxit Mining Crystal. Scripts
// (907-911 and the structure/flex families) are the other reusable shape: a
// module holds exactly one and swapping it is the point, so a spare or two is
// the whole load.
const REUSABLE_CRYSTAL_GROUP_IDS = new Set([86, 374, 375, 482, 663]);
const SCRIPT_GROUP_IDS = new Set([
  907, 908, 909, 910, 911, 1153, 1400, 1549, 1551, 1559, 1569, 1701, 1702,
]);
const CRYSTAL_LOAD_PER_MODULE = 6;
const LARGE_CRYSTAL_LOAD_PER_MODULE = 8;
const SCRIPT_LOAD_PER_MODULE = 2;

/**
 * How many of `chargeName` one module should carry.
 *
 * `ammoQuantity` is what the caller would have authored for a consumable, and it
 * is returned untouched for anything that is one — this only ever shrinks a load
 * that was never a magazine in the first place. `large` picks the slightly
 * bigger crystal spare set for battleship guns, matching the caller's own
 * large/medium/small split.
 */
function resolveChargeLoadQuantity(chargeName, ammoQuantity, options = {}) {
  const item = resolveItemByName(String(chargeName || "").trim());
  const groupID = Number(item && item.groupID) || 0;
  if (REUSABLE_CRYSTAL_GROUP_IDS.has(groupID)) {
    return options.large === true
      ? LARGE_CRYSTAL_LOAD_PER_MODULE
      : CRYSTAL_LOAD_PER_MODULE;
  }
  if (SCRIPT_GROUP_IDS.has(groupID)) {
    return SCRIPT_LOAD_PER_MODULE;
  }
  return ammoQuantity;
}

// `charges` is keyed by the module the charge loads into, which is what makes
// the selector generated rather than remembered:
//
//   charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x100" }
//
// The quantity is per module, so a five-launcher fit with x100 carries 500.
function buildCharges(chargesByModuleName, moduleTypeIDs, context) {
  const charges = [];
  for (const [moduleName, chargeEntry] of Object.entries(chargesByModuleName || {})) {
    const moduleTypeID = itemTypeIDByName(moduleName, `${context} charges`);
    if (!moduleTypeIDs.has(moduleTypeID)) {
      throw new DoctrineAuthoringError(
        `${context}: charge keyed to "${moduleName}", which this fit does not carry`,
        { context, moduleName, moduleTypeID },
      );
    }
    const { name, quantity, rest } = parseQuantifiedName(chargeEntry);
    const chargeTypeID = itemTypeIDByName(name, `${context} charges`);
    charges.push({
      ...rest,
      typeID: chargeTypeID,
      name: itemNameByTypeID(chargeTypeID),
      moduleTypeIDs: [moduleTypeID],
      quantityPerModule: quantity,
    });
  }
  return charges;
}

function buildDroneBay(entries, context) {
  const droneBay = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const { name, quantity, rest } = parseQuantifiedName(entry);
    const typeID = itemTypeIDByName(name, `${context} drones`);
    droneBay.push({
      role: getTypeAttributeValue(typeID, "miningAmount") > 0 ? "mining" : "defense",
      ...rest,
      typeID,
      quantity,
      name: itemNameByTypeID(typeID),
    });
  }
  return droneBay;
}

// Defence flights are authored by drone name too, so the flight and the bay
// cannot name different drones.
function buildDefenseFlights(entries, context) {
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    const droneName = String(entry && (entry.drone || entry.droneName) || "").trim();
    const droneTypeID = droneName
      ? itemTypeIDByName(droneName, `${context} defenseFlights`)
      : Math.trunc(Number(entry && entry.droneTypeID) || 0);
    const { drone, droneName: _ignoredName, ...rest } = entry || {};
    return {
      ...rest,
      droneTypeID,
      launchCount: Math.max(1, Math.trunc(Number(entry && entry.launchCount) || 1)),
      targetSizeClasses: Array.isArray(entry && entry.targetSizeClasses)
        ? [...entry.targetSizeClasses]
        : [],
    };
  });
}

// ---------------------------------------------------------------------------
// The fleet fields
// ---------------------------------------------------------------------------

// Three fields a fleet doctrine may declare, typed here because the loader's
// philosophy is to fail loudly and because an untyped one is indistinguishable
// from an absent one. `fleetRole: "tackler"` reads perfectly and grounds a
// tackle wing; `fc: "yes"` is truthy and quietly elects a hull that has no
// business leading.
//
// The name is `fleetRole` rather than the spec's `role` on purpose. `role` is
// already a free-form descriptive string on doctrines all over this tree --
// "escort", "miner", "police", "highsec_pirate" -- and typing it as a fleet
// role would refuse to load about forty fits that are entirely correct. It is
// also the name fleetMovementDoctrine already reads off the behavior profile,
// so the authored field and its one consumer agree without a translation.
const FLEET_ROLE_VALUES = Object.freeze(["brawler", "sniper", "logi", "tackle"]);

function buildFleetFields(spec, doctrineID) {
  const fields = {};

  if (spec.fleetRole !== undefined && spec.fleetRole !== null) {
    const fleetRole = String(spec.fleetRole).trim().toLowerCase();
    if (!FLEET_ROLE_VALUES.includes(fleetRole)) {
      throw new DoctrineAuthoringError(
        `${doctrineID}: fleetRole "${spec.fleetRole}" is not one of ` +
          FLEET_ROLE_VALUES.join(", "),
        { doctrineID, fleetRole: spec.fleetRole, reason: "UNKNOWN_FLEET_ROLE" },
      );
    }
    fields.fleetRole = fleetRole;
  }

  if (spec.engagementRange !== undefined && spec.engagementRange !== null) {
    const meters = Number(spec.engagementRange);
    if (!Number.isFinite(meters) || meters <= 0) {
      throw new DoctrineAuthoringError(
        `${doctrineID}: engagementRange must be a distance in metres, got ` +
          JSON.stringify(spec.engagementRange),
        { doctrineID, engagementRange: spec.engagementRange, reason: "BAD_ENGAGEMENT_RANGE" },
      );
    }
    // Authored as `engagementRange` and stored under the unit, because
    // everything downstream of it is already spelled `...Meters` and a bare
    // number nobody can read the unit off is how the first one went wrong.
    fields.engagementRangeMeters = meters;
  }

  if (spec.fc !== undefined && spec.fc !== null) {
    if (typeof spec.fc !== "boolean") {
      throw new DoctrineAuthoringError(
        `${doctrineID}: fc must be true or false, got ${JSON.stringify(spec.fc)}`,
        { doctrineID, fc: spec.fc, reason: "BAD_FC_FLAG" },
      );
    }
    fields.fc = spec.fc;
  }

  return fields;
}

// The role taxonomy's third and fourth axes, written onto the doctrine so a
// reader does not have to know which of three profile blocks this role keeps
// the subprofile in. `validateDoctrine` checks both: the subprofile against the
// role's declared list, the skill tier against the four declared tiers.
//
// Neither is written when it is absent. An unset skill tier means any pilot may
// fly this doctrine, which is what the 240 authored before the axis existed do.
function buildTaxonomyFields(spec) {
  const fields = {};
  const subprofile = resolveDoctrineSubprofile(spec);
  if (subprofile) {
    fields.subprofile = subprofile;
  }
  const skillTier = resolveDoctrineSkillTier(spec);
  if (skillTier) {
    fields.skillTier = skillTier;
  }
  return fields;
}

function defineDoctrine(spec = {}) {
  const doctrineID = String(spec.doctrineID || "").trim();
  if (!doctrineID) {
    throw new DoctrineAuthoringError("defineDoctrine requires a doctrineID", { spec });
  }
  // Before anything is resolved, and on the no-registry path too: a misspelled
  // field is a misspelled field whether or not there is a world to check it
  // against, and this is the check that has nothing to do with the registry.
  assertKnownSpecFields(spec, doctrineID);

  const {
    hull: _ignoredHull,
    modules: _ignoredModules,
    charges: _ignoredCharges,
    drones: _ignoredDrones,
    pilotSkills: _ignoredPilotSkills,
    defenseFlights: _ignoredDefenseFlights,
    validationOptions,
    fleetRole: _ignoredFleetRole,
    engagementRange: _ignoredEngagementRange,
    fc: _ignoredFc,
    ...passthrough
  } = spec;

  // No registry, so no name resolves and nothing can be derived or validated.
  // Hand back an inert doctrine rather than throwing, which is the same
  // contract `derivePilotSkills` and `finalizeDoctrine` already keep. Throwing
  // here meant any process that merely *read* the NPC tables without generated
  // static data died on the first hull name in the catalog: the verify suite's
  // database-less runs logged `no published item named "Rokh"` twenty times in
  // two seconds, once per abyssal maintenance tick, and the tick did no work
  // for as long as it lasted. The fleet metadata is still checked, because that
  // is authoring the registry has no opinion on.
  if (!hasItemRegistry()) {
    return Object.freeze({
      ...passthrough,
      ...buildFleetFields(spec, doctrineID),
      ...buildTaxonomyFields(spec),
      doctrineID,
      shipTypeID: Math.trunc(Number(spec.shipTypeID) || 0),
      hullName: String(spec.hull || "").trim() || null,
      modules: [],
      charges: [],
      droneBay: [],
      defenseFlights: [],
      pilotSkills: [],
    });
  }

  const hullName = String(spec.hull || "").trim();
  const shipTypeID = hullName
    ? itemTypeIDByName(hullName, `${doctrineID} hull`)
    : Math.trunc(Number(spec.shipTypeID) || 0);
  if (!shipTypeID) {
    throw new DoctrineAuthoringError(
      `${doctrineID}: needs a hull name or a shipTypeID`,
      { doctrineID },
    );
  }

  const modules = buildModules(spec.modules, doctrineID);
  const moduleTypeIDs = new Set(modules.map((entry) => entry.typeID));
  const charges = buildCharges(spec.charges, moduleTypeIDs, doctrineID);
  const droneBay = buildDroneBay(spec.drones || spec.droneBay, doctrineID);
  const authoredFlights = buildDefenseFlights(spec.defenseFlights, doctrineID);
  // A bay with no authored flight gets one derived from the bay and the hull,
  // rather than being refused for metadata that is already implied.
  const defenseFlights = authoredFlights.length > 0 || droneBay.length === 0
    ? authoredFlights
    : deriveDefenseFlights(shipTypeID, droneBay);

  const skillOptions = spec.pilotSkills && typeof spec.pilotSkills === "object"
    ? spec.pilotSkills
    : {};
  const pilotSkills = derivePilotSkills(
    [
      shipTypeID,
      ...modules.map((entry) => entry.typeID),
      ...charges.map((entry) => entry.typeID),
      ...droneBay.map((entry) => entry.typeID),
    ],
    {
      levelFloor: skillOptions.floor,
      extraSkills: skillOptions.extra,
      common: skillOptions.common,
      // A drone bay implies the drone skills, so no doctrine has to remember
      // that launching five drones is a Drones V question.
      withDroneSkills: skillOptions.droneSkills !== false && droneBay.length > 0,
    },
  );

  const doctrine = {
    ...passthrough,
    ...buildFleetFields(spec, doctrineID),
    ...buildTaxonomyFields(spec),
    doctrineID,
    shipTypeID,
    hullName: itemNameByTypeID(shipTypeID),
    modules,
    charges,
    droneBay,
    defenseFlights,
    pilotSkills,
  };

  // Validate now, not at spawn. A doctrine that would be refused in space
  // fails the require instead, where the stack says which file wrote it.
  const options = {
    ...STRICT_VALIDATION_OPTIONS,
    ...(validationOptions && typeof validationOptions === "object" ? validationOptions : {}),
  };
  const validation = validateDoctrine(doctrine, options);
  if (!validation.success) {
    throw new DoctrineAuthoringError(
      `${doctrineID} is not a legal fit: ${validation.errorMsg} ${JSON.stringify(validation.data || {})}`,
      { doctrineID, errorMsg: validation.errorMsg, ...(validation.data || {}) },
    );
  }

  return Object.freeze(doctrine);
}

// ---------------------------------------------------------------------------
// Defence flights, derived from the bay
// ---------------------------------------------------------------------------

// Which hull sizes a drone is worth sending after. Light drones catch tackle,
// heavies hit things that cannot turn.
const DRONE_TARGET_CLASSES_BY_SIZE = Object.freeze({
  light: Object.freeze(["frigate", "destroyer"]),
  medium: Object.freeze(["cruiser", "battlecruiser"]),
  heavy: Object.freeze(["battleship", "capital"]),
});

const MAX_STANDARD_ACTIVE_DRONES = 5;

// Bandwidth is what actually sorts drones by size, so read it rather than
// pattern-matching the name.
function droneSizeClass(droneTypeID) {
  const bandwidth = Math.max(
    0,
    Number(getTypeAttributeValue(droneTypeID, "droneBandwidthUsed")) || 0,
  );
  if (bandwidth >= 25) {
    return "heavy";
  }
  if (bandwidth >= 10) {
    return "medium";
  }
  return "light";
}

// A drone bay with nothing that says how the drones are used is a bay that
// strict validation refuses. Everything the flight needs is already implied by
// the bay and the hull: how many can be controlled, what they are worth
// shooting. So derive it, and let a doctrine author one explicitly when it
// wants something other than "launch what you have at what it is good at".
function deriveDefenseFlights(shipTypeID, droneBay) {
  const bandwidth = Math.max(
    0,
    Number(getShipBaseAttributeValue(shipTypeID, "droneBandwidth")) || 0,
  );
  const flights = [];
  let priority = 10;
  for (const entry of droneBay) {
    const droneTypeID = Math.trunc(Number(entry && entry.typeID) || 0);
    const quantity = Math.max(1, Math.trunc(Number(entry && entry.quantity) || 1));
    if (droneTypeID <= 0) {
      continue;
    }
    const perDrone = Math.max(
      0,
      Number(getTypeAttributeValue(droneTypeID, "droneBandwidthUsed")) || 0,
    );
    const byBandwidth = perDrone > 0
      ? Math.floor(bandwidth / perDrone)
      : MAX_STANDARD_ACTIVE_DRONES;
    const launchCount = Math.max(
      0,
      Math.min(quantity, byBandwidth, MAX_STANDARD_ACTIVE_DRONES),
    );
    if (launchCount <= 0) {
      continue;
    }
    if (getTypeAttributeValue(droneTypeID, "miningAmount") > 0) continue;
    const sizeClass = droneSizeClass(droneTypeID);
    flights.push({
      flightID: `${sizeClass}_defense_${droneTypeID}`,
      droneTypeID,
      launchCount,
      priority,
      targetSizeClasses: [...DRONE_TARGET_CLASSES_BY_SIZE[sizeClass]],
    });
    priority += 10;
  }
  return flights;
}

// ---------------------------------------------------------------------------
// Adopting a catalog that already exists
// ---------------------------------------------------------------------------

// `defineDoctrine` is for fits written from here on. `finalizeDoctrine` is for
// the two thousand-odd lines of doctrines already in the tree, authored as
// bare type IDs and hand-written skill lists.
//
// Route a catalog's own factory function through this and every doctrine it
// builds gains the same two guarantees without a single entry being rewritten:
// charges learn which module they load into, and the pilot skill list is
// replaced by the derived closure. That is what deletes the hand-written
// lists, and with them the mistakes only a human can make -- naming type
// 33096 "Caldari Destroyer" when it is Caldari Battlecruiser, or calling 3342
// "Caldari State Hauler" when the skill is "Caldari Hauler".
//
// It gains the third guarantee here: it validates. `defineDoctrine` has refused
// an illegal fit at require time since it was written, and this path never
// called `validateDoctrine` at all -- so 189 of the 240 doctrines in the tree
// were checked only by a sweep test somebody had to remember to keep pointed at
// them, and a catalog added without editing that test was a catalog nothing
// checked. Both entry points now refuse the same fits for the same reasons.
function finalizeDoctrine(doctrine, options = {}) {
  const doctrineID = String(doctrine && doctrine.doctrineID || "").trim();
  assertKnownSpecFields(doctrine, doctrineID);
  // Nothing to derive against. Hand the doctrine back exactly as authored, so
  // a tree with no generated world still loads its catalogs.
  if (!hasItemRegistry()) {
    return Object.freeze({ ...doctrine, ...buildTaxonomyFields(doctrine) });
  }
  const modules = Array.isArray(doctrine && doctrine.modules) ? doctrine.modules : [];
  const droneBay = Array.isArray(doctrine && doctrine.droneBay) ? doctrine.droneBay : [];
  const moduleTypeIDs = [
    ...new Set(modules.map((entry) => Math.trunc(Number(entry && entry.typeID) || 0))),
  ].filter((typeID) => typeID > 0);

  // A charge with no selector is matched to every module in the fit that can
  // take it. Strict validation demands the selector be explicit; there is no
  // reason for it to be typed by hand when the fit already says which modules
  // exist.
  const charges = (Array.isArray(doctrine && doctrine.charges) ? doctrine.charges : [])
    .map((entry) => {
      const chargeTypeID = Math.trunc(Number(entry && entry.typeID) || 0);
      const hasSelector =
        (Array.isArray(entry && entry.moduleTypeIDs) && entry.moduleTypeIDs.length > 0) ||
        (Array.isArray(entry && entry.moduleFlagIDs) && entry.moduleFlagIDs.length > 0) ||
        Number(entry && entry.moduleTypeID) > 0 ||
        Number(entry && entry.moduleFlagID) > 0;
      if (hasSelector || chargeTypeID <= 0) {
        return entry;
      }
      const compatible = moduleTypeIDs.filter((moduleTypeID) => (
        isChargeCompatibleWithModule(moduleTypeID, chargeTypeID)
      ));
      if (compatible.length === 0) {
        throw new DoctrineAuthoringError(
          `${doctrine.doctrineID}: charge ${chargeTypeID} ` +
            `(${itemNameByTypeID(chargeTypeID) || "unknown"}) fits nothing on this hull`,
          { doctrineID: doctrine.doctrineID, chargeTypeID },
        );
      }
      return { ...entry, moduleTypeIDs: compatible };
    });

  const authoredFlights = Array.isArray(doctrine && doctrine.defenseFlights)
    ? doctrine.defenseFlights
    : [];
  const defenseFlights = authoredFlights.length > 0 || droneBay.length === 0
    ? authoredFlights
    : deriveDefenseFlights(doctrine.shipTypeID, droneBay);

  const skillOptions = options.pilotSkills && typeof options.pilotSkills === "object"
    ? options.pilotSkills
    : {};
  const pilotSkills = derivePilotSkills(
    [
      Math.trunc(Number(doctrine && doctrine.shipTypeID) || 0),
      ...moduleTypeIDs,
      ...charges.map((entry) => Math.trunc(Number(entry && entry.typeID) || 0)),
      ...droneBay.map((entry) => Math.trunc(Number(entry && entry.typeID) || 0)),
      // Things the pilot must be able to fly that are not in the fit as flown.
      // The industrial crews carry one bay per damage profile and swap between
      // them by region, so the pilot needs every variant's drone skills even
      // though only one bay is loaded.
      ...(Array.isArray(skillOptions.forTypeIDs) ? skillOptions.forTypeIDs : [])
        .map((typeID) => Math.trunc(Number(typeID) || 0)),
    ],
    {
      levelFloor: skillOptions.floor,
      extraSkills: skillOptions.extra,
      authoredSkills: skillOptions.authored || doctrine.pilotSkills,
      common: skillOptions.common,
      withDroneSkills: skillOptions.droneSkills !== false && droneBay.length > 0,
    },
  );

  const finalized = {
    ...doctrine,
    ...buildTaxonomyFields(doctrine),
    charges: Object.freeze(charges),
    defenseFlights: Object.freeze(defenseFlights),
    pilotSkills: Object.freeze(pilotSkills),
  };

  const validationOptions = {
    ...STRICT_VALIDATION_OPTIONS,
    ...(options.validationOptions && typeof options.validationOptions === "object"
      ? options.validationOptions
      : {}),
  };
  const validation = validateDoctrine(finalized, validationOptions);
  if (!validation.success) {
    throw new DoctrineAuthoringError(
      `${doctrineID} is not a legal fit: ${validation.errorMsg} ` +
        `${JSON.stringify(validation.data || {})}`,
      { doctrineID, errorMsg: validation.errorMsg, ...(validation.data || {}) },
    );
  }

  return Object.freeze(finalized);
}

module.exports = {
  COMMON_PILOT_SKILL_LEVELS,
  DEFAULT_SKILL_LEVEL_FLOOR,
  DEFENSE_DRONE_PILOT_SKILL_LEVELS,
  DoctrineAuthoringError,
  // The typed list, exported so the mod-side doctrine that consumes it can be
  // asserted equal to it rather than agreeing by inspection. It cannot simply
  // require that module: this file is stock-side and _secondary is the mod.
  FLEET_ROLE_VALUES,
  KNOWN_SPEC_FIELDS,
  SPEC_BUILD_FIELDS,
  SPEC_FLEET_FIELDS,
  SPEC_METADATA_FIELDS,
  STRICT_VALIDATION_OPTIONS,
  assertKnownSpecFields,
  checkTypeConstantNames,
  constantNameMatchesItemName,
  defineDoctrine,
  defineLazyTypes,
  defineTypes,
  // Exported for the catalogs that cannot let the whole bay imply the flight.
  // An imported package's bay says what each drone is *for* -- a mining drone
  // sits in it and is never launched at anything -- so that catalog filters the
  // bay first and asks for flights off what is left. Deriving is still one
  // rule; only the input differs.
  deriveDefenseFlights,
  derivePilotSkills,
  finalizeDoctrine,
  itemTypeIDByName,
  itemNameByTypeID,
  parseQuantifiedName,
  resolveChargeLoadQuantity,
  tokenizeForParity,
};
