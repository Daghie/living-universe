"use strict";

// +510 global combat missions, P4 group data (plan 11 section 5 P4): the real ships of every enemy group
// the 510 sites name. The P1 skeleton copied the host pirate faction's ships (a Mordu site spawned Guristas
// hulls); P4 replaces every wave ship with a ship of the group's OWN reference profiles, by hull class,
// so a group mission fights the ships its briefing names.
//
// The roster of a group is read off the committed 261126.2 reference data by NAME (Mordu's ..., Thukker,
// Burner, Outlaw/Renegade, the six empire navies, EoM, Clone Soldier/Soldier, Emergent/Awakened/Sleepless/
// Hypnosian, Drifter/abyssal, Triglavian/Damavik...). A profile is a roster ship only if:
//   - its hull type resolves to a real item type with real dogma stats (a sentry tower, hauler, structure
//     shell or placeholder is not a ship);
//   - the hull class is known: either the SDE group name carries it ("Mission Mordu Cruiser") or the
//     explicit table below maps the groups whose names do not ("Sleeper Entities", "Abyssal Spaceship
//     Entities", "Triglavian Entities", the Deadspace Sleeper groups) - the plan's mandatory per-group
//     hull-class table (section 2 note).
//
// "Scaled profiles" (plan P4) are data-level here, because the 261126.2 reference profiles already carry
// the port's stats: the reference Drifter assault battleship is 600 dps, not the stock 2,560 dps the plan
// measured, but one reference Drifter battleship (type 34561) still is 2,560 dps and would one-shot the
// owner's L5 fit; a group rule therefore drops any hull over its group's per-ship dps ceiling (drifters
// 800, i.e. only the mission-safe drifter battleships). The incursion L2 ships and the weakest Emergent
// are chosen by the normal closest-EHP pick (L1-L2 picks plain frigates only), and Sleeper/Trig behaviour
// needs no copy: the retail reference behaviourProfiles carry no drifter reinforcement/pursuit family
// flags (verified: retail_abyssal_entities_47957_drifter_assault_battleship has none).

const { HULL_CLASSES } = require("./references");
const { BAND } = require("./envelope");
const { resolveEntityEwarSpecs } = require("../../server/src/space/npc/npcEntityEwarCatalog");
const { hardHullOf } = require("./difficultyCaps");
const { isFactionRat } = require("./rosters");

// Closest class first: a group that has no destroyer (mercs, incursion, sleepers, drifters) fields a
// frigate in a destroyer slot; a group without a battlecruiser fields a cruiser, and so on.
const CLASS_FALLBACK = Object.freeze({
  frigate: Object.freeze(["frigate", "destroyer", "cruiser"]),
  destroyer: Object.freeze(["destroyer", "frigate", "cruiser"]),
  cruiser: Object.freeze(["cruiser", "battlecruiser", "destroyer", "frigate"]),
  battlecruiser: Object.freeze(["battlecruiser", "cruiser", "battleship"]),
  battleship: Object.freeze(["battleship", "battlecruiser", "cruiser"]),
});

// The five empire navies' deserter groups field real navy hulls. A ship keeps its stock faction and name,
// so a "deserter" mission fought plain "Republic Fleet Rupture" ships and every kill cost the pilot standing
// with the empire (owner report 12 Dec 2026). The mission-only copy of such a ship is renamed on the retail
// "Republic Deserter" pattern and loses its empire faction (buildCombatGlobalLoot.js), so the overview reads as
// what the briefing says and the kill touches no empire standing, like Mordu and the EoM.
const DESERTER_GROUPS = Object.freeze(["deserters", "caldari_deserters", "minmatar_deserters", "gallente_deserters"]);
const DESERTER_PREFIXES = Object.freeze([
  [/^Imperial Navy /, "Imperial Deserter "],
  [/^Ammatar Navy /, "Ammatar Deserter "],
  [/^Caldari Navy /, "Caldari Deserter "],
  [/^Republic Fleet /, "Republic Deserter "],
  [/^Federation Navy /, "Federation Deserter "],
]);

