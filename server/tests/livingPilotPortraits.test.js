"use strict";

// One final face per pilot (public issue 5, our own fix). Owner rule, 20 Dec 2026: every pilot,
// the 1.0 ones included, gets ONE face from the shipped pool of agents that have a real
// portrait, matched on gender and race, the least worn face first (ties by a hash of the
// pilot ID), then a lock: nothing ever chooses again, whatever a later revision says.
// Each test names the mutant it kills.

require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const repoRoot = path.join(__dirname, "..", "..");
const directory = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniversePilotDirectory",
));
const POOL_FILE = path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingPortraitAgentPool.json",
);
const pool = JSON.parse(fs.readFileSync(POOL_FILE, "utf8"));
const FALLBACK_AGENTS = [3008416, 3008417, 3008418, 3008419, 3008420, 3008421, 3008422, 3008423];

function bucketOf(agentID) {
  for (const [key, ids] of Object.entries(pool.buckets)) {
    if (ids.includes(agentID)) return key;
  }
  return null;
}

// Even actor numbers are gender 1, odd are gender 0 (zeroBased % 2).
function actor(number, overrides = {}) {
  return { actorID: `traffic-actor-${number}`, role: "traffic", currentSystemID: 30_000_142, ...overrides };
}

function actorsOf(race, count, from = 1) {
  return Array.from({ length: count }, (_, index) => actor(from + index, { raceID: race, factionID: 500001 }));
}

function useCounts(actors) {
  const counts = new Map();
  for (const one of actors) {
    counts.set(one.pilot.portraitSourceCharacterID, (counts.get(one.pilot.portraitSourceCharacterID) || 0) + 1);
  }
  return counts;
}

test("the shipped pool: pinned counts, real agents only, no repeats, no placeholders listed", () => {
  const all = Object.values(pool.buckets).flat();
  assert.equal(new Set(all).size, all.length, "an agent sits in one bucket only");
  assert.equal(all.length, pool.counts.real, "the file says how many it lists");
  assert.deepEqual(Object.keys(pool.buckets).sort(), ["0/1", "0/2", "0/4", "0/8", "1/1", "1/2", "1/4", "1/8"]);
  for (const agentID of all) {
    assert.ok(agentID >= 3_000_000 && agentID <= 3_899_999, `agent id range: ${agentID}`);
  }
  for (const agentID of pool.placeholderAgentIDs) {
    assert.ok(!all.includes(agentID), `placeholder ${agentID} must not be in the pool`);
  }
  assert.ok(pool.counts.real >= 10_800 && pool.counts.real <= 10_966, `real faces: ${pool.counts.real}`);
  assert.equal(pool.counts.real + pool.counts.placeholder, pool.counts.agents);
  // Kills: a pool built from listAgents() (placeholders included) or one with a player id in it.
  assert.deepEqual(new Set(directory.loadPortraitAgentPool()), new Set(all));
});

test("gender and race are never crossed (kills: gender-only or first-fit pick)", () => {
  directory.clear();
  const actors = [2, 1, 4, 8].flatMap((race, index) => actorsOf(race, 40, 1 + index * 100));
  directory.prepareActorIdentities(actors);
  for (const one of actors) {
    const expected = `${one.pilot.gender}/${one.pilot.raceID}`;
    assert.equal(bucketOf(one.pilot.portraitSourceCharacterID), expected, one.actorID);
  }
  assert.ok(new Set(actors.map((one) => one.pilot.raceID)).size === 4);
});

test("the least worn face goes first: a bucket fills evenly before any face repeats (kills: offset pick, ignored counts)", () => {
  directory.clear();
  const size = pool.buckets["1/2"].length;
  // Even numbers only = gender 1; race 2 is the smallest male bucket.
  const make = (count, from) => Array.from({ length: count }, (_, index) =>
    actor(from + index * 2, { raceID: 2, factionID: 500002 }));
  const first = make(size, 2);
  directory.prepareActorIdentities(first);
  assert.equal(new Set(first.map((one) => one.pilot.portraitSourceCharacterID)).size, size,
    "as many pilots as faces: every face once");
  const more = make(size, 2 + size * 2);
  directory.prepareActorIdentities(more);
  const counts = useCounts([...first, ...more]);
  assert.equal(counts.size, size);
  assert.deepEqual([...new Set(counts.values())], [2], "the second round wears each face once more, none three times");
  const third = make(17, 2 + size * 4);
  directory.prepareActorIdentities(third);
  const after = [...useCounts([...first, ...more, ...third]).values()];
  assert.equal(Math.max(...after) - Math.min(...after), 1, "use differs by at most one");
});

