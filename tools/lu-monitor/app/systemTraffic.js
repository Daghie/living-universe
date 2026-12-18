// ---- One system's traffic, and what is on your grid ----
// The system inspector's Traffic and Grid tabs. This was the Local space tab:
// who is in a system and what each of them is doing, read straight out of the
// game store, plus the fits of your own ship and whatever you have locked.
//
// Traffic is a snapshot. Living Universe persists the population every 25 s at
// the shipped size of 5,000, so a row can be half a minute behind what the
// server has in memory. That is why nothing here counts down: the due time on a
// stale row has usually already passed, and a ticking negative number would
// look like a bug rather than like old data.
//
// Markup only. The inspector reads the routes and owns the column.

import { esc } from "./core.js";
import { entLink } from "./links.js";

export function relative(ms) {
  if (ms === null || ms === undefined) return "";
  const abs = Math.abs(ms);
  const text = abs < 90 * 1000
    ? Math.round(abs / 1000) + "s"
    : (abs < 90 * 60 * 1000
        ? Math.round(abs / 60000) + "m"
        : Math.round(abs / 3600000) + "h");
  return ms < 0 ? text + " ago" : "in " + text;
}

// Mirrors the labels bots.js sends, for the activity chips, which only carry a
// key. Kept short because a chip has no room for a sentence.
const ACTIVITY_TEXT = {
  combat: "fighting", gate_camp: "camping", counter_roam: "hunting",
  roaming: "roaming", freight: "freight", mining: "mining",
  patrol: "patrol", escort: "escort", raiding: "raiding",
  courier: "courier", hauler: "hauling", idle: "idle",
};

function chipsMarkup(totals) {
  const chips = [
    ["In space", totals.inSpacePilots, "pilots", ""],
    ["Real ships on grid", totals.physicalPilots, "", totals.physicalPilots ? "grid" : ""],
    ["Docked", totals.dockedPilots, "not in Local", ""],
    ["Pirates", totals.hostilePilots, "", totals.hostilePilots ? "hostile" : ""],
  ];
  if (totals.campingFlights) chips.push(["Gate camps", totals.campingFlights, "", "hostile"]);
  if (totals.activeEncounters) chips.push(["Fights", totals.activeEncounters, "", "hostile"]);
  const activity = Object.entries(totals.activities || {})
    .sort((left, right) => right[1] - left[1]);
  return '<div class="chips">' +
    chips.map(([label, value, note, tone]) =>
      '<span class="chip ' + tone + '">' + esc(label) + " <b>" + esc(value) + "</b>" +
      (note ? ' <span class="muted">' + esc(note) + "</span>" : "") + "</span>").join("") +
    activity.map(([name, count]) =>
      '<span class="chip"><span class="muted">' + esc(ACTIVITY_TEXT[name] || name) +
      "</span> <b>" + esc(count) + "</b></span>").join("") +
    "</div>";
}

function fightsMarkup(encounters) {
  return (encounters || []).map((fight) => {
    const bits = [fight.attackerCount + " attacking", fight.defenderCount + " defending"];
    if (fight.victimCount) bits.push('<span class="badv">' + esc(fight.victimCount) + " lost</span>");
    if (fight.gate) bits.push("at " + esc(fight.gate.name));
    if (fight.campaignName) bits.push(esc(fight.campaignName));
    if (!fight.materialized) bits.push('<span class="muted">off grid</span>');
    return '<div class="fight"><div class="lbl">' +
      esc(fight.phase === "active" ? "Fight in progress" : "Fight " + fight.phase) +
      (fight.battleClass ? " &middot; " + esc(fight.battleClass) : "") + "</div>" +
      bits.join(" &middot; ") +
      '<div class="note">' + esc(fight.encounterID) + " &middot; " + esc(fight.kind || "") +
      (fight.distressBeaconActive ? " &middot; distress beacon up, /population rescue warps you to it" : "") +
      "</div></div>";
  }).join("");
}