// The display name of a ship in a deserter group (unchanged for every other group). A deserter group ship
// that is neither already a deserter/outlaw/renegade nor a navy-named hull is an error: the roster rule and
// this table must agree, so the build fails instead of fielding an unrenamed navy ship.
function deserterNameOf(groupKey, name) {
  const text = String(name || "");
  if (!DESERTER_GROUPS.includes(groupKey)) return text;
  for (const [pattern, replacement] of DESERTER_PREFIXES) {
    if (pattern.test(text)) return text.replace(pattern, replacement);
  }
  if (/deserter|outlaw|renegade/i.test(text)) return text;
  throw new Error(`deserterNameOf: ${groupKey} ship "${text}" has no deserter rename`);
}

// Hull class of a hull whose SDE group name does not carry it. byMass is the fallback for the two abyssal
// family groups (frigate ~1.9M kg, cruiser ~10.9M, battleship 19M+); the named battleship families are
// recognised by name first (the Drifter assault battleship is 10.9M kg but a 350 m battleship).
const NAMED_BATTLESHIP = /battleship|overmind|deepwatcher/i;
function hullByMass(type) {
  const mass = Number(type && type.mass) || 0;
  if (mass > 0 && mass <= 3e6) return "frigate";
  if (mass > 0 && mass <= 1.4e7) return "cruiser";
  return "battleship";
}

const TRIG_HULL = Object.freeze([
  [/zirnitra/i, null], // capital dreadnought
  [/koliada|potremba|stribozha/i, null], // zero-damage target shells, not ships
  [/damavik/i, "frigate"],
  [/kikimora/i, "destroyer"],
  [/vedmak|rodiva/i, "cruiser"],
  [/drekavac/i, "battlecruiser"],
  [/leshak/i, "battleship"],
]);

function hullClassOf(references, typeID) {
  const direct = references.hullClassOfType(typeID);
  if (direct) return direct;
  const type = references.typeOf(typeID);
  if (!type) return null;
  const group = String(type.groupName || "");
  if (group.startsWith("Deadspace Sleeper Emergent ")) return "frigate";
  if (group.startsWith("Deadspace Sleeper Awakened ")) return "cruiser";
  if (group.startsWith("Deadspace Sleeper Sleepless ")) return "battleship";
  if (group === "Drifter Battleship" || group === "Drifter Entities") return "battleship";
  if (group === "Triglavian Entities") {
    for (const [pattern, hullClass] of TRIG_HULL) {
      if (pattern.test(String(type.name || ""))) return hullClass;
    }
    return hullByMass(type);
  }
  if (group === "Sleeper Entities" || group === "Abyssal Spaceship Entities") {
    if (NAMED_BATTLESHIP.test(String(type.name || ""))) return "battleship";
    return hullByMass(type);
  }
  return null;
}

