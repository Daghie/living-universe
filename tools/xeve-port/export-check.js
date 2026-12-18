"use strict";
/**
 * Whole-tree export check (port 261126.2, LU Port Exports Check).
 *
 * Class of bug: a file destructures `const { fn } = require("./mod")` (or calls
 * `mod.fn()` on a required module) but the target module's `module.exports` has no
 * such name -- typically a stock-verbatim file calling a function that an LU-kept
 * module lacks, or the reverse. At runtime that is "fn is not a function" the first
 * time the call site runs, which a node --check never sees.
 *
 * Static (acorn), no module is ever loaded. A target whose exports cannot be listed
 * statically (spread, computed key, `module.exports = someIdentifier`, dynamic
 * assignment) is reported as OPEN and is NOT checked -- never counted as a pass.
 *
 * CLI: node tools/xeve-port/export-check.js [--root <dir>] [--json] [--allow-open]
 * Exit 1 when any miss exists.
 */
const fs = require("node:fs");
const path = require("node:path");
const acorn = require("acorn");

const SCAN_DIRS = ["server"];
const SKIP_DIRS = new Set(["node_modules", ".git", "_local", "nimbalyst-local"]);
const CANDIDATE_SUFFIXES = ["", ".js", ".cjs", "/index.js"];

function parse(src) {
  return acorn.parse(src, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true, allowHashBang: true });
}

function walk(node, visit, parent = null) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    const v = node[key];
    if (Array.isArray(v)) for (const c of v) { if (c && typeof c.type === "string") walk(c, visit, node); }
    else if (v && typeof v.type === "string") walk(v, visit, node);
  }
}

// Resolve the string argument of require(...) to a relative specifier, or null.
function requireSpecifier(arg) {
  if (!arg) return null;
  if (arg.type === "Literal" && typeof arg.value === "string") return arg.value;
  if (arg.type === "TemplateLiteral" && arg.expressions.length === 0) return arg.quasis[0].value.cooked;
  // path.join(__dirname, "a", "b") / path.resolve(__dirname, ...)
  if (arg.type === "CallExpression" && arg.callee.type === "MemberExpression" && !arg.callee.computed &&
      arg.callee.object.type === "Identifier" && arg.callee.object.name === "path" &&
      ["join", "resolve"].includes(arg.callee.property.name) &&
      arg.arguments.length >= 2 && arg.arguments[0].type === "Identifier" && arg.arguments[0].name === "__dirname") {
    const parts = [];
    for (const a of arg.arguments.slice(1)) {
      if (a.type === "Literal" && typeof a.value === "string") parts.push(a.value);
      else if (a.type === "TemplateLiteral" && a.expressions.length === 0) parts.push(a.quasis[0].value.cooked);
      else return null;
    }
    return "./" + parts.join("/");
  }
  return null;
}

function isRequireCall(node) {
  return node && node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require" && node.arguments.length === 1;
}

function propKeyName(prop) {
  if (prop.computed) return null;
  if (prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "Literal") return String(prop.key.value);
  return null;
}


