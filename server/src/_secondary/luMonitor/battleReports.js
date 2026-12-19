/**
 * Battle reports: who fought whom, where, and what each side lost.
 *
 * Nothing here is written anywhere. A battle is a reading of two records the
 * server already keeps:
 *
 * - **On grid**, the killmail table. Every hull destroyed on a real grid writes
 *   one, NPC victims included, and the table is never pruned, so these reports
 *   survive a restart. Kills in one system with no gap longer than `gapMs`
 *   between them are one battle. Each killmail carries the victim's value and
 *   damage taken and every attacker's damage done, which is the whole report.
 * - **Off grid**, the Living Universe loss log's `conflict` rows, one battle per
 *   encounter. The scheduler resolved these without hulls, so there is no
 *   damage and no fit, only the hull that died; their value is the hull's base
 *   price and the report says so. The log keeps 500 losses for 30 days.
 *
 * Sides are not recorded by either source. They are read off who shot whom:
 * an owner (alliance, else corporation, else faction) that shot another is on
 * the other side from it. `assignSides` is the rule, and the panel can move a
 * group across without asking the server again, because every total here is a
 * sum over groups.
 *
 * Cost: `listKillmailsSince` walks only records newer than the last scan (less a
 * short overlap for late commits), and at most once per `scanMs`, and only when
 * a route asks. The digests are this process's, bounded by `retentionMs` and
 * `maxKills`, and replaced in place as the scan moves forward.
 */

"use strict";

// b26 #532: who is a player or an LU pilot, and which kills the killmail tab lists.
const { isListedKill, isPilotKill, pilotKind } = require("./killmailView");

