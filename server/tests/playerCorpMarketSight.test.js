"use strict";

require("./helpers/testEnv")();

// Seen regions (regional sales, S-2): a region is seen for 24 hours after a
// member has been there; a work trip's arrival marks its station's region.

const test = require("node:test");
const assert = require("node:assert/strict");

const { SIGHT_MS, createMarketSight, createSightWork } = require("../src/_secondary/playerCorporations/market/marketSight");
const { createWorkTrips } = require("../src/_secondary/playerCorporations/members/workTrips");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");

const CORP = 90000001;
const OTHER_CORP = 90000002;
const PILOT = 90000011;
const REGION_A = 10000001;
const REGION_B = 10000002;
const T0 = 1_000_000_000;

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      const prefix = `${path}/`;
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(prefix)) data[key.slice(prefix.length)] = JSON.parse(JSON.stringify(value));
      return rows[path] !== undefined ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) } : { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

function sightAt(options = {}) {
  const clock = { t: T0 };
  const repo = options.repo || memRepo();
  const sight = createMarketSight({ repo, now: () => clock.t });
  return { sight, clock, repo, again: () => createMarketSight({ repo, now: () => clock.t }) };
}

test("a region is seen from the moment a member is there, and for 24 hours only", () => {
  const { sight, clock } = sightAt();
  assert.deepEqual(sight.seenRegions(CORP), []);
  assert.equal(sight.isSeen(CORP, REGION_A), false);
  sight.see(CORP, REGION_A);
  assert.equal(sight.isSeen(CORP, REGION_A), true);
  clock.t = T0 + SIGHT_MS - 1;
  assert.equal(sight.isSeen(CORP, REGION_A), true, "still seen one millisecond before the day is up");
  clock.t = T0 + SIGHT_MS;
  assert.equal(sight.isSeen(CORP, REGION_A), false, "expired");
  assert.deepEqual(sight.seenRegions(CORP), []);
  sight.see(CORP, REGION_A);
  assert.equal(sight.isSeen(CORP, REGION_A), true, "seen again: a new day");
});

test("seeing is per corp, lists regions ascending, and takes the time given", () => {
  const { sight, clock } = sightAt();
  sight.see(CORP, REGION_B);
  sight.see(CORP, REGION_A, T0 - SIGHT_MS + 1000);
  assert.deepEqual(sight.seenRegions(CORP), [REGION_A, REGION_B]);
  assert.deepEqual(sight.seenRegions(OTHER_CORP), []);
  clock.t = T0 + 2000;
  assert.deepEqual(sight.seenRegions(CORP), [REGION_B], "the region seen earlier expired first");
});

test("bad ids see nothing", () => {
  const { sight } = sightAt();
  assert.equal(sight.see(CORP, 0), false);
  assert.equal(sight.see(0, REGION_A), false);
  assert.equal(sight.see(CORP, "x"), false);
  assert.deepEqual(sight.seenRegions(CORP), []);
});

test("the sight is saved and a new process reads it; an unreadable row is never overwritten", () => {
  const { sight, repo, again } = sightAt();
  sight.see(CORP, REGION_A);
  assert.deepEqual(repo.rows[`/marketSight/${CORP}`], { [REGION_A]: { seenAtMs: T0 } });
  assert.deepEqual(again().seenRegions(CORP), [REGION_A]);

  const broken = memRepo();
  broken.rows[`/marketSight/${CORP}`] = { [REGION_A]: { seenAtMs: T0 } };
  const read = broken.read;
  broken.read = () => {
    throw new Error("disk");
  };
  const blind = createMarketSight({ repo: broken, now: () => T0 });
  assert.equal(blind.see(CORP, REGION_B), false);
  broken.read = read;
  assert.deepEqual(broken.rows[`/marketSight/${CORP}`], { [REGION_A]: { seenAtMs: T0 } }, "nothing written over it");
});

test("a region seen again within minutes is not written again", () => {
  const { sight, repo, clock } = sightAt();
  let writes = 0;
  const write = repo.write;
  repo.write = (...args) => {
    writes += 1;
    return write(...args);
  };
  sight.see(CORP, REGION_A);
  clock.t = T0 + 60_000;
  sight.see(CORP, REGION_A);
  assert.equal(writes, 1);
  assert.equal(sight.seenRegions(CORP).length, 1);
  clock.t = T0 + 60 * 60_000;
  sight.see(CORP, REGION_A);
  assert.equal(writes, 2, "an hour later the saved time moves on");
});

test("a work trip's arrival marks the region of the stop as seen, before its work", async () => {
  const { sight } = sightAt();
  const clock = { t: T0 };
  const repo = memRepo();
  const ledger = createMemberLedger({ repo, now: () => clock.t });
  const at = { docked: true, stationID: 60000001 };
  const seenWhenWorking = [];
  const regionOf = (stationID) => (stationID === 60000009 ? REGION_B : REGION_A);
  const trips = createWorkTrips({
    repo,
    ledger,
    now: () => clock.t,
    startMove: () => ({ success: true }),
    whereIs: () => ({ ...at }),
    jumpsBetween: () => 3,
    systemOf: () => 30000001,
    onArrive: (corpID, memberID, stationID) => sight.see(corpID, regionOf(stationID)),
  });
  trips.handle("probe", async () => {
    seenWhenWorking.push(sight.seenRegions(CORP));
    return { success: true };
  });
  const started = trips.start(CORP, { memberID: PILOT }, { toStationID: 60000009, ref: "probe:1", label: "Probe", then: { action: "probe", payload: null } });
  assert.equal(started.success, true);
  await trips.tick(CORP);
  assert.deepEqual(sight.seenRegions(CORP), [], "still flying: nothing seen");
  at.stationID = 60000009;
  await trips.tick(CORP);
  assert.deepEqual(seenWhenWorking, [[REGION_B]], "seen when the action ran");
  assert.deepEqual(sight.seenRegions(CORP), [REGION_B]);
});

test("a failing arrival hook does not stop the trip's work", async () => {
  const clock = { t: T0 };
  const repo = memRepo();
  const ledger = createMemberLedger({ repo, now: () => clock.t });
  const at = { docked: true, stationID: 60000001 };
  let worked = 0;
  const trips = createWorkTrips({
    repo, ledger, now: () => clock.t,
    startMove: () => ({ success: true }),
    whereIs: () => ({ ...at }),
    jumpsBetween: () => 1,
    systemOf: () => 30000001,
    onArrive: () => {
      throw new Error("boom");
    },
  });
  trips.handle("probe", async () => {
    worked += 1;
    return { success: true };
  });
  trips.start(CORP, { memberID: PILOT }, { toStationID: 60000009, ref: "probe:1", then: { action: "probe" } });
  at.stationID = 60000009;
  await trips.tick(CORP);
  assert.equal(worked, 1);
});

test("every pass the region of each active member's station and base is seen, any career", () => {
  const { sight, clock } = sightAt();
  const regionOf = (stationID) => ({ 60000001: REGION_A, 60000009: REGION_B }[stationID] || 0);
  const members = [
    { memberID: 1, state: "active", career: "miner", homeStationID: 60000001 },
    { memberID: 2, state: "active", career: "combat", homeStationID: 60000001 },
    { memberID: 3, state: "gone", career: "miner", homeStationID: 60000009 },
  ];
  const bases = { 1: 60000001, 2: 60000009 };
  const work = createSightWork({ sight, listMembers: () => members, baseStationOf: (corpID, member) => bases[member.memberID], regionOf, now: () => clock.t });
  work.tick(CORP);
  assert.deepEqual(sight.seenRegions(CORP), [REGION_A, REGION_B], "member 2's base is in the other region; the gone member counts for nothing");
  clock.t = T0 + SIGHT_MS - 1000;
  work.tick(CORP);
  clock.t = T0 + SIGHT_MS + 5000;
  assert.deepEqual(sight.seenRegions(CORP), [REGION_A, REGION_B], "refreshed by the pass a moment before: still seen");
  members.length = 0;
  clock.t = T0 + 2 * SIGHT_MS + 10_000;
  work.tick(CORP);
  assert.deepEqual(sight.seenRegions(CORP), [], "no member there any more: it expires");
});

test("LU: seen every pass, the saved sight is rewritten every 10 minutes, so a restart loses at most that", () => {
  const { sight, clock, again } = sightAt();
  // Seen every minute for an hour by a member based there.
  for (let minute = 0; minute <= 60; minute += 1) {
    clock.t = T0 + minute * 60_000;
    sight.see(CORP, REGION_A);
  }
  // A restart now: the row read back is at most 10 minutes old.
  const restarted = again();
  clock.t = T0 + 60 * 60_000 + SIGHT_MS - 10 * 60_000;
  assert.equal(restarted.isSeen(CORP, REGION_A), true, "seen until a day after its last write, at most 10 minutes short");
  clock.t = T0 + 60 * 60_000 + SIGHT_MS;
  assert.equal(restarted.isSeen(CORP, REGION_A), false);
});

test("LU: the sight work reads the members at most once in 10 minutes per corp, and the base from the listed row", () => {
  const { sight, clock } = sightAt();
  const regionOf = (stationID) => ({ 60000001: REGION_A, 60000009: REGION_B }[stationID] || 0);
  let reads = 0;
  const members = [{ characterID: 7, state: "active", homeStationID: 60000001, base: 60000009 }];
  const work = createSightWork({
    sight, regionOf, now: () => clock.t,
    listMembers: (corpID) => { reads += 1; return corpID === CORP ? members : []; },
    baseOf: (corpID, row) => row.base,
    baseStationOf: () => { throw new Error("no lookup per member"); },
  });
  work.tick(CORP);
  assert.deepEqual(sight.seenRegions(CORP), [REGION_A, REGION_B]);
  clock.t = T0 + 9 * 60_000;
  work.tick(CORP);
  assert.equal(reads, 1, "not again within 10 minutes");
  work.tick(OTHER_CORP);
  assert.equal(reads, 2, "another corp has its own pace");
  clock.t = T0 + 10 * 60_000;
  work.tick(CORP);
  assert.equal(reads, 3);
});

test("the member store's rows (characterID, no memberID) still see their base's region", () => {
  const { sight } = sightAt();
  const regionOf = (stationID) => ({ 60000001: REGION_A, 60000009: REGION_B }[stationID] || 0);
  const members = [{ characterID: 7, state: "active", homeStationID: 60000001 }];
  const work = createSightWork({ sight, listMembers: () => members, baseStationOf: (corpID, row) => (row.memberID === 7 ? 60000009 : 60000001), regionOf });
  work.tick(CORP);
  assert.deepEqual(sight.seenRegions(CORP), [REGION_A, REGION_B]);
});
