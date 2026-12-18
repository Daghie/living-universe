"use strict";

// Runs Config Editor core commands where the data is.
//
// Native installs: reads run in this process against one cached read-only
// SQLite connection; writes run in a child process (core/cli.js) so each
// GameStore maintenance lease has a process of its own.
//
// Docker installs: one long-lived core/worker.js runs inside the server
// container and answers NDJSON requests. The editor's core files are copied
// (running container) or mounted (stopped container) from this checkout, so
// the worker always matches the app that drives it. Settings and the market
// daemon are reachable from the host in both layouts, so those commands
// always run here.

const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const readline = require("readline");
const { runCompose } = require("./environment");

const CORE_DIR = path.join(__dirname, "..", "core");
const CLI_PATH = path.join(CORE_DIR, "cli.js");
const WORKER_CALL_TIMEOUT_MS = 5 * 60 * 1000;

const HOST_COMMANDS = new Set([
  "settings-export",
  "settings-save",
  "market-status",
  "market-place",
  "market-cancel",
  "market-modify",
  "market-adjust-seed",
]);

let core = null;
function loadCore() {
  if (!core) {
    core = require("../core/editorCore");
    core.setKeepReadConnection(true);
  }
  return core;
}

function runCli(command, args, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, command, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.replace(/^\[eve\.js\]\s*/, "").trim() || `${command} exited with code ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(new Error(`${command} returned unreadable output: ${error.message}`));
      }
    });
    child.stdin.end(JSON.stringify(payload ?? {}));
  });
}

class LocalRunner {
  async call(command, args, payload) {
    const library = loadCore();
    if (library.WRITE_COMMANDS.has(command)) {
      library.closeReadConnection();
      return runCli(command, args, payload);
    }
    return library.runCommand(command, args, payload);
  }

  reset() {
    if (core) core.closeReadConnection();
  }

  describe() {
    return { kind: "local" };
  }
}

class ContainerRunner {
  constructor({ repoRoot, environment }) {
    this.repoRoot = repoRoot;
    this.environment = environment;
    this.child = null;
    this.starting = null;
    this.pending = new Map();
    this.nextId = 1;
    this.mode = null;
    this.session = crypto.randomBytes(4).toString("hex");
  }

  describe() {
    return { kind: "container", worker: this.child ? this.mode : "idle" };
  }

  async ensureWorker() {
    if (this.child) return;
    if (!this.starting) {
      this.starting = this.startWorker().finally(() => { this.starting = null; });
    }
    await this.starting;
  }

  async startWorker() {
    await this.environment.refreshContainers();
    const server = this.environment.containers.server;
    const running = server && server.state === "running";
    const envArgs = ["-e", "EVEJS_EDITOR_REPO_ROOT=/app", "-e", "EVEJS_CONFIG_CLI_DOCKER_PROXY=1"];
    let args;
    if (running) {
      const destination = `/tmp/evejs-config-editor-${this.session}`;
      const copy = await runCompose(this.repoRoot, ["cp", CORE_DIR, `server:${destination}`], { timeoutMs: 60000 });
      if (!copy.ok) {
        throw new Error(`Could not reach the EvEJS server container: ${String(copy.stderr).trim()}`);
      }
      args = ["compose", "exec", "-T", ...envArgs, "server", "node", `${destination}/worker.js`];
      this.mode = "exec";
    } else {
      args = [
        "compose", "run", "--rm", "--no-deps", "-T",
        "-v", `${CORE_DIR}:/opt/evejs-config-editor:ro`,
        ...envArgs, "server", "node", "/opt/evejs-config-editor/worker.js",
      ];
      this.mode = "run";
    }

    const child = spawn("docker", args, {
      cwd: this.repoRoot,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("The EvEJS container did not start the editor worker within 90 seconds."));
      }, 90000);
      const lines = readline.createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          return;
        }
        if (message.id === 0) {
          clearTimeout(timer);
          resolve();
          return;
        }
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        if (message.ok) waiter.resolve(message.result);
        else waiter.reject(new Error(message.error));
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (this.child === child) this.child = null;
        const reason = new Error(lastLines(stderr) || `The editor worker in the container stopped (exit ${code}).`);
        for (const waiter of this.pending.values()) waiter.reject(reason);
        this.pending.clear();
        reject(reason);
      });
    });
    this.child = child;
  }

  async call(command, args, payload, attempt = 0) {
    await this.ensureWorker();
    const id = this.nextId++;
    try {
      return await new Promise((resolve, reject) => {
        // A worker that stops answering would otherwise hold every later
        // request too. Give up on it and start a fresh one on the next call.
        const timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          this.reset();
          reject(Object.assign(
            new Error(`The editor worker in the container did not answer "${command}" within 5 minutes.`),
            { code: "WORKER_TIMEOUT" },
          ));
        }, WORKER_CALL_TIMEOUT_MS);
        this.pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        this.child.stdin.write(`${JSON.stringify({ id, command, args, payload })}\n`);
      });
    } catch (error) {
      // An exec worker dies with its container (a server stop); start over once.
      // Never after a timeout: the command may still be running, and a save
      // sent twice would write twice.
      if (attempt === 0 && !this.child && error.code !== "WORKER_TIMEOUT") {
        return this.call(command, args, payload, 1);
      }
      throw error;
    }
  }

  reset() {
    if (this.child) {
      this.child.stdin.end();
      this.child.kill();
      this.child = null;
    }
  }
}

function lastLines(text) {
  return String(text || "").trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ");
}

class Backend {
  constructor({ repoRoot, environment }) {
    this.repoRoot = repoRoot;
    this.environment = environment;
    this.local = new LocalRunner();
    this.data = this.local;
  }

  useMode(mode) {
    const wantContainer = mode === "docker" || mode === "docker-unreachable";
    if (wantContainer && !(this.data instanceof ContainerRunner)) {
      this.data.reset();
      this.data = new ContainerRunner({ repoRoot: this.repoRoot, environment: this.environment });
    } else if (!wantContainer && this.data !== this.local) {
      this.data.reset();
      this.data = this.local;
    }
  }

  describe() {
    return this.data.describe();
  }

  call(command, args = [], payload = {}) {
    if (this.environment.mode === "docker-unreachable" && !HOST_COMMANDS.has(command)) {
      return Promise.reject(Object.assign(
        new Error("Docker is not running, so the game database cannot be reached."),
        { code: "DOCKER_UNREACHABLE" },
      ));
    }
    const runner = HOST_COMMANDS.has(command) ? this.local : this.data;
    return runner.call(command, args.map(String), payload);
  }

  // After the server container stops or starts, the next call picks the right
  // way into the volume (exec into the running server, or a one-off container).
  resetData() {
    this.data.reset();
  }

  shutdown() {
    this.data.reset();
    this.local.reset();
  }
}

module.exports = { Backend, runCli };
