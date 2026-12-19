"use strict";

// b26 #532: one killmail, the way a killboard lays it out, and the rules the killmail tab shares.
//
// - Who is who (K1). A character ID in the living-universe range is an LU pilot; another
//   character ID is a player; no character is an NPC, named by its hull and faction. An LU pilot
//   that shot is recorded as `livingPilotCharacterID` on its attacker row (server-only, b26), so
//   kills from before b26 know their LU attackers only by hull. Names are looked up per call and
//   remembered in a bounded map, but a failed lookup is never remembered: the pilot directory or
//   the character table may simply not be ready yet.
// - Which kills the tab lists (owner, 16 Nov): the victim is a player or an LU pilot, and so is at
//   least one attacker. Rats, crews, structures and drones never qualify (they have no victim
//   character), and neither does a pilot killed only by rats.
// - The killmail (K2): the stored record, read with `getKillmailRecord`. Items are grouped by
//   their flag into slots and holds, each with dropped and destroyed quantity and value at base
//   price -- the same prices the record's `iskLost` was summed from, so the parts add up to it.
//   Attackers are listed by damage, with the final blow and the top damage marked.
//
// Cost: one record read and its names per request; nothing polls or scans. The player answer is
// cut down to a field list in killmailViewRoutes.js.

const SYNTHETIC_PILOT_ID_MIN = 2_120_000_000;
const SYNTHETIC_PILOT_ID_MAX = 2_129_999_999;
const LEGACY_SYNTHETIC_PILOT_ID_MIN = 2_140_000_001;
const LEGACY_SYNTHETIC_PILOT_ID_MAX = 2_140_005_000;
// Player characters sit above the NPC agents (3,0xx,xxx) and at or below 2,000,000,000.
const PLAYER_CHARACTER_ID_MIN = 90_000_000;
const PLAYER_CHARACTER_ID_MAX = 2_000_000_000;
const NAME_CACHE_LIMIT = 5_000;

const SLOT_LABELS = Object.freeze({ high: "High slots", med: "Mid slots", low: "Low slots", rig: "Rigs",
  subsystem: "Subsystems", service: "Service slots" });
const SLOT_ORDER = Object.freeze(["high", "med", "low", "rig", "subsystem", "service"]);
// Holds by flag, in the order a killboard lists them after the slots.
const HOLDS = Object.freeze([
  ["drones", "Drone bay", [87]],
  ["fighters", "Fighter bay", [158, 159, 160, 161, 162, 163]],
  ["cargo", "Cargo", [5]],
  ["fleet", "Fleet hangar", [155]],
  ["shiphangar", "Ship maintenance bay", [90]],
  ["implants", "Implants", [89]],
]);
const HOLD_BY_FLAG = new Map(HOLDS.flatMap(([key, label, flags]) => flags.map((flag) => [flag, { key, label }])));

const toPositiveInt = (value) => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};
const finite = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

/** "lu", "player" or "" for an owner with no character. */
function pilotKind(characterID) {
  const id = toPositiveInt(characterID);
  if (!id) return "";
  if ((id >= SYNTHETIC_PILOT_ID_MIN && id <= SYNTHETIC_PILOT_ID_MAX) ||
    (id >= LEGACY_SYNTHETIC_PILOT_ID_MIN && id <= LEGACY_SYNTHETIC_PILOT_ID_MAX)) return "lu";
  if (id >= PLAYER_CHARACTER_ID_MIN && id <= PLAYER_CHARACTER_ID_MAX) return "player";
  return "";
}

/** The pilot an attacker row stands for: its character, else the LU pilot flying its hull. */
function attackerPilotID(row) {
  return toPositiveInt(row && row.characterID) || toPositiveInt(row && row.livingPilotCharacterID);
}

/**
 * The owner rule for the killmail tab: a player or LU pilot died, and a player or LU pilot was
 * among the attackers. Works on a raw record and on a battleReports digest.
 */
function isPilotKill(record) {
  if (!record) return false;
  const victimID = toPositiveInt(record.victimCharacterID) ||
    toPositiveInt(record.victim && record.victim.characterID);
  if (!pilotKind(victimID)) return false;
  const rows = Array.isArray(record.attackers) ? [...record.attackers] : [];
  if (record.finalCharacterID || record.finalLivingPilotCharacterID) {
    rows.push({ characterID: record.finalCharacterID, livingPilotCharacterID: record.finalLivingPilotCharacterID });
  }
  return rows.some((row) => {
    const pilotID = attackerPilotID(row);
    return Boolean(pilotID) && pilotID !== victimID && Boolean(pilotKind(pilotID));
  });
}

