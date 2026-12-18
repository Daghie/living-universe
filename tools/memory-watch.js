"use strict";

// Passive recorder: reads telemetry and OS counters. Never imports server code,
// attaches a debugger, requests diagnostic reports, or opens the game database.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const readline = require("node:readline");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const execFileAsync = promisify(execFile);
const MIB = 1024 * 1024;
const HELP = `Passive server memory recorder

  node tools/memory-watch.js watch --root <played-checkout>
  node tools/memory-watch.js mark --root <played-checkout> --label map-open
  node tools/memory-watch.js report --root <played-checkout>
  node tools/memory-watch.js stop --root <played-checkout>
  node tools/memory-watch.js doctor --root <played-checkout>

watch: wait for fresh telemetry, record every 10 seconds, Ctrl+C saves a report.
mark: label subsequent samples in the latest recording; does not change the game.
report: refresh report.md and report.json, including while recording.
stop: stop only the recorder, with a final report; never stops the game.
doctor: check telemetry and OS-counter access without starting the game.

Options:
  --root PATH                 Server checkout, defaults to current directory
  --telemetry PATH            Override _local/runtime-performance/latest.json
  --label TEXT                Initial phase, defaults to baseline
  --run PATH                  Specific recording directory for mark/report
  --interval-seconds N        Poll interval, 10 by default, minimum 5
  --duration-minutes N        Optional recording limit, otherwise Ctrl+C
  --warmup-minutes N          Exclude first N minutes of process uptime, default 10

Outputs: <root>/_local/memory-runs/<timestamp>/ . No debugger, reports API,
heap dumps, forced GC, server configuration changes, or automatic restarts.
`;

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const args = { command: argv[0] || "watch", root: process.cwd(), label: "baseline",
    intervalSeconds: 10, warmupMinutes: 10 };
  const names = { "--root": "root", "--telemetry": "telemetry", "--label": "label",
    "--run": "run", "--interval-seconds": "intervalSeconds",
    "--duration-minutes": "durationMinutes", "--warmup-minutes": "warmupMinutes" };
  if (!["watch", "mark", "report", "doctor", "stop"].includes(args.command)) throw new Error("Unknown command. Use --help.");
  for (let i = 1; i < argv.length; i += 2) {
    const key = names[argv[i]];
    if (!key || !argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`Invalid option: ${argv[i]}`);
    args[key] = argv[i + 1];
  }
  for (const key of ["intervalSeconds", "warmupMinutes", "durationMinutes"]) {
    if (args[key] === undefined) continue;
    args[key] = Number(args[key]);
    if (!Number.isFinite(args[key]) || args[key] < 0 ||
        (key === "intervalSeconds" && args[key] < 5) ||
        (key === "durationMinutes" && args[key] === 0)) throw new Error(`Invalid ${key}`);
  }
  if (!args.label.trim() || args.label.length > 120 || /[\r\n]/.test(args.label)) throw new Error("Label must be 1-120 characters on one line.");
  if (args.command === "mark" && !argv.includes("--label")) throw new Error("mark requires --label");
  args.root = path.resolve(args.root);
  args.telemetry = path.resolve(args.telemetry || path.join(args.root, "_local/runtime-performance/latest.json"));
  return args;
}

const finite = (value) => typeof value === "number" && Number.isFinite(value) ? value : null;
const sum = (values) => values.every((v) => finite(v) !== null) ? values.reduce((a, b) => a + b, 0) : null;
function validateSnapshot(snapshot, now = Date.now()) {
  const p = snapshot?.process;
  if (!Number.isSafeInteger(p?.pid) || p.pid <= 0 || finite(p.uptimeSeconds) === null || p.uptimeSeconds < 0 ||
      finite(snapshot.capturedAtMs) === null || finite(p.rssBytes) === null || finite(p.heapTotalBytes) === null) {
    return "invalid telemetry schema";
  }
  const age = now - snapshot.capturedAtMs;
  if (age > 60000) return "telemetry is stale; waiting for the server";
  if (age < -10000) return "telemetry timestamp is in the future";
  return null;
}

