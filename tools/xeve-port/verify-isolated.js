#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const net = require("node:net");
const os = require("node:os");
const { assertOwned, assertNoLinks, inside, resolved, removeTree, cleanEnvironment } = require("./isolated-paths");
const verificationQueue = require("./verification-queue");
const { approveIsolatedSqlite } = require("./isolated-native-addon");
const SOURCE = path.resolve(__dirname, "../..");
const MARKER = ".evejs-port-install.json";
const LEGACY_SDE_BUILD = 3396210;

function parseArgs(argv) {
  const options = { root: path.resolve(SOURCE, "../port-verification-runs"), timeout: 120, retain: 2, "wait-seconds": 3600 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (["--help", "-h"].includes(arg)) options.help = true;
    else if (["--working-tree", "--keep", "--status"].includes(arg)) options[arg.slice(2)] = true;
    else if (["--revision", "--root", "--sde", "--client-records", "--filter", "--module", "--timeout", "--retain", "--session", "--run-id", "--wait-seconds"].includes(arg)) {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error(`${arg} requires a value`);
      options[arg.slice(2)] = argv[++i];
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.revision && options["working-tree"]) throw new Error("Choose --revision or --working-tree");
  options.timeout = Number(options.timeout);
  if (!Number.isFinite(options.timeout) || options.timeout <= 0) throw new Error("--timeout must be positive seconds");
  options.retain = Number(options.retain);
  if (!Number.isInteger(options.retain) || options.retain < 0) throw new Error("--retain must be a non-negative whole number of runs");
  options["wait-seconds"] = Number(options["wait-seconds"]);
  if (!Number.isFinite(options["wait-seconds"]) || options["wait-seconds"] < 0) throw new Error("--wait-seconds must be non-negative seconds");
  if (options["run-id"] && !options.status) throw new Error("--run-id requires --status");
  return options;
}

function workingSignature() {
  const changed = cp.execFileSync("git", ["-C", SOURCE, "diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv"],
    { env: cleanEnvironment(process.env, os.tmpdir()), maxBuffer: 64 * 1024 * 1024 });
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
  // Reject links before hashing too: never follow one into a played store.
  for (const name of untracked) {
    let part = path.join(SOURCE, name);
    while (part !== SOURCE) {
      if (fs.lstatSync(part).isSymbolicLink()) throw new Error(`Linked working file: ${part}`);
      part = path.dirname(part);
    }
  }
  return crypto.createHash("sha256").update(changed).update(hashFiles(SOURCE, untracked)).digest("hex");
}

// Successful runs shed their install eagerly; failed and interrupted ones are kept for
// diagnosis. Without a ceiling those retained installs grow without bound, so keep only
// the newest few payloads. Reports, JUnit and logs are small and are never pruned.
function pruneRuns(root, retain, activeRun) {
  const runs = [];
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith("run-")) continue;
    const run = path.join(root, name);
    if (path.resolve(run) === path.resolve(activeRun || "")) continue;
    let stat;
    try { stat = fs.lstatSync(run); } catch { continue; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const marker = path.join(run, MARKER);
    try {
      if (fs.lstatSync(marker).isSymbolicLink()) continue;
      if (JSON.parse(fs.readFileSync(marker, "utf8")).kind !== "evejs-port-run-v1") continue;
    } catch { continue; }
    const payload = ["install", "tmp", "source.tar"].filter((n) => fs.existsSync(path.join(run, n)));
    if (payload.length) runs.push({ run, payload, mtime: stat.mtimeMs });
  }
  const pruned = [];
  for (const { run, payload } of runs.sort((a, b) => b.mtime - a.mtime).slice(retain)) {
    try {
      for (const name of payload) removeTree(root, path.join(run, name));
      const reportPath = path.join(run, "report.json");
      if (fs.existsSync(reportPath) && !fs.lstatSync(reportPath).isSymbolicLink()) {
        const previous = JSON.parse(fs.readFileSync(reportPath, "utf8"));
        previous.disposableState = "pruned";
        fs.writeFileSync(reportPath, JSON.stringify(previous, null, 2));
      }
      pruned.push(run);
    } catch { /* A run we cannot tidy is not a reason to refuse the verification. */ }
  }
  return pruned;
}

