// ---- The Sandbox ----
// A slide-over rather than a tab: it opens over any workspace, from the header
// or from an action that needs it (a system's "Spawn rats here", the alliance
// war's "Stage a battle"), and closes back to where you were. Everything on it
// changes the running world, so it is drawn in the warning colour, and it names
// its target before anything can be pressed.
//
// ---- Rats ----
// Hostile NPCs on your own grid: something for a new fit or a fresh escort
// wing to shoot at. These are the NPC engine's authored pirates, not crews and
// not the ambient bot population -- they arrive hostile and they are transient,
// so nothing here is written to the game store.
//
// The catalog, the caps and the delivery modes all come from the same
// /api/hiring context the hire buttons use, and so does the pilot: one chooser
// serves both sections. Every button is one /npc, /npcw, /wnpc or /npcclear,
// run as the chosen character by the in-server bridge.

import { el, esc, paint } from "./core.js";
import { chosenPilot, hiring } from "./hiring.js";
import { pollTrainingSettings } from "./server.js";
import { mountFeatureSettings } from "./playerFeatures.js";

// b26 #530: the LU features drawer; read each time the Sandbox opens.
const featureDrawer = mountFeatureSettings({ node: el("sandfeatures"), apiBase: "api/features", prefix: "o", debug: true });

let ratAmount = 5;
let ratDelivery = "beside";
let ratGrade = "standard";
export let ratInFlight = false;
let ratResult = null;           // { tone, message, command }
// Scope of the clear whose confirm button is armed, or "". Clearing takes
// every NPC in scope, not only the ones a button spawned.
let ratClearArmed = "";
// Same idea, for the wreck/container clear (/testclear, /sysjunkclear) below
// it. A separate flag so arming one clear never arms the other.
let wreckClearArmed = "";
// The staged fleet battle: an order of battle a side, and how far apart the two
// sides land. Left is always Amarr and right always Caldari -- the mixed
// doctrine is the only one authored with a fit per role, and it is authored for
// those two factions.
//
// The two sides are independent, so 5 sniper battleships and 15 brawler
// cruisers against 20 sniper battleships is a legal fight. Every side gets one
// max-tank commander on top of its line, flying the heaviest class it brought.
const FLEET_MIN_SEPARATION_KM = 0.5;
const FLEET_MAX_SEPARATION_KM = 200;
// server/src/_secondary/allianceAi/allianceFcFleet.js clamps to the same
// number; this only keeps the panel from asking for something it will refuse.
const FLEET_MAX_HULLS_PER_SIDE = 120;
const FLEET_SIDES = [
  { key: "amarr", label: "Amarr (left)" },
  { key: "caldari", label: "Caldari (right)" },
];
// Which roles each class is authored for, and only those. `MIXED_SIDES` in
// server/src/_secondary/allianceAi/allianceFcFleet.js is the list: battleships
// snipe and brawl, cruisers add logistics, frigates only tackle. The spawner
// refuses a pair it has no doctrine for rather than silently dropping it, so a
// box the panel offered for cruiser tackle would be a button that fails. The
// grid leaves those cells empty instead.
const FLEET_CLASSES = [
  { value: "battleship", label: "Battleships", roles: ["sniper", "brawler"] },
  { value: "cruiser", label: "Cruisers", roles: ["sniper", "brawler", "logi"] },
  { value: "frigate", label: "Frigates", roles: ["tackle"] },
];
const FLEET_ROLES = [
  { value: "sniper", label: "Snipers" },
  { value: "brawler", label: "Brawlers" },
  { value: "logi", label: "Logi" },
  { value: "tackle", label: "Tackle" },
];

function fleetClassAllows(shipClass, role) {
  const entry = FLEET_CLASSES.find((candidate) => candidate.value === shipClass);
  return Boolean(entry && entry.roles.includes(role));
}

let fleetSeparationKm = 10;
// Amarr first, and both sides identical so a first press is a fair fight.
//
// Three sniper and two brawler battleships is the old five-hull default. The two
// logistics cruisers and two tackle frigates on top of it are effort 2's whole
// point: without a repping hull the remote-rep lane never fires, and without a
// tackler the claim spread is never exercised. The 2026-08-27 live duel was flown
// with neither, because until now the panel could not ask for either -- so the
// role AI shipped and has never been watched.
let fleetOrders = [
  {
    battleship: { sniper: 3, brawler: 2 },
    cruiser: { sniper: 0, brawler: 0, logi: 2 },
    frigate: { tackle: 2 },
  },
  {
    battleship: { sniper: 3, brawler: 2 },
    cruiser: { sniper: 0, brawler: 0, logi: 2 },
    frigate: { tackle: 2 },
  },
];

