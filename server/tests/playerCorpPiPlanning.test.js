"use strict";

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const { createPiEveJs } = require("../src/_secondary/playerCorporations/pi/piEveJs");
const { createPiRates } = require("../src/_secondary/playerCorporations/pi/piRates");
const { createPiColonies } = require("../src/_secondary/playerCorporations/pi/colonies");
const { createPiPlanning } = require("../src/_secondary/playerCorporations/pi/piPlanning");
const { createPlanning, createMemberReader } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { createSkillTraining } = require("../src/_secondary/playerCorporations/playerCorpTraining");
const { createAutoCorpFits } = require("../src/_secondary/playerCorporations/careers/autoCorpFits");
const { createCorpLadders } = require("../src/_secondary/playerCorporations/careers/corpLadders");
const { createCorpSkillPlans } = require("../src/_secondary/playerCorporations/careers/corpSkillPlans");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createPlayerCorpMemberService } = require("../src/_secondary/playerCorporations/playerCorpMemberService");
const { createMemberWallets } = require("../src/_secondary/playerCorporations/playerCorpWallet");
const { deliverItem } = require("./helpers/playerCorp/goalConfig");
const fakes = require("./helpers/playerCorp/piFakes");

const { P1 } = fakes;
const CORP = 98000001;
const CEO = 90000001;
const PILOT = 90000002;
const SYSTEM = 30900001;
const TABLE = "playerCorpPlanning";
const SKILL = 3380;
const KIT = 760;
const TRIT = 34;
const NAMES = { [KIT]: "Fuel Kit", [TRIT]: "Trit", [P1.REACTIVE_METALS]: "Reactive Metals", [P1.WATER]: "Water", [P1.PRECIOUS_METALS]: "Precious Metals" };

const staticData = Object.freeze({
  getBlueprintForProduct(typeID) {
    if (typeID !== KIT) return null;
    return {
      blueprintTypeID: 1760,
      activities: {
        manufacturing: {
          time: 100,
          materials: [{ typeID: P1.REACTIVE_METALS, quantity: 10 }, { typeID: TRIT, quantity: 5 }],
          products: [{ typeID: KIT, quantity: 1 }],
          skills: [{ typeID: SKILL, level: 1 }],
        },
      },
    };
  },
  getType: (typeID) => (NAMES[typeID] ? { typeID, name: NAMES[typeID], groupID: 1, categoryID: typeID === KIT || typeID === TRIT ? 1 : 43 } : null),
  isMineral: (typeID) => typeID === TRIT,
  isInventedBlueprint: () => false,
  outOfScopeReason: () => null,
  isPiGood: (typeID) => [P1.REACTIVE_METALS, P1.WATER, P1.PRECIOUS_METALS].includes(typeID),
});

function memoryRepo() {
  return fakes.memoryRepo();
}

function world({ members = null, areaFloor = { value: -0.3 }, piFactory = true, pilotIDs = [PILOT], readMembers = null, clock: sharedClock = null } = {}) {
  const repo = memoryRepo();
  const clock = sharedClock || { now: 5_000_000 };
  const eveJs = createPiEveJs({
    planetRuntimeStore: fakes.fakePlanetRuntimeStore().store,
    planetStaticData: fakes.fakePlanetStaticData(),
    referenceData: fakes.fakeReferenceData(),
  });
  const rates = createPiRates({ eveJs });
  const colonies = createPiColonies({ repo, table: TABLE, eveJs, rates, now: () => clock.now });
  const areas = [];
  const pi = piFactory ? createPiPlanning({
    eveJs,
    rates,
    colonies,
    repo,
    table: TABLE,
    floorOf: () => areaFloor.value,
    workAreaOf: (memberID) => (pilotIDs.includes(memberID) ? { solarSystemID: SYSTEM, radius: 2, floor: 0.9 } : null),
    areaSystems: (area) => {
      areas.push(area);
      return [{ systemID: SYSTEM, jumps: 0 }];
    },
    now: () => clock.now,
  }) : null;
  const state = {
    goals: [{ goalID: "g1", name: "Kits", corporationID: CORP, state: 1, desiredProgress: 2, currentProgress: 0, contributionConfig: deliverItem([KIT]) }],
    items: { [TRIT]: 1000 },
    members: members || [
      { memberID: CEO, name: "Boss", career: "industrialist", skills: { [SKILL]: 5 } },
      { memberID: PILOT, name: "Pilot", career: "miner", piStep: 1, skills: { 2505: 5, 2495: 1 } },
    ],
  };
  const planning = createPlanning({
    pi,
    listGoals: () => state.goals,
    corpStock: { read: () => ({ items: { ...state.items }, blueprints: [{ itemID: 1, typeID: 1760, isCopy: false, runs: -1 }], stationID: 1, note: null }) },
    staticData,
    readMembers: readMembers || (() => state.members),
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, corporationName: "Test Corp", ceoID: CEO, stationID: 1 } : null),
    repo,
    table: TABLE,
    now: () => clock.now,
    refreshMs: 60_000,
  });
  return { planning, pi, state, repo, areas, clock, colonies, rates };
}

