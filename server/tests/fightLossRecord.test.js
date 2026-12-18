"use strict";

// The fight loss record.
//
// The 2026-08-27 live duel shed 86 hulls off the grid and the log could not say
// whether one ship had been killed: the native-NPC combat destruction path logs
// nothing at any level, and the only destruction lines in the file were POC
// fleets being despawned while printing `reason=combat`, because "combat" was the
// fallback string for a caller that named no reason.
//
// This is the ledger those two lines come from. It is pure by design -- it is
// handed already-resolved combatants rather than reaching into a scene or the NPC
// registry -- so what the record says can be asserted without a world, a tick or
// a fight.
//
// What has to hold:
//
//   a loss names victim, killer and both sides, and the running tally
//   a loss with no killer is counted, not dropped, and says so
//   two sides on one grid are tallied separately and cross-attributed
//   two grids are two fights, never one
//   a fight closes once when it goes quiet, and only once
//   a loss the caller could not resolve produces no line at all

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const fightLossRecord = require(path.join(
  repoRoot,
  "server/src/space/combat/fightLossRecord",
));

const SCENE = "solar-system:30000197";
const OTHER_SCENE = "solar-system:30000142";
const AMARR = "mixed_amarr";
const CALDARI = "mixed_caldari";

function hull(id, side, name = "Apocalypse") {
  return { id, name, side };
}

// A ledger with a short quiet window, so a test never waits on wall clock.
function ledgerWithQuietMs(quietMs = 1_000) {
  return fightLossRecord.createFightLossLedger({ quietMs });
}

// ---------------------------------------------------------------------------
// One loss
// ---------------------------------------------------------------------------

test("a loss names the victim, the killer and both sides", () => {
  const ledger = ledgerWithQuietMs();
  const line = ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 1_000,
    victim: hull(980_050_000_200, AMARR, "Apocalypse"),
    attacker: hull(980_050_000_260, CALDARI, "Rokh"),
    lethalDamage: 1_234.6,
  });

  assert.match(line, /^\[FightLoss\] kill /);
  assert.match(line, new RegExp(`scene=${SCENE}`));
  assert.match(line, /victim=980050000200 type="Apocalypse" side=mixed_amarr/);
  assert.match(line, /killer=980050000260 killerType="Rokh" killerSide=mixed_caldari/);
  // Rounded, because a log line does not want six decimal places of damage.
  assert.match(line, /lethalDamage=1235/);
  assert.match(line, /fightLosses=1/);
});

test("the running tally counts up within one fight", () => {
  const ledger = ledgerWithQuietMs();
  for (let index = 0; index < 3; index += 1) {
    const line = ledger.noteLoss({
      sceneKey: SCENE,
      nowMs: 1_000 + index,
      victim: hull(980_050_000_200 + index, AMARR),
      attacker: hull(980_050_000_260, CALDARI, "Rokh"),
    });
    assert.match(line, new RegExp(`fightLosses=${index + 1}`));
  }
});

test("a loss with no killer is recorded as unattributed rather than dropped", () => {
  const ledger = ledgerWithQuietMs();
  const line = ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 1_000,
    victim: hull(980_050_000_200, AMARR),
    attacker: null,
  });

  assert.match(line, /killer=none killerType="unknown" killerSide=unknown/);
  assert.match(
    ledger.describeFight(SCENE, { nowMs: 1_000 }),
    /losses=1 unattributed=1/,
  );
});

test("a victim the caller could not resolve produces no line", () => {
  const ledger = ledgerWithQuietMs();
  assert.equal(ledger.noteLoss({ sceneKey: SCENE, nowMs: 1, victim: null }), null);
  // An entity with no usable ID is the same case: a line naming victim=0 is
  // worse than no line, because it looks like a record and is not one.
  assert.equal(
    ledger.noteLoss({ sceneKey: SCENE, nowMs: 1, victim: hull(0, AMARR) }),
    null,
  );
  assert.equal(
    ledger.noteLoss({ sceneKey: "", nowMs: 1, victim: hull(1, AMARR) }),
    null,
  );
  assert.equal(ledger.openFightCount(), 0);
});

