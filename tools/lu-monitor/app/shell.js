// ---- Workspaces ----
// Only the open workspace polls. Every half reads the same database and there
// is no reason to scan the population while the crew cards are up.
//
// Seven workspaces, each one question: where (Atlas), who (Population), what is
// being built (Economy), what is on the market (Market, b23 C1), who is fighting (Conflict), what my crews are doing
// (My crews), and what the process is doing (Server). The inspector opens any
// entity over any of them, and the Sandbox slides over whichever is open.

import {
  POLL_MS, clockSkewMs, duration, el, esc, lastGoodAtMs, latest, markGood, noteRead, setLatest,
} from "./core.js";
import { renderCard, renderCrewsSource, renderTotals } from "./crews.js";
import { pollHiring, renderContext } from "./hiring.js";
import { pollServer, renderServerSource } from "./server.js";
import { pollEconomy, renderEconomySource } from "./economy.js";
import { pollMarketOrders, renderMarketSource } from "./market.js";
import { pollConflict, renderConflictSource } from "./conflict.js";
import { pollPopulation, renderPopulationSource } from "./population.js";
import { applyAtlasPreset, atlasArrive, atlasLeave, pollAtlas } from "./atlas.js";
import { inspectorViewChanged } from "./inspector.js";
import { parseHash } from "./entityRouter.js";
import { closeSandbox, openSandbox, sandboxOpen } from "./sandbox.js";
import { pollWatch } from "./watch.js";
import { closePalette, paletteOpen } from "./palette.js";

export const WORKSPACES = [
  { id: "atlas", label: "Atlas" },
  { id: "population", label: "Population" },
  { id: "economy", label: "Economy" },
  { id: "market", label: "Market" },
  { id: "conflict", label: "Conflict" },
  { id: "crews", label: "My crews" },
  { id: "server", label: "Server" },
];

// The section each workspace shows. A view not listed here does not exist.
const SECTIONS = {
  atlas: "ws-atlas",
  population: "ws-population",
  economy: "ws-economy",
  market: "ws-market",
  conflict: "ws-conflict",
  crews: "ws-crews",
  server: "ws-server",
};

// The eleven tabs' names, still arriving from old links and bookmarks, sent to
// where their content lives now. Local space's traffic and Fitting's ship are
// inspector tabs, so their workspace is the one that finds them.
const RENAMED = {
  pilots: "population",
  fitting: "population",
  local: "atlas",
  map: "atlas",
  author: "atlas",
  industry: "economy",
  territory: "conflict",
  alliances: "conflict",
  universe: "server",
};

// The page opens on the Atlas. The header's pulse does not depend on it: every
// workspace's read calls markGood, and boot still reads the contracts once so
// My crews has its numbers before anybody opens it.
export const LANDING = "atlas";

// The open workspace. Named `tab` because every module that asks "am I
// showing?" already reads it by that name.
export let tab = LANDING;

export const isWorkspace = (view) => WORKSPACES.some((entry) => entry.id === view);

// The workspace a deep link should carry, or "" when there is nothing to say:
// the landing workspace is where a link with no `?ws=` opens anyway.
export function hashWorkspace() {
  return isWorkspace(tab) && tab !== LANDING ? tab : "";
}

// Nothing polls while this is set, on any tab.
//
// The page is a thing you read, and every tab on it repaints under you: a row
// moves as you reach for it, a number changes between reading and saying it out
// loud, a screenshot catches two different polls. Freeze is the answer to all
// three, and it is deliberately global rather than per-tab -- the tab you are
// on is exactly the one you would have forgotten to freeze.
//
// Refresh is not the same button and does not obey it. A frozen page that
// ignored an explicit request to read once would be a control that does
// nothing, which is worse than either state.
export let frozen = false;

function renderFreeze() {
  const button = el("freeze");
  button.textContent = frozen ? "Resume" : "Freeze";
  button.classList.toggle("on", frozen);
  button.setAttribute("aria-pressed", String(frozen));
  setPulse();
}

