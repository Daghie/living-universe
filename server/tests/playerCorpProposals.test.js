"use strict";

require("./helpers/testEnv")();

// Operation centers step 10: the proposals engine (playerCorporations/centers/proposals) and
// how the planner, the CEO's dismiss call and the command carry it.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createProposals, PROPOSAL_HOLD_MS } = require("../src/_secondary/playerCorporations/centers/proposals");
const { createScouting } = require("../src/_secondary/playerCorporations/centers/scouting");
const { createPlanning, setActivePlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");

const CORP = 98000001;
const CEO = 90000001;
const HOUR = 3600 * 1000;
const SYSTEMS = {
  1: { name: "Jita", security: 0.9459 },
  7: { name: "Perimeter", security: 0.8 },
  8: { name: "Maurasi", security: 0.9 },
  2: { name: "Saisio", security: 0.3 },
  4: { name: "Tama", security: 0.4 },
  5: { name: "Rancer", security: 0.5 },
  9: { name: "Outpost", security: -0.2 },
};
let stationIn = { 1: 101, 7: 107, 8: 108, 2: 102, 4: 104, 5: 105, 9: 109 };
const DIST = { "1:7": 1, "1:8": 2, "1:2": 3, "1:4": 4, "1:5": 4, "1:9": 5, "7:8": 1, "7:2": 2, "7:4": 3, "7:5": 3, "7:9": 6, "2:5": 1 };
const jumps = (a, b) => (a === b ? 0 : DIST[`${a}:${b}`] ?? DIST[`${b}:${a}`] ?? 8);
const systemsWithin = (systemID, radius) => Object.keys(SYSTEMS).map(Number)
  .filter((id) => id !== systemID && jumps(systemID, id) <= radius).map((id) => ({ systemID: id, jumps: jumps(systemID, id) }));
const securityOf = (id) => (SYSTEMS[id] ? SYSTEMS[id].security : NaN);
const systemNameOf = (id) => (SYSTEMS[id] ? SYSTEMS[id].name : String(id));
const stationsInSystem = (systemID) => (stationIn[systemID] ? [{ stationID: stationIn[systemID], stationName: `Station ${stationIn[systemID]}` }] : []);
const placeOf = (stationID) => {
  const systemID = Number(Object.keys(stationIn).find((id) => stationIn[id] === stationID)) || 0;
  return { solarSystemID: systemID, stationName: `Station ${stationID}`, systemName: systemNameOf(systemID), security: null };
};

function memoryRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => (path in rows ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) } : { success: false, data: null }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
}

const pilot = (extra) => ({
  characterID: 1, careerRole: "miner", floorKind: "mining", hullClass: "mining_frigate", floor: 0.7, stationID: 101, solarSystemID: 1,
  waiting: false, coverLost: false, ...extra,
});

function world() {
  stationIn = { 1: 101, 7: 107, 8: 108, 2: 102, 4: 104, 5: 105, 9: 109 };
  const state = {
    clock: 5_000_000_000, pilots: [], offices: [101], centerList: [], oreScore: 0, repo: memoryRepo(),
  };
  const hq = { key: "hq", stationID: 101, isHQ: true, stationName: "Station 101", solarSystemID: 1, systemName: "Jita", security: 0.9, roles: ["mining", "combat"], radius: 1, guards: 0, decommissioned: false, lost: false };
  const centers = {
    of: () => ({
      hqStationID: 101,
      centers: [hq, ...state.centerList],
      floors: { combat: { cruiser: 0.1 }, mining: { mining_frigate: 0.7 } },
    }),
    options: () => state.offices.map((stationID) => ({ stationID, label: `Station ${stationID}` })),
    placeOf,
    blockers: () => [],
  };
  const placements = {
    pilotsOf: () => state.pilots,
    miningOreScore: () => state.oreScore,
    summary: () => ({ placements: {}, counts: {} }),
    blockers: () => [],
  };
  const scouting = createScouting({ repo: state.repo, table: "t", now: () => state.clock });
  const proposals = createProposals({
    centers, placements, scouting, systemsWithin, securityOf, jumps, stationsInSystem, systemNameOf,
    oreScore: (typeID) => ({ 1230: 6, 18: 3, 5: 0 })[typeID] || 0,
    typeName: (typeID) => ({ 1230: "Veldspar", 18: "Plagioclase", 34: "Tritanium", 35: "Pyerite" })[typeID] || `type ${typeID}`,
    repo: state.repo, table: "t", now: () => state.clock,
  });
  return { state, proposals, scouting, hq };
}
const waiting = (count, extra = {}) => Array.from({ length: count }, (_, index) => pilot({ characterID: index + 1, waiting: true, ...extra }));
const kinds = (list) => list.map((entry) => entry.kind);

