// ---- My crews ----
// The workspace the panel opens on: your contracts, what each crew is doing,
// and the orders you can give it. `poll` and `render` for it live in shell.js,
// because they are also the panel's own liveness check -- the read whose age
// the pulse in the header reports.
//
// Two halves answer here. The cards are the game store's contract rows, read
// off disk, so they survive a stopped server; the orders and the hire drawer go
// through the bridge, which does not. The source line says which is up.

import { duration, el, esc, iskShort, latest, m3, paint } from "./core.js";
import { hiring } from "./hiring.js";
import { entLink, systemRef } from "./links.js";
import { openEntity } from "./inspector.js";
import { atlasCentreOn } from "./atlas.js";
import { poll, render } from "./shell.js";

// The last contracts read and when it landed, or why the latest one failed.
let crewsRead = { panel: null, atMs: 0, problem: "" };

// Which half answered and how old it is. Called with a panel when a read lands,
// with a problem when one fails, and with nothing to age the line by the clock.
export function renderCrewsSource(panel, problem) {
  // A repaint of the same read (an order redraws the cards) is not a new read.
  if (panel && panel !== crewsRead.panel) crewsRead = { panel, atMs: Date.now(), problem: "" };
  else if (problem) crewsRead = { ...crewsRead, problem };
  const node = el("crewssrc");
  const contracts = (crewsRead.panel && crewsRead.panel.contracts) || [];
  const newest = contracts.reduce((most, contract) =>
    Math.max(most, Number(contract.time && contract.time.updatedAtMs) || 0), 0);
  const written = newest && crewsRead.panel.nowMs
    ? ", newest contract written " + duration(Math.max(0, crewsRead.panel.nowMs - newest)) + " before the read"
    : "";
  const disk = crewsRead.problem
    ? '<span class="srcpill down">down</span> contracts: ' + esc(crewsRead.problem) +
      (crewsRead.atMs ? ". Showing the read from " + duration(Date.now() - crewsRead.atMs) + " ago." : ".")
    : crewsRead.atMs
      ? '<span class="srcpill snap">snapshot</span> contracts from the game store, read ' +
        duration(Date.now() - crewsRead.atMs) + " ago" + written
      : '<span class="srcpill">reading…</span> contracts';
  const bridgeUp = Boolean(hiring && hiring.online === true);
  const live = hiring
    ? (bridgeUp
      ? '<span class="srcpill live">live</span> orders and hiring through the bridge'
      : '<span class="srcpill down">down</span> orders and hiring: the bridge is not reachable')
    : '<span class="srcpill">reading…</span> orders and hiring';
  paint(node, "<span>" + disk + "</span><span>" + live + "</span>");
}
export function renderTotals(totals, panel) {
  const soonest = totals.soonestExpiryAtMs
    ? '<span data-countdown="' + totals.soonestExpiryAtMs + '">--</span>'
    : "--";
  const tiles = [
    ["Crews on contract", totals.activeCount, totals.workingCount + " working"],
    ["Ships", totals.crewCount, totals.hullLosses + " hulls lost"],
    ["Boosting", totals.boostingCount || 0,
      (totals.boostBrokenCount || 0) + " fitted but idle"],
    ["Payroll rate", iskShort(totals.payrollPerHour) + " /hr", "quoted, not charged"],
    ["Notional spend", iskShort(totals.notionalAccrued), "rate x time elapsed"],
    ["Escrow held", iskShort(totals.lossEscrow), iskShort(totals.mobilizationFee) + " mobilization"],
    ["First expiry", soonest, ""],
    ["Ore mined", m3(totals.oreMinedM3), m3(totals.cargoHauledM3) + " hauled"],
  ];
  el("totals").innerHTML = tiles.map(([k, v, n]) =>
    '<div class="tot"><div class="k">' + esc(k) + '</div><div class="v">' + v +
    '</div><div class="n">' + esc(n) + "</div></div>"
  ).join("");
  el("totals").hidden = false;
}

