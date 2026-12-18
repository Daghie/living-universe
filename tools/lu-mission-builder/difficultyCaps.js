"use strict";

// +510 global combat missions, P3 difficulty caps (plan 11 section 5 P3, rows section 6 R4). The check a
// generated global site must pass, read off the static catalog (site waves + reference type data):
//
//   (a) dps:      the site's summed dogma-lite dps <= 130 % of its level's stock median dps (the same
//                 level median the EHP band uses: generated combat.json envelope[level].dps);
//   (b) hulls:    L1-L2 every ship is a frigate (the owner's fit ladder: T1 frigate at L1, T1 destroyer at L2);
//   (c) EWAR:     L1-L2 no ship carries any entity EWAR or a neutralizer; L3 at most 1 ship with a jammer
//                 or neutralizer; L4 at most 2; L5 uncapped. EWAR is the runtime's own NPC model
//                 (server/src/space/npc/npcEntityEwarCatalog: SDE dogma attributes on the rat hull, not
//                 fitted modules and never the ship's name);
//   (d) hard hulls below L5: incursion battleships/capitals, Sleepless, Drifter battleships, Leshak/Drekavac.
//
// The per-group max-level table (plan.GROUP_LEVELS) is the builder's plan pin, not repeated here.
// The dps and EHP are evaluated from the hulls, so a twin row mutates the catalog's ships; the committed
// catalog's own stats.dps is cross-checked against the same measurement in the tests.

const { resolveEntityEwarSpecs } = require("../../server/src/space/npc/npcEntityEwarCatalog");

const DPS_CAP_RATIO = 1.3;
// Levels whose every ship must be a frigate (plan P3 b).
const LEVEL_HULL_CLASS = Object.freeze({ 1: "frigate", 2: "frigate" });
// Levels with no EWAR and no neutralizer at all (plan P3 b: "no EWAR/neut").
const EWAR_FREE_LEVELS = Object.freeze([1, 2]);
// Per-site count of jammer (ECM) or neutralizer ships; L1-L2 are covered by EWAR_FREE_LEVELS.
const JAM_NEUT_CAP = Object.freeze({ 1: 0, 2: 0, 3: 1, 4: 2 });

function levelOf(siteKey) {
  return Number(String(siteKey).split(":")[3]);
}

// the "behavior" EWAR effects (npcBehaviorWebifier, behaviorWarpScramble, ...) that newer NPC
// hulls carry (EoM Holy Binder, Atoning Warrior) have no chance attribute, so the runtime catalog's
// resolveEntityEwarSpecs does not list them, yet the hull fires them every cycle. A hull that declares the
// effect's range attribute carries the EWAR. Family names match the entity catalog's, plus "disrupt" and "nos".
const BEHAVIOR_EWAR_RANGE_ATTRIBUTES = Object.freeze({
  2500: "web", 2504: "scram", 2507: "scram", 2512: "trackingDisrupt", 2516: "trackingDisrupt", 2520: "neut",
  2524: "paint", 2528: "sensorDamp", 2532: "ecm", 2632: "neut",
});
function behaviorEwarFamilies(attributeMap) {
  const families = [];
  for (const [attributeID, family] of Object.entries(BEHAVIOR_EWAR_RANGE_ATTRIBUTES)) {
    if (Number(attributeMap && attributeMap[attributeID]) > 0 && !families.includes(family)) families.push(family);
  }
  return families;
}

// What a site ship is, from its hull type alone: hull class, SDE group/name, entity-EWAR families, stats.
// `profileID` is carried through for change lines only; nothing here is read from an entity's name.
function shipFacts(references, ship) {
  const profileID = String((ship && ship[0]) || "");
  const typeID = Number(ship && ship[1]);
  const type = references.typeOf(typeID);
  const stats = references.statsOfType(typeID) || { ehp: 0, dps: 0 };
  const attributes = references.attributeMapOfType(typeID);
  const ewar = resolveEntityEwarSpecs(attributes).map((spec) => spec.family);
  for (const family of behaviorEwarFamilies(attributes)) if (!ewar.includes(family)) ewar.push(family);
  return {
    profileID,
    typeID,
    // The catalog's display label (ship[2]); the P3 twin insert (putTwins) writes it back, so a fitted
    // ship never loses its name (review 34 finding: 934 inserted ships had a null label without this).
    label: String((ship && ship[2]) || ""),
    hullClass: references.hullClassOfType(typeID),
    groupName: String((type && type.groupName) || ""),
    name: String((type && type.name) || ""),
    ehp: stats.ehp,
    dps: stats.dps,
    ewar,
    jamNeut: ewar.includes("ecm") || ewar.includes("neut"),
  };
}