test("safe-base: appears only after its reason held 2 hours, names the station and the distance", () => {
  const { state, proposals } = world();
  state.pilots = waiting(3);
  assert.deepEqual(proposals.evaluate(CORP, { bottleneck: null, minerals: [] }), []);
  state.clock += PROPOSAL_HOLD_MS - 1;
  assert.deepEqual(proposals.evaluate(CORP, { bottleneck: null, minerals: [] }), [], "one ms short");
  state.clock += 1;
  const [first, ...rest] = proposals.evaluate(CORP, { bottleneck: null, minerals: [] });
  assert.equal(rest.length, 0);
  assert.equal(first.kind, "safe-base");
  assert.equal(first.title, "Open an office at Station 107");
  assert.equal(first.reason, "3 mining frigate pilots have no safe base. Perimeter (0.8) is 1 jump from Jita.");
  assert.equal(first.sinceMs, state.clock);
  assert.equal(first.stationID, 107);
  assert.match(first.id, /^[0-9a-f]{12}$/);
  // Stable over later refreshes, and saved at /proposals/<corp>.
  state.clock += HOUR;
  assert.equal(proposals.evaluate(CORP, { bottleneck: null, minerals: [] })[0].id, first.id);
  assert.equal(proposals.evaluate(CORP, { bottleneck: null, minerals: [] })[0].sinceMs, first.sinceMs);
  assert.ok(state.repo.rows[`/proposals/${CORP}`].open["safe-base"]);
});

test("a reason that stops holding for one refresh resets the 2 hour clock; when it is gone the proposal goes at once", () => {
  const { state, proposals } = world();
  const ask = () => proposals.evaluate(CORP, { bottleneck: null, minerals: [] });
  state.pilots = waiting(3);
  ask();
  state.clock += PROPOSAL_HOLD_MS - 60_000;
  state.pilots = [];
  ask();
  state.pilots = waiting(3);
  state.clock += 120_000;
  ask();
  state.clock += PROPOSAL_HOLD_MS - 60_000;
  assert.deepEqual(ask(), [], "the clock began again");
  state.clock += 60_000;
  assert.equal(ask().length, 1);
  state.pilots = [];
  assert.deepEqual(ask(), [], "dropped at once");
});

test("an existing office without the role is proposed as a role instead of a new office", () => {
  const { state, proposals, hq } = world();
  state.offices = [101, 107];
  state.centerList = [{ ...hq, key: "107", stationID: 107, isHQ: false, stationName: "Station 107", solarSystemID: 7, roles: ["trade"] }];
  state.pilots = waiting(3);
  proposals.evaluate(CORP, {});
  state.clock += PROPOSAL_HOLD_MS;
  const [entry] = proposals.evaluate(CORP, {});
  assert.equal(entry.title, "Make Station 107 a mining base");
  assert.equal(entry.stationID, 107);
  // Combat pilots get combat staging.
  const other = world();
  other.state.offices = [101, 107];
  other.state.pilots = waiting(2, { careerRole: "combat", floorKind: "combat", hullClass: "cruiser", floor: 0.1 });
  other.proposals.evaluate(CORP, {});
  other.state.clock += PROPOSAL_HOLD_MS;
  assert.equal(other.proposals.evaluate(CORP, {})[0].title, "Make Station 107 combat staging");
});

