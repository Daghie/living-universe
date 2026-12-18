"use strict";

// Close watch: a staff-started, time-limited CPU profile of the world process that names the
// functions running during each stall.
//
// While a watch runs:
// - V8's sampling profiler runs in this process through node:inspector, in segments of
//   SEGMENT_MS. Segments are labelled console profiles on one profiler: the next starts
//   before the last ends, so the profiler never stops. Starting V8's profiler indexes all
//   loaded code, which froze a loaded runtime for about 1.1 s; a plain Profiler.stop/start per
//   segment paid that every time, while a segment switch here takes under a millisecond.
//   The watch pays it once, when it starts.
// - A HEARTBEAT_MS timer notes every gap of STALL_THRESHOLD_MS or more in the event loop. A slow
//   space tick is such a gap, and so is anything else that blocks the loop (an RPC handler,
//   a save, garbage collection).
// - When a segment ends, each stall in it is cut out of the profile: the functions that used
//   the most time there (own time and total time, with file and line), the commonest call
//   stacks, and the space tick it overlaps with its parts and scene. Captures are kept in
//   memory, written to logs/server-health.log, and stalls of SAVE_PROFILE_MS or more also
//   get a .cpuprofile under logs/tick-profiles that Chrome DevTools or VS Code opens.
//
// The watch always ends by itself after the minutes asked for (at most MAX_MINUTES), and on
// a restart, because it lives only in memory. Profiling costs CPU only while a watch runs.
//
// Profile time and performance.now() are different clocks that run at the same rate. Each
// segment is anchored by performance.now() taken just before it ends, against the profile's
// endTime; measured on this machine, a 200 ms busy stretch lands within 2 ms.

const path = require("path");
const { performance } = require("node:perf_hooks");

const DEFAULT_MINUTES = 15;
const MAX_MINUTES = 60;
const SEGMENT_MS = 10000;
const HEARTBEAT_MS = 10;
const STALL_THRESHOLD_MS = 100;
const SAVE_PROFILE_MS = 250;
const SAMPLING_INTERVAL_US = 1000;
const CAPTURE_LIMIT = 30;
const SAVED_PROFILE_LIMIT = 100;
const FUNCTION_ROW_LIMIT = 8;
const STACK_LIMIT = 3;
const STACK_FRAME_LIMIT = 10;
const MAX_SAMPLE_GAP_US = 10000;
const PROFILE_DIRECTORY = ["logs", "tick-profiles"];
const HEALTH_LOG_RELATIVE_PATH = ["logs", "server-health.log"];
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

const META_FUNCTIONS = new Set(["(root)", "(program)", "(idle)", "(garbage collector)"]);

function roundTenth(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(Math.max(0, number) * 10) / 10 : null;
}

// file:///C:/.../eve.js/server/src/x.js -> server/src/x.js; node:internal stays as is.
function shortUrl(url) {
  if (!url) return "";
  let text = String(url);
  if (text.startsWith("file://")) {
    try {
      text = require("url").fileURLToPath(text);
    } catch (_error) {
      text = text.replace(/^file:\/+/, "");
    }
  }
  const relative = path.relative(REPO_ROOT, text);
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    return relative.split(path.sep).join("/");
  }
  return text.split(path.sep).join("/");
}

function frameOf(node) {
  const frame = (node && node.callFrame) || {};
  const name = frame.functionName || (frame.url ? "(anonymous)" : "(native)");
  const file = shortUrl(frame.url);
  const line = Number.isFinite(frame.lineNumber) && frame.lineNumber >= 0 ? frame.lineNumber + 1 : null;
  return { name, file: file || null, line };
}

function frameKey(frame) {
  return `${frame.name}\u0000${frame.file || ""}\u0000${frame.line || 0}`;
}

function frameText(frame) {
  if (!frame.file) return frame.name;
  return `${frame.name} (${frame.file}${frame.line ? `:${frame.line}` : ""})`;
}

// One profile prepared for cutting: per-sample timestamps (profile microseconds) and parents.
function indexProfile(profile) {
  const nodes = new Map();
  const parents = new Map();
  for (const node of profile.nodes || []) {
    nodes.set(node.id, node);
    for (const child of node.children || []) parents.set(child, node.id);
  }
  const samples = profile.samples || [];
  const deltas = profile.timeDeltas || [];
  const times = new Array(samples.length);
  let time = Number(profile.startTime) || 0;
  for (let index = 0; index < samples.length; index += 1) {
    time += Number(deltas[index]) || 0;
    times[index] = time;
  }
  return { profile, nodes, parents, samples, times };
}