test("a combatant with no side is tallied as unknown, not as an empty side", () => {
  const ledger = ledgerWithQuietMs();
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 1_000,
    victim: { id: 5, name: "Rifter", side: "" },
    attacker: { id: 6, name: "Rifter", side: null },
  });
  const summary = ledger.describeFight(SCENE, { nowMs: 1_000 });
  assert.match(summary, /unknown lost 1 \(to unknown 1\)/);
});

// ---------------------------------------------------------------------------
// The fight summary
// ---------------------------------------------------------------------------

test("the summary says who lost how many and to whom", () => {
  const ledger = ledgerWithQuietMs();
  // Caldari kill three Amarr; Amarr kill one Caldari.
  for (let index = 0; index < 3; index += 1) {
    ledger.noteLoss({
      sceneKey: SCENE,
      nowMs: 1_000 + index,
      victim: hull(200 + index, AMARR),
      attacker: hull(260, CALDARI, "Rokh"),
    });
  }
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 4_000,
    victim: hull(261, CALDARI, "Rokh"),
    attacker: hull(203, AMARR),
  });

  const summary = ledger.describeFight(SCENE, { nowMs: 4_000 });
  assert.match(summary, /^\[FightLoss\] fight /);
  assert.match(summary, new RegExp(`scene=${SCENE}`));
  assert.match(summary, /losses=4 unattributed=0/);
  // Heaviest loser first, so the losing side is the first thing read.
  assert.match(summary, /mixed_amarr lost 3 \(to mixed_caldari 3\)/);
  assert.match(summary, /mixed_caldari lost 1 \(to mixed_amarr 1\)/);
  assert.ok(
    summary.indexOf("mixed_amarr lost 3") < summary.indexOf("mixed_caldari lost 1"),
  );
  // Fight duration is measured from the first loss, not from the spawn: the
  // ledger never sees a spawn.
  assert.match(summary, /ran=3s/);
});

test("a side that lost hulls to two different sides names both", () => {
  const ledger = ledgerWithQuietMs();
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 1_000,
    victim: hull(200, AMARR),
    attacker: hull(260, CALDARI),
  });
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 1_100,
    victim: hull(201, AMARR),
    attacker: null,
  });

  const summary = ledger.describeFight(SCENE, { nowMs: 1_100 });
  assert.match(summary, /mixed_amarr lost 2 \(to mixed_caldari 1, unknown 1\)/);
  assert.match(summary, /unattributed=1/);
});

test("a fight nothing died in has no record to describe", () => {
  const ledger = ledgerWithQuietMs();
  assert.equal(ledger.describeFight(SCENE, { nowMs: 1_000 }), null);
});

// ---------------------------------------------------------------------------
// Two wars on one grid
//
// A fight is keyed by scene, so a duel and whatever else is shooting in the
// same system land in one record. The summary counts the engagements it can
// see in who-shot-whom and gives each its own total, so the headline number
// stops implying that everything on the grid was one battle.
// ---------------------------------------------------------------------------

function killAll(ledger, count, victimSide, killerSide, firstID) {
  for (let index = 0; index < count; index += 1) {
    ledger.noteLoss({
      sceneKey: SCENE,
      nowMs: 1_000 + firstID + index,
      victim: hull(firstID + index, victimSide),
      attacker: hull(firstID + 500, killerSide),
    });
  }
}

test("two sides shooting each other are one engagement, printed as it always was", () => {
  const ledger = ledgerWithQuietMs();
  killAll(ledger, 3, AMARR, CALDARI, 200);
  killAll(ledger, 1, CALDARI, AMARR, 300);

  const summary = ledger.describeFight(SCENE, { nowMs: 4_000 });
  assert.match(summary, /engagements=1/);
  // One engagement carries no per-engagement total: it would only repeat
  // `losses=`, and the line is read by eye.
  assert.ok(!summary.includes("||"));
  assert.ok(!summary.includes("lost) "));
  assert.match(summary, /mixed_amarr lost 3 \(to mixed_caldari 3\)/);
});

