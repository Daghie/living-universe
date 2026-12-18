"use strict";

// Mission builder v1 (#565): which NPC ships a generated combat site may use, per pirate faction, level and
// hull class. Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 2.5.
//
// Source: the ships stock security missions of the same level actually spawn for that faction (the
// "mission rat" lines: Pithi..Pith for the Guristas, Gistii..Gist for the Angels, and so on), so an LU
// site at level N meets the same ships a stock site at level N does. Every ship is kept only if:
//   - its label AND its profile's own name start with one of the faction's mission-rat names (no
//     mercenaries, militia, transports, and no commander-tier "Dread"/"Domination" profile under a plain label);
//   - its exact profileID exists in npcProfiles and belongs to the faction;
//   - its type's GROUP is that hull class (never the name: "Guristas Destroyer" is a battleship).
// Ordered by how often stock uses it, then profileID, so a rebuild picks the same ships.

const { HULL_CLASSES } = require("./references");

const PIRATES = Object.freeze({
  guristas: { factionID: 500010, prefixes: ["Pithi ", "Pithior ", "Pithum ", "Pithatis ", "Pith ", "Dire Pith"] },
  angels: { factionID: 500011, prefixes: ["Gistii ", "Gistior ", "Gistum ", "Gistatis ", "Gist ", "Arch Gist"] },
  blood: { factionID: 500012, prefixes: ["Corpii ", "Corpior ", "Corpum ", "Corpatis ", "Corpus ", "Elder Corp"] },
  sanshas: { factionID: 500019, prefixes: ["Centii ", "Centior ", "Centum ", "Centatis ", "Centus "] },
  serpentis: { factionID: 500020, prefixes: ["Coreli ", "Corelior ", "Corelum ", "Corelatis ", "Core "] },
  // b31 step 5: drone names END in their class (Infester Alvi, Wrecker Alvum, Shatter Alvior, Defeater Alvatis); only the Alvus
  // controller line starts with it. Stock pack labels are free text (Hunter, rogue_drones frigate), so the PROFILE name decides;
  // the label only rejects belt mining drones and CONCORD. Commander tiers (Domination, Dread, Supreme, Elite) never count.
  rogue_drones: { factionID: 500025, prefixes: ["Alvus "], suffixes: [" Alvi", " Alvum", " Alvior", " Alvatis", " Alvus"],
    rejectLabel: /mining drone|concord|hauler/i, rejectName: /domination|dread|supreme|elite|officer/i },
});

// Is this a plain mission rat NAME of the faction (a profile name; for drones also a pack label is tried with isFactionLabel).
function isFactionRat(factionKey, name) {
  const faction = PIRATES[factionKey];
  const text = String(name || "");
  if (faction.suffixes) {
    return !faction.rejectName.test(text) &&
      (faction.prefixes.some((prefix) => text.startsWith(prefix)) || faction.suffixes.some((suffix) => text.endsWith(suffix)));
  }
  return faction.prefixes.some((prefix) => text.startsWith(prefix));
}

// The pack label of a stock spawn entry: pirates need their rat name; drone labels are free text, so only the rejects apply.
function isFactionLabel(factionKey, label) {
  const faction = PIRATES[factionKey];
  return faction.suffixes ? !faction.rejectLabel.test(String(label || "")) : isFactionRat(factionKey, label);
}

/**
 * rosters[factionKey][level][hullClass] = [{ profileID, typeID, name, uses }]
 * plus `rejected` rows (why a stock ship was left out), for the build report.
 */
function buildRosters(references, { levels = [1, 2, 3, 4, 5] } = {}) {
  const profiles = references.profiles();
  const counts = new Map(); // faction|level|class|profileID -> row
  const rejected = [];
  for (const level of levels) {
    for (const template of Object.values(references.securityPack(level))) {
      for (const encounter of (template.populationHints && template.populationHints.encounters) || []) {
        for (const entry of encounter.spawnEntries || []) {
          const factionKey = entry.factionKey;
          if (!PIRATES[factionKey] || !entry.profileID || !isFactionLabel(factionKey, entry.label)) continue;
          // Judge the ship by its profile, not the pack's label: some stock rows label a commander-tier
          // profile ("Dread Pithi Arrogator") with the plain rat's name.
          const profile = profiles.get(entry.profileID);
          const typeID = Number((profile && profile.shipTypeID) || entry.typeID);
          const hullClass = references.hullClassOfType(typeID);
          let reason = null;
          if (!profile) reason = "profile missing";
          else if (!isFactionRat(factionKey, profile.name)) reason = `not a plain mission rat (${profile.name})`;
          else if (Number(profile.factionID) !== PIRATES[factionKey].factionID) {
            // drone pack labels are free text: an irregular-entity profile (faction 0) under a drone label is not a plain drone
            reason = PIRATES[factionKey].suffixes ? `not a plain mission rat (faction ${profile.factionID})` : `faction ${profile.factionID}`;
          }
          else if (!HULL_CLASSES.includes(hullClass)) reason = `type group not a hull class (${typeID})`;
          if (reason) {
            rejected.push({ level, factionKey, profileID: entry.profileID, label: entry.label, reason });
            continue;
          }
          const key = `${factionKey}|${level}|${hullClass}|${entry.profileID}`;
          const row = counts.get(key) || { factionKey, level, hullClass, profileID: entry.profileID, typeID,
            name: profile.name, uses: 0 };
          row.uses += 1;
          counts.set(key, row);
        }
      }
    }
  }
  const rosters = {};
  for (const factionKey of Object.keys(PIRATES)) {
    rosters[factionKey] = {};
    for (const level of levels) {
      rosters[factionKey][level] = Object.fromEntries(HULL_CLASSES.map((hullClass) => [hullClass, []]));
    }
  }
  for (const row of counts.values()) {
    rosters[row.factionKey][row.level][row.hullClass].push({ profileID: row.profileID, typeID: row.typeID,
      name: row.name, uses: row.uses });
  }
  for (const byLevel of Object.values(rosters)) {
    for (const byClass of Object.values(byLevel)) {
      for (const list of Object.values(byClass)) {
        list.sort((a, b) => b.uses - a.uses || (a.profileID < b.profileID ? -1 : 1));
      }
    }
  }
  return { rosters, rejected };
}

// The ships of one hull class for a faction at a level. Some cells are empty in stock (no Sansha destroyer
// at level 1, no Guristas destroyer at level 5): then the nearest level that has that class, lower first,
// so a site never gets a stronger ship than asked for when a weaker one exists. Returns the level used.
function shipsFor(rosters, factionKey, level, hullClass) {
  const byLevel = rosters[factionKey] || {};
  for (const delta of [0, -1, 1, -2, 2, -3, 3, -4, 4]) {
    const list = byLevel[level + delta] && byLevel[level + delta][hullClass];
    if (list && list.length) return { level: level + delta, ships: list };
  }
  return { level: null, ships: [] };
}

module.exports = { PIRATES, isFactionRat, isFactionLabel, buildRosters, shipsFor };