function fleetCount(sideIndex, shipClass, role) {
  const side = fleetOrders[sideIndex] || {};
  return Math.max(0, Math.trunc(Number((side[shipClass] || {})[role]) || 0));
}

function fleetSideTotal(sideIndex) {
  let total = 0;
  for (const entry of FLEET_CLASSES) {
    for (const role of entry.roles) total += fleetCount(sideIndex, entry.value, role);
  }
  return total;
}

// The one-line score under the grid, so the totals are visible without adding
// four numbers in your head. Each side's commander is the "1 +".
function fleetSummaryText() {
  return FLEET_SIDES
    .map((side, index) => side.label.replace(/ \(.*\)$/, "") + " 1 + " + fleetSideTotal(index))
    .join("  vs  ");
}

function fleetBlockReason() {
  for (let index = 0; index < FLEET_SIDES.length; index += 1) {
    if (fleetSideTotal(index) <= 0) {
      return FLEET_SIDES[index].label.replace(/ \(.*\)$/, "") + " has no hulls in it";
    }
    if (fleetSideTotal(index) > FLEET_MAX_HULLS_PER_SIDE) {
      return "A side is capped at " + FLEET_MAX_HULLS_PER_SIDE + " hulls";
    }
  }
  return null;
}

// Picking a different pilot in the context bar clears the sandbox's last
// answer, because that answer named the pilot it acted as. The Hiring module
// asks for it rather than reaching in: `ratInFlight` is the sandbox's own
// business, and a request that landed mid-flight has to be left alone.
export function clearRatResult() {
  renderSandboxTarget();
  if (ratInFlight) return;
  ratResult = null;
  ratClearArmed = "";
  wreckClearArmed = "";
  renderRats();
}

function ratCatalog() {
  return (hiring && hiring.rats) || null;
}

function ratDeliveryEntry() {
  const catalog = ratCatalog();
  const deliveries = (catalog && catalog.deliveries) || [];
  return deliveries.find((entry) => entry.deliveryID === ratDelivery) || deliveries[0] || null;
}

function ratAmountCap() {
  const delivery = ratDeliveryEntry();
  return delivery ? Number(delivery.maxAmount) || 1 : 1;
}

// The amount actually sent, which is the chosen one clamped to the delivery's
// own cap: warp-ins stop at 25 where a spawn beside you goes to 50.
function ratEffectiveAmount() {
  return Math.max(1, Math.min(ratAmount, ratAmountCap()));
}

// Picking a delivery with a lower cap moves the chosen amount down to the
// largest one still on offer. Clamping alone would put a number on the buttons
// that no chip was highlighting, which reads as having lost the selection.
function ratSnapAmount() {
  const cap = ratAmountCap();
  if (ratAmount <= cap) return;
  const offered = ((ratCatalog() || {}).amounts || []).filter((value) => value <= cap);
  ratAmount = offered.length ? offered[offered.length - 1] : cap;
}

function ratGradeEntry() {
  const catalog = ratCatalog();
  const grades = (catalog && catalog.grades) || [];
  return grades.find((entry) => entry.gradeID === ratGrade) || grades[0] || null;
}

function ratBlockReason(faction, pilot) {
  if (!pilot) return "No character online";
  // The command's own check is isSpaceSessionReady, and it has the last word;
  // this only keeps the button from claiming a docked spawn is possible.
  if (pilot.docked) return "Undock to spawn";
  const grade = ratGradeEntry();
  if (!grade || !faction.grades[grade.gradeID]) {
    return "No " + (grade ? grade.name.toLowerCase() : "") + " pool";
  }
  return null;
}

// An exclusive choice as one bordered group rather than as a loose row of
// chips: the group is what says "pick one of these", so the label beside it no
// longer has to.
function renderRatSeg(name, options, selected) {
  return '<div class="seg">' + options.map((option) =>
    '<button data-rat-' + name + '="' + esc(option.value) + '"' +
    (option.value === selected ? ' class="on"' : "") +
    (option.disabled ? " disabled" : "") +
    (option.title ? ' title="' + esc(option.title) + '"' : "") +
    ">" + esc(option.label) + "</button>"
  ).join("") + "</div>";
}

