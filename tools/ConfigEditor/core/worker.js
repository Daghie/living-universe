"use strict";

// Long-lived command worker for Docker installs. The app server starts it once
// inside the server container (docker compose exec/run) and talks NDJSON over
// stdio, so each request costs a pipe round trip rather than a container start:
//
//   -> {"id":1,"command":"pilots","args":[],"payload":{}}
//   <- {"id":1,"ok":true,"result":{...}}
//
// Requests are handled one at a time, in order. Write commands run in a fresh
// child process of core/cli.js, exactly as on a native install.

const { silenceConsole } = require("./stdio");

silenceConsole();

const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");
const core = require("./editorCore");

core.setKeepReadConnection(true);

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function runIsolated(command, args, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "cli.js"), command, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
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

async function handle(request) {
  const { id, command, args = [], payload = {} } = request;
  try {
    let result;
    if (core.WRITE_COMMANDS.has(command)) {
      core.closeReadConnection();
      result = await runIsolated(command, args.map(String), payload);
    } else {
      result = await core.runCommand(command, args, payload);
    }
    send({ id, ok: true, result });
  } catch (error) {
    send({ id, ok: false, error: String(error && error.message ? error.message : error) });
  }
}

let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch (error) {
    send({ id: null, ok: false, error: `Unreadable request: ${error.message}` });
    return;
  }
  queue = queue.then(() => handle(request));
}).on("close", () => {
  queue.then(() => {
    core.closeReadConnection();
    process.exit(0);
  });
});

send({ id: 0, ok: true, result: { ready: true, pid: process.pid, node: process.version } });
