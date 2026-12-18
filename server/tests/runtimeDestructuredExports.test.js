"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { builtinModules, createRequire } = require("node:module");
const { parse } = require("@babel/parser");

const runtimeDir = path.resolve(__dirname, "../src/space/runtime");
const root = path.resolve(__dirname, "../..");
const builtins = new Set(builtinModules.map(name => name.replace(/^node:/, "")));

// Read source ASTs only: requiring arbitrary runtime modules would open stores
// and turn an export audit into a world operation. Unresolvable dynamic exports
// are reported as unverified, never silently treated as a passing check.
test("runtime destructured require names exist in their target's exports", () => {
  const parsed = new Map();
  const exportCache = new Map();
  const missing = [];
  const unresolved = [];
  let checked = 0;
  const relative = filename => path.relative(root, filename).replaceAll("\\", "/");
  function walk(node, visit) {
    if (!node || typeof node !== "object") return;
    visit(node);
    for (const [key, value] of Object.entries(node)) {
      if (["loc", "start", "end", "extra", "comments", "tokens"].includes(key)) continue;
      if (Array.isArray(value)) value.forEach(child => walk(child, visit));
      else if (value && typeof value === "object") walk(value, visit);
    }
  }
  function source(filename) {
    if (!parsed.has(filename)) {
      const ast = parse(fs.readFileSync(filename, "utf8"), { sourceType: "unambiguous" });
      const bindings = new Map();
      for (const statement of ast.program.body) {
        if (statement.type !== "VariableDeclaration") continue;
        for (const declaration of statement.declarations) {
          if (declaration.id.type === "Identifier") bindings.set(declaration.id.name, declaration.init);
        }
      }
      parsed.set(filename, { ast, bindings });
    }
    return parsed.get(filename);
  }
  function memberName(node) {
    if (!node) return null;
    if (node.type === "Identifier") return node.name;
    if (node.type === "StringLiteral") return node.value;
    if (node.type === "MemberExpression") {
      const object = memberName(node.object);
      const property = memberName(node.property);
      return object && property ? `${object}.${property}` : null;
    }
    return null;
  }
  function literal(node, filename, seen = new Set()) {
    if (!node) return null;
    if (node.type === "StringLiteral") return node.value;
    if (node.type === "Identifier") {
      if (node.name === "__dirname") return path.dirname(filename);
      if (node.name === "__filename") return filename;
      if (seen.has(node.name)) return null;
      return literal(source(filename).bindings.get(node.name), filename, new Set([...seen, node.name]));
    }
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression" &&
        ["join", "resolve"].includes(node.callee.property.name)) {
      const values = node.arguments.map(arg => literal(arg, filename, seen));
      if (values.every(value => typeof value === "string")) return path[node.callee.property.name](...values);
    }
    return null;
  }
  function requireTarget(node, filename) {
    if (node?.type !== "CallExpression" || node.callee.name !== "require") return null;
    const id = literal(node.arguments[0], filename);
    return id === null ? null : createRequire(filename).resolve(id);
  }
  function objectKeys(node, filename, seen = new Set()) {
    if (!node) return null;
    if (node.type === "Identifier") {
      if (seen.has(node.name)) return null;
      return objectKeys(source(filename).bindings.get(node.name), filename, new Set([...seen, node.name]));
    }
    if (node.type === "CallExpression") {
      const target = requireTarget(node, filename);
      if (target) return exportsOf(target);
      const callee = memberName(node.callee);
      if (["Object.freeze", "Object.seal"].includes(callee)) return objectKeys(node.arguments[0], filename, seen);
      if (callee === "Object.assign") {
        const parts = node.arguments.map(arg => objectKeys(arg, filename, seen));
        return parts.some(part => part === null) ? null : new Set(parts.flatMap(part => [...part]));
      }
      return null;
    }
    if (node.type !== "ObjectExpression") return null;
    const keys = new Set();
    for (const property of node.properties) {
      if (property.type === "SpreadElement") {
        const spread = objectKeys(property.argument, filename, seen);
        if (spread === null) return null;
        for (const name of spread) keys.add(name);
      } else {
        const key = memberName(property.key);
        if (key === null) return null;
        keys.add(key);
      }
    }
    return keys;
  }
  function exportsOf(filename) {
    const builtin = filename.replace(/^node:/, "");
    if (builtins.has(builtin)) return new Set(Object.getOwnPropertyNames(require(filename)));
    if (exportCache.has(filename)) return exportCache.get(filename);
    exportCache.set(filename, null);
    if (filename.endsWith(".json")) {
      const keys = new Set(Object.keys(JSON.parse(fs.readFileSync(filename, "utf8"))));
      exportCache.set(filename, keys);
      return keys;
    }
    let keys = new Set();
    let uncertain = false;
    walk(source(filename).ast.program, node => {
      if (node.type === "AssignmentExpression") {
        const left = memberName(node.left);
        if (left === "module.exports") {
          const replacement = objectKeys(node.right, filename);
          if (replacement === null) uncertain = true;
          else keys = replacement;
        } else if (left?.startsWith("module.exports.")) keys.add(left.slice("module.exports.".length));
        else if (left?.startsWith("exports.")) keys.add(left.slice("exports.".length));
      }
      if (node.type === "CallExpression" && memberName(node.callee) === "Object.assign" &&
          ["module.exports", "exports"].includes(memberName(node.arguments[0]))) {
        for (const argument of node.arguments.slice(1)) {
          const additions = objectKeys(argument, filename);
          if (additions === null) uncertain = true;
          else for (const key of additions) keys.add(key);
        }
      }
      if (node.type === "CallExpression" &&
          ["module.exports", "exports"].includes(memberName(node.arguments[0]))) {
        const callee = memberName(node.callee);
        if (callee === "Object.defineProperty") {
          const key = literal(node.arguments[1], filename);
          if (key === null) uncertain = true;
          else keys.add(key);
        } else if (callee === "Object.defineProperties") {
          const additions = objectKeys(node.arguments[1], filename);
          if (additions === null) uncertain = true;
          else for (const key of additions) keys.add(key);
        }
      }
    });
    const result = uncertain ? null : keys;
    exportCache.set(filename, result);
    return result;
  }
  for (const entry of fs.readdirSync(runtimeDir).filter(name => name.endsWith(".js")).sort()) {
    const filename = path.join(runtimeDir, entry);
    walk(source(filename).ast.program, node => {
      if (node.type !== "VariableDeclarator" || node.id.type !== "ObjectPattern" ||
          node.init?.type !== "CallExpression" || node.init.callee.name !== "require") return;
      const location = `${relative(filename)}:${node.loc.start.line}`;
      const target = requireTarget(node.init, filename);
      if (!target) { unresolved.push(`${location}: dynamic require target`); return; }
      const keys = exportsOf(target);
      if (keys === null) { unresolved.push(`${location}: dynamic exports in ${relative(target)}`); return; }
      for (const property of node.id.properties) {
        if (property.type === "RestElement") continue;
        const name = memberName(property.key);
        if (name === null) { unresolved.push(`${location}: computed binding`); continue; }
        checked++;
        // A default explicitly permits an absent optional export.
        if (!keys.has(name) && property.value.type !== "AssignmentPattern") {
          missing.push(`${location}: ${name} is not exported by ${relative(target)}`);
        }
      }
    });
  }
  console.log(JSON.stringify({ checked, missing, unresolved }, null, 2));
  assert.deepEqual(missing, [], "destructured imports missing from target exports");
  assert.deepEqual(unresolved, [], "static export audit has unverified dynamic targets");
  assert.ok(checked > 0, "guard must inspect runtime imports");
});
