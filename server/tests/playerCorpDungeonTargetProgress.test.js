"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const db = require("../src/gameStore");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createOps, CHUNK_MS } = require("../src/_secondary/playerCorporations/playerCorpOps");
const { createVirtualDungeonCombat } = require("../src/_secondary/playerCorporations/playerCorpVirtualCombat");
const { createAmmoUse } = require("../src/_secondary/playerCorporations/jobs/ammoUse");
const rules = require("../src/_secondary/playerCorporations/playerCorpCombatOps");
const { createRandom } = require("../src/_secondary/playerCorporations/playerCorpRecruitment");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

// Real repository, member store, ledger and Ops. Site/roster/clock and live
// kill DTOs are injected owner boundaries: this is not a Native kill test.
assert.ok(process.env.NODE_TEST_CONTEXT, "normal node:test context is retained");
const owners = [];
let serial = 0;
const must = result => { assert.equal(result?.success, true, result?.errorMsg); return result; };
function fixture({ kind = "rat_site", instanceID = 780001, siteID = "hideaway-owner-fixture",
  virtualDungeonCombat, readIssuedSiteVictories, readIssuedDungeonVictory, readIssuedVictory, ammo, squads } = {}) {
  const corporationID = 98007000 + ++serial, ceoID = 90000001, systemID = 30000142;
  const repo = createTableRepository("service:playerCorporations", { strict: true });
  const realStore = createPlayerCorpMemberStore({ repo });
  let nowMs = 1_800_000_000_000, onRead = null;
  const store = { ...realStore, getOps(...args) {
    const result = realStore.getOps(...args);
    if (onRead) { const callback = onRead; onRead = null; callback(); }
    return result;
  } };
  const members = { listMembers: id => realStore.listMembers({ corporationID: id }), getMember: id => realStore.getMember(id),
    isMember: (id, who) => realStore.getMember(who)?.corporationID === id, getMemberActor: () => ({ pilotSkills: [] }), publishMember() {} };
  const ladder = [{ index: 0, hullTypeID: 603, requirements: [] }, { index: 1, hullTypeID: 621, requirements: [] }];
  const ladders = { isAvailable: () => true, getLadder: role => role === "combat" ? ladder : [], listCareers: () => ["combat"],
    listHullDoctrines: () => [603, 621].map(typeID => ({ doctrine: { shipTypeID: typeID }, careerRole: "combat" })) };
  const ledger = createMemberLedger({ repo, now: () => nowMs });
  const roster = Array.from({ length: 6 }, (_, i) => ({ characterID: 9100000 + serial * 100 + i, corporationID,
    careerRole: "combat", state: "active", homeSystemID: systemID, homeStationID: 60003760,
    activeHullID: `site-owner-${serial}-${i}`, hangar: [{ hullID: `site-owner-${serial}-${i}`, typeID: 621, name: "Caracal" }],
    pilot: { characterName: `Site owner ${serial}/${i}` } }));
  for (const member of roster) must(realStore.saveMember(member));
  // The author's reviewed Hideaway rating, supplied by the existing site list
  // interface; no dungeon materialization or authoritative death is injected.
  const site = { siteID, name: "Guristas Hidden Hideaway", kind, difficulty: 1,
    strength: 5.7, hulls: 23, ...(instanceID === undefined ? {} : { instanceID }) };
  const ops = createOps({ store, members, ladders, ledger, DeadlineQueue, createRandom,
    getCorporationRecord: id => id === corporationID ? { corporationID, ceoID, isNPC: false } : null,
    systemName: id => `System ${id}`, systemSecurity: () => 0.9,
    hullClassOf: id => ({ 603: "frigate", 621: "cruiser" })[id] || null,
    typeName: id => ({ 603: "Merlin", 621: "Caracal" })[id] || null,
    combatSites: () => [site], virtualDungeonCombat, readIssuedSiteVictories, readIssuedDungeonVictory, readIssuedVictory, ammo, squads,
    riskMultiplier: () => 0, now: () => nowMs, setTimer: () => null, clearTimer() {} });
  owners.push(ops);
  const request = { corporationID, requestedByCharacterID: ceoID };
  const opID = must(ops.create({ ...request, type: "fleet", stagingSystemID: systemID,
    target: kind === "hold" ? { kind: "hold" } : { siteID: site.siteID } })).data.op.opID;
  must(ops.callOp({ ...request, opID }));
  const get = () => ops.getOp(corporationID, opID);
  function advance(ms) { nowMs += ms; return ops.processDue(nowMs); }
  advance(120000);
  assert.equal(get().status, "running");
  function sql() {
    must(repo.flushTableSync("playerCorpMembers"));
    const row = must(repo.readPersisted("playerCorpMembers", `/ops/${corporationID}`)).data;
    assert.deepEqual(row.ops[opID], get(), "current op equals real selected SQL");
    return row.ops[opID];
  }
  function credit(origin, extra = {}) {
    return must(ops.creditLiveCombat(corporationID, opID, { kills: [{ name: "Pithi fixture DTO", typeID: 621,
      bounty: 10000, killerCharacterID: roster[0].characterID, origin, ...extra }] }));
  }
  function negativeRow(change) {
    const row = realStore.getOps(corporationID);
    change(row.ops[opID]);
    must(realStore.saveOps(row));
    sql();
  }
  function finish() {
    for (let i = 0; i < 48 && get().status === "running"; i++) advance(CHUNK_MS);
    assert.equal(get().status, "returning", "existing chunk owner reached the site's clear");
    return sql();
  }
  return { corporationID, opID, repo, store: realStore, roster, ops, get, sql, advance, credit, negativeRow, finish,
    mutateAtNextRealRead: callback => { onRead = callback; }, now: () => nowMs };
}
test.after(async () => { for (const owner of owners) owner.stop(); await db._shutdownPersistenceWorkerForTests(); });
const origin = instanceID => ({ entityID: 980000099002, dungeonSiteInstanceID: instanceID });

