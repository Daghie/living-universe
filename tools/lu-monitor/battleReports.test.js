/**
 * Battle reports, the bridge's half, against stub seams.
 *
 *   npm --prefix server run test:panel
 *   node --test tools/lu-monitor/battleReports.test.js
 *
 * What a battle is (kills in one system with no ten-minute gap, or one off-grid
 * encounter), how sides are read off who shot whom, and what the scan costs:
 * a poll walks only the kills newer than the last scan, never the whole table.
 */

"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

process.env.EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "lumonitor-battles-")), "bridge.json",
);

const { createBattleReports, __testing: br } = require(path.join(
  __dirname, "..", "..", "server", "src", "_secondary", "luMonitor", "battleReports",
));
const service = require(path.join(__dirname, "..", "..", "server", "src", "_secondary", "luMonitor", "server"));

const NOW = Date.parse("2026-09-20T12:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// A killmail as killmailState stores one. `final` and `others` are owners:
// { characterID, corporationID, allianceID, factionID, shipTypeID, damageDone }.
function killmail(killID, atMs, systemID, victim, final, others = []) {
  return {
    killID,
    killTime: br.msToFiletime(atMs),
    solarSystemID: systemID,
    victimCharacterID: victim.characterID || null,
    victimCorporationID: victim.corporationID || null,
    victimAllianceID: victim.allianceID || null,
    victimFactionID: victim.factionID || null,
    victimShipTypeID: victim.shipTypeID || 587,
    victimDamageTaken: victim.damageTaken || 1000,
    iskLost: victim.iskLost === undefined ? 10_000_000 : victim.iskLost,
    finalCharacterID: final.characterID || null,
    finalCorporationID: final.corporationID || null,
    finalAllianceID: final.allianceID || null,
    finalFactionID: final.factionID || null,
    finalShipTypeID: final.shipTypeID || 588,
    finalDamageDone: final.damageDone || 600,
    attackers: others.map((owner) => ({
      characterID: owner.characterID || null,
      corporationID: owner.corporationID || null,
      allianceID: owner.allianceID || null,
      factionID: owner.factionID || null,
      shipTypeID: owner.shipTypeID || 588,
      damageDone: owner.damageDone || 400,
    })),
  };
}

const RED = (characterID, extra = {}) => ({ characterID, corporationID: 98000001, ...extra });
const BLUE = (characterID, extra = {}) => ({ characterID, corporationID: 98000002, ...extra });
const GREEN = (characterID, extra = {}) => ({ characterID, corporationID: 98000003, ...extra });

// Newest first, like recordsDesc, and it walks the way the real read does:
// stopping at the first record older than the bound. `walked` counts records
// visited, which is the cost the checklist asks a polled read to bound.
function killmailTable(records) {
  const table = {
    records: [...records].sort((left, right) => right.killID - left.killID),
    calls: [],
    walked: 0,
    listKillmailsSince(since, options = {}) {
      table.calls.push(since);
      const bound = BigInt(since);
      const out = [];
      for (const record of table.records) {
        table.walked += 1;
        if (BigInt(record.killTime) < bound) break;
        out.push(JSON.parse(JSON.stringify(record)));
        if (options.limit && out.length >= options.limit) break;
      }
      return out;
    },
  };
  return table;
}

function service_(table, extra = {}) {
  return createBattleReports({
    listKillmailsSince: table ? (since, options) => table.listKillmailsSince(since, options) : null,
    readLossLog: () => null,
    ownerName: (ownerID) => ({ 98000001: "Red Corp", 98000002: "Blue Corp", 98000003: "Green Corp" })[ownerID] || null,
    pilotName: (characterID) => ({ name: "Pilot " + characterID, actorID: characterID === 11 ? "actor-11" : null }),
    describeType: (typeID) => ({ typeName: "Hull " + typeID, basePrice: 1_000_000 }),
    describeSystem: (systemID) => ({ systemName: "System " + systemID, security: 0.4 }),
    ...extra,
  }, { scanMs: 5_000 });
}

test("kills in one system with no ten-minute gap are one battle, and a gap or a system starts another", () => {
  const digests = [
    killmail(1, NOW - 60 * MINUTE, 30000001, BLUE(21), RED(11)),
    killmail(2, NOW - 52 * MINUTE, 30000001, BLUE(22), RED(11)),
    killmail(3, NOW - 30 * MINUTE, 30000001, BLUE(23), RED(12)),   // 22 minutes later
    killmail(4, NOW - 51 * MINUTE, 30000002, RED(13), BLUE(24)),   // another system
  ].map(br.digestKillmail);
  const battles = br.clusterKills(digests);
  assert.deepEqual(battles.map((battle) => [battle.battleID, battle.kills.length]),
    [["g1", 2], ["g3", 1], ["g4", 1]]);
  assert.equal(battles[0].endMs - battles[0].startMs, 8 * MINUTE);
});

test("a killmail's final blow is an attacker, and its FILETIME is read as the kill's time", () => {
  const digest = br.digestKillmail(killmail(7, NOW, 30000001, BLUE(21), RED(11), [RED(12)]));
  assert.equal(digest.atMs, NOW);
  assert.deepEqual(digest.attackers.map((a) => [a.characterID, a.finalBlow]), [[11, true], [12, false]]);
  assert.equal(digest.victim.corporationID, 98000002);
});

test("sides come off who shot whom, and a group that only helped joins the side it helped", () => {
  const battle = br.clusterKills([
    killmail(1, NOW - 5 * MINUTE, 30000001, BLUE(21), RED(11), [GREEN(31)]),
    killmail(2, NOW - 4 * MINUTE, 30000001, BLUE(22), RED(11)),
    killmail(3, NOW - 3 * MINUTE, 30000001, RED(12), BLUE(23)),
  ].map(br.digestKillmail))[0];
  const report = br.buildGridReport(battle);
  const red = report.side.get("c98000001");
  assert.notEqual(report.side.get("c98000002"), red, "the two that fought are apart");
  assert.equal(report.side.get("c98000003"), red, "the one that only helped Red is with Red");
  assert.equal(report.unsplitKills, 0);
});

test("hulls with no owner are one group, and their kills are counted as saying nothing about sides", () => {
  const battle = br.clusterKills([
    killmail(1, NOW - 2 * MINUTE, 30000001, { shipTypeID: 638 }, { shipTypeID: 642 }, [{ shipTypeID: 642 }]),
    killmail(2, NOW - MINUTE, 30000001, { shipTypeID: 642 }, { shipTypeID: 638 }),
  ].map(br.digestKillmail))[0];
  const report = br.buildGridReport(battle);
  assert.deepEqual([...report.groups.keys()], ["u"]);
  assert.equal(report.unsplitKills, 2);
  const unnamed = [...report.pilots.values()].filter((row) => row.key.startsWith("n"));
  assert.equal(unnamed.length, 2, "attackers with no pilot fold into one row per hull type");
});

test("a report totals each side, names its pilots and gives each group's numbers for a move", () => {
  const table = killmailTable([
    killmail(1, NOW - 5 * MINUTE, 30000001, BLUE(21, { iskLost: 30_000_000, damageTaken: 5000 }),
      RED(11, { damageDone: 3000 }), [RED(12, { damageDone: 2000 })]),
    killmail(2, NOW - 4 * MINUTE, 30000001, RED(12, { iskLost: 10_000_000, shipTypeID: 588 }),
      BLUE(22, { damageDone: 900 })),
  ]);
  const reports = service_(table);
  const listed = reports.listBattles({ nowMs: NOW });
  assert.equal(listed.total, 1);
  const summary = listed.battles[0];
  assert.equal(summary.battleID, "g1");
  assert.equal(summary.systemName, "System 30000001");
  assert.equal(summary.shipsLost, 2);
  assert.equal(summary.iskLost, 40_000_000);
  const red = summary.sides.find((side) => side.names.includes("Red Corp"));
  const blue = summary.sides.find((side) => side.names.includes("Blue Corp"));
  assert.equal(red.iskLost, 10_000_000);
  assert.equal(blue.iskLost, 30_000_000);
  assert.equal(red.efficiency, 0.75);
  assert.equal(red.damageDone, 5000);

  const detail = reports.getBattle("g1", { nowMs: NOW });
  assert.equal(detail.available, true);
  const pilot11 = detail.battle.pilots.find((row) => row.characterID === 11);
  assert.equal(pilot11.name, "Pilot 11");
  assert.equal(pilot11.actorID, "actor-11", "a Living Universe pilot links to its actor");
  assert.equal(pilot11.finalBlows, 1);
  const pilot12 = detail.battle.pilots.find((row) => row.characterID === 12);
  assert.equal(pilot12.lost, 1, "a pilot who shot and then died is one row");
  assert.equal(pilot12.damageDone, 2000);
  assert.equal(pilot12.shipName, "Hull 588");
  const groups = Object.fromEntries(detail.battle.groups.map((group) => [group.name, group]));
  assert.equal(groups["Red Corp"].shipsLost + groups["Blue Corp"].shipsLost, 2);

  assert.equal(reports.getBattle("g999", { nowMs: NOW }).available, false);
});

test("a poll inside the window reads nothing, and a later one walks only the newest kills", () => {
  const old = [];
  for (let index = 1; index <= 3000; index += 1) {
    old.push(killmail(index, NOW - 5 * DAY + index * MINUTE, 30000009, BLUE(21), RED(11)));
  }
  const table = killmailTable(old);
  const reports = service_(table);
  reports.listBattles({ nowMs: NOW });
  assert.equal(table.calls.length, 1);
  const firstWalk = table.walked;
  assert.ok(firstWalk >= 3000, "the first read takes in the retention window");

  reports.listBattles({ nowMs: NOW + 1_000 });
  reports.getBattle("g1", { nowMs: NOW + 2_000 });
  assert.equal(table.calls.length, 1, "inside the scan window, nothing is read again");

  table.records.unshift(killmail(3001, NOW + 5_000, 30000001, RED(12), BLUE(22)));
  const later = reports.listBattles({ nowMs: NOW + 6_000 });
  assert.equal(table.calls.length, 2);
  // The new kill, the two inside the overlap, and the one that stops the walk.
  assert.ok(table.walked - firstWalk <= 5, "a later read stops at the last scan: " + (table.walked - firstWalk));
  assert.equal(table.calls[1], br.msToFiletime(NOW - 5 * DAY + 3000 * MINUTE - br.SCAN_OVERLAP_MS));
  assert.equal(later.total, 2);
});

test("kills older than the retention window are dropped", () => {
  const table = killmailTable([killmail(1, NOW - 40 * DAY, 30000001, BLUE(21), RED(11))]);
  assert.equal(service_(table).listBattles({ nowMs: NOW }).total, 0);
});

test("the list filters by size and kind, and a missing reader says why", () => {
  const table = killmailTable([
    killmail(1, NOW - 90 * MINUTE, 30000001, BLUE(21), RED(11)),
    killmail(2, NOW - 5 * MINUTE, 30000002, BLUE(21), RED(11)),
    killmail(3, NOW - 4 * MINUTE, 30000002, BLUE(22), RED(11)),
  ]);
  const reports = service_(table);
  assert.equal(reports.listBattles({ nowMs: NOW }).total, 2);
  assert.deepEqual(reports.listBattles({ nowMs: NOW, minLosses: 2 }).battles.map((b) => b.battleID), ["g2"]);
  assert.equal(reports.listBattles({ nowMs: NOW, kind: "offgrid" }).total, 0);

  const none = service_(null).listBattles({ nowMs: NOW });
  assert.equal(none.sources.grid.available, false);
  assert.match(none.sources.grid.reason, /no killmail reader/);
});

test("an off-grid encounter is one battle, valued at hull price, its opponent known by name", () => {
  const losses = [
    { lostAtMs: NOW - 3 * MINUTE, actorID: "a1", pilotName: "Ann", shipTypeID: 620, corporationID: 1000180,
      corporationName: "State Protectorate", systemID: 30000144, cause: "conflict", encounterID: "LUC-1",
      encounterKind: "pirate_raid", opponentName: "Guristas" },
    { lostAtMs: NOW - 2 * MINUTE, actorID: "a2", pilotName: "Bo", shipTypeID: 621, corporationID: 1000127,
      corporationName: "Guristas", systemID: 30000144, cause: "conflict", encounterID: "LUC-1",
      opponentName: "State Protectorate" },
    { lostAtMs: NOW - MINUTE, actorID: "a3", shipTypeID: 622, corporationID: 1000180, cause: "physical" },
  ];
  const reports = service_(null, {
    readLossLog: () => ({ losses }),
    readResolvedEncounters: () => ({ encounters: [{ encounterID: "LUC-1", targetSystemID: 30000144,
      startsAtMs: NOW - 4 * MINUTE, resolvedAtMs: NOW - MINUTE, battleClass: "skirmish", kind: "pirate_raid" }] }),
  });
  const listed = reports.listBattles({ nowMs: NOW });
  assert.equal(listed.total, 1, "a physical loss is a killmail's, not an encounter's");
  const battle = listed.battles[0];
  assert.equal(battle.battleID, "eLUC-1");
  assert.equal(battle.valueBasis, "hull");
  assert.equal(battle.damageKnown, false);
  assert.equal(battle.iskLost, 2_000_000);
  assert.equal(battle.startMs, NOW - 4 * MINUTE, "the encounter's own times win over its losses'");
  assert.notDeepEqual(battle.sides[0].names, battle.sides[1].names);
  assert.equal(battle.sides[0].damageDone, null, "unknown, not zero");
  const detail = reports.getBattle("eLUC-1", { nowMs: NOW });
  assert.deepEqual(detail.battle.pilots.map((row) => row.actorID).sort(), ["a1", "a2"]);
  assert.equal(battle.unsplitKills, 0);
});

test("an off-grid loss whose recorded opponent is the victim's own corporation is counted as unsplit", () => {
  const reports = service_(null, {
    readLossLog: () => ({ losses: [{ lostAtMs: NOW - MINUTE, actorID: "a9", shipTypeID: 17715,
      corporationID: 1000127, corporationName: "Guristas", systemID: 30045310, cause: "conflict",
      encounterID: "LUC-9", opponentName: "Guristas" }] }),
  });
  const battle = reports.listBattles({ nowMs: NOW }).battles[0];
  assert.equal(battle.unsplitKills, 1);
  assert.equal(reports.getBattle("eLUC-9", { nowMs: NOW }).battle.groups.length, 1);
});

test("the bridge route names owners, Living Universe pilots and systems through its seams", () => {
  const { collectBattles, collectBattle, invalidateBattleReports } = service.__testing;
  invalidateBattleReports();
  const table = killmailTable([
    killmail(5, NOW - 2 * MINUTE, 30000142, BLUE(140000009), RED(140000001)),
  ]);
  const seams = {
    killmails: { listKillmailsSince: (since, options) => table.listKillmailsSince(since, options) },
    corporations: { getOwnerLookupRecord: (ownerID) => ({ ownerName: "Owner " + ownerID }) },
    pilotDirectory: { getPilotRecord: (characterID) => (characterID === 140000001
      ? { characterName: "Ivan Tallis", actorID: "lu-actor-1" } : null) },
    itemTypes: { resolveItemByTypeID: (typeID) => ({ name: "Type " + typeID, basePrice: 5 }) },
    worldData: { getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.95 }) },
    sessionRegistry: { getSessions: () => [] },
    livingUniverse: null,
  };
  const listed = collectBattles(seams, { nowMs: NOW });
  assert.equal(listed.ok, true);
  assert.equal(listed.battles[0].systemName, "Jita");
  assert.ok(listed.battles[0].sides.some((side) => side.names.includes("Owner 98000001")));
  assert.equal(listed.sources.offgrid.available, false);
  const detail = collectBattle(seams, "g5", { nowMs: NOW });
  const ivan = detail.battle.pilots.find((row) => row.characterID === 140000001);
  assert.equal(ivan.name, "Ivan Tallis");
  assert.equal(ivan.actorID, "lu-actor-1");
  const other = detail.battle.pilots.find((row) => row.characterID === 140000009);
  assert.equal(other.name, "Character 140000009", "a pilot nobody can name keeps its ID");
  invalidateBattleReports();
});
