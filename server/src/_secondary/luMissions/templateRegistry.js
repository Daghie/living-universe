"use strict";

// Mission builder v1 (#565): answers dungeonAuthority for generated LU mission sites ("lu-missions:gen:...").
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md sections 2.1 and 12 (B, E).
//
// No stock edit: stock already sends every "lu-missions:" template ID to the LU sample registry
// (dungeonAuthority getTemplateByID / getTemplateByIDReadOnly), which hands "lu-missions:gen:" IDs here
// before its own on/off check. Each generator kind installs one source: a function from the parsed
// template ID to a template built from committed catalog data. Templates are built per call (they are
// read at accept, at site materialisation and by the mission tracker, never per tick) and every caller
// gets its own copy.
//
// Sources are installed at boot whatever the mission switches say (design 12 B): an accepted LU kill or
// mining mission whose template stops resolving is purged by the stock startup reconcile. A source
// that throws or returns a wrong template answers null, counted, with one WARN per template and reason.
//
// The stock template-selection cache keeps the first template it finds per agent and mission, and the
// stock runtime uses a mission's own template only when its siteFamily is "mission": both are checked
// here so a generated mission can never fall back to a stock site.

const { isGenTemplateID, parseTemplateID } = require("./contentIds");

const MAX_WARNED = 512;

const sources = new Map(); // kind -> (parsed) => template | null
const counters = { served: 0, misses: 0, refused: 0, faults: 0 };
const warned = new Set();
let log = null;

function setLog(logger) {
  log = logger || null;
}

function setSource(kind, resolver) {
  if (typeof resolver !== "function") throw new TypeError(`luMissions templateRegistry: source ${kind} needs a function`);
  sources.set(String(kind), resolver);
}

function warnOnce(key, line) {
  if (warned.has(key)) return;
  if (warned.size >= MAX_WARNED) return;
  warned.add(key);
  if (log && typeof log.warn === "function") log.warn(line);
}

function getTemplate(templateID) {
  if (!isGenTemplateID(templateID)) return null;
  const id = String(templateID);
  const parsed = parseTemplateID(id);
  const source = parsed && sources.get(parsed.kind);
  if (!source) {
    counters.misses += 1;
    return null;
  }
  let template = null;
  try {
    template = source({ ...parsed });
  } catch (error) {
    counters.faults += 1;
    warnOnce(`fault:${id}`, `[LuMissions] template ${id} failed: ${error.message}`);
    return null;
  }
  if (!template) {
    counters.misses += 1;
    return null;
  }
  if (template.templateID !== id || template.siteFamily !== "mission") {
    counters.refused += 1;
    warnOnce(`refused:${id}`, `[LuMissions] template ${id} refused: templateID=${template.templateID} ` +
      `siteFamily=${template.siteFamily}`);
    return null;
  }
  counters.served += 1;
  return structuredClone(template);
}

function stats() {
  return { sources: [...sources.keys()], ...counters };
}

module.exports = {
  setLog,
  setSource,
  getTemplate,
  isGenTemplateID,
  stats,
  _testing: {
    reset() {
      sources.clear();
      warned.clear();
      log = null;
      for (const key of Object.keys(counters)) counters[key] = 0;
    },
  },
};