test("a saved issued victory reaches the existing Corp credit before an unobserved recall", () => {
  let victories = [];
  const h = fixture({ readIssuedSiteVictories: () => victories });
  victories = [{ name: "Pithi Arrogator", typeID: 16981, bounty: 3000,
    origin: { ...origin(780001), authoredSlot: '["initial","first-rat"]' } }];
  h.negativeRow(op => { op.returnAfterCondition = { why: "Recalled", retryAtMs: h.now() }; });
  must(h.ops.advanceOp(h.corporationID, h.opID, h.now()));
  assert.equal(h.sql().status, "returning");
  assert.equal(h.sql().combat.kills, 1);
  assert.equal(h.sql().combat.bounty, 3000);
  must(h.ops.advanceOp(h.corporationID, h.opID, h.now()));
  assert.equal(h.sql().combat.kills, 1);
  assert.deepEqual(h.sql().creditedLiveSiteEntities, ['["initial","first-rat"]']);
});

test("an ordinary native wreck discovered during return credits its exact shot once", () => {
  const wreckID = 980300000001;
  let recovered = [];
  let victory;
  const h = fixture({ readIssuedSiteVictories: () => recovered,
    readIssuedVictory: id => id === wreckID ? victory : null });
  must(h.ops.recall({ corporationID: h.corporationID, opID: h.opID, requestedByCharacterID: 90000001 }));
  assert.equal(h.sql().status, "returning");
  const hullItemID = 1990002200;
  const token = "issued-ordinary-wreck";
  victory = { hullItemID, token, flightTokens: [token], opID: h.opID, corporationID: h.corporationID,
    kill: { name: "Pithi Invader", typeID: 16997, bounty: 4875, origin: origin(780001) } };
  recovered = [{ issuedVictoryWreckID: wreckID }];
  for (let attempt = 0; attempt < 2; attempt++) must(h.ops.advanceOp(h.corporationID, h.opID, h.now()));
  const settled = h.sql();
  assert.equal(settled.combat.kills, 1);
  assert.equal(settled.combat.bounty, 4875);
  assert.equal(settled.target.killProgress.creditedHulls, 1);
  assert.equal(settled.creditedIssuedVictories[hullItemID], token);
});

