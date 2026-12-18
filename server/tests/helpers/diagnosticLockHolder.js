const store = require("../../src/gameStore/sqliteStore");
const database = process.argv[2];
store.init(database);
const fence = store.acquirePersistenceOwner("world", "diagnostic-test-holder", { leaseMs: 60000 });
process.send("ready");
process.once("message", () => {
  store.withPersistenceOwnerPublicationSync(fence, () => {
    store.replaceAll("diagnosticExample", {
      row: {
        toJSON() {
          process.send("holding");
          // A real replacement serializes rows while holding its transaction.
          // The observer must capture the nested table and outer lock together.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
          return { value: "never committed" };
        },
      },
    }, fence);
  });
  process.exit(2);
});
