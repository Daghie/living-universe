// ---- Economy ----
// The gather-to-build chain, faction by faction: what its miners brought
// in, what it holds, what it has finished, what is on the line right now, and
// what it is still short of for its own pilots. This was the Industry tab. Its
// Losses view is the Conflict workspace's loss list now -- losses are combat
// first -- and Shortfalls links to that corporation's losses there. The
// per-corporation loss read stays: the detail still carries it, and Conflict
// reads it for the replacement join.
//
// Two sources, like the Server workspace: the bridge when the server is up, and the
// game store's own rows when it is not. Both are the *same* projection --
// `/api/industry` fills livingEconomyInspector.getIndustryProjection's arguments
// from live memory or from the persisted rows -- so a stopped server ages this
// tab rather than costing it.
//
// Faction industrial stock is persisted in livingCorporationStock and is read
// in the offline transaction. Public market stock remains live-only; it is a
// separate source and its absence never zeroes the faction balance. Everything
// else survives -- who is
// building what, what is overdue, what ore landed where, what the replacement
// pipeline still owes.
//
// The faction list doubles as the navigation. Corporation is an optional legal
// ownership/employment drill-down inside the selected faction:
// every station's stock for every owner is thousands of rows and this polls every
// five seconds.
//
// Which is exactly why the list is a rail rather than a band: with the six bands
// stacked, the row you clicked scrolled off the top before the tables it chose
// arrived, so the choice and the answer were never on screen together. The rail
// keeps the choice, the sub-nav keeps one answer at a time, and the tab is
// pinned to the viewport rather than being a page you scroll.
//
// The detail arrives whole in one answer, so switching view costs no request.

import { clockSkewMs, duration, el, esc, iskShort, m3, markGood, paint, securityBandIndex,
  tile } from "./core.js";
import { art, loadArt, thumb } from "./art.js";
import { baseID, entLink } from "./links.js";
import { frozen, setPulse } from "./shell.js";
import { openConflictLosses } from "./conflict.js";

export let industryData = null;
export let industryFactionID = 0;
export let industryCorporationID = 0;
// Which of the six detail views is drawn, plus `compare` -- the ten-column
// table across every corporation, which is a different question from any of
// them and so is not one of the six.
export let industryView = "overview";
let industryRailQuery = "";
let industryRailSort = "canonical";
// The tab lands on a corporation rather than on an empty page. Once, on the
// first answer that has any: re-picking after every poll would fight the click.
let industryAutoPicked = false;

// In the order goods move: mined, stocked, built, delivered, and who is still
// waiting. The keys are the views' stable names; only the labels are for reading.
const INDUSTRY_VIEWS = [
  { key: "overview", label: "Overview" },
  { key: "gather", label: "Mining" },
  { key: "stock", label: "Stock" },
  { key: "factory", label: "Factories" },
  { key: "requests", label: "Deliveries" },
  { key: "short", label: "Waiting pilots" },
  { key: "market", label: "Market" },
];

// The factory floor is the client's own industry window: three lists behind
// one strip of filters. Which list, and what the strip is set to, are page
// state like the view is -- switching corporation keeps them, because "show me
// the copies at this station" is a question you ask of the next corporation
// too.
let factoryTab = "jobs";
const factoryFilter = { text: "", activity: "all", station: 0, kind: "all", jobs: "all", owned: "owned" };
// The Requests view's strip: page state like the factory filter above, so picking the next
// faction keeps "show me only what nobody is carrying".
const requestFilter = { text: "", kind: "all", assign: "all" };

// The four activities the economy runs, in the order the client's tile strip
// draws them, plus invention -- drawn dark, because the honest answer to "can
// this corporation invent" is that the economy does not model it, and a
// missing tile would not say that.
//
// Drawn as the client's own glyphs rather than as initials: a column of "M",
// "C", "ME" is read letter by letter, and the shapes are told apart at a
// glance. Each carries its name as a title, because a glyph nobody can name is
// worse than the letters were. Inline SVG, stroked in `currentColor`, so the
// three tile states colour the icon without a second palette.
const ACTIVITY_ICONS = {
  // A factory: the line the job is on.
  manufacturing: '<path d="M2 13V6l3.2 2.2V6L8.4 8.2V6l3.2 2.2V13z"/><path d="M2 13h10"/>',
  // Two sheets, one over the other.
  copying: '<path d="M5 2.5h5.5L12 4v7.5H5z"/><path d="M9.5 13H2.5V4.5"/>',
  // A beaker: material efficiency, which is what the lab grinds down.
  research_material: '<path d="M5.5 2v4L2.5 12h9L8.5 6V2z"/><path d="M4.5 2h5"/><path d="M3.7 9h6.6"/>',
  // A clock: time efficiency.
  research_time: '<circle cx="7" cy="7.5" r="5"/><path d="M7 4.5v3.2l2.2 1.3"/>',
  // A microscope, drawn like the rest and dark like the rest -- the economy
  // does not model invention, and an empty cell would not say that.
  invention: '<path d="M5.5 2.5l3.2 3.2-2 2-3.2-3.2z"/><path d="M7.7 7.7l2.1 2.1"/>' +
    '<path d="M4 12.5h8"/><path d="M5.5 12.5c0-2.2 1.6-3.6 3.4-3.6"/>',
};

function activityGlyph(key) {
  const paths = ACTIVITY_ICONS[key];
  if (!paths) return "?";
  return '<svg viewBox="0 0 14 15" aria-hidden="true" fill="none" ' +
    'stroke="currentColor" stroke-width="1.2" stroke-linecap="round" ' +
    'stroke-linejoin="round">' + paths + "</svg>";
}

const ACTIVITY_TILES = [
  { key: "manufacturing", title: "Manufacturing" },
  { key: "copying", title: "Copying" },
  { key: "research_material", title: "Material efficiency research" },
  { key: "research_time", title: "Time efficiency research" },
  { key: "invention", title: "Invention" },
].map((tile) => ({ ...tile, label: activityGlyph(tile.key) }));

// Sorting the rail is client-side over the summary rows, like the fitting tab's
// grouping: it only rearranges what is already on screen, so it costs no round
// trip. Filtering is the same, and for the same reason.
const INDUSTRY_SORTS = [
  { key: "canonical", label: "Canonical order" },
  { key: "short", label: "Pilots short" },
  { key: "name", label: "Name" },
  { key: "stations", label: "Stations" },
  { key: "supplied", label: "Supplied" },
  { key: "building", label: "Building" },
  { key: "built", label: "Built 24h" },
  { key: "value", label: "Product value" },
];

function indNum(value) {
  return Number(value || 0).toLocaleString();
}

// A fill bar plus the numbers behind it. Percent alone cannot tell "empty" from
// "never asked to hold any", which is the difference between a broken supply
// chain and a station that does not stock hulls.
function fillCell(target, percent, className) {
  if (!Number(target)) {
    return '<span class="muted">no target</span>';
  }
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  const tone = pct >= 75 ? "high" : (pct >= 30 ? "mid" : "low");
  return '<div class="fill' + (className ? " " + className : "") +
    '"><span class="bar ' + tone + '"><i style="width:' + pct +
    '%"></i></span><span>' + pct + "%</span></div>";
}

// Faction industrial stock is persisted. These guards remain for an individually
// unavailable/corrupt faction-stock source; public market availability is
// reported separately and never supplies a fake zero here.
//
// The *target* is still known offline -- it comes from the catalog, not the
// ledger -- so it is still shown, as the number wanted rather than a 0% bar.
function stockKnown() {
  if (!industryData) return true;
  if (industryData.stockAvailable === false) return false;
  const state = factionStockState();
  return state == null || ["available", "partial"].includes(state);
}

function stockNum(value) {
  return stockKnown() ? indNum(value) : '<span class="muted">&mdash;</span>';
}

// The same held figure, shortened for a tile or a comparison column.
function stockShort(value) {
  return stockKnown() ? shortNum(value) : '<span class="muted">&mdash;</span>';
}

function stockISK(value) {
  return stockKnown() ? iskShort(value) : '<span class="muted">&mdash;</span>';
}

function stockFillCell(target, percent, className) {
  if (stockKnown()) return fillCell(target, percent, className);
  return Number(target)
    ? '<span class="muted">' + indNum(target) + " wanted</span>"
    : '<span class="muted">no target</span>';
}

function indEmptyRow(columns, text) {
  return '<tr class="empty"><td colspan="' + columns + '">' + esc(text) + "</td></tr>";
}

// An item, drawn the way the client draws it.
//
// The art is CCP's own, served by panel.js out of the client shared cache -- the
// same `icon/<typeID>` route and the same `thumb()` helper the fitting ring is
// built on, so there is nothing new to plumb: every row on this tab already
// carries a type ID.
//
// The icon lives inside the name cell rather than in a column of its own, which
// is what lets it disappear cleanly. With no client cache `thumb()` answers ""
// and the cell is the name it was before there was any art -- no empty square,
// no column that shifts every number to its right.
export function itemCell(typeID, name, sub) {
  return '<div class="item">' + thumb("ico", "icon", typeID) +
    '<span class="nm">' + esc(name || "--") +
    (sub ? ' <span class="sub">' + sub + "</span>" : "") +
    "</span></div>";
}

// A delivery is one to a dozen ore types. Overlapped icons say how many without
// a table row per type, and the text beside them stays exact.
function oreStack(lines) {
  const icons = (lines || []).slice(0, 4)
    .map((line) => thumb("ico sm", "icon", line.typeID)).join("");
  return icons ? '<span class="stack">' + icons + "</span>" : "";
}

// Every corporation the summary knows, and the rollups the chain strip reads.
//
// Three of the six stages are not in `totals` -- what is held, what is stuck and
// how many pilots are uncovered are per-corporation figures -- and summing 168
// rows in the browser is cheaper than another walk of every station on the tick
// thread.
// Which half answered, as a pill. These used to say "live from the server"
// whatever had answered, which on a stopped server was the one wrong thing
// they could say.
function halfPill() {
  return industryData && industryData.source === "snapshot"
    ? '<span class="srcpill snap">snapshot</span>'
    : '<span class="srcpill live">live</span>';
}

// The workspace's source line: which half answered, and when this page read it.
let readAtMs = 0;
let readProblem = "";

export function renderEconomySource() {
  const node = el("econsrc");
  if (!node) return;
  const age = readAtMs ? duration(Date.now() - readAtMs) + " ago" : "";
  if (readProblem) {
    paint(node, '<span class="srcpill down">down</span> ' + esc(readProblem) +
      (readAtMs ? " Showing the read from " + esc(age) + "." : " Nothing read yet."));
    return;
  }
  if (!industryData) { paint(node, '<span class="srcpill">reading…</span>'); return; }
  if (!industryData.running) {
    paint(node, '<span class="srcpill down">none</span> ' +
      esc(industryData.reason || "Neither the server nor the game store has an economy to read."));
    return;
  }
  const snapshot = industryData.snapshot || {};
  paint(node, industryData.source === "snapshot"
    ? '<span class="srcpill snap">snapshot</span> game store, ' +
      (snapshot.ageMs === null || snapshot.ageMs === undefined ? "age unknown" : duration(snapshot.ageMs) + " old") +
      ", read " + esc(age) + ". " + sentenceCase(snapshotStockNote()) + "."
    : '<span class="srcpill live">live</span> from the server, read ' + esc(age) +
      (industryData.ageMs ? " (the server's copy is " + duration(industryData.ageMs) + " old)" : ""));
}

function industryFactions() {
  if (!industryData) return [];
  if (Array.isArray(industryData.factions)) {
    return industryData.factions.map(row => ({
      corporations: [],
      materials: { types: 0, typesStocked: 0, units: 0, valueISK: 0,
        targetUnits: 0, fillPercent: 100 },
      products: { types: 0, typesStocked: 0, units: 0, valueISK: 0,
        targetUnits: 0, fillPercent: 100 },
      activeJobs: 0,
      stalledJobs: 0,
      jobsBuiltLastDay: 0,
      unitsBuiltLastDay: 0,
      gathering: { deposits: 0, pendingDeposits: 0, oreUnits: 0, oreVolumeM3: 0 },
      ...row,
    }));
  }
  if (!industryData.running) return [];
  // Rolling-upgrade compatibility with the former bridge contract. Current
  // payloads always carry the canonical nine factions.
  return (industryData.corporations || []).map(row => ({
    ...row,
    factionID: row.corporationID,
    factionName: row.corporationName,
    corporations: [row],
  }));
}

function isFactionIndustry() {
  return Boolean(industryData && Array.isArray(industryData.factions));
}

function industryScope() {
  if (!isFactionIndustry()) return "corporation";
  return industryCorporationID ? "selected corporation" : "faction";
}

function factionStockState() {
  const state = industryData && industryData.sources &&
    industryData.sources.factionStock && industryData.sources.factionStock.state;
  return state ? String(state) : null;
}

// What the rail and the views do not carry, and how much of it to trust. A footnote
// to the numbers rather than a heading over them: the workforce and the
// blueprint ledger are the chain's inputs, and the three ages are the reason a
// figure might disagree with itself. It is the tab's first line now -- the
// six-stage chain strip that used to sit above it drew an empty band.
function exoticFootText(exotic) {
  if (!exotic || !exotic.invention) return "";
  const invention = exotic.invention;
  return "invention " + indNum(invention.succeeded) + " won / " + indNum(invention.failed) + " lost (" +
    indNum(invention.deferred) + " waiting for datacores), exotic lanes " +
    indNum((exotic.lanes || []).length) + ", " + indNum(exotic.generated) + " units accrued" +
    (exotic.quarantined
      ? ' <span class="warnv">' + indNum(exotic.quarantined) + " lane(s) quarantined</span>"
      : "") + " &middot; ";
}

// A fold-out the poll repaints would otherwise snap shut every few seconds.
// The page remembers which ones the reader opened and redraws them open.
const keptOpenDetails = new Set();
function keptOpen(key) {
  return keptOpenDetails.has(key) ? " open" : "";
}

// A long figure as a short one for scanning, with the exact number on hover.
function shortNum(value) {
  const number = Number(value || 0);
  const size = Math.abs(number);
  const exact = number.toLocaleString();
  const scaled = (divisor, suffix) => {
    const part = number / divisor;
    const digits = Math.abs(part) >= 100 ? 0 : Math.abs(part) >= 10 ? 1 : 2;
    return '<span title="' + exact + '">' + part.toFixed(digits) + suffix + "</span>";
  };
  if (size >= 1e12) return scaled(1e12, "T");
  if (size >= 1e9) return scaled(1e9, "B");
  if (size >= 1e6) return scaled(1e6, "M");
  if (size >= 1e5) return scaled(1e3, "k");
  return exact;
}

// What is wrong across every faction, worst first, so nobody has to open nine
// factions to find the one that is stuck. Each entry names the faction and the
// view that explains it.
function attentionItems() {
  const items = [];
  for (const row of industryFactions()) {
    const replacement = row.replacement;
    const waiting = replacement ? Number(replacement.withGaps || 0) : 0;
    if (Number(row.stalledJobs) > 0) {
      items.push({ tone: "bad", weight: 1e6 + Number(row.stalledJobs), factionID: row.factionID, view: "factory",
        text: row.factionName + ": " + indNum(row.stalledJobs) + " factory job" +
          (Number(row.stalledJobs) === 1 ? "" : "s") + " stuck" });
    }
    if (waiting > 0) {
      items.push({ tone: waiting > Number(replacement.pilots || 0) / 4 ? "bad" : "warn", weight: waiting,
        factionID: row.factionID, view: "short",
        text: row.factionName + ": " + indNum(waiting) + " pilot" + (waiting === 1 ? "" : "s") +
          " waiting for a ship" });
    }
    if (Number(row.stationCount) > 0 && !(Number(row.activeJobs) > 0)) {
      items.push({ tone: "warn", weight: 0.5, factionID: row.factionID, view: "factory",
        text: row.factionName + ": nothing being built" });
    }
  }
  return items.sort((left, right) => right.weight - left.weight).slice(0, 6);
}

function attentionStrip() {
  if (!isFactionIndustry()) return "";
  const items = attentionItems();
  return '<div class="econattn"><span class="lbl">Needs attention</span>' +
    (items.length
      ? items.map((item) => '<button type="button" class="econchip ' + item.tone + '" data-attn-faction="' +
        item.factionID + '" data-attn-view="' + item.view + '"><i></i>' + esc(item.text) + "</button>").join("")
      : '<span class="econchip ok"><i></i>Nothing needs attention</span>') +
    "</div>";
}

function renderIndustryFoot() {
  const node = el("indfoot");
  if (!industryData || !industryData.running) { node.hidden = true; return; }
  node.hidden = false;
  const totals = industryData.totals || {};
  const workforce = totals.workforce || {};
  const researchSkills = workforce.researchSkills || {};
  const researchTiers = researchSkills.tiers || {};
  const blueprints = totals.blueprints || {};
  const cache = industryData.stockCache || {};
  // A warming cache reports zero for stock it has not read yet. A panel that did
  // not say so would show an empty warehouse and look like a finding.
  const warming = cache.ready === false;
  const coverage = industryData.coverage || {};
  const modern = isFactionIndustry();
  const factionWorkforce = totals.factionWorkforce || {};
  const workforceText = modern
    ? indNum(factionWorkforce.allocatedPeople) + " allocated Manufacturers, " +
      indNum(factionWorkforce.intrinsicallyCapable) + " intrinsically capable, " +
      indNum(factionWorkforce.usableIndustryWork) + " facility-backed usable, " +
      indNum(workforce.busy) + " working now, " + indNum(workforce.idle) + " idle"
    : indNum(workforce.total) + " industrialists, " +
      indNum(workforce.busy) + " busy";
  const factionStock = industryData.sources && industryData.sources.factionStock || null;
  const marketStock = industryData.sources && industryData.sources.marketStock || null;
  const stockSourceText = modern
    ? (factionStock && ["available", "partial"].includes(factionStock.state)
      ? "faction stock " + esc(factionStock.state) + ", " +
        indNum(factionStock.stationRows) + " station rows" +
        (factionStock.aggregateRowsExcluded
          ? " (" + indNum(factionStock.aggregateRowsExcluded) + " aggregate rows excluded)"
          : "")
      : '<span class="warnv">faction stock ' +
        esc(factionStock && factionStock.state || "unavailable") + "</span>") +
      (marketStock && marketStock.state !== "available"
        ? ' &middot; <span class="muted">public market ' + esc(marketStock.state) + "</span>"
        : "")
    : (warming
      ? '<span class="warnv">stock cache still warming &mdash; ' +
        indNum(cache.rows) + " of " + indNum(cache.catalogKeys) +
        " rows read, so stock is incomplete</span>"
      : "stock cache ready, " + indNum(cache.rows) + " rows");
  // The diagnostics stay complete, one click away, instead of being the first
  // thing on the tab.
  paint(node,
    attentionStrip() +
    '<details class="econtech" data-keep="foot"' + keptOpen("foot") + '><summary>Technical details</summary><div class="econtechbody">' +
    halfPill() +
    "<span>" + indNum(totals.stations) + " economy stations &middot; " +
      workforceText + " &middot; " +
      (researchSkills.current
        ? "R&amp;D skills r" + indNum(researchSkills.policyRevision) + ": " +
          indNum(researchSkills.profiled) + "/" + indNum(workforce.total) +
          " profiled (tiers E/C/X/S " +
          ["entry", "competent", "experienced", "specialist"]
            .map((tier) => indNum(researchTiers[tier])).join("/") + ") &middot; "
        : '<span class="warnv">R&amp;D skills incomplete: ' +
          indNum(researchSkills.profiled) + "/" + indNum(workforce.total) +
          " profiled</span> &middot; ") +
      indNum(blueprints.originals) + " blueprint originals in use, " +
      indNum(blueprints.copyRunsAvailable) + " copy runs left &middot; " +
      exoticFootText(totals.exotic) +
      indNum(totals.inputUnitsConsumed) + " material units spent</span>" +
    '<span class="rest">' +
      stockSourceText +
      (coverage.available
        ? " &middot; replacement audit " + duration(coverage.ageMs) + " old"
        : ' &middot; <span class="warnv">no replacement audit &mdash; ' +
          "the living universe is not answering</span>") +
      // The bridge walks every station's stock on the tick thread, so it caches
      // the answer. Saying how old the copy is beats a page that looks live and
      // is not.
      (industryData.ageMs ? " &middot; read " + duration(industryData.ageMs) + " ago" : "") +
      // b29 JOB M: past its rebuild floor the server keeps serving the last answer while it refreshes.
      (industryData.indexRefreshing === true ? " &middot; refreshing" : "") +
      // Missing art is silent by design -- no broken images, no empty squares --
      // and silent is exactly why it has to be said once. Otherwise a panel with
      // no client shared cache is a tab that simply has no pictures and no
      // explanation of where they went.
      (art && !art.available
        ? ' &middot; <span class="muted">no item art &mdash; ' +
          esc(art.problem || "build it with: node build_icons.js icons.json") + "</span>"
        : "") +
    "</span></div></details>",
    renderIndustryFoot);
}