const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
function patternNames(pat, out) {
  if (!pat) return out;
  if (pat.type === "Identifier") out.add(pat.name);
  else if (pat.type === "ObjectPattern") for (const p of pat.properties) patternNames(p.type === "RestElement" ? p.argument : p.value, out);
  else if (pat.type === "ArrayPattern") for (const e of pat.elements) patternNames(e, out);
  else if (pat.type === "AssignmentPattern") patternNames(pat.left, out);
  else if (pat.type === "RestElement") patternNames(pat.argument, out);
  return out;
}
// Names declared by this scope node itself (params, own declarations; nested functions not entered).
function declaredHere(scope) {
  const names = new Set();
  if (FUNCTION_TYPES.has(scope.type)) {
    for (const p of scope.params) patternNames(p, names);
    if (scope.type === "FunctionExpression" && scope.id) names.add(scope.id.name);
  }
  if (scope.type === "CatchClause") patternNames(scope.param, names);
  if (scope.type === "ForStatement" && scope.init && scope.init.type === "VariableDeclaration") for (const d of scope.init.declarations) patternNames(d.id, names);
  if ((scope.type === "ForOfStatement" || scope.type === "ForInStatement") && scope.left.type === "VariableDeclaration") for (const d of scope.left.declarations) patternNames(d.id, names);
  const body = scope.type === "BlockStatement" || scope.type === "Program" ? scope.body : FUNCTION_TYPES.has(scope.type) && scope.body.type === "BlockStatement" ? scope.body.body : [];
  const scan = (stmt) => {
    if (!stmt) return;
    if (stmt.type === "VariableDeclaration") for (const d of stmt.declarations) patternNames(d.id, names);
    else if (stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") { if (stmt.id) names.add(stmt.id.name); }
  };
  for (const st of body) scan(st);
  return names;
}

/** Statically list a module's export names. Returns { names:Set, open:string|null, hasExports:bool }. */
function analyzeExports(ast) {
  const names = new Set();
  let open = null;
  let hasExports = false;
  const isModuleExports = (n) => n && n.type === "MemberExpression" && !n.computed && n.object.type === "Identifier" && n.object.name === "module" && n.property.name === "exports";
  const isExportsId = (n) => n && n.type === "Identifier" && n.name === "exports";
  const target = (n) => isModuleExports(n) || isExportsId(n);
  // name -> ObjectExpression for `const x = {...}` so `module.exports = x` can be listed
  const objectBindings = new Map();
  walk(ast, (node) => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init && node.init.type === "ObjectExpression") {
      objectBindings.set(node.id.name, node.init);
    }
  });
  const addObject = (obj) => {
    for (const prop of obj.properties) {
      if (prop.type === "SpreadElement") { open = open || "spread in module.exports object"; continue; }
      const k = propKeyName(prop);
      if (k === null) open = open || "computed key in module.exports object"; else names.add(k);
    }
  };
  walk(ast, (node) => {
    if (node.type === "AssignmentExpression" && node.operator === "=") {
      const left = node.left;
      if (isModuleExports(left)) {
        hasExports = true;
        const r = node.right;
        if (r.type === "ObjectExpression") addObject(r);
        else if (r.type === "Identifier" && objectBindings.has(r.name)) addObject(objectBindings.get(r.name));
        else open = open || `module.exports = ${r.type}`;
      } else if (left.type === "MemberExpression" && target(left.object)) {
        hasExports = true;
        if (left.computed) open = open || "computed module.exports[...] assignment";
        else names.add(left.property.name || String(left.property.value));
      }
    } else if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && !node.callee.computed &&
      node.callee.object.type === "Identifier" && node.callee.object.name === "Object") {
      const fn = node.callee.property.name;
      const first = node.arguments[0];
      if (first && target(first)) {
        hasExports = true;
        if (fn === "assign") {
          for (const a of node.arguments.slice(1)) {
            if (a.type === "ObjectExpression") addObject(a); else open = open || "Object.assign(module.exports, <non-literal>)";
          }
        } else if (fn === "defineProperty" || fn === "defineProperties") {
          const a = node.arguments[1];
          if (fn === "defineProperty" && a && a.type === "Literal") names.add(String(a.value));
          else open = open || `Object.${fn}(module.exports, ...)`;
        } else open = open || `Object.${fn}(module.exports)`;
      }
    }
  });
  return { names, open, hasExports };
}

function resolveModule(fromFile, spec, files) {
  if (!spec || !(spec.startsWith("./") || spec.startsWith("../"))) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  for (const suffix of CANDIDATE_SUFFIXES) if (files.has(base + suffix)) return base + suffix;
  return null;
}

/**
 * files: Map<posixRelPath, sourceText>. Returns { misses, guarded, open, parseErrors, checkedSites }.
 */