test("a short PI good with no PI pilot is a NO_PI_SOURCE CEO blocker; plans.pi is empty", () => {
  const { planning } = world({ members: [{ memberID: CEO, name: "Boss", career: "industrialist", skills: { [SKILL]: 5 } }] });
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.ceoBlockers.map((entry) => [entry.code, entry.typeID, entry.goals]), [["NO_PI_SOURCE", P1.REACTIVE_METALS, ["Kits"]]]);
  assert.equal(plans.goals[0].status, "blocked");
  assert.deepEqual(plans.pi, { weeks: 2, targets: [], pilots: [], planets: [] });
});

test("without the PI subsystem a short PI good is blocked too and plans.pi is absent", () => {
  const { planning } = world({ piFactory: false });
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.ceoBlockers.map((entry) => entry.code), ["NO_PI_SOURCE"]);
  assert.equal(plans.pi, undefined);
});

test("with a PI pilot the good is a quiet material, the target covers the plan, and the pilot works planets", () => {
  const { planning, areas, colonies } = world();
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.ceoBlockers, []);
  assert.equal(plans.goals[0].status, "short");
  assert.ok(plans.goals[0].plan.bill.some((row) => row.typeID === P1.REACTIVE_METALS && row.short === 20));
  // The work area is the base's, at the Industrial hull floor instead of the pilot's own.
  assert.equal(areas.length > 0, true);
  assert.deepEqual(areas[0], { solarSystemID: SYSTEM, radius: 2, floor: -0.3 });
  const { pi } = plans;
  assert.equal(pi.weeks, 2);
  assert.deepEqual(pi.pilots, [{ characterID: PILOT, name: "Pilot", step: 1, ccLevel: 5, planetCount: 2, planets: 2 }]);
  assert.equal(pi.planets.length, 2);
  assert.equal(pi.planets[0].product, P1.REACTIVE_METALS);
  assert.equal(pi.planets[0].productName, "Reactive Metals");
  const reactive = pi.targets.find((target) => target.typeID === P1.REACTIVE_METALS);
  assert.equal(reactive.name, "Reactive Metals");
  assert.equal(reactive.demand, 20);
  assert.equal(reactive.have, 0);
  // 2 weeks of what the colony makes, on top of the 20 the plan needs.
  assert.equal(reactive.surplus, Math.ceil(2 * pi.planets[0].perWeek));
  assert.equal(reactive.target, 20 + reactive.surplus);
  // Colonies are on record for the pickup phase.
  assert.equal(colonies.list(CORP, PILOT).length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(plans)), plans);
});

// ---- the member skills act (owner 8 Dec) ----
// Member rows carry skill POINTS as the store saves them (playerCorpTraining);
// the planner's own member reader settles them to levels and the corp's
// ladders read the PI step. Nothing here injects a ccLevel or a planet count.

const IC = 2495; // Interplanetary Consolidation
const CCU = 2505; // Command Center Upgrades
const SKILL_POINTS = [0, 250, 1415, 8000, 45255, 256000];

