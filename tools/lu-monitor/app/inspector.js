// ---- The inspector ----
// One column on the right that opens any entity the page mentions: a system, a
// fleet, a pilot, a corporation, a base, a hunt, a crew, a faction or a battle. It is a sibling of
// the tabs rather than part of any of them, so switching tab leaves it where it
// is, and following fleet -> member -> fit -> corporation never needs a search.
//
// It reads routes the tabs already read, and only one of them per poll: the
// route behind the tab the inspector is showing. Each entity type has one
// renderer returning `{ head, tabs, body, actions, mapTarget }`; `mapTarget` is
// what the Atlas rings: every render tells it, and its action bar can centre it.

import { POLL_MS, duration, el, esc, iskShort, noteRead, paint, secClass } from "./core.js";
import { createHistory, formatHash, parseHash } from "./entityRouter.js";
import { baseID, entLink, installLinks, systemRef } from "./links.js";
import { artProblem, fitLabel, loadArt, thumb } from "./art.js";
import { chosenPilot, hiring } from "./hiring.js";
import { frozen, hashWorkspace, pollHiringAndFollow, selectLinkedView, selectTab } from "./shell.js";
import { MS_NAME, MS_SEC, mapIndexOf, mapRegionName, mapSystemAt, requestTeleport } from "./map.js";
import {
  FLEET_STATES, entityIconMarkup, fleetHoldMarkup, fleetIconMarkup, fleetThreatText, normalizeFleet,
} from "./territoryMap.js";
import { RING_FAMILIES, cargoMarkup, ringMarkup } from "./fitting.js";
import { gridMarkup, trafficMarkup } from "./systemTraffic.js";
import { openSandbox } from "./sandbox.js";
import { ORDER_VERBS_BY_ROLE, POSITION_BOUND_VERBS } from "./crews.js";
import { atlasFollowFleet, atlasInspectorChanged, atlasPaintCorp, atlasPaintFaction, atlasShowTarget } from "./atlas.js";
import { toggleWatch, watchButtonMarkup } from "./watch.js";
import {
  battleReportMarkup, battleSubtitle, battleTitle, moveBattleGroup, resetBattleSides,
} from "./battles.js";

const history = createHistory();
// url -> { good, goodAtMs, problem }. `good` is the last answer that could be
// drawn; `problem` is why the latest one could not. Both are kept so a bridge
// that drops mid-read leaves the last numbers on screen, marked, and a bridge
// that was never reached says so instead of drawing zeros.
const reads = new Map();
// ref -> the display name last seen for it, for crumbs and for the head while
// the first read is in the air.
const names = new Map();
let wide = false;
let linkNote = "";
let action = null;          // { ref, tone, message, command }
let actionInFlight = false;
// Set by the close button. The history is kept, so the next thing opened can
// still go back to what was open before.
let closed = false;

const current = () => (closed ? null : history.current());

const refOf = (entry) => entry.type + ":" + entry.id;
const remember = (type, id, name) => { if (name) names.set(type + ":" + id, String(name)); };
// flightID -> what its icon is drawn from: the kind and the lead hull. Kept so a
// fleet's crumb wears its header's icon after the column has moved on.
const fleetLooks = new Map();

function iconFor(entry, size) {
  if (entry.type !== "fleet") return entityIconMarkup(entry.type, size);
  return fleetIconMarkup(fleetLooks.get(entry.id) || null, size);
}

function ago(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "unknown";
  const seconds = Math.max(0, Math.round(Number(ms) / 1000));
  if (seconds < 60) return seconds + "s ago";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m ago";
  return Math.floor(seconds / 3600) + "h " + Math.floor((seconds % 3600) / 60) + "m ago";
}

function starOf(systemID) {
  return mapSystemAt(mapIndexOf(systemID));
}

function systemName(systemID, fallback) {
  const star = starOf(systemID);
  return (star && star[MS_NAME]) || fallback || (systemID ? "System " + systemID : "unknown");
}

// A system link from an ID and whatever name the answer carried.
function sysLink(systemID, name, security) {
  if (!systemID) return '<span class="muted">unknown</span>';
  const star = starOf(systemID);
  const sec = security !== undefined && security !== null ? security : star ? star[MS_SEC] : null;
  remember("system", systemID, name || (star && star[MS_NAME]));
  return entLink("system", systemID, systemName(systemID, name)) +
    (sec === null || sec === undefined ? ""
      : ' <span class="' + secClass(sec) + '">' + Number(sec).toFixed(1) + "</span>");
}

function corpLink(corporationID, name) {
  remember("corp", corporationID, name);
  return entLink("corp", corporationID, name || (corporationID ? "Corporation " + corporationID : "none"));
}

function fleetLink(flightID, label) {
  return entLink("fleet", flightID, label || names.get("fleet:" + flightID) || flightID);
}

const kv = (rows) => '<dl class="ikv">' + rows.filter(Boolean).map(([k, v]) =>
  "<dt>" + esc(k) + "</dt><dd>" + (v === "" || v === null || v === undefined ? '<span class="muted">--</span>' : v) +
  "</dd>").join("") + "</dl>";

const note = (text, tone) => '<div class="icallout' + (tone ? " " + tone : "") + '">' + text + "</div>";
const empty = (text) => '<div class="empty">' + esc(text) + "</div>";
// The fleet lookup's state in a word, for a fleet that is not out: "" while it is.
const fleetStatusText = (data) => ({ docked: "docked", lost: "lost", gone: "gone" })[data && data.status] || "";

// ---- reading ----

// Why an answer cannot be drawn, or "" when it can. The bridge-down shape has
// no `available` and no lists, which is the whole reason this is checked before
// any renderer reads a count: a missing list read as zero is the lie this
// column exists not to tell.
function problemWith(answer) {
  if (!answer || typeof answer !== "object") return "The answer was not readable.";
  if (answer.online === false) {
    return "The bridge is down: " + (answer.error || "the server is not running") + ".";
  }
  if (answer.available === false) {
    return answer.reason || answer.message || "The server has nothing to read here yet.";
  }
  return "";
}

async function readRoute(url) {
  const before = reads.get(url) || { good: null, goodAtMs: 0, problem: "" };
  let next;
  try {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const answer = await response.json();
    const problem = problemWith(answer);
    if (!problem) noteRead(url, answer);
    next = problem
      ? { good: before.good, goodAtMs: before.goodAtMs, problem }
      : { good: answer, goodAtMs: Date.now(), problem: "" };
  } catch (error) {
    next = {
      good: before.good,
      goodAtMs: before.goodAtMs,
      problem: "Cannot reach the panel server: " + (error.message || error) + ".",
    };
  }
  reads.set(url, next);
  return next;
}

// ---- renderers ----
//
// Each takes the entity, the tab and the read for that tab's route, and
// returns what the column draws. `read.good` is null until something could be
// drawn; the column prints `read.problem` in that case and never calls the
// body with nothing.

