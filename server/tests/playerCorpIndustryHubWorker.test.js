"use strict";

require("./helpers/testEnv")();

// Operation centers step 11a: the industry worker installs a batch at the
// station the job board gave it, from a stand-in session docked there, with
// that office's divisions; a member claims only batches at its base.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { createIndustryUse } = require("../src/_secondary/playerCorporations/jobs/industryUse");

const CORP = 98000001;
const HQ = 60000001;
const HUB = 60000002;
const OFFICE = { [HQ]: 500, [HUB]: 600 };
const SKILL = 3380;
const MEMBER_HQ = 2129000114;
const MEMBER_HUB = 2129000115;

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      const prefix = `${path}/`;
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(prefix)) data[key.slice(prefix.length)] = value;
      return rows[path] !== undefined ? { success: true, data: rows[path] } : { success: true, data };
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

function setup({ jobs, members, baseOf = null, facilities = { [HQ]: { 1: true }, [HUB]: { 1: true, 5: true } }, blueprints = [] }) {
  const repo = memRepo();
  const reservations = createReservations({ repo });
  const getCorporationRecord = () => ({ corporationID: CORP, ceoID: 1, stationID: HQ });
  const divisions = createDivisions({ getCorporationRecord });
  const installs = [];
  const sessionsAt = [];
  const state = { jobs: {}, next: 900 };
  const industry = {
    resolveFacilityLocations: (facilityID, ownerID) => [115, 116, 117, 118].map((flagID) => ({ itemID: OFFICE[facilityID], flagID, ownerID })),
    getBlueprintState: (itemID) => ({ jobID: (Object.values(state.jobs).find((job) => job.blueprintID === itemID && job.status === 1) || {}).jobID || null }),
    getJobByID: (jobID) => state.jobs[jobID] || null,
    installIndustryJob: async (session, request) => {
      installs.push({ session, request });
      const jobID = state.next++;
      state.jobs[jobID] = { jobID, installerID: session.characterID, status: 1, blueprintID: request.blueprintID };
      return { success: true, data: { jobID } };
    },
    deliverIndustryJob: async (session, jobID) => {
      state.jobs[jobID].status = 101;
    },
  };
  const board = { jobs: jobs.map((job) => ({ ...job })), claimed: [], blueprints };
  const planning = {
    refresh() {
      board.jobs = board.jobs.filter((job) => !reservations.list(CORP).some((entry) => entry.key === job.key));
    },
    getBoard: () => board,
    claimJob({ corporationID, jobKey, memberID }) {
      const claimed = reservations.claim({ corporationID, job: { key: jobKey }, memberID, board });
      if (claimed.success) this.refresh();
      return claimed;
    },
  };
  const standIn = {
    available: true,
    rolesFor: () => 7n,
    sessionFor: (characterID, options) => {
      sessionsAt.push([characterID, options.stationID || 0]);
      const stationID = options.stationID || HQ;
      return { success: true, data: { session: { characterID, corporationID: CORP, stationID, solarsystemid2: 30000000 + (stationID % 10) }, station: { stationID } } };
    },
  };
  const use = createIndustryUse({ repo });
  const worker = createIndustryWorker({
    planning,
    reservations,
    divisions,
    standIn,
    readMembers: () => members,
    staticData: { getType: (typeID) => ({ typeID, name: `Type ${typeID}`, categoryID: 17 }), getBlueprintForProduct: () => null },
    industry: () => industry,
    facility: (facilityID) => ({ activities: facilities[facilityID] || {} }),
    blueprintDefinition: () => ({ activities: { research_material: { skills: [] }, copying: { skills: [] } }, productTypeID: 500 }),
    baseStationOf: baseOf,
    hqStationOf: () => HQ,
    industryUse: use,
    log: { warn() {} },
  });
  return { worker, reservations, installs, sessionsAt, repo, use, state, board };
}

const job = (key, stationID, extra = {}) => ({
  key, nodeKey: key.split("#")[0], goalID: "g", kind: "manufacture", typeID: 500, runs: 2, status: "ready",
  blueprint: { itemID: Number(key.split("/")[1][0]) + 800, typeID: 1500, isCopy: false, me: 0, te: 0 },
  inputs: [{ typeID: 34, quantity: 200 }], skills: [{ typeID: SKILL, level: 1 }], ...(stationID ? { stationID } : {}), ...extra,
});
const industrialist = (memberID) => ({ memberID, name: `Ind ${memberID}`, career: "industrialist", skills: { [SKILL]: 5 } });
const baseByMember = (map) => (corporationID, member) => map[member.memberID] || 0;