function pollCurrentTab() {
  if (tab === "crews") return poll();
  if (tab === "population") return pollPopulation();
  if (tab === "economy") return pollEconomy(true);
  if (tab === "market") return pollMarketOrders();
  if (tab === "conflict") return pollConflict();
  if (tab === "server") return pollServer();
  // The Atlas polls whatever its layers need, and in Author mode only the
  // authoring reads, once: an editor is not a reader.
  if (tab === "atlas") return pollAtlas();
  return poll();
}

el("freeze").addEventListener("click", () => {
  frozen = !frozen;
  renderFreeze();
  // Resuming reads immediately rather than waiting out the interval, because
  // the first thing anybody does after resuming is look for the change.
  if (!frozen) { pollCurrentTab(); pollHiringAndFollow(); }
});

el("refresh").addEventListener("click", () => {
  const wasFrozen = frozen;
  frozen = false;
  Promise.resolve(pollCurrentTab()).finally(() => {
    frozen = wasFrozen;
    renderFreeze();
  });
});

// Show one workspace and poll it. Answers false, and changes nothing, for a name
// that is not one: a link to nowhere must not hide every section on the page.
// "sandbox" is not a workspace but still arrives from old links, and opens the
// slide-over over whatever is showing.
export function selectTab(requested) {
  if (requested === "sandbox") { openSandbox(null); return true; }
  const next = RENAMED[requested] || requested;
  if (!SECTIONS[next]) return false;
  tab = next;
  for (const button of el("tabs").querySelectorAll("button")) {
    button.setAttribute("aria-selected", String(button.dataset.ws === tab));
  }
  for (const [view, id] of Object.entries(SECTIONS)) el(id).hidden = view !== tab;
  // Two workspaces stop the page scrolling, for the same reason: their content
  // is a fixed shape that wants the viewport. The Atlas's stage is dragged
  // rather than scrolled at all; Economy has a rail and a view, each scrolling
  // itself, which is what stopped it being one long column.
  document.body.classList.toggle("mapping", tab === "atlas");
  document.body.classList.toggle("economy", tab === "economy");
  // A stage has no size while its workspace is hidden, so the Atlas cannot
  // measure itself until after the class above lands. Leaving it tells its claim
  // layers they are off screen, which is what stops their walks.
  if (tab === "atlas") atlasArrive(); else atlasLeave();
  // A frozen page does not read on the way in either: arriving is not a request
  // for fresh numbers, and one workspace quietly ignoring the freeze is how you
  // stop trusting it.
  if (!frozen) pollCurrentTab();
  // An open entity's link carries the workspace it was opened over.
  inspectorViewChanged();
  return true;
}

// A deep link's `?ws=`. Answers what it could not do, or "" when it did it.
export function selectLinkedView(ws) {
  if (selectTab(ws)) return "";
  selectTab("atlas");
  return "The link asks for a workspace called \"" + ws + "\", and there is none. Opened the Atlas instead.";
}

// A card that says "this is drawn on the Atlas" opens it on the preset that
// draws it.
export function showAtlasPreset(key) {
  selectTab("atlas");
  return applyAtlasPreset(key);
}

el("tabs").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-ws]");
  if (button) selectTab(button.dataset.ws);
});

// Escape closes the palette first, then the slide-over: the one on top goes.
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (paletteOpen) closePalette();
  else if (sandboxOpen) closeSandbox();
});

export function render(panel) {
  el("src").textContent = panel.dbPath;
  renderCrewsSource(panel);

  const alerts = [];
  if (!panel.namesLoaded) {
    alerts.push("names.json is missing, so systems and stations show as raw IDs. " +
      "Run: node build_names.js names.json");
  }
  for (const error of panel.errors || []) {
    alerts.push("Contract " + error.contractID + " could not be read: " + error.error);
  }
  el("alerts").innerHTML = alerts.length
    ? '<div class="errbox">' + alerts.map(esc).join("<br>") + "</div>" : "";

  if (!panel.available || !panel.contracts.length) {
    el("totals").hidden = true;
    el("crewshead").hidden = true;
    el("cards").innerHTML = "";
    el("message").innerHTML = '<div class="empty">' + esc(panel.message || "Nothing to show.") + "</div>";
    return;
  }
  el("message").innerHTML = "";
  renderTotals(panel.totals, panel);
  const active = panel.contracts.filter((contract) => contract.isActive).length;
  el("crewshead").hidden = false;
  el("crewshead").querySelector(".count").textContent =
    active + " on contract" +
    (panel.contracts.length > active
      ? ", " + (panel.contracts.length - active) + " archived" : "");
  el("cards").innerHTML = panel.contracts.map(renderCard).join("");
  tickCountdowns();
}

