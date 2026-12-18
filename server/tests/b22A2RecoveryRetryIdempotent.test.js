"use strict";
// b22 A2 follow-up (recovery stuck at phase 'home'): a refused tick-path write leaves the row in
// the store cache and answers pending until the worker acks. The retry must re-fence that SAME
// row, not recompute and rewrite it (a rewrite is a new batch that is pending again, forever).
const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture } = require("./helpers/recoveryRetryFixture");
const clone = value => structuredClone(value);

// One owner pass, then the worker acknowledges what the pass wrote (the event loop turn between ticks).
function passes(f, count, startMs = 0, stepMs = 1000) {
  let used = 0;
  for (; used < count && f.rows.pilots["epoch:p1"]?.phase !== "complete"; used++) {
    f.recovery.tick(startMs + used * stepMs); f.ack();
  }
  return used;
}

test("U1/U4: a pilot whose first write is refused completes within 6 acknowledged passes, exactly once", () => {
  const f = fixture();
  assert.equal(f.recovery.lose(f.pilot, f.context).success, false, "intake sees the refusal");
  f.ack();
  const used = passes(f, 12, 10);
  assert.equal(f.rows.pilots["epoch:p1"].phase, "complete");
  assert.ok(used <= 6, `completed in ${used} passes`);
  assert.equal(f.calls.losses, 1); assert.equal(f.calls.boarded, 1, "one loss booked, one replacement issued");
  assert.deepEqual(f.calls.errors, [], "a busy worker is a wait, never a fault");
});

test("U4: the retry visits re-fence the cached row and never rewrite it while its ack is outstanding", () => {
  const f = fixture();
  f.recovery.lose(f.pilot, f.context);
  const written = f.calls.puts;
  for (let i = 0; i < 5; i++) f.recovery.tick(10 + i * 1000);      // no ack: still pending
  assert.equal(f.calls.puts, written, "no second batch while the first is unacknowledged");
  assert.ok(f.calls.fences >= 1);
  assert.deepEqual(f.calls.errors, []);
  assert.equal(f.rows.pilots["epoch:p1"].phase, "settling", "nothing advanced past the unacknowledged row");
  f.ack();
  const used = passes(f, 12, 10_000);
  assert.equal(f.rows.pilots["epoch:p1"].phase, "complete"); assert.ok(used <= 6);
});

test("U4: a pending wait is retried after 1 s, not 60 s", () => {
  const f = fixture();
  f.recovery.lose(f.pilot, f.context); f.ack(); f.recovery.tick(10); // saves home, pending
  const wrote = f.calls.puts, fences = f.calls.fences;
  f.recovery.tick(10 + 999); assert.equal(f.calls.fences, fences, "not before 1 s");
  f.recovery.tick(10 + 1000); assert.ok(f.calls.fences > fences, "looked again after 1 s");
  assert.equal(f.calls.puts, wrote);
});

test("control: a real save failure still reports and backs off 60 s", t => {
  const f = fixture(), put = f.storage.put;
  let failing = true, attempts = 0;
  t.mock.method(f.storage, "put", (...args) => {
    if (failing) { attempts++; throw Object.assign(Error("I/O error"), { code: "SQLITE_IOERR" }); }
    return put(...args);
  });
  f.recovery.lose(f.pilot, f.context);
  f.recovery.tick(0);
  const settled = attempts;
  f.recovery.tick(59_999); assert.equal(attempts, settled, "not before 60 s");
  f.recovery.tick(60_000); assert.ok(attempts > settled);
  assert.ok(f.calls.errors.length >= 1, "a real failure is reported");
});
