"use strict";

// Player corporation members' home station and ships: a member buys the next
// rung it can fly and afford from LU seed stock into its home hangar; the corp
// issues real hulls from its office hangar and gets them back on a kick; a
// lost ship sends the pod home; and moving the HQ moves the members.
//
// Ported from the LU Corp test of the same name that #485 (Dynamic Corp)
// deleted. #485 keeps the pod return and the HQ move, so those old
// assertions are run against it. Changes for #485's design: LU Corp's static
// ladders are gone (a fixed test ladder built by item name stands in; with
// no reference data it is empty, as the old one was), LU stock hulls are
// gone, and the hauler career is merged into the industrialist's.
// Not ported, removed by design (members never buy ships; the corp builds
// them through ship orders, covered by playerCorpShipOrders.test.js and
// playerCorpKitsOnQueue.test.js; /corpmember buy, issue and return are gone):
// - "a member with enough ISK and skills buys a Retriever into its home hangar"
// - "purchases need an office at home, refund when stock is out, and resume
//   after a market outage"
// - "a corp-issued hull leaves the corp hangar, follows an HQ move and returns
//   on kick"
// - "/corpmember buy, pay and lose drive a member's ships"
// - "a hull comes from the home station, then the home region, then anywhere
//   LU stocks it"
// Ported with a change: "a lost corp hull leaves the world and the pod flies
// home to the best hull left" now loses a hull the veteran brought (#485 has
// no corp-issued hulls), so the corp hangar item check is dropped.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const reference = require("./helpers/referenceData").linkReferenceData();
// Ladders, hull names and item rows all need the item registry.
const skip = reference.available ? false : reference.reason;

const src = path.join(__dirname, "..", "src");
const pilotDirectory = require(path.join(src, "space/npc/ambientTraffic/livingUniversePilotDirectory"));
const projection = require(path.join(src, "services/corporation/corpReadOnlyEmployeeProjection"));
const doctrineAuthoring = require(path.join(src, "space/npc/governance/doctrineAuthoring"));
const skillTrainingMath = require(path.join(src, "services/skills/training/skillTrainingMath"));
const liveFittingState = require(path.join(src, "services/fitting/liveFittingState"));
const { DeadlineQueue } = require(path.join(src, "space/liveEvents/deadlineQueue"));
const headquartersListeners = require(path.join(src, "services/corporation/corporationHeadquartersListeners"));
const { createPlayerCorpMemberStore } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberStore"));
const { createPlayerCorpMemberService } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberService"));
const { createSkillTraining } = require(path.join(src, "_secondary/playerCorporations/playerCorpTraining"));
const { createMemberWallets } = require(path.join(src, "_secondary/playerCorporations/playerCorpWallet"));
const { createCorpHome } = require(path.join(src, "_secondary/playerCorporations/playerCorpHome"));
const { WINDOW_MS, POD_RETURN_MS, RELOCATION_WINDOWS } = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberShips"));

const SOURCE_ID = projection.PLAYER_CORP_MEMBER_PILOT_SOURCE_ID;
const PLAYER_CORP_ID = 98_000_301;
const CEO_ID = 90_000_043;
const JITA_STATION_ID = 60_003_760;
const JITA_SYSTEM_ID = 30_000_142;
const AMARR_STATION_ID = 60_008_494;
const OFFICE_ID = 77_000_001;
const AMARR_OFFICE_ID = 77_000_002;

