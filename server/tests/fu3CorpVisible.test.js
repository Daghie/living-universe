"use strict";

// Corp members visible as capsuleers (owner request 2 Dec 2026). A player
// corporation's members are rows and pilot-directory records, not sessions:
// before this they were only in corp chat. The presence the member service
// already publishes now also feeds Local and the station guest list (the same
// synthetic seams LU pilots use), and every corp hull path stamps the member's
// character ID, owner, corp and ship category on the hull so the client reads
// a capsuleer.
//
// Rows R1-R6 fail on the base; R7-R8 are controls that pass on both.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const pilotDirectory = require(path.join(src, "space/npc/ambientTraffic/livingUniversePilotDirectory"));
const chatRuntime = require(path.join(src, "_secondary/chat/chatRuntime"));
const guestLists = require(path.join(src, "services/_shared/guestLists"));
const sessionRegistry = require(path.join(src, "services/chat/sessionRegistry"));
const projection = require(path.join(src, "services/corporation/corpReadOnlyEmployeeProjection"));
const { buildSlimItemDict } = require(path.join(src, "space/destiny/index"));
const {
  createPlayerCorpMemberStore,
} = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberStore"));
const {
  createPlayerCorpMemberService,
} = require(path.join(src, "_secondary/playerCorporations/playerCorpMemberService"));
const { createSkillTraining } = require(path.join(src, "_secondary/playerCorporations/playerCorpTraining"));
const { createMemberWallets } = require(path.join(src, "_secondary/playerCorporations/playerCorpWallet"));
const { buildHaulHulls } = require(path.join(src, "_secondary/playerCorporations/playerCorpHaulWiring"));
const { createOnGridExplore } = require(path.join(src, "_secondary/playerCorporations/explore/onGridExplore"));
const { createOnGridSalvage } = require(path.join(src, "_secondary/playerCorporations/salvage/onGridSalvage"));
const { createPiFlight } = require(path.join(src, "_secondary/playerCorporations/pi/piFlight"));
const { createCombatSquads } = require(path.join(src, "_secondary/playerCorporations/playerCorpCombatSquads"));
const { createCombatRelations } = require(path.join(src, "space/npc/npcCombatRelations"));

const SOURCE_ID = projection.PLAYER_CORP_MEMBER_PILOT_SOURCE_ID;
const PLAYER_CORP_ID = 98_000_101;
const NPC_CORP_ID = 1_000_035;
const HQ_STATION_ID = 60_003_760;
const HQ_SYSTEM_ID = 30_000_142;
const OP_SYSTEM_ID = 30_000_144;
const OTHER_SYSTEM_ID = 30_000_146;
const OBSERVER_ID = 212_999_901;
const STUB_LADDERS = Object.freeze({
  getLadder: () => [],
  isAvailable: () => true,
  listCareers: () => ["miner", "combat", "logistics", "explorer", "industrialist"],
  listHullDoctrines: () => [],
});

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

// The member service with the real directory, Local and guest list: only the
// corp record, station and who is online are stand-ins.
function buildService(repo) {
  const store = createPlayerCorpMemberStore({ repo });
  const state = {
    // characterID -> the system its op (or relocation) holds it in.
    opSystem: new Map(),
    online: true,
  };
  const service = createPlayerCorpMemberService({
    store,
    ladders: STUB_LADDERS,
    training: createSkillTraining({
      skillTrainingMath: require(path.join(src, "services/skills/training/skillTrainingMath")),
      liveFittingState: require(path.join(src, "services/fitting/liveFittingState")),
    }),
    wallets: createMemberWallets({ store }),
    pilotDirectory,
    chatRuntime,
    guests: guestLists,
    getCorporationRecord(corporationID) {
      if (corporationID === PLAYER_CORP_ID) {
        return { corporationID, isNPC: false, stationID: HQ_STATION_ID, allianceID: null };
      }
      if (corporationID === NPC_CORP_ID) return { corporationID, isNPC: true };
      return null;
    },
    getStationByID: (stationID) => (stationID === HQ_STATION_ID
      ? { stationID, solarSystemID: HQ_SYSTEM_ID }
      : null),
    sourceID: SOURCE_ID,
    now: () => 1_000,
    opPresence: (characterID) => (state.opSystem.has(characterID)
      ? { state: "on_op", solarSystemID: state.opSystem.get(characterID) }
      : null),
    presenceVisible: () => state.online,
  });
  return { service, store, state };
}

