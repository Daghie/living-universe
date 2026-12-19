"use strict";

// Monitor UI v1: the recorded off-grid kills (offgridKills.js) as Killmails-tab rows and as one
// killmail, laid out by the same view as a grid kill (killmailView.js, fromRecord) so the page draws
// either with one piece of code.
//
// - A paper fight has no damage and no drops. The kill shows the ship destroyed with its whole fit
//   at base prices (values.estimate), the other side's pilots and hulls (count true, rows capped by
//   the recorder at 16), no damage columns (noDamageRecord).
// - Owner rule kept: pilot against pilot. A row lists only if its victim is a pilot and at least one
//   attacker is a pilot.
// - Cost: the rows are read from the runtime by reference at most every SCAN_MS and only when a page
//   asks; the sorted list is kept between scans. A page of the list prices at most 50 rows.
//   Nothing is read per tick.

const SCAN_MS = 15_000;
const DRONE_BAY_FLAG = 87;

const toPositiveInt = (value) => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};

/** Pilot against pilot: the victim is a pilot and at least one attacker is. */
function isPilotRow(row) {
  return Boolean(row && row.victim && toPositiveInt(row.victim.characterID) &&
    Array.isArray(row.attackers) && row.attackers.some((attacker) => toPositiveInt(attacker && attacker.characterID)));
}

/** The fit as killmail items: modules (one per slot) first, then their charges, then drones. */
function itemsOf(row) {
  const fit = row && row.fit || {};
  const items = [];
  for (const entry of Array.isArray(fit.items) ? fit.items : []) {
    items.push({ typeID: toPositiveInt(entry.typeID), flag: toPositiveInt(entry.flag), singleton: 1,
      qtyDropped: 0, qtyDestroyed: Math.max(1, toPositiveInt(entry.quantity) || 1), contents: [] });
  }
  for (const entry of Array.isArray(fit.charges) ? fit.charges : []) {
    const flags = Array.isArray(entry.flags) && entry.flags.length ? entry.flags : [0];
    for (const flag of flags) {
      items.push({ typeID: toPositiveInt(entry.typeID), flag: toPositiveInt(flag), singleton: 0,
        qtyDropped: 0, qtyDestroyed: Math.max(1, toPositiveInt(entry.quantity) || 1), contents: [] });
    }
  }
  for (const entry of Array.isArray(fit.drones) ? fit.drones : []) {
    items.push({ typeID: toPositiveInt(entry.typeID), flag: DRONE_BAY_FLAG, singleton: 0,
      qtyDropped: 0, qtyDestroyed: Math.max(1, toPositiveInt(entry.quantity) || 1), contents: [] });
  }
  return items.filter((item) => item.typeID);
}

/** An off-grid row in the shape a stored killmail has, plus the hints for names the row recorded. */
function recordOf(row) {
  const victim = row.victim || {};
  const attackers = Array.isArray(row.attackers) ? row.attackers : [];
  const index = Number.isInteger(row.finalBlowIndex) && row.finalBlowIndex >= 0 && row.finalBlowIndex < attackers.length
    ? row.finalBlowIndex : -1;
  const final = index >= 0 ? attackers[index] : null;
  const asAttacker = (attacker) => ({ characterID: toPositiveInt(attacker.characterID), corporationID: toPositiveInt(attacker.corporationID),
    factionID: toPositiveInt(attacker.factionID), shipTypeID: toPositiveInt(attacker.shipTypeID), damageDone: 0,
    weaponTypeID: 0, nameHint: attacker.name || null, kindHint: "lu" });
  return {
    victimCharacterID: toPositiveInt(victim.characterID), victimCorporationID: toPositiveInt(victim.corporationID),
    victimFactionID: toPositiveInt(victim.factionID), victimShipTypeID: toPositiveInt(victim.shipTypeID),
    victimNameHint: victim.name || null, victimKindHint: "lu", finalKindHint: "lu", victimCorporationNameHint: victim.corporationName || null,
    victimFactionNameHint: victim.factionName || null, victimDamageTaken: 0,
    solarSystemID: toPositiveInt(row.systemID), items: itemsOf(row), iskLost: 0,
    finalCharacterID: final ? toPositiveInt(final.characterID) : 0, finalCorporationID: final ? toPositiveInt(final.corporationID) : 0,
    finalFactionID: final ? toPositiveInt(final.factionID) : 0, finalShipTypeID: final ? toPositiveInt(final.shipTypeID) : 0,
    finalNameHint: final ? final.name || null : null, finalDamageDone: 0,
    attackers: attackers.filter((_attacker, position) => position !== index).map(asAttacker),
  };
}

/**
 * @param {object} deps
 * @param {() => object[]|null} deps.readRows  the recorded rows (read-only); throws or null when the runtime is not ready
 * @param {object} deps.killmailView  createKillmailView(...): fromRecord and nameOwner
 * @param {(typeID: number) => {typeName: string|null, basePrice: number}} deps.describeType
 * @param {(systemID: number) => {systemName: string|null, security: number|null}} deps.describeSystem
 * @param {number} [deps.retentionMs]
 */
