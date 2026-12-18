"use strict";
require("../helpers/testEnv")();

const profile = require("../../src/_secondary/killProfile");
const watch = require("../../src/space/tickStallWatch");
const destroy = profile.wrapDestruction(() => {
  if (typeof global.gc === "function") global.gc();
  return { success: true };
});

void (async () => {
  for (let index = 0; index < 2; index++) {
    watch.beginTick(performance.now());
    destroy({ systemID: 30001269 }, { itemID: index + 1, kind: "ship", nativeNpc: true });
    watch.finishTick(null, { tickDurationMs: 2, targetTickIntervalMs: 100 });
  }
  await profile.shutdown();
  console.log("KILL_SWITCH_STATUS=" + JSON.stringify(profile.status()));
})().catch(error => { console.error(error); process.exitCode = 1; });