function localIDs(systemID) {
  return chatRuntime.getSyntheticLocalMembers(systemID).map((pilot) => pilot.characterID);
}

function guestIDs(stationID) {
  return guestLists.getStationGuestTuples(stationID).map(([characterID]) => characterID);
}

// A docked player at the station: it gets the stock guest notices.
function dockedObserver(stationID) {
  const notices = [];
  const observer = {
    characterID: OBSERVER_ID,
    corporationID: PLAYER_CORP_ID,
    stationid: stationID,
    // The registry only lists a session whose control connection is live.
    socket: { destroyed: false },
    sendNotification(name, idType, payload) {
      const item = payload && payload[0] && payload[0].items ? payload[0].items[0] : 0;
      notices.push({ name, idType, characterID: item });
    },
  };
  sessionRegistry.register(observer);
  return {
    observer,
    notices,
    close() {
      sessionRegistry.unregister(observer);
      guestLists.forgetObserverGuestLedger(observer);
    },
  };
}

test.beforeEach(() => {
  chatRuntime.syncSyntheticLocalMembers([], { sourceID: SOURCE_ID });
  guestLists.syncSyntheticStationGuests([], { sourceID: SOURCE_ID });
  pilotDirectory.clear({ sourceID: SOURCE_ID });
});

test.afterEach(() => {
  chatRuntime.syncSyntheticLocalMembers([], { sourceID: SOURCE_ID });
  guestLists.syncSyntheticStationGuests([], { sourceID: SOURCE_ID });
  pilotDirectory.clear({ sourceID: SOURCE_ID });
});

function addMember(service) {
  const added = service.addMember({ corporationID: PLAYER_CORP_ID, careerRole: "miner" });
  assert.equal(added.success, true, added.errorMsg);
  return added.data.member;
}

test("R1 a corp member on an op is a Local member of the system it is in, and leaves the home one", () => {
  const { service, state } = buildService(memoryRepo());
  const member = addMember(service);
  const characterID = member.characterID;
  // At home it is in the home system's Local (it is docked there).
  assert.ok(localIDs(HQ_SYSTEM_ID).includes(characterID), "docked at home: in the home Local");
  // The op holds it in space in another system.
  state.opSystem.set(characterID, OP_SYSTEM_ID);
  const published = service.publishPresence([characterID]);
  assert.equal(published.published, 1, published.errorMsg);
  assert.ok(localIDs(OP_SYSTEM_ID).includes(characterID), "in space on the op: in that system's Local");
  assert.ok(!localIDs(HQ_SYSTEM_ID).includes(characterID), "and no longer in the home Local");
});

test("R1b a boot pass publishes the whole corp presence to Local and the station guest list", async () => {
  const repo = memoryRepo();
  const first = buildService(repo).service;
  const member = addMember(first);
  pilotDirectory.clear({ sourceID: SOURCE_ID });
  chatRuntime.syncSyntheticLocalMembers([], { sourceID: SOURCE_ID });
  guestLists.syncSyntheticStationGuests([], { sourceID: SOURCE_ID });
  const restarted = buildService(repo).service;
  const started = await restarted.start();
  assert.equal(started.data.publishedCount, 1);
  assert.ok(localIDs(HQ_SYSTEM_ID).includes(member.characterID), "docked member in Local after the boot pass");
  assert.ok(guestIDs(HQ_STATION_ID).includes(member.characterID), "and on its station's guest list");
});