function git(...args) {
  return cp.execFileSync("git", ["-C", SOURCE, ...args], { env: cleanEnvironment(process.env, os.tmpdir()), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

function hashFiles(root, names) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  for (const name of names.sort()) {
    const file = path.join(root, name);
    if (!fs.statSync(file).isFile()) throw new Error(`Expected regular file: ${file}`);
    hash.update(name.replaceAll("\\", "/") + "\0");
    const fd = fs.openSync(file, "r");
    try {
      let size;
      while ((size = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, size));
    } finally { fs.closeSync(fd); }
  }
  return hash.digest("hex");
}

function assessResults(discovered, scripts) {
  const unexecuted = discovered.filter((s) => !scripts.some((r) => r.script === s));
  const portFailure = scripts.some((r) => r.classification === "PORT" && r.status !== "TIMEOUT");
  const incomplete = Boolean(unexecuted.length || scripts.some((r) => r.status === "TIMEOUT" || (r.status !== "PASS" && r.classification !== "PORT")));
  return { unexecuted, complete: !incomplete, exitCode: portFailure ? 1 : incomplete ? 2 : 0 };
}

function writeReportJUnit(run, report) {
  const escape = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const lines = ['<?xml version="1.0" encoding="utf-8"?>', '<testsuites>'];
  if (report.error) lines.push(`<testcase name="isolated setup or execution"><failure type="ENV">${escape(report.error)}</failure></testcase>`);
  for (const script of report.discovered || []) {
    const result = report.scripts.find((r) => r.script === script);
    lines.push(`<testcase name="${escape(script)}" file="${escape(path.join(run, "install/server/scripts", script))}">`);
    if (!result) lines.push('<skipped message="script did not run"/>');
    else if (result.status !== "PASS") lines.push(`<failure type="${escape(result.status === "TIMEOUT" ? "TIMEOUT" : result.classification || "ENV")}" message="${escape(result.reason || result.status)}">${escape(result.out || "")}</failure>`);
    lines.push('</testcase>');
  }
  lines.push('</testsuites>');
  fs.writeFileSync(path.join(run, "junit.xml"), lines.join("\n"));
}

function resolveSde(explicit, { build = LEGACY_SDE_BUILD, archiveBuild, validate } = {}) {
  const candidates = explicit ? [path.resolve(explicit)] : [];
  if (!explicit) {
    const trees = git("worktree", "list", "--porcelain").split(/\r?\n/)
      .filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));
    for (const tree of new Set([SOURCE, ...trees])) {
      const parent = path.join(tree, "_local/sde");
      if (fs.existsSync(parent)) for (const name of fs.readdirSync(parent)) candidates.push(path.join(parent, name));
    }
  }
  for (const candidate of candidates) {
    if (!fs.existsSync(path.join(candidate, "_sde.jsonl"))) continue;
    try {
      const real = fs.realpathSync(candidate);
      assertNoLinks(real);
      const metadata = fs.readFileSync(path.join(real, "_sde.jsonl"), "utf8");
      if (validate) {
        validate(real, build);
        const row = JSON.parse(metadata);
        const actualArchive = row.archiveBuildNumber ?? row.buildNumber;
        if (actualArchive !== archiveBuild) {
          throw new Error(`Expected SDE archive build ${archiveBuild}, found ${actualArchive}.`);
        }
      } else if (!metadata.split(/\r?\n/).filter(Boolean).some((line) => Number(JSON.parse(line).buildNumber) === build)) {
        continue;
      }
      const files = fs.readdirSync(real).filter((name) => name.endsWith(".jsonl"));
      return { path: real, build, ...(archiveBuild === undefined ? {} : { archiveBuild }), sha256: hashFiles(real, files), files: files.length };
    } catch (error) {
      if (explicit) throw new Error(`Invalid --sde ${candidate}: ${error.message}`, { cause: error });
    }
  }
  throw new Error(`Missing build ${build} JSONL SDE. Pass --sde <directory>; no played database can substitute for it.`);
}