function tickCountdowns() {
  const nowMs = Date.now() + clockSkewMs;
  for (const node of document.querySelectorAll("[data-countdown]")) {
    const target = Number(node.dataset.countdown);
    if (!target) { node.textContent = "--"; continue; }
    const remaining = target - nowMs;
    node.textContent = duration(remaining);
    node.className = remaining < 0 ? "badv" : (remaining < 30 * 60 * 1000 ? "warnv" : "");
  }
}

export function setPulse() {
  const node = el("pulse");
  node.classList.toggle("frozen", frozen);
  if (!lastGoodAtMs) { node.textContent = frozen ? "frozen" : "connecting..."; return; }
  const ageMs = Date.now() - lastGoodAtMs;
  // Frozen is never stale: the page is old because it was told to be, and
  // colouring that as a fault would train people to ignore the real one.
  const stale = !frozen && ageMs > POLL_MS * 2.5;
  node.classList.toggle("stale", stale);
  node.textContent = frozen
    ? "frozen - held at " + new Date(lastGoodAtMs).toLocaleTimeString()
    : stale
      ? "stale - last read " + duration(ageMs) + " ago"
      : "live - refreshed " + new Date(lastGoodAtMs).toLocaleTimeString();
}

export async function poll() {
  try {
    const response = await fetch("api/contracts", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const panel = await response.json();
    noteRead("api/contracts", panel);
    markGood(panel.nowMs);
    setLatest(panel);
    render(panel);
  } catch (error) {
    // Keep the last good data on screen; the pulse marks it stale. A blank
    // panel during a server restart would be more misleading than old numbers.
    if (!latest) {
      el("message").innerHTML = '<div class="errbox">Cannot reach the panel server: ' +
        esc(error.message) + "</div>";
    }
    renderCrewsSource(null, error.message);
  }
  setPulse();
}

// The hiring context runs under every workspace: it is the context bar, the
// crew cards' order buttons, the Sandbox's catalog and the inspector's acting
// character.
export async function pollHiringAndFollow() {
  await pollHiring();
  // The cards' order buttons and binding lines are drawn from the hiring
  // context, so they follow it rather than waiting for the next contracts read.
  // Guarded the way poll() guards the same call: a contracts payload the cards
  // cannot draw is that read's failure.
  if (latest) {
    try { render(latest); } catch (_error) { /* the next contracts poll reports it */ }
  }
}

// Starting the page is a call rather than top-level code, because importing a
// module runs it: a test that wants one tab's render function would otherwise
// get three polling intervals and a fetch it never asked for.
export function boot() {
  renderFreeze();
  // Draw the bar before the first hiring read lands, so the page never opens
  // with an empty rule where the pilot goes.
  renderContext();
  poll();
  // A deep link that names a workspace opens it itself (bootInspector), so the
  // Atlas is not read on the way to somewhere else.
  if (!parseHash(location.hash).ws) selectTab(LANDING);
  pollHiringAndFollow();
  // The watchlist reads after the workspace, so a chip whose route the workspace
  // just read takes that answer rather than asking again.
  setInterval(() => { if (!frozen) Promise.resolve(pollCurrentTab()).finally(pollWatch); }, POLL_MS);
  setInterval(() => { if (!frozen) pollHiringAndFollow(); }, POLL_MS);
  // The source pills say how old their read is, so they age with the clock.
  setInterval(() => {
    tickCountdowns();
    setPulse();
    renderCrewsSource();
    renderPopulationSource();
    renderEconomySource();
    renderMarketSource();
    renderConflictSource();
    renderServerSource();
  }, 1000);
}
