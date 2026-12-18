"use strict";

const { buildDict, buildList } = require("../_shared/serviceHelpers");
const { resolveItemByTypeID } = require("../inventory/itemTypeRegistry");
const { resolveSessionCharacterID } = require("../_shared/sessionIdentity");
const { peekCharacterRecord } = require("../character/characterState");
const { getAllKillmailRecords } = require("../killmail/killmailState");
const { MILITIAS, getMilitiaCorporationID, readState } = require("./factionWarfareAuthority");
const { VICTORY_POINTS } = require("./fwOpenRewards");

// inventorycommon.const. The client indexes both Top and All by these groups.
const GROUPS = { character: 1, corporation: 2, alliance: 32 };
const FACTIONS = Object.keys(MILITIAS).map(Number);
const DAY_MS = 86400000;
const FILETIME_EPOCH = 116444736000000000n;
const empty = () => ({ killsY: 0, killsLW: 0, killsTotal: 0, vpY: 0, vpLW: 0, vpTotal: 0 });
const metrics = Object.keys(empty());
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;

function filetimeMs(value) {
  const text = String(value ?? "");
  return /^\d{1,19}$/.test(text) ? Number((BigInt(text) - FILETIME_EPOCH) / 10000n) : NaN;
}

function corporationAt(characterID, atMs) {
  let latest = -Infinity;
  let corporationID = null;
  for (const row of peekCharacterRecord(characterID)?.employmentHistory ?? []) {
    const joined = filetimeMs(row.startDate);
    if (!row.deleted && joined <= atMs && joined >= latest) {
      corporationID = Number(row.corporationID) || null;
      latest = joined;
    }
  }
  return corporationID;
}

function collect(now = Date.now()) {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const yesterday = today - DAY_MS;
  const lastWeek = today - 7 * DAY_MS;
  const buckets = { character: new Map(), corporation: new Map(), alliance: new Map(), faction: new Map() };
  function record(kind, amount, atMs, character, corporation, alliance, faction) {
    if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs > now || !getMilitiaCorporationID(faction)) return;
    for (const [scope, id] of Object.entries({ character, corporation, alliance, faction })) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const values = buckets[scope].get(id) || empty();
      values[`${kind}Total`] += amount;
      if (atMs < today && atMs >= yesterday) values[`${kind}Y`] += amount;
      if (atMs < today && atMs >= lastWeek) values[`${kind}LW`] += amount;
      buckets[scope].set(id, values);
    }
  }

  for (const kill of getAllKillmailRecords()) {
    if (!kill.careerFwFinalBlowCharacterID) continue;
    record("kills", 1, filetimeMs(kill.killTime), kill.careerFwFinalBlowCharacterID,
      kill.finalCorporationID, kill.finalAllianceID, kill.careerFwFinalBlowFactionID);
  }
  for (const receipt of Object.values(readState().receipts ?? {})) {
    for (const pilot of receipt.participants ?? []) {
      const corporationID = Object.hasOwn(pilot, "corporationID") ? pilot.corporationID : corporationAt(pilot.characterID, receipt.completedAtMs);
      record("vp", VICTORY_POINTS, receipt.completedAtMs, pilot.characterID, corporationID, pilot.allianceID, receipt.faction);
    }
  }
  return buckets;
}

function statsFor(scope, session) {
  const characterID = resolveSessionCharacterID(session);
  const character = characterID ? peekCharacterRecord(characterID) : null;
  if (!character || character.deletedAt || character.isDeleted) return buildDict(Object.entries(empty()));
  const id = scope === "character" ? characterID : Number(character[`${scope}ID`]);
  return buildDict(Object.entries(collect()[scope].get(id) || empty()));
}

function topAndAll() {
  const buckets = collect();
  const top = [], all = [];
  for (const [scope, groupID] of Object.entries(GROUPS)) {
    const best = empty(), total = empty();
    for (const values of buckets[scope].values()) {
      for (const metric of metrics) {
        best[metric] = Math.max(best[metric], values[metric]);
        total[metric] += values[metric];
      }
    }
    top.push([groupID, buildDict(Object.entries(best))]);
    all.push([groupID, buildDict(Object.entries(total))]);
  }
  return [buildDict(top), buildDict(all)];
}

function militia() {
  const { faction } = collect();
  return buildDict([
    ["header", buildList(FACTIONS)],
    ["data", buildDict(metrics.map(metric => [metric, buildDict(FACTIONS.map(id => [id, faction.get(id)?.[metric] ?? 0]))]))],
  ]);
}

// The faction warfare final blow a killmail stores (careerFwFinalBlowCharacterID and the two factions),
// which collect() counts as a militia kill.
function snapshotFactionWarfareFinalBlow(record) {
  if (!(Number(record?.finalDamageDone) > 0)) return null;
  const characterID = positive(record.finalCharacterID), victimID = positive(record.victimCharacterID);
  const type = resolveItemByTypeID(positive(record.victimShipTypeID));
  if (!characterID || !victimID || characterID === victimID || Number(type?.categoryID) !== 6 ||
      Number(type.groupID) === 29) return null;
  const characters = require("../character/characterState");
  const attacker = characters.getCharacterRecord(characterID), victim = characters.getCharacterRecord(victimID);
  const factionID = positive(attacker?.warFactionID ?? attacker?.warfactionid);
  const victimFactionID = positive(victim?.warFactionID ?? victim?.warfactionid);
  return require("../achievement/achievementRuntime").areFactionWarfareEnemies(factionID, victimFactionID)
    ? { characterID, factionID, victimFactionID } : null;
}

module.exports = { statsFor, topAndAll, militia, snapshotFactionWarfareFinalBlow };
