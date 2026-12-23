"use strict";

// One final face per pilot (public issue 5), the hireling and crew side, and the game-process
// glue that delivers the map to the image process. Each test names the mutant it kills.
// Isolated store (the hireling services reach gameStore), unlike livingPilotPortraits.test.js.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const directory = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniversePilotDirectory",
));
const { resolveRuntimeImagesDir } = require(path.join(repoRoot, "server/src/gameStore/storeRoot"));
const { createContractService } = require(path.join(
  repoRoot,
  "server/src/services/industrialHirelings/industrialHirelingContracts",
));
const { createIndustrialHirelingIdentityService } = require(path.join(
  repoRoot,
  "server/src/services/industrialHirelings/industrialHirelingIdentity",
));

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createMemoryStateStore(initialContracts = []) {
  const contracts = new Map(initialContracts.map((contract) => [String(contract.contractID), cloneValue(contract)]));
  let serial = 0;
  return {
    allocateContractID(nowMs) {
      serial += 1;
      return {
        success: true,
        data: { contractID: `industrial-hireling-${String(serial).padStart(8, "0")}`, serial, allocatedAtMs: nowMs },
      };
    },
    getContract(contractID) {
      return cloneValue(contracts.get(String(contractID)) || null);
    },
    listContracts() {
      return [...contracts.values()].map(cloneValue);
    },
    saveContract(contract) {
      contracts.set(String(contract.contractID), cloneValue(contract));
      return { success: true, data: cloneValue(contract) };
    },
  };
}

function buildContractService(store) {
  return createContractService({
    config: {
      livingUniverseEnabled: true,
      industrialHirelingsEnabled: true,
      industrialHirelingsMiningEnabled: true,
      industrialHirelingsHaulingEnabled: true,
      industrialMiningCrewsEnabled: true,
      industrialHirelingsRemoteSitesEnabled: true,
      industrialHirelingsNavigationLegSeconds: 10,
      industrialHirelingsFollowNavigationLegSeconds: 3,
      industrialHirelingsMaxActivePerCharacter: 4,
    },
    stateStore: store,
    siteCatalog: {
      validateSite: () => ({ success: false, errorMsg: "INDUSTRIAL_HIRELING_SITE_NOT_FOUND" }),
      describeSite: () => null,
      describeSystem: (systemID) => ({ systemID: Number(systemID), systemName: "S", security: 0.8, securityClass: "highsec" }),
    },
    navigationTopology: {
      getStationSolarSystemID: (stationID) => (Number(stationID) === 100 ? 1 : 0),
      getShortestPath: (from, to) => (Number(from) === Number(to) ? [Number(from)] : [Number(from), Number(to)]),
    },
  });
}

function buildIdentityService(contractService) {
  return createIndustrialHirelingIdentityService({
    pilotDirectory: directory,
    contractService,
    chatRuntime: {},
    contactBook: { publishContacts() {}, revokeContacts() {} },
  });
}

// Other pilots wearing faces in the same bucket, so a different pick would show.
function crowdTheBucket(race) {
  const crowd = Array.from({ length: 80 }, (_, index) => ({
    actorID: `traffic-actor-${1000 + index * 2}`,
    role: "traffic",
    raceID: race,
    factionID: 500001,
    currentSystemID: 30_000_142,
  }));
  directory.prepareActorIdentities(crowd);
}

test("a single hireling keeps ONE face across presence syncs and a restart (kills: face not kept on the contract row)", () => {
  directory.clear();
  const store = createMemoryStateStore([{
    contractID: "hire-1",
    serial: 900001,
    ownerCharacterID: 42,
    ownerCorporationID: 1_000_035,
    role: "hauler",
    state: "active",
    order: "standby",
    revision: 1,
    navigation: { currentSystemID: 30_000_142 },
  }]);
  const identity = buildIdentityService(buildContractService(store));
  const faces = [];
  for (let round = 0; round < 4; round += 1) {
    const result = identity.ensureIdentity(store.getContract("hire-1"), { systemID: 30_000_142 }, 1_000 + round);
    assert.equal(result.success, true, result.errorMsg);
    faces.push(result.data.pilot.portraitSourceCharacterID);
  }
  assert.equal(new Set(faces).size, 1, `one face across syncs, got ${faces}`);
  const row = store.getContract("hire-1");
  assert.equal(row.portraitSourceCharacterID, faces[0], "the face is saved on the contract");
  assert.equal(row.portraitLocked, true);

  // Restart: the module forgets everything and other pilots now wear faces.
  directory.clear();
  crowdTheBucket(1);
  const after = identity.ensureIdentity(store.getContract("hire-1"), { systemID: 30_000_142 }, 2_000);
  assert.equal(after.data.pilot.portraitSourceCharacterID, faces[0], "the same face after a restart");
});