test("a batch at a hub is installed from a session docked there, with that office's divisions, and its use is recorded there", async () => {
  const w = setup({
    jobs: [job("g/1#0", HUB)],
    members: [industrialist(MEMBER_HUB)],
    baseOf: baseByMember({ [MEMBER_HUB]: HUB }),
  });
  await w.worker.tick(CORP);
  assert.equal(w.installs.length, 1);
  const { session, request } = w.installs[0];
  assert.equal(session.stationID, HUB, "a stand-in docked at the hub");
  // The install session first; the member is free after it and looks for science work from its base.
  assert.equal(w.sessionsAt[0][1], HUB);
  assert.ok(w.sessionsAt.every(([, stationID]) => stationID === HUB));
  assert.equal(request.facilityID, HUB);
  assert.equal(request.inputLocation.itemID, OFFICE[HUB], "inputs from the hub office's Industry division");
  assert.equal(request.outputLocation.itemID, OFFICE[HUB], "outputs land in the hub office's divisions");
  assert.equal(request.solarSystemID, 30000002);
  assert.equal(w.reservations.list(CORP)[0].stationID, HUB, "the claim keeps the station");
  assert.deepEqual(w.use.targetsByStation(CORP), { [HUB]: [{ typeID: 34, quantity: 200 }] });
});

test("a member claims only the batches at its base station; the HQ is the base when it has none", async () => {
  const w = setup({
    jobs: [job("g/1#0", HUB), job("g/2#0", HQ)],
    members: [industrialist(MEMBER_HQ), industrialist(MEMBER_HUB)],
    baseOf: baseByMember({ [MEMBER_HUB]: HUB, [MEMBER_HQ]: HQ }),
  });
  await w.worker.tick(CORP);
  const byMember = Object.fromEntries(w.installs.map((entry) => [entry.session.characterID, entry.session.stationID]));
  assert.deepEqual(byMember, { [MEMBER_HQ]: HQ, [MEMBER_HUB]: HUB });
  // A member whose base has no batch takes none.
  const idle = setup({ jobs: [job("g/1#0", HUB)], members: [industrialist(MEMBER_HQ)], baseOf: baseByMember({ [MEMBER_HQ]: HQ }) });
  await idle.worker.tick(CORP);
  assert.equal(idle.installs.length, 0);
  assert.equal(idle.board.jobs.length, 1, "left on the board for a member based there");
});

test("with no station on the batch or no base service the worker is as before: any member, the HQ session", async () => {
  const w = setup({ jobs: [job("g/1#0", 0)], members: [industrialist(MEMBER_HQ)], baseOf: null });
  await w.worker.tick(CORP);
  assert.equal(w.installs.length, 1);
  assert.ok(w.sessionsAt.length >= 1 && w.sessionsAt.every((entry) => entry[0] === MEMBER_HQ && entry[1] === 0), "no stationID asked for");
  assert.deepEqual(w.use.targetsByStation(CORP), {}, "a batch with no station records no use");
  assert.equal(w.reservations.list(CORP)[0].stationID, undefined);
  const noBase = setup({ jobs: [job("g/1#0", HUB)], members: [industrialist(MEMBER_HQ)], baseOf: null });
  await noBase.worker.tick(CORP);
  assert.equal(noBase.installs.length, 1, "without a base service any member may claim");
  assert.equal(noBase.installs[0].session.stationID, HUB);
});

test("copying and research claim the blueprints at the member's base, with the activity checked at that station", async () => {
  const blueprints = [
    { itemID: 71, typeID: 1500, isCopy: false, runs: -1, materialEfficiency: 0, timeEfficiency: 0, inJob: false, stationID: HQ },
    { itemID: 72, typeID: 1500, isCopy: false, runs: -1, materialEfficiency: 0, timeEfficiency: 0, inJob: false, stationID: HUB },
  ];
  const w = setup({
    jobs: [job("g/1#0", HQ, { status: "waiting", blueprint: { itemID: 71, typeID: 1500 } })],
    members: [industrialist(MEMBER_HUB)],
    baseOf: baseByMember({ [MEMBER_HUB]: HUB }),
    facilities: { [HQ]: {}, [HUB]: { 3: true, 4: true, 5: true } },
    blueprints,
  });
  await w.worker.tick(CORP);
  assert.equal(w.installs.length, 1);
  assert.equal(w.installs[0].request.blueprintID, 72, "the blueprint at the hub, not the one at the HQ");
  assert.equal(w.installs[0].request.facilityID, HUB);
  assert.equal(w.installs[0].request.activityID, 4, "ME research");
  assert.equal(w.reservations.list(CORP)[0].stationID, HUB);
  // The hub offers no research: nothing is claimed, and the HQ's blueprint is not used from there.
  const none = setup({
    jobs: [job("g/1#0", HQ, { status: "waiting", blueprint: { itemID: 71, typeID: 1500 } })],
    members: [industrialist(MEMBER_HUB)],
    baseOf: baseByMember({ [MEMBER_HUB]: HUB }),
    facilities: { [HQ]: { 3: true, 4: true }, [HUB]: {} },
    blueprints,
  });
  await none.worker.tick(CORP);
  assert.equal(none.installs.length, 0);
  assert.match(none.worker.recentFailures(CORP)[0].reason, /research station has no research or copying facility/);
});
