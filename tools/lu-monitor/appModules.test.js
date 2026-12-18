"use strict";
/**
 * The module graph under app/, checked as a graph.
 *
 *   npm --prefix server run test:panel
 *
 * Splitting the panel's one inline script into thirteen modules moved every
 * shared helper behind an `import`, and the failure that creates is silent: a
 * function that calls `esc` from a module that forgot to import it parses fine,
 * links fine, and throws only when a player opens that tab and that branch runs.
 * Nothing else in the suite would catch it -- panelIndustry.test.js mounts the
 * whole graph, but it can only reach the code paths it exercises.
 *
 * So this walks every module's AST and reports any identifier it references but
 * never binds or imports. It is coarse on purpose: one binding set per file, no
 * shadowing, so a name declared in any scope counts as declared everywhere in
 * that file. That gives up on catching a genuine shadowing mistake, and in
 * exchange it never has a false positive -- which is what makes it a test rather
 * than a report somebody learns to ignore.
 */

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const parser = require(path.join(__dirname, "..", "..", "node_modules", "@babel", "parser"));

const APP_DIR = path.join(__dirname, "app");
const GLOBALS = new Set([
  "document", "window", "console", "fetch", "setTimeout", "clearTimeout",
  "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame",
  "Math", "Date", "JSON", "Number", "String", "Boolean", "Array", "Object", "Set",
  "Map", "Promise", "Error", "RegExp", "Intl", "encodeURIComponent",
  "decodeURIComponent", "isNaN", "isFinite", "parseInt", "parseFloat", "undefined",
  "NaN", "Infinity", "globalThis", "URLSearchParams", "AbortController",
  "performance", "location", "navigator", "devicePixelRatio", "ResizeObserver",
  "Image", "arguments", "structuredClone", "queueMicrotask", "Float32Array",
]);

function bindings(ast) {
  const names = new Set();
  const addPattern = (node) => {
    if (!node) return;
    if (node.type === "Identifier") names.add(node.name);
    else if (node.type === "ObjectPattern") for (const p of node.properties) {
      addPattern(p.type === "RestElement" ? p.argument : p.value);
    } else if (node.type === "ArrayPattern") for (const e of node.elements) addPattern(e);
    else if (node.type === "AssignmentPattern") addPattern(node.left);
    else if (node.type === "RestElement") addPattern(node.argument);
  };
  const walk = (node) => {
    if (!node || typeof node.type !== "string") return;
    switch (node.type) {
      case "VariableDeclarator": addPattern(node.id); break;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ObjectMethod":
      case "ClassMethod":
      case "ClassDeclaration":
      case "ClassExpression":
        if (node.id) names.add(node.id.name);
        for (const p of node.params || []) addPattern(p);
        break;
      case "CatchClause": addPattern(node.param); break;
      case "ImportDeclaration":
        for (const s of node.specifiers) names.add(s.local.name);
        break;
      case "LabeledStatement": names.add(node.label.name); break;
      default: break;
    }
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value.type === "string") walk(value);
    }
  };
  walk(ast.program);
  return names;
}

function references(ast) {
  const out = [];
  const walk = (node, parent, key) => {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "Identifier") {
      // `a?.b` parses as OptionalMemberExpression, not MemberExpression, and `b` is a property
      // in both. Without the second name here every `?.` in app/ reads as an undeclared global,
      // which is a false positive that grows with the panel rather than a check that works.
      const isProperty = parent &&
        (parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") &&
        key === "property" && !parent.computed;
      const isKey = parent && (parent.type === "ObjectProperty" ||
        parent.type === "ObjectMethod" || parent.type === "ClassProperty" ||
        parent.type === "ClassMethod") && key === "key" && !parent.computed;
      const isSpecifier = parent && String(parent.type).startsWith("Import");
      const isLabel = parent && (parent.type === "BreakStatement" ||
        parent.type === "ContinueStatement" || parent.type === "LabeledStatement");
      if (!isProperty && !isKey && !isSpecifier && !isLabel) {
        out.push({ name: node.name, line: node.loc.start.line });
      }
      return;
    }
    for (const k of Object.keys(node)) {
      const value = node[k];
      if (Array.isArray(value)) value.forEach((c) => walk(c, node, k));
      else if (value && typeof value.type === "string") walk(value, node, k);
    }
  };
  walk(ast.program, null, null);
  return out;
}

test("every app/ module resolves the names it uses", () => {
  const files = fs.readdirSync(APP_DIR).filter((f) => f.endsWith(".js"));
  assert.ok(files.length >= 13, "app/ should hold the panel's modules");

  const unresolved = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(APP_DIR, file), "utf8");
    let ast;
    try {
      ast = parser.parse(text, { sourceType: "module" });
    } catch (error) {
      assert.fail(`app/${file} does not parse as a module: ${error.message}`);
    }
    const known = bindings(ast);
    const seen = new Set();
    for (const { name, line } of references(ast)) {
      if (known.has(name) || GLOBALS.has(name) || seen.has(name)) continue;
      seen.add(name);
      unresolved.push(`app/${file}:${line} uses \`${name}\`, which it neither declares nor imports`);
    }
  }
  assert.deepEqual(unresolved, [], unresolved.join("\n"));
});
