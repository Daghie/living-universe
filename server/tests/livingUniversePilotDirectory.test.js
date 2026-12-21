"use strict";

// The synthetic pilot directory: identities that survive a restart, presence
// that the client's Local can be told about, and one shelf shared by every
// service that mints pilots.
//
// The seam is the actor object itself. `syncActors` takes plain objects and
// writes each pilot's stable identity back onto `actor.pilot`, so a test hands
// it hand-made actors and reads the result -- no world, no store, no runtime.
//
// Two properties carry the module's weight and neither has an oracle anywhere
// else in the tree:
//
//   * **Identity is stable across a sync.** A pilot who keeps a current
//     identity keeps the character ID, the name and the portrait it already
//     had. That is what stops the client seeing a system full of strangers
//     every time the population plan is rebuilt.
//   * **A source owns its own pilots.** Seven services share this shelf; a
//     sync from one must never evict another's pilots, which is what
//     `sourceID` is for and what nothing else checks.

require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const directory = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniversePilotDirectory",
));

const {
  PILOT_CHARACTER_ID_BASE,
  PILOT_NAME_REVISION,
  PILOT_AFFILIATION_REVISION,
  PILOT_PORTRAIT_REVISION,
} = directory;

// An actor as the population plan writes one: an actorID whose trailing number
// is the pilot's seat, and whatever affiliations the author set.
function actor(number, overrides = {}) {
  return {
    actorID: `traffic-actor-${number}`,
    role: "traffic",
    currentSystemID: 30_000_142,
    ...overrides,
  };
}

function reset() {
  directory.clear();
}

test("the surface the seven consumers guard on is all present", () => {
  // Every consumer reaches for this module as a singleton behind a `typeof`
  // guard, so a rename here is silent everywhere: the guard just goes false and
  // the feature quietly does nothing. These four names are the guarded ones.
  for (const name of ["getPilotRecord", "listPilots", "removePilots", "getPortraitSourceCharacterID"]) {
    assert.equal(typeof directory[name], "function", name);
  }
});

test("a fresh actor is minted inside the client's owner range", () => {
  reset();
  const one = actor(1);
  const result = directory.syncActors([one]);

  assert.equal(result.identitiesChanged, true);
  assert.equal(result.pilots.length, 1);
  assert.equal(one.pilot.characterID, PILOT_CHARACTER_ID_BASE + 1);
  // The V24 client only recognizes generation-3 owners in this band; outside
  // it the client stops treating the identity as a character at all.
  assert.ok(one.pilot.characterID >= 2_100_000_000 && one.pilot.characterID <= 2_129_999_999);
  assert.equal(one.pilot.nameRevision, PILOT_NAME_REVISION);
  assert.equal(one.pilot.affiliationRevision, PILOT_AFFILIATION_REVISION);
  assert.equal(one.pilot.portraitRevision, PILOT_PORTRAIT_REVISION);
  assert.ok(one.pilot.portraitSourceCharacterID > 0);
});

test("the character ID comes from the actorID's number, not the array position", () => {
  // The plan does not hand these over in order, and a pilot whose ID moved
  // with its index would be a different person after every rebuild.
  reset();
  const result = directory.syncActors([actor(7), actor(3)]);
  assert.deepEqual(
    result.pilots.map((pilot) => pilot.characterID),
    [PILOT_CHARACTER_ID_BASE + 3, PILOT_CHARACTER_ID_BASE + 7],
  );
});

test("private identity preparation publishes nothing and the later sync reuses the saved identities", () => {
  reset();
  const actors = [actor(7), actor(3)];
  const result = directory.prepareActorIdentities(actors);
  assert.deepEqual(result.changedActorIDs, [actors[1].actorID, actors[0].actorID]);
  assert.equal(directory.listPilots().length, 0);
  assert.equal(directory.getPilotRecord(actors[0].pilot.characterID), null);
  const saved = structuredClone(actors);
  assert.deepEqual(directory.prepareActorIdentities(saved).changedActorIDs, []);
  const published = directory.syncActors(saved);
  assert.equal(published.identitiesChanged, false);
  assert.deepEqual(saved, actors);
  assert.deepEqual(published.pilots.map(pilot => pilot.characterID),
    [PILOT_CHARACTER_ID_BASE + 3, PILOT_CHARACTER_ID_BASE + 7]);
});

