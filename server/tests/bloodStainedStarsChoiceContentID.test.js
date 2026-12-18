"use strict";

// Blood Stained Stars 14141 "Tracking or Scanning" opened a blank agent window: the mission has
// extra-info text, so the client runs GetSpecialInteractionHTML, which reads briefingData["ContentID"]
// from every choice button, and ours had no such key (KeyError). 14442 has no extra info, so it
// never reached that code. Both are checked here.
const isolation = require("./helpers/testEnv")({ universeSiteCountDefault: 0 });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();

test("every Blood Stained Stars choice button carries the ContentID key the client reads", () => {
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "bss-packs");
  const manager = require("../src/contentPacks/contentPackManager");
  manager.installContentPack(
    path.join(__dirname, "../../content-packs/evejs-blood-stained-stars-1.4.0.json"),
    { engineVersion: "0.12.9" },
  );
  const runtime = require("../src/services/agent/agentMissionRuntime");
  for (const contentID of [14141, 14442]) {
    const actions = runtime._testing.buildAgentInteractionActions(
      { agentID: 3019356 },
      { contentID, objectiveMode: "agent", runtimeStatus: "accepted" },
    );
    assert.ok(actions.length >= 2, contentID + " offers its choices");
    for (const [, payload] of actions) {
      assert.ok("ContentID" in payload, contentID + " choice payload has ContentID");
    }
  }
});
