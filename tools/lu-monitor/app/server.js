// ---- Server ----
// The world as a whole, and the process running it: population counts with the
// trend this page has watched them take, the subsystems, the settings that
// change the running world, the road network's counts, and the process's memory.
// This was the Universe tab, translated from dhaginator's sidecar monitor: the
// questions are his, the numbers are this tree's own.
//
// Two sources behind one page. Live counts come from the bridge, which calls
// getStatus() inside the server; the activity breakdown and the whole page with
// the server stopped come from the game store, up to 25 seconds old. Every
// strip says which it got, because the two disagree by design.

import { duration, el, esc, markGood, paint, secClass, tile } from "./core.js";
import { entLink } from "./links.js";
import { loadStarmap, mapRegionIndexByID, mapRegionNameAt, starmapReady } from "./map.js";
import { setPulse, showAtlasPreset } from "./shell.js";

let universeData = null;
let universeSettings = null;
// Values the operator has picked but not saved. Kept out of the rendered state
// so a poll landing mid-edit repaints without throwing the choice away.
let universeDraft = {};
let universeSaving = false;
let universeResult = null;
// Skill training speed and corp recruitment rate are drawn in the Sandbox, not
// in Server -> Settings: the owner moved them there. They are the same settings
// behind the same guarded POST, so the two groups share one draft and one save
// in flight; only the container, the Apply button and the result line are the
// Sandbox's own.
const SANDBOX_SETTING_IDS = new Set(["skillTrainingSpeed", "recruitmentRate"]);
let trainingResult = null;

function settingsFor(inSandbox) {
  return universeSettings && universeSettings.settings
    ? universeSettings.settings.filter((setting) => SANDBOX_SETTING_IDS.has(setting.id) === inSandbox)
    : [];
}
// The last good /api/traffic: the busiest systems off the same snapshot the
// system inspector's Traffic tab reads.
let traffic = null;
// When the last read landed, and why the latest did not, for the source line.
let readAtMs = 0;
let readProblem = "";

// ---- trends ----
// The server keeps no history of its counts, so this page keeps its own: one
// sample per /api/universe answer it read, the newest 120, which at the
// shipped five-second poll is ten minutes. Only this workspace polls the
// route, so the line has gaps where the page was elsewhere -- each point is a
// read, not a clock tick, and the line says so.
export const TREND_SAMPLES = 120;
export const trend = [];

const TREND_KEYS = ["people", "flights", "real", "virtual", "inSpace", "docked", "busy", "fights", "pirates"];

function sampleOf(view) {
  const population = view.population || {};
  const presence = population.presence || {};
  const people = population.actualUniquePeople === undefined
    ? population.pilots : population.actualUniquePeople;
  return {
    people, flights: population.flights, real: population.materializedShips,
    virtual: presence.virtual, inSpace: presence.inSpace, docked: presence.docked,
    busy: population.systemsWithTraffic, fights: (view.encounters || {}).total,
    pirates: population.hostilePilots,
  };
}

function recordTrend(view) {
  if (!view || (!view.snapshotAvailable && view.source !== "live")) return;
  trend.push({ atMs: Date.now(), values: sampleOf(view) });
  if (trend.length > TREND_SAMPLES) trend.splice(0, trend.length - TREND_SAMPLES);
}

// A line over the samples this page has, or "" with fewer than two: one point
// is not a trend and drawing it flat would claim one.
export function sparkline(key) {
  const points = trend.map((sample) => Number(sample.values[key]))
    .filter((value) => Number.isFinite(value));
  if (points.length < 2) return "";
  const low = Math.min(...points);
  const high = Math.max(...points);
  const span = high - low || 1;
  const width = 120;
  const height = 16;
  const step = width / (points.length - 1);
  const line = points.map((value, index) =>
    (index * step).toFixed(1) + "," + (height - 1 - ((value - low) / span) * (height - 2)).toFixed(1)).join(" ");
  return '<svg class="spark" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + " " +
    height + '" role="img" aria-label="' + esc(key) + " over the last " + points.length +
    ' reads"><polyline fill="none" stroke="currentColor" points="' + line + '"/></svg>';
}

// How old the server's cached status walk is (issue #393): the server reuses one
// walk for 30-60 s, so the panel says "data 12 s old" rather than hiding it.
function dataAge(ms) {
  return Math.max(0, Math.floor(Number(ms) / 1000)) + " s";
}

function uniNum(value) {
  return Number(value || 0).toLocaleString();
}

function mib(bytes) {
  return Math.round(Number(bytes || 0) / 1048576).toLocaleString() + " MiB";
}

// A band heading: what this strip counts, and which of the two sources it came
// from. The page mixes live bridge counts with a game store snapshot up to
// 25 seconds old, and it used to say so once, at the top, in prose -- so a strip
// three screens down had nothing on it saying which answer it was.
//
// `source` is "live", "snap" or "" for a band that is neither.
function bandLabel(title, note, source, sourceText, dot) {
  return '<div class="bandlbl"><span class="k">' + esc(title) + "</span>" +
    (note ? '<span class="n">' + note + "</span>" : "") +
    (source || dot
      ? '<span class="right">' +
        (source ? '<span class="src ' + source + '">' + esc(sourceText) + "</span>" : "") +
        (dot || "") + "</span>"
      : "") +
    "</div>";
}

function renderUniverseBar() {
  const node = el("unibar");
  if (!universeData) {
    paint(node, '<div class="where">Reading...</div>', renderUniverseBar);
    return;
  }
  const live = universeData.source === "live";
  const snapshot = universeData.snapshot || {};
  // The snapshot's age is worth stating even when the live half answered,
  // because the activity breakdown below is still coming off disk.
  const age = snapshot.ageMs === null || snapshot.ageMs === undefined
    ? "never written"
    : duration(snapshot.ageMs) + " old";
  const generation = snapshot.generation
    ? " &middot; generation " + snapshot.generation
    : "";
  const incomplete = snapshot.status && !snapshot.complete
    ? ' <span class="warnv">write ' + esc(snapshot.status) + "</span>"
    : "";
  paint(node,
    "<h2>The living universe</h2>" +
    '<span class="unisrc ' + (live ? "live" : "snapshot") + '">' +
      (live ? "live from the server" : "game store snapshot") + "</span>" +
    '<div class="where">Snapshot ' +
      (snapshot.stale ? '<span class="warnv">' + esc(age) + "</span>" : esc(age)) +
      generation + incomplete +
      (live && Number.isFinite(universeData.statusAgeMs)
        ? " &middot; live counts, data " + dataAge(universeData.statusAgeMs) + " old"
        : "") +
      (live ? "" : ' &middot; <span class="warnv">' +
        esc(universeData.liveReason || "the server is not answering") + "</span>") +
    "</div>",
    renderUniverseBar);
}

