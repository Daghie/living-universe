"use strict";

require("./helpers/testEnv")();

// b34 combat in view, slice 1: the on-grid presence of corp pilots who are
// ratting (or on a mission window). Fakes only: candidates, scenes and hull
// calls are stood in for. The window result is never touched here.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const dir = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");
const { createCombatPresence, REFRESH_MS, RETRY_MS } = require(path.join(dir, "playerCorpCombatPresence"));

const CORP = 98000001;
const A = 30000001;
const B = 30000002;
const CHAR1 = 2129000001;
const CHAR2 = 2129000002;
const START = 10_000_000;

const ratter = (characterID, extra = {}) => ({
  characterID, corporationID: CORP, name: `pilot ${characterID}`, shipTypeID: 587, systemID: A, serial: 5, ...extra,
});

function make({ list = [ratter(CHAR1)], watched = [A], maxHulls = 25, enabled = true, spawnFails = 0, budget = null, site = true,
  held = new Set(), dangerCalls = [] } = {}) {
  const clock = { ms: START };
  const scenes = new Map();
  const sceneOf = (systemID) => {
    if (!scenes.has(systemID)) scenes.set(systemID, { sessions: new Map(), alive: new Set(), dynamicEntities: new Map() });
    return scenes.get(systemID);
  };
  for (const id of [A, B]) sceneOf(id);
  for (const id of watched) sceneOf(id).sessions.set(1, {});
  const calls = { spawn: [], warpOff: [], remove: [], site: 0, list: 0, lost: [] };
  const heldCalls = [];
  const state = { elsewhere: new Set(), list, nextID: 9000, failLeft: spawnFails, enabled, rating: new Set(list.map((entry) => entry.characterID)), site };
  const presence = createCombatPresence({
    listRatters: () => { calls.list += 1; return state.list; },
    stillRatting: (characterID) => state.rating.has(characterID),
    drawnElsewhere: (characterID) => state.elsewhere.has(characterID),
    getScene: (systemID) => scenes.get(systemID) || null,
    siteFor: (systemID, characterID) => {
      calls.site += 1;
      return state.site ? { position: { x: systemID, y: 0, z: characterID % 1000 }, kind: "anomaly" } : null;
    },
    hulls: {
      spawn: (request) => {
        calls.spawn.push(request);
        if (state.failLeft > 0) { state.failLeft -= 1; return 0; }
        const entityID = (state.nextID += 1);
        sceneOf(request.systemID).alive.add(entityID);
        return entityID;
      },
      warpOff: (entityID) => { calls.warpOff.push(entityID); },
      remove: (systemID, entityID) => {
        calls.remove.push([systemID, entityID]);
        sceneOf(systemID).alive.delete(entityID);
      },
      exists: (systemID, entityID) => sceneOf(systemID).alive.has(entityID),
    },
    enabled: () => state.enabled,
    // 73: the danger seam (a held member is not drawn; its hull leaves by warp,
    // not as a lost window) and the per-poll danger watch. The stub records the
    // system it was asked about, so a call site that drops the system is red.
    held: (characterID, systemID) => {
      heldCalls.push([Number(characterID), Number(systemID)]);
      return held.has(Number(characterID));
    },
    dangerPoll: (systemID) => dangerCalls.push(systemID),
    // 73c: a hull killed on grid (a wreck was seen) is reported to the
    // simulation, which marks the window lost and settles the one loss.
    onHullLost: (loss) => calls.lost.push(loss),
    now: () => clock.ms,
    maxHulls,
    physicalBudget: budget,
    setRepeating: () => ({}),
    clearRepeating: () => {},
  });
  return { presence, clock, scenes, sceneOf, calls, state, held, heldCalls, dangerCalls };
}

