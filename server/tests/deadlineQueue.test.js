"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  DeadlineQueue,
} = require(path.join(__dirname, "../src/space/liveEvents/deadlineQueue"));

// The deadline queue is the scheduler under every live event: a binary heap
// with an index map beside it, so a key can be re-scheduled or cancelled
// without a linear scan. The index map is the part that rots silently, so most
// of what follows pokes at it.
//
// The module requires nothing at all - not fs, not the store, not
// space/runtime.js - so it runs in the five-second lane with no preamble.

function drain(queue, nowMs = Number.MAX_SAFE_INTEGER) {
  const popped = [];
  for (;;) {
    const entry = queue.popDue(nowMs);
    if (!entry) {
      return popped;
    }
    popped.push(entry);
  }
}

test("a key lookup observes the actual indexed deadline without changing the queue", () => {
  const queue = new DeadlineQueue();
  queue.schedule("later", 200); queue.schedule("first", 100); queue.schedule("parked", Infinity);
  assert.equal(queue.get("missing"), null);
  const entry = queue.get(" later ");
  assert.deepEqual(entry, { key: "later", dueAtMs: 200, payload: null });
  entry.key = "changed"; entry.dueAtMs = 0;
  assert.equal(queue.size, 3); assert.equal(queue.peek().key, "first");
  queue.schedule("later", 50);
  assert.equal(queue.get("later").dueAtMs, 50);
  assert.equal(queue.popDue(50).key, "later"); assert.equal(queue.get("later"), null);
  assert.equal(queue.get("parked").dueAtMs, Infinity);
  queue.remove("parked"); assert.equal(queue.get("parked"), null);
  queue.clear(); assert.equal(queue.get("first"), null);
});

test("a fresh queue is empty and peeking into it yields null rather than throwing", () => {
  const queue = new DeadlineQueue();
  assert.equal(queue.size, 0);
  assert.equal(queue.peek(), null);
  assert.equal(queue.popDue(1000), null);
});

test("a diagnostic due walk prunes future subtrees without copying or mutating the queue", () => {
  const queue = new DeadlineQueue(), found = [];
  queue.schedule("first", 50); queue.schedule("now", 100); queue.schedule("old", 0);
  for (let i = 0; i < 11_000; i++) queue.schedule(`future:${i}`, 1_000_000 + i);
  queue.schedule("parked", Infinity);
  let reads = 0;
  queue._heap = new Proxy(queue._heap, { get(target, key, receiver) {
    if (/^\d+$/.test(String(key))) reads++;
    return Reflect.get(target, key, receiver);
  } });
  queue.forEachDue(100, (key, dueAtMs) => found.push([key, dueAtMs]));
  assert.deepEqual(found.sort(), [["first", 50], ["now", 100], ["old", 0]]);
  assert.ok(reads <= 7, `only due nodes and their boundary children are read, got ${reads}`);
  assert.equal(queue.size, 11_004);
  assert.deepEqual(drain(queue, 100).map(entry => entry.key), ["old", "first", "now"]);
  assert.equal(queue.size, 11_001);
  queue.forEachDue(100, () => assert.fail("no due entries after draining"));
  queue.schedule("future:0", 90); queue.remove("future:1");
  const moved = [];
  queue.forEachDue(100, key => moved.push(key));
  assert.deepEqual(moved, ["future:0"]);
  queue.clear(); queue.forEachDue(100, () => assert.fail("no entries after clearing"));
});

test("entries come back in deadline order regardless of the order they went in", () => {
  const queue = new DeadlineQueue();
  queue.schedule("third", 300);
  queue.schedule("first", 100);
  queue.schedule("second", 200);

  assert.equal(queue.size, 3);
  assert.deepEqual(
    drain(queue).map((entry) => entry.key),
    ["first", "second", "third"],
  );
  assert.equal(queue.size, 0);
});