function renderRatOptions(catalog) {
  const delivery = ratDeliveryEntry();
  const cap = delivery ? Number(delivery.maxAmount) || 1 : 1;
  const grade = ratGradeEntry();

  const amounts = renderRatSeg("amount", (catalog.amounts || []).map((value) => ({
    value: String(value),
    label: String(value),
    disabled: value > cap,
    title: value > cap
      ? delivery.name + " is capped at " + cap + " hulls per command."
      : "",
  })), String(ratEffectiveAmount()));

  const deliveries = renderRatSeg("delivery", (catalog.deliveries || []).map((entry) => ({
    value: entry.deliveryID,
    label: entry.name,
  })), ratDelivery);

  const grades = renderRatSeg("grade", (catalog.grades || []).map((entry) => ({
    value: entry.gradeID,
    label: entry.name,
  })), grade ? grade.gradeID : "");

  // Each mode's own note is what the dot carries: it explains what the choice
  // means, and it is not what gates the press.
  const deliveryNote = delivery
    ? '<i class="i" title="' + esc(delivery.note) + '">i</i>' : "";
  const gradeNote = grade ? '<i class="i" title="' + esc(grade.note) + '">i</i>' : "";

  return '<div class="segrow"><span class="rlbl">How many</span>' + amounts + "</div>" +
    '<div class="segrow"><span class="rlbl">Arrival</span>' + deliveries + deliveryNote + "</div>" +
    '<div class="segrow"><span class="rlbl">Grade</span>' + grades + gradeNote + "</div>";
}

function renderRatFaction(faction, pilot, span) {
  const grade = ratGradeEntry();
  const pool = grade ? faction.grades[grade.gradeID] : null;
  const why = ratBlockReason(faction, pilot);
  const amount = ratEffectiveAmount();
  // One row per faction, one button wide. The reason a row is refused takes the
  // place of its hull count, because it is the thing you need before pressing.
  const meta = why
    ? '<span class="rwhy">' + esc(why) + "</span>"
    : '<span class="fd">' + esc(faction.damage) +
      (pool ? " &middot; " + pool.entryCount + " hulls" : "") + "</span>";
  // An odd faction count would leave the last row half a grid wide with nothing
  // beside it; it takes the full row instead.
  return '<div class="frow' + (span ? " span" : "") + (why ? " blocked" : "") + '">' +
    '<span class="fn">' + esc(faction.name) + "</span>" + meta +
    '<button class="ratbtn" data-rat-pool="' + esc(pool ? pool.poolID : "") + '"' +
      (why || ratInFlight || !pool ? " disabled" : "") + ">Spawn " + amount + "</button>" +
    "</div>";
}

