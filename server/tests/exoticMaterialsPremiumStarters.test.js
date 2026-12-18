"use strict";
// #262 X8, owner decision 4 Oct 2026: NEW WORLDS ONLY, some elite pilots
// start in premium hulls, within each faction's 10% cap. Elites come from the
// existing skill-tier ranking; starters fly existing authored doctrines. The
// runtime applies this only to a fresh install (no saved population, no
// ledger genesis). No reference data needed: doctrines are injected.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const starters = require("../src/_secondary/exoticMaterials/premiumStarters");
const populationPasses = require("../src/space/npc/ambientTraffic/livingUniversePopulationPasses");

const PREMIUM = new Set([11993, 17715]);
const CERBERUS = 11993, CARACAL = 621;

// A faction roster of `size` pilots: `premium` already premium, `elites`
// top-tier pilots in an ordinary hull, the rest ordinary.
function roster(factionID, size, { premium = 0, elites = 0, prefix = `f${factionID}` } = {}) {
  const actors = [];
  for (let n = 0; n < size; n += 1) {
    actors.push({ actorID: `${prefix}_${String(n).padStart(4, "0")}`, factionID,
      shipTypeID: n < premium ? CERBERUS : CARACAL,
      skillTier: n >= premium && n < premium + elites ? "specialist" : "experienced" });
  }
  return actors;
}
const plan = (actors, overrides = {}) => starters.planPremiumStarters({ actors, premiumIDs: PREMIUM,
  factionOf: actor => actor.factionID, isElite: actor => actor.skillTier === "specialist",
  optionsFor: () => ({ doctrineID: "cerberus_specialist", shipTypeID: CERBERUS }), seed: "world-1", ...overrides });

test("elites fill only the room under each faction's 10% cap", () => {
  const actors = [...roster(1, 100, { premium: 7, elites: 10 }), ...roster(2, 100, { premium: 10, elites: 10 }),
    ...roster(3, 100, { premium: 12, elites: 10 }), ...roster(4, 9, { elites: 9 })];
  const result = plan(actors);
  const byFaction = Object.fromEntries(result.factions.map(row => [row.factionID, row]));
  assert.deepEqual([byFaction[1].cap, byFaction[1].premiumBefore, byFaction[1].added], [10, 7, 3]);
  assert.equal(byFaction[2].added, 0, "a faction at its cap gets no starters");
  assert.equal(byFaction[3].added, 0, "a faction above its cap gets none either");
  assert.deepEqual([byFaction[4].cap, byFaction[4].added], [0, 0], "nine pilots allow no premium hull");
  assert.equal(result.moves.length, 3);
  for (const move of result.moves) {
    const actor = actors.find(row => row.actorID === move.actorID);
    assert.equal(actor.skillTier, "specialist", "only elites start premium");
    assert.equal(move.factionID, 1);
  }
  // Every faction ends within its cap.
  for (const row of result.factions) assert.ok(row.premiumBefore + row.added <= Math.max(row.cap, row.premiumBefore));
});

test("the choice is stable for a seed and skips pilots that cannot or should not move", () => {
  const actors = roster(1, 100, { premium: 5, elites: 20 });
  const first = plan(actors).moves.map(move => move.actorID);
  assert.deepEqual(plan(actors).moves.map(move => move.actorID), first, "a replan picks the same pilots");
  assert.deepEqual(plan([...actors].reverse()).moves.map(move => move.actorID).sort(), [...first].sort(),
    "independent of roster order");
  assert.equal(first.length, 5);
  // Ineligible pilots (issued hulls, fallbacks, scouts) and pilots with no
  // premium doctrine to fly are passed over for the next elite.
  const blocked = new Set(first.slice(0, 2));
  const next = plan(actors, { eligible: actor => !blocked.has(actor.actorID),
    optionsFor: actor => actor.actorID === first[2] ? null : { doctrineID: "x", shipTypeID: CERBERUS } });
  assert.equal(next.moves.length, 5);
  assert.ok(next.moves.every(move => !blocked.has(move.actorID) && move.actorID !== first[2]));
  // An offered doctrine that is not a premium hull is never a starter.
  assert.equal(plan(actors, { optionsFor: () => ({ doctrineID: "caracal", shipTypeID: CARACAL }) }).moves.length, 0);
  // Retired pilots and pilots of no faction neither count nor move.
  const retired = roster(5, 100, { elites: 100 }).map(actor => ({ ...actor, retiredAtMs: 1 }));
  assert.equal(plan(retired).moves.length, 0);
  assert.equal(plan(roster(0, 100, { elites: 100 })).moves.length, 0);
});

