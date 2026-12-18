"use strict";

// Courier jobs (Hot Cargo, Rush Order, The Tail): the escape limits, the offers and the encounter timing.
// No world: ports are faked. The damage limits read the static hull data and skip without it.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();

const encounters = require("../src/_secondary/luMissions/courierEncounters");
const jobs = require("../src/_secondary/luMissions/courierJobs");
const { courierJobContentID, parseContentID } = require("../src/_secondary/luMissions/contentIds");
const { createReferences } = require("../../tools/lu-mission-builder/references");
const { shipFacts } = require("../../tools/lu-mission-builder/difficultyCaps");

const needsReference = { skip: reference.available === false ? reference.reason || "no reference data" : false };

// ---- escape limits (12 Dec 2026: "a player can realistically escape even if they panic") --------------

const T1_FRIGATES = [603, 587, 591, 593]; // Merlin, Rifter, Tormentor, Tristan: hull only, no skills or modules
const ROOKIE_SHIPS = [601, 588, 596, 606];

test("every ambush pair is two frigates with no EWAR, weak enough to run from", needsReference, () => {
  const references = createReferences();
  const npcData = require("../src/space/npc/npcData");
  const { getNpcEntityMissileWeaponSource } = require("../src/space/npc/npcEquipment");
  // The static estimate reads turrets well but understates some NPC missile launchers: take the larger.
  const realDps = (typeID, estimate) => {
    const missile = getNpcEntityMissileWeaponSource({ kind: "ship", typeID });
    const damage = missile ? Object.values(missile.rawShotDamage).reduce((sum, value) => sum + value, 0) : 0;
    return Math.max(estimate, missile ? damage / (missile.durationMs / 1000) : 0);
  };
  const weakest = (typeIDs) => Math.min(...typeIDs.map((typeID) => references.statsOfType(typeID).ehp));
  const frigate = weakest(T1_FRIGATES);
  const rookie = weakest(ROOKIE_SHIPS);
  for (const [pirate, tiers] of Object.entries(encounters.FRIGATE_PAIRS)) {
    tiers.forEach((pair, tier) => {
      assert.equal(pair.length, 2, pirate);
      let dps = 0;
      for (const profileID of pair) {
        const profile = npcData.getNpcProfile(profileID);
        assert.ok(profile, `${profileID} exists`);
        const facts = shipFacts(references, [profileID, profile.shipTypeID, ""]);
        assert.equal(facts.hullClass, "frigate", profileID);
        assert.deepEqual(facts.ewar, [], `${profileID} carries no scrambler, web or other EWAR`);
        assert.ok(facts.dps > 0, profileID);
        dps += realDps(profile.shipTypeID, facts.dps);
      }
      const [low, high] = tier === 0 ? [6, 10] : [13, 17];
      assert.ok(dps >= low && dps <= high, `${pirate} tier ${tier} pair dps ${dps} outside ${low}-${high}`);
      assert.ok(frigate / dps >= 90, `${pirate} tier ${tier}: a bare T1 frigate dies in ${Math.round(frigate / dps)} s`);
      if (tier === 0) assert.ok(rookie / dps >= 60, `${pirate}: a rookie ship dies in ${Math.round(rookie / dps)} s`);
    });
  }
  assert.equal(encounters.pairFor("angels", 2), encounters.FRIGATE_PAIRS.angels[0]);
  assert.equal(encounters.pairFor("angels", 3), encounters.FRIGATE_PAIRS.angels[1]);
  assert.equal(encounters.pairFor(null, 1), encounters.FRIGATE_PAIRS.angels[0]);
});

// ---- distance jobs -------------------------------------------------------------------------------------------

// A chain of high-sec systems 1..40, a low-sec gap option, and a null hub off system 3.
const courierRoutes = require("../src/_secondary/luMissions/courierRoutes");
function map({ lowsecAt = 0, origin = "highsec" } = {}) {
  return courierRoutes.createCourierRoutes({
    neighboursOf: (id) => (id === 100 ? [3] : [...[id - 1, id + 1].filter((n) => n >= 1 && n <= 40), ...(id === 3 ? [100] : [])]),
    bandOf: (id) => (id === 100 ? "nullsec" : id === lowsecAt ? "lowsec" : id === 1 ? origin : "highsec"),
    stationsIn: (id) => [id * 10],
    nullHubs: () => [{ stationID: 1000, systemID: 100 }],
    pirateHeadquarters: () => [{ stationID: 2000, systemID: 100 }],
  });
}

