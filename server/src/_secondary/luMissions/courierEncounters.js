"use strict";

// Courier jobs: the two that put rats in space (courierJobs.js "hot" and "tail").
//
// The Blockade Run's gate camp (courierCamps.js) is the exception to the rules below: it is meant to be dangerous.
// It scrambles, it opens fire seconds after the cloak drops and it comes back on every visit. It still never pods,
// pays no bounty, drops no loot and despawns when the pilot leaves.
//
// Rules that keep the other two escapable (12 Dec 2026), pinned by tests/luMissionsCourierJobs.test.js:
//   - no warp scramblers, webs or other EWAR, at any level;
//   - low damage: the pair together needs well over a minute to kill an unfitted T1 frigate (FRIGATE_PAIRS);
//   - the rats arrive with their weapons off and only open fire HOLD_FIRE_MS after you can act;
//   - they never pod, never follow a warp, carry no bounty and drop no loot.
// Leaving the grid before the hold-fire ends despawns them. State is in memory only: after a server restart an
// accepted job can spring once more, which is harmless (nothing to farm).
//
// Event driven (modApi.livingPilotEvents). A pilot event reads that pilot's mission records; nothing polls.

const { jobOfContentID } = require("./courierJobs");
const { campFor, CAMP_CHANCE_PERCENT } = require("./courierCamps");
const picker = require("./picker");

const HOLD_FIRE_MS = 12_000;          // Hot Cargo: from the moment the pilot can act, to the first shot
const CLOAK_LIMIT_MS = 60_000;        // a gate jump cloak never lasts longer; start the hold-fire anyway
const DWELL_MS = 45_000;              // The Tail: how long a pilot may sit on one spot
const TAIL_HOLD_FIRE_MS = 10_000;     // after the friend arrives
const DESPAWN_MS = 180_000;           // after opening fire
const ESCAPED_METERS = 150_000;       // farther than this from the ambush = gone
const HOT_RANGE_METERS = 20_000;
const TAIL_RANGE_METERS = 30_000;
const CAMP_HOLD_FIRE_MS = 3_000;
const CAMP_BACKUP_MS = 60_000;       // after opening fire
const CAMP_DESPAWN_MS = 600_000;
const CAMP_SMALL_METERS = 9_000;     // inside tackle range
const CAMP_LARGE_METERS = 22_000;
const CAPSULE_GROUP_ID = 29;
const FALLBACK_PIRATE = "angels";

// [level 1-2, level 3-5] per pirate: the two hulls of an ambush. All are plain mission frigates with no EWAR.
// Combined damage per second, as the spawned hulls really fire (luMissionsCourierJobsWorld measures it): levels 1-2
// 7-9, levels 3-5 14-15. Change a hull and run that test: some carry missiles that the static hull data understates.
const FRIGATE_PAIRS = Object.freeze({
  angels: [["parity_gistii_thug", "parity_gistii_thug"], ["parity_gistii_raider", "parity_gistii_thug"]],
  blood: [["parity_corpii_upholder", "parity_corpii_upholder"], ["parity_corpii_raider", "parity_corpii_upholder"]],
  guristas: [["parity_pithi_invader", "parity_pithi_imputor"], ["parity_pithi_plunderer", "parity_pithi_imputor"]],
  sanshas: [["parity_centii_ravener", "parity_centii_ravener"], ["parity_centii_plague", "parity_centii_ravener"]],
  serpentis: [["parity_coreli_agent", "parity_coreli_agent"], ["parity_coreli_guard", "parity_coreli_agent"]],
});

function pairFor(pirateKey, level) {
  const pairs = FRIGATE_PAIRS[pirateKey] || FRIGATE_PAIRS[FALLBACK_PIRATE];
  return pairs[Number(level) >= 3 ? 1 : 0];
}

const campRoll = (characterID, mission, what) =>
  picker.hash32(what, characterID, mission.agentID, mission.missionSequence);

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

