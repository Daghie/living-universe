"use strict";

// fw5 piece D: the progress file of the one-run update. A small JSON file the owner or a kit can
// watch while `update` runs: it names the current step, the phase and the per-step timings so far.
// Rules (design fw5, sec 3 row D):
//   - rewritten ATOMICALLY on every step (temp file + rename, the same writeTextAtomic the state
//     file uses), so a reader never sees a torn write;
//   - advisory only: nothing in the update gates on it, and a write that fails never fails the run;
//   - gone when the run exits (any exit; the update removes it in its finally block). A file that
//     is still there after a run was cut off by a power cut: check its `updatedTs`, then run
//     `status` / `recover`.
// It lives beside the run's state file, under the backup root (never part of any backup).

const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const fullTree = require("./fullTree.js");

const PROGRESS_REL = "_backup/lu-data/.lu-update-progress.json";

function progressPath(root) {
  return path.join(root, PROGRESS_REL);
}

/** write(root, value, { writeText }) — writeText defaults to fullTree.writeTextAtomic (temp + rename). */
function write(root, value, { writeText = fullTree.writeTextAtomic } = {}) {
  writeText(progressPath(root), `${JSON.stringify(value, null, 2)}\n`);
}

/** remove(root) — gone after the run; never throws. */
function remove(root) {
  try {
    fs.rmSync(progressPath(root), { force: true });
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------------------------
// What the player sees of a long run: a line for every step, and a line about every 10 seconds in between.
// Some calls keep this thread busy for up to 20 seconds on a big world, so that a player never waits 30 for a sign of life.

const TELL_EVERY_MS = 10 * 1000;
const sizeText = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`);
const timeText = (ms) => (ms < 90 * 1000 ? `${Math.max(1, Math.round(ms / 1000))} seconds` : `${Math.round(ms / 60000)} minutes`);

/**
 * createTeller({ log, steps }) -> { step(text), rows(done, total), file(path, total), tick(), stop() }
 * A timer prints while the run waits for something; tick() prints from inside work that keeps this thread busy.
 */
function createTeller({ log = () => {}, steps = 0, everyMs = TELL_EVERY_MS } = {}) {
  let count = 0, name = null, began = 0, last = 0, detail = null;
  const say = (text) => { last = Date.now(); log(text); };
  const part = (done, total, text) => {
    const ran = Date.now() - began, share = total > 0 ? Math.min(done / total, 0.99) : 0;
    // The first seconds say little about the rest.
    return share > 0.02 && ran > 5000 ? `${text}, ${Math.floor(share * 100)} %, about ${timeText(ran / share - ran)} left in this step` : text;
  };
  const tick = () => {
    if (!name || Date.now() - last < everyMs) return;
    let more = null;
    try { more = detail && detail(); } catch { /* a copy that is not there yet */ }
    say(`  ${name}: ${more || `working for ${timeText(Date.now() - began)}`}.`);
  };
  const timer = setInterval(tick, Math.max(1, Math.floor(everyMs / 4)));
  timer.unref();
  return {
    step(text) {
      count += 1; name = text; began = Date.now(); detail = null;
      say(steps ? `Step ${count} of ${steps}: ${text} ...` : `${text} ...`);
    },
    rows(done, total = 0) { detail = () => part(done, total, `${done.toLocaleString("en-US")}${total ? ` of ${total.toLocaleString("en-US")}` : ""} rows read`); },
    file(file, total) {
      // The copy comes out somewhat smaller than the original (it has no free pages): it is done when it stops growing.
      let largest = 0, grew = Date.now();
      detail = () => {
        const size = fs.statSync(file).size;
        if (size > largest) { largest = size; grew = Date.now(); }
        const written = size >= total || (size > total / 2 && Date.now() - grew >= everyMs);
        return written ? `the copy is written, checking it (${timeText(Date.now() - grew)} so far)` : `${sizeText(size)} of about ${sizeText(total)} copied`;
      };
    },
    tick,
    pause() { name = null; },
    stop() { clearInterval(timer); name = null; },
  };
}

// ---------------------------------------------------------------------------------------------
// How long a move or a raise of the saved world takes on this computer.

const MB = 1024 ** 2;
// What saved data costs: how often each byte is read from and written to the drive, and how long the processor works on
// 1 MB where it makes a sha256 at HASH_MBPS. From a made-up world (24 Dec 2026): raising 1 GB took 94 s, 4 GB 573 s.
const HASH_MBPS = 1500;
const COST = Object.freeze({
  raise: Object.freeze({ reads: 8, writes: 2, workMsPerMb: 90 }),
  move: Object.freeze({ reads: 14, writes: 4, workMsPerMb: 135 }), // copy, check, place, then raise
});
const BY_MEANING = 5; // a step that rewrites saved rows: compared by meaning, before and after every step

/** Reads pieces from all over the files: { mbps, hashMbps } of this drive and this processor, or null. */
function readSpeed(files, { pieces = 64, piece = MB, maxMs = 5000 } = {}) {
  const buffer = Buffer.allocUnsafe(piece);
  let bytes = 0, readNs = 0n, hashNs = 0n;
  const began = Date.now();
  for (const file of files) {
    const size = fs.statSync(file).size, fd = fs.openSync(file, "r");
    try {
      const count = Math.max(1, Math.min(pieces, Math.floor(size / piece)));
      for (let index = 0; index < count && Date.now() - began < maxMs; index += 1) {
        const at = Math.floor(index * Math.max(0, size - piece) / Math.max(1, count - 1));
        const start = process.hrtime.bigint(), got = fs.readSync(fd, buffer, 0, piece, at), read = process.hrtime.bigint();
        crypto.createHash("sha256").update(buffer.subarray(0, got)).digest();
        bytes += got; readNs += read - start; hashNs += process.hrtime.bigint() - read;
      }
    } finally { fs.closeSync(fd); }
  }
  const speed = (ns) => bytes / MB / (Number(ns || 1n) / 1e9);
  return bytes ? { mbps: speed(readNs), hashMbps: speed(hashNs) } : null;
}

/** Milliseconds for `bytes` of saved data. What is still in memory reads faster than any drive: no more than 500 MB/s counts. */
function timeFor(bytes, speed, { job = "move", exact = true } = {}) {
  const mb = bytes / MB, drive = Math.min(speed.mbps, 500), cost = COST[job];
  return mb * (cost.reads + cost.writes) / drive * 1000 +
    mb * cost.workMsPerMb * (exact ? 1 : BY_MEANING) * Math.max(0.5, HASH_MBPS / speed.hashMbps);
}

/** The line a player reads before the answer is asked. Never fails: without a measurement a slow drive is taken. */
function timeLine({ bytes, files, measure = readSpeed, job, exact }) {
  let speed = null;
  try { speed = measure(files); } catch { /* said below */ }
  const ms = timeFor(bytes, speed || { mbps: 100, hashMbps: HASH_MBPS }, { job, exact });
  const minutes = (value) => Math.max(1, Math.ceil(value / 60000));
  const low = minutes(ms * 0.7), high = Math.max(low + 1, minutes(ms * 2));
  return `Takes about ${low} to ${high} minutes: ${sizeText(bytes)} of saved data, ${speed ? `read at ${Math.round(speed.mbps)} MB a second just now` : "the drive's speed could not be measured"}.`;
}

module.exports = { readSpeed, timeFor, timeLine, PROGRESS_REL, progressPath, write, remove, createTeller, sizeText, timeText, TELL_EVERY_MS };
