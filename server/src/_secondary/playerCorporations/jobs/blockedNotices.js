"use strict";

// Blocked job notices (#623, owner order 22 Nov item 16): the CEO is told when corp jobs are NOT done because a
// corp wallet lacks ISK or a material is missing, at login (one summary of what is blocked then) and when a block
// FIRST appears. Never repeated while the block lasts. Default ON, the CEO switches it per corp.
//
// Reads only what the industry worker already holds (recentFailures: entries with a `block`
// { kind: "isk", accountKey, balance, needed } or { kind: "mat", typeID, required, available }, see
// industryWorker.blockOf); it scans no stock. Sends one EVE mail to the CEO (the Notification feed has fixed-text
// types only; the same path the blueprint fund uses).
//
// A block's key: isk:<accountKey> or mat:<typeID>, so one message covers every job short of the same wallet or
// item ("+N more"). The keys present are saved at /blockedNotices/<corpID> { on, keys: { key: { absent } } }: a restart
// resends nothing. A key is dropped only after it was absent from 2 refreshes (the worker's list forgets an entry
// after its cooldown even while the cause lasts), so a block does not flap into repeats.

const TABLE = "playerCorpPlanning";
const GONE_AFTER_REFRESHES = 2;
// The worker forgets a failure after ~10 minutes while its cause may last, and retries it later: a key is dropped only
// when it has also been absent this long (WD-2), so a block that comes back every 15 minutes is mailed once.
const GONE_AFTER_MS = 60 * 60 * 1000;

const iskText = (value) => Math.round(Number(value) || 0).toLocaleString("en-US");

function keyOf(block) {
  if (!block) return null;
  if (block.kind === "isk" && block.accountKey > 0) return `isk:${block.accountKey}`;
  if (block.kind === "mat" && block.typeID > 0) return `mat:${block.typeID}`;
  return null;
}

