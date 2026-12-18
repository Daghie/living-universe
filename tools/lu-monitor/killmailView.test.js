"use strict";
/**
 * b26 #532: the killmail tab lists only kills between players and LU pilots, names every victim
 * and attacker, and opens one kill as a full killmail.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/killmailView.test.js
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

process.env.EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "lumonitor-killmail-")), "bridge.json",
);

const luMonitor = path.join(__dirname, "..", "..", "server", "src", "_secondary", "luMonitor");
const { createKillmailView, isPilotKill, pilotKind } = require(path.join(luMonitor, "killmailView"));
const routes = require(path.join(luMonitor, "killmailViewRoutes"));
const { createBattleReports, __testing: br } = require(path.join(luMonitor, "battleReports"));

const NOW = Date.parse("2026-11-17T12:00:00Z");
const PLAYER = 140_000_001;
const OTHER_PLAYER = 140_000_002;
const LU = 2_120_000_101;
const OTHER_LU = 2_120_000_202;
const RAT_CORP = 1_000_127;

const TYPES = {
  587: { name: "Rifter", basePrice: 1_000 },
  17715: { name: "Gila", basePrice: 50_000 },
  3001: { name: "200mm AutoCannon I", basePrice: 100 },
  178: { name: "EMP S", basePrice: 1 },
  2048: { name: "Damage Control I", basePrice: 200 },
  31000: { name: "Small Rig", basePrice: 300 },
  2488: { name: "Warrior I", basePrice: 50 },
  34: { name: "Tritanium", basePrice: 2 },
  3467: { name: "Small Secure Container", basePrice: 10 },
};

function record(overrides = {}) {
  return {
    killID: 501, killTime: br.msToFiletime(NOW - 60_000), solarSystemID: 30000142,
    victimCharacterID: PLAYER, victimCorporationID: 98_000_001, victimAllianceID: null, victimFactionID: null,
    victimShipTypeID: 587, victimDamageTaken: 1_000,
    finalCharacterID: null, finalLivingPilotCharacterID: LU, finalCorporationID: RAT_CORP, finalShipTypeID: 17715,
    finalWeaponTypeID: 3001, finalDamageDone: 600, finalSecurityStatus: -2,
    attackers: [
      { characterID: OTHER_PLAYER, corporationID: 98_000_002, shipTypeID: 587, weaponTypeID: 2488, damageDone: 300 },
      { characterID: null, corporationID: RAT_CORP, shipTypeID: 17715, weaponTypeID: 3001, damageDone: 100 },
    ],
    items: [
      { typeID: 3001, flag: 27, singleton: 1, qtyDropped: 1, qtyDestroyed: 0, contents: [] },
      { typeID: 178, flag: 27, singleton: 0, qtyDropped: 0, qtyDestroyed: 80, contents: [] },
      { typeID: 3001, flag: 28, singleton: 1, qtyDropped: 0, qtyDestroyed: 1, contents: [] },
      { typeID: 2048, flag: 11, singleton: 1, qtyDropped: 0, qtyDestroyed: 1, contents: [] },
      { typeID: 31000, flag: 92, singleton: 1, qtyDropped: 0, qtyDestroyed: 1, contents: [] },
      { typeID: 2488, flag: 87, singleton: 0, qtyDropped: 2, qtyDestroyed: 3, contents: [] },
      { typeID: 3467, flag: 5, singleton: 1, qtyDropped: 1, qtyDestroyed: 0,
        contents: [{ typeID: 34, flag: 0, singleton: 0, qtyDropped: 100, qtyDestroyed: 50 }] },
    ],
    iskLost: 0,
    ...overrides,
  };
}

// iskLost as the tracker sums it: hull base price + every item (and content) at base price.
function trackerIskLost(rec) {
  const items = (rows) => rows.reduce((sum, item) => sum + TYPES[item.typeID].basePrice * (item.qtyDropped + item.qtyDestroyed) +
    items(item.contents || []), 0);
  return TYPES[rec.victimShipTypeID].basePrice + items(rec.items);
}

const SLOT_FAMILY_FLAGS = { low: [11, 12, 13, 14, 15, 16, 17, 18], med: [19, 20, 21, 22, 23, 24, 25, 26],
  high: [27, 28, 29, 30, 31, 32, 33, 34], rig: [92, 93, 94], subsystem: [125, 126], service: [164] };

function seamsFor(records, extra = {}) {
  const byID = new Map(records.map((row) => [row.killID, row]));
  return {
    killmails: { getKillmailRecord: (killID) => (byID.has(Number(killID)) ? JSON.parse(JSON.stringify(byID.get(Number(killID)))) : null) },
    pilotDirectory: { getPilotRecord: (id) => (id === LU ? { characterName: "Aki Kisune" } : id === OTHER_LU ? { characterName: "Rei Noh" } : null) },
    characterState: { readSharedCharacterRecord: (id) => (id === PLAYER ? { characterName: "Offline Olga" } : null) },
    sessionRegistry: { getSessions: () => [{ characterID: OTHER_PLAYER, characterName: "Online Oscar" }] },
    corporations: {
      getOwnerLookupRecord: (id) => ({ [RAT_CORP]: { ownerName: "Guristas" }, 500010: { ownerName: "Guristas Pirates" },
        98000001: { ownerName: "Olga Corp" }, 98000002: { ownerName: "Oscar Corp" } })[id] || null,
      getCorporationRecord: (id) => (id === RAT_CORP ? { factionID: 500010 } : null),
    },
    itemTypes: { resolveItemByTypeID: (typeID) => TYPES[typeID] || null },
    worldData: { getSolarSystemByID: () => ({ solarSystemName: "Jita", security: 0.946 }) },
    fitting: { SLOT_FAMILY_FLAGS, getShipSlotCounts: () => ({ high: 3, med: 3, low: 2, rig: 3 }) },
    ...extra,
  };
}

test("pilot kinds: LU pilots by their ID range, players by theirs, everything else is nobody", () => {
  assert.equal(pilotKind(LU), "lu");
  assert.equal(pilotKind(2_140_000_010), "lu", "legacy LU range");
  assert.equal(pilotKind(PLAYER), "player");
  assert.equal(pilotKind(3_000_101), "", "an NPC agent is not a player");
  assert.equal(pilotKind(0), "");
  assert.equal(pilotKind(null), "");
});

test("owner rule: only kills where a player or LU pilot died to a player or LU pilot", () => {
  const ratKill = { victimCharacterID: null, victimCorporationID: RAT_CORP, finalCharacterID: PLAYER, attackers: [] };
  assert.equal(isPilotKill(ratKill), false, "a rat");
  assert.equal(isPilotKill({ victimCharacterID: PLAYER, finalCorporationID: RAT_CORP, attackers: [{ corporationID: RAT_CORP }] }), false,
    "a player killed by rats only");
  assert.equal(isPilotKill({ victimCharacterID: LU, finalCharacterID: PLAYER, attackers: [] }), true, "player kills LU");
  assert.equal(isPilotKill({ victimCharacterID: PLAYER, finalLivingPilotCharacterID: LU, attackers: [] }), true, "LU kills player");
  assert.equal(isPilotKill({ victimCharacterID: LU, attackers: [{ livingPilotCharacterID: OTHER_LU }] }), true, "LU vs LU");
  assert.equal(isPilotKill({ victimCharacterID: PLAYER, finalCharacterID: OTHER_PLAYER, attackers: [] }), true, "PvP (coordinator 17 Nov)");
  assert.equal(isPilotKill({ victimCharacterID: PLAYER, finalCharacterID: PLAYER, attackers: [] }), false, "only yourself");
  assert.equal(isPilotKill({ victimCharacterID: PLAYER, finalCorporationID: RAT_CORP, finalShipTypeID: 17715, attackers: [] }), false,
    "a pre-b26 LU attacker without its tag cannot be told from a rat");
});

function listFor(records, pilotName) {
  const reports = createBattleReports({
    listKillmailsSince: () => records,
    ownerName: (id) => ({ [RAT_CORP]: "Guristas", 500010: "Guristas Pirates" })[id] || null,
    pilotName,
    describeType: (typeID) => ({ typeName: (TYPES[typeID] || {}).name || null, basePrice: 0 }),
    describeSystem: () => ({ systemName: "Jita", security: 0.946 }),
  });
  return reports;
}

test("the killmail list keeps a player's death to rats and names LU attackers through their tag", () => {
  const records = [
    record({ killID: 1 }),
    record({ killID: 2, victimCharacterID: null, victimCorporationID: RAT_CORP, victimShipTypeID: 17715,
      finalCharacterID: PLAYER, finalLivingPilotCharacterID: null, attackers: [] }),
    record({ killID: 3, finalLivingPilotCharacterID: null, attackers: [] }),
  ];
  const names = { [LU]: "Aki Kisune", [PLAYER]: "Offline Olga" };
  const reports = listFor(records, (id) => (names[id] ? { name: names[id], actorID: null } : null));
  const listed = reports.listKills({ nowMs: NOW });
  assert.deepEqual(listed.rows.map((row) => row.killID).sort(), [1, 3], "a death to rats (3) is listed, a rat the player shot (2) is not");
  assert.equal(listed.total, 2);
  const row = listed.rows.find((entry) => entry.killID === 1);
  assert.equal(row.victim.name, "Offline Olga");
  assert.equal(row.victim.kind, "player");
  assert.equal(row.finalBlow.name, "Aki Kisune");
  assert.equal(row.finalBlow.kind, "lu");
  assert.equal(row.finalBlow.shipName, "Gila");
});

test("K1: a failed name lookup is asked again, not remembered", () => {
  let ready = false;
  const reports = listFor([record({ killID: 1 })], (id) => (ready && id === PLAYER ? { name: "Offline Olga" } : null));
  assert.equal(reports.listKills({ nowMs: NOW }).rows[0].victim.name, "Character 140000001");
  ready = true;
  assert.equal(reports.listKills({ nowMs: NOW }).rows[0].victim.name, "Offline Olga");
  const placeholder = listFor([record({ killID: 1 })], () => ({ name: "Character 140000001", unnamed: true }));
  placeholder.listKills({ nowMs: NOW });
  assert.equal(placeholder.listKills({ nowMs: NOW }).rows[0].victim.name, "Character 140000001");
});

test("K1: names come from the pilot directory, then the character table, then a session", () => {
  const seams = seamsFor([]);
  assert.equal(routes.characterNameFrom(seams, LU), "Aki Kisune");
  assert.equal(routes.characterNameFrom(seams, PLAYER), "Offline Olga", "an offline player is named");
  assert.equal(routes.characterNameFrom(seams, OTHER_PLAYER), "Online Oscar");
  assert.equal(routes.characterNameFrom(seams, 140_000_999), null);
  assert.equal(routes.characterNameFrom({}, PLAYER), null, "no seams, no throw");
});

test("K2: the killmail groups items by slot and hold, and its values add up to the recorded loss", () => {
  routes.resetForTest();
  const rec = record();
  rec.iskLost = trackerIskLost(rec);
  const answer = routes.answer(seamsFor([rec]), "/killmail", "/killmail?id=501");
  assert.equal(answer.available, true);
  assert.equal(answer.systemName, "Jita");
  assert.equal(answer.victim.name, "Offline Olga");
  assert.equal(answer.victim.corporationName, "Olga Corp");
  assert.equal(answer.victim.shipName, "Rifter");
  assert.deepEqual(answer.slots.map((group) => group.label), ["High slots", "Low slots", "Rigs"]);
  assert.deepEqual(answer.slots[0].items.map((item) => item.typeName), ["200mm AutoCannon I", "EMP S", "200mm AutoCannon I"]);
  assert.deepEqual(answer.holds.map((group) => group.label), ["Drone bay", "Cargo"]);
  const can = answer.holds[1].items[0];
  assert.equal(can.contents[0].typeName, "Tritanium");
  assert.equal(can.droppedValue, 10 + 100 * 2, "a container's value includes what was in it");
  assert.equal(answer.values.hull, 1_000);
  assert.equal(answer.values.total, rec.iskLost, "dropped + destroyed = the record's iskLost");
  assert.equal(answer.values.dropped, 100 + 2 * 50 + 10 + 200);
  assert.equal(answer.values.dropped + answer.values.destroyed, answer.values.recordedTotal);
  routes.resetForTest();
});

test("K2: attackers by damage, with final blow, top damage, weapon and share", () => {
  routes.resetForTest();
  const answer = routes.answer(seamsFor([record()]), "/killmail", "/killmail?id=501");
  assert.deepEqual(answer.attackers.map((row) => [row.name, row.kind, row.damageDone, row.finalBlow, row.topDamage]), [
    ["Aki Kisune", "lu", 600, true, true],
    ["Online Oscar", "player", 300, false, false],
    ["Gila", "npc", 100, false, false],
  ]);
  assert.equal(answer.attackers[0].weaponName, "200mm AutoCannon I");
  assert.equal(answer.attackers[2].factionName, "Guristas Pirates", "an NPC is named by hull and faction");
  assert.equal(Math.round(answer.attackers.reduce((sum, row) => sum + row.damagePercent, 0)), 100);
  routes.resetForTest();
});

test("K2/K3: the fitting ring carries one module per slot, its charge, and the empty slots", () => {
  routes.resetForTest();
  const { fitting } = routes.answer(seamsFor([record()]), "/killmail", "/killmail?id=501");
  assert.equal(fitting.typeName, "Rifter");
  assert.equal(fitting.slots.high.length, 2);
  assert.equal(fitting.slots.high[0].typeName, "200mm AutoCannon I");
  assert.equal(fitting.slots.high[0].chargeName, "EMP S");
  assert.equal(fitting.slots.high[0].chargeQuantity, 80);
  assert.equal(fitting.slots.high[0].dropped, true);
  assert.equal(fitting.slots.high[1].lost, true);
  assert.deepEqual(fitting.emptySlots, { high: 1, med: 3, low: 1, rig: 2, subsystem: 0, service: 0 });
  routes.resetForTest();
});

test("K2: the player route shows only player/LU kills and carries picture IDs only", () => {
  routes.resetForTest();
  const rat = record({ killID: 777, victimCharacterID: null, victimCorporationID: RAT_CORP, victimShipTypeID: 17715,
    finalCharacterID: PLAYER, finalLivingPilotCharacterID: null });
  const seams = seamsFor([record(), rat]);
  const player = routes.answer(seams, "/player/killmail", "/player/killmail?id=501");
  assert.equal(player.available, true);
  const text = JSON.stringify(player);
  // Character, corporation and alliance IDs go: the page's portraits and logos are asked for by them.
  for (const leak of ["factionID", "recordedTotal", "livingPilot"]) {
    assert.ok(!text.includes(leak), `player killmail must not carry ${leak}`);
  }
  assert.equal(player.attackers[0].name, "Aki Kisune");
  assert.equal(routes.answer(seams, "/player/killmail", "/player/killmail?id=777").available, false, "a rat the player killed");
  assert.equal(routes.answer(seams, "/killmail", "/killmail?id=777").available, true, "the operator route opens any kill");
  assert.equal(routes.answer(seams, "/player/killmail", "/player/killmail?id=9").available, false);
  routes.resetForTest();
  assert.equal(routes.answer({}, "/killmail", "/killmail?id=501").available, false, "no reader, a reason");
  routes.resetForTest();
});

test("a view without names still answers, with IDs and hulls as labels", () => {
  const view = createKillmailView({ getKillmailRecord: () => record(), characterName: () => null, ownerName: () => null,
    describeType: () => ({ typeName: null, basePrice: 0 }), describeSystem: () => ({}), placeFlag: () => null });
  const answer = view.detail(501);
  assert.equal(answer.victim.name, "Character 140000001");
  assert.equal(answer.attackers[2].name, "Type 17715");
  assert.equal(answer.slots.length, 0);
  assert.equal(answer.holds[0].label, "Drone bay");
});