// The samples in (fromUs, toUs], folded into function tables and stacks. Each sample counts
// for the time since the one before it, clipped to the window.
function summarizeWindow(indexed, fromUs, toUs) {
  const { nodes, parents, samples, times, profile } = indexed;
  const self = new Map();
  const total = new Map();
  const leaves = new Map();
  let sampledUs = 0;
  let sampleCount = 0;
  let gcUs = 0;
  let idleUs = 0;
  let programUs = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const at = times[index];
    if (at <= fromUs || at > toUs) continue;
    const previous = index > 0 ? times[index - 1] : Number(profile.startTime) || at;
    const weightUs = Math.min(MAX_SAMPLE_GAP_US, Math.max(0, at - Math.max(previous, fromUs)));
    const node = nodes.get(samples[index]);
    if (!node) continue;
    sampleCount += 1;
    sampledUs += weightUs;
    const leafName = node.callFrame && node.callFrame.functionName;
    if (leafName === "(garbage collector)") gcUs += weightUs;
    else if (leafName === "(idle)") idleUs += weightUs;
    else if (leafName === "(program)") programUs += weightUs;
    const leafFrame = frameOf(node);
    const leafKey = frameKey(leafFrame);
    let row = self.get(leafKey);
    if (!row) self.set(leafKey, (row = { frame: leafFrame, us: 0 }));
    row.us += weightUs;
    leaves.set(node.id, (leaves.get(node.id) || 0) + weightUs);
    // Total time: each function once per sample, however deep it recurses.
    const seen = new Set();
    for (let id = node.id; id !== undefined; id = parents.get(id)) {
      const ancestor = nodes.get(id);
      if (!ancestor) break;
      const frame = frameOf(ancestor);
      if (META_FUNCTIONS.has(frame.name)) continue;
      const key = frameKey(frame);
      if (seen.has(key)) continue;
      seen.add(key);
      let totalRow = total.get(key);
      if (!totalRow) total.set(key, (totalRow = { frame, us: 0 }));
      totalRow.us += weightUs;
    }
  }
  const toRows = (map, skipMeta) => [...map.values()]
    .filter((row) => !(skipMeta && META_FUNCTIONS.has(row.frame.name)))
    .sort((left, right) => right.us - left.us || (frameKey(left.frame) < frameKey(right.frame) ? -1 : 1))
    .slice(0, FUNCTION_ROW_LIMIT)
    .map((row) => ({
      name: row.frame.name,
      file: row.frame.file,
      line: row.frame.line,
      ms: roundTenth(row.us / 1000),
      pct: sampledUs > 0 ? Math.round((row.us / sampledUs) * 1000) / 10 : 0,
    }));
  const stacks = [...leaves.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, STACK_LIMIT)
    .map(([leafID, us]) => {
      const frames = [];
      for (let id = leafID; id !== undefined; id = parents.get(id)) {
        const frame = frameOf(nodes.get(id));
        if (frame.name !== "(root)") frames.push(frameText(frame));
      }
      return {
        ms: roundTenth(us / 1000),
        pct: sampledUs > 0 ? Math.round((us / sampledUs) * 1000) / 10 : 0,
        // Innermost first, so the running function leads.
        frames: frames.slice(0, STACK_FRAME_LIMIT),
        moreFrames: Math.max(0, frames.length - STACK_FRAME_LIMIT),
      };
    });
  return {
    sampleCount,
    sampledMs: roundTenth(sampledUs / 1000),
    gcMs: roundTenth(gcUs / 1000),
    idleMs: roundTenth(idleUs / 1000),
    programMs: roundTenth(programUs / 1000),
    selfFunctions: toRows(self, false),
    totalFunctions: toRows(total, true),
    stacks,
  };
}

// The part of a profile around one window, as a smaller .cpuprofile.
function trimProfile(indexed, fromUs, toUs) {
  const { profile, samples, times } = indexed;
  const keptSamples = [];
  const keptDeltas = [];
  let previous = fromUs;
  for (let index = 0; index < samples.length; index += 1) {
    const at = times[index];
    if (at <= fromUs || at > toUs) continue;
    keptSamples.push(samples[index]);
    keptDeltas.push(at - previous);
    previous = at;
  }
  return {
    nodes: profile.nodes,
    startTime: fromUs,
    endTime: toUs,
    samples: keptSamples,
    timeDeltas: keptDeltas,
  };
}