function renderCrew(contract) {
  const crew = contract.crew;
  if (!crew.isCrew) {
    return '<div class="sect"><div class="lbl">Pilot</div>' +
      '<div class="muted">Legacy single-pilot contract - this schema carries no roster.</div></div>';
  }
  const rows = crew.members.map((member) => {
    const cls = member.state === "lost" ? "lost" : (member.materialized ? "live" : "");
    const chief = member.isCrewChief ? ' <span class="chief">*</span>' : "";
    return '<div class="crewman"><span class="dot ' + cls + '"></span>' +
      '<span class="hull">' + esc(member.shipTypeName || "?") + chief + "</span>" +
      '<span class="mrole">' + esc(member.role) + " / " + esc(member.state) + "</span></div>";
  }).join("");
  const summary = crew.alive + " of " + crew.total + " hulls" +
    (crew.lost ? ' <span class="badv">(' + crew.lost + " lost)</span>" : "");
  return '<div class="sect"><div class="lbl">Crew - ' + summary +
    '<i class="i" title="&quot;unmaterialized&quot; is normal: crews only become real ' +
    'ships while you are on grid.">i</i></div>' +
    '<div class="roster">' + rows + "</div>" +
    renderBoost(contract) + "</div>";
}

// Mining foreman burst state for the crew's support hull. Absent until the
// scheduler has seen the crew on grid, so say so rather than showing nothing.
// A boost that is off is a state worth seeing; why it is off, and the two
// absences that are not faults at all, are what the dot carries.
function renderBoost(contract) {
  const support = contract.miningSupport;
  if (!support) {
    return '<div class="lbl" style="margin:9px 0 0">Boost state unknown' +
      '<i class="i" title="The scheduler has not seen this crew on grid yet, so it has ' +
      'nothing to report.">i</i></div>';
  }
  if (support.configured === 0) {
    return '<div class="lbl" style="margin:9px 0 0">No burst fitted' +
      '<i class="i" title="No mining foreman burst is fitted on this crew, so there is ' +
      'no boost to run.">i</i></div>';
  }
  if (support.boosting) {
    return '<div class="lbl" style="margin:9px 0 0"><span class="okv">' +
      esc(support.label) + "</span></div>";
  }
  const why = support.lastErrorLabel
    ? '<i class="i" title="' + esc(support.lastErrorLabel) + '">i</i>'
    : "";
  return '<div class="lbl" style="margin:9px 0 0"><span class="badv">' +
    esc(support.label) + "</span>" + why + "</div>";
}

function renderLocation(contract) {
  const loc = contract.location;
  const nav = loc.navigation;
  const rows = [];
  if (nav && nav.inTransit) {
    // legCount is route length minus one, and a route that was never computed
    // leaves it at zero -- do not render "leg 1 of 0".
    const legs = nav.legCount > 0
      ? "leg " + (nav.legIndex + 1) + " of " + nav.legCount + ", arrives "
      : "arrives ";
    rows.push(["In transit", legs +
      '<span data-countdown="' + nav.arrivalAtMs + '">--</span>']);
    rows.push(["Heading to", systemRef(nav.destinationSystem)]);
  } else {
    rows.push(["Location", systemRef(loc.currentSystem)]);
  }
  if (loc.assignedSystem) rows.push(["Assigned", systemRef(loc.assignedSystem)]);
  if (loc.homeStation) rows.push(["Home", esc(loc.homeStation.name)]);
  if (loc.destinationStation && (!loc.homeStation || loc.destinationStation.id !== loc.homeStation.id)) {
    rows.push(["Destination", esc(loc.destinationStation.name)]);
  }
  return '<div class="sect"><div class="lbl">Position</div><dl class="kv">' +
    rows.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>").join("") +
    "</dl></div>";
}