test("a fleet can recall when a site has no admitted virtual outcome", () => {
  let preparations = 0;
  const h = fixture({ virtualDungeonCombat: { recover: () => null, prepare() { preparations++; return null; } } });
  h.advance(CHUNK_MS);
  const before = h.sql();
  assert.equal(preparations, 1);
  assert.equal(before.combat.kills, 0);
  assert.equal(before.chunks || 0, 0);
  assert.equal(before.ammoRetryAtMs, undefined);
  assert.equal(before.virtualSiteRetryAtMs, h.now() + 60_000);
  h.advance(59_999);
  assert.equal(preparations, 1);
  must(h.ops.recall({ corporationID: h.corporationID, opID: h.opID, requestedByCharacterID: 90000001 }));
  const after = h.sql();
  assert.equal(after.status, "returning");
  assert.equal(after.virtualSiteRetryAtMs, undefined);
  assert.equal(after.ammoRetryAtMs, undefined);
  assert.equal(preparations, 1);
});

test("an ordinary published wave returns the off-grid fleet without spending or earning", () => {
  const siteID = 5380000142002;
  for (const heldProgress of [false, true]) {
    let checks = 0;
    const virtualDungeonCombat = createVirtualDungeonCombat({
      dungeon: { getInstanceRef: () => null },
      site: {
        admitCorpVirtualRoster: () => null,
        readCorpCombatFrontier: () => null,
        hasUnobservedOrdinaryPublishedWave(scope) {
          checks++;
          assert.deepEqual(scope, { instanceID: 780001, siteID, systemID: 30000142 });
          return true;
        },
      },
    });
    const h = fixture({ siteID: String(siteID), virtualDungeonCombat,
      ammo() { assert.fail("An observer-required site must not spend stock"); },
    });
    if (heldProgress) h.negativeRow(op => { op.target.progressHold = "Dungeon target progress unproven"; });
    const before = h.sql();
    h.advance(CHUNK_MS);
    const returned = h.sql();
    assert.equal(checks, 1);
    assert.equal(returned.status, "returning");
    assert.match(returned.endedWhy, /requires an observer/);
    assert.match(returned.events.at(-1).text, /requires an observer/);
    assert.equal(returned.chunks, before.chunks);
    assert.equal(returned.chunkedThroughMs, before.chunkedThroughMs);
    assert.deepEqual(returned.combat, before.combat);
    assert.deepEqual(returned.target, before.target);
    assert.equal(returned.ammoSlot, undefined);
    assert.equal(returned.virtualSiteRetryAtMs, undefined);
  }
});

test("an inconclusive ordinary-wave check keeps the existing progress retry", () => {
  const h = fixture({ virtualDungeonCombat: { recover: () => null, requiresObserver: () => false } });
  h.negativeRow(op => { op.target.progressHold = "Dungeon target progress unproven"; });
  h.advance(CHUNK_MS);
  const waiting = h.sql();
  assert.equal(waiting.status, "running");
  assert.equal(waiting.target.progressRetryAtMs, h.now() + 60_000);
  assert.equal(waiting.combat.kills, 0);
});

test("an existing virtual outcome replays before any observer requirement", () => {
  const h = fixture({ virtualDungeonCombat: {
    recover(op) {
      return { bounty: 10000, loot: 0, earned: 10000, kills: 1, losses: [], cleared: false,
        remainingValue: op.target.remainingValue - 10000, settledHulls: 1 };
    },
    prepare() { assert.fail("A saved outcome must not be prepared again"); },
    requiresObserver() { assert.fail("A saved outcome must be applied before checking for an observer"); },
  } });
  h.advance(CHUNK_MS);
  const after = h.sql();
  assert.equal(after.status, "running");
  assert.equal(after.chunks, 1);
  assert.equal(after.combat.kills, 1);
  assert.equal(after.combat.bounty, 10000);
});