test("the strictest floor decides, else the largest group", () => {
  const { state, proposals } = world();
  // 1 frigate pilot (floor 0.7) and 4 cruiser pilots (floor 0.1) wait: 0.7 is the strictest, Perimeter (0.8) fits.
  state.pilots = [...waiting(1), ...waiting(4, { careerRole: "combat", floorKind: "combat", hullClass: "cruiser", floor: 0.1 }).map((entry, index) => ({ ...entry, characterID: 10 + index }))];
  proposals.evaluate(CORP, {});
  state.clock += PROPOSAL_HOLD_MS;
  const [entry] = proposals.evaluate(CORP, {});
  assert.match(entry.reason, /^1 mining frigate pilots have no safe base\. Perimeter/);
  // No system within 10 jumps meets floor 1.0, so the largest group's floor (0.1) is used.
  const second = world();
  second.state.pilots = [...waiting(1, { floor: 1.0 }), ...waiting(4, { careerRole: "combat", floorKind: "combat", hullClass: "cruiser", floor: 0.1 }).map((item, index) => ({ ...item, characterID: 10 + index }))];
  second.proposals.evaluate(CORP, {});
  second.state.clock += PROPOSAL_HOLD_MS;
  assert.match(second.proposals.evaluate(CORP, {})[0].reason, /^4 cruiser pilots have no safe base\. Perimeter/);
});

test("one per kind: a better candidate replaces the open one only after it held 2 hours itself", () => {
  const { state, proposals } = world();
  const ask = () => proposals.evaluate(CORP, {});
  delete stationIn[7]; // Perimeter has no station yet: Maurasi (2 jumps) is the candidate
  state.pilots = waiting(3);
  ask();
  state.clock += PROPOSAL_HOLD_MS;
  assert.equal(ask()[0].title, "Open an office at Station 108");
  stationIn[7] = 107; // a nearer candidate appears
  const openedAt = ask()[0].sinceMs;
  state.clock += PROPOSAL_HOLD_MS - 1;
  assert.equal(ask()[0].title, "Open an office at Station 108", "still the old one");
  assert.equal(ask().length, 1, "never two of one kind");
  state.clock += 1;
  const [replaced, ...rest] = ask();
  assert.equal(rest.length, 0);
  assert.equal(replaced.title, "Open an office at Station 107");
  assert.ok(replaced.sinceMs > openedAt);
});

test("a candidate that flaps resets its own hold", () => {
  const { state, proposals } = world();
  const ask = () => proposals.evaluate(CORP, {});
  delete stationIn[7];
  state.pilots = waiting(3);
  ask();
  state.clock += PROPOSAL_HOLD_MS;
  ask();
  stationIn[7] = 107;
  ask();
  state.clock += PROPOSAL_HOLD_MS - 60_000;
  delete stationIn[7];
  ask();
  stationIn[7] = 107;
  state.clock += 120_000;
  ask();
  state.clock += PROPOSAL_HOLD_MS - 60_000;
  assert.equal(ask()[0].title, "Open an office at Station 108", "Perimeter's hold began again");
  state.clock += 60_000;
  assert.equal(ask()[0].title, "Open an office at Station 107");
});