// A fleet battle on your grid, now: Amarr on the left against Caldari on the
// right, a set distance apart, each side spawning as one tight cluster and
// pointed at the other.
//
// You build both sides yourself: a box per class and role that has an authored
// fit, and one distance. Every side also gets a max-tank fleet commander flying
// the heaviest class it brought, with its line anchored on it -- the snipers hold
// the back line off the commander while the brawlers close to their own short
// range, which is the whole point of a mixed fleet. Nothing here is symmetric
// unless you make it so.
//
// Logistics cruisers and tackle frigates are boxes too. They are what makes the
// role AI do anything: nothing reps without a repping hull on grid, and nothing
// claims a tackle without a tackler.
//
// It leaves the war alone: these hulls are not fleet records, so no cap,
// cooldown or ledger moves because of them, and the next press clears the last
// battle before staging a new one.
function renderFleetBattle(pilot) {
  const why = !pilot
    ? "No character online"
    : pilot.docked
      ? "Undock to stage a fight on your grid"
      : fleetBlockReason();

  const head = '<tr><th></th>' + FLEET_SIDES.map((side, index) =>
    (index > 0 ? '<th class="gap"></th>' : "") +
    '<th class="side" colspan="' + FLEET_ROLES.length + '">' + esc(side.label) + "</th>"
  ).join("") + "</tr>" +
    "<tr><th></th>" + FLEET_SIDES.map((side, index) =>
      (index > 0 ? '<th class="gap"></th>' : "") +
      FLEET_ROLES.map((role) => "<th>" + esc(role.label) + "</th>").join("")
    ).join("") + "</tr>";

  const rows = FLEET_CLASSES.map((entry) =>
    '<tr><td class="cls">' + esc(entry.label) + "</td>" +
    FLEET_SIDES.map((side, index) =>
      (index > 0 ? '<td class="gap"></td>' : "") +
      FLEET_ROLES.map((role) => {
        // An empty cell is a class this role has no authored fit for. Leaving the
        // column in place keeps every side's roles under one heading.
        if (!entry.roles.includes(role.value)) return '<td class="nofit"></td>';
        const id = "fleet-" + index + "-" + entry.value + "-" + role.value;
        return "<td>" +
          '<input type="number" id="' + id + '" min="0" max="' + FLEET_MAX_HULLS_PER_SIDE +
          '" value="' + fleetCount(index, entry.value, role.value) + '"' +
          ' aria-label="' + esc(side.label + " " + entry.label + " " + role.label) + '"' +
          (ratInFlight ? " disabled" : "") + "></td>";
      }).join("")
    ).join("") + "</tr>"
  ).join("");

  // Every cell on a body row except the leading class name: a role column per
  // side, plus the spacer column between the two sides.
  const columns = FLEET_SIDES.length * FLEET_ROLES.length + (FLEET_SIDES.length - 1);
  const note = "Each side is a commander plus the line above it, anchored on it. These " +
    "hulls are not fleet records: no cap, cooldown or ore ledger moves because of them, " +
    "and each side spawns clustered within 1 km. The next press clears the last battle.";

  return '<div class="tool">' +
    '<div class="th"><h2>Stage a fleet battle</h2>' +
      '<span class="sub">Amarr against Caldari, on your grid' +
      '<i class="i" title="' + esc(note) + '">i</i></span></div>' +
    '<div class="tb">' +
    '<table class="fleetgrid"><thead>' + head + "</thead><tbody>" + rows + "</tbody>" +
    '<tfoot><tr><td class="cls">Total</td><td colspan="' + columns + '" id="fleetsum">' +
      esc(fleetSummaryText()) + "</td></tr></tfoot></table>" +
    '<div class="stagerow">' +
      '<label class="rlbl" for="fleetgap">Sides apart</label>' +
      '<input type="number" id="fleetgap" min="' + FLEET_MIN_SEPARATION_KM +
        '" max="' + FLEET_MAX_SEPARATION_KM + '" step="0.5" value="' +
        fleetSeparationKm + '"' + (ratInFlight ? " disabled" : "") + ">" +
      '<span class="muted">km</span>' +
      '<button class="stagebtn" data-fleet-stage="1"' +
        (why || ratInFlight ? " disabled" : "") + ">Stage the fight</button>" +
      (why ? '<span class="cwarn">' + esc(why) + ".</span>" : "") +
    "</div>" +
    '<div class="note">Snipers hold the back line off the commander, brawlers close ' +
    "and orbit, logi rep the called target and tackle frigates leave the ball to hold " +
    "their claim.</div></div></div>";
}

// The two clears, the second of which is armed by its own first click.
//
// /npcclear filters on entity type and not on who spawned what, so it takes
// belt rats, ambient Living Universe hostiles and any dungeon spawn in scope
// along with the ones these buttons made. They come back on their own
// schedules; the system-wide one is worth a second click all the same.
// One row per clear, its scope written on the row rather than in a paragraph
// under four buttons. A system-wide clear is armed by its own first click; the
// two system rows arm separately, so arming the rats can never fire the wrecks.
function clearRow(label, scope, attribute, armed, usable, cancelAttribute, warning) {
  const disabled = usable ? "" : " disabled";
  const press = '<button class="' + (scope === "system" ? "dismissbtn" : "") + '" ' +
    attribute + '="' + scope + '"' + disabled + ">" +
    (armed ? "Confirm" : "Clear") + "</button>";
  return '<div class="clearrow"><span class="cl">' + label +
    '<span class="' + (armed || scope === "system" ? "cwarn" : "") + '">' +
    esc(warning) + "</span></span>" + press +
    (armed
      ? '<button class="cancelbtn" ' + cancelAttribute + '="1"' + disabled + ">Cancel</button>"
      : "") +
    "</div>";
}