/** The Killmails tab's list: pilot kills, and every loss of a real player (to rats too), not the rats they shoot. */
function isListedKill(record) {
  if (isPilotKill(record)) return true;
  if (!record) return false;
  const victimID = record.victimCharacterID || (record.victim && record.victim.characterID);
  return pilotKind(victimID) === "player";
}

function filetimeToMs(value) {
  try {
    return Number(BigInt(String(value || "0")) / 10_000n - 11_644_473_600_000n);
  } catch (_error) {
    return 0;
  }
}

/**
 * @param {object} deps
 * @param {(killID: number) => object|null} deps.getKillmailRecord
 * @param {(characterID: number) => string|null} deps.characterName  players and LU pilots, online or not
 * @param {(ownerID: number) => string|null} deps.ownerName           corporation, alliance or faction
 * @param {(corporationID: number) => number} [deps.corporationFaction] an NPC corporation's faction
 * @param {(typeID: number) => {typeName: string|null, basePrice: number}} deps.describeType
 * @param {(systemID: number) => {systemName: string|null, security: number|null}} deps.describeSystem
 * @param {(flag: number) => {family: string, position: number}|null} deps.placeFlag  fitted slot of a flag
 * @param {(hullTypeID: number, items: object[]) => object} [deps.slotCounts]  slots the hull has
 */