function renderUniverseTotals() {
  const node = el("unitotals");
  if (!universeData) return;
  const population = universeData.population;
  const presence = population.presence || {};
  const live = universeData.source === "live";
  const actualPeople = population.actualUniquePeople === undefined
    ? population.pilots
    : population.actualUniquePeople;
  const actorRows = population.actorRows;
  const peopleNote = population.target
    ? "authoritative people; configured target " + uniNum(population.target) +
      (actorRows !== undefined && actorRows !== actualPeople
        ? " · " + uniNum(actorRows) + " actor rows joined"
        : "")
    : "authoritative people in the population";

  // Physical against virtual is the split nothing in the game client can tell
  // you, and the reason this strip leads with it. Most of a busy Local is
  // bookkeeping; only a materialized hull is a ship you can shoot.
  // Each tile carries the line this page has watched it draw. `spark` appends it
  // to the tile's note, which is markup already.
  const spark = (note, key) => note + sparkline(key);
  const tiles = [
    tile("Unique people", uniNum(actualPeople), spark(esc(peopleNote), "people")),
    tile("Flights", uniNum(population.flights), spark("wings, runs and patrols", "flights")),
    tile("Real ships", uniNum(population.materializedShips),
      spark("physical hulls on grid", "real"), population.materializedShips > 0 ? "okv" : ""),
    tile("Virtual", uniNum(presence.virtual), spark("flying, but not entities", "virtual")),
    tile("In space", uniNum(presence.inSpace), spark("visible in Local", "inSpace")),
    tile("Docked", uniNum(presence.docked), spark("not in Local at all", "docked")),
    tile("Systems busy", uniNum(population.systemsWithTraffic), spark("have traffic in them", "busy")),
    tile("Fights", uniNum((universeData.encounters || {}).total),
      spark(uniNum((universeData.encounters || {}).active) + " under way", "fights"),
      (universeData.encounters || {}).active > 0 ? "warnv" : ""),
  ];
  if (population.hostilePilots !== null && population.hostilePilots !== undefined) {
    tiles.push(tile("Pirates", uniNum(population.hostilePilots), spark("in space right now", "pirates"),
      population.hostilePilots > 0 ? "warnv" : ""));
  }
  // b28 solo split: solo share now against the target, shown once the controller has run.
  const solo = population.soloSplit;
  if (solo && solo.roles) {
    const share = (role) => {
      const row = solo.roles[role];
      if (!row || !row.eligiblePilots) return "";
      const target = Math.round((row.targetSolos * 1000) / row.eligiblePilots) / 10;
      return role + "s " + row.sharePercent + "% (target " + target + "%)";
    };
    const line = [share("hauler"), share("miner")].filter(Boolean).join(", ");
    const blocked = (solo.blocked || []).slice(0, 3).map((row) => row.reason + " " + row.count).join(", ");
    // Escort demand (SS-13): escort orders open now, free escort wings, calls that found no wing since start.
    const demand = solo.escortDemand;
    const escorts = demand ? " \u00b7 escorts: " + uniNum(demand.preventiveOpen) + " preventive + " +
      uniNum(demand.reportedOpen) + " reported open, " + uniNum(demand.waiting) + " waiting, " +
      (demand.freeEscortWings === null ? "-" : uniNum(demand.freeEscortWings)) + " wings free, " +
      uniNum(demand.noWingMisses) + " no-wing misses" : "";
    tiles.push(tile("Solo pilots", esc(line || "-"),
      esc((solo.paused ? "PAUSED: " + solo.paused + " \u00b7 " : solo.enabled ? "" : "switch off \u00b7 ") +
        uniNum(solo.splits) + " splits, " + uniNum(solo.merges) + " merges, " + uniNum(solo.waiting) + " waiting" +
        (blocked ? " \u00b7 held by " + blocked : "") + escorts), solo.paused ? "warnv" : ""));
  }
  // b26: shown only while the server runs Incursion avoidance (null otherwise).
  const avoided = universeData.incursionAvoid;
  if (avoided) {
    tiles.push(tile("Incursion systems avoided", uniNum(avoided.systems),
      "flights rerouted " + uniNum(avoided.rerouted) + " &middot; flights waiting " + uniNum(avoided.waiting) + " (since server start)",
      avoided.systems > 0 ? "warnv" : ""));
  }
  if (!live && presence.unassigned) {
    tiles.push(tile("Unassigned", uniNum(presence.unassigned), "no flight"));
  }
  node.hidden = false;
  paint(node,
    bandLabel("Population",
      (population.target ? "against a target of " + uniNum(population.target) + " &middot; " : "") +
        "trends are this page's last " + trend.length + " of " + TREND_SAMPLES +
        " reads, kept only while it is open",
      live ? "live" : "snap", live ? "live" : "snapshot") +
    '<div class="totals">' + tiles.join("") + "</div>",
    renderUniverseTotals);
}


// Census reasons in plain words; the code stays on hover. The #244 code is the
// census's catch-all for "no work evidence", not an open issue (#244 is closed).
const CENSUS_REASON_TEXT = {
  ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244: "work not confirmed yet",
};
function censusReasonText(code) {
  return code ? CENSUS_REASON_TEXT[code] || String(code) : "";
}
// A role the faction is given no pilots for (e.g. shuttles and couriers since
// #294, empire raiders who fly as police) is not missing work.
function notPlanned(cell) {
  return Number(cell.targetActors ?? cell.target) === 0 && !Number(cell.actualActors ?? cell.actors);
}