function jobRows(flight) {
  const job = flight.job;
  const rows = [];
  if (job && job.kind === "mining") {
    rows.push(["Working", job.belt ? esc(job.belt.name) : job.anomaly ? "an ore anomaly" : "an unnamed belt"]);
    rows.push(["Cycle", esc(job.cycleNumber) + " &middot; " + esc(job.resourceFamily || "ore") +
      (job.status ? " &middot; " + esc(job.status) : "")]);
  } else if (job && job.kind === "ganking") {
    rows.push(["Hunting", esc(job.label || "a player")]);
    rows.push(["Target", esc(job.target || "unknown")]);
    rows.push(["Stage", esc(job.status || "waiting")]);
    // Search time left from the sim clock stamp; skipped when the stamp is not near this machine's clock.
    const gankLeft = Number(job.engageAtMs) - Date.now();
    if (job.status !== "engaging" && Number.isFinite(gankLeft) && Math.abs(gankLeft) < 86400000) {
      const secs = Math.max(0, Math.ceil(gankLeft / 1000));
      rows.push(["Search in", Math.floor(secs / 60) + ":" + String(secs % 60).padStart(2, "0")]);
    }
  } else if (job && job.kind === "camp") {
    rows.push(["Camping", job.gate ? esc(job.gate.name) : "a gate"]);
  } else if (job && job.kind === "freight") {
    rows.push(["Freight job", '<span class="cref">' + esc(job.reference) + "</span>"]);
  } else if (job && job.kind === "roam") {
    rows.push(["Roaming", esc(job.label || "in transit")]);
  } else if (job && job.kind === "combat") {
    rows.push(["Engaged", '<span class="cref">' + esc(job.reference) + "</span>" +
      (job.label ? " &middot; " + esc(job.label) : "")]);
  }
  rows.push(["Doing", esc(flight.phaseLabel) +
    (flight.dueInMs === null || flight.dueInMs === undefined ? ""
      : ' <span class="muted">next step ' + esc(relative(flight.dueInMs)) + "</span>")]);
  if (flight.homeStation) rows.push(["Home", esc(flight.homeStation.name)]);
  rows.push(["Route", esc(flight.routeClass || "?") + " &middot; " + esc(flight.riskBand || "?") +
    (flight.campaignName ? ' &middot; <span class="warnv">' + esc(flight.campaignName) + "</span>" : "")]);
  return '<dl class="kv">' + rows.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>").join("") +
    "</dl>";
}

function crewMarkup(flight) {
  return '<div class="crowd">' + (flight.pilots || []).map((pilot) => {
    const history = [];
    if (pilot.tripsCompleted) history.push(esc(pilot.tripsCompleted) + " trips");
    if (pilot.losses) history.push('<span class="badv">' + esc(pilot.losses) + " lost</span>");
    return '<div class="bot-pilot"><span class="dot' + (pilot.state === "materialized" ? " live" : "") + '"></span>' +
      '<span class="pname">' + entLink("pilot", pilot.actorID, pilot.name || pilot.actorID, { tab: "fit" }) + "</span>" +
      '<span class="phull">' + esc(pilot.hull ? pilot.hull.name : "?") +
        (pilot.equipmentBand ? " &middot; " + esc(pilot.equipmentBand) : "") + "</span>" +
      '<span class="ptrips">' + history.join(" &middot; ") + "</span></div>";
  }).join("") + "</div>";
}

function flightCard(flight) {
  const classes = ["card", "bot", "icard",
    flight.hostile ? "hostile" : "", flight.physical ? "grid" : "", flight.docked ? "docked" : ""];
  const badges =
    '<span class="badge b-order">' + esc(flight.activityLabel) + "</span>" +
    (flight.physical
      ? '<span class="badge b-grid">on grid</span>'
      : '<span class="badge b-virtual">' + (flight.docked ? "docked" : "virtual") + "</span>") +
    (flight.hostile ? '<span class="badge b-hostile">hostile</span>' : "");
  return '<div class="' + classes.filter(Boolean).join(" ") + '">' +
    '<div class="chead"><div class="ctitle"><span class="cname">' +
      entLink("corp", flight.corporationID, flight.corporationName || flight.familyLabel) + "</span>" +
      badges + "</div>" +
    '<div class="csub">' + esc(flight.familyLabel) +
      (flight.factionName ? " &middot; " + esc(flight.factionName) : "") + "</div>" +
    '<div class="cref">' + entLink("fleet", flight.flightID, flight.flightID) + " &middot; " +
      esc(flight.pilotCount) + " aboard</div></div>" +
    '<div class="sect">' + jobRows(flight) + "</div>" +
    '<div class="sect">' + crewMarkup(flight) + "</div></div>";
}

const note = (html, tone) => '<div class="icallout' + (tone ? " " + tone : "") + '">' + html + "</div>";