function renderCargo(contract) {
  const cargo = contract.cargo;
  const rows = [["Status", esc(cargo.status || "n/a")]];
  if (cargo.hasDetail) {
    rows.push(["Miner holds", m3(cargo.minerHoldM3)]);
    rows.push(["Sealed cans", cargo.sealedCanCount + " (" + m3(cargo.sealedCanM3) + ")"]);
    rows.push(["Hauler load", m3(cargo.haulerLoadM3)]);
    if (cargo.activeTrip) rows.push(["Active trip", "yes"]);
  }
  if (cargo.activeManifestID) rows.push(["Manifest", '<span class="cref">' + esc(cargo.activeManifestID) + "</span>"]);
  const stats = contract.statistics || {};
  rows.push(["Lifetime", m3(stats.oreMinedM3 || 0) + " mined / " + m3(stats.cargoHauledM3 || 0) +
    " hauled / " + (stats.tripsCompleted || 0) + " trips"]);
  return '<div class="sect"><div class="lbl">Cargo</div><dl class="kv">' +
    rows.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>").join("") +
    "</dl></div>";
}

function renderMoneyAndTime(contract) {
  const money = contract.money;
  const time = contract.time;
  const rows = [];
  if (money.payrollPerHour) {
    rows.push(["Payroll", iskShort(money.payrollPerHour) + " /hr"]);
    rows.push(["Notional spend", iskShort(money.notionalAccrued)]);
    rows.push(["Mobilization", iskShort(money.mobilizationFee)]);
    rows.push(["Loss escrow", iskShort(money.lossEscrow)]);
  }
  rows.push(["Expires in", '<span data-countdown="' + time.expiresAtMs + '">--</span>']);
  const note = money.payrollPerHour
    ? '<i class="i" title="Prices are quoted. Living Universe 0.3.0 never debits a wallet ' +
      'for a crew, so hiring one costs nothing.">i</i>'
    : "";
  return '<div class="sect"><div class="lbl">Contract' + note + "</div><dl class=\"kv\">" +
    rows.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>").join("") +
    "</dl></div>";
}

export function renderCard(contract) {
  const ENDING_SOON_MS = 30 * 60 * 1000;
  const ending = contract.time.expiresInMs !== null && contract.time.expiresInMs < ENDING_SOON_MS;
  const classes = ["card", contract.state === "paused" ? "paused" : "", ending ? "ending" : ""];

  const orderClass = contract.order === "standby" ? "b-standby" : "b-order";
  const badges =
    '<span class="badge b-' + esc(contract.state) + '">' + esc(contract.stateLabel) + "</span>" +
    '<span class="badge ' + orderClass + '">' + esc(contract.orderLabel) + "</span>" +
    (contract.threatState && contract.threatState !== "clear"
      ? '<span class="badge b-threat">' + esc(contract.threatState) + "</span>" : "") +
    (contract.miningSupport && contract.miningSupport.configured > 0
      ? '<span class="badge ' + (contract.miningSupport.boosting ? "b-boost" : "b-noboost") +
        '">' + (contract.miningSupport.boosting ? "boosting" : "no boost") + "</span>"
      : "");

  const serial = String(contract.serial).padStart(4, "0");
  const name = contract.crewName || contract.packageName ||
    ((contract.role ? contract.role[0].toUpperCase() + contract.role.slice(1) : "Contract") +
      " #" + serial);
  const subtitle = contract.isCrewContract
    ? "Tier " + esc(contract.tierLabel || contract.tier) + " - " + esc(contract.composition || "")
    : "Legacy " + esc(contract.role) + " contract";

  return '<div class="' + classes.filter(Boolean).join(" ") + '">' +
    '<div class="chead"><div class="ctitle"><span class="cname">' +
      entLink("crew", contract.contractID, name) + "</span>" + badges + "</div>" +
    '<div class="csub">' + subtitle + "</div>" +
    '<div class="cref">#' + contract.serial + " - " + esc(contract.contractID) +
    " - owner " + contract.owner.characterID + "</div></div>" +
    renderLocation(contract) +
    renderCrew(contract) +
    renderCargo(contract) +
    renderMoneyAndTime(contract) +
    renderOrders(contract) +
    "</div>";
}

