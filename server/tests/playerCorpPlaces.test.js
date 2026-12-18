"use strict";

require("./helpers/testEnv")();

// playerCorporations/places (player structures S1): one lookup for stations and structures.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createPlaces, usable } = require("../src/_secondary/playerCorporations/places");

const STATION = 60003760;
const STRUCTURE = 1030000000001;
const ONLINE = { 1: 1, 3: 1, 5: 2 };

function structure(extra = {}) {
  return {
    structureID: STRUCTURE, typeID: 35826, name: "Acme - Raitaru", ownerCorpID: 98000001, solarSystemID: 30000142,
    constellationID: 20000020, regionID: 10000002, state: 110, destroyedAt: null, unanchoring: false,
    serviceStates: { ...ONLINE }, ...extra,
  };
}

function build(record) {
  return createPlaces({
    worldData: {
      getStationByID: (id) => (id === STATION ? { stationID: STATION, stationName: "Jita IV - Moon 4", solarSystemID: 30000142, regionID: 10000002, regionName: "The Forge" } : null),
      getStructureByID: (id) => (id === STRUCTURE ? record : null),
    },
  });
}

test("a station is a place and keeps eve.js's fields", () => {
  const place = build(structure()).placeByID(STATION);
  assert.equal(place.stationID, STATION);
  assert.equal(place.stationName, "Jita IV - Moon 4");
  assert.equal(place.solarSystemID, 30000142);
  assert.equal(place.regionID, 10000002);
  assert.equal(place.regionName, "The Forge");
  assert.equal(place.isStructure, false);
  assert.equal(usable(place), true);
});

test("a structure is a place with its name, system, owner, state and services", () => {
  const place = build(structure()).placeByID(STRUCTURE);
  assert.equal(place.stationID, STRUCTURE);
  assert.equal(place.stationName, "Acme - Raitaru");
  assert.equal(place.solarSystemID, 30000142);
  assert.equal(place.regionID, 10000002);
  assert.equal(place.isStructure, true);
  assert.equal(place.typeID, 35826);
  assert.equal(place.ownerCorpID, 98000001);
  assert.equal(place.state, 110);
  assert.equal(place.destroyed, false);
  assert.equal(place.services.docking, true);
  assert.equal(place.services.offices, true);
  assert.equal(place.services.market, false);
  assert.equal(usable(place), true);
});

test("an unknown ID, zero and nothing are not places", () => {
  const places = build(structure());
  assert.equal(places.placeByID(12345), null);
  assert.equal(places.placeByID(0), null);
  assert.equal(places.placeByID(undefined), null);
  assert.equal(usable(null), false);
});

test("destroyed, anchoring, unanchored, vulnerable set-up states, unanchoring and offline services are not usable", () => {
  const check = (extra) => usable(build(structure(extra)).placeByID(STRUCTURE));
  assert.equal(check({ destroyedAt: "2026-11-12T00:00:00Z" }), false);
  for (const state of [1, 2, 102, 115, 116]) assert.equal(check({ state }), false, `state ${state}`);
  assert.equal(check({ unanchoring: true }), false);
  assert.equal(check({ serviceStates: { 1: 2, 3: 1 } }), false, "docking offline");
  assert.equal(check({ serviceStates: { 1: 1, 3: 2 } }), false, "offices offline");
  assert.equal(check({ serviceStates: {} }), false);
});

test("a reinforced structure still counts as usable (losing one is S3)", () => {
  for (const state of [101, 110, 111, 112, 113, 114, 118]) {
    assert.equal(usable(build(structure({ state })).placeByID(STRUCTURE)), true, `state ${state}`);
  }
});

test("without getStructureByID only stations are places, as before", () => {
  const places = createPlaces({ worldData: { getStationByID: (id) => (id === STATION ? { stationID: STATION, solarSystemID: 1 } : null) } });
  assert.equal(places.placeByID(STATION).solarSystemID, 1);
  assert.equal(places.placeByID(STRUCTURE), null);
  assert.equal(createPlaces({ worldData: {} }).placeByID(STATION), null);
});

test("a throwing structure lookup is no place, never an error", () => {
  const places = createPlaces({ worldData: { getStationByID: () => null, getStructureByID: () => { throw new Error("boom"); } } });
  assert.equal(places.placeByID(STRUCTURE), null);
});

test("a getStructureByID added to worldData after the lookup was made is used", () => {
  const worldData = { getStationByID: () => null };
  const places = createPlaces({ worldData });
  assert.equal(places.placeByID(STRUCTURE), null);
  worldData.getStructureByID = (id) => (id === STRUCTURE ? { structureID: STRUCTURE, name: "Late", solarSystemID: 7 } : null);
  assert.equal(places.placeByID(STRUCTURE).stationName, "Late");
});