// The rail's rows: filtered and sorted here, because both only rearrange what is
// already on screen.
export function industryRailRows() {
  const text = industryRailQuery.trim().toLowerCase();
  const rows = industryFactions().filter((row) => (
    !text ||
    String(row.factionName || "").toLowerCase().includes(text) ||
    String(row.hqSystemName || "").toLowerCase().includes(text)
  ));
  const short = (row) => (row.replacement ? Number(row.replacement.withGaps || 0) : -1);
  const sorters = {
    short: (left, right) => short(right) - short(left),
    name: (left, right) => String(left.factionName).localeCompare(String(right.factionName)),
    stations: (left, right) => right.stationCount - left.stationCount,
    supplied: (left, right) => (
      Number(left.materials.fillPercent || 0) - Number(right.materials.fillPercent || 0)
    ),
    building: (left, right) => right.activeJobs - left.activeJobs,
    built: (left, right) => right.unitsBuiltLastDay - left.unitsBuiltLastDay,
    value: (left, right) => right.products.valueISK - left.products.valueISK,
  };
  if (industryRailSort === "canonical") return rows;
  // Ties break on product value, which is the order the server already sorted
  // them in -- so a sort with a lot of equal rows is stable rather than
  // arbitrary.
  return rows.sort((left, right) => (
    (sorters[industryRailSort] || sorters.short)(left, right) ||
    right.products.valueISK - left.products.valueISK
  ));
}

function renderIndustryRailHead() {
  const node = el("indrailhead");
  if (!industryData || industryFactions().length <= 0) { node.hidden = true; return; }
  node.hidden = false;
  const all = industryFactions();
  const shown = industryRailRows();
  paint(node,
    '<div class="r1"><b>Factions</b><span class="n">' +
      (shown.length === all.length
        ? indNum(all.length)
        : indNum(shown.length) + " of " + indNum(all.length)) +
    "</span></div>" +
    '<div class="railtools">' +
      '<input type="search" id="indq" value="' + esc(industryRailQuery) + '" ' +
        'placeholder="Filter by faction" autocomplete="off" ' +
        'spellcheck="false" aria-label="Filter factions">' +
      '<select id="indsort" aria-label="Sort factions">' +
        INDUSTRY_SORTS.map((sort) => '<option value="' + sort.key + '"' +
          (sort.key === industryRailSort ? " selected" : "") + ">" +
          esc(sort.label) + "</option>").join("") +
      "</select>" +
    "</div>",
    renderIndustryRailHead);
}

function renderIndustryRailList() {
  const node = el("indraillist");
  if (!industryData || industryFactions().length <= 0) { node.hidden = true; return; }
  node.hidden = false;
  const rows = industryRailRows();
  if (!rows.length) {
    paint(node, '<div class="railmiss">' +
      (industryRailQuery.trim()
        ? "No faction matches that."
        : "No faction industry records are available yet.") +
      "</div>", renderIndustryRailList);
    return;
  }
  paint(node, rows.map((row) => {
    const replacement = row.replacement;
    const short = replacement ? Number(replacement.withGaps || 0) : 0;
    return '<button type="button" class="crow' +
      (row.factionID === industryFactionID ? " on" : "") +
      '" data-faction="' + row.factionID + '"' +
      (!Array.isArray(industryData.factions) ? ' data-corp="' + row.corporationID + '"' : "") +
      (row.factionID === industryFactionID ? ' aria-current="true"' : "") + ">" +
      // One health dot, the whole name, and three figures spelled out.
      '<span class="c1"><i class="econdot ' + (row.stalledJobs > 0 ||
        (replacement && short > replacement.pilots / 4) ? "bad" : short > 0 || !(row.activeJobs > 0) ? "warn" : "ok") +
        '"></i><span class="nm">' + esc(row.factionName) + "</span></span>" +
      '<span class="c2">' +
        "<span><b>" + indNum(row.stationCount) + "</b> station" + (row.stationCount === 1 ? "" : "s") + "</span>" +
        '<span class="' + (row.activeJobs > 0 ? "okv" : "muted") + '"><b>' +
          indNum(row.activeJobs) + "</b> building</span>" +
        (row.stalledJobs > 0
          ? '<span class="badv"><b>' + indNum(row.stalledJobs) + "</b> stuck</span>"
          : "") +
        (replacement
          ? '<span class="' + (short > replacement.pilots / 4 ? "badv" : short > 0 ? "warnv" : "muted") + '"><b>' +
              indNum(short) + "</b> waiting</span>"
          : '<span class="muted">pilots unavailable</span>') +
      "</span>" +
      '<span class="c3">' +
        (Number(row.materials.targetUnits)
          ? stockFillCell(row.materials.targetUnits, row.materials.fillPercent, "tight") +
            '<span class="muted">of working material target</span>'
          : '<span class="muted">no material target</span>') +
        (row.state && row.state !== "available" ? '<span class="warnv">' + esc(row.state) + "</span>" : "") +
      "</span>" +
      "</button>";
  }).join(""), renderIndustryRailList);
}

function renderIndustryRailFoot() {
  const node = el("indrailfoot");
  if (!industryData || industryFactions().length <= 0) { node.hidden = true; return; }
  node.hidden = false;
  const count = industryFactions().length;
  paint(node,
    '<button type="button" data-indview="compare"' +
      (industryView === "compare" ? " disabled" : "") + ">Compare all " +
      indNum(count) + " factions in a table</button>",
    renderIndustryRailFoot);
}

// The six detail views all want the same two answers first: has a corporation
// been picked, and did the server know it.
function industryDetail() {
  if (!industryData || !industryData.running) return null;
  const detail = industryData.detail;
  if (!Array.isArray(industryData.factions)) {
    return detail && detail.corporationID === industryCorporationID ? detail : null;
  }
  if (!detail || detail.factionID !== industryFactionID) return null;
  if (Number(detail.corporationID || 0) !== Number(industryCorporationID || 0)) return null;
  return detail;
}

// The picked corporation's summary row. The detail does not carry the
// replacement rollup or the station count, and both belong in the head.
function industryPicked() {
  return industryFactions().find(
    (row) => row.factionID === industryFactionID) || null;
}

function renderIndustryHead() {
  const node = el("indhead");
  if (!industryData || !industryData.running) { node.hidden = true; return; }
  node.hidden = false;
  const row = industryPicked();
  if (!row) {
    paint(node, "<h2>Industry</h2>" +
      '<span class="sub">the gather-to-build chain, ' +
      (isFactionIndustry() ? "faction by faction" : "corporation by corporation") +
      " &mdash; pick one on the left</span>" +
      '<span class="right">' + halfPill() + "</span>",
      renderIndustryHead);
    return;
  }
  const replacement = row.replacement;
  const factionWorkforce = row.workforce || {};
  if (!isFactionIndustry()) {
    paint(node,
      "<h2>" + entLink("corp", row.corporationID, row.corporationName) + "</h2>" +
      '<span class="sub"><b>' + indNum(row.stationCount) + "</b> economy station" +
        (row.stationCount === 1 ? "" : "s") +
        (row.hqSystemName
          ? " &middot; " + (row.hqIsRegistered ? "Registered HQ" : "Reference station") + " <b>" +
            entLink("system", row.hqSystemID, row.hqSystemName) + "</b>" +
            (row.hqIsRegistered ? "" : " (nearest owned station)")
          : "") +
        (row.operationalTerritory
          ? " &middot; Operational HQ: " + esc((row.operationalTerritory.bases[0] &&
              row.operationalTerritory.bases[0].stationName) || "Undeployed") +
            " &middot; " + esc(row.operationalTerritory.headquartersReason) +
            " &middot; " + row.operationalTerritory.bases.map((base) =>
              entLink("base", baseID(base.stationID, row.corporationID), base.stationName) + " [" +
              esc(base.permission) + ", " + (base.operatingSystemIDs || []).length + " systems]").join("; ")
          : " &middot; Operational territory not assigned to this population") +
        (replacement
          ? " &middot; <b>" + indNum(replacement.pilots) + "</b> pilots fly for it"
          : ' &middot; <span class="muted">no pilots fly for it</span>') +
      "</span>" +
      '<span class="right">' + halfPill() + "</span>",
      renderIndustryHead);
    return;
  }
  const blockers = row.blockers || [];
  const workBlockers = blockers.filter((code) => !NOT_WORK_BLOCKERS.has(String(code)));
  const activity = manufacturerActivity(industryDetail());
  paint(node,
    "<h2>" + entLink("faction", row.factionID, row.factionName) + "</h2>" +
    '<div class="minitot econhead">' + [
      tile("Stations", indNum(row.stationCount),
        indNum(row.capableFacilities) + " with factories"),
      tile("Pilots", replacement ? indNum(replacement.pilots) : "--",
        indNum(factionWorkforce.allocatedPeople) + " factory workers" +
          (activity ? ", " + indNum(activity.working) + " working" : "")),
      tile("Building now", indNum(row.activeJobs),
        row.stalledJobs > 0
          ? '<span class="badv">' + indNum(row.stalledJobs) + " stuck</span>"
          : row.activeJobs > 0 ? "factory jobs running" : "nothing running",
        row.activeJobs > 0 ? "okv" : ""),
      tile("Built, last 24 h", shortNum(row.unitsBuiltLastDay),
        indNum(row.jobsBuiltLastDay) + " jobs"),
      tile("Pilots waiting", replacement ? indNum(replacement.withGaps) : "--",
        replacement ? "for a replacement ship" : "current replacement needs unavailable",
        replacement && replacement.withGaps > 0 ? "warnv" : ""),
    ].join("") + "</div>" +
    idleReasonsLine(activity) +
    (workBlockers.length
      ? '<div class="econattn">' + workBlockers.map((code) =>
        '<span class="econchip warn" title="' + esc(code) + '"><i></i>' + esc(blockerText(code)) + "</span>").join("") +
        "</div>"
      : "") +
    '<details class="econtech" data-keep="head"' + keptOpen("head") +
      '><summary>Technical details</summary><div class="econtechbody">' +
    '<span class="sub"><b>' + indNum(row.stationCount) + "</b> economy station" +
      (row.stationCount === 1 ? "" : "s") +
      (replacement
        ? " &middot; <b>" + indNum(replacement.pilots) + "</b> allocated pilots"
        : ' &middot; <span class="muted">current replacement needs unavailable</span>') +
      " &middot; Manufacturers: <b>" + indNum(factionWorkforce.allocatedPeople) +
        "</b> allocated, <b>" + indNum(factionWorkforce.intrinsicallyCapable) +
        "</b> intrinsically capable, <b>" +
        indNum(factionWorkforce.usableIndustryWork) +
        "</b> facility-backed usable" +
        (activity
          ? ", <b>" + indNum(activity.working) + "</b> working now, <b>" + indNum(activity.idle) +
            "</b> idle" + (activity.reasons || !activity.idle ? "" : " (this server does not record why a Manufacturer is idle)")
          : "") +
      " &middot; Facilities: <b>" + indNum(row.capableFacilities) +
        "</b> capable, <b>" + indNum(row.usableFacilities) +
        "</b> owner-native usable, <b>" + indNum(row.sharedFactionFacilities) +
        "</b> shared by faction" +
      " &middot; <b>" + indNum(row.activeJobs) + "</b> active jobs, <b>" +
        indNum(row.completedOutputUnits) + "</b> completed output units" +
      // Industry is planned per faction; the per-corporation filter strip is gone.
      (workBlockers.length
        ? '<span class="warnv"> &middot; ' + esc(workBlockers.join(", ")) + "</span>"
        : "") +
      blockers.filter((code) => NOT_WORK_BLOCKERS.has(String(code))).map((code) =>
        ' &middot; <span class="muted" title="' + esc(code) + '">' + esc(blockerText(code)) + "</span>").join("") +
    "</span></div></details>",
    renderIndustryHead);
}

// A blocker code in plain words. The code itself stays on hover and in the
// technical details, for whoever has to look it up.
const BLOCKER_TEXT = {
  ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244: "Manufacturer work status is not reported by the game (does not stop jobs)",
  STATION_NOT_IN_CATALOG: "Some station records are outside the planning catalogue (does not stop jobs)",
};
// Codes the projection reports that no job scheduler reads (#276): every
// Manufacturer stays schedulable under them, so they are not warnings. They
// stay in the technical details, worded as what they are.
// Why a Manufacturer is idle, as the scheduler recorded it (#276, LU Industry).
// These are per-person reasons, shown in one line under the head, not warnings.
const IDLE_TEXT = {
  WORKING: "working",
  NO_INPUTS_AT_WORKPLACE: "materials missing at the workplace",
  NO_FREE_SLOT: "every job slot is taken",
  AWAITING_DATACORES: "waiting for datacores",
  NOTHING_TO_BUILD: "nothing to build",
  TRAVELLING: "travelling to collect research",
  // Normal pacing between jobs, not a planner that never looked (LU Industry).
  AWAITING_SCHEDULER: "between jobs, planner coming round",
  AWAITING_BLUEPRINT: "waiting for a blueprint copy",
  JOB_PENDING: "job waiting to be paid or settled",
  NOT_SCHEDULABLE: "kept out by a workplace or reservation rule",
};
const NOT_WORK_BLOCKERS = new Set(["ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244", "STATION_NOT_IN_CATALOG",
  ...Object.keys(IDLE_TEXT)]);

// Working and idle Manufacturers, off the jobs the detail already carries. A
// Manufacturer with any job on the line (running or stuck) is working.
function manufacturerActivity(detail) {
  if (!detail || !Array.isArray(detail.manufacturers) || !detail.manufacturers.length) return null;
  const busy = new Set((detail.building || []).flatMap((job) =>
    [job.manufacturerIdentityID, job.pilotID != null ? "pilot:" + job.pilotID : null].filter(Boolean)));
  const working = detail.manufacturers.filter((row) => busy.has(row.manufacturerIdentityID) ||
    (row.pilotID != null && busy.has("pilot:" + row.pilotID))).length;
  // The recorded reason for each idle one, with the longest wait per reason.
  // A server without the record leaves `reasons` null.
  let reasons = null;
  for (const row of detail.manufacturers) {
    if (busy.has(row.manufacturerIdentityID) || (row.pilotID != null && busy.has("pilot:" + row.pilotID))) continue;
    if (!row.idleReason) continue;
    reasons ||= new Map();
    const entry = reasons.get(row.idleReason) || { code: row.idleReason, count: 0, sinceMs: 0 };
    entry.count += 1;
    const since = Number(row.idleSinceMs) || 0;
    if (since > 0 && (!entry.sinceMs || since < entry.sinceMs)) entry.sinceMs = since;
    reasons.set(row.idleReason, entry);
  }
  return { total: detail.manufacturers.length, working, idle: detail.manufacturers.length - working,
    reasons: reasons ? [...reasons.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)) : null };
}