function renderUniverseAllocation() {
  const node = el("uniallocation");
  const population = universeData && universeData.population;
  const allocation = population && population.allocation;
  const capacity = population && population.manufacturerCapacity;
  if (!allocation && !capacity) { node.hidden = true; return; }
  node.hidden = false;

  const census = allocation && allocation.census || null;
  const actual = allocation && allocation.actual || census && census.actual || null;
  const target = allocation && allocation.target && typeof allocation.target === "object"
    ? allocation.target
    : census && census.target || null;
  const manufacturer = allocation && allocation.manufacturer || capacity || null;
  const formations = allocation && allocation.formations || census && census.formations || null;
  const migration = allocation && (allocation.censusMigration || allocation.migration) || {};
  const cells = allocation && allocation.roleCells || [];
  const factionNames = new Map(cells.map(cell => [Number(cell.factionID), cell.factionName]));
  const fallbackLabel = cell => {
    const reasons = Object.entries(cell.fallbackReasons || {})
      .map(([reason, count]) => esc(reason) + " × " + uniNum(count));
    return cell.fallbackActors > 0
      ? uniNum(cell.fallbackActors) + (reasons.length ? " · " + reasons.join(", ") : " fallback")
      : "primary specialist";
  };
  const statusLabel = cell => {
    if (notPlanned(cell)) return "not planned for this faction";
    const labels = [];
    const blockers = Object.entries(cell.workBlockers || {})
      .filter(([, count]) => Number(count) > 0)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([reason, count]) => uniNum(count) + " " + reason);
    if (cell.activeActors) labels.push(uniNum(cell.activeActors) + " active");
    if (cell.idleReadyActors) labels.push(uniNum(cell.idleReadyActors) + " idle but ready");
    if (cell.operational) labels.push("cell operational");
    else if (cell.operationalStatus === "unknown") {
      labels.push("work status unknown: " + (censusReasonText(cell.operationalReason) || "no work contract"));
    } else labels.push(uniNum(cell.workBlockedActors) + " blocked: " +
      (blockers.join(", ") || censusReasonText(cell.operationalReason) || "work unavailable"));
    if (cell.shortfall > 0) labels.push("target shortfall");
    if (cell.migrationPending) labels.push("migration pending");
    return labels.join(" · ") || "unallocated";
  };
  const roleTable = cells.length
    ? '<div class="allocscroll"><table class="rtable dense"><thead><tr>' +
      '<th>Faction</th><th>Role</th><th>Employer</th><th>Family</th>' +
      '<th class="num">Target</th><th class="num">Allocated</th>' +
      '<th class="num">Legal</th><th class="num">Capable</th>' +
      '<th class="num">Usable</th><th class="num">Operational</th>' +
      '<th class="num">Short</th><th>Work state</th><th>Fallback</th></tr></thead><tbody>' +
      cells.map(cell => '<tr>' +
        '<td>' + esc(cell.factionName) + '</td><td>' + esc(cell.role) + '</td>' +
        '<td>' + entLink("corp", cell.corporationID, cell.corporationName) +
          (cell.policyReason ? '<div class="rid">' + esc(cell.policyReason) + '</div>' : '') + '</td>' +
        '<td>' + esc(cell.operatingFamily) + '</td>' +
        '<td class="num">' + uniNum(cell.targetActors) + '</td>' +
        '<td class="num ' + (cell.filled ? 'okv' : 'warnv') + '">' + uniNum(cell.allocatedActors === undefined ? cell.actualActors : cell.allocatedActors) + '</td>' +
        '<td class="num">' + uniNum(cell.legallyBasedActors) + '</td>' +
        '<td class="num">' + uniNum(cell.capableActors) + '</td>' +
        '<td class="num">' + uniNum(cell.usableActors) + '</td>' +
        '<td class="num">' + uniNum(cell.operationalActors) + '</td>' +
        '<td class="num">' + uniNum(cell.shortfall) + '</td>' +
        '<td title="' + esc(cell.operationalReason || "") + '">' + esc(statusLabel(cell)) + '</td>' +
        '<td>' + fallbackLabel(cell) + '</td></tr>').join("") +
      '</tbody></table></div>'
    : '<div class="empty">No live faction role allocation is available.</div>';

  const findings = allocation && allocation.findings || [];
  const findingRows = findings.length
    ? '<div class="rhead"><b>Legal route and coverage findings</b>' +
      '<span class="n">showing ' + uniNum(findings.length) + ' of ' +
      uniNum(allocation.findingsTotal) + '</span></div>' +
      '<div class="allocscroll"><table class="rtable dense"><thead><tr>' +
      '<th>Flight</th><th>Faction</th><th>Role</th><th>Finding</th></tr></thead><tbody>' +
      findings.map(row => '<tr><td>' + (row.flightID ? entLink("fleet", row.flightID, row.flightID) : 'role cell') + '</td>' +
        '<td>' + esc(row.factionName) + '</td><td>' + esc(row.role) + '</td>' +
        '<td title="' + esc(row.reason || "") + '">' + esc(censusReasonText(row.reason)) + '</td></tr>').join("") +
      '</tbody></table></div>'
    : '';

  const capacityRows = capacity && capacity.cells
    ? capacity.cells
    : Object.values(manufacturer && manufacturer.byFaction || {}).map(cell => ({
        factionID: cell.factionID,
        targetPilots: cell.targetPeople,
        allocatedManufacturerIdentities: cell.allocatedManufacturerIdentities || cell.people,
        intrinsicallyCapable: cell.intrinsicallyCapable,
        intrinsicManufacturingCapable: cell.intrinsicManufacturingCapable || cell.productionCapable,
        researchCapable: cell.researchCapable,
        usableIndustryWork: cell.usableIndustryWork,
        workOperational: cell.workOperational,
        pilots: cell.pilots || cell.intrinsicManufacturingCapable || cell.productionCapable,
        productionCapable: cell.productionCapable,
        productionSlots: cell.productionSlots,
        researchSlots: cell.researchSlots,
        blockers: cell.blockers,
        workAvailabilityBlockers: cell.workAvailabilityBlockers,
        workStatus: cell.workStatus,
      }));
  const manufacturerTable = capacityRows.length
    ? '<div class="rhead"><b>Manufacturer capability and work availability</b>' +
      '<span class="n">' + esc(manufacturer.countingRule || "unique industrial manufacturer identities") +
      '</span></div><div class="allocscroll"><table class="rtable dense"><thead><tr>' +
      '<th>Faction</th><th class="num">Floor</th><th class="num">Allocated identities</th>' +
      '<th class="num">Intrinsic manufacturing</th><th class="num">Research capacity</th>' +
      '<th class="num">Usable industry work</th><th class="num">Manufacturing slots</th>' +
      '<th>Work availability</th></tr></thead><tbody>' +
      capacityRows.map(cell => {
        const factionName = factionNames.get(Number(cell.factionID)) || String(cell.factionID);
        const allocated = cell.allocatedManufacturerIdentities === undefined
          ? (cell.people === undefined ? cell.pilots : cell.people)
          : cell.allocatedManufacturerIdentities;
        const intrinsicManufacturing = cell.intrinsicManufacturingCapable === undefined
          ? (cell.productionCapable === undefined ? cell.pilots : cell.productionCapable)
          : cell.intrinsicManufacturingCapable;
        const intrinsicResearch = cell.researchCapable === undefined
          ? (cell.intrinsicallyCapable === undefined ? intrinsicManufacturing : cell.intrinsicallyCapable)
          : cell.researchCapable;
        const usableWork = cell.usableIndustryWork === undefined
          ? (cell.manufacturersWithUsableIndustryWork === undefined
            ? 0 : cell.manufacturersWithUsableIndustryWork)
          : cell.usableIndustryWork;
        const intrinsicComplete = cell.intrinsicallyCapable === undefined
          ? Number(intrinsicManufacturing) >= Number(cell.targetPilots) &&
            Number(intrinsicResearch) >= Number(cell.targetPilots)
          : Number(cell.intrinsicallyCapable) >= Number(cell.targetPilots);
        const filled = intrinsicComplete;
        const blockers = Object.keys(cell.workAvailabilityBlockers || {}).join(", ") ||
          Object.keys(cell.blockers || {}).join(", ");
        const workStatus = cell.workStatus || (Number(usableWork) > 0 ? "unknown" : "unavailable");
        return '<tr><td>' + esc(factionName) + '</td>' +
          '<td class="num">' + uniNum(cell.targetPilots) + '</td>' +
          '<td class="num">' + uniNum(allocated) + '</td>' +
          '<td class="num ' + (filled ? 'okv' : 'warnv') + '">' +
            uniNum(intrinsicManufacturing) + '</td>' +
          '<td class="num ' + (Number(intrinsicResearch) >= Number(cell.targetPilots) ? 'okv' : 'warnv') + '">' +
            uniNum(intrinsicResearch) + '</td>' +
          '<td class="num">' + uniNum(usableWork) + '</td>' +
          '<td class="num">' + uniNum(cell.productionSlots) + '</td>' +
          '<td>' + esc(workStatus + (blockers ? ": " + blockers : "")) + '</td></tr>';
      }).join("") + '</tbody></table></div>'
    : '';

  const factionRows = target && target.factions
    ? Object.values(target.factions).map(faction => {
        const liveFaction = actual && actual.factions &&
          actual.factions[String(faction.factionID)] || {};
        const actualTotal = Number(liveFaction.total || 0);
        const targetTotal = Number(faction.total || 0);
        const tone = actualTotal >= targetTotal ? "okv" : "warnv";
        return '<tr><td>' + esc(faction.factionName) + '</td>' +
          '<td class="num">' + uniNum(targetTotal) + '</td>' +
          '<td class="num ' + tone + '">' + uniNum(actualTotal) + '</td>' +
          '<td class="num">' + uniNum(Math.max(0, targetTotal - actualTotal)) + '</td></tr>';
      }).join("")
    : "";
  const factionTable = factionRows
    ? '<div class="rhead"><b>Faction population: target and actual</b>' +
      '<span class="n">all fixed named factions</span></div>' +
      '<div class="allocscroll"><table class="rtable dense"><thead><tr>' +
      '<th>Faction</th><th class="num">Target</th><th class="num">Actual people</th>' +
      '<th class="num">Short</th></tr></thead><tbody>' + factionRows +
      '</tbody></table></div>'
    : '';

  const blockRows = target && target.blocks
    ? Object.entries(target.blocks).map(([block, targetCount]) => {
        const actualCount = Number(actual && actual.blocks && actual.blocks[block] || 0);
        const tone = actualCount >= Number(targetCount) ? "okv" : "warnv";
        return '<tr><td>' + esc(block) + '</td><td class="num">' + uniNum(targetCount) +
          '</td><td class="num ' + tone + '">' + uniNum(actualCount) + '</td></tr>';
      }).join("")
    : '';
  const blockTable = blockRows
    ? '<div class="rhead"><b>Work blocks: target and actual</b></div>' +
      '<div class="allocscroll"><table class="rtable dense"><thead><tr>' +
      '<th>Block</th><th class="num">Target</th><th class="num">Actual people</th>' +
      '</tr></thead><tbody>' + blockRows + '</tbody></table></div>'
    : '';

  const corporationRows = target && target.corporations
    ? Object.values(target.corporations).map(corporation => {
        const actualCorporation = actual && actual.corporations &&
          actual.corporations[String(corporation.corporationID || "unknown")] || {};
        const targetPeople = Number(corporation.targetPeople || 0);
        const actualPeople = Number(actualCorporation.total || 0);
        const tone = actualPeople >= targetPeople ? "okv" : "warnv";
        return '<tr><td>' + entLink("corp", corporation.corporationID, corporation.corporationName || corporation.corporationID) +
          '<div class="rid">' + esc(corporation.corporationID || "unknown") + '</div></td>' +
          '<td class="num">' + uniNum(targetPeople) + '</td>' +
          '<td class="num ' + tone + '">' + uniNum(actualPeople) + '</td></tr>';
      }).join("")
    : '';
  const corporationTable = corporationRows
    ? '<div class="rhead"><b>Corporation population: target and actual</b></div>' +
      '<div class="allocscroll"><table class="rtable dense"><thead><tr>' +
      '<th>Legal employer</th><th class="num">Target</th><th class="num">Actual people</th>' +
      '</tr></thead><tbody>' + corporationRows + '</tbody></table></div>'
    : '';

  const operationalStatus = census && census.status && census.status.operational || {};
  const operationalUnknown = operationalStatus.status === "unknown";
  const truthTile = census
    ? tile("Work status", operationalStatus.status || "unknown",
        operationalUnknown
          ? "a legal route does not prove the pilots do economic work"
          : uniNum(operationalStatus.activeActors) + " active · " +
            uniNum(operationalStatus.idleReadyActors) + " idle but ready · " +
            uniNum(operationalStatus.blockedActors) + " blocked",
        operationalStatus.status === "operational" ? "okv" : "warnv")
    : '';
  const formationTile = formations
    ? tile("Complete formations", uniNum(formations.complete && formations.complete.total),
        uniNum(formations.malformedCount) + " malformed formation(s)",
        formations.malformedCount > 0 ? "warnv" : "okv")
    : '';
  const blockerTile = census && census.status && census.status.blocked
    ? tile("Blocked", census.status.blocked.value ? "yes" : "none",
        uniNum(census.status.blocked.cells) + " role target cells blocked",
        census.status.blocked.value ? "warnv" : "okv")
    : '';
  const manufacturerTile = manufacturer && manufacturer.total !== undefined
    ? tile("Manufacturers", uniNum(manufacturer.total),
        uniNum(manufacturer.intrinsicManufacturingCapable || manufacturer.productionCapable) +
          " intrinsically manufacturing-capable · " +
          uniNum(manufacturer.manufacturersWithUsableIndustryWork ||
            manufacturer.currentlyUsableIndustryWork) + " with usable industry work")
    : '';

  const coverageTile = allocation
    ? tile(census ? "Role targets met" : "Legal role cells",
        uniNum(allocation.roleCoverage && allocation.roleCoverage.filled) + " / " +
          uniNum(allocation.roleCoverage && allocation.roleCoverage.required),
        allocation.complete
          ? (census
            ? uniNum(allocation.legalRoleCoverage && allocation.legalRoleCoverage.filled) +
              " legal bases; work status is separate"
            : "all faction routes pass")
          : uniNum(allocation.findingsTotal) + " coverage findings",
        allocation.complete ? "okv" : "badv")
    : '';
  const pendingMigrationCount = Number(migration.pendingRetirementCount || 0) +
    Number(migration.pendingFlights || 0) + Number(migration.pendingStockReturns || 0);
  const migrationTile = allocation
    ? tile("Pending migration",
        uniNum(pendingMigrationCount),
        uniNum(migration.pendingRetirementCount || 0) + " flights blocked · " +
          uniNum(migration.pendingFlights || 0) + " flights awaiting room · " +
          uniNum(migration.pendingStockReturns || 0) + " stock returns" +
          (migration.pendingManufacturerRows && migration.pendingManufacturerRows.length
            ? " · " + uniNum(migration.pendingManufacturerRows.length) + " Manufacturer rows"
            : ""),
        pendingMigrationCount > 0
          ? "warnv" : "okv")
    : '';
  const capacityTile = capacity
    ? tile("Manufacturer intrinsic floor",
        uniNum(capacity.filled) + " / " + uniNum(capacity.required),
        (capacity.intrinsicallyCapableManufacturers === undefined
          ? "intrinsic manufacturing capability"
          : uniNum(capacity.intrinsicallyCapableManufacturers) +
            " intrinsic manufacturing · " +
            uniNum(capacity.manufacturersWithUsableIndustryWork) +
            " usable industry work; operational status remains #244"),
        capacity.complete ? "okv" : "warnv")
    : '';

  const blockedRows = migration.pendingRetirementFlights || [];
  const blockedDetail = blockedRows.length
    ? '<div class="rhead"><b>Flights waiting for safe retirement</b>' +
      '<span class="n">first ' + uniNum(blockedRows.length) + ' of ' +
      uniNum(migration.pendingRetirementCount) + '</span></div><div class="allocscroll">' +
      blockedRows.map(row => '<div class="allocfinding"><b>' + esc(row.flightID) + '</b>' +
        ' · ' + esc(row.stage ? row.stage + ": " : "") +
          esc((row.blockers || []).join(", ")) + '</div>').join("") + '</div>'
    : '';
  const migrationReasons = migration.blockerReasons || [];
  const migrationReasonDetail = migrationReasons.length
    ? '<div class="rhead"><b>Exact blockers</b></div>' +
      migrationReasons.map(row => '<div class="allocfinding"><b>' + esc(row.reason) +
        '</b> × ' + uniNum(row.count) + '</div>').join("")
    : '';
  paint(node,
    bandLabel("Faction role allocation", "target and actual counts by legal employer", "live", "live") +
    '<div class="totals">' + coverageTile + capacityTile + migrationTile + truthTile +
      formationTile + blockerTile + manufacturerTile + '</div>' +
    '<details class="allocdetails"><summary>Inspect role targets, fallbacks and migration</summary>' +
    roleTable + factionTable + blockTable + corporationTable + findingRows + manufacturerTable +
      migrationReasonDetail + blockedDetail + '</details>',
    renderUniverseAllocation);
}