// ---- Orders ----
// One button per verb the contract's role accepts, posted through the same
// bridge the hire buttons use. The rules stay in the server: a button that
// should be refused is refused with /hireling's own wording, verbatim.

// The verbs each contract role accepts, mirroring ORDERS_BY_ROLE. The verbs
// that bind to the owner's position get a warning printed under the row.
export const ORDER_VERBS_BY_ROLE = {
  miner: ["mine", "standby", "home", "withdraw"],
  hauler: ["haul", "standby", "home", "withdraw"],
  combat: ["follow", "standby", "home", "withdraw"],
};
export const POSITION_BOUND_VERBS = { mine: true, haul: true, follow: true };

let orderInFlight = false;
let orderResult = null;         // { serial, tone, message, command }
// Serial of the contract whose Dismiss button is armed, or 0. Dismissal
// destroys the ships and archives the contract, and nothing on this panel
// brings either back -- so the first click only arms it.
let dismissArmed = 0;

function renderOrders(contract) {
  // Active and paused both hold a contract slot, and both can be dismissed to
  // get one back. Anything already archived has no buttons worth showing.
  if (!contract.isActive) return "";
  const verbs = ORDER_VERBS_BY_ROLE[String(contract.role || "")] || [];
  const bridgeUp = Boolean(hiring && hiring.online === true);
  const buttons = verbs.map((verb) =>
    '<button data-order="' + verb + '" data-serial="' + contract.serial +
    '" data-owner="' + contract.owner.characterID + '"' +
    (!bridgeUp || orderInFlight ? " disabled" : "") + ">" +
    verb[0].toUpperCase() + verb.slice(1) + "</button>"
  ).join("");
  const bound = verbs.filter((verb) => POSITION_BOUND_VERBS[verb])
    .map((verb) => verb[0].toUpperCase() + verb.slice(1));
  // Which ship and which system, named: the owner's, as the bridge sees them
  // now. An owner who is not logged in has no ship to bind to.
  const owner = ((hiring && hiring.pilots) || []).find((pilot) =>
    pilot.characterID === (contract.owner && contract.owner.characterID));
  const binding = bound.length
    ? '<span class="obind">' + esc(bound.join(" and ")) + (bound.length > 1 ? " bind" : " binds") +
      " to the ship " + (owner
        ? "<b>" + esc(owner.characterName) + "</b> is flying right now, in " +
          entLink("system", owner.systemID, owner.systemName || owner.systemID)
        : "its owner is flying, and the owner is not logged in") + ".</span>"
    : "";
  const offline = bridgeUp
    ? ""
    : '<span class="obind">Orders need the server; the bridge is not reachable.</span>';
  const result = orderResult && orderResult.serial === contract.serial
    ? '<div class="oresult ' + orderResult.tone + '">' + esc(orderResult.message) +
        (orderResult.command ? '<span class="cmd">' + esc(orderResult.command) + "</span>" : "") +
      "</div>"
    : "";
  return '<div class="sect orders"><div class="lbl">Orders</div>' +
    '<div class="orow">' + buttons + onAtlasButton(contract) + renderDismiss(contract, bridgeUp) + "</div>" +
    binding + offline + result + "</div>";
}

// Open the crew and centre the Atlas on where it is. Reads, so it is not drawn
// in the warning colour, and it does not need the bridge.
function onAtlasButton(contract) {
  const system = contract.location && contract.location.currentSystem;
  const systemID = Number(system && system.id) || 0;
  if (!systemID) return "";
  return '<button type="button" class="onatlas" data-onatlas="' + esc(contract.contractID) +
    '" data-system="' + systemID + '">On Atlas</button>';
}