// One rule per group. `match(profile, type)` selects the group's reference profiles; `maxShipDps` is the
// per-ship mission-safe ceiling (plan P4 scaled profiles); `excludeType`/`excludeName` drop a profile even
// when it matches (sentry towers, a zero-damage target shell, the QA placeholder).
const RULES = Object.freeze({
  mordu: {
    match: (profile) => /mordu/i.test(profile.name || ""),
  },
  mercs: {
    // Burner hulls are L3+ duel ships (plan section 2: "Burners L3+"), never an L1-L2 mission rat.
    match: (profile) => /bounty hunter|thukker|burner/i.test(profile.name || ""),
    minLevel: (profile) => (/burner/i.test(profile.name || "") ? 3 : 1),
  },
  // The five deserter groups (owner 5 Dec 2026, Q-DES = A): one per mission empire faction plus the
  // outlaws. A group draws ONLY its own empire's fleet-faction profiles, so a Caldari site never fights
  // Amarr hulls. Only navy/fleet-named hulls: the Mission empire factions also carry civilians, transports
  // and militia that are not deserters (and the EDENCOM/Faction Drone families resolve no hull class
  // anyway). Ammatar Navy shares the Amarr factionID 500003, so it stays in the Amarr group.
  deserters: {
    match: (profile) => Number(profile.factionID) === 500003 &&
      /deserter|outlaw|renegade|navy|fleet/i.test(profile.name || ""),
  },
  caldari_deserters: {
    match: (profile) => Number(profile.factionID) === 500001 && /navy|fleet/i.test(profile.name || ""),
  },
  minmatar_deserters: {
    match: (profile) => Number(profile.factionID) === 500002 && /navy|fleet/i.test(profile.name || ""),
  },
  gallente_deserters: {
    match: (profile) => Number(profile.factionID) === 500004 && /navy|fleet/i.test(profile.name || ""),
  },
  renegades: {
    // Non-empire hulls named as outlaws, renegades or deserters: the pirate factions' outlaw/renegade
    // hulls plus the few faction-0 storyline deserters. CONCORD, Mordus and the other faction-0 specials
    // never carry these names, so they can never spawn as renegades.
    match: (profile) => ![500001, 500002, 500003, 500004].includes(Number(profile.factionID)) &&
      /outlaw|renegade|deserter/i.test(profile.name || ""),
  },
  eom: {
    match: (profile) => /eom/i.test(profile.name || ""),
    excludeType: (type) => type.groupName === "Destructible Sentry Gun",
  },
  clones: {
    // The clone-soldier cruisers (Trainer/Recruiter/Transporter/Negotiator of each pirate faction). The old rule
    // also took every plain "Soldier" name, which pulled in DED Soldiers and the empire navies' Soldier frigates
    // (owner report 12 Dec 2026: a clone mission fighting DED and Republic Fleet, losing empire standing). The
    // group is pirate-only now. L1-L2 sites need plain frigates and clone soldiers are cruisers, so the
    // Serpentis mission rats (the host faction, same ones the block-1 Serpentis sites use) fill the frigate
    // and destroyer slots as the clones' escort.
    match: (profile) => /clone soldier/i.test(profile.name || ""),
    escorts: {
      classes: ["frigate", "destroyer"],
      match: (profile) => Number(profile.factionID) === 500020 && isFactionRat("serpentis", profile.name),
    },
  },
  incursion: {
    // The incursion families plus the ordinary Sansha's Nation mission ships: every incursion frigate
    // hull carries entity EWAR (scram/web/neut), which L1-L2 sites may not field, so the L2 sites of this
    // group use its plain Sansha frigates (Centii ...) and L3+ keeps the incursion elites.
    match: (profile, type) => /incursion_sansha/i.test(profile.profileID || "") ||
      /sansha/i.test(type.groupName || ""),
  },
  trig: {
    // The named Triglavian family (Damavik/Kikimora/Vedmak/Rodiva/Drekavac/Leshak, the Zorya's variants);
    // the Homefront-hauler and zero-damage target shells never resolve a hull class.
    match: (profile, type) => type.groupName === "Triglavian Entities" ||
      (/homefront_operations|irregular/i.test(profile.profileID || "") &&
        /damavik|kikimora|vedmak|drekavac|leshak|rodiva|ikitursa|draugur|nergal|skarbnik/i.test(profile.name || "")),
  },
  sleepers: {
    match: (profile) => /emergent|awakened|sleepless|hypnosian/i.test(profile.name || ""),
  },
  drifters: {
    // The abyssal spaceship families the Drifters field. The stock 2,560 dps Drifter battleship (type
    // 34561) is over the group's per-ship dps ceiling below and never reaches a mission site.
    match: (profile, type) => type.groupName === "Drifter Battleship" ||
      type.groupName === "Drifter Entities" ||
      type.groupName === "Abyssal Spaceship Entities",
    excludeName: /placeholder/i,
    maxShipDps: 800,
  },
});