function renderUniverseChips() {
  const node = el("unichips");
  const activities = (universeData && universeData.population.activities) || [];
  if (!activities.length) { node.hidden = true; return; }
  node.hidden = false;
  // Deliberately the snapshot's answer even when everything above is live:
  // getStatus() reports roles and phases, not what a flight is *doing*.
  // resolveFlightAssignment's vocabulary only exists on the stored row. That
  // used to be a chip in the row saying so; it is the band's source pill now.
  const snapshotSourced = Boolean(universeData.activityBreakdownIsSnapshot);
  paint(node,
    bandLabel("What the cluster is doing", "",
      snapshotSourced ? "snap" : "live", snapshotSourced ? "snapshot" : "live",
      snapshotSourced
        ? '<i class="i" title="Deliberately the snapshot\'s answer even when the counts ' +
          "above are live: getStatus() reports roles and phases, not what a flight is " +
          'doing. That vocabulary only exists on the stored row.">i</i>'
        : "") +
    '<div class="chips">' +
    activities.map((entry) =>
      '<span class="chip' + (entry.key === "raiding" || entry.key === "gate_camp"
        ? " hostile" : "") + '">' + esc(entry.label) + " <b>" +
      uniNum(entry.pilots) + "</b></span>").join("") + "</div>",
    renderUniverseChips);
}

const RECENT_ECONOMY_FAILURE_MS = 15 * 60 * 1000;

function failureAge(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return Math.floor(hours / 24) + " d " + hours % 24 + " h";
  if (hours) return hours + " h " + minutes % 60 + " m";
  if (minutes) return minutes + " m " + seconds % 60 + " s";
  return seconds + " s";
}

// LU missions (mission builder v1, R1/R2): one tile for the framework's totals, one per generator that
// reports a `registered` count (combat, mining, stationCourier), and the boot counts. Numbers only; every field
// is optional because the generators land in separate builds, and an absent one is left out, not zeroed.
const MISSION_KIND_LABEL = { combat: "combat", combatGlobal: "combat global", mining: "mining", stationCourier: "station courier" };

function luMissionTiles(missions) {
  if (!missions || typeof missions !== "object") return [];
  const tiles = [];
  const num = (value) => (Number.isFinite(Number(value)) ? uniNum(value) : "?");
  const faults = Number(missions.offerFaults) || 0;
  tiles.push(tile("LU missions", missions.installed === false ? "off" : num(missions.offers) + " offers",
    missions.installed === false ? "the framework is not installed"
      : "faults " + num(missions.offerFaults) + " &middot; unavailable " + num(missions.unavailable) +
        (Number(missions.sweepFaults) > 0 ? " &middot; sweep faults " + num(missions.sweepFaults) : ""),
    missions.installed === false ? "muted" : faults > 0 ? "badv" : "okv"));
  const boot = missions.boot;
  if (boot && typeof boot === "object") {
    tiles.push(tile("LU missions at boot",
      ["combat", "combatGlobal", "mining", "stationCourier"].filter((kind) => Number.isFinite(Number(boot[kind])))
        .map((kind) => MISSION_KIND_LABEL[kind] + " " + num(boot[kind])).join(" &middot; ") || "--",
      "templates registered at start &middot; retired " + num(boot.retired), "muted"));
  }
  for (const [kind, row] of Object.entries(missions.generators || {})) {
    if (!row || typeof row !== "object" || !Number.isFinite(Number(row.registered))) continue;
    const switchOff = row.enabled === false;
    const kindFaults = Number(row.offerFaults) || 0;
    tiles.push(tile("LU missions: " + (MISSION_KIND_LABEL[kind] || esc(kind)),
      num(row.registered) + " registered",
      "offers " + num(row.offers) + " &middot; faults " + num(row.offerFaults) +
        (Number.isFinite(Number(row.unavailable)) ? " &middot; unavailable " + num(row.unavailable) : "") +
        // Accepted / completed / quits (courier, mining, combat): watched for accept -> sell -> quit abuse; each is left
        // out when the generator does not count it.
        (Number.isFinite(Number(row.accepted)) ? " &middot; accepted " + num(row.accepted) : "") +
        (Number.isFinite(Number(row.completed)) ? " &middot; completed " + num(row.completed) : "") +
        (Number.isFinite(Number(row.quits)) ? " &middot; quits " + num(row.quits) : "") +
        (row.enabled === undefined || row.enabled === null ? ""
          : " &middot; switch " + (row.enabled ? "on" : "OFF") + (row.setting ? " (" + esc(row.setting) + ")" : "")),
      switchOff ? "muted" : kindFaults > 0 ? "badv" : Number(row.registered) > 0 ? "okv" : "warnv"));
  }
  // A kind with boot-registered content but no generator row has its switch off (a generator exists only while
  // its switch is on): say so, so an absent row is not read as "nothing registered".
  if (boot && typeof boot === "object") {
    for (const kind of ["combat", "combatGlobal", "mining", "stationCourier"]) {
      const row = (missions.generators || {})[kind];
      if (row || !(Number(boot[kind]) > 0)) continue;
      tiles.push(tile("LU missions: " + MISSION_KIND_LABEL[kind], num(boot[kind]) + " registered",
        "generator off &middot; its switch is off, so no offers", "muted"));
    }
  }
  return tiles;
}

