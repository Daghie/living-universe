"use strict";

require("./helpers/testEnv")();

// b34 hauling in view, slice 2: the on-grid presence of corp trips. Fakes only:
// trips, scenes and hull calls are stood in for; the maths is slice 1's.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const dir = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");
const { createHaulPresence, LEAVE_LEAD_MS, MIN_SHOW_MS, RETRY_MS } = require(path.join(dir, "playerCorpHaulPresence"));
const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require(path.join(dir, "jobs", "couriers"));

const CORP = 98000001;
const A = 30000001;
const B = 30000002;
const C = 30000003;
const START = 10_000_000;
const TOTAL = TRIP_BASE_MS + 2 * TRIP_PER_JUMP_MS; // A -> B -> C
const CHAR1 = 2129000001;
const CHAR2 = 2129000002;
const CHAR3 = 2129000003;

function tripOf(characterID, extra = {}) {
  return {
    key: `courier:${characterID}`, kind: "courier", corporationID: CORP, characterID, hullID: `h-${characterID}`, hullTypeID: 648,
    fromSystemID: A, toSystemID: C, startedAtMs: START, arriveAtMs: START + TOTAL, ...extra,
  };
}

function make({ trips = [tripOf(CHAR1)], watched = [A], maxHulls = 25, enabled = true, spawnFails = 0, budget = null,
  held = new Set(), dangerCalls = [] } = {}) {
  const clock = { ms: START + 1000 };
  const scenes = new Map();
  const sceneOf = (systemID) => {
    if (!scenes.has(systemID)) scenes.set(systemID, { sessions: new Map(), alive: new Set(), dynamicEntities: new Map() });
    return scenes.get(systemID);
  };
  for (const id of [A, B, C]) sceneOf(id);
  for (const id of watched) sceneOf(id).sessions.set(1, {});
  const calls = { spawn: [], goto: [], warpOff: [], remove: [], lost: [] };
  const heldCalls = [];
  const state = { elsewhere: new Set(), tripList: trips, nextID: 9000, failLeft: spawnFails, enabled };
  const presence = createHaulPresence({
    listTrips: () => state.tripList,
    drawnElsewhere: (characterID) => state.elsewhere.has(characterID),
    routeOf: (from, to) => (from === A && to === C ? [A, B, C] : from === to ? [from] : []),
    getScene: (systemID) => scenes.get(systemID) || null,
    anchorsFor: (systemID, visit) => ({ from: { x: visit.index * 1000, y: 0, z: 0 }, to: { x: visit.index * 1000 + 10000, y: 0, z: 0 } }),
    hulls: {
      spawn: (request) => {
        calls.spawn.push(request);
        if (state.failLeft > 0) { state.failLeft -= 1; return 0; }
        const entityID = (state.nextID += 1);
        sceneOf(request.systemID).alive.add(entityID);
        return entityID;
      },
      goto: (entityID, point) => { calls.goto.push([entityID, point]); },
      warpOff: (entityID) => { calls.warpOff.push(entityID); },
      remove: (systemID, entityID) => {
        calls.remove.push([systemID, entityID]);
        sceneOf(systemID).alive.delete(entityID);
      },
      exists: (systemID, entityID) => sceneOf(systemID).alive.has(entityID),
    },
    enabled: () => state.enabled,
    // 73: the danger seam (a held member is not drawn; its hull leaves by warp,
    // not as a lost visit) and the per-poll danger watch. The stub records the
    // system it was asked about, so a call site that drops the system is red.
    held: (characterID, systemID) => {
      heldCalls.push([Number(characterID), Number(systemID)]);
      return held.has(Number(characterID));
    },
    dangerPoll: (systemID) => dangerCalls.push(systemID),
    // 73c: a hull killed on grid (a wreck was seen) is reported to the trip's
    // owner, with the trip's key; the trip's own settle books the loss.
    onHullLost: (loss) => calls.lost.push(loss),
    now: () => clock.ms,
    maxHulls,
    physicalBudget: budget,
    setRepeating: () => ({}),
    clearRepeating: () => {},
  });
  return { presence, clock, scenes, sceneOf, calls, state, held, heldCalls, dangerCalls };
}

test("a watched system shows the member's hull at its place on the leg, ordered to the far anchor", () => {
  const s = make();
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
  const spawn = s.calls.spawn[0];
  assert.deepEqual([spawn.systemID, spawn.characterID, spawn.corporationID, spawn.hullTypeID], [A, CHAR1, CORP, 648]);
  const fraction = 1000 / TRIP_BASE_MS;
  assert.equal(spawn.position.x, 0 + 10000 * fraction, "at fraction of the way from the near to the far anchor");
  assert.deepEqual(s.calls.goto.map((call) => call[1].x), [10000], "flies on to the far anchor");
  assert.equal(s.presence.isLive(CHAR1), true);
});