test("a dismissed proposal never returns for the same place and reason; the next candidate shows after its own hold", () => {
  const { state, proposals } = world();
  const ask = () => proposals.evaluate(CORP, {});
  state.pilots = waiting(3);
  ask();
  state.clock += PROPOSAL_HOLD_MS;
  const [open] = ask();
  assert.equal(proposals.dismiss(CORP, "nope"), false, "unknown id");
  assert.equal(proposals.dismiss(CORP, open.id), true);
  assert.deepEqual(ask(), [], "gone at once, and the next candidate has not held yet");
  state.clock += PROPOSAL_HOLD_MS - 1;
  assert.deepEqual(ask(), []);
  state.clock += 1;
  const [next] = ask();
  assert.equal(next.title, "Open an office at Station 108", "the next best place");
  // The dismissed place stays out however long it lasts.
  state.clock += 100 * HOUR;
  assert.equal(ask()[0].title, "Open an office at Station 108");
  assert.equal(proposals.dismiss(CORP, open.id), false, "no longer open");
  assert.ok(Object.keys(state.repo.rows[`/proposals/${CORP}`].dismissed).includes(`safe-base:107:mining_frigate`));
  // The same place for another hull class is another reason.
  state.pilots = waiting(3, { careerRole: "combat", floorKind: "combat", hullClass: "cruiser", floor: 0.1 });
  ask();
  state.clock += PROPOSAL_HOLD_MS;
  assert.ok(ask().length >= 1);
});

test("ore: needs minerals short, no mining base with ore, and a scouted system; says what it reprocesses into", () => {
  const { state, proposals, scouting } = world();
  state.pilots = [pilot({ characterID: 1, stationID: 101, floor: 0.0, hullClass: "barge" })];
  const input = { minerals: [{ typeID: 34, short: 500 }, { typeID: 35, short: 20 }] };
  scouting.record({ corporationID: CORP, systemID: 2, atMs: state.clock - 3 * HOUR, sites: { data: 2, relic: 0, combat: 1, gas: 0 }, ore: [1230, 18, 5] });
  scouting.record({ corporationID: CORP, systemID: 4, atMs: state.clock, sites: { data: 0, relic: 0, combat: 0, gas: 0 }, ore: [18] });
  scouting.record({ corporationID: CORP, systemID: 9, atMs: state.clock, sites: { data: 0, relic: 0, combat: 0, gas: 0 }, ore: [1230] });
  proposals.evaluate(CORP, input);
  state.clock += PROPOSAL_HOLD_MS;
  const [entry] = proposals.evaluate(CORP, input);
  assert.equal(entry.kind, "ore");
  // Saisio has the best ore (Veldspar 6); Outpost (-0.2) is under the barge floor.
  assert.equal(entry.title, "Open an office at Station 102");
  assert.equal(entry.reason, "Veldspar, Plagioclase there reprocess into Tritanium, Pyerite the plans lack. Scouted 5h ago: 2 data, 1 combat sites; ore Veldspar, Plagioclase, type 5.");
  // A mining base that already holds ore for the shortfall: no proposal, at once.
  state.oreScore = 3;
  assert.deepEqual(proposals.evaluate(CORP, input), []);
  // Shortfall unknown (no stock read): the proposal state is left alone.
  state.oreScore = 0;
  proposals.evaluate(CORP, input);
  state.clock += PROPOSAL_HOLD_MS;
  assert.equal(proposals.evaluate(CORP, input).length, 1);
  assert.equal(proposals.evaluate(CORP, { minerals: null }).length, 1);
});

test("ore: an existing office without the mining role is proposed as the mining role; unscouted or stale systems are not", () => {
  const { state, proposals, scouting, hq } = world();
  state.offices = [101, 102];
  state.centerList = [{ ...hq, key: "102", stationID: 102, isHQ: false, stationName: "Station 102", solarSystemID: 2, roles: ["combat"] }];
  state.pilots = [pilot({ floor: 0.0, hullClass: "barge" })];
  const input = { minerals: [{ typeID: 34, short: 500 }] };
  scouting.record({ corporationID: CORP, systemID: 2, atMs: state.clock - 8 * 24 * HOUR, sites: {}, ore: [1230] });
  proposals.evaluate(CORP, input);
  state.clock += PROPOSAL_HOLD_MS;
  assert.deepEqual(proposals.evaluate(CORP, input), [], "scouted more than 7 days ago");
  scouting.record({ corporationID: CORP, systemID: 2, atMs: state.clock, sites: {}, ore: [1230] });
  proposals.evaluate(CORP, input);
  state.clock += PROPOSAL_HOLD_MS;
  assert.equal(proposals.evaluate(CORP, input)[0].title, "Make Station 102 a mining base");
});

