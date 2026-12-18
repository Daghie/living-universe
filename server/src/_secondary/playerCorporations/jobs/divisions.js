"use strict";

// Which corp hangar division holds what (step 2 spec, "Corp hangar
// divisions"; the agreed layout). Five of the seven divisions at the HQ
// office get fixed jobs; the CEO can renumber them on the Settings page. The
// other two stay free. The trade division is sale-only (corp selling v2,
// V-3): the planner, the kit taker, Corporation Projects and deliveries leave
// it out; a delivery of its goods lands in the trade division again.
//
//   industry     manufacturing and invention inputs: ore, minerals, gas,
//                datacores, components, T1 items built for T2 (loose stacks)
//   blueprints   corp BPOs and BPCs (small containers per group)
//   assets       ships, structures, fitting modules (warehouse containers)
//   consumables  ammo, repair paste, fuel (loose stacks)
//   trade        goods built for sale (a division role, not the operation
//                center "trade" role of lib/centers); 0 = off
//
// Stored per corp in the planning table at /divisions/<corpID>.
//
// The trade division is off (0) for a corp that was there before it existed
// (LU): a layout saved without the role reads as trade off. A corp with no
// saved layout is decided on its own, with no list of corps: the first start
// with this code writes /divisionsTradeSince = { atMs } once, and a corp gets
// trade on division 5 only when its own creation time (the corp record's
// createdAt, else createDate, a FILETIME) is at or after that mark. A corp
// judged off is saved with trade 0, so only its CEO can turn it on. When the
// mark cannot be read or written, or the corp's creation time is unknown
// (none, or later than now), trade is off. Nothing already in a hangar division is then offered for
// sale or stops counting as stock until the CEO picks a trade division. Off,
// a sale job's products land where they did before the role
// (lib/jobs/industryWorker outputRole).

const PLANNING_TABLE = "playerCorpPlanning";
const ROLES = Object.freeze(["industry", "blueprints", "assets", "consumables", "trade"]);
const DEFAULT_LAYOUT = Object.freeze({ industry: 1, blueprints: 2, assets: 3, consumables: 4, trade: 5 });
// Division n is item flag 114 + n (115 = division 1 ... 121 = division 7).
const FIRST_DIVISION_FLAG = 115;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A full layout from a partial one, or null when it is not valid: each role
// a division 1-7; trade may also be 0 (off). Roles may share a division (owner
// order 57, 23 Nov 2026): a mix is allowed and only warned about (warningsOf).
// fillTrade (a stored layout read): a layout saved before the trade role
// existed has the trade division off.
function normaliseLayout(value, base = DEFAULT_LAYOUT, { fillTrade = false } = {}) {
  if (!value || typeof value !== "object") return null;
  const layout = { ...base };
  if (fillTrade && value.trade === undefined) layout.trade = 0;
  for (const role of ROLES) {
    if (value[role] === undefined) continue;
    const division = Math.trunc(Number(value[role]));
    if (role === "trade" && division === 0) {
      layout.trade = 0;
      continue;
    }
    if (!(division >= 1 && division <= 7)) return null;
    layout[role] = division;
  }
  return Object.freeze(layout);
}

// What a shared layout risks, as stable codes (the window words them); never a refusal.
//   INDUSTRY_SHARED_STOCK  jobs take inputs from and surplus sales sell out of the Industry division, so
//                          ships, ammo or goods living there can be used up or sold
//   TRADE_SHARED           everything in the Trade division is offered for sale, other roles' stock too
//   ALL_ONE_DIVISION       every role that is on sits in one division
// Industry + Blueprints and Assets + Consumables share without a warning.
function warningsOf(layout) {
  const out = [];
  if (!layout) return out;
  const trade = layout.trade > 0 ? layout.trade : 0;
  const others = ["industry", "blueprints", "assets", "consumables"];
  if (layout.assets === layout.industry || layout.consumables === layout.industry || (trade && trade === layout.industry)) {
    out.push("INDUSTRY_SHARED_STOCK");
  }
  if (trade && others.some((role) => layout[role] === trade)) out.push("TRADE_SHARED");
  const used = new Set(others.map((role) => layout[role]).concat(trade ? [trade] : []));
  if (used.size === 1) out.push("ALL_ONE_DIVISION");
  return out;
}