test("two entries due at the same millisecond are ordered by key, so ticks stay deterministic", () => {
  // Nothing else in the system pins this down. Without the localeCompare
  // tie-break the pop order would follow heap layout, and two runs of the same
  // save would fire the same two events in different orders.
  const queue = new DeadlineQueue();
  queue.schedule("zulu", 500);
  queue.schedule("alpha", 500);
  queue.schedule("mike", 500);

  assert.deepEqual(
    drain(queue).map((entry) => entry.key),
    ["alpha", "mike", "zulu"],
  );
});

test("the tie-break holds whichever order the equal keys were scheduled in", () => {
  const forwards = new DeadlineQueue();
  forwards.schedule("alpha", 500);
  forwards.schedule("zulu", 500);

  const backwards = new DeadlineQueue();
  backwards.schedule("zulu", 500);
  backwards.schedule("alpha", 500);

  assert.equal(forwards.peek().key, "alpha");
  assert.equal(backwards.peek().key, "alpha");
});

test("re-scheduling a key that is already queued moves it instead of duplicating it", () => {
  const queue = new DeadlineQueue();
  queue.schedule("a", 100);
  queue.schedule("b", 75);
  queue.schedule("a", 50);

  assert.equal(queue.size, 2);
  assert.equal(queue.peek().key, "a");
  assert.equal(queue.peek().dueAtMs, 50);
});

test("pushing a key later in time sinks it, so the queue does not keep a stale deadline at the head", () => {
  // This is the bubble-down half of the update path; the earlier test only
  // exercises bubble-up.
  const queue = new DeadlineQueue();
  queue.schedule("a", 50);
  queue.schedule("b", 100);
  queue.schedule("c", 150);
  queue.schedule("a", 200);

  assert.equal(queue.size, 3);
  assert.equal(queue.peek().key, "b");
  assert.deepEqual(
    drain(queue).map((entry) => [entry.key, entry.dueAtMs]),
    [["b", 100], ["c", 150], ["a", 200]],
  );
});

test("re-scheduling replaces the payload as well as the deadline", () => {
  const queue = new DeadlineQueue();
  queue.schedule("a", 100, { stage: "first" });
  const updated = queue.schedule("a", 100, { stage: "second" });

  assert.deepEqual(updated.payload, { stage: "second" });
  assert.deepEqual(queue.peek().payload, { stage: "second" });
});

test("popping before the head is due returns null and leaves the queue untouched", () => {
  const queue = new DeadlineQueue();
  queue.schedule("a", 100, { payload: true });
  queue.schedule("b", 200);

  assert.equal(queue.popDue(99), null);
  assert.equal(queue.size, 2);
  assert.equal(queue.peek().key, "a");
});

test("an entry due exactly now is due, not one tick early", () => {
  const queue = new DeadlineQueue();
  queue.schedule("a", 100);

  const popped = queue.popDue(100);
  assert.equal(popped.key, "a");
  assert.equal(queue.size, 0);
});

test("popping with a nonsense now treats the clock as zero rather than firing everything", () => {
  const queue = new DeadlineQueue();
  queue.schedule("a", 1);
  queue.schedule("b", 0);

  assert.equal(queue.popDue(undefined).key, "b");
  assert.equal(queue.popDue(Number.NaN), null);
  assert.equal(queue.size, 1);
});

test("removing a key reports whether there was anything to remove", () => {
  const queue = new DeadlineQueue();
  queue.schedule("a", 100);

  assert.equal(queue.remove("a"), true);
  assert.equal(queue.remove("a"), false);
  assert.equal(queue.remove("never-scheduled"), false);
  assert.equal(queue.size, 0);
});

test("removing the last heap element leaves the rest of the queue in order", () => {
  const queue = new DeadlineQueue();
  ["a", "b", "c", "d", "e"].forEach((key, index) => {
    queue.schedule(key, (index + 1) * 100);
  });

  // "e" is the largest deadline, which for this insertion order is the final
  // slot of the heap array: the removal path that swaps an element with itself.
  assert.equal(queue.remove("e"), true);
  assert.equal(queue.size, 4);
  assert.deepEqual(
    drain(queue).map((entry) => entry.key),
    ["a", "b", "c", "d"],
  );
});

