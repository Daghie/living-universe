"use strict";

// Owner order, 28 Oct 2026: a Living Universe pilot docked in a station appears
// in that station's guest list and stays in Local. Driven through the real
// presence sync of a planned population: the pilot docks, undocks, and leaves
// the system, and each step is read back from the guest list a docked player
// pulls and from the Local roster a player joining the room is sent.

require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();

test("a docked pilot is a station guest and in Local; undocking and leaving the system update both", {
  skip: world.available ? false : world.reason, timeout: 170000,
}, (t) => {
  const { scene, T } = require("./helpers/shipFetchWorld");
  const sessionRegistry = require("../src/services/chat/sessionRegistry");
  const guestLists = require("../src/services/_shared/guestLists");
  const chatRuntime = require("../src/_secondary/chat/chatRuntime");
  const { universe, state } = scene(T);

  // Any pilot with a route berth: dock its flight where it is.
  let actor = null;
  let flight = null;
  let presence = null;
  for (const candidate of Object.values(state.actors)) {
    const candidateFlight = state.flights[candidate.flightID];
    if (!candidateFlight) continue;
    candidateFlight.phase = "docked";
    candidateFlight.materialized = false;
    const docked = universe.machines.resolveActorPresence(candidate);
    if (docked.stationID && docked.stationID >= 60_000_000 && docked.stationID < 64_000_000) {
      actor = candidate; flight = candidateFlight; presence = docked;
      break;
    }
  }
  assert.ok(actor, "a pilot that can dock");
  // Identities are assigned by the first presence sync, below.
  let characterID = 0;
  const stationID = presence.stationID;
  const systemID = presence.solarSystemID;
  assert.equal(presence.localVisible, true);

  const notices = [];
  const observer = {
    characterID: 90000901, corporationID: 98000901, stationid: stationID,
    solarsystemid2: systemID, socket: { destroyed: false },
    // Only this pilot's notices: the full sync also announces its flight-mates.
    sendNotification(name, idType, payload) {
      if (payload[0].items[0] === characterID) notices.push({ name, payload });
    },
  };
  sessionRegistry.register(observer);
  t.after(() => {
    universe.machines.syncPilotPresence({ clear: true });
    guestLists.forgetObserverGuestLedger(observer);
    sessionRegistry.unregister(observer);
  });

  const guestIDs = () => guestLists.getStationGuestTuples(stationID).map(([id]) => id);
  const localIDs = (id) => chatRuntime.getSyntheticLocalMembers(id).map((pilot) => pilot.characterID);

  universe.machines.syncPilotPresence({ full: true });
  characterID = actor.pilot && actor.pilot.characterID;
  assert.ok(characterID > 0);
  assert.ok(guestIDs().includes(characterID), "docked pilot in the station guest list");
  assert.ok(guestIDs().includes(observer.characterID), "the player is still a guest");
  assert.ok(localIDs(systemID).includes(characterID), "docked pilot in Local");
  const tuples = guestLists.getStationGuestTuples(stationID);
  guestLists.seedObserverGuestLedger(observer, stationID, tuples.map(([id]) => id));
  notices.length = 0;

  // The scheduler is up, so the next syncs are the incremental ones a running
  // world makes.
  universe.machines.rebuildFlightSchedule(T, "presence-guests-test");

  // Undock: in space in the same system.
  flight.phase = "virtual_departure";
  universe._testing.markPilotActorsDirtyForTest([actor.actorID]);
  universe.machines.syncPilotPresence();
  assert.ok(!guestIDs().includes(characterID), "undocked pilot left the guest list");
  assert.ok(localIDs(systemID).includes(characterID), "undocked pilot still in Local");
  assert.deepEqual(notices.map((notice) => notice.name), ["OnCharNoLongerInStation"]);

  // Dock again: the player in the station is told.
  flight.phase = "docked";
  universe._testing.markPilotActorsDirtyForTest([actor.actorID]);
  universe.machines.syncPilotPresence();
  assert.ok(guestIDs().includes(characterID));
  assert.deepEqual(notices.map((notice) => notice.name), ["OnCharNoLongerInStation", "OnCharNowInStation"]);
  assert.equal(notices[1].payload[0].items[0], characterID);

  // Leave the system: out of the old Local and the guest list, into the new Local.
  const otherSystemID = Object.values(state.flights)
    .map((other) => Number(other.currentSystemID))
    .find((id) => id > 0 && id !== systemID);
  assert.ok(otherSystemID);
  flight.phase = "virtual_transit";
  flight.currentSystemID = otherSystemID;
  actor.currentSystemID = otherSystemID;
  universe._testing.markPilotActorsDirtyForTest([actor.actorID]);
  universe.machines.syncPilotPresence();
  assert.ok(!guestIDs().includes(characterID));
  assert.ok(!localIDs(systemID).includes(characterID), "left the old system's Local");
  assert.ok(localIDs(otherSystemID).includes(characterID), "in the new system's Local");
  assert.equal(notices.length, 3);
});