// The first-start mark: corps created before it have no trade division.
const TRADE_SINCE_PATH = "/divisionsTradeSince";
// A table repo's answers for a row that is not there, the table not made yet
// included; any other refusal, one naming no error included, is unreadable.
const MISSING = new Set(["ENTRY_NOT_FOUND", "NOT_FOUND", "TABLE_NOT_FOUND"]);
const unreadable = (result) => Boolean(result) && result.success === false && !MISSING.has(result.errorMsg);

// A corp record's creation time in ms, or NaN: createdAt / createDate /
// createDateTime, a FILETIME (100 ns since 1601) as corporationState writes
// it, or ms already.
function createdAtMsOf(record) {
  const raw = record && (record.createdAt || record.createDate || record.createDateTime);
  if (raw === undefined || raw === null || raw === "" || raw === 0 || raw === "0") return NaN;
  try {
    const big = BigInt(String(raw).trim());
    if (big <= 0n) return NaN;
    // ms until the year 5138; a FILETIME of any real date is far larger.
    if (big < 100000000000000n) return Number(big);
    return Number((big - 116444736000000000n) / 10000n);
  } catch (_) {
    return NaN;
  }
}

function flagOf(division) {
  return FIRST_DIVISION_FLAG + toPositiveInt(division, 1) - 1;
}

