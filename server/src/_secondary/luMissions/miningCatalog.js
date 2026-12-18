"use strict";

// Mission builder v1 (#565), mining: the committed catalog of LU mining missions, their shells and their
// site templates. Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md 2.6 and 12 B/E.
// Data: ./generated/mining.json (rows; small) and ./generated/mining-sites.json (the 40 stock pocket templates,
// read only when a site is first built), both written by tools/lu-mission-builder/buildMining.js, never by hand.
//
// Registration never depends on a switch: the caller registers `shells` and installs `templateSource` at boot
// whatever the mining switch says, so a mission already offered or accepted keeps resolving (design 12 B).
// A file that cannot be read or parsed gives an empty catalog and one WARN; it never throws.

const fs = require("fs");
const path = require("path");
const { buildTradeShell } = require("./shells");
const { miningContentID } = require("./contentIds");
const { ratEncounters } = require("./miningRats");

const KIND = "mining";
const GENERATED_DIR = path.join(__dirname, "generated");
const MINING_CONTENT_TEMPLATE = "agent.missionTemplatizedContent_BasicMiningMission";
const MIN_LEVEL = 1;
const MAX_LEVEL = 4;
const EXPIRATION_MINUTES = 10080; // as the sample and the stock mining missions: 7 days to finish once accepted
const SITE_SOURCE = "lu_mission_builder";
const CATALOG_FILE = "mining.json";

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// One shell per row: a stock mining mission (kill-mission record with the ore objective), fixed for ever.
function buildMiningShell(row) {
  const shell = {
    ...buildTradeShell({ missionID: row.contentID, title: row.title, lines: row.lines, expirationMinutes: EXPIRATION_MINUTES }),
    contentTemplate: MINING_CONTENT_TEMPLATE,
    missionKind: "mining",
    missionTemplateID: row.templateID,
    killMission: { dungeonID: row.dungeonID, objectiveTypeID: row.objectiveTypeID, objectiveQuantity: row.quantity },
    courierMission: null,
  };
  shell.localizedName = { ...shell.localizedName, text: row.title }; // the build already wrote "LU - ..."
  return Object.freeze(shell);
}

/**
 * Load the catalog. Returns { ok, rows, shells, shellByContentID, byLevel, rowByContentID, rowByTemplateID }. `byLevel` maps an
 * agent level (1-4) to the content IDs offered there, in content ID order.
 */
/**
 * Build the catalog from the parsed mining.json. Returns { ok, rows, shells, shellByContentID, byLevel,
 * rowByContentID, rowByTemplateID }. `byLevel` maps an agent level (1-4) to the content IDs offered there, in
 * content ID order. A row with a wrong ID is skipped with one WARN.
 */
function fromData(data, { log = null } = {}) {
  if (!data || !Array.isArray(data.rows)) throw new Error("mining catalog has no rows");
  const rows = data.rows.filter((row) => row && Number.isInteger(row.contentID));
  const rowByContentID = new Map();
  const rowByTemplateID = new Map();
  const byLevel = new Map();
  const shells = [];
  const shellByContentID = new Map();
  for (const row of rows) {
    if (row.contentID !== miningContentID({ template: row.index, level: row.level })) {
      if (log && typeof log.warn === "function") log.warn(`[LuMissions] mining catalog row ${row.contentID} has a wrong ID, skipped`);
      continue;
    }
    rowByContentID.set(row.contentID, row);
    rowByTemplateID.set(row.templateID, row);
    const shell = buildMiningShell(row);
    shells.push(shell);
    shellByContentID.set(row.contentID, shell);
    const list = byLevel.get(row.level) || [];
    list.push(row.contentID);
    byLevel.set(row.level, list);
  }
  for (const list of byLevel.values()) list.sort((a, b) => a - b);
  return { ok: true, rows, shells, shellByContentID, byLevel, rowByContentID, rowByTemplateID, pack: data.pack || null };
}

/** Read and build the catalog from a directory. A missing or corrupt file gives an empty catalog and one WARN. */
function loadCatalog({ dir = GENERATED_DIR, log = null } = {}) {
  try {
    return fromData(readJson(path.join(dir, "mining.json")), { log });
  } catch (error) {
    if (log && typeof log.warn === "function") log.warn(`[LuMissions] mining catalog not loaded: ${error.message}`);
    return { ok: false, rows: [], shells: [], byLevel: new Map(), rowByContentID: new Map(), rowByTemplateID: new Map(),
      shellByContentID: new Map() };
  }
}

let sitesCache = null; // dir -> templates by pack dungeon ID (or the read error), read on first use

function loadSites(dir = GENERATED_DIR) {
  if (!sitesCache || sitesCache.dir !== dir) {
    // A corrupt file is remembered too: it is not re-read and re-parsed (1.6 MB) on every site build.
    try {
      sitesCache = { dir, templates: readJson(path.join(dir, "mining-sites.json")).templates || {}, error: null };
    } catch (error) {
      sitesCache = { dir, templates: null, error };
    }
  }
  if (sitesCache.error) throw sitesCache.error;
  return sitesCache.templates;
}