test("observer-required return reconciles only prior stock after a pending live load", () => {
  let observed = true;
  let completePending = false;
  let stock;
  let h;
  const acceptedReceipts = new Set();
  const calls = [];
  const virtualDungeonCombat = {
    recover: () => null, prepare: () => null, requiresObserver: () => !observed,
  };
  h = fixture({ virtualDungeonCombat, squads: { isLive: () => observed }, ammo(request) {
    calls.push({ unit: request.unit, replayOnly: request.replayOnly });
    return stock.onFight({ ...request, attendees: request.attendees.map(pilot => ({
      ...pilot, member: !observed && pilot.characterID === h.roster[1].characterID
        ? null : h.roster.find(member => member.characterID === pilot.characterID),
    })) });
  } });
  const [paid, pending] = h.roster;
  const stack = { itemID: 731, typeID: 209, ownerID: h.corporationID, quantity: 480 };
  const doctrine = {
    hullTypeID: 621, fit: { name: "Receipt fixture cruiser" },
    modules: [{ typeID: 499, quantity: 4 }],
    charges: [{ typeID: 209, moduleTypeIDs: [499], quantityPerModule: 40 }],
  };
  stock = createAmmoUse({
    repo: h.repo,
    rungOf(member) {
      assert.ok(observed, "Replay must never compute a new load");
      return [paid.characterID, pending.characterID].includes(member.characterID) ? doctrine : null;
    },
    listConsumableStacks: () => [stack],
    itemStore: () => ({
      consumeInventoryItemQuantityIdempotent(_itemID, quantity, { receiptKey }) {
        if (!completePending && receiptKey.endsWith(":" + pending.characterID + ":" + stack.itemID)) {
          return { pending: true };
        }
        if (!acceptedReceipts.has(receiptKey)) {
          acceptedReceipts.add(receiptKey);
          stack.quantity -= quantity;
        }
        return { success: true, durable: true };
      },
    }),
  });
  const original = h.sql();
  h.advance(CHUNK_MS);
  const first = h.sql();
  assert.equal(first.ammoRetryAtMs, h.now() + 60_000);
  assert.equal(first.chunks, original.chunks);
  assert.equal(stack.quantity, 320);
  assert.equal(acceptedReceipts.size, 1);

  observed = false;
  const request = { corporationID: h.corporationID, opID: h.opID, requestedByCharacterID: 90000001 };
  must(h.ops.setFleetRole({ ...request, characterID: pending.characterID, fleetRole: "scout" }));
  must(h.ops.sendHome({ ...request, characterIDs: [pending.characterID] }));
  h.advance(59_999);
  assert.equal(calls.length, 1, "Do not replay before the saved deadline");
  h.advance(1);
  const held = h.sql();
  assert.equal(held.status, "running");
  assert.equal(held.attendees[pending.characterID].state, "returning");
  assert.equal(held.ammoRetryAtMs, h.now() + 60_000);
  assert.deepEqual(held.stockAmmoUsage, original.stockAmmoUsage);
  assert.equal(stack.quantity, 320);

  completePending = true;
  h.advance(60_000);
  const returned = h.sql();
  assert.equal(returned.status, "returning");
  assert.match(returned.endedWhy, /requires an observer/);
  assert.equal(returned.ammoRetryAtMs, undefined);
  assert.equal(returned.chunks, original.chunks);
  assert.equal(returned.chunkedThroughMs, original.chunkedThroughMs);
  assert.deepEqual(returned.combat, original.combat);
  assert.deepEqual(returned.ammoSlotMembers, [paid.characterID, pending.characterID]);
  assert.deepEqual(returned.stockAmmoUsage, { roundsByType: { 209: 320 }, complete: true });
  assert.equal(stack.quantity, 160);
  assert.equal(acceptedReceipts.size, 2);
  assert.deepEqual(calls, [
    { unit: "slot:0", replayOnly: false },
    { unit: "slot:0", replayOnly: true },
    { unit: "slot:0", replayOnly: true },
  ]);
  must(h.repo.flushTableSync("playerCorpPlanning"));
  const durable = must(h.repo.readPersisted("playerCorpPlanning", "/ammoUse/" + h.corporationID)).data;
  assert.equal(Object.keys(durable).length, 2);
  assert.ok(Object.values(durable).every(load => load.done && load.acceptedDrawIndexes.length === 1));
});

test("a newly resolved dungeon captures the author's unchanged explicit/fallback hull rating", () => {
  const h = fixture(), op = h.sql();
  assert.deepEqual(op.target.killProgress, { schema: 1, siteID: op.target.siteID, instanceID: 780001, totalHulls: 23, creditedHulls: 0 });
  assert.equal(rules.siteHullCount({ kind: "rat_site", strength: 5.7 }), 21);
  assert.equal(rules.siteHullCount({ kind: "rat_site", strength: 5.7, hulls: 23 }), 23);
});

