"use strict";

// Mission builder v1 (#565) build tools: the stock size envelope a generated combat site must fit.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md sections 2.5, 10 (owner Q1 = A) and 12 D.
//
// For every level and pirate faction, the stock security missions that fight that one faction only
// ("single-pirate" templates) are measured: NPC count, summed effective hit points and damage per second
// (dogma-lite, references.statsOfType) and summed bounty (npcProfiles). The median of each is the
// envelope; owner Q1 = A puts every generated site at 70-130 % of the median hit points of its level and
// faction (no setting). Medians are per template (each stock mission counts once).
//
// Also picks, per level and faction, the real client dungeon a generated mission names in
// killMission.dungeonID (the client resolves it; sample constraint C1): the lowest stock mission ID among
// that faction's single-pirate templates of that level, so a rebuild picks the same one.

const { PIRATES } = require("./rosters");

const BAND = Object.freeze({ min: 0.7, max: 1.3 });
const LEVELS = Object.freeze([1, 2, 3, 4, 5]);

function median(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function npcEntries(template) {
  const entries = [];
  for (const encounter of (template.populationHints && template.populationHints.encounters) || []) {
    for (const entry of encounter.spawnEntries || []) {
      if (entry && entry.entityKind === "npc") entries.push(entry);
    }
  }
  return entries;
}

// The one pirate faction a template fights, or null when it fights none, several, or anyone else.
function singlePirateOf(template) {
  const keys = new Set(npcEntries(template).map((entry) => entry.factionKey || null));
  if (keys.size !== 1) return null;
  const [key] = keys;
  return PIRATES[key] ? key : null;
}

/** Stats of a list of spawn entries: {npcs, ehp, dps, bounty}; unknown types count as 0 and are listed. */
function measureEntries(references, entries) {
  const profiles = references.profiles();
  const totals = { npcs: 0, ehp: 0, dps: 0, bounty: 0, unknown: [] };
  for (const entry of entries) {
    const profile = profiles.get(entry.profileID);
    const typeID = Number((profile && profile.shipTypeID) || entry.typeID);
    const stats = references.statsOfType(typeID);
    totals.npcs += 1;
    if (!stats) totals.unknown.push(entry.profileID || typeID);
    totals.ehp += stats ? stats.ehp : 0;
    totals.dps += stats ? stats.dps : 0;
    totals.bounty += Number((profile && profile.bounty) || 0);
  }
  totals.dps = Math.round(totals.dps * 10) / 10;
  return totals;
}

/**
 * envelope[level][factionKey] = { templates, npcs, ehp, dps, bounty, dungeonID, missionID, templateID }
 * (medians; dungeonID/missionID/templateID = the pinned client dungeon). Plus envelope[level].all over every
 * single-pirate template of that level (used when a faction has fewer than minTemplates of its own).
 */
function buildEnvelope(references, { levels = LEVELS, minTemplates = 3 } = {}) {
  const envelope = {};
  for (const level of levels) {
    const byFaction = {};
    const all = [];
    for (const template of Object.values(references.securityPack(level))) {
      const factionKey = singlePirateOf(template);
      if (!factionKey) continue;
      const stats = measureEntries(references, npcEntries(template));
      const row = { ...stats, missionID: Number(template.securityMission && template.securityMission.missionID) || null,
        dungeonID: Number(template.sourceDungeonID) || null, templateID: template.templateID };
      (byFaction[factionKey] = byFaction[factionKey] || []).push(row);
      // b31 step 5: the level-wide envelope stays the pirates' (drone sites fit the same level size; the 975 pirate sites do not move)
      if (factionKey !== "rogue_drones") all.push(row);
    }
    const summarise = (rows) => ({
      templates: rows.length,
      npcs: median(rows.map((row) => row.npcs)),
      ehp: median(rows.map((row) => row.ehp)),
      dps: median(rows.map((row) => row.dps)),
      bounty: median(rows.map((row) => row.bounty)),
    });
    envelope[level] = { all: summarise(all) };
    for (const factionKey of Object.keys(PIRATES)) {
      const rows = byFaction[factionKey] || [];
      const pinned = rows.filter((row) => row.missionID > 0 && row.dungeonID > 0)
        .sort((a, b) => a.missionID - b.missionID)[0] || null;
      envelope[level][factionKey] = {
        ...(rows.length >= minTemplates ? summarise(rows) : { ...summarise(all), fallback: "level" }),
        ownTemplates: rows.length,
        dungeonID: pinned ? pinned.dungeonID : null,
        missionID: pinned ? pinned.missionID : null,
        templateID: pinned ? pinned.templateID : null,
      };
    }
  }
  return envelope;
}

/** Where a site's hit points sit against its envelope: {ratio, ok}. */
function bandCheck(siteEhp, envelopeRow, band = BAND) {
  const target = Number(envelopeRow && envelopeRow.ehp);
  if (!(target > 0)) return { ratio: null, ok: false };
  const ratio = Math.round((siteEhp / target) * 1000) / 1000;
  return { ratio, ok: ratio >= band.min && ratio <= band.max };
}

module.exports = { BAND, LEVELS, median, npcEntries, singlePirateOf, measureEntries, buildEnvelope, bandCheck };