test("long haul stays 15-25 jumps out and off null-sec; low-sec only when there is no other way", () => {
  for (let roll = 0; roll < 30; roll += 1) {
    const safe = map().longHaul(1, roll);
    assert.ok(safe.jumps >= 15 && safe.jumps <= 25 && !safe.throughLowsec);
    assert.equal(safe.stationID, (safe.jumps + 1) * 10);
    assert.equal(map({ lowsecAt: 5 }).longHaul(1, roll).throughLowsec, true);
  }
  assert.deepEqual(map().blockadeRun(1, 0), { stationID: 1000, jumps: 3 });
});

test("distance jobs: one text per jump count, pay by the jump, the null run from level 3", () => {
  const ids = new Set(jobs.COURIER_JOB_SHELLS.map((shell) => shell.missionID));
  assert.equal(ids.size, jobs.COURIER_JOB_SHELLS.length, "no two shells share an ID");
  assert.equal(ids.size, 3 + 4 * 11 + 2 * courierRoutes.NULL_MAX_JUMPS + courierRoutes.HQ_MAX_JUMPS);
  for (const [level, keys] of [[2, ["hot", "long", "rush", "tail"]], [3, ["hot", "long", "null", "rush", "tail"]]]) {
    const courier = jobs.createCourierJobs({
      agentIndex: { get: () => ({ kind: "courier", level, band: "highsec", solarSystemID: 1 }) },
      itemVolume: () => 0.5, settings: () => ({ sharePercent: 100 }), routes: map(),
      rewardsFor: () => ({ isk: 13800, bonusIsk: 17000 }),
    });
    const seen = new Map();
    for (let n = 0; n < 200; n += 1) {
      const mission = courier.offer(AGENT, 140000001, 0);
      seen.set(jobs.jobOfContentID(mission.missionID).key, mission);
    }
    assert.deepEqual([...seen.keys()].sort(), keys);
    const long = seen.get("long");
    const jumps = long.luCourierDropoffStationID / 10 - 1;
    assert.match(long.localizedMessages["messages.mission.offered.agentsays"].text, new RegExp(`${jumps} jumps away`));
    assert.equal(long.missionRewards.reward.rewardQuantity, jobs.LONG_ISK_PER_JUMP[level] * jumps);
    assert.equal(long.missionRewards.bonusReward.rewardQuantity, jobs.LONG_ISK_PER_JUMP[level] * jumps / 2);
    assert.equal(long.missionRewards.bonusTimeInterval, 30 + 3 * jumps);
    if (level === 3) {
      const run = seen.get("null");
      assert.equal(run.luCourierDropoffStationID, 1000);
      assert.match(run.localizedMessages["messages.mission.offered.agentsays"].text, /NULL SECURITY.*3 jumps/);
      assert.equal(run.missionRewards.reward.rewardQuantity, jobs.NULL_ISK_PER_JUMP[3] * 3);
    }
  }
});

test("blockade run: level 4 and 5 cargo never fits a shuttle, and level 5 goes to a pirate headquarters", () => {
  const volumes = { 9850: 0.2, 3685: 1, 3687: 1 };
  for (const level of [3, 4, 5]) {
    const courier = jobs.createCourierJobs({
      agentIndex: { get: () => ({ kind: "courier", level, band: "highsec", solarSystemID: 1 }) },
      itemVolume: (typeID) => volumes[typeID] || 0.5, settings: () => ({ sharePercent: 100 }), routes: map(),
      rewardsFor: () => ({ isk: 13800, bonusIsk: 17000 }),
    });
    let runs = 0;
    for (let n = 0; n < 200; n += 1) {
      const mission = courier.offer(AGENT, 140000100 + n, 0);
      if (jobs.jobOfContentID(mission.missionID).key !== "null") continue;
      runs += 1;
      const volume = mission.courierMission.objectiveQuantity * volumes[mission.courierMission.objectiveTypeID];
      assert.ok(volume <= jobs.CARGO_VOLUME_M3, `level ${level}: ${volume} m3`);
      if (level >= 4) assert.ok(volume > 10, `level ${level}: ${volume} m3 would fit a shuttle`);
      assert.equal(mission.luCourierDropoffStationID, level === 5 ? 2000 : 1000);
      assert.match(mission.localizedMessages["messages.mission.offered.agentsays"].text,
        level === 5 ? /pirate headquarters 3 jumps/ : /station hub 3 jumps/);
    }
    assert.ok(runs > 0, `level ${level} offers the run`);
  }
});