test("an unwatched system costs nothing: no spawn, no scene work", () => {
  const s = make({ watched: [] });
  s.presence.poll();
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 0);
  assert.equal(s.presence.isLive(CHAR1), false);
});

test("one hull per member: poll twice, one spawn; the observer leaving removes it, coming back shows it once", () => {
  const s = make();
  s.presence.poll();
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
  s.sceneOf(A).sessions.clear();
  s.presence.poll();
  assert.equal(s.calls.remove.length, 1);
  assert.equal(s.presence.isLive(CHAR1), false);
  s.sceneOf(A).sessions.set(1, {});
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 2);
  assert.equal(s.scenes.get(A).alive.size, 1, "never two hulls for one member");
});

test("near the end of its slice the hull leaves by warp once; the next poll in the next system hands over", () => {
  const s = make({ watched: [A, B] });
  s.presence.poll();
  s.clock.ms = START + TRIP_BASE_MS - LEAVE_LEAD_MS;
  s.presence.poll();
  s.presence.poll();
  assert.equal(s.calls.warpOff.length, 1, "asked once");
  s.clock.ms = START + TRIP_BASE_MS + 1500;
  s.presence.poll();
  assert.equal(s.calls.remove.some(([systemID]) => systemID === A), true, "the old hull is gone");
  const second = s.calls.spawn[1];
  assert.deepEqual([second.systemID, second.characterID], [B, CHAR1]);
  assert.equal(s.presence.isLive(CHAR1), true);
});

test("a hull is not shown for the last few seconds of a slice (nothing to see)", () => {
  const s = make();
  s.clock.ms = START + TRIP_BASE_MS - (MIN_SHOW_MS - 1);
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 0);
});

test("a trip that has arrived, or has no route, shows nothing and its hull goes", () => {
  const s = make();
  s.presence.poll();
  s.clock.ms = START + TOTAL + 1;
  s.presence.poll();
  assert.equal(s.presence.isLive(CHAR1), false);
  const none = make({ trips: [tripOf(CHAR1, { fromSystemID: A, toSystemID: 99 })] });
  none.presence.poll();
  assert.equal(none.calls.spawn.length, 0, "no route (not connected): nothing shown");
  const noType = make({ trips: [tripOf(CHAR1, { hullTypeID: 0 })] });
  noType.presence.poll();
  assert.equal(noType.calls.spawn.length, 0, "no hull type: nothing to draw");
});

test("a restart is the same picture: a fresh presence over the same trip shows one hull, nothing saved", () => {
  const s = make();
  s.presence.poll();
  const again = make({ trips: s.state.tripList });
  again.presence.poll();
  assert.equal(again.calls.spawn.length, 1);
  assert.equal(again.calls.spawn[0].characterID, CHAR1);
});

test("a hull removed on grid without a wreck is not drawn again that visit and is not a kill", () => {
  const s = make({ watched: [A, B] });
  s.presence.poll();
  const [entityID] = [...s.scenes.get(A).alive];
  s.scenes.get(A).alive.delete(entityID);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1, "no respawn in the same slice");
  assert.deepEqual(s.state.tripList, [tripOf(CHAR1)], "the trip row is never written");
  assert.equal(s.calls.lost.length, 0, "no wreck, no kill: nothing is reported");
  s.clock.ms = START + TRIP_BASE_MS + 2000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 2, "the next system draws it again");
});

test("73c: a hull destroyed on grid (a wreck where it flew) is reported once, under the trip's key", () => {
  const s = make({ watched: [A, B] });
  s.presence.poll();
  const [entityID] = [...s.scenes.get(A).alive];
  // The kill leaves a wreck of that hull in the scene.
  s.scenes.get(A).dynamicEntities.set(entityID + 1000, { kind: "wreck", launcherID: entityID, itemID: 9001 });
  s.scenes.get(A).alive.delete(entityID);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.lost.length, 1, "one report per killed hull");
  const loss = s.calls.lost[0];
  assert.deepEqual([loss.trip.key, loss.trip.kind, loss.characterID, loss.corporationID, loss.systemID],
    [`courier:${CHAR1}`, "courier", CHAR1, CORP, A], "the trip's own key and member, the system it died in");
  assert.equal(loss.wreck.itemID, 9001, "the wreck the claim will use");
  assert.equal(loss.scene, s.scenes.get(A));
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.lost.length, 1, "never reported twice");
});