test("a watched system shows the pilot's hull type at the site, one hull", () => {
  const s = make();
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
  const spawn = s.calls.spawn[0];
  assert.deepEqual([spawn.systemID, spawn.characterID, spawn.corporationID, spawn.hullTypeID], [A, CHAR1, CORP, 587]);
  assert.deepEqual(spawn.position, { x: A, y: 0, z: CHAR1 % 1000 }, "at the site anchor");
  assert.equal(s.presence.isLive(CHAR1), true);
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1, "a second poll does not draw a second hull");
});

test("an unwatched system costs nothing: no spawn, no site lookup", () => {
  const s = make({ watched: [] });
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 0);
  assert.equal(s.calls.site, 0);
  assert.equal(s.presence.liveCount(), 0);
});

test("the pilot list is read once per refresh, not once per poll", () => {
  const s = make();
  s.presence.poll();
  s.clock.ms += 5000;
  s.presence.poll();
  s.presence.poll();
  assert.equal(s.calls.list, 1);
  s.clock.ms += REFRESH_MS;
  s.presence.poll();
  assert.equal(s.calls.list, 2);
});

test("the observer leaves: hull removed; returns: one hull again", () => {
  const s = make();
  s.presence.poll();
  s.sceneOf(A).sessions.clear();
  s.clock.ms += 5000;
  s.presence.poll();
  assert.deepEqual(s.calls.remove.map((call) => call[0]), [A]);
  assert.equal(s.presence.liveCount(), 0);
  s.sceneOf(A).sessions.set(1, {});
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 2);
  assert.equal(s.presence.liveCount(), 1);
});

test("the member is held, sent on an op or stops ratting: the hull is virtualized at the next poll", () => {
  const s = make();
  s.presence.poll();
  s.state.rating.delete(CHAR1);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.remove.length, 1);
  assert.equal(s.presence.isLive(CHAR1), false);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1, "and is not drawn again while it is held");
});

test("a hull removed on grid without a wreck is not drawn again in that window and is not a kill", () => {
  const s = make();
  s.presence.poll();
  s.sceneOf(A).alive.clear();
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.presence.isLive(CHAR1), false);
  assert.equal(s.calls.remove.length, 0, "nothing to remove");
  assert.equal(s.calls.lost.length, 0, "no wreck, no kill: nothing is reported");
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1, "not redrawn in the same window");
  s.state.list = [ratter(CHAR1, { serial: 6 })];
  s.clock.ms += REFRESH_MS;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 2, "the next window draws it again");
});

test("73c: a hull destroyed on grid (a wreck where it flew) is reported once, for its window serial", () => {
  const s = make();
  s.presence.poll();
  const [entityID] = [...s.sceneOf(A).alive];
  s.sceneOf(A).dynamicEntities.set(entityID + 1000, { kind: "wreck", launcherID: entityID, itemID: 9101 });
  s.sceneOf(A).alive.delete(entityID);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.lost.length, 1, "one report per killed hull");
  const loss = s.calls.lost[0];
  assert.deepEqual([loss.characterID, loss.corporationID, loss.systemID, loss.serial, loss.shipTypeID],
    [CHAR1, CORP, A, 5, 587], "the member, the system, the window serial and the hull flown");
  assert.equal(loss.wreck.itemID, 9101);
  assert.equal(loss.scene, s.sceneOf(A));
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.lost.length, 1, "never reported twice");
});

test("two pilots in one system fly two hulls; a pilot listed twice gets one, at its first entry", () => {
  const s = make({ list: [ratter(CHAR1), ratter(CHAR2), ratter(CHAR1, { systemID: B })], watched: [A, B] });
  s.presence.poll();
  assert.deepEqual(s.calls.spawn.map((call) => call.characterID).sort(), [CHAR1, CHAR2].sort());
  assert.equal(s.calls.spawn.find((call) => call.characterID === CHAR1).systemID, A, "first entry wins");
});

test("disabled: nothing is drawn and live hulls are dropped", () => {
  const s = make();
  s.presence.poll();
  s.state.enabled = false;
  s.presence.poll();
  assert.equal(s.presence.liveCount(), 0);
  assert.equal(s.calls.remove.length, 1);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
});