test("long haul is a bulky load at every level: no shuttle can carry it", () => {
  for (const level of [1, 2, 3, 4, 5]) {
    const courier = jobs.createCourierJobs({
      agentIndex: { get: () => ({ kind: "courier", level, band: "highsec", solarSystemID: 1 }) },
      itemVolume: (typeID) => ({ 3719: 1, 3643: 1.5 })[typeID] || 0.5, settings: () => ({ sharePercent: 100 }), routes: map(),
      rewardsFor: () => ({ isk: 13800, bonusIsk: 17000 }),
    });
    let hauls = 0;
    const loads = new Set();
    for (let n = 0; n < 200; n += 1) {
      const mission = courier.offer(AGENT, 140000300 + n, 0);
      if (jobs.jobOfContentID(mission.missionID).key !== "long") continue;
      hauls += 1;
      const { objectiveTypeID, objectiveQuantity } = mission.courierMission;
      const unit = { 3719: 1, 3643: 1.5 }[objectiveTypeID];
      loads.add(objectiveTypeID);
      const volume = objectiveQuantity * unit;
      assert.ok(volume >= jobs.LONG_CARGO_M3[0] && volume <= jobs.LONG_CARGO_M3[1] + unit, `level ${level}: ${volume} m3`);
      assert.match(mission.localizedMessages["messages.mission.offered.agentsays"].text, /at least 300 m3, so no shuttles/);
    }
    assert.ok(hauls > 0, `level ${level} offers a long haul`);
    assert.deepEqual([...loads].sort(), [3643, 3719], `level ${level} offers both loads`);
  }
});

// ---- offers -------------------------------------------------------------------------------------------------

const AGENT = { agentID: 3000001 };
function generator({ share = 100, level = 1, band = "highsec", kind = "courier" } = {}) {
  return jobs.createCourierJobs({
    agentIndex: { get: () => ({ agentID: AGENT.agentID, kind, level, band }) },
    itemVolume: () => 0.5,
    settings: () => ({ sharePercent: share }),
    rewardsFor: () => ({ isk: 13800, bonusIsk: 17000 }),
    rewardMultiplier: () => 1,
  });
}

test("asking again walks the three jobs; cargo fits a frigate; pay and the rush window are authored", () => {
  const courier = generator();
  const offers = [0, 1, 2].map(() => courier.offer(AGENT, 140000001, 0));
  assert.deepEqual(new Set(offers.map((mission) => mission.missionID)),
    new Set([1, 2, 3].map(courierJobContentID)));
  for (const mission of offers) {
    const job = jobs.jobOfContentID(mission.missionID);
    assert.equal(mission.missionKind, "courier");
    assert.equal(mission.luCourierDropoffStationID, undefined, "the stock runtime picks the drop-off");
    assert.ok(mission.localizedName.text.startsWith("LU - "), mission.localizedName.text);
    assert.ok(mission.courierMission.objectiveQuantity * 0.5 <= jobs.CARGO_VOLUME_M3);
    const { reward, bonusReward, bonusTimeInterval } = mission.missionRewards;
    assert.equal(reward.rewardQuantity, Math.round(13800 * job.iskPercent / 100));
    assert.equal(bonusReward.rewardQuantity, Math.round(17000 * job.bonusPercent / 100));
    assert.equal(bonusTimeInterval, job.key === "rush" ? 20 : undefined);
  }
  assert.deepEqual(parseContentID(courierJobContentID(1)), { kind: "courierJob", index: 1 });
});

test("off at share 0, and only for Distribution agents in high and low sec", () => {
  assert.equal(generator({ share: 0 }).claims(AGENT), false);
  assert.equal(generator({ band: "nullsec" }).claims(AGENT), false);
  assert.equal(generator({ kind: "encounter" }).claims(AGENT), false);
  assert.equal(generator({ band: "lowsec", level: 5 }).claims(AGENT), true);
});

// ---- encounters ---------------------------------------------------------------------------------------------

const PILOT = 140000001;
const HOME = 30000001;
const DESTINATION = 30000002;