function defaultInspectorConsole() {
  return require("node:inspector").console;
}

const SEGMENT_TITLE_PREFIX = "evejs-close-watch-";

function defaultCreateSession() {
  const inspector = require("node:inspector");
  const session = new inspector.Session();
  session.connect();
  return session;
}

function defaultLoadSpaceRuntime() {
  return require("../space/runtime");
}

function defaultAppendLog(line) {
  const { resolveDataRootPath } = require("../config/dataRoot");
  require("./rotatingLog").append(resolveDataRootPath(...HEALTH_LOG_RELATIVE_PATH), line);
}

function defaultProfileDirectory() {
  const { resolveDataRootPath } = require("../config/dataRoot");
  return resolveDataRootPath(...PROFILE_DIRECTORY);
}

// Writes off the tick, then keeps only the newest SAVED_PROFILE_LIMIT profiles.
async function defaultSaveProfile(directory, fileName, profile) {
  const fs = require("fs");
  await fs.promises.mkdir(directory, { recursive: true });
  await fs.promises.writeFile(path.join(directory, fileName), JSON.stringify(profile));
  const names = (await fs.promises.readdir(directory))
    .filter((name) => name.endsWith(".cpuprofile"))
    .sort();
  for (const name of names.slice(0, Math.max(0, names.length - SAVED_PROFILE_LIMIT))) {
    await fs.promises.unlink(path.join(directory, name)).catch(() => {});
  }
}

class ServerCpuWatch {
  constructor(options = {}) {
    this._createSession = options.createSession || defaultCreateSession;
    this._inspectorConsole = options.inspectorConsole || defaultInspectorConsole;
    this._perfNow = options.perfNow || (() => performance.now());
    this._nowMs = options.nowMs || (() => Date.now());
    this._setInterval = options.setInterval || setInterval;
    this._clearInterval = options.clearInterval || clearInterval;
    this._loadSpaceRuntime = options.loadSpaceRuntime || defaultLoadSpaceRuntime;
    this._appendLog = options.appendLog || defaultAppendLog;
    this._profileDirectory = options.profileDirectory || defaultProfileDirectory;
    this._saveProfile = options.saveProfile || defaultSaveProfile;
    this._segmentMs = options.segmentMs || SEGMENT_MS;
    this._heartbeatMs = options.heartbeatMs || HEARTBEAT_MS;
    this._describeTick = options.describeTick ||
      ((runtime, summary) => require("./serverHealthMonitor").describeTickSummary(runtime, summary));
    this._session = null;
    this._heartbeat = null;
    this._segmentTimer = null;
    this._segment = null;
    this._segmentNumber = 0;
    this._finishedProfiles = new Map();
    this._pendingStalls = [];
    this._captures = [];
    this._watch = null;
    this._lastWatch = null;
    this._lastHeartbeatPerfMs = 0;
    this._lastError = null;
  }

  isActive() {
    return this._watch !== null;
  }