const RENDERERS = {
  system: {
    tabs: [["overview", "Overview"], ["traffic", "Traffic"], ["activity", "Activity"], ["gas", "Gas sites"], ["grid", "Grid"]],
    route(id, tab) {
      if (tab === "traffic") return "api/bots?system=" + encodeURIComponent(id);
      if (tab === "gas") return "api/gas-sites?system=" + encodeURIComponent(id);
      // The acting character's grid: their ship and what they have locked.
      // Nobody logged in still names a route, which answers "no character".
      if (tab === "grid") return "api/fit?characterID=" + ((chosenPilot() || {}).characterID || 0);
      if (tab === "activity") return "api/fleets?all=1";
      return "api/territory";
    },
    head(id, data) {
      const star = starOf(id);
      const fromData = data && (data.system || (data.areas || []).find((a) => String(a.systemID) === id));
      const name = (star && star[MS_NAME]) || (fromData && (fromData.name || fromData.systemName)) ||
        names.get("system:" + id);
      const sec = star ? star[MS_SEC] : fromData ? fromData.security : null;
      const region = star ? mapRegionName(star) : fromData && fromData.region;
      return {
        title: name || "System " + id,
        sub: (sec === null || sec === undefined ? ""
          : '<span class="' + secClass(sec) + '">' + Number(sec).toFixed(1) + "</span> ") +
          esc(region || ""),
      };
    },
    body(id, tab, data) {
      const systemID = Number(id);
      if (tab === "traffic") {
        for (const flight of data.flights || []) {
          remember("fleet", flight.flightID, (flight.corporationName || flight.familyLabel) + " " +
            (flight.familyLabel || ""));
        }
        return trafficMarkup(data, ago);
      }
      if (tab === "grid") return gridMarkup(data, chosenPilot(), systemID);
      if (tab === "gas") {
        const rows = data.sites || [];
        return note(data.note || "Gas sites are anomalies visible without probes.") +
          (rows.length ? rows.map(site => "<h4>" + esc(site.name) + "</h4>" +
            note(site.risk) + kv([
              ["Status", esc(site.lifecycleState)],
              ["Remaining gas", esc(Number(site.remainingVolumeM3 || 0).toLocaleString()) + " m&sup3;"],
              ["Value band", esc(site.valueBand || "Legacy") + (site.legacy ? " &middot; legacy site draining" : "")],
              ...(site.respawnAtMs ? [["Replacement no earlier than", esc(new Date(site.respawnAtMs).toLocaleString())]] : []),
            ]) + '<div class="irows">' + (site.clouds || []).map(cloud =>
              '<div class="irow">' + esc(cloud.name) + '<span class="r">' +
              esc(Number(cloud.remainingQuantity).toLocaleString()) + " / " +
              esc(Number(cloud.originalQuantity).toLocaleString()) + " units</span></div>").join("") + "</div>").join("")
            : empty("No gas site is present in this system."));
      }
      if (tab === "activity") {
        const here = [];
        const passing = [];
        for (const raw of data.fleets || []) {
          const row = normalizeFleet(raw, null);
          remember("fleet", row.flightID, row.label);
          if (row.systemID === systemID) here.push(row);
          else if (row.routeSystemIDs.includes(systemID)) passing.push(row);
        }
        const list = (rows) => '<div class="irows">' + rows.map((row) =>
          '<div class="irow">' + fleetLink(row.flightID, row.label) +
          '<span class="r">' + esc((FLEET_STATES[row.state] || ["", row.state])[1]) + " &middot; " +
          row.pilotCount + " ship" + (row.pilotCount === 1 ? "" : "s") + "</span></div>").join("") + "</div>";
        return "<h4>Fleets here <span class=\"r\">" + here.length + "</span></h4>" +
          (here.length ? list(here) : empty("No fleet is in this system now.")) +
          "<h4>Routed through <span class=\"r\">" + passing.length + "</span></h4>" +
          (passing.length ? list(passing) : empty("No fleet's route passes through here."));
      }
      const area = (data.areas || []).find((a) => Number(a.systemID) === systemID);
      const bases = [];
      const claims = [];
      for (const territory of data.territories || []) {
        remember("corp", territory.corporationID, territory.corporationName);
        const claimed = territory.geography && (territory.geography.claimedSystemIDs || []).map(Number);
        if (claimed && claimed.includes(systemID)) claims.push(territory);
        for (const base of territory.bases || []) {
          if (Number(base.systemID) === systemID) bases.push({ base, territory });
        }
      }
      const hunts = (data.hunts || []).filter((hunt) =>
        Number(hunt.contactSystemID) === systemID || Number(hunt.homeSystemID) === systemID);
      return "<h4>Activity</h4>" + (area
        ? kv([
          ["Heat", esc(Number(area.weight || 0).toFixed(1))],
          ["Losses", esc(area.losses)],
          ["Sightings", esc(area.sightings)],
          ["Hunts", esc(area.hunts)],
          ["Last activity", esc(ago(area.ageMs))],
        ]) + note("Heat decays with a half-life of " + esc(duration(data.halfLifeMs)) +
          " over a " + esc(duration(data.windowMs)) + " window.")
        : empty("Nothing has happened here inside the activity window.")) +
        "<h4>Claimed by <span class=\"r\">" + claims.length + "</span></h4>" +
        (claims.length ? '<div class="irows">' + claims.map((t) =>
          '<div class="irow">' + corpLink(t.corporationID, t.corporationName) +
          '<span class="r">' + (t.factionID && t.factionName ? factionLink(t.factionID, t.factionName)
            : esc(t.factionName || "")) + "</span></div>").join("") + "</div>"
          : empty("No corporation claims this system.")) +
        "<h4>Bases <span class=\"r\">" + bases.length + "</span></h4>" +
        (bases.length ? '<div class="irows">' + bases.map(({ base, territory }) => {
          const id = baseID(base.stationID, territory.corporationID);
          remember("base", id, base.stationName);
          return '<div class="irow">' + entLink("base", id, base.stationName || "Station " + base.stationID) +
            '<span class="r">' + esc(base.kind || "") + " &middot; " +
            corpLink(territory.corporationID, territory.corporationName) + "</span></div>";
        }).join("") + "</div>" : empty("No base here.")) +
        (hunts.length ? "<h4>Hunts <span class=\"r\">" + hunts.length + "</span></h4>" +
          '<div class="irows">' + hunts.map((hunt) => '<div class="irow">' +
            entLink("hunt", hunt.huntID, "Hunt by " + (hunt.corporationName || "corporation " + hunt.corporationID)) +
            '<span class="r">' + esc(hunt.status || "") + " &middot; " + esc(fitLabel(hunt.phase) || "") +
            "</span></div>").join("") + "</div>" : "");
    },
    actions(id, data) {
      const systemID = Number(id);
      const place = systemName(systemID, names.get("system:" + id));
      return { teleport: { systemID, place }, rats: { systemID, place } };
    },
  },

  fleet: {
    tabs: [["overview", "Overview"], ["members", "Members"], ["route", "Route"]],
    // One fleet by flight ID, in any state. /api/fleets leaves out a fleet docked
    // in its berth, so every link to one used to land on "not in the current read".
    route(id) { return "api/fleet?id=" + encodeURIComponent(id); },
    find(id, data) {
      const raw = data && data.fleet && String(data.fleet.flightID) === id ? data.fleet : null;
      return raw ? normalizeFleet(raw, null) : null;
    },
    head(id, data) {
      const row = data && this.find(id, data);
      if (row) {
        remember("fleet", id, row.label);
        fleetLooks.set(id, { kind: row.kind, members: row.members.slice(0, 1) });
      }
      const status = fleetStatusText(data);
      return {
        title: row ? row.label : names.get("fleet:" + id) || "Fleet " + id,
        sub: status
          ? '<span class="badge b-hold">' + esc(status) + "</span> " + esc((row && row.homeCorporationName) || "")
          : row
            ? '<span class="badge ' + esc((FLEET_STATES[row.state] || ["b-move"])[0]) + '">' +
              esc((FLEET_STATES[row.state] || ["", row.state])[1]) + "</span> " +
              esc(row.homeCorporationName || "")
            : '<span class="cref">' + esc(id) + "</span>",
      };
    },
    body(id, tab, data) {
      const row = this.find(id, data);
      if (!row) {
        return data && data.status === "lost"
          ? kv([["State", "Lost at " + sysLink(data.systemID)]]) +
            note("The fleet is no longer in the population. Its last loss is in the Conflict workspace.")
          : empty("Gone. No fleet " + id + " is in the population now, and the loss log has no " +
            "record of it: it may have been retired by a population resize.");
      }
      if (tab === "members") {
        return "<h4>Members <span class=\"r\">" + row.members.length + "</span></h4>" +
          '<div class="irows">' + row.members.map((member) => '<div class="irow">' +
            thumb("ico sm", "icon", member.shipTypeID) +
            entLink("pilot", member.actorID, member.hull || member.actorID, { tab: "fit" }) +
            '<span class="r">' + esc([fitLabel(member.role), fitLabel(member.skillTier),
              member.carryingCargo ? "carrying" : ""].filter(Boolean).join(" · ")) + "</span></div>").join("") +
          "</div>" + note("A member is named once its fit is read. Open one to see who is flying it.");
      }
      if (tab === "route") {
        if (!row.routeSystemIDs.length) return empty("This fleet has no route: it is where it works.");
        return '<div class="irows">' + row.routeSystemIDs.map((systemID, index) =>
          '<div class="irow' + (index === row.routeIndex ? " here" : index < row.routeIndex ? " done" : "") + '">' +
          sysLink(systemID) + '<span class="r">' +
          (index === row.routeIndex ? "here" : index < row.routeIndex ? "passed" : "") + "</span></div>").join("") +
          "</div>" + note("Where a fleet is comes from the runtime's own flight record. Exact positions are " +
            "a diagnostic, not intelligence: nobody in game could see this.");
      }
      const hold = fleetHoldMarkup(row);
      const holdNote = row.gas
        ? note("Gas enters each pilot’s hold after completed cycles; station stock receives it on delivery.")
        : row.kind === "mining" && row.state === "working"
        ? note("A wing at work has no hold yet: its ore is credited in one step when the duty ends.")
        : row.kind === "freight" && !row.cargo.length
          ? note("No manifest on record. That is not an empty hold: the job has not named its cargo.")
          : row.kind === "escort"
            ? note("An escort carries no manifest. The cargo is in the hull it is guarding.")
            : "";
      return kv([
        ["State", data.status === "docked" ? "Docked in " + sysLink(data.systemID || row.systemID)
          : data.status === "lost" ? "Lost at " + sysLink(data.systemID)
            : esc((FLEET_STATES[row.state] || ["", row.state])[1])],
        row.state === "threatened" ? ["Attackers", esc(fleetThreatText(row))] : null,
        ["Job", esc(fitLabel(row.family) || row.kind)],
        ["Corporation", corpLink(row.corporationID, row.homeCorporationName)],
        ["System", sysLink(row.systemID)],
        row.nextSystemID ? ["Next", sysLink(row.nextSystemID)] : null,
        row.homeSystemID ? ["Home", sysLink(row.homeSystemID)] : null,
        ["Ships", esc(row.pilotCount) + (row.materialized ? " &middot; real hulls" : " &middot; virtual")],
        row.dutyAnchorName ? ["Working", esc(row.dutyAnchorName)] : null,
        row.gas ? ["Gas trip", esc(fitLabel(row.gas.status))] : null,
        row.gas ? ["Gas site", esc(row.gas.siteName) + " in " + sysLink(row.gas.siteSystemID)] : null,
        row.gas ? ["Gas", esc(row.gas.typeName || "Gas")] : null,
        row.gas ? ["Requested / aboard / delivered", esc(row.gas.requestedUnits) + " / " +
          esc(row.gas.heldUnits) + " / " + esc(row.gas.deliveredUnits) + " units"] : null,
        row.gas && row.gas.lostUnits ? ["Lost to wrecks", esc(row.gas.lostUnits) + " units"] : null,
        row.gas ? ["Delivery", esc(row.gas.destinationStationName || "Station " + row.gas.destinationStationID) +
          " in " + sysLink(row.gas.destinationSystemID)] : null,
        row.gas && row.gas.holdUntilMs > Date.now() ? ["Task held", "Resumes in " + esc(duration(row.gas.holdUntilMs - Date.now()))] : null,
        row.gas && row.gas.crewRecoveryPhase ? ["Crew recovery", esc(fitLabel(row.gas.crewRecoveryPhase))] : null,
        row.gas && row.gas.blocker ? ["Waiting", esc(fitLabel(row.gas.blocker))] : null,
        row.cargoValueISK ? ["Shipment", esc(iskShort(row.cargoValueISK)) + " ISK"] : null,
        row.escortsFlightID ? ["Escorting", fleetLink(row.escortsFlightID)] : null,
        row.contactFlightIDs.length ? ["In contact with",
          row.contactFlightIDs.map((flightID) => fleetLink(flightID)).join(", ")] : null,
        row.guardFlightIDs.length ? ["Guarded by",
          row.guardFlightIDs.map((flightID) => fleetLink(flightID)).join(", ")] : null,
      ]) + (hold ? "<h4>Hold</h4>" + hold : "") + holdNote;
    },
    actions(id, data) {
      const row = data && this.find(id, data);
      if (!row) return {};
      return {
        teleport: {
          systemID: row.systemID,
          // A working mining wing lands you on its belt, not at the gate.
          anchorID: row.dutyAnchorID,
          flightID: row.flightID,
          place: row.dutyAnchorID ? row.dutyAnchorName || "the belt it is working" : systemName(row.systemID),
          caveat: row.state === "transit" || row.state === "returning"
            ? "It is under way: you arrive where it is now, not where it is going."
            : !row.materialized ? "Its hulls are virtual; arriving is what makes the server render them." : "",
        },
      };
    },
  },

  pilot: {
    tabs: [["fit", "Fit"], ["cargo", "Cargo"], ["pilot", "Pilot"]],
    // One route for all three tabs. /api/pilots has no actor filter, and the fit
    // answer already carries the pilot's corporation, job, fleet and route.
    route(id) { return "api/fitdetail?actorID=" + encodeURIComponent(id); },
    head(id, data) {
      const ship = data && data.ship;
      if (ship) remember("pilot", id, ship.pilotName || ship.shipLabel);
      return {
        title: (ship && (ship.pilotName || ship.shipLabel)) || names.get("pilot:" + id) || "Pilot " + id,
        sub: ship ? esc([ship.typeName, ship.corporationName || ship.factionName].filter(Boolean).join(" · "))
          : '<span class="cref">' + esc(id) + "</span>",
      };
    },
    body(id, tab, data) {
      const ship = data.ship;
      if (!ship) return empty(data.reason || "No pilot " + id + " in the current population.");
      if (tab === "cargo") {
        return cargoMarkup(ship.cargo) + (ship.virtual
          ? note("Virtual: these holds are the doctrine's, and become this pilot's when the ship materialises.")
          : "");
      }
      if (tab === "pilot") {
        return kv([
          ["Corporation", corpLink(ship.corporationID, ship.corporationName)],
          ["Faction", esc(ship.factionName || "")],
          ["Role", esc(fitLabel(ship.role))],
          ["Job", esc(fitLabel(ship.assignment) + (ship.onAnomaly && ship.assignment === "mining" ? " (Anomaly)" : ""))],
          ["Duty family", esc(fitLabel(ship.family))],
          ["Fleet", ship.flightID ? fleetLink(ship.flightID) : ""],
          ["System", sysLink(ship.systemID, ship.systemName, ship.security)],
          ["Destination", ship.destinationSystemID
            ? sysLink(ship.destinationSystemID, ship.destinationSystemName) +
              (ship.destinationArrived ? ' <span class="muted">(arrived)</span>' : "") : ""],
          ["Home", ship.homeSystemID ? sysLink(ship.homeSystemID, ship.homeSystemName) : ""],
          ["Doing", esc(fitLabel(ship.phase) || "")],
          ["Hull", esc(ship.typeName || "")],
          ["Class", esc(ship.groupName || "")],
          ["Ship name", esc(ship.shipName || ship.shipLabel || "")],
          ["Doctrine", esc(ship.doctrineID || "")],
          ["Loadout", esc(ship.loadoutName || "")],
          ["Presence", ship.virtual ? "virtual" : "real hull"],
        ]) + note(ship.virtual
          ? "Virtual. Everything above is real; the fit is the doctrine's, and becomes this " +
            "pilot's the moment they materialise."
          : "A real hull in a real scene, so the fit is this ship's own: its damage, its " +
            "offline modules and what is actually in its holds.");
      }
      return fitBody(ship);
    },
    actions(id, data) {
      const ship = data && data.ship;
      if (!ship) return {};
      return {
        teleport: {
          systemID: Number(ship.systemID) || 0,
          flightID: ship.flightID || "",
          place: ship.systemName || systemName(ship.systemID),
        },
      };
    },
  },

  corp: {
    tabs: [["overview", "Overview"], ["fleets", "Fleets"], ["territory", "Territory"]],
    route(id, tab) {
      if (tab === "territory") return "api/territory";
      return tab === "fleets" ? "api/fleets?corp=" + encodeURIComponent(id) : "api/industry";
    },
    find(id, data) {
      return (data.corporations || []).find((row) => String(row.corporationID) === id) || null;
    },
    head(id, data) {
      const row = data && this.find(id, data);
      const fleetName = data && (data.fleets || []).map((f) => f.homeCorporationName).find(Boolean);
      const name = (row && row.corporationName) || fleetName || names.get("corp:" + id);
      remember("corp", id, name);
      return { title: name || "Corporation " + id, sub: '<span class="cref">' + esc(id) + "</span>" };
    },
    body(id, tab, data) {
      if (tab === "territory") return corpTerritoryBody(id, data);
      if (tab === "fleets") {
        const rows = (data.fleets || []).map((raw) => normalizeFleet(raw, null));
        if (!rows.length) return empty("This corporation has no fleet out.");
        return '<div class="irows">' + rows.map((row) => {
          remember("fleet", row.flightID, row.label);
          return '<div class="irow">' + fleetLink(row.flightID, row.label) + '<span class="r">' +
            esc((FLEET_STATES[row.state] || ["", row.state])[1]) + " &middot; " + sysLink(row.systemID) +
            "</span></div>";
        }).join("") + "</div>";
      }
      const row = this.find(id, data);
      if (!row) return empty("Corporation " + id + " runs no industry the chain can see.");
      const bases = (row.operationalTerritory && row.operationalTerritory.bases) || [];
      return (data.running === true ? ""
        : note("The server is not running, so this is the saved world rather than a live read.", "warnc")) +
        kv([
          ["Headquarters", row.hqSystemID ? sysLink(row.hqSystemID, row.hqSystemName) : ""],
          ["Stations", esc(row.stationCount)],
          ["Jobs", esc(row.activeJobs) + " active &middot; " + esc(row.stalledJobs) + " stalled"],
          ["Built, last day", esc(row.unitsBuiltLastDay) + " units in " + esc(row.jobsBuiltLastDay) + " jobs"],
          ["Losses", row.losses ? esc(row.losses.total) + " &middot; " + esc(row.losses.lastDay) + " last day"
            : '<span class="muted">not read</span>'],
          ["Replacement cover", row.replacement ? esc(row.replacement.coveragePercent) + "% of " +
            esc(row.replacement.pilots) + " pilots" : '<span class="muted">not read</span>'],
        ]) +
        "<h4>Bases <span class=\"r\">" + bases.length + "</span></h4>" +
        (bases.length ? '<div class="irows">' + bases.map((base) => {
          const key = baseID(base.stationID, id);
          remember("base", key, base.stationName);
          return '<div class="irow">' + entLink("base", key, base.stationName || "Station " + base.stationID) +
            '<span class="r">' + esc(base.kind || "") + " &middot; " + sysLink(base.systemID, base.systemName) +
            "</span></div>";
        }).join("") + "</div>" : empty("No base on record."));
    },
    actions() { return { go: [["economy", "Open in Economy"]], paint: true }; },
  },

  base: {
    tabs: [["overview", "Overview"]],
    route() { return "api/territory"; },
    find(id, data) {
      const [stationID, corporationID] = id.split("-").map(Number);
      const territory = (data.territories || []).find((t) => Number(t.corporationID) === corporationID);
      const base = territory && (territory.bases || []).find((b) => Number(b.stationID) === stationID);
      return base ? { base, territory } : null;
    },
    head(id, data) {
      const found = data && this.find(id, data);
      if (found) remember("base", id, found.base.stationName);
      return {
        title: (found && found.base.stationName) || names.get("base:" + id) || "Base " + id,
        sub: found ? esc([fitLabel(found.base.kind), found.territory.corporationName].filter(Boolean).join(" · "))
          : '<span class="cref">' + esc(id) + "</span>",
      };
    },
    body(id, tab, data) {
      const found = this.find(id, data);
      if (!found) return empty("No base " + id + " in the current territory read.");
      const { base, territory } = found;
      return kv([
        ["Corporation", corpLink(territory.corporationID, territory.corporationName)],
        ["System", sysLink(base.systemID, base.systemName, base.security)],
        ["Kind", esc(fitLabel(base.kind))],
        ["Standing", base.hosted
          ? "hosted by " + esc(base.hostCorporationName || "an ally") : esc(fitLabel(base.permission))],
        base.supplyStatus ? ["Supply", esc(fitLabel(base.supplyStatus))] : null,
        base.stagingJumps !== undefined ? ["Staging jumps", esc(base.stagingJumps)] : null,
        ["Operates in", esc((base.operatingSystemIDs || []).length) + " systems"],
        (base.deploymentFlightIDs || []).length ? ["Deployed",
          base.deploymentFlightIDs.map((flightID) => fleetLink(flightID)).join(", ")] : null,
        base.reason ? ["Chosen because", esc(base.reason)] : null,
      ]);
    },
    actions(id, data) {
      const found = data && this.find(id, data);
      if (!found) return {};
      return { teleport: { systemID: Number(found.base.systemID) || 0, place: found.base.systemName || systemName(found.base.systemID) } };
    },
  },

  hunt: {
    tabs: [["ledger", "Ledger"]],
    route() { return "api/territory"; },
    find(id, data) {
      return (data.hunts || []).find((hunt) => String(hunt.huntID) === id) || null;
    },
    head(id, data) {
      const hunt = data && this.find(id, data);
      const title = hunt ? "Hunt by " + (hunt.corporationName || "corporation " + hunt.corporationID) : null;
      remember("hunt", id, title);
      return {
        title: title || names.get("hunt:" + id) || "Hunt " + id,
        sub: hunt ? esc([hunt.status, fitLabel(hunt.phase)].filter(Boolean).join(" · "))
          : '<span class="cref">' + esc(id) + "</span>",
      };
    },
    body(id, tab, data) {
      const hunt = this.find(id, data);
      if (!hunt) {
        return empty("No hunt " + id + " in the current read. The territory read keeps the most " +
          "recent hunts, so an old one drops off.");
      }
      const trace = (hunt.trace || []).slice().reverse();
      return kv([
        ["Corporation", corpLink(hunt.corporationID, hunt.corporationName)],
        ["Leader", fleetLink(hunt.leaderFlightID)],
        (hunt.supportFlightIDs || []).length ? ["Support",
          hunt.supportFlightIDs.map((flightID) => fleetLink(flightID)).join(", ")] : null,
        ["From", sysLink(hunt.homeSystemID)],
        ["Contact", sysLink(hunt.contactSystemID)],
        ["Started", esc(ago(Date.now() - Number(hunt.startedAtMs)))],
        hunt.reason ? ["Reason", esc(hunt.reason)] : null,
      ]) + "<h4>Ledger <span class=\"r\">" + trace.length + " steps</span></h4>" +
        (trace.length ? '<div class="irows">' + trace.map((step) => '<div class="irow">' +
          "<b>" + esc(fitLabel(step.phase)) + "</b>" + (step.reason ? " " + esc(step.reason) : "") +
          '<span class="r">' + esc(ago(step.ageMs)) + "</span></div>").join("") + "</div>"
          : empty("No steps recorded."));
    },
    actions(id, data) {
      const hunt = data && this.find(id, data);
      if (!hunt) return {};
      const systemID = Number(hunt.contactSystemID || hunt.homeSystemID) || 0;
      return { teleport: { systemID, place: systemName(systemID) } };
    },
  },

  crew: {
    tabs: [["overview", "Overview"], ["orders", "Orders"]],
    route() { return "api/contracts"; },
    find(id, data) {
      return (data.contracts || []).find((contract) => String(contract.contractID) === id) || null;
    },
    head(id, data) {
      const contract = data && this.find(id, data);
      const title = contract && (contract.crewName || contract.packageName || "Contract #" + contract.serial);
      remember("crew", id, title);
      return {
        title: title || names.get("crew:" + id) || "Crew " + id,
        sub: contract ? esc([contract.stateLabel, contract.orderLabel].filter(Boolean).join(" · "))
          : '<span class="cref">' + esc(id) + "</span>",
      };
    },
    body(id, tab, data) {
      const contract = this.find(id, data);
      if (!contract) return empty("No crew " + id + " among your contracts.");
      const loc = contract.location || {};
      if (tab === "orders") {
        const verbs = ORDER_VERBS_BY_ROLE[String(contract.role || "")] || [];
        const bound = verbs.filter((verb) => POSITION_BOUND_VERBS[verb]);
        const owner = ((hiring && hiring.pilots) || []).find((pilot) =>
          pilot.characterID === (contract.owner && contract.owner.characterID));
        return kv([["Current order", esc(contract.orderLabel || contract.order)]]) +
          (bound.length
            ? note(esc(bound.map((verb) => verb[0].toUpperCase() + verb.slice(1)).join(" and ")) +
              (bound.length > 1 ? " bind" : " binds") + " to the ship " + (owner
                ? "<b>" + esc(owner.characterName) + "</b> is flying right now, in " +
                  sysLink(owner.systemID, owner.systemName, owner.security)
                : "the owner is flying, and the owner is not logged in") + ".", "warnc")
            : "") +
          '<div class="iline">Orders are given in My crews. ' +
          '<button type="button" class="golink" data-go="crews">Open My crews</button></div>';
      }
      const crew = contract.crew || {};
      return kv([
        ["Location", loc.navigation && loc.navigation.inTransit
          ? "in transit to " + systemRef(loc.navigation.destinationSystem) : systemRef(loc.currentSystem)],
        loc.assignedSystem ? ["Assigned", systemRef(loc.assignedSystem)] : null,
        loc.homeStation ? ["Home", esc(loc.homeStation.name)] : null,
        ["Ships", esc(crew.alive) + " of " + esc(crew.total) + (crew.hullLosses ? " &middot; " +
          esc(crew.hullLosses) + " hulls lost" : "")],
      ]) + ((crew.members || []).length
        ? "<h4>Crew</h4><div class=\"irows\">" + crew.members.map((member) => '<div class="irow">' +
          esc(member.pilotName || member.shipName || "pilot") + '<span class="r">' +
          esc(member.shipTypeName || "") + (member.state === "lost" ? " &middot; lost" : "") +
          "</span></div>").join("") + "</div>"
        : "");
    },
    actions(id, data) {
      const contract = data && this.find(id, data);
      const system = contract && contract.location && contract.location.currentSystem;
      if (!system) return { go: [["crews", "Open My crews"]] };
      return {
        teleport: { systemID: Number(system.id) || 0, place: system.name || systemName(system.id) },
        go: [["crews", "Open My crews"]],
      };
    },
  },

  // An empire, as its cooperating corporations add up: the runtime's operator
  // projection (livingFactionCooperationView), carried on the territory read the
  // page already makes. A faction has no place of its own, so no teleport; its
  // footprint is its corporations', which "Paint on Atlas" draws.
  faction: {
    tabs: [["overview", "Overview"], ["corporations", "Corporations"], ["territory", "Territory"]],
    route() { return "api/territory"; },
    find(id, data) {
      return (data.factions || []).find((row) => String(row.factionID) === id) || null;
    },
    head(id, data) {
      const faction = data && this.find(id, data);
      if (faction) remember("faction", id, faction.factionName);
      return {
        title: (faction && faction.factionName) || names.get("faction:" + id) || "Faction " + id,
        sub: faction
          ? esc((faction.specialties || []).length + " cooperating corporations")
          : '<span class="cref">' + esc(id) + "</span>",
      };
    },
    body(id, tab, data) {
      const faction = this.find(id, data);
      if (!faction) {
        return empty("No faction " + id + " in the territory read. Only the empires whose corporations " +
          "cooperate on patrols and escorts are reported.");
      }
      const specialties = faction.specialties || [];
      const caveat = note("Counts are recorded deployments and custody, not observed coverage: a planned " +
        "base is never counted as a staffed one." + (faction.industryWorkersIncluded === false
        ? " Industry workers are not included." : ""));
      if (tab === "corporations") {
        if (!specialties.length) return empty("No corporation cooperates for this faction.");
        return '<div class="irows">' + specialties.map((row) => '<div class="irow">' +
          corpLink(row.corporationID, row.corporationName) + '<span class="r">' +
          esc(fitLabel(row.specialty) || "") + " &middot; " + esc(row.pilots) + " pilots in " +
          esc(row.flights) + " flights</span>" +
          '<div class="isub">' + esc((row.bases || []).length) + " bases &middot; " + esc(row.available) +
          " available, " + esc(row.committed) + " committed, " + esc(row.grounded) + " grounded" +
          (row.shortagePilots ? ' &middot; <span class="warnv">' + esc(row.shortagePilots) +
            " waiting for hulls</span>" : "") + "</div></div>").join("") + "</div>" + caveat;
      }
      if (tab === "territory") {
        const unserved = (faction.unservedSystemIDs || []).map(Number).filter(Boolean);
        const unstaffed = [];
        for (const row of specialties) {
          for (const base of row.bases || []) {
            if (!base.flights) unstaffed.push({ base, row });
          }
        }
        return "<h4>Unserved systems <span class=\"r\">" + unserved.length + "</span></h4>" +
          (unserved.length ? '<div class="irows">' + unserved.map((systemID) =>
            '<div class="irow">' + sysLink(systemID) + "</div>").join("") + "</div>"
            : empty("Every claimed system is served.")) +
          "<h4>Unstaffed bases <span class=\"r\">" + unstaffed.length + "</span></h4>" +
          (unstaffed.length ? '<div class="irows">' + unstaffed.map(({ base, row }) => {
            const key = baseID(base.stationID, row.corporationID);
            remember("base", key, base.stationName);
            return '<div class="irow">' + entLink("base", key, base.stationName || "Station " + base.stationID) +
              '<span class="r">' + corpLink(row.corporationID, row.corporationName) + "</span>" +
              '<div class="isub">' + sysLink(base.systemID, base.systemName, base.security) + "</div></div>";
          }).join("") + "</div>" : empty("Every base has a flight.")) + caveat;
      }
      return kv([
        ["Pilots", esc(faction.pilots)],
        ["Flights", esc(faction.flights) + " &middot; " + esc(faction.available) + " available, " +
          esc(faction.committed) + " committed, " + esc(faction.grounded) + " grounded"],
        ["Patrols", esc(faction.patrols)],
        ["Escorts", esc(faction.escorts)],
        ["Responses", esc(faction.responses)],
        ["Returning", esc(faction.returning)],
        ["Waiting for hulls", faction.shortagePilots
          ? '<span class="warnv">' + esc(faction.shortagePilots) + " pilots</span>" : "0"],
        ["Unserved systems", esc((faction.unservedSystemIDs || []).length)],
        ["Unstaffed bases", faction.unstaffedBases
          ? '<span class="warnv">' + esc(faction.unstaffedBases) + "</span>" : "0"],
      ]) + caveat;
    },
    actions() { return { paint: true }; },
  },

  // A fight and what each side lost in it (battles.js). Both tabs read the one
  // report; moving a group between sides is page state and costs no request.
  battle: {
    tabs: [["report", "Report"], ["groups", "Groups"]],
    route(id) { return "api/battle?id=" + encodeURIComponent(id); },
    head(id, data) {
      const battle = data && data.battle;
      const title = battleTitle(battle);
      remember("battle", id, title);
      return {
        title: title || names.get("battle:" + id) || "Battle " + id,
        sub: battle ? battleSubtitle(battle) : '<span class="cref">' + esc(id) + "</span>",
      };
    },
    body(id, tab, data) {
      if (!data.battle) return empty(data.reason || "No battle " + id + " is on record.");
      return battleReportMarkup(data.battle, tab);
    },
    actions(id, data) {
      const battle = data && data.battle;
      if (!battle || !battle.systemID) return {};
      return { teleport: { systemID: Number(battle.systemID), place: battle.systemName || systemName(battle.systemID) } };
    },
  },
};