test("R2 a docked corp member is in GetGuests and is announced once to a docked player", (t) => {
  const { service } = buildService(memoryRepo());
  const observer = dockedObserver(HQ_STATION_ID);
  t.after(() => observer.close());
  const member = addMember(service);
  service.publishPresence([member.characterID]);
  assert.ok(guestIDs(HQ_STATION_ID).includes(member.characterID), "the member is one of the station's guests");
  const joins = observer.notices.filter((notice) =>
    notice.name === "OnCharNowInStation" && notice.characterID === member.characterID);
  assert.equal(joins.length, 1, "the docked player is told of the guest exactly once");
  assert.equal(joins[0].idType, "stationid");
});

test("R3 undocking and docking again sends leave then join, never a duplicate guest row", (t) => {
  const { service, state } = buildService(memoryRepo());
  const observer = dockedObserver(HQ_STATION_ID);
  t.after(() => observer.close());
  const member = addMember(service);
  const characterID = member.characterID;
  service.publishPresence([characterID]);
  // What the client's GetGuests pull would leave on the observer.
  guestLists.seedObserverGuestLedger(
    observer.observer,
    HQ_STATION_ID,
    guestLists.getStationGuestTuples(HQ_STATION_ID).map(([id]) => id),
  );
  observer.notices.length = 0;
  // Undock: in space on an op.
  state.opSystem.set(characterID, OP_SYSTEM_ID);
  service.publishPresence([characterID]);
  assert.deepEqual(observer.notices.map((notice) => notice.name), ["OnCharNoLongerInStation"]);
  assert.ok(!guestIDs(HQ_STATION_ID).includes(characterID), "out of the guest list while in space");
  // Dock again.
  observer.notices.length = 0;
  state.opSystem.delete(characterID);
  service.publishPresence([characterID]);
  assert.deepEqual(observer.notices.map((notice) => notice.name), ["OnCharNowInStation"]);
  assert.equal(guestIDs(HQ_STATION_ID).filter((id) => id === characterID).length, 1, "one guest row");
});

test("R4 a member leaving the system, then logging off, leaves Local", () => {
  const { service, state } = buildService(memoryRepo());
  const member = addMember(service);
  const characterID = member.characterID;
  state.opSystem.set(characterID, OP_SYSTEM_ID);
  service.publishPresence([characterID]);
  assert.ok(localIDs(OP_SYSTEM_ID).includes(characterID));
  // Relocates to another system.
  state.opSystem.set(characterID, OTHER_SYSTEM_ID);
  service.publishPresence([characterID]);
  assert.ok(!localIDs(OP_SYSTEM_ID).includes(characterID), "gone from the old system's Local");
  assert.ok(localIDs(OTHER_SYSTEM_ID).includes(characterID), "in the new system's Local");
  // Logs off (schedule): out of Local everywhere.
  state.online = false;
  service.publishPresence([characterID]);
  assert.ok(!localIDs(OTHER_SYSTEM_ID).includes(characterID), "offline: out of Local");
});

test("R6 the member source does not touch the LU pilot source", () => {
  const LU_PILOT = 2_120_000_777;
  chatRuntime.syncSyntheticLocalMembers([{
    characterID: LU_PILOT,
    characterName: "LU Pilot",
    corporationID: 1_000_035,
    solarSystemID: OP_SYSTEM_ID,
  }], { sourceID: "living_universe" });
  try {
    const { service, state } = buildService(memoryRepo());
    const member = addMember(service);
    state.opSystem.set(member.characterID, OP_SYSTEM_ID);
    service.publishPresence([member.characterID]);
    const ids = localIDs(OP_SYSTEM_ID);
    assert.ok(ids.includes(LU_PILOT), "the LU pilot is still in Local");
    assert.ok(ids.includes(member.characterID), "and the corp member joined it");
    assert.equal(ids.filter((id) => id === member.characterID).length, 1, "no duplicate member row");
  } finally {
    chatRuntime.syncSyntheticLocalMembers([], { sourceID: "living_universe" });
  }
});