function idleReasonsLine(activity) {
  if (!activity || !activity.reasons || !activity.reasons.length) return "";
  return '<div class="econsub econidle">Idle Manufacturers: ' + activity.reasons.map((entry) =>
    '<span title="' + esc(entry.code) + '"><b>' + indNum(entry.count) + "</b> " +
      esc(IDLE_TEXT[entry.code] || blockerText(entry.code)) +
      (entry.sinceMs ? " (longest " + countdown(nowServerMs() - entry.sinceMs, true) + ")" : "") +
    "</span>").join(" &middot; ") + "</div>";
}
function blockerText(code) {
  const known = BLOCKER_TEXT[String(code)] ||
    (IDLE_TEXT[String(code)] ? "Some Manufacturers idle: " + IDLE_TEXT[String(code)] : null);
  if (known) return known;
  const words = String(code || "").replace(/_/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// The sub-nav, with each view's own count on it. A tab that can hide four tables
// out of five has to answer "is there anything in there?" without being opened;
// on a debugging panel, "I did not know that table existed" is a real cost.
function renderIndustrySubnav() {
  const node = el("indsubnav");
  if (!industryData || !industryData.running) { node.hidden = true; return; }
  node.hidden = false;
  const detail = industryDetail();
  const counts = {
    overview: "",
    gather: detail ? indNum((detail.gatheredByOre || []).length) + " ores" : "",
    stock: detail
      ? indNum((detail.materials || []).length + (detail.products || []).length)
      : "",
    factory: detail
      ? indNum((detail.building || []).length) + " / " + indNum((detail.built || []).length)
      : "",
    short: detail ? indNum((detail.missing || []).length) : "",
    // Every open request the faction's economy has raised; the tone below lights
    // it when any of them has nobody carrying it.
    requests: detail && detail.requests ? indNum(detail.requests.total) : "",
  };
  const tone = { factory: "okv", short: "warnv", requests: "warnv" };
  paint(node,
    INDUSTRY_VIEWS.map((view) => '<button type="button" role="tab" data-indview="' +
      view.key + '" aria-selected="' + (industryView === view.key) + '">' +
      esc(view.label) +
      (counts[view.key]
        ? '<span class="b' +
          (Number(String(counts[view.key]).split(" ")[0].replace(/,/g, "")) > 0 &&
            tone[view.key] ? " " + tone[view.key] : "") +
          '">' + counts[view.key] + "</span>"
        : "") +
      "</button>").join("") +
    '<button type="button" role="tab" class="econcompare" data-indview="compare" aria-selected="' +
      (industryView === "compare") + '" title="' +
      (industryView === "compare"
        ? (isFactionIndustry() ? "every faction, side by side" : "every corporation, side by side")
        : (industryCorporationID
          ? "corporation attribution inside shared faction planning"
          : isFactionIndustry() ? "faction planning and shared availability" : "every view is this corporation's")) +
      '">Compare factions</button>',
    renderIndustrySubnav);
}

function gatherView(detail) {
  const byOre = detail.gatheredByOre || [];
  const recent = detail.gathered || [];
  const oreRows = byOre.length
    ? byOre.map((row) =>
      "<tr><td>" + itemCell(row.typeID, row.typeName) + "</td>" +
      '<td class="num">' + indNum(row.units) + "</td>" +
      '<td class="num">' + indNum(row.deposits) + "</td>" +
      '<td class="num">' + (row.pendingUnits > 0
        ? '<span class="warnv">' + indNum(row.pendingUnits) + "</span>"
        : "0") + "</td></tr>").join("")
    : indEmptyRow(4, "No miner has landed ore at this " + industryScope() + "'s stations yet.");
  const depositRows = recent.length
    ? recent.map((deposit) => {
      const crew = deposit.crew;
      // The deposit names a flight, not a pilot; the crew join says who was in
      // it. A flight the population has already reconciled away is normal after
      // a resize, and saying "flight gone" beats printing a bare ID.
      const who = crew && crew.pilots.length
        ? crew.pilots.map((pilot) => entLink("pilot", pilot.actorID, pilot.name)).join(", ") +
          (crew.crewSize > crew.pilots.length
            ? ' <span class="indwho">+' + (crew.crewSize - crew.pilots.length) + " more</span>"
            : "") +
          (crew.flightID ? '<div class="econsub">' + entLink("fleet", crew.flightID, crew.flightID) + "</div>" : "")
        : crew && crew.kind === "hired_crew"
          // A player's hired mining crew. It has no living-universe flight to
          // name pilots from, so the fleet is the whole handle there is.
          ? "hired crew" + (crew.fleetID
            ? ' <span class="indwho">fleet ' + crew.fleetID + "</span>" : "")
          : '<span class="muted">' +
            (crew ? "crew has stood down" : "flight is gone") + "</span>";
      const routed = Object.prototype.hasOwnProperty.call(deposit, "supplierCorporationID");
      // When, who, what, how much, where to: one fact per column. The supplier
      // and requester are a second line under the crew, not part of the names.
      return '<tr><td class="num">' + duration(nowServerMs() - deposit.createdAtMs) + " ago" +
        (deposit.status === "pending"
          ? '<div><span class="econtag warn">waiting</span></div>'
          : deposit.status && deposit.status !== "delivered"
            ? '<div class="econsub">' + esc(deposit.status) + "</div>" : "") + "</td>" +
        "<td>" + who +
          (crew && crew.corporationName
            ? '<div class="econsub">' + entLink("corp", crew.corporationID, crew.corporationName) + "</div>"
            : "") +
          (routed
            ? '<div class="econsub">Supplier: ' +
              esc(deposit.supplierCorporationName || (deposit.supplierCorporationID
                ? "Corporation " + deposit.supplierCorporationID : "unknown")) +
              " &middot; requester: " + esc(deposit.requestedCorporationName ||
                (deposit.requestedCorporationID
                  ? "Corporation " + deposit.requestedCorporationID : "unknown")) + "</div>"
            : "") + "</td>" +
        // The ore keeps its exact text and gains the icons in front of it, which
        // is what makes a scan down forty deliveries answer "is anybody bringing
        // in anything but Veldspar?".
        "<td>" + oreStack(deposit.ore) + esc(deposit.ore.map(
          (line) => line.typeName + " " + indNum(line.quantity)).join(", ") || "--") + "</td>" +
        '<td class="num">' + indNum(deposit.oreUnits) + "</td>" +
        '<td class="num">' + m3(deposit.oreVolumeM3) + "</td>" +
        '<td class="econdest">' + (routed || deposit.destinationStationName || deposit.stationID
          ? esc(deposit.destinationStationName || (deposit.stationID ? "Station " + deposit.stationID : "unknown"))
          : '<span class="muted">--</span>') + "</td></tr>";
    }).join("")
    : indEmptyRow(6, "Nothing has been delivered here.");
  return '<div class="ind2">' +
    '<div class="rwrap"><div class="rhead"><b>Ore by type</b>' +
      '<span class="n">everything credited at this ' + industryScope() + "'s stations</span></div>" +
      '<table class="rtable"><thead><tr><th>Ore</th><th class="num">Units</th>' +
      '<th class="num">Deliveries</th><th class="num">Not yet credited</th>' +
      "</tr></thead><tbody>" + oreRows + "</tbody></table></div>" +
    '<div class="rwrap"><div class="rhead"><b>Recent deliveries</b>' +
      '<span class="n">' + indNum(recent.length) + " newest first</span></div>" +
      '<table class="rtable econdeliv"><thead><tr><th class="num">When</th><th>Crew</th><th>Ore</th>' +
      '<th class="num">Units</th><th class="num">Volume</th><th>Delivered to</th>' +
      "</tr></thead><tbody>" + depositRows + "</tbody></table></div></div>";
}

// Materials carry a sixth column (#310): the long-term stockpile is a goal the
// faction places over time, so its gap is shown beside the working supply and
// never as a shortage. Only rows the server gives a stockpile target have one.
function stockRows(rows, emptyText, withStockpile) {
  if (!rows.length) return indEmptyRow(withStockpile ? 6 : 5, emptyText);
  return rows.map((row) =>
    "<tr><td>" + itemCell(row.typeID, row.typeName) + "</td>" +
    '<td class="rid">' + esc(String(row.category || "").replace(/_/g, " ")) + "</td>" +
    '<td class="num">' + stockNum(row.quantity) + "</td>" +
    '<td class="num">' + stockFillCell(row.target,
      row.target > 0 ? Math.min(row.quantity, row.target) * 100 / row.target : 0) +
      (Number(row.fleetNeed) > 0
        ? '<div class="econsub">fleet need ' + indNum(row.fleetNeed) + " · shelf " +
          indNum(row.shelfTargetSum || row.target) + "</div>" : "") +
      (stockKnown() && Number(row.workingShortage) > 0
        ? '<div class="econsub warnv">short ' + indNum(row.workingShortage) + " for work</div>" : "") + "</td>" +
    (withStockpile ? '<td class="num">' + stockpileCell(row) + "</td>" : "") +
    '<td class="num">' + stockISK(row.valueISK) + "</td></tr>").join("");
}

function stockpileCell(row) {
  if (row.stockpileTarget === undefined || row.stockpileTarget === null) return '<span class="muted">--</span>';
  const goal = "long-term goal " + indNum(row.stockpileTarget);
  if (!stockKnown()) return '<span class="muted">' + goal + "</span>";
  return Number(row.stockpileGap) > 0
    ? '<span title="Not a shortage: factories only need the working supply">' + indNum(row.stockpileGap) +
      ' to place</span><div class="econsub">' + goal + "</div>"
    : '<span class="okv">goal met</span><div class="econsub">' + goal + "</div>";
}

// The category column stays, because it is the exact answer. The icon beside the
// name is the fast one: mineral, ore, ice, hull, module, charge and drone are
// seven silhouettes you sort by eye, which is what makes two of these tables
// readable side by side.
function stockView(detail) {
  return mineralReserveView(detail.mineralReserves) + '<div class="ind2">' +
    '<div class="rwrap"><div class="rhead"><b>' +
      (isFactionIndustry() ? "Shared faction materials" : "Materials at the HQ") + "</b>" +
      '<span class="n">station-local minerals, ice, ore and salvage &mdash; what industry spends' +
      "</span></div>" +
      '<table class="rtable"><thead><tr><th>Type</th><th>Category</th>' +
      '<th class="num">On hand</th><th class="num">Working supply</th>' +
      '<th class="num">Long-term stockpile</th>' +
      '<th class="num">Value</th></tr></thead><tbody>' +
      stockRows(detail.materials || [],
        "No materials on hand, and none targeted at this " + industryScope() + "'s stations.", true) +
      "</tbody></table></div>" +
    '<div class="rwrap"><div class="rhead"><b>Stored products</b>' +
      '<span class="n">hulls, modules, ammunition and drones</span></div>' +
      '<table class="rtable"><thead><tr><th>Type</th><th>Category</th>' +
      '<th class="num">On hand</th><th class="num">Supplied</th>' +
      '<th class="num">Value</th></tr></thead><tbody>' +
      stockRows(detail.products || [], "Nothing finished is stored here.") +
      "</tbody></table></div></div>";
}

function mineralReserveView(reserve) {
  if (!reserve) return "";
  const known = reserve.state === "available";
  const number = value => known && value != null ? indNum(value) : "&mdash;";
  const short = value => known && value != null ? shortNum(value) : "&mdash;";
  const signed = value => !known || value == null ? "&mdash;"
    : (Number(value) > 0 ? "+" : "") + shortNum(value);
  // One bar per mineral: the fill is what is ready, the two marks are the
  // targets. Everything is drawn against the larger target, so a mineral far
  // short of its strategic floor still shows where its working supply sits.
  const rows = (reserve.minerals || []).map(row => {
    const scale = Math.max(Number(row.strategic) || 0, Number(row.working) || 0, 1);
    const at = value => Math.max(0, Math.min(100, Number(value || 0) * 100 / scale)).toFixed(1);
    const ready = Number(row.ready || 0);
    // The server's shortfall already nets ore potential, promised and inbound
    // supply, so a gap below working that it counts as covered is not short.
    const status = !known ? ["", "unknown"]
      : ready < Number(row.working || 0) && Number(row.shortfall) > 0 ? ["bad", "Short"]
      : ready >= Number(row.sellFloor || row.strategic || 0) && Number(row.saleable) > 0 ? ["ok", "Surplus"]
      : row.growth === "no-positive-growth" ? ["warn", "Not growing"]
      : ["info", "Building up"];
    const bases = (row.bases || []).map(base => "<tr><td>" + esc(base.name || base.stationID) +
      '</td><td class="num">' + number(base.ready) + '</td><td class="num">' + number(base.strategic) +
      '</td><td class="num">' + number(base.working) + '</td><td class="num">' + number(base.burnPerDay) + '</td></tr>').join("");
    const routes = (reserve.mining || []).filter(route => route.mineralTypeID === row.typeID);
    const detailKey = "mineral:" + row.typeID;
    return '<tr><td>' + itemCell(row.typeID, row.name) + '</td><td class="num">' + short(row.ready) +
      '</td><td class="econbarcell">' +
        (known
          ? '<div class="econbar"><progress aria-label="Ready ' + esc(row.name) + '" max="' + scale + '" value="' +
            Math.min(ready, scale) + '"></progress>' +
            '<i class="w" style="left:' + at(row.working) + '%" title="Working target ' + indNum(row.working) + '"></i>' +
            '<i class="s" style="left:' + at(row.strategic) + '%" title="Strategic target ' + indNum(row.strategic) + '"></i></div>'
          : "") +
        '<div class="econbarsub">Working ' + short(row.working) + " &middot; Strategic " + short(row.strategic) + "</div>" +
      '</td><td>' + (status[0] ? '<span class="econtag ' + status[0] + '">' + status[1] + "</span>"
        : '<span class="muted">' + status[1] + "</span>") +
      '</td><td class="num">' + signed(row.netPerDay) +
      '</td><td class="num">' + (!known || row.daysToStrategic == null
        ? '<span class="muted">' + esc(known && row.growth === "no-positive-growth" ? "No positive growth" : "ETA unknown") + "</span>"
        : number(row.daysToStrategic) + " online days") +
      '</td><td class="num">' + number(row.inUse) + '</td></tr>' +
      '<tr class="econmore"><td colspan="7"><details data-keep="' + detailKey + '"' + keptOpen(detailKey) +
        '><summary>Bases, routes and rates</summary>' +
        '<div class="econkv">' + [
          ["Ore that could be refined", number(row.orePotential)],
          ["Refining promised", number(row.promised)],
          ["Inbound", number(row.inbound)],
          ["Above the sale floor", number(row.saleable)],
          ["Refined per day", number(row.refinedPerDay)],
          ["Used per day", number(row.burnPerDay)],
          ["Net per day", number(row.netPerDay)],
          ["Online days sampled", number(row.sampleOnlineMs / 86400000)],
        ].map(([label, value]) => "<div><span>" + label + "</span><b>" + value + "</b></div>").join("") + "</div>" +
        '<table class="rtable"><thead><tr><th>Base</th><th class="num">Ready</th><th class="num">Strategic share</th>' +
          '<th class="num">Working</th><th class="num">Used/day</th></tr></thead><tbody>' + bases + '</tbody></table>' +
        (routes.length
          ? '<table class="rtable"><thead><tr><th>Mining route</th><th>Ore</th><th>Delivers to</th><th class="num">Short by</th></tr></thead><tbody>' +
            routes.map(route => "<tr><td>Miner corporation " + indNum(route.corporationID) + "</td><td>" + esc(route.oreTypeName) +
              "</td><td>station " + indNum(route.stationID) + '</td><td class="num">' + indNum(route.shortage) + " units</td></tr>").join("") +
            "</tbody></table>"
          : "") +
      '</details></td></tr>';
  }).join("");
  const families = (reserve.families || []).map(family => '<details><summary>' + esc(family.family) + ' grades and mineral yield</summary>' +
    family.grades.map(grade => esc(grade.name) + ": " + number(grade.quantity) + "; free " + number(grade.freeQuantity ?? grade.quantity) + "; remainder " + number(grade.remainder) + "; yield " + esc(String(grade.efficiency * 100)) + "%").join("<br>") +
    '<div>Potential minerals: ' + (family.outputs || []).map(output => itemCell(output.typeID, output.typeName || "Type " + output.typeID) + " " + number(output.quantity)).join(", ") + '</div></details>').join("");
  const blockers = [...(reserve.burst?.blockers || []), ...(reserve.miningBlockers || []).map(row => row.reason)].map(esc).join(", ");
  return '<div class="rwrap econstock"><div class="rhead"><b>Mineral reserves</b><span class="n">Captured ' +
    indNum(Math.max(0, Math.floor((nowServerMs() - reserve.capturedAtMs) / 1000))) + ' seconds ago; ' + esc(reserve.confidence || "unknown") +
    '</span></div>' +
    '<div class="econlegend"><span><i class="f"></i>Ready in stock</span>' +
      '<span><i class="w"></i>Working target: what factories need on hand</span>' +
      '<span><i class="s"></i>Strategic target: nothing is sold below it; factories may still spend it</span></div>' +
    '<table class="rtable"><thead><tr><th>Mineral</th><th class="num">Ready</th><th>Against targets</th><th>Status</th>' +
      '<th class="num">Net per day</th><th class="num">To strategic</th><th class="num">In use now</th></tr></thead><tbody>' + rows + '</tbody></table>' + families +
    (blockers ? '<p>' + blockers + '</p>' : "") + '</div>';
}

function nowServerMs() {
  return Date.now() + clockSkewMs;
}

// ---- the factory floor ------------------------------------------------------
//
// The client's own industry window, in the panel's palette: Blueprints,
// Facilities and Jobs behind one strip of dropdowns. The three lists are three
// cuts of the detail already in hand, so switching between them and filtering
// any of them is a repaint and never a request. Each cut is its own paint node
// under a fixed skeleton, which is what lets the filter box keep its caret
// while the poll redraws the table under it.

// A security status, coloured the way the client colours it. Null is a system
// the SDE could not name, which is "--" rather than a made-up 0.0.
export function secCell(security) {
  if (security === null || security === undefined) return '<span class="muted">--</span>';
  const value = Number(security);
  const tone = ["hi", "lo", "null"][securityBandIndex(value)];
  return '<span class="sec ' + tone + '">' + value.toFixed(1) + "</span>";
}

// A station named short, with its system's security beside it. The economy's
// rows name the station; the bridge adds the security, and a payload from an
// older bridge simply has none.
function stationCell(station, fallbackID) {
  if (!station) {
    return '<span class="rid">' + (fallbackID ? "station " + fallbackID : "unknown") + "</span>";
  }
  return '<span class="fac" title="' + esc(station.name) + '">' + esc(station.name) + "</span>";
}

function stationIndex(detail) {
  return new Map((detail.stations || []).map((station) => [station.stationID, station]));
}

// The client's activity strip: five tiles, lit for what the blueprint can take
// and amber for what it is inside right now. An original can be copied and
// researched; a copy can only be run. Invention stays dark on both.
function activityTiles(blueprint) {
  const canTake = new Set(blueprint.original
    ? ["manufacturing", "copying", "research_material", "research_time"]
    : ["manufacturing"]);
  return '<span class="acts">' + ACTIVITY_TILES.map((tile) => {
    const state = blueprint.activity === tile.key
      ? "now"
      : (canTake.has(tile.key) ? "can" : "no");
    return '<span class="a ' + state + '" title="' + esc(tile.title) + '">' +
      tile.label + "</span>";
  }).join("") + "</span>";
}

// One activity as the same tile, for the Jobs list.
function activityTile(activity) {
  const tile = ACTIVITY_TILES.find((entry) => entry.key === activity) ||
    { label: "?", title: String(activity || "unknown").replace(/_/g, " ") };
  return '<span class="acts"><span class="a can" title="' + esc(tile.title) + '">' +
    tile.label + "</span></span>";
}

// Efficiency as the client draws it -- the glyph, the number, a thin bar under
// it -- except that the bar means something here. The client fills it against
// a nominal maximum; these blueprints are being ground toward a target the
// research lane actually aims at, so the fill is progress to that target and
// green means arrived. Dimmed when the original was invented by the economy
// rather than read off a real blueprint: an ME6 the world assumed and an ME6
// somebody researched are not the same fact, and must not be the same colour.
function efficiencyCell(glyph, value, target, assumed) {
  const level = Math.max(0, Math.trunc(Number(value) || 0));
  const goal = Math.max(1, Math.trunc(Number(target) || 1));
  const percent = Math.max(0, Math.min(100, Math.round(level * 100 / goal)));
  const done = level >= goal;
  return '<div class="eff' + (assumed ? " assumed" : "") + '">' +
    '<span class="g">' + glyph + '</span><span class="col">' +
    '<span class="v' + (done ? " done" : (level ? "" : " zero")) + '">' + level + "</span>" +
    '<span class="bar"><i' + (done ? ' class="done"' : "") +
    ' style="width:' + percent + '%"></i></span></span></div>';
}

function blueprintTargets() {
  const totals = (industryData && industryData.totals) || {};
  const targets = totals.blueprintTargets || {};
  return {
    materialEfficiency: Number(targets.materialEfficiency) || 8,
    timeEfficiency: Number(targets.timeEfficiency) || 16,
  };
}

// The rows a filter leaves, for whichever list is up. Text matches the name;
// the dropdowns match exactly.
function filterBlueprints(detail, list = detail.blueprints, owned = false) {
  const text = factoryFilter.text.trim().toLowerCase();
  return (list || []).filter((blueprint) => (
    (!text || String(blueprint.blueprintName || "").toLowerCase().includes(text) ||
      String(blueprint.productTypeName || "").toLowerCase().includes(text)) &&
    (owned || factoryFilter.kind === "all" ||
      (factoryFilter.kind === "original") === Boolean(blueprint.original)) &&
    (!factoryFilter.station || blueprint.stationID === factoryFilter.station) &&
    (factoryFilter.activity === "all" || blueprint.activity === factoryFilter.activity)
  ));
}

function filterJobs(jobs) {
  const text = factoryFilter.text.trim().toLowerCase();
  return jobs.filter((job) => (
    (!text || String(job.productTypeName || "").toLowerCase().includes(text) ||
      String(job.blueprintName || "").toLowerCase().includes(text) ||
      String(job.pilotName || "").toLowerCase().includes(text)) &&
    (!factoryFilter.station || job.stationID === factoryFilter.station) &&
    (factoryFilter.activity === "all" || job.activity === factoryFilter.activity)
  ));
}

// The filter strip. The client's row of dropdowns above every list, with only
// the dropdowns that mean something for the list that is up.
function factoryBar(detail) {
  const stations = detail.stations || [];
  const select = (id, label, options, value) =>
    '<select id="' + id + '" class="sel" aria-label="' + esc(label) + '">' +
    options.map((option) => '<option value="' + esc(option.value) + '"' +
      (String(option.value) === String(value) ? " selected" : "") + ">" +
      esc(option.label) + "</option>").join("") + "</select>";
  const stationOptions = [{ value: 0, label: "All " + indNum(stations.length) + " stations" }]
    .concat(stations.map((station) => ({ value: station.stationID, label: station.name })));
  const activityOptions = [{ value: "all", label: "All activities" }]
    .concat(ACTIVITY_TILES.filter((tile) => tile.key !== "invention")
      .map((tile) => ({ value: tile.key, label: tile.title })));
  const parts = ['<span class="gear" title="Filters apply to the list below">&#9881;</span>'];
  if (factoryTab === "blueprints" && hasOwnedBlueprints(detail)) {
    parts.push(select("facowned", "Owned or in use", [
      { value: "owned", label: "Owned by the faction" },
      { value: "inuse", label: "In use by factories" },
    ], factoryFilter.owned));
  }
  if (factoryTab === "blueprints" && !showingOwnedBlueprints(detail)) {
    parts.push(select("fackind", "Originals or copies", [
      { value: "all", label: "Originals and copies" },
      { value: "original", label: "Originals only" },
      { value: "copy", label: "Copies only" },
    ], factoryFilter.kind));
  }
  if (factoryTab === "jobs") {
    parts.push(select("facjobs", "Active or history", [
      { value: "all", label: "Active jobs and history" },
      { value: "active", label: "Active jobs" },
      { value: "history", label: "History" },
    ], factoryFilter.jobs));
  }
  if (factoryTab !== "facilities") {
    parts.push(select("facactivity", "Activity", activityOptions, factoryFilter.activity));
  }
  parts.push(select("facstation", "Station", stationOptions, factoryFilter.station));
  parts.push('<span class="filter"><input type="search" id="facq" value="' +
    esc(factoryFilter.text) + '" placeholder="Filter" autocomplete="off" ' +
    'spellcheck="false" aria-label="Filter the list"></span>');
  return parts.join("");
}

function factoryTabs(detail) {
  const building = detail.building || [];
  const stalled = building.filter((job) => job.lastError).length;
  const blueprints = detail.blueprints || [];
  const ownedCount = Number(detail.ownedBlueprintCount) || 0;
  const ownedInUse = Number(detail.ownedBlueprintsInUse) || 0;
  const ownedDesigns = Number(detail.ownedBlueprintDesigns) || 0;
  const ownedResearch = Number(detail.ownedBlueprintsFromResearchCopies) || 0;
  const ownedRecipe = Number(detail.ownedBlueprintsFromFactionRecipe) || 0;
  const tabs = [
    // The counts say what they count (#276): blueprints the economy has
    // adopted, not every original the empire holds, and every station record,
    // not only staffed factories.
    hasOwnedBlueprints(detail)
      ? { key: "blueprints", label: "Blueprints", count: ownedCount,
        unit: " owned" + (ownedDesigns && ownedDesigns < ownedCount
          ? " (" + indNum(ownedDesigns) + (ownedDesigns === 1 ? " design)" : " designs)") : "") +
          " &middot; " + indNum(ownedInUse) + " in use" }
      : { key: "blueprints", label: "Blueprints", unit: " in use",
        count: detail.blueprintCount !== undefined ? detail.blueprintCount : blueprints.length },
    { key: "facilities", label: "Facilities", unit: " stations", count: (detail.stations || []).length },
    { key: "jobs", label: "Jobs", count: building.length },
  ];
  return tabs.map((tab) => '<button type="button" role="tab" data-factab="' + tab.key +
    '" aria-selected="' + (factoryTab === tab.key) + '">' + esc(tab.label) +
    '<span class="b">' + indNum(tab.count) + (tab.unit || "") + "</span></button>").join("") +
    '<span class="right">' +
    (factoryTab === "jobs"
      ? indNum(building.length) + " running" +
        (stalled ? ', <span class="badv">' + indNum(stalled) + " stuck</span>" : "") +
        " &middot; full detail for 24 hours, daily totals for 30 online days"
      : factoryTab === "blueprints" && showingOwnedBlueprints(detail)
        ? indNum(ownedInUse) + " in use by factories, " +
          indNum(Math.max(0, ownedCount - ownedInUse - ownedRecipe - ownedResearch)) + " not used yet" +
          (ownedRecipe ? ", " + indNum(ownedRecipe) + " built from faction recipes" : "") +
          (ownedResearch ? ", " + indNum(ownedResearch) + " built from research copies" : "")
      : factoryTab === "blueprints"
        ? indNum(blueprints.filter((row) => row.original).length) + " originals, " +
          indNum(blueprints.filter((row) => !row.original).length) + " copies out"
        : indNum((detail.stations || []).length) + " stations in this " + industryScope() + " view") +
    "</span>";
}

// ---- Blueprints ----

function blueprintRow(blueprint, stations, targets) {
  const station = stations.get(blueprint.stationID);
  const assumed = blueprint.original && !blueprint.blueprintItemID;
  const runs = blueprint.original
    ? '<span class="inf" title="An original has no run count to run out of">&infin;</span>'
    : '<span' + (blueprint.runsRemaining <= 3 ? ' class="low"' : "") + ">" +
      indNum(blueprint.runsRemaining) + "</span>";
  const sub = blueprint.original
    ? (assumed ? "assumed original" : "original")
    : "copy" + (blueprint.inUseByJobID ? " &middot; on the line" : "");
  return "<tr><td>" +
    '<div class="item">' + thumb("ico bp" + (blueprint.original ? "" : " bpc"), "icon",
      blueprint.productTypeID) +
    '<span class="nm">' + esc(blueprint.blueprintName) +
    ' <span class="sub">' + sub + "</span></span></div></td>" +
    "<td>" + efficiencyCell("&#9670;", blueprint.materialEfficiency,
      targets.materialEfficiency, assumed) + "</td>" +
    "<td>" + efficiencyCell("&#8987;", blueprint.timeEfficiency,
      targets.timeEfficiency, assumed) + "</td>" +
    '<td class="num runs">' + runs + "</td>" +
    "<td>" + activityTiles(blueprint) + "</td>" +
    "<td>" + stationCell(station, blueprint.stationID) + "</td>" +
    "</tr>";
}

// Owner, 3 Nov 2026: the faction's whole library. The working list below holds
// an original only once a factory has used it, so a faction's untouched
// originals (the Guristas Gila, Mamba, Rattlesnake) looked missing. A bridge
// that does not send the owned list keeps the working list as before.
function hasOwnedBlueprints(detail) {
  return Array.isArray(detail && detail.ownedBlueprints);
}

function showingOwnedBlueprints(detail) {
  return hasOwnedBlueprints(detail) && factoryFilter.owned !== "inuse";
}

// LU Industry, 3 Nov 2026: an empire's two custodians hold the same library and
// factories adopt the first, so the holder is on the row, where the second
// copy reads as a spare rather than a gap. The pirate faction hulls are built
// only from research copies, and say so instead of "not used yet" forever.
function ownedBlueprintRow(blueprint, stations, targets, showHolder) {
  const station = stations.get(blueprint.stationID) ||
    (blueprint.stationName ? { name: blueprint.stationName } : null);
  const copies = Number(blueprint.copiesOut) || 0;
  const copyWord = blueprint.buildsFromResearchCopies ? " research cop" : " cop";
  const sub = "owned original &middot; " +
    (blueprint.inUse ? "in use by factories"
      : blueprint.buildsFromResearchCopies ? "factories build this hull from research copies"
        // LU Industry ADDENDUM 3: a permanent faction recipe builds with no original.
        : blueprint.buildsFromFactionRecipe ? "factories build this from the faction recipe (original not needed)"
          : "not used yet") +
    (copies ? " &middot; " + indNum(copies) + copyWord + (copies === 1 ? "y out" : "ies out") : "") +
    (showHolder && blueprint.corporationName ? " &middot; held by " + esc(blueprint.corporationName) : "");
  const holder = blueprint.corporationName ? ' title="Held by ' + esc(blueprint.corporationName) + '"' : "";
  return "<tr" + holder + "><td>" +
    '<div class="item">' + thumb("ico bp", "icon", blueprint.productTypeID) +
    '<span class="nm">' + esc(blueprint.blueprintName) +
    ' <span class="sub">' + sub + "</span></span></div></td>" +
    "<td>" + efficiencyCell("&#9670;", blueprint.materialEfficiency,
      targets.materialEfficiency, false) + "</td>" +
    "<td>" + efficiencyCell("&#8987;", blueprint.timeEfficiency,
      targets.timeEfficiency, false) + "</td>" +
    '<td class="num runs"><span class="inf" title="An original has no run count to run out of">&infin;</span></td>' +
    "<td>" + activityTiles(blueprint) + "</td>" +
    "<td>" + stationCell(station, blueprint.stationID) + "</td>" +
    "</tr>";
}

function ownedBlueprintsList(detail) {
  const all = detail.ownedBlueprints || [];
  const rows = filterBlueprints(detail, all, true);
  const stations = stationIndex(detail);
  const targets = blueprintTargets();
  const total = Number(detail.ownedBlueprintCount) || all.length;
  const showHolder = (Number(detail.ownedBlueprintHolders) ||
    new Set(all.map((row) => row.corporationID)).size) > 1;
  return '<table class="rtable dense"><thead><tr><th>Blueprint</th>' +
    '<th title="Material efficiency, as progress to the research target">ME &rarr; ' +
      targets.materialEfficiency + "</th>" +
    '<th title="Time efficiency, as progress to the research target">TE &rarr; ' +
      targets.timeEfficiency + "</th>" +
    '<th class="num">Runs left</th><th>Activities</th><th>Location</th>' +
    "</tr></thead><tbody>" +
    (rows.length
      ? rows.map((blueprint) => ownedBlueprintRow(blueprint, stations, targets, showHolder)).join("")
      : indEmptyRow(6, all.length
        ? "No blueprint matches that."
        : "This faction owns no blueprint originals.")) +
    "</tbody></table>" +
    (total > all.length
      ? '<div class="note">' + indNum(all.length) + " of " + indNum(total) +
        " shown &mdash; the detail is bounded, and the filters apply to what arrived.</div>"
      : "");
}

function blueprintsList(detail) {
  if (showingOwnedBlueprints(detail)) return ownedBlueprintsList(detail);
  const rows = filterBlueprints(detail);
  const all = detail.blueprints || [];
  const stations = stationIndex(detail);
  const targets = blueprintTargets();
  const older = detail.blueprints === undefined;
  return '<table class="rtable dense"><thead><tr><th>Blueprint</th>' +
    '<th title="Material efficiency, as progress to the research target">ME &rarr; ' +
      targets.materialEfficiency + "</th>" +
    '<th title="Time efficiency, as progress to the research target">TE &rarr; ' +
      targets.timeEfficiency + "</th>" +
    '<th class="num">Runs left</th><th>Activities</th><th>Location</th>' +
    "</tr></thead><tbody>" +
    (rows.length
      ? rows.map((blueprint) => blueprintRow(blueprint, stations, targets)).join("")
      : indEmptyRow(6, older
        ? "This bridge predates the blueprint list -- restart the server to get it."
        : all.length
          ? "No blueprint matches that."
          : "This corporation holds no blueprints in the economy yet.")) +
    "</tbody></table>" +
    (detail.blueprintCount > all.length
      ? '<div class="note">' + indNum(all.length) + " of " + indNum(detail.blueprintCount) +
        " shown &mdash; the detail is bounded, and the filters apply to what arrived.</div>"
      : "");
}

// ---- Facilities ----

// A group-by of the jobs over the stations the corporation owns. What the
// client's facility list says that this cannot is lines free of lines
// installed: the economy does not cap a station's concurrent jobs the way the
// client does, so that denominator would be invented. A station sitting idle
// with blueprints in it is the useful version of the same alarm.
function facilitiesList(detail) {
  const building = detail.building || [];
  const built = detail.built || [];
  const blueprints = detail.blueprints || [];
  const dayAgoMs = nowServerMs() - (24 * 60 * 60 * 1000);
  const text = factoryFilter.text.trim().toLowerCase();
  const rows = (detail.stations || []).filter((station) => (
    (!factoryFilter.station || station.stationID === factoryFilter.station) &&
    (!text || String(station.name || "").toLowerCase().includes(text) ||
      String(station.systemName || "").toLowerCase().includes(text))
  )).map((station) => {
    const here = building.filter((job) => job.stationID === station.stationID);
    const soonest = here.filter((job) => job.remainingMs >= 0)
      .sort((left, right) => left.remainingMs - right.remainingMs)[0] || null;
    const overdue = here.filter((job) => job.remainingMs < 0).length;
    const finished = built.filter((job) => job.stationID === station.stationID &&
      job.completedAtMs >= dayAgoMs);
    return {
      station,
      running: here.length,
      stuck: here.filter((job) => job.lastError).length,
      overdue,
      builtJobs: finished.length,
      builtUnits: finished.reduce((sum, job) => sum + Number(job.quantity || 0), 0),
      blueprints: blueprints.filter((row) => row.stationID === station.stationID).length,
      soonest,
    };
  }).sort((left, right) => right.running - left.running ||
    String(left.station.name).localeCompare(String(right.station.name)));
  return '<table class="rtable dense"><thead><tr><th>Facility</th>' +
    '<th class="num">Sec</th><th class="num">Manufacturers</th><th class="num">Running</th><th class="num">Stuck</th>' +
    '<th class="num">Built 24h</th><th class="num">Blueprints</th>' +
    '<th class="num">Next off</th></tr></thead><tbody>' +
    (rows.length
      ? rows.map((row) => "<tr><td>" + stationCell(row.station) +
        (row.station.systemName
          ? ' <span class="indwho">' + esc(row.station.systemName) + "</span>" : "") +
        (row.station.industryEligibilityReason
          ? '<span class="sub">' + esc(row.station.facilityAvailable
            ? (row.station.reserveBase ? "Factory / reserve base" : "Factory")
            : row.station.reserveBase ? "Reserve base" : "Not selected") +
            " &middot; " + esc(row.station.industryEligibilityReason.replaceAll("_", " ").toLowerCase()) + "</span>" : "") + "</td>" +
        '<td class="num">' + secCell(row.station.security) + "</td>" +
        '<td class="num">' + (row.station.manufacturerCount == null ? "--" : indNum(row.station.manufacturerCount)) +
          (row.station.waitingManufacturerCount ? '<span class="sub">' + indNum(row.station.waitingManufacturerCount) + " waiting to move</span>" : "") + "</td>" +
        '<td class="num' + (row.running ? " okv" : " muted") + '">' + indNum(row.running) + "</td>" +
        '<td class="num' + (row.stuck ? " badv" : " muted") + '">' + indNum(row.stuck) + "</td>" +
        '<td class="num' + (row.builtUnits ? "" : " muted") + '">' + indNum(row.builtUnits) +
          (row.builtJobs ? ' <span class="indwho">' + indNum(row.builtJobs) + " jobs</span>" : "") +
          "</td>" +
        '<td class="num' + (row.blueprints ? "" : " muted") + '">' + indNum(row.blueprints) + "</td>" +
        '<td class="num">' + (row.soonest
          ? '<span class="when">' + duration(row.soonest.remainingMs) + "</span>"
          : row.overdue
            ? '<span class="badv">' + indNum(row.overdue) + " overdue</span>"
            : '<span class="muted">' + (row.blueprints ? "idle" : "--") + "</span>") + "</td>" +
        "</tr>").join("")
      : indEmptyRow(8, (detail.stations || []).length
        ? "No facility matches that."
        : "This corporation owns no economy station.")) +
    "</tbody></table>";
}

// ---- Jobs ----

// The client's status cell: a countdown over a bar, which is the one cell that
// answers "which of these is nearly off the line" for a page of jobs at once.
// Both ends of the run are on the payload, so the percentage is arithmetic.
//
// Two states the client has no word for. Amber is a job with an error against
// it -- in practice a material that ran out -- and it says so inline rather than
// drawing a bar that is honestly 31% of nothing. Red is a job past its own
// finish time, the `remainingMs < 0` case: a completion the pulse has not
// settled, shown as overdue rather than as a fake 100%.
function jobStatus(job) {
  const remaining = job.remainingMs;
  if (remaining === null || remaining === undefined) {
    return '<div class="jstat"><span class="play"></span><span class="col">' +
      '<span class="t muted">--</span></span></div>';
  }
  const span = Number(job.endsAtMs || 0) - Number(job.startedAtMs || 0);
  const percent = span > 0
    ? Math.max(0, Math.min(100, Math.round((span - remaining) * 100 / span)))
    : 100;
  const tone = remaining < 0 ? "late" : (job.lastError ? "stall" : "now");
  return '<div class="jstat"><span class="play ' + tone + '"></span><span class="col">' +
    '<span class="t' + (tone === "now" ? "" : " " + tone) + '">' +
    (job.lastError ? "stalled" : duration(remaining)) + "</span>" +
    '<span class="bar ' + (tone === "now" ? "" : tone) + '"><i style="width:' +
    percent + '%"></i></span></span></div>';
}

function jobRow(job, done, stations) {
  const station = stations.get(job.stationID);
  // The blueprint is the client's word for the row; the product is the
  // economy's. Both are on the payload, so the row reads as the client's list
  // with the product as the second line where the two differ.
  // A faction's standing right to build something is named "<product> Faction
  // Manufacturing Authority"; on the row that is just the product.
  const blueprintName = String(job.blueprintName || "").replace(/ Faction Manufacturing Authority$/, "");
  const name = blueprintName || job.productTypeName;
  const sub = job.lastError
    ? '<span class="badv">' + esc(job.lastError) + "</span>"
    : done || !blueprintName || blueprintName === job.productTypeName
      ? (job.runs > 1 ? indNum(job.runs) + " runs" : "")
      : esc(job.productTypeName) + (job.runs > 1 ? " &middot; " + indNum(job.runs) + " runs" : "");
  const installation = [];
  const fee = value => Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (job.installationQuote) installation.push("Installation quote " + fee(job.installationQuote.totalCost) + " ISK");
  if (job.installationReceipt) installation.push("paid " + fee(job.installationReceipt.amountISK) + " ISK");
  const detail = [sub, installation.join(" &middot; ")].filter(Boolean).join(" &middot; ");
  return "<tr>" +
    (done
      ? '<td class="when">' + duration(nowServerMs() - job.completedAtMs) + " ago</td>"
      : "<td>" + jobStatus(job) + "</td>") +
    '<td class="muted">x ' + indNum(job.runs) + "</td>" +
    "<td>" + activityTile(job.activity) + "</td>" +
    "<td>" + itemCell(job.productTypeID, name, detail) + "</td>" +
    '<td class="num">' + (job.quantity ? indNum(job.quantity) : '<span class="muted">--</span>') + "</td>" +
    "<td>" + (job.pilotName
      ? esc(job.pilotName)
      : '<span class="muted">corporation line</span>') + "</td>" +
    '<td class="num">' + secCell(station ? station.security : null) + "</td>" +
    "<td>" + stationCell(station, job.stationID) + "</td>" +
    (done
      ? '<td class="num">' + iskShort(job.outputValueISK) + "</td>"
      : '<td class="num when">' + (job.endsAtMs
        ? new Date(job.endsAtMs).toISOString().slice(11, 16)
        : "--") + "</td>") +
    "</tr>";
}

function jobsTable(jobs, done, stations, emptyText) {
  return '<table class="rtable dense"><thead><tr>' +
    (done ? "<th>Finished</th>" : "<th>Status</th>") +
    "<th>Runs</th><th>Act</th><th>Blueprint</th>" +
    '<th class="num">Units</th><th>' + (done ? "Built by" : "Installed by") + "</th>" +
    '<th class="num">Sec</th><th>Facility</th>' +
    '<th class="num">' + (done ? "Value" : "Ends") + "</th></tr></thead><tbody>" +
    (jobs.length
      ? jobs.map((job) => jobRow(job, done, stations)).join("")
      : indEmptyRow(9, emptyText)) +
    "</tbody></table>";
}

// These are faction totals, including when a corporation or recent-job filter
// is selected. The existing Industry answer already carries them. Online days
// pause while the server is off; they are not calendar dates or recent jobs.
function dailyIndustryTotals(detail) {
  const history = industryData && industryData.industryHistory;
  const factionID = Number(detail.factionID || industryFactionID);
  const name = detail.factionName || (industryPicked() || {}).factionName || "Selected faction";
  const heading = '<div class="rhead"><b>Daily totals</b><span class="n">' +
    esc(name) + " &middot; all factories</span></div>";
  if (!history || history.available !== true || !Array.isArray(history.dailyTotals) ||
      history.onlineMs === null || history.startedOnlineMs === null ||
      !Number.isFinite(Number(history.onlineMs)) || !Number.isFinite(Number(history.startedOnlineMs)) ||
      Number(history.onlineMs) < Number(history.startedOnlineMs) || Number(history.startedOnlineMs) < 0) {
    return '<section class="industrydaily">' + heading +
      '<p class="dailynote">Daily totals are unavailable from this server or snapshot.' +
      (history && history.reason ? " " + esc(history.reason) + "." : "") + "</p></section>";
  }
  const dayMs = 24 * 60 * 60 * 1000;
  const currentDay = Math.floor(Number(history.onlineMs) / dayMs) + 1;
  const coverageDay = Math.floor(Number(history.startedOnlineMs) / dayMs) + 1;
  const firstDay = Math.max(coverageDay, currentDay - 29);
  const days = new Map();
  for (let day = currentDay; day >= firstDay; day -= 1) days.set(day, { units: 0, jobs: 0 });
  for (const row of history.dailyTotals) {
    if (!row || Number(row.factionID) !== factionID ||
        !["manufacturing", "invention", "copying"].includes(row.activity)) continue;
    const total = days.get(Number(row.onlineDay));
    if (!total) continue;
    total.jobs += Math.max(0, Math.trunc(Number(row.jobs) || 0));
    if (row.activity === "manufacturing") total.units += Math.max(0, Math.trunc(Number(row.units) || 0));
  }
  const since = Number(history.startedAtMs) > 0
    ? " Totals since " + new Date(history.startedAtMs).toISOString().replace("T", " ").slice(0, 16) + " UTC." : "";
  return '<section class="industrydaily">' + heading +
    '<p class="dailynote">Up to 30 online days; offline time does not advance a day.' + since +
    " Jobs count building, invention attempts and copying; research is not included.</p>" +
    '<div class="dailyscroll" tabindex="0" aria-label="' + esc(name) + ' daily totals">' +
    '<table class="rtable dense"><thead><tr><th scope="col">Online day</th>' +
    '<th scope="col" class="num">Built units</th><th scope="col" class="num">Jobs finished</th>' +
    "</tr></thead><tbody>" + [...days].map(([day, total]) => {
      const note = day === currentDay ? "current, still in progress" :
        day === coverageDay && Number(history.startedOnlineMs) % dayMs ? "partial coverage" : "";
      return '<tr data-online-day="' + day + '"><td>Day ' + indNum(day) +
        (note ? '<span class="sub">' + note + "</span>" : "") +
        '</td><td class="num">' + indNum(total.units) + '</td><td class="num">' +
        indNum(total.jobs) + "</td></tr>";
    }).join("") + "</tbody></table></div></section>";
}

function jobsList(detail) {
  const stations = stationIndex(detail);
  const building = filterJobs(detail.building || []);
  const built = filterJobs(detail.built || []);
  const stalled = building.filter((job) => job.lastError).length;
  const parts = [];
  if (factoryFilter.jobs !== "active") parts.push(dailyIndustryTotals(detail));
  if (factoryFilter.jobs !== "history") {
    parts.push('<div class="rhead"><b>Building now</b>' +
      '<span class="n">' + indNum(building.length) + " jobs, soonest to finish first</span>" +
      (stalled ? '<span class="right badv">' + indNum(stalled) + " stuck</span>" : "") +
      "</div>" +
      jobsTable(building, false, stations, "Nothing is being built here right now."));
  }
  if (factoryFilter.jobs !== "active") {
    parts.push('<div class="rhead' + (parts.length ? " split" : "") + '"><b>Build log</b>' +
      '<span class="n">' + indNum(built.length) +
      " completed jobs shown, newest first &mdash; full detail for 24 hours, daily totals for 30 online days</span></div>" +
      jobsTable(built, true, stations, "Nothing has been finished here yet."));
  }
  return parts.join("");
}

const FACTORY_LISTS = {
  blueprints: blueprintsList,
  facilities: facilitiesList,
  jobs: jobsList,
};

// The skeleton is constant, so the poll never repaints it and the three nodes
// under it keep their identity -- which is what lets `paint()` hold off a
// repaint while the caret is in the filter box.
const FACTORY_SKELETON = '<div class="rwrap floor">' +
  '<div class="evetabs" id="factabs"></div>' +
  '<div class="evebar" id="facbar"></div>' +
  '<div id="factable"></div></div>';

function factoryView(detail) {
  return FACTORY_SKELETON;
}

function renderFactoryFloor(detail) {
  paint(el("factabs"), factoryTabs(detail), () => renderIndustryView());
  paint(el("facbar"), factoryBar(detail), () => renderIndustryView());
  paint(el("factable"), (FACTORY_LISTS[factoryTab] || jobsList)(detail),
    () => renderIndustryView());
}

// Where the losses behind a shortfall are listed: Conflict, narrowed to this
// corporation, with each loss joined to the demand it raised.
function conflictLossesLink(corporationID) {
  return corporationID
    ? '<button type="button" class="golink" data-conflict-corp="' + esc(corporationID) +
      '">Its losses in Conflict &rsaquo;</button>'
    : "";
}

function shortView(detail) {
  const needs = detail.replacementNeeds;
  const history = needs?.historyRows || detail.demands || [];
  const historyTable = '<details class="rwrap"><summary>Demand history &middot; ' +
    indNum(needs?.history ?? history.length) + '</summary><table class="rtable"><thead><tr>' +
    '<th>Hull</th><th>Corporation</th><th>Kind</th><th>Stage</th><th>Boarded</th></tr></thead><tbody>' +
    history.map(row => '<tr><td>' + itemCell(row.shipTypeID, row.shipName) + '</td><td>' +
      esc(row.corporationName || 'Corporation ' + (row.corporationID || 'unknown')) + '</td><td>' +
      esc(row.replacementKind || 'legacy, kind unavailable') + '</td><td>' + stageText(row.stage || row.status || 'unknown') + '</td><td>' +
      boardedText(row) + '</td></tr>').join('') +
    '</tbody></table></details>';
  if (!needs || needs.state !== 'available') return conflictLossesLink(detail.corporationID) + '<div class="rwrap"><div class="rhead"><b>Losses awaiting replacement</b></div>' +
    '<div class="empty">Current pilot replacement needs are unavailable. ' +
    esc(needs?.reason || 'Start a server with the current replacement read model.') + '</div></div>' + historyTable;
  // One row per pilot: who, which ship, whose, what is in the way, how long.
  // The full list of missing items opens underneath the row.
  const list = (title, kind, total) => {
    const pilots = needs[kind + 'Rows'] || [];
    const rows = pilots.map(pilot => {
      const missing = (pilot.requirements || []).filter(item => Number(item.missingQuantity) > 0);
      const reason = pilotWaitReason(pilot, missing);
      const key = 'pilot:' + kind + ':' + pilot.actorID;
      return '<tr><td>' + entLink('pilot', pilot.actorID, pilot.pilotName || pilot.actorID) + '</td><td>' +
        itemCell(pilot.shipTypeID, pilot.shipName) + '</td><td>' +
        entLink('corp', pilot.corporationID, pilot.corporationName || 'Corporation ' + pilot.corporationID) + '</td><td>' +
        '<span class="econtag ' + (missing.length ? 'bad' : 'warn') + '">' +
          (missing.length ? indNum(missing.length) + ' item' + (missing.length === 1 ? '' : 's') + ' missing' : stageText(pilot.stage || 'waiting')) +
        '</span> <span class="muted">' + esc(reason) + '</span></td><td class="num">' +
        (pilot.createdAtMs ? duration(nowServerMs() - pilot.createdAtMs)
          : '<span class="muted" title="No request raised yet, so no request age">--</span>') + '</td></tr>' +
        '<tr class="econmore"><td colspan="5"><details data-keep="' + esc(key) + '"' + keptOpen(key) + '><summary>' +
        stageText(pilot.stage) + ' &middot; what this pilot needs</summary>' +
        '<table class="rtable"><thead><tr><th>Missing item</th><th class="num">Needed</th><th class="num">Missing locally</th><th>Blocker / progress</th></tr></thead><tbody>' +
        (pilot.requirements || []).map(item => '<tr><td>' + itemCell(item.typeID, item.typeName) + '</td><td class="num">' +
          indNum(item.quantity) + '</td><td class="num">' + indNum(item.missingQuantity) + '</td><td>' +
          esc(item.blockingReason ? requestReason(item.blockingReason) : item.supplyStatus || 'unavailable') +
          (item.inputRequirements || []).filter(input => input.missingQuantity > 0).map(input => '<div class="note">' +
            esc(input.typeName || 'Type ' + input.typeID) + ': ' + indNum(input.missingQuantity) + ' input units missing</div>').join('') +
          '</td></tr>').join('') + '</tbody></table></details></td></tr>';
    }).join('');
    return '<div class="rwrap econwait"><div class="rhead"><b>' + title + '</b><span class="n">' + indNum(total) +
      ' pilots &middot; ' + indNum(pilots.length) + ' shown</span></div>' +
      (pilots.length
        ? '<table class="rtable"><thead><tr><th>Pilot</th><th>Ship</th><th>Corporation</th><th>In the way</th>' +
          '<th class="num">Waiting</th></tr></thead><tbody>' + rows + '</tbody></table>'
        : '') +
      (total === 0 ? '<div class="empty">No pilots waiting in this category.</div>' : '') + '</div>';
  };
  return conflictLossesLink(detail.corporationID) + '<div class="minitot">' + tile('Destroyed ships waiting', indNum(needs.waitingDestroyed), 'one complete package per pilot') +
    tile('Survivors needing rearm', indNum(needs.survivorRearm), 'missing equipment on an issued ship') +
    tile('First issues waiting', indNum(needs.firstIssue), 'pilots who have not received their first hull') + '</div>' +
    list('Losses awaiting replacement', 'destroyed', needs.waitingDestroyed) +
    list('Survivor rearm', 'rearm', needs.survivorRearm) + list('First issues', 'firstIssue', needs.firstIssue) + historyTable +
    '<details class="rwrap"><summary>Catalogue recognition diagnostic</summary><div class="note">' +
    'Recognized types are separate from stock, factories, materials and delivery.</div>' +
    (detail.catalogueMissing || []).map(item => itemCell(item.typeID, item.typeName)).join('') + '</details>';
}

// "2m 10s", "1h 05m": time left on a saved server clock, rounded up so a wait
// never reads as over while it is still running; time since, rounded down.
function countdown(ms, since = false) {
  const seconds = Math.max(0, (since ? Math.floor : Math.ceil)(ms / 1000));
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60), rest = seconds % 60;
  return hours ? hours + 'h ' + String(minutes).padStart(2, '0') + 'm'
    : minutes ? minutes + 'm ' + String(rest).padStart(2, '0') + 's' : rest + 's';
}

// Why a Shortfalls pilot is still waiting (#321), from the server's saved
// clocks rather than the row's age: the recovery delay every lost pilot sits
// out at home before boarding, what supply is still missing, and the separate
// wait before a ship may be fetched from another station.
// A replacement stage in plain words; the code stays on hover. "credited" only
// means the package reached the home station's shared spares, which serve the
// oldest request first (owner, 23 Oct): it is not held for this pilot.
const STAGE_TEXT = { credited: 'sent to shared spares (not held for this pilot)' };
function stageText(stage) {
  const code = String(stage || '');
  return STAGE_TEXT[code] ? '<span title="' + esc(code) + '">' + esc(STAGE_TEXT[code]) + '</span>' : esc(code);
}

function pilotWaitReason(pilot, missing) {
  const now = nowServerMs();
  const supply = (pilot.blockers || []).filter(code => code !== 'AWAITING_PILOT_ISSUE').map(requestReason).join('; ');
  const place = pilot.stationName || 'home station';
  const recovery = pilot.recovery || null;
  // A credited package went to the station's shared spares, and another pilot
  // may have boarded it: then this pilot has no complete fit to draw.
  const waitingFit = recovery?.blocker === 'CAPSULEER_WAITING_FOR_FINITE_FIT';
  const shipReady = !missing.length && !supply && !waitingFit;
  const needs = supply || (waitingFit ? 'a complete fit' : 'its replacement fit');
  if (recovery && (recovery.phase === 'settling' || recovery.phase === 'migrating')) {
    return 'Recovering at ' + place + ' — settling the loss' + (supply ? '; ' + supply : '');
  }
  if (recovery && recovery.phase === 'home' && recovery.readyAtMs) {
    const left = recovery.readyAtMs - now;
    if (left > 0) {
      return 'Recovering at ' + place + ' — ' + (shipReady ? 'ship ready; boards in ' + countdown(left)
        : 'recovery ends in ' + countdown(left) + '; still needs ' + needs);
    }
    return shipReady ? 'Recovered at ' + place + ' — ship ready; boarding now'
      : 'Recovered at ' + place + '; still needs ' + needs;
  }
  if (pilot.replacementKind === 'rearm') return supply || rearmWaitText(pilot.rearmWait, place);
  let reason = supply || (waitingFit ? 'Waiting for a complete fit at ' + place
    : recovery ? 'Ship ready at ' + place + '; boarding now' : 'Ready locally; awaiting pilot issue');
  if (recovery?.blocker && !waitingFit) reason += '; ' + requestReason(recovery.blocker);
  const fetch = pilot.shipFetch || null;
  if (fetch?.inProgress) {
    reason += fetch.phase === 'returning' ? '; flying a fetched ship home' : '; on the way to fetch a ship from another station';
  } else if (fetch?.eligibleAtMs) {
    const left = fetch.eligibleAtMs - now;
    reason += left > 0 ? '; may fetch a ship from another station in ' + countdown(left)
      : '; may fetch a ship from another station now' + (fetch.blocked ? ' — ' + requestReason(fetch.blocked) : '');
  }
  return reason;
}

// A survivor takes its missing ammunition and parts only when its flight docks,
// so its wait is the flight's: docked now, or how long it has been out.
function rearmWaitText(wait, place) {
  if (wait?.docked) return 'Docked; rearming from stock at ' + place;
  return 'Stock ready at ' + place + '; rearms when its flight next docks' +
    (wait?.outSinceMs ? ' (in space ' + countdown(nowServerMs() - wait.outSinceMs, true) + ')' : '');
}

// When a replacement was actually boarded: issued custody, not demand status.
function boardedText(row) {
  if (!row.pilotIssuedAtMs) return row.pilotIssued ? '<span class="muted" title="Its custody record has been folded away">boarded; time not kept</span>'
    : '<span class="muted">--</span>';
  return esc(countdown(nowServerMs() - row.pilotIssuedAtMs, true) + ' ago') + (row.createdAtMs
    ? ' <span class="muted">' + esc(countdown(row.pilotIssuedAtMs - row.createdAtMs, true) + ' after the loss') + '</span>' : '');
}

// One item as a tray cell: the icon, the name, and the one number the tray is
// about. Overview is a landing page, not a tenth table.
function trayCell(typeID, name, quantity, className) {
  return '<div class="cell' + (className ? " " + className : "") + '">' +
    thumb("ico", "icon", typeID) +
    '<div class="txt"><div class="t">' + esc(name || "--") + "</div>" +
    '<div class="q">' + quantity + "</div></div></div>";
}

function overviewView(detail) {
  const row = industryPicked() || {};
  const replacement = row.replacement || null;
  const materials = detail.materials || [];
  const products = detail.products || [];
  const missing = detail.missing || [];
  const building = detail.building || [];
  // The soonest job still ahead of its finish time. An overdue job is not "next
  // off in minus six minutes" -- it is a completion the pulse has not settled,
  // which the factory view says properly and this tile should not pretend to.
  const running = building.filter(
    (job) => job.remainingMs !== null && job.remainingMs !== undefined);
  const soonest = running
    .filter((job) => job.remainingMs >= 0)
    .sort((left, right) => left.remainingMs - right.remainingMs)[0] || null;
  const overdue = running.filter((job) => job.remainingMs < 0).length;
  // The deepest stock by value, materials and products together: the fastest
  // read of "what is this corporation actually sitting on".
  const deepest = [...materials, ...products]
    .filter((entry) => entry.quantity > 0)
    .sort((left, right) => right.valueISK - left.valueISK)
    .slice(0, 8);
  const oldestDemand = detail.replacementNeeds?.destroyedRows?.[0] || null;
  return '<div class="minitot">' + [
    tile("Ore in", shortNum((row.gathering || {}).oreUnits),
      indNum((row.gathering || {}).deposits) + " deliveries"),
    tile("Materials", stockShort((row.materials || {}).units),
      Number((row.materials || {}).targetUnits)
        ? (stockKnown() ? (row.materials.fillPercent || 0) + "% of a " : "wants ") +
          shortNum(row.materials.targetUnits) + (stockKnown() ? " working target" : " working units")
        : "nothing targeted here"),
    tile("Products", stockShort((row.products || {}).units),
      stockKnown()
        ? iskShort((row.products || {}).valueISK) + " ISK stored"
        : "value not persisted"),
    tile("On the line", indNum(row.activeJobs),
      soonest
        ? "next off in " + duration(soonest.remainingMs)
        : overdue
          ? '<span class="badv">' + indNum(overdue) + " past its finish time</span>"
          : "nothing running",
      row.activeJobs > 0 ? "okv" : ""),
    tile("Built 24h", shortNum(row.unitsBuiltLastDay),
      indNum(row.jobsBuiltLastDay) + " jobs"),
    tile("Pilots short", replacement ? indNum(replacement.withGaps) : "--",
      replacement
        ? "of " + indNum(replacement.pilots) + " &middot; " +
          indNum(replacement.withHullGaps) + " a hull"
        : "current replacement needs unavailable",
      replacement && replacement.withGaps > 0 ? "warnv" : ""),
  ].join("") + "</div>" +
  '<div class="ind2">' +
  // Each panel is titled after the view it leads to, so the sub-nav is not the
  // only way in and nothing on this tab is reachable one way only.
  '<div class="rwrap"><div class="rhead"><b>Deepest stock</b>' +
    '<span class="n">what it can spend and what it has finished</span>' +
    '<span class="right">Stock &rsaquo;</span></div>' +
    '<div class="tray">' + (deepest.length
      ? deepest.map((entry) => trayCell(entry.typeID, entry.typeName,
        "<b>" + indNum(entry.quantity) + "</b> &middot; " +
        (entry.target > 0
          ? Math.min(100, Math.round(Math.min(entry.quantity, entry.target) * 100 /
            entry.target)) + "% of target"
          : iskShort(entry.valueISK) + " ISK"))).join("")
      : '<span class="empty">Nothing is on hand at this ' + industryScope() + "'s stations.</span>") +
    "</div></div>" +
  '<div class="rwrap"><div class="rhead"><b>What it cannot replace</b>' +
    '<span class="n' + (replacement && replacement.withGaps > 0 ? " warnv" : "") + '">' +
    (replacement
      ? indNum(replacement.withGaps) + " of " + indNum(replacement.pilots) +
        " pilots await a complete replacement"
      : "current replacement needs unavailable") + "</span>" +
    '<span class="right">Shortfalls &rsaquo;</span></div>' +
    '<div class="tray">' + (missing.length
      ? missing.slice(0, 6).map((entry) => trayCell(entry.typeID, entry.typeName,
        '<b class="warnv">' + indNum(entry.quantity) + "</b> short &middot; " +
        indNum(entry.pilots) + " pilots", "short")).join("")
      : '<span class="empty">' + (replacement
        ? "No item deficits are recorded for pilots waiting for replacements."
        : "Current replacement needs are unavailable.") + "</span>") +
    "</div>" +
    (oldestDemand
      ? '<div class="rhead" style="border-top:1px solid var(--line);border-bottom:0">' +
        "<b>Oldest loss awaiting a hull</b>" +
        '<span class="n">' + esc(oldestDemand.shipName || "--") + " &middot; " +
        stageText(oldestDemand.stage) + " &middot; raised " +
        duration(nowServerMs() - oldestDemand.createdAtMs) + " ago</span>" +
        '<span class="right">' + conflictLossesLink(detail.corporationID) + "</span></div>"
      : "") +
    "</div></div>";
}

// The ten-column table the tab opened with, kept -- as the answer to a different
// question. The rail replaced it as the navigation, not as the comparison, and
// clicking a row here still picks it so the two cannot disagree.
function compareView() {
  const rows = industryRailRows();
  const sort = INDUSTRY_SORTS.find((entry) => entry.key === industryRailSort);
  const body = rows.length
    ? rows.map((row) => {
      const replacement = row.replacement;
      const short = replacement ? replacement.withGaps : 0;
      return '<tr class="pick' +
        (row.factionID === industryFactionID ? " on" : "") +
        '" data-faction="' + row.factionID + '"' +
        (!Array.isArray(industryData.factions) ? ' data-corp="' + row.corporationID + '"' : "") + ">" +
        "<td>" + (isFactionIndustry()
          ? entLink("faction", row.factionID, row.factionName)
          : entLink("corp", row.corporationID, row.corporationName)) +
          (row.hqSystemName
            ? ' <span class="indwho">' + esc(row.hqSystemName) +
              (row.hqIsRegistered ? "" : " (nearest owned station)") + "</span>"
            : "") + "</td>" +
        '<td class="num">' + indNum(row.stationCount) + "</td>" +
        '<td class="num">' + stockShort(row.materials.units) + "</td>" +
        '<td class="num">' + stockFillCell(
          row.materials.targetUnits, row.materials.fillPercent) + "</td>" +
        '<td class="num">' + stockShort(row.products.units) + "</td>" +
        '<td class="num">' + stockISK(row.products.valueISK) + "</td>" +
        '<td class="num">' + shortNum(row.gathering.oreUnits) +
          (row.gathering.pendingDeposits > 0
            ? ' <span class="warnv">+' + indNum(row.gathering.pendingDeposits) + "</span>"
            : "") + "</td>" +
        '<td class="num' + (row.activeJobs > 0 ? " okv" : "") + '">' +
          indNum(row.activeJobs) +
          (row.stalledJobs > 0
            ? ' <span class="badv">' + indNum(row.stalledJobs) + " stuck</span>"
            : "") + "</td>" +
        '<td class="num">' + shortNum(row.unitsBuiltLastDay) + "</td>" +
        '<td class="num">' + (replacement
          ? (short > 0
            ? '<span class="warnv">' + indNum(short) + " of " +
              indNum(replacement.pilots) + "</span>"
            : indNum(replacement.pilots) + " covered")
          : '<span class="muted">no pilots</span>') + "</td>" +
        "</tr>";
    }).join("")
    : indEmptyRow(10, industryRailQuery.trim()
      ? "No faction matches that."
      : "No faction industry records are available yet.");
  return '<div class="rwrap"><div class="rhead"><b>The chain by faction</b>' +
    '<span class="n">' + indNum(rows.length) +
    " factions, and clicking one picks it</span>" +
    '<span class="right">sorted by ' + esc(sort ? sort.label.toLowerCase() : "") +
    "</span></div>" +
    '<table class="rtable"><thead><tr><th>Faction / Corporation</th>' +
    '<th class="num">Stations</th><th class="num">Material units</th>' +
    '<th class="num">Supplied</th><th class="num">Product units</th>' +
    '<th class="num">Product value</th><th class="num">Ore in</th>' +
    '<th class="num">Building</th><th class="num">Built 24h</th>' +
    '<th class="num">Pilots short</th></tr></thead><tbody>' +
    body + "</tbody></table></div>";
}

// ---- requests ---------------------------------------------------------------
//
// Every open request the faction's economy has raised -- hulls and fittings a
// loss needs, materials a Manufacturer station is short of, ore and ice somebody
// has been asked to mine, freight in the air, standing market buy orders -- and
// who, if anyone, has been sent to fill each one. One row per request, capped per
// kind by the projection, with the cap stated rather than hidden.
//
// The assignment is read off records that exist (a freight job heading to that
// station with that item, an industry job making that product, a mining mission
// that claimed the demand). Where the data has no notion of an assignment -- a
// market buy order is filled by whoever sells into it -- the row says so instead
// of naming somebody.

const REQUEST_KIND_ORDER = ["replacement", "production_input", "campaign", "mining",
  "freight", "procurement", "customer"];
const REQUEST_KIND_SHORT = {
  replacement: "Replacements",
  production_input: "Station inputs",
  campaign: "Campaign supply",
  mining: "Mining",
  freight: "Freight",
  procurement: "Buy orders",
  customer: "Built to order",
};
const REQUEST_KIND_NOTE = {
  replacement: "hulls and fittings a loss needs",
  production_input: "materials a Manufacturer station is short of",
  campaign: "supply a campaign asked for",
  mining: "ore, ice and moon material someone was asked to mine",
  freight: "hauls in the air",
  procurement: "standing market buy orders",
  customer: "player buy orders the faction builds for",
};

// What a status or blocker code means, in the words an operator would use. An
// unknown code is printed readably rather than hidden.
const REQUEST_REASONS = {
  AWAITING_PRODUCTION_INPUT_FREIGHT: "waiting for a hauler to bring it",
  PRODUCTION_INPUT_STOCK_EXHAUSTED:
    "no faction stock to haul; it needs mining, refining or a market buy",
  AWAITING_HAULER_DELIVERY: "stock is held elsewhere in the faction; waiting for a hauler",
  AWAITING_INDUSTRY_COMPLETION: "a build is running",
  AWAITING_DEMAND_DRIVEN_INDUSTRY: "waiting for a Manufacturer to start the build",
  NO_ELIGIBLE_PRODUCER: "no station can build it",
  AWAITING_PILOT_ISSUE: "waiting for the pilot to board",
  AWAITING_STOCK_CREDIT: "waiting for faction stock credit",
  NO_COMPLETE_FIT_IN_FACTION: "no complete fit anywhere in the faction",
  NO_LEGAL_ROUTE_TO_STOCK: "no permitted route to a station holding a fit",
  NO_SURPLUS_FIT_IN_FACTION: "no spare fit elsewhere in the faction",
  CAPSULEER_HOME_UNRESOLVED: "the pilot's home station is unknown",
  REPLACEMENT_MANIFEST_UNAVAILABLE: "replacement fit unavailable",
  NO_REPLACEMENT_DEMAND: "no replacement request recorded",
  SUPPLY_AUDIT_UNAVAILABLE: "production and delivery progress unavailable",
  NO_SUPPORTED_SUPPLY_PATH: "no supported supply path",
  FACTION_IMPORT_STOCK_EXHAUSTED: "faction import stock is exhausted",
  MINING_MISSIONS_DISABLED: "mining missions are switched off, so nothing will claim it",
  AWAITING_MISSION_CLAIM: "no mission has claimed it yet",
  MISSION_HAS_NO_FLIGHT: "a mission holds it but no miner is flying it",
  MISSION_RECORD_MISSING: "the mission it names is gone",
  MISSION_COMPLETE: "its mission finished; the demand closes on the next pass",
  MISSION_FAILED: "its mission failed; the demand closes on the next pass",
  NO_SUPPLIED_MINER_AND_ESCORT: "no supplied miner and escort is available",
  NO_ICE_CAPABLE_FLEET: "no ice-capable miner fleet exists to send",
  NO_MINER_AVAILABLE: "no idle miner is free to send",
  NO_DOCKED_MINER: "no empty miner wing is docked and free",
  MINER_FINISHING_HOME_TRIP: "a home-belt wing will take this order after unloading at its next stop",
  MINER_NEXT_STOP_SEARCH_PENDING: "looking for a home-belt wing to take this order at its next stop",
  NO_UNCLAIMED_HOME_DUTY_MINER: "no unclaimed home-belt wing can take this order",
  DEDICATED_PIRATE_MINER: "dedicated pirate wings wait for pirate trips",
  MINER_RESERVED_FOR_NEXT_STOP: "the wing is booked for another order at its next stop",
  MINER_ALREADY_CLAIMED: "the wing already belongs to another trip or order",
  MINER_HOLD_NOT_EMPTY: "the wing still has cargo to unload",
  MINING_ORDER_ROUTE_MISSING: "the order has no mining route",
  NO_ROUTE_TO_DUTY_SYSTEM: "no permitted route reaches the requested mining system",
  MINER_DESTINATION_CORPORATION_MISMATCH: "the requesting corporation cannot use the delivery dock",
  MINER_ROUTE_ASSIGNMENT_REFUSED: "the travel owner refused the relocation route",
  ICE_KIT_NOT_IN_STOCK: "the wing's ice equipment is missing at its home dock",
  NO_ICE_HARVESTING_CAPABILITY: "the wing has no usable ice fit; Venture wings cannot harvest ice",
  NO_REACHABLE_PERMITTED_ICE_FIELD: "no ice field for this product can be reached on a permitted route",
  NO_FLIGHT_ASSIGNED: "no flight is assigned",
  NO_ASSIGNMENT_RECORDED: "nothing in the data claims it",
  MARKET_ORDER_FILLED_BY_ANY_SELLER: "a market buy order: any seller can fill it",
};

function requestReason(code) {
  if (!code) return "";
  return REQUEST_REASONS[code] || String(code).toLowerCase().replace(/_/g, " ");
}

function requestStatusText(status) {
  return String(status || "").replace(/_/g, " ");
}

function requestBlock(detail) {
  return detail && detail.requests && Array.isArray(detail.requests.rows)
    ? detail.requests
    : null;
}

function requestAge(block, row) {
  if (row.ageMs === null || row.ageMs === undefined) return "--";
  const sinceSelection = block.nowMs ? Math.max(0, nowServerMs() - block.nowMs) : 0;
  return duration(row.ageMs + sinceSelection);
}

function requestPlace(name, systemName, id, fallback) {
  if (!name && !id && !systemName) return '<span class="muted">' + esc(fallback) + "</span>";
  const label = name || (id ? "station " + id : "");
  return (label ? '<span class="fac" title="' + esc(label) + '">' + esc(label) + "</span>" : "") +
    (systemName ? ' <span class="indwho">' + esc(systemName) + "</span>" : "");
}

function requestCrewText(item) {
  if (!item.flightID) return '<span class="muted">no flight yet</span>';
  if (item.crewState === "flight_gone") {
    return '<span class="muted">flight ' + esc(item.flightID) + " has stood down</span>";
  }
  if (item.crewState === "not_joined_cap") {
    return '<span class="muted">flight ' + esc(item.flightID) + " (crew not read; list limit)</span>";
  }
  const crew = item.crew;
  if (!crew) return '<span class="muted">flight ' + esc(item.flightID) + "</span>";
  const names = (crew.pilots || []).map((pilot) => pilot.name);
  return esc(crew.family || "flight") + " " + esc(item.flightID) +
    ": <b>" + esc(names.join(", ") || "no pilots named") + "</b>" +
    (crew.crewSize > names.length
      ? ' <span class="indwho">+' + (crew.crewSize - names.length) + " more</span>"
      : "") +
    (crew.corporationName ? ' <span class="indwho">' + esc(crew.corporationName) + "</span>" : "");
}

function requestAssignmentItem(item) {
  if (item.kind === "freight_job") {
    return "haul " + esc(item.jobID) + ' <span class="indwho">' + esc(requestStatusText(item.status)) +
      (item.sourceStationName ? ", from " + esc(item.sourceStationName) : "") + "</span> " +
      requestCrewText(item);
  }
  if (item.kind === "industry_job") {
    return "build " + esc(item.jobID) +
      (item.stationName ? ' <span class="indwho">at ' + esc(item.stationName) + "</span>" : "") +
      " by <b>" + esc(item.pilotName || "an unnamed Manufacturer") + "</b>" +
      (item.endsAtMs ? ' <span class="indwho">done in ' +
        duration(Math.max(0, item.endsAtMs - nowServerMs())) + "</span>" : "");
  }
  if (item.kind === "mining_mission") {
    const detailText = item.missionState === "found"
      ? esc(item.phase || "phase unknown") +
        (item.missionSystemName ? ", in " + esc(item.missionSystemName) : "")
      : item.missionState === "record_missing"
        ? "record is gone"
        : "record not read";
    return "mission " + esc(item.missionID) + ' <span class="indwho">' + detailText + "</span> " +
      (item.missionState === "found" ? requestCrewText(item) : "");
  }
  if (item.kind === "mining_demand") {
    // Raised for this input, and nobody has picked it up: context, not a carrier.
    return "mining demand " + esc(item.demandID) + ' <span class="indwho">' +
      esc(item.oreTypeName || "ore") + ", " + esc(requestReason(item.reason)) + "</span>";
  }
  return esc(item.kind || "assigned");
}

function requestAssignmentCell(row) {
  const assignment = row.assignment || {};
  // #330: a completed order says what it delivered, which a hold-filling wing can take past the order.
  if (assignment.state === "finished") {
    return '<span class="okv">finished</span> <span class="indwho">delivered ' + indNum(row.deliveredQuantity) +
      " of " + indNum(row.requestedQuantity) + "</span>" + (assignment.items || []).map((item) =>
      '<div class="indwho reqitem">' + requestAssignmentItem(item) + "</div>").join("");
  }
  if (assignment.state === "not_assigned_by_design") {
    return '<span class="muted">not assigned by design</span> ' +
      '<span class="indwho">' + esc(requestReason(assignment.reason)) +
      (row.requestedQuantity
        ? "; " + indNum(row.deliveredQuantity) + " of " + indNum(row.requestedQuantity) + " filled"
        : "") + "</span>";
  }
  const items = (assignment.items || []).map((item) =>
    '<div class="indwho reqitem">' + requestAssignmentItem(item) + "</div>").join("");
  const extra = assignment.count > (assignment.items || []).length
    ? '<div class="indwho">+' + (assignment.count - assignment.items.length) + " more</div>"
    : "";
  if (assignment.state === "unassigned") {
    return '<span class="warnv">unassigned</span> <span class="indwho">' +
      esc(requestReason(assignment.reason)) + "</span>" + items + extra;
  }
  return '<span class="okv">assigned</span>' + items + extra;
}

function requestStatusCell(row) {
  const blocked = /^blocked/.test(String(row.status || ""));
  return '<span class="' + (blocked ? "badv" : "") + '">' + esc(requestStatusText(row.status)) + "</span>" +
    (row.blocker && row.assignment && row.assignment.reason !== row.blocker
      ? ' <span class="indwho">' + esc(requestReason(row.blocker)) + "</span>"
      : "");
}

function requestItemCell(row) {
  const sub = row.outputTypeName
    ? "for " + esc(row.outputTypeName)
    : row.forMineralTypeName
      ? "for " + esc(row.forMineralTypeName)
      : row.shipName && row.requirementKind !== "hull" ? "for " + esc(row.shipName) : "";
  return itemCell(row.typeID, requestItemName(row),
    (KIND_TAG[row.kind] ? esc(KIND_TAG[row.kind]) : "") + (row.requestClass && row.kind === "production_input"
      ? " &middot; " + esc(row.requestClass) : "") + (sub ? " &middot; " + sub : ""));
}
// #330: an order for a rare grade that fell back to the plain grade names both,
// "Brimful Zeolites, mining Zeolites"; typeName is the grade really mined.
function requestItemName(row) {
  const from = row.gradeFallback && row.gradeFallback.fromTypeName;
  return from && from !== row.typeName ? from + ", mining " + (row.typeName || "plain grade") : row.typeName;
}
const KIND_TAG = {
  replacement: "replacement", production_input: "input", campaign: "campaign",
  mining: "mining", freight: "freight", procurement: "buy order", customer: "built to order",
};

function requestQuantityCell(row) {
  return "<b>" + indNum(row.remainingQuantity) + "</b> left" +
    '<span class="indwho"> ' + indNum(row.deliveredQuantity) + " / " +
    indNum(row.requestedQuantity) + "</span>" + requestDeliveryText(row);
}

// #297: a filled mining request closes and the next opens under the same key,
// so its own count restarts at 0. What actually landed for the same ore and
// station is said beside it, from the server's join over mission deliveries.
function requestDeliveryText(row) {
  const last = row.lastDelivery;
  if (!last || !last.atMs) return "";
  const at = new Date(last.atMs - clockSkewMs);
  const recent = row.recentDeliveries || {};
  return '<div class="indwho reqdeliv">last delivered ' + indNum(last.units) + " at " +
    String(at.getHours()).padStart(2, "0") + ":" + String(at.getMinutes()).padStart(2, "0") +
    " (" + countdown(nowServerMs() - last.atMs, true) + " ago)" +
    (recent.count ? " &middot; " + indNum(recent.count) + " deliver" + (recent.count === 1 ? "y" : "ies") +
      ", " + indNum(recent.units) + " units in 24 h" : "") + "</div>";
}

function filterRequests(rows) {
  const text = requestFilter.text.trim().toLowerCase();
  return rows.filter((row) => {
    if (requestFilter.kind !== "all" && row.kind !== requestFilter.kind) return false;
    const state = row.assignment && row.assignment.state;
    if (requestFilter.assign === "unassigned" && state !== "unassigned") return false;
    if (requestFilter.assign === "assigned" && state !== "assigned") return false;
    if (requestFilter.assign === "design" && state !== "not_assigned_by_design") return false;
    if (!text) return true;
    const pilots = ((row.assignment && row.assignment.items) || []).flatMap((item) => [
      item.pilotName, item.jobID, item.missionID, item.flightID,
      ...((item.crew && item.crew.pilots) || []).map((pilot) => pilot.name),
    ]);
    return [row.typeName, row.gradeFallback && row.gradeFallback.fromTypeName, row.outputTypeName, row.forMineralTypeName, row.corporationName,
      row.sourceStationName, row.destinationStationName, row.sourceSystemName,
      row.destinationSystemName, row.status, row.blocker, row.requestID, ...pilots]
      .some((field) => String(field || "").toLowerCase().includes(text));
  });
}

function requestsBar(block) {
  const select = (id, label, options, value) =>
    '<select id="' + id + '" class="sel" aria-label="' + esc(label) + '">' +
    options.map((option) => '<option value="' + esc(option.value) + '"' +
      (String(option.value) === String(value) ? " selected" : "") + ">" +
      esc(option.label) + "</option>").join("") + "</select>";
  return '<span class="gear" title="Filters apply to the rows listed below">&#9881;</span>' +
    select("reqkind", "Kind", [
      { value: "all", label: "All kinds (" + indNum(block.total) + ")" },
      ...REQUEST_KIND_ORDER.map((kind) => ({
        value: kind,
        label: REQUEST_KIND_SHORT[kind] + " (" + indNum((block.kinds[kind] || {}).total || 0) + ")",
      })),
    ], requestFilter.kind) +
    select("reqassign", "Assignment", [
      { value: "all", label: "Any assignment" },
      { value: "unassigned", label: "Unassigned only" },
      { value: "assigned", label: "Assigned only" },
      { value: "design", label: "Not assigned by design" },
    ], requestFilter.assign) +
    '<span class="filter"><input type="search" id="reqq" value="' + esc(requestFilter.text) +
    '" placeholder="Filter" autocomplete="off" spellcheck="false" ' +
    'aria-label="Filter the requests"></span>';
}

function requestsStrip(block) {
  return '<div class="minitot">' + REQUEST_KIND_ORDER.map((kind) => {
    const info = block.kinds[kind] || {};
    if (info.state === "unavailable") {
      return tile(REQUEST_KIND_SHORT[kind], "--", esc(info.reason || "unavailable"), "warnv");
    }
    const parts = [];
    if (info.unassigned > 0) parts.push(indNum(info.unassigned) + " unassigned");
    if (info.blocked > 0) parts.push(indNum(info.blocked) + " blocked");
    if (info.more > 0) parts.push(indNum(info.more) + " more not listed");
    if (info.state === "partial") parts.push(esc(info.reason || "partial"));
    return tile(REQUEST_KIND_SHORT[kind], indNum(info.total),
      parts.length ? parts.join(" &middot; ") : esc(REQUEST_KIND_NOTE[kind]),
      info.unassigned > 0 || info.blocked > 0 ? "warnv" : "");
  }).join("") + "</div>";
}

function requestsNotes(block) {
  const notes = [];
  const unattributed = Object.entries(block.unattributedByKind || {})
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => indNum(count) + " " + (REQUEST_KIND_SHORT[kind] || kind).toLowerCase());
  if (unattributed.length) {
    notes.push(unattributed.join(", ") + " belong to corporations outside the nine factions, " +
      "so no faction lists them.");
  }
  if (block.satisfiedInputsHidden > 0) {
    notes.push(indNum(block.satisfiedInputsHidden) +
      " input lines are already covered at their station and are not open requests.");
  }
  if (block.joinError) notes.push("Some names could not be joined: " + esc(block.joinError));
  notes.push("Each kind lists at most " + indNum(block.limitPerKind) + " rows, blocked and " +
    "unassigned first, then oldest first. Filters apply to the rows listed.");
  if (industryData && industryData.source === "snapshot") {
    notes.push("Read from the game store: assignments are the records that were persisted, " +
      "and stock-class station inputs need the running server.");
  }
  return '<div class="note">' + notes.join(" ") + "</div>";
}