// The dismiss control, armed by its own first click.
//
// Dismissing stands the crew down -- the ships are destroyed, not stored --
// and archives the contract, which is what returns its slot to the pool. There
// is no undo, so the disarmed button never posts anything.
//
// Disarmed it is an icon at the end of the order row rather than its own
// bordered zone below it: the zone was three lines of chrome around one button,
// on every card. Arming it is what unfolds the wording, because that sentence is
// what gates the second press -- and only then is it worth the room.
function renderDismiss(contract, bridgeUp) {
  const disabled = !bridgeUp || orderInFlight ? " disabled" : "";
  const attributes = ' data-dismiss="' + contract.serial +
    '" data-owner="' + contract.owner.characterID + '"' + disabled + ">";
  if (dismissArmed !== contract.serial) {
    return '<div class="danger"><button class="dismissbtn more" ' +
      'title="Dismiss this crew" aria-label="Dismiss this crew"' + attributes +
      "&hellip;</button></div>";
  }
  const crew = contract.crew;
  const hulls = crew && crew.isCrew && crew.total
    ? crew.total + (crew.total === 1 ? " hull" : " hulls")
    : "this contract's ship";
  return '<div class="danger armed">' +
    '<button class="dismissbtn"' + attributes + "Confirm dismiss</button>" +
    '<button class="cancelbtn" data-dismiss-cancel="1"' + disabled + ">Cancel</button>" +
    '<span class="dwarn">Destroys ' + esc(hulls) +
    " and archives the contract. This frees the slot and cannot be undone.</span></div>";
}

async function sendOrder(payload, serial) {
  orderInFlight = true;
  orderResult = { serial, tone: "", message: "Talking to the server...", command: "" };
  if (latest) render(latest);
  try {
    const response = await fetch("api/order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const answer = await response.json();
    orderResult = answer.online !== true
      ? { serial, tone: "err", message: answer.error || "The bridge could not be reached.", command: "" }
      : {
          serial,
          tone: answer.success ? "ok" : "no",
          message: answer.message || (answer.success ? "Ordered." : "The server refused."),
          command: answer.command || "",
        };
  } catch (error) {
    orderResult = { serial, tone: "err", message: "Order request failed: " + error.message, command: "" };
  }
  orderInFlight = false;
  await poll();
}

// Dismissal shares the orders result box: one contract, one place to look for
// what the server said.
async function sendDismiss(payload, serial) {
  orderInFlight = true;
  dismissArmed = 0;
  orderResult = { serial, tone: "", message: "Standing the crew down...", command: "" };
  if (latest) render(latest);
  try {
    const response = await fetch("api/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const answer = await response.json();
    orderResult = answer.online !== true
      ? { serial, tone: "err", message: answer.error || "The bridge could not be reached.", command: "" }
      : {
          serial,
          tone: answer.success ? "ok" : "no",
          message: answer.message || (answer.success ? "Dismissed." : "The server refused."),
          command: answer.command || "",
        };
  } catch (error) {
    orderResult = { serial, tone: "err", message: "Dismiss request failed: " + error.message, command: "" };
  }
  orderInFlight = false;
  await poll();
}

el("cards").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-order]");
  if (button && !button.disabled) {
    // Arming one contract's dismissal and then ordering it about is a change
    // of mind; do not leave the confirm button sitting there armed.
    dismissArmed = 0;
    sendOrder({
      characterID: Number(button.dataset.owner) || 0,
      contract: "#" + button.dataset.serial,
      order: button.dataset.order,
    }, Number(button.dataset.serial) || 0);
    return;
  }

  const onAtlas = event.target.closest("button[data-onatlas]");
  if (onAtlas) {
    openEntity("crew", onAtlas.dataset.onatlas);
    atlasCentreOn(Number(onAtlas.dataset.system) || 0);
    return;
  }

  const cancel = event.target.closest("button[data-dismiss-cancel]");
  if (cancel && !cancel.disabled) {
    dismissArmed = 0;
    if (latest) render(latest);
    return;
  }

  const dismiss = event.target.closest("button[data-dismiss]");
  if (!dismiss || dismiss.disabled) return;
  const serial = Number(dismiss.dataset.dismiss) || 0;
  if (dismissArmed !== serial) {
    dismissArmed = serial;
    orderResult = null;
    if (latest) render(latest);
    return;
  }
  sendDismiss({
    characterID: Number(dismiss.dataset.owner) || 0,
    contract: "#" + serial,
  }, serial);
});