test("a second sync of the same actors changes nothing", () => {
  reset();
  const actors = [actor(1), actor(2)];
  directory.syncActors(actors);
  const identities = actors.map((entry) => ({ ...entry.pilot }));

  const again = directory.syncActors(actors);
  assert.equal(again.identitiesChanged, false, "identities were reused, not reminted");
  assert.deepEqual(actors.map((entry) => entry.pilot), identities);
});

test("an identity from the legacy out-of-range band is reminted when it is rebuilt", () => {
  // 2,140,000,000 was outside what the client accepts, so those pilots are the
  // one case where a stored characterID is deliberately not honoured.
  reset();
  const legacy = actor(4, {
    pilot: {
      characterID: 2_140_000_004,
      characterName: "Legacy Pilot",
      nameRevision: PILOT_NAME_REVISION - 1,
      affiliationRevision: PILOT_AFFILIATION_REVISION,
      portraitRevision: PILOT_PORTRAIT_REVISION,
      portraitSourceCharacterID: directory.loadPortraitAgentPool()[0],
      portraitLocked: true,
    },
  });
  directory.syncActors([legacy]);
  assert.equal(legacy.pilot.characterID, PILOT_CHARACTER_ID_BASE + 4);
});

test("private preparation repairs an out-of-range legacy ID even with current revisions", () => {
  // Candidate review finding 3 requires repaired IDs to be fenced before
  // adoption. Current metadata is not proof that the client accepts the ID.
  reset();
  const legacy = actor(4, {
    pilot: {
      characterID: 2_140_000_004,
      characterName: "Legacy Pilot",
      nameRevision: PILOT_NAME_REVISION,
      affiliationRevision: PILOT_AFFILIATION_REVISION,
      portraitRevision: PILOT_PORTRAIT_REVISION,
      portraitSourceCharacterID: directory.loadPortraitAgentPool()[0],
      portraitLocked: true,
    },
  });
  directory.prepareActorIdentities([legacy]);
  assert.equal(legacy.pilot.characterID, PILOT_CHARACTER_ID_BASE + 4);
  assert.equal(directory.listPilots().length, 0);
  assert.deepEqual(directory.prepareActorIdentities([legacy]).changedActorIDs, []);
});

test("affiliation repair keeps the saved employer and faction when a profile changes", () => {
  // Owner decision, 3 Oct: an employer allocation update never reassigns a
  // working pilot. Profile defaults initialize only absent affiliation.
  reset();
  const saved = actor(14);
  directory.prepareActorIdentities([saved], { getProfile: () => ({ corporationID: 1000009, factionID: 500001 }) });
  const originalID = saved.pilot.characterID;
  saved.pilot.affiliationRevision = PILOT_AFFILIATION_REVISION - 1;
  directory.prepareActorIdentities([saved], { getProfile: () => ({ corporationID: 98190101, factionID: 500002 }) });
  assert.equal(saved.pilot.characterID, originalID);
  assert.equal(saved.pilot.corporationID, 1000009);
  assert.equal(saved.pilot.factionID, 500001);
});

test("an authored affiliation overrides what a stored identity remembers", () => {
  // The author moving a pilot's corporation must reach the pilot; the
  // revision-based reuse is for values nobody authored.
  reset();
  const moved = actor(5, {
    corporationID: 1_000_100,
    pilot: {
      characterID: PILOT_CHARACTER_ID_BASE + 5,
      characterName: "Kept Name",
      nameRevision: PILOT_NAME_REVISION,
      affiliationRevision: PILOT_AFFILIATION_REVISION,
      portraitRevision: PILOT_PORTRAIT_REVISION,
      portraitSourceCharacterID: directory.loadPortraitAgentPool()[0],
      portraitLocked: true,
      corporationID: 1_000_035,
    },
  });
  directory.syncActors([moved]);
  assert.equal(moved.pilot.corporationID, 1_000_100);
  assert.equal(moved.pilot.characterName, "Kept Name", "the name is not collateral");
});