const REQUESTS_SKELETON = '<div class="lossview"><div id="reqstrip"></div>' +
  '<div class="rwrap"><div class="evebar" id="reqbar"></div><div id="reqtable"></div></div>' +
  '<div id="reqnotes"></div></div>';

function requestsView(detail) {
  const block = requestBlock(detail);
  if (!block) {
    return '<div class="empty">' + (industryData && industryData.source === "snapshot"
      ? "This snapshot's projection has no request list."
      : "This bridge predates the request list -- restart the server to get it.") + "</div>";
  }
  return REQUESTS_SKELETON;
}

function pirateSupplyNotes(detail, block) {
  if (![500010, 500011, 500012, 500019, 500020].includes(Number(detail.factionID || industryFactionID))) return "";
  const supply = block.pirateSupply;
  if (!supply || !supply.available) return '<p class="muted">Autonomous pirate mining is not recorded in this capture.</p>';
  const reasons = {
    MISSING_SUPPLIED_CREW: "missing supplied crew", MISSING_ESCORT: "missing escort",
    NO_ADMITTED_SITE: "no admitted site", NO_LEGAL_PATH: "no legal path",
    SITE_OCCUPIED: "site occupied", CAP_REACHED: "trip cap reached (older capture)",
    JOURNEY_ASSIGNMENT_REFUSED: "journey assignment refused",
  };
  const purpose = mode => mode === "proactive" ? "Proactive reserve" : "Factory supply";
  const attempts = supply.attempts.length ? supply.attempts.map(row =>
    '<p>' + purpose(row.mode) + ': ' +
    (row.launched ? indNum(row.launched) + ' launched; ' : '') +
    esc(row.blockers.map(code => reasons[code] || requestReason(code)).join(', ') || 'no blocker') +
    ' <span class="muted">' + duration(nowServerMs() - row.atMs) + ' ago</span></p>').join('')
    : '<p class="muted">No supply attempt recorded yet.</p>';
  const rows = supply.rows.map(row => '<tr><td>' + purpose(row.mode) + '</td><td>' +
    itemCell(row.typeID, row.typeName) + '</td><td>' +
    esc(row.assignment.items.map(item => requestCrewText(item) || item.flightID).join('; ') || row.flightID) + '</td><td>' +
    esc(row.sourceSystemName || ('System ' + row.sourceSystemID)) +
    (row.jumps !== undefined ? '<br><span class="muted">' + indNum(row.jumps) + ' jumps; mine ' + duration(row.workDurationMs) + '</span>' : '') + '</td><td>' +
    esc(requestStatusText(row.status)) +
    (row.status === 'rendezvous' ? '<br><span class="muted">Meet at ' + esc(row.rendezvousStationName || ('Station ' + row.rendezvousStationID)) + '</span>' : '') + '</td><td class="num">' +
    indNum(row.requestedQuantity) + ' requested</td></tr>').join('');
  const deposits = (supply.deposits || []).map(row => '<tr><td>' + itemCell(row.typeID, row.typeName) +
    '</td><td>' + esc(row.systemName || ('System ' + row.systemID)) + '</td><td class="num">' +
    indNum(row.remainingVolumeM3) + ' / ' + indNum(row.originalVolumeM3) + ' m³</td><td>' +
    (row.status === 'renewing' ? 'renews in ' + duration(row.renewInMs)
      : row.status === 'unavailable' ? 'Site unavailable' : 'Available') + '</td></tr>').join('');
  return '<div class="rwrap"><div class="rhead"><b>Autonomous pirate mining</b>' +
    '<span class="n">' + indNum(supply.total) + ' active trips; ' +
    (supply.wingLimit || supply.globalWingLimit ? 'older capture with trip caps; ' : 'no trip caps; ') +
    indNum(supply.activeWings || 0) + ' wings active worldwide; dispatch capture ' +
    duration(nowServerMs() - supply.recordedAtMs) + ' old' +
    (supply.more ? '; ' + indNum(supply.more) + ' more not listed' : '') +
    (supply.partial ? '; corporation coverage is partial' : '') + '</span></div>' +
    '<p class="muted">Latest faction attempts:</p>' + attempts +
    '<table class="rtable"><thead><tr><th>Purpose</th><th>Ore</th><th>Fleet</th>' +
    '<th>Site</th><th>Status</th><th class="num">Quantity</th></tr></thead><tbody>' +
    (rows || indEmptyRow(6, 'No autonomous supply trip is active in this capture.')) + '</tbody></table>' +
    (deposits ? '<p><b>Backup home deposits</b> <span class="muted">Finite ore; renews 24 real hours after depletion.</span></p>' +
      '<table class="rtable"><thead><tr><th>Ore</th><th>System</th><th class="num">Remaining</th><th>Status</th></tr></thead><tbody>' + deposits + '</tbody></table>' : '') + '</div>';
}