function world({ jobIndex = 1, cargo = 10, contentID = courierJobContentID(jobIndex), level = 1, sequence = 7 } = {}) {
  const handlers = new Map();
  const timers = [];
  let now = 0;
  const session = { characterID: PILOT };
  const ship = { itemID: 9001, groupID: 25, position: { x: 0, y: 0, z: 0 }, mode: "STOP", session };
  const spawned = [];
  const attacked = [];
  const despawned = [];
  const said = [];
  const state = { docked: false, cargo };
  const mission = { agentID: AGENT.agentID, contentID, missionSequence: sequence,
    cargo: { typeID: 3812, quantity: 10 }, dropoffSystemID: DESTINATION };
  const runtime = encounters.createCourierEncounters({
    events: { on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name); } },
    missions: () => [mission],
    cargoAboard: () => state.cargo,
    agent: () => ({ level, pirateKey: "guristas" }),
    localPirate: () => "angels",
    spawn: (systemID, profileID, position, _direction, options) => {
      spawned.push({ systemID, profileID, position, noWeb: options?.noWeb === true });
      return 500 + spawned.length;
    },
    attack: (entityID) => attacked.push(entityID),
    despawn: (entityID) => despawned.push(entityID),
    say: (_session, text) => said.push(text),
    shipOf: () => (state.docked ? null : ship),
    setTimer: (fn, ms) => { const handle = { at: now + ms, fn }; timers.push(handle); return handle; },
    clearTimer: (handle) => { const at = timers.indexOf(handle); if (at >= 0) timers.splice(at, 1); },
  });
  runtime.attach();
  return {
    runtime, ship, state, spawned, attacked, despawned, said, timers,
    emit: (name, ...args) => handlers.get(name)(ship, ...args),
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const next = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.splice(timers.indexOf(next), 1);
        now = next.at;
        next.fn();
      }
      now = until;
    },
  };
}

test("Hot Cargo: two rats at the destination hold fire until the pilot has had time to leave", () => {
  const w = world();
  w.emit("playerEnteredSystem", DESTINATION, 50000001);
  assert.equal(w.spawned.length, 2);
  assert.deepEqual(w.spawned.map((row) => row.profileID), encounters.FRIGATE_PAIRS.guristas[0]);
  w.advance(30_000);
  assert.equal(w.attacked.length, 0, "cloaked at the gate: nothing fires");
  w.emit("playerLandedOnGrid", DESTINATION);
  w.advance(encounters.HOLD_FIRE_MS - 1);
  assert.equal(w.attacked.length, 0);
  w.advance(1);
  assert.equal(w.attacked.length, 2);
  w.advance(encounters.DESPAWN_MS);
  assert.equal(w.despawned.length, 2);
  w.emit("playerEnteredSystem", DESTINATION, 50000001);
  assert.equal(w.spawned.length, 2, "once per mission");
});

test("Hot Cargo: warping or docking during the hold-fire gets away clean", () => {
  const warped = world();
  warped.emit("playerEnteredSystem", DESTINATION, null);
  warped.ship.mode = "WARP";
  warped.advance(encounters.HOLD_FIRE_MS);
  assert.equal(warped.attacked.length, 0);
  assert.equal(warped.despawned.length, 2);

  const docked = world();
  docked.emit("playerEnteredSystem", DESTINATION, null);
  docked.emit("playerDocked", 60000001, DESTINATION);
  docked.advance(encounters.HOLD_FIRE_MS);
  assert.equal(docked.attacked.length, 0);
  assert.equal(docked.despawned.length, 2);
  assert.equal(docked.timers.length, 0);
});

test("Hot Cargo: nothing without the cargo aboard, in another system, or in a capsule", () => {
  const empty = world({ cargo: 0 });
  empty.emit("playerEnteredSystem", DESTINATION, null);
  const elsewhere = world();
  elsewhere.emit("playerEnteredSystem", HOME, null);
  const pod = world();
  pod.ship.groupID = 29;
  pod.emit("playerEnteredSystem", DESTINATION, null);
  assert.deepEqual([empty.spawned.length, elsewhere.spawned.length, pod.spawned.length], [0, 0, 0]);
});