// Ports, so the logic runs without a world:
//   events.on(name, fn)           missions(characterID) -> accepted LU records [{ agentID, contentID, missionSequence,
//                                   cargo, dropoffSystemID }]
//   cargoAboard(characterID, shipID, typeID) -> units     agent(agentID) -> { level, pirateKey }
//   localPirate(systemID) -> key  spawn(systemID, profileID, position, direction) -> entityID | 0
//   attack(entityID, shipID)      despawn(entityID)        say(session, text)
//   shipOf(session, shipID) -> entity | null              setTimer(fn, ms) / clearTimer(handle)
function createCourierEncounters(d) {
  const live = new Map();     // characterID -> the one encounter of that pilot
  const sprung = new Set();   // characterID:agentID:missionSequence whose rats have opened fire (or, hot, appeared)
  const warned = new Set();   // tail missions already told they are followed
  const detach = [];
  const stats = { ambushes: 0, camps: 0, tails: 0, fired: 0, escaped: 0, faults: 0 };

  const characterOf = (ship) => Number(ship?.session?.characterID) || Number(ship?.characterID) || 0;
  const keyOf = (characterID, mission) => `${characterID}:${mission.agentID}:${mission.missionSequence}`;

  function guard(label, fn) {
    return (...args) => {
      try {
        fn(...args);
      } catch (error) {
        stats.faults += 1;
        d.log?.(`[LuMissions] courier encounter ${label} failed: ${error.message}`);
      }
    };
  }

  function timer(encounter, ms, fn) {
    encounter.timers.push(d.setTimer(guard("timer", () => {
      if (live.get(encounter.characterID) === encounter) fn();
    }), ms));
  }

  function end(characterID) {
    const encounter = live.get(characterID);
    if (!encounter) return;
    live.delete(characterID);
    for (const handle of encounter.timers) d.clearTimer(handle);
    for (const entityID of encounter.entityIDs) d.despawn(entityID);
  }

  // The pilot's ship, if it is still where the encounter is and not in warp.
  function stillHere(encounter) {
    const ship = d.shipOf(encounter.session, encounter.shipID);
    if (!ship || ship.isDestroyed || !ship.position) return null;
    if (ship.mode === "WARP" || ship.pendingWarp) return null;
    return distance(ship.position, encounter.anchor) <= ESCAPED_METERS ? ship : null;
  }

  // The first accepted job of this kind whose cargo is aboard.
  function jobAboard(characterID, shipID, jobKey, filter = () => true) {
    for (const mission of d.missions(characterID)) {
      if (jobOfContentID(mission.contentID)?.key !== jobKey || !filter(mission)) continue;
      if (mission.cargo && d.cargoAboard(characterID, shipID, mission.cargo.typeID) > 0) return mission;
    }
    return null;
  }

  function spawnOne(encounter, profileID, ship, range, side, options) {
    const angle = ((encounter.characterID + encounter.entityIDs.length) % 12) * (Math.PI / 6);
    const offset = { x: Math.cos(angle) * range + side * 2000, y: 0, z: Math.sin(angle) * range };
    const position = { x: ship.position.x + offset.x, y: ship.position.y, z: ship.position.z + offset.z };
    const length = Math.hypot(offset.x, offset.z) || 1;
    const entityID = d.spawn(encounter.systemID, profileID, position,
      { x: -offset.x / length, y: 0, z: -offset.z / length }, options);
    if (entityID) encounter.entityIDs.push(entityID);
    return entityID;
  }

  function begin(characterID, ship, systemID, mission, kind) {
    end(characterID);
    const agent = d.agent(mission.agentID) || {};
    const encounter = { characterID, kind, mission, systemID, session: ship.session, shipID: Number(ship.itemID),
      anchor: { ...ship.position }, entityIDs: [], timers: [], counting: false, firing: false,
      pair: pairFor(agent.pirateKey || d.localPirate(systemID), agent.level) };
    live.set(characterID, encounter);
    return encounter;
  }

  function openFire(encounter) {
    const ship = stillHere(encounter);
    if (!ship) {
      stats.escaped += 1;
      end(encounter.characterID);
      return;
    }
    encounter.firing = true;
    sprung.add(keyOf(encounter.characterID, encounter.mission));
    stats.fired += 1;
    for (const entityID of encounter.entityIDs) d.attack(entityID, encounter.shipID);
    if (encounter.kind !== "camp") {
      d.say(encounter.session, "They are opening fire. Warp to a station or a distant celestial to get away.");
      timer(encounter, DESPAWN_MS, () => end(encounter.characterID));
      return;
    }
    timer(encounter, CAMP_DESPAWN_MS, () => end(encounter.characterID));
    if (!encounter.backup.length) return;
    timer(encounter, CAMP_BACKUP_MS, () => {
      const here = stillHere(encounter);
      if (!here) return;
      const before = encounter.entityIDs.length;
      spawnCamp(encounter, encounter.backup, here);
      for (const entityID of encounter.entityIDs.slice(before)) d.attack(entityID, encounter.shipID);
      d.say(encounter.session, "They have called for backup. Kill the scrambler and get out, or make for the gate.");
    });
  }

  function spawnCamp(encounter, ships, ship) {
    ships.forEach((entry, index) => spawnOne(encounter, entry.profileID, ship,
      entry.large ? CAMP_LARGE_METERS : CAMP_SMALL_METERS, (index % 2 ? 1 : -1) * (1 + index / 2),
      { noWeb: entry.noWeb }));
  }

  // The Blockade Run's camp at the arrival gate. True when one is there.
  function springCamp(characterID, ship, systemID) {
    const mission = jobAboard(characterID, Number(ship.itemID), "null",
      (entry) => Number(entry.dropoffSystemID) === systemID &&
        campRoll(characterID, entry, "camp") % 100 < CAMP_CHANCE_PERCENT);
    if (!mission) return false;
    const encounter = begin(characterID, ship, systemID, mission, "camp");
    const agent = d.agent(mission.agentID) || {};
    const camp = campFor(d.localPirate(systemID) || agent.pirateKey, Number(agent.level),
      campRoll(characterID, mission, "camp-web"));
    encounter.backup = camp.backup;
    encounter.holdMs = CAMP_HOLD_FIRE_MS;
    spawnCamp(encounter, camp.ships, ship);
    if (!encounter.entityIDs.length) {
      end(characterID);
      return false;
    }
    stats.camps += 1;
    d.say(ship.session, "Gate camp! Kill the warp scramblers to warp off, or burn back to the gate.");
    timer(encounter, CLOAK_LIMIT_MS, () => startHoldFire(encounter, CAMP_HOLD_FIRE_MS));
    return true;
  }

  function startHoldFire(encounter, ms) {
    if (encounter.counting) return;
    encounter.counting = true;
    timer(encounter, ms, () => openFire(encounter));
  }

  function springAmbush(characterID, ship, systemID, cloaked) {
    const mission = jobAboard(characterID, Number(ship.itemID), "hot",
      (entry) => Number(entry.dropoffSystemID) === systemID && !sprung.has(keyOf(characterID, entry)));
    if (!mission) return;
    const encounter = begin(characterID, ship, systemID, mission, "hot");
    encounter.holdMs = HOLD_FIRE_MS;
    encounter.pair.forEach((profileID, index) => spawnOne(encounter, profileID, ship, HOT_RANGE_METERS, index ? 1 : -1));
    if (!encounter.entityIDs.length) {
      end(characterID);
      return;
    }
    sprung.add(keyOf(characterID, mission));
    stats.ambushes += 1;
    d.say(ship.session, "Two pirate frigates are waiting for your cargo. They have no scramblers: warp to the station " +
      "now and they will not catch you.");
    // Arriving through a gate the ship is cloaked: the hold-fire starts when the cloak drops (or after a minute).
    if (cloaked) timer(encounter, CLOAK_LIMIT_MS, () => startHoldFire(encounter, HOLD_FIRE_MS));
    else startHoldFire(encounter, HOLD_FIRE_MS);
  }

  function shadow(characterID, ship, systemID) {
    const mission = jobAboard(characterID, Number(ship.itemID), "tail");
    if (!mission) return;
    const key = keyOf(characterID, mission);
    const encounter = begin(characterID, ship, systemID, mission, "tail");
    if (!spawnOne(encounter, encounter.pair[0], ship, TAIL_RANGE_METERS, -1)) {
      end(characterID);
      return;
    }
    stats.tails += 1;
    if (!warned.has(key)) {
      warned.add(key);
      d.say(ship.session, "A frigate is following you. It will not fire unless you sit still: warp on or dock.");
    }
    if (sprung.has(key)) return; // it has attacked once on this job; from now on it only watches
    timer(encounter, DWELL_MS, () => {
      const here = stillHere(encounter);
      if (!here) {
        end(characterID);
        return;
      }
      spawnOne(encounter, encounter.pair[1], here, TAIL_RANGE_METERS, 1);
      d.say(encounter.session, "Your shadow has called a friend. Warp out now.");
      startHoldFire(encounter, TAIL_HOLD_FIRE_MS);
    });
  }

  function usable(ship) {
    return Boolean(ship && ship.session && ship.position && characterOf(ship) && Number(ship.groupID) !== CAPSULE_GROUP_ID);
  }

  function onEntered(ship, systemID, fromGateID) {
    if (!usable(ship)) return;
    end(characterOf(ship));
    if (fromGateID && springCamp(characterOf(ship), ship, Number(systemID))) return;
    springAmbush(characterOf(ship), ship, Number(systemID), Boolean(fromGateID));
  }

  function onLanded(ship, systemID) {
    if (!usable(ship)) return;
    const characterID = characterOf(ship);
    const current = live.get(characterID);
    if (current?.kind === "hot" || current?.kind === "camp") {
      // The first grid after the gate (the cloak dropping), or a warp that lands elsewhere.
      if (!stillHere(current)) {
        stats.escaped += 1;
        end(characterID);
      } else if (!current.firing) {
        current.counting = false;
        for (const handle of current.timers.splice(0)) d.clearTimer(handle);
        startHoldFire(current, current.holdMs);
      }
      return;
    }
    end(characterID);
    shadow(characterID, ship, Number(systemID));
  }

  function attach() {
    if (detach.length) return;
    detach.push(d.events.on("playerEnteredSystem", guard("entered", onEntered)));
    detach.push(d.events.on("playerLandedOnGrid", guard("landed", onLanded)));
    detach.push(d.events.on("playerLeftSystem", guard("left", (ship) => end(characterOf(ship)))));
    detach.push(d.events.on("playerDocked", guard("docked", (ship) => end(characterOf(ship)))));
  }

  function stop() {
    for (const off of detach.splice(0)) off?.();
    for (const characterID of [...live.keys()]) end(characterID);
  }

  return { attach, stop, stats: () => ({ ...stats, live: live.size }) };
}

