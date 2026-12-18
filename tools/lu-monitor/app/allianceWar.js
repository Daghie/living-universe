// ---- The alliance war ----
// The two AI alliances, their fleets and their ore: the Conflict workspace's
// war card. This was the Alliances tab. It is the one view that cannot fall back
// to the database: the alliance AI keeps everything in memory, so a stopped
// server means no data rather than stale data, and the card says so instead of
// showing an empty war.
//
// An alliance fleet is the alliance AI's own record, not a Living Universe
// flight, so its ID is printed rather than linked: the fleet inspector reads
// the population's flights and would not find it. Its system is a link.

import { el, esc } from "./core.js";
import { entLink } from "./links.js";

let alliances = null;

const ROLE_LABEL = { mining: "Mining", defence: "Defence", raid: "Raid" };

function fleetStateClass(fleet) {
  if (fleet.state === "lost") return "ally-lost";
  if (fleet.spawnFailed) return "ally-broken";
  if (fleet.state === "engaging") return "ally-fighting";
  if (fleet.state === "transiting") return "ally-moving";
  return "";
}

// What the Hulls column says. The three cases are genuinely different and
// used to read the same: real hulls on grid, a fleet that is deliberately
// virtual because nobody is in its system, and a fleet whose spawn failed --
// which is the one that sends you to an empty belt.
function fleetHullText(fleet) {
  if (fleet.spawnFailed) {
    const retry = Math.ceil((fleet.retryInMs || 0) / 1000);
    return "spawn failed" + (retry > 0 ? ", retry " + retry + "s" : "");
  }
  if (fleet.materialized) return fleet.hulls + "/" + fleet.expectedHulls + " hulls";
  return "virtual";
}

function renderFleetRow(fleet) {
  const where = entLink("system", fleet.systemID, fleet.systemName || ("system " + fleet.systemID));
  const place = fleet.beltName ? esc(fleet.beltName) : where;
  // A fleet away from home is the interesting one, so it gets the system name
  // even when it is sitting on a named belt.
  const location = fleet.awayFromHome
    ? where + (fleet.beltName ? " &middot; " + esc(fleet.beltName) : "")
    : place;
  const hulls = fleetHullText(fleet);
  const cargo = fleet.role === "mining" && fleet.cargoVolumeM3 > 0
    ? '<span class="ally-cargo">' + fleet.cargoVolumeM3.toLocaleString() +
      " m&sup3; (" + fleet.cargoFillPercent + "%)</span>"
    : "";
  return '<tr class="' + fleetStateClass(fleet) + '">' +
    "<td>" + esc(fleet.fleetID) + "</td>" +
    "<td>" + esc(fleet.activity) + "</td>" +
    "<td>" + location + "</td>" +
    '<td class="ally-hulls">' + esc(hulls) + "</td>" +
    "<td>" + cargo + "</td>" +
    "</tr>";
}

