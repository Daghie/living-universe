"use strict";
// #430a R5, the S0 census expressed as a guard. Source only; never loads a store.
const fs = require("node:fs"), path = require("node:path"), acorn = require("acorn");
const direct = new Set(["flushTableSync", "handoffOrSync", "flushTablesSync", "flushAllSync"]);
const indirect = new Set(["flushDurably", "flushHandoff", "persistStateDurably", "persistRetirementStateDurably", "checkpointBounded", "luCheckpoint", "flushSourceJournalDurably", "flushStock", "fenceSync", "fenceResumable"]);
function scanSource(file, source) {
  const missionFile = file.includes("_secondary/miningMissions/");
  if (!/flushTableSync|flushTablesSync|flushAllSync|handoffOrSync|flushDurably|persistStateDurably|checkpointBounded|luCheckpoint|flushSourceJournalDurably|flushStock|fenceSync|fenceResumable/.test(source) &&
      !(missionFile && /\.flush\s*\(/.test(source))) return [];
  const tree = acorn.parse(source, { ecmaVersion: "latest", sourceType: "script", locations: true, allowHashBang: true });
  const rows = [], ordinals = new Map(), lu = /ambientTraffic|_secondary\/(miningMissions|capsuleerRecovery)|services\/xEve/.test(file);
  function add(node, name, owners) {
    const stem = `${file}|${owners.join(" > ")}|${name}`, ordinal = (ordinals.get(stem) || 0) + 1;
    ordinals.set(stem, ordinal);
    rows.push({ site: `${stem}|${ordinal}`, file, owner: owners.join(" > "), call: name, line: node.loc.start.line });
  }
  function visit(node, owners, parent) {
    if (!node || typeof node !== "object") return;
    const isFunction = /Function(?:Declaration|Expression)$|ArrowFunctionExpression/.test(node.type || "");
    const frames = isFunction ? [...owners, node.id?.name || parent?.key?.name || parent?.key?.value || parent?.id?.name || "<callback>"] : owners;
    if (node.type === "CallExpression") {
      let callee = node.callee;
      if (callee?.type === "ChainExpression") callee = callee.expression;
      const name = callee?.type === "Identifier" ? callee.name : callee?.property?.name;
      if (direct.has(name) || lu && indirect.has(name) || missionFile && name === "flush") add(node, name, frames);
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
module.exports = { scanSource, census };
