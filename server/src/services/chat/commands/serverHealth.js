"use strict";

// /health: the in-game view of the server health monitor (utils/serverHealthMonitor.js).
//
// Two outputs, because the stock client shows a slash command in two places:
// - Chat gets a one-line summary as a system message. The chat window sends the command's
//   return value only to the client log (chat/client/slash_command.py).
// - The return value is an HTML report. The GM Slash Console (Insider > Tools > Slash
//   Console, eve/devtools/script/svc_slash.py) prints it in its output window. That console
//   applies str() to the result and cuts it at 5000 characters, so the report stays ASCII
//   and is kept under REPORT_CHARACTER_BUDGET.

const { handledResult } = require("./commandReplies");
const { hasStaffDebugRole } = require("./commandAccess");
const {
  STATUS_DEGRADED,
  STATUS_HEALTHY,
  STATUS_STALLED,
  getServerHealthMonitor,
} = require("../../../utils/serverHealthMonitor");
const { getServerCpuWatch } = require("../../../utils/serverCpuWatch");
const defaultSyncSaveStats = require("../../../gameStore/syncSaveStats");

const REPORT_CHARACTER_BUDGET = 4700;
const SUMMARY_RECENT_SAMPLES = 10;
const HISTORY_SAMPLES = 30;
const SUMMARY_INCIDENTS = 3;
const SCENE_KIND_LIMIT = 5;
const CAPTURE_REPORT_LIMIT = 5;
const SYNC_SAVE_REPORT_LIMIT = 25;
const SYNC_SAVE_SUMMARY_SITES = 3;
const USAGE = "Usage: /health [scenes|history|incidents|captures|saves] or /health watch [minutes|off]" +
  " or /health saves reset";

const COLOR_LABEL = "#8fd8ff";
const COLOR_MUTED = "#a6adb8";
const STATUS_COLORS = Object.freeze({
  [STATUS_HEALTHY]: "#71e6a3",
  [STATUS_DEGRADED]: "#ffd166",
  [STATUS_STALLED]: "#ff6b6b",
});

function ascii(text) {
  return String(text).replace(/[^\x20-\x7e]/g, "?");
}

