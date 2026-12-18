// ---- Hiring ----
// The catalog, the feature switches and the list of who is logged in all come
// from the in-server bridge. Every reason a Hire button is greyed out is
// recomputed from that data on each poll, so a button never claims to be
// possible after you have undocked.

import { el, esc, iskShort, paint, secClass } from "./core.js";
import { entLink } from "./links.js";
import { clearRatResult, ratInFlight, renderRats } from "./sandbox.js";
import { poll } from "./shell.js";

export let hiring = null;              // last good /api/hiring response
let chosenCharacterID = 0;      // survives re-renders; 0 means "first pilot"
let hireInFlight = false;
let hireResult = null;          // { tone, message, command }

export function chosenPilot() {
  const pilots = (hiring && hiring.pilots) || [];
  if (!pilots.length) return null;
  return pilots.find((pilot) => pilot.characterID === chosenCharacterID) || pilots[0];
}

export function pilotSystemID() {
  const pilot = chosenPilot();
  return (pilot && Number(pilot.systemID)) || 0;
}

function blockReason(tier, pilot) {
  if (!pilot) return "No character online";
  if (!pilot.docked) return "Dock to hire";
  if (pilot.atContractLimit) {
    return "At the " + pilot.maxActiveContracts + " contract limit";
  }
  // securityBand is null when the docked system's security is unknown; the
  // server still enforces the rule, so do not invent a block here.
  if (pilot.securityBand && !tier.allowedSecurityClasses.includes(pilot.securityBand)) {
    return "Not permitted in " + pilot.securityBand;
  }
  return null;
}

// ---- The context bar ----
// Who am I acting as, where are they standing, and can the panel reach the
// server. Three facts that used to be drawn twice -- once in the hiring section
// head, once in the rat section head -- and so were invisible from the four
// tabs that neither of those sections was on. One bar under the tabs, on every
// tab, because "who am I acting as" has the same answer on all of them.
export function renderContext() {
  const node = el("ctxbar");
  const pilots = (hiring && hiring.pilots) || [];
  const pilot = chosenPilot();
  const bridgeUp = Boolean(hiring && hiring.online === true);
  const link = '<div class="links"><span class="lnk"><i class="d' +
    (bridgeUp ? "" : " bad") + '"></i>bridge <b>' +
    (bridgeUp ? "up" : "down") + "</b></span></div>";

  if (!pilot) {
    paint(node,
      '<div class="who"><span class="dot"></span><strong>Nobody logged in</strong></div>' +
      '<div class="state">Hiring and spawning act as a character, so one has to be ' +
      "online.</div>" + link, renderContext);
    return;
  }

  const who = pilots.length > 1
    ? '<select id="pilotpick" aria-label="Character to act as">' +
      pilots.map((entry) =>
        '<option value="' + entry.characterID + '"' +
        (entry.characterID === pilot.characterID ? " selected" : "") + ">" +
        esc(entry.characterName) + "</option>").join("") + "</select>"
    : "<strong>" + esc(pilot.characterName) + "</strong>";
  const sec = pilot.security === null || pilot.security === undefined
    ? ""
    : ' <span class="' + secClass(pilot.security) + '">' + pilot.security.toFixed(1) + "</span>";
  const where = pilot.docked
    ? "docked at <strong>" + esc(pilot.dockedLocationName || pilot.dockedLocationKind) +
      "</strong>" + sec
    : '<span class="in-space">in space</span> &middot; <strong>' +
      // Local space used to follow this system; the link opens it instead,
      // with the traffic and your grid a tab away.
      entLink("system", pilot.systemID, pilot.systemName || pilot.systemID, { tab: "traffic" }) +
      "</strong>" + sec;

  paint(node,
    '<div class="who"><span class="dot live"></span>' + who + "</div>" +
    '<div class="state">' + where + " &middot; <strong>" + pilot.activeContracts +
      " of " + pilot.maxActiveContracts + "</strong> contracts</div>" +
    link, renderContext);
}

el("ctxbar").addEventListener("change", (event) => {
  if (event.target.id !== "pilotpick") return;
  chosenCharacterID = Number(event.target.value) || 0;
  hireResult = null;
  renderContext();
  renderHiring();
  // One chooser, two sections: the sandbox follows whoever the hire buttons
  // act as.
  clearRatResult();
});

function renderTier(tier, pilot) {
  const why = blockReason(tier, pilot);
  const upfront = iskShort(tier.pricing.upfrontISK);
  const rate = iskShort(tier.pricing.activePayrollISKPerHour);
  const hulls = tier.hulls.map((row) => row.count + " " + esc(row.shipTypeName)).join(", ");
  // Blocked rows trade the price for the reason: the price of a crew you
  // cannot hire is not the thing you came to read, and the security band is
  // still on the row, which is what most of the refusals are about.
  const money = why
    ? '<span class="twhy">' + esc(why) + "</span>"
    : '<span class="tp"><b>' + upfront + "</b> up front &middot; " + rate + " /hr</span>";
  return '<div class="trow' + (why ? " blocked" : "") + '">' +
    '<span class="rn">' + esc(tier.tierLabel) + "</span>" +
    '<span class="tn">' + esc(tier.name) + "</span>" +
    '<span class="tc">' + hulls + " &middot; " + tier.hullCount + " hulls &middot; " +
      tier.allowedSecurityClasses.map(esc).join(" ") + "</span>" +
    money +
    '<button class="hirebtn" data-crew="' + esc(tier.crewTypeID) + '"' +
      (why ? ' title="' + esc(why) + '"' : "") +
      (why || hireInFlight ? " disabled" : "") + ">Hire</button>" +
    "</div>";
}