test("removing an interior element still leaves every remaining deadline in strict ascending order", () => {
  // The interior removal swaps the tail into the hole and then has to both
  // bubble up and bubble down from that index. If the index map is not kept in
  // step, the survivors come out shuffled.
  const keys = ["k00", "k01", "k02", "k03", "k04", "k05", "k06", "k07", "k08"];
  const queue = new DeadlineQueue();
  keys.forEach((key, index) => queue.schedule(key, (index + 1) * 10));

  assert.equal(queue.remove("k03"), true);
  assert.equal(queue.remove("k01"), true);
  assert.equal(queue.size, 7);

  const popped = drain(queue);
  assert.deepEqual(
    popped.map((entry) => entry.key),
    ["k00", "k02", "k04", "k05", "k06", "k07", "k08"],
  );
  for (let index = 1; index < popped.length; index += 1) {
    assert.ok(
      popped[index].dueAtMs > popped[index - 1].dueAtMs,
      `deadline at ${index} did not increase`,
    );
  }
});

test("a key removed and scheduled again is queued once, at its new deadline", () => {
  const queue = new DeadlineQueue();
  queue.schedule("a", 100);
  queue.schedule("b", 200);
  queue.remove("a");
  queue.schedule("a", 300);

  assert.equal(queue.size, 2);
  assert.deepEqual(
    drain(queue).map((entry) => [entry.key, entry.dueAtMs]),
    [["b", 200], ["a", 300]],
  );
});

test("a large randomised churn of schedules and removals always drains in ascending order", () => {
  const queue = new DeadlineQueue();
  const expected = new Map();
  let seed = 1337;
  const nextInt = (bound) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % bound;
  };

  for (let step = 0; step < 400; step += 1) {
    const key = `k${String(nextInt(40)).padStart(2, "0")}`;
    if (nextInt(4) === 0) {
      queue.remove(key);
      expected.delete(key);
    } else {
      const dueAtMs = nextInt(10000);
      queue.schedule(key, dueAtMs);
      expected.set(key, dueAtMs);
    }
  }

  assert.equal(queue.size, expected.size);
  const popped = drain(queue);
  assert.equal(popped.length, expected.size);
  for (let index = 1; index < popped.length; index += 1) {
    assert.ok(
      popped[index].dueAtMs >= popped[index - 1].dueAtMs,
      `deadline at ${index} went backwards`,
    );
  }
  for (const entry of popped) {
    assert.equal(entry.dueAtMs, expected.get(entry.key));
  }
});

test("a blank key is refused, because an unnameable deadline can never be cancelled", () => {
  const queue = new DeadlineQueue();
  assert.throws(() => queue.schedule("", 100), /requires a non-empty key/);
  assert.throws(() => queue.schedule("   ", 100), /requires a non-empty key/);
  assert.throws(() => queue.schedule(null, 100), /requires a non-empty key/);
  assert.equal(queue.size, 0);
});

test("keys are trimmed, so a padded key addresses the same entry", () => {
  const queue = new DeadlineQueue();
  queue.schedule("  a  ", 100);

  assert.equal(queue.peek().key, "a");
  assert.equal(queue.remove(" a "), true);
  assert.equal(queue.size, 0);
});

test("a deadline that is not a finite number clamps to zero rather than poisoning the heap", () => {
  // Infinity is the exception, and has its own tests below: none of these has an
  // obvious "never", so each becomes due-since-the-epoch rather than vanishing.
  const queue = new DeadlineQueue();
  assert.equal(queue.schedule("a", Number.NaN).dueAtMs, 0);
  assert.equal(queue.schedule("b", "soon").dueAtMs, 0);
  assert.equal(queue.schedule("c", -5000).dueAtMs, 0);
  assert.equal(queue.schedule("d", undefined).dueAtMs, 0);
  assert.equal(queue.schedule("e", Number.NEGATIVE_INFINITY).dueAtMs, 0);

  assert.equal(queue.size, 5);
  assert.deepEqual(
    drain(queue, 0).map((entry) => entry.key),
    ["a", "b", "c", "d", "e"],
  );
});