// The rats and the wrecks are two commands apiece -- /npcclear against
// /testclear and /sysjunkclear -- so a press on one row never touches the other
// kind. They share this pane's in-flight guard and result box.
function renderClears(pilot) {
  const usable = Boolean(pilot) && !ratInFlight;
  const where = esc((pilot && (pilot.systemName || pilot.systemID)) || "this system");
  const scopeNote = "/npcclear filters on entity type, not on who spawned what: belt " +
    "rats and the ambient Living Universe hostiles in range go too.";
  return '<div class="tool danger">' +
    '<div class="th"><h2>Clear the field</h2>' +
      '<span class="sub">takes everything in scope' +
      '<i class="i" title="' + esc(scopeNote) + '">i</i></span></div>' +
    '<div class="tb">' +
    clearRow("Rats", "grid", "data-rat-clear", false, usable, "",
      "within 250 km of me") +
    clearRow("Rats", "system", "data-rat-clear", ratClearArmed === "system", usable,
      "data-rat-clear-cancel",
      "everything in " + where + ", including belt rats and ambient hostiles") +
    clearRow("Wrecks and containers", "grid", "data-wreck-clear", false, usable, "",
      "within 20 km of me") +
    clearRow("Wrecks and containers", "system", "data-wreck-clear",
      wreckClearArmed === "system", usable, "data-wreck-clear-cancel",
      "every wreck and container in " + where) +
    "</div></div>";
}

// The sandbox: four tools that only ever had a section in common, laid out as
// panes rather than stacked inside one. Nothing here is written to disk, and
// every button on it changes the running world -- which is why it is a
// slide-over of its own rather than the first two screens of the crews cards.
export function renderRats() {
  const node = el("rats");
  node.hidden = false;
  renderSandboxTarget();

  if (!hiring || hiring.online !== true) {
    paint(node, '<div class="tool"><div class="th"><h2>Sandbox</h2></div>' +
      '<div class="hoff">' +
      esc((hiring && hiring.error) || "Checking whether the server is up...") +
      "</div></div>", renderRats);
    return;
  }

  const catalog = ratCatalog();
  if (!catalog || catalog.available !== true) {
    paint(node, '<div class="tool"><div class="th"><h2>Spawn rats on my grid</h2></div>' +
      '<div class="hoff">' +
      esc((catalog && catalog.reason) ||
        "This server did not report any NPC spawn pools.") + "</div></div>", renderRats);
    return;
  }

  const pilot = chosenPilot();
  const spawnNote = "Transient spawns: hostile on arrival, not written to disk, and they " +
    "will shoot whatever is closest -- your crews included.";

  const result = ratResult
    ? '<div class="hresult ' + ratResult.tone + '">' + esc(ratResult.message) +
        (ratResult.command ? '<span class="cmd">' + esc(ratResult.command) + "</span>" : "") +
      "</div>"
    : "";

  paint(node,
    '<div class="toolcol">' +
      '<div class="tool danger">' +
        '<div class="th"><h2>Spawn rats on my grid</h2>' +
          '<span class="sub">hostile on arrival' +
          '<i class="i" title="' + esc(spawnNote) + '">i</i></span></div>' +
        '<div class="tb">' + renderRatOptions(catalog) +
          '<div class="flist">' +
            catalog.factions.map((faction, index) => renderRatFaction(faction, pilot,
              index === catalog.factions.length - 1 && catalog.factions.length % 2 === 1
            )).join("") +
          "</div>" + result + "</div>" +
      "</div>" +
      renderClears(pilot) +
    "</div>" +
    renderFleetBattle(pilot),
    renderRats);
}

// ---- the slide-over ----

export let sandboxOpen = false;
// Where it was opened from: { via, systemID, place } or null for the header.
let sandboxFrom = null;

