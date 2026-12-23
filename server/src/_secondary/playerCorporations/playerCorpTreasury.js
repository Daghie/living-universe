"use strict";

// A player corporation's treasury record: the tax its NPC members paid, by
// member, by activity and by hour, plus the kills and losses its reputation
// reads. One row per corporation. The corp wallet journal holds the tax lines
// themselves; this row is what the Treasury tab totals, because a busy corp's
// journal keeps only its most recent lines.
//
// Recording a window is idempotent: each member's last recorded window serial
// is kept, and a window at or below it is a replay.

const MAX_RECENT_WINDOWS = 40;
const HOURLY_BUCKETS_KEPT = 48;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// Kills and losses count toward reputation for a week.
const RECORD_WINDOW_MS = 7 * DAY_MS;
const MAX_RECORD_EVENTS = 200;
const ACTIVITY_LABELS = Object.freeze({
  mining: "Mining (ore sales)",
  ratting: "Ratting (bounties and loot)",
  exploration: "Exploration (loot)",
  manufacturing: "Manufacturing (profit)",
  // Untaxed: the corp's gain is the ore in its hangar, above what it paid.
  buyback: "Ore buyback (untaxed, ore to the corp hangar)",
  // Op proceeds: the corp keeps what is left after the attendees' share.
  fleet_op: "Fleet ops (bounties and loot, corp share)",
  roam_op: "Roams (bounties and loot, corp share)",
});
const MAX_RECORDED_OPS = 100;

// Reputation: a corp's wallet is worth up to 10 points (+3 per tenfold above
// 10M ISK); each kill in the last week +1 (up to 10); each loss -2 (down to -10).
const WEALTH_FLOOR_ISK = 10_000_000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function emptyTreasury(corporationID) {
  return {
    corporationID,
    totals: { tax: 0, gross: 0, net: 0, windows: 0 },
    byActivity: {},
    byMember: {},
    hourly: {},
    recent: [],
    kills: [],
    losses: [],
    skippedMs: 0,
  };
}

function formatIskShort(value) {
  const amount = Number(value) || 0;
  if (amount >= 1e9) return `${(amount / 1e9).toFixed(1)}B`;
  if (amount >= 1e6) return `${(amount / 1e6).toFixed(1)}M`;
  if (amount >= 1e3) return `${Math.round(amount / 1e3)}k`;
  return String(Math.round(amount));
}