function factionLink(factionID, name) {
  remember("faction", factionID, name);
  return entLink("faction", factionID, name || (factionID ? "Faction " + factionID : ""));
}

// A corporation's claim, as the Territory map's claim card used to print it
// beside the stage: why it sits where it does, where the placement disagreed
// with the corporation table, what a pirate holds against what it only hunts,
// and every base with the permission it stands on. The stage draws the shape;
// this says the reasons, which a shape cannot.
function corpTerritoryBody(id, data) {
  const corp = (data.territories || []).find((row) => String(row.corporationID) === String(id));
  if (!corp) return empty("Corporation " + id + " holds no territory in this world.");
  const bases = corp.bases || [];
  const held = corp.pirateTerritory && Array.isArray(corp.pirateTerritory.claimedSystemIDs) &&
    corp.pirateTerritory.claimedSystemIDs.length ? corp.pirateTerritory.claimedSystemIDs.map(Number) : null;
  const worked = new Set(bases.flatMap((base) => (base.operatingSystemIDs || []).map(Number)));
  const own = held ? new Set(held) : worked;
  const hunted = new Set();
  if (held) {
    for (const systemID of [...((corp.pirateTerritory && corp.pirateTerritory.huntingSystemIDs) || []), ...worked]) {
      const value = Number(systemID) || 0;
      if (value && !own.has(value)) hunted.add(value);
    }
  }
  const count = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  // Three states rather than two. "Hosted" used to cover both a sister
  // corporation's station and a foreign one, which inside an empire covered
  // nearly every base -- so the word meant to be noticed was on all of them.
  const standing = (base) => {
    const foreign = base.hostedOutsideFaction === undefined
      ? Boolean(base.hosted || (base.permission && base.permission !== "owned"))
      : Boolean(base.hostedOutsideFaction);
    const hosted = Boolean(base.hosted || (base.permission && base.permission !== "owned"));
    return { foreign, hosted, word: foreign ? "hosted" : hosted ? "faction station" : "owned" };
  };
  return kv([
    ["Faction", corp.factionID && corp.factionName
      ? factionLink(corp.factionID, corp.factionName) : esc(corp.factionName || "unaffiliated")],
    ["Territory", esc(count(own.size, "system"))],
    held ? ["Hunts over", esc(count(hunted.size, "system"))] : null,
    ["Rejected stations", esc((corp.rejected || []).length)],
  ]) +
    (corp.pirateFactionKey ? note("Pirate: refuses every system at 0.45 and above.", "warnc") : "") +
    (held
      ? note("<b>Holds " + esc(count(held.length, "system")) + "</b> of its nullsec home region, and hunts over " +
        esc(count(hunted.size, "system")) + " of somebody else&rsquo;s lowsec. Only the first is territory; " +
        "the dashed ground on the Atlas is where it deploys.")
      : "") +
    note("<b>Why here:</b> " + esc(corp.headquartersReason || "No reason recorded.")) +
    (corp.headquartersDisagree
      ? note("Registered HQ and operational HQ disagree. The corporation table registers <b>" +
        esc(corp.registeredHQStationName || "station " + corp.registeredHQStationID) +
        "</b>; the placement chose the base below.", "warnc")
      : "") +
    "<h4>Bases <span class=\"r\">" + bases.length + "</span></h4>" +
    (bases.length
      ? '<div class="irows">' + bases.map((base) => {
        const key = baseID(base.stationID, corp.corporationID);
        const stand = standing(base);
        remember("base", key, base.stationName);
        return '<div class="irow">' + entLink("base", key, base.stationName || "Station " + base.stationID) +
          '<span class="r">' + esc(base.kind === "headquarters" ? "HQ" : (base.specialty || corp.specialty || "") + " outpost") +
          " &middot; " + '<span class="' + (stand.foreign ? "warnv" : "muted") + '">' + stand.word + "</span>" +
          (base.supplyStatus === "planned-connection" ? " &middot; planned link" : "") + "</span>" +
          '<div class="isub">' + sysLink(base.systemID, base.systemName, base.security) +
          (base.reason ? " &middot; " + esc(base.reason) : "") +
          (stand.hosted && base.hostingReason
            ? '<br><span class="' + (stand.foreign ? "warnv" : "muted") + '">' + esc(base.hostingReason) +
              (base.hostCorporationName ? " &mdash; " + esc(base.hostCorporationName) : "") + "</span>"
            : "") + "</div></div>";
      }).join("") + "</div>"
      : empty("No legal base. This corporation projects nothing."));
}

