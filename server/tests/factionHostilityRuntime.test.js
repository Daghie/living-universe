"use strict";

// Per-player faction hostility: the aggression timer, the standings floor, and
// the one test that separates a resident from a simulated pilot.
//
// The module keeps its state in two module-level Maps and takes `nowMs` on
// every public read, so `_reset()` plus a hand-held clock drives all of it
// without a world. The two collaborators it does reach for are stood in for at
// the seam each already has: `sessionRegistry` takes a registered object, and
// `standingRuntime.getCharacterEffectiveStanding` is swapped on the module
// object the runtime already holds a reference to.
//
// `isHostile()` sits on the NPC targeting hot path, which is why the standings
// half is cached at all; the cache cases below are about a stale answer being
// bounded rather than about speed.

// `standingRuntime` opens the game store at require time, so this file takes
// the scratch store even though not one case below reads a row out of it.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));
const sessionRegistry = require(path.join(repoRoot, "server/src/services/chat/sessionRegistry"));
const standingRuntime = require(path.join(repoRoot, "server/src/services/character/standingRuntime"));
const hostility = require(path.join(
  repoRoot,
  "server/src/services/character/factionHostilityRuntime",
));

const T0 = 1_700_000_000_000;
const MINUTE = 60_000;
const CHARACTER = 90_000_001;
const OTHER_CHARACTER = 90_000_002;
const FACTION = 500_003;
const OTHER_FACTION = 500_004;

function withConfig(overrides, body) {
  const previous = new Map();
  for (const key of Object.keys(overrides)) {
    previous.set(key, Object.prototype.hasOwnProperty.call(config, key)
      ? config[key]
      : undefined);
    config[key] = overrides[key];
  }
  try {
    return body();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete config[key];
      else config[key] = value;
    }
  }
}

// The runtime holds the standings module itself, not the function, so
// replacing the property is enough and no require cache surgery is needed.
function withStanding(readStanding, body) {
  const original = standingRuntime.getCharacterEffectiveStanding;
  standingRuntime.getCharacterEffectiveStanding = readStanding;
  try {
    return body();
  } finally {
    standingRuntime.getCharacterEffectiveStanding = original;
  }
}

// A live session is what makes a characterID a resident. `isLiveSession` wants
// a socket that is not destroyed; nothing else about the session is read here.
function withSession(characterID, body) {
  const session = { characterID, socket: { destroyed: false } };
  sessionRegistry.register(session);
  try {
    return body(session);
  } finally {
    sessionRegistry.unregister(session);
  }
}

function reset() {
  hostility._reset();
}

test("the gate answers before the timer or the standings read", () => {
  reset();
  withConfig({ livingHostilityEnabled: false }, () => {
    assert.equal(hostility.isEnabled(), false);
    assert.equal(hostility.markHostile(CHARACTER, FACTION, T0), null);
    assert.equal(hostility.isHostile(CHARACTER, FACTION, T0), false);
  });
  // ...and nothing was recorded while it was off.
  assert.equal(hostility.getMetrics().activeTimers, 0);
});

test("attacking declares hostility instantly and for the configured window", () => {
  reset();
  withConfig({ livingHostilityMinutes: 15 }, () => {
    const declared = hostility.markHostile(CHARACTER, FACTION, T0);
    assert.equal(declared.refreshed, false);
    assert.equal(declared.hostileUntilMs, T0 + 15 * MINUTE);

    assert.equal(hostility.isHostile(CHARACTER, FACTION, T0), true);
    assert.equal(hostility.isHostile(CHARACTER, FACTION, T0 + 14 * MINUTE), true);
  });
});

test("a repeat attack refreshes rather than declaring twice", () => {
  reset();
  withConfig({ livingHostilityMinutes: 15 }, () => {
    hostility.markHostile(CHARACTER, FACTION, T0);
    const again = hostility.markHostile(CHARACTER, FACTION, T0 + 5 * MINUTE);
    assert.equal(again.refreshed, true);
    assert.equal(again.hostileUntilMs, T0 + 20 * MINUTE);

    const metrics = hostility.getMetrics();
    assert.equal(metrics.declarations, 1);
    assert.equal(metrics.refreshes, 1);
  });
});

test("attacking after the window closed is a new declaration", () => {
  reset();
  withConfig({ livingHostilityMinutes: 15 }, () => {
    hostility.markHostile(CHARACTER, FACTION, T0);
    const afterExpiry = hostility.markHostile(CHARACTER, FACTION, T0 + 20 * MINUTE);
    assert.equal(afterExpiry.refreshed, false);
    assert.equal(hostility.getMetrics().declarations, 2);
  });
});