const FILETIME_EPOCH_OFFSET_MS = 11_644_473_600_000n;
const DEFAULT_GAP_MS = 10 * 60 * 1_000;
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_KILLS = 20_000;
const DEFAULT_SCAN_MS = 5_000;
// How far behind the newest kill already seen a scan starts again. A deferred
// killmail reserves its ID at the kill and commits later, so one can land
// below a record the last scan already passed.
const SCAN_OVERLAP_MS = 2 * 60 * 1_000;
const NAME_CACHE_LIMIT = 5_000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function toFinite(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function filetimeToMs(value) {
  try {
    return Number(BigInt(String(value || "0")) / 10_000n - FILETIME_EPOCH_OFFSET_MS);
  } catch (_error) {
    return 0;
  }
}

function msToFiletime(ms) {
  return String((BigInt(Math.max(0, Math.trunc(ms))) + FILETIME_EPOCH_OFFSET_MS) * 10_000n);
}

// ---------- on grid ----------

function ownerOf(source, prefix = "") {
  const pick = (field) => toPositiveInt(source && source[prefix ? prefix + field : field.charAt(0).toLowerCase() + field.slice(1)], 0);
  return {
    characterID: pick("CharacterID"),
    corporationID: pick("CorporationID"),
    allianceID: pick("AllianceID"),
    factionID: pick("FactionID"),
  };
}

/** [typeID, quantity] of everything that dropped, container contents included. */
function dropsOf(items, out = []) {
  for (const item of Array.isArray(items) ? items : []) {
    const quantity = Math.max(0, Math.trunc(toFinite(item && item.qtyDropped, 0)));
    if (quantity) out.push([toPositiveInt(item.typeID, 0), quantity]);
    dropsOf(item && item.contents, out);
  }
  return out;
}

/** One killmail record reduced to what a report reads. */
function digestKillmail(record) {
  const killID = toPositiveInt(record && record.killID, 0);
  if (!killID) return null;
  const attackers = [];
  const final = ownerOf(record, "final");
  const finalShipTypeID = toPositiveInt(record.finalShipTypeID, 0);
  if (final.characterID || final.corporationID || final.allianceID || final.factionID || finalShipTypeID) {
    attackers.push({
      ...final,
      shipTypeID: finalShipTypeID,
      damageDone: Math.max(0, toFinite(record.finalDamageDone, 0)),
      finalBlow: true,
      livingPilotCharacterID: toPositiveInt(record.finalLivingPilotCharacterID, 0),
    });
  }
  for (const attacker of Array.isArray(record.attackers) ? record.attackers : []) {
    attackers.push({
      ...ownerOf(attacker),
      shipTypeID: toPositiveInt(attacker && attacker.shipTypeID, 0),
      damageDone: Math.max(0, toFinite(attacker && attacker.damageDone, 0)),
      finalBlow: false,
      livingPilotCharacterID: toPositiveInt(attacker && attacker.livingPilotCharacterID, 0),
    });
  }
  return {
    killID,
    atMs: filetimeToMs(record.killTime),
    systemID: toPositiveInt(record.solarSystemID, 0),
    moonID: toPositiveInt(record.moonID, 0),
    drops: dropsOf(record.items),
    victim: {
      ...ownerOf(record, "victim"),
      shipTypeID: toPositiveInt(record.victimShipTypeID, 0),
      damageTaken: Math.max(0, toFinite(record.victimDamageTaken, 0)),
      iskLost: Math.max(0, toFinite(record.iskLost, 0)),
    },
    attackers,
    // The killmail tab's owner rule (killmailView.isPilotKill), decided once per kill.
    pilotKill: isPilotKill(record),
    listed: isListedKill(record),
  };
}

/** The owner a side is made of: alliance, else corporation, else faction. */
function groupKeyOf(owner) {
  if (owner.allianceID) return "a" + owner.allianceID;
  if (owner.corporationID) return "c" + owner.corporationID;
  if (owner.factionID) return "f" + owner.factionID;
  return "u";
}

/**
 * Kills in one system with no gap longer than `gapMs` are one battle. Its ID is
 * its first kill's, which a later kill cannot change: kills arrive in time
 * order, so a new one can only extend the newest battle in its system.
 */
function clusterKills(digests, gapMs = DEFAULT_GAP_MS) {
  const sorted = [...digests].sort((left, right) =>
    left.systemID - right.systemID || left.atMs - right.atMs || left.killID - right.killID);
  const battles = [];
  let current = null;
  for (const kill of sorted) {
    if (!current || current.systemID !== kill.systemID || kill.atMs - current.endMs > gapMs) {
      current = { battleID: "g" + kill.killID, kind: "grid", systemID: kill.systemID,
        startMs: kill.atMs, endMs: kill.atMs, kills: [] };
      battles.push(current);
    }
    current.kills.push(kill);
    current.endMs = kill.atMs;
  }
  return battles;
}

// ---------- sides ----------

/**
 * Two sides from who shot whom. `hostility` is `Map<key, Map<key, weight>>`,
 * symmetric; `weight` is each group's involvement. The most involved group
 * starts side 0; then, most entangled first, each group goes opposite whichever
 * side it has fought harder, and a group that fought neither joins the side it
 * fought alongside (`allied`), or side 0.
 */
function assignSides(keys, hostility, allied, weight) {
  const side = new Map();
  const remaining = [...keys].sort((left, right) => (weight.get(right) || 0) - (weight.get(left) || 0)
    || left.localeCompare(right));
  if (!remaining.length) return side;
  side.set(remaining.shift(), 0);
  const against = (key, target) => {
    let total = 0;
    for (const [other, count] of hostility.get(key) || []) {
      if (other !== key && side.get(other) === target) total += count;
    }
    return total;
  };
  const alongside = (key, target) => {
    let total = 0;
    for (const [other, count] of allied.get(key) || []) {
      if (other !== key && side.get(other) === target) total += count;
    }
    return total;
  };
  while (remaining.length) {
    let bestIndex = 0;
    let bestScore = -1;
    remaining.forEach((key, index) => {
      const score = against(key, 0) + against(key, 1);
      if (score > bestScore) { bestScore = score; bestIndex = index; }
    });
    const [key] = remaining.splice(bestIndex, 1);
    const fought0 = against(key, 0);
    const fought1 = against(key, 1);
    if (fought0 !== fought1) side.set(key, fought0 > fought1 ? 1 : 0);
    else {
      const with0 = alongside(key, 0);
      const with1 = alongside(key, 1);
      side.set(key, with1 > with0 ? 1 : 0);
    }
  }
  return side;
}

function bump(map, left, right, amount = 1) {
  if (left === right) return;
  for (const [from, to] of [[left, right], [right, left]]) {
    if (!map.has(from)) map.set(from, new Map());
    map.get(from).set(to, (map.get(from).get(to) || 0) + amount);
  }
}

// ---------- the report ----------

function emptyGroup(key, owner) {
  return {
    key,
    allianceID: key.startsWith("a") ? owner.allianceID : 0,
    corporationID: key.startsWith("c") ? owner.corporationID : 0,
    factionID: key.startsWith("f") ? owner.factionID : 0,
    shipsLost: 0,
    iskLost: 0,
    damageDone: 0,
    damageTaken: 0,
    finalBlows: 0,
    pilotKeys: new Set(),
  };
}

/**
 * Everything a grid battle's report needs, from its kills. Pilots are keyed by
 * character and hull; an attacker with no character (a sandbox hull) is folded
 * into one row per owner and hull, and a victim with none is its own row.
 */
function buildGridReport(battle) {
  const groups = new Map();
  const pilots = new Map();
  const hostility = new Map();
  const allied = new Map();
  const weight = new Map();
  let unsplitKills = 0;
  const group = (owner) => {
    const key = groupKeyOf(owner);
    if (!groups.has(key)) groups.set(key, emptyGroup(key, owner));
    return groups.get(key);
  };
  const pilot = (key, owner, shipTypeID, groupKey) => {
    if (!pilots.has(key)) {
      pilots.set(key, { key, group: groupKey, characterID: owner.characterID || 0, shipTypeID,
        lost: 0, iskLost: 0, damageTaken: 0, damageDone: 0, kills: 0, finalBlows: 0, anonymous: !owner.characterID });
    }
    return pilots.get(key);
  };
  for (const kill of battle.kills) {
    const victimGroup = group(kill.victim);
    victimGroup.shipsLost += 1;
    victimGroup.iskLost += kill.victim.iskLost;
    victimGroup.damageTaken += kill.victim.damageTaken;
    weight.set(victimGroup.key, (weight.get(victimGroup.key) || 0) + 1);
    const victimKey = kill.victim.characterID
      ? "p" + kill.victim.characterID + ":" + kill.victim.shipTypeID
      : "v" + kill.killID;
    const victimRow = pilot(victimKey, kill.victim, kill.victim.shipTypeID, victimGroup.key);
    victimRow.lost += 1;
    victimRow.iskLost += kill.victim.iskLost;
    victimRow.damageTaken += kill.victim.damageTaken;
    victimGroup.pilotKeys.add(victimKey);
    const attackerGroups = new Set();
    for (const attacker of kill.attackers) {
      const attackerGroup = group(attacker);
      attackerGroup.damageDone += attacker.damageDone;
      if (attacker.finalBlow) attackerGroup.finalBlows += 1;
      attackerGroups.add(attackerGroup.key);
      const key = attacker.characterID
        ? "p" + attacker.characterID + ":" + attacker.shipTypeID
        : "n" + attackerGroup.key + ":" + attacker.shipTypeID;
      const row = pilot(key, attacker, attacker.shipTypeID, attackerGroup.key);
      row.damageDone += attacker.damageDone;
      row.kills += 1;
      if (attacker.finalBlow) row.finalBlows += 1;
      attackerGroup.pilotKeys.add(key);
    }
    // A kill inside one group -- friendly fire, or hulls with no owner at all,
    // which is every sandbox duel -- says nothing about sides.
    if (attackerGroups.has(victimGroup.key)) unsplitKills += 1;
    for (const key of attackerGroups) {
      bump(hostility, key, victimGroup.key);
      weight.set(key, (weight.get(key) || 0) + 1);
      for (const other of attackerGroups) if (other < key) bump(allied, key, other);
    }
  }
  const side = assignSides(groups.keys(), hostility, allied, weight);
  return { groups, pilots, side, unsplitKills };
}

/**
 * Off-grid battles from the loss log's conflict rows, one per encounter. A
 * group is a name here, because an opponent is only ever named: the victim's
 * corporation (or faction), and the `opponentName` the runtime recorded.
 */
function buildOffgridBattles(lossRows, encountersByID, hullValue) {
  const byEncounter = new Map();
  for (const row of lossRows || []) {
    if (!row || row.cause !== "conflict" || !row.encounterID) continue;
    const id = String(row.encounterID);
    if (!byEncounter.has(id)) byEncounter.set(id, []);
    byEncounter.get(id).push(row);
  }
  const battles = [];
  for (const [encounterID, rows] of byEncounter) {
    const encounter = encountersByID.get(encounterID) || null;
    const groups = new Map();
    const pilots = new Map();
    const hostility = new Map();
    const weight = new Map();
    const group = (name, corporationID = 0) => {
      const key = "n:" + name;
      if (!groups.has(key)) {
        groups.set(key, { key, name, allianceID: 0, corporationID, factionID: 0, shipsLost: 0, iskLost: 0,
          damageDone: null, damageTaken: null, finalBlows: 0, pilotKeys: new Set() });
      }
      const found = groups.get(key);
      if (!found.corporationID && corporationID) found.corporationID = corporationID;
      return found;
    };
    let startMs = Infinity;
    let endMs = 0;
    let systemID = 0;
    let unsplitKills = 0;
    for (const row of rows) {
      const lostAtMs = toFinite(row.lostAtMs, 0);
      startMs = Math.min(startMs, lostAtMs);
      endMs = Math.max(endMs, lostAtMs);
      systemID = systemID || toPositiveInt(row.systemID, 0);
      const victim = group(String(row.corporationName || row.factionName || "Unknown"), toPositiveInt(row.corporationID, 0));
      const isk = hullValue(row.shipTypeID);
      victim.shipsLost += 1;
      victim.iskLost += isk;
      weight.set(victim.key, (weight.get(victim.key) || 0) + 1);
      const key = "l" + (row.actorID || pilots.size) + ":" + lostAtMs;
      pilots.set(key, { key, group: victim.key, characterID: toPositiveInt(row.pilotCharacterID, 0),
        actorID: row.actorID ? String(row.actorID) : null, name: row.pilotName || null,
        shipTypeID: toPositiveInt(row.shipTypeID, 0), shipName: row.shipName || null,
        lost: 1, iskLost: isk, damageTaken: null, damageDone: null, kills: 0, finalBlows: 0, anonymous: false });
      victim.pilotKeys.add(key);
      // The runtime names the opponent off the other side's flights, and can
      // name the victim's own corporation; that loss says nothing about sides.
      if (row.opponentName && "n:" + row.opponentName === victim.key) unsplitKills += 1;
      else if (row.opponentName) {
        const opponent = group(String(row.opponentName));
        bump(hostility, opponent.key, victim.key);
        weight.set(opponent.key, (weight.get(opponent.key) || 0) + 1);
      }
    }
    battles.push({
      battleID: "e" + encounterID,
      kind: "offgrid",
      encounterID,
      systemID: toPositiveInt(encounter && encounter.targetSystemID, 0) || systemID,
      startMs: toFinite(encounter && encounter.startsAtMs, 0) || startMs,
      endMs: toFinite(encounter && encounter.resolvedAtMs, 0) || endMs,
      encounterKind: (encounter && encounter.kind) || rows[0].encounterKind || null,
      battleClass: (encounter && encounter.battleClass) || null,
      campaignName: (encounter && encounter.campaignName) || rows[0].campaignName || null,
      plannedShipCount: toPositiveInt(encounter && encounter.plannedShipCount, 0),
      lossCount: rows.length,
      report: { groups, pilots, side: assignSides(groups.keys(), hostility, new Map(), weight), unsplitKills },
    });
  }
  return battles;
}

// ---------- the service ----------

/**
 * @param {object} deps
 * @param {(sinceFiletime: string, options: {limit: number}) => object[]} [deps.listKillmailsSince]
 * @param {() => {losses: object[]}|null} [deps.readLossLog]  the conflict losses
 * @param {() => {encounters: object[]}|null} [deps.readResolvedEncounters]
 * @param {(ownerID: number) => string|null} deps.ownerName   corporation, alliance, faction or NPC name
 * @param {(characterID: number) => {name: string, actorID: string|null}|null} deps.pilotName
 * @param {(typeID: number) => {typeName: string|null, basePrice: number}} deps.describeType
 * @param {(systemID: number) => {systemName: string|null, security: number|null}} deps.describeSystem
 */
function createBattleReports(deps, options = {}) {
  const gapMs = toPositiveInt(options.gapMs, DEFAULT_GAP_MS);
  const retentionMs = toPositiveInt(options.retentionMs, DEFAULT_RETENTION_MS);
  const maxKills = toPositiveInt(options.maxKills, DEFAULT_MAX_KILLS);
  const scanMs = toPositiveInt(options.scanMs, DEFAULT_SCAN_MS);

  const digests = new Map();          // killID -> digest; bounded below
  let digestsVersion = 0;             // bumped whenever a scan adds or prunes a digest
  let newestKillMs = 0;
  let scannedAtMs = 0;
  let gridBattles = null;             // rebuilt only when a scan added a kill
  let gridSource = { available: false, reason: "Not read yet." };
  let offgridBattles = [];
  let offgridSource = { available: false, reason: "Not read yet." };
  const reports = new Map();          // battleID -> { stamp, report }, for grid battles
  const names = new Map();

  // b26 #532 K1: a failed lookup is not remembered. A pilot asked about before the pilot
  // directory or the character table could answer used to stay nameless for the process's life.
  function remember(key, compute) {
    if (names.has(key)) return names.get(key);
    let value = null;
    try { value = compute(); } catch (_error) { value = null; }
    const miss = value === null || value === undefined || (key.charAt(0) === "p" && (!value.name || value.unnamed === true));
    if (miss) return value;
    if (names.size >= NAME_CACHE_LIMIT) names.clear();
    names.set(key, value);
    return value;
  }

  function scanKillmails(nowMs) {
    if (typeof deps.listKillmailsSince !== "function") {
      gridSource = { available: false, reason: "This server has no killmail reader; restart it on a current build." };
      return false;
    }
    const floorMs = nowMs - retentionMs;
    const sinceMs = newestKillMs ? Math.max(floorMs, newestKillMs - SCAN_OVERLAP_MS) : floorMs;
    let records;
    try {
      records = deps.listKillmailsSince(msToFiletime(sinceMs), { limit: maxKills }) || [];
    } catch (error) {
      gridSource = { available: false, reason: `The killmails could not be read: ${error.message}` };
      return false;
    }
    let added = false;
    for (const record of records) {
      const killID = toPositiveInt(record && record.killID, 0);
      if (!killID || digests.has(killID)) continue;
      const digest = digestKillmail(record);
      if (!digest || !digest.systemID) continue;
      digests.set(killID, digest);
      newestKillMs = Math.max(newestKillMs, digest.atMs);
      added = true;
    }
    let pruned = false;
    for (const [killID, digest] of digests) {
      if (digest.atMs < floorMs) { digests.delete(killID); pruned = true; }
    }
    if (digests.size > maxKills) {
      const oldest = [...digests.values()].sort((left, right) => left.atMs - right.atMs)
        .slice(0, digests.size - maxKills);
      for (const digest of oldest) digests.delete(digest.killID);
      pruned = true;
    }
    gridSource = { available: true, reason: "" };
    if (added || pruned) digestsVersion += 1;
    return added || pruned;
  }

  function readOffgrid() {
    if (typeof deps.readLossLog !== "function") {
      offgridSource = { available: false, reason: "The Living Universe loss log is not in this server." };
      offgridBattles = [];
      return;
    }
    let log;
    try { log = deps.readLossLog(); } catch (error) { log = { error: error.message }; }
    if (!log || log.error) {
      offgridSource = { available: false,
        reason: log && log.error ? `The loss log could not be read: ${log.error}` : "The loss log is not reporting." };
      offgridBattles = [];
      return;
    }
    const encountersByID = new Map();
    try {
      const resolved = typeof deps.readResolvedEncounters === "function" ? deps.readResolvedEncounters() : null;
      for (const encounter of (resolved && resolved.encounters) || []) {
        encountersByID.set(String(encounter.encounterID), encounter);
      }
    } catch (_error) { /* the losses still make a battle without the encounter's own record */ }
    offgridBattles = buildOffgridBattles(log.losses || [], encountersByID,
      (typeID) => Math.max(0, toFinite((deps.describeType(typeID) || {}).basePrice, 0)));
    offgridSource = { available: true, reason: "" };
  }

  function refresh(nowMs) {
    if (gridBattles && nowMs - scannedAtMs < scanMs) return;
    scannedAtMs = nowMs;
    if (scanKillmails(nowMs) || !gridBattles) {
      gridBattles = clusterKills(digests.values(), gapMs);
    }
    readOffgrid();
  }

  function gridReport(battle) {
    const stamp = battle.kills.length + ":" + battle.endMs;
    const cached = reports.get(battle.battleID);
    if (cached && cached.stamp === stamp) return cached.report;
    const report = buildGridReport(battle);
    reports.set(battle.battleID, { stamp, report });
    if (reports.size > 200) reports.delete(reports.keys().next().value);
    return report;
  }

  function groupName(group) {
    if (group.name) return group.name;
    const ownerID = group.allianceID || group.corporationID || group.factionID;
    if (!ownerID) return "Unaffiliated";
    return remember("o" + ownerID, () => deps.ownerName(ownerID)) ||
      (group.allianceID ? "Alliance " : group.corporationID ? "Corporation " : "Faction ") + ownerID;
  }

  function sideTotals(report, which) {
    const totals = { side: which, groups: [], shipsLost: 0, iskLost: 0, damageDone: 0, pilots: 0 };
    let damageKnown = true;
    for (const group of report.groups.values()) {
      if ((report.side.get(group.key) || 0) !== which) continue;
      totals.groups.push(group.key);
      totals.shipsLost += group.shipsLost;
      totals.iskLost += group.iskLost;
      if (group.damageDone === null) damageKnown = false; else totals.damageDone += group.damageDone;
      totals.pilots += group.pilotKeys.size;
    }
    if (!damageKnown) totals.damageDone = null;
    return totals;
  }

  function summarize(battle) {
    const report = battle.kind === "grid" ? gridReport(battle) : battle.report;
    const system = deps.describeSystem(battle.systemID) || {};
    const sides = [0, 1].map((which) => sideTotals(report, which));
    const totalIsk = sides[0].iskLost + sides[1].iskLost;
    for (const [index, side] of sides.entries()) {
      side.efficiency = totalIsk > 0 ? sides[1 - index].iskLost / totalIsk : null;
      side.names = side.groups
        .map((key) => report.groups.get(key))
        .sort((left, right) => right.pilotKeys.size - left.pilotKeys.size || right.shipsLost - left.shipsLost)
        .slice(0, 3)
        .map(groupName);
    }
    return {
      battleID: battle.battleID,
      kind: battle.kind,
      systemID: battle.systemID,
      systemName: system.systemName || null,
      security: system.security === undefined ? null : system.security,
      startMs: battle.startMs,
      endMs: battle.endMs,
      shipsLost: sides[0].shipsLost + sides[1].shipsLost,
      iskLost: totalIsk,
      pilotCount: sides[0].pilots + sides[1].pilots,
      // Grid values are the killmail's (hull and fit); off-grid values are the
      // hull's base price, because nothing else about those ships exists.
      valueBasis: battle.kind === "grid" ? "killmail" : "hull",
      damageKnown: battle.kind === "grid",
      unsplitKills: report.unsplitKills || 0,
      encounterID: battle.encounterID || null,
      encounterKind: battle.encounterKind || null,
      battleClass: battle.battleClass || null,
      campaignName: battle.campaignName || null,
      sides,
    };
  }

  function sourcesAnswer() {
    return {
      grid: { ...gridSource, kept: digests.size, retentionMs, maxKills, gapMs },
      offgrid: { ...offgridSource },
    };
  }

  function listBattles(request = {}) {
    const nowMs = toPositiveInt(request.nowMs, Date.now());
    refresh(nowMs);
    const limit = Math.max(1, Math.min(500, toPositiveInt(request.limit, 100)));
    const minLosses = Math.max(1, toPositiveInt(request.minLosses, 1));
    const kind = request.kind === "grid" || request.kind === "offgrid" ? request.kind : "";
    const all = [
      ...(!kind || kind === "grid" ? gridBattles || [] : []),
      ...(!kind || kind === "offgrid" ? offgridBattles : []),
    ].filter((battle) => (battle.kind === "grid" ? battle.kills.length : battle.lossCount) >= minLosses)
      .sort((left, right) => right.endMs - left.endMs || left.battleID.localeCompare(right.battleID));
    return {
      available: gridSource.available || offgridSource.available,
      serverTime: nowMs,
      total: all.length,
      battles: all.slice(0, limit).map(summarize),
      sources: sourcesAnswer(),
    };
  }

  function getBattle(battleID, request = {}) {
    const nowMs = toPositiveInt(request.nowMs, Date.now());
    refresh(nowMs);
    const id = String(battleID || "");
    const battle = (id.startsWith("g") ? gridBattles || [] : offgridBattles).find((entry) => entry.battleID === id);
    if (!battle) {
      return { available: false, serverTime: nowMs, battleID: id, sources: sourcesAnswer(),
        reason: id.startsWith("g")
          ? "No battle with that ID is kept: its kills are older than the retention window, or it never happened."
          : "No off-grid battle with that ID is in the loss log, which keeps 500 losses for 30 days." };
    }
    const report = battle.kind === "grid" ? gridReport(battle) : battle.report;
    const groups = [...report.groups.values()].map((group) => ({
      key: group.key,
      name: groupName(group),
      allianceID: group.allianceID || null,
      corporationID: group.corporationID || null,
      factionID: group.factionID || null,
      side: report.side.get(group.key) || 0,
      shipsLost: group.shipsLost,
      iskLost: group.iskLost,
      damageDone: group.damageDone,
      damageTaken: group.damageTaken,
      finalBlows: group.finalBlows,
      pilots: group.pilotKeys.size,
    }));
    const pilots = [...report.pilots.values()].map((row) => {
      const known = row.characterID
        ? remember("p" + row.characterID, () => deps.pilotName(row.characterID))
        : null;
      const type = remember("t" + row.shipTypeID, () => deps.describeType(row.shipTypeID)) || {};
      return {
        key: row.key,
        group: row.group,
        characterID: row.characterID || null,
        actorID: row.actorID || (known && known.actorID) || null,
        name: row.name || (known && known.name) || null,
        anonymous: row.anonymous,
        shipTypeID: row.shipTypeID || null,
        shipName: row.shipName || type.typeName || (row.shipTypeID ? `Type ${row.shipTypeID}` : null),
        lost: row.lost,
        iskLost: row.iskLost,
        damageTaken: row.damageTaken,
        damageDone: row.damageDone,
        kills: row.kills,
        finalBlows: row.finalBlows,
      };
    });
    return { available: true, serverTime: nowMs, battle: { ...summarize(battle), groups, pilots },
      sources: sourcesAnswer() };
  }

  // ---- the player Monitor's killmail list (b23 O6) ----
  // A plain list of the grid killmails already digested above, newest first, one page at a time.
  // It shares the digest map and its bound, scans at most once per `scanMs` (the same incremental
  // scan the battles use), and does no side inference and reads no loss log. The newest-first
  // order is rebuilt only when a scan added or pruned a kill.
  let killsScannedAtMs = 0;
  let killsSorted = null;
  let killsSortedVersion = -1;
  const killWork = { scans: 0, sorts: 0 };
  const KILLS_PAGE_SIZE = 50;

  // b26 #532 K1: an LU pilot that shot is named through its server-only livingPilotCharacterID;
  // a player who is offline is named by the bridge's pilotName (character table); an owner with
  // no pilot is an NPC, named by its hull and faction.
  function ownerLabel(owner) {
    const corporationName = owner.corporationID
      ? remember("o" + owner.corporationID, () => deps.ownerName(owner.corporationID)) : null;
    const allianceName = owner.allianceID
      ? remember("o" + owner.allianceID, () => deps.ownerName(owner.allianceID)) : null;
    const factionName = owner.factionID
      ? remember("o" + owner.factionID, () => deps.ownerName(owner.factionID)) : null;
    const pilotID = owner.characterID || owner.livingPilotCharacterID || 0;
    const known = pilotID ? remember("p" + pilotID, () => deps.pilotName(pilotID)) : null;
    const type = owner.shipTypeID
      ? remember("t" + owner.shipTypeID, () => deps.describeType(owner.shipTypeID)) || {} : {};
    const shipName = type.typeName || (owner.shipTypeID ? `Type ${owner.shipTypeID}` : null);
    const kind = pilotKind(pilotID) || "npc";
    return {
      kind,
      name: (known && known.name) || (kind === "npc" ? shipName || "NPC" : `Character ${pilotID}`),
      characterID: kind === "npc" ? null : pilotID,
      corporationID: owner.corporationID || null,
      allianceID: owner.allianceID || null,
      corporationName,
      allianceName,
      factionName,
      shipTypeID: owner.shipTypeID || null,
      shipName,
    };
  }

  const TOP_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
  const TOP_COUNT = 6;
  // What each column sorts by; "time" is the merged order itself and needs no row built.
  const SORT_KEYS = {
    ship: (row) => row.victim.shipName, value: (row) => row.iskLost, location: (row) => row.systemName,
    victim: (row) => row.victim.name, final: (row) => row.finalBlow && row.finalBlow.name,
    luvlu: (row) => (row.luOnly ? 1 : 0), virtual: (row) => (row.virtual ? 1 : 0),
  };
  const shapedRows = new WeakMap(); // kill entry -> its row, once every name is known
  let topCache = null;

  function gridRow(digest) {
    const system = deps.describeSystem(digest.systemID) || {};
    const final = digest.attackers.find((attacker) => attacker.finalBlow) || null;
    let moonName = null;
    if (digest.moonID && deps.describeCelestial) {
      try { moonName = deps.describeCelestial(digest.moonID); } catch (_error) { moonName = null; }
    }
    let droppedISK = 0;
    for (const [typeID, quantity] of digest.drops) {
      const type = remember("t" + typeID, () => deps.describeType(typeID)) || {};
      // Base price is per portion (ore, ammunition come in portions of 100 or more): a unit is a share of it.
      droppedISK += Math.max(0, toFinite(type.basePrice, 0)) / Math.max(1, Math.trunc(toFinite(type.portionSize, 1)) || 1) * quantity;
    }
    return {
      kind: "grid",
      killID: digest.killID,
      ref: null,
      atMs: digest.atMs,
      systemID: digest.systemID,
      systemName: system.systemName || null,
      security: system.security === undefined ? null : system.security,
      moonName,
      victim: ownerLabel(digest.victim),
      iskLost: digest.victim.iskLost,
      droppedISK,
      iskEstimate: false,
      finalBlow: final ? ownerLabel(final) : null,
      attackerCount: digest.attackers.length,
      virtual: false,
      // "LU vs LU": no player on either side.
      luOnly: [digest.victim, ...digest.attackers]
        .every((owner) => pilotKind(owner.characterID || owner.livingPilotCharacterID) !== "player"),
    };
  }

  function rowOf({ entry, offgrid: isOffgrid }) {
    let row = shapedRows.get(entry);
    if (row) return row;
    row = isOffgrid ? deps.offgridKills.shape(entry) : gridRow(entry);
    if (!/^Character \d+$/.test(String(row.victim && row.victim.name))) shapedRows.set(entry, row);
    return row;
  }

  function matches(row, words) {
    const final = row.finalBlow || {};
    const hay = [row.systemName, row.victim.name, row.victim.shipName, row.victim.corporationName, row.victim.allianceName,
      final.name, final.shipName, final.corporationName, final.allianceName].filter(Boolean).join(" ").toLowerCase();
    return words.every((word) => hay.includes(word));
  }

  /** The six dearest kills of the last seven days, rebuilt only when the kills change. */
  function topKills(nowMs, offgrid) {
    const stamp = digestsVersion + ":" + offgrid.rows.length + ":" + Math.floor(nowMs / 60_000);
    if (topCache && topCache.stamp === stamp && topCache.offRows === offgrid.rows) return topCache.rows;
    const since = nowMs - TOP_WINDOW_MS;
    const best = [];
    for (const entry of killsSorted) {
      if (entry.atMs >= since) best.push({ entry, offgrid: false, value: entry.victim.iskLost });
    }
    for (const entry of offgrid.rows) {
      if (entry.atMs >= since) best.push({ entry, offgrid: true, value: deps.offgridKills.valueOf(entry) });
    }
    best.sort((left, right) => right.value - left.value || right.entry.atMs - left.entry.atMs);
    const rows = best.slice(0, TOP_COUNT).map(rowOf);
    topCache = { stamp, offRows: offgrid.rows, rows };
    return rows;
  }

  function listKills(request = {}) {
    const nowMs = toPositiveInt(request.nowMs, Date.now());
    if (!killsSorted || nowMs - killsScannedAtMs >= scanMs) {
      killsScannedAtMs = nowMs;
      killWork.scans += 1;
      if (scanKillmails(nowMs)) gridBattles = null; // the battles re-cluster on their next read
    }
    // A battles read may have scanned in between, so the order follows the map's version, not
    // only this list's own scan.
    if (!killsSorted || killsSortedVersion !== digestsVersion) {
      killWork.sorts += 1;
      killsSortedVersion = digestsVersion;
      // Owner, 16 Nov (#532): only kills between players and LU pilots, never rats.
      killsSorted = [...digests.values()]
        .filter((digest) => digest.listed)
        .sort((left, right) => right.atMs - left.atMs || right.killID - left.killID);
    }
    // Monitor UI v1: grid and off-grid kills, merged by time. `kind` narrows to one of them.
    const kind = request.kind === "grid" || request.kind === "offgrid" ? request.kind : "all";
    const offgrid = deps.offgridKills ? deps.offgridKills.read(nowMs) : { available: false, reason: "", rows: [] };
    const gridList = kind === "offgrid" ? [] : killsSorted;
    const offList = kind === "grid" ? [] : offgrid.rows;
    const sort = SORT_KEYS[request.sort] ? request.sort : "time";
    const ascending = request.dir === "asc";
    const words = String(request.q || "").slice(0, 80).toLowerCase().split(/\s+/).filter(Boolean);
    // Newest first with no search is the usual read, and builds only the page it shows. Sorting by
    // another column or searching has to build every row (each one once, then kept).
    let listed = null;
    if (words.length || sort !== "time" || ascending) {
      listed = [...gridList.map((entry) => ({ entry, offgrid: false })), ...offList.map((entry) => ({ entry, offgrid: true }))]
        .sort((left, right) => right.entry.atMs - left.entry.atMs);
      if (words.length) listed = listed.filter((item) => matches(rowOf(item), words));
      if (sort === "time") {
        if (ascending) listed.reverse();
      } else {
        const key = SORT_KEYS[sort];
        const way = ascending ? 1 : -1;
        const keyed = listed.map((item) => ({ item, key: key(rowOf(item)) ?? "" }));
        keyed.sort((left, right) => way * (typeof left.key === "number" && typeof right.key === "number"
          ? left.key - right.key : String(left.key).localeCompare(String(right.key))));
        listed = keyed.map(({ item }) => item);
      }
    }
    const total = listed ? listed.length : gridList.length + offList.length;
    const pages = Math.max(1, Math.ceil(total / KILLS_PAGE_SIZE));
    const page = Math.min(pages - 1, Math.max(0, Math.trunc(Number(request.page)) || 0));
    // Both lists are newest first, so the page is found by walking them together to its end
    // (at most pages x 50 steps); a tie lists the grid kill first.
    const start = page * KILLS_PAGE_SIZE;
    const end = Math.min(total, start + KILLS_PAGE_SIZE);
    const picked = listed ? listed.slice(start, end) : [];
    for (let step = 0, gridAt = 0, offAt = 0; !listed && step < end; step += 1) {
      const takeGrid = offAt >= offList.length || (gridAt < gridList.length && gridList[gridAt].atMs >= offList[offAt].atMs);
      const entry = takeGrid ? gridList[gridAt++] : offList[offAt++];
      if (step >= start) picked.push({ entry, offgrid: !takeGrid });
    }
    const rows = picked.map(rowOf);
    return {
      available: kind === "offgrid" ? offgrid.available === true : gridSource.available,
      reason: kind === "offgrid" ? (offgrid.available === true ? "" : offgrid.reason || "")
        : (gridSource.available ? "" : gridSource.reason),
      serverTime: nowMs,
      kind,
      total,
      page,
      pages,
      pageSize: KILLS_PAGE_SIZE,
      sort,
      dir: ascending ? "asc" : "desc",
      top: topKills(nowMs, offgrid),
      counts: { all: killsSorted.length + offgrid.rows.length, grid: killsSorted.length, offgrid: offgrid.rows.length },
      retentionMs,
      offgrid: deps.offgridKills ? deps.offgridKills.info(nowMs) : { available: false, retentionMs: 0, oldestAtMs: null },
      rows,
    };
  }

  return { listBattles, getBattle, listKills, killWork };
}

module.exports = {
  createBattleReports,
  __testing: {
    assignSides,
    buildGridReport,
    buildOffgridBattles,
    clusterKills,
    digestKillmail,
    filetimeToMs,
    groupKeyOf,
    msToFiletime,
    DEFAULT_GAP_MS,
    SCAN_OVERLAP_MS,
  },
};