function checkSources(files) {
  const asts = new Map();
  const parseErrors = [];
  for (const [file, src] of files) {
    if (!file.endsWith(".js") && !file.endsWith(".cjs")) continue;
    try { asts.set(file, parse(src)); } catch (e) { parseErrors.push({ file, error: String(e.message) }); }
  }
  const exportsOf = new Map();
  const exportsFor = (file) => {
    if (!exportsOf.has(file)) exportsOf.set(file, analyzeExports(asts.get(file)));
    return exportsOf.get(file);
  };
  const misses = [];
  const guarded = [];
  const open = new Map();
  let checkedSites = 0;

  const report = (list, file, node, targetFile, name, kind) => {
    list.push({ file, line: node.loc ? node.loc.start.line : lineOf(files.get(file), node.start), target: targetFile, name, kind });
  };
  const lineOf = (src, pos) => src.slice(0, pos).split("\n").length;

  for (const [file, ast] of asts) {
    const src = files.get(file);
    // Collect every `x = require(...)` binding with the scope node it lives in.
    const sites = [];
    const stack = [];
    const enter = (node, parent) => {
      if (node.type === "VariableDeclarator" && isRequireCall(node.init)) {
        const spec = requireSpecifier(node.init.arguments[0]);
        const targetFile = resolveModule(file, spec, files);
        if (targetFile && asts.has(targetFile)) {
          let scope = parent; // VariableDeclaration
          sites.push({ node, id: node.id, targetFile, declParent: scope });
        }
      }
    };
    walk(ast, enter);
    // Parent map for scope lookup + typeof guards.
    const parents = new Map();
    walk(ast, (n, p) => parents.set(n, p));
    const scopeOf = (n) => {
      let cur = parents.get(n);
      while (cur && !["BlockStatement", "Program", "FunctionBody", "StaticBlock"].includes(cur.type)) cur = parents.get(cur);
      return cur || ast;
    };
    const isTypeofGuarded = (name, scope) => {
      let found = false;
      walk(scope, (n) => { if (n.type === "UnaryExpression" && n.operator === "typeof" && n.argument.type === "Identifier" && n.argument.name === name) found = true; });
      return found;
    };
    for (const site of sites) {
      const info = exportsFor(site.targetFile);
      const scope = scopeOf(site.declParent);
      const exportsKnown = info.hasExports && !info.open;
      if (info.open) open.set(site.targetFile, info.open);
      if (!info.hasExports && !info.open) open.set(site.targetFile, "no module.exports found");
      if (site.id.type === "ObjectPattern") {
        for (const prop of site.id.properties) {
          if (prop.type !== "Property") continue;
          const name = propKeyName(prop);
          if (name === null) continue;
          checkedSites++;
          if (!exportsKnown || info.names.has(name)) continue;
          const local = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
          const hasDefault = prop.value.type === "AssignmentPattern";
          const isGuarded = hasDefault || (local.type === "Identifier" && isTypeofGuarded(local.name, scope));
          report(isGuarded ? guarded : misses, file, prop, site.targetFile, name, "destructure");
        }
      } else if (site.id.type === "Identifier") {
        const modName = site.id.name;
        const reassigned = (() => { let r = false; walk(scope, (n) => { if (n.type === "AssignmentExpression" && n.left.type === "Identifier" && n.left.name === modName) r = true; }); return r; })();
        if (reassigned || !exportsKnown) continue;
        walk(scope, (n, p) => {
          if (n.type !== "MemberExpression" || n.computed || n.object.type !== "Identifier" || n.object.name !== modName) return;
          const name = n.property.name;
          const isCall = p && p.type === "CallExpression" && p.callee === n;
          const isAssignTarget = p && p.type === "AssignmentExpression" && p.left === n;
          if (isAssignTarget) return;
          // A nearer scope redeclares the name (a local Map/array/instance): not the required module.
          for (let a = parents.get(n); a && a !== scope; a = parents.get(a)) {
            if (declaredHere(a).has(modName)) return;
          }
          // Prototype/builtin members every object has.
          if (Object.prototype.hasOwnProperty.call(Object.prototype, name) || name === "default") return;
          if (!isCall) return; // reads are not checked: guarded feature probes (`mod.x && mod.x()`) are common
          checkedSites++;
          if (info.names.has(name)) return;
          // `typeof mod.fn === "function" && mod.fn()` style probes are guarded.
          const guardedHere = (() => { let g = false; walk(scope, (m, mp) => {
            if (m.type === "MemberExpression" && !m.computed && m.object.type === "Identifier" && m.object.name === modName && m.property.name === name && mp &&
              ((mp.type === "ConditionalExpression" && mp.test === m) || (mp.type === "LogicalExpression" && mp.left === m) || (mp.type === "IfStatement" && mp.test === m))) g = true; if (m.type === "UnaryExpression" && m.operator === "typeof" && m.argument.type === "MemberExpression" && !m.argument.computed && m.argument.object.type === "Identifier" && m.argument.object.name === modName && m.argument.property.name === name) g = true; }); return g; })();
          report(guardedHere ? guarded : misses, file, n, site.targetFile, name, "member-call");
        });
      }
    }
    // `require(x).name(...)` chained call.
    walk(ast, (n) => {
      if (n.type === "MemberExpression" && !n.computed && isRequireCall(n.object)) {
        const targetFile = resolveModule(file, requireSpecifier(n.object.arguments[0]), files);
        if (!targetFile || !asts.has(targetFile)) return;
        const info = exportsFor(targetFile);
        if (info.open || !info.hasExports) return;
        checkedSites++;
        if (!info.names.has(n.property.name)) report(misses, file, n, targetFile, n.property.name, "inline-require");
      }
    });
  }
  const byKey = (a, b) => (a.file + a.line).localeCompare(b.file + b.line);
  misses.sort(byKey); guarded.sort(byKey);
  return { misses, guarded, open: [...open].map(([file, why]) => ({ file, why })).sort((a, b) => a.file.localeCompare(b.file)), parseErrors, checkedSites };
}