// The Fit tab. Narrow, it is the slot list and the numbers; widened to 640 px
// it adds the fitting ring beside them.
function fitBody(ship) {
  const families = RING_FAMILIES.map((entry) => {
    const filled = (ship.slots && ship.slots[entry.family]) || [];
    const spare = Number(ship.emptySlots && ship.emptySlots[entry.family]) || 0;
    if (!filled.length && !spare) return "";
    return "<h4>" + esc(entry.label) + ' <span class="r">' + filled.length + " of " + (filled.length + spare) +
      "</span></h4><div class=\"irows\">" + filled.map((slot) => '<div class="irow' + (slot.online ? "" : " off") + '">' +
        thumb("ico sm", "icon", slot.typeID) + esc(slot.typeName || "Type " + slot.typeID) +
        (slot.chargeName ? ' <span class="muted">' + esc(slot.chargeName) + "</span>" : "") +
        (slot.online ? "" : '<span class="r">offline</span>') + "</div>").join("") + "</div>";
  }).join("");
  const profile = ship.profile || null;
  const stats = profile
    ? '<div class="istats">' +
      "<div><b>" + esc(Math.round(Number(profile.maxVelocity) || 0)) + "</b> m/s</div>" +
      "<div><b>" + esc((Number(profile.alignTimeSeconds) || 0).toFixed(1)) + "</b> s align</div>" +
      "<div><b>" + esc((Number(profile.warpSpeedAU) || 0).toFixed(1)) + "</b> AU/s</div></div>" +
      (profile.source && profile.source !== "fitted"
        ? note("These numbers are the hull's alone: the fit could not be built" +
          (profile.fallbackReason ? " (" + esc(profile.fallbackReason) + ")" : "") + ".", "warnc")
        : "")
    : "";
  const caveat = ship.virtual
    ? note("Fit is per doctrine: this is <b>" + esc(ship.loadoutName || ship.doctrineID || "the doctrine") +
      "</b>'s fit, which becomes this pilot's when the ship materialises.")
    : note("A real hull, so this is its own fit: its damage and its offline modules.");
  const error = ship.fitError
    ? note("This doctrine could not be fitted to this hull: " + esc(ship.fitError) +
      ". That is a doctrine bug, not a display one.", "badc") : "";
  const list = '<div class="ifitlist">' + stats + (families || empty("No modules fitted.")) + "</div>";
  const noArt = wide && artProblem() ? note(esc(artProblem()), "warnc") : "";
  return '<div class="ifit">' + (wide ? '<div class="ifitring">' + ringMarkup(ship) + "</div>" : "") +
    list + "</div>" + noArt + caveat + error;
}