test("an infinite deadline parks the entry, so it never becomes due", () => {
  // This is the whole point of honouring Infinity: `schedule(key, Infinity)` reads
  // as "not until something else happens", and clamping it to 0 gave the caller
  // the exact opposite -- the head of the heap, popped on the next pass.
  const queue = new DeadlineQueue();
  assert.equal(
    queue.schedule("parked", Number.POSITIVE_INFINITY).dueAtMs,
    Number.POSITIVE_INFINITY,
  );

  assert.equal(queue.popDue(0), null);
  assert.equal(queue.popDue(Number.MAX_SAFE_INTEGER), null);
  assert.deepEqual(drain(queue), []);
  assert.equal(queue.size, 1);
  assert.equal(queue.peek().key, "parked");
});

test("a parked entry sorts behind every finite deadline, however large", () => {
  const queue = new DeadlineQueue();
  queue.schedule("parked", Number.POSITIVE_INFINITY);
  queue.schedule("late", Number.MAX_SAFE_INTEGER);
  queue.schedule("soon", 100);

  assert.equal(queue.peek().key, "soon");
  assert.deepEqual(
    drain(queue).map((entry) => entry.key),
    ["soon", "late"],
  );
  assert.equal(queue.size, 1);
  assert.equal(queue.peek().key, "parked");
});

test("two parked entries stay ordered by key rather than poisoning the comparator", () => {
  // Infinity - Infinity is NaN, so the comparator has to reach its key tie-break
  // for two parked entries; a NaN result would leave the heap in arbitrary order.
  const queue = new DeadlineQueue();
  queue.schedule("zulu", Number.POSITIVE_INFINITY);
  queue.schedule("alpha", Number.POSITIVE_INFINITY);
  queue.schedule("mike", Number.POSITIVE_INFINITY);

  assert.equal(queue.peek().key, "alpha");
  assert.equal(queue.size, 3);
  assert.deepEqual(drain(queue), []);
});

test("a parked entry can be un-parked, and re-parking an entry takes it out of the running", () => {
  const queue = new DeadlineQueue();
  queue.schedule("job", Number.POSITIVE_INFINITY);
  queue.schedule("other", 500);

  // Un-park: the whole reason a caller parks anything is to release it later.
  queue.schedule("job", 100);
  assert.equal(queue.size, 2);
  assert.equal(queue.popDue(100).key, "job");

  // Re-park an entry that was due: it must sink out of reach, not stay at the head.
  queue.schedule("other", Number.POSITIVE_INFINITY);
  assert.equal(queue.popDue(Number.MAX_SAFE_INTEGER), null);
  assert.equal(queue.remove("other"), true);
  assert.equal(queue.size, 0);
});

test("peek hands back a copy, so a caller poking at the entry cannot corrupt the heap", () => {
  const queue = new DeadlineQueue();
  queue.schedule("a", 100, { stage: "first" });
  queue.schedule("b", 200);

  const peeked = queue.peek();
  peeked.key = "hijacked";
  peeked.dueAtMs = 999999;

  assert.equal(queue.peek().key, "a");
  assert.equal(queue.peek().dueAtMs, 100);
  assert.equal(queue.remove("a"), true);
});

test("schedule and popDue hand back copies too", () => {
  const queue = new DeadlineQueue();
  const scheduled = queue.schedule("a", 100);
  scheduled.dueAtMs = 5;
  assert.equal(queue.peek().dueAtMs, 100);

  const popped = queue.popDue(100);
  popped.key = "hijacked";
  assert.equal(queue.size, 0);
  assert.equal(queue.peek(), null);
});

test("clear empties the heap and its index map together, so keys can be scheduled afresh", () => {
  const queue = new DeadlineQueue();
  queue.schedule("a", 100);
  queue.schedule("b", 200);
  queue.clear();

  assert.equal(queue.size, 0);
  assert.equal(queue.peek(), null);
  assert.equal(queue.remove("a"), false);

  queue.schedule("a", 300);
  assert.equal(queue.size, 1);
  assert.equal(queue.peek().dueAtMs, 300);
});