function renderUniverseHealth() {
  const node = el("unihealth");
  if (!universeData || universeData.source !== "live") { node.hidden = true; return; }
  const conflict = universeData.conflict || {};
  const economy = universeData.economy || {};
  const modules = universeData.modules || {};
  const replacement = universeData.replacement || {};

  // These four are where the translation shows most. Dhaginator's page prints
  // "HELD FOR C.4", "HELD FOR C.5" and two OFFs here, because his C3 candidate
  // had industry, corporation work, the market and physical AI behind gates.
  // This tree shipped all four, so they are counts.
  const tiles = [
    tile("Gate camps", conflict.roamingEnabled
      ? uniNum(conflict.activeCamps) + " / " + uniNum(conflict.campLimit)
      : "off",
      conflict.roamingEnabled
        ? uniNum(conflict.roamingGroups) + " roaming groups"
        : "livingConflictRoamingEnabled is off",
      conflict.roamingEnabled ? "" : "muted"),
    tile("Replacement holds", uniNum(replacement.holds), "flights waiting on a hull",
      replacement.holds > 0 ? "warnv" : ""),
    economy.running
      ? tile("Economy", uniNum(economy.activeJobs),
          "jobs across " + uniNum(economy.stations) + " stations", "okv")
      : tile("Economy", "off", esc(economy.reason || "not running"), "muted"),
    economy.running
      ? tile("Industry", uniNum(economy.industryJobs), "manufacturing jobs running",
          economy.industryJobs > 0 ? "okv" : "")
      : tile("Industry", "--", "the economy is not running", "muted"),
    economy.running
      ? tile("Market stock", uniNum(economy.stockRows), "seeded rows in the ledger")
      : tile("Market stock", "--", "the economy is not running", "muted"),
    economy.running
      ? tile("Ore waiting", uniNum(economy.pendingMiningDeposits),
          "mining deposits not yet credited")
      : tile("Ore waiting", "--", "the economy is not running", "muted"),
    tile("Modules", modules.available
      ? uniNum(modules.enabledCount) + " / " + uniNum(modules.moduleCount) : "--",
      modules.available ? "enabled on the module host" : "no module host in this tree",
      modules.available ? "" : "muted"),
  ];
  if (economy.running && economy.heldMiningDeposits > 0) {
    tiles.push(tile("Ore held", uniNum(economy.heldMiningDeposits),
      "deposits parked until the catalog can settle them; the ore is still in custody", "badv"));
  }
  for (const [field, title, note] of [
    ["refineryRunsSetAside", "Refinery runs set aside", "checked once per server start; the log names up to 20 at each server start"],
    ["refineryRunsWaiting", "Refinery runs waiting", "ore taken, not all minerals delivered for over 1 h"],
    ["factoryJobsSetAside", "Factory jobs set aside", "not retried"],
  ]) {
    if (economy.running && economy[field] > 0) tiles.push(tile(title, uniNum(economy[field]), note, "badv"));
  }
  if (economy.running && economy.lastPulseError) {
    tiles.push(tile("Economy pulse", "failing", esc(economy.lastPulseError), "badv"));
  }
  for (const [stage, failure] of Object.entries(economy.stageFailures || {})) {
    const last = failure.lastFailure;
    const atMs = Number(last && last.atMs);
    const at = new Date(atMs);
    const hasTime = atMs > 0 && Number.isFinite(at.getTime());
    const ageMs = hasTime ? Math.max(0, (Number(universeData.serverTime) || Date.now()) - atMs) : null;
    const hasBootCount = Number.isFinite(failure.failuresSinceBoot) && failure.failuresSinceBoot >= 0;
    const historical = hasTime && hasBootCount && failure.failuresSinceBoot === 0 &&
      ageMs >= RECENT_ECONOMY_FAILURE_MS;
    const bootCount = hasBootCount ? uniNum(failure.failuresSinceBoot) + " since server boot"
      : "failures since server boot unknown";
    const lastTime = hasTime ? "last " + failureAge(ageMs) + " ago &middot; " +
      at.toISOString().slice(0, 19).replace("T", " ") + " UTC" : "last failure time unknown";
    tiles.push(tile("Economy: " + stage, uniNum(failure.failures) + " failed attempts (lifetime)",
      (historical ? "historical &middot; " : "") + bootCount + "<br>" + lastTime +
      (last ? "<br>" + esc(last.itemID) + ": " + esc(last.error) : ""),
      historical ? "muted" : "badv"));
  }
  // #255: one tile per faction treasury. Balances that predate the ledger stay
  // and are shown (owner Q16); a ledger that does not balance is an error.
  for (const faction of (economy.factionMarkets && economy.factionMarkets.factions) || []) {
    const legacy = faction.legacyBalance;
    const notes = [];
    if (faction.openingGrant) notes.push("opening grant " + uniNum(faction.openingGrant.amountISK) + " ISK");
    if (legacy) notes.push("balance before the ledger " + uniNum(Math.round(legacy.cashISK)) + " ISK" + (legacy.large ? " (large)" : ""));
    notes.push(uniNum((faction.openAsks && faction.openAsks.count) || 0) + " open asks");
    const blockers = Object.keys(faction.blockers || {});
    if (blockers.length) notes.push("blocked: " + blockers.map(esc).join(", "));
    if (faction.ledgerBalanced === false) notes.push("ledger off by " + uniNum(faction.ledgerDifferenceISK) + " ISK");
    tiles.push(tile("Treasury " + entLink("faction", faction.factionID, String(faction.factionID)),
      uniNum(Math.round(faction.cashISK)) + " ISK", notes.join("<br>"),
      faction.ledgerBalanced === false ? "badv" : legacy && legacy.large ? "warnv" : ""));
  }
  tiles.push(...luMissionTiles(universeData.luMissions));
  node.hidden = false;
  paint(node,
    bandLabel("Subsystems", "half of these can simply be switched off",
      "live", "live only") +
    '<div class="totals">' + tiles.join("") + "</div>" +
    tradeWarsBand(economy),
    renderUniverseHealth);
}

// ---- trade wars (market lane C, owner 7 Dec 2026) ----
//
// Wars the living economy is running between factions, from the economy projection
// (factionMarkets.tradeWars). The card answers the owner's three questions in one line per
// campaign: WHO is fighting WHOM and WHERE, HOW BIG the war is (goods, budget spent), how it is
// GOING (war score = units players moved against the other side), how long it has left, and the
// goods moving most. `tradeWars` is [] while the engine is off or no campaign ever opened, so the
// card hides itself rather than drawing an empty table.
const TRADE_WARS_SHOWN = 6;
let tradeWarsMapAsked = false;

// A region's name comes from the Atlas's star map, which this tab does not otherwise load. Ask for it
// once if there is a war to draw; the next poll repaints with the name and a numeric link until then.
function tradeWarsRegion(regionID) {
  const id = Number(regionID) || 0;
  if (!id) return "?";
  if (!starmapReady()) {
    if (!tradeWarsMapAsked) {
      tradeWarsMapAsked = true;
      loadStarmap().then(() => { if (universeData) renderUniverseHealth(); });
    }
    return "Region " + id;
  }
  const name = mapRegionNameAt(mapRegionIndexByID(id));
  return esc(name || "Region " + id);
}

function tradeWarsMovers(row) {
  const movers = (row && row.topMovers) || [];
  if (!movers.length) return '<span class="muted">nothing moved yet</span>';
  return movers.map(mover => esc(mover.typeName || "#" + mover.typeID) +
    " " + uniNum(mover.units) + "u").join(" &middot; ");
}

function tradeWarsBand(economy) {
  const wars = (economy && economy.factionMarkets && economy.factionMarkets.tradeWars) || [];
  if (!wars.length) return "";
  const open = wars.filter(row => row.status === "open");
  const closed = wars.filter(row => row.status !== "open").slice(0, TRADE_WARS_SHOWN - Math.min(open.length, TRADE_WARS_SHOWN));
  const rows = open.slice(0, TRADE_WARS_SHOWN).concat(closed);
  const row = (war) => {
    const isOpen = war.status === "open";
    const left = isOpen
      ? (war.daysLeftMs > 0 ? duration(war.daysLeftMs) + " left" : "ends within the hour")
      : "closed" + (war.closeReason ? " (" + String(war.closeReason).toLowerCase() + ")" : "");
    const score = war.score || { soldThroughAsks: 0, boughtThroughBids: 0, total: 0 };
    return "<tr>" +
      "<td>" + esc(war.factionName || war.factionID) + " &rarr; " + esc(war.enemyFactionName || war.enemyFactionID) + "</td>" +
      "<td>" + tradeWarsRegion(war.regionID) + "</td>" +
      '<td class="num">' + uniNum(war.goods) + "</td>" +
      '<td class="num">' + uniNum(Number(war.spentPercent) || 0) + "% &middot; " +
        uniNum(Math.round(Number(war.spentISK) || 0)) + " / " + uniNum(Math.round(Number(war.budgetISK) || 0)) + " ISK</td>" +
      '<td class="num" title="units players bought out of the war asks and sold into the premium bids">' +
        uniNum(score.total || 0) + "</td>" +
      '<td class="num">' + esc(left) + "</td>" +
      "<td>" + tradeWarsMovers(war) + "</td>" +
      "</tr>";
  };
  const note = open.length === 0
    ? "no campaign is open; the last ones closed are kept for seven days"
    : uniNum(open.length) + " open campaign" + (open.length === 1 ? "" : "s") +
      " &middot; budget is spent money, the score counts units the market moved";
  return '<div class="band tradewars">' +
    bandLabel("Trade wars", note, "live", "live only") +
    '<div class="rwrap"><table class="rtable"><thead><tr>' +
    "<th>War</th><th>Region</th><th class=\"num\">Goods</th><th class=\"num\">Budget spent</th>" +
    "<th class=\"num\">Score</th><th class=\"num\">Ends</th><th>Top movers</th>" +
    "</tr></thead><tbody>" + rows.map(row).join("") + "</tbody></table></div></div>";
}