async function sampleProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid process ID");
  if (process.platform === "win32") {
    const script = "$ErrorActionPreference='Stop'; $p=Get-Process -Id " + pid +
      " -ErrorAction SilentlyContinue; if ($null -eq $p) { '{\"alive\":false}'; exit 0 }; " +
      "[pscustomobject]@{alive=$true;name=$p.ProcessName;pid=$p.Id;" +
      "startedAtMs=([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds();" +
      "workingSetBytes=$p.WorkingSet64;privateBytes=$p.PrivateMemorySize64;" +
      "virtualBytes=$p.VirtualMemorySize64;handles=$p.HandleCount;threads=$p.Threads.Count;" +
      "cpuSeconds=$p.TotalProcessorTime.TotalSeconds} | ConvertTo-Json -Compress";
    const result = await execFileAsync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 8000, maxBuffer: 65536 });
    return { ...JSON.parse(result.stdout.trim()), sampledAtMs: Date.now(), source: "Get-Process" };
  }
  try { process.kill(pid, 0); } catch (error) {
    if (error.code === "ESRCH") return { alive: false };
    throw error;
  }
  if (process.platform === "linux") {
    const status = await fs.promises.readFile(`/proc/${pid}/status`, "utf8");
    const kb = (key) => { const m = status.match(new RegExp(`^${key}:\\s+(\\d+)`, "m")); return m ? Number(m[1]) * 1024 : null; };
    return { alive: true, pid, workingSetBytes: kb("VmRSS"), privateBytes: null,
      virtualBytes: kb("VmSize"), sampledAtMs: Date.now(), source: "/proc/status" };
  }
  return { alive: true, pid, privateBytes: null, sampledAtMs: Date.now(), source: "existence check only" };
}

function normalize(snapshot, processSample, phase, segment, now = Date.now()) {
  const p = snapshot.process;
  const native = p.nativeAttribution || {};
  const workers = native.workers || {};
  const complete = workers.available === true && Number.isInteger(workers.workerCount) &&
    workers.workerCount === workers.reportingCount &&
    (!workers.pools || workers.pools.every((pool) => !pool.error &&
      (pool.workers || []).every((worker) => finite(worker.ageMs) !== null && worker.ageMs <= 15000)));
  const workerHeap = complete ? finite(workers.totals?.heapTotalBytes) : null;
  const mainExternal = finite(p.externalBytes);
  const workerExternal = complete ? finite(workers.totals?.externalBytes) : null;
  const tracked = sum([p.heapTotalBytes, mainExternal, workerHeap, workerExternal]);
  return { type: "sample", capturedAtMs: snapshot.capturedAtMs, observedAtMs: now,
    telemetryAgeMs: now - snapshot.capturedAtMs, pid: p.pid, uptimeSeconds: p.uptimeSeconds,
    segment, phase, rssBytes: p.rssBytes, mainHeapUsedBytes: finite(p.heapUsedBytes),
    mainHeapTotalBytes: p.heapTotalBytes, mainExternalBytes: mainExternal,
    mainArrayBufferBytes: finite(native.arrayBufferBytes), workerCount: finite(workers.workerCount),
    workerReportingCount: finite(workers.reportingCount), workerHeapTotalBytes: workerHeap,
    workerHeapUsedBytes: complete ? finite(workers.totals?.heapUsedBytes) : null,
    workerExternalBytes: workerExternal, workerArrayBufferBytes: complete ? finite(workers.totals?.arrayBufferBytes) : null,
    rssMinusMainHeapBytes: p.rssBytes - p.heapTotalBytes,
    approximateResidualBytes: tracked === null ? null : p.rssBytes - tracked,
    heapSpaces: native.heapSpaces || null, activeResources: native.activeResources || null,
    workerPools: workers.pools || null, sqlite: native.sqlite || null,
    gc: p.gc?.cumulative || null, mainThreadBlocking: p.mainThreadBlocking || null,
    tickIntervalMs: finite(snapshot.runtimeTick?.intervalMs?.average),
    tickP95Ms: finite(snapshot.runtimeTick?.intervalMs?.p95), tickWorkMs: finite(snapshot.runtimeTick?.workMs?.average),
    cpuOneCorePercent: finite(p.cpu?.oneCorePercent), eventLoopPercent: finite(p.cpu?.eventLoopUtilizationPercent),
    actors: finite(snapshot.livingUniverse?.actorCount), flights: finite(snapshot.livingUniverse?.flightCount),
    materializedShips: finite(snapshot.livingUniverse?.materializedShips),
    scenes: (snapshot.scenes || []).map((scene) => ({ solarSystemID: scene.solarSystemID, dynamicEntities: scene.dynamicEntities })),
    hostFreeBytes: os.freemem(), hostTotalBytes: os.totalmem(), os: processSample };
}