test("The Tail: it only watches a pilot who keeps moving; sitting still brings a friend once", () => {
  const w = world({ jobIndex: 3 });
  w.emit("playerLandedOnGrid", HOME);
  assert.equal(w.spawned.length, 1);
  w.advance(encounters.DWELL_MS - 1);
  w.ship.position = { x: 1e9, y: 0, z: 0 };
  w.emit("playerLandedOnGrid", HOME);
  assert.equal(w.despawned.length, 1, "the old shadow goes, a new one finds the new spot");
  assert.equal(w.attacked.length, 0);
  assert.equal(w.said.length, 1, "warned once");

  w.advance(encounters.DWELL_MS);
  assert.equal(w.spawned.length, 3, "the friend");
  assert.equal(w.attacked.length, 0, "still time to warp");
  w.advance(encounters.TAIL_HOLD_FIRE_MS);
  assert.equal(w.attacked.length, 2);

  w.emit("playerLandedOnGrid", HOME);
  w.advance(encounters.DWELL_MS + encounters.TAIL_HOLD_FIRE_MS);
  assert.equal(w.attacked.length, 2, "it attacks once per job");
});

test("leaving the system or stopping the service removes the rats", () => {
  const w = world({ jobIndex: 3 });
  w.emit("playerLandedOnGrid", HOME);
  w.emit("playerLeftSystem", HOME);
  assert.equal(w.despawned.length, 1);
  w.emit("playerLandedOnGrid", HOME);
  w.runtime.stop();
  assert.equal(w.despawned.length, 2);
  assert.equal(w.timers.length, 0);
});

// ---- the Blockade Run's gate camp -----------------------------------------------------------------------------

const camps = require("../src/_secondary/luMissions/courierCamps");
const nullRun = (level) => courierJobContentID({ 3: 50, 4: 100, 5: 200 }[level] + 3);
// Arrive through the gate with a Blockade Run aboard; the first mission sequence that rolls a camp.
function campWorld(level) {
  for (let sequence = 1; sequence < 100; sequence += 1) {
    const w = world({ contentID: nullRun(level), level, sequence });
    w.emit("playerEnteredSystem", DESTINATION, 50001);
    if (w.spawned.length) return w;
  }
  return assert.fail("no camp in 100 runs");
}

test("gate camp: about three runs in four, and only for a Blockade Run arriving at its destination", () => {
  let camped = 0;
  for (let sequence = 1; sequence <= 400; sequence += 1) {
    const w = world({ contentID: nullRun(3), level: 3, sequence });
    w.emit("playerEnteredSystem", DESTINATION, 50001);
    if (w.spawned.length) camped += 1;
  }
  assert.ok(camped > 260 && camped < 340, `${camped} of 400`);
  const elsewhere = campWorld(3);
  elsewhere.emit("playerLeftSystem");
  assert.equal(elsewhere.despawned.length, elsewhere.spawned.length, "leaving clears the camp");
  elsewhere.emit("playerEnteredSystem", HOME, 50001);
  assert.equal(elsewhere.spawned.length, elsewhere.despawned.length, "not at another system");
  elsewhere.emit("playerEnteredSystem", DESTINATION, 50001);
  assert.equal(elsewhere.spawned.length, 2 * elsewhere.despawned.length, "and it is there again on return");
});

test("gate camp: ships by level, fire after the cloak drops, level 3 calls backup once", () => {
  const sizes = { 3: 4, 4: 5, 5: 7 };
  for (const level of [3, 4, 5]) {
    const w = campWorld(level);
    assert.equal(w.spawned.length, sizes[level]);
    const scramblers = w.spawned.filter((row) => row.profileID === camps.HULLS.angels.scrambler);
    assert.equal(scramblers.length, level === 3 ? 1 : 2);
    assert.ok(scramblers.filter((row) => !row.noWeb).length <= (level === 4 ? 1 : 0), "web only by chance at level 4");
    assert.equal(w.attacked.length, 0, "cloaked at the gate");
    w.emit("playerLandedOnGrid", DESTINATION);
    w.advance(encounters.CAMP_HOLD_FIRE_MS);
    assert.equal(w.attacked.length, sizes[level]);
    w.advance(encounters.CAMP_BACKUP_MS);
    assert.equal(w.spawned.length, level === 3 ? 6 : sizes[level]);
    assert.equal(w.attacked.length, w.spawned.length);
  }
  const webbed = [0, 1].map((roll) => camps.campFor("blood", 4, roll * camps.WEB_CHANCE_PERCENT).ships);
  assert.deepEqual(webbed.map((ships) => ships.filter((ship) => !ship.noWeb && ship.profileID === camps.HULLS.blood.scrambler).length),
    [1, 0]);
});
