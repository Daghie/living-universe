"use strict";

// The moon composition pack (#514). Moon survey probes, refineries and the Metenox drill read
// their ores from _local/gameStore/moon-compositions.json; without it every moon has none (the
// game fails closed). Stock EveJS's Setup makes a missing pack with its own generator
// (tools/Setup/Setup-EvEJS.ps1, docker/entrypoint.sh); an LU install updated with this tool never
// runs Setup, so the tool makes it the same way: the same script, --if-missing, the install's own
// static data. The generator keeps an existing pack and writes a new one atomically, so this
// never replaces a pack and never touches the world, the market or the settings.
//
//   needsPack(root, generatorRoot) -> { needed, reason }
//   invocation(root)               -> { cwd, script, args, env }   (what Setup runs)
//   generatePack(root, { run })    -> { ok, generated, kept, output, reason }

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const PACK_REL = "_local/gameStore/moon-compositions.json";
const GENERATOR_REL = "tools/moon-data/generate-moon-composition-pack.js";
const STATIC_DATA_REL = "_local/gameStore/data";
// The command that makes a missing pack later, by hand (tools/lu-update.js moon-pack).
const COMMAND = "node tools/lu-update.js moon-pack";

function toAbs(root, rel) {
  return path.join(root, ...rel.split("/"));
}

// Why this install needs no pack made now, or { needed: true }. `generatorRoot` is where the
// generator is looked for: the new release before an update, the install itself otherwise.
function needsPack(root, generatorRoot = root) {
  if (fs.existsSync(toAbs(root, PACK_REL))) return { needed: false, reason: "present" };
  if (!fs.existsSync(toAbs(generatorRoot, GENERATOR_REL))) return { needed: false, reason: "no-generator" };
  if (!fs.existsSync(toAbs(root, STATIC_DATA_REL))) return { needed: false, reason: "no-static-data" };
  return { needed: true, reason: "missing" };
}

// Setup's own call: node <generator> --if-missing --out <pack>, with EVEJS_GAMESTORE_DATA_DIR on
// the install's static data. The seed is the generator's (EVEJS_MOON_WORLD_SEED when the operator
// set one, else its default), exactly as Setup leaves it.
function invocation(root) {
  return {
    cwd: root,
    script: toAbs(root, GENERATOR_REL),
    args: ["--if-missing", "--out", toAbs(root, PACK_REL)],
    env: { EVEJS_GAMESTORE_DATA_DIR: toAbs(root, STATIC_DATA_REL) },
  };
}

function defaultRun({ cwd, script, args, env }) {
  const res = spawnSync(process.execPath, [script, ...args], {
    cwd, env: { ...process.env, ...env }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${res.stdout || ""}${res.stderr || ""}${res.error ? res.error.message : ""}`;
  return { ok: res.status === 0, code: res.status, output: output.slice(-4000) };
}

// Makes the pack when it is missing. A pack that exists is kept (never regenerated: its seed and
// rules are the world's for good).
function generatePack(root, { run = defaultRun } = {}) {
  const need = needsPack(root);
  if (!need.needed) return { ok: need.reason === "present", generated: false, kept: need.reason === "present", reason: need.reason, output: "" };
  const res = run(invocation(root)) || {};
  const made = fs.existsSync(toAbs(root, PACK_REL));
  if (res.ok && made) return { ok: true, generated: true, kept: false, reason: "generated", output: String(res.output || "") };
  return {
    ok: false, generated: false, kept: false, reason: res.ok ? "not-written" : "failed",
    output: String(res.output || "").trim().split("\n").slice(-3).join(" "), code: res.code,
  };
}

function reasonText(reason) {
  if (reason === "no-static-data") return `the install has no static game data (${STATIC_DATA_REL}); build it with EveJS's Setup first`;
  if (reason === "no-generator") return `the install has no generator (${GENERATOR_REL})`;
  if (reason === "not-written") return "the generator finished but wrote no pack";
  return "the generator failed";
}

module.exports = { PACK_REL, GENERATOR_REL, STATIC_DATA_REL, COMMAND, needsPack, invocation, generatePack, defaultRun, reasonText };
