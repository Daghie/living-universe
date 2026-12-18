"use strict";

// Works out what kind of EvEJS install this is and what state it is in, and
// starts/stops the game server where that is possible:
//
//   native  - the server runs from this checkout (StartServer.bat); its data
//             lives in _local/gameStore on this machine.
//   docker  - the server runs in the compose project next to this checkout; its
//             data lives in the evejs-data volume.
//   docker-unreachable - Docker did not answer, so the deployment cannot be
//             confirmed automatically.

const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const COMPOSE_TIMEOUT_MS = 15000;

function parseComposePsJson(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];
  try {
    if (trimmed.startsWith("[")) return JSON.parse(trimmed);
    return trimmed.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    return [];
  }
}

function runCompose(repoRoot, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn("docker", ["compose", ...args], {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), options.timeoutMs || COMPOSE_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
      if (options.onOutput) options.onOutput(chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
      if (options.onOutput) options.onOutput(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, missing: error.code === "ENOENT", stdout, stderr: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

// Resolves true when something accepts TCP connections on the port.
function probePort(port, host = "127.0.0.1", timeoutMs = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ port: Number(port), host });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

class Environment {
  constructor({ repoRoot, preferredMode = "auto" }) {
    this.repoRoot = repoRoot;
    this.preferredMode = preferredMode;
    this.composeFile = path.join(repoRoot, "compose.yaml");
    this.dockerAvailable = null;
    this.mode = null;
    this.containers = {};
    this.detail = "";
  }

  hasComposeProject() {
    return fs.existsSync(this.composeFile);
  }

  // Decides native vs docker. Called at start and whenever the user asks for a
  // re-check; the answer only changes when containers appear or disappear.
  async detect() {
    // An explicit game store path always wins: the operator has named the
    // store to edit, so commands must not go to a container's store instead.
    if (process.env.EVEJS_GAMESTORE_DATA_DIR || process.env.EVEJS_GAMESTORE_SQLITE_PATH) {
      this.mode = "native";
      this.detail = "EVEJS_GAMESTORE_DATA_DIR or EVEJS_GAMESTORE_SQLITE_PATH is set";
      return this.mode;
    }
    if (this.preferredMode === "native" || !this.hasComposeProject()) {
      this.mode = "native";
      this.detail = this.preferredMode === "native" ? "Chosen in preferences" : "No compose.yaml in this checkout";
      return this.mode;
    }
    const probe = await runCompose(this.repoRoot, ["ps", "-a", "--format", "json"]);
    if (probe.missing) {
      this.dockerAvailable = false;
      this.mode = this.preferredMode === "docker" ? "docker-unreachable" : "native";
      this.detail = "Docker is not installed";
      return this.mode;
    }
    this.dockerAvailable = true;
    if (!probe.ok) {
      // A leftover local database can coexist with a Docker deployment.
      // Require the operator to choose Native before using it.
      this.detail = String(probe.stderr || "").trim().split("\n")[0].slice(0, 160) || "Docker did not answer";
      this.mode = "docker-unreachable";
      return this.mode;
    }
    this.containers = this.indexContainers(parseComposePsJson(probe.stdout));
    if (this.preferredMode === "docker" || this.containers.server) {
      this.mode = "docker";
      this.detail = "EvEJS containers found";
    } else {
      this.mode = "native";
      this.detail = "Docker is installed, but this checkout has no EvEJS containers";
    }
    return this.mode;
  }

  indexContainers(list) {
    const byService = {};
    for (const container of list) {
      const service = container.Service || String(container.Name || "").replace(/^.*?-(\w[\w-]*?)-\d+$/, "$1");
      if (!service) continue;
      byService[service] = {
        name: container.Name,
        state: String(container.State || "").toLowerCase(),
        health: String(container.Health || "").toLowerCase(),
        status: container.Status || "",
      };
    }
    return byService;
  }

  async refreshContainers() {
    const probe = await runCompose(this.repoRoot, ["ps", "-a", "--format", "json"]);
    if (!probe.ok) {
      if (this.mode === "docker") {
        this.mode = "docker-unreachable";
        this.detail = String(probe.stderr || "").trim().split("\n")[0].slice(0, 160) || "Docker did not answer";
      }
      return false;
    }
    if (this.mode === "docker-unreachable") this.mode = "docker";
    this.containers = this.indexContainers(parseComposePsJson(probe.stdout));
    return true;
  }

  // Server state as the UI shows it: online / starting / offline / unknown.
  async serverState(serverPort) {
    if (this.mode === "docker") {
      await this.refreshContainers();
      const server = this.containers.server;
      if (!server) return { state: "offline", detail: "No server container yet" };
      if (server.state !== "running") return { state: "offline", detail: server.status };
      if (server.health === "starting") return { state: "starting", detail: server.status };
      if (server.health === "unhealthy") return { state: "unhealthy", detail: server.status };
      return { state: "online", detail: server.status };
    }
    if (this.mode === "docker-unreachable") {
      await this.refreshContainers();
      return { state: "unknown", detail: this.detail };
    }
    const listening = await probePort(serverPort);
    return listening
      ? { state: "online", detail: `Listening on port ${serverPort}` }
      : { state: "offline", detail: `Nothing is listening on port ${serverPort}` };
  }

  canControlServer() {
    return this.mode === "docker" || this.mode === "native";
  }

  // Docker: compose does it all. Native: StartServer.bat opens in its own
  // console window, exactly as if the user had double-clicked it.
  async startServer(onOutput) {
    if (this.mode === "docker") {
      const result = await runCompose(this.repoRoot, ["up", "-d", "server"], { timeoutMs: 600000, onOutput });
      if (!result.ok) throw new Error(lastLine(result.stderr) || "docker compose up failed");
      return;
    }
    this.openConsoleScript("StartServer.bat", ["--server-only"], "EvEJS Server");
  }

  async stopServer(onOutput) {
    if (this.mode !== "docker") {
      throw new Error("A native server runs in its own window. Close that window (or press Ctrl+C in it) to stop it.");
    }
    const result = await runCompose(this.repoRoot, ["stop", "server"], { timeoutMs: 120000, onOutput });
    if (!result.ok) throw new Error(lastLine(result.stderr) || "docker compose stop failed");
  }

  async restartServer(onOutput) {
    if (this.mode !== "docker") {
      throw new Error("A native server restarts by closing its window and starting it again.");
    }
    const result = await runCompose(this.repoRoot, ["restart", "server"], { timeoutMs: 180000, onOutput });
    if (!result.ok) throw new Error(lastLine(result.stderr) || "docker compose restart failed");
  }

  async startMarket(onOutput) {
    if (this.mode === "docker") {
      const result = await runCompose(this.repoRoot, ["up", "-d", "market"], { timeoutMs: 600000, onOutput });
      if (!result.ok) throw new Error(lastLine(result.stderr) || "docker compose up market failed");
      return;
    }
    this.openConsoleScript("StartMarketServer.bat", [], "EvEJS Market");
  }

  async startDocker() {
    const candidates = [
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Docker", "Docker", "Docker Desktop.exe"),
    ];
    const desktop = candidates.find((candidate) => fs.existsSync(candidate));
    if (!desktop) throw new Error("Docker Desktop was not found. Start Docker yourself, then press Check again.");
    spawn(desktop, [], { detached: true, stdio: "ignore", windowsHide: false }).unref();
  }

  openConsoleScript(scriptName, args, title) {
    const scriptPath = path.join(this.repoRoot, scriptName);
    if (!fs.existsSync(scriptPath)) throw new Error(`${scriptName} was not found in ${this.repoRoot}.`);
    spawn("cmd.exe", ["/c", "start", `"${title}"`, "/D", `"${this.repoRoot}"`, `"${scriptPath}"`, ...args], {
      cwd: this.repoRoot,
      detached: true,
      stdio: "ignore",
      windowsVerbatimArguments: true,
    }).unref();
  }

  openFolder(folderPath) {
    if (!folderPath || !fs.existsSync(folderPath)) throw new Error(`Folder not found: ${folderPath}`);
    spawn("explorer.exe", [folderPath], { detached: true, stdio: "ignore" }).unref();
  }

  dockerVersion() {
    const result = spawnSync("docker", ["--version"], { encoding: "utf8", windowsHide: true });
    return result.status === 0 ? String(result.stdout).trim() : null;
  }
}

function lastLine(text) {
  return String(text || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
}

module.exports = { Environment, probePort, runCompose };