// R7 control: GetMultiOwnersEx answers a character ID from the same directory
// record (configService reads it at :482), so the client can name the hull.
test("R7 control: the directory answers the member's character ID with its name", () => {
  const { service } = buildService(memoryRepo());
  const member = addMember(service);
  const record = pilotDirectory.getPilotRecord(member.characterID);
  assert.ok(record, "the member has a directory record");
  assert.equal(record.characterID, member.characterID);
  assert.ok(String(record.characterName || "").trim().length > 0, "with the name the owner lookup serves");
});

// R8 control: destiny writes the member identity on the slim as charID,
// ownerID and corpID, with the ship category. The hull rows below read the
// same builder.
function slimValue(slim, key) {
  const entry = (slim && slim.entries || []).find(([name]) => name === key);
  return entry ? entry[1] : undefined;
}

test("R8 control: a complete member hull puts charID, ownerID, corpID and categoryID on the slim", () => {
  const entity = {
    itemID: 1,
    kind: "ship",
    typeID: 648,
    groupID: 25,
    categoryID: 6,
    ownerID: 2_129_000_009,
    corporationID: PLAYER_CORP_ID,
    characterID: 0,
    pilotCharacterID: 0,
    npcPilotCharacterID: 2_129_000_009,
    slimName: "Member Nine",
    position: { x: 0, y: 0, z: 0 },
  };
  const slim = buildSlimItemDict(entity);
  assert.equal(slimValue(slim, "charID"), 2_129_000_009);
  assert.equal(slimValue(slim, "ownerID"), 2_129_000_009);
  assert.equal(slimValue(slim, "corpID"), PLAYER_CORP_ID);
  assert.equal(slimValue(slim, "categoryID"), 6);
});

// ---------------------------------------------------------------------------
// R5: every corp hull path hands the member's identity to the draw. The fake
// NPC service builds the entity the way nativeNpcService does: the override
// options become its owner/corp, and the caller stamps the pilot fields.
// ---------------------------------------------------------------------------
const MEMBER = 2_129_000_010;
const HULL_TYPE = 648; // Iteron Mark V, a ship (categoryID 6)
const NPC_OWNER_FALLBACK = 1_000_129;

function memberHullNpc() {
  const entities = new Map();
  const spawns = [];
  let nextID = 8_000_000;
  return {
    entities,
    spawns,
    spawnNpcBatchInSystem(systemID, options) {
      spawns.push({ systemID, options });
      const entityID = (nextID += 1);
      const position = options.position || { x: 0, y: 0, z: 0 };
      entities.set(entityID, {
        itemID: entityID,
        kind: "ship",
        typeID: HULL_TYPE,
        groupID: 25,
        categoryID: 6,
        // What nativeNpcService writes from the options.
        ownerID: options.ownerIDOverride || NPC_OWNER_FALLBACK,
        corporationID: options.corporationIDOverride || NPC_OWNER_FALLBACK,
        characterID: 0,
        pilotCharacterID: 0,
        npcPilotCharacterID: undefined,
        itemName: options.anchorName,
        slimName: options.slimNameOverride,
        position: { ...position },
        radius: 50,
      });
      return { success: true, data: { spawnedEntityIDs: [entityID] } };
    },
    destroyNpcControllerByEntityID(entityID) { entities.delete(entityID); return { success: true }; },
    issueManualOrder() { return { success: true }; },
    clearManualOrder() { return { success: true }; },
    setControllerAnchor() { return { success: true }; },
    wakeNpcController() {},
    setBehaviorOverrides() {},
    pauseNpcController() { return { success: true }; },
    activateNpcController() { return { success: true }; },
    getControllerByEntityID: () => null,
  };
}

function assertMemberHull(entity, characterID, corporationID, label) {
  assert.ok(entity, `${label}: the hull was drawn`);
  assert.equal(entity.npcPilotCharacterID, characterID, `${label}: the slim's charID is the member`);
  assert.equal(entity.ownerID, characterID, `${label}: ownerID is the member (the client's capsuleer check)`);
  const slim = buildSlimItemDict(entity);
  assert.equal(slimValue(slim, "charID"), characterID, `${label}: charID on the wire`);
  assert.equal(slimValue(slim, "ownerID"), characterID, `${label}: ownerID on the wire`);
  assert.equal(slimValue(slim, "corpID"), corporationID, `${label}: the player corp on the wire`);
  assert.equal(slimValue(slim, "categoryID"), 6, `${label}: ship category`);
}

