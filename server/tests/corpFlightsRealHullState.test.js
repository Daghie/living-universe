"use strict";

// 87 fixA (RV-87 finding 2): the corp hull ports must match the REAL hull state's
// call shapes. lane A's own rows call adopt(runtime, flight, entity, actor); the
// engine calls canMaterialize(flight, options), adopt(scene, flight, spawnResult,
// options), cleanup(flight) and cleanupEntity(itemID) (livingMissionHullState.js:81,
// 114, 135; livingMissionJourney.js:319). This row drives the REAL
// livingMissionHullState.spawn that createMissionTravel builds for the corp port
// set, then the corp cleanup port the journey calls.
//
// It is RED on 2441c4f88: the old adopt writes ownerID on the spawn-result wrapper
// and returns it truthy, so flight.entityIDs/materialized stay unset, the counter
// stays 0 and cleanup has nothing to remove.
//
// The spawn -> duplicate-spawn attempt -> cleanup sequence runs TWICE: no duplicate
// hull set, cleanup removes exactly the spawned entities, the counter is exact.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { createMissionTravel } = require("../src/space/npc/ambientTraffic/livingMissionTravel");

const MEMBER = { characterID: 140000005, corporationID: 98000001, allianceID: 0,
  homeSystemID: 30000142, homeStationID: 60003760, careerRole: "miner", hullTypeID: 17480 };
const HOME = MEMBER.homeSystemID;
const ANCHOR = { itemID: MEMBER.homeStationID, kind: "station",
  position: { x: 0, y: 0, z: 0 }, radius: 0 };

function fixture() {
  const rows = new Map([[MEMBER.characterID, { characterID: MEMBER.characterID, flight: null }]]);
  const scene = { dynamicEntities: new Map(), staticEntities: [], getCurrentSimTimeMs: () => 1000 };
  const live = new Map();   // itemID -> entity the fake native service "spawned"
  let nextItemID = 900000;
  const service = {
    spawnNativeNpcEntityInSystem(systemID, options) {
      const entity = { itemID: nextItemID++, typeID: MEMBER.hullTypeID,
        position: { x: live.size * 1000, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, radius: 5 };
      live.set(entity.itemID, entity);
      scene.dynamicEntities.set(entity.itemID, entity);
      return { success: true, data: { entity } };
    },
  };
  function ownerPorts() {
    return {
      worldData: { getStaticSceneForSystem: () => [], getStationByID: () => ({}), getStargatesForSystem: () => [] },
      getSceneAnchor: () => null,
      getSpaceRuntime: () => ({ scenes: new Map([[HOME, scene]]) }),
      getGate: () => null,
      getJourneyPath: (source, target) => [source, target],
      validateJourneyPath: () => true,
      marketTopology: { getShortestPath: (source, target) => [source, target] },
      dangerMap: () => ({ blockedCount: () => 0, isBlocked: () => false }),
      observed: () => false,
      pinned: () => false,
      getLiveEntities: () => [],
      getFlightActors: () => [],
      capture() {}, detachRoaming() {}, sync() {}, mark() {}, schedule() {},
      nativeNpcService: service,
      // The corp port set must NEVER route a corp hull through the LU cleanup.
      cleanup: () => { throw new Error("LU cleanup called for a corp flight"); },
      cleanupEntity: entityID => {
        live.delete(entityID);
        scene.dynamicEntities.delete(entityID);
      },
    };
  }
  const flights = createCorpFlights({
    ownerPorts: ownerPorts(),
    createTravel: createMissionTravel,
    getMember: id => (Number(id) === MEMBER.characterID ? MEMBER : null),
    readRow: id => rows.get(Number(id)) || null,
    saveRow: row => { rows.set(Number(row.characterID), row); return { success: true }; },
    getRoute: () => null,
    identity: {
      fittedShipOf: member => ({ shipTypeID: member.hullTypeID, modules: [], skills: null }),
    },
    now: () => 1000,
  });
  return { flights, scene, live };
}

test("RV-87-2: real hull-state spawn/adopt/cleanup run TWICE - entityIDs, no duplicate, counter exact", () => {
  const fx = fixture();
  const flights = fx.flights;
  flights.ensure(MEMBER, 1000);
  const mover = flights.get(MEMBER.characterID);
  mover.role = "miner";
  mover.currentSystemID = HOME;
  mover.phase = "mission_holding";
  mover.missionJourney = { status: "arrived", stage: "holding", casualties: [], hulls: {}, systemIDs: [HOME] };
  const travel = flights._testing.travel();
  const runtime = { scenes: new Map([[HOME, fx.scene]]) };

  for (let run = 1; run <= 2; run += 1) {
    // The REAL hull state spawn (livingMissionHullState.spawn) -> corp canMaterialize/adopt.
    assert.equal(travel.hulls.spawn(runtime, mover, ANCHOR), true, `run ${run}: real spawn adopted`);
    assert.equal(mover.materialized, true, `run ${run}: materialized written (the journey's spawn guard)`);
    assert.equal(mover.entityIDs.length, 1, `run ${run}: entityIDs written`);
    assert.equal(mover.leadEntityID, mover.entityIDs[0], `run ${run}: leadEntityID written`);
    assert.equal(fx.live.size, 1, `run ${run}: one live hull`);
    assert.equal(flights.status().corpHulls.total, 1, `run ${run}: counter counts the hull once`);
    // The observed holding loop asks again on the next due tick; the mover is
    // materialized, so adopt refuses and the hull state destroys the second set.
    assert.equal(travel.hulls.spawn(runtime, mover, ANCHOR), false, `run ${run}: duplicate spawn refused`);
    assert.equal(mover.entityIDs.length, 1, `run ${run}: entityIDs unchanged`);
    assert.equal(fx.live.size, 1, `run ${run}: the refused set was cleaned, no duplicate hull`);
    assert.equal(flights.status().corpHulls.total, 1, `run ${run}: counter not double-counted`);
    // The journey calls cleanup(flight) with ONE argument (livingMissionJourney.js:319);
    // flights._testing.hulls.cleanup is that port (the corp hull set wins the spread).
    assert.equal(flights._testing.hulls.cleanup(mover), true, `run ${run}: cleanup ran`);
    assert.equal(mover.materialized, false, `run ${run}: materialized cleared`);
    assert.deepEqual(mover.entityIDs, [], `run ${run}: entityIDs cleared`);
    assert.equal(fx.live.size, 0, `run ${run}: the spawned hull was destroyed`);
    assert.equal(flights.status().corpHulls.total, 0, `run ${run}: counter exact after cleanup`);
  }
  flights.stop();
});