test("a name survives, and a name that predates the revision does not", () => {
  reset();
  const base = {
    characterID: PILOT_CHARACTER_ID_BASE + 6,
    characterName: "Old Name",
    affiliationRevision: PILOT_AFFILIATION_REVISION,
    portraitRevision: PILOT_PORTRAIT_REVISION,
    portraitSourceCharacterID: directory.loadPortraitAgentPool()[0],
    portraitLocked: true,
  };
  const stale = actor(6, { pilot: { ...base, nameRevision: PILOT_NAME_REVISION - 1 } });
  directory.syncActors([stale]);
  assert.notEqual(stale.pilot.characterName, "Old Name");
  assert.equal(stale.pilot.nameRevision, PILOT_NAME_REVISION);

  reset();
  const current = actor(6, { pilot: { ...base, nameRevision: PILOT_NAME_REVISION } });
  directory.syncActors([current]);
  assert.equal(current.pilot.characterName, "Old Name");
});

test("a name is deterministic and fits what the client will show", () => {
  const first = directory._testing.buildPilotName(1);
  assert.equal(directory._testing.buildPilotName(1), first);
  assert.notEqual(directory._testing.buildPilotName(2), first);
  for (const number of [1, 2, 37, 512, 4_096]) {
    const name = directory._testing.buildPilotName(number);
    assert.ok(name.length <= 37, `${name} is ${name.length} characters`);
    assert.ok(/^\S+ \S/.test(name), `${name} has a given and a family name`);
  }
});

test("a profile fills in only what the actor did not author", () => {
  reset();
  const plain = actor(8);
  directory.syncActors([plain], {
    getProfile: () => ({ corporationID: 1_000_200, factionID: 500_002, securityStatus: 2.5 }),
  });
  assert.equal(plain.pilot.corporationID, 1_000_200);
  assert.equal(plain.pilot.factionID, 500_002);
  assert.equal(plain.pilot.securityStatus, 2.5);

  reset();
  const authored = actor(8, { corporationID: 1_000_300 });
  directory.syncActors([authored], { getProfile: () => ({ corporationID: 1_000_200 }) });
  assert.equal(authored.pilot.corporationID, 1_000_300);
});

test("presence decides where a pilot shows up in Local, and whether at all", () => {
  reset();
  const flying = actor(9);
  const docked = actor(10);
  const result = directory.syncActors([flying, docked], {
    resolvePresence: (entry) => (entry === docked
      ? { solarSystemID: 30_000_144, stationID: 60_003_760, localVisible: false }
      : { solarSystemID: 30_000_142 }),
  });

  const [flyingPilot, dockedPilot] = result.pilots;
  assert.equal(flyingPilot.solarSystemID, 30_000_142);
  assert.equal(flyingPilot.localVisible, true);
  assert.equal(flyingPilot.presenceState, "in_space");
  assert.equal(dockedPilot.stationID, 60_003_760);
  assert.equal(dockedPilot.localVisible, false);
  assert.equal(dockedPilot.presenceState, "docked");
});

test("a pilot with no system is never locally visible", () => {
  reset();
  const nowhere = actor(11, { currentSystemID: 0 });
  const [pilot] = directory.syncActors([nowhere]).pilots;
  assert.equal(pilot.solarSystemID, 0);
  assert.equal(pilot.localVisible, false);
});

test("a sync drops the pilots this source no longer has, and only those", () => {
  reset();
  directory.syncActors([actor(1), actor(2)], { sourceID: "traffic" });
  directory.syncActors([actor(50)], { sourceID: "hirelings" });

  const shrunk = directory.syncActors([actor(1)], { sourceID: "traffic" });
  assert.deepEqual(shrunk.removedCharacterIDs, [PILOT_CHARACTER_ID_BASE + 2]);
  // The other source's pilot is untouched -- this shelf is shared by seven
  // services and a sync from one is not a statement about the others.
  assert.ok(directory.getPilotRecord(PILOT_CHARACTER_ID_BASE + 50));
  assert.equal(directory.getPilotRecord(PILOT_CHARACTER_ID_BASE + 2), null);
});