// `ago` is the inspector's own wording for an age, handed in so the two say the
// same thing about the same snapshot.
export function trafficMarkup(data, ago) {
  const snap = data.snapshot || {};
  const alerts = [];
  if (!data.hullNamesLoaded && data.namesLoaded) {
    alerts.push("names.json predates hulls, belts and gates. Rebuild it: node build_names.js names.json");
  }
  if (snap.status && !snap.complete) {
    alerts.push("The population snapshot is mid-write (status " + snap.status +
      "), so these rows may mix two generations.");
  }
  for (const error of data.errors || []) alerts.push("Could not read " + error.id + ": " + error.error);

  const head = note("Local-space snapshot, written <b>" + esc(ago(snap.ageMs)) + "</b>" +
      (snap.generation ? " &middot; generation " + esc(snap.generation) : "") +
      (snap.stale ? " &middot; stale: the server has not rewritten it lately" : "") +
      ". It is the saved population, not a live read.", snap.stale ? "warnc" : "") +
    (alerts.length ? note(alerts.map(esc).join("<br>"), "badc") : "");

  const flights = data.flights || [];
  if (!data.available || !flights.length) {
    return head + '<div class="empty">' + esc(data.message || "No traffic recorded in this system.") + "</div>";
  }
  const totals = data.totals || {};
  const inSpace = flights.filter((flight) => !flight.docked);
  const docked = flights.filter((flight) => flight.docked);
  return head + fightsMarkup(data.encounters) + chipsMarkup(totals) +
    (inSpace.length ? '<div class="icards">' + inSpace.map(flightCard).join("") + "</div>"
      : '<div class="empty">Nobody is in space here.</div>') +
    (docked.length
      ? '<details class="fold"><summary>' + esc(totals.dockedPilots) + " docked pilots in " +
        docked.length + " flights &middot; waiting for work, and not in your Local</summary>" +
        '<div class="icards">' + docked.map(flightCard).join("") + "</div></details>"
      : "") +
    (totals.physicalPilots ? ""
      : note("Nothing here is a real ship yet. Living Universe only materializes a flight when a " +
        "player is on grid with it, capped at livingUniverseMaxMaterializedGlobal (180) across the " +
        "whole cluster, so an empty <em>on grid</em> count is the normal state."));
}

// ---- your grid ----
// What is bolted to your ship, and to every ship you have locked. Locked is the
// selection because it is the only one the server has a word for: the same list
// the client's target bar draws from. It cannot fall back to the database -- a
// fit lives on a live entity in a scene -- and it says nothing while you are
// docked. This is the whole fit, with no scan and no resistance roll; the
// in-game way to learn it is a Ship Scanner, which this deliberately is not.

const FIT_FAMILIES = [
  ["high", "High"], ["med", "Mid"], ["low", "Low"],
  ["rig", "Rig"], ["subsystem", "Sub"], ["service", "Svc"],
];

function fitRange(meters) {
  if (meters === null || meters === undefined) return "";
  const n = Number(meters) || 0;
  if (n < 1000) return Math.round(n) + " m";
  if (n < 1000 * 1000) return (n / 1000).toFixed(1) + " km";
  return (n / 149597870700).toFixed(2) + " AU";
}

function fitSlot(slot) {
  const charge = slot.chargeName
    ? ' <span class="ch">[' + esc(slot.chargeName) +
      (slot.chargeQuantity > 1 ? " x" + esc(slot.chargeQuantity) : "") + "]</span>"
    : "";
  return '<div class="fit-slot' + (slot.online ? "" : " off") + '">' +
    esc(slot.typeName || ("Type " + slot.typeID)) + charge + "</div>";
}

function fitCard(fit, mine) {
  const hull = fit.typeName || ("Type " + fit.typeID);
  const who = fit.pilotName ? esc(fit.pilotName)
    : (fit.shipName && fit.shipName !== hull ? esc(fit.shipName) : "");
  const families = FIT_FAMILIES.map(([family, label]) => {
    const slots = (fit.slots && fit.slots[family]) || [];
    const spare = Number(fit.emptySlots && fit.emptySlots[family]) || 0;
    if (!slots.length && !spare) return "";
    return '<div class="fit-fam"><span class="k">' + label + "</span><div>" +
      slots.map(fitSlot).join("") +
      (spare ? '<div class="fit-empty">' + spare + " empty</div>" : "") + "</div></div>";
  }).join("");
  return '<div class="fit-card' + (mine ? " mine" : "") + (fit.npc ? " npc" : "") + '">' +
    '<div class="fit-head"><h3>' + esc(hull) + "</h3>" +
    (who ? '<span class="who">' + who + "</span>" : "") +
    (fit.npc ? '<span class="who">NPC</span>' : "") +
    '<span class="range">' + (mine ? "your ship" : esc(fitRange(fit.distanceMeters))) + "</span></div>" +
    (families || '<div class="fit-empty">Nothing fitted.</div>') + "</div>";
}

// `actor` is the character the context bar names; `systemID` the open system.
export function gridMarkup(data, actor, systemID) {
  if (!actor) return '<div class="empty">Nobody is logged in, so there is no grid to read.</div>';
  const elsewhere = Number(actor.systemID) !== Number(systemID);
  if (data.available === false || data.inSpace !== true) {
    return '<div class="empty">' + esc(data.reason || "Nothing to read on this grid.") + "</div>";
  }
  const cards = [fitCard(data.ship, true)].concat((data.targets || []).map((fit) => fitCard(fit, false)));
  return (elsewhere
    ? note("<b>" + esc(actor.characterName) + "</b> is not in this system. This is their grid in " +
      esc(actor.systemName || "system " + actor.systemID) + ".", "warnc")
    : "") +
    cards.join("") +
    note((data.reason ? esc(data.reason) + " " : "") +
      "Locked targets only, read live off the ships themselves. The in-game equivalent is a " +
      "Ship Scanner, which shows less.");
}