// A rule match is not a ship: sentries, haulers, target shells and zero-stat placeholders are dropped with
// a reason so a rebuild/roster review can see why a reference profile is not fielded.
function rejectOf(references, profile, type, rule) {
  if (!type) return "no item type";
  if (rule.excludeType && rule.excludeType(type)) return "excluded type";
  if (rule.excludeName && rule.excludeName.test(profile.name || "")) return "excluded name";
  if (/zero_damage_target_shell/i.test(profile.lootTableID || "")) return "zero-damage target shell";
  const stats = references.statsOfType(profile.shipTypeID);
  if (!stats || !(stats.ehp > 0)) return "no hull stats";
  if (rule.maxShipDps !== undefined && stats.dps > rule.maxShipDps) {
    return `${stats.dps} dps over the group ceiling ${rule.maxShipDps}`;
  }
  return null;
}

function rosterShip(references, profile, type, groupKey) {
  const stats = references.statsOfType(profile.shipTypeID);
  const ewar = resolveEntityEwarSpecs(references.attributeMapOfType(profile.shipTypeID)).map((spec) => spec.family);
  return {
    profileID: profile.profileID,
    typeID: Number(profile.shipTypeID),
    name: deserterNameOf(groupKey, profile.name),
    hullClass: hullClassOf(references, profile.shipTypeID),
    groupName: String(type.groupName || ""),
    typeName: String(type.name || ""),
    ehp: stats.ehp,
    dps: stats.dps,
    ewar,
    jamNeut: ewar.includes("ecm") || ewar.includes("neut"),
  };
}

/**
 * rosters[groupKey][hullClass] = [{ profileID, typeID, name, hullClass, ehp, dps, ewar, jamNeut }]
 * sorted by EHP then profileID (deterministic), plus `rejected` rows for the build report.
 */