function stageSde(run, install, sde) {
  const directory = path.join(install, "_local", "sde", `eve-online-static-data-${sde.build}-jsonl`);
  assertOwned(run, directory);
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  fs.mkdirSync(directory);

  const names = fs.readdirSync(sde.path);
  const jsonl = names.filter((name) => name.endsWith(".jsonl"));
  const staged = names.filter((name) => name.endsWith(".jsonl") || name === ".evejs-sde-complete");
  for (const name of staged) {
    const source = path.join(sde.path, name);
    if (!fs.lstatSync(source).isFile()) throw new Error(`Non-regular SDE fixture input: ${source}`);
    fs.copyFileSync(source, path.join(directory, name), fs.constants.COPYFILE_EXCL);
  }
  const sha256 = hashFiles(directory, jsonl);
  if (jsonl.length !== sde.files || sha256 !== sde.sha256) {
    throw new Error("Staged runtime SDE does not match the verified setup input");
  }
  return { path: directory, sha256, files: jsonl.length };
}

function stagePortraitIdentityPool(run, install, data) {
  const manifest = path.join(install, "server", "src", "_secondary", "image", "generated", "agents", "manifest.json");
  assertOwned(run, manifest);
  if (fs.existsSync(manifest)) return { source: "captured portrait manifest" };

  const authority = JSON.parse(fs.readFileSync(path.join(data, "agentAuthority", "data.json"), "utf8"));
  const agentIDs = [...new Set(Object.values(authority.agentsByID).map((agent) => agent.agentID))]
    .filter((id) => Number.isSafeInteger(id) && id > 0).sort((a, b) => a - b);
  if (agentIDs.length < 5000) throw new Error("Generated agent authority cannot seed 5000 distinct portrait identities");

  // The verifier already uses the default JPEG for each source ID. This supplies
  // the missing identity manifest without downloading portrait images.
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.writeFileSync(manifest, JSON.stringify(agentIDs.map((agentID) => ({ agentID }))), { flag: "wx" });
  return { source: "generated Agent Authority", count: agentIDs.length, sha256: hashFiles(path.dirname(manifest), [path.basename(manifest)]) };
}