// Every command here acts on the acting character's grid, so the target is
// theirs. Opened from a system, the slide-over says whether that is the same
// place: pre-filled when it is, and plainly not when it is not -- a target the
// command cannot act on is not one to offer.
function targetMarkup() {
  const pilot = chosenPilot();
  if (!pilot) {
    return '<div class="icallout warnc">Nobody is logged in. Every command here acts as a ' +
      "character, on that character's grid.</div>";
  }
  const where = esc(pilot.systemName || "system " + pilot.systemID);
  const grid = "<b>" + esc(pilot.characterName) + "</b>'s grid in <b>" + where + "</b>" +
    (pilot.docked ? " (docked: undock first)" : "");
  if (sandboxFrom && sandboxFrom.systemID && Number(sandboxFrom.systemID) !== Number(pilot.systemID)) {
    return '<div class="icallout warnc">Opened from <b>' + esc(sandboxFrom.place || "system " + sandboxFrom.systemID) +
      "</b>, but nothing here can act there: the target is " + grid +
      ". Teleport from the inspector first to act in " + esc(sandboxFrom.place || "that system") + ".</div>";
  }
  return '<div class="icallout warnc">Target: ' + grid + ".</div>";
}

export function renderSandboxTarget() {
  const node = el("sandtarget");
  if (node) paint(node, targetMarkup(), renderSandboxTarget);
}

export function openSandbox(from = null) {
  sandboxOpen = true;
  sandboxFrom = from && (from.systemID || from.via) ? from : null;
  el("sandbox").hidden = false;
  document.body.classList.toggle("sandboxing", true);
  renderSandboxTarget();
  renderRats();
  // Skill training speed lives here too; its card reads the server's settings.
  pollTrainingSettings();
  if (featureDrawer) featureDrawer.load();
}

export function closeSandbox() {
  sandboxOpen = false;
  sandboxFrom = null;
  el("sandbox").hidden = true;
  document.body.classList.toggle("sandboxing", false);
}

el("sandopen").addEventListener("click", () => openSandbox(null));
el("sandclose").addEventListener("click", () => closeSandbox());