test("ties break by a hash of the pilot ID, not by actor order (kills: always the first listed face)", () => {
  directory.clear();
  const odd = () => actorsOf(1, 12, 1).filter((one) => Number(one.actorID.split("-").pop()) % 2 === 1);
  const actors = odd();
  directory.prepareActorIdentities(actors);
  const faces = actors.map((one) => one.pilot.portraitSourceCharacterID);
  assert.notDeepEqual(faces, [...pool.buckets["0/1"]].slice(0, faces.length), "not the first entries in file order");
  directory.clear();
  const again = odd();
  directory.prepareActorIdentities(again);
  assert.deepEqual(again.map((one) => one.pilot.portraitSourceCharacterID), faces, "same pilots, same faces");
});

test("a saved 1.0 pilot gets one new face, then it is final across restarts and revision bumps", () => {
  directory.clear();
  const saved = actor(5, {
    raceID: 8,
    factionID: 500004,
    pilot: {
      characterID: directory.PILOT_CHARACTER_ID_BASE + 5,
      characterName: "Kept Name",
      nameRevision: directory.PILOT_NAME_REVISION,
      affiliationRevision: directory.PILOT_AFFILIATION_REVISION,
      portraitRevision: 1,
      portraitSourceCharacterID: FALLBACK_AGENTS[5 % FALLBACK_AGENTS.length],
    },
  });
  const first = directory.prepareActorIdentities([saved]);
  assert.deepEqual(first.changedActorIDs, [saved.actorID], "the 1.0 pilot is rewritten once");
  assert.equal(saved.pilot.portraitLocked, true);
  assert.equal(bucketOf(saved.pilot.portraitSourceCharacterID), "0/8");
  assert.equal(saved.pilot.characterName, "Kept Name", "nothing else about the pilot moves");
  const face = saved.pilot.portraitSourceCharacterID;

  // Restart: the module forgets everything, the save is read back.
  directory.clear();
  const reloaded = structuredClone(saved);
  assert.deepEqual(directory.prepareActorIdentities([reloaded]).changedActorIDs, [], "nothing to rewrite");
  assert.equal(reloaded.pilot.portraitSourceCharacterID, face);

  // A later release bumps the revision (or a save carries an old one): the face stays.
  for (const portraitRevision of [0, 1, 2, 99]) {
    directory.clear();
    const bumped = structuredClone(saved);
    bumped.pilot.portraitRevision = portraitRevision;
    directory.prepareActorIdentities([bumped]);
    directory.syncActors([bumped]);
    assert.equal(bumped.pilot.portraitSourceCharacterID, face, `revision ${portraitRevision}`);
    assert.equal(bumped.pilot.portraitLocked, true);
  }

  // Rebuilt for another reason (old name revision, new race): still the same face.
  directory.clear();
  const rebuilt = structuredClone(saved);
  rebuilt.pilot.nameRevision = 0;
  rebuilt.raceID = 1;
  directory.prepareActorIdentities([rebuilt]);
  assert.equal(rebuilt.pilot.portraitSourceCharacterID, face);
});