test("deeper: 3 pilots 0.3 or more above their floor; the lowest security within their floor, with the bounty bands", () => {
  const { state, proposals } = world();
  const cruisers = (count, extra = {}) => Array.from({ length: count }, (_, index) => pilot({
    characterID: index + 1, careerRole: "combat", floorKind: "combat", hullClass: "cruiser", floor: 0.1, stationID: 107, solarSystemID: 7, ...extra,
  }));
  state.pilots = cruisers(2);
  proposals.evaluate(CORP, {});
  state.clock += PROPOSAL_HOLD_MS;
  assert.deepEqual(proposals.evaluate(CORP, {}), [], "2 pilots are not enough");
  state.pilots = cruisers(3, { solarSystemID: 4, stationID: 104 });
  proposals.evaluate(CORP, {});
  state.clock += PROPOSAL_HOLD_MS;
  assert.deepEqual(proposals.evaluate(CORP, {}), [], "at 0.4 only 0.1 would qualify, and no system within 5 jumps is that low");
  state.pilots = cruisers(3);
  proposals.evaluate(CORP, {});
  state.clock += PROPOSAL_HOLD_MS;
  const [entry] = proposals.evaluate(CORP, {});
  assert.equal(entry.kind, "deeper");
  assert.equal(entry.title, "Open a combat staging at Station 102");
  assert.equal(entry.reason, "3 cruiser pilots rat in 0.8 (bounties 4,000-13,000 ISK a rat). Saisio (0.3) is within their floor: 10,000-117,500 ISK a rat.");
});

test("deeper: miners, the largest group wins, and an existing office is offered as the role", () => {
  const { state, proposals, hq } = world();
  state.offices = [101, 102];
  state.centerList = [{ ...hq, key: "102", stationID: 102, isHQ: false, stationName: "Station 102", solarSystemID: 2, roles: [] }];
  const barges = (count, id0, extra) => Array.from({ length: count }, (_, index) => pilot({
    characterID: id0 + index, hullClass: "barge", floor: 0.0, stationID: 107, solarSystemID: 7, ...extra,
  }));
  state.pilots = [...barges(3, 1), ...barges(4, 20, { hullClass: "exhumer", floor: -0.3 })];
  proposals.evaluate(CORP, {});
  state.clock += PROPOSAL_HOLD_MS;
  const list = proposals.evaluate(CORP, {});
  assert.equal(list.length, 1, "only one deeper proposal");
  assert.equal(list[0].title, "Make Station 102 a mining base");
  assert.match(list[0].reason, /^4 exhumer pilots mine in 0\.8; Saisio \(0\.3\) is within their floor\.$/);
});

test("haulers: the bottleneck is one proposal, after 2 hours, and goes when the bottleneck goes", () => {
  const { state, proposals } = world();
  const bottleneck = { kind: "haulers", waitMin: 90, previousMin: 40, since: state.clock, text: "Deliveries waited 90 min for a Hauler (40 min before)." };
  assert.deepEqual(proposals.evaluate(CORP, { bottleneck }), []);
  state.clock += PROPOSAL_HOLD_MS;
  const [entry] = proposals.evaluate(CORP, { bottleneck });
  assert.deepEqual([entry.kind, entry.title, entry.reason, entry.stationID], ["haulers", "One more Hauler pilot", bottleneck.text, null]);
  assert.deepEqual(proposals.evaluate(CORP, { bottleneck: null }), []);
  // Absent bottleneck data (step 8b off) leaves state alone and shows none.
  assert.deepEqual(proposals.evaluate(CORP, {}), []);
});