// A re-presented native hull is rebuilt with no pilot identity: what the
// engine hands back must not be trusted.
function stripIdentity(entity) {
  entity.npcPilotCharacterID = undefined;
  entity.pilotCharacterID = 0;
  entity.ownerID = NPC_OWNER_FALLBACK;
}

test("R5a a haul (and combat-in-view) hull carries the member as charID, owner and corp", () => {
  const npc = memberHullNpc();
  const scene = {
    systemID: OP_SYSTEM_ID,
    sessions: new Map(),
    dynamicEntities: npc.entities,
    getEntityByID: (entityID) => npc.entities.get(entityID) || null,
  };
  const built = buildHaulHulls({
    engine: { worldData: { getStargatesForSystem: () => [], getStationsForSystem: () => [] } },
    core: { npcCatalogRegistry: { registerRuntimeNpcRowSource: () => ({ success: true }) } },
    npc,
    getScene: (systemID) => (systemID === OP_SYSTEM_ID ? scene : null),
    typeName: () => "Iteron Mark V",
  });
  assert.ok(built, "the hull machinery is available");
  const entityID = built.hulls.spawn({
    systemID: OP_SYSTEM_ID,
    scene,
    characterID: MEMBER,
    corporationID: PLAYER_CORP_ID,
    hullTypeID: HULL_TYPE,
    name: "Member Ten",
    key: "courier:1",
    position: { x: 0, y: 0, z: 0 },
  });
  assert.ok(entityID > 0, "the hull spawned");
  assertMemberHull(scene.getEntityByID(entityID), MEMBER, PLAYER_CORP_ID, "haul");
  const entity = scene.getEntityByID(entityID);
  stripIdentity(entity);
  built.hulls.keepPilot(OP_SYSTEM_ID, entityID, MEMBER);
  assertMemberHull(entity, MEMBER, PLAYER_CORP_ID, "haul after re-presentation");
});

test("R5b an on-grid explorer hull carries the member as charID, owner and corp", () => {
  const npc = memberHullNpc();
  const scene = {
    systemID: OP_SYSTEM_ID,
    sessions: new Map([[1, {}]]),
    dynamicEntities: npc.entities,
    getEntityByID: (entityID) => npc.entities.get(entityID) || null,
  };
  const crew = {
    characterID: MEMBER,
    name: "Member Ten",
    corporationID: PLAYER_CORP_ID,
    allianceID: 0,
    shipItemID: 500,
    shipTypeID: 605,
    profileID: "explorer_profile",
    skillMap: new Map(),
    analyzer: { coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 },
  };
  const run = createOnGridExplore({
    getScene: (systemID) => (systemID === OP_SYSTEM_ID ? scene : null),
    listCorporationIDs: () => [PLAYER_CORP_ID],
    candidates: (corporationID, busy) => (busy.has(MEMBER) ? [] : [crew]),
    systemsFor: () => [OP_SYSTEM_ID],
    sitesIn: () => [{ instanceID: "i1", siteKey: "s1", name: "Data site", systemID: OP_SYSTEM_ID, position: { x: 0, y: 0, z: 0 } }],
    work: {
      prepare: () => ({ success: true }),
      // One can to work: an explorer is only sent to a site that has one.
      openCans: () => [{
        itemID: 11,
        entity: { itemID: 11, position: { x: 1_000_000, y: 0, z: 0 }, radius: 0 },
        hacked: false,
        hasItems: true,
        canAttempt: true,
      }],
      listCans: () => [],
      solveCan: () => "won",
      markHacking() {},
      markSecure() {},
      settleCan: () => ({ success: true }),
      completeSite: () => true,
    },
    npc,
    modules: { analyzer: () => ({ itemID: 1, typeID: 22175 }), activate: () => ({ success: true, durationMs: 1000 }) },
    cargo: { free: () => 100, snapshot: () => new Map(), list: () => [], typeVolume: () => 1 },
    loot: { items: () => [], take: () => ({ success: true }) },
    bank: () => ({ success: true }),
    now: () => 1000,
    setRepeating: () => 1,
    clearRepeating: () => {},
  });
  run.poll();
  const flying = run.isFlying(MEMBER);
  assert.ok(flying, "the explorer is flying");
  const entity = scene.getEntityByID(flying.entityID);
  assertMemberHull(entity, MEMBER, PLAYER_CORP_ID, "explore");
  stripIdentity(entity);
  run.tick(); // every tick re-binds the pilot
  assertMemberHull(entity, MEMBER, PLAYER_CORP_ID, "explore after re-presentation");
});