test("saved final faces count first, so a new pilot does not take a worn face while others are free (kills: no pre-pass)", () => {
  directory.clear();
  const bucket = pool.buckets["1/4"];
  const wearers = bucket.slice(0, bucket.length - 1).map((agentID, index) => actor(4 + index * 2, {
    raceID: 4,
    factionID: 500003,
    pilot: {
      characterID: directory.PILOT_CHARACTER_ID_BASE + 4 + index * 2,
      characterName: `Pilot ${index}`,
      nameRevision: directory.PILOT_NAME_REVISION,
      affiliationRevision: directory.PILOT_AFFILIATION_REVISION,
      portraitRevision: 1,
      portraitSourceCharacterID: agentID,
      portraitLocked: true,
      raceID: 4,
      factionID: 500003,
      corporationID: 1_000_035,
      allianceID: 0,
      warFactionID: 0,
      gender: 1,
    },
  }));
  // The new pilot has the LOWEST actor number: it is prepared before the saved ones.
  const newcomer = actor(2, { raceID: 4, factionID: 500003 });
  directory.prepareActorIdentities([newcomer, ...wearers]);
  assert.equal(newcomer.pilot.portraitSourceCharacterID, bucket[bucket.length - 1],
    "the only unworn face is the one left");
});

test("counting an actor twice changes nothing (kills: a counter that grows on every read)", () => {
  directory.clear();
  const size = pool.buckets["1/2"].length;
  const make = (from) => Array.from({ length: size }, (_, index) =>
    actor(from + index * 2, { raceID: 2, factionID: 500002 }));
  const first = make(2);
  directory.prepareActorIdentities(first);
  // Ten pilots are read again and again, as every sync does.
  for (let round = 0; round < 3; round += 1) directory.syncActors(first.slice(0, 10));
  const second = make(2 + size * 2);
  directory.prepareActorIdentities(second);
  const counts = useCounts([...first, ...second]);
  assert.equal(counts.size, size);
  assert.deepEqual([...new Set(counts.values())], [2], "every face worn exactly twice: re-reads counted nothing");
});

test("no player or foreign id can become a face (kills: trusting a saved source, a pool with other ids)", () => {
  directory.clear();
  for (const bogus of [2_120_000_005, 90_000_001, 3_990_001, 3_900_000, 12, 0]) {
    const saved = actor(5, {
      raceID: 1,
      pilot: {
        characterID: directory.PILOT_CHARACTER_ID_BASE + 5,
        characterName: "Kept Name",
        nameRevision: directory.PILOT_NAME_REVISION,
        affiliationRevision: directory.PILOT_AFFILIATION_REVISION,
        portraitRevision: 1,
        portraitSourceCharacterID: bogus,
        portraitLocked: true,
      },
    });
    directory.clear();
    directory.prepareActorIdentities([saved]);
    assert.ok(bucketOf(saved.pilot.portraitSourceCharacterID), `${bogus} replaced by a pool agent`);
  }
  const many = actorsOf(1, 600, 1);
  directory.clear();
  directory.prepareActorIdentities(many);
  for (const one of many) {
    const id = one.pilot.portraitSourceCharacterID;
    assert.ok(id >= 3_000_000 && id <= 3_899_999 && bucketOf(id), String(id));
  }
});