// ---- the action bar ----

// One set of refusal rules for every teleport the column offers. Each is also
// enforced by /solar itself; none is invented here.
export function teleportBlockReason(target, actor) {
  if (!actor) return "Nobody is logged in";
  if (!target || !target.systemID) return "Where this is is unknown";
  // With a belt to land on there is somewhere further to go than the gate you
  // arrived at, so being in the system only blocks a jump aimed at the system.
  if (actor.systemID === target.systemID && !target.anchorID) return "Already in this system";
  return null;
}

function actionsMarkup(entry, actions) {
  const actor = chosenPilot();
  const ref = refOf(entry);
  const parts = [];
  const teleport = actions.teleport;
  if (teleport) {
    const why = teleportBlockReason(teleport, actor);
    parts.push('<button type="button" class="ibtn warnact" data-insp-act="teleport"' +
      (why || actionInFlight ? " disabled" : "") + ">" +
      (actionInFlight ? "Jumping&hellip;" : teleport.anchorID ? "Teleport to its belt" : "Teleport here") +
      "</button>");
    parts.push('<span class="inote">' + (why
      ? esc(why) + "."
      : "Moves <b>" + esc(actor.characterName) + "</b> to <b>" + esc(teleport.place || "") + "</b>." +
        (teleport.caveat ? " " + esc(teleport.caveat) : "")) + "</span>");
  }
  const rats = actions.rats;
  if (rats) {
    const here = actor && actor.systemID === rats.systemID;
    parts.push(here
      ? '<button type="button" class="ibtn warnact" data-sandbox="rats" data-sandbox-system="' +
        esc(rats.systemID) + '" data-sandbox-place="' + esc(rats.place) + '">Spawn rats here&hellip;</button>' +
        '<span class="inote">Rats spawn on <b>' + esc(actor.characterName) + "</b>'s grid, which is in " +
        esc(rats.place) + ". The Sandbox does it.</span>"
      : '<span class="inote">Rats spawn on the acting character\'s grid, so spawning here needs ' +
        (actor ? "<b>" + esc(actor.characterName) + "</b>" : "a logged-in character") + " in " +
        esc(rats.place) + ". Teleport first.</span>");
  }
  // The Atlas's three: centre it on this, keep it centred on this fleet, or
  // paint this corporation's claim. Offered only where there is a place to show.
  if (inspectorMapTarget()) {
    parts.push('<button type="button" class="ibtn" data-insp-act="atlas-show">Show on Atlas</button>');
    if (entry.type === "fleet") {
      parts.push('<button type="button" class="ibtn" data-insp-act="atlas-follow">Follow on Atlas</button>');
    }
  }
  if (actions.paint) {
    parts.push('<button type="button" class="ibtn" data-insp-act="atlas-paint">Paint on Atlas</button>');
  }
  for (const [tab, label] of actions.go || []) {
    parts.push('<button type="button" class="ibtn" data-go="' + esc(tab) + '">' + esc(label) + "</button>");
  }
  if (action && action.ref === ref) {
    parts.push('<span class="iresult ' + esc(action.tone) + '">' + esc(action.message) +
      (action.command ? ' <span class="cmd">' + esc(action.command) + "</span>" : "") + "</span>");
  }
  return parts.join("");
}

