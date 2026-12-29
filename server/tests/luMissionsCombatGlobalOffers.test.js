"use strict";

// P5/P6 rows for the +810 global missions (owner REQ 5 Dec 2026): generated per-group x level-band text,
// the combatGlobal offer generator, its share setting and its rewards. Each row is RED on the 67a head
// (325edb3b4 + 96efd34db): there is no combatGlobal generator and no generated group text for the eight
// non-deserter groups.
//
// Rows:
//   R1 a 16-offer menu at one Security agent mixes global and LU combat missions (the measured default mix);
//   R2 generated text: 13 group lexicons, three briefing bands, no two levels of one design share the text;
//   R3 group max levels and the agent-empire -> deserter group map; only chain heads are offerable;
//   R4 offer -> accept -> complete pays the authored reward once and the chain continuation is never zero;
//   R5 switch OFF (or share 0) is the base behaviour: no global offers, combat answers as before;
//   R6 determinism: two generators give the same ids for the same pilot, agent and day;
//   R7 over 7 sim days one character sees far more distinct missions than the combat-only base;
//   R8 every offerable row's per-offer reward equals the catalogue's level x difficulty reward;
//   R9 the Monitor row carries the generator counters;
//   R10 LP at a 1.0-sec and a 0.1-sec agent: part 1 and part 2 pay baseLP x (1.6288 - security) x
//       Connections, the stock/LU-combat rule, and the ISK legs do not move (go1q 67d).

require("./helpers/testEnv")({ missionsOfferSharePercent: 100 }); // LU offers every time here; the mix: luMissionsOfferMix.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("agentAuthority") && reference.linked.includes("missionAuthority")
    ? false : reference.reason || "agent or mission reference table absent",
};