// The pocket as the stock mission has it, with the rocks rescaled to this mission's objective and the LU rat
// lists (miningRats.js) in place of the pack's guards, so both pack fields are overwritten. Shallow copies
// only: templateRegistry hands every caller its own deep copy.
function buildSiteTemplate(row, base) {
  const hints = base.populationHints;
  if (!Array.isArray(hints.miningRocks) || hints.miningRocks.length !== row.rocks.length) {
    throw new Error(`pocket ${row.dungeonID} rock count ${hints.miningRocks && hints.miningRocks.length} != catalog ${row.rocks.length}`);
  }
  return {
    ...base,
    templateID: row.templateID,
    source: SITE_SOURCE,
    siteFamily: "mission",
    siteOrigin: "agentMission",
    resolvedName: row.title,
    title: row.title,
    name: row.title,
    provenance: {
      copiedFrom: `evejs.mining-missions 1.0.0 client-dungeon:${row.dungeonID}`,
      change: `placement ${row.placement} at level ${row.level}: rocks ${row.rocks.join("+")}, objective ${row.quantity}; LU rats`,
    },
    missionResource: base.missionResource
      ? { ...base.missionResource, objectiveQuantity: row.quantity, missionLevel: row.level, missionIDs: [row.contentID] }
      : base.missionResource,
    populationHints: {
      ...hints,
      missionID: row.contentID,
      missionName: row.title,
      objectiveTypeID: row.objectiveTypeID,
      objectiveQuantity: row.quantity,
      encounter: null,
      encounters: ratEncounters(row.dungeonID),
      miningRocks: hints.miningRocks.map((rock, index) => ({ ...rock, quantity: row.rocks[index] })),
    },
  };
}

/** The template source for templateRegistry.setSource("mining", ...). */
function templateSource(catalog, { dir = GENERATED_DIR } = {}) {
  return (parsed) => {
    const row = catalog.rowByContentID.get(miningContentID(parsed));
    if (!row) return null;
    const base = loadSites(dir)[row.dungeonID];
    if (!base) throw new Error(`mining-sites.json has no pocket ${row.dungeonID}`);
    return buildSiteTemplate(row, base);
  };
}

// S4 (pre-read): when the catalog file or its build faults at boot, the kind still registers one placeholder shell for
// every ID its plan can ever hold, so the stock startup reconcile keeps the ACCEPTED missions (it retires a record only when
// neither its content ID nor its template resolves). No offers, no sites until the catalog is fixed. The plan is
// template index 0..PLACEHOLDER_TEMPLATES-1 x level 1..MAX_LEVEL; a test fails if the catalog ever holds an ID outside it.
const PLACEHOLDER_TEMPLATES = 40;

function placeholderShells() {
  const shells = [];
  for (let template = 0; template < PLACEHOLDER_TEMPLATES; template += 1) {
    for (let level = MIN_LEVEL; level <= MAX_LEVEL; level += 1) {
      const missionID = miningContentID({ template, level });
      const shell = {
        ...buildTradeShell({ missionID, title: "Mining Claim (temporarily unavailable)", expirationMinutes: EXPIRATION_MINUTES,
          lines: { "messages.mission.offered.agentsays": "This claim is temporarily unavailable.",
            "messages.mission.briefing": "This mining claim is temporarily unavailable.",
            "messages.root.missioninprogress.agentsays": "This mining claim is temporarily unavailable." } }),
        contentTemplate: MINING_CONTENT_TEMPLATE,
        missionKind: "mining",
        missionTemplateID: `lu-missions:gen:mining:${template}:${level}`,
        courierMission: null,
      };
      shells.push(Object.freeze(shell));
    }
  }
  return shells;
}

// The content kind for luMissions/content.js (registered at boot whatever the switches say, design 12 B).
function contentKind({ dir = GENERATED_DIR } = {}) {
  const built = new WeakMap(); // parsed file -> catalog, so shells and templateSource share one build
  const catalogOf = (data) => {
    if (!built.has(data)) built.set(data, fromData(data));
    return built.get(data);
  };
  return {
    kind: KIND,
    file: CATALOG_FILE,
    shells: (data) => catalogOf(data).shells,
    templateSource: (data) => templateSource(catalogOf(data), { dir }),
    fallbackShells: placeholderShells,
  };
}

module.exports = {
  KIND,
  CATALOG_FILE,
  contentKind,
  placeholderShells,
  PLACEHOLDER_TEMPLATES,
  fromData,
  MIN_LEVEL,
  MAX_LEVEL,
  GENERATED_DIR,
  buildMiningShell,
  buildSiteTemplate,
  loadCatalog,
  loadSites,
  templateSource,
  _testing: { resetSites() { sitesCache = null; } },
};