// The engine ports, everything through modApi.
function createEnginePorts({ engine, agentIndex, log }) {
  return {
    events: engine.livingPilotEvents,
    log: (message) => log.warn(message),
    missions: (characterID) => {
      const state = engine.missionRuntimeState.getCharacterStateSnapshot(characterID);
      return Object.entries(state?.missionsByAgentID || {})
        .filter(([, record]) => record && record.runtimeStatus === "accepted" && jobOfContentID(record.contentID))
        .map(([agentID, record]) => ({ agentID: Number(agentID), contentID: Number(record.contentID),
          missionSequence: Number(record.missionSequence) || 0, cargo: record.cargo,
          dropoffSystemID: Number(record.dropoffLocation?.solarsystemID) || 0 }));
    },
    cargoAboard: (characterID, shipID, typeID) => engine.itemStore
      .listContainerItems(characterID, shipID, engine.itemStore.ITEM_FLAGS.CARGO_HOLD)
      .filter((item) => Number(item.typeID) === Number(typeID))
      .reduce((sum, item) => sum + (Number(item.stacksize || item.quantity) > 0 ? Number(item.stacksize || item.quantity) : 1), 0),
    agent: (agentID) => agentIndex.get(agentID),
    localPirate: (systemID) => engine.pirateFactionPolicy.resolvePirateFactionKeyForSystem(systemID),
    spawn: (systemID, profileID, position, direction, { noWeb = false } = {}) => {
      const result = engine.npcService.spawnNpcBatchInSystem(systemID, {
        profileID,
        amount: 1,
        transient: true,
        bountyOverride: 0,
        suppressLoot: true,
        anchorDescriptor: { kind: "coordinates", position, direction, name: "Courier ambush" },
        // Weapons off and no target until the hold-fire ends.
        behaviorOverrides: { autoAggro: false, autoActivateWeapons: false, allowPodKill: false,
          returnToHomeWhenIdle: false },
      });
      if (!result?.success) {
        log.warn(`[LuMissions] courier encounter spawn refused profile=${profileID}: ${result?.errorMsg}`);
        return 0;
      }
      const entityID = Number(result.data.spawnedEntityIDs?.[0]) || 0;
      // Read by npcEquipment.getNpcHostileModules (module families it leaves out).
      const entity = noWeb && entityID ? engine.space.ensureScene(systemID).getEntityByID(entityID) : null;
      if (entity) entity.npcEwarExcluded = ["stasisWebifier"];
      return entityID;
    },
    attack: (entityID, shipID) => {
      engine.npcService.setBehaviorOverrides(entityID, { autoAggro: false, autoActivateWeapons: true,
        allowPodKill: false, returnToHomeWhenIdle: false });
      engine.npcRuntime.issueAttackOrder(entityID, shipID, { keepLock: true });
    },
    despawn: (entityID) => {
      engine.npcService.destroyNpcControllerByEntityID(entityID, { removeContents: true });
    },
    say: (session, text) => engine.chatHub.sendSystemMessage(session, text),
    shipOf: (session, shipID) => {
      if (Number(session?.stationid || session?.stationID) > 0) return null;
      const scene = engine.space.getSceneForSession(session);
      return scene ? scene.getEntityByID(shipID) || null : null;
    },
    setTimer: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      return handle;
    },
    clearTimer: clearTimeout,
  };
}

module.exports = { CAMP_HOLD_FIRE_MS, CAMP_BACKUP_MS, CAMP_DESPAWN_MS, HOLD_FIRE_MS, CLOAK_LIMIT_MS, DWELL_MS, TAIL_HOLD_FIRE_MS, DESPAWN_MS, ESCAPED_METERS,
  FRIGATE_PAIRS, pairFor, createCourierEncounters, createEnginePorts };
