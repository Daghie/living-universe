"use strict";

// b26 #532: GET /killmail?id= (operator) and GET /player/killmail?id= (player), mounted by
// server.js with one hook, plus the one name lookup the killmail tab's list shares with them.
// The view and its rules are killmailView.js; this half builds it from the bridge's seams and
// cuts the player answer down to a field list: names, hulls, items and values, no owner IDs.

const path = require("path");
const { createKillmailView } = require(path.join(__dirname, "killmailView"));
const { createOffgridKillView } = require(path.join(__dirname, "offgridKillView"));

let view = null;
let offgridView = null;

const toPositiveInt = (value) => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};

/**
 * A character's name wherever they are (K1): the LU pilot directory, then the character table
 * (offline players; LU pilots answered there too), then a logged-in session. Null when nobody
 * knows it, so callers can fall back without remembering the miss.
 */
function characterNameFrom(seams, characterID) {
  const id = toPositiveInt(characterID);
  if (!id) return null;
  try {
    const pilot = seams.pilotDirectory && typeof seams.pilotDirectory.getPilotRecord === "function"
      ? seams.pilotDirectory.getPilotRecord(id) : null;
    if (pilot && pilot.characterName) return String(pilot.characterName);
  } catch (_error) { /* optional seam */ }
  try {
    const record = seams.characterState && typeof seams.characterState.readSharedCharacterRecord === "function"
      ? seams.characterState.readSharedCharacterRecord(id) : null;
    if (record && record.characterName) return String(record.characterName);
  } catch (_error) { /* optional seam */ }
  try {
    const sessions = seams.sessionRegistry && typeof seams.sessionRegistry.getSessions === "function"
      ? seams.sessionRegistry.getSessions() : [];
    for (const session of sessions) {
      if (toPositiveInt(session && session.characterID) !== id) continue;
      const name = String(session.characterName || session.userName || "").trim();
      if (name) return name;
    }
  } catch (_error) { /* optional seam */ }
  return null;
}

function describeTypeWith(seams, typeID) {
  const record = seams.itemTypes && typeof seams.itemTypes.resolveItemByTypeID === "function"
    ? seams.itemTypes.resolveItemByTypeID(typeID) : null;
  return { typeName: record && record.name ? String(record.name) : null,
    basePrice: Math.max(0, Number(record && record.basePrice) || 0) };
}

function describeSystemWith(seams, systemID) {
  const row = seams.worldData && typeof seams.worldData.getSolarSystemByID === "function"
    ? seams.worldData.getSolarSystemByID(systemID) : null;
  return { systemName: row && row.solarSystemName ? String(row.solarSystemName) : null,
    security: row && Number.isFinite(Number(row.security)) ? Number(row.security) : null };
}

/** The off-grid kills (offgridKillView.js), read from the Living Universe runtime's inspect seam. */
function offgridFor(seams) {
  if (offgridView) return offgridView;
  offgridView = createOffgridKillView({
    readRows() {
      const inspect = seams.livingUniverse && seams.livingUniverse.inspect;
      return inspect && typeof inspect.listOffgridKills === "function" ? inspect.listOffgridKills() : null;
    },
    killmailView: viewFor(seams),
    describeType: (typeID) => describeTypeWith(seams, typeID),
    describeSystem: (systemID) => describeSystemWith(seams, systemID),
  });
  return offgridView;
}

function viewFor(seams) {
  if (view) return view;
  const fitting = seams.fitting;
  view = createKillmailView({
    getKillmailRecord: seams.killmails && typeof seams.killmails.getKillmailRecord === "function"
      ? (killID) => seams.killmails.getKillmailRecord(killID) : null,
    characterName: (characterID) => characterNameFrom(seams, characterID),
    ownerName(ownerID) {
      const corporations = seams.corporations;
      const row = corporations && typeof corporations.getOwnerLookupRecord === "function"
        ? corporations.getOwnerLookupRecord(ownerID) : null;
      return row && row.ownerName ? String(row.ownerName) : null;
    },
    corporationFaction(corporationID) {
      const corporations = seams.corporations;
      const row = corporations && typeof corporations.getCorporationRecord === "function"
        ? corporations.getCorporationRecord(corporationID) : null;
      return toPositiveInt(row && row.factionID);
    },
    describeType: (typeID) => describeTypeWith(seams, typeID),
    describeSystem: (systemID) => describeSystemWith(seams, systemID),
    placeFlag(flag) {
      const families = (fitting && fitting.SLOT_FAMILY_FLAGS) || {};
      for (const [family, flags] of Object.entries(families)) {
        const index = Array.isArray(flags) ? flags.indexOf(flag) : -1;
        if (index >= 0) return { family, position: index + 1 };
      }
      return null;
    },
    slotCounts: fitting && typeof fitting.getShipSlotCounts === "function"
      ? (hullTypeID, items) => fitting.getShipSlotCounts(hullTypeID, items, 0) : null,
  });
  return view;
}