test("R5c an on-grid salvager hull carries the member as charID, owner and corp", () => {
  const npc = memberHullNpc();
  const wrecks = [{ itemID: 7001, position: { x: 20_000, y: 0, z: 0 }, radius: 10 }];
  for (const wreck of wrecks) npc.entities.set(wreck.itemID, wreck);
  const scene = {
    systemID: OP_SYSTEM_ID,
    sessions: new Map([[1, {}]]),
    dynamicEntities: npc.entities,
    getEntityByID: (entityID) => npc.entities.get(entityID) || null,
    getTargetsForEntity: () => [],
    removeLockedTarget() {},
  };
  const crew = {
    characterID: MEMBER,
    name: "Member Ten",
    corporationID: PLAYER_CORP_ID,
    allianceID: 0,
    shipItemID: 501,
    shipTypeID: 16238,
    profileID: "salvage_profile",
    skillMap: new Map(),
    drones: [],
  };
  const service = createOnGridSalvage({
    ledger: null,
    hullLost: () => ({ booked: true }),
    getScene: (systemID) => (systemID === OP_SYSTEM_ID ? scene : null),
    listCorporationIDs: () => [PLAYER_CORP_ID],
    bookmarks: {
      listToSalvage: () => [{ bookmarkID: 5, locationID: OP_SYSTEM_ID, x: 0, y: 0, z: 0, memo: "Wrecks" }],
      markDone: () => ({ success: true }),
    },
    siteWrecks: () => [{ wreckID: 7001, createdAtMs: 1_700 }],
    pickMember: () => crew,
    npc,
    modules: { fitted: () => [] },
    drones: { launch: () => ({ success: true, droneEntityIDs: [] }), assign: () => ({ success: true }), carrying: () => false, cleanup() {} },
    cargo: { free: () => 100, snapshot: () => new Map(), list: () => [], typeVolume: () => 10 },
    loot: { items: () => [], take: () => ({ success: true }) },
    bank: () => ({ success: true }),
    isLocked: () => false,
    now: () => 1000,
    setRepeating: () => 1,
    clearRepeating: () => {},
  });
  service.poll();
  const flying = service.isFlying(MEMBER);
  assert.ok(flying, "the salvager is flying");
  const entity = scene.getEntityByID(flying.entityID);
  assertMemberHull(entity, MEMBER, PLAYER_CORP_ID, "salvage");
  stripIdentity(entity);
  service.tick(); // every tick re-binds the pilot
  assertMemberHull(entity, MEMBER, PLAYER_CORP_ID, "salvage after re-presentation");
});

test("R5d a PI flight hull carries the member as charID, owner and corp", () => {
  const npc = memberHullNpc();
  const scene = {
    systemID: OP_SYSTEM_ID,
    sessions: new Map(),
    dynamicEntities: npc.entities,
    getEntityByID: (entityID) => npc.entities.get(entityID) || null,
  };
  const flight = createPiFlight({
    getScene: (systemID) => (systemID === OP_SYSTEM_ID ? scene : null),
    npc,
    warpToPoint: () => ({ success: true }),
    profileFor: () => "pi_profile",
    hullLost: () => ({ booked: true }),
    planetMeta: () => ({ position: { x: 1e9, y: 0, z: 0 }, radius: 1e6, itemName: "Test I" }),
    memberName: () => "Member Ten",
  });
  const spawned = flight.spawn({
    corporationID: PLAYER_CORP_ID,
    characterID: MEMBER,
    hullTypeID: HULL_TYPE,
    solarSystemID: OP_SYSTEM_ID,
    planetID: 40_000_001,
    officeID: 0,
  });
  assert.equal(spawned.success, true, spawned.errorMsg);
  const entity = scene.getEntityByID(spawned.entityID);
  assertMemberHull(entity, MEMBER, PLAYER_CORP_ID, "PI");
  stripIdentity(entity);
  assert.equal(flight.status({ solarSystemID: OP_SYSTEM_ID, entityID: spawned.entityID }), "alive");
  assertMemberHull(entity, MEMBER, PLAYER_CORP_ID, "PI after re-presentation");
});

