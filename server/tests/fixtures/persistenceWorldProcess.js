"use strict";
// A real world-role store and keeper, hosted without game listeners. The
// parent's attested disposable store and clock preload are mandatory.
if (!process.env.NODE_TEST_CONTEXT || !process.env.EVEJS_TEST_PERSISTENCE_STALL_CLOCK) {
  throw Error("isolated world-role fixture required");
}
const store = require("../../src/gameStore");
require("../../src/gameStore/ownerProcessShutdown").installOwnerProcessShutdown(store);
store.acquirePersistenceOwnerLease();
store.ensureTable("npcRuntimeState");
process.on("message", async message => {
  try {
    let result;
    if (message.command === "stage") result = store.write("npcRuntimeState", "/three-owners", { saved: 232 });
    else if (message.command === "flush") result = store.flushTableSync("npcRuntimeState");
    else if (message.command === "read") result = store.readPersisted("npcRuntimeState", "/three-owners");
    else if (message.command === "shutdown") result = await store.shutdown("world-fixture");
    else throw Error("unknown fixture command");
    process.send({ id: message.id, result }, () => {
      if (message.command === "shutdown") process.exit(result.success ? 0 : 1);
    });
  } catch (error) {
    process.send({ id: message.id, result: { success: false, code: error.code, error: error.message } });
  }
});
process.send({ ready: true });