// ---- the road network ----
// Where everyone is going, which is not where they are. The routes themselves
// are drawn on the Atlas (the Traffic preset's flow per gate), so this card
// keeps the counts and names the few routes and systems worth opening: every
// name on it opens that system in the inspector.
//
// Live-only, and hidden rather than zeroed when the server is down. The stored
// flights on disk each name a route, but the network they name is built at boot
// and never written, so a snapshot could count the travellers and not the roads.
// The busiest systems are the exception: they come off the population snapshot,
// and are labelled so.

const TOP_ROWS = 5;

// The routes with somebody on them. A network of fifty is mostly quiet at any
// moment, and forty rows of zero would bury the three that are the answer.
function busyRoutes(routes) {
  return (routes.traffic || []).filter((route) => route.pilots > 0);
}

function systemLink(systemID, name, security) {
  return entLink("system", systemID, name || systemID) +
    (security === null || security === undefined ? ""
      : ' <span class="' + secClass(security) + '">' + Number(security).toFixed(1) + "</span>");
}

function routeRow(route) {
  const where = route.endpointsDiffer
    ? systemLink(route.fromSystemID, route.fromSystemName || "?") + " &rarr; " +
      systemLink(route.toSystemID, route.toSystemName || "?")
    : systemLink(route.fromSystemID, route.fromSystemName || route.routeID);
  const lowsec = route.riskBand && route.riskBand !== "highsec";
  return '<div class="irow">' + where +
    (lowsec ? ' <span class="lowsec">' + esc(route.riskBand) + "</span>" : "") +
    '<span class="r">' + uniNum(route.pilots) + " pilots &middot; " + uniNum(route.jumps) + " jumps" +
    (route.materialized > 0 ? ' &middot; <span class="okv">' + uniNum(route.materialized) + " real</span>" : "") +
    "</span></div>";
}

function destinationRow(entry) {
  // Arrived against inbound is the difference between a hub that is busy and
  // one that is about to be.
  return '<div class="irow">' + systemLink(entry.systemID, entry.systemName, entry.security) +
    '<span class="r">' + uniNum(Math.max(0, entry.pilots - entry.arrived)) + " inbound &middot; " +
    uniNum(entry.arrived) + " arrived</span></div>";
}

function busiestRows() {
  if (!traffic || !traffic.available || !(traffic.busiest || []).length) {
    return '<div class="empty">No system has traffic in the snapshot.</div>';
  }
  return traffic.busiest.slice(0, TOP_ROWS).map((row) => '<div class="irow">' +
    systemLink(row.system.id, row.system.name, row.system.security) +
    '<span class="r">' + uniNum(row.flights) + " flights" +
    (row.pirateFlights ? ' &middot; <span class="badv">' + uniNum(row.pirateFlights) + " pirate</span>" : "") +
    "</span></div>").join("");
}

function renderUniverseRoutes() {
  const node = el("uniroutes");
  const routes = universeData && universeData.routes;
  node.hidden = false;
  const hiddenNote = '<i class="i" title="Hidden rather than zeroed when the server is ' +
    "down: the stored flights on disk each name a route, but the network they name is " +
    'built at boot and never written.">i</i>';
  const head = bandLabel("The road network",
    "where they are going, not where they are", routes ? "live" : "", routes ? "live" : "", hiddenNote);
  const busiest = '<div class="rwrap"><div class="rhead"><b>Busiest systems</b>' +
    '<span class="n">' + uniNum(traffic && traffic.systemsWithTraffic) + " have traffic</span>" +
    '<span class="right"><span class="srcpill snap">snapshot</span></span></div>' +
    '<div class="irows">' + busiestRows() + "</div></div>";
  const atlas = '<div class="icallout">The routes are drawn on the Atlas: ' +
    '<button type="button" class="golink" data-atlas-preset="traffic">Traffic preset</button>' +
    " shows flow per gate. This card only keeps the counts.</div>";

  if (!routes || routes.available === false) {
    paint(node, head + (routes
      ? '<div class="errbox">' + esc(routes.reason || "The route network is unreadable.") + "</div>"
      : '<div class="empty">The route network is live-only, and the server is not answering.</div>') +
      '<div class="routes2">' + busiest + "</div>" + atlas, renderUniverseRoutes);
    return;
  }

  const topology = routes.topology || {};
  const busy = busyRoutes(routes);
  paint(node, head +
    '<div class="totals" style="margin-bottom:14px">' + [
      tile("Routes", uniNum(topology.routes),
        uniNum(topology.networkRoutes) + " travel, " + uniNum(topology.dutyRoutes) + " mining"),
      tile("On the network", uniNum(topology.systems),
        uniNum(topology.gateLegs) + " gate legs between them"),
      tile("Travelling", uniNum(routes.pilotsOnRoutes),
        uniNum(routes.flightsOnRoutes) + " flights on a route"),
      // Roamers and flights between assignments. A handful is normal; a large
      // number means the planner is behind.
      tile("Off the network", uniNum(routes.unrouted && routes.unrouted.pilots),
        "roaming or between jobs",
        (routes.unrouted && routes.unrouted.pilots) > routes.pilotsOnRoutes ? "warnv" : ""),
    ].join("") + "</div>" +
    '<div class="routes2">' +
    '<div class="rwrap"><div class="rhead"><b>Busiest routes</b>' +
      '<span class="n">' + uniNum(busy.length) + " carrying somebody, of " +
      uniNum(routes.routesTotal) + "</span></div>" +
      '<div class="irows">' + (busy.length ? busy.slice(0, TOP_ROWS).map(routeRow).join("")
        : '<div class="empty">Nothing is flying a route right now.</div>') + "</div></div>" +
    '<div class="rwrap"><div class="rhead"><b>Heading for</b>' +
      '<span class="n">' + uniNum(routes.destinationsTotal) + " systems have somebody inbound</span></div>" +
      '<div class="irows">' + ((routes.destinations || []).length
        ? routes.destinations.slice(0, TOP_ROWS).map(destinationRow).join("")
        : '<div class="empty">Nobody is heading anywhere yet.</div>') + "</div></div>" +
    busiest + "</div>" + atlas,
    renderUniverseRoutes);
}

function renderUniverseProcess() {
  const node = el("uniprocess");
  const process = universeData && universeData.process;
  if (!process) { node.hidden = true; return; }
  node.hidden = false;
  // Diagnostics rather than the world, so it is last and half the type: it was
  // reading as loudly as the population count and it is about the process.
  paint(node,
    bandLabel("Server process",
      "no game store fallback -- a stopped server has no memory to report", "", "") +
    '<div class="totals diag">' + [
      tile("Server memory", mib(process.rssBytes), "resident set size"),
      tile("Heap in use", mib(process.heapUsedBytes), "of " + mib(process.heapTotalBytes)),
      tile("Uptime", duration(process.uptimeMs), "since the server started"),
      tile("Node", esc(process.nodeVersion), "pid " + esc(process.pid)),
    ].join("") + "</div>",
    renderUniverseProcess);
}

// The value a control should show: the operator's unsaved pick if there is
// one, otherwise the server's current answer.
function universeSettingValue(setting) {
  return Object.prototype.hasOwnProperty.call(universeDraft, setting.id)
    ? universeDraft[setting.id]
    : setting.value;
}

function formatMultiplier(value) {
  return String(value) + "x";
}