function escapeHtml(text) {
  return ascii(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function color(hex, text) {
  return `<font color="${hex}">${text}</font>`;
}

function statusText(status) {
  return color(STATUS_COLORS[status] || COLOR_MUTED, String(status || "unknown").toUpperCase());
}

function formatMs(value) {
  const number = Number(value);
  if (value === null || value === undefined || !Number.isFinite(number)) return "-";
  if (number >= 1000) return `${(number / 1000).toFixed(2)} s`;
  return `${Math.round(number)} ms`;
}

function formatDuration(ms) {
  const number = Number(ms);
  if (!Number.isFinite(number) || number < 0) return "-";
  let seconds = Math.floor(number / 1000);
  const hours = Math.floor(seconds / 3600);
  seconds -= hours * 3600;
  const minutes = Math.floor(seconds / 60);
  seconds -= minutes * 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

function formatCount(value) {
  const number = Number(value);
  return value === null || value === undefined || !Number.isFinite(number)
    ? "-"
    : String(Math.round(number));
}

// EVE time is UTC.
function formatClock(ms) {
  const number = Number(ms);
  return Number.isFinite(number) && number > 0
    ? new Date(number).toISOString().slice(11, 19)
    : "--:--:--";
}

function formatJumps(jumps) {
  const entries = Object.entries(jumps || {});
  if (entries.length === 0) return "";
  return ` | jumps: ${entries.map(([kind, count]) => `${escapeHtml(kind)} x${count}`).join(", ")}`;
}

function bar(value, maximum, width = 12) {
  const number = Math.max(0, Number(value) || 0);
  const top = Math.max(number, Number(maximum) || 0);
  if (top <= 0) return ".".repeat(width);
  const filled = Math.min(width, Math.round((number / top) * width));
  return "#".repeat(filled) + ".".repeat(width - filled);
}

// Joins lines with <br>, stopping before the Slash Console's cut-off.
function joinWithinBudget(lines, budget = REPORT_CHARACTER_BUDGET) {
  const kept = [];
  let length = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = `${lines[index]}<br>`;
    if (length + line.length > budget) {
      kept.push(color(COLOR_MUTED, `... ${lines.length - index} more lines not shown`) + "<br>");
      break;
    }
    kept.push(line);
    length += line.length;
  }
  return kept.join("");
}

function sampleLine(sample, maximumLag) {
  const lag = Math.max(sample.eventLoopDelayMaxMs || 0, sample.tickLatenessMaxMs || 0);
  return color(
    STATUS_COLORS[sample.status] || COLOR_MUTED,
    `${formatClock(sample.atMs)} ${bar(lag, maximumLag)} loop ${formatMs(sample.eventLoopDelayMaxMs)}` +
      ` | tick ${formatMs(sample.tickDurationMaxMs)} late ${formatMs(sample.tickLatenessMaxMs)}` +
      ` | cpu ${formatCount(sample.cpuPercent)}%${formatJumps(countJumps(sample.jumps))}`,
  );
}

function countJumps(kinds) {
  const counts = {};
  for (const kind of kinds || []) counts[kind] = (counts[kind] || 0) + 1;
  return counts;
}

function sampleLines(history, count) {
  const recent = history.slice(-count);
  const maximumLag = Math.max(
    0,
    ...recent.map((sample) => Math.max(sample.eventLoopDelayMaxMs || 0, sample.tickLatenessMaxMs || 0)),
  );
  return recent.map((sample) => sampleLine(sample, maximumLag));
}

function incidentLine(incident, nowMs) {
  const duration = incident.endedAtMs === null
    ? `${formatDuration(nowMs - incident.startedAtMs)} so far`
    : formatDuration(incident.durationMs);
  return `${formatClock(incident.startedAtMs)} ${statusText(incident.worstStatus)} ${duration}` +
    ` | loop ${formatMs(incident.peakEventLoopDelayMs)}` +
    ` | tick ${formatMs(incident.peakTickDurationMs)} late ${formatMs(incident.peakTickLatenessMs)}` +
    ` | cpu ${formatCount(incident.peakCpuPercent)}%` +
    ` | ${formatCount(incident.sceneCount)} scenes, ${formatCount(incident.sessionCount)} sessions` +
    formatJumps(incident.jumps) +
    (incident.causes && incident.causes.length > 0 ? ` | tick time: ${formatParts(incident.causes)}` : "") +
    (incident.slowestTick ? ` | slowest ${formatSlowestTick(incident.slowestTick)}` : "");
}

// "npc 62%, drone 20%": the largest parts of a tick breakdown.
function formatParts(rows, limit = 3) {
  return (rows || [])
    .filter((row) => row && row.label !== "(rest)")
    .slice(0, limit)
    .map((row) => `${escapeHtml(row.label)} ${formatCount(row.pct)}%`)
    .join(", ");
}

function formatSlowestTick(slowest) {
  if (!slowest) return "";
  let text = `${formatMs(slowest.durationMs)} tick`;
  const scene = slowest.scene;
  if (scene) {
    const name = scene.private ? "a private scene" : escapeHtml(scene.systemName || String(scene.systemID));
    text += `, mostly ${name} (${formatMs(scene.workMs)}` +
      (scene.topLabel ? `, ${escapeHtml(scene.topLabel)} ${formatMs(scene.topMs)}` : "") + ")";
  }
  return text;
}

function incidentLines(snapshot, limit) {
  const all = snapshot.incidents.slice();
  if (snapshot.openIncident) all.push(snapshot.openIncident);
  return all.slice(-limit).reverse().map((incident) => incidentLine(incident, snapshot.nowMs));
}

function headerLine(snapshot) {
  return `${color(COLOR_LABEL, "SERVER HEALTH")} ${statusText(snapshot.status)}` +
    ` for ${formatDuration(snapshot.nowMs - (snapshot.statusSinceMs || snapshot.nowMs))}` +
    color(COLOR_MUTED, ` | ${formatClock(snapshot.nowMs)} UTC`);
}

function buildSummaryReport(snapshot, closeWatchStatus = null) {
  const latest = snapshot.latest || {};
  const window = snapshot.window;
  const thresholds = snapshot.thresholds;
  const windowLabel = formatDuration(window.sampleCount * snapshot.sampleIntervalMs);
  const lines = [
    headerLine(snapshot),
    `${color(COLOR_LABEL, "Event loop:")} worst ${formatMs(latest.eventLoopDelayMaxMs)},` +
      ` p99 ${formatMs(latest.eventLoopDelayP99Ms)} (last sample)` +
      ` | worst ${formatMs(window.worstEventLoopDelayMs)} in ${windowLabel}`,
    `${color(COLOR_LABEL, "Runtime tick:")} worst ${formatMs(latest.tickDurationMaxMs)},` +
      ` late ${formatMs(latest.tickLatenessMaxMs)}, target ${formatMs(latest.targetTickIntervalMs)},` +
      ` ${formatCount(latest.tickCount)} ticks` +
      ` | worst ${formatMs(window.worstTickDurationMs)} / late ${formatMs(window.worstTickLatenessMs)} in ${windowLabel}`,
    `${color(COLOR_LABEL, "Tick time (10 s):")} ${formatParts(
      snapshot.breakdown && snapshot.breakdown.recent && snapshot.breakdown.recent.rows, 5) || "none yet"}` +
      (snapshot.breakdown && snapshot.breakdown.slowestTick
        ? ` | slowest ${formatSlowestTick(snapshot.breakdown.slowestTick)}`
        : ""),
    `${color(COLOR_LABEL, "Process:")} CPU ${formatCount(latest.cpuPercent)}% (all threads)` +
      ` | RSS ${formatCount(latest.rssMb)} MB | heap ${formatCount(latest.heapUsedMb)} MB` +
      ` | peak RSS ${formatCount(window.peakRssMb)} MB`,
    `${color(COLOR_LABEL, "World:")} ${formatCount(latest.sceneCount)} scenes,` +
      ` ${formatCount(latest.tickedSceneCount)} ticking | ${formatCount(latest.sessionCount)} sessions,` +
      ` ${formatCount(latest.inSpaceCount)} in space`,
    `${color(COLOR_LABEL, "Last " + windowLabel + ":")} ${window.unhealthySamples} of` +
      ` ${window.sampleCount} samples not healthy`,
    color(COLOR_MUTED,
      `Thresholds (degraded / stalled): loop ${formatMs(thresholds.degradedEventLoopDelayMs)} /` +
      ` ${formatMs(thresholds.stalledEventLoopDelayMs)}, tick ${formatMs(thresholds.degradedTickDurationMs)} /` +
      ` ${formatMs(thresholds.stalledTickDurationMs)}, late ${formatMs(thresholds.degradedTickLatenessMs)} /` +
      ` ${formatMs(thresholds.stalledTickLatenessMs)}`),
  ];
  if (closeWatchStatus) lines.push(closeWatchLine(closeWatchStatus, snapshot.nowMs));
  lines.push("", color(COLOR_LABEL, "RECENT INCIDENTS"));
  const incidents = incidentLines(snapshot, SUMMARY_INCIDENTS);
  lines.push(...(incidents.length > 0 ? incidents : [color(COLOR_MUTED, "None since the server started.")]));
  lines.push("", color(COLOR_LABEL, `LAST ${SUMMARY_RECENT_SAMPLES} SAMPLES`));
  lines.push(...sampleLines(snapshot.history, SUMMARY_RECENT_SAMPLES));
  lines.push("", color(COLOR_MUTED,
    "More: /health scenes | history | incidents | captures | saves | watch 15 (CPU-profile stalls)"));
  return joinWithinBudget(lines);
}

function buildHistoryReport(snapshot) {
  const lines = [
    headerLine(snapshot),
    color(COLOR_MUTED, `Last ${HISTORY_SAMPLES} samples, one per ${formatMs(snapshot.sampleIntervalMs)}; bars show relative lag.`),
    ...sampleLines(snapshot.history, HISTORY_SAMPLES),
  ];
  return joinWithinBudget(lines);
}

function buildIncidentsReport(snapshot) {
  const incidents = incidentLines(snapshot, Number.MAX_SAFE_INTEGER);
  const lines = [
    headerLine(snapshot),
    color(COLOR_MUTED, "Newest first. The full record is in logs/server-health.log."),
    ...(incidents.length > 0 ? incidents : [color(COLOR_MUTED, "None since the server started.")]),
  ];
  return joinWithinBudget(lines);
}

function buildScenesReport(snapshot, breakdown) {
  const lines = [headerLine(snapshot)];
  if (!breakdown.available) {
    lines.push(color(COLOR_MUTED, "The space runtime is not loaded."));
    return joinWithinBudget(lines);
  }
  lines.push(color(COLOR_MUTED,
    `${breakdown.scenes.length} solar systems loaded` +
    (breakdown.otherSceneCount > 0 ? `, plus ${breakdown.otherSceneCount} other scenes` : "") +
    ". Busiest tick work first."));
  for (const scene of breakdown.scenes) {
    const kinds = Object.entries(scene.byKind)
      .sort((left, right) => right[1] - left[1])
      .slice(0, SCENE_KIND_LIMIT)
      .map(([kind, count]) => `${escapeHtml(kind)} ${count}`)
      .join(", ");
    const name = escapeHtml(scene.systemName || "Unknown");
    lines.push(
      `${color(COLOR_LABEL, `${name} (${scene.systemID})`)} tick work ${formatMs(scene.lastTickWorkMs)}` +
        ` | ${scene.sessionCount} sessions | ${scene.npcCount} NPCs` +
        ` | ${scene.dynamicCount} dynamic${kinds ? ` (${kinds})` : ""} | ${scene.staticCount} static`,
    );
  }
  return joinWithinBudget(lines);
}

function formatFunction(row) {
  const place = row.file ? ` ${row.file}${row.line ? `:${row.line}` : ""}` : "";
  return `${escapeHtml(row.name)}${escapeHtml(place)} ${formatMs(row.ms)}`;
}

function closeWatchLine(status, nowMs) {
  if (status.active) {
    return `${color(COLOR_LABEL, "Close watch:")} on, ${formatDuration(status.endsAtMs - nowMs)} left` +
      ` | ${status.stallCount} stalls of ${formatMs(status.stallThresholdMs)}+ | results every` +
      ` ${formatMs(status.segmentMs)}`;
  }
  const last = status.lastWatch;
  return `${color(COLOR_LABEL, "Close watch:")} off` +
    (last ? color(COLOR_MUTED, ` | last ended ${formatClock(last.endedAtMs)} (${escapeHtml(last.reason)})`) : "") +
    (status.lastError ? ` | ${escapeHtml(status.lastError)}` : "");
}

function captureLines(capture) {
  const tick = capture.tick;
  const where = tick
    ? `space tick ${formatSlowestTick(tick)}`
    : "outside the space tick";
  const lines = [
    `${formatClock(capture.atMs)} ${color(COLOR_LABEL, formatMs(capture.durationMs) + " stall")} | ${where}` +
      (capture.gcMs > 0 ? ` | GC ${formatMs(capture.gcMs)}` : "") +
      (capture.partial ? color(COLOR_MUTED, " | partly outside the profile") : ""),
    `  own time: ${(capture.selfFunctions || []).slice(0, 4).map(formatFunction).join(", ") || "-"}`,
    `  total: ${(capture.totalFunctions || []).slice(0, 4).map(formatFunction).join(", ") || "-"}`,
  ];
  if (capture.profileFile) lines.push(color(COLOR_MUTED, `  profile: ${escapeHtml(capture.profileFile)}`));
  return lines;
}

function buildCapturesReport(snapshot, status) {
  const lines = [headerLine(snapshot), closeWatchLine(status, snapshot.nowMs)];
  const captures = (status.captures || []).slice(0, CAPTURE_REPORT_LIMIT);
  if (captures.length === 0) {
    lines.push(color(COLOR_MUTED, status.active
      ? "No stalls captured yet. Results arrive at the end of each profile segment."
      : "No captures. Start one with /health watch 15."));
  }
  for (const capture of captures) lines.push(...captureLines(capture));
  lines.push(color(COLOR_MUTED, "Newest first. Every capture is also in logs/server-health.log."));
  return joinWithinBudget(lines);
}

function formatFineMs(value) {
  const number = Number(value);
  if (value === null || value === undefined || !Number.isFinite(number)) return "-";
  if (number >= 1000) return `${(number / 1000).toFixed(2)} s`;
  return number >= 10 ? `${Math.round(number)} ms` : `${number.toFixed(2)} ms`;
}

function syncSaveTotalsText(stats) {
  return `${formatCount(stats.calls)} synchronous saves from ${formatCount(stats.siteCount)} sites since` +
    ` ${formatClock(stats.sinceMs)} UTC (${formatDuration(stats.nowMs - stats.sinceMs)}):` +
    ` ${formatFineMs(stats.blockedMs)} blocked, longest ${formatFineMs(stats.maxMs)},` +
    ` ${formatCount(stats.rows)} rows`;
}

function syncSaveSiteLine(row) {
  const tables = (row.tables || []).map((entry) => entry.table).join(", ") +
    (row.tableCount > (row.tables || []).length ? ", ..." : "");
  const via = (row.via || []).slice(0, 2).map((entry) => escapeHtml(entry.site)).join(", ");
  return `${color(COLOR_LABEL, escapeHtml(row.site))}${row.fn ? color(COLOR_MUTED, ` ${escapeHtml(row.fn)}`) : ""}` +
    ` | ${formatCount(row.calls)} x, ${formatFineMs(row.blockedMs)} total, mean ${formatFineMs(row.meanMs)},` +
    ` max ${formatFineMs(row.maxMs)}, ${formatCount(row.rows)} rows | ${escapeHtml(tables || "-")}` +
    (via ? color(COLOR_MUTED, ` | from ${via}`) : "");
}

function buildSyncSavesReport(snapshot, stats) {
  const lines = [
    headerLine(snapshot),
    syncSaveTotalsText(stats),
    color(COLOR_MUTED, "Saves that blocked the game thread (flushAllSync). Gameplay saves only on the" +
      " 2 s slot, on the worker, so during play this stays empty. /health saves reset starts the counts again."),
    ...stats.sites.map(syncSaveSiteLine),
  ];
  if (stats.sites.length === 0) lines.push(color(COLOR_MUTED, "None since the counts started."));
  return joinWithinBudget(lines);
}

function syncSaveChatSummary(stats) {
  const top = stats.sites.slice(0, SYNC_SAVE_SUMMARY_SITES)
    .map((row) => `${ascii(row.site)} ${formatCount(row.calls)} x ${formatFineMs(row.blockedMs)}`)
    .join("; ");
  return `${ascii(syncSaveTotalsText(stats))}.${top ? ` Most blocked: ${top}.` : ""}`;
}

function handleSyncSavesCommand(words, reply, snapshot, syncSaveStats) {
  if (words[1] === "reset") {
    syncSaveStats.reset();
    return reply("Synchronous save counts reset.");
  }
  const stats = syncSaveStats.getSnapshot({ limit: SYNC_SAVE_REPORT_LIMIT });
  return { ...reply(syncSaveChatSummary(stats)), returnValue: buildSyncSavesReport(snapshot, stats) };
}

function handleWatchCommand(session, words, reply, snapshot, cpuWatch) {
  const argument = words[1] || "";
  let status;
  if (argument === "off" || argument === "stop" || argument === "0") {
    status = cpuWatch.stop("stopped by staff");
    return { ...reply("Close watch stopped."), returnValue: buildCapturesReport(snapshot, status) };
  }
  if (argument === "") {
    status = cpuWatch.getStatus();
    return { ...reply(status.active ? "Close watch is on." : "Close watch is off."), returnValue: buildCapturesReport(snapshot, status) };
  }
  const minutes = Number(argument);
  if (!Number.isFinite(minutes) || minutes <= 0) return reply(USAGE);
  status = cpuWatch.start({ minutes, startedBy: Number(session && session.characterID) || null });
  if (!status.active) {
    return reply(`Close watch could not start: ${status.lastError || "unknown error"}`);
  }
  return {
    ...reply(`Close watch on for ${status.minutes} min: the server is CPU-profiled and each stall of` +
      ` ${status.stallThresholdMs} ms or more is named by function. /health captures shows them.`),
    returnValue: buildCapturesReport(snapshot, status),
  };
}

function buildChatSummary(snapshot, { includeHint = true } = {}) {
  const latest = snapshot.latest || {};
  const summary = `Server health: ${String(snapshot.status).toUpperCase()} for` +
    ` ${formatDuration(snapshot.nowMs - (snapshot.statusSinceMs || snapshot.nowMs))}` +
    ` | loop ${formatMs(latest.eventLoopDelayMaxMs)} | tick ${formatMs(latest.tickDurationMaxMs)}` +
    ` (late ${formatMs(latest.tickLatenessMaxMs)}) | CPU ${formatCount(latest.cpuPercent)}%` +
    ` | RSS ${formatCount(latest.rssMb)} MB | ${snapshot.window.unhealthySamples} unhealthy samples` +
    ` in ${formatDuration(snapshot.window.sampleCount * snapshot.sampleIntervalMs)}.`;
  if (!includeHint) return summary;
  return `${summary} Full report: open the Slash Console from the Insider Tools menu and run /health there,` +
    " or turn on serverHealthWindowEnabled for the Server Health window.";
}

// The in-game window exists only when serverHealthWindowEnabled was on at the client's login.
function openWindow(session, tab) {
  try {
    return require("../../serverHealth/serverHealthClientDelivery").requestServerHealthWindowOpen(session, tab);
  } catch (_error) {
    return false;
  }
}

function handleServerHealthCommand(
  session,
  argumentText,
  chatHub,
  options,
  monitor = getServerHealthMonitor(),
  cpuWatch = getServerCpuWatch(),
  syncSaveStats = defaultSyncSaveStats,
) {
  const reply = (message) => handledResult(chatHub, session, options, message);
  if (!hasStaffDebugRole(session)) {
    return reply("/health requires a staff/admin role.");
  }
  const words = String(argumentText || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const view = words[0] || "";
  if (!["", "scenes", "history", "incidents", "captures", "saves", "watch"].includes(view) ||
    (view === "saves" ? words.length > 2 || (words.length === 2 && words[1] !== "reset")
      : view !== "watch" && words.length > 1)) {
    return reply(USAGE);
  }
  if (!monitor.isRunning()) {
    monitor.start();
    return reply("The server health sampler was not running and has started now. Run /health again in a few seconds.");
  }

  const snapshot = monitor.getSnapshot();
  if (view === "watch") return handleWatchCommand(session, words, reply, snapshot, cpuWatch);
  if (view === "saves" && words[1] === "reset") return handleSyncSavesCommand(words, reply, snapshot, syncSaveStats);
  const windowTab = ["scenes", "incidents", "captures", "saves"].includes(view) ? view : "overview";
  if (openWindow(session, windowTab)) {
    if (view === "saves") {
      const stats = syncSaveStats.getSnapshot({ limit: SYNC_SAVE_REPORT_LIMIT });
      return {
        ...reply(`Opening the Server Health window. ${syncSaveChatSummary(stats)}`),
        returnValue: buildSyncSavesReport(snapshot, stats),
      };
    }
    return {
      ...reply(`Opening the Server Health window. ${buildChatSummary(snapshot, { includeHint: false })}`),
      returnValue: buildSummaryReport(snapshot, cpuWatch.getStatus()),
    };
  }
  let report;
  if (view === "scenes") report = buildScenesReport(snapshot, monitor.getSceneBreakdown());
  else if (view === "history") report = buildHistoryReport(snapshot);
  else if (view === "incidents") report = buildIncidentsReport(snapshot);
  else if (view === "captures") report = buildCapturesReport(snapshot, cpuWatch.getStatus());
  else if (view === "saves") return handleSyncSavesCommand(words, reply, snapshot, syncSaveStats);
  else report = buildSummaryReport(snapshot, cpuWatch.getStatus());

  return { ...reply(buildChatSummary(snapshot)), returnValue: report };
}

module.exports = {
  REPORT_CHARACTER_BUDGET,
  buildCapturesReport,
  buildChatSummary,
  buildHistoryReport,
  buildIncidentsReport,
  buildScenesReport,
  buildSummaryReport,
  buildSyncSavesReport,
  handleServerHealthCommand,
};