function buildGlobalRosters(references) {
  const rosters = {};
  const rejected = [];
  for (const groupKey of Object.keys(RULES)) {
    rosters[groupKey] = Object.fromEntries(HULL_CLASSES.map((hullClass) => [hullClass, []]));
  }
  const seen = new Set();
  for (const profile of references.profiles().values()) {
    for (const [groupKey, rule] of Object.entries(RULES)) {
      const type = references.typeOf(profile.shipTypeID);
      const isMember = rule.match(profile, type || { groupName: "" });
      // An escort-only ship (a rule's `escorts`) joins the roster in its listed hull classes only.
      const isEscort = !isMember && rule.escorts && rule.escorts.match(profile, type || { groupName: "" }) &&
        rule.escorts.classes.includes(hullClassOf(references, profile.shipTypeID));
      if (!isMember && !isEscort) continue;
      const reason = rejectOf(references, profile, type, rule);
      if (reason) {
        rejected.push({ groupKey, profileID: profile.profileID, name: profile.name, reason });
        continue;
      }
      const hullClass = hullClassOf(references, profile.shipTypeID);
      if (!HULL_CLASSES.includes(hullClass)) {
        rejected.push({ groupKey, profileID: profile.profileID, name: profile.name,
          reason: `no hull class (${type.groupName} / ${type.name})` });
        continue;
      }
      const key = `${groupKey}|${profile.profileID}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ship = rosterShip(references, profile, type, groupKey);
      ship.minLevel = rule.minLevel ? rule.minLevel(profile) : 1;
      rosters[groupKey][hullClass].push(ship);
    }
  }
  for (const byClass of Object.values(rosters)) {
    for (const list of Object.values(byClass)) list.sort((a, b) => a.ehp - b.ehp || (a.profileID < b.profileID ? -1 : 1));
  }
  return { rosters, rejected };
}

// The belt-table size of a mission ship, by hull class (the same split the stock belt tables use:
// frigate/destroyer small, cruiser/battlecruiser medium, battleship large).
const LOOT_SIZE = Object.freeze({ frigate: "small", destroyer: "small", cruiser: "medium",
  battlecruiser: "medium", battleship: "large" });
function lootSizeOf(hullClass) {
  return LOOT_SIZE[hullClass] || null;
}

/**
 * The roster ship for one wave slot: same hull class (fallbacks above), closest EHP to the stock slot
 * (so the site keeps its level/difficulty shape), deterministic ties by profileID. L1-L2 only plain
 * frigates (the P3 cap); below L5 never a hard hull (the P3 cap). `envelope` is the level's stock median
 * ({ehp, dps}); a ship's dps/EHP ratio must fit the level's budget (the site can sit at the band's EHP
 * floor and the dps cap at once), otherwise a group's strong hulls could never meet both P3 caps.
 * Returns null when the group has no eligible ship for the slot.
 */
function pickRosterShip({ roster, hullClass, level, targetEhp = 0, envelope = null, maxDps = null, maxEhp = null }) {
  // L1-L2 are all-frigate levels (the P3 cap): the stock slot's class no longer matters there.
  const classes = level <= 2 ? ["frigate"] : (CLASS_FALLBACK[hullClass] || [hullClass]);
  const baseFilter = (ship) => {
    if ((ship.minLevel || 1) > level) return false;
    if (level <= 2) return ship.hullClass === "frigate" && ship.ewar.length === 0;
    if (level < 5) return !hardHullOf(ship);
    return true;
  };
  const efficientFilter = (list) => {
    if (!(envelope && envelope.ehp > 0 && envelope.dps > 0)) return list;
    const budget = (envelope.dps * 1.3) / (envelope.ehp * BAND.min); // dps per EHP the level allows
    const efficient = list.filter((ship) => (ship.ehp > 0 ? ship.dps / ship.ehp : Infinity) <= budget * 0.9);
    if (efficient.length) return efficient;
    return list.slice().sort((a, b) => (a.ehp > 0 ? a.dps / a.ehp : Infinity) - (b.ehp > 0 ? b.dps / b.ehp : Infinity) ||
      (a.profileID < b.profileID ? -1 : 1));
  };
  const closest = (list, target) => list.slice().sort((a, b) => Math.abs(a.ehp - target) - Math.abs(b.ehp - target) ||
    (a.profileID < b.profileID ? -1 : a.profileID > b.profileID ? 1 : 0))[0];
  const target = Number(targetEhp) || 0;
  // First pass: a class whose ships respect the slot's dps and EHP ceilings (a site trims to one ship per
  // wave but never below; a group's strong hull must not leave the level's dps cap or EHP band unmeetable).
  for (const candidateClass of classes) {
    let list = ((roster && roster[candidateClass]) || []).filter(baseFilter);
    if (maxDps !== null) list = list.filter((ship) => ship.dps <= maxDps);
    if (maxEhp !== null) list = list.filter((ship) => ship.ehp <= maxEhp);
    if (!list.length) continue;
    return closest(efficientFilter(list), target);
  }
  // Second pass: no class has a compliant ship; take the weakest one the group fields (the P3 fit will
  // resize and the build reports the site if it still cannot meet a cap - never a silent pass).
  for (const candidateClass of classes) {
    const list = ((roster && roster[candidateClass]) || []).filter(baseFilter);
    if (!list.length) continue;
    return closest(efficientFilter(list).slice().sort((a, b) => a.dps - b.dps ||
      (a.profileID < b.profileID ? -1 : 1)), target);
  }
  return null;
}

module.exports = {
  RULES,
  DESERTER_GROUPS,
  deserterNameOf,
  CLASS_FALLBACK,
  LOOT_SIZE,
  hullClassOf,
  buildGlobalRosters,
  pickRosterShip,
  lootSizeOf,
};
