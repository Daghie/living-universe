// The page's entry point, and the whole of it. Named main.js rather than
// panel.js because the directory above already has a panel.js -- that one is
// the Node server that serves this one.
//
// One import per workspace and per module that registers listeners, because a
// module graph does not draw itself: `shell.js` only reaches the views it polls,
// so a module that is never imported would register no listeners and quietly do
// nothing. Listing them here is what makes "is this wired up?" a question you
// can answer.
//
// The workspaces and the shell import each other -- the shell polls them, they
// read which workspace is showing. That cycle is deliberate and safe: every
// crossing is inside a function body, so nothing reads a half-initialised module
// while the graph is still evaluating. Top-level code in a workspace module
// registers listeners and nothing else, which is the rule that keeps it true.

import "./crews.js";
import "./hiring.js";
import "./sandbox.js";
import "./atlas.js";
import "./population.js";
import "./economy.js";
import "./market.js";
import "./conflict.js";
import "./hunts.js";
import "./allianceWar.js";
import "./losses.js";
import "./server.js";
import "./palette.js";
import "./timebar.js";

import { boot } from "./shell.js";
import { bootInspector } from "./inspector.js";
import { bootFeed } from "./feed.js";
import { bootWatch } from "./watch.js";

// b23 O6: this page is the debug Monitor. Player view switches the panel process back to player
// mode, which closes every route this page reads, and reloads into the player page.
document.getElementById("playerview").addEventListener("click", async () => {
  try {
    await fetch("api/mode", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "player" }) });
  } finally {
    location.reload();
  }
});

boot();
// After the shell, so a deep link that opens an entity finds the page already
// polling -- and the link listener is the inspector's to install, not a tab's.
bootInspector();
// The live layer: the feed polls on its own clock under every workspace, and
// the watchlist reads after each workspace poll (shell.js) and once here.
bootFeed();
bootWatch();
