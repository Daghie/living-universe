"use strict";

/**
 * The lost-write detector, armed by the fast and world test environments.
 *
 * WHAT IT CATCHES. `gameStore.read` hands back the live cache object, so an
 * owner module's normal shape is "read, mutate in place, write it back". The
 * write is what makes the change durable. Omit it and nothing complains: the
 * process holds the new value for as long as it runs, the disk holds the old
 * one, and the change is simply absent after the next restart. That is a class
 * of bug with no failing test attached to it anywhere.
 *
 * HOW. Fingerprint a table's cached value when it is read. The next time
 * anything reads or flushes that table, take the fingerprint again. If it
 * changed while the table's mutation revision did NOT, then between the two
 * touches somebody edited the cache without going through `write` — because a
 * write always bumps the revision. Name the table and the path the stale
 * fingerprint was taken at, and throw.
 *
 * The revision comparison is what makes this quiet rather than noisy: an owner
 * that mutates in place and *does* write it back bumps the revision, and a
 * legitimate edit is never reported.
 *
 * tests/quiet.env and tests/world.env arm it for the normal test commands.
 * Set EVEJS_GAMESTORE_MUTATION_DETECTOR=0 to disable it for a comparison run;
 * explicit environment values take precedence over those files. Bare node:test
 * invocations without an env file remain opt-in. It refuses to arm outside a
 * node:test process, so a live server never pays for it.
 *
 * COST WHILE ARMED. One JSON serialisation of the value being read, per read.
 * Values that will not serialise (cycles, BigInt) are skipped rather
 * than reported — an unfingerprintable table is out of scope, not a failure.
 *
 * Tracker item 2026-09-04-test-lane-detector-for-in-place-store-mutations.
 */

class LostWriteError extends Error {
  constructor(table, pathArg) {
    super(
      `gameStore table "${table}" changed under path "${pathArg}" with no write in between. ` +
        "Something read the live cache object, edited it in place, and never called " +
        "write() -- so the change is in memory only and will be gone after a restart. " +
        "Write the value back through the owning domain's repository.",
    );
    this.name = "LostWriteError";
    this.table = table;
    this.path = pathArg;
  }
}

const ENV_FLAG = "EVEJS_GAMESTORE_MUTATION_DETECTOR";

// table -> { path, revision, fingerprint, value }
const watches = new Map();
let armed = false;

/** Only a node:test process may arm the detector. */
function canArm() {
  return Boolean(
    process.env.NODE_TEST_CONTEXT ||
      process.env.NODE_TEST_WORKER_ID ||
      process.execArgv.some((arg) => arg === "--test" || arg === "--test=true"),
  );
}

function fingerprint(value) {
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    // Cyclic or BigInt-bearing: not fingerprintable, so not watched.
    return null;
  }
}

function setEnabled(enabled) {
  armed = Boolean(enabled) && canArm();
  watches.clear();
  return armed;
}

function isEnabled() {
  return armed;
}

/**
 * Check the watch on `table` against what the cache holds now, then re-arm it
 * for `pathArg`/`value`. Called from read and from the flush path.
 *
 * `currentRevision` is the table's mutation revision; a change in it means a
 * write happened and any difference is accounted for.
 */
function observe(table, pathArg, value, currentRevision) {
  if (!armed) return;

  const watch = watches.get(table);
  if (watch && watch.revision === currentRevision) {
    const nowFingerprint = fingerprint(watch.value);
    if (nowFingerprint !== null && nowFingerprint !== watch.fingerprint) {
      watches.delete(table);
      throw new LostWriteError(table, watch.path);
    }
  }

  const nextFingerprint = fingerprint(value);
  if (nextFingerprint === null) {
    watches.delete(table);
    return;
  }
  watches.set(table, {
    path: pathArg,
    revision: currentRevision,
    fingerprint: nextFingerprint,
    value,
  });
}

/** Drop the watch on a table — used when the table is reloaded or removed. */
function forget(table) {
  watches.delete(table);
}

// Seeded from the environment so a whole lane can be run with it on:
//   EVEJS_GAMESTORE_MUTATION_DETECTOR=1 npm --prefix server test
// canArm() still gates it, so setting the flag outside node:test does nothing.
setEnabled(process.env[ENV_FLAG] === "1");

module.exports = {
  LostWriteError,
  setEnabled,
  isEnabled,
  observe,
  forget,
  ENV_FLAG,
};