test("the population pass puts elites in an authored premium doctrine of their own role and heritage", t => {
  // The fallback index is a reference-data build; these synthetic packages declare none.
  t.mock.method(require("../src/space/npc/governance/doctrineFallbacks"), "resolveFallbackDoctrineID", () => null);
  const doctrines = [
    { doctrineID: "police_caldari_specialist_cerberus", role: "police", heritage: "caldari", subprofile: "heavy_response",
      skillTier: "specialist", shipTypeID: CERBERUS, pilotSkills: [{ typeID: 3339, level: 5 }], droneBay: [] },
    { doctrineID: "police_caldari_specialist_caracal", role: "police", heritage: "caldari", subprofile: "anti_pirate_response",
      skillTier: "specialist", shipTypeID: CARACAL, pilotSkills: [], droneBay: [] },
    { doctrineID: "police_amarr_specialist_premium", role: "police", heritage: "amarr", subprofile: "anti_pirate_response",
      skillTier: "specialist", shipTypeID: 12003, pilotSkills: [], droneBay: [] },
    { doctrineID: "police_caldari_fallback_cerberus", role: "police", heritage: "caldari", packageRole: "Pirate Fallback",
      skillTier: "entry", shipTypeID: CERBERUS, pilotSkills: [], droneBay: [] },
  ];
  const passes = populationPasses.createPopulationPasses({ resolveProfileID: id => `profile_${id}`, log: { info() {} },
    getPackageDoctrines: () => doctrines });
  const actors = {};
  for (let n = 0; n < 100; n += 1) {
    const actorID = `a${String(n).padStart(3, "0")}`;
    actors[actorID] = { actorID, role: n < 50 ? "police" : "hauler", raceID: 1, corporationID: 1, factionID: 500001,
      doctrineID: "start", profileID: "start", shipTypeID: CARACAL, skillTier: n % 10 === 0 ? "specialist" : "competent",
      pilotSkills: [], droneBay: [], equipmentBand: "standard", fallbackDoctrineID: null, fallbackTripsRemaining: 0 };
  }
  actors.a010.stockDrawn = true; // an issued hull never moves
  const state = { actors, flights: {} };
  const before = JSON.stringify(actors.a001);
  const result = passes.applyPremiumStarters(state, { premiumIDs: new Set([CERBERUS, 12003]), factionOf: actor => actor.factionID,
    seed: "world-1" });
  // Police elites: a000, a020, a030, a040 (a010 holds an issued hull); haulers have no ladder packages.
  assert.deepEqual(result.moves.map(move => move.actorID).sort(), ["a000", "a020", "a030", "a040"]);
  assert.equal(result.factions[0].cap, 10);
  for (const actorID of ["a000", "a020", "a030", "a040"]) {
    const actor = actors[actorID];
    assert.equal(actor.doctrineID, "police_caldari_specialist_cerberus", "Caldari heritage, not the Amarr premium package");
    assert.equal(actor.shipTypeID, CERBERUS);
    assert.equal(actor.profileID, "profile_police_caldari_specialist_cerberus");
    assert.deepEqual(actor.pilotSkills, [{ typeID: 3339, level: 5 }], "skills come with the authored fit");
    assert.equal(actor.premiumStarter, true);
  }
  assert.equal(actors.a010.shipTypeID, CARACAL);
  assert.equal(actors.a050.shipTypeID, CARACAL, "a hauler elite keeps its hull");
  assert.equal(JSON.stringify(actors.a001), before, "non-elite pilots are untouched");
});

test("the runtime applies premium starters only to a fresh install", () => {
  // Source-level guard: the only call sits in the new-population branch and is
  // gated on the saved-world guard's fresh-install verdict.
  const source = require("node:fs").readFileSync(require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime"), "utf8");
  const calls = source.split("applyNewWorldPremiumStarters(runtimeState)");
  assert.equal(calls.length, 2, "exactly one call site");
  assert.match(calls[0].slice(-400), /startup\.worldGuard\?\.reason === "fresh-install"/);
  // scout gap (1 Nov 2026): genesis also passes scoutRevision on a fresh install only.
  // L15: the plan is built as steps (buildPopulationPlan.steps) and driven to the slice deadline; same arguments, same gates.
  assert.match(calls[0].slice(-2400), /buildPopulationPlan\.steps\(target, nowMs, \{\s*loreFleetRevision: startup\.worldGuard\?\.reason === "fresh-install" \? 1 : undefined,\s*scoutRevision: startup\.worldGuard\?\.reason === "fresh-install" \? 1 : undefined,\s*(?:\/\/[^\n]*\s*)?soloPilotPercent: startup\.worldGuard\?\.reason === "fresh-install"\s*\? Number\(config\.livingUniverseSoloPilotPercent\) \|\| undefined : undefined,\s*\}\)/);
  // The solo share (livingUniverseSoloPilotPercent) is likewise read on a fresh install only.
  assert.match(source, /startup\.worldGuard = savedWorldGuard\.assertWorldMayBeBuilt\(/);
  const guard = require("../src/space/npc/ambientTraffic/livingSavedWorldGuard");
  assert.equal(guard.assertWorldMayBeBuilt({ persisted: { actors: {}, flights: {} }, ledgerHasHistory: () => false }).reason,
    "fresh-install");
  assert.notEqual(guard.assertWorldMayBeBuilt({ persisted: { actors: { a: {} }, flights: { f: {} } } }).reason,
    "fresh-install", "a saved world is never a fresh install");
  assert.equal(guard.assertWorldMayBeBuilt({ persisted: { actors: {}, flights: {} }, ledgerHasHistory: () => true,
    env: { [guard.REBUILD_ENV]: "1" } }).reason, "operator-authorized-rebuild", "a rebuild beside a ledger is not new");
});
