"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberDetail, setActiveMemberDetail } = require("../src/_secondary/playerCorporations/members/memberDetail");
const { createSkillTraining } = require("../src/_secondary/playerCorporations/playerCorpTraining");
const { buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");

// The real skill training on a flat curve: a level is 60 skill points and one
// skill point trains a minute, so a level takes an hour. No prerequisites.
const NAMES = { 1: "Mining", 2: "Mining Frigate", 3: "CPU Management" };
const training = createSkillTraining({
  skillTrainingMath: {
    normalizeSkillRank: (rank) => Number(rank) || 1,
    getPrimaryAttributeID: () => 165,
    getSecondaryAttributeID: () => 166,
    normalizeCharacterAttributes: () => ({ 165: 0.5, 166: 1 }),
    getGlobalTrainingSpeedMultiplier: () => 1,
    getSkillPointsForLevel: (rank, level) => 60 * Math.max(0, Math.min(5, level)),
    getSkillLevelForPoints: (rank, points) => Math.min(5, Math.floor(points / 60)),
  },
  liveFittingState: {
    getTypeAttributeValue: () => 1,
    getRequiredSkillRequirements: () => [],
  },
  typeName: (typeID) => NAMES[typeID] || null,
});
const sp = (level) => 60 * level;

function rung(step, hullTypeID, hullName, requirements, extra = {}) {
  return { rungID: `miner_${step}`, step, label: `Miner ${step} (${hullName})`, hullTypeID, hullName, requirements,
    fit: { fittingID: step, name: `[Auto Corp] Miner ${step}` }, modules: [{ typeID: 900 + step, quantity: step }], ...extra };
}

const LADDER = [
  rung(1, 32880, "Venture", [{ typeID: 1, level: 1 }]),
  rung(2, 32881, "Pioneer", [{ typeID: 1, level: 3 }, { typeID: 2, level: 1 }]),
  rung(3, 32882, "Porpoise", [{ typeID: 1, level: 4 }, { typeID: 3, level: 2 }]),
  rung(4, 32883, "Orca", [{ typeID: 1, level: 5 }]),
];

function fakeLadders(overrides = {}) {
  return {
    getLadder: (career) => (career === "combat" ? [rung(1, 600, "Tristan", [{ typeID: 3, level: 1 }], { rungID: "combat_1" })] : LADDER),
    getBranchLadder: () => [],
    branchesFor: () => [],
    listCareers: () => ["miner", "combat"],
    trainingPlan: () => null,
    // Step 3's fit needs more CPU than its plan gives.
    fitOnlines: (member, target, skills) => (target.step === 3
      ? { ok: false, reason: "cpu", detail: "It uses 348 tf; has 311.9 tf." } : { ok: true }),
    ...overrides,
  };
}

const MEMBER = {
  characterID: 90000001, corporationID: 98000001, careerRole: "miner", skills: { 1: sp(1) },
  hangar: [{ hullID: "h1", typeID: 32880 }], activeHullID: "h1",
};

function detail({ member = MEMBER, ladders = fakeLadders() } = {}) {
  return createMemberDetail({ getMember: (id) => (id === member.characterID ? member : null), ladders, training,
    typeName: (typeID) => `Module ${typeID}` });
}

test("a member's fits: flying, in training, too heavy and not yet, in ladder order", () => {
  const data = detail().describe(98000001, 90000001);
  assert.deepEqual(data.fits.map((fit) => fit.state), ["flying", "training", "too_heavy", "not_yet"]);
  const [flying, next, heavy, later] = data.fits;
  assert.equal(flying.hull, "Venture");
  assert.equal(flying.fit, "[Auto Corp] Miner 1");
  assert.deepEqual(flying.modules, ["Module 901"]);
  assert.deepEqual(next.missing, ["Mining Frigate I", "Mining III"]);
  assert.equal(next.seconds, 3 * 3600, "no plan: two Mining levels and one Mining Frigate level, an hour each");
  assert.equal(heavy.detail, "It uses 348 tf; has 311.9 tf.");
  assert.deepEqual(heavy.modules, ["3x Module 903"]);
  assert.equal(later.seconds, undefined);
  assert.equal(data.all, false);
});

test("the next step's time runs along the corp skill plan, or is unknown when the plan never reaches it", () => {
  // The plan trains CPU Management I first: an hour more than the shortest queue.
  const plan = [{ typeID: 3, level: 1 }, { typeID: 1, level: 3 }, { typeID: 2, level: 1 }];
  const planned = detail({ ladders: fakeLadders({ trainingPlan: () => plan }) }).describe(98000001, 90000001);
  assert.deepEqual({ state: planned.fits[1].state, seconds: planned.fits[1].seconds }, { state: "training", seconds: 4 * 3600 });
  const short = detail({ ladders: fakeLadders({ trainingPlan: () => [{ typeID: 1, level: 3 }] }) }).describe(98000001, 90000001);
  assert.deepEqual({ state: short.fits[1].state, seconds: short.fits[1].seconds }, { state: "training", seconds: null });
});

test("a step's fit is checked with the member's own skills as well as the step's", () => {
  // Step 3's fit onlines with CPU Management III; the step needs only II and the member has IV.
  const ladders = fakeLadders({
    fitOnlines: (member, target, skills) => (target.step === 3 && training.levelOf(skills, 3) < 3 ? { ok: false, detail: "cpu" } : { ok: true }),
  });
  const strong = { ...MEMBER, skills: { 1: sp(1), 3: sp(4) } };
  assert.equal(detail({ member: strong, ladders }).describe(98000001, 90000001).fits[2].state, "not_yet");
  assert.equal(detail({ ladders }).describe(98000001, 90000001).fits[2].state, "too_heavy");
});

test("a step trained for whose fit won't online is not flying; the member stays below", () => {
  const ladders = fakeLadders({ fitOnlines: (member, target) => (target.step === 2 ? { ok: false, detail: "cpu" } : { ok: true }) });
  const member = { ...MEMBER, skills: { 1: sp(3), 2: sp(1) }, hangar: [{ hullID: "h2", typeID: 32881 }], activeHullID: "h2" };
  const states = detail({ member, ladders }).describe(98000001, 90000001).fits.map((fit) => fit.state);
  assert.deepEqual(states.slice(0, 2), ["ready", "too_heavy"]);
});

test("a branch hull flies the rung it was fitted for", () => {
  const branch = [rung(1, 700, "Destroyer", [{ typeID: 1, level: 1 }], { rungID: "salvage_1", branchID: "salvage" }),
    rung(2, 700, "Destroyer", [{ typeID: 1, level: 1 }], { rungID: "salvage_2", branchID: "salvage" })];
  const ladders = fakeLadders({ branchesFor: () => ["salvage"], getBranchLadder: () => branch });
  const member = { ...MEMBER, hangar: [{ hullID: "h3", typeID: 700, branchID: "salvage", rungID: "salvage_1" }], activeHullID: "h3" };
  const fits = detail({ member, ladders }).describe(98000001, 90000001).fits.filter((fit) => fit.branch);
  assert.deepEqual(fits.map((fit) => fit.state), ["flying", "ready"]);
});

test("a Hauler, whose sub owns its ships, trains and flies its own ladder, not the main one", () => {
  const hauler = [rung(1, 648, "Badger", [{ typeID: 2, level: 1 }], { rungID: "hauler_1", branchID: "hauler" })];
  const ladders = fakeLadders({ branchesFor: () => ["hauler"], getBranchLadder: () => hauler });
  const member = { ...MEMBER, careerRole: "industrialist", subOccupation: "hauler" };
  const fits = detail({ member, ladders }).describe(98000001, 90000001).fits;
  assert.deepEqual(fits.filter((fit) => !fit.branch).map((fit) => fit.state), ["ready", "not_yet", "too_heavy", "not_yet"]);
  assert.deepEqual(fits.filter((fit) => fit.branch).map((fit) => [fit.state, fit.seconds]), [["training", 3600]]);
});

test("with all, the other careers' fits follow, marked other", () => {
  const data = detail().describe(98000001, 90000001, { all: true });
  assert.equal(data.fits.length, 5);
  assert.deepEqual({ other: data.fits[4].other, hull: data.fits[4].hull, state: data.fits[4].state },
    { other: true, hull: "Tristan", state: "training" });
});

test("a member of another corp, or none, gets nothing", () => {
  assert.equal(detail().describe(98000002, 90000001), null);
  assert.equal(detail().describe(98000001, 90000002), null);
});

test("calls.GetMemberDetail answers from the active detail and refuses cleanly", () => {
  const { calls } = buildCorpDependencies();
  setActiveMemberDetail(null);
  assert.equal(calls.GetMemberDetail({ corporationID: 98000001, payload: { characterID: 90000001 } }).ok, false);
  setActiveMemberDetail(detail());
  try {
    const reply = calls.GetMemberDetail({ corporationID: 98000001, payload: { characterID: 90000001 } });
    assert.equal(reply.ok, true);
    assert.equal(reply.data.fits.length, 4);
    assert.match(calls.GetMemberDetail({ corporationID: 98000001, payload: { characterID: 90000002 } }).message, /not in your corporation/);
  } finally {
    setActiveMemberDetail(null);
  }
});

test("calls.GetMemberDetail adds the member's history when asked, and can skip the fits", () => {
  const { createMemberStats, setActiveMemberStats } = require("../src/_secondary/playerCorporations/stats/memberStats");
  const { calls } = buildCorpDependencies();
  const stats = createMemberStats({ repo: { read: () => ({ success: false }), write: () => ({ success: true }) }, setTimer: () => null });
  stats.addEvent(98000001, 90000001, { kind: "step", text: "Reached Miner 2" });
  stats.addWork(98000001, 90000001, { work: "mining", day: { earned: 10, windows: 1 }, isk: 10 });
  setActiveMemberDetail(detail());
  setActiveMemberStats(stats);
  try {
    const reply = calls.GetMemberDetail({ corporationID: 98000001, payload: { characterID: 90000001, fits: false, stats: { range: 30, kinds: ["step"] } } });
    assert.equal(reply.ok, true);
    assert.equal(reply.data.fits, undefined);
    assert.equal(reply.data.stats.days.length, 30);
    assert.deepEqual(reply.data.stats.events.map((event) => event.text), ["Reached Miner 2"]);
    assert.equal(reply.data.stats.totals.earned, 10);
    assert.equal(calls.GetMemberDetail({ corporationID: 98000001, payload: { characterID: 90000001 } }).data.stats, undefined);
  } finally {
    setActiveMemberDetail(null);
    setActiveMemberStats(null);
  }
});

// PI phase 7: the Work tab's Planets card, from colony records and the pickup log.
const WEEK = 7 * 24 * 3600 * 1000;
const PI_NOW = Date.UTC(2026, 10, 12, 12, 0, 0);

function piDetail({ records = [], lines = [], pilot = true, hangar = [], trip = null, busy = false, colonies = {}, flyingTo = null } = {}) {
  const member = { ...MEMBER, hangar, pilot: { characterName: "Ann Pilot" } };
  const ladders = fakeLadders({ isPiPilot: () => pilot, piHullTypeIDs: () => new Set([655]) });
  return createMemberDetail({
    getMember: (id) => (id === member.characterID ? member : null), ladders, training, now: () => PI_NOW,
    typeName: (typeID) => (typeID === 655 ? "Occator" : `Module ${typeID}`),
    pi: {
      colonies: { list: (corporationID, characterID) => (corporationID === 98000001 && characterID === 90000001 ? records : []), ...colonies },
      pickups: { recent: (corporationID, characterID) => lines.filter((line) => line.characterID === characterID), describeMember: () => trip, isBusy: () => busy,
        isPlanetFlying: (corporationID, characterID, planetID) => planetID === flyingTo },
      planetName: (planetID) => (planetID === 40900001 ? "Alpha I" : null),
    },
  });
}

const colony = (planetID, extra = {}) => ({
  // Picked 12 h ago: with the 48 h pickup the next one is 36 h away (not due).
  planetID, solarSystemID: 30900001, kind: "extraction", product: 2398, perHour: 10, setupPaid: true,
  setupPaidAt: PI_NOW - 2 * WEEK, lastPickupAt: PI_NOW - 12 * 3600 * 1000, ...extra,
});

test("a member who is not a PI pilot and has no colony gets no pi block, with or without the fits", () => {
  const view = piDetail({ pilot: false });
  assert.equal(view.describe(98000001, 90000001).pi, undefined);
  assert.deepEqual(view.describe(98000001, 90000001, { fits: false }), {});
});

test("a PI pilot with no colony yet gets an empty planet list and its ship", () => {
  const data = piDetail({ hangar: [{ hullID: "p1", typeID: 655 }] }).describe(98000001, 90000001, { fits: false });
  assert.deepEqual(data.pi, { ship: "Occator", trip: null, waiting: 0, planets: [] });
});

test("one colony: the rate a week, the next pickup two days after the last, and the last pickup's goods and tax", () => {
  const lines = [
    { characterID: 90000001, planetID: 40900001, stage: "failed", goods: [], atMs: PI_NOW - 1 },
    { characterID: 90000001, planetID: 40900001, stage: "done", setup: false, goods: [{ typeID: 2398, quantity: 700 }, { typeID: 2399, quantity: 5 }], tax: { import: 20, export: 150.5 }, atMs: PI_NOW - 3 * 24 * 3600 * 1000 },
    { characterID: 90000001, planetID: 40900001, stage: "done", setup: false, goods: [{ typeID: 2398, quantity: 1 }], tax: { import: 0, export: 1 }, atMs: PI_NOW - 20 * 24 * 3600 * 1000 },
  ];
  const data = piDetail({ records: [colony(40900001)], lines, trip: "on a PI pickup at Alpha I" }).describe(98000001, 90000001, { fits: false });
  assert.equal(data.pi.trip, "on a PI pickup at Alpha I");
  assert.equal(data.pi.waiting, 0);
  assert.deepEqual(data.pi.planets, [{
    planetID: 40900001, name: "Alpha I", systemID: 30900001, kind: "extraction", product: 2398, perWeek: 1680, built: true,
    nextPickupAt: PI_NOW + 36 * 3600 * 1000,
    full: false,
    flying: false,
    last: { at: PI_NOW - 3 * 24 * 3600 * 1000, carried: 705, tax: 170.5, real: false },
  }]);
});

// Owner playtest 15 Dec, item 3: the corp-level read the Ladders page's PI row uses.
test("piSummary: the corp's colonies by pilot with next and last pickup, the trips and the notes", () => {
  const lines = [{ characterID: 90000001, planetID: 40900001, stage: "done", setup: false, goods: [{ typeID: 2398, quantity: 700 }], tax: { import: 0, export: 12 }, atMs: PI_NOW - 3600 * 1000 }];
  const view = piDetail({ records: [colony(40900001, { characterID: 90000001 })], lines, trip: "on a PI pickup at Alpha I" });
  const summary = view.piSummary(98000001, [90000001]);
  assert.equal(summary.planets.length, 1, "the pilot named twice (id list and colony owner) is read once");
  assert.equal(summary.planets[0].pilot, "Ann Pilot", "the store row keeps the name at pilot.characterName");
  assert.equal(summary.planets[0].name, "Alpha I");
  assert.equal(summary.planets[0].nextPickupAt, PI_NOW + 36 * 3600 * 1000);
  assert.deepEqual(summary.planets[0].last, { at: PI_NOW - 3600 * 1000, carried: 700, tax: 12, real: false });
  assert.deepEqual(summary.trips, ["Ann Pilot: on a PI pickup at Alpha I"]);
  assert.deepEqual(piDetail({}).piSummary(98000001, []).planets, []);
});

test("a colony whose storage is full is stalled and due (colonies' nextPickupAt and stock)", () => {
  const DAY = 24 * 3600 * 1000;
  // Picked three days ago: the first filled a day ago (2 days after it), the second fills in two days.
  const records = [colony(40900001, { lastPickupAt: PI_NOW - 3 * DAY }), colony(40900002, { lastPickupAt: PI_NOW - 3 * DAY })];
  const colonies = {
    nextPickupAt: (record) => record.lastPickupAt + (record.planetID === 40900001 ? 2 * DAY : 5 * DAY),
    stock: (record, at) => ({ full: record.planetID === 40900001 && at >= record.lastPickupAt + 2 * DAY }),
  };
  const data = piDetail({ records, colonies }).describe(98000001, 90000001, { fits: false });
  assert.equal(data.pi.planets[0].full, true);
  assert.equal(data.pi.planets[0].nextPickupAt, PI_NOW - DAY);
  assert.equal(data.pi.planets[1].full, false);
  assert.equal(data.pi.planets[1].nextPickupAt, PI_NOW + 2 * DAY);
  assert.equal(data.pi.waiting, 1);
});

test("flying: only the colony whose pickup is under way, and only while the pilot is on a trip", () => {
  const records = [colony(40900001), colony(40900002)];
  const flying = piDetail({ records, busy: true, flyingTo: 40900002, trip: "on a PI pickup at planet 40900002" }).describe(98000001, 90000001, { fits: false });
  assert.deepEqual(flying.pi.planets.map((planet) => planet.flying), [false, true]);
  const idle = piDetail({ records, busy: false, flyingTo: 40900002 }).describe(98000001, 90000001, { fits: false });
  assert.deepEqual(idle.pi.planets.map((planet) => planet.flying), [false, false]);
});

test("a colony whose pickup is under way is not counted as waiting, even when it is overdue or unbuilt", () => {
  const records = [colony(40900001, { lastPickupAt: PI_NOW - WEEK - 1 }), colony(40900002, { setupPaid: false, setupPaidAt: null, lastPickupAt: null })];
  const idle = piDetail({ records }).describe(98000001, 90000001, { fits: false });
  assert.equal(idle.pi.waiting, 2);
  const first = piDetail({ records, busy: true, flyingTo: 40900001 }).describe(98000001, 90000001, { fits: false });
  assert.equal(first.pi.waiting, 1);
  const setup = piDetail({ records, busy: true, flyingTo: 40900002 }).describe(98000001, 90000001, { fits: false });
  assert.equal(setup.pi.waiting, 1);
});

test("six colonies: an unbuilt one and an overdue one count as waiting; an unknown planet is named by its id", () => {
  const records = [1, 2, 3, 4].map((id) => colony(40900010 + id))
    .concat([colony(40900020, { setupPaid: false, setupPaidAt: null, lastPickupAt: null }), colony(40900021, { lastPickupAt: PI_NOW - WEEK - 1 })]);
  const data = piDetail({ records }).describe(98000001, 90000001);
  assert.equal(data.pi.planets.length, 6);
  assert.equal(data.pi.waiting, 2);
  assert.equal(data.pi.planets[4].nextPickupAt, null);
  assert.equal(data.pi.planets[4].last, null);
  assert.equal(data.pi.planets[0].name, "planet 40900011");
  assert.equal(data.fits.length, 4, "the fits still come with it");
});

test("a last pickup gone from the 30-line log comes from the colony record: the kept pickup, else its time alone", () => {
  const DAY = 24 * 3600 * 1000;
  const records = [
    colony(40900031, { lastPickup: { at: PI_NOW - 2 * DAY, carried: 900, tax: 55, real: true } }),
    colony(40900032),
    // Moved by a change with goods still in carry, or by a free change: not a pickup.
    colony(40900033, { carry: [{ typeID: 2398, quantity: 5 }] }),
    // The accrual start moved to the change: its time equals lastPickupAt, so it is no pickup.
    colony(40900034, { lastChange: { at: PI_NOW - 12 * 3600 * 1000 } }),
    // Never picked up since the setup.
    colony(40900035, { lastPickupAt: PI_NOW - 2 * WEEK }),
  ];
  // A log line, when there is one, still wins.
  const lines = [{ characterID: 90000001, planetID: 40900032, stage: "done", setup: false, goods: [{ typeID: 2398, quantity: 7 }], tax: { import: 0, export: 3 }, atMs: PI_NOW - DAY }];
  const last = (lines_, busy = false) => piDetail({ records, lines: lines_, busy }).describe(98000001, 90000001, { fits: false }).pi.planets.map((planet) => planet.last);
  assert.deepEqual(last(lines), [
    { at: PI_NOW - 2 * DAY, carried: 900, tax: 55, real: true },
    { at: PI_NOW - DAY, carried: 7, tax: 3, real: false },
    null, null, null,
  ]);
  assert.deepEqual(last([])[1], { at: PI_NOW - 12 * 3600 * 1000, carried: null, tax: null, real: false });
  // A trip in flight, or a lost trip still in the log, may have moved lastPickupAt: not shown as a pickup.
  assert.equal(last([], true)[1], null);
  assert.equal(last([{ characterID: 90000001, planetID: 40900032, stage: "lost", setup: false, goods: [], atMs: PI_NOW - DAY }])[1], null);
  assert.deepEqual(last([], true)[0], { at: PI_NOW - 2 * DAY, carried: 900, tax: 55, real: true }, "the kept pickup is always right");
});

test("calls.GetMemberDetail carries the pi block with the history request", () => {
  const { calls } = buildCorpDependencies();
  setActiveMemberDetail(piDetail({ records: [colony(40900001)] }));
  try {
    const reply = calls.GetMemberDetail({ corporationID: 98000001, payload: { characterID: 90000001, fits: false } });
    assert.equal(reply.data.pi.planets[0].name, "Alpha I");
  } finally {
    setActiveMemberDetail(null);
  }
});