const character = require("../src/services/character/characterState");
const worldData = require("../src/space/worldData");
const agentAuthority = require("../src/services/agent/agentAuthority");
const missionAuthority = require("../src/services/agent/missionAuthority");
const runtime = require("../src/services/agent/agentMissionRuntime");
const itemStore = require("../src/services/inventory/itemStore");
const sessionRegistry = require("../src/services/chat/sessionRegistry");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");
const dungeonAuthority = require("../src/services/dungeon/dungeonAuthority");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const plan = require("../src/_secondary/luMissions/combatGlobalPlan");
const chains = require("../src/_secondary/luMissions/chains");
const { createLuMissionFramework, SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");
const { createCombatMissions, DEFAULT_MENU_SIZE, RECENT_KEEP, RECENT_BASES, lpSecurityFactor } =
  require("../src/_secondary/luMissions/combatMissions");
const { createCombatGlobalMissions, DEFAULT_SHARE_PERCENT, MIN_GLOBAL_MENU_SIZE, DESERTER_GROUP_BY_FACTION_ID } =
  require("../src/_secondary/luMissions/combatGlobalMissions");
const { buildCombatGenerators, combatGlobalSettings } = require("../src/_secondary/luMissions/generatorsCombat");
const { DAY_MS } = require("../src/_secondary/luMissions/picker");

const GENERATED = path.join(__dirname, "..", "src", "_secondary", "luMissions", "generated");
const combatCatalogData = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat.json"), "utf8"));
const globalCatalogData = JSON.parse(fs.readFileSync(path.join(GENERATED, "combat-global.json"), "utf8"));
const globalByID = new Map(globalCatalogData.missions.map((row) => [row.contentID, row]));
const COMBAT_MAX_ID = Math.max(...combatCatalogData.missions.map((row) => row.contentID));
const GROUP_KEYS = Object.keys(plan.GROUP_BASE_INDEXES);

// Ordinary Security agents with no drone share, so the global contribution is visible: one per empire at
// L1, plus an L4 and an L5 agent.
const SECURITY = 0.9;
const AGENTS = {
  201: { agentID: 201, band: "highsec", level: 1, pirateKey: "guristas", droneShare: 0, factionID: 500003, solarSystemID: 1001 },
  202: { agentID: 202, band: "highsec", level: 4, pirateKey: "serpentis", droneShare: 0, factionID: 500004, solarSystemID: 1002 },
  203: { agentID: 203, band: "lowsec", level: 5, pirateKey: "blood", droneShare: 0, factionID: 500002, solarSystemID: 1003 },
  301: { agentID: 301, band: "highsec", level: 1, pirateKey: "guristas", droneShare: 0, factionID: 500001, solarSystemID: 1004 },
};
const agentIndex = { get: (agentID) => AGENTS[agentID] || null };
const agentRecord = (agentID) => ({ agentID, missionKind: "encounter", isInSpace: false,
  level: AGENTS[agentID].level, solarSystemID: AGENTS[agentID].solarSystemID });

let clockNow = 0;
const globalSettings = (overrides = {}) => ({ enabled: true, sharePercent: DEFAULT_SHARE_PERCENT, lowSecMinLevel: 1,
  highSecMaxLevel: 4, menuSize: DEFAULT_MENU_SIZE, ...overrides });
const combatSettings = { enabled: true, sharePercent: 100, rewardPercent: 100, lowSecMinLevel: 1, highSecMaxLevel: 4,
  menuSize: DEFAULT_MENU_SIZE };

function globalGenerator(overrides = {}) {
  return createCombatGlobalMissions({ catalog: globalCatalogData, agentIndex,
    isOrdinarySecurityAgent: () => true, settings: () => globalSettings(overrides), clock: () => clockNow });
}

function combatGenerator() {
  return createCombatMissions({ catalog: combatCatalogData, agentIndex, isOrdinarySecurityAgent: () => true,
    securityOf: () => SECURITY, settings: () => combatSettings, clock: () => clockNow });
}

// The two generators in product order (global first, then LU combat), through the real framework seam.
function installGenerators({ global = true, share = DEFAULT_SHARE_PERCENT } = {}) {
  clockNow = 0;
  const framework = createLuMissionFramework({
    missionRuntime: { setExternalMissionHooks() {} },
    missionAuthority: { registerExternalMissions: () => ({ accepted: [], refused: [] }) },
    registerShells: false,
    now: () => clockNow,
  });
  if (global) framework.addGenerator(globalGenerator({ sharePercent: share }));
  framework.addGenerator(combatGenerator());
  return framework;
}

// 16 offers per sim day (one offer per call, as the stock dialog makes them), one character, one agent.
function simulate({ agentID = 201, characterID = 9000001, days = 1, offersPerDay = 16, global = true,
  share = DEFAULT_SHARE_PERCENT } = {}) {
  const framework = installGenerators({ global, share });
  const record = agentRecord(agentID);
  const ids = [];
  for (let day = 0; day < days; day += 1) {
    for (let n = 0; n < offersPerDay; n += 1) {
      clockNow = (2000 + day) * DAY_MS + 5000 + n * 1000;
      const offer = framework.offerProvider(record, characterID);
      if (offer) ids.push(offer.missionID);
    }
  }
  return ids;
}

const isGlobal = (id) => id > COMBAT_MAX_ID;

// ---- R1: the mixed 16-offer menu -------------------------------------------------------------

test("R1 default share 25: 16 offers at one Security agent mix global and LU combat missions", () => {
  assert.equal(DEFAULT_SHARE_PERCENT, 25, "default global share is 25 %");
  assert.equal(MIN_GLOBAL_MENU_SIZE, 3, "global menu floor is the plan's 3");
  assert.deepEqual([DEFAULT_MENU_SIZE, RECENT_KEEP, RECENT_BASES], [16, 8, 4], "the 5 Dec combat menu");
  const ids = simulate({ agentID: 201, characterID: 9000001 });
  assert.equal(ids.length, 16, "the agent answered every request");
  const globals = ids.filter(isGlobal);
  const lu = ids.filter((id) => id <= COMBAT_MAX_ID);
  assert.ok(globals.length >= 1, `global missions in the 16-offer menu (${ids})`);
  assert.ok(lu.length >= 1, `LU combat missions stay in the same menu (${ids})`);
  // Measured mix for this pilot/agent/day: 5 global of 16 offers (31 %). Keep a band around it so the
  // row bites when the share or the menu stops working, without pinning one hash forever.
  assert.ok(globals.length >= 4 && globals.length <= 6, `measured mix: ${globals.length} global / ${lu.length} LU of 16`);
  for (const id of globals) {
    const row = globalByID.get(id);
    assert.ok(row, `${id} is a combat-global row`);
    assert.equal(row.level, 1);
    assert.equal(row.part, 1, "only chain heads are offered from a menu");
    assert.ok(["mordu", "mercs", "deserters", "eom", "clones"].includes(row.groupKey),
      `L1 group ${row.groupKey} is inside the group max-level table`);
  }
});

test("R1b the global menu is per agent and day: same pilot sees the same list, a new day gives a new one", () => {
  const first = simulate({ agentID: 201, characterID: 9000010, days: 1 });
  const again = simulate({ agentID: 201, characterID: 9000010, days: 1 });
  assert.deepEqual(again, first, "same agent, day and pilot -> same offers");
  const nextDay = simulate({ agentID: 201, characterID: 9000010, days: 2 }).slice(16);
  assert.notDeepEqual(nextDay, first, "the next sim day has its own global menu");
});

// ---- R2: generated per-group x level-band text ----------------------------------------------

test("R2 text: every global group has a lexicon, three bands, and no two levels of one design share the offer text", () => {
  const text = require("../../tools/lu-mission-builder/combatGlobalText");
  assert.deepEqual(Object.keys(text.GROUP_WORDS).sort(), GROUP_KEYS.slice().sort(), "one lexicon per global group");
  assert.equal(text.BAND_LINES.length, 3, "one generated band line per briefing band (local, organised, major)");
  for (const key of GROUP_KEYS) {
    assert.equal(text.hasGroupText(key), true, `${key} has generated words`);
    const words = text.GROUP_WORDS[key];
    for (const field of ["pirate", "thePirates", "ThePirates", "aPirate", "forces", "force"]) {
      assert.ok(typeof words[field] === "string" && words[field].length > 0, `${key}.${field}`);
    }
  }
  const byDesign = new Map();
  for (const [key, entry] of Object.entries(globalCatalogData.text)) {
    const [groupKey, designKey, job, level] = key.split(":");
    assert.ok(text.hasGroupText(groupKey), `${key}: group lexicon`);
    assert.ok(!/[{}]/.test(entry.title), `${key}: no token left in the title`);
    const offered = entry.lines["messages.mission.offered.agentsays"];
    assert.ok(typeof offered === "string" && offered.length > 40, `${key}: offer text`);
    assert.ok(!/[{}]|undefined/.test(offered), `${key}: tokens filled (${offered})`);
    const words = text.GROUP_WORDS[groupKey];
    assert.ok(offered.includes(words.forces) || offered.includes(words.force),
      `${key}: names the group's own force`);
    if (Number(level) >= 3) assert.ok(/organised operation|here to stay/.test(offered), `${key}: band flavour`);
    const designKeyFull = `${groupKey}:${designKey}:${job}`;
    if (!byDesign.has(designKeyFull)) byDesign.set(designKeyFull, new Map());
    byDesign.get(designKeyFull).set(Number(level), offered);
  }
  for (const [designKeyFull, levels] of byDesign) {
    assert.equal(new Set(levels.values()).size, levels.size, `${designKeyFull}: every level has its own offer text`);
  }
});

// ---- R3: group max levels, deserter map, chain heads -----------------------------------------

test("R3 groups: the agent's empire picks its own deserter group; group max levels cap every level's pool", () => {
  const generator = globalGenerator();
  const entry = (factionID, level) => ({ level, factionID });
  const groupOfRows = (ids) => new Set(ids.map((id) => globalByID.get(id).groupKey));
  const l1Amarr = groupOfRows(generator._testing.candidatesFor(1, entry(500003, 1)));
  assert.ok(l1Amarr.has("deserters"), "Amarr agent -> Amarr Navy deserters");
  for (const other of ["caldari_deserters", "minmatar_deserters", "gallente_deserters", "renegades"]) {
    assert.equal(l1Amarr.has(other), false, `Amarr agent never sees ${other}`);
  }
  assert.ok(l1Amarr.has("mordu") && l1Amarr.has("eom") && l1Amarr.has("clones"), "the global groups are shared");
  assert.equal(l1Amarr.has("incursion") || l1Amarr.has("trig") || l1Amarr.has("sleepers") || l1Amarr.has("drifters"),
    false, "hard groups are not L1 groups");
  assert.deepEqual([...groupOfRows(generator._testing.candidatesFor(1, entry(500001, 1)))].sort(),
    [...l1Amarr].filter((group) => group !== "deserters" && group !== "caldari_deserters").concat("caldari_deserters").sort(),
    "a Caldari agent swaps only the deserter group");
  assert.equal(generator._testing.deserterGroupOf({ factionID: 500002 }), "minmatar_deserters");
  assert.equal(generator._testing.deserterGroupOf({ factionID: 1000006 }), "renegades", "non-empire -> renegades");
  assert.equal(DESERTER_GROUP_BY_FACTION_ID[500004], "gallente_deserters");
  const l3 = groupOfRows(generator._testing.candidatesFor(3, entry(500003, 3)));
  assert.ok(l3.has("clones") && l3.has("trig") && l3.has("sleepers") && l3.has("incursion"),
    "clones, incursion, Triglavians and Sleepers at L3");
  assert.equal(l3.has("drifters"), false, "Drifters start at L5 only");
  for (const level of [1, 2, 3, 4, 5]) {
    const rows = generator._testing.candidatesFor(level, entry(500003, level)).map((id) => globalByID.get(id));
    assert.ok(rows.every((row) => row.level === level), `L${level} pool is level-pure`);
    assert.ok(rows.every((row) => row.part === 1), `L${level} pool holds chain heads only`);
    assert.ok(rows.every((row) => plan.GROUP_LEVELS[row.groupKey].includes(level)), `L${level} inside group max levels`);
  }
  const l5 = groupOfRows(generator._testing.candidatesFor(5, entry(500003, 5)));
  assert.ok(l5.has("drifters") && l5.has("trig") && l5.has("sleepers") && l5.has("incursion"), "hard groups at L5");
  assert.equal(l5.has("clones"), false, "clones stop at L3");
});

// ---- R8: rewards authored per offer ----------------------------------------------------------

test("R8 every offerable row pays exactly the catalogue's level x difficulty reward, ISK and LP at least 1", () => {
  const generator = globalGenerator();
  let rows = 0;
  for (const row of globalCatalogData.missions) {
    if (row.part !== 1) continue;
    rows += 1;
    const reward = generator._testing.rewardsFor(row);
    assert.deepEqual(reward, row.reward, `${row.contentID}: per-offer reward = the baked row reward`);
    assert.ok(reward.isk >= 1 && reward.bonusISK >= 1 && reward.bonusMinutes >= 1 && reward.baseLP >= 1);
  }
  assert.equal(rows, 464, "464 chain heads are offerable (270 before the 12 Dec 2026 variety bases)");
});

// ---- R5: switch off / share 0 ----------------------------------------------------------------

test("R5 switch OFF or share 0: no global offers; the combat generator answers exactly as before", () => {
  const off = globalGenerator({ enabled: false });
  assert.equal(off.claims(agentRecord(201)), false);
  clockNow = 0;
  assert.equal(off.offer(agentRecord(201), 9000002, 0), null);
  const zero = globalGenerator({ sharePercent: 0 });
  assert.equal(zero.claims(agentRecord(201)), false);
  const withoutGlobal = simulate({ agentID: 201, characterID: 9000003, days: 2, global: false });
  assert.equal(withoutGlobal.some(isGlobal), false, "off = the base LU combat offers only");
  const shareZero = simulate({ agentID: 201, characterID: 9000003, days: 2, global: true, share: 0 });
  assert.deepEqual(shareZero, withoutGlobal, "share 0 is the same list as the switch off");
  // The service builds the global generator first only while its switch says so.
  const engine = engineStub();
  const built = buildCombatGenerators({ engine, config: { luMissionsCombatEnabled: true, luMissionsCombatGlobalEnabled: true },
    log: { warn() {}, info() {} }, readCatalog: (file) => (file === "combat-global.json" ? globalCatalogData : combatCatalogData) });
  assert.deepEqual(built.map((generator) => generator.kind), ["combatGlobal", "combat"], "global first, combat second");
  const notBuilt = buildCombatGenerators({ engine, config: { luMissionsCombatEnabled: true },
    log: { warn() {}, info() {} }, readCatalog: () => combatCatalogData });
  assert.deepEqual(notBuilt.map((generator) => generator.kind), ["combat"], "switch off: combat only");
  assert.equal(combatGlobalSettings({ luMissionsCombatGlobalSharePercent: 40 }).sharePercent, 40);
  assert.equal(combatGlobalSettings({}).sharePercent, DEFAULT_SHARE_PERCENT);
});

function engineStub() {
  return {
    missionAuthority: { isOrdinarySecurityAgent: () => true },
    worldData: { getSolarSystemByID: () => ({ security: SECURITY }) },
    standingRuntime: { getCharacterDivisionConnectionsLpMultiplier: () => 1 },
    livingSimClock: { simNow: () => clockNow },
    agentMissionRuntime: { getMissionRecord: () => null },
  };
}

// ---- R6/R7: determinism and the 7-day variety gain -------------------------------------------

test("R6 determinism: two independent generator sets give the same 7-day offer list", () => {
  const first = simulate({ agentID: 201, characterID: 9000005, days: 7 });
  const second = simulate({ agentID: 201, characterID: 9000005, days: 7 });
  assert.deepEqual(second, first, "same pilot, agent and days -> same ids in the same order");
  assert.equal(first.length, 7 * 16);
});

test("R7 7 sim days at one L1 agent: at least 50 distinct missions against the 37-mission combat-only base", () => {
  const base = simulate({ agentID: 201, characterID: 9000001, days: 7, global: false });
  const head = simulate({ agentID: 201, characterID: 9000001, days: 7, global: true });
  const baseDistinct = new Set(base).size;
  const headDistinct = new Set(head).size;
  // 37 before the 12 Dec 2026 variety designs (480 more block-1 missions): the 7-day draw now reaches more of them.
  assert.ok(baseDistinct >= 37, `combat-only base: ${baseDistinct} distinct`);
  // 54 before the agent-pirate bias (a global group that fits the agent's pirate starts ahead in the daily draw: 51 here).
  assert.ok(headDistinct >= 50, `with global missions: ${headDistinct} distinct`);
  assert.ok(headDistinct >= baseDistinct + 10, `head ${headDistinct} >> base ${baseDistinct}`);
  assert.ok(head.filter(isGlobal).length >= 20, "the gain comes from global offers, not a menu change");
});

// ---- R4: the real stock flow pays the authored reward once ------------------------------------

const HANGAR = itemStore.ITEM_FLAGS.HANGAR;
let framework = null;
let nextCharacterID = 140003101;
const rowsByID = globalByID;
const chainIndex = chains.createChainIndex(globalCatalogData);

function realAgents(level) {
  return agentAuthority.listAgentsAsBuilt().filter((agent) => agent.missionKind === "encounter" && agent.level === level &&
    !agent.isInSpace && agent.stationID > 0 && missionAuthority.isOrdinarySecurityAgent(agent));
}

function realAgent(level) {
  return realAgents(level)[0];
}

function installRuntime(agent) {
  if (framework) framework.uninstall();
  const built = agentAuthority.getAgentByID(agent.agentID);
  const entry = { agentID: agent.agentID, band: agent.level === 5 ? "lowsec" : "highsec", level: agent.level,
    pirateKey: null, droneShare: 0, factionID: built.factionID, solarSystemID: agent.solarSystemID };
  const index = { get: (agentID) => (agentID === entry.agentID ? entry : null) };
  framework = createLuMissionFramework({ missionRuntime: runtime, missionAuthority, registerShells: false,
    now: () => 2100 * DAY_MS + 5000 });
  framework.addGenerator(createCombatGlobalMissions({
    catalog: globalCatalogData,
    agentIndex: index,
    isOrdinarySecurityAgent: (record) => missionAuthority.isOrdinarySecurityAgent(record),
    settings: () => globalSettings({ sharePercent: 100 }),
    clock: () => 2100 * DAY_MS + 5000,
    getRecord: (characterID, agentID) => runtime.getMissionRecord(characterID, agentID),
  }));
  framework.install();
}

function newPilot(agent) {
  const characterID = nextCharacterID++;
  assert.equal(character.writeCharacterRecord(characterID, {
    characterID, characterName: `Global offer ${characterID}`, corporationID: 1000009, homeStationID: agent.stationID,
    cloneStationID: agent.stationID, stationID: agent.stationID, solarSystemID: agent.solarSystemID,
    balance: 0, implants: [], boosters: [],
  }).success, true);
  return characterID;
}

function dockedSession(characterID, stationID) {
  const session = { characterID, stationid: stationID, socket: { destroyed: false }, sendNotification() {} };
  sessionRegistry.register(session);
  return session;
}

const { computeAgentMissionSecurityTax } = require("../src/services/security/securityTax");
const { CORPORATION_TAX_CURRENCY, computeCorporationTax, resolveCorporationTaxProfile } =
  require("../src/services/corporation/corporationTax");
const standingRuntime = require("../src/services/character/standingRuntime");
function netIsk(characterID, agentRecordIn, gross) {
  const afterSecurity = computeAgentMissionSecurityTax(agentRecordIn, gross).net;
  return computeCorporationTax(resolveCorporationTaxProfile(characterID), CORPORATION_TAX_CURRENCY.ISK, afterSecurity).net;
}
const cents = (value) => Math.round(Number(value) * 100);

// The stock/LU-combat LP rule the fix must reproduce (go1q 67d): the level's base LP x the stock
// security factor of the agent's system x the pilot's Division Connections multiplier, rounded once.
// Stock resolveAgentSystemSecurity reads a system missing from the world as security 0.0 (Number(null)),
// so a test lane without the system map still pins the same number the runtime pays.
function expectedLoyaltyPoints(baseLP, characterID, agentRecordIn) {
  const connections = standingRuntime.getCharacterDivisionConnectionsLpMultiplier(
    characterID, agentRecordIn.missionKind);
  const system = worldData.getSolarSystemByID(agentRecordIn.solarSystemID);
  return Math.max(1, Math.round(baseLP * lpSecurityFactor(Number(system && system.security)) * connections));
}

async function complete(characterID, agent, record, row) {
  const agentRecordIn = agentAuthority.getAgentByID(agent.agentID);
  const session = dockedSession(characterID, agent.stationID);
  try {
    assert.equal((await runtime.completeMission(characterID, agentRecordIn)).success, false, "site not done yet");
    dungeonRuntime.markInstanceObjectiveSatisfied(record.dungeonInstanceID, { reason: "test" });
    if (row.job === "recover") {
      assert.equal((await runtime.completeMission(characterID, agentRecordIn)).success, false, "the item is not back yet");
      const grant = itemStore.grantItemsToOwnerLocation(characterID, agent.stationID, HANGAR,
        [{ itemType: row.itemTypeID, quantity: 1 }]);
      assert.equal(grant.success, true);
    }
    const before = Number(character.getCharacterRecord(characterID).balance || 0);
    const done = await runtime.completeMission(characterID, agentRecordIn);
    assert.equal(done.success, true, JSON.stringify(done));
    const paid = Number(character.getCharacterRecord(characterID).balance || 0) - before;
    assert.equal(cents(paid), cents(netIsk(characterID, agentRecordIn, record.rewards.isk) +
      netIsk(characterID, agentRecordIn, record.rewards.bonusIsk)),
    "the authored reward and bonus are paid exactly once, net of the stock taxes");
  } finally {
    sessionRegistry.unregister(session);
  }
}

test.before(() => {
  if (needsReference.skip) return;
  templateRegistry._testing.reset();
  content.registerContent({ missionAuthority, templateRegistry });
});
test.after(() => {
  if (framework) framework.uninstall();
  missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
  templateRegistry._testing.reset();
});

test("R4 offer -> accept -> complete: the authored reward is paid once, the chain continuation is never zero",
  needsReference, async () => {
    const agent = realAgent(1);
    assert.ok(agent, "a real ordinary level 1 Security agent");
    installRuntime(agent);
    const characterID = newPilot(agent);
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
    const offered = runtime.getMissionRecord(characterID, agent.agentID);
    assert.ok(offered, "the global generator answered the request");
    const row = rowsByID.get(offered.contentID);
    assert.ok(row, `a global mission was offered (${offered.contentID})`);
    assert.equal(row.part, 1, "chain head");
    assert.equal(row.level, 1);
    const wantedDeserters = DESERTER_GROUP_BY_FACTION_ID[Number(agent.factionID)] || "renegades";
    assert.ok(!["deserters", "caldari_deserters", "minmatar_deserters", "gallente_deserters", "renegades"]
      .includes(row.groupKey) || row.groupKey === wantedDeserters, `agent faction ${agent.factionID} -> ${wantedDeserters}`);
    assert.equal(offered.rewards.isk, row.reward.isk, "the offer carries the authored ISK");
    assert.equal(offered.rewards.bonusIsk, row.reward.bonusISK, "the offer carries the authored bonus");
    assert.equal(offered.rewards.loyaltyPoints,
      expectedLoyaltyPoints(row.reward.baseLP, characterID, agentAuthority.getAgentByID(agent.agentID)),
      "the offer LP is the level base x system security x Connections");
    const dossier = dungeonAuthority.getTemplateByID(offered.dungeonTemplateID);
    assert.ok(dossier && dossier.siteFamily === "mission", "the private site is the global template");
    runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
    // getMissionRecord returns a clone: the site instance is created on accept, so read it again.
    const acceptedRecord = runtime.getMissionRecord(characterID, agent.agentID);
    assert.equal(acceptedRecord.runtimeStatus, "accepted");
    assert.ok(acceptedRecord.dungeonInstanceID, "the site instance exists after accept");
    await complete(characterID, agent, acceptedRecord, row);
    // The stock settlement offers part 2 from the registered shell, with its own authored reward (never zero).
    const next = runtime.getMissionRecord(characterID, agent.agentID);
    assert.ok(next, "part 2 was offered by the stock continuation path");
    const entry = chainIndex.byContentID.get(row.contentID);
    assert.equal(next.contentID, entry.nextContentID, "the next part of the same chain");
    const nextRow = rowsByID.get(next.contentID);
    assert.equal(nextRow.part, 2);
    assert.equal(next.rewards.isk, nextRow.reward.isk, "part 2 pays its own authored ISK");
    assert.equal(next.rewards.loyaltyPoints,
      expectedLoyaltyPoints(nextRow.reward.baseLP, characterID, agentAuthority.getAgentByID(agent.agentID)),
      "part 2 LP follows the same base x security x Connections rule as part 1");
    assert.ok(next.rewards.isk >= 1 && next.rewards.loyaltyPoints >= 1, "no zero pay on the continuation");
  });

// ---- R10: LP scales like stock / LU combat at the same agent (1.0 and 0.1 security) ---------------

test("R10 LP at a 1.0-sec and a 0.1-sec agent: part 1 and part 2 pay baseLP x (1.6288 - security) x Connections, ISK unchanged",
  needsReference, async () => {
    const agents = realAgents(1);
    assert.ok(agents.length >= 2, "two real ordinary level 1 Security agents");
    const originalSystemByID = worldData.getSolarSystemByID;
    try {
      for (const [agentIndex, security] of [[0, 1.0], [1, 0.1]]) {
        const agent = agents[agentIndex];
        const agentRecordIn = agentAuthority.getAgentByID(agent.agentID);
        // The fix is about the agent's system security: pin the system this agent lives in.
        worldData.getSolarSystemByID = (systemID) => (Number(systemID) === Number(agentRecordIn.solarSystemID)
          ? { ...originalSystemByID(systemID), security }
          : originalSystemByID(systemID));
        installRuntime(agent);
        const characterID = newPilot(agent);
        assert.equal(lpSecurityFactor(security), 1.6288 - security, `the stock factor at ${security}`);
        runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
        const offered = runtime.getMissionRecord(characterID, agent.agentID);
        assert.ok(offered, `an offer at a ${security} agent`);
        const row = rowsByID.get(offered.contentID);
        assert.ok(row && row.part === 1, "a chain head");
        const partOneLp = expectedLoyaltyPoints(row.reward.baseLP, characterID, agentRecordIn);
        assert.equal(offered.rewards.loyaltyPoints, partOneLp,
          `part 1 LP at ${security}: base ${row.reward.baseLP} x ${lpSecurityFactor(security)} x Connections`);
        assert.equal(offered.rewards.isk, row.reward.isk, "part 1 ISK does not move");
        runtime.doAgentAction(characterID, agent.agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT);
        const acceptedRecord = runtime.getMissionRecord(characterID, agent.agentID);
        assert.equal(acceptedRecord.runtimeStatus, "accepted");
        await complete(characterID, agent, acceptedRecord, row);
        // The stock settlement offers part 2 from the registered shell: it must carry the same rule.
        const next = runtime.getMissionRecord(characterID, agent.agentID);
        assert.ok(next, "part 2 was offered by the stock continuation path");
        const nextRow = rowsByID.get(next.contentID);
        assert.ok(nextRow && nextRow.part === 2, "part 2 of the same chain");
        assert.equal(next.rewards.loyaltyPoints,
          expectedLoyaltyPoints(nextRow.reward.baseLP, characterID, agentRecordIn),
          `part 2 LP at ${security}: base ${nextRow.reward.baseLP} x ${lpSecurityFactor(security)} x Connections`);
        assert.equal(next.rewards.isk, nextRow.reward.isk, "part 2 ISK does not move");
        assert.notEqual(next.rewards.loyaltyPoints, Math.round(nextRow.reward.baseLP),
          "part 2 is not the flat base LP the fix removes");
      }
    } finally {
      worldData.getSolarSystemByID = originalSystemByID;
    }
  });

// ---- R9: Monitor counters ---------------------------------------------------------------------

test("R9 the Monitor row reports registered, offers, share and the switch", () => {
  const generator = globalGenerator();
  const offerFramework = createLuMissionFramework({
    missionRuntime: { setExternalMissionHooks() {} },
    missionAuthority: { registerExternalMissions: () => ({ accepted: [], refused: [] }) },
    registerShells: false,
    now: () => clockNow,
  });
  offerFramework.addGenerator(generator);
  clockNow = 2000 * DAY_MS + 5000;
  let globalOffers = 0;
  for (let n = 0; n < 64; n += 1) {
    clockNow += 1000;
    if (offerFramework.offerProvider(agentRecord(201), 9000007)) globalOffers += 1;
  }
  const row = generator.stats();
  assert.equal(row.registered, 1392, "all global missions are registered");
  assert.equal(row.offerable, 464, "only the chain heads are offerable");
  assert.equal(row.setting, "luMissionsCombatGlobalEnabled");
  assert.equal(row.enabled, true);
  assert.equal(row.sharePercent, 25);
  assert.equal(row.offers, globalOffers, "offers counted");
  assert.ok(globalOffers > 0, `offers counted (${globalOffers})`);
  assert.equal(row.shareCombat, 64 - globalOffers, "share misses fall through to combat");
  assert.equal(row.offers, Object.values(row.offersByLevel).reduce((sum, value) => sum + value, 0));
  assert.ok(row.offersByGroup && Object.keys(row.offersByGroup).length > 0, "per-group counters");
});

// ---- the enemy follows the agent's own faction ---------------------------

test("Affinity: a Gallente agent's pirate (Serpentis) favours the clones group, never excludes the others", () => {
  const generator = globalGenerator();
  const candidates = generator._testing.candidatesFor(2, { level: 2, factionID: 500004 });
  const current = { sharePercent: 25, menuSize: 16 };
  const groupsOf = (menu) => new Set(menu.map((id) => globalByID.get(id).groupKey));
  let withBias = 0;
  let without = 0;
  let nonEmpty = 0;
  const days = 300;
  for (let day = 1; day <= days; day += 1) {
    const biased = generator._testing.menuFor(77, day, current, candidates, "serpentis");
    const plain = generator._testing.menuFor(77, day, current, candidates, null);
    if (biased.length > 0) nonEmpty += 1;
    if (groupsOf(biased).has("clones")) withBias += 1;
    if (groupsOf(plain).has("clones")) without += 1;
  }
  assert.equal(nonEmpty, days, "the menu is never empty");
  assert.ok(withBias > without, `clones in ${withBias} biased menus against ${without} plain ones`);
});