function slope(rows, read) {
  const points = rows.map((r) => [r.capturedAtMs, read(r)]).filter((p) => finite(p[1]) !== null);
  if (points.length < 2) return null;
  const first = points[0][0];
  const xs = points.map((p) => (p[0] - first) / 3600000);
  const ys = points.map((p) => p[1] / MIB);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  const denominator = xs.reduce((total, x) => total + (x - mx) ** 2, 0);
  return denominator ? xs.reduce((total, x, i) => total + (x - mx) * (ys[i] - my), 0) / denominator : null;
}

function summarize(records, warmupMinutes = 10) {
  const groups = new Map();
  let excludedWarmup = 0;
  for (const row of records) {
    if (row.type !== "sample") continue;
    if (row.uptimeSeconds < warmupMinutes * 60) { excludedWarmup++; continue; }
    const key = `${row.segment}\n${row.phaseStartedAtMs ?? row.phase}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const average = (rows, field) => {
    const values = rows.map((r) => r[field]).filter((v) => finite(v) !== null);
    return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  };
  return { generatedAt: new Date().toISOString(), warmupMinutes, excludedWarmup,
    recordedSamples: records.filter((r) => r.type === "sample").length,
    events: records.filter((r) => r.type !== "sample"),
    phases: [...groups.values()].map((rows) => {
      const minutes = (rows.at(-1).capturedAtMs - rows[0].capturedAtMs) / 60000;
      const missing = rows.filter((r) => r.workerHeapTotalBytes === null).length;
      return { segment: rows[0].segment, phase: rows[0].phase, pid: rows[0].pid,
        from: new Date(rows[0].capturedAtMs).toISOString(), to: new Date(rows.at(-1).capturedAtMs).toISOString(),
        samples: rows.length, minutes, missingWorkerSamples: missing,
        privateCounterSamples: rows.filter((r) => finite(r.os?.privateBytes) !== null).length,
        maxGapSeconds: rows.slice(1).reduce((max, r, i) => Math.max(max, (r.capturedAtMs - rows[i].capturedAtMs) / 1000), 0),
        confidence: minutes >= 30 && rows.length >= 30 ? "trend window" : "too short; collect at least 30 minutes",
        slopesMiBPerHour: { rss: slope(rows, (r) => r.rssBytes), mainHeap: slope(rows, (r) => r.mainHeapUsedBytes),
          workerHeap: slope(rows, (r) => r.workerHeapUsedBytes), external: slope(rows, (r) => sum([r.mainExternalBytes, r.workerExternalBytes])),
          rssMinusMainHeap: slope(rows, (r) => r.rssMinusMainHeapBytes),
          approximateResidual: slope(rows, (r) => r.approximateResidualBytes),
          privateCommit: slope(rows, (r) => r.os?.privateBytes) },
        averageTickIntervalMs: average(rows, "tickIntervalMs"), averageTickWorkMs: average(rows, "tickWorkMs"),
        averageActors: average(rows, "actors"), averageMaterializedShips: average(rows, "materializedShips"),
        firstRssMiB: rows[0].rssBytes / MIB, lastRssMiB: rows.at(-1).rssBytes / MIB,
        minimumHostFreeMiB: rows.reduce((min, r) => Math.min(min, r.hostFreeBytes / MIB), Infinity) };
    }) };
}

async function readRecords(file) {
  const records = [];
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  let invalidLines = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { invalidLines++; }
  }
  return { records, invalidLines };
}

const fmt = (n) => finite(n) === null ? "unavailable" : n.toFixed(1);
const safeText = (s) => String(s).replace(/[\r\n|`<>]/g, " ");
function renderReport(summary) {
  const lines = ["# Server memory recording", "", `Generated ${summary.generatedAt}.`, "",
    `${summary.recordedSamples} samples recorded; ${summary.excludedWarmup} excluded from the first ${summary.warmupMinutes} minutes of process uptime.`,
    `${summary.invalidLines || 0} unreadable lines skipped.`, "",
    "Growth rates are least-squares trends in MiB/hour. Short windows, changes in population, and gaps can distort them.",
    "The residual is RSS minus main/worker heap totals and external bytes. It is approximate, not measured native allocations: heaps are not all resident, shared bytes may overlap, and allocator retention can grow without a leak.",
    "Array buffers are already included in external memory and are not subtracted again. Missing counters stay unavailable.",
    "Tick values average the server's overlapping rolling windows; they are not a full trace of individual ticks.", ""];
  for (const phase of summary.phases) {
    const s = phase.slopesMiBPerHour;
    lines.push(`## ${safeText(phase.phase)} / process ${phase.pid} / segment ${phase.segment}`, "",
      `${phase.from} to ${phase.to}. ${phase.samples} samples over ${fmt(phase.minutes)} minutes; ${phase.confidence}.`, "",
      `RSS grew from ${fmt(phase.firstRssMiB)} to ${fmt(phase.lastRssMiB)} MiB.`, "",
      "| Counter | MiB/hour |", "| --- | ---: |",
      `| Resident memory | ${fmt(s.rss)} |`, `| Main JS heap used | ${fmt(s.mainHeap)} |`,
      `| Worker JS heaps used | ${fmt(s.workerHeap)} |`, `| Main + worker external bytes | ${fmt(s.external)} |`,
      `| RSS minus main heap total | ${fmt(s.rssMinusMainHeap)} |`,
      `| Approximate residual | ${fmt(s.approximateResidual)} |`, `| OS private committed memory | ${fmt(s.privateCommit)} |`, "",
      `Average tick interval ${fmt(phase.averageTickIntervalMs)} ms; tick work ${fmt(phase.averageTickWorkMs)} ms.`,
      `Average actors ${fmt(phase.averageActors)}; materialized ships ${fmt(phase.averageMaterializedShips)}.`,
      `Largest sample gap ${fmt(phase.maxGapSeconds)} s; incomplete worker readings ${phase.missingWorkerSamples}; OS private-memory readings ${phase.privateCounterSamples}/${phase.samples}.`,
      `Lowest host free memory ${fmt(phase.minimumHostFreeMiB)} MiB.`, "");
  }
  if (!summary.phases.length) lines.push("No post-warmup samples yet. Keep recording; no growth conclusion is available.", "");
  lines.push("## Reading the comparison", "",
    "Compare similar-length phases in the same process at similar populations. Map-open, map-closed, map-open helps distinguish a polling effect from a trend that changes with uptime.",
    "Growing private commit alongside flat JS heaps warrants native allocation tracing. RSS alone cannot distinguish a leak from retained allocator pages. This recorder captures counters, not native allocation stacks.", "");
  if (summary.events.length) {
    lines.push("## Recording events", "");
    for (const event of summary.events) lines.push(`- ${new Date(event.atMs).toISOString()}: ${safeText(event.message || event.type)}`);
  }
  return lines.join("\n") + "\n";
}