function createOffgridKillView(deps, options = {}) {
  const scanMs = toPositiveInt(options.scanMs) || SCAN_MS;
  const retentionMs = toPositiveInt(deps.retentionMs) || 30 * 24 * 60 * 60 * 1_000;
  let cache = null;   // { atMs, available, reason, rows (newest first), byRef }
  const work = { scans: 0 };

  function read(nowMs = Date.now()) {
    if (cache && nowMs >= cache.atMs && nowMs - cache.atMs < scanMs) return cache;
    work.scans += 1;
    let rows = null;
    let reason = "";
    try { rows = typeof deps.readRows === "function" ? deps.readRows() : null; } catch (error) {
      reason = error && error.message === "LIVING_UNIVERSE_STARTUP_PENDING"
        ? "The Living Universe is still starting; try again in a moment." : `The off-grid kills could not be read: ${error.message}`;
    }
    if (!Array.isArray(rows)) {
      // Not remembered long: the runtime may simply not be ready yet.
      cache = { atMs: nowMs, available: false, reason: reason || "This server does not record off-grid kills.", rows: [], byRef: new Map() };
      return cache;
    }
    const listed = rows.filter(isPilotRow)
      .sort((left, right) => right.atMs - left.atMs || (left.killRef < right.killRef ? -1 : left.killRef > right.killRef ? 1 : 0));
    cache = { atMs: nowMs, available: true, reason: "", rows: listed, byRef: new Map(listed.map((row) => [row.killRef, row])) };
    return cache;
  }

  const priceOf = (() => {
    const known = new Map();
    return (typeID) => {
      if (!known.has(typeID)) {
        let value = 0;
        try {
          const type = deps.describeType(typeID) || {};
          value = Math.max(0, Number(type.basePrice) || 0) / Math.max(1, Math.trunc(Number(type.portionSize)) || 1);
        } catch (_error) { value = 0; }
        if (known.size > 2_000) known.clear();
        known.set(typeID, value);
      }
      return known.get(typeID);
    };
  })();

  /** The ship and its fit at base prices, without naming anybody. */
  function valueOf(row) {
    let isk = priceOf(toPositiveInt(row.victim && row.victim.shipTypeID));
    for (const item of itemsOf(row)) isk += priceOf(item.typeID) * item.qtyDestroyed;
    return isk;
  }

  const ownerFields = (owner) => ({ kind: owner.kind, name: owner.name, characterID: owner.characterID,
    corporationID: owner.corporationID, allianceID: owner.allianceID, corporationName: owner.corporationName,
    allianceName: owner.allianceName, factionName: owner.factionName, shipTypeID: owner.shipTypeID, shipName: owner.shipName });

  /** One list row (the answer's `rows[]`). */
  function shape(row) {
    const record = recordOf(row);
    const view = deps.killmailView;
    const victim = view.nameOwner({ characterID: record.victimCharacterID, corporationID: record.victimCorporationID,
      factionID: record.victimFactionID, shipTypeID: record.victimShipTypeID, nameHint: record.victimNameHint,
      corporationNameHint: record.victimCorporationNameHint, factionNameHint: record.victimFactionNameHint, kindHint: "lu" });
    const first = (row.attackers || [])[Number.isInteger(row.finalBlowIndex) ? row.finalBlowIndex : -1] || null;
    const final = first ? view.nameOwner({ characterID: first.characterID, corporationID: first.corporationID,
      factionID: first.factionID, shipTypeID: first.shipTypeID, nameHint: first.name, kindHint: "lu" }) : null;
    let system = {};
    try { system = deps.describeSystem(toPositiveInt(row.systemID)) || {}; } catch (_error) { system = {}; }
    return {
      kind: "offgrid", killID: null, ref: row.killRef, atMs: row.atMs, systemID: toPositiveInt(row.systemID),
      moonName: null, droppedISK: 0, virtual: true, luOnly: true,
      systemName: system.systemName || null, security: system.security === undefined ? null : system.security,
      victim: ownerFields(victim), iskLost: valueOf(row), iskEstimate: true,
      finalBlow: final ? ownerFields(final) : null,
      attackerCount: Math.max(toPositiveInt(row.attackerCount), (row.attackers || []).length),
      campaignName: row.campaignName || null,
    };
  }

  /** One off-grid kill, shaped like a grid killmail plus the fields that say what differs. */
  function detail(ref, { nowMs = Date.now() } = {}) {
    const found = read(nowMs);
    if (!found.available) return { available: false, reason: found.reason };
    const row = found.byRef.get(String(ref || ""));
    if (!row) return { available: false, reason: "There is no such off-grid kill (it may be past the 30 days kept, or not between pilots)." };
    const record = recordOf(row);
    const answer = deps.killmailView.fromRecord(record, { killID: null, atMs: row.atMs });
    if (answer.available !== true) return answer;
    const shown = (row.attackers || []).length;
    return {
      ...answer,
      source: "offgrid", killID: null, ref: row.killRef, campaignName: row.campaignName || null,
      victim: { ...answer.victim, damageTaken: 0 },
      values: { ...answer.values, estimate: true },
      attackers: answer.attackers.map((attacker) => ({ ...attacker, damageDone: null, damagePercent: null,
        weaponTypeID: null, weaponName: null, topDamage: false, securityStatus: null })),
      attackerCount: Math.max(toPositiveInt(row.attackerCount), shown), attackersShown: shown,
      trimmed: row.trimmed === true, noDamageRecord: true,
    };
  }

  /** The numbers for a list header. */
  function info(nowMs = Date.now()) {
    const found = read(nowMs);
    return { available: found.available, ...(found.available ? {} : { reason: found.reason }), retentionMs,
      oldestAtMs: found.rows.length ? found.rows[found.rows.length - 1].atMs : null };
  }

  return { read, shape, valueOf, detail, info, work };
}

module.exports = { createOffgridKillView, isPilotRow, itemsOf, recordOf, SCAN_MS };
