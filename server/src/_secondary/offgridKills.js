"use strict";

// b28: the record of a ship an off-grid (virtual) Living Universe fight destroyed.
//
// An off-grid conflict resolves with no hulls on a grid, so no killmail is ever written and the loss log keeps
// only the lost hull. This keeps what the Killmails tab needs to lay one out the way a killboard does: the
// victim, the ship's full fit (module slots, charges, drones), and who was on the other side (count, pilots,
// hulls). One row per lost victim, written once when the fight resolves; nothing here runs per tick.
//
//   killRef  `<encounterID>:<actorID>`  (one victim in one encounter, so a replay writes the same row)
//   source   "offgrid"                   (a real killmail is never mixed with these)
//
// Damage and drops do not exist for a paper fight: the fit is shown as destroyed, and the final blow is the
// opponent flying the most valuable hull (ties: the lowest actor id), chosen the same way every time.
//
// The rows live in their own collection of the Living Universe state (livingUniverseState.js), not in the
// loss-log ring, which is one row rewritten on every change. Memory is bounded three ways (review, 18 Nov: the
// first cut kept 20,000 rows of up to 64 attackers, and its boot read took 3 s and RSS rose 800 MB): at most MAX_ROWS (5,000) rows for
// RETENTION_MS, MAX_ATTACKERS pilots a row (attackerCount keeps the true number), and MAX_ROW_BYTES of JSON
// a row (a typical row is 1.3-2.5 KB, a full fit with 16 attackers about 4.2 KB; worst case 5,000 x 6 KB = 30 MB).
// A fight a player watched (encounter.materialized) is not recorded: its losses have real killmails.
// Pure helpers; the runtime passes in what it knows (see livingUniverseRuntime.js, finalizeConflictEncounter).

const SOURCE = "offgrid";
const RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_ROWS = 5_000;
const MAX_ATTACKERS = 16;
const MAX_ROW_BYTES = 6144;
const MAX_TEXT = 100;

const toPositiveInt = (value) => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};
const text = (value) => (value === undefined || value === null ? "" : String(value));
// Names and labels: EVE names are far shorter; the cut only bounds a malformed one.
const label = (value) => (value === undefined || value === null || value === "" ? null : String(value).slice(0, MAX_TEXT));

const killRefOf = (encounterID, actorID) => `${text(encounterID)}:${text(actorID)}`;

// One slot-level fit from a loadout row, or from the items an issued stock hull carries.
// modules  [{ typeID, quantity, flagIDs[] | flagID }]   -> one item per slot
// charges  [{ typeID, quantityPerModule, moduleFlagIDs[] }] -> the charge a slot is loaded with
// droneBay [{ typeID, quantity }]
function describeFit({ loadout = null, equipmentModules = null, deploymentItems = null, droneBay = null } = {}) {
  const items = [];
  const charges = [];
  const drones = [];
  const addModule = (typeID, flag, quantity) => {
    const id = toPositiveInt(typeID);
    if (id) items.push({ typeID: id, flag: toPositiveInt(flag), quantity: Math.max(1, toPositiveInt(quantity) || 1) });
  };
  if (Array.isArray(equipmentModules) && equipmentModules.length > 0) {
    // An issued stock hull's own fitted modules: one row per slot.
    for (const row of equipmentModules) addModule(row && row.typeID, row && row.flagID, 1);
  } else if (loadout && Array.isArray(loadout.modules) && loadout.modules.length > 0) {
    for (const row of loadout.modules) {
      const flags = Array.isArray(row && row.flagIDs) && row.flagIDs.length > 0 ? row.flagIDs
        : row && row.flagID ? [row.flagID] : [];
      if (flags.length > 0) for (const flag of flags) addModule(row.typeID, flag, 1);
      else addModule(row && row.typeID, 0, row && row.quantity);
    }
  } else if (Array.isArray(deploymentItems)) {
    // No slot data (a hull whose loadout is gone): the flat issued list, skipping the hull itself.
    for (const row of deploymentItems.slice(1)) addModule(row && row.typeID, 0, row && row.quantity);
  }
  for (const row of loadout && Array.isArray(loadout.charges) ? loadout.charges : []) {
    const typeID = toPositiveInt(row && row.typeID);
    if (!typeID) continue;
    const flags = Array.isArray(row.moduleFlagIDs) ? row.moduleFlagIDs.map(toPositiveInt).filter(Boolean) : [];
    charges.push({ typeID, quantity: Math.max(1, toPositiveInt(row.quantityPerModule) || toPositiveInt(row.quantity) || 1),
      flags });
  }
  for (const row of Array.isArray(droneBay) ? droneBay : (loadout && Array.isArray(loadout.droneBay) ? loadout.droneBay : [])) {
    const typeID = toPositiveInt(row && row.typeID);
    if (typeID) drones.push({ typeID, quantity: Math.max(1, toPositiveInt(row.quantity) || 1) });
  }
  return { items, charges, drones };
}

