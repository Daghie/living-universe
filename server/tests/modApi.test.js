"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const parser = require("@babel/parser");
const root = path.resolve(__dirname, "../..");
const secondary = path.join(root, "server/src/_secondary");

// Check path literals as well as require calls: lazy() and requireOrNull() are
// existing loaders, and hiding the same path in a variable is still a bypass.
function enginePaths(source) {
  const found = [];
  const internal = value => /^(?:\.\.\/)+(?:space(?:\/|$)|services(?:\/|$)|gameStore(?:\/|$)|abyssal(?:\/|$)|config\/subsystemGates)/.test(value.replaceAll("\\", "/"));
  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (node.type === "StringLiteral" && internal(node.value)) {
      found.push(node.value);
    }
    if (node.type === "CallExpression" && node.callee.property?.name === "join" &&
        node.arguments[0]?.name === "__dirname" &&
        node.arguments.slice(1).every(arg => arg.type === "StringLiteral")) {
      const parts = node.arguments.slice(1).map(arg => arg.value);
      const joined = path.posix.normalize(parts.join("/").replaceAll("\\", "/"));
      if (!parts.some(internal) && internal(joined)) found.push(joined);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc") continue;
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") walk(value);
    }
  }
  walk(parser.parse(source));
  return found.sort();
}

function inventory(dir = secondary) {
  const result = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(result, inventory(file));
    else if (entry.name.endsWith(".js")) {
      const paths = enginePaths(fs.readFileSync(file, "utf8"));
      if (paths.length) result[path.relative(secondary, file).replaceAll("\\", "/")] = paths;
    }
  }
  return result;
}

function eagerApiReads(source) {
  const program = parser.parse(source).program;
  const apiNames = new Set();
  const errors = [];
  for (const statement of program.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const binding of statement.declarations) {
      const text = source.slice(binding.init?.start, binding.init?.end);
      if (/require\([\s\S]*["'](?:\.\.\/)+modApi["']/.test(text)) {
        if (binding.id.type !== "Identifier") errors.push("destructured API import");
        else apiNames.add(binding.id.name);
      }
    }
  }
  function walk(node) {
    if (!node || typeof node !== "object") return;
    // Function bodies execute later. Their bootstrap reads are intentional.
    if (/Function/.test(node.type || "")) return;
    if (node.type === "MemberExpression" && apiNames.has(node.object?.name)) {
      errors.push("domain read at module scope");
    }
    if (node.type === "VariableDeclarator" && node.id.type === "ObjectPattern" && apiNames.has(node.init?.name)) {
      errors.push("destructured API binding");
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc") continue;
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") walk(value);
    }
  }
  walk(program);
  return errors;
}

test("secondary mods use the named API; stock exceptions cannot grow", () => {
  const stock = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/stockSecondaryImports.json")));
  assert.deepEqual(inventory(), stock);
  for (const mod of ["allianceAi/", "luMonitor/", "miningMissions/"]) {
    assert.equal(Object.keys(stock).some(file => file.startsWith(mod)), false);
  }
  function checkIdle(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) checkIdle(file);
      else if (entry.name.endsWith(".js")) assert.deepEqual(eagerApiReads(fs.readFileSync(file, "utf8")), [], file);
    }
  }
  checkIdle(secondary);
});

test("the boundary catches lazy and indirect path literals without reading comments", () => {
  assert.deepEqual(enginePaths('// require("../../space/runtime")'), []);
  assert.deepEqual(enginePaths('const p = "../../space/runtime"; lazy(p);'), ["../../space/runtime"]);
  assert.deepEqual(enginePaths('require("../../abyssal").engineSupport.hostLocation;'), ["../../abyssal"]);
  assert.deepEqual(enginePaths('require(path.join(__dirname, "../../services/chat/chatCommands"));'),
    ["../../services/chat/chatCommands"]);
  assert.deepEqual(enginePaths('require(path.join(__dirname, "..", "..", "space", "runtime"));'),
    ["../../space/runtime"]);
  assert.ok(eagerApiReads('const { npcService } = require("../../modApi");').length);
  assert.ok(eagerApiReads('const api = require("../../modApi"); const npc = api.npcService;').length);
  assert.deepEqual(eagerApiReads('const api = require("../../modApi"); function run() { return api.npcService; }'), []);
});

test("public API and fleet readers import without loading an engine or starting work", () => {
  const child = spawnSync(process.execPath, ["-e", `
    const assert = require('node:assert/strict');
    const Module = require('node:module');
    const original = Module._load;
    Module._load = function(id, ...args) {
      if (/[\\\\/](space|services|gameStore|abyssal)([\\\\/]|$)/.test(id)) {
        throw new Error('engine import during public import: ' + id);
      }
      return original.call(this, id, ...args);
    };
    global.setInterval = () => { throw new Error('timer at import'); };
    const engine = require('./server/src/modApi');
    assert(Object.isFrozen(engine));
    require('./server/src/_secondary/allianceAi/fleetMovementDoctrine');
    require('./server/src/_secondary/allianceAi/fleetReachReport');
    require('./server/src/_secondary/luMonitor/server');
  `], { cwd: root, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(child.status, 0, child.stderr);
});

module.exports = { inventory };
