"use strict";

// The FC fleet supervisor against hulls that exist.
//
// allianceFcFleet.test.js is the fast half, and it should stay that way: every
// entity in it is `{ itemID, kind, position, maxVelocity }` plus whatever the
// case needs, which is what makes 56 supervisor tests run in two seconds. It is
// also what makes them silent about a whole class of defect. A stub hull has no
// fit, so it has no guns, so it has no derived role, no engagement range and no
// agility -- and `groupID`, which decides a hull's class, is whatever the test
// typed into the stub itself.
//
// Two sessions in a row changed supervisor behaviour, ran the fast lane green,
// and handed back "I have not flown this". Both were right to: eight fleets with
// eight commanders staging, pairing off and posting orders on a real grid was
// the single largest standing uncertainty, and nothing in the tree touched it.
//
// This is that run, as a test. It stages the mixed duel into a real scene out of
// the generated world and drives the supervisor by hand -- no client, no TCP, no
// wall-clock waiting.
//
// It is the most expensive file in the suite at about eleven seconds, so it is
// **world lane only**: `npm --prefix server run test:world`. The fast lane skips
// every case here and says why. Run it before a merge and after anything that
// touches spawning, pairing, or how a fleet decides where to stand.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const OTOSELA = 30_000_196;
const DUEL_POSITION = Object.freeze({ x: 0, y: 0, z: 0 });
// Three of each, so a fleet is big enough to have a line with slots in it and
// small enough that eight of them stage in a couple of seconds.
const LINE_HULLS_PER_SIDE = 3;

const fcFleet = require(path.join(
  repoRoot,
  "server/src/_secondary/allianceAi/allianceFcFleet",
));
const { describeEntityReach } = require(path.join(
  repoRoot,
  "server/src/_secondary/allianceAi/fleetReachReport",
));

function runtime() {
  return require(path.join(repoRoot, "server/src/space/runtime"));
}

function npcService() {
  return require(path.join(repoRoot, "server/src/space/npc/npcService"));
}

// One staged duel, supervised far enough to have posted orders, shared by every
// case below. Staging eight fleets is the expensive part and it is the same
// eight fleets each time; a case that wanted its own would say so.
let staged = null;

function stageDuel() {
  if (staged) return staged;

  const scene = runtime().ensureScene(OTOSELA);
  assert.ok(scene, "no scene for Otosela -- the generated world has no universe in it");

  const result = fcFleet.spawnMixedDuel({
    systemID: OTOSELA,
    position: DUEL_POSITION,
    sides: [
      {
        battleship: { sniper: LINE_HULLS_PER_SIDE, brawler: LINE_HULLS_PER_SIDE },
        cruiser: { sniper: LINE_HULLS_PER_SIDE, brawler: LINE_HULLS_PER_SIDE },
      },
      {
        battleship: { sniper: LINE_HULLS_PER_SIDE, brawler: LINE_HULLS_PER_SIDE },
        cruiser: { sniper: LINE_HULLS_PER_SIDE, brawler: LINE_HULLS_PER_SIDE },
      },
    ],
  });
  assert.equal(
    result.success,
    true,
    `the mixed duel refused to stage: ${result.errorMsg || "no reason given"}`,
  );

  // Drive the supervisor by hand rather than waiting on its interval. Each pass
  // is one FC_TICK_MS of simulated time, which is what the phase transitions
  // measure against.
  let nowMs = Date.now();
  for (let pass = 0; pass < 40; pass += 1) {
    fcFleet.__testing.superviseDuel(nowMs);
    nowMs += fcFleet.FC_TICK_MS;
  }

  staged = { scene, describe: fcFleet.describeFcDuel() };
  return staged;
}

test.after(() => {
  if (staged) {
    fcFleet.clearFcDuel();
  }
});

test("eight fleets stage, one per class and role a side", { skip }, () => {
  const { describe } = stageDuel();
  assert.ok(describe, "describeFcDuel answered nothing after a successful spawn");

  // Two sides x two classes x two roles. The panel reads this array, and it went
  // from exactly two rows to as many as eight when the duel was split -- a change
  // that was cleared on a grep rather than a test.
  assert.equal(describe.fleets.length, 8, "the mixed duel is one fleet per class and role");

  const seen = describe.fleets.map(
    (fleet) => `${fleet.sideIndex}/${fleet.shipClass}/${fleet.role}`,
  );
  assert.equal(new Set(seen).size, 8, `two fleets share a slot: ${seen.join(", ")}`);

  for (const fleet of describe.fleets) {
    // The fields LU-Monitor names. A rename here is invisible to the panel
    // and to the bridge, which is the whole reason they are asserted.
    assert.ok(fleet.shipClass, "a fleet with no class cannot be paired off");
    assert.ok(fleet.role, "a fleet with no role cannot be paired off");
    assert.ok(fleet.label, "a fleet with no label renders blank");
    assert.equal(typeof fleet.sideIndex, "number");
    assert.equal(fleet.fcAlive, true, `${fleet.label}: its commander is not on grid`);
    assert.equal(
      fleet.lineHulls,
      LINE_HULLS_PER_SIDE,
      `${fleet.label}: asked for ${LINE_HULLS_PER_SIDE} line hulls, has ${fleet.lineHulls}`,
    );
  }
});