function memoryRepo() {
  const tables = {};
  function walk(table, pathArg, create) {
    const segments = String(pathArg).split("/").filter(Boolean);
    let node = tables[table] || (create ? (tables[table] = {}) : null);
    for (const segment of segments.slice(0, -1)) {
      if (!node) return { parent: null };
      if (!(segment in node)) {
        if (!create) return { parent: null };
        node[segment] = {};
      }
      node = node[segment];
    }
    return { parent: node, key: segments[segments.length - 1] };
  }
  return {
    read(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      return parent && key in parent
        ? { success: true, data: parent[key] }
        : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    },
    write(table, pathArg, value) {
      const { parent, key } = walk(table, pathArg, true);
      parent[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      if (parent) delete parent[key];
      return { success: true };
    },
  };
}

const quietChat = {
  syncSyntheticCorporationMembers() {},
  upsertSyntheticCorporationMembers() {},
  removeSyntheticPilotMembers() {},
};

// #485: a fixed ladder per career, each rung's skills derived from its hull
// by item name as LU Corp's ladders were; empty without reference data.
const TEST_LADDER_SPECS = Object.freeze({
  miner: ["Venture", "Retriever"],
  combat: ["Merlin"],
});
let sharedLadders = null;
function ladders() {
  if (sharedLadders) return sharedLadders;
  const byRole = {};
  for (const [role, hulls] of Object.entries(reference.available ? TEST_LADDER_SPECS : {})) {
    byRole[role] = hulls.map((hullName, index) => {
      const hullTypeID = doctrineAuthoring.itemTypeIDByName(hullName);
      return {
        index,
        step: index + 1,
        rungID: `${role}_${index + 1}`,
        label: hullName,
        hullTypeID,
        hullName,
        modules: [],
        charges: [],
        requirements: doctrineAuthoring.derivePilotSkills([hullTypeID])
          .map(({ typeID, level }) => ({ typeID, level, name: doctrineAuthoring.itemNameByTypeID(typeID) })),
      };
    });
  }
  sharedLadders = {
    getLadder: (role) => byRole[role] || [],
    isAvailable: () => Boolean(reference.available),
    listCareers: () => Object.keys(byRole),
    listHullDoctrines: () => [],
  };
  return sharedLadders;
}

function typeName(typeID) {
  return doctrineAuthoring.itemNameByTypeID(typeID);
}

// The fast lane has no static universe (linkWorldData is the world lane), so
// stations are stubbed: two economy stations in The Forge and one in Domain.
const FORGE_ECONOMY_STATION_ID = 60_003_466;
const STATIONS = new Map([
  [JITA_STATION_ID, { stationID: JITA_STATION_ID, solarSystemID: JITA_SYSTEM_ID, regionID: 10_000_002, stationName: "Jita IV - Moon 4" }],
  [FORGE_ECONOMY_STATION_ID, { stationID: FORGE_ECONOMY_STATION_ID, solarSystemID: 30_000_144, regionID: 10_000_002, stationName: "Perimeter" }],
  [AMARR_STATION_ID, { stationID: AMARR_STATION_ID, solarSystemID: 30_002_187, regionID: 10_000_043, stationName: "Amarr VIII (Oris)" }],
]);

function stationOf(stationID) {
  return STATIONS.get(Number(stationID)) || null;
}

// A corporation whose HQ the test can move, an office at each station named,
// and the real item store.
function buildWorld(options = {}) {
  const repo = options.repo || memoryRepo();
  const clock = options.clock || { ms: 1_000_000 };
  const corp = options.corp || {
    corporationID: PLAYER_CORP_ID,
    corporationName: "Ashen Veil Industries",
    tickerName: "ASHV",
    isNPC: false,
    stationID: JITA_STATION_ID,
    ceoID: CEO_ID,
  };
  const offices = options.offices || [{ officeID: OFFICE_ID, stationID: JITA_STATION_ID }];
  const itemStore = require(path.join(src, "services/inventory/itemStore"));
  const getCorporationRecord = options.getCorporationRecord ||
    ((corporationID) => (corporationID === corp.corporationID ? { ...corp } : null));
  const store = createPlayerCorpMemberStore({ repo });
  const timers = [];
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory,
    chatRuntime: quietChat,
    getCorporationRecord,
    getStationByID: stationOf,
    sourceID: SOURCE_ID,
    ladders: ladders(),
    training: createSkillTraining({ skillTrainingMath, liveFittingState, typeName }),
    wallets: createMemberWallets({ store, now: () => clock.ms }),
    home: createCorpHome({
      getCorporationRecord,
      getStationByID: stationOf,
      getCorporationOffices: (corporationID) => (corporationID === corp.corporationID ? offices : []),
      itemStore,
      typeName,
    }),
    DeadlineQueue,
    typeName,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
    now: () => clock.ms,
  });
  return { service, store, repo, clock, corp, offices, itemStore, timers };
}

function member(service, corporationID, characterID) {
  const described = service.describeCorporation({ corporationID, characterID: CEO_ID });
  assert.equal(described.success, true, described.errorMsg);
  return described.data.members.find((entry) => entry.characterID === characterID);
}

const RETRIEVER = 17478;

test.afterEach(() => {
  pilotDirectory.clear({ sourceID: SOURCE_ID });
  projection.unregisterSyntheticEmployeeRemover(SOURCE_ID);
  headquartersListeners.unregisterHeadquartersListener("playerCorporations-test");
});

test("a lost hull sends the pod home to the best hull left", { skip }, () => {
  const world = buildWorld();
  const { service, clock } = world;
  // #485: no corp-issued hulls; the veteran joins with a Retriever it brought.
  const added = service.addMember({
    corporationID: PLAYER_CORP_ID, careerRole: "miner", tier: "veteran",
    hulls: [{ typeID: RETRIEVER, name: "Retriever", source: "brought" }],
  });
  assert.equal(added.success, true, added.errorMsg);
  const { characterID } = added.data.member;
  assert.equal(member(service, PLAYER_CORP_ID, characterID).ship.name, "Retriever");

  const lost = service.recordLoss({ characterID, solarSystemID: 30_000_144 });
  assert.equal(lost.success, true, lost.errorMsg);
  let entry = member(service, PLAYER_CORP_ID, characterID);
  assert.equal(entry.state, "podded");
  assert.equal(entry.ship, null);
  assert.equal(entry.lossCount, 1);
  assert.equal(entry.movement.toStationID, JITA_STATION_ID);
  // In space, and in Local as a capsuleer (the 28 Oct 2026 rule the LU
  // pilots follow); only a scheduled logoff hides it.
  const record = pilotDirectory.getPilotRecord(characterID);
  assert.equal(record.stationID, null);
  assert.equal(record.localVisible, true);
  assert.equal(service.recordLoss({ characterID }).errorMsg, "PLAYER_CORP_MEMBER_PODDED");

  clock.ms += POD_RETURN_MS;
  assert.deepEqual(service.processArrivals(clock.ms), [characterID]);
  entry = member(service, PLAYER_CORP_ID, characterID);
  assert.equal(entry.state, "docked");
  assert.equal(pilotDirectory.getPilotRecord(characterID).stationID, JITA_STATION_ID);
  assert.equal(service.recordLoss({ characterID }).errorMsg, "PLAYER_CORP_MEMBER_NO_SHIP");
});

