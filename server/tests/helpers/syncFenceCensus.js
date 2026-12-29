"use strict";
// #430a R5, the S0 census expressed as a guard. Source only; never loads a store.
const fs = require("node:fs"), path = require("node:path"), acorn = require("acorn");
const direct = new Set(["flushTableSync", "handoffOrSync", "flushTablesSync", "flushAllSync"]);
const indirect = new Set(["flushDurably", "flushHandoff", "persistStateDurably", "persistRetirementStateDurably", "checkpointBounded", "luCheckpoint", "flushSourceJournalDurably", "flushStock", "fenceSync", "fenceResumable"]);
// LU's save helpers beside stock code (port 261223.2). The wait itself sits in the helper, so the helper's CALLER is the
// place that decides who waits: each call is a site of its own, else a new tick caller of a tagged helper stays unseen.
// Every function a helper exports is named here: true = it waits for a save, false = it never does.
const fenceHelpers = {
  tableSaveFence: { saved: true },
  dungeonSaveFence: { commit: true, settleDiff: true, beforeGraphReward: true, readSaved: false },
  essSaveFence: { saveOrRestore: true },
  characterDeletionFence: { deletionSaved: true },
  walletCommitFence: { assertCommandCommitted: true, localJournalLegFailure: true },
  missionSaveFences: { fenced: true, accept: true, acceptRetryConversation: false },
  siteHazardDurability: { flushDeath: true, flushRetired: true },
};
const helperName = new RegExp(Object.keys(fenceHelpers).join("|"));
const helperRequire = new RegExp(`/(${Object.keys(fenceHelpers).join("|")})(?:\\.js)?$`);
// The helper a path names, as a plain string or as the end of a template string, else null.
function namedHelper(node) {
  const text = node?.type === "TemplateLiteral" ? node.quasis.at(-1).value.cooked : node?.value;
  return typeof text === "string" ? helperRequire.exec(`/${text}`)?.[1] || null : null;
}
function helperPath(node) {
  const argument = node.arguments[0];
  return argument?.type === "CallExpression" ? argument.arguments.at(-1) : argument;
}
// The helper a `require("…/tableSaveFence")` or `require(path.join(__dirname, "…/tableSaveFence"))` loads, else null.
function helperOf(node) {
  return node?.type === "CallExpression" && node.callee.name === "require" ? namedHelper(helperPath(node)) : null;
}
// `const { saved, commit: x } = …` and nothing else: no default, no rest, no nesting.
const plainPattern = (id) => id.type === "ObjectPattern" &&
  id.properties.every(entry => entry.type === "Property" && !entry.computed && entry.value.type === "Identifier");
