"use strict";
require("./helpers/testEnv")();
const path = require("node:path"), assert = require("node:assert/strict");
const tree = path.resolve(__dirname, "../..");
const test = require("node:test");
assert.ok(process.env.NODE_TEST_CONTEXT, "normal inherited node:test context is retained");
const db = require(path.join(tree, "server/src/gameStore"));
const { createTableRepository } = require(path.join(tree, "server/src/gameStore/tableRepository"));
const { createPlayerCorpMemberStore } = require(path.join(tree, "server/src/_secondary/playerCorporations/playerCorpMemberStore"));
const { createMemberLedger } = require(path.join(tree, "server/src/_secondary/playerCorporations/members/memberLedger"));
const { createSimulation } = require(path.join(tree, "server/src/_secondary/playerCorporations/playerCorpSimulation"));
const { createOps } = require(path.join(tree, "server/src/_secondary/playerCorporations/playerCorpOps"));
const rules = require(path.join(tree, "server/src/_secondary/playerCorporations/playerCorpCombatOps"));
const { createRandom } = require(path.join(tree, "server/src/_secondary/playerCorporations/playerCorpRecruitment"));
const { DeadlineQueue } = require(path.join(tree, "server/src/space/liveEvents/deadlineQueue"));
const GENERIC_NOTES = Object.freeze([
  "Wave count and hull ranges come from the reviewed population catalog.",
  "The runtime materializes the documented minimum for each hull range.",
]);
const entry = (hullClass, label, role = "pirate_ship") => ({ entityKind: "npc", role, factionKey: "guristas", hullClass, label });
const wave = (key, label, trigger, spawnEntries) => ({
  key, label, supported: true, spawnQuery: "guristas_standard", amount: spawnEntries.length, trigger, spawnEntries, notes: [...GENERIC_NOTES],
});
const HIDEAWAY_TEMPLATE = {
  templateID: "client-dungeon:3433",
  resolvedName: "Guristas Hidden Hideaway",
  siteFamily: "combat",
  siteKind: "anomaly",
  difficulty: 1,
  populationHints: {
    encounters: [
      wave("initial", "Initial defenders", "on_load", [
        entry("cruiser", "Pithum Ascriber"),
        entry("frigate", "Pithi Infiltrator"),
        entry("frigate", "Pithi Infiltrator"),
        entry("cruiser", "Pithi Infiltrator"),
        entry("frigate", "Pithi Infiltrator"),
        entry("frigate", "Pithi Infiltrator"),
        entry("frigate", "Pithi Infiltrator"),
        entry("frigate", "Pithum Ascriber"),
        { entityKind: "npc", role: "sentry_gun", factionKey: "guristas", label: "Guristas Sentry Gun" },
      ]),
      wave("wave_1", "Wave 2", "wave_cleared", [entry("destroyer", "Pithior Guerilla"), entry("destroyer", "Pithior Guerilla")]),
      wave("wave_2", "Wave 3", "wave_cleared", [
        entry("cruiser", "Pithum Ascriber"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"),
      ]),
      wave("wave_3", "Wave 4", "wave_cleared", [
        entry("destroyer", "Pithior Guerilla"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"),
      ]),
      wave("wave_4", "Wave 5", "wave_cleared", [
        entry("cruiser", "Pithum Ascriber"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"), entry("frigate", "Pithi Arrogator"),
      ]),
    ],
    waveModel: { waveCount: 5, guaranteedWaveCount: 5 },
  },
};

const rating = rules.siteRatingFromTemplate(HIDEAWAY_TEMPLATE);
assert.deepEqual(rating, { strength: 5.7, hulls: 23, source: "spawnEntries" });
const fixtures = [];
function ok(result, reason) { assert.equal(result?.success, true, reason + ": " + result?.errorMsg); return result; }
function harness({ index, typeID = 603, count = 8, extraSites = [], onGrid = null }) {
  const corp = 98001000 + index, ceo = 90000001, system = 30000142;
  let nowMs = 1_800_000_000_000;
  const repo = createTableRepository("service:playerCorporations", { strict: true });
  const fault = { armed: false, hits: 0, memberID: 0, refusedResult: null, releaseArmed: false, releaseMemberID: 0, opSaveArmed: false, allClaims: false };
  // Only a declared negative on a real ledger write; every other operation
  // reaches the canonical repository unchanged. No synthetic positive ACK.
  const ledgerRepo = { ...repo, write(table, point, value, ...rest) {
    if (fault.armed && table === "playerCorpPlanning" && value?.kind === "op" && (fault.allClaims ? point.startsWith(`/memberLedger/${corp}/`) : point === `/memberLedger/${corp}/${fault.memberID}`)) {
      fault.hits++;
      return { success: false, errorMsg: "CONTROL_LEDGER_WRITE_REFUSED_BEFORE_CACHE" };
    }
    if (fault.opSaveArmed && table === "playerCorpMembers" && point === `/ops/${corp}` &&
        Object.values(value?.ops || {}).some(op => op.status === "rallying")) {
      return { success: false, errorMsg: "CONTROL_OP_SAVE_REFUSED_BEFORE_CACHE" };
    }
    return repo.write(table, point, value, ...rest);
  }, remove(table, point, ...rest) {
    if (fault.releaseArmed && table === "playerCorpPlanning" && point === `/memberLedger/${corp}/${fault.releaseMemberID}`) {
      return { success: false, errorMsg: "CONTROL_LEDGER_RELEASE_REFUSED_BEFORE_CACHE" };
    }
    return repo.remove(table, point, ...rest);
  } };
  const store = createPlayerCorpMemberStore({ repo: ledgerRepo });
  const ledgerOwner = createMemberLedger({ repo: ledgerRepo, now: () => nowMs });
  const ledger = { ...ledgerOwner, claim(...args) {
    const result = ledgerOwner.claim(...args);
    if (args[1] === fault.memberID) fault.refusedResult = result;
    return result;
  } };
  const roster = Array.from({ length: count }, (_, i) => ({ characterID: 9_100_000 + index * 100 + i,
    corporationID: corp, careerRole: "combat", state: "active", homeSystemID: system, homeStationID: 60003760,
    activeHullID: `owner-risk-${index}-${i}`, hangar: [{ hullID: `owner-risk-${index}-${i}`, typeID, name: typeID === 603 ? "Merlin" : "Caracal" }],
    pilot: { characterName: `Owner fixture ${index}/${i}` } }));
  for (const member of roster) ok(store.saveMember(member), "save fixture member");
  const members = { listMembers: id => store.listMembers({ corporationID: id }), getMember: id => store.getMember(id),
    isMember: (id, who) => store.getMember(who)?.corporationID === id, getMemberActor: () => ({ pilotSkills: [] }), publishMember() {} };
  const ladder = [{ index: 0, hullTypeID: 603, requirements: [] }, { index: 1, hullTypeID: 621, requirements: [] }];
  const ladders = { isAvailable: () => true, getLadder: role => role === "combat" ? ladder : [], listCareers: () => ["combat"],
    listHullDoctrines: () => [603, 621].map(id => ({ doctrine: { shipTypeID: id }, careerRole: "combat" })) };
  const site = { siteID: "owner-fixture-hideaway", kind: "rat_site", name: "Guristas Hidden Hideaway",
    difficulty: 1, strength: rating.strength, hulls: rating.hulls };
  // Actual simulation owns the idle cut/hold. The unused financial adapters
  // are empty: an accidental money path fails rather than returning fake ACKs.
  let ops;
  const simulation = createSimulation({ onGrid, acceptedReleaseOf: (member, opID) => ops?.acceptedCareerRelease(member, opID), store, members, ladders, idleMining: {}, oreMarket: {}, wallets: {}, corpWallet: {}, treasury: {},
    getCorporationRecord: id => id === corp ? { corporationID: corp, ceoID: ceo } : null, DeadlineQueue, createRandom,
    now: () => nowMs, setTimer: () => null, clearTimer() {} });
  for (const member of roster) ok(simulation.track(member.characterID, nowMs), "track real idle simulation");
  fixtures.push(simulation);
  ops = createOps({ store, members, ladders, ledger, simulation, DeadlineQueue,
    getCorporationRecord: id => id === corp ? { corporationID: corp, ceoID: ceo, isNPC: false } : null,
    systemName: id => `System ${id}`, systemSecurity: () => 0.9, hullClassOf: id => ({ 603: "frigate", 621: "cruiser" })[id] || null,
    typeName: id => ({ 603: "Merlin", 621: "Caracal" })[id] || null, combatSites: () => [site, ...extraSites],
    createRandom, riskMultiplier: () => 0, now: () => nowMs, setTimer: () => null, clearTimer() {} });
  fixtures.push(ops);
  const base = { corporationID: corp, requestedByCharacterID: ceo };
  const draft = (automatic = false) => ok(ops.create({ ...base, type: "fleet", stagingSystemID: system, target: automatic ? {} : { siteID: site.siteID } }), "create op").data.op;
  function sql(opID) {
    for (const table of ["playerCorpMembers", "playerCorpPlanning"]) ok(repo.flushTableSync(table), "flush owner table " + table);
    const saved = ok(repo.readPersisted("playerCorpMembers", `/ops/${corp}`), "selected SQL op").data;
    const holds = repo.readPersisted("playerCorpPlanning", `/memberLedger/${corp}`);
    assert.ok(holds.success || holds.errorMsg === "ENTRY_NOT_FOUND", "selected ledger read is not unknown");
    const op = saved.ops[opID];
    assert.deepEqual(op, store.getOps(corp).ops[opID], "current saved op equals selected SQL");
    const simulations = {};
    for (const member of roster) {
      const selected = ok(repo.readPersisted("playerCorpMembers", `/simulation/${member.characterID}`), "selected simulation row").data;
      assert.deepEqual(selected, store.getSimulation(member.characterID), "current simulation equals selected SQL");
      simulations[member.characterID] = selected;
    }
    return { op, holds: holds.success ? holds.data : {}, corp, simulations };
  }
  function advance(ms) { nowMs += ms; return ops.processDue(nowMs); }
  function finishAdmission(opID) {
    // The public view shows pending admission while the existing worker writes
    // the accepted intent, the career cuts, then the participation evidence.
    assert.equal(ops.getOp(corp, opID).careerAdmission?.pending, true);
    for (let phase = 0; phase < 3; phase++) {
      sql(opID);
      advance(60_000);
    }
    assert.equal(ops.getOp(corp, opID).careerAdmission?.pending, undefined);
    return sql(opID);
  }
  return { corp, roster, ledger, fault, ops, base, draft, sql, simulation, store, now: () => nowMs, advance, finishAdmission };
}
test.after(async () => {
  for (const ops of fixtures) ops.stop();
  await db._shutdownPersistenceWorkerForTests();
});

test("control: eight actual saved Merlin members obtain their real holds and pass", () => {
  const h = harness({ index: 1 }), op = h.draft(), preview = h.ops.eligibility(h.corp, op.opID);
  assert.equal(preview.attending.length, 8); assert.equal(preview.strength.enough, true);
  const called = ok(h.ops.callOp({ ...h.base, opID: op.opID }), "healthy call");
  const saved = h.finishAdmission(op.opID);
  assert.equal(Object.keys(saved.holds).length, 8);
  assert.equal(called.data.attending, 8);
  assert.ok(Object.values(saved.op.attendees).every(attendee => attendee.careerHoldAck?.opID === op.opID));
});

test("a named-site call must not accept an under-strength actual squad after a real hold write refusal", () => {
  const h = harness({ index: 2 }), op = h.draft(), preview = h.ops.eligibility(h.corp, op.opID);
  assert.equal(preview.attending.length, 8); assert.equal(preview.strength.squad, 4.8); assert.equal(preview.strength.enough, true);
  const before = h.sql(op.opID);
  h.fault.memberID = h.roster.at(-1).characterID; h.fault.armed = true;
  const called = h.ops.callOp({ ...h.base, opID: op.opID });
  h.fault.armed = false;
  assert.equal(h.fault.hits, 1, "the actual ledger tried the selected claim");
  assert.equal(h.fault.refusedResult?.errorMsg, "LEDGER_NOT_SAVED");
  const saved = h.sql(op.opID), held = Object.values(saved.op.attendees);
  const actual = rules.strengthCheck({ attendees: held.map(a => ({ ...a, hullClass: "frigate", progress: 1 })), target: saved.op.target });
  assert.equal(called.success, false, "a passing eligibility snapshot must not admit the now-under-strength named squad");
  assert.equal(saved.op.status, "draft");
  assert.equal(Object.keys(saved.holds).length, 0, "unstarted claims are released");
  assert.deepEqual(saved.simulations, before.simulations, "no opHold or idle clock cut before the actual group passes");
});

test("a refused final call write releases claims without cutting the actual idle simulation", () => {
  const h = harness({ index: 5 }), op = h.draft(), before = h.sql(op.opID);
  h.fault.opSaveArmed = true;
  const called = h.ops.callOp({ ...h.base, opID: op.opID });
  h.fault.opSaveArmed = false;
  assert.equal(called.success, false);
  assert.equal(called.errorMsg, "CONTROL_OP_SAVE_REFUSED_BEFORE_CACHE");
  const saved = h.sql(op.opID);
  assert.equal(saved.op.status, "draft");
  assert.equal(Object.keys(saved.holds).length, 0);
  assert.deepEqual(saved.simulations, before.simulations);
});

test("a failed claim release stays held and reported; an ordinary retry can release it without an idle cut", () => {
  const h = harness({ index: 6 }), op = h.draft(), before = h.sql(op.opID);
  h.fault.memberID = h.roster.at(-1).characterID;
  h.fault.releaseMemberID = h.roster[0].characterID;
  h.fault.armed = true; h.fault.releaseArmed = true;
  const first = h.ops.callOp({ ...h.base, opID: op.opID });
  assert.equal(first.success, false);
  assert.deepEqual(first.data.claimReleasePending, [h.fault.releaseMemberID]);
  const held = h.sql(op.opID);
  assert.equal(Object.keys(held.holds).length, 1, "the refused release is never falsely called free");
  assert.deepEqual(held.simulations, before.simulations);
  h.fault.releaseArmed = false;
  const retry = h.ops.callOp({ ...h.base, opID: op.opID });
  h.fault.armed = false;
  assert.equal(retry.success, false, "the eighth claim still fails on this retry");
  assert.equal(Object.keys(h.sql(op.opID).holds).length, 0);
  assert.deepEqual(h.sql(op.opID).simulations, before.simulations);
});

test("the existing automatic-site policy is reapplied to the actual claimed group", () => {
  const easy = { siteID: "owner-fixture-easy", kind: "rat_site", name: "Easy fixture", difficulty: 1, strength: 3, hulls: 6 };
  const h = harness({ index: 7, extraSites: [easy] }), op = h.draft(true);
  h.fault.memberID = h.roster.at(-1).characterID; h.fault.armed = true;
  const called = h.ops.callOp({ ...h.base, opID: op.opID });
  h.fault.armed = false;
  ok(called, "the actual seven can take the existing easier site");
  const saved = h.finishAdmission(op.opID);
  assert.equal(called.data.attending, 7);
  assert.equal(saved.op.target.siteID, easy.siteID);
  assert.equal(saved.op.staging.siteID, easy.siteID);
  assert.equal(Object.keys(saved.holds).length, 7);
  assert.ok(h.roster.slice(0, 7).every(member => h.simulation.opHold(member.characterID)), "only accepted saved members get real simulation holds");
  assert.equal(h.simulation.opHold(h.roster.at(-1).characterID), null);
});

test("an initially empty roster keeps the existing empty-rally behavior", () => {
  const h = harness({ index: 8, count: 0 }), op = h.draft();
  const called = h.ops.callOp({ ...h.base, opID: op.opID });
  ok(called, "no newly rejected members: preserve the pre-existing empty call");
  assert.equal(called.data.attending, 0);
  assert.equal(h.ops.getOp(h.corp, op.opID).status, "rallying");
});

test("a group emptied by refused real claims is refused instead of using the original empty-roster exception", () => {
  const h = harness({ index: 9 }), op = h.draft(), before = h.sql(op.opID);
  assert.equal(h.ops.eligibility(h.corp, op.opID).attending.length, 8);
  h.fault.armed = true; h.fault.allClaims = true;
  const called = h.ops.callOp({ ...h.base, opID: op.opID });
  h.fault.armed = false;
  assert.equal(h.fault.hits, 8);
  assert.equal(called.success, false);
  assert.equal(called.errorMsg, "PLAYER_CORP_OP_TOO_WEAK");
  const saved = h.sql(op.opID);
  assert.equal(saved.op.status, "draft");
  assert.equal(Object.keys(saved.holds).length, 0);
  assert.deepEqual(saved.simulations, before.simulations);
});

test("a scheduled call rechecks actual claims and cancels without cutting idle simulation", () => {
  const h = harness({ index: 10 }), op = h.draft(), before = h.sql(op.opID);
  ok(h.ops.scheduleOp({ ...h.base, opID: op.opID, atMs: h.now() + 60_000 }), "schedule real op");
  h.fault.memberID = h.roster.at(-1).characterID; h.fault.armed = true;
  h.advance(60_000);
  h.fault.armed = false;
  assert.equal(h.fault.hits, 1);
  const saved = h.sql(op.opID);
  assert.equal(saved.op.status, "draft");
  assert.equal(saved.op.scheduledForMs, null);
  assert.equal(Object.keys(saved.holds).length, 0);
  assert.deepEqual(saved.simulations, before.simulations);
});


test("an individually recalled pilot completes HOME while an acknowledged fleet stays staged", () => {
  const h = harness({ index: 29 });
  const opID = h.draft().opID;
  ok(h.ops.callOp({ ...h.base, opID }), "call the group");
  const initial = h.finishAdmission(opID).op;
  assert.equal(initial.status, "running");
  const sent = h.roster.at(-1).characterID;
  for (const attendee of Object.values(initial.attendees)) {
    assert.equal(attendee.state, "staged");
    assert.equal(attendee.careerHoldAck?.opID, opID);
  }

  const ordered = ok(h.ops.sendHome({ ...h.base, opID, characterIDs: [sent] }), "send one pilot home").data.op;
  const due = ordered.attendees[sent].returnArrivesAtMs;
  assert.ok(due > h.now());
  const beforeTravel = h.sql(opID);
  assert.equal(beforeTravel.op.attendees[sent].state, "returning");
  h.advance(due - h.now());
  let home = h.sql(opID);
  for (let write = 0; write < 4 && !home.op.attendees[sent].careerRelease?.acknowledged; write++) {
    h.advance(60_000);
    home = h.sql(opID);
  }

  assert.equal(home.op.status, "running");
  assert.equal(home.op.attendees[sent].state, "home");
  assert.equal(home.op.attendees[sent].homeAtMs, due);
  assert.equal(home.op.attendees[sent].careerRelease?.acknowledged, true);
  assert.equal(home.holds[String(sent)], undefined);
  for (const attendee of Object.values(home.op.attendees).filter(row => row.characterID !== sent)) {
    assert.equal(attendee.state, "staged");
    assert.equal(attendee.careerHoldAck?.opID, opID);
    assert.equal(home.holds[String(attendee.characterID)]?.kind, "op");
  }
});

test("an acknowledged operation release wakes the returned miner’s ordinary presence once", () => {
  const wakes = [];
  const onGrid = { memberHeld() {}, windowClosed(characterID) { wakes.push(characterID); } };
  const h = harness({ index: 30, onGrid });
  const opID = h.draft().opID;
  const returning = h.roster.at(-1).characterID;
  const simulation = h.store.getSimulation(returning);
  ok(h.store.saveSimulation({ ...simulation, lastWindow: { activity: "mining" } }), "seed the miner's last completed work window");
  ok(h.ops.callOp({ ...h.base, opID }), "call the group");
  h.finishAdmission(opID);
  const ordered = ok(h.ops.sendHome({ ...h.base, opID, characterIDs: [returning] }), "send the previous miner home").data.op;
  const due = ordered.attendees[returning].returnArrivesAtMs;
  assert.deepEqual(wakes, [], "a traveling pilot is still in the operation");
  h.advance(due - h.now());
  assert.deepEqual(wakes, [], "the release is not durable yet");
  let home = h.sql(opID);
  for (let attempt = 0; attempt < 4 && !home.op.attendees[returning].careerRelease?.acknowledged; attempt++) {
    h.advance(60_000);
    home = h.sql(opID);
  }
  assert.equal(home.op.attendees[returning].careerRelease?.acknowledged, true);
  assert.equal(home.simulations[returning].hold, null);
  assert.deepEqual(wakes, [returning]);
  h.advance(60_000);
  assert.deepEqual(wakes, [returning], "a later poll does not wake the same career again");
});