test("hulls on neither side of the duel are counted as their own engagement", () => {
  // The 2026-08-27 15:00 run: a 49-hull duel, and seven uemon_directorate
  // Megathrons dying to kaalakiota_compact Rokhs that nobody staged.
  const ledger = ledgerWithQuietMs();
  killAll(ledger, 25, AMARR, CALDARI, 200);
  killAll(ledger, 24, CALDARI, AMARR, 300);
  killAll(ledger, 7, "uemon_directorate", "kaalakiota_compact", 400);

  const summary = ledger.describeFight(SCENE, { nowMs: 9_000 });
  assert.match(summary, /losses=56 unattributed=0 engagements=2/);
  // Each engagement leads with its own total, and the duel comes first because
  // it is the bigger one.
  assert.match(summary, /\(49 lost\) mixed_amarr lost 25/);
  assert.match(summary, /\(7 lost\) uemon_directorate lost 7 \(to kaalakiota_compact 7\)/);
  assert.ok(
    summary.indexOf("(49 lost)") < summary.indexOf("(7 lost)"),
    "the biggest engagement is read first",
  );
  // `||` separates engagements where `|` separates sides inside one.
  assert.equal(summary.split(" || ").length, 2);
});

test("a kill with no killer does not merge two unrelated engagements", () => {
  // `unknown` is the side of a victim whose killer could not be named. Letting
  // it act as an edge would join every separate war on the grid through the one
  // kill that lost its attacker.
  const ledger = ledgerWithQuietMs();
  killAll(ledger, 2, AMARR, CALDARI, 200);
  killAll(ledger, 2, "uemon_directorate", "kaalakiota_compact", 400);
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 5_000,
    victim: hull(210, AMARR),
    attacker: null,
  });
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 5_100,
    victim: hull(410, "uemon_directorate"),
    attacker: null,
  });

  const summary = ledger.describeFight(SCENE, { nowMs: 5_100 });
  assert.match(summary, /engagements=2/);
  assert.match(summary, /unattributed=2/);
});

test("two sides shooting one that has lost nothing are one engagement", () => {
  // The pure killer never appears in the breakdown -- it lost nothing to print.
  // It is still a node, or the two fleets ganging up on it would read as two
  // separate wars that happen to share a victim.
  const ledger = ledgerWithQuietMs();
  killAll(ledger, 3, AMARR, "third_party", 200);
  killAll(ledger, 2, "uemon_directorate", "third_party", 400);

  const summary = ledger.describeFight(SCENE, { nowMs: 6_000 });
  assert.match(summary, /losses=5 unattributed=0 engagements=1/);
  assert.ok(!summary.includes("third_party lost"));
});

// ---------------------------------------------------------------------------
// Two grids are two fights
// ---------------------------------------------------------------------------

test("losses on different grids are tallied as separate fights", () => {
  const ledger = ledgerWithQuietMs();
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 1_000,
    victim: hull(200, AMARR),
    attacker: hull(260, CALDARI),
  });
  ledger.noteLoss({
    sceneKey: OTHER_SCENE,
    nowMs: 1_000,
    victim: hull(300, CALDARI),
    attacker: hull(360, AMARR),
  });

  assert.equal(ledger.openFightCount(), 2);
  assert.match(ledger.describeFight(SCENE, { nowMs: 1_000 }), /losses=1/);
  assert.match(ledger.describeFight(OTHER_SCENE, { nowMs: 1_000 }), /losses=1/);
});

// ---------------------------------------------------------------------------
// Closing the record
// ---------------------------------------------------------------------------