async function atomicJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(temp, JSON.stringify(value, null, 2) + "\n");
  await fs.promises.rename(temp, file);
}

async function report(run, warmupMinutes) {
  const manifest = JSON.parse(await fs.promises.readFile(path.join(run, "manifest.json"), "utf8"));
  const { records, invalidLines } = await readRecords(path.join(run, "samples.jsonl"));
  const summary = { ...summarize(records, warmupMinutes ?? manifest.warmupMinutes), invalidLines };
  await atomicJson(path.join(run, "report.json"), summary);
  await fs.promises.writeFile(path.join(run, "report.md"), renderReport(summary));
  return summary;
}

async function resolveRun(args) {
  if (args.run) return path.resolve(args.run);
  const pointer = JSON.parse(await fs.promises.readFile(path.join(args.root, "_local/memory-runs/latest-run.json"), "utf8"));
  return path.resolve(pointer.run);
}

async function doctor(args) {
  const snapshot = JSON.parse(await fs.promises.readFile(args.telemetry, "utf8"));
  const problem = validateSnapshot(snapshot);
  console.log(`Telemetry: ${args.telemetry}`);
  console.log(`Last sample: ${snapshot.capturedAt || snapshot.capturedAtMs}; PID ${snapshot.process?.pid}`);
  if (problem) console.log(`Waiting: ${problem}`);
  // Check access against this harmless collector process even with server stopped.
  const own = await sampleProcess(process.pid);
  console.log(`OS counters: ${own.source}; private bytes ${own.privateBytes === undefined || own.privateBytes === null ? "unavailable" : "available"}`);
  console.log(`Worker fields: ${snapshot.process?.nativeAttribution?.workers?.totals ? "present" : "missing; worker trends will be unavailable"}`);
  return { fresh: !problem, own };
}