test("the hull cap holds", () => {
  const s = make({ list: [ratter(CHAR1), ratter(CHAR2)], maxHulls: 1 });
  s.presence.poll();
  assert.equal(s.presence.liveCount(), 1);
});

test("a refused spawn waits RETRY_MS before the next try", () => {
  const s = make({ spawnFails: 1 });
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
  s.clock.ms += RETRY_MS - 1;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
  s.clock.ms += 2;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 2);
  assert.equal(s.presence.isLive(CHAR1), true);
});

test("no site and no belt in the system: no hull, nothing spawned", () => {
  const s = make({ site: false });
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 0);
});

test("the physical budget is reserved for the hull, refusal waits, the drop releases it", () => {
  const reserved = [];
  const released = [];
  let refuse = true;
  const budget = {
    reserve: (request) => { reserved.push(request); return refuse ? { success: false } : { success: true }; },
    release: (id) => { released.push(id); },
  };
  const s = make({ budget });
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 0);
  refuse = false;
  s.clock.ms += RETRY_MS + 1;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
  assert.equal(reserved[reserved.length - 1].systemID, A);
  s.sceneOf(A).sessions.clear();
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(released.length, 1);
});

test("a pilot whose window moved to another system: the old hull warps off and goes, the new system draws it", () => {
  const s = make({ watched: [A, B] });
  s.presence.poll();
  s.state.list = [ratter(CHAR1, { systemID: B, serial: 6 })];
  s.clock.ms += REFRESH_MS;
  s.presence.poll();
  assert.equal(s.calls.warpOff.length, 1, "leaves as a ship leaves");
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.remove.filter((call) => call[0] === A).length, 1);
  assert.equal(s.calls.spawn[s.calls.spawn.length - 1].systemID, B);
  assert.equal(s.presence.liveCount(), 1);
});

test("a member another presence already draws (mining, haul, idle) gets no second hull; it is drawn once that one is gone", () => {
  const s = make();
  s.state.elsewhere.add(CHAR1);
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 0, "one hull per member across presences");
  assert.equal(s.calls.site, 0);
  s.state.elsewhere.clear();
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1);
});

test("a corp combat MISSION window is not drawn here: the pilot is at the agent's site, not at this system's anomaly", () => {
  const s = make({ list: [ratter(CHAR1, { mission: true }), ratter(CHAR2)] });
  s.presence.poll();
  assert.deepEqual(s.calls.spawn.map((call) => call.characterID), [CHAR2]);
});

test("73 danger: a hold warps the hull off (not destroyed, not a lost window), no spawn while held, drawn again when clear", () => {
  const s = make();
  s.presence.poll();
  assert.equal(s.presence.isLive(CHAR1), true);
  s.held.add(CHAR1);
  s.clock.ms += 5000;
  const asksBefore = s.heldCalls.length;
  s.presence.poll();
  assert.equal(s.calls.warpOff.length, 1, "the hull leaves by warp");
  assert.equal(s.calls.remove.length, 0, "it is a shelter, not a destroy");
  assert.equal(s.presence.isLive(CHAR1), false);
  // X4/X5 pins: the shelter (live) loop and the spawn guard both ask held with
  // the hull's own system; a one-argument call would record 0/NaN and go red.
  assert.deepEqual(s.heldCalls.slice(asksBefore).map(([, systemID]) => systemID), [A, A],
    "the live loop and the spawn guard both name the hull's system");
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 1, "held: not drawn again");
  s.held.delete(CHAR1);
  s.clock.ms += 5000;
  s.presence.poll();
  assert.equal(s.calls.spawn.length, 2, "rematerializes when clear (the hold was not a lost window)");
  assert.equal(s.presence.isLive(CHAR1), true);
});

test("73 danger: the presence watches the systems it draws for danger in the same poll", () => {
  const s = make();
  s.presence.poll();
  assert.ok(s.dangerCalls.includes(A), "the danger watch ran for the system a hull is drawn in");
});
