"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  TABLE_NAME,
  SCHEMA_VERSION,
  buildDefaultMeta,
  createStateStore,
} = require(path.join(__dirname, "../src/space/liveEvents/liveEventState"));

// The live-event state store is a thin, deterministic layer over one game-store
// table: allocate IDs, save and archive events, keep a meta record. Its only
// dependency is the repository handed in through options.repo, and
// createTableRepository pulls the real store lazily inside its own factory, so
// injecting a fake here means the database is never touched.
//
// getDefaultStateStore is deliberately never called - it builds a real store.
// Nothing below reaches space/runtime.js, so this runs in the five-second lane.

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Shaped after createMemoryRepository in src/services/xEve/xEveState.js so the
// method names and result envelopes match the real repository contract.
function memoryRepo(seed = {}, overrides = {}) {
  const state = cloneValue(seed) || {};
  const calls = [];
  const split = (pathArg) => String(pathArg || "").split("/").filter(Boolean);

  const repo = {
    calls,
    snapshot() {
      return cloneValue(state);
    },
    read(table, pathArg) {
      calls.push(["read", table, pathArg]);
      if (table !== TABLE_NAME) {
        return { success: false, errorMsg: "TABLE_NOT_FOUND", data: null };
      }
      let current = state;
      for (const segment of split(pathArg)) {
        if (!current || typeof current !== "object" || !(segment in current)) {
          return { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
        }
        current = current[segment];
      }
      return { success: true, data: cloneValue(current) };
    },
    write(table, pathArg, value) {
      calls.push(["write", table, pathArg]);
      if (table !== TABLE_NAME) {
        return { success: false, errorMsg: "TABLE_NOT_FOUND" };
      }
      const segments = split(pathArg);
      let current = state;
      for (let index = 0; index < segments.length - 1; index += 1) {
        const segment = segments[index];
        if (!current[segment] || typeof current[segment] !== "object") {
          current[segment] = {};
        }
        current = current[segment];
      }
      if (segments.length === 0) {
        Object.keys(state).forEach((key) => delete state[key]);
        Object.assign(state, cloneValue(value));
      } else {
        current[segments[segments.length - 1]] = cloneValue(value);
      }
      return { success: true };
    },
    remove(table, pathArg) {
      calls.push(["remove", table, pathArg]);
      if (table !== TABLE_NAME) {
        return { success: false, errorMsg: "TABLE_NOT_FOUND" };
      }
      const segments = split(pathArg);
      let current = state;
      for (let index = 0; index < segments.length - 1; index += 1) {
        current = current && current[segments[index]];
      }
      const key = segments[segments.length - 1];
      if (!current || !Object.prototype.hasOwnProperty.call(current, key)) {
        return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
      }
      delete current[key];
      return { success: true };
    },
    ensureTable() {
      return true;
    },
  };

  return Object.assign(repo, overrides);
}

function store(seed = {}, overrides = {}) {
  const repo = memoryRepo(seed, overrides);
  return { repo, subject: createStateStore({ repo }) };
}

function event(overrides = {}) {
  return { eventID: "live-event-00000001", state: "armed", ...overrides };
}

test("the table name and schema version are exported so callers do not spell them by hand", () => {
  assert.equal(TABLE_NAME, "liveEventRuntime");
  assert.equal(SCHEMA_VERSION, 1);

  const { subject } = store();
  assert.equal(subject.TABLE_NAME, TABLE_NAME);
  assert.equal(subject.SCHEMA_VERSION, SCHEMA_VERSION);
});

test("the default meta record stamps both timestamps from the clock it is handed", () => {
  assert.deepEqual(buildDefaultMeta(1234), {
    schemaVersion: SCHEMA_VERSION,
    nextEventSerial: 1,
    createdAtMs: 1234,
    updatedAtMs: 1234,
  });
});

test("a nonsense or negative clock floors the meta timestamps at zero", () => {
  assert.deepEqual(buildDefaultMeta(-5), {
    schemaVersion: SCHEMA_VERSION,
    nextEventSerial: 1,
    createdAtMs: 0,
    updatedAtMs: 0,
  });
  assert.equal(buildDefaultMeta("later").createdAtMs, 0);
});

test("the built store is frozen, so a caller cannot swap out one of its methods", () => {
  const { subject } = store();
  assert.ok(Object.isFrozen(subject));
});

test("initialising an empty table writes a fresh meta record", () => {
  const { repo, subject } = store();

  const result = subject.ensureInitialized(1000);
  assert.equal(result.success, true);
  assert.deepEqual(result.data, buildDefaultMeta(1000));
  assert.deepEqual(repo.snapshot().meta, buildDefaultMeta(1000));
});

test("initialising over an existing meta keeps its fields but forces the current schema version", () => {
  // Meta is the record a migration would have to trust. Whatever version the
  // save claims, the store reports the version of the code that read it.
  const { repo, subject } = store({
    meta: {
      schemaVersion: 99,
      nextEventSerial: 7,
      createdAtMs: 5,
      updatedAtMs: 6,
      operatorNote: "kept",
    },
  });

  const result = subject.ensureInitialized(9999);
  assert.equal(result.success, true);
  assert.deepEqual(result.data, {
    schemaVersion: SCHEMA_VERSION,
    nextEventSerial: 7,
    createdAtMs: 5,
    updatedAtMs: 6,
    operatorNote: "kept",
  });
  // Reading existing meta does not rewrite it.
  assert.equal(repo.snapshot().meta.schemaVersion, 99);
  assert.deepEqual(repo.calls, [["read", TABLE_NAME, "/meta"]]);
});

test("a meta write that fails is handed straight back to the caller", () => {
  const { subject } = store({}, {
    write() {
      return { success: false, errorMsg: "DISK_FULL" };
    },
  });

  assert.deepEqual(subject.ensureInitialized(1000), { success: false, errorMsg: "DISK_FULL" });
});

test("allocating an event ID produces a zero-padded ID and bumps the serial", () => {
  const { repo, subject } = store();

  const first = subject.allocateEventID(1000);
  assert.deepEqual(first, {
    success: true,
    data: { eventID: "live-event-00000001", serial: 1 },
  });

  const second = subject.allocateEventID(2000);
  assert.deepEqual(second.data, { eventID: "live-event-00000002", serial: 2 });
  assert.equal(repo.snapshot().meta.nextEventSerial, 3);
  assert.equal(repo.snapshot().meta.updatedAtMs, 2000);
});

test("a corrupt nextEventSerial is repaired to one rather than producing a garbage ID", () => {
  const { subject } = store({
    meta: { schemaVersion: 1, nextEventSerial: "many", createdAtMs: 0, updatedAtMs: 0 },
  });

  assert.deepEqual(subject.allocateEventID(1000).data, {
    eventID: "live-event-00000001",
    serial: 1,
  });
});

test("if the serial cannot be persisted no ID is handed out", () => {
  const { subject } = store({
    meta: buildDefaultMeta(0),
  }, {
    write() {
      return { success: false, errorMsg: "DISK_FULL" };
    },
  });

  assert.deepEqual(subject.allocateEventID(1000), { success: false, errorMsg: "DISK_FULL" });
});

test("saving an event without an eventID is refused, because the ID is the storage path", () => {
  const { repo, subject } = store();

  assert.deepEqual(subject.saveEvent({}), {
    success: false,
    errorMsg: "LIVE_EVENT_ID_REQUIRED",
  });
  assert.deepEqual(subject.saveEvent(null), {
    success: false,
    errorMsg: "LIVE_EVENT_ID_REQUIRED",
  });
  assert.deepEqual(subject.saveEvent({ eventID: "   " }), {
    success: false,
    errorMsg: "LIVE_EVENT_ID_REQUIRED",
  });
  assert.deepEqual(repo.calls, []);
});

test("a saved event round-trips through getEvent", () => {
  const { subject } = store();
  assert.equal(subject.saveEvent(event({ payload: { rocks: 3 } })).success, true);

  const loaded = subject.getEvent("live-event-00000001");
  assert.equal(loaded.state, "armed");
  assert.deepEqual(loaded.payload, { rocks: 3 });
});

test("getEvent returns null for a blank or unknown ID instead of reaching for the table", () => {
  const { repo, subject } = store();

  assert.equal(subject.getEvent(""), null);
  assert.equal(subject.getEvent(null), null);
  assert.deepEqual(repo.calls, []);
  assert.equal(subject.getEvent("live-event-99999999"), null);
});

test("stored events are copies, so mutating what came out cannot rewrite the table", () => {
  const { subject } = store();
  const source = event({ payload: { rocks: 3 } });
  subject.saveEvent(source);
  source.payload.rocks = 999;

  const loaded = subject.getEvent("live-event-00000001");
  assert.equal(loaded.payload.rocks, 3);

  loaded.payload.rocks = 42;
  assert.equal(subject.getEvent("live-event-00000001").payload.rocks, 3);
});

test("listing events on an empty table yields an empty array rather than throwing", () => {
  const { subject } = store();
  assert.deepEqual(subject.listEvents(), []);
  assert.deepEqual(subject.listArchivedEvents(), []);
});

test("listing events is sorted by eventID, so two reads of one save agree", () => {
  const { subject } = store();
  subject.saveEvent(event({ eventID: "live-event-00000003" }));
  subject.saveEvent(event({ eventID: "live-event-00000001" }));
  subject.saveEvent(event({ eventID: "live-event-00000002" }));

  assert.deepEqual(
    subject.listEvents().map((entry) => entry.eventID),
    ["live-event-00000001", "live-event-00000002", "live-event-00000003"],
  );
});

test("removing an event without an ID is refused", () => {
  const { repo, subject } = store();
  assert.deepEqual(subject.removeEvent("  "), {
    success: false,
    errorMsg: "LIVE_EVENT_ID_REQUIRED",
  });
  assert.deepEqual(repo.calls, []);
});

test("removing an event drops it from the listing", () => {
  const { subject } = store();
  subject.saveEvent(event());
  subject.saveEvent(event({ eventID: "live-event-00000002" }));

  assert.equal(subject.removeEvent("live-event-00000001").success, true);
  assert.deepEqual(
    subject.listEvents().map((entry) => entry.eventID),
    ["live-event-00000002"],
  );
});

test("archiving moves an event under archive and takes it out of the live set", () => {
  const { repo, subject } = store();
  subject.saveEvent(event({ payload: { rocks: 3 } }));

  const result = subject.archiveEvent(event({ payload: { rocks: 3 } }), 7000);
  assert.equal(result.success, true);
  assert.equal(result.data.archivedAtMs, 7000);

  const snapshot = repo.snapshot();
  assert.deepEqual(Object.keys(snapshot.events), []);
  assert.equal(snapshot.archive["live-event-00000001"].archivedAtMs, 7000);
  assert.deepEqual(
    subject.listArchivedEvents().map((entry) => entry.eventID),
    ["live-event-00000001"],
  );
  assert.deepEqual(subject.listEvents(), []);
});

test("archiving an event with no ID is refused before anything is written", () => {
  const { repo, subject } = store();
  assert.deepEqual(subject.archiveEvent({}), {
    success: false,
    errorMsg: "LIVE_EVENT_ID_REQUIRED",
  });
  assert.deepEqual(repo.calls, []);
});

test("if the archive write fails the event is left alone in the live set", () => {
  const { repo, subject } = store({ events: { "live-event-00000001": event() } }, {
    write() {
      return { success: false, errorMsg: "DISK_FULL" };
    },
  });

  assert.deepEqual(subject.archiveEvent(event(), 7000), {
    success: false,
    errorMsg: "DISK_FULL",
  });
  assert.deepEqual(Object.keys(repo.snapshot().events), ["live-event-00000001"]);
});

test("a repository remove that answers with nothing at all surfaces as an archive-remove failure", () => {
  const { subject } = store({ events: { "live-event-00000001": event() } }, {
    remove() {
      return undefined;
    },
  });

  assert.deepEqual(subject.archiveEvent(event(), 7000), {
    success: false,
    errorMsg: "LIVE_EVENT_ARCHIVE_REMOVE_FAILED",
    cause: "REMOVE_RETURNED_NOTHING",
    archiveRolledBack: false,
  });
});

test("a failing remove rolls the archive copy back, so the event exists in one place", () => {
  // Every repository in the tree -- the real tableRepository and the xEve memory
  // one -- answers with `{success: false, errorMsg}`. Propagating that envelope
  // straight out made LIVE_EVENT_ARCHIVE_REMOVE_FAILED a constant that could
  // never appear in a log. It is wrapped now, with the repository's own message
  // kept as the cause.
  //
  // Only the live row refuses to go here: the rollback of the archive copy runs
  // through the repository's real remove, which is the case that has to end with
  // exactly one collection holding the event.
  const repo = memoryRepo({ events: { "live-event-00000001": event() } });
  const baseRemove = repo.remove;
  repo.remove = (table, pathArg) => (
    String(pathArg || "").startsWith("/events/")
      ? { success: false, errorMsg: "ENTRY_LOCKED" }
      : baseRemove(table, pathArg)
  );
  const subject = createStateStore({ repo });

  assert.deepEqual(subject.archiveEvent(event(), 7000), {
    success: false,
    errorMsg: "LIVE_EVENT_ARCHIVE_REMOVE_FAILED",
    cause: "ENTRY_LOCKED",
    archiveRolledBack: true,
  });

  const snapshot = repo.snapshot();
  assert.deepEqual(Object.keys(snapshot.archive || {}), []);
  assert.ok(snapshot.events["live-event-00000001"]);
  assert.deepEqual(subject.listArchivedEvents(), []);
  assert.deepEqual(
    subject.listEvents().map((entry) => entry.eventID),
    ["live-event-00000001"],
  );
});

test("a rollback that itself fails is reported rather than hidden", () => {
  // Nothing more can be done for the caller here, but the answer says so: both
  // collections hold the event and `archiveRolledBack` is false.
  const { repo, subject } = store({ events: { "live-event-00000001": event() } }, {
    remove() {
      return { success: false, errorMsg: "TABLE_READ_ONLY" };
    },
  });

  assert.deepEqual(subject.archiveEvent(event(), 7000), {
    success: false,
    errorMsg: "LIVE_EVENT_ARCHIVE_REMOVE_FAILED",
    cause: "TABLE_READ_ONLY",
    archiveRolledBack: false,
  });
  const snapshot = repo.snapshot();
  assert.ok(snapshot.archive["live-event-00000001"]);
  assert.ok(snapshot.events["live-event-00000001"]);
});

test("archiving stamps a floor of zero when handed a nonsense clock", () => {
  const { subject } = store({ events: { "live-event-00000001": event() } });
  assert.equal(subject.archiveEvent(event(), -100).data.archivedAtMs, 0);
});

test("a transaction without an ID is refused and a saved one round-trips", () => {
  const { subject } = store();

  assert.deepEqual(subject.saveTransaction({}), {
    success: false,
    errorMsg: "LIVE_EVENT_TRANSACTION_ID_REQUIRED",
  });
  assert.equal(subject.getTransaction(""), null);

  assert.equal(subject.saveTransaction({ transactionID: "tx-1", delta: 5 }).success, true);
  assert.deepEqual(subject.getTransaction("tx-1"), { transactionID: "tx-1", delta: 5 });
  assert.equal(subject.getTransaction("tx-2"), null);
});

test("every read and write goes to the live-event runtime table and nowhere else", () => {
  const { repo, subject } = store();
  subject.ensureInitialized(1000);
  subject.saveEvent(event());
  subject.listEvents();
  subject.archiveEvent(event(), 2000);

  assert.ok(repo.calls.length > 0);
  for (const [, table] of repo.calls) {
    assert.equal(table, TABLE_NAME);
  }
});