function createTreasury(deps = {}) {
  const { store } = deps;
  if (!store) throw new TypeError("createTreasury requires store");
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();

  function load(corporationID) {
    const id = toPositiveInt(corporationID, 0);
    const row = id ? store.getTreasury(id) : null;
    const empty = emptyTreasury(id);
    if (!row) return empty;
    return {
      ...empty,
      ...row,
      totals: { ...empty.totals, ...(row.totals || {}) },
      byActivity: row.byActivity && typeof row.byActivity === "object" ? row.byActivity : {},
      byMember: row.byMember && typeof row.byMember === "object" ? row.byMember : {},
      hourly: row.hourly && typeof row.hourly === "object" ? row.hourly : {},
      recent: Array.isArray(row.recent) ? row.recent : [],
      kills: Array.isArray(row.kills) ? row.kills : [],
      losses: Array.isArray(row.losses) ? row.losses : [],
    };
  }

  function save(row) {
    const saved = store.saveTreasury({ ...row, updatedAtMs: now() });
    return saved && saved.success === true
      ? { success: true }
      : saved || { success: false, errorMsg: "PLAYER_CORP_TREASURY_WRITE_FAILED" };
  }

  function prunedHourly(hourly) {
    const keys = Object.keys(hourly).map(Number).sort((left, right) => right - left);
    const kept = {};
    for (const key of keys.slice(0, HOURLY_BUCKETS_KEPT)) kept[key] = hourly[key];
    return kept;
  }

  // window: { corporationID, characterID, name, serial, key, activity, gross,
  // tax, net, windowEndMs, systemID, kills, lp, lpShare }. A window with kills (a ratting
  // trip's rats) adds one kill event in the same write, so a replayed window
  // adds none.
  function recordWindow(window = {}) {
    const corporationID = toPositiveInt(window.corporationID, 0);
    const characterID = toPositiveInt(window.characterID, 0);
    const serial = toPositiveInt(window.serial, 0);
    if (!corporationID || !characterID || !serial) {
      return { success: false, errorMsg: "PLAYER_CORP_TREASURY_WINDOW_INVALID" };
    }
    const row = load(corporationID);
    const member = row.byMember[characterID] || { name: null, tax: 0, gross: 0, windows: 0, lastSerial: 0 };
    if (toPositiveInt(member.lastSerial, 0) >= serial) {
      return { success: true, data: { duplicate: true } };
    }
    const gross = roundIsk(window.gross);
    const tax = roundIsk(window.tax);
    const net = roundIsk(window.net);
    const activity = String(window.activity || "none");
    const endMs = Number(window.windowEndMs) || now();
    row.byMember[characterID] = {
      name: String(window.name || member.name || characterID),
      tax: roundIsk(member.tax + tax),
      gross: roundIsk(member.gross + gross),
      windows: member.windows + 1,
      lastSerial: serial,
      lastWindowEndMs: endMs,
      lastActivity: activity,
    };
    row.totals = {
      tax: roundIsk(row.totals.tax + tax),
      gross: roundIsk(row.totals.gross + gross),
      net: roundIsk(row.totals.net + net),
      windows: row.totals.windows + 1,
    };
    const byActivity = row.byActivity[activity] || { tax: 0, gross: 0, windows: 0 };
    row.byActivity[activity] = {
      tax: roundIsk(byActivity.tax + tax),
      gross: roundIsk(byActivity.gross + gross),
      windows: byActivity.windows + 1,
    };
    const hour = Math.floor(endMs / HOUR_MS) * HOUR_MS;
    const bucket = row.hourly[hour] || { tax: 0, gross: 0, windows: 0 };
    row.hourly = prunedHourly({
      ...row.hourly,
      [hour]: { tax: roundIsk(bucket.tax + tax), gross: roundIsk(bucket.gross + gross), windows: bucket.windows + 1 },
    });
    row.recent = [...row.recent, {
      key: String(window.key || ""),
      characterID,
      name: row.byMember[characterID].name,
      activity,
      gross,
      tax,
      net,
      systemID: toPositiveInt(window.systemID, 0) || null,
      windowEndMs: endMs,
    }].slice(-MAX_RECENT_WINDOWS);
    // Mission LP, in its own field (older builds rewrite byMember and totals but keep unknown row fields):
    // what each member earned and what the corp's LP tax took, counted from the first window that carried LP.
    const lp = toPositiveInt(window.lp, 0);
    if (lp > 0) {
      const counted = row.lp || { sinceMs: endMs, corp: 0, byMember: {} };
      row.lp = {
        sinceMs: counted.sinceMs,
        corp: counted.corp + toPositiveInt(window.lpShare, 0),
        byMember: { ...counted.byMember, [characterID]: (Number(counted.byMember[characterID]) || 0) + lp },
      };
    }
    const kills = toPositiveInt(window.kills, 0);
    if (kills > 0) {
      row.kills = [...row.kills, {
        characterID,
        typeID: null,
        name: `${kills} rat${kills === 1 ? "" : "s"}`,
        count: kills,
        atMs: endMs,
      }].slice(-MAX_RECORD_EVENTS);
    }
    const saved = save(row);
    return saved.success ? { success: true, data: { duplicate: false } } : saved;
  }

  function pushEvent(corporationID, field, event) {
    const row = load(corporationID);
    if (!row.corporationID) return { success: false, errorMsg: "PLAYER_CORP_REQUIRED" };
    row[field] = [...row[field], event].slice(-MAX_RECORD_EVENTS);
    return save(row);
  }

  function recordLoss(loss = {}) {
    return pushEvent(loss.corporationID, "losses", {
      characterID: toPositiveInt(loss.characterID, 0),
      typeID: toPositiveInt(loss.typeID, 0) || null,
      name: loss.name ? String(loss.name) : null,
      atMs: Number(loss.atMs) || now(),
    });
  }

  // Ratting records its kills with the window (recordWindow); fleet ops
  // (Phase 9) call this.
  function recordKill(kill = {}) {
    return pushEvent(kill.corporationID, "kills", {
      characterID: toPositiveInt(kill.characterID, 0),
      typeID: toPositiveInt(kill.typeID, 0) || null,
      name: kill.name ? String(kill.name) : null,
      atMs: Number(kill.atMs) || now(),
    });
  }

  // A combat op's proceeds, once per op: { corporationID, opID, name,
  // activity, gross, corpShare, memberShares, kills, atMs }. The corp share is
  // the corp's income, so it counts where tax does; its kills are one event.
  function recordOp(entry = {}) {
    const corporationID = toPositiveInt(entry.corporationID, 0);
    const opID = String(entry.opID || "");
    if (!corporationID || !opID) return { success: false, errorMsg: "PLAYER_CORP_TREASURY_OP_INVALID" };
    const row = load(corporationID);
    const recorded = Array.isArray(row.recordedOps) ? row.recordedOps : [];
    if (recorded.includes(opID)) return { success: true, data: { duplicate: true } };
    const activity = String(entry.activity || "fleet_op");
    const gross = roundIsk(entry.gross);
    const income = roundIsk(entry.corpShare);
    const endMs = Number(entry.atMs) || now();
    row.recordedOps = [...recorded, opID].slice(-MAX_RECORDED_OPS);
    row.totals = {
      tax: roundIsk(row.totals.tax + income),
      gross: roundIsk(row.totals.gross + gross),
      net: roundIsk(row.totals.net + roundIsk(entry.memberShares)),
      windows: row.totals.windows,
    };
    const byActivity = row.byActivity[activity] || { tax: 0, gross: 0, windows: 0 };
    row.byActivity[activity] = { tax: roundIsk(byActivity.tax + income), gross: roundIsk(byActivity.gross + gross), windows: byActivity.windows + 1 };
    const hour = Math.floor(endMs / HOUR_MS) * HOUR_MS;
    const bucket = row.hourly[hour] || { tax: 0, gross: 0, windows: 0 };
    row.hourly = prunedHourly({
      ...row.hourly,
      [hour]: { tax: roundIsk(bucket.tax + income), gross: roundIsk(bucket.gross + gross), windows: bucket.windows },
    });
    row.recent = [...row.recent, {
      key: `op:${opID}`,
      characterID: 0,
      name: String(entry.name || opID),
      activity,
      gross,
      tax: income,
      net: roundIsk(entry.memberShares),
      systemID: null,
      windowEndMs: endMs,
    }].slice(-MAX_RECENT_WINDOWS);
    const kills = toPositiveInt(entry.kills, 0);
    if (kills > 0) {
      row.kills = [...row.kills, { characterID: 0, typeID: null, name: `${kills} kill${kills === 1 ? "" : "s"} on ${entry.name || opID}`, count: kills, atMs: endMs }]
        .slice(-MAX_RECORD_EVENTS);
    }
    const saved = save(row);
    return saved.success ? { success: true, data: { duplicate: false } } : saved;
  }

  function recordSkipped(corporationID, skippedMs) {
    const row = load(corporationID);
    if (!row.corporationID || !(skippedMs > 0)) return { success: true };
    row.skippedMs = Math.round((Number(row.skippedMs) || 0) + skippedMs);
    return save(row);
  }

  function recentCount(events, nowMs) {
    return events.filter((event) => Number(event && event.atMs) > nowMs - RECORD_WINDOW_MS).length;
  }

  // The Treasury tab's income half; the caller adds division balances.
  function describe(corporationID, nowMs = now()) {
    const row = load(corporationID);
    const hourly = Object.entries(row.hourly)
      .map(([hour, bucket]) => ({ hourStartMs: Number(hour), ...bucket }))
      .sort((left, right) => right.hourStartMs - left.hourStartMs);
    const lastDay = hourly.filter((bucket) => bucket.hourStartMs > nowMs - DAY_MS);
    return {
      totals: row.totals,
      ...(row.lp ? { lp: { corp: row.lp.corp, sinceSecondsAgo: Math.max(0, Math.round((nowMs - row.lp.sinceMs) / 1000)) } } : {}),
      lastDay: {
        tax: roundIsk(lastDay.reduce((sum, bucket) => sum + bucket.tax, 0)),
        gross: roundIsk(lastDay.reduce((sum, bucket) => sum + bucket.gross, 0)),
        windows: lastDay.reduce((sum, bucket) => sum + bucket.windows, 0),
      },
      byActivity: Object.entries(row.byActivity)
        .map(([activity, entry]) => ({ activity, label: ACTIVITY_LABELS[activity] || activity, ...entry }))
        .sort((left, right) => right.tax - left.tax),
      byMember: Object.entries(row.byMember)
        .map(([characterID, entry]) => ({
          characterID: Number(characterID),
          name: entry.name,
          tax: entry.tax,
          gross: entry.gross,
          windows: entry.windows,
          ...(row.lp && row.lp.byMember[characterID] ? { lp: row.lp.byMember[characterID] } : {}),
          lastActivity: entry.lastActivity || null,
          lastWindowSecondsAgo: entry.lastWindowEndMs
            ? Math.max(0, Math.round((nowMs - entry.lastWindowEndMs) / 1000))
            : null,
        }))
        .sort((left, right) => right.tax - left.tax || left.characterID - right.characterID),
      hourly: hourly.slice(0, 24).map((bucket) => ({
        hoursAgo: Math.max(0, Math.floor((nowMs - bucket.hourStartMs) / HOUR_MS)),
        tax: bucket.tax,
        gross: bucket.gross,
        windows: bucket.windows,
      })),
      recent: [...row.recent].reverse().map((entry) => ({
        ...entry,
        secondsAgo: Math.max(0, Math.round((nowMs - entry.windowEndMs) / 1000)),
      })),
      killsThisWeek: recentCount(row.kills, nowMs),
      lossesThisWeek: recentCount(row.losses, nowMs),
      skippedSeconds: Math.round((Number(row.skippedMs) || 0) / 1000),
    };
  }

  // Phase 5's reputation inputs. corpWalletTotal(corporationID) sums the
  // corp's wallet divisions.
  function reputationInputs(options = {}) {
    const corpWalletTotal = typeof options.corpWalletTotal === "function" ? options.corpWalletTotal : () => 0;
    const corporationIDOf = (context) => toPositiveInt(context && context.corporation && context.corporation.corporationID, 0);
    return [
      {
        id: "wealth",
        evaluate(context) {
          const wealth = Math.max(0, Number(corpWalletTotal(corporationIDOf(context))) || 0);
          const points = wealth > WEALTH_FLOOR_ISK
            ? clamp(Math.round(3 * Math.log10(wealth / WEALTH_FLOOR_ISK)), 0, 10)
            : 0;
          return { points, detail: `Corp wallet ${formatIskShort(wealth)} ISK` };
        },
      },
      {
        id: "kills",
        evaluate(context) {
          const count = recentCount(load(corporationIDOf(context)).kills, Number(context.nowMs) || now());
          return { points: Math.min(10, count), detail: `${count} kill${count === 1 ? "" : "s"} this week` };
        },
      },
      {
        id: "losses",
        evaluate(context) {
          const count = recentCount(load(corporationIDOf(context)).losses, Number(context.nowMs) || now());
          return { points: -Math.min(10, count * 2), detail: `${count} ship${count === 1 ? "" : "s"} lost this week` };
        },
      },
    ];
  }

  return Object.freeze({
    describe,
    recordKill,
    recordLoss,
    recordOp,
    recordSkipped,
    recordWindow,
    reputationInputs,
  });
}

module.exports = {
  ACTIVITY_LABELS,
  MAX_RECENT_WINDOWS,
  RECORD_WINDOW_MS,
  createTreasury,
};