test("a fight closes once it has been quiet for the quiet window, and only once", () => {
  const ledger = ledgerWithQuietMs(1_000);
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 10_000,
    victim: hull(200, AMARR),
    attacker: hull(260, CALDARI),
  });

  // Still shooting: nothing to close.
  assert.deepEqual(ledger.flushQuiet(10_500), []);
  assert.equal(ledger.openFightCount(), 1);

  const lines = ledger.flushQuiet(11_000);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[FightLoss\] fight /);
  assert.match(lines[0], /losses=1/);

  // Closed means gone: a second sweep does not re-report the same fight, which
  // is what would make the summary once per sweep instead of once per fight.
  assert.deepEqual(ledger.flushQuiet(20_000), []);
  assert.equal(ledger.openFightCount(), 0);
  assert.equal(ledger.describeFight(SCENE, { nowMs: 20_000 }), null);
});

test("a loss inside the quiet window keeps the fight open", () => {
  const ledger = ledgerWithQuietMs(1_000);
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 10_000,
    victim: hull(200, AMARR),
    attacker: hull(260, CALDARI),
  });
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 10_900,
    victim: hull(201, AMARR),
    attacker: hull(260, CALDARI),
  });

  assert.deepEqual(ledger.flushQuiet(11_100), []);
  const lines = ledger.flushQuiet(11_900);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /losses=2/);
  assert.match(lines[0], /ran=1s/);
});

test("only the quiet grid closes when two fights are open", () => {
  const ledger = ledgerWithQuietMs(1_000);
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 10_000,
    victim: hull(200, AMARR),
    attacker: hull(260, CALDARI),
  });
  ledger.noteLoss({
    sceneKey: OTHER_SCENE,
    nowMs: 10_800,
    victim: hull(300, CALDARI),
    attacker: hull(360, AMARR),
  });

  const lines = ledger.flushQuiet(11_200);
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`scene=${SCENE}`));
  assert.equal(ledger.openFightCount(), 1);
});

// ---------------------------------------------------------------------------
// The fight that was still being fought when the server stopped
// ---------------------------------------------------------------------------
//
// The 2026-08-27 15:07 duel: 56 kills, every one of them naming both sides, and
// SIGINT twelve seconds after the last. The fight never went quiet, so it never
// closed, and the run that finally proved the record works produced no summary
// to read it off.

test("closeAll closes a fight that never went quiet, and says the server stopped it", () => {
  const ledger = ledgerWithQuietMs(30_000);
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 10_000,
    victim: hull(200, AMARR),
    attacker: hull(260, CALDARI),
  });
  // Two seconds later, nowhere near quiet.
  assert.deepEqual(ledger.flushQuiet(12_000), []);

  const lines = ledger.closeAll(12_000);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /closedBy=shutdown/);
  assert.match(lines[0], /losses=1/);
  // Duration runs to the shutdown, not to the last loss: the shooting did not
  // stop, the server did.
  assert.match(lines[0], /ran=2s/);
  assert.equal(ledger.openFightCount(), 0);
});

test("a fight that closes normally says so, and a peek at an open one says it is open", () => {
  const ledger = ledgerWithQuietMs(1_000);
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 10_000,
    victim: hull(200, AMARR),
    attacker: hull(260, CALDARI),
  });
  assert.match(ledger.describeFight(SCENE, { nowMs: 10_000 }), /closedBy=open/);
  assert.match(ledger.flushQuiet(11_500)[0], /closedBy=quiet/);
});

test("closeAll closes every open grid, not just one", () => {
  const ledger = ledgerWithQuietMs(30_000);
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 10_000,
    victim: hull(200, AMARR),
    attacker: hull(260, CALDARI),
  });
  ledger.noteLoss({
    sceneKey: OTHER_SCENE,
    nowMs: 10_000,
    victim: hull(300, CALDARI),
    attacker: hull(360, AMARR),
  });
  assert.equal(ledger.closeAll(11_000).length, 2);
  assert.equal(ledger.openFightCount(), 0);
});

test("nothing open means nothing printed on the way out", () => {
  const ledger = ledgerWithQuietMs();
  assert.deepEqual(ledger.closeAll(1_000), []);
});