function createKillmailView(deps) {
  const names = new Map();

  function remember(key, compute) {
    if (names.has(key)) return names.get(key);
    let value = null;
    try { value = compute(); } catch (_error) { value = null; }
    // A miss is not remembered: the next request asks again (K1).
    if (value === null || value === undefined) return null;
    if (names.size >= NAME_CACHE_LIMIT) names.clear();
    names.set(key, value);
    return value;
  }

  const typeOf = (typeID) => (toPositiveInt(typeID)
    ? remember("t" + typeID, () => deps.describeType(toPositiveInt(typeID))) || {} : {});
  const ownerNameOf = (ownerID) => (toPositiveInt(ownerID)
    ? remember("o" + ownerID, () => deps.ownerName(toPositiveInt(ownerID))) : null);

  /**
   * One owner, named (K1): player and LU pilots by name wherever they are, an NPC by its hull
   * and faction. `kind` is "player", "lu" or "npc".
   */
  function nameOwner(owner = {}) {
    const pilotID = toPositiveInt(owner.characterID) || toPositiveInt(owner.livingPilotCharacterID);
    // `kindHint`: an off-grid row's pilots are LU pilots whatever their ID range.
    const kind = pilotKind(pilotID) || (pilotID && owner.kindHint) || "npc";
    const ship = typeOf(owner.shipTypeID);
    const shipName = ship.typeName || (owner.shipTypeID ? `Type ${owner.shipTypeID}` : null);
    let factionID = toPositiveInt(owner.factionID);
    if (!factionID && kind === "npc" && typeof deps.corporationFaction === "function" && owner.corporationID) {
      try { factionID = toPositiveInt(deps.corporationFaction(toPositiveInt(owner.corporationID))); } catch (_e) { factionID = 0; }
    }
    let name = null;
    if (pilotID && kind !== "npc") {
      // `nameHint`: the name an off-grid row recorded (a pilot retired since still has its name there).
      name = owner.nameHint || remember("p" + pilotID, () => deps.characterName(pilotID)) || `Character ${pilotID}`;
    }
    return {
      kind,
      characterID: kind === "npc" ? null : pilotID,
      name: name || (kind === "npc" ? (shipName || "NPC") : null),
      corporationID: toPositiveInt(owner.corporationID) || null,
      corporationName: ownerNameOf(owner.corporationID) || owner.corporationNameHint || null,
      allianceID: toPositiveInt(owner.allianceID) || null,
      allianceName: ownerNameOf(owner.allianceID),
      factionID: factionID || null,
      factionName: ownerNameOf(factionID) || owner.factionNameHint || null,
      shipTypeID: toPositiveInt(owner.shipTypeID) || null,
      shipName,
    };
  }

  function itemRow(item, depth = 0) {
    const typeID = toPositiveInt(item.typeID);
    const type = typeOf(typeID);
    // Base price is per portion (ore and ammunition come in portions of 100 or more): a unit is a share of it.
    const unit = Math.max(0, finite(type.basePrice)) / Math.max(1, Math.trunc(finite(type.portionSize)) || 1);
    const dropped = Math.max(0, Math.trunc(finite(item.qtyDropped)));
    const destroyed = Math.max(0, Math.trunc(finite(item.qtyDestroyed)));
    const contents = depth < 1 && Array.isArray(item.contents) ? item.contents.map((entry) => itemRow(entry, depth + 1)) : [];
    const row = { typeID, typeName: type.typeName || (typeID ? `Type ${typeID}` : null), flag: Math.trunc(finite(item.flag)),
      singleton: Math.trunc(finite(item.singleton)), qtyDropped: dropped, qtyDestroyed: destroyed,
      unitValue: unit, droppedValue: unit * dropped, destroyedValue: unit * destroyed, contents };
    for (const inner of contents) {
      row.droppedValue += inner.droppedValue;
      row.destroyedValue += inner.destroyedValue;
    }
    return row;
  }

  // Items into slots (by fitting flag) and holds; charges sit in their module's slot group.
  function groupItems(rows) {
    const slots = Object.fromEntries(SLOT_ORDER.map((family) => [family, []]));
    const holds = new Map();
    for (const row of rows) {
      let place = null;
      try { place = deps.placeFlag ? deps.placeFlag(row.flag) : null; } catch (_error) { place = null; }
      if (place && slots[place.family]) {
        slots[place.family].push({ ...row, position: toPositiveInt(place.position) });
        continue;
      }
      const hold = HOLD_BY_FLAG.get(row.flag) || { key: "other", label: "Other" };
      if (!holds.has(hold.key)) holds.set(hold.key, { key: hold.key, label: hold.label, items: [] });
      holds.get(hold.key).items.push(row);
    }
    const holdOrder = [...HOLDS.map(([key]) => key), "other"];
    return {
      slots: SLOT_ORDER.filter((family) => slots[family].length)
        .map((family) => ({ key: family, label: SLOT_LABELS[family],
          items: slots[family].sort((left, right) => left.position - right.position) })),
      holds: holdOrder.filter((key) => holds.has(key)).map((key) => holds.get(key)),
    };
  }

  // The ring app/fitting.js draws: one module per slot (a charge in the same flag rides on it).
  function ringShip(shipTypeID, shipName, slotGroups, counts) {
    const slots = {};
    const emptySlots = {};
    for (const family of SLOT_ORDER) {
      const group = slotGroups.find((entry) => entry.key === family);
      const byFlag = new Map();
      for (const item of group ? group.items : []) {
        const current = byFlag.get(item.flag);
        const isModule = item.singleton === 1 || item.qtyDropped + item.qtyDestroyed === 1;
        if (!current) byFlag.set(item.flag, { module: isModule ? item : null, charge: isModule ? null : item });
        else if (isModule && !current.module) current.module = item;
        else if (!current.charge) current.charge = item;
      }
      slots[family] = [...byFlag.values()].filter((entry) => entry.module || entry.charge).map(({ module, charge }) => {
        const main = module || charge;
        return { typeID: main.typeID, typeName: main.typeName, online: true,
          lost: main.qtyDestroyed > 0, dropped: main.qtyDropped > 0,
          chargeTypeID: module && charge ? charge.typeID : null, chargeName: module && charge ? charge.typeName : null,
          chargeQuantity: module && charge ? charge.qtyDropped + charge.qtyDestroyed : 0 };
      });
      emptySlots[family] = Math.max(0, toPositiveInt(counts && counts[family]) - slots[family].length);
    }
    return { typeID: shipTypeID, typeName: shipName, slots, emptySlots };
  }

  function attackersOf(record) {
    const rows = [];
    const finalOwner = {
      characterID: record.finalCharacterID, livingPilotCharacterID: record.finalLivingPilotCharacterID,
      corporationID: record.finalCorporationID, allianceID: record.finalAllianceID, factionID: record.finalFactionID,
      shipTypeID: record.finalShipTypeID, nameHint: record.finalNameHint, kindHint: record.finalKindHint,
      corporationNameHint: record.finalCorporationNameHint, factionNameHint: record.finalFactionNameHint,
    };
    const hasFinal = Object.values(finalOwner).some((value) => toPositiveInt(value));
    if (hasFinal) {
      rows.push({ owner: finalOwner, weaponTypeID: toPositiveInt(record.finalWeaponTypeID),
        damageDone: Math.max(0, finite(record.finalDamageDone)), finalBlow: true,
        securityStatus: record.finalSecurityStatus ?? null });
    }
    for (const attacker of Array.isArray(record.attackers) ? record.attackers : []) {
      rows.push({ owner: attacker, weaponTypeID: toPositiveInt(attacker.weaponTypeID),
        damageDone: Math.max(0, finite(attacker.damageDone)), finalBlow: false,
        securityStatus: attacker.securityStatus ?? null });
    }
    const total = rows.reduce((sum, row) => sum + row.damageDone, 0) || Math.max(0, finite(record.victimDamageTaken));
    const top = rows.reduce((best, row) => Math.max(best, row.damageDone), 0);
    let topMarked = false;
    return rows
      .map((row, index) => ({ row, index }))
      .sort((left, right) => right.row.damageDone - left.row.damageDone || left.index - right.index)
      .map(({ row }) => {
        const weapon = typeOf(row.weaponTypeID);
        const topDamage = !topMarked && top > 0 && row.damageDone === top;
        if (topDamage) topMarked = true;
        return { ...nameOwner(row.owner), weaponTypeID: row.weaponTypeID || null,
          weaponName: weapon.typeName || (row.weaponTypeID ? `Type ${row.weaponTypeID}` : null),
          damageDone: row.damageDone, damagePercent: total > 0 ? (row.damageDone / total) * 100 : 0,
          finalBlow: row.finalBlow, topDamage,
          securityStatus: row.securityStatus === null ? null : finite(row.securityStatus) };
      });
  }

  /**
   * One killmail. `{ available: false, reason }` when it does not exist, or, with `pilotOnly`,
   * when it is not a kill the killmail tab lists.
   */
  function detail(killID, { pilotOnly = false } = {}) {
    const id = toPositiveInt(killID);
    if (!id) return { available: false, reason: "No killmail was named." };
    if (typeof deps.getKillmailRecord !== "function") {
      return { available: false, reason: "This server has no killmail reader; restart it on a current build." };
    }
    let record = null;
    try { record = deps.getKillmailRecord(id); } catch (error) {
      return { available: false, reason: `The killmail could not be read: ${error.message}` };
    }
    if (!record) return { available: false, reason: "There is no such killmail." };
    return fromRecord(record, { pilotOnly, killID: id });
  }

  /**
   * The same answer from a record in the killmail shape (an off-grid row converted by
   * offgridKillView.js). `atMs` replaces the record's FILETIME; `killID` may be null.
   */
  function fromRecord(record, { pilotOnly = false, killID = null, atMs = null } = {}) {
    const id = killID;
    if (pilotOnly && !isListedKill(record)) {
      return { available: false, reason: "This killmail is not between players or LU pilots." };
    }
    const victim = nameOwner({ characterID: record.victimCharacterID, corporationID: record.victimCorporationID,
      allianceID: record.victimAllianceID, factionID: record.victimFactionID, shipTypeID: record.victimShipTypeID,
      nameHint: record.victimNameHint, kindHint: record.victimKindHint, corporationNameHint: record.victimCorporationNameHint,
      factionNameHint: record.victimFactionNameHint });
    const system = (deps.describeSystem && deps.describeSystem(toPositiveInt(record.solarSystemID))) || {};
    const items = (Array.isArray(record.items) ? record.items : []).map((item) => itemRow(item));
    const grouped = groupItems(items);
    const hullValue = Math.max(0, finite(typeOf(record.victimShipTypeID).basePrice));
    const droppedISK = items.reduce((sum, row) => sum + row.droppedValue, 0);
    const destroyedISK = hullValue + items.reduce((sum, row) => sum + row.destroyedValue, 0);
    let counts = {};
    try {
      counts = deps.slotCounts ? deps.slotCounts(toPositiveInt(record.victimShipTypeID),
        (record.items || []).map((item) => ({ typeID: item.typeID, flagID: item.flag }))) || {} : {};
    } catch (_error) { counts = {}; }
    const attackers = attackersOf(record);
    return {
      available: true,
      killID: id,
      atMs: atMs === null ? filetimeToMs(record.killTime) : atMs,
      systemID: toPositiveInt(record.solarSystemID) || null,
      systemName: system.systemName || null,
      security: system.security === undefined ? null : system.security,
      victim: { ...victim, damageTaken: Math.max(0, finite(record.victimDamageTaken)) },
      values: { hull: hullValue, dropped: droppedISK, destroyed: destroyedISK, total: droppedISK + destroyedISK,
        recordedTotal: Math.max(0, finite(record.iskLost)) },
      fitting: ringShip(toPositiveInt(record.victimShipTypeID) || null, victim.shipName, grouped.slots, counts),
      slots: grouped.slots,
      holds: grouped.holds,
      attackers,
      attackerCount: attackers.length,
      pilotKill: isPilotKill(record),
    };
  }

  return { detail, fromRecord, nameOwner, names };
}

module.exports = { createKillmailView, isListedKill, isPilotKill, pilotKind, attackerPilotID, HOLDS, SLOT_ORDER };