test("moving HQ through the native call moves every member over a few windows", () => {
  const corporationState = require(path.join(src, "services/corporation/corporationState"));
  const runtimeState = require(path.join(src, "services/corporation/corporationRuntimeState"));
  const characterState = require(path.join(src, "services/character/characterState"));
  const sessionRegistry = require(path.join(src, "services/chat/sessionRegistry"));
  const CorpStationMgr = require(path.join(src, "services/corporation/corpStationMgrService"));
  const fixtures = require(path.join(src, "services/corporation/coreFixtureSeeder"));
  fixtures.ensureCoreFixtures();
  const corporationID = fixtures.PLAYER_CORPORATION_ID;
  const ceoID = fixtures.PLAYER_CEO_CHARACTER_ID;
  const character = characterState.getCharacterRecord(ceoID);
  const dockedAt = Number(character.stationID);
  assert.ok(dockedAt > 0, "the fixture CEO is docked");
  const original = corporationState.getCorporationRecord(corporationID);
  if (!STATIONS.has(dockedAt)) {
    STATIONS.set(dockedAt, { stationID: dockedAt, solarSystemID: Number(character.solarSystemID), regionID: 10_000_002, stationName: "Fixture station" });
  }
  const elsewhere = dockedAt === AMARR_STATION_ID ? JITA_STATION_ID : AMARR_STATION_ID;
  const elsewhereSystem = stationOf(elsewhere).solarSystemID;
  assert.equal(runtimeState.updateCorporationRecord(corporationID, { stationID: elsewhere, solarSystemID: elsewhereSystem }).success, true);

  const clock = { ms: 5_000_000 };
  const world = buildWorld({
    clock,
    corp: { corporationID },
    getCorporationRecord: corporationState.getCorporationRecord,
  });
  const { service } = world;
  headquartersListeners.registerHeadquartersListener("playerCorporations-test", (event) => service.onHeadquartersMoved(event));
  const members = ["miner", "industrialist", "combat"].map((careerRole) =>
    service.addMember({ corporationID, careerRole }).data.member.characterID);
  assert.deepEqual(members.map((id) => member(service, corporationID, id).homeStationID), [elsewhere, elsewhere, elsewhere]);

  const session = {
    characterID: ceoID,
    charid: ceoID,
    userid: character.accountId ?? character.accountID,
    corporationID,
    corpid: corporationID,
    stationid: dockedAt,
    stationID: dockedAt,
    locationid: dockedAt,
    solarsystemid2: Number(character.solarSystemID),
  };
  // The handler reads the station from the static universe the fast lane lacks.
  const worldData = require(path.join(src, "space/worldData"));
  const realGetStationByID = worldData.getStationByID;
  worldData.getStationByID = (stationID) => realGetStationByID(stationID) || stationOf(stationID);
  sessionRegistry.register(session);
  try {
    assert.equal(new CorpStationMgr().Handle_MoveCorpHQHere([], session), null);
  } finally {
    sessionRegistry.unregister(session);
    worldData.getStationByID = realGetStationByID;
  }
  assert.equal(corporationState.getCorporationRecord(corporationID).stationID, dockedAt);

  const states = () => members.map((id) => member(service, corporationID, id));
  assert.deepEqual(states().map((entry) => [entry.state, entry.movement && entry.movement.toStationID]),
    members.map(() => ["relocating", dockedAt]));
  // Staggered: a member lands in each of the next RELOCATION_WINDOWS windows.
  const landedBy = [];
  for (let window = 1; window <= RELOCATION_WINDOWS; window += 1) {
    clock.ms = 5_000_000 + window * WINDOW_MS;
    landedBy.push(service.processArrivals(clock.ms).length);
  }
  assert.deepEqual(landedBy, [1, 1, 1]);
  assert.deepEqual(states().map((entry) => [entry.state, entry.homeStationID]), members.map(() => ["docked", dockedAt]));
  assert.equal(pilotDirectory.getPilotRecord(members[0]).stationID, dockedAt);

  runtimeState.updateCorporationRecord(corporationID, { stationID: original.stationID, solarSystemID: original.solarSystemID });
});