// The singleton watches the shutdown signals only while a fight is open, so
// requiring this module never installs a handler on its own.
test("the shutdown watch is armed by a loss and dropped with the sweep", () => {
  const testing = fightLossRecord._testing;
  const before = process.listenerCount("SIGINT");
  try {
    assert.equal(testing.shutdownHandlers.size, 0);
    fightLossRecord.recordCombatLoss({
      sceneKey: SCENE,
      victim: hull(200, AMARR),
      attacker: hull(260, CALDARI),
    });
    assert.ok(testing.shutdownHandlers.size > 0);
    assert.equal(process.listenerCount("SIGINT"), before + 1);
  } finally {
    testing.stopSweepTimer();
    testing.ledger.reset();
  }
  assert.equal(testing.shutdownHandlers.size, 0);
  assert.equal(process.listenerCount("SIGINT"), before);
});

test("reset drops every open fight", () => {
  const ledger = ledgerWithQuietMs();
  ledger.noteLoss({
    sceneKey: SCENE,
    nowMs: 1_000,
    victim: hull(200, AMARR),
    attacker: hull(260, CALDARI),
  });
  ledger.reset();
  assert.equal(ledger.openFightCount(), 0);
});

// ---------------------------------------------------------------------------
// The duration format, which is the one thing a reader parses by eye
// ---------------------------------------------------------------------------

test("durations read as a human would write them", () => {
  assert.equal(fightLossRecord.formatDuration(0), "0s");
  assert.equal(fightLossRecord.formatDuration(999), "1s");
  assert.equal(fightLossRecord.formatDuration(59_000), "59s");
  assert.equal(fightLossRecord.formatDuration(60_000), "1m0s");
  assert.equal(fightLossRecord.formatDuration(432_000), "7m12s");
  // A negative span is a clock going backwards, not a negative fight.
  assert.equal(fightLossRecord.formatDuration(-5_000), "0s");
});

// ---------------------------------------------------------------------------
// The singleton the runtime calls
// ---------------------------------------------------------------------------

test("recordCombatLoss never throws, whatever it is handed", () => {
  const testing = fightLossRecord._testing;
  try {
    assert.equal(fightLossRecord.recordCombatLoss({}), false);
    assert.equal(fightLossRecord.recordCombatLoss({ sceneKey: SCENE }), false);
    assert.equal(
      fightLossRecord.recordCombatLoss({
        sceneKey: SCENE,
        victim: hull(200, AMARR),
        attacker: hull(260, CALDARI),
      }),
      true,
    );
  } finally {
    // The singleton arms an unref'd sweep timer on its first loss. Left running,
    // it would report this test's fake fight into a later test's output.
    testing.stopSweepTimer();
    testing.ledger.reset();
  }
});

// ---------------------------------------------------------------------------
// How the runtime names a combatant
// ---------------------------------------------------------------------------
//
// The ledger is only as good as the sides it is handed, and the side comes from
// `describeFightCombatant` in space/runtime.js. Requiring runtime.js constructs
// the world, so this is the world lane; the ledger's own cases above are not.

test("the runtime names a combatant and picks its side", { skip: !process.env.EVEJS_TEST_WORLD }, () => {
  const path2 = require("path");
  const runtime = require(path2.join(repoRoot, "server/src/space/runtime"));
  const describe = runtime.describeFightCombatant;

  assert.equal(describe(null), null);
  assert.equal(describe({ itemID: 0 }), null);

  // A pilot is their own side: two players on one grid are not a fleet as far
  // as this record is concerned.
  assert.deepEqual(
    describe({ itemID: 5, session: { characterID: 140000005, characterName: "Clogs" } }),
    { id: 5, name: "Clogs", side: "char:140000005" },
  );

  // An NPC with no controller has no team and no profile to fall back on.
  const loose = describe({ itemID: 6, typeID: 0, itemName: "Loose Hull" });
  assert.equal(loose.id, 6);
  assert.equal(loose.name, "Loose Hull");
  assert.equal(loose.side, fightLossRecord.UNKNOWN_SIDE);
});