async function watch(args) {
  await fs.promises.access(path.join(args.root, "StartServer.bat"));
  const base = path.join(args.root, "_local/memory-runs");
  const run = path.join(base, `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`);
  await fs.promises.mkdir(run, { recursive: true });
  let git = {};
  try {
    const opts = { cwd: args.root, windowsHide: true, timeout: 5000 };
    git.head = (await execFileAsync("git", ["rev-parse", "HEAD"], opts)).stdout.trim();
    git.status = (await execFileAsync("git", ["status", "--short"], opts)).stdout.trim();
  } catch { git.error = "Git metadata unavailable"; }
  await atomicJson(path.join(run, "manifest.json"), { schemaVersion: 1, createdAt: new Date().toISOString(),
    root: args.root, telemetry: args.telemetry, intervalSeconds: args.intervalSeconds,
    warmupMinutes: args.warmupMinutes, collectorNode: process.version, platform: process.platform,
    collectorPid: process.pid, git, probe: "passive telemetry and OS counters" });
  const logFile = path.join(run, "samples.jsonl");
  await fs.promises.writeFile(logFile, "");
  await atomicJson(path.join(run, "phase.json"), { label: args.label, atMs: Date.now() });
  await atomicJson(path.join(base, "latest-run.json"), { run });
  console.log(`Recording: ${run}\nStart the game normally with StartServer.bat. Ctrl+C stops only this recorder.`);
  let stopped = false, timer, wake;
  const stop = () => { stopped = true; clearTimeout(timer); if (wake) wake(); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const started = Date.now();
  let last = null, segment = 0, lastStatus = "", lastPhase = null, lastPhaseAtMs = null, sampleCount = 0;
  const append = (record) => fs.promises.appendFile(logFile, JSON.stringify(record) + "\n");
  const status = async (message) => {
    if (message !== lastStatus) {
      console.log(message);
      await append({ type: "status", atMs: Date.now(), message });
      lastStatus = message;
    }
  };
  try {
    while (!stopped && (!args.durationMinutes || Date.now() - started < args.durationMinutes * 60000)) {
      if (fs.existsSync(path.join(run, "stop.json"))) break;
      let snapshot, phase;
      try {
        snapshot = JSON.parse(await fs.promises.readFile(args.telemetry, "utf8"));
        phase = JSON.parse(await fs.promises.readFile(path.join(run, "phase.json"), "utf8"));
      } catch (error) {
        await status(`Waiting for readable telemetry: ${error.code || error.name}`);
      }
      if (snapshot && phase) {
        const problem = validateSnapshot(snapshot);
        if (problem) await status(problem);
        else if (!last || snapshot.capturedAtMs !== last.capturedAtMs || snapshot.process.pid !== last.pid) {
          let processSample;
          try { processSample = await sampleProcess(snapshot.process.pid); }
          catch (error) { processSample = { alive: null, error: error.code || error.message }; }
          const expectedStart = snapshot.capturedAtMs - snapshot.process.uptimeSeconds * 1000;
          const wrongProcess = processSample.startedAtMs && Math.abs(processSample.startedAtMs - expectedStart) > 15000;
          if (processSample.alive === false || wrongProcess) await status("Telemetry process exited or PID was reused; waiting for fresh server data");
          else {
            if (!last || last.pid !== snapshot.process.pid || snapshot.process.uptimeSeconds < last.uptimeSeconds) segment++;
            // A marker applies only to samples captured after it, never retroactively.
            const useMarker = snapshot.capturedAtMs >= phase.atMs || !lastPhase;
            const selectedPhase = useMarker ? phase.label : lastPhase;
            const selectedPhaseAtMs = useMarker ? phase.atMs : lastPhaseAtMs;
            if (selectedPhaseAtMs !== lastPhaseAtMs) await append({ type: "phase", atMs: Date.now(), message: selectedPhase });
            lastPhase = selectedPhase;
            lastPhaseAtMs = selectedPhaseAtMs;
            const row = normalize(snapshot, processSample, selectedPhase, segment);
            row.phaseStartedAtMs = selectedPhaseAtMs;
            await append(row);
            last = row;
            sampleCount++;
            await status(processSample.error ? `Recording with OS counter error: ${processSample.error}` : `Recording PID ${row.pid}, segment ${segment}`);
            if (sampleCount === 1 || sampleCount % 6 === 0) console.log(`${new Date(row.capturedAtMs).toLocaleTimeString()} ${selectedPhase}: RSS ${fmt(row.rssBytes / MIB)} MiB, heap ${fmt(row.mainHeapUsedBytes === null ? null : row.mainHeapUsedBytes / MIB)} MiB, host free ${fmt(row.hostFreeBytes / MIB)} MiB`);
            if (row.hostFreeBytes < Math.max(2 * 1024 ** 3, row.hostTotalBytes * 0.05)) console.log("LOW HOST MEMORY: consider ending the game run normally. Recorder will not stop it.");
          }
        }
      }
      const remaining = args.durationMinutes ? Math.max(0, args.durationMinutes * 60000 - (Date.now() - started)) : Infinity;
      if (!stopped) await new Promise((resolve) => { wake = resolve; timer = setTimeout(resolve, Math.min(args.intervalSeconds * 1000, remaining)); });
      wake = null;
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    clearTimeout(timer);
    await append({ type: "stop", atMs: Date.now(), message: "Recorder stopped; server was not stopped by this tool" });
    await report(run, args.warmupMinutes);
    console.log(`Saved ${sampleCount} samples. Report: ${path.join(run, "report.md")}`);
  }
  return run;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) return console.log(HELP);
  if (args.command === "watch") return watch(args);
  if (args.command === "doctor") return doctor(args);
  const run = await resolveRun(args);
  if (args.command === "stop") {
    await fs.promises.access(path.join(run, "manifest.json"));
    await atomicJson(path.join(run, "stop.json"), { atMs: Date.now() });
    return console.log("Recorder will stop and save a report at its next poll. The game keeps running.");
  }
  if (args.command === "mark") {
    await fs.promises.access(path.join(run, "manifest.json"));
    await atomicJson(path.join(run, "phase.json"), { label: args.label, atMs: Date.now() });
    return console.log(`Next fresh samples marked ${args.label}. No game settings changed.`);
  }
  const summary = await report(run, argv.includes("--warmup-minutes") ? args.warmupMinutes : undefined);
  console.log(renderReport(summary));
  console.log(`Saved: ${path.join(run, "report.md")}`);
}

if (require.main === module) main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { parseArgs, validateSnapshot, normalize, slope, summarize, renderReport, readRecords, sampleProcess, report, main };