test("one matching site kill plus virtual completion credits one plus twenty-two, not twenty-four", () => {
  const h = fixture(); h.credit(origin(780001));
  const cut = h.sql();
  assert.equal(cut.combat.kills, 1);
  const ended = h.finish();
  assert.equal(ended.combat.kills, 23);
  assert.equal(cut.target.killProgress.creditedHulls, 1); assert.equal(ended.target.killProgress.creditedHulls, 23);
  assert.equal(ended.target.remainingValue, 0);
  assert.ok(ended.combat.bounty >= cut.combat.bounty, "the real accepted live bounty was retained");
});

for (const outside of [0, 780002]) test(`outside instance ${outside}: one actual kill plus twenty-three site hulls stays twenty-four globally`, () => {
  const h = fixture(), before = h.sql(); h.credit(origin(outside));
  const cut = h.sql();
  assert.equal(cut.combat.kills, 1); assert.equal(cut.target.killProgress.creditedHulls, 0);
  assert.equal(cut.target.remainingValue, before.target.remainingValue, "outsider income does not deplete this site");
  assert.equal(cut.combat.bounty, 10000);
  const ended = h.finish();
  assert.equal(ended.combat.kills, 24); assert.equal(ended.target.killProgress.creditedHulls, 23);
});

test("caller origin/bounty mutation after the real owning read cannot retarget the captured live kill", () => {
  const h = fixture(), dto = { name: "Captured site kill", bounty: 10000, killerCharacterID: h.roster[0].characterID, origin: origin(780001) };
  const report = { kills: [dto], cleared: false };
  h.mutateAtNextRealRead(() => { dto.origin.dungeonSiteInstanceID = 0; dto.bounty = 0; report.cleared = true; });
  must(h.ops.creditLiveCombat(h.corporationID, h.opID, report));
  const cut = h.sql();
  assert.equal(dto.origin.dungeonSiteInstanceID, 0);
  assert.equal(cut.status, "running", "a late caller flag cannot clear the captured request");
  assert.equal(cut.target.killProgress.creditedHulls, 1); assert.equal(cut.combat.bounty, 10000);
});

for (const [name, invalid] of [
  ["missing", undefined], ["null", null], ["string instance", { ...origin(780001), dungeonSiteInstanceID: "780001" }],
  ["missing entity", { dungeonSiteInstanceID: 780001 }], ["fractional entity", { ...origin(780001), entityID: 1.5 }],
  ["extra field", { ...origin(780001), trusted: true }], ["negative instance", origin(-1)],
]) test(`unknown origin ${name} retains actual income but cannot advance a virtual chunk`, () => {
  const h = fixture(); h.credit(invalid);
  const cut = h.sql(); assert.equal(cut.combat.kills, 1); assert.equal(cut.combat.bounty, 10000);
  h.advance(CHUNK_MS);
  const held = h.sql();
  assert.equal(held.status, "running"); assert.ok(held.target.progressHold);
  assert.equal(held.chunkedThroughMs, cut.chunkedThroughMs); assert.equal(held.chunks, cut.chunks);
  assert.deepEqual(held.combat, cut.combat); assert.equal(held.ammoSlot, cut.ammoSlot);
  assert.deepEqual(h.ops.processDue(h.now()), [], "the real deadline queue does not immediately retry the same due chunk");
  h.advance(60000);
  const retried = h.sql();
  assert.equal(retried.chunkedThroughMs, cut.chunkedThroughMs); assert.equal(retried.chunks, cut.chunks);
  assert.equal(retried.target.progressRetryAtMs, h.now() + 60000);
});