function universeSettingControl(setting) {
  const value = universeSettingValue(setting);
  const dirty = value !== setting.value;
  if (setting.control === "slider") {
    const disabled = universeSaving || setting.shadowed ? " disabled" : "";
    const inputId = "uni-" + setting.id;
    const min = setting.minimum ?? 0.5;
    const max = setting.maximum ?? 10;
    const step = setting.step ?? 0.5;
    const shown = formatMultiplier(value);
    const note = esc(setting.note) + (setting.configFile ? " Written to " + esc(setting.configFile) + "." : "");
    return '<div class="unislider-field' + (setting.shadowed ? " shadowed" : "") + '">' +
      '<label class="k" for="' + esc(inputId) + '">' + esc(setting.label) +
        " &middot; Active: " + esc(formatMultiplier(setting.value)) +
        '<span id="uni-dirty-' + esc(setting.id) + '">' + (dirty ? ' <span class="unidirty">changed</span>' : "") + "</span>" +
        (setting.shadowed ? " &middot; " + esc(setting.source) + " wins" : "") +
        '<i class="i" title="' + note + '">i</i></label>' +
      '<div class="unislider-row">' +
        '<span class="unislider-bound">' + esc(formatMultiplier(min)) + "</span>" +
        '<input type="range" id="' + esc(inputId) + '" data-setting="' + esc(setting.id) +
          '" min="' + esc(String(min)) + '" max="' + esc(String(max)) + '" step="' + esc(String(step)) +
          '" value="' + esc(String(value)) + '" aria-valuetext="' + esc(shown) + '"' + disabled + ">" +
        '<span class="unislider-bound">' + esc(formatMultiplier(max)) + "</span>" +
        '<output class="unislider-val" id="uni-val-' + esc(setting.id) + '" for="' + esc(inputId) + '">' +
          esc(shown) + "</output>" +
      "</div></div>";
  }
  if (setting.kind === "multiplier") {
    const disabled = universeSaving || setting.shadowed ? " disabled" : "";
    return '<label class="' + (setting.shadowed ? "shadowed" : "") + '">' +
      '<span class="k">' + esc(setting.label) + ' &middot; Active: ' + esc(String(setting.value)) + 'x' +
      (dirty ? ' <span class="unidirty">changed</span>' : "") +
      (setting.shadowed ? " &middot; " + esc(setting.source) + " wins" : "") +
      '<i class="i" title="' + esc(setting.note) + ' Written to ' + esc(setting.configFile) + '.">i</i></span>' +
      '<select data-setting="' + esc(setting.id) + '"' + disabled + '>' +
        (setting.choices || []).map((choice) => '<option value="' + choice + '"' +
          (Number(value) === choice ? " selected" : "") + '>' + choice + 'x</option>').join("") +
        '<option value="custom"' + (!(setting.choices || []).includes(Number(value)) ? " selected" : "") + '>Custom</option>' +
      '</select><input type="number" data-setting="' + esc(setting.id) + '" min="' + esc(String(setting.minimum)) + '" max="' + esc(String(setting.maximum)) + '" step="any"' +
        ' aria-label="Custom ' + esc(setting.label.toLowerCase()) + ' multiplier" value="' + esc(String(value)) + '"' + disabled + '></label>';
  }
  const options = setting.kind === "boolean"
    ? [[true, "On"], [false, "Off"]]
    : (setting.choices || []).map((choice) => [choice, uniNum(choice)]);
  // A current value outside the offered choices is a real state -- somebody
  // edited xeve.json, or an env var set it -- so it is added rather than
  // silently rounded to the nearest button.
  if (setting.kind !== "boolean" &&
      !options.some(([choice]) => choice === setting.value) &&
      setting.value !== null) {
    options.push([setting.value, uniNum(setting.value) + " (current)"]);
    options.sort((a, b) => Number(a[0]) - Number(b[0]));
  }
  // The note moves onto the control it describes. It used to be printed as a
  // paragraph per setting, all of them, always, below the row of dropdowns --
  // four paragraphs of standing explanation for four one-word choices. The
  // *shadowed* and *changed* markers stay visible, because both change what
  // Apply will do.
  const note = esc(setting.note) + " " + (setting.configFile
    ? "Written to " + esc(setting.configFile) + "."
    : "Applied to the running server only; it goes back to the configured value " +
      "on the next restart.");
  return '<label class="' + (setting.shadowed ? "shadowed" : "") + '">' +
    '<span class="k">' + esc(setting.label) +
      (dirty ? ' <span class="unidirty">changed</span>' : "") +
      (setting.shadowed ? " &middot; " + esc(setting.source) + " wins" : "") +
      '<i class="i" title="' + note + '">i</i>' +
    "</span>" +
    '<select id="uni-' + esc(setting.id) + '" data-setting="' + esc(setting.id) +
      '"' + (universeSaving || setting.shadowed ? " disabled" : "") + ">" +
    options.map(([choice, label]) =>
      '<option value="' + esc(String(choice)) + '"' +
      (String(choice) === String(value) ? " selected" : "") + ">" +
      esc(label) + "</option>").join("") +
    "</select></label>";
}

// Settings fold like hiring does, and for the same reason: it is the one
// control surface on a tab of readouts, and it was sitting between two of them.
// Open until it has been used, then remembered.
let universeSettingsOpen = true;

function universeDrawer(summary, body, open) {
  const node = el("unisettings");
  node.hidden = false;
  node.classList.toggle("open", Boolean(open));
  paint(node,
    '<div class="dh" data-drawer="unisettings"><span class="caret">' +
      (open ? "&#9662;" : "&#9656;") + "</span><h2>Settings</h2>" +
      '<span class="sum">' + summary + "</span>" +
      '<span class="open-hint">' + (open ? "collapse" : "expand") + "</span></div>" +
    (open ? body : ""), renderServerSettings);
}

function renderUniverseSettings() {
  renderServerSettings();
  renderTrainingSettings();
}

function renderSettingsBlocks(settings, changed, result, saveId = "") {
  const sliders = settings.filter((setting) => setting.control === "slider");
  const others = settings.filter((setting) => setting.control !== "slider");
  const sliderBlocks = sliders.map((setting) =>
    '<div class="uniblock">' +
      "<h3>" + esc(setting.section || setting.label) + "</h3>" +
      (setting.summary ? '<p class="uninote">' + esc(setting.summary) + "</p>" : "") +
      universeSettingControl(setting) +
    "</div>").join("");
  const saveAttr = saveId ? ' id="' + esc(saveId) + '"' : "";
  return '<div class="uniset">' + others.map(universeSettingControl).join("") +
    (sliders.length ? "</div>" + sliderBlocks + '<div class="uniset">' : "") +
    '<span class="go"><button class="applybtn"' + saveAttr + " data-save" +
      (universeSaving || !changed ? " disabled" : "") + ">" +
      (universeSaving ? "Saving..." : "Apply") + "</button></span>" +
    "</div>" + result;
}

function renderServerSettings() {
  if (!universeSettings || universeSettings.online === false || !universeSettings.settings) {
    universeDrawer('<span class="muted">the server is not running</span>',
      '<div class="hoff">' +
      esc((universeSettings && universeSettings.error) ||
        "The server is not running, so nothing here can be changed. Every " +
        "count above still reads from the game store.") + "</div>",
      universeSettingsOpen);
    return;
  }

  const all = settingsFor(false);
  const changed = all.filter(
    (setting) => universeSettingValue(setting) !== setting.value).length;
  const summary = "these change <b>the running world</b>, not just this page" +
    (changed ? ' &middot; <span class="unidirty">' + changed + " unsaved</span>" : "");

  if (!universeSettingsOpen) { universeDrawer(summary, "", false); return; }

  const result = universeResult
    ? '<div class="hresult ' + universeResult.tone + '">' +
      esc(universeResult.message) + "</div>"
    : "";

  universeDrawer(summary,
    '<div class="db">' + renderSettingsBlocks(all, changed, result, "unisave") + "</div>",
    true);
}

// The Sandbox's settings card (skill training speed and corp recruitment rate).
// Reads the same /api/universe/settings answer as Server -> Settings, fetched
// when the slide-over opens because the Sandbox opens over any workspace and
// only Server polls on its own.
function renderTrainingSettings() {
  const node = el("sandtraining");
  if (!node) return;
  const settings = settingsFor(true);
  const hasSliders = settings.some((setting) => setting.control === "slider");
  const title = hasSliders ? "Skill training &amp; recruitment" : "Skill training";
  const card = (body) => '<div class="tool"><div class="th"><h2>' + title + "</h2>" +
    '<span class="sub">every character &middot; saved across restarts</span></div>' +
    '<div class="tb">' + body + "</div></div>";
  if (!universeSettings || universeSettings.online === false || !universeSettings.settings) {
    paint(node, card('<div class="hoff">' +
      esc(universeSettings ? universeSettings.error || "The server is not running, so these settings cannot be changed."
        : "Reading the server's settings...") + "</div>"), renderTrainingSettings);
    return;
  }
  if (!settings.length) { paint(node, "", renderTrainingSettings); return; }
  const changed = settings.filter((setting) => universeSettingValue(setting) !== setting.value).length;
  const result = trainingResult
    ? '<div class="hresult ' + trainingResult.tone + '">' + esc(trainingResult.message) + "</div>"
    : "";
  paint(node, card(renderSettingsBlocks(settings, changed, result)), renderTrainingSettings);
}

export async function pollTrainingSettings() {
  try {
    const settings = await jsonOf("api/universe/settings");
    if (!universeSaving) universeSettings = settings;
  } catch (error) {
    if (!universeSaving) universeSettings = { online: false, error: "Cannot reach the panel server: " + error.message + "." };
  }
  renderTrainingSettings();
}

function renderUniverse() {
  renderUniverseBar();
  if (!universeData) return;
  if (!universeData.snapshotAvailable && universeData.source !== "live") {
    el("unitotals").hidden = true;
    el("uniallocation").hidden = true;
    el("unichips").hidden = true;
    el("unihealth").hidden = true;
    el("uniroutes").hidden = true;
    el("uniprocess").hidden = true;
    el("unimessage").innerHTML = '<div class="empty">' +
      esc(universeData.message || "Nothing to show yet.") + "</div>";
    renderUniverseSettings();
    return;
  }
  el("unimessage").innerHTML = "";
  renderUniverseTotals();
  renderUniverseAllocation();
  renderUniverseChips();
  renderUniverseHealth();
  renderUniverseRoutes();
  renderUniverseSettings();
  renderUniverseProcess();
}