test("73c: a hull destroyed at a visit boundary is still reported (the wreck is checked before the drop)", () => {
  const s = make({ watched: [A, B] });
  s.presence.poll();
  const [entityID] = [...s.scenes.get(A).alive];
  s.scenes.get(A).dynamicEntities.set(entityID + 1000, { kind: "wreck", launcherID: entityID, itemID: 9101 });
  s.scenes.get(A).alive.delete(entityID);
  // The trip moves into the next slice in the same poll: the drop branch runs,
  // not the exists loop.
  s.clock.ms = START + TRIP_BASE_MS + 1000;
  s.presence.poll();
  assert.equal(s.calls.lost.length, 1, "the boundary kill is reported, not dropped silently");
  assert.equal(s.calls.lost[0].trip.key, `courier:${CHAR1}`);
  assert.equal(s.calls.lost[0].systemID, A, "the system it died in");
  assert.equal(s.calls.spawn.length, 2, "the next slice still draws the trip's hull in B");
});

test("the hull cap and one trip per member", () => {
  const trips = [tripOf(CHAR1), tripOf(CHAR2), tripOf(CHAR3), tripOf(CHAR1, { key: "haul:x" })];
  const s = make({ trips, maxHulls: 2 });
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 2);
  assert.deepEqual(s.calls.spawn.map((call) => call.characterID), [CHAR1, CHAR2]);
  assert.equal(s.presence.isLive(CHAR3), false);
  assert.equal(s.calls.spawn[0].key, `courier:${CHAR1}`, "a member on two trips is drawn for the first, not the last");
  const wide = make({ trips, maxHulls: 25 });
  wide.presence.poll();
  assert.equal(wide.calls.spawn.length, 3, "CHAR1 (once), CHAR2, CHAR3: never two hulls for CHAR1");
});

test("a refused spawn is retried after the wait, not every poll", () => {
  const s = make({ spawnFails: 1 });
  s.presence.poll();
  s.clock.ms += 1000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1, "waits");
  s.clock.ms += RETRY_MS;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 2);
  assert.equal(s.presence.isLive(CHAR1), true);
});

test("the physical budget: reserved before the spawn, a refusal means no hull, released with the hull", () => {
  const log = [];
  let refuse = true;
  const budget = {
    reserve: (request) => { log.push(["reserve", request.ownerKind]); return refuse ? { success: false, reason: "FULL" } : { success: true }; },
    release: (id) => { log.push(["release", id]); },
  };
  const s = make({ budget });
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 0);
  refuse = false;
  s.clock.ms += RETRY_MS;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
  s.sceneOf(A).sessions.clear();
  s.presence.poll();
  assert.equal(log.filter(([kind]) => kind === "release").length >= 1, true, "released when the hull goes");
});

test("switch off: nothing is shown and a hull already out is removed", () => {
  const s = make();
  s.presence.poll();
  s.state.enabled = false;
  s.presence.poll();
  assert.equal(s.presence.isLive(CHAR1), false);
  assert.equal(s.calls.remove.length, 1);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1, "stays off");
});

test("stop removes every hull", () => {
  const s = make({ trips: [tripOf(CHAR1), tripOf(CHAR2)] });
  s.presence.poll();
  s.presence.stop();
  assert.equal(s.calls.remove.length, 2);
  assert.equal(s.presence.isLive(CHAR2), false);
});

test("a member another presence already draws (combat in view, idle mining) gets no second hull from the trip", () => {
  const s = make();
  s.state.elsewhere.add(CHAR1);
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 0, "one hull per member across presences");
  s.state.elsewhere.clear();
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
});

test("73 danger: a hold warps the hull off (not destroyed, not a lost visit), no spawn while held, drawn again when clear", () => {
  const s = make();
  s.presence.poll();
  assert.equal(s.presence.isLive(CHAR1), true);
  s.held.add(CHAR1);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.warpOff.length, 1, "the hull leaves by warp");
  assert.equal(s.calls.remove.length, 0, "it is a shelter, not a destroy");
  assert.equal(s.presence.isLive(CHAR1), false);
  // X3 pin: the live loop asks held with the hull's own system; a one-argument
  // call here would record 0/NaN and go red.
  const asks = s.heldCalls.filter(([id]) => id === CHAR1);
  assert.ok(asks.length >= 3, "the presence asked held in the live loop and the spawn guard");
  assert.deepEqual(asks.map(([, systemID]) => systemID), asks.map(() => A),
    "every held ask names the hull's system (the live loop included)");
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1, "held: not drawn again");
  s.held.delete(CHAR1);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 2, "rematerializes when clear (the hold was not a lost visit)");
  assert.equal(s.presence.isLive(CHAR1), true);
});

test("73 danger: the presence watches the systems it draws for danger in the same poll", () => {
  const watched = [];
  const s = make({ dangerCalls: watched });
  s.presence.poll();
  assert.ok(watched.includes(A), "the danger watch ran for the system a hull is drawn in");
});