  // Starts a watch, or extends the running one to `minutes` from now.
  start(options = {}) {
    const minutes = Math.min(MAX_MINUTES, Math.max(1, Math.round(Number(options.minutes) || DEFAULT_MINUTES)));
    const nowMs = this._nowMs();
    if (this._watch) {
      this._watch.endsAtMs = nowMs + minutes * 60000;
      this._watch.minutes = minutes;
      return this.getStatus();
    }
    try {
      this._session = this._createSession();
      this._session.on("Profiler.consoleProfileFinished", (message) => {
        const params = message && message.params;
        if (params && String(params.title || "").startsWith(SEGMENT_TITLE_PREFIX)) {
          this._finishedProfiles.set(params.title, params.profile);
        }
      });
      this._post("Profiler.enable");
      this._post("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL_US });
      // The one slow step: V8 indexes all loaded code when its profiler first starts.
      this._segment = this._beginSegment();
    } catch (error) {
      this._lastError = `could not start the profiler: ${error.message}`;
      this._teardown();
      return this.getStatus();
    }
    this._lastError = null;
    this._watch = {
      startedAtMs: nowMs,
      endsAtMs: nowMs + minutes * 60000,
      minutes,
      startedBy: options.startedBy || null,
      stallCount: 0,
      segmentCount: 0,
    };
    this._pendingStalls = [];
    this._lastHeartbeatPerfMs = this._perfNow();
    this._heartbeat = this._setInterval(() => this._beat(), this._heartbeatMs);
    if (this._heartbeat && typeof this._heartbeat.unref === "function") this._heartbeat.unref();
    this._segmentTimer = this._setInterval(() => this._onSegmentTimer(), this._segmentMs);
    if (this._segmentTimer && typeof this._segmentTimer.unref === "function") this._segmentTimer.unref();
    this._log({ event: "closeWatchStarted", minutes, startedBy: this._watch.startedBy });
    return this.getStatus();
  }

  // Ends the watch; stalls already noted are still cut from the last segment.
  stop(reason = "stopped") {
    if (!this._watch) return this.getStatus();
    try {
      this._finishSegment(false);
    } catch (error) {
      this._lastError = `last segment failed: ${error.message}`;
    }
    const watch = this._watch;
    this._lastWatch = { ...watch, endedAtMs: this._nowMs(), reason };
    this._log({ event: "closeWatchEnded", reason, stallCount: watch.stallCount });
    this._teardown();
    return this.getStatus();
  }

  _teardown() {
    if (this._heartbeat) this._clearInterval(this._heartbeat);
    if (this._segmentTimer) this._clearInterval(this._segmentTimer);
    this._heartbeat = null;
    this._segmentTimer = null;
    if (this._segment) {
      try {
        this._endSegment(this._segment);
      } catch (_error) {
        // ignored: the session is closed next.
      }
    }
    if (this._session) {
      try {
        this._post("Profiler.disable");
      } catch (_error) {
        // ignored: the session is closed next.
      }
      try {
        this._session.disconnect();
      } catch (_error) {
        // ignored
      }
    }
    this._session = null;
    this._segment = null;
    this._finishedProfiles.clear();
    this._watch = null;
    this._pendingStalls = [];
  }

  // The main-thread inspector session answers synchronously.
  _post(method, params) {
    let result = null;
    let failure = null;
    let answered = false;
    this._session.post(method, params || {}, (error, value) => {
      answered = true;
      failure = error || null;
      result = value || null;
    });
    if (failure) throw failure;
    if (!answered) throw new Error(`${method} did not answer synchronously`);
    return result;
  }

  _beginSegment() {
    this._segmentNumber += 1;
    const title = SEGMENT_TITLE_PREFIX + process.pid + "-" + this._segmentNumber;
    this._inspectorConsole().profile(title);
    return { title, perfStartMs: this._perfNow() };
  }

  // Ends one segment; the main-thread session delivers its profile synchronously.
  _endSegment(segment) {
    this._finishedProfiles.delete(segment.title);
    this._inspectorConsole().profileEnd(segment.title);
    const profile = this._finishedProfiles.get(segment.title) || null;
    this._finishedProfiles.delete(segment.title);
    return profile;
  }

  _beat() {
    const nowPerfMs = this._perfNow();
    const gapMs = nowPerfMs - this._lastHeartbeatPerfMs;
    if (gapMs - this._heartbeatMs >= STALL_THRESHOLD_MS && this._watch) {
      this._pendingStalls.push({
        perfStartMs: this._lastHeartbeatPerfMs,
        perfEndMs: nowPerfMs,
        atMs: this._nowMs() - gapMs,
      });
      this._watch.stallCount += 1;
    }
    this._lastHeartbeatPerfMs = nowPerfMs;
  }

  _onSegmentTimer() {
    try {
      if (!this._watch) return;
      if (this._nowMs() >= this._watch.endsAtMs) {
        this.stop("time up");
        return;
      }
      this._finishSegment(true);
    } catch (error) {
      this._lastError = `segment failed: ${error.message}`;
      this.stop("error");
    }
  }

  // Stops the running segment, restarts it at once when `restart`, then cuts the stalls.
  _finishSegment(restart) {
    if (!this._segment || !this._session) return;
    // Notice a stall still in progress (this timer may itself be the late one).
    this._beat();
    const segment = this._segment;
    // The next segment starts first, so the profiler keeps running.
    const next = restart ? this._beginSegment() : null;
    const perfStopMs = this._perfNow();
    const profile = this._endSegment(segment);
    this._segment = next;
    if (this._watch) this._watch.segmentCount += 1;
    const stalls = this._pendingStalls.filter((stall) => stall.perfStartMs < perfStopMs);
    this._pendingStalls = this._pendingStalls.filter((stall) => stall.perfStartMs >= perfStopMs);
    if (!profile || stalls.length === 0) return;
    const indexed = indexProfile(profile);
    const toProfileUs = (perfMs) => Number(profile.endTime) - (perfStopMs - perfMs) * 1000;
    let runtime = null;
    try {
      runtime = this._loadSpaceRuntime();
    } catch (_error) {
      runtime = null;
    }
    for (const stall of stalls) {
      const fromPerfMs = Math.max(stall.perfStartMs, segment.perfStartMs);
      const toPerfMs = Math.min(stall.perfEndMs, perfStopMs);
      if (toPerfMs <= fromPerfMs) continue;
      this._capture(indexed, stall, toProfileUs(fromPerfMs), toProfileUs(toPerfMs), runtime, {
        partial: fromPerfMs > stall.perfStartMs || toPerfMs < stall.perfEndMs,
      });
    }
  }

  _matchTick(runtime, stall) {
    const summaries = runtime && Array.isArray(runtime._recentTickSummaries)
      ? runtime._recentTickSummaries
      : [];
    let best = null;
    let bestOverlapMs = 0;
    for (const summary of summaries) {
      const start = Number(summary && summary.perfStartMs);
      const end = Number(summary && summary.perfEndMs);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const overlapMs = Math.min(end, stall.perfEndMs) - Math.max(start, stall.perfStartMs);
      if (overlapMs > bestOverlapMs) {
        best = summary;
        bestOverlapMs = overlapMs;
      }
    }
    if (!best) return null;
    let described = null;
    try {
      described = this._describeTick(runtime, best);
    } catch (_error) {
      described = { durationMs: roundTenth(best.tickDurationMs) };
    }
    return { ...described, overlapMs: roundTenth(bestOverlapMs) };
  }

  _capture(indexed, stall, fromUs, toUs, runtime, { partial }) {
    const durationMs = roundTenth(stall.perfEndMs - stall.perfStartMs);
    const summary = summarizeWindow(indexed, fromUs, toUs);
    const capture = {
      atMs: Math.round(stall.atMs),
      durationMs,
      partial,
      tick: this._matchTick(runtime, stall),
      ...summary,
      profileFile: null,
    };
    if (durationMs >= SAVE_PROFILE_MS) {
      const stamp = new Date(capture.atMs).toISOString().replace(/[:.]/g, "-");
      const fileName = `${stamp}-${Math.round(durationMs)}ms.cpuprofile`;
      capture.profileFile = `${PROFILE_DIRECTORY.join("/")}/${fileName}`;
      const padUs = 20000;
      const trimmed = trimProfile(indexed, fromUs - padUs, toUs + padUs);
      Promise.resolve()
        .then(() => this._saveProfile(this._profileDirectory(), fileName, trimmed))
        .catch((error) => {
          this._lastError = `could not save ${fileName}: ${error.message}`;
        });
    }
    this._captures.push(capture);
    while (this._captures.length > CAPTURE_LIMIT) this._captures.shift();
    this._log({ event: "cpuCapture", ...capture });
  }

  _log(record) {
    try {
      this._appendLog(`${JSON.stringify({ time: new Date(this._nowMs()).toISOString(), ...record })}\n`);
    } catch (_error) {
      // ignored: a failed log write must not stop the watch.
    }
  }

  getStatus() {
    const watch = this._watch;
    return {
      active: Boolean(watch),
      startedAtMs: watch ? watch.startedAtMs : null,
      endsAtMs: watch ? watch.endsAtMs : null,
      minutes: watch ? watch.minutes : null,
      stallCount: watch ? watch.stallCount : 0,
      segmentCount: watch ? watch.segmentCount : 0,
      lastWatch: this._lastWatch,
      lastError: this._lastError,
      segmentMs: this._segmentMs,
      stallThresholdMs: STALL_THRESHOLD_MS,
      saveProfileMs: SAVE_PROFILE_MS,
      maxMinutes: MAX_MINUTES,
      // Newest first.
      captures: this._captures.slice().reverse(),
    };
  }
}

let sharedWatch = null;

function getServerCpuWatch() {
  if (!sharedWatch) sharedWatch = new ServerCpuWatch();
  return sharedWatch;
}

module.exports = {
  DEFAULT_MINUTES,
  MAX_MINUTES,
  SAVE_PROFILE_MS,
  SEGMENT_MS,
  STALL_THRESHOLD_MS,
  ServerCpuWatch,
  getServerCpuWatch,
  _testing: {
    indexProfile,
    shortUrl,
    summarizeWindow,
    trimProfile,
  },
};