const PLANETARY_REASONS = {
  PI_OPERATOR_TRAVEL_SLOTS_EXHAUSTED: "no courier slot is free to staff an operator",
  PI_OPERATOR_MISSING: "the operator's flight is gone",
  PI_OPERATOR_RETIRING: "the operator is retiring",
  PI_OPERATOR_TASK_HOLD: "the operator is on a one-hour task hold",
  PI_OPERATOR_RECOVERING: "the operator's pilot is respawning",
  PI_OPERATOR_UNSTAFFED: "no operator is working it",
  PI_NO_TERRITORY: "the faction has no operating territory",
  PI_NO_ELIGIBLE_PLANET: "no planet with a pickup station is in reach",
  PI_NO_PRODUCT_NEEDED: "nothing needs planetary goods",
  PI_PLANET_TYPE_MISSING: "no planet in reach has the right resources",
  PI_LANES_EXHAUSTED: "every planet lane is already busy",
  PI_LANE_FULL: "full; waiting for a hauler",
  PI_LANE_RETIRED: "retired; holding goods for a hauler",
};

function planetaryReason(code) {
  return PLANETARY_REASONS[code] || requestReason(code);
}

function planetaryOperatorNotes(block) {
  const pi = block.planetaryOperators;
  if (!pi) return "";
  if (!pi.available) return '<p class="muted">Planetary operators: ' + esc(pi.reason || "not recorded") + "</p>";
  const operators = pi.operators.length ? pi.operators.map(row =>
    "<p>" + esc(row.operatorKey) + " " + (row.staffed ? '<span class="okv">working</span>'
      : '<span class="badv">' + esc(planetaryReason(row.blocker)) + "</span>") +
    ' <span class="muted">' + indNum(row.planets) + " planets</span></p>").join("")
    : '<p class="muted">' + (pi.plannedAtMs ? "No operator is designated." : "Not planned since the server started.") + "</p>";
  const lanes = pi.planets.flatMap(planet => planet.lanes.map(lane => "<tr><td>" +
    esc(planet.planetName || ("Planet " + planet.planetID)) + '<br><span class="muted">' +
    esc(planet.planetTypeName || "") + (planet.outsideTerritory ? "; outside territory" : planet.corridor ? "; lowsec corridor" : "") + "</span></td><td>" +
    esc(planet.berthName || ("Station " + planet.berthStationID)) + "</td><td>" +
    itemCell(lane.typeID, lane.typeName) + '</td><td class="num">' + indNum(lane.available) + " / " + indNum(lane.capUnits) +
    '</td><td class="num">' + indNum(lane.produced) + '</td><td class="num">' + indNum(lane.picked) + "</td><td>" +
    (lane.lastBlocker ? '<span class="warnv">' + esc(planetaryReason(lane.lastBlocker)) + "</span>"
      : lane.staffed ? "producing" : esc(planetaryReason("PI_OPERATOR_UNSTAFFED"))) + "</td></tr>")).join("");
  const gaps = pi.blocked.map(row => esc(row.name) + " (" + esc(planetaryReason(row.blocker)) + ")").join(", ");
  return '<div class="rwrap"><div class="rhead"><b>Planetary operators</b><span class="n">' +
    indNum(pi.operators.length) + " of " + indNum(pi.requested || 0) + " operators; " +
    indNum(pi.totals.lanes) + " lanes; " + indNum(pi.totals.available) + " units on planets" +
    (pi.recordedAtMs ? "; last pass " + duration(nowServerMs() - pi.recordedAtMs) + " ago" : "") +
    (pi.more ? "; " + indNum(pi.more) + " more planets not listed" : "") + "</span></div>" +
    (pi.blocker ? '<p class="badv">' + esc(planetaryReason(pi.blocker)) + "</p>" : "") + operators +
    '<table class="rtable"><thead><tr><th>Planet</th><th>Pickup station</th><th>Product</th>' +
    '<th class="num">On planet / cap</th><th class="num">Made</th><th class="num">Collected</th><th>Status</th></tr></thead><tbody>' +
    (lanes || indEmptyRow(7, "No planet lane is assigned.")) + "</tbody></table>" +
    (gaps ? '<p class="muted">Not covered: ' + gaps + "</p>" : "") +
    '<p class="muted">Goods stay on the planet until a faction hauler collects them; ' +
    "a full lane stops producing, and time spent full is not paid back.</p></div>";
}