test("the list of worn faces is written for the sync script, and only when it changes", () => {
  const dataRoot = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "pilot-faces-"));
  const previous = process.env.EVEJS_DATA_ROOT;
  process.env.EVEJS_DATA_ROOT = dataRoot;
  try {
    directory.clear();
    const actors = actorsOf(1, 30, 1);
    directory.syncActors(actors);
    const count = directory.publishAssignedPortraitAgents();
    const target = path.join(dataRoot, "gameStore", "images", "Character", "assigned-portraits.json");
    const listed = JSON.parse(fs.readFileSync(target, "utf8")).agentIDs;
    const worn = [...new Set(actors.map((one) => one.pilot.portraitSourceCharacterID))].sort((a, b) => a - b);
    assert.deepEqual(listed, worn);
    assert.equal(count, worn.length);
    const stamp = fs.statSync(target).mtimeMs;
    fs.utimesSync(target, 1, 1);
    directory.publishAssignedPortraitAgents();
    assert.equal(fs.statSync(target).mtimeMs, 1000, "unchanged list is not written again");
    assert.ok(stamp > 1000);
  } finally {
    if (previous === undefined) delete process.env.EVEJS_DATA_ROOT;
    else process.env.EVEJS_DATA_ROOT = previous;
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("the sync script downloads only the worn faces and says so when the list is missing", () => {
  const dataRoot = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "pilot-sync-"));
  try {
    const run = spawnSync(process.execPath, [
      path.join(repoRoot, "server/scripts/syncLivingUniversePortraits.js"),
    ], { env: { ...process.env, EVEJS_DATA_ROOT: dataRoot }, encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /no assigned-portraits\.json yet/);
    const source = fs.readFileSync(path.join(repoRoot, "server/scripts/syncLivingUniversePortraits.js"), "utf8");
    assert.match(source, /readNumericOption\("size", 512\)/, "one 512 px file per face by default");
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// A saved pilot that is fully up to date and wears a final face.
function savedWearer(number, agentID, race, overrides = {}) {
  return actor(number, {
    raceID: race,
    factionID: 500003,
    pilot: {
      characterID: directory.PILOT_CHARACTER_ID_BASE + number,
      characterName: `Pilot ${number}`,
      nameRevision: directory.PILOT_NAME_REVISION,
      affiliationRevision: directory.PILOT_AFFILIATION_REVISION,
      portraitRevision: 1,
      portraitSourceCharacterID: agentID,
      portraitLocked: true,
      raceID: race,
      factionID: 500003,
      corporationID: 1_000_035,
      allianceID: 0,
      warFactionID: 0,
      gender: 1,
      ...overrides,
    },
  });
}

test("a final face counts first even when the rest of its pilot record is out of date (kills: a pre-pass that skips stale records)", () => {
  directory.clear();
  const bucket = pool.buckets["1/4"];
  // The face a lone new pilot would pick: the one its hash prefers.
  const solo = actor(2, { raceID: 4, factionID: 500003 });
  directory.prepareActorIdentities([solo]);
  const favourite = solo.pilot.portraitSourceCharacterID;
  const free = bucket.find((agentID) => agentID !== favourite);
  directory.clear();
  const others = bucket.filter((agentID) => agentID !== favourite && agentID !== free);
  const wearers = others.map((agentID, index) => savedWearer(4 + index * 2, agentID, 4));
  // The favourite is worn by a pilot whose name revision is old (a later revision bump), and that
  // pilot comes AFTER the newcomer in actor order.
  const stale = savedWearer(4 + others.length * 2, favourite, 4, { nameRevision: 0 });
  const newcomer = actor(2, { raceID: 4, factionID: 500003 });
  directory.prepareActorIdentities([newcomer, ...wearers, stale]);
  assert.equal(stale.pilot.portraitSourceCharacterID, favourite, "the stale pilot keeps its face");
  assert.equal(newcomer.pilot.portraitSourceCharacterID, free, "the newcomer takes the one unworn face");
});

test("a pilot that is gone no longer wears its face (kills: counts that are never released)", () => {
  for (const how of ["removePilots", "sync without it"]) {
    directory.clear();
    const gone = actor(2, { raceID: 2, factionID: 500002 });
    directory.syncActors([gone], { sourceID: "portrait-prune" });
    const face = gone.pilot.portraitSourceCharacterID;
    if (how === "removePilots") directory.removePilots([gone.pilot.characterID]);
    else directory.syncActors([], { sourceID: "portrait-prune" });
    // Same bucket, same hash preference (same number), a different actor: the freed face is free again.
    const next = actor(2, { actorID: "another-actor-2", raceID: 2, factionID: 500002 });
    directory.prepareActorIdentities([next]);
    assert.equal(next.pilot.portraitSourceCharacterID, face, how);
  }
  // A pilot that stays is not released by another pilot's departure.
  directory.clear();
  const stays = actor(2, { raceID: 2, factionID: 500002 });
  const leaves = actor(4, { raceID: 2, factionID: 500002 });
  directory.syncActors([stays, leaves], { sourceID: "portrait-prune" });
  directory.syncActors([stays], { sourceID: "portrait-prune" });
  const third = actor(2, { actorID: "third-actor-2", raceID: 2, factionID: 500002 });
  directory.prepareActorIdentities([third]);
  assert.notEqual(third.pilot.portraitSourceCharacterID, stays.pilot.portraitSourceCharacterID);
});