const PLAYER_OWNER_FIELDS = Object.freeze(["kind", "name", "corporationName", "allianceName", "factionName",
  "shipTypeID", "shipName",
  // The pictures on the killmail pages: portraits and logos are asked for by ID.
  "characterID", "corporationID", "allianceID"]);
const PLAYER_ATTACKER_FIELDS = Object.freeze([...PLAYER_OWNER_FIELDS, "weaponTypeID", "weaponName", "damageDone",
  "damagePercent", "finalBlow", "topDamage", "securityStatus"]);
const PLAYER_ITEM_FIELDS = Object.freeze(["typeID", "typeName", "flag", "qtyDropped", "qtyDestroyed", "unitValue",
  "droppedValue", "destroyedValue"]);
// Monitor UI v1: the player Killmails list. Rows of both kinds carry exactly these fields.
const PLAYER_KILL_ROW_FIELDS = Object.freeze(["kind", "killID", "ref", "atMs", "systemName", "security", "victim",
  "iskLost", "iskEstimate", "finalBlow", "attackerCount", "campaignName",
  "moonName", "droppedISK", "virtual", "luOnly"]);
const PLAYER_KILL_LIST_FIELDS = Object.freeze(["ok", "running", "available", "reason", "serverTime", "kind", "total",
  "page", "pages", "pageSize", "counts", "retentionMs", "offgrid", "sort", "dir", "top"]);

function pick(source, fields) {
  const picked = {};
  for (const field of fields) if (source && source[field] !== undefined) picked[field] = source[field];
  return picked;
}

const playerItem = (item) => ({ ...pick(item, PLAYER_ITEM_FIELDS),
  contents: (item.contents || []).map((inner) => pick(inner, PLAYER_ITEM_FIELDS)) });

/** The player answer: listed fields only. Type IDs stay (they draw the icons); owner IDs go. */
function playerKillmailAnswer(answer = {}) {
  if (answer.available !== true) return { ok: true, available: false, reason: answer.reason || "Not available." };
  return {
    ok: true, available: true, source: answer.source === "offgrid" ? "offgrid" : "grid",
    killID: answer.killID, ref: answer.ref || null, atMs: answer.atMs, systemName: answer.systemName,
    security: answer.security, campaignName: answer.campaignName || null,
    victim: { ...pick(answer.victim, PLAYER_OWNER_FIELDS), damageTaken: answer.victim.damageTaken },
    values: pick(answer.values, ["hull", "dropped", "destroyed", "total", "estimate"]),
    fitting: answer.fitting,
    slots: (answer.slots || []).map((group) => ({ key: group.key, label: group.label, items: group.items.map(playerItem) })),
    holds: (answer.holds || []).map((group) => ({ key: group.key, label: group.label, items: group.items.map(playerItem) })),
    attackers: (answer.attackers || []).map((row) => pick(row, PLAYER_ATTACKER_FIELDS)),
    attackerCount: answer.attackerCount,
    ...(answer.source === "offgrid"
      ? { attackersShown: answer.attackersShown, trimmed: answer.trimmed === true, noDamageRecord: true } : {}),
  };
}

/** The player list: listed fields only, rows of both kinds cut to PLAYER_KILL_ROW_FIELDS. */
function playerKillmailsAnswer(answer = {}) {
  const playerRow = (row) => ({ ...pick(row, PLAYER_KILL_ROW_FIELDS),
    victim: pick(row.victim, PLAYER_OWNER_FIELDS), finalBlow: row.finalBlow ? pick(row.finalBlow, PLAYER_OWNER_FIELDS) : null });
  return { ...pick(answer, PLAYER_KILL_LIST_FIELDS),
    rows: (answer.rows || []).map(playerRow), top: (answer.top || []).map(playerRow) };
}

function answer(seams, route, url) {
  const query = new URL(String(url || "/"), "http://localhost").searchParams;
  const killID = query.get("id") || 0;
  const ref = query.get("ref");
  if (ref) {
    const found = offgridFor(seams).detail(ref);
    return route === "/player/killmail" ? playerKillmailAnswer(found) : { ok: true, ...found };
  }
  if (route === "/player/killmail") return playerKillmailAnswer(viewFor(seams).detail(killID, { pilotOnly: true }));
  return { ok: true, ...viewFor(seams).detail(killID) };
}

module.exports = { answer, characterNameFrom, playerKillmailAnswer, playerKillmailsAnswer, offgridFor,
  PLAYER_KILL_ROW_FIELDS, PLAYER_KILL_LIST_FIELDS, PLAYER_ATTACKER_FIELDS, PLAYER_ITEM_FIELDS,
  PLAYER_OWNER_FIELDS, resetForTest() { view = null; offgridView = null; } };