function createBlockedNotices(deps = {}) {
  const { failuresOf, send, getCorporationRecord } = deps;
  for (const [name, value] of Object.entries({ failuresOf, send, getCorporationRecord })) {
    if (typeof value !== "function") throw new TypeError(`createBlockedNotices requires ${name}`);
  }
  const typeName = typeof deps.typeName === "function" ? deps.typeName : (typeID) => `type ${typeID}`;
  const walletName = typeof deps.walletName === "function" ? deps.walletName : (corpID, key) => (key === 1000 ? "Master wallet" : `Division ${key - 999}`);
  const repo = deps.repo || null;
  const table = deps.table || TABLE;
  const log = deps.log || null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const memory = new Map();
  const lastLogin = new Map();

  function load(corpID) {
    if (!repo) return memory.get(corpID) || { on: true, keys: {} };
    try {
      const result = repo.read(table, `/blockedNotices/${corpID}`);
      const data = result && result.success && result.data && typeof result.data === "object" ? result.data : {};
      return { on: data.on !== false, keys: data.keys && typeof data.keys === "object" ? { ...data.keys } : {} };
    } catch (error) {
      if (log) log.warn(`[blockedNotices] corp=${corpID} unreadable: ${error.message}`);
      return { on: true, keys: {} };
    }
  }

  function save(corpID, row) {
    if (!repo) {
      memory.set(corpID, row);
      return true;
    }
    try {
      const written = repo.write(table, `/blockedNotices/${corpID}`, row);
      return !(written && written.success === false);
    } catch (error) {
      if (log) log.warn(`[blockedNotices] corp=${corpID} not saved: ${error.message}`);
      return false;
    }
  }

  // The blocks now: { key: { block, names[] } }, one per wallet or item.
  function presentOf(corpID) {
    let failures = [];
    try {
      failures = failuresOf(corpID) || [];
    } catch (error) {
      if (log) log.warn(`[blockedNotices] corp=${corpID} failures unreadable: ${error.message}`);
    }
    const present = new Map();
    for (const failure of failures) {
      const key = keyOf(failure && failure.block);
      if (!key) continue;
      const known = present.get(key);
      if (known) known.names.push(failure.name);
      else present.set(key, { block: failure.block, names: [failure.name] });
    }
    return present;
  }

  function lineOf(corpID, entry) {
    const { block, names } = entry;
    const more = names.length > 1 ? ` (+${names.length - 1} more)` : "";
    const job = `${names[0] || "a job"}${more}`;
    if (block.kind === "isk") {
      return `${walletName(corpID, block.accountKey)} has ${iskText(block.balance)} ISK, ${job} needs ${iskText(block.needed)} ISK.`;
    }
    return `${typeName(block.typeID)} missing: ${job} needs ${iskText(block.required)}, ${iskText(block.available)} there.`;
  }

  function mail(corpID, title, entries) {
    const corporation = getCorporationRecord(corpID);
    const ceoID = Math.trunc(Number(corporation && corporation.ceoID)) || 0;
    if (!ceoID || !entries.length) return false;
    let result;
    try {
      result = send({ corporationID: corpID, ceoID, title, body: entries.map((entry) => lineOf(corpID, entry)).join("<br>") });
    } catch (error) {
      result = { success: false, errorMsg: error.message };
    }
    if (!result || result.success === false) {
      if (log) log.warn(`[blockedNotices] corp=${corpID} not mailed: ${result && result.errorMsg}`);
      return false;
    }
    return true;
  }

  // After each work pass: ages the saved keys, sends the ones not seen before.
  function refresh(corporationID) {
    const corpID = Math.trunc(Number(corporationID)) || 0;
    if (!corpID) return { sent: 0 };
    const row = load(corpID);
    if (!row.on) return { sent: 0 };
    const present = presentOf(corpID);
    const keys = {};
    const nowMs = now();
    for (const [key, saved] of Object.entries(row.keys)) {
      if (present.has(key)) continue;
      const absent = (Number(saved && saved.absent) || 0) + 1;
      const lastSeenMs = Number(saved && saved.lastSeenMs) || 0;
      // Dropped only after GONE_AFTER_REFRESHES refreshes AND GONE_AFTER_MS without sight (an old row without a time is dropped by the count).
      if (absent < GONE_AFTER_REFRESHES || (lastSeenMs > 0 && nowMs - lastSeenMs < GONE_AFTER_MS)) keys[key] = { absent, ...(lastSeenMs ? { lastSeenMs } : {}) };
    }
    const fresh = [];
    for (const [key, entry] of present) {
      if (!row.keys[key]) fresh.push(entry);
      keys[key] = { absent: 0, lastSeenMs: nowMs };
    }
    // Not recorded as seen unless the CEO was told, so a mail that failed is tried again.
    if (fresh.length && !mail(corpID, "Corp jobs blocked", fresh)) {
      for (const [key, entry] of present) if (!row.keys[key]) delete keys[key];
      if (JSON.stringify(keys) !== JSON.stringify(row.keys)) save(corpID, { on: row.on, keys });
      return { sent: 0 };
    }
    if (JSON.stringify(keys) !== JSON.stringify(row.keys)) save(corpID, { on: row.on, keys });
    return { sent: fresh.length ? 1 : 0 };
  }

  // When a player of the corp logs in: one summary of every current block. A login session is summarised once.
  // characterID (optional): only the CEO's own login triggers it (the mail goes to the CEO).
  function loginSummary(corporationID, sessionKey, characterID = 0) {
    const corpID = Math.trunc(Number(corporationID)) || 0;
    if (!corpID) return { sent: 0 };
    const row = load(corpID);
    if (!row.on) return { sent: 0 };
    if (characterID) {
      let corporation = null;
      try {
        corporation = getCorporationRecord(corpID);
      } catch (_) {
        corporation = null;
      }
      if (!corporation || (Math.trunc(Number(characterID)) || 0) !== (Math.trunc(Number(corporation.ceoID)) || 0)) return { sent: 0 };
    }
    const session = String(sessionKey || "");
    if (session && lastLogin.get(corpID) === session) return { sent: 0 };
    const present = presentOf(corpID);
    if (!present.size) return { sent: 0 };
    if (!mail(corpID, "Corp jobs blocked (summary at login)", [...present.values()])) return { sent: 0 };
    if (session) lastLogin.set(corpID, session);
    const keys = { ...row.keys };
    for (const key of present.keys()) keys[key] = { absent: 0, lastSeenMs: now() };
    save(corpID, { on: row.on, keys });
    return { sent: 1 };
  }

  function isEnabled(corporationID) {
    return load(Math.trunc(Number(corporationID)) || 0).on;
  }

  // CEO only. Switching on forgets the saved keys: a block that is there counts as new.
  function setEnabled(request = {}) {
    const corpID = Math.trunc(Number(request.corporationID)) || 0;
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if ((Math.trunc(Number(request.characterID)) || 0) !== (Math.trunc(Number(corporation.ceoID)) || 0)) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    const on = request.on !== false && request.on !== 0 && request.on !== "off";
    const row = load(corpID);
    if (!save(corpID, { on, keys: on && !row.on ? {} : row.keys })) return { success: false, errorMsg: "PLAYER_CORP_BLOCKED_NOTICES_NOT_SAVED" };
    return { success: true, data: { on } };
  }

  return Object.freeze({ isEnabled, loginSummary, refresh, setEnabled });
}

module.exports = { GONE_AFTER_REFRESHES, createBlockedNotices, keyOf };
