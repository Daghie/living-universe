"use strict";

require("./helpers/testEnv")();

// R4 (duty reader): a combat/explorer/salvage flight whose op claim is stale (the op is closed) is steered again at
// its window end - it flies home - instead of being left on a dead op's rally for ever. An OPEN op's claim stays.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createDutyFlights } = require("../src/_secondary/playerCorporations/playerCorpDutyFlights");

const T0 = 1_800_000_000_000;
const MEMBER = 140000005;

function build({ stale }) {
  const mover = { flightID: `corp:${MEMBER}`, characterID: MEMBER, phase: "mission_holding", opID: "98000001-4",
    members: [{ characterID: MEMBER }],
    intent: { activity: "ratting", ownerID: `corp_work:${MEMBER}`, windowEndMs: T0 - 1000, role: "combat" },
    missionJourney: { status: "arrived", stage: "holding", pending: null, destination: { systemID: 1, anchorID: 2 } } };
  const calls = { returnHome: [], cleared: [] };
  const flights = {
    get: () => mover, assign: () => ({ success: true }), registerRole: () => ({}),
    returnHome(characterID, ownerID, at) { calls.returnHome.push({ characterID, ownerID, at }); return { success: true }; },
  };
  const duty = createDutyFlights({ flights, role: "combat", activity: "ratting", now: () => T0,
    releaseStaleClaim: (m) => { if (!stale) return false; calls.cleared.push(m.opID); m.opID = null; return true; } });
  return { duty, mover, calls };
}

test("R4 a duty flight with a stale op claim is cleared at onTick and flies home at its window end", () => {
  const { duty, mover, calls } = build({ stale: true });
  duty.onTick(mover, T0);
  assert.deepEqual(calls.cleared, ["98000001-4"]);
  assert.equal(calls.returnHome.length, 1, "it flew home");
});

test("R4 a duty flight held by an open op's claim is left alone at onTick", () => {
  const { duty, mover, calls } = build({ stale: false });
  duty.onTick(mover, T0);
  assert.equal(calls.returnHome.length, 0);
  assert.equal(mover.opID, "98000001-4");
});