test("hostility is per character and per faction, not global", () => {
  reset();
  withStanding(() => ({ standing: 0 }), () => {
    hostility.markHostile(CHARACTER, FACTION, T0);
    assert.equal(hostility.isHostile(CHARACTER, FACTION, T0), true);
    assert.equal(hostility.isHostile(CHARACTER, OTHER_FACTION, T0), false);
    assert.equal(hostility.isHostile(OTHER_CHARACTER, FACTION, T0), false);
  });
});

test("an id that is not a positive integer is nobody", () => {
  reset();
  for (const bad of [0, -1, null, undefined, "", "abc", Number.NaN]) {
    assert.equal(hostility.markHostile(bad, FACTION, T0), null, `markHostile(${String(bad)})`);
    assert.equal(hostility.markHostile(CHARACTER, bad, T0), null, `faction ${String(bad)}`);
    assert.equal(hostility.isHostile(bad, FACTION, T0), false, `isHostile(${String(bad)})`);
  }
});

test("the window is clamped to a minute however short the config says", () => {
  // A zero or negative window would make the whole aggression half a no-op the
  // instant it was written, which is not something an operator can ask for.
  withConfig({ livingHostilityMinutes: 0 }, () => {
    assert.equal(hostility.getHostilityWindowMs(), MINUTE);
  });
  withConfig({ livingHostilityMinutes: -30 }, () => {
    assert.equal(hostility.getHostilityWindowMs(), MINUTE);
  });
  withConfig({ livingHostilityMinutes: "nonsense" }, () => {
    assert.equal(hostility.getHostilityWindowMs(), 15 * MINUTE);
  });
  withConfig({ livingHostilityMinutes: 45 }, () => {
    assert.equal(hostility.getHostilityWindowMs(), 45 * MINUTE);
  });
});

test("the standing floor is clamped to the standings range", () => {
  withConfig({ livingHostilityStandingFloor: -50 }, () => {
    assert.equal(hostility.getStandingFloor(), -10);
  });
  // A positive floor would make every neutral faction shoot-on-sight, so the
  // clamp stops at zero.
  withConfig({ livingHostilityStandingFloor: 7 }, () => {
    assert.equal(hostility.getStandingFloor(), 0);
  });
  withConfig({ livingHostilityStandingFloor: "nonsense" }, () => {
    assert.equal(hostility.getStandingFloor(), -5);
  });
});

test("a standing below the floor is hostile with no attack at all", () => {
  reset();
  withConfig({ livingHostilityStandingFloor: -5 }, () => {
    withStanding(() => ({ standing: -6 }), () => {
      assert.equal(hostility.isHostile(CHARACTER, FACTION, T0), true);
    });
    reset();
    // Exactly at the floor is not below it.
    withStanding(() => ({ standing: -5 }), () => {
      assert.equal(hostility.isHostile(CHARACTER, FACTION, T0), false);
    });
  });
});

test("a standings read that throws is neutral, never a broken targeting pass", () => {
  reset();
  withStanding(() => { throw new Error("gameStore is having a day"); }, () => {
    assert.equal(hostility.isHostile(CHARACTER, FACTION, T0), false);
  });
});

test("the standings read is cached, and the cache is bounded", () => {
  reset();
  let reads = 0;
  withConfig({ livingHostilityStandingFloor: -5 }, () => {
    withStanding(() => {
      reads += 1;
      return { standing: 0 };
    }, () => {
      hostility.isHostile(CHARACTER, FACTION, T0);
      hostility.isHostile(CHARACTER, FACTION, T0 + 1_000);
      hostility.isHostile(CHARACTER, FACTION, T0 + 20_000);
      assert.equal(reads, 1, "inside the TTL the standings record is read once");

      // The TTL is 30 s plus up to 15 s of per-key spread, so 45 s is past the
      // longest any key can hold.
      hostility.isHostile(CHARACTER, FACTION, T0 + 46_000);
      assert.equal(reads, 2);
    });
  });
});

