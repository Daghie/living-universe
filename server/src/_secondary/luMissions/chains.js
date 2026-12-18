"use strict";

// +510 global combat missions (owner 2 Dec 2026): connected missions (Part 1 / Part 2 / Part 3) delivered
// by agents. Design: internal-docs/24-chains-design-20260802 (Part-N records, the stock continuation seam,
// the new progress root).
//
// The catalog is the only source of truth: generated/combat-global.json's `chains` list names the parts in
// play order and every chained row carries chainKey/part/totalParts. One content ID is one fixed mission,
// so a part needs nothing new on the saved mission record; what follows what is a pure catalogue lookup.
//
// Saved progress is ONE small additive root under charactersByID (missionRuntimeSchema.js):
//   luMissionChainProgressByAgentID: {
//     "<agentID>": {
//       version: 1,                            // the typed save maps `version` (format_version); any other key aborts the save
//       completedMissionIDs: [<contentID>, ...],   // a set; the chain list gives the order
//       closedStatus: "quit" | "declined" | null,  // the last terminal event at that agent
//       lastUpdatedAtMs: <int>,
//     }
//   }
// The active-mission save path is untouched (no new fields on mission_active, no change to how a record is
// written or read). Reconcile keeps only IDs the current catalogue still lists; a missing/broken catalogue
// keeps everything and offers no continuation.
//
// Rollback switch: EVEJS_LU_MISSION_CHAINS=0 (default on, owner order 50) makes continuationForMission
// return null and the progress recorder a no-op. The catalogue fields stay; nothing a pilot holds breaks.

const fs = require("node:fs");
const path = require("node:path");

const CATALOG_FILE = path.join(__dirname, "generated", "combat-global.json");
const SWITCH_ENV = "EVEJS_LU_MISSION_CHAINS";
const CHAIN_ROOT = "luMissionChainProgressByAgentID";
const FORMAT_VERSION = 1;
const CLOSED_STATUSES = new Set(["quit", "declined"]);

function chainsEnabled(env = process.env) {
  return String(env[SWITCH_ENV] === undefined ? "1" : env[SWITCH_ENV]) !== "0";
}

// The catalogue's chain part -> position map. Returns { ok:false } when there is no usable catalogue, and
// an index with byContentID (only chained rows), chainsByKey and offerableContentIDs (part 1s) otherwise.
// Deliberately tolerant: the continuation hook must never throw into a stock mission flow.
function createChainIndex(catalog) {
  if (!catalog || !Array.isArray(catalog.chains) || !Array.isArray(catalog.missions)) return { ok: false };
  const byContentID = new Map();
  const chainsByKey = new Map();
  try {
    for (const chain of catalog.chains) {
      if (!chain || typeof chain.key !== "string" || !Array.isArray(chain.parts) || chain.parts.length < 2) continue;
      const parts = chain.parts.map(Number);
      if (!parts.every((id) => Number.isInteger(id) && id > 0)) continue;
      if (new Set(parts).size !== parts.length) continue;
      chainsByKey.set(chain.key, { key: chain.key, groupKey: String(chain.groupKey || ""),
        level: Number(chain.level), parts });
      parts.forEach((contentID, index) => {
        byContentID.set(contentID, { chainKey: chain.key, groupKey: String(chain.groupKey || ""),
          level: Number(chain.level), part: index + 1, totalParts: parts.length,
          nextContentID: index + 1 < parts.length ? parts[index + 1] : null });
      });
    }
  } catch (_error) {
    return { ok: false };
  }
  if (byContentID.size === 0) return { ok: false };
  return {
    ok: true,
    byContentID,
    chainsByKey,
    offerableContentIDs: [...byContentID.entries()]
      .filter(([, entry]) => entry.part === 1).map(([contentID]) => contentID).sort((a, b) => a - b),
  };
}

let configuredIndex = null;
let defaultIndexCache = null;
let defaultLoaded = false;

// The catalogue the content registration just registered (combatGlobalCatalog.contentKind), so a test or a
// boot with a different combat-global.json uses that one rather than the file on disk.
function configure(catalog) {
  configuredIndex = createChainIndex(catalog);
  return configuredIndex;
}

function loadDefaultIndex() {
  if (defaultLoaded) return defaultIndexCache;
  defaultLoaded = true;
  try {
    defaultIndexCache = createChainIndex(JSON.parse(fs.readFileSync(CATALOG_FILE, "utf8")));
  } catch (_error) {
    defaultIndexCache = { ok: false };
  }
  return defaultIndexCache;
}

function defaultIndex() {
  return configuredIndex && configuredIndex.ok ? configuredIndex : loadDefaultIndex();
}

