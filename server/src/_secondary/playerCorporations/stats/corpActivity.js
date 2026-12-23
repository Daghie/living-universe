"use strict";

// What the corp members did: one [CorpActivity] INFO line per working member every ~10 minutes (owner
// request, 24 Nov). Fed by the simulation's window close (note), flushed by its pass (flush). Nothing but
// what the simulation already holds: no store reads or writes. Members with nothing to report collapse into
// one 'idle xN' line per corporation; one batch never prints more than MAX_LINES_PER_BATCH lines.
//
// createCorpActivity({ log, intervalMs, maxLines })
//   note(member, window, summary)   a window closed (window.activity, gross, net, lp, ore, ...)
//   flush(nowMs) -> number of lines logged (0 inside the interval)

const INTERVAL_MS = 10 * 60_000;
const MAX_LINES_PER_BATCH = 30;

const numberWords = (value) => Math.round(Number(value) || 0).toLocaleString("en-US");

function oreWords(ore) {
  const rows = (Array.isArray(ore) ? ore : []).filter((entry) => Number(entry && entry.quantity) > 0);
  if (!rows.length) return "";
  return rows.slice(0, 3).map((entry) => `${numberWords(entry.quantity)} x ${entry.typeName || entry.name || `type ${entry.typeID}`}`).join(", ") +
    (rows.length > 3 ? ` +${rows.length - 3} more` : "");
}

function createCorpActivity({ log = null, intervalMs = INTERVAL_MS, maxLines = MAX_LINES_PER_BATCH } = {}) {
  const members = new Map(); // characterID -> accumulator since the last flush
  let lastFlushMs = null;

  function note(member, window, summary) {
    if (!member || !window) return;
    const key = String(member.characterID);
    const row = members.get(key) || {
      corporationID: member.corporationID, name: String((member.pilot && member.pilot.characterName) || member.characterID),
      windows: 0, worked: 0, net: 0, lp: 0, ore: new Map(), last: null, idleNote: null, buyback: 0,
    };
    row.windows += 1;
    const worked = window.activity && window.activity !== "none";
    if (worked) {
      row.worked += 1;
      row.net += Number(window.net) || 0;
      row.lp += (Number(window.lp) || 0) + (Number(window.lpShare) || 0);
      for (const entry of Array.isArray(window.ore) ? window.ore : []) {
        const id = String(entry.typeID);
        const held = row.ore.get(id) || { typeID: entry.typeID, typeName: entry.typeName || entry.name, quantity: 0 };
        held.quantity += Number(entry.quantity) || 0;
        row.ore.set(id, held);
      }
      if (window.buyback && Number(window.buyback.payment) > 0) row.buyback += Number(window.buyback.payment);
      row.last = { activity: window.activity, summary: summary || "", note: window.note || window.buybackNote || window.minedNote || null,
        mission: window.mission ? `agent ${window.mission.agentID} level ${window.mission.level}` : null };
    } else {
      row.idleNote = window.note || row.idleNote;
    }
    members.set(key, row);
  }

  function lineOf(row) {
    const bits = [`${row.last.activity}`];
    if (row.last.mission) bits.push(`mission ${row.last.mission}`);
    if (row.last.summary) bits.push(row.last.summary);
    const ore = oreWords([...row.ore.values()]);
    if (ore) bits.push(`ore ${ore}`);
    bits.push(`windows=${row.worked}`, `isk=${numberWords(row.net)}`);
    if (row.lp) bits.push(`lp=${numberWords(row.lp)}`);
    if (row.buyback) bits.push(`buyback=${numberWords(row.buyback)}`);
    if (row.last.note) bits.push(`note=${row.last.note}`);
    return `[CorpActivity] corp=${row.corporationID} member=${row.name}: ${bits.join(" | ")}`;
  }

  function flush(nowMs) {
    const at = Number(nowMs) || 0;
    if (lastFlushMs === null) { lastFlushMs = at; return 0; }
    if (at - lastFlushMs < intervalMs) return 0;
    lastFlushMs = at;
    if (!members.size) return 0;
    const byCorp = new Map();
    for (const row of members.values()) {
      const bucket = byCorp.get(row.corporationID) || { busy: [], idle: [] };
      (row.worked > 0 ? bucket.busy : bucket.idle).push(row);
      byCorp.set(row.corporationID, bucket);
    }
    members.clear();
    const lines = [];
    for (const [corporationID, bucket] of byCorp) {
      for (const row of bucket.busy.sort((a, b) => String(a.name).localeCompare(String(b.name)))) lines.push(lineOf(row));
      if (bucket.idle.length) {
        const why = bucket.idle.find((row) => row.idleNote);
        lines.push(`[CorpActivity] corp=${corporationID} idle x${bucket.idle.length}${why ? ` (e.g. ${why.idleNote})` : ""}`);
      }
    }
    const shown = lines.slice(0, maxLines);
    if (lines.length > shown.length) shown.push(`[CorpActivity] ${lines.length - shown.length} more lines not shown (limit ${maxLines} per batch)`);
    if (log && typeof log.info === "function") for (const line of shown) log.info(line);
    return shown.length;
  }

  return { note, flush, INTERVAL_MS: intervalMs };
}

module.exports = { createCorpActivity, INTERVAL_MS, MAX_LINES_PER_BATCH };