// The plan's hard hulls (P3 d), matched on the SDE type group/name. null = allowed below L5.
function hardHullOf(facts) {
  const text = `${facts.groupName} ${facts.name}`;
  if (/sleepless/i.test(text)) return "Sleepless";
  if (/leshak|drekavac/i.test(text)) return "Leshak/Drekavac";
  if (/drifter/i.test(text) && /battleship/i.test(text)) return "Drifter battleship";
  if (/incursion/i.test(text) && (facts.hullClass === "battleship" || /capital/i.test(text))) {
    return "incursion battleship/capital";
  }
  return null;
}

function shipDps(references, site) {
  let dps = 0;
  for (const wave of (site && site.waves) || []) {
    for (const ship of wave.ships || []) {
      const stats = references.statsOfType(ship[1]);
      dps += stats ? stats.dps : 0;
    }
  }
  return Math.round(dps * 10) / 10;
}

function shipEhp(references, site) {
  let ehp = 0;
  for (const wave of (site && site.waves) || []) {
    for (const ship of wave.ships || []) {
      const stats = references.statsOfType(ship[1]);
      ehp += stats ? stats.ehp : 0;
    }
  }
  return Math.round(ehp);
}

/**
 * One site against the P3 caps. Returns [{ rule, line }] (empty = passes). Rules: "dps", "hull", "ewar",
 * "jamNeut", "hardHull". `stockDps` is the level's stock median (combat.json envelope[level].dps).
 */
function checkSite({ siteKey, site, references, stockDps, level = levelOf(siteKey) }) {
  const failures = [];
  const facts = [];
  for (const wave of (site && site.waves) || []) {
    for (const ship of wave.ships || []) facts.push(shipFacts(references, ship));
  }
  const dps = shipDps(references, site);
  const cap = Number(stockDps) * DPS_CAP_RATIO;
  if (!(Number(stockDps) > 0)) {
    failures.push({ rule: "dps", line: "no level stock median dps to cap against" });
  } else if (dps > cap + 1e-9) {
    failures.push({ rule: "dps", line: `dps ${dps} > 130 % of the level median (${cap.toFixed(2)})` });
  }
  const hullRule = LEVEL_HULL_CLASS[level];
  if (hullRule) {
    const wrong = facts.filter((factsRow) => factsRow.hullClass !== hullRule);
    if (wrong.length) {
      failures.push({ rule: "hull", line: `${wrong.length} ship(s) not ${hullRule} at L${level}` +
        ` (${wrong.slice(0, 3).map((row) => `${row.profileID || row.typeID}:${row.hullClass || "unknown"}`).join(", ")})` });
    }
  }
  const ewarShips = facts.filter((factsRow) => factsRow.ewar.length > 0);
  if (EWAR_FREE_LEVELS.includes(level) && ewarShips.length) {
    failures.push({ rule: "ewar", line: `${ewarShips.length} EWAR ship(s) at L${level}` +
      ` (${ewarShips.slice(0, 3).map((row) => `${row.profileID || row.typeID}:${row.ewar.join("+")}`).join(", ")})` });
  }
  const jamNeutCap = JAM_NEUT_CAP[level];
  if (jamNeutCap !== undefined) {
    const jamNeut = facts.filter((factsRow) => factsRow.jamNeut);
    if (jamNeut.length > jamNeutCap) {
      failures.push({ rule: "jamNeut", line: `${jamNeut.length} jammer/neutralizer ships at L${level} (cap ${jamNeutCap})` });
    }
  }
  if (level < 5) {
    const hard = facts.map((factsRow) => ({ factsRow, reason: hardHullOf(factsRow) })).filter((row) => row.reason);
    if (hard.length) {
      failures.push({ rule: "hardHull", line: `${hard.length} hard hull(s) below L5` +
        ` (${hard.slice(0, 3).map((row) => `${row.factsRow.profileID || row.factsRow.typeID}:${row.reason}`).join(", ")})` });
    }
  }
  return failures;
}

/** Every site of a global catalog against the P3 caps: [{ siteKey, rule, line }]. */
function checkCatalog(catalog, { references } = {}) {
  const failures = [];
  for (const [siteKey, site] of Object.entries((catalog && catalog.sites) || {})) {
    const level = levelOf(siteKey);
    const envelopeRow = catalog.envelope && catalog.envelope[level];
    const stockDps = Number(envelopeRow && envelopeRow.dps) || 0;
    for (const failure of checkSite({ siteKey, site, references, stockDps, level })) {
      failures.push({ siteKey, ...failure });
    }
  }
  return failures;
}

module.exports = {
  behaviorEwarFamilies,
  DPS_CAP_RATIO,
  LEVEL_HULL_CLASS,
  EWAR_FREE_LEVELS,
  JAM_NEUT_CAP,
  levelOf,
  shipFacts,
  hardHullOf,
  shipDps,
  shipEhp,
  checkSite,
  checkCatalog,
};