// The content ID of the next part after this mission at the same agent, or null. An LU mission that is not
// a chain part, the last part of its chain, an agent of another level, the switch off or a broken
// catalogue all answer null: the stock flow then simply offers no continuation.
function continuationForMission(missionID, agentRecord = null, index = defaultIndex()) {
  if (!chainsEnabled()) return null;
  if (!index || !index.ok) return null;
  const entry = index.byContentID.get(Number(missionID));
  if (!entry || entry.nextContentID === null) return null;
  if (agentRecord && Number(agentRecord.level) > 0 && Number(agentRecord.level) !== entry.level) return null;
  return entry.nextContentID;
}

function chainEntry(missionID, index = defaultIndex()) {
  return index && index.ok ? (index.byContentID.get(Number(missionID)) || null) : null;
}

// True for parts reachable only by completing the previous one (never from an agent's random menu).
function isContinuationOnly(missionID, index = defaultIndex()) {
  const entry = chainEntry(missionID, index);
  return Boolean(entry && entry.part > 1);
}

// The first part of a chain the pilot has not completed yet (a re-offer after quit/decline), or null.
function firstUncompletedPart(chainKey, progress, index = defaultIndex()) {
  if (!index || !index.ok) return null;
  const chain = index.chainsByKey.get(String(chainKey || ""));
  if (!chain) return null;
  const done = new Set(Array.isArray(progress && progress.completedMissionIDs)
    ? progress.completedMissionIDs.map(Number) : []);
  return chain.parts.find((contentID) => !done.has(contentID)) ?? null;
}

function emptyProgress(nowMs = Date.now()) {
  return { version: FORMAT_VERSION, completedMissionIDs: [], closedStatus: null, lastUpdatedAtMs: nowMs };
}

function normalizeProgress(value, nowMs = Date.now()) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const ids = Array.isArray(source.completedMissionIDs)
    ? [...new Set(source.completedMissionIDs.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
    : [];
  const status = CLOSED_STATUSES.has(String(source.closedStatus || "")) ? String(source.closedStatus) : null;
  return { version: FORMAT_VERSION, completedMissionIDs: ids,
    closedStatus: status, lastUpdatedAtMs: Number(source.lastUpdatedAtMs) > 0 ? Number(source.lastUpdatedAtMs) : nowMs };
}

// Applies one lifecycle event of a chain part to a progress entry (pure; returns a new entry).
//   completed -> the part is recorded done and any closed status clears (the pilot is progressing again);
//   quit / declined -> the chain is closed at this agent, completed parts stay completed.
function recordProgress(progress, { missionID, event, nowMs = Date.now(), index = defaultIndex() } = {}) {
  const entry = chainEntry(missionID, index);
  const current = normalizeProgress(progress, nowMs);
  if (!entry) return current;
  if (event === "completed") {
    if (!current.completedMissionIDs.includes(Number(missionID))) current.completedMissionIDs.push(Number(missionID));
    current.closedStatus = null;
  } else if (CLOSED_STATUSES.has(event)) {
    current.closedStatus = event;
  } else {
    return current;
  }
  current.lastUpdatedAtMs = nowMs;
  return current;
}

// Drops IDs the current catalogue no longer lists (and agent rows left with nothing at all). A missing or
// broken catalogue keeps everything: a restored catalogue can still use it, and an accepted mission must
// never lose its progress to a bad boot.
function reconcileProgress(root, index = defaultIndex()) {
  const source = root && typeof root === "object" && !Array.isArray(root) ? root : {};
  if (!index || !index.ok) return { root: source, changed: false };
  const next = {};
  let changed = false;
  for (const [agentID, value] of Object.entries(source)) {
    const entry = normalizeProgress(value);
    const kept = entry.completedMissionIDs.filter((id) => index.byContentID.has(id));
    const keep = kept.length > 0 || entry.closedStatus !== null;
    if (!keep) { changed = true; continue; }
    if (kept.length !== entry.completedMissionIDs.length) { changed = true; entry.completedMissionIDs = kept; }
    next[agentID] = entry;
  }
  return { root: next, changed };
}

// The progress entry of one agent in a character state, or an empty entry.
function progressForAgent(characterState, agentID) {
  const root = characterState && characterState[CHAIN_ROOT];
  const value = root && typeof root === "object" ? root[String(Number(agentID))] : null;
  return value ? normalizeProgress(value) : null;
}

module.exports = {
  CATALOG_FILE,
  SWITCH_ENV,
  CHAIN_ROOT,
  FORMAT_VERSION,
  chainsEnabled,
  createChainIndex,
  configure,
  defaultIndex,
  continuationForMission,
  chainEntry,
  isContinuationOnly,
  firstUncompletedPart,
  emptyProgress,
  normalizeProgress,
  recordProgress,
  reconcileProgress,
  progressForAgent,
  _testing: { reset() { configuredIndex = null; defaultLoaded = false; defaultIndexCache = null; } },
};
