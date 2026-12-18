"use strict";
require("./helpers/testEnv")();
const actorNumber = require("./helpers/actorNumber");
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// Owner 31 Oct 2026 (PLAN-repair-ship): every police / escort / combat wing holds exactly one
// remote-repair hull; a wing that already has one gets nothing; pirate gangs and raiders are out.
const RACE = { 500001: "remoteShield", 500002: "remoteShield", 500003: "remoteArmor", 500004: "remoteArmor",
  500010: "remoteShield", 500011: "remoteShield", 500012: "remoteArmor", 500019: "remoteArmor", 500020: "remoteArmor" };
const FRIGATE_LOGI = new Set(["Bantam", "Burst", "Inquisitor", "Navitas"]);
const CRUISER_LOGI = new Set(["Osprey", "Scythe", "Augoror", "Exequror"]);
let built = null;
function plan() {
  if (built) return built;
  const root = "../src/space/npc/";
  const lore = require(root + "governance/loreFleetLadder");
  const api = require(root + "ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const state = api.plan.buildPopulationPlan(5000, 1_700_000_000_000, { loreFleetRevision: lore.REVISION });
  const { getTypeEffectRecords } = require("../src/services/fitting/liveFittingState");
  const assistance = require("../src/space/modules/assistanceModuleRuntime");
  const resolveFit = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const families = new Map();
  const familyOf = typeID => {
    if (!families.has(typeID)) {
      const found = getTypeEffectRecords(typeID).map(e => assistance.resolveAssistanceDefinition(e)?.family)
        .find(f => f === "remoteArmor" || f === "remoteShield");
      families.set(typeID, found || null);
    }
    return families.get(typeID);
  };
  const repFamilies = actor => {
    const fit = resolveFit(actor);
    assert.ok(fit, "fit resolves for " + actor.actorID + " " + actor.doctrineID);
    return fit.items.filter(i => i.typeID !== actor.shipTypeID).map(i => familyOf(i.typeID)).filter(Boolean);
  };
  const wings = new Map();
  for (const actor of Object.values(state.actors)) {
    if (!wings.has(actor.flightID)) wings.set(actor.flightID, []);
    wings.get(actor.flightID).push(actor);
  }
  built = { state, lore, wings, repFamilies, resolveFit };
  return built;
}
const inScope = (state, flight, crew) => ["police", "convoy"].includes(flight.family) && flight.pirateRole !== "scout" &&
  crew.every(a => ["police", "escort", "combat"].includes(a.role));

test("every police and escort wing holds exactly one remote-repair hull of its race", { skip }, () => {
  const { state, wings, repFamilies } = plan();
  let checked = 0;
  for (const [flightID, crew] of wings) {
    const flight = state.flights[flightID];
    if (!inScope(state, flight, crew)) continue;
    checked++;
    const reps = crew.filter(a => repFamilies(a).length > 0);
    assert.equal(reps.length, 1, `${flightID} ${flight.family} holds ${reps.length} rep hulls`);
    const family = repFamilies(reps[0])[0];
    assert.equal(family, RACE[flight.homeFactionID], `${flightID} rep type`);
    assert.equal(flight.roleSequence.length, crew.length, "role sequence follows the crew");
  }
  assert.ok(checked >= 700, "census wings checked: " + checked);
});

test("frigate and destroyer wings get a frigate logi, cruiser and larger wings a T1 logi cruiser", { skip }, () => {
  const { state, wings, repFamilies } = plan();
  const hullClass = require("../src/space/npc/ambientTraffic/livingHullClass");
  const names = require("../src/services/inventory/itemTypeRegistry");
  let frigate = 0, cruiser = 0;
  for (const [flightID, crew] of wings) {
    const flight = state.flights[flightID];
    if (!inScope(state, flight, crew)) continue;
    const logi = crew.find(a => actorNumber(a.actorID) > 5000);
    if (!logi) continue;
    const others = crew.filter(a => a !== logi);
    const rank = Math.max(...others.map(a => hullClass.classOf(a.shipTypeID)?.rank ?? 0));
    const hull = names.resolveItemByTypeID(logi.shipTypeID).name;
    if (rank <= 1) { assert.ok(FRIGATE_LOGI.has(hull), `${flightID} frigate wing got ${hull}`); frigate++; }
    else { assert.ok(CRUISER_LOGI.has(hull), `${flightID} cruiser+ wing got ${hull}`); cruiser++; }
  }
  assert.ok(frigate > 0 && cruiser > 0);
});

test("raider, pirate-gang, scout and salvage wings are untouched", { skip }, () => {
  const { state, wings } = plan();
  for (const [flightID, crew] of wings) {
    const flight = state.flights[flightID];
    if (flight.family === "pirate") assert.equal(crew.length, 4, flightID);
    if (flight.family === "salvage") assert.equal(crew.length, 3, flightID);
  }
});

test("the added logistics pilots are lore actors with a resolvable fit and carry no new fields", { skip }, () => {
  const { state, wings, lore, resolveFit } = plan();
  const known = new Set(Object.values(state.actors).filter(a => actorNumber(a.actorID) <= 5000).flatMap(a => Object.keys(a)));
  let added = 0;
  const perFaction = {};
  for (const [flightID, crew] of wings) {
    const flight = state.flights[flightID];
    if (!inScope(state, flight, crew)) continue;
    for (const actor of crew) {
      const doctrine = lore.getDoctrine(actor.doctrineID);
      if (doctrine?.fleetRole !== "logi") continue;
      assert.equal(actor.loreFleetRevision, 1);
      assert.ok(resolveFit(actor), "fit for " + actor.actorID);
      for (const key of Object.keys(actor)) assert.ok(known.has(key), "new saved field " + key);
      added++;
      perFaction[actor.factionID] = (perFaction[actor.factionID] || 0) + 1;
    }
  }
  assert.ok(added >= 700, "logi pilots in scope wings: " + added);
  assert.equal(Object.keys(state.actors).length, 5000 + 683, "5,000 plan + 683 census logistics pilots");
});

test("the population census accepts the grown wings: no malformed formation, the added pilot is no role-sequence break", { skip }, () => {
  const { state } = plan();
  const census = require("../src/space/npc/ambientTraffic/livingPopulationCensus").summarizePopulation({ state, nowMs: 1_700_000_000_000 });
  const find = (o, k, d = 0) => o && typeof o === "object" && d < 6
    ? (k in o ? o[k] : Object.values(o).map(v => find(v, k, d + 1)).find(v => v !== undefined)) : undefined;
  assert.equal(find(census, "malformedCount"), 0, JSON.stringify(find(census, "malformed")?.slice(0, 2)));
});

test("the group profile override takes exactly one entry beyond the group, never two", () => {
  const { createNpcGroupProfiles } = require("../src/_secondary/npcGroupProfiles");
  const resolve = createNpcGroupProfiles({ buildDefinition: id => ({ profile: { profileID: id } }) });
  const group = { success: true, data: { definitions: [{}, {}, {}] } };
  assert.equal(resolve(group, ["a", "b", "c"]).data.definitions.length, 3);
  assert.equal(resolve(group, ["a", "b", "c", "d"]).data.definitions.length, 4);
  assert.equal(resolve(group, ["a", "b", "c", "d", "e"]).errorMsg, "NPC_PROFILE_OVERRIDE_COUNT_MISMATCH");
  assert.equal(resolve(group, ["a", "b"]).errorMsg, "NPC_PROFILE_OVERRIDE_COUNT_MISMATCH");
});

test("the added pilots themselves: one per wing that had no repair hull, logistics subprofile, never the tackler, hull by wing class", { skip }, () => {
  const { state, wings, lore } = plan();
  const hullClass = require("../src/space/npc/ambientTraffic/livingHullClass");
  const addedIn = new Map();
  for (const [flightID, crew] of wings) {
    const added = crew.filter(a => actorNumber(a.actorID) > 5000);
    if (added.length) addedIn.set(flightID, added);
  }
  for (const [flightID, added] of addedIn) {
    const flight = state.flights[flightID], crew = wings.get(flightID);
    assert.equal(added.length, 1, `${flightID} gets exactly one`);
    assert.ok(inScope(state, flight, crew), `${flightID} is a police/escort/combat wing`);
    const [logi] = added, rest = crew.filter(a => a !== logi);
    assert.equal(lore.getDoctrine(logi.doctrineID).fleetRole, "logi");
    assert.equal(logi.loreFleetSubprofile, "escort");
    assert.notEqual(logi.loreFleetRole, "tackler", "never the tackler");
    assert.equal(rest.filter(a => a.loreFleetRole === "tackler").length, 1, "the wing keeps its one tackler");
    assert.ok(rest.every(a => lore.getDoctrine(a.doctrineID)?.fleetRole !== "logi"), "it had no logistics hull before");
    const rank = Math.max(...rest.map(a => hullClass.classOf(a.shipTypeID)?.rank ?? 0));
    assert.equal(logi.skillTier, rank <= 1 ? "entry" : "competent", "tier follows the wing class");
  }
  assert.equal(addedIn.size, 683);
});
