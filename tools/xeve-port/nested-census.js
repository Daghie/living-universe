#!/usr/bin/env node
"use strict";

// HEURISTIC nested-field census (R26 R1 follow-up, coord OK 28 Nov): LU code that BUILDS a record of a typed stock table
// with keys the strict typed node does not list (the G1/lane failures: wallet.operationsByID, goal.workReceipts, pair keys...).
// Method: parse every LU source file with acorn; for each object literal (conditional spreads included) compare its static
// keys with every STRICT node (no `extensions`) of every typed schema. A literal that covers most of a node's keys
// (>= 4 keys, >= 75% of the node, >= 60% of the literal) but also carries keys the node does not list is a candidate.
//   node tools/xeve-port/nested-census.js <tree root> -> JSON [{table,node,extra,file,line}]
// MISSES: records built field by field (obj.k = v), keys computed at run time, builders that cover < 60% of a node, tables
// written from files outside server/src. The v35 world lane and the world sweep stay the net.

const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const MIN_NODE_KEYS = Number(process.env.NC_MIN_NODE || 5);   // nodes with fewer keys are too generic to match by shape
const MIN_OVERLAP = Number(process.env.NC_MIN_OVERLAP || 4);
const NODE_COVER = Number(process.env.NC_NODE_COVER || 0.75);  // share of the node's keys the literal must carry
const LITERAL_SHARE = Number(process.env.NC_LITERAL_SHARE || 0.6); // share of the literal's keys that are node keys

function loadNodes(root) {
  const nested = require(path.join(root, "server/src/gameStore/shared-schema/nestedRecordSql"));
  const captured = {};
  const original = nested.nestedRecordSchema;
  nested.nestedRecordSchema = (view, roots, options) => { captured[view] = roots; return original(view, roots, options); };
  const Database = require(path.join(root, "server/node_modules/better-sqlite3"));
  const { TYPED_TABLES } = require(path.join(root, "server/src/gameStore/shared-schema/version"));
  const { installRuntimeTable } = require(path.join(root, "server/src/gameStore/shared-schema/install"));
  for (const [table, file] of TYPED_TABLES) {
    const db = new Database(":memory:");
    try { installRuntimeTable(db, table, file); } catch { /* the generator output is what we read */ }
    db.close();
  }
  nested.nestedRecordSchema = original;
  const nodes = [];
  const visit = (table, node) => {
    if (!node || node.fragment) return;
    if (!node.extensions && !node.scalar && !node.tuple) {
      const keys = new Set([...(node.fields || []).map(f => f[0]), ...(node.children || []).map(c => c.property)]);
      if (keys.size >= MIN_NODE_KEYS) nodes.push({ table, node: node.table, keys });
    }
    for (const child of node.children || []) visit(table, child.node);
  };
  for (const [table, roots] of Object.entries(captured)) for (const r of roots) visit(table, r.node);
  return nodes;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!["node_modules", "tests", "gameStore"].includes(entry.name)) walkFiles(full, out); } else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

function staticKeys(objectNode) {
  const keys = new Set();
  const add = prop => {
    if (prop.type === "Property" && !prop.computed) {
      if (prop.key.type === "Identifier") keys.add(prop.key.name);
      else if (prop.key.type === "Literal" && typeof prop.key.value === "string") keys.add(prop.key.value);
    } else if (prop.type === "SpreadElement") {
      const arg = prop.argument;
      const branches = arg.type === "ConditionalExpression" ? [arg.consequent, arg.alternate] : arg.type === "LogicalExpression" ? [arg.right] : [];
      for (const branch of branches) if (branch.type === "ObjectExpression") branch.properties.forEach(add);
    }
  };
  objectNode.properties.forEach(add);
  return keys;
}

// Lines LU added or changed against the stock tag (all lines of a LU-only file). Only literals that START on such a line count:
// stock code is stock's business (it passes stock's own schema); LU's additions are what the strict nodes can refuse.
function addedLines(root, relFromServerSrc) {
  const rel = path.join("server/src", relFromServerSrc);
  const ref = process.env.NC_STOCK_REF || "stock-261126.2";
  let inStock = true;
  try { execFileSync("git", ["cat-file", "-e", `${ref}:${rel}`], { cwd: root, stdio: "ignore" }); } catch { inStock = false; }
  if (!inStock) return null; // LU-only file: every line is LU's
  const out = execFileSync("git", ["diff", "--ignore-space-at-eol", "-U0", ref, "HEAD", "--", rel], { cwd: root, encoding: "utf8" });
  const lines = new Set();
  for (const m of out.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]), count = m[2] === undefined ? 1 : Number(m[2]);
    for (let i = 0; i < count; i += 1) lines.add(start + i);
  }
  return lines;
}

function candidates(root) {
  const acorn = require(path.join(root, "node_modules/acorn"));
  const nodes = loadNodes(root);
  const src = path.join(root, "server/src");
  const found = {};
  for (const file of walkFiles(src)) {
    const text = fs.readFileSync(file, "utf8").replace(/\r/g, "");
    let ast;
    try { ast = acorn.parse(text, { ecmaVersion: "latest", locations: true, allowHashBang: true }); } catch { continue; }
    const rel = path.relative(src, file);
    const added = addedLines(root, rel);
    const stack = [ast];
    while (stack.length) {
      const n = stack.pop();
      if (!n || typeof n.type !== "string") continue;
      if (n.type === "ObjectExpression") {
        const keys = staticKeys(n);
        if (keys.size >= 3 && (added === null || added.has(n.loc.start.line))) {
          for (const node of nodes) {
            const overlap = [...keys].filter(k => node.keys.has(k)).length;
            if (overlap < MIN_OVERLAP || overlap < NODE_COVER * node.keys.size || overlap < LITERAL_SHARE * keys.size) continue;
            for (const extra of keys) if (!node.keys.has(extra)) found[`${node.table}|${node.node}|${extra}|${rel}`] = n.loc.start.line;
          }
        }
      }
      for (const value of Object.values(n)) {
        if (Array.isArray(value)) for (const v of value) { if (v && typeof v.type === "string") stack.push(v); }
        else if (value && typeof value.type === "string") stack.push(value);
      }
    }
  }
  return Object.fromEntries(Object.entries(found).sort(([a], [b]) => a < b ? -1 : 1));
}

if (require.main === module) {
  if (!process.argv[2]) { console.error("usage: nested-census.js <tree root>"); process.exit(2); }
  console.log(JSON.stringify(candidates(path.resolve(process.argv[2])), null, 1));
}

module.exports = { candidates, loadNodes };