test("proposals list in kind order, one per kind", () => {
  const { state, proposals } = world();
  const bottleneck = { text: "Slow." };
  state.pilots = waiting(3);
  proposals.evaluate(CORP, { bottleneck });
  state.clock += PROPOSAL_HOLD_MS;
  const list = proposals.evaluate(CORP, { bottleneck });
  assert.deepEqual(kinds(list), ["safe-base", "haulers"]);
});

// ---- planning, the dismiss call and the command ----

function planningWith(state, proposals, hq) {
  const mails = [];
  const centers = {
    of: () => ({ hqStationID: 101, centers: [hq], floors: { combat: {}, mining: {} } }),
    options: () => [{ stationID: 101, label: "HQ" }],
    blockers: () => [],
    placeOf,
  };
  const planning = createPlanning({
    listGoals: () => [],
    corpStock: { read: () => ({ items: {}, blueprints: [], stationID: 101, note: null }) },
    staticData: { getBlueprintForProduct: () => null, getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null },
    readMembers: () => [],
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, corporationName: "Test", ceoID: CEO, stationID: 101 } : null),
    sendMail: (mail) => { mails.push(mail); return { success: true }; },
    repo: memoryRepo(),
    now: () => state.clock,
    refreshMs: 60_000,
    centers,
    placements: { summary: () => ({ placements: {}, counts: {} }), blockers: () => [] },
    proposals,
  });
  return { planning, mails };
}

test("plans.centers.proposals carries the list; it is never a blocker or a mail", () => {
  const { state, proposals, hq } = world();
  state.pilots = waiting(3);
  const { planning, mails } = planningWith(state, proposals, hq);
  assert.deepEqual(planning.refresh(CORP).centers.proposals, []);
  state.clock += PROPOSAL_HOLD_MS;
  const plans = planning.refresh(CORP);
  assert.equal(plans.centers.proposals.length, 1);
  assert.equal(plans.centers.proposals[0].title, "Open an office at Station 107");
  assert.deepEqual(plans.ceoBlockers, [], "not a blocker");
  assert.deepEqual(mails, [], "not mailed");
  assert.equal(JSON.stringify(plans.ceoBlockers).includes("Open an office"), false);
});

test("planning.dismissProposal is CEO only and refuses an unknown id; DismissProposal replies", () => {
  const { state, proposals, hq } = world();
  state.pilots = waiting(3);
  const { planning } = planningWith(state, proposals, hq);
  planning.refresh(CORP);
  state.clock += PROPOSAL_HOLD_MS;
  const [open] = planning.refresh(CORP).centers.proposals;
  assert.deepEqual(planning.dismissProposal({ corporationID: CORP, characterID: 5, id: open.id }), { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" });
  assert.deepEqual(planning.dismissProposal({ corporationID: CORP, characterID: CEO, id: "zzz" }), { success: false, errorMsg: "PLAYER_CORP_PROPOSAL_UNKNOWN" });
  assert.deepEqual(planning.dismissProposal({ corporationID: 1, characterID: CEO, id: open.id }), { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" });
  setActivePlanning(planning);
  try {
    const { DismissProposal } = buildCorpDependencies().calls;
    const input = { corporationID: CORP, characterID: CEO, payload: { id: open.id } };
    assert.deepEqual(DismissProposal({ ...input, characterID: 5 }), { ok: false, message: "Only the CEO can change operation centers." });
    assert.deepEqual(DismissProposal({ ...input, payload: { id: "zzz" } }), { ok: false, message: "That proposal is gone." });
    assert.deepEqual(DismissProposal(input), { ok: true, message: "Dismissed. It will not be proposed again." });
    assert.deepEqual(planning.describe(CORP).centers.proposals, [], "gone from the list at once");
    assert.deepEqual(DismissProposal(input), { ok: false, message: "That proposal is gone." });
  } finally {
    setActivePlanning(null);
  }
  assert.deepEqual(buildCorpDependencies().calls.DismissProposal({ corporationID: CORP, characterID: CEO, payload: { id: "x" } }),
    { ok: false, message: "Corp planning is not running on this server." });
});
