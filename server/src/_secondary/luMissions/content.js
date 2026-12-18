"use strict";

// Mission builder v1 (#565): registers every LU mission and generated site template at boot, whatever
// the mission switches say. Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md
// section 12 B.
//
// Why always: the stock startup reconcile purges an offered or accepted mission (and its site) when
// neither its content ID nor its site template resolves. Switching a generator (or the whole LU missions
// framework) off must stop new offers, never delete missions pilots already hold. So the switches only
// decide what is offered (luMissions/server.js); this step only makes the content resolvable.
//
// Each content kind is isolated: a catalog file that does not parse or a shell builder that throws costs
// that kind only (one WARN), and every other kind still registers. A kind without a catalog file yet is
// not a fault. All shells go to missionAuthority in ONE call under the framework's source (one cache drop).

const path = require("path");
const fs = require("fs");
const { SHELL_SOURCE } = require("./framework");
const { SHORTAGE_DELIVERY_SHELL, FREIGHT_COURIER_SHELL } = require("./shells");
const { CATEGORY_SHELLS } = require("./supplyCategories");
const { THEME_SHELLS } = require("./stationCourier");
const { COURIER_JOB_SHELLS } = require("./courierJobs");
const miningCatalog = require("./miningCatalog");
const combatCatalog = require("./combatCatalog");
const combatGlobalCatalog = require("./combatGlobalCatalog");

const CATALOG_DIR = path.join(__dirname, "generated");

// The kinds whose shells live in code (no catalog). Generated kinds (combat, mining, station courier) add
// themselves to kinds() with a catalog file, a shell builder and, for kinds with a site, a template source.
function coreKinds() {
  return [{ kind: "core", file: null, shells: () => [SHORTAGE_DELIVERY_SHELL, FREIGHT_COURIER_SHELL] }];
}

function kinds() {
  return [
    ...coreKinds(),
    { kind: "supplyCategories", file: null, shells: () => CATEGORY_SHELLS },
    { kind: "stationCourier", file: null, shells: () => THEME_SHELLS },
    { kind: "courierJob", file: null, shells: () => COURIER_JOB_SHELLS },
    miningCatalog.contentKind(),
    combatCatalog.contentKind(),
    combatGlobalCatalog.contentKind(),
  ];
}

function readCatalogFile(file, dir = CATALOG_DIR) {
  return JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
}

// What the last registration put in, per kind (Monitor luMissions.boot). Content IDs, not shells' objects.
let lastCounts = null;

function bootCounts() {
  const counts = lastCounts || {};
  return { combat: counts.combat || 0, combatGlobal: counts.combatGlobal || 0, mining: counts.mining || 0,
    stationCourier: counts.stationCourier || 0, retired: counts.retired || 0 };
}

// Catalogs parsed once per process, by file: the content registration (luMissionsContent) and a generator
// (luMissions) share one parse whichever service the loader runs first (directory order is not guaranteed).
const loadedCatalogs = new Map();

function loadedCatalog(file) {
  return loadedCatalogs.has(file) ? loadedCatalogs.get(file) : null;
}

function catalogFor(file, reader = readCatalogFile) {
  if (!loadedCatalogs.has(file)) loadedCatalogs.set(file, reader(file));
  return loadedCatalogs.get(file);
}

function logError(log, line) {
  if (!log) return;
  (typeof log.error === "function" ? log.error : log.warn).call(log, line);
}

function registerContent({ missionAuthority, templateRegistry, kinds: kindList = kinds(), readCatalog = readCatalogFile,
  log = null }) {
  const shells = [];
  const faults = [];
  const fallback = [];
  const missing = [];
  const registeredKinds = [];
  const segments = []; // { kind, size } in the order their shells were pushed
  for (const kind of kindList) {
    try {
      let catalog = null;
      if (kind.file) {
        try {
          catalog = readCatalog === readCatalogFile ? catalogFor(kind.file) : readCatalog(kind.file);
        } catch (error) {
          if (error && error.code === "ENOENT") {
            missing.push(kind.kind);
            // A missing committed catalog (broken install) must not cost pilots their accepted missions either.
            const placeholders = typeof kind.fallbackShells === "function" ? kind.fallbackShells() || [] : [];
            if (placeholders.length) {
              shells.push(...placeholders);
              segments.push({ kind: kind.kind, size: placeholders.length });
              fallback.push(kind.kind);
              logError(log, `[LuMissions] content ${kind.kind}: catalog ${kind.file} missing; ${placeholders.length} ` +
                "placeholder missions keep its accepted missions (no new offers or sites until it is restored)");
            }
            continue;
          }
          throw error;
        }
      }
      const kindShells = kind.shells(catalog) || [];
      const source = typeof kind.templateSource === "function" ? kind.templateSource(catalog) : null;
      // Install only once the whole kind built: a half-built kind registers nothing of its own.
      shells.push(...kindShells);
      segments.push({ kind: kind.kind, size: kindShells.length });
      if (source) templateRegistry.setSource(kind.kind, source);
      if (kind.file) loadedCatalogs.set(kind.file, catalog);
      registeredKinds.push(kind.kind);
    } catch (error) {
      faults.push(kind.kind);
      // A kind whose catalog or build faults must not lose its ACCEPTED missions: the stock startup reconcile
      // retires a record only when neither its content ID nor its template resolves, so the kind registers
      // placeholder shells for its whole fixed ID plan (no offers, no sites until the catalog is fixed).
      let placeholders = [];
      try {
        placeholders = typeof kind.fallbackShells === "function" ? kind.fallbackShells() || [] : [];
      } catch (fallbackError) {
        placeholders = [];
        logError(log, `[LuMissions] content ${kind.kind} placeholders failed: ${fallbackError.message}`);
      }
      if (placeholders.length) {
        shells.push(...placeholders);
        segments.push({ kind: kind.kind, size: placeholders.length });
        fallback.push(kind.kind);
        logError(log, `[LuMissions] content ${kind.kind} not registered: ${error.message}; ${placeholders.length} placeholder ` +
          "missions keep its accepted missions (no new offers or sites until its catalog is fixed)");
      } else {
        logError(log, `[LuMissions] content ${kind.kind} not registered (its accepted missions would be retired at the ` +
          `next start): ${error.message}`);
      }
    }
  }
  if (templateRegistry && typeof templateRegistry.setLog === "function") templateRegistry.setLog(log);
  const result = missionAuthority.registerExternalMissions(shells, {}, SHELL_SOURCE);
  // Only what missionAuthority accepted counts.
  const accepted = new Set(result.accepted.map(Number));
  lastCounts = {};
  let offset = 0;
  for (const segment of segments) {
    if (registeredKinds.includes(segment.kind)) {
      lastCounts[segment.kind] = shells.slice(offset, offset + segment.size)
        .filter((shell) => accepted.has(Number(shell.missionID))).length;
    }
    offset += segment.size;
  }
  return { accepted: result.accepted, refused: result.refused, kinds: registeredKinds, faults, fallback, missing,
    counts: { ...lastCounts } };
}

module.exports = { CATALOG_DIR, coreKinds, kinds, readCatalogFile, registerContent, bootCounts, loadedCatalog, catalogFor,
  _testing: { resetCatalogs() { loadedCatalogs.clear(); } } };