// Requests under the place they are going, biggest pile first; the order inside
// a pile is the projection's own.
function requestGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = String(row.destinationStationID || row.destinationStationName || row.destinationSystemName || "");
    if (!groups.has(key)) groups.set(key, { key, rows: [], unassigned: 0 });
    const group = groups.get(key);
    group.rows.push(row);
    if (row.assignment && row.assignment.state === "unassigned") group.unassigned += 1;
  }
  return [...groups.values()].sort((left, right) =>
    right.unassigned - left.unassigned || right.rows.length - left.rows.length);
}

function renderRequests(detail) {
  const block = requestBlock(detail);
  if (!block) return;
  const rerender = () => renderIndustryView();
  const rows = filterRequests(block.rows);
  const finished = filterRequests(Array.isArray(block.finished) ? block.finished : []);
  const requestLine = (row, toCell) =>
        "<tr><td>" + requestItemCell(row) + "</td>" +
        '<td class="num">' + requestQuantityCell(row) + "</td>" +
        "<td>" + requestPlace(row.sourceStationName, row.sourceSystemName,
          row.sourceStationID, row.kind === "mining" ? "system not chosen yet" : "--") + "</td>" +
        '<td class="muted">' + toCell + "</td>" +
        "<td>" + esc(row.corporationName || (row.corporationID ? "Corporation " + row.corporationID : "--")) + "</td>" +
        "<td>" + requestStatusCell(row) + "</td>" +
        '<td class="num">' + requestAge(block, row) + "</td>" +
        "<td>" + requestAssignmentCell(row) + "</td></tr>";
  // #330: completed mining orders stay listed under the open ones for a day; no count includes them.
  const finishedRows = finished.length
    ? '<tr class="econgroup"><td colspan="8">Finished in the last ' +
      indNum(Math.round((block.finishedWindowMs || 86_400_000) / 3_600_000)) + ' h<span class="n">' +
      indNum(finished.length) + " order" + (finished.length === 1 ? "" : "s") + "</span></td></tr>" +
      finished.map((row) => requestLine(row, requestPlace(row.destinationStationName,
        row.destinationSystemName, row.destinationStationID, "--"))).join("")
    : "";
  paint(el("reqstrip"), requestsStrip(block), rerender);
  paint(el("reqbar"), requestsBar(block), rerender);
  paint(el("reqtable"),
    '<table class="rtable dense"><thead><tr><th>Request</th><th class="num">Quantity</th>' +
    "<th>From</th><th>To</th><th>Requested by</th><th>Status</th>" +
    '<th class="num">Age</th><th>Assignment</th></tr></thead><tbody>' +
    (rows.length
      ? requestGroups(rows).map((group) =>
        // The destination is said once, over the requests going there, with how
        // many of them nobody is carrying.
        '<tr class="econgroup"><td colspan="8">' +
          requestPlace(group.rows[0].destinationStationName, group.rows[0].destinationSystemName,
            group.rows[0].destinationStationID, "No destination yet") +
          '<span class="n">' + indNum(group.rows.length) + " request" + (group.rows.length === 1 ? "" : "s") +
          (group.unassigned > 0
            ? ' &middot; <span class="warnv">' + indNum(group.unassigned) + " with nobody carrying it</span>"
            : "") + "</span></td></tr>" +
        group.rows.map((row) => requestLine(row, group.key ? "&uarr; as above" : "--")).join("")).join("")
      : indEmptyRow(8, block.rows.length
        ? "No request matches that."
        : "This " + industryScope() + " has no open request.")) + finishedRows +
    "</tbody></table>", rerender);
  paint(el("reqnotes"), requestsNotes(block) + pirateSupplyNotes(detail, block) + planetaryOperatorNotes(block), rerender);
}

