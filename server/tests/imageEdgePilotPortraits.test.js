"use strict";

// Requests portraits from the real image process. Pilots live in the game
// process only, so an in-process check of the resolver cannot see whether
// their faces ever reach the process that serves them.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-portraits-"));
const previousDataRoot = process.env.EVEJS_DATA_ROOT;
// No game store to isolate: the image process reads the data root alone.
require("./helpers/testEnv")({ isolate: false, dataRoot });

const src = path.join(__dirname, "../src");
const { createImageEdgeRuntime } = require(path.join(src, "edge/image/imageEdgeRuntime"));

const PILOT_ID = 2_120_000_001;
const FACES = { 3008416: "face one", 3008417: "face two" };

test("the image process serves each pilot its agent's face and follows changes", async (t) => {
  const portraits = path.join(dataRoot, "gameStore/images/Character");
  fs.mkdirSync(portraits, { recursive: true });
  for (const [agentID, bytes] of Object.entries(FACES)) {
    fs.writeFileSync(path.join(portraits, `${agentID}_256.jpg`), bytes);
  }
  let sources = {};
  const options = {
    host: "127.0.0.1",
    port: 0,
    corporationLogoProjectionProvider: () => ({
      version: 1, factionIDs: [500001], corporationFactionIDs: {},
    }),
    portraitSourcesProvider: () => sources,
  };
  const first = createImageEdgeRuntime(options);
  let second = null;
  t.after(async () => {
    await first.shutdown();
    if (second) await second.shutdown();
    if (previousDataRoot === undefined) delete process.env.EVEJS_DATA_ROOT;
    else process.env.EVEJS_DATA_ROOT = previousDataRoot;
    // Windows can hold the stopped process's files for a moment.
    fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const portrait = async (status) => {
    const response = await fetch(
      `http://127.0.0.1:${status.address.port}/Character/${PILOT_ID}_256.jpg`,
    );
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer()).toString("latin1");
  };

  const status = await first.start();
  assert.ok(!Object.values(FACES).includes(await portrait(status)), "unknown pilot: placeholder");

  await first.setPortraitSources({ [PILOT_ID]: 3008416 });
  assert.equal(await portrait(status), "face one");

  await first.setPortraitSources({ [PILOT_ID]: 3008417 });
  assert.equal(await portrait(status), "face two");

  // A process started later, as after a crash, gets the faces at startup.
  sources = { [PILOT_ID]: 3008416 };
  second = createImageEdgeRuntime(options);
  assert.equal(await portrait(await second.start()), "face one");
});