// The opposing side, read once before any victim of the fight is booked (a booked loss swaps the pilot's
// hull for its fallback, so an attacker lost in the same fight would read the cheaper ship afterwards).
// The whole side, ordered; buildRow keeps the first MAX_ATTACKERS and the true count.
function snapshotOpponents(actors, hullValue = () => 0, limit = Infinity) {
  const rows = (Array.isArray(actors) ? actors : []).filter(Boolean).map((actor) => ({
    actorID: text(actor.actorID),
    characterID: toPositiveInt(actor.pilot && actor.pilot.characterID),
    name: label(actor.pilot && actor.pilot.characterName),
    shipTypeID: toPositiveInt(actor.shipTypeID),
    corporationID: toPositiveInt(actor.corporationID),
    factionID: toPositiveInt(actor.factionID),
    _value: Number(hullValue(actor.shipTypeID)) || 0,
  }));
  // Most valuable hull first, then the lowest actor id: the same order whoever asks, so the final blow is stable.
  rows.sort((left, right) => right._value - left._value || (left.actorID < right.actorID ? -1 : left.actorID > right.actorID ? 1 : 0));
  const keep = limit === Infinity ? rows.length : Math.max(1, toPositiveInt(limit) || rows.length);
  return rows.slice(0, keep).map(({ _value, ...row }) => row);
}

function buildRow({ encounter, victim, fit, opponents, atMs, nowMs }) {
  const side = Array.isArray(opponents) ? opponents : [];
  const attackers = side.slice(0, MAX_ATTACKERS);
  return boundRow({
    killRef: killRefOf(encounter && encounter.encounterID, victim && victim.actorID),
    source: SOURCE,
    atMs: Number.isFinite(Number(atMs)) ? Math.trunc(Number(atMs)) : Math.trunc(Number(nowMs) || 0),
    systemID: toPositiveInt(victim && victim.systemID) || toPositiveInt(encounter && encounter.targetSystemID),
    encounterID: text(encounter && encounter.encounterID),
    encounterKind: label(encounter && encounter.kind),
    campaignName: label(encounter && encounter.campaignName),
    victim: {
      actorID: text(victim && victim.actorID),
      characterID: toPositiveInt(victim && victim.characterID),
      name: label(victim && victim.name),
      role: label(victim && victim.role),
      corporationID: toPositiveInt(victim && victim.corporationID),
      corporationName: label(victim && victim.corporationName),
      factionID: toPositiveInt(victim && victim.factionID),
      factionName: label(victim && victim.factionName),
      shipTypeID: toPositiveInt(victim && victim.shipTypeID),
      shipName: label(victim && victim.shipName),
    },
    fit: fit && typeof fit === "object" ? fit : { items: [], charges: [], drones: [] },
    attackerCount: side.length,
    attackers,
    // snapshotOpponents puts the most valuable hull first, so the final blow is the first row (-1: nobody).
    finalBlowIndex: attackers.length > 0 ? 0 : -1,
  });
}

