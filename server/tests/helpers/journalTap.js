"use strict";

// One tap for "a batch was journaled", whichever lane carries it.
//
// Many store tests count or inspect the batches a flush journals. On the legacy
// lane that is sqliteStore.enqueuePersistenceOperation(table, upserts, deletes, fence)
// on the main connection; on the direct lane (the production default) it is
// persistenceWorker.submitDirect(dbPath, table, upserts, deletes). The tap observes both,
// calls the real function afterwards, and hands the test the same (table, upserts,
// deletes) either way. `tap` may throw to simulate a failed journal insert / submit.
const sqliteStore = require("../../src/gameStore/sqliteStore");
const persistenceWorker = require("../../src/gameStore/persistenceWorker");

function tapJournal(t, tap) {
  const legacy = sqliteStore.enqueuePersistenceOperation;
  const direct = persistenceWorker.submitDirect;
  t.mock.method(sqliteStore, "enqueuePersistenceOperation", function (table, upserts, deletes, ...rest) {
    tap(table, upserts, deletes, "legacy");
    return legacy.call(this, table, upserts, deletes, ...rest);
  });
  t.mock.method(persistenceWorker, "submitDirect", function (dbPath, table, upserts, deletes, ...rest) {
    tap(table, upserts, deletes, "direct");
    return direct.call(this, dbPath, table, upserts, deletes, ...rest);
  });
}

module.exports = { tapJournal };