async function sendRat(route, payload, pending) {
  ratInFlight = true;
  ratClearArmed = "";
  wreckClearArmed = "";
  ratResult = { tone: "", message: pending, command: "" };
  renderRats();
  try {
    const response = await fetch(route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const answer = await response.json();
    ratResult = answer.online !== true
      ? { tone: "err", message: answer.error || "The bridge could not be reached.", command: "" }
      : {
          tone: answer.success ? "ok" : "no",
          message: answer.message || (answer.success ? "Done." : "The server refused."),
          command: answer.command || "",
        };
  } catch (error) {
    ratResult = { tone: "err", message: "Request failed: " + error.message, command: "" };
  }
  ratInFlight = false;
  renderRats();
}

// Other clicks re-render the section, which would wipe a half-typed number;
// keep all of them in state as they change. Nothing here re-renders -- the
// totals line is patched in place instead, so typing never moves the caret.
el("rats").addEventListener("input", (event) => {
  const field = (event.target && event.target.id) || "";
  if (field === "fleetgap") {
    const typed = Number(event.target.value);
    if (Number.isFinite(typed) && typed >= FLEET_MIN_SEPARATION_KM) {
      fleetSeparationKm = Math.min(FLEET_MAX_SEPARATION_KM, typed);
    }
    return;
  }
  const box = /^fleet-([01])-([a-z]+)-([a-z]+)$/.exec(field);
  if (!box) return;
  const [, side, shipClass, role] = box;
  // Zero is a real answer -- it is how you leave a class out -- so this checks
  // for a number rather than for a truthy one. An empty box reads as zero
  // while it is being retyped, and the summary follows it.
  const typed = Math.trunc(Number(event.target.value));
  // A box whose class/role pair is not authored has no cell to type into, so
  // reaching here with one means a hand-edited DOM. Refuse rather than seed a
  // key the spawner would reject.
  if (!fleetClassAllows(shipClass, role)) return;
  const counts = fleetOrders[Number(side)][shipClass] ||
    (fleetOrders[Number(side)][shipClass] = {});
  counts[role] = Number.isFinite(typed) && typed >= 0
    ? Math.min(FLEET_MAX_HULLS_PER_SIDE, typed)
    : 0;
  const summary = el("fleetsum");
  if (summary) summary.textContent = fleetSummaryText();
});

el("rats").addEventListener("click", (event) => {
  const chip = event.target.closest(
    "button[data-rat-amount], button[data-rat-delivery], button[data-rat-grade]");
  if (chip && !chip.disabled) {
    if (chip.dataset.ratAmount !== undefined) ratAmount = Number(chip.dataset.ratAmount) || 1;
    if (chip.dataset.ratDelivery !== undefined) {
      ratDelivery = chip.dataset.ratDelivery;
      ratSnapAmount();
    }
    if (chip.dataset.ratGrade !== undefined) ratGrade = chip.dataset.ratGrade;
    renderRats();
    return;
  }

  const spawn = event.target.closest("button[data-rat-pool]");
  if (spawn && !spawn.disabled) {
    const pilot = chosenPilot();
    if (!pilot) return;
    const amount = ratEffectiveAmount();
    sendRat("api/rats", {
      characterID: pilot.characterID,
      poolID: spawn.dataset.ratPool,
      amount,
      delivery: ratDelivery,
    }, "Spawning " + amount + " hostiles...");
    return;
  }

  const stage = event.target.closest("button[data-fleet-stage]");
  if (stage && !stage.disabled) {
    const pilot = chosenPilot();
    if (!pilot) return;
    // Let go of whichever box the caret was in: the section is about to redraw
    // with the request's progress in it, and a focused field would hold that
    // repaint off. Blurring does not change what the boxes say.
    const caretIn = document.activeElement;
    if (caretIn && caretIn.tagName === "INPUT" && el("rats").contains(caretIn)) {
      caretIn.blur();
    }
    // Read the boxes rather than trusting state: a value the browser restored
    // on a reload never fired an input event.
    for (let side = 0; side < FLEET_SIDES.length; side += 1) {
      for (const entry of FLEET_CLASSES) {
        fleetOrders[side][entry.value] = fleetOrders[side][entry.value] || {};
        for (const role of entry.roles) {
          const box = el("fleet-" + side + "-" + entry.value + "-" + role);
          if (!box) continue;
          const typed = Math.trunc(Number(box.value));
          fleetOrders[side][entry.value][role] =
            Number.isFinite(typed) && typed >= 0
              ? Math.min(FLEET_MAX_HULLS_PER_SIDE, typed)
              : 0;
        }
      }
    }
    const gapBox = el("fleetgap");
    const typedGap = Number(gapBox && gapBox.value);
    // An emptied box keeps the last distance that was good rather than
    // silently reverting to the default one.
    if (Number.isFinite(typedGap) && typedGap > 0) {
      fleetSeparationKm = Math.max(
        FLEET_MIN_SEPARATION_KM, Math.min(FLEET_MAX_SEPARATION_KM, typedGap));
    }
    const blocked = fleetBlockReason();
    if (blocked) {
      ratResult = { tone: "no", message: blocked + ".", command: "" };
      renderRats();
      return;
    }
    sendRat(
      "api/mixedduel",
      {
        characterID: pilot.characterID,
        sides: fleetOrders,
        separationMeters: Math.round(fleetSeparationKm * 1000),
      },
      "Staging a fleet battle on your grid...");
    return;
  }

  const cancel = event.target.closest("button[data-rat-clear-cancel]");
  if (cancel && !cancel.disabled) {
    ratClearArmed = "";
    renderRats();
    return;
  }

  const wreckCancel = event.target.closest("button[data-wreck-clear-cancel]");
  if (wreckCancel && !wreckCancel.disabled) {
    wreckClearArmed = "";
    renderRats();
    return;
  }

  const clear = event.target.closest("button[data-rat-clear]");
  if (clear && !clear.disabled) {
    const pilot = chosenPilot();
    if (!pilot) return;
    const scope = clear.dataset.ratClear;
    // The grid clear is reversible in the only sense that matters -- press a
    // faction button again. Emptying the whole system of NPCs is not, so it arms.
    if (scope === "system" && ratClearArmed !== "system") {
      ratClearArmed = "system";
      ratResult = null;
      renderRats();
      return;
    }
    sendRat("api/ratclear", { characterID: pilot.characterID, scope },
      scope === "grid" ? "Clearing the grid..." : "Clearing the system...");
    return;
  }

  const wreckClear = event.target.closest("button[data-wreck-clear]");
  if (!wreckClear || wreckClear.disabled) return;
  const pilot = chosenPilot();
  if (!pilot) return;
  const scope = wreckClear.dataset.wreckClear;
  if (scope === "system" && wreckClearArmed !== "system") {
    wreckClearArmed = "system";
    ratResult = null;
    renderRats();
    return;
  }
  sendRat("api/wreckclear", { characterID: pilot.characterID, scope },
    scope === "grid" ? "Clearing wrecks on the grid..." : "Clearing wrecks in the system...");
});