// ---- the Market view (faction-market Phase 0, read-only) --------------------
//
// Its own read, `api/market`, because the answer is not part of the industry
// detail: the server walks every economy station x good to build it, so it
// keeps it a minute and this view asks at most once a minute, only while it is
// open. The world figures (stations with stock, empty shelves, price spread)
// are the whole cluster; the station list and the busiest-station row are the
// picked faction's. One station's goods arrive on a click.
const MARKET_POLL_MS = 60_000;
let marketData = null;
let marketKey = "";
let marketReadAtMs = 0;
let marketProblem = "";
let marketStationID = 0;
let marketStation = null;

async function readMarket(parameters) {
  const response = await fetch("api/market?" + parameters.toString(), { cache: "no-store" });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

export async function pollMarket(force = false) {
  const key = String(industryFactionID);
  if (!force && key === marketKey && marketData && Date.now() - marketReadAtMs < MARKET_POLL_MS) return;
  const parameters = new URLSearchParams();
  if (industryFactionID) parameters.set("factionID", industryFactionID);
  try {
    const next = await readMarket(parameters);
    if (key !== String(industryFactionID)) return;
    if (next && next.online === false) {
      marketProblem = next.error || "The server is not reachable.";
    } else {
      marketData = next;
      marketProblem = "";
      if (key !== marketKey) { marketStationID = 0; marketStation = null; }
      marketKey = key;
      marketReadAtMs = Date.now();
    }
  } catch (error) {
    marketProblem = "Cannot reach the panel server: " + error.message + ".";
  }
  if (industryView === "market") renderIndustryView();
}

async function pickMarketStation(stationID) {
  marketStationID = stationID;
  marketStation = null;
  renderIndustryView();
  if (!stationID) return;
  const parameters = new URLSearchParams();
  parameters.set("stationID", stationID);
  try {
    const next = await readMarket(parameters);
    if (marketStationID !== stationID) return;
    marketStation = next && next.online !== false
      ? next
      : { running: false, reason: (next && next.error) || "The server is not reachable." };
  } catch (error) {
    marketStation = { running: false, reason: "Cannot reach the panel server: " + error.message + "." };
  }
  if (industryView === "market") renderIndustryView();
}

function marketClock(ms) {
  const at = new Date(Number(ms) - clockSkewMs);
  return String(at.getHours()).padStart(2, "0") + ":" + String(at.getMinutes()).padStart(2, "0");
}

function marketPrice(value) {
  return value == null ? '<span class="muted">&mdash;</span>' : iskShort(value) + " ISK";
}

// 1.2 reads "20% above"; the snapshot's ratios are never shown raw.
function marketVsAnchor(ratio) {
  if (ratio == null) return '<span class="muted">no reference</span>';
  const percent = Math.round((Number(ratio) - 1) * 100);
  if (percent === 0) return "at reference";
  return Math.abs(percent) + "% " + (percent > 0 ? "above" : "below");
}

function marketShare(value) {
  return value == null ? "--" : Math.round(Number(value) * 100) + "%";
}

function marketSourceNotes(sources) {
  const notes = Object.entries(sources || {})
    .filter(([, source]) => source && source.state !== "available")
    .map(([name, source]) => (name === "publicStock" ? "Public market stock" : "Faction stock") +
      " unavailable: " + esc(source.reason || "no reason given") + " (counted as missing, not as empty).");
  return notes.length ? '<div class="econsub warnv">' + notes.join("<br>") + "</div>" : "";
}

function marketBusiest(label, row) {
  if (!row) return "<tr><td>" + esc(label) + '</td><td colspan="4" class="muted">no record</td></tr>';
  if (!row.tradeValueISK) {
    return "<tr><td>" + esc(label) + '</td><td colspan="4" class="muted">no recorded trades in the window' +
      " (not proof that nothing traded)</td></tr>";
  }
  return "<tr><td>" + esc(label) + '</td><td class="num">' + iskShort(row.tradeValueISK) + " ISK</td>" +
    '<td class="num">' + marketShare(row.busiestShare) + "</td>" +
    '<td class="num">' + marketShare(row.topThreeShare) + "</td><td>" +
    (row.topStations || []).map((station) => esc(station.name) + " " + marketShare(station.share)).join(" &middot; ") +
    "</td></tr>";
}

function marketStationRows(answer) {
  if (!answer) return '<div class="empty">Reading this station&#39;s goods...</div>';
  if (!answer.running || !answer.station) {
    return '<div class="empty">' + esc(answer.reason || "This station has no market answer.") + "</div>";
  }
  const station = answer.station;
  const rows = station.rows || [];
  return marketSourceNotes(answer.sources) +
    '<div class="rhead"><b>' + esc(station.name) + "</b>" +
    '<span class="n">' + indNum(station.rowsConsidered) + " targeted goods" +
    (station.rowsTruncated ? ", first " + indNum(rows.length) + " shown" : "") +
    " &middot; read " + marketClock(answer.serverTime - (answer.ageMs || 0)) + "</span></div>" +
    '<table class="rtable"><thead><tr><th>Item</th><th class="num">Stock</th><th class="num">Target</th>' +
    '<th class="num">Public / faction</th><th class="num">Listed price</th><th>Vs reference</th>' +
    '<th class="num">Faction sell orders</th><th class="num">Faction buy orders</th></tr></thead><tbody>' +
    (rows.length ? rows.map((row) => "<tr" + (row.stockOut ? ' class="mktempty"' : "") + "><td>" +
      itemCell(row.typeID, row.name, row.stockOut ? '<span class="warnv">empty shelf</span>' : "") +
      '</td><td class="num">' + indNum(row.quantity) + '</td><td class="num">' + indNum(row.target) +
      '</td><td class="num">' + indNum(row.publicQuantity) + " / " + indNum(row.factionQuantity) +
      '</td><td class="num">' + marketPrice(row.listedPrice) + "</td><td>" + marketVsAnchor(row.priceVsAnchor) +
      '</td><td class="num">' + (row.asks && row.asks.count
        ? indNum(row.asks.count) + " &middot; " + indNum(row.asks.volumeLeft) + " left from " + marketPrice(row.asks.lowestPrice)
        : '<span class="muted">none</span>') +
      '</td><td class="num">' + (row.bids && row.bids.count
        ? indNum(row.bids.count) + " &middot; " + indNum(row.bids.volumeLeft) + " wanted up to " + marketPrice(row.bids.highestPrice)
        : '<span class="muted">none</span>') + "</td></tr>").join("")
      : '<tr><td colspan="8" class="muted">This station has no targeted goods.</td></tr>') +
    "</tbody></table>";
}

// Phantom (system-funded) buy orders: what is on offer now, what has been paid out against the world
// ceiling, and when the next stations re-roll. Read-only; the service is the only thing that changes them.
// b23 C2: phantom bids follow player/faction prices (always under the best bid and ask in the region).
function phantomFollowLine(follow) {
  if (!follow || !follow.enabled) return "";
  const stateText = follow.state === "running" ? "on" : follow.state === "daemon_too_old"
    ? "stopped: the market daemon is too old" : String(follow.state || "unknown");
  return '<div class="econsub' + (follow.errors || follow.dirtyDropped ? " bad" : "") + '">Price follow (' + esc(stateText) + "): " +
    indNum(follow.rowsCapped) + " bids held under a player or faction price, " + indNum(follow.rowsWithdrawn) +
    " withdrawn until their re-roll, " + indNum(follow.dirty) + " items waiting for a price check" +
    (follow.dirtyDropped ? " (" + indNum(follow.dirtyDropped) + " not queued)" : "") + ". Sales refused while a price moved: " +
    indNum(follow.refusedUpdating) + ". Book reads today: " + indNum(follow.callsToday) +
    (follow.lastCheckAtMs ? ", last " + marketClock(follow.lastCheckAtMs) : "") +
    (follow.errors ? ". Read errors: " + indNum(follow.errors) : "") + ".</div>";
}

function phantomBidsSection(block) {
  if (!block) {
    return '<div class="econsub muted">Phantom buy orders: not running on this server (off, and never used).</div>';
  }
  const budget = block.budget || {};
  const red = block.red || {};
  const stateText = {
    running: "running", off: "off", waiting: "waiting for the starter-seed cleanup",
    daemon_too_old: "stopped: the market daemon is too old", blocked: "stopped: no usable bid list", error: "retrying after an error", unavailable: "unavailable",
  }[block.state] || String(block.state || "unknown");
  const named = (row, key) => esc(row.name || (key + " " + row[key + "ID"]));
  const classes = Object.entries(block.classBudget || {});
  const alerts = [];
  if (red.worldCeiling) alerts.push("The world ceiling is " + Math.round((budget.worldRatio || 0) * 100) + "% used.");
  if (red.onePlayerShare) alerts.push("One player has earned over " + Math.round(((budget.topPlayer || {}).share || 0) * 100) + "% of today's payout.");
  if (red.serviceStoppedWithRows) alerts.push("The service is stopped but phantom bids are still on sale.");
  if (block.worldHalted) alerts.push("The world ceiling was reached: every phantom bid is held until UTC midnight.");
  if ((block.killSwitch || {}).engaged) alerts.push("Kill switch engaged: every phantom bid is held.");
  return '<div class="rwrap"><div class="rhead"><b>Phantom buy orders</b><span class="n">' + esc(stateText) +
    (block.reason ? " &middot; " + esc(block.reason) : "") + "</span></div>" +
    (alerts.length ? '<div class="errbox">' + alerts.map(esc).join("<br>") + "</div>" : "") +
    '<div class="minitot">' + [
      tile("Stations with bids", indNum(block.activeStations),
        "in " + indNum(block.activeSystems) + " systems right now, of " + indNum(block.stationsTracked) + " tracked"),
      tile("Bid rows on sale", indNum(block.rowsLive), "system-funded standing buy orders"),
      tile("Paid out today", iskShort(budget.worldPaidIsk) + " ISK",
        "of " + iskShort(budget.worldCapIsk) + " ISK world ceiling (" + Math.round((budget.worldRatio || 0) * 100) + "%)",
        red.worldCeiling ? "bad" : ""),
      tile("Top player today", budget.topPlayer ? Math.round(budget.topPlayer.share * 100) + "%" : "--",
        budget.topPlayer ? iskShort(budget.topPlayer.paidIsk) + " ISK of " + indNum(budget.distinctPlayers) + " sellers" : "no sales yet",
        red.onePlayerShare ? "bad" : ""),
      tile("Rare loot paid today", iskShort(budget.rarePaidIsk) + " ISK",
        "of " + iskShort(budget.rareCapIsk) + " ISK rare cap, inside the world ceiling"),
      tile("Left out, no price", indNum(block.skippedUnpriced), "items with no price reference are not bought" +
        ((block.universe || {}).estimated ? "; " + indNum(block.universe.estimated) + " more are priced by a group-median estimate" : "")),
    ].join("") + "</div>" + phantomFollowLine(block.follow) +
    '<table class="rtable"><thead><tr><th>Next re-rolls</th><th class="num">At</th></tr></thead><tbody>' +
    ((block.nextRolls || []).length ? block.nextRolls.map((row) => "<tr><td>" + named(row, "station") +
      '</td><td class="num">' + marketClock(row.atMs) + "</td></tr>").join("")
      : '<tr><td colspan="2" class="muted">No roll is scheduled.</td></tr>') + "</tbody></table>" +
    '<table class="rtable"><thead><tr><th>Station class</th><th class="num">With bids</th>' +
    '<th class="num">Budget this cycle</th><th class="num">Spent</th></tr></thead><tbody>' +
    (classes.length ? classes.map(([name, row]) => "<tr><td>" + esc(name) + '</td><td class="num">' + indNum(row.active) +
      " of " + indNum(row.stations) + '</td><td class="num">' + iskShort(row.budgetIsk) + ' ISK</td><td class="num">' +
      iskShort(row.spentIsk) + " ISK</td></tr>").join("") : '<tr><td colspan="4" class="muted">No station is tracked yet.</td></tr>') +
    "</tbody></table>" +
    '<div class="econsub muted">Top stations today: ' + ((budget.topStations || []).map((row) => named(row, "station") + " " +
      iskShort(row.paidIsk) + " ISK").join(" &middot; ") || "none") + ". Top items: " +
    ((budget.topItems || []).map((row) => named(row, "type") + " " + iskShort(row.paidIsk) + " ISK").join(" &middot; ") || "none") +
    ". Refused today: " + esc(Object.entries(budget.refused || {}).map(([why, n]) => why.replace(/_/g, " ") + " " + n).join(", ") || "none") +
    ".</div></div>";
}

function marketView() {
  if (!marketData) {
    return '<div class="empty">' + esc(marketProblem || "Reading the market (the first read after a boot takes a few seconds)...") + "</div>";
  }
  if (!marketData.running || !marketData.market) {
    return '<div class="empty">' + esc(marketData.reason || "This server does not report a market yet.") + "</div>";
  }
  const market = marketData.market;
  const summary = market.summary || {};
  const concentration = market.concentration || {};
  const coverage = concentration.coverage || {};
  const factionName = (industryPicked() || {}).name || "this faction";
  const stations = [...(market.stations || [])].sort((a, b) =>
    String(a.name).localeCompare(String(b.name)));
  const items = market.items || [];
  const readAt = marketData.serverTime - (marketData.ageMs || 0);
  return (marketProblem ? '<div class="errbox">' + esc(marketProblem) + "</div>" : "") +
    '<div class="econsub">Whole cluster, read ' + marketClock(readAt) +
    " (refreshed at most once a minute). Read-only: nothing here places orders or moves goods.</div>" +
    marketSourceNotes(marketData.sources) +
    phantomBidsSection(market.phantomBids) +
    '<div class="minitot">' + [
      tile("Stations with stock", indNum(summary.stationsWithStock),
        "of " + indNum(summary.stationsConsidered) + " economy stations"),
      tile("Faction sell orders", indNum(summary.stationsWithFactionAsk), "stations with one open"),
      tile("Faction buy orders", indNum(summary.stationsWithFactionBuyOrder), "stations with one open"),
      tile("Empty shelves", shortNum(summary.stockOutCount),
        "of " + shortNum(summary.rowsConsidered) + " targeted station goods; a new world opens with mineral stock only at the stations that use it",
        summary.stockOutCount ? "warnv" : ""),
    ].join("") + "</div>" +
    '<div class="rwrap"><div class="rhead"><b>Busiest trading stations</b>' +
    '<span class="n">faction-side fills before fees, last ' + indNum((market.limits || {}).windowDays || 30) +
    " days</span></div>" +
    '<table class="rtable"><thead><tr><th>Who</th><th class="num">Traded</th><th class="num">Busiest station</th>' +
    '<th class="num">Top three</th><th>Top stations</th></tr></thead><tbody>' +
    marketBusiest("Whole cluster", concentration.overall) +
    marketBusiest(factionName, concentration.faction) +
    "</tbody></table>" +
    '<div class="econsub muted" title="' + esc(coverage.reason || "") + '">History is incomplete: the server keeps a bounded trade record, not a full ' +
      indNum((market.limits || {}).windowDays || 30) + "-day journal" +
      (coverage.undatedProcurementFillsExcluded
        ? "; " + indNum(coverage.undatedProcurementFillsExcluded) + " undated buy-order fills left out"
        : "") + ".</div></div>" +
    '<div class="rwrap"><div class="rhead"><b>Price spread</b>' +
    '<span class="n">top ' + indNum(items.length) + " goods by targeted value, listed prices across stations</span></div>" +
    '<table class="rtable"><thead><tr><th>Item</th><th class="num">Stations holding</th>' +
    '<th>Cheapest</th><th class="num">Median</th><th>Dearest</th><th class="num">Spread</th></tr></thead><tbody>' +
    (items.length ? items.map((item) => {
      const price = item.listedPrice || {};
      return "<tr><td>" + itemCell(item.typeID, item.name) + '</td><td class="num">' + indNum(item.stationsHolding) +
        (item.stationsWithListedPrice !== item.stationsHolding
          ? ' <span class="sub">' + indNum(item.stationsWithListedPrice) + " listed</span>" : "") +
        "</td><td>" + (item.lowestPricedStation
          ? marketPrice(item.lowestPricedStation.price) + ' <span class="sub">' + esc(item.lowestPricedStation.name) + "</span>"
          : '<span class="muted">not listed anywhere</span>') +
        '</td><td class="num">' + marketPrice(price.median) + "</td><td>" + (item.highestPricedStation
          ? marketPrice(item.highestPricedStation.price) + ' <span class="sub">' + esc(item.highestPricedStation.name) + "</span>"
          : '<span class="muted">--</span>') +
        '</td><td class="num">' + (item.spreadRatio == null ? "--"
          : item.spreadRatio === 1 ? "same price everywhere" : "dearest is " + Number(item.spreadRatio).toFixed(2) + "x cheapest") +
        "</td></tr>";
    }).join("") : '<tr><td colspan="6" class="muted">No goods in the catalog answer.</td></tr>') +
    "</tbody></table></div>" +
    '<div class="rwrap"><div class="rhead"><b>' + esc(factionName) + "'s market stations</b>" +
    '<span class="n">' + indNum(stations.length) + " stations; pick one to see its goods</span></div>" +
    '<table class="rtable"><thead><tr><th>Station</th><th>Region</th><th>Hub</th>' +
    '<th class="num">Security</th><th class="num">Targeted goods</th></tr></thead><tbody>' +
    (stations.length ? stations.map((station) => "<tr" + (station.stationID === marketStationID ? ' class="mktsel"' : "") +
      '><td><button type="button" class="mktpick" data-mktstation="' + station.stationID + '">' + esc(station.name) +
      "</button></td><td>" + esc((station.region || {}).name || "") + "</td><td>" + esc(station.hubTier || "") +
      '</td><td class="num">' + (station.security == null ? "--" : Number(station.security).toFixed(1)) +
      '</td><td class="num">' + indNum(station.rowsConsidered) + "</td></tr>").join("")
      : '<tr><td colspan="5" class="muted">No economy station is listed for ' + esc(factionName) + ".</td></tr>") +
    "</tbody></table></div>" +
    (marketStationID ? '<div class="rwrap">' + marketStationRows(marketStation) + "</div>" : "") +
    '<div class="econsub muted">Complete-fit depth (how many full ship fits a station could sell): not available yet.</div>';
}

const INDUSTRY_VIEW_BODIES = {
  overview: overviewView,
  requests: requestsView,
  gather: gatherView,
  stock: stockView,
  factory: factoryView,
  short: shortView,
  market: marketView,
};

// The two views that paint under a skeleton rather than as one string. Called
// after the view node is painted, so the child nodes exist to paint into.
const INDUSTRY_VIEW_CHILDREN = {
  requests: renderRequests,
  factory: renderFactoryFloor,
};

function renderIndustryView() {
  const node = el("indview");
  if (!industryData || !industryData.running) { node.hidden = true; return; }
  node.hidden = false;
  if (industryView === "compare") {
    paint(node, compareView(), renderIndustryView);
    return;
  }
  const detail = industryDetail();
  if (!detail) {
    // Nothing picked yet, or a pick whose detail is one poll behind. Both are
    // transient and neither is a finding.
    paint(node, '<div class="empty">' +
      (industryCorporationID
        ? "Reading this corporation's chain..."
        : isFactionIndustry()
          ? "Pick a faction on the left, or compare all nine in a table."
          : "Pick a corporation on the left, or compare them all in a table.") +
      "</div>", renderIndustryView);
    return;
  }
  // A corporation that owns no economy station is the normal case for most of
  // the cluster, and it is a different silence from the one above.
  if (detail.known === false) {
    paint(node, '<div class="empty">' + esc(detail.reason ||
      "This corporation owns no economy station, so it holds no stock and runs no jobs.") +
      "</div>", renderIndustryView);
    return;
  }
  paint(node, (INDUSTRY_VIEW_BODIES[industryView] || overviewView)(detail),
    renderIndustryView);
  if (INDUSTRY_VIEW_CHILDREN[industryView]) INDUSTRY_VIEW_CHILDREN[industryView](detail);
}

function sentenceCase(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

// What a snapshot can say about stock. Faction stock is persisted and read in the
// same transaction; public market stock is live-only and never stands in for it.
function snapshotStockNote() {
  if (!isFactionIndustry()) {
    return "station stock is not persisted, so held and target figures are unavailable until the server is up";
  }
  return (["available", "partial"].includes(factionStockState())
    ? "station-local faction stock was captured in the same read transaction"
    : "faction stock is unavailable in this capture; held quantities are blank") +
    "; public market stock is a separate live-only source";
}

// Which half answered, and what it cost. Only drawn for a snapshot read: a live
// answer is the ordinary case and needs no banner.
function industrySourceNote() {
  if (industryData.source !== "snapshot") return "";
  const snapshot = industryData.snapshot || {};
  const age = snapshot.ageMs === null || snapshot.ageMs === undefined
    ? "never written"
    : duration(snapshot.ageMs) + " old";
  const incomplete = snapshot.status && !snapshot.complete
    ? ' &middot; <span class="warnv">write ' + esc(snapshot.status) + "</span>"
    : "";
  return '<div class="where">Game store snapshot, ' +
    (snapshot.stale ? '<span class="warnv">' + esc(age) + "</span>" : esc(age)) +
    incomplete +
    ' &middot; <span class="warnv">' +
      esc(industryData.liveReason || "the server is not answering") + "</span>" +
    " &middot; " + snapshotStockNote() + "</div>";
}

export function renderIndustry() {
  if (!industryData) return;
  if (!industryData.running) {
    const hasFactionRows = Array.isArray(industryData.factions) &&
      industryData.factions.length > 0;
    el("indfoot").hidden = true;
    el("indbody").hidden = !hasFactionRows;
    el("indmessage").innerHTML = '<div class="empty">' +
      esc(industryData.reason || industryData.error ||
        "The server is not answering, and the game store has no economy in it.") + "</div>";
    if (hasFactionRows) {
      renderIndustryRailHead();
      renderIndustryRailList();
      renderIndustryRailFoot();
      for (const id of ["indhead", "indsubnav", "indview"]) el(id).hidden = true;
    }
    return;
  }
  el("indbody").hidden = false;
  el("indmessage").innerHTML = industrySourceNote();
  renderIndustryFoot();
  renderIndustryRailHead();
  renderIndustryRailList();
  renderIndustryRailFoot();
  renderIndustryHead();
  renderIndustrySubnav();
  renderIndustryView();
}

// Picking a faction on the primary rail. Legacy corporation payloads still use
// this path during their one-release compatibility window.
// Answers the read it starts, so a caller that has to wait for the detail can.
// Nothing on the click path awaits it -- a click is not a request to block -- but
// the first read does, which is what lets the tab arrive complete rather than
// one poll behind itself.
function pickIndustryFaction(picked) {
  if (!picked || picked === industryFactionID) return Promise.resolve();
  industryFactionID = picked;
  industryCorporationID = Array.isArray(industryData && industryData.factions) ? 0 : picked;
  // The detail in hand belongs to the faction (and optional corporation drill)
  // selected a moment ago. Drop it while the replacement read is in flight.
  if (industryData) industryData.detail = null;
  // A primary selection opens that faction's overview rather than leaving the
  // comparison table selected.
  if (industryView === "compare") industryView = "overview";
  renderIndustry();
  return frozen ? Promise.resolve() : pollEconomy();
}

function pickIndustryCorporation(picked) {
  const numeric = Number(picked) || 0;
  if (numeric === industryCorporationID) return Promise.resolve();
  industryCorporationID = numeric;
  if (industryData) industryData.detail = null;
  renderIndustry();
  return frozen ? Promise.resolve() : pollEconomy();
}

// The attention strip sits above the body: a chip opens its faction on the view
// that explains it.
el("indfoot").addEventListener("click", (event) => {
  const chip = event.target.closest("button[data-attn-faction]");
  if (!chip) return;
  const factionID = Number(chip.dataset.attnFaction) || 0;
  const view = chip.dataset.attnView || "overview";
  if (factionID === industryFactionID) {
    industryView = view;
    renderIndustry();
    return;
  }
  const picked = pickIndustryFaction(factionID);
  industryView = view;
  renderIndustry();
  return picked;
});

// `toggle` does not bubble, so it is caught on the way down.
el("ws-economy").addEventListener("toggle", (event) => {
  const key = event.target && event.target.dataset && event.target.dataset.keep;
  if (!key) return;
  if (event.target.open) keptOpenDetails.add(key); else keptOpenDetails.delete(key);
}, true);

el("indbody").addEventListener("click", (event) => {
  // A mention inside a pickable row opens the inspector; it is not a pick.
  if (event.target.closest("[data-ent]")) return;
  const losses = event.target.closest("[data-conflict-corp]");
  if (losses) { openConflictLosses(Number(losses.dataset.conflictCorp) || 0); return; }
  const view = event.target.closest("button[data-indview]");
  if (view) {
    industryView = view.dataset.indview;
    // No fetch: the detail arrived whole, and the view decides which part of it
    // is drawn. Market is the exception: its own read, at most once a minute.
    renderIndustry();
    if (industryView === "market" && !frozen) return pollMarket();
    return;
  }
  const marketPick = event.target.closest("button[data-mktstation]");
  if (marketPick) {
    const stationID = Number(marketPick.dataset.mktstation) || 0;
    return pickMarketStation(stationID === marketStationID ? 0 : stationID);
  }
  // The factory floor's inner lists. Same rule: a repaint, never a request.
  const list = event.target.closest("button[data-factab]");
  if (list) {
    factoryTab = list.dataset.factab;
    renderIndustryView();
    return;
  }
  const owner = event.target.closest("button[data-indcorp]");
  if (owner) { pickIndustryCorporation(Number(owner.dataset.indcorp) || 0); return; }
  const rail = event.target.closest("button[data-faction]");
  if (rail) { pickIndustryFaction(Number(rail.dataset.faction) || 0); return; }
  const row = event.target.closest("tr[data-faction]");
  if (row) { pickIndustryFaction(Number(row.dataset.faction) || 0); return; }
  const legacyRail = event.target.closest("button[data-corp]");
  if (legacyRail) { pickIndustryFaction(Number(legacyRail.dataset.corp) || 0); return; }
  const legacyRow = event.target.closest("tr[data-corp]");
  if (legacyRow) pickIndustryFaction(Number(legacyRow.dataset.corp) || 0);
});

// The rail's filter redraws the rows only. Its box lives in a paint node of its
// own for exactly this reason: repainting the head would take the caret with it.
// The filter boxes on the factory floor and the loss log. Each redraws only the
// list under it: the box itself lives in a paint node of its own, so the caret
// is never inside what gets repainted.
const FACTORY_FILTER_FIELDS = {
  facq: "text", facactivity: "activity", fackind: "kind", facjobs: "jobs", facowned: "owned",
};
const REQUEST_FILTER_FIELDS = { reqq: "text", reqkind: "kind", reqassign: "assign" };

function applyFilterField(id, value) {
  if (FACTORY_FILTER_FIELDS[id]) {
    factoryFilter[FACTORY_FILTER_FIELDS[id]] = value;
    return true;
  }
  if (id === "facstation") {
    factoryFilter.station = Number(value) || 0;
    return true;
  }
  if (REQUEST_FILTER_FIELDS[id]) {
    requestFilter[REQUEST_FILTER_FIELDS[id]] = value;
    return true;
  }
  return false;
}

el("indbody").addEventListener("input", (event) => {
  if (event.target.id === "indq") {
    industryRailQuery = event.target.value;
    renderIndustryRailList();
    if (industryView === "compare") renderIndustryView();
    return;
  }
  if (applyFilterField(event.target.id, event.target.value)) renderIndustryView();
});

el("indbody").addEventListener("change", (event) => {
  if (event.target.id === "indsort") {
    industryRailSort = event.target.value;
    renderIndustryRailList();
    if (industryView === "compare") renderIndustryView();
    return;
  }
  if (applyFilterField(event.target.id, event.target.value)) renderIndustryView();
});

// TickGap (b28 run, 18 Nov): one read of `api/industry` costs the game thread about a second (the economy index build plus a
// 21 MB answer), and the bridge's own cache is thrown away whenever any stock or job changes. The periodic poll therefore
// re-reads the same faction at most every 30 s; a click, a filter change or a first read is never held back.
const INDUSTRY_POLL_MS = 30_000;
let industryReadKey = "";

export async function pollEconomy(periodic = false) {
  // The item art, once. It is the fitting tab's own loader and its own cache:
  // one fetch of `api/art` says whether the client shared cache is there, and
  // `thumb()` answers "" for every icon until it is -- so an unbuilt icon cache
  // costs this tab its pictures and nothing else.
  await loadArt();
  const wantedFaction = industryFactionID;
  const wantedCorporation = industryCorporationID;
  if (periodic && industryData && industryData.running === true && industryReadKey === wantedFaction + ":" + wantedCorporation &&
      Date.now() - readAtMs < INDUSTRY_POLL_MS) {
    if (industryView === "market") await pollMarket();   // its own once-a-minute read
    return;
  }
  const parameters = new URLSearchParams();
  if (wantedFaction) parameters.set("factionID", wantedFaction);
  if (wantedCorporation) parameters.set("corporationID", wantedCorporation);
  try {
    const response = await fetch(
      "api/industry" + (parameters.size ? "?" + parameters.toString() : ""),
      { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const next = await response.json();
    // `source` says which half answered: "live" from the bridge, "snapshot" off
    // the game store's rows, "none" when neither could. Only "none" is a reason
    // to hold what is already on screen -- a snapshot is a real answer, just an
    // older one, and blanking a working tab during a restart is the behaviour
    // this route was built to stop.
    const hasUnavailableFactionRows = next && Array.isArray(next.factions) &&
      next.factions.length > 0;
    const answered = next && ((next.source !== "none" && next.online !== false) ||
      hasUnavailableFactionRows);
    if (!answered && industryData) {
      readProblem = ((next && (next.reason || next.error)) || "Neither half answered") + ".";
      renderEconomySource();
      setPulse();
      return;
    }
    if (!answered) {
      industryData = {
        running: false,
        reason: (next && (next.reason || next.error)) || "The server is not reachable.",
      };
    } else {
      // A click that landed while this was in flight already moved the
      // selection on. Taking this response would draw stale faction or
      // corporation detail under the newly highlighted selection.
      if (wantedFaction !== industryFactionID || wantedCorporation !== industryCorporationID) return;
      industryData = next;
      industryReadKey = wantedFaction + ":" + wantedCorporation;
    }
    readAtMs = Date.now();
    readProblem = "";
    markGood(industryData.serverTime);
  } catch (error) {
    readProblem = "Cannot reach the panel server: " + error.message + ".";
    if (!industryData) {
      el("indmessage").innerHTML = '<div class="errbox">' + esc(readProblem) + "</div>";
      renderEconomySource();
      setPulse();
      return;
    }
  }
  renderIndustry();
  renderEconomySource();
  setPulse();
  if (industryView === "market") await pollMarket();
  // The tab lands on the first canonical faction rather than an empty detail
  // column. Once only: re-picking on every poll would fight the click.
  if (!industryAutoPicked && !industryFactionID) {
    const first = Array.isArray(industryData && industryData.factions)
      ? industryData.factions[0]
      : industryFactions()[0];
    if (first) {
      industryAutoPicked = true;
      await pickIndustryFaction(first.factionID);
    }
  }
}