function renderAllianceCard(alliance) {
  const counts = Object.keys(ROLE_LABEL).map((role) => {
    const entry = (alliance.fleetCounts || {})[role] || { live: 0, cap: 0 };
    return '<span class="chip">' + ROLE_LABEL[role] + " " + entry.live + "/" + entry.cap + "</span>";
  }).join("");

  const fleetRows = Object.keys(ROLE_LABEL).flatMap((role) => {
    const entries = (alliance.fleets || {})[role] || [];
    if (!entries.length) return [];
    return ['<tr class="ally-group"><td colspan="5">' + ROLE_LABEL[role] + "</td></tr>"]
      .concat(entries.map(renderFleetRow));
  }).join("");

  const stats = alliance.stats || {};
  const security = alliance.homeSecurity === null || alliance.homeSecurity === undefined
    ? "" : " (" + alliance.homeSecurity.toFixed(1) + ")";

  return '<div class="card ally-card">' +
    '<div class="ally-head">' +
      "<h2>" + esc(alliance.allianceName) + ' <span class="ticker">[' +
        esc(alliance.allianceTicker) + "]</span></h2>" +
      '<div class="ally-home">Home: ' +
        entLink("system", alliance.homeSystemID, alliance.homeSystemName || "unknown") + security +
        (alliance.fortizarStructureID
          ? ' &middot; Fortizar <span class="mono">' + alliance.fortizarStructureID + "</span>"
          : ' &middot; <span class="warn">no fortizar</span>') +
        (alliance.enemyTicker ? " &middot; at war with " + esc(alliance.enemyTicker) : "") +
      "</div>" +
    "</div>" +
    '<div class="chips">' + counts + "</div>" +
    '<div class="ally-ledger">' +
      '<div><span class="k">Ore delivered</span><span class="v">' +
        (alliance.totalOreUnits || 0).toLocaleString() + " units</span></div>" +
      '<div><span class="k">Volume</span><span class="v">' +
        (alliance.totalOreVolumeM3 || 0).toLocaleString() + " m&sup3;</span></div>" +
      '<div><span class="k">Deliveries</span><span class="v">' +
        (alliance.deliveryCount || 0) + "</span></div>" +
      '<div><span class="k">In holds</span><span class="v">' +
        (alliance.inTransitOreVolumeM3 || 0).toLocaleString() + " m&sup3;</span></div>" +
    "</div>" +
    '<div class="ally-stats">' +
      "Raids " + (stats.raidsDispatched || 0) +
      " &middot; Defences " + (stats.defencesDispatched || 0) +
      " &middot; Fleets raised " + (stats.fleetsSpawned || 0) +
      " &middot; Fleets lost " + (stats.fleetsLost || 0) +
      " &middot; Hulls lost " + (stats.hullsLost || 0) +
    "</div>" +
    (fleetRows
      ? '<table class="ally-fleets"><thead><tr><th>Fleet</th><th>Doing</th>' +
        "<th>Where</th><th>Hulls</th><th>Ore</th></tr></thead><tbody>" +
        fleetRows + "</tbody></table>"
      : '<div class="empty">No fleets standing.</div>') +
    "</div>";
}

// Staging a battle is the Sandbox's, which acts on the acting character's grid:
// the button opens the slide-over rather than doing anything itself.
const STAGE = '<div class="allyacts"><button type="button" class="ibtn warnact" data-sandbox="battle">' +
  "Stage a battle&hellip;</button><span class=\"inote\">Opens the Sandbox. A staged battle " +
  "is not a war fleet: no cap, cooldown or ore ledger here moves because of it.</span></div>";

export function renderAllianceWar() {
  if (!alliances) return;
  if (!alliances.running) {
    el("allycards").innerHTML = "";
    el("allymessage").innerHTML = '<div class="empty">' +
      esc(alliances.reason || "The alliance AI is not running.") + " There is no war to draw: " +
      "the alliance AI keeps its war in memory, so a server without it has no fleets, caps or " +
      "ore ledger to report, not an empty one.</div>" + STAGE;
    return;
  }
  if (!alliances.bootstrapped) {
    el("allymessage").innerHTML = '<div class="errbox">The alliance AI is running but has not ' +
      "finished standing its alliances up. It retries every tick; if this stays, check the " +
      "server log for [AllianceAI].</div>";
  } else {
    el("allymessage").innerHTML = "";
  }
  el("allycards").innerHTML = (alliances.alliances || []).map(renderAllianceCard).join("") + STAGE;
}

// The headline strip's line about the war, or "" before there is one to name.
export function allianceWarSummary() {
  if (!alliances) return { value: "--", note: "not read yet" };
  if (!alliances.running) return { value: "off", note: alliances.reason || "the alliance AI is not running", tone: "muted" };
  const sides = alliances.alliances || [];
  if (!sides.length) return { value: "none", note: "no alliance stood up yet", tone: "muted" };
  return {
    value: sides.map((side) => esc(side.allianceTicker || side.allianceName)).join(" vs "),
    note: sides.map((side) => esc(side.allianceTicker || "") + " raids " +
      ((side.stats || {}).raidsDispatched || 0)).join(" &middot; "),
  };
}

// Answers whether the war was read, for the workspace's source line.
export async function pollAllianceWar() {
  try {
    const response = await fetch("api/alliance", { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const next = await response.json();
    // The bridge answers `online: false` when the server is down. Keeping the
    // last good war on screen beats blanking it during a restart.
    if (next && next.online === false) {
      if (!alliances) {
        el("allymessage").innerHTML = '<div class="empty">The bridge is down, and the alliance AI ' +
          "keeps its war in memory, so there is nothing to show until the server is back.</div>";
      }
      return false;
    }
    alliances = next;
  } catch (error) {
    if (!alliances) {
      el("allymessage").innerHTML = '<div class="errbox">Cannot reach the panel server: ' +
        esc(error.message) + "</div>";
    }
    return false;
  }
  renderAllianceWar();
  return true;
}