test("removePilots scoped to a source refuses to take another's pilot", () => {
  reset();
  directory.syncActors([actor(1)], { sourceID: "traffic" });
  const refused = directory.removePilots(
    [PILOT_CHARACTER_ID_BASE + 1],
    { sourceID: "hirelings" },
  );
  assert.deepEqual(refused.removedCharacterIDs, []);
  assert.ok(directory.getPilotRecord(PILOT_CHARACTER_ID_BASE + 1));

  const taken = directory.removePilots([PILOT_CHARACTER_ID_BASE + 1], { sourceID: "traffic" });
  assert.deepEqual(taken.removedCharacterIDs, [PILOT_CHARACTER_ID_BASE + 1]);
});

test("clear takes one source or the whole shelf", () => {
  reset();
  directory.syncActors([actor(1)], { sourceID: "traffic" });
  directory.syncActors([actor(50)], { sourceID: "hirelings" });

  directory.clear({ sourceID: "traffic" });
  assert.deepEqual(
    directory.listPilots().map((pilot) => pilot.characterID),
    [PILOT_CHARACTER_ID_BASE + 50],
  );

  directory.clear();
  assert.deepEqual(directory.listPilots(), []);
});

test("a record handed out is a copy, so a caller cannot edit the shelf", () => {
  reset();
  directory.syncActors([actor(1)]);
  const record = directory.getPilotRecord(PILOT_CHARACTER_ID_BASE + 1);
  record.characterName = "Vandalised";
  assert.notEqual(
    directory.getPilotRecord(PILOT_CHARACTER_ID_BASE + 1).characterName,
    "Vandalised",
  );
});

test("the incremental sync reports only what actually changed", () => {
  reset();
  const one = actor(1);
  directory.syncActors([one], { sourceID: "traffic" });

  const unchanged = directory.syncActorChanges([one], { sourceID: "traffic" });
  assert.deepEqual(unchanged.pilots, []);

  one.currentAssignment = "escort";
  const changed = directory.syncActorChanges([one], { sourceID: "traffic" });
  assert.equal(changed.pilots.length, 1);
  assert.equal(changed.pilots[0].currentAssignment, "escort");
});

test("a pilot moving system leaves the old system's list and joins the new one", () => {
  reset();
  const traveller = actor(1);
  directory.syncActors([traveller, actor(2)], { sourceID: "traffic" });

  traveller.currentSystemID = 30_000_144;
  const moved = directory.syncActorChanges([traveller], { sourceID: "traffic" });
  // Both ends are affected: Local in the system it left needs the departure as
  // much as Local in the one it arrived in needs the arrival.
  assert.deepEqual(moved.affectedSystemIDs.sort(), [30_000_142, 30_000_144]);
  assert.equal(directory.getPilotRecord(PILOT_CHARACTER_ID_BASE + 1).solarSystemID, 30_000_144);
});

test("the portrait pool is non-empty even with no manifest on disk", () => {
  // The manifest is generated and a clone does not carry it; a pilot without a
  // portrait source is a pilot the client draws as nobody.
  const pool = directory.loadPortraitAgentPool();
  assert.ok(Array.isArray(pool) && pool.length > 0);
  assert.ok(pool.every((agentID) => Number.isInteger(agentID) && agentID > 0));
});

test("capabilities come from the role unless the actor authored its own", () => {
  const fromRole = directory._testing.resolvePilotCapabilities({ role: "traffic" });
  assert.ok(fromRole.length > 0);
  assert.deepEqual(
    directory._testing.resolvePilotCapabilities({ role: "traffic", capabilities: ["haul", "haul"] }),
    ["haul"],
  );
});

test("a pirate flying for a named faction is titled for it", () => {
  reset();
  const pirate = actor(12, { role: "highsec_pirate", factionName: "Guristas" });
  directory.syncActors([pirate]);
  assert.equal(pirate.pilot.title, "Guristas Roaming Pilot");
});