function resolveVerificationInputs(install, options) {
  // These pins belong to the captured revision, not the checkout invoking the runner.
  const releaseBuilds = path.join(install, "server/src/gameStore/releaseBuilds.js");
  const explicit = options["client-records"];
  if (!fs.existsSync(releaseBuilds)) {
    if (explicit) throw new Error("The selected revision predates exported client records");
    return { sde: resolveSde(options.sde), clientRecords: null };
  }
  const { RELEASE_SDE_BUILD: build, SDE_ARCHIVE_BUILD: archiveBuild, RELEASE_CLIENT_BUILD: clientBuild } = require(releaseBuilds);
  if (![build, archiveBuild, clientBuild].every((value) => Number.isSafeInteger(value) && value > 0) || archiveBuild > build) {
    throw new Error("Captured release has invalid SDE or client build pins");
  }
  const tools = path.join(install, "tools/DatabaseCreator");
  const { validateSdeDirectory: validate } = require(path.join(tools, "validate-sde-directory.js"));
  const sde = resolveSde(options.sde, { build, archiveBuild, validate });
  const location = explicit && path.resolve(explicit);
  if (!location || !fs.lstatSync(location, { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(path.join(location, "records.json"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Pass --client-records <exported directory> for client build " + clientBuild + " (records.json required)");
  }
  const folder = fs.realpathSync(location);
  const { validateClientRecords } = require(path.join(tools, "client-static-resources.js"));
  // The validator checks the required regular files and their content hashes without
  // scanning for or extracting records from an installed client.
  const sha256 = validateClientRecords(folder, clientBuild);
  return { sde, clientRecords: { path: folder, build: clientBuild, sha256 } };
}

function prepareRoot(target) {
  const root = path.resolve(target);
  const real = resolved(root);
  // Check before creating even the marker: a proposed test area inside a played
  // store is not ours to write to, even if that particular subdirectory is absent.
  for (const tree of git("worktree", "list", "--porcelain").split(/\r?\n/).filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9))) {
    if (inside(real, path.resolve(tree))) throw new Error("Test area cannot contain a source checkout");
    for (const sub of ["_local/gameStore", "externalservices/market-server/data", "server/src/gameStore/data"]) {
      const protectedPath = resolved(path.join(tree, sub));
      if (inside(protectedPath, real) || inside(real, protectedPath)) throw new Error("Test area cannot overlap a world");
    }
  }
  if (fs.existsSync(root)) {
    if (fs.lstatSync(root).isSymbolicLink()) throw new Error("Test root must not be a link");
    const marker = path.join(root, MARKER);
    if (!fs.existsSync(marker) || JSON.parse(fs.readFileSync(marker, "utf8")).kind !== "evejs-isolated-port-v1") {
      throw new Error(`Refusing existing unmarked test area: ${root}`);
    }
  } else {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, MARKER), JSON.stringify({ kind: "evejs-isolated-port-v1" }));
  }
  return real;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Echoes run-verify's one-line-per-script results from its log to this process's output.
function echoVerifyProgress(logPath, intervalMs = 2000) {
  const RESULT = /^(PASS|FAIL|TIMEOUT|ABORT)\s/;
  let offset = 0;
  let partial = "";
  const poll = () => {
    let fd;
    try { fd = fs.openSync(logPath, "r"); } catch { return; }
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= offset) return;
      const buffer = Buffer.alloc(size - offset);
      fs.readSync(fd, buffer, 0, buffer.length, offset);
      offset = size;
      const lines = (partial + buffer.toString("utf8")).split(/\r?\n/);
      partial = lines.pop();
      for (const line of lines) if (RESULT.test(line)) console.log(`  ${line}`);
    } finally { fs.closeSync(fd); }
  };
  const timer = setInterval(poll, intervalMs);
  return { stop() { clearInterval(timer); poll(); } };
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("Usage: node tools/xeve-port/verify-isolated.js [--revision <ref> | --working-tree]\n" +
      "  [--root <dedicated test area>] [--sde <release JSONL directory>] [--client-records <exported directory>]\n" +
      "  [--filter <filename substring>] [--module <name>] [--timeout <seconds>] [--keep]\n" +
      "  [--retain <runs>]\n\n" +
      "  [--session <name>] [--wait-seconds <seconds, default 3600; 0 fails if busy>]\n" +
      "  --status [--run-id <printed run ID>] reads queue/owner or that exact report\n\n" +
      "Default: clean HEAD. Dirty sources require --working-tree or an explicit --revision.\n" +
      "Every run generates new worlds; npm downloads and Rust build output are cached.\n" +
      "Reports and failed/interrupt installs are retained. Successful installs are removed.\n" +
      "At startup the installs of all but the newest --retain (default 2) retained runs are\n" +
      "removed; their reports, JUnit and logs are always kept.\n" +
      "Exit 0: complete pass; 1: PORT failure; 2: incomplete/ENV/TEARDOWN/timeout/setup; 130: interrupted.\n" +
      "Concurrent play was demonstrated on native Windows; the test market uses separate loopback ports.");
    return 0;
  }
  if (options.status) {
    console.log(JSON.stringify(options["run-id"]
      ? verificationQueue.reportFor(options.root, options["run-id"])
      : verificationQueue.status(options.root), null, 2));
    return 0;
  }
  if (process.platform === "linux" && fs.existsSync("/.dockerenv")) throw new Error("Use a native host: this revision's container market binds beyond loopback");
  const dirty = git("status", "--porcelain", "--untracked-files=normal");
  if (dirty && !options.revision && !options["working-tree"]) throw new Error("Source is dirty. Use --working-tree to test local files, or --revision <ref> to explicitly exclude them.");
  const commit = git("rev-parse", "--verify", "--end-of-options", `${options.revision || "HEAD"}^{commit}`);
  const signature = options["working-tree"] ? workingSignature() : null;
  const root = prepareRoot(options.root);
  const owner = { session: options.session || process.env.CODEX_THREAD_ID || process.env.CLAUDE_SESSION_ID || `pid-${process.pid}`,
    source: SOURCE, branch: git("branch", "--show-current"), commit,
    sourceMode: options["working-tree"] ? "working-tree" : "commit", workingSignature: signature,
    selection: { module: options.module || null, filter: options.filter || null } };
  const controller = new AbortController();
  const cancelQueue = () => controller.abort();
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, cancelQueue);
  let lease;
  try {
    lease = await verificationQueue.acquire(root, owner, { waitMs: options["wait-seconds"] * 1000, signal: controller.signal,
      onWait: ({ ticket, active }) => console.log(`Queued ${ticket.id} for ${owner.session} (${owner.branch} ${commit}). Active: ${JSON.stringify(active)}. Inspect with --status.`) });
  } finally { for (const name of ["SIGINT", "SIGTERM"]) process.removeListener(name, cancelQueue); }
  const children = new Set();
  let interrupted = false;
  let run;
  let report;
  let result = 2;
  const stop = async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === "win32") {
      await new Promise((resolve) => {
        const killer = cp.spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", resolve); killer.once("close", resolve);
      });
    } else {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  };
  const signal = () => { interrupted = true; for (const child of children) void stop(child); };
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, signal);
  try {
    // Under the lock: no concurrent run can own the installs we are about to remove.
    const pruned = pruneRuns(root, options.retain, null);
    if (pruned.length) console.log(`Pruned ${pruned.length} retained install(s) beyond --retain ${options.retain}.`);
    run = path.join(root, lease.ticket.id);
    fs.mkdirSync(run);
    fs.writeFileSync(path.join(run, MARKER), JSON.stringify({ kind: "evejs-port-run-v1", commit }));
    const install = path.join(run, "install");
    const logs = path.join(run, "logs");
    const temporary = path.join(run, "tmp");
    for (const dir of [install, logs, temporary, path.join(root, "cache")]) {
      assertOwned(root, dir); fs.mkdirSync(dir, { recursive: true });
    }
    report = { version: 1, ...owner, runId: lease.ticket.id, requested: lease.ticket.requested, dirtyExcluded: Boolean(dirty && options.revision),
      started: new Date().toISOString(), run, runtime: { node: process.version, platform: process.platform, architecture: process.arch },
      concurrentPlay: "native Windows demonstrated 2026-09-07; other platforms not live-validated", stages: [], scripts: [], unexecuted: [], complete: false };
    const save = () => fs.writeFileSync(path.join(run, "report.json"), JSON.stringify(report, null, 2));
    save();
    console.log(`Isolated verification: ${lease.ticket.id}\nSession: ${owner.session}\nSource: ${SOURCE}\nBranch: ${owner.branch}\nRevision: ${commit} (${report.sourceMode})\nReport: ${path.join(run, "report.json")}`);
    if (signature !== null && (git("rev-parse", "HEAD") !== commit || workingSignature() !== signature)) {
      throw new Error("Working tree changed while queued; submit verification again for the new source. Nothing was tested.");
    }

    const env = cleanEnvironment(process.env, temporary);
    env.EVEJS_VERIFY_ROOT = run;
    env.CARGO_TARGET_DIR = path.join(root, "cache/cargo-target");
    env.npm_config_cache = path.join(root, "cache/npm");
    assertOwned(root, env.CARGO_TARGET_DIR);
    assertOwned(root, env.npm_config_cache);
    const start = (command, args, cwd, name, childEnv = env) => {
      if (interrupted) throw new Error("Interrupted");
      assertOwned(root, cwd);
      const log = fs.openSync(path.join(logs, `${name}.log`), "w");
      const child = cp.spawn(command, args, { cwd, env: childEnv, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", log, log] });
      fs.closeSync(log);
      children.add(child);
      child.completion = new Promise((resolve) => {
        child.once("error", (error) => resolve({ code: null, error: error.message }));
        child.once("close", (code, childSignal) => { children.delete(child); resolve({ code, signal: childSignal }); });
      });
      report.stages.push({ name, pid: child.pid, started: new Date().toISOString() });
      lease.update({ run, stage: name, children: [...children].map((c) => c.pid) });
      save();
      return child;
    };
    const execute = async (command, args, cwd, name, childEnv = env, allowFailure = false) => {
      console.log(`${name}...`);
      const started = Date.now();
      const child = start(command, args, cwd, name, childEnv);
      // The verify stage is most of the run and writes only to its own log, so a run
      // stuck timing out every script looked exactly like a healthy one from outside.
      const progress = name === "verify" ? echoVerifyProgress(path.join(logs, "verify.log")) : null;
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; void stop(child); }, name === "verify" ? (allScripts.length * options.timeout + 120) * 1000 : 30 * 60 * 1000);
      const outcome = await child.completion;
      clearTimeout(timeout);
      if (progress) progress.stop();
      if (timedOut) { outcome.timedOut = true; outcome.error = "stage exceeded its time limit"; }
      Object.assign(report.stages.find((s) => s.name === name), outcome, { ms: Date.now() - started });
      save();
      if (interrupted) throw new Error("Interrupted");
      if (outcome.code !== 0 && !allowFailure) throw new Error(`${name} failed (${outcome.error || outcome.code}); see logs/${name}.log`);
      return outcome.code;
    };
    // Read only tracked commit contents. Git links/submodules are rejected before extraction.
    const entries = git("ls-tree", "-rz", commit).split("\0").filter(Boolean);
    report.discovered = entries.map((entry) => entry.slice(entry.indexOf("\t") + 1)).filter((name) => /^server\/scripts\/verify[^/]*\.js$/.test(name)).map((name) => path.basename(name)).sort();
    report.unexecuted = [...report.discovered]; save();
    if (entries.some((entry) => !entry.startsWith("100644 ") && !entry.startsWith("100755 "))) throw new Error("Revision contains symlinks/submodules; isolated materialization refuses them");
    const archive = path.join(run, "source.tar");
    await execute("git", ["-C", SOURCE, "archive", "--format=tar", `--output=${archive}`, commit], run, "archive");
    await execute("tar", ["-xf", "source.tar", "-C", "install"], run, "extract");
    if (options["working-tree"]) {
      const names = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(Boolean);
      // Staged deletions no longer appear in ls-files. Remove their archived copies too.
      for (const name of git("diff", "--name-only", "-z", "--diff-filter=D", "HEAD").split("\0").filter(Boolean)) {
        const deleted = path.join(install, name);
        assertOwned(root, deleted);
        if (fs.existsSync(deleted)) fs.unlinkSync(deleted);
      }
      for (const name of new Set(names)) {
        const from = path.join(SOURCE, name), to = path.join(install, name);
        if (!inside(SOURCE, from) || !inside(install, to)) throw new Error(`Unsafe source filename: ${name}`);
        if (!fs.existsSync(from)) { if (fs.existsSync(to)) fs.unlinkSync(to); continue; }
        // Check every ancestor so a source directory junction cannot copy a played world.
        let ancestor = from;
        while (ancestor !== SOURCE) { if (fs.lstatSync(ancestor).isSymbolicLink()) throw new Error(`Linked working file: ${from}`); ancestor = path.dirname(ancestor); }
        if (!fs.statSync(from).isFile()) throw new Error(`Non-file working input: ${name}`);
        fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to);
      }
      const present = [...new Set(names)].filter((name) => fs.existsSync(path.join(install, name)));
      report.sourceSha256 = hashFiles(install, present);
      if (git("rev-parse", "HEAD") !== commit || workingSignature() !== signature) throw new Error("Working tree changed during capture; this run cannot verify it");
    }
    assertNoLinks(install);
    const server = path.join(install, "server");
    const allScripts = fs.readdirSync(path.join(server, "scripts")).filter((n) => /^verify.*\.js$/.test(n)).sort();
    report.discovered = allScripts;
    report.unexecuted = [...allScripts]; save();
    Object.assign(report, resolveVerificationInputs(install, options));
    // Runtime fixtures and the generator use the same verified, owned SDE copy.
    report.sde.staged = stageSde(run, install, report.sde); save();
    console.log("SDE: build " + report.sde.build + ", " + report.sde.files + " JSONL files");
    if (report.clientRecords) console.log("Client records: build " + report.clientRecords.build);
    // npm's CLI is JS; no user-controlled shell string and no prepare hook in the exported tree.
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const npmRun = async (args, cwd, name) => {
      if (process.platform === "win32") return execute(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `${npm} ${args.join(" ")}`], cwd, name);
      return execute(npm, args, cwd, name);
    };
    await npmRun(["ci", "--ignore-scripts", "--no-audit", "--no-fund"], install, "npm-root");
    await npmRun(["ci", "--ignore-scripts", "--no-audit", "--no-fund"], server, "npm-server");
    report.nativeAddon = approveIsolatedSqlite(run, install); save();
    const probe = [path.join(install, "tools/xeve-port/isolated-native-addon.js"), "--probe", run, install];
    if (await execute(process.execPath, probe, server, "sqlite-addon-prebuilt-probe", env, true) !== 0) {
      await npmRun(["rebuild", "better-sqlite3", "--ignore-scripts=false"], server, "sqlite-addon");
      await execute(process.execPath, probe, server, "sqlite-addon-probe");
    }
    const data = path.join(install, "_local/gameStore/data");
    assertOwned(root, data);
    const generate = ["--max-old-space-size=8192", "tools/DatabaseCreator/database-creator.js",
      "--sde-dir", report.sde.staged.path, "--out", data, "--build", String(report.sde.build)];
    if (report.clientRecords) generate.push("--client-build", String(report.clientRecords.build), "--client-records", report.clientRecords.path);
    await execute(process.execPath, generate, install, "generate-game");
    const fixtureScript = path.join(install, "tools/xeve-port/isolated-fixtures.js");
    if (fs.existsSync(path.join(server, "src/gameStore/shared-schema/version.js"))) {
      // The shared-schema DatabaseCreator publishes the fresh typed save directly.
      // Its static JSON is reference data, not input to the legacy importer.
      const game = path.join(install, "_local/gameStore/gamestore.sqlite");
      assertOwned(root, game);
      if (!fs.lstatSync(game).isFile()) throw new Error("DatabaseCreator did not publish the isolated typed Game store");
      await execute(process.execPath, ["src/gameStore/startupSharedStore.js", "--check", game], server, "check-game-schema");
      report.portraitIdentityPool = stagePortraitIdentityPool(run, install, data); save();
    } else {
      await execute(process.execPath, [fixtureScript, "empty-tables"], install, "empty-tables");
      await execute(process.execPath, ["src/gameStore/migrateJsonToSqlite.js"], server, "migrate-game");
    }
    for (const [name, manifest] of [["market-server", "externalservices/market-server/Cargo.toml"], ["market-seed", "tools/market-seed/Cargo.toml"]]) {
      await execute("cargo", ["build", "--release", "--locked", "--manifest-path", path.join(install, manifest)], install, `build-${name}`);
    }
    const marketDb = path.join(install, "externalservices/market-server/data/generated/market.sqlite");
    assertOwned(root, marketDb);
    fs.mkdirSync(path.dirname(marketDb), { recursive: true });
    const toml = (value) => JSON.stringify(value.replaceAll("\\", "/"));
    const seedConfig = path.join(run, "seed.toml");
    fs.writeFileSync(seedConfig, `[input]\nstatic_data_dir = ${toml(data)}\n[output]\ndatabase_path = ${toml(marketDb)}\n`);
    const binary = (name) => path.join(env.CARGO_TARGET_DIR, "release", name + (process.platform === "win32" ? ".exe" : ""));
    await execute(binary("market-seed"), ["--config", seedConfig, "build", "--preset", "jita_only"], install, "seed-market");
    const httpPort = await freePort();
    let rpcPort = await freePort();
    while (rpcPort === httpPort) rpcPort = await freePort();
    report.market = { database: marketDb, host: "127.0.0.1", httpPort, rpcPort, preset: "jita_only" };
    const marketConfig = path.join(run, "market.toml");
    fs.writeFileSync(marketConfig, `[network]\nport = ${httpPort}\n[rpc]\nport = ${rpcPort}\n[storage]\ndatabase_path = ${toml(marketDb)}\n`);
    const daemon = start(binary("market-server"), ["--config", marketConfig, "serve"], install, "market-daemon");
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline && !interrupted && daemon.exitCode === null) {
      try {
        const response = await fetch(`http://127.0.0.1:${httpPort}/health`, { signal: AbortSignal.timeout(1000) });
        if (response.ok) {
          const health = await response.json();
          if (path.resolve(health.data?.database_path || "") !== path.resolve(marketDb)) throw new Error("Unexpected database on allocated market port");
          if (daemon.exitCode === null && daemon.signalCode === null) { ready = true; report.market.health = health.data; break; }
        }
      } catch { /* The daemon owns startup; a bound port alone is not readiness. */ }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!ready) throw new Error("Test market did not become healthy; see logs/market-daemon.log");
    const verifyEnv = { ...env, EVEJS_MARKET_DAEMON_HOST: "127.0.0.1", EVEJS_MARKET_DAEMON_PORT: String(rpcPort), EVEJS_VERIFY_ROOT: run,
      EVEJS_VERIFY_PORTS: `${httpPort},${rpcPort}`,
      NODE_OPTIONS: `--require ${JSON.stringify(path.join(install, "tools/xeve-port/isolated-network.js"))}` };
    await execute(process.execPath, [fixtureScript], install, "fixtures", verifyEnv);
    report.fixtures = { population: 5000, epoch: 1_700_000_000_000, portraitSource: "tracked default JPEG copied to synthetic identities; no played assets" };
    assertNoLinks(path.join(install, "_local"));
    const args = ["tools/xeve-port/run-verify.js", "--timeout", String(options.timeout), "--junit", path.join(run, "junit.xml")];
    for (const key of ["module", "filter"]) if (options[key]) args.push(`--${key}`, options[key]);
    report.selection = { module: options.module || null, filter: options.filter || null };
    await execute(process.execPath, args, install, "verify", verifyEnv, true);
    const resultsPath = path.join(install, "tools/xeve-port/verify-run.json");
    if (!fs.existsSync(resultsPath)) throw new Error("Verifier wrote no results; coverage is incomplete");
    report.scripts = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
    const assessment = assessResults(allScripts, report.scripts);
    Object.assign(report, assessment);
    result = assessment.exitCode;
    save();
  } catch (error) {
    if (report) report.error = error.stack;
    console.error(error.message);
    result = interrupted ? 130 : 2;
  } finally {
    try {
    for (const child of [...children]) await stop(child);
    await Promise.all([...children].map((child) => child.completion));
    if (interrupted) result = 130;
    if (report) {
      // taskkill/SIGKILL cannot run the low-level runner's exit hook. Its per-script
      // checkpoints still identify everything completed before the interruption.
      const checkpoint = path.join(run, "install/tools/xeve-port/verify-run.json");
      if (fs.existsSync(checkpoint)) {
        try {
          report.scripts = JSON.parse(fs.readFileSync(checkpoint, "utf8"));
          report.unexecuted = (report.discovered || []).filter((s) => !report.scripts.some((r) => r.script === s));
        } catch (error) { report.checkpointError = error.message; }
      }
      report.exitCode = result; report.finished = new Date().toISOString();
      if (result === 130 || report.error) report.complete = false;
      writeReportJUnit(run, report);
      if (result === 0 && !options.keep) {
        try {
          for (const name of ["install", "tmp", "source.tar"]) removeTree(root, path.join(run, name));
          report.disposableState = "removed";
        } catch (error) { report.cleanupError = error.message; result = 2; report.exitCode = 2; }
      } else report.disposableState = "retained";
      fs.writeFileSync(path.join(run, "report.json"), JSON.stringify(report, null, 2));
      console.log(`Result ${result} for ${lease.ticket.id} / ${owner.session} / ${owner.branch} / ${commit}: ${report.scripts.filter((r) => r.status === "PASS").length}/${report.discovered?.length || 0} passed, ${report.unexecuted.length} unexecuted.\nReport: ${path.join(run, "report.json")}`);
    }
    } finally {
      // Failed teardown must leave ownership visible while any child survives.
      if (children.size === 0) lease.release();
      for (const name of ["SIGINT", "SIGTERM"]) process.removeListener(name, signal);
    }
  }
  return result;
}

if (require.main === module) main().then((code) => { process.exitCode = code; }).catch((error) => { console.error(error.message); process.exitCode = 2; });
module.exports = { parseArgs, hashFiles, resolveSde, resolveVerificationInputs, stageSde, stagePortraitIdentityPool, prepareRoot, pruneRuns, assessResults, writeReportJUnit, echoVerifyProgress, main };