function piSkillTraining() {
  const skillTrainingMath = {
    normalizeSkillRank: (rank) => Number(rank) || 1,
    getPrimaryAttributeID: () => 165,
    getSecondaryAttributeID: () => 166,
    normalizeCharacterAttributes: () => ({ 165: 20, 166: 20 }),
    getGlobalTrainingSpeedMultiplier: () => 1,
    getSkillPointsForLevel: (rank, level) => SKILL_POINTS[Math.max(0, Math.min(5, level))] * rank,
    getSkillLevelForPoints: (rank, points) => {
      let level = 0;
      for (let next = 1; next <= 5; next += 1) if (points >= SKILL_POINTS[next] * rank) level = next;
      return level;
    },
  };
  const liveFittingState = {
    getRequiredSkillRequirements: () => [],
    getTypeAttributeValue: (typeID, attribute) => (attribute === "skillTimeConstant" ? 1 : 0),
    getTypeDogmaAttributes: () => ({}),
  };
  const names = { [IC]: "Interplanetary Consolidation", [CCU]: "Command Center Upgrades" };
  return createSkillTraining({ skillTrainingMath, liveFittingState, typeName: (typeID) => names[typeID] || `Skill ${typeID}` });
}

// The real corp path: skill plans (the PI 1 plan makes a PI pilot), the real
// ladders, the real training, and the planner's member reader over both.
function skillWorld({ members, pilotIDs }) {
  const clock = { now: 5_000_000 };
  const training = piSkillTraining();
  const rawPlans = new Map([[CORP, [
    { planID: "plan-1", name: "[Auto Corp] All 1", description: "", requirements: [{ typeID: SKILL, level: 1 }] },
    { planID: "plan-2", name: "[Auto Corp] PI 1", description: "", requirements: [{ typeID: IC, level: 1 }] },
  ]]]);
  const plans = createCorpSkillPlans({
    listCorpPlans: (corpID) => rawPlans.get(corpID) || [],
    createCorpPlan: (corpID, plan) => {
      const list = rawPlans.get(corpID) || [];
      const record = { planID: `plan-${list.length + 1}`, name: plan.name, description: plan.description,
        requirements: plan.requirements.map(([typeID, level]) => ({ typeID, level })) };
      list.push(record);
      rawPlans.set(corpID, list);
      return record;
    },
    // The starter examples were made once; this world keeps its own plans.
    repo: { read: () => ({ atMs: 1 }), write: () => ({ success: true }) },
    refreshMs: 0,
  });
  const fits = createAutoCorpFits({ getOwnerFittings: () => ({}), resolveItem: () => null, typeAttributes: () => ({}), refreshMs: 0 });
  const ladders = createCorpLadders({
    doctrineAuthoring: {
      itemTypeIDByName: () => 999,
      itemNameByTypeID: () => null,
      derivePilotSkills: () => [],
      defineDoctrine: () => { throw new Error("this world has no fits"); },
    },
    fits,
    plans,
    training,
    getCorporationRecord: () => ({ corporationID: CORP, ceoID: CEO, isNPC: false }),
  });
  const read = createMemberReader({ listMembers: () => members, training, ladders, now: () => clock.now });
  return { ...world({ pilotIDs, clock, readMembers: () => read(CORP) }), ladders, training, read };
}