async function saveUniverseSettings(inSandbox = false) {
  const setResult = (value) => { if (inSandbox) trainingResult = value; else universeResult = value; };
  const changes = {};
  for (const setting of settingsFor(inSandbox)) {
    const value = universeSettingValue(setting);
    if (value !== setting.value) changes[setting.id] = value;
  }
  if (!Object.keys(changes).length) return;

  universeSaving = true;
  setResult({ tone: "", message: "Applying..." });
  renderUniverseSettings();
  try {
    const response = await fetch("api/universe/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedRevision: universeSettings.revision,
        changes,
      }),
    });
    const answer = await response.json();
    universeSaving = false;
    if (answer.online === false) {
      setResult({ tone: "bad", message: answer.error || "The server is not reachable." });
      renderUniverseSettings();
      return;
    }
    // The reply always carries the current state, refused or not, so the
    // controls redraw from the server's answer rather than from the draft.
    if (answer.settings) universeSettings = answer;
    // Only this group's picks are spent; an unsaved pick in the other stays.
    for (const setting of settingsFor(inSandbox)) delete universeDraft[setting.id];
    const applied = (answer.applied || []).map((entry) => entry.message);
    const refused = (answer.refused || []).map((entry) => entry.error);
    setResult({
      tone: refused.length ? "bad" : (applied.length ? "ok" : ""),
      message: answer.error === "REVISION_CONFLICT"
        ? answer.message
        : (applied.concat(refused).join(" ") || "Nothing changed."),
    });
  } catch (error) {
    universeSaving = false;
    setResult({ tone: "bad", message: "The save failed: " + error.message });
  }
  renderUniverseSettings();
  // A population resize changes every count on the page, so read it back
  // rather than waiting out the poll. The Sandbox re-reads only its setting.
  await (inSandbox ? pollTrainingSettings() : pollServer());
}

function syncSliderLive(setting, control, value, inSandbox) {
  const shown = formatMultiplier(value);
  const out = el("uni-val-" + setting.id);
  if (out) out.textContent = shown;
  if (typeof control.setAttribute === "function") control.setAttribute("aria-valuetext", shown);
  const dirtyNode = el("uni-dirty-" + setting.id);
  if (dirtyNode) dirtyNode.innerHTML = value !== setting.value ? ' <span class="unidirty">changed</span>' : "";
  const container = el(inSandbox ? "sandtraining" : "unisettings");
  const saveBtn = container && typeof container.querySelector === "function"
    ? container.querySelector("button[data-save]") : null;
  if (saveBtn) {
    const changed = settingsFor(inSandbox).some((entry) => universeSettingValue(entry) !== entry.value);
    saveBtn.disabled = universeSaving || !changed;
  }
}

function pickSetting(event, inSandbox, live = false) {
  const select = event.target.closest("select[data-setting]") || event.target.closest("input[data-setting]");
  if (!select) return;
  const setting = settingsFor(inSandbox).find(
    (entry) => entry.id === select.dataset.setting);
  if (!setting || setting.shadowed || universeSaving) return;
  if (live && setting.control !== "slider") return;
  if (setting.kind === "multiplier" && select.value === "custom") return;
  const next = setting.kind === "boolean"
    ? select.value === "true"
    : Number(select.value);
  if (setting.kind !== "boolean" && !Number.isFinite(next)) return;
  if (next === setting.value) delete universeDraft[setting.id];
  else universeDraft[setting.id] = next;
  if (inSandbox) trainingResult = null; else universeResult = null;
  if (setting.control === "slider") {
    syncSliderLive(setting, select, next, inSandbox);
    return;
  }
  renderUniverseSettings();
}

el("unisettings").addEventListener("input", (event) => pickSetting(event, false, true));
el("unisettings").addEventListener("change", (event) => pickSetting(event, false));
el("sandtraining").addEventListener("input", (event) => pickSetting(event, true, true));
el("sandtraining").addEventListener("change", (event) => pickSetting(event, true));
el("sandtraining").addEventListener("click", (event) => {
  if (event.target.closest("button[data-save]") && !universeSaving) saveUniverseSettings(true);
});

el("unisettings").addEventListener("click", (event) => {
  if (event.target.closest('[data-drawer="unisettings"]')) {
    universeSettingsOpen = !universeSettingsOpen;
    renderUniverseSettings();
    return;
  }
  if (event.target.closest("button[data-save]") && !universeSaving) saveUniverseSettings();
});

// Which half answered and how old it is: the page-wide line the other
// workspaces carry. The bar under it still says what each strip came from.
export function renderServerSource() {
  const node = el("srvsrc");
  if (!node) return;
  const age = readAtMs ? duration(Date.now() - readAtMs) + " ago" : "";
  if (readProblem) {
    paint(node, '<span class="srcpill down">down</span> ' + esc(readProblem) +
      (readAtMs ? " Showing the read from " + esc(age) + "." : " Nothing read yet."));
    return;
  }
  if (!universeData) { paint(node, '<span class="srcpill">reading…</span>'); return; }
  const snapshot = universeData.snapshot || {};
  paint(node, notSavingLine(universeData) + (universeData.source === "live"
    ? '<span class="srcpill live">live</span> counts from the server, read ' + esc(age) +
      (universeData.statusAgeMs ? " (data " + dataAge(universeData.statusAgeMs) + " old)" : "") +
      (universeData.workEvaluation
        ? ' &middot; <span class="warnv">work status: evaluating ' + universeData.workEvaluation.pending + " of " + universeData.workEvaluation.total + " pilots</span>"
        : "") +
      (universeData.statusVerifiedAtMs && universeData.serverTime
        ? ", checked against a full walk " + dataAge(universeData.serverTime - universeData.statusVerifiedAtMs) + " ago"
        : "")
    : '<span class="srcpill snap">snapshot</span> game store, ' +
      (snapshot.ageMs === null || snapshot.ageMs === undefined ? "age unknown" : duration(snapshot.ageMs) + " old") +
      ", read " + esc(age) + ". Subsystems, the road network and the process are live-only."));
}

// b29 save health: a red line while the Living Universe cannot save (persistence.notSaving from the
// server, DS7). Absent or null -- saves landing, or an older server -- shows nothing. sinceMs is
// server-stamped, so how long ago is measured against serverTime, not the browser clock.
function notSavingLine(data) {
  const notSaving = data && data.persistence && data.persistence.notSaving;
  if (!notSaving || typeof notSaving !== "object") return "";
  const sinceMs = Number(notSaving.sinceMs);
  const failed = Math.max(0, Math.floor(Number(notSaving.failedSaves) || 0));
  const since = Number.isFinite(sinceMs) && sinceMs > 0
    ? new Date(sinceMs).toLocaleString() +
      (data.serverTime ? " (" + duration(Math.max(0, data.serverTime - sinceMs)) + " ago)" : "")
    : "an unknown time";
  return '<div class="badv notsaving"><b>LU is NOT SAVING since ' + esc(since) + " (" + failed +
    " failed save" + (failed === 1 ? "" : "s") + ")</b>" +
    (notSaving.lastError ? " &middot; last error " + esc(String(notSaving.lastError)) : "") +
    "</div>";
}

function jsonOf(route) {
  return fetch(route, { cache: "no-store" }).then((response) => {
    if (!response.ok) throw new Error("HTTP " + response.status);
    return response.json();
  });
}

export async function pollServer() {
  try {
    const [view, settings, busiest] = await Promise.all([
      jsonOf("api/universe"),
      jsonOf("api/universe/settings"),
      // The busiest systems are a garnish on the road network card: a failed
      // read costs that list, never the page.
      jsonOf("api/traffic").catch(() => null),
    ]);
    universeData = view;
    // A save in flight owns the controls; a poll landing on top of it would
    // redraw them from a revision the pending write is about to invalidate.
    if (!universeSaving) universeSettings = settings;
    if (busiest) traffic = busiest;
    readAtMs = Date.now();
    readProblem = "";
    recordTrend(view);
    markGood(view.nowMs);
  } catch (error) {
    readProblem = "Cannot reach the panel server: " + error.message + ".";
    if (!universeData) {
      el("unimessage").innerHTML = '<div class="errbox">' + esc(readProblem) + "</div>";
      renderServerSource();
      setPulse();
      return;
    }
  }
  renderUniverse();
  renderServerSource();
  setPulse();
}

el("ws-server").addEventListener("click", (event) => {
  const preset = event.target && typeof event.target.closest === "function"
    ? event.target.closest("[data-atlas-preset]") : null;
  if (preset) showAtlasPreset(preset.dataset.atlasPreset);
});