test("every crew member keeps ONE face across presence syncs and a restart (kills: face not kept on the member row)", () => {
  directory.clear();
  const store = createMemoryStateStore();
  const contractService = buildContractService(store);
  const hired = contractService.hire({
    crewTypeID: "frigate_escort_wing",
    ownerCharacterID: 42,
    ownerCorporationID: 84,
    homeStationID: 100,
    currentSystemID: 1,
  }, 5_000);
  assert.equal(hired.success, true, hired.errorMsg);
  const contractID = hired.data.contractID;
  const identity = buildIdentityService(contractService);
  const rounds = [];
  for (let round = 0; round < 3; round += 1) {
    const result = identity.ensureCrewIdentities(store.getContract(contractID), { systemID: 1 }, 6_000 + round);
    assert.equal(result.success, true, result.errorMsg);
    rounds.push(result.data.members.map((member) => member.portraitSourceCharacterID));
  }
  assert.ok(rounds[0].length >= 3 && rounds[0].every((face) => face > 0), `faces ${rounds[0]}`);
  assert.deepEqual(rounds[1], rounds[0]);
  assert.deepEqual(rounds[2], rounds[0]);
  assert.ok(store.getContract(contractID).members.every((member) => member.portraitLocked === true), "saved on every member row");

  directory.clear();
  crowdTheBucket(1);
  const after = identity.ensureCrewIdentities(store.getContract(contractID), { systemID: 1 }, 7_000);
  assert.deepEqual(after.data.members.map((member) => member.portraitSourceCharacterID), rounds[0], "same faces after a restart");
});

test("the image process gets the map and the worn-faces list from the 2 s sync (kills: dropped setPortraitSources / publish call)", async () => {
  {
    const { __testing } = require(path.join(repoRoot, "server/src/_secondary/image/server"));
    directory.clear();
    const actors = Array.from({ length: 6 }, (_, index) => ({
      actorID: `traffic-actor-${index + 1}`, role: "traffic", raceID: 1, factionID: 500001, currentSystemID: 30_000_142,
    }));
    directory.syncActors(actors, { sourceID: "portrait-glue" });
    const sent = [];
    let ready = false;
    const owner = {
      getSnapshot: () => ({ ready }),
      setPortraitSources: async (map) => { sent.push(map); },
    };
    assert.equal(await __testing.syncPortraitSources(owner), false, "nothing is sent before the image process is ready");
    assert.equal(sent.length, 0);
    ready = true;
    assert.equal(await __testing.syncPortraitSources(owner), true);
    assert.equal(sent.length, 1);
    for (const one of actors) {
      assert.equal(sent[0][one.pilot.characterID], one.pilot.portraitSourceCharacterID, "each pilot maps to its face");
    }
    const target = path.join(resolveRuntimeImagesDir(), "Character", "assigned-portraits.json");
    const worn = [...new Set(actors.map((one) => one.pilot.portraitSourceCharacterID))].sort((a, b) => a - b);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")).agentIDs, worn, "the download tool's list is written");
    assert.equal(await __testing.syncPortraitSources(owner), false, "no change, nothing sent");
    assert.equal(sent.length, 1);
    directory.syncActors([...actors, {
      actorID: "traffic-actor-7", role: "traffic", raceID: 1, factionID: 500001, currentSystemID: 30_000_142,
    }], { sourceID: "portrait-glue" });
    assert.equal(await __testing.syncPortraitSources(owner), true, "a new pilot sends the map again");
    assert.equal(sent.length, 2);
    assert.equal(Object.keys(sent[1]).length, 7);
  }
});

test("a 1.0 hireling whose name and ID are already saved still gets its new face saved (kills: unchanged check ignoring the face)", () => {
  directory.clear();
  const store = createMemoryStateStore([{
    contractID: "hire-old",
    serial: 900002,
    ownerCharacterID: 42,
    ownerCorporationID: 1_000_035,
    role: "hauler",
    state: "active",
    order: "standby",
    revision: 1,
    navigation: { currentSystemID: 30_000_142 },
  }]);
  const identity = buildIdentityService(buildContractService(store));
  assert.equal(identity.ensureIdentity(store.getContract("hire-old"), { systemID: 30_000_142 }, 1_000).success, true);
  // Shape of a 1.0 save: identity fields saved, no face on the row.
  const old = store.getContract("hire-old");
  delete old.portraitSourceCharacterID;
  delete old.portraitLocked;
  store.saveContract(old);
  directory.clear();
  const first = identity.ensureIdentity(store.getContract("hire-old"), { systemID: 30_000_142 }, 2_000);
  assert.equal(first.success, true, first.errorMsg);
  const row = store.getContract("hire-old");
  assert.equal(row.portraitLocked, true, "the new face is saved although nothing else changed");
  assert.equal(row.portraitSourceCharacterID, first.data.pilot.portraitSourceCharacterID);
  directory.clear();
  crowdTheBucket(1);
  const again = identity.ensureIdentity(store.getContract("hire-old"), { systemID: 30_000_142 }, 3_000);
  assert.equal(again.data.pilot.portraitSourceCharacterID, row.portraitSourceCharacterID);
});