test("stored skills drive the colonies: Interplanetary Consolidation -> planets, Command Center Upgrades -> CC level -> output", () => {
  const ann = 90000011;
  const bob = 90000012;
  const members = [
    // Level 1 in both PI skills: 250 points each at rank 1.
    { characterID: ann, corporationID: CORP, careerRole: "miner", trainedThroughMs: 5_000_000,
      skills: { [IC]: SKILL_POINTS[1], [CCU]: SKILL_POINTS[1] }, pilot: { characterName: "Ann" } },
    // Interplanetary Consolidation II and Command Center Upgrades III: 1 front + 1 back, 1 front + 2 back planets.
    { characterID: bob, corporationID: CORP, careerRole: "miner", trainedThroughMs: 5_000_000,
      skills: { [IC]: SKILL_POINTS[2], [CCU]: SKILL_POINTS[3] }, pilot: { characterName: "Bob" } },
  ];
  const w = skillWorld({ members, pilotIDs: [ann, bob] });
  const plans = w.planning.refresh(CORP);
  const pilots = new Map(plans.pi.pilots.map((pilot) => [pilot.characterID, pilot]));
  // The PI 1 plan is met with the stored skills: both are PI pilots (step 1).
  assert.equal(pilots.get(ann).step, 1);
  assert.equal(pilots.get(bob).step, 1);
  // Interplanetary Consolidation level 1 -> 2 planets; level 2 -> 3.
  assert.equal(pilots.get(ann).planetCount, 2);
  assert.equal(pilots.get(bob).planetCount, 3);
  // Command Center Upgrades level 1 -> a CC 1 colony; level 3 -> CC 3.
  assert.equal(pilots.get(ann).ccLevel, 1);
  assert.equal(pilots.get(bob).ccLevel, 3);
  // Both fill every planet their skills allow (the demand is one short good; the rest make a P1 good).
  assert.equal(pilots.get(ann).planets, 2);
  assert.equal(pilots.get(bob).planets, 3);
  const picked = (characterID) => plans.pi.planets.filter((planet) => planet.characterID === characterID);
  assert.deepEqual(picked(ann).map((planet) => planet.ccLevel), [1, 1]);
  assert.deepEqual(picked(bob).map((planet) => planet.ccLevel), [3, 3, 3]);
  // Each colony's week is the rate at the pilot's CC level (CPU and power of that level).
  for (const planet of plans.pi.planets) {
    const rate = w.rates.rateFor({ planetID: planet.planetID, product: planet.product, ccLevel: planet.ccLevel });
    assert.equal(planet.perWeek, rate.perWeek, `planet ${planet.planetID} at CC ${planet.ccLevel}`);
  }
  // A higher command center makes more on the same planet and good: the CC
  // level read is load-bearing, not a value equal at every level.
  const sample = picked(ann)[0];
  const higher = w.rates.rateFor({ planetID: sample.planetID, product: sample.product, ccLevel: 5 });
  assert.ok(sample.perWeek > 0);
  assert.ok(higher.perWeek > sample.perWeek, `CC 5 makes ${higher.perWeek} a week, CC 1 makes ${sample.perWeek}`);
});

// The Ladders page names its PI pilots (owner 8 Dec): the whole member-service
// link, not hand-written payload fields. describeCorporation reads each
// member's PI step through the real ladders from its stored skills, and
// describeLadderSetup puts the name and step on `piLine`.
test("the member service names the PI pilot on the Ladders line through the real member path", () => {
  const ann = 90000011;
  const members = [
    { characterID: ann, corporationID: CORP, careerRole: "miner", state: "active", trainedThroughMs: 5_000_000,
      skills: { [IC]: SKILL_POINTS[1] }, pilot: { characterName: "Ann" } },
  ];
  const w = skillWorld({ members, pilotIDs: [ann] });
  const store = createPlayerCorpMemberStore({ repo: memoryRepo() });
  const saved = store.saveMember(members[0]);
  assert.equal(saved.success, true, saved.errorMsg);
  const service = createPlayerCorpMemberService({
    store,
    ladders: w.ladders,
    training: w.training,
    wallets: createMemberWallets({ store }),
    pilotDirectory: {},
    chatRuntime: {},
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, isNPC: false } : null),
    getStationByID: () => null,
    sourceID: "playerCorpPiPlanningTest",
    now: () => w.clock.now,
  });
  const described = service.describeCorporation({ corporationID: CORP, characterID: CEO });
  assert.equal(described.success, true, described.errorMsg);
  // describeMember read the PI step from the stored skill points; nobody wrote it.
  assert.equal(described.data.members[0].piStep, 1);
  // No [Auto Corp] PI 1 fit: the line carries the blocker, then the PI pilot's
  // name and step, built by describeCorporation from that member row.
  assert.equal(described.data.ladderSetup.piLine,
    "No [Auto Corp] PI 1 fit; PI pilots have no PI ship; PI pilots: Ann (step 1)");
});

test("stock counts as have; a second refresh keeps the same planets (no new setup)", () => {
  const { planning, state, clock, colonies } = world();
  planning.refresh(CORP);
  const first = colonies.list(CORP, PILOT).map((record) => [record.planetID, record.product, record.installedAt]);
  state.items[P1.REACTIVE_METALS] = 7;
  clock.now += 120_000;
  const plans = planning.refresh(CORP);
  assert.equal(plans.pi.targets.find((target) => target.typeID === P1.REACTIVE_METALS).have, 7);
  assert.deepEqual(colonies.list(CORP, PILOT).map((record) => [record.planetID, record.product, record.installedAt]), first);
  assert.deepEqual(plans.pi.planets.map((planet) => planet.change), ["kept", "kept"]);
});