for (const [name, corrupt] of [
  ["legacy absent", op => { delete op.target.killProgress; }],
  ["wrong site", op => { op.target.killProgress.siteID = "other-site"; }],
  ["wrong instance", op => { op.target.killProgress.instanceID++; }],
  ["wrong hull total", op => { op.target.killProgress.totalHulls = 24; }],
  ["negative count", op => { op.target.killProgress.creditedHulls = -1; }],
  ["overflow count", op => { op.target.killProgress.creditedHulls = 24; }],
  ["fractional count", op => { op.target.killProgress.creditedHulls = 0.5; }],
  ["malformed instance", op => { op.target.instanceID = "780001"; }],
  ["all hulls credited with money remaining", op => { op.target.killProgress.creditedHulls = 23; }],
  ["no money with hulls remaining", op => { op.target.remainingValue = 0; }],
  ["non-numeric remaining value", op => { op.target.remainingValue = "100"; }],
  ["negative remaining value", op => { op.target.remainingValue = -1; }],
]) test(`active target ${name} is not repaired from the global counter or consumed as a chunk`, () => {
  const h = fixture(); h.credit(origin(780001)); h.negativeRow(op => {
    // Supply this negative JSON fixture on old code too: failure must be the
    // ignored corrupt frontier, not a setup TypeError for a new field.
    op.target.killProgress ||= { schema: 1, siteID: op.target.siteID, instanceID: 780001, totalHulls: 23, creditedHulls: 1 };
    corrupt(op);
  });
  const cut = h.sql(); h.advance(CHUNK_MS);
  const held = h.sql();
  assert.ok(held.target.progressHold); assert.equal(held.chunkedThroughMs, cut.chunkedThroughMs);
  assert.equal(held.chunks, cut.chunks); assert.deepEqual(held.combat, cut.combat);
  assert.deepEqual(held.target.killProgress, cut.target.killProgress, "unknown legacy/corrupt counter is not rewritten");
  assert.deepEqual(h.ops.processDue(h.now()), []);
});

test("proven actual kills over the rated count preserve all actual income and hold virtual work", () => {
  const h = fixture();
  for (let i = 0; i < 24; i++) h.credit({ entityID: 980000099002 + i, dungeonSiteInstanceID: 780001 });
  const cut = h.sql();
  assert.equal(cut.combat.kills, 24); assert.equal(cut.combat.bounty, 240000); assert.ok(cut.target.progressHold);
  h.advance(CHUNK_MS); const held = h.sql();
  assert.equal(held.chunkedThroughMs, cut.chunkedThroughMs); assert.deepEqual(held.combat, cut.combat);
});

test("hold operations keep the old non-dungeon route and receive no fabricated site counter", () => {
  const h = fixture({ kind: "hold" }); h.credit(undefined);
  const cut = h.sql(); assert.equal(cut.target.killProgress, undefined); assert.equal(cut.target.progressHold, undefined);
  h.advance(CHUNK_MS); const after = h.sql();
  assert.ok(after.chunkedThroughMs > cut.chunkedThroughMs); assert.ok(after.combat.kills > cut.combat.kills);
});

test("an exact issued kill from another dungeon replays once during return", () => {
  const proof = { hullItemID: 1990002200, token: "paid-incidental-fixture" };
  let recovered = [];
  let victory;
  const h = fixture({
    readIssuedSiteVictories: () => recovered,
    readIssuedDungeonVictory(hullID, token) {
      return hullID === proof.hullItemID && token === proof.token ? victory : null;
    },
  });
  const remaining = h.sql().target.remainingValue;
  victory = { ...proof, opID: h.opID, corporationID: h.corporationID, flightTokens: [proof.token],
    kill: { name: "Pithi Invader", typeID: 16997, bounty: 4875,
      origin: { ...origin(780002), authoredSlot: '["wave_1","incidental"]' } } };
  recovered = [{ issuedDungeonVictory: proof }];
  h.negativeRow(op => { op.returnAfterCondition = { why: "Recalled", retryAtMs: h.now() }; });
  for (let attempt = 0; attempt < 2; attempt++) must(h.ops.advanceOp(h.corporationID, h.opID, h.now()));
  const settled = h.sql();
  assert.equal(settled.status, "returning");
  assert.equal(settled.combat.kills, 1);
  assert.equal(settled.combat.bounty, 4875);
  assert.equal(settled.target.killProgress.creditedHulls, 0);
  assert.equal(settled.target.remainingValue, remaining);
  assert.equal(settled.creditedIssuedVictories[proof.hullItemID], proof.token);
});