async function runTeleport() {
  const entry = current();
  if (!entry || actionInFlight) return;
  const renderer = RENDERERS[entry.type];
  const read = reads.get(renderer.route(entry.id, entry.tab)) || {};
  const target = (renderer.actions(entry.id, read.good) || {}).teleport;
  const actor = chosenPilot();
  // Re-checked rather than trusted to the disabled attribute: the bar repaints
  // on a poll, and the character may have moved into this system since.
  if (!target || teleportBlockReason(target, actor)) return;
  const ref = refOf(entry);
  actionInFlight = true;
  action = null;
  renderInspector();
  const answer = await requestTeleport(actor.characterID, target.systemID,
    target.anchorID || 0, target.flightID || "");
  actionInFlight = false;
  action = { ref, ...answer };
  renderInspector();
  // The context bar is where the page says where you are standing, and you
  // have just moved.
  pollHiringAndFollow();
}

// ---- drawing ----

function currentTab(entry) {
  const tabs = RENDERERS[entry.type].tabs;
  return tabs.some(([id]) => id === entry.tab) ? entry.tab : tabs[0][0];
}

function crumbsMarkup(trail, folded = 0) {
  const last = trail.length - 1;
  const crumb = (entry, index) => {
    const label = names.get(refOf(entry)) || entry.type + " " + entry.id;
    const steps = last - index;
    return '<span class="c' + (steps ? "" : " cur") + '"' +
      (steps ? ' data-insp-crumb="' + steps + '"' : "") + ' title="' + esc(label) + '">' +
      iconFor(entry, 14) + '<span class="cn">' + esc(label) + "</span></span>";
  };
  const sep = '<span class="sep">&rsaquo;</span>';
  const older = trail.slice(0, folded);
  const menu = older.length
    ? '<details class="cmore"><summary title="' + older.length + " earlier" + '">&hellip;</summary>' +
      '<div class="cmenu">' + older.map(crumb).join("") + "</div></details>" + sep
    : "";
  return menu + '<span class="ctrail">' +
    trail.slice(folded).map((entry, index) => crumb(entry, folded + index)).join(sep) + "</span>";
}