test("a plan's PI surplus: CEO only, whole weeks 0 to 8, kept across a restart, and 0 keeps no surplus", () => {
  const first = world();
  assert.equal(first.planning.getPiSurplusWeeks(CORP), 2);
  assert.equal(first.planning.setPiSurplusWeeks({ corporationID: CORP, characterID: PILOT, weeks: 3 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(first.planning.setPiSurplusWeeks({ corporationID: CORP + 5, characterID: CEO, weeks: 3 }).errorMsg, "PLAYER_CORP_NOT_FOUND");
  for (const bad of [-1, 9, 2.5, "x", null, undefined]) {
    assert.equal(first.planning.setPiSurplusWeeks({ corporationID: CORP, characterID: CEO, weeks: bad }).errorMsg, "PLAYER_CORP_PI_WEEKS_INVALID", String(bad));
  }
  assert.deepEqual(first.planning.setPiSurplusWeeks({ corporationID: CORP, characterID: CEO, weeks: 4 }), { success: true, data: { weeks: 4 } });
  assert.equal(first.repo.root[TABLE].piSurplusWeeks[CORP].weeks, 4);
  assert.equal(first.planning.describe(CORP).pi.weeks, 4);
  first.planning.setPiSurplusWeeks({ corporationID: CORP, characterID: CEO, weeks: 0 });
  const none = first.planning.describe(CORP).pi.targets.find((target) => target.typeID === P1.REACTIVE_METALS);
  assert.equal(none.surplus, 0);
  assert.equal(none.target, 20);
  first.planning.setPiSurplusWeeks({ corporationID: CORP, characterID: CEO, weeks: 5 });

  // A new runtime over the same table reads it back.
  const second = world();
  second.repo.root[TABLE] = JSON.parse(JSON.stringify(first.repo.root[TABLE]));
  assert.equal(second.planning.getPiSurplusWeeks(CORP), 5);
});

test("the member reader marks PI pilots with their PI step", () => {
  const training = { settle: (skills) => ({ skills }), levelOf: (skills, typeID) => Number(skills[typeID]) || 0 };
  const seen = [];
  const read = createMemberReader({
    listMembers: () => [
      { characterID: 7, careerRole: "miner", skills: { 2505: 4 }, pilot: { characterName: "Ann" } },
      { characterID: 8, careerRole: "miner", skills: {}, pilot: { characterName: "Bob" } },
    ],
    training,
    ladders: {
      getLadder: () => [],
      piStep: (member, skills) => {
        seen.push([member.characterID, member.corporationID]);
        return skills[2505] ? 2 : 0;
      },
    },
  });
  const rows = read(CORP);
  assert.equal(rows[0].piStep, 2);
  assert.equal("piStep" in rows[1], false, "a non-pilot row is as before");
  assert.deepEqual(seen, [[7, CORP], [8, CORP]]);
});

test("PI surplus weeks reject anything but a whole number (no arrays, booleans, blanks)", () => {
  const { planning } = world();
  for (const bad of [[], [3], {}, true, false, " ", "", NaN, Infinity]) {
    assert.equal(planning.setPiSurplusWeeks({ corporationID: CORP, characterID: CEO, weeks: bad }).errorMsg, "PLAYER_CORP_PI_WEEKS_INVALID", String(JSON.stringify(bad)));
  }
  assert.equal(planning.setPiSurplusWeeks({ corporationID: CORP, characterID: CEO, weeks: "3" }).data.weeks, 3);
});

test("belowFloor: a system's shown security against the PI ship's floor; false when either is not known", () => {
  const { repo, clock } = world();
  const floor = { value: 0.5, reads: 0 };
  const planning = createPiPlanning({
    eveJs: {}, rates: {}, colonies: {}, repo, table: TABLE, now: () => clock.now,
    floorOf: () => { floor.reads += 1; if (floor.value === "down") throw new Error("down"); return floor.value; },
    securityOf: (systemID) => ({ 1: 0.45, 2: 0.44, 3: NaN })[systemID],
  });
  assert.deepEqual([1, 2, 3].map((id) => planning.belowFloor(CORP, id)), [false, true, false], "0.45 shows as 0.5");
  assert.equal(floor.reads, 1, "the floor is read once for all the colonies");
  floor.value = 0.4;
  assert.equal(planning.belowFloor(CORP, 2), true, "a change shows within a minute, not at once");
  for (const value of [null, "down"]) {
    floor.value = value;
    clock.now += 60 * 1000;
    assert.equal(planning.belowFloor(CORP, 2), false);
  }
  floor.value = 0.5;
  assert.equal(planning.belowFloor(CORP, 2), true, "a failed read is not kept");
});

test("a paid colony goes only with its member: one who lost the PI step keeps it, one who left loses it", () => {
  const { repo, clock, pi, colonies } = world();
  const row = (memberID, extra = {}) => ({ memberID, name: "Pilot", piStep: 1, skills: { 2505: 5, 2495: 0 }, ...extra });
  const pass = (members) => pi.begin(CORP, members, {}).finish({});
  pass([row(PILOT), row(CEO)]);
  // CEO has no area (not known), so only PILOT got a colony; CEO's is put in place.
  const [record] = colonies.list(CORP);
  for (const characterID of [PILOT, CEO]) {
    repo.write(TABLE, `/piColonies/${CORP}/${characterID}/${record.planetID}`, { ...record, characterID, setupPaid: true, setupPaidAt: clock.now, lastPickupAt: clock.now });
  }
  const owners = () => colonies.list(CORP).map((entry) => entry.characterID);
  pass([row(PILOT), row(CEO, { piStep: 0 })]);
  assert.deepEqual(owners(), [CEO, PILOT]);
  pass([row(PILOT)]);
  assert.deepEqual(owners(), [PILOT]);
});

test("a colony that gets no pickup (under the floor, out of reach, or its member no PI pilot) keeps its planet but is no output in the targets", () => {
  const { repo, clock, colonies } = world();
  const eveJs = createPiEveJs({
    planetRuntimeStore: fakes.fakePlanetRuntimeStore().store, planetStaticData: fakes.fakePlanetStaticData(), referenceData: fakes.fakeReferenceData(),
  });
  const state = { security: 0.9, jumps: 1 };
  const pi = createPiPlanning({
    eveJs, rates: createPiRates({ eveJs }), colonies, repo, table: TABLE, now: () => clock.now,
    floorOf: () => 0.5,
    securityOf: () => state.security,
    jumps: () => state.jumps,
    workAreaOf: () => ({ solarSystemID: SYSTEM, radius: 0, floor: 0 }),
    areaSystems: () => [{ systemID: SYSTEM, jumps: 0 }],
  });
  const row = (memberID, piStep = 1) => ({ memberID, name: "Pilot", piStep, skills: { 2505: 5 } });
  // CEO is a PI pilot with no free planet, so the pass always runs.
  const pass = (piStep = 1) => pi.begin(CORP, [row(PILOT, piStep), { ...row(CEO), skills: {} }], { weeks: 2 }).finish({});
  const surplus = (out) => out.targets.reduce((sum, target) => sum + target.surplus, 0);
  pass();
  const mine = () => colonies.list(CORP, PILOT);
  const [record] = mine();
  repo.write(TABLE, `/piColonies/${CORP}/${PILOT}/${record.planetID}`, { ...record, setupPaid: true, setupPaidAt: clock.now, lastPickupAt: clock.now });
  for (const other of colonies.list(CORP, CEO)) colonies.remove(CORP, CEO, other.planetID);
  assert.ok(surplus(pass()) > 0);
  for (const [set, piStep] of [[{ security: 0.2 }, 1], [{ jumps: NaN }, 1], [{}, 0]]) {
    Object.assign(state, { security: 0.9, jumps: 1 }, set);
    const out = pass(piStep);
    assert.equal(surplus(out), 0);
    assert.deepEqual(mine().map((entry) => entry.planetID), [record.planetID]);
    if (piStep) assert.deepEqual(out.planets.map((planet) => [planet.planetID, planet.idle]), [[record.planetID, true]]);
  }
});