function scanSource(file, source) {
  const missionFile = file.includes("_secondary/miningMissions/");
  if (!/flushTableSync|flushTablesSync|flushAllSync|handoffOrSync|flushDurably|persistStateDurably|checkpointBounded|luCheckpoint|flushSourceJournalDurably|flushStock|fenceSync|fenceResumable/.test(source) && !helperName.test(source) &&
      !(missionFile && /\.flush\s*\(/.test(source))) return [];
  const tree = acorn.parse(source, { ecmaVersion: "latest", sourceType: "script", locations: true, allowHashBang: true });
  const rows = [], ordinals = new Map(), lu = /ambientTraffic|_secondary\/(miningMissions|capsuleerRecovery)|services\/xEve/.test(file);
  function add(node, name, owners) {
    const stem = `${file}|${owners.join(" > ")}|${name}`, ordinal = (ordinals.get(stem) || 0) + 1;
    ordinals.set(stem, ordinal);
    rows.push({ site: `${stem}|${ordinal}`, file, owner: owners.join(" > "), call: name, line: node.loc.start.line });
  }
  // Names this file gives a helper (`const fence = require(…)`) or one of its functions (`const { saved: x } = require(…)`).
  const modules = new Map(), functions = new Map();
  (function names(node) {
    if (!node || typeof node !== "object") return;
    const helper = node.type === "VariableDeclarator" ? helperOf(node.init) : null;
    if (helper && node.id.type === "Identifier") modules.set(node.id.name, helper);
    if (helper && plainPattern(node.id)) {
      for (const entry of node.id.properties) functions.set(entry.value.name, [helper, entry.key.name]);
    }
    for (const value of Object.values(node)) [].concat(value).forEach(child => child?.type && names(child));
  })(tree);
  function helperCall(callee) {
    const [helper, name] = callee?.type === "Identifier" ? functions.get(callee.name) || []
      : [helperOf(callee?.object) || modules.get(callee?.object?.name), callee?.property?.name];
    // A function the list above does not know counts as a wait until somebody classifies it.
    return helper && fenceHelpers[helper][name] !== false ? `${helper}.${name}` : null;
  }
  // The uses this scan can follow: a helper bound to a const name or a plain { }, and a call by such a name or straight
  // on the require. Every other use (a function passed on, kept in a variable, re-exported …) hides who calls it, so the
  // use itself is a site: `<helper>.passed`.
  const followed = new Set();
  function followRequire(node) { followed.add(node); followed.add(helperPath(node)); }
  function followHelper(node) {
    if (helperOf(node)) followRequire(node);
    else if (node?.type === "Identifier" && modules.has(node.name)) followed.add(node);
  }
  function follow(node) {
    if (node.type === "VariableDeclarator" && helperOf(node.init) && (node.id.type === "Identifier" || plainPattern(node.id))) {
      followRequire(node.init);
      if (node.id.type === "Identifier") followed.add(node.id);
      else for (const entry of node.id.properties) followed.add(entry.value);
    } else if (node.type === "CallExpression") {
      const callee = node.callee.type === "ChainExpression" ? node.callee.expression : node.callee;
      if (callee.type === "Identifier") followed.add(callee);
      else if (callee.type === "MemberExpression") followHelper(callee.object);
    } else if (node.type === "MemberExpression") {
      const helper = helperOf(node.object) || modules.get(node.object.name), name = !node.computed && node.property.name;
      // A constant, or a function the list knows never waits, may go anywhere.
      if (helper && name && (/^[A-Z][A-Z0-9_]*$/.test(name) || fenceHelpers[helper][name] === false)) followHelper(node.object);
      if (!node.computed) followed.add(node.property);
    } else if (!node.computed && node.key && node.key !== node.value) followed.add(node.key);
  }
  function passedHelper(node) {
    if (followed.has(node)) return null;
    if (node.type === "Identifier") return modules.get(node.name) || functions.get(node.name)?.[0] || null;
    const helper = helperOf(node);
    if (helper) followed.add(helperPath(node)); // one site for the require, not a second for its path
    return helper || (node.type === "Literal" || node.type === "TemplateLiteral" ? namedHelper(node) : null);
  }
  function visit(node, owners, parent) {
    if (!node || typeof node !== "object") return;
    const isFunction = /Function(?:Declaration|Expression)$|ArrowFunctionExpression/.test(node.type || "");
    const frames = isFunction ? [...owners, node.id?.name || parent?.key?.name || parent?.key?.value || parent?.id?.name || "<callback>"] : owners;
    follow(node);
    const passed = passedHelper(node);
    if (passed) add(node, `${passed}.passed`, frames);
    if (node.type === "CallExpression") {
      let callee = node.callee;
      if (callee?.type === "ChainExpression") callee = callee.expression;
      const name = callee?.type === "Identifier" ? callee.name : callee?.property?.name;
      if (direct.has(name) || lu && indirect.has(name) || missionFile && name === "flush") add(node, name, frames);
      const helped = helperCall(callee);
      if (helped) add(node, helped, frames);
    }
    if (lu && node.type === "Property" && node.value?.type === "Identifier" && indirect.has(node.value.name)) {
      add(node, `port:${node.value.name}`, frames);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc") continue;
      if (Array.isArray(value)) value.forEach(child => visit(child, frames, node));
      else if (value && typeof value === "object" && value.type) visit(value, frames, node);
    }
  }
  visit(tree, [], null);
  return rows;
}
function census(root) {
  const rows = [], directories = [path.join(root, "server/src")];
  while (directories.length) {
    const directory = directories.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name), file = path.relative(root, full).split(path.sep).join("/");
      if (/faction.?warfare|militia|warzone|services\/faction\/|\/fw[^/]*\.js/i.test(file)) continue;
      if (entry.isDirectory()) directories.push(full);
      else if (entry.isFile() && entry.name.endsWith(".js")) rows.push(...scanSource(file, fs.readFileSync(full, "utf8")));
    }
  }
  return rows.sort((a,b) => a.site.localeCompare(b.site));
}
module.exports = { scanSource, census, fenceHelpers };