function createDivisions(deps = {}) {
  const { getCorporationRecord } = deps;
  if (typeof getCorporationRecord !== "function") throw new TypeError("createDivisions requires getCorporationRecord");
  const repo = deps.repo || null;
  const table = deps.table || PLANNING_TABLE;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map();
  const OFF_LAYOUT = Object.freeze({ ...DEFAULT_LAYOUT, trade: 0 });
  // The mark's time once known (read, or written by this process); null: not
  // known yet (unread, unreadable or unwritten), so no corp gets trade on.
  let sinceMs = repo ? null : 0;

  // /divisionsTradeSince: read, or written now on the world's first start
  // with this code. A failed read or write leaves it unknown, asked again on
  // the next layout read; only an answered "not there" starts the mark.
  function tradeSince() {
    if (sinceMs !== null) return sinceMs;
    try {
      const mark = repo.read(table, TRADE_SINCE_PATH);
      if (mark && mark.success === true && mark.data && Number(mark.data.atMs) > 0) {
        sinceMs = Number(mark.data.atMs);
        return sinceMs;
      }
      if (!mark || unreadable(mark)) return null;
      const atMs = now();
      const written = repo.write(table, TRADE_SINCE_PATH, { atMs });
      if (written && written.success === false) return null;
      sinceMs = atMs;
    } catch (error) {
      if (log) log.warn(`[jobs] trade division mark unreadable: ${error.message}`);
    }
    return sinceMs;
  }

  // A corp with no saved layout: division 5 for trade only when it was
  // created at or after the mark; else, or when either is not known, off.
  // { layout, sure }: a sure answer is cached; an unknown mark is asked again.
  function defaultLayout(corpID) {
    let record = null;
    try {
      record = getCorporationRecord(corpID);
    } catch (_) {
      record = null;
    }
    if (!record) return { layout: OFF_LAYOUT, sure: false };
    const createdMs = createdAtMsOf(record);
    // No creation time, or one later than now (a skewed clock, a world copied
    // from another machine): not known, so off, and saved so (below).
    if (!Number.isFinite(createdMs) || createdMs > now()) return { layout: OFF_LAYOUT, save: true };
    const since = tradeSince();
    if (since === null) return { layout: OFF_LAYOUT, sure: false };
    return createdMs >= since ? { layout: DEFAULT_LAYOUT, sure: true } : { layout: OFF_LAYOUT, save: true };
  }

  // A corp judged off is saved with trade 0, so its division can never
  // switch on by itself later (a clock that catches up): only the CEO turns
  // it on. A write the store refuses leaves it off, not cached, judged again.
  function saveOff(corpID) {
    try {
      const written = repo.write(table, `/divisions/${corpID}`, { layout: { ...OFF_LAYOUT }, updatedAtMs: now() });
      return !(written && written.success === false);
    } catch (error) {
      if (log) log.warn(`[jobs] division layout of corp=${corpID} not saved: ${error.message}`);
      return false;
    }
  }

  function layoutOf(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (cache.has(corpID)) return cache.get(corpID);
    let layout = null;
    let sure = true;
    // Only a read that answered exactly "no such row" may be written over
    // with a judged-off layout: not a table the store could not open
    // (TABLE_NOT_FOUND), and never a row that is there.
    let absent = false;
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/divisions/${corpID}`);
        const stored = result && result.success === true && result.data ? normaliseLayout(result.data.layout, DEFAULT_LAYOUT, { fillTrade: true }) : null;
        absent = Boolean(result && result.success === false && result.errorMsg === "ENTRY_NOT_FOUND");
        if (stored) layout = stored;
        // A read that failed, not a missing row: trade off, asked again.
        else if (unreadable(result)) {
          layout = OFF_LAYOUT;
          sure = false;
        } else if (result && result.success === true) {
          // A row that is there but not a valid layout: off, asked again, never written over.
          if (log) log.warn(`[jobs] division layout of corp=${corpID} is not valid; trade off until it is set again`);
          layout = OFF_LAYOUT;
          sure = false;
        }
      } catch (error) {
        if (log) log.warn(`[jobs] division layout unreadable corp=${corpID}: ${error.message}`);
        layout = OFF_LAYOUT;
        sure = false;
      }
    }
    if (!layout) {
      if (!repo || !corpID) layout = DEFAULT_LAYOUT;
      else {
        const judged = defaultLayout(corpID);
        layout = judged.layout;
        // An off judged for a row not known to be absent is not saved, and so not cached.
        sure = judged.save ? absent && saveOff(corpID) : judged.sure;
      }
    }
    if (sure) cache.set(corpID, layout);
    return layout;
  }

  // The item flag of a role's division, e.g. flagFor(corp, "industry") -> 115;
  // 0 for the trade division when it is off.
  function flagFor(corporationID, role) {
    if (!ROLES.includes(role)) throw new TypeError(`unknown division role ${role}`);
    const division = layoutOf(corporationID)[role];
    return role === "trade" && !(division > 0) ? 0 : flagOf(division);
  }

  // The flags of every role that has a division (the trade one only when on); a division
  // several roles share is listed once.
  function flagsOf(corporationID) {
    return [...new Set(ROLES.map((role) => flagFor(corporationID, role)).filter((flag) => flag > 0))];
  }

  // The warnings of the corp's saved layout (never an error).
  function warningsFor(corporationID) {
    return warningsOf(layoutOf(corporationID));
  }

  // CEO only. request: { corporationID, characterID, layout: { role: division } }.
  function setLayout(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) {
      return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    }
    const layout = normaliseLayout(request.layout, layoutOf(corpID));
    if (!layout) return { success: false, errorMsg: "PLAYER_CORP_DIVISIONS_INVALID" };
    if (repo) {
      try {
        const written = repo.write(table, `/divisions/${corpID}`, { layout: { ...layout }, updatedAtMs: now() });
        if (written && written.success === false) return { success: false, errorMsg: "PLAYER_CORP_DIVISIONS_NOT_SAVED" };
      } catch (error) {
        if (log) log.warn(`[jobs] division layout not saved corp=${corpID}: ${error.message}`);
        return { success: false, errorMsg: "PLAYER_CORP_DIVISIONS_NOT_SAVED" };
      }
    }
    cache.set(corpID, layout);
    return { success: true, data: { layout: { ...layout }, warnings: warningsOf(layout) } };
  }

  return Object.freeze({ flagFor, flagsOf, layoutOf, setLayout, warningsFor });
}

module.exports = { DEFAULT_LAYOUT, FIRST_DIVISION_FLAG, ROLES, TRADE_SINCE_PATH, createDivisions, createdAtMsOf, flagOf, normaliseLayout, warningsOf };