test("invalidating the cache makes the next read fresh", () => {
  // The standing-gain path calls this after repairing a standing; without it a
  // repaired player stays shoot-on-sight for up to another 45 seconds.
  reset();
  let standing = -6;
  withConfig({ livingHostilityStandingFloor: -5 }, () => {
    withStanding(() => ({ standing }), () => {
      assert.equal(hostility.isHostile(CHARACTER, FACTION, T0), true);
      standing = 0;
      assert.equal(hostility.isHostile(CHARACTER, FACTION, T0 + 1_000), true, "still cached");
      hostility._invalidateStandingCache(CHARACTER, FACTION);
      assert.equal(hostility.isHostile(CHARACTER, FACTION, T0 + 1_000), false);
    });
  });
});

test("the aggression timer wins over a standing that is fine", () => {
  reset();
  withStanding(() => ({ standing: 10 }), () => {
    hostility.markHostile(CHARACTER, FACTION, T0);
    assert.equal(hostility.isHostile(CHARACTER, FACTION, T0), true);
  });
});

test("only a character holding a live session counts as a player", () => {
  reset();
  assert.equal(hostility.isActivePlayerCharacterID(CHARACTER), false);
  withSession(CHARACTER, () => {
    assert.equal(hostility.isActivePlayerCharacterID(CHARACTER), true);
    // A simulated pilot reuses the character-ID shape and never holds a
    // session, which is the whole point of this test.
    assert.equal(hostility.isActivePlayerCharacterID(OTHER_CHARACTER), false);
  });
  assert.equal(hostility.isActivePlayerCharacterID(CHARACTER), false, "session gone");
  assert.equal(hostility.isActivePlayerCharacterID(0), false);
});

test("a piloted ship is its session's character", () => {
  reset();
  assert.equal(
    hostility.resolveAttackerPlayerCharacterID({ session: { characterID: CHARACTER } }),
    CHARACTER,
  );
  assert.equal(hostility.resolveAttackerPlayerCharacterID(null), 0);
  assert.equal(hostility.resolveAttackerPlayerCharacterID({}), 0);
});

test("a drone or fighter resolves to its owner, but only a real one", () => {
  reset();
  withSession(CHARACTER, () => {
    assert.equal(
      hostility.resolveAttackerPlayerCharacterID({ kind: "drone", ownerID: CHARACTER }),
      CHARACTER,
    );
    // The controller wins over the owner: a drone handed to a fleet member
    // credits the pilot flying it.
    assert.equal(
      hostility.resolveAttackerPlayerCharacterID({
        kind: "fighter",
        controllerOwnerID: CHARACTER,
        ownerID: OTHER_CHARACTER,
      }),
      CHARACTER,
    );
    // An NPC drone carries a simulated pilot's ID, which holds no session.
    assert.equal(
      hostility.resolveAttackerPlayerCharacterID({ kind: "drone", ownerID: OTHER_CHARACTER }),
      0,
    );
    // Anything that is not a drone or a fighter and carries no session is not
    // a player, whoever owns it -- an NPC ship included.
    assert.equal(
      hostility.resolveAttackerPlayerCharacterID({ kind: "ship", ownerID: CHARACTER }),
      0,
    );
  });
});

test("expired timers are swept, and the sweep does not run more than once a minute", () => {
  reset();
  withConfig({ livingHostilityMinutes: 15 }, () => {
    hostility.markHostile(CHARACTER, FACTION, T0);
    hostility.markHostile(CHARACTER, OTHER_FACTION, T0);
    assert.equal(hostility.getMetrics().activeTimers, 2);

    // Both windows are long closed; the first call past the sweep interval
    // clears them rather than leaving the Map to grow across a long uptime.
    hostility.markHostile(OTHER_CHARACTER, FACTION, T0 + 30 * MINUTE);
    assert.equal(hostility.getMetrics().activeTimers, 1);
  });
});

test("the timer view lists live factions longest-remaining first", () => {
  reset();
  withConfig({ livingHostilityMinutes: 15 }, () => {
    hostility.markHostile(CHARACTER, FACTION, T0);
    hostility.markHostile(CHARACTER, OTHER_FACTION, T0 + 5 * MINUTE);

    const timers = hostility.getHostileFactionTimers(CHARACTER, T0 + 6 * MINUTE);
    assert.deepEqual(timers.map((entry) => entry.factionID), [OTHER_FACTION, FACTION]);
    assert.equal(timers[0].remainingMs, 14 * MINUTE);

    // Past the first window, only the refreshed one is still listed.
    const later = hostility.getHostileFactionTimers(CHARACTER, T0 + 16 * MINUTE);
    assert.deepEqual(later.map((entry) => entry.factionID), [OTHER_FACTION]);
    assert.deepEqual(hostility.getHostileFactionTimers(0, T0), []);
  });
});