function collectFiles(root, scanDirs = SCAN_DIRS) {
  const files = new Map();
  const visit = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const a = path.join(abs, ent.name);
      const r = rel + "/" + ent.name;
      if (ent.isDirectory()) visit(a, r);
      else if (/\.c?js$/.test(ent.name)) files.set(r, fs.readFileSync(a, "utf8"));
    }
  };
  for (const d of scanDirs) if (fs.existsSync(path.join(root, d))) visit(path.join(root, d), d);
  return files;
}

function runCheck(root, options = {}) {
  const files = collectFiles(root, options.scanDirs);
  if (options.override) for (const [k, v] of Object.entries(options.override)) files.set(k, typeof v === "function" ? v(files.get(k)) : v);
  return checkSources(files);
}

module.exports = { checkSources, analyzeExports, collectFiles, runCheck, parse };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const rootIdx = argv.indexOf("--root");
  const root = rootIdx >= 0 ? argv[rootIdx + 1] : path.resolve(__dirname, "../..");
  const r = runCheck(root);
  if (argv.includes("--json")) console.log(JSON.stringify(r, null, 2));
  else {
    for (const m of r.misses) console.log(`MISS  ${m.file}:${m.line}  ${m.kind} '${m.name}' not exported by ${m.target}`);
    for (const m of r.guarded) console.log(`guard ${m.file}:${m.line}  ${m.kind} '${m.name}' not exported by ${m.target} (typeof/default guarded)`);
    for (const o of r.open) console.log(`open  ${o.file}  (${o.why}) - exports not statically listable, its consumers are NOT checked`);
    for (const e of r.parseErrors) console.log(`parse ${e.file}  ${e.error}`);
  }
  console.log(`export-check: misses=${r.misses.length} guarded=${r.guarded.length} open-targets=${r.open.length} parse-errors=${r.parseErrors.length} sites-checked=${r.checkedSites}`);
  process.exit(r.misses.length || r.parseErrors.length ? 1 : 0);
}