// Keeps a row at or under MAX_ROW_BYTES of JSON: drops attackers from the end (never the final blow), then
// drones, charges and modules from the end. A row that lost anything says `trimmed: true`. Once per loss.
function boundRow(row) {
  const size = () => JSON.stringify(row).length;
  if (size() <= MAX_ROW_BYTES) return row;
  row.trimmed = true;
  row.fit = { items: [...(row.fit.items || [])], charges: [...(row.fit.charges || [])], drones: [...(row.fit.drones || [])] };
  while (row.attackers.length > 1 && size() > MAX_ROW_BYTES) row.attackers.pop();
  for (const list of [row.fit.drones, row.fit.charges, row.fit.items]) {
    while (list.length > 0 && size() > MAX_ROW_BYTES) list.splice(Math.floor(list.length / 2));
  }
  return row;
}

/**
 * Add one row to `state.offgridKills` (idempotent on killRef) and prune what is past the bounds.
 * Returns { row, added, removed[] }: the ids the caller must mark dirty and removed in the storage batch.
 * The prune walks the rows once, which is once per loss (a handful an hour), never per tick.
 */
function addRow(state, row, nowMs, { retentionMs = RETENTION_MS, maxRows = MAX_ROWS } = {}) {
  if (!state || typeof state !== "object" || !row || !row.killRef) return { row: null, added: false, removed: [] };
  const rows = state.offgridKills && typeof state.offgridKills === "object" ? state.offgridKills : (state.offgridKills = {});
  if (rows[row.killRef]) return { row: rows[row.killRef], added: false, removed: [] };
  rows[row.killRef] = row;
  return { row, added: true, removed: prune(state, nowMs, { retentionMs, maxRows, keep: row.killRef }) };
}

/** Remove rows older than the window and, past maxRows, the oldest ones. Returns the removed ids. */
function prune(state, nowMs, { retentionMs = RETENTION_MS, maxRows = MAX_ROWS, keep = "" } = {}) {
  const rows = state && state.offgridKills;
  if (!rows || typeof rows !== "object") return [];
  const removed = [];
  const floorMs = retentionMs > 0 ? Number(nowMs) - retentionMs : -Infinity;
  const ids = Object.keys(rows);
  for (const id of ids) {
    if (id !== keep && Number(rows[id] && rows[id].atMs) < floorMs) { delete rows[id]; removed.push(id); }
  }
  const left = ids.length - removed.length;
  if (left > maxRows) {
    const oldest = Object.keys(rows).filter(id => id !== keep)
      .sort((a, b) => Number(rows[a].atMs) - Number(rows[b].atMs) || (a < b ? -1 : 1));
    for (const id of oldest.slice(0, left - maxRows)) { delete rows[id]; removed.push(id); }
  }
  return removed;
}

// The two log lines that prove the record without reading the world: one per recorded loss, one at boot.
function recordedLine(row) {
  return `[OffgridKills] recorded kill=${row.killRef} system=${row.systemID} hull=${row.victim.shipTypeID} ` +
    `items=${row.fit.items.length} attackers=${row.attackerCount}`;
}

function loadedLine(state) {
  const rows = Object.values(state && state.offgridKills || {});
  let oldest = Infinity;
  for (const row of rows) if (Number(row && row.atMs) < oldest) oldest = Number(row.atMs);
  return `[OffgridKills] loaded ${rows.length} rows (oldest=${Number.isFinite(oldest) ? new Date(oldest).toISOString() : "none"})`;
}

module.exports = { recordedLine, loadedLine, SOURCE, RETENTION_MS, MAX_ROWS, MAX_ATTACKERS, MAX_ROW_BYTES, killRefOf, describeFit, snapshotOpponents,
  buildRow, addRow, prune };