test("R5e a combat squad hull carries the member as charID, owner and corp", () => {
  const npc = memberHullNpc();
  const observerShip = { itemID: 5_000_001, kind: "ship", position: { x: 1_000_000, y: 0, z: 0 } };
  npc.entities.set(observerShip.itemID, observerShip);
  const scene = {
    systemID: OP_SYSTEM_ID,
    sessions: new Map([[1, { _space: { shipID: observerShip.itemID } }]]),
    dynamicEntities: npc.entities,
    getEntityByID: (entityID) => npc.entities.get(entityID) || null,
    getCurrentSimTimeMs: () => 1000,
    queuedWarps: new Map(),
    hasQueuedWarpOrder: () => false,
  };
  const fc = {
    PHASE: { FORMING: "forming", ENGAGED: "engaged" },
    FC_TICK_MS: 1_500,
    FORMATION_RANGE_STEP_METERS: 500,
    buildFleetRecord: (fields) => ({ ...fields, phase: "forming", targetEntityID: 0, line: null }),
    ensureFleetLeader: (targetScene, fleet) => { fleet.fcEntityID = fleet.memberEntityIDs[0] || 0; },
    enterForming: (targetScene, fleet) => { fleet.phase = "forming"; fleet.targetEntityID = 0; },
    superviseFleet: (targetScene, fleet) => { fleet.phase = "engaged"; fleet.targetEntityID = 0; },
  };
  const squads = createCombatSquads({
    getScene: (systemID) => (systemID === OP_SYSTEM_ID ? scene : null),
    npc,
    fc,
    profileFor: () => ({ profileID: "combat_profile" }),
    relations: createCombatRelations(),
    threatMemory: { threats: () => [] },
    sites: { materialize: () => ({ position: { x: 5_000_000, y: 0, z: 0 } }), isActive: () => true },
    getCorporationRecord: () => ({ corporationName: "Test Corp", allianceID: null }),
    hullSizeOf: () => "frigate",
    now: () => 1000,
    setRepeating: () => ({}),
    clearRepeating: () => {},
    ops: { creditLiveCombat: () => ({ success: true }), markLostLive: () => ({ success: true }) },
  });
  const attendee = { characterID: MEMBER, name: "Member Ten", shipTypeID: 603, squadID: "dps", slot: "dps", fleetRole: "dps", state: "staged" };
  const op = {
    opID: `${PLAYER_CORP_ID}-1`,
    corporationID: PLAYER_CORP_ID,
    name: "Clear the site",
    type: "fleet",
    status: "running",
    staging: { solarSystemID: OP_SYSTEM_ID },
    target: { kind: "rat_site", siteID: "41", name: "Hideaway", instanceID: 7_001 },
    roe: { mode: "npcs" },
    squads: { dps: { squadID: "dps", order: { kind: "engage" } } },
    attendees: { [MEMBER]: attendee },
  };
  squads.pollOne(op, 1000);
  const liveState = squads.describe(op);
  assert.equal(liveState.live, true, "the op is on grid");
  const ship = liveState.ships.find((entry) => entry.characterID === MEMBER);
  assert.ok(ship, "the member's hull is live");
  assertMemberHull(scene.getEntityByID(ship.entityID), MEMBER, PLAYER_CORP_ID, "combat squad");
});
