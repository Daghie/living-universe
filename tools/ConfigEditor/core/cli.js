"use strict";

// Command-line access to the Config Editor core:
//
//   node tools/ConfigEditor/core/cli.js <command> [args...] < payload.json
//
// Prints the command's JSON result on stdout. Errors go to stderr with exit
// code 1. The app server also runs write commands through this script, so each
// GameStore maintenance lease lives and dies with its own process.

const { silenceConsole } = require("./stdio");

silenceConsole();

const fs = require("fs");
const { runCommand } = require("./editorCore");

function readPayload() {
  if (process.stdin.isTTY) return {};
  const input = fs.readFileSync(0, "utf8").trim();
  return input === "" ? {} : JSON.parse(input);
}

async function main() {
  const [command = "settings-export", ...args] = process.argv.slice(2);
  const result = await runCommand(command, args, readPayload());
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`[eve.js] ${error && error.message ? error.message : error}\n`);
  process.exitCode = 1;
});