/* The trail on one row, each crumb as wide as its name. When the row overflows,
   the oldest crumbs fold into the "…" menu one at a time until it fits; the
   current one never folds. Measured rather than estimated, because a name's
   width is the font's business. The fold is kept while the trail and the width
   are unchanged, so a poll repainting the column neither re-measures nor closes
   an open menu. */
const CRUMB_TRAIL = 10;
let crumbFit = { key: "", folded: 0 };

function paintCrumbs() {
  const box = el("inspnav").querySelector(".crumbs");
  if (!box) return;
  const trail = history.crumbs(CRUMB_TRAIL);
  const key = crumbsMarkup(trail) + "@" + box.clientWidth;
  if (key === crumbFit.key) { paint(box, crumbsMarkup(trail, crumbFit.folded)); return; }
  let folded = 0;
  paint(box, crumbsMarkup(trail, folded));
  const row = () => box.querySelector(".ctrail");
  const over = () => {
    const node = row();
    return Boolean(node) && Number(node.scrollWidth) > Number(node.clientWidth);
  };
  while (folded < trail.length - 1 && over()) {
    folded += 1;
    paint(box, crumbsMarkup(trail, folded));
  }
  crumbFit = { key, folded };
}

export function renderInspector() {
  const entry = current();
  document.body.classList.toggle("inspecting", Boolean(entry));
  document.body.classList.toggle("insp-wide", Boolean(entry) && wide);
  const node = el("insp");
  node.hidden = !entry;
  paint(el("linknote"), linkNote
    ? '<div class="errbox">' + esc(linkNote) +
      ' <button type="button" class="golink" data-insp-dismiss="1">Dismiss</button></div>'
    : "");
  // The Atlas rings whatever is open here, so it hears about every change --
  // including this column closing, which takes the ring away.
  atlasInspectorChanged();
  if (!entry) return;

  const renderer = RENDERERS[entry.type];
  const tab = currentTab(entry);
  const read = reads.get(renderer.route(entry.id, tab)) || null;
  const data = read && read.good;
  const head = renderer.head(entry.id, data);

  paint(el("inspnav"),
    '<button type="button" class="nb" data-insp-nav="back" title="Back"' +
      (history.canBack() ? "" : " disabled") + ">&lsaquo;</button>" +
    '<button type="button" class="nb" data-insp-nav="forward" title="Forward"' +
      (history.canForward() ? "" : " disabled") + ">&rsaquo;</button>" +
    '<div class="crumbs"></div>' +
    '<button type="button" class="nb" data-insp-nav="widen" title="' + (wide ? "Narrow" : "Widen") +
      ' the inspector" aria-pressed="' + wide + '">' + (wide ? "&#x2921;" : "&#x2922;") + "</button>" +
    '<button type="button" class="nb" data-insp-nav="close" title="Close">&times;</button>');
  paintCrumbs();

  paint(el("insphead"),
    '<div class="gly" data-gly="' + esc(entry.type) + '">' + iconFor(entry, 22) + "</div>" +
    '<div class="ht"><div class="tt">' + esc(head.title) + '</div><div class="st">' + head.sub + "</div></div>" +
    '<span class="watchslot" id="inspwatch">' + watchButtonMarkup(entry.type, entry.id) + "</span>");

  paint(el("insptabs"), renderer.tabs.map(([id, label]) =>
    '<button type="button" data-insp-tab="' + id + '"' + (id === tab ? ' class="on"' : "") + ">" +
    esc(label) + "</button>").join(""));

  let body;
  if (!read) body = empty("Reading…");
  else if (!data) body = note(esc(read.problem) + " Nothing here is zero; it is unread.", "badc");
  else {
    body = (read.problem
      ? note(esc(read.problem) + " Showing the read from " + esc(ago(Date.now() - read.goodAtMs)) + ".", "badc")
      : "") + renderer.body(entry.id, tab, data);
  }
  paint(el("inspbody"), body);
  paint(el("inspact"), actionsMarkup(entry, renderer.actions(entry.id, data) || {}));
}

// ---- navigation ----

let lastHash = "";