// Hiring folded to one line.
//
// It is a control surface on a tab whose reason to exist is the crews you
// already have, and it used to open above them: two screens of tools before the
// first card. Collapsed it still carries the two things you would have opened it
// to learn -- how many contract slots are left, and how many tiers this security
// band will sign.
let hireOpen = false;

function hireDrawer(summary, body, open) {
  const node = el("hire");
  node.hidden = false;
  node.classList.toggle("open", Boolean(open));
  paint(node,
    '<div class="dh" data-drawer="hire"><span class="caret">' + (open ? "&#9662;" : "&#9656;") +
      "</span><h2>Hire a crew</h2>" +
      '<span class="sum">' + summary + "</span>" +
      '<span class="open-hint">' + (open ? "collapse" : "expand") + "</span></div>" +
    (open ? body : ""), renderHiring);
}

function renderHiring() {
  if (!hiring || hiring.online !== true) {
    hireDrawer('<span class="muted">' + esc((hiring && hiring.error) ||
      "checking whether the server is up...") + "</span>", "", false);
    return;
  }
  if (!hiring.hirelingsEnabled) {
    hireDrawer('<span class="muted">switched off on this server</span>',
      '<div class="hoff">Industrial hirelings are switched off on this server ' +
      "(livingUniverseEnabled and industrialHirelingsEnabled).</div>", hireOpen);
    return;
  }

  const pilot = chosenPilot();
  const catalog = (hiring.crewModeEnabled && hiring.catalog) || [];
  const open = hireOpen;

  // The collapsed line answers what opening it would have: slots left, and how
  // many tiers this pilot could actually sign from where they are standing.
  let summary;
  if (!pilot) {
    summary = '<span class="muted">nobody is logged in</span>';
  } else {
    const offered = catalog.filter((tier) => !blockReason(tier, pilot));
    const gate = catalog.length && !offered.length
      ? esc(blockReason(catalog[0], pilot)).toLowerCase()
      : offered.length + " of " + catalog.length + " tiers available" +
        (pilot.securityBand ? " in " + esc(pilot.securityBand) : "");
    summary = "<b>" + pilot.activeContracts + " of " + pilot.maxActiveContracts +
      "</b> contracts used &middot; " + gate;
  }

  if (!open) { hireDrawer(summary, "", false); return; }

  const tiers = hiring.crewModeEnabled
    ? '<div class="tierlist">' +
        catalog.map((tier) => renderTier(tier, pilot)).join("") + "</div>"
    : '<div class="hoff">Complete mining crews are switched off on this server.</div>';

  const legacy = hiring.legacyHiringEnabled
    ? '<div class="legacy">' +
        '<button data-role="miner"' + (!pilot || !pilot.docked || hireInFlight ? " disabled" : "") +
          ">Hire a single miner</button>" +
        '<button data-role="hauler"' + (!pilot || !pilot.docked || hireInFlight ? " disabled" : "") +
          ">Hire a single hauler</button>" +
        '<span class="muted">Legacy individual contracts' +
        '<i class="i" title="One pilot, one hull, no roster. Prices are quoted; ' +
        'nothing is ever debited.">i</i></span>' +
      "</div>"
    : "";

  const result = hireResult
    ? '<div class="hresult ' + hireResult.tone + '">' + esc(hireResult.message) +
        (hireResult.command ? '<span class="cmd">' + esc(hireResult.command) + "</span>" : "") +
      "</div>"
    : "";

  hireDrawer(summary, '<div class="db">' + tiers + legacy + result + "</div>", true);
}

async function sendHire(payload) {
  hireInFlight = true;
  hireResult = { tone: "", message: "Talking to the server...", command: "" };
  renderHiring();
  try {
    const response = await fetch("api/hire", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const answer = await response.json();
    hireResult = answer.online !== true
      ? { tone: "err", message: answer.error || "The bridge could not be reached.", command: "" }
      : {
          tone: answer.success ? "ok" : "no",
          message: answer.message || (answer.success ? "Hired." : "The server refused."),
          command: answer.command || "",
        };
  } catch (error) {
    hireResult = { tone: "err", message: "Hire request failed: " + error.message, command: "" };
  }
  hireInFlight = false;
  // A hire changes both halves of the page: the contract appears in the game
  // store and the pilot's remaining allowance drops.
  await Promise.all([pollHiring(), poll()]);
}

el("hire").addEventListener("click", (event) => {
  if (event.target.closest('[data-drawer="hire"]')) {
    hireOpen = !hireOpen;
    renderHiring();
    return;
  }
  const button = event.target.closest("button[data-crew], button[data-role]");
  if (!button || button.disabled) return;
  const pilot = chosenPilot();
  if (!pilot) return;
  sendHire(button.dataset.crew
    ? { characterID: pilot.characterID, crewTypeID: button.dataset.crew }
    : { characterID: pilot.characterID, role: button.dataset.role });
});

export async function pollHiring() {
  try {
    const response = await fetch("api/hiring", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    hiring = await response.json();
  } catch (error) {
    hiring = { online: false, error: "Cannot reach the panel server: " + error.message };
  }
  renderContext();
  // A hire in flight owns the section; repainting under it would re-enable the
  // buttons mid-request. The sandbox is drawn from the same context and has the
  // same rule.
  if (!hireInFlight) renderHiring();
  if (!ratInFlight) renderRats();
}