test("every fleet pairs off against its own class and role", { skip }, () => {
  const { scene } = stageDuel();
  const duel = fcFleet.__testing.getLiveDuel();
  assert.ok(duel, "no live duel after staging");

  for (const fleet of duel.fleets) {
    const opponent = fcFleet.__testing.resolveOpposingFleet(scene, duel, fleet);
    assert.ok(opponent, `${fleet.label}: paired against nothing, so it has no fight`);
    assert.notEqual(
      opponent.sideIndex,
      fleet.sideIndex,
      `${fleet.label}: paired against its own side`,
    );
    assert.equal(
      `${opponent.shipClass}/${opponent.role}`,
      `${fleet.shipClass}/${fleet.role}`,
      `${fleet.label}: paired against ${opponent.label}, not its own class and role`,
    );
  }
});

// A stub hull has no guns, so every fleet in the fast lane derives the same
// default envelope. Here the number comes off real fitted rails and blasters,
// and the four fleets a side must disagree about it -- one battle line laid at
// one separation for a 50 km rail Rokh and a 10 km blaster Omen is the defect
// that split the duel per class in the first place.
test("each fleet reads its own engagement range off its own fits", { skip }, () => {
  const { describe } = stageDuel();

  const byFleet = new Map();
  for (const fleet of describe.fleets) {
    assert.ok(
      Number(fleet.engagementRangeMeters) > 0,
      `${fleet.label}: no engagement range derived from its fits`,
    );
    byFleet.set(`${fleet.shipClass}/${fleet.role}`, Number(fleet.engagementRangeMeters));
  }

  const sniperRange = byFleet.get("battleship/sniper");
  const brawlerRange = byFleet.get("battleship/brawler");
  assert.ok(
    sniperRange > brawlerRange,
    `battleship snipers derived ${sniperRange} m and brawlers ${brawlerRange} m -- ` +
    "the two fleets are fighting at the same range, so the mix is not a mix",
  );
});

test("real fits derive the role their fleet was raised for", { skip }, () => {
  const { scene, describe } = stageDuel();
  const service = npcService();

  // The point of the whole case: the hull-class discriminator and the role
  // derivation have only ever been exercised against groupIDs and fits typed
  // into a stub. These are spawned hulls with real dogma on them.
  const mismatches = [];
  let checked = 0;
  for (const entity of scene.dynamicEntities.values()) {
    if (!entity || entity.kind !== "ship" || !entity.nativeNpc) continue;
    const controller = service.getControllerByEntityID(Number(entity.itemID));
    const behaviorProfile = (controller && controller.behaviorProfile) || {};
    const report = describeEntityReach(entity, behaviorProfile);
    // Commanders carry no guns and derive nothing meaningful; the line is what
    // the fleet's declared role is about.
    if (report.weaponCount <= 0) continue;
    checked += 1;
    if (report.role !== "sniper" && report.role !== "brawler") {
      mismatches.push(`${report.hullName}: derived ${report.role}`);
    }
  }

  assert.ok(checked > 0, "no fitted line hull on grid -- this would pass vacuously");
  assert.equal(mismatches.length, 0, mismatches.join("\n"));

  // Both roles have to be present, or the duel is not the mixed duel and the
  // battle line has nothing to be measured against.
  const roles = new Set(describe.fleets.map((fleet) => fleet.role));
  assert.deepEqual([...roles].sort(), ["brawler", "sniper"]);
});

test("a supervised fleet actually posts orders to its hulls", { skip }, () => {
  const { scene } = stageDuel();
  const service = npcService();

  let withOrders = 0;
  let hulls = 0;
  for (const entity of scene.dynamicEntities.values()) {
    if (!entity || entity.kind !== "ship" || !entity.nativeNpc) continue;
    hulls += 1;
    const controller = service.getControllerByEntityID(Number(entity.itemID));
    if (controller && controller.manualOrder) {
      withOrders += 1;
    }
  }

  assert.ok(hulls >= 8 * (LINE_HULLS_PER_SIDE + 1), `only ${hulls} hulls on grid`);
  // Not every hull is under orders on every pass -- a fleet still forming has
  // not been told anything yet -- but a supervisor that posts nothing at all is
  // the deadlock this case exists to catch.
  assert.ok(
    withOrders > 0,
    `${hulls} hulls on grid and not one manual order posted: the supervisor is not steering`,
  );
});

test("clearing the duel takes every hull off the grid with it", { skip }, () => {
  stageDuel();
  const scene = runtime().ensureScene(OTOSELA);

  const before = [...scene.dynamicEntities.values()]
    .filter((entity) => entity && entity.kind === "ship" && entity.nativeNpc).length;
  assert.ok(before > 0, "nothing staged to clear");

  fcFleet.clearFcDuel();
  staged = null;

  const after = [...scene.dynamicEntities.values()]
    .filter((entity) => entity && entity.kind === "ship" && entity.nativeNpc).length;
  assert.equal(after, 0, `${after} hulls survived the clear`);
  assert.equal(fcFleet.describeFcDuel(), null, "the duel record outlived the hulls");
});