// The first tab is left out, so a plain link to an entity stays plain.
function writeHash() {
  const entry = current();
  const tab = entry ? currentTab(entry) : "";
  const hash = entry ? formatHash({
    type: entry.type,
    id: entry.id,
    tab: tab === RENDERERS[entry.type].tabs[0][0] ? "" : tab,
    ws: hashWorkspace(),
  }) : "";
  if (hash === lastHash) return;
  lastHash = hash;
  location.hash = hash;
}

// The shell switched view. A link to what is open now carries the workspace it
// is open over; with nothing open there is no link to rewrite.
export function inspectorViewChanged() {
  if (current()) writeHash();
}

// Match economy.js (INDUSTRY_POLL_MS): periodic polls of `api/industry` wait 30 s
// instead of re-downloading the cluster payload every 5 s; opening or switching
// the inspector still fetches at once.
const INDUSTRY_POLL_MS = 30_000;

export async function pollInspector(periodic = false) {
  const entry = current();
  if (!entry) return;
  const url = RENDERERS[entry.type].route(entry.id, currentTab(entry));
  const prior = reads.get(url);
  if (periodic && url === "api/industry" && prior && prior.good && prior.good.running === true &&
      !prior.problem && Date.now() - prior.goodAtMs < INDUSTRY_POLL_MS) {
    renderInspector();
    return;
  }
  // The item art, once per page: the Fit tab's icons and ring draw from it, and
  // `loadArt` answers at once after the first time.
  await Promise.all([readRoute(url), loadArt()]);
  renderInspector();
}

function show() {
  writeHash();
  renderInspector();
  const entry = current();
  if (!entry) return;
  // A tab whose route has been read already draws at once; the poll refreshes
  // it. One that has not is read now rather than five seconds from now.
  if (!frozen || !reads.has(RENDERERS[entry.type].route(entry.id, currentTab(entry)))) pollInspector();
}

export function openEntity(type, id, tab = "", label = "") {
  if (!RENDERERS[type]) return;
  remember(type, id, label);
  closed = false;
  const before = history.current();
  const entry = history.open(type, String(id), tab);
  if (tab && entry === before) history.setTab(tab);
  action = entry === before ? action : null;
  show();
}

// `data-go` names a view; the shell ignores a name that is not one, rather than
// hiding every section on the page.
function go(view) {
  selectTab(view);
}

export function inspectorCurrent() {
  return current();
}

// The palette's "Teleport": the one teleport, run on whatever is open -- which
// the palette has just opened -- so it obeys the same refusal rules.
export function inspectorTeleport() {
  return runTeleport();
}

// What the shared map should light for the open entity: its system, plus the
// fleet and route when it is one. Null when nothing is open or the entity has
// not been placed yet.
export function inspectorMapTarget() {
  const entry = current();
  if (!entry) return null;
  if (entry.type === "system") return { type: "system", id: entry.id, systemID: Number(entry.id) };
  const renderer = RENDERERS[entry.type];
  const read = reads.get(renderer.route(entry.id, currentTab(entry)));
  const data = read && read.good;
  const teleport = (renderer.actions(entry.id, data) || {}).teleport;
  if (!teleport || !teleport.systemID) return null;
  // A docked fleet has no badge on the stage, so the stage rings the system it is in.
  if (entry.type === "fleet" && data && data.status === "docked") {
    return { type: "system", id: String(teleport.systemID), systemID: teleport.systemID };
  }
  const fleet = entry.type === "fleet" && data ? renderer.find(entry.id, data) : null;
  // A pilot carries what the Fitting tab's map used to ring: where it is going,
  // unless it has arrived, and where it is based. Its route is drawn only while
  // it is on its way -- a ship parked on its endpoint is not going anywhere.
  const ship = entry.type === "pilot" && data ? data.ship : null;
  const underWay = Boolean(ship && !ship.destinationArrived);
  return {
    type: entry.type,
    id: entry.id,
    systemID: teleport.systemID,
    flightID: teleport.flightID || "",
    routeSystemIDs: fleet ? fleet.routeSystemIDs
      : underWay && Array.isArray(ship.routeSystemIDs) ? ship.routeSystemIDs.map(Number).filter(Boolean) : [],
    destinationSystemID: underWay ? Number(ship.destinationSystemID) || 0 : 0,
    homeSystemID: Number((ship && ship.homeSystemID) || (fleet && fleet.homeSystemID)) || 0,
  };
}

function handleClick(event) {
  const target = event.target;
  if (!target || typeof target.closest !== "function") return;
  const nav = target.closest("[data-insp-nav]");
  if (nav) {
    const what = nav.dataset.inspNav;
    if (what === "back" && history.canBack()) { history.back(); action = null; show(); }
    else if (what === "forward" && history.canForward()) { history.forward(); action = null; show(); }
    else if (what === "widen") { wide = !wide; renderInspector(); }
    else if (what === "close") { closeInspector(); }
    return;
  }
  const pin = target.closest("[data-watch-toggle]");
  if (pin) {
    const entry = current();
    if (entry) {
      const renderer = RENDERERS[entry.type];
      const read = reads.get(renderer.route(entry.id, currentTab(entry)));
      toggleWatch(entry.type, entry.id, renderer.head(entry.id, read && read.good).title);
      renderInspector();
    }
    return;
  }
  const crumb = target.closest("[data-insp-crumb]");
  if (crumb) {
    for (let step = Number(crumb.dataset.inspCrumb) || 0; step > 0; step -= 1) history.back();
    action = null;
    show();
    return;
  }
  const tab = target.closest("[data-insp-tab]");
  if (tab) {
    history.setTab(tab.dataset.inspTab);
    show();
    return;
  }
  const move = target.closest("[data-battle-move], [data-battle-reset]");
  if (move) {
    const entry = current();
    if (entry && entry.type === "battle") {
      const read = reads.get(RENDERERS.battle.route(entry.id));
      const battle = read && read.good && read.good.battle;
      if (move.dataset.battleReset) resetBattleSides(entry.id);
      else if (battle) moveBattleGroup(entry.id, move.dataset.battleMove, battle.groups);
      renderInspector();
    }
    return;
  }
  const act = target.closest("[data-insp-act]");
  if (!act) return;
  const what = act.dataset.inspAct;
  const entry = current();
  if (what === "teleport") runTeleport();
  else if (what === "atlas-show") atlasShowTarget();
  else if (what === "atlas-follow" && entry) atlasFollowFleet(entry.id);
  else if (what === "atlas-paint" && entry && entry.type === "faction") atlasPaintFaction(entry.id);
  else if (what === "atlas-paint" && entry) atlasPaintCorp(entry.id);
}

function closeInspector() {
  closed = true;
  action = null;
  lastHash = "";
  location.hash = "";
  renderInspector();
}

function applyHash(hash, booting) {
  const parsed = parseHash(hash);
  // The workspace first, so the entity opens over the view the link was made on.
  if (parsed.ws) {
    const refusal = selectLinkedView(parsed.ws);
    if (refusal) linkNote = refusal;
  }
  if (parsed.empty) {
    if (parsed.ws) renderInspector();
    return;
  }
  if (!parsed.ok) {
    linkNote = "Could not open the link in the address bar: " + parsed.reason +
      ". The panel opened as it normally does.";
    renderInspector();
    return;
  }
  lastHash = formatHash({ type: parsed.type, id: parsed.id, tab: parsed.tab, ws: hashWorkspace() });
  const entry = current();
  if (!booting && entry && entry.type === parsed.type && entry.id === parsed.id) return;
  openEntity(parsed.type, parsed.id, parsed.tab);
}

// Called once from main.js after the shell has booted.
export function bootInspector() {
  installLinks({ open: openEntity, go, sandbox: openSandbox });
  el("insp").addEventListener("click", handleClick);
  el("linknote").addEventListener("click", (event) => {
    if (event.target && typeof event.target.closest === "function" &&
      event.target.closest("[data-insp-dismiss]")) {
      linkNote = "";
      renderInspector();
    }
  });
  if (typeof window.addEventListener === "function") {
    window.addEventListener("hashchange", () => {
      if (location.hash !== lastHash) applyHash(location.hash, false);
    });
  }
  applyHash(location.hash, true);
  renderInspector();
  setInterval(() => { if (!frozen) pollInspector(true); }, POLL_MS);
}
