#!/usr/bin/env node
"use strict";
// LU UI layout and theme check, for modders and their agents. Run it on any layout or theme file:
//
//   node tools/lu-command/lu-ui-check.js <file.json> [<file.json> ...]
//   node tools/lu-command/lu-ui-check.js --shipped      (every shipped layout and theme.json)
//
// Layouts are server/src/_secondary/luCommand/client/layouts/<page>.<tab>.json; the theme is
// client/theme.json. A file is a theme when it is called theme.json (or is an object with a
// colors section and no blocks); anything else is read as a layout. Every problem prints as
//   <file>: <path>: <what is wrong>
// with the path into the JSON (blocks[2].blocks[0].value), and the exit code is 1 when any file
// has a problem, 2 for bad arguments, 0 when all pass. The rules live in
// tools/lu-command/lu-ui-schema.json; the full guide is docs/LU-UI-MODDING.md. This is the
// server-side check; the client still checks a layout again before drawing it and falls back to
// the page's own code when it cannot draw it.

const fs = require("node:fs");
const path = require("node:path");

const SCHEMA = JSON.parse(fs.readFileSync(path.join(__dirname, "lu-ui-schema.json"), "utf8"));
const CLIENT_DIR = path.join(__dirname, "..", "..", "server", "src", "_secondary", "luCommand", "client");

const HEX = /^0x[0-9a-fA-F]{8}$/;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

// Expression text: blank out quoted strings, then every name before "(" must be a known function
// and the parentheses must balance. The client's parser stays the final judge of the grammar.
function expressionProblem(source) {
  if (typeof source !== "string" || !source.trim()) return "an expression must be a non-empty string";
  let bare = "";
  let quote = null;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    bare += char;
  }
  if (quote) return `unterminated string in ${JSON.stringify(source)}`;
  let depth = 0;
  for (const char of bare) {
    if (char === "(" || char === "[") depth += 1;
    if (char === ")" || char === "]") depth -= 1;
    if (depth < 0) return `unbalanced brackets in ${JSON.stringify(source)}`;
  }
  if (depth !== 0) return `unbalanced brackets in ${JSON.stringify(source)}`;
  for (const match of bare.matchAll(/([A-Za-z_][A-Za-z_0-9]*)\s*\(/g)) {
    if (!SCHEMA.functions.includes(match[1])) {
      return `unknown function ${JSON.stringify(match[1])} (known: ${SCHEMA.functions.join(", ")})`;
    }
  }
  return null;
}

// Template text: {expression} pieces split exactly as the client splits them (first "}" ends).
function templateProblem(text) {
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf("{", index);
    if (start < 0) return null;
    const end = text.indexOf("}", start + 1);
    if (end < 0) return `unclosed { in ${JSON.stringify(text)}`;
    const source = text.slice(start + 1, end).trim();
    if (!source) return `empty {} in ${JSON.stringify(text)}`;
    const problem = expressionProblem(source);
    if (problem) return problem;
    index = end + 1;
  }
  return null;
}

function checkValue(kind, value, where, problems) {
  const bad = (message) => problems.push({ path: where, message });
  if (Array.isArray(kind)) {
    if (!kind.includes(value)) bad(`must be one of ${kind.join(", ")}, got ${JSON.stringify(value)}`);
    return;
  }
  switch (kind) {
    case "text":
      if (typeof value !== "string") bad(`must be a string, got ${typeof value}`);
      return;
    case "template":
      if (typeof value !== "string") return bad(`must be a string, got ${typeof value}`);
      { const problem = templateProblem(value); if (problem) bad(problem); }
      return;
    case "expr":
      if (typeof value !== "string") return bad(`must be an expression string, got ${typeof value}`);
      { const problem = expressionProblem(value); if (problem) bad(problem); }
      return;
    case "number":
      if (!isNumber(value)) bad(`must be a number, got ${JSON.stringify(value)}`);
      return;
    case "fraction":
      if (!isNumber(value) || value < 0 || value > 1) bad(`must be a number from 0 to 1, got ${JSON.stringify(value)}`);
      return;
    case "strings":
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) bad("must be a list of strings");
      return;
    default:
      bad(`schema bug: unknown field kind ${JSON.stringify(kind)}`);
  }
}

function checkFields(spec, object, where, problems, extra) {
  const allowed = Object.assign({}, SCHEMA.common, spec.fields || {});
  for (const key of Object.keys(object)) {
    if (extra && extra.includes(key)) continue;
    if (!(key in allowed)) {
      problems.push({ path: `${where}.${key}`, message: `unknown field ${JSON.stringify(key)} (allowed: ${Object.keys(allowed).join(", ")})` });
    }
  }
  for (const key of spec.required || []) {
    if (!(key in object)) problems.push({ path: where, message: `missing required field ${JSON.stringify(key)}` });
  }
  for (const key of Object.keys(object)) {
    if (!(key in allowed)) continue;
    const kind = allowed[key];
    const here = `${where}.${key}`;
    if (kind === "blocks") checkBlocks(object[key], here, problems);
    else if (kind === "items") checkItems(object[key], here, problems);
    else checkValue(kind, object[key], here, problems);
  }
}

function checkBlocks(list, where, problems) {
  if (!Array.isArray(list)) {
    problems.push({ path: where, message: "must be a list of blocks" });
    return;
  }
  list.forEach((block, index) => checkBlock(block, `${where}[${index}]`, problems));
}

function checkItems(list, where, problems) {
  if (!Array.isArray(list)) {
    problems.push({ path: where, message: "must be a list of items" });
    return;
  }
  list.forEach((item, index) => {
    const here = `${where}[${index}]`;
    if (!isObject(item)) problems.push({ path: here, message: "an item must be an object" });
    else checkFields(SCHEMA.kpiItem, item, here, problems);
  });
}

function checkBlock(block, where, problems) {
  if (!isObject(block)) {
    problems.push({ path: where, message: "a block must be an object" });
    return;
  }
  if (typeof block.type !== "string") {
    problems.push({ path: `${where}.type`, message: "missing or non-string block type" });
    return;
  }
  const spec = SCHEMA.blocks[block.type];
  if (!spec) {
    problems.push({ path: `${where}.type`, message: `unknown block type ${JSON.stringify(block.type)} (known: ${Object.keys(SCHEMA.blocks).sort().join(", ")})` });
    return;
  }
  checkFields(spec, block, where, problems, ["type"]);
}

function checkLayout(layout, fileName) {
  const problems = [];
  if (!isObject(layout)) return [{ path: "$", message: "a layout must be a JSON object" }];
  if (typeof layout.page !== "string" || !layout.page) problems.push({ path: "page", message: "missing page name" });
  if (typeof layout.tab !== "string" || !layout.tab) problems.push({ path: "tab", message: "missing tab name" });
  if ("version" in layout && !Number.isInteger(layout.version)) problems.push({ path: "version", message: "version must be an integer" });
  for (const key of Object.keys(layout)) {
    if (!["page", "tab", "version", "blocks"].includes(key)) {
      problems.push({ path: key, message: `unknown top-level field ${JSON.stringify(key)} (allowed: page, tab, version, blocks)` });
    }
  }
  if (fileName && typeof layout.page === "string" && typeof layout.tab === "string") {
    const expected = `${layout.page}.${layout.tab}.json`;
    if (path.basename(fileName) !== expected && !process.env.LU_UI_CHECK_ANY_NAME) {
      problems.push({ path: "page", message: `file is named ${path.basename(fileName)} but page+tab say ${expected}` });
    }
  }
  if (!Array.isArray(layout.blocks)) problems.push({ path: "blocks", message: "missing blocks list" });
  else checkBlocks(layout.blocks, "blocks", problems);
  return problems;
}

function checkRgba(value, where, problems) {
  if (!Array.isArray(value) || value.length !== 4 || value.some((n) => !isNumber(n) || n < 0 || n > 1)) {
    problems.push({ path: where, message: "must be [r, g, b, a], four numbers from 0 to 1" });
  }
}

function checkTheme(theme) {
  const problems = [];
  if (!isObject(theme)) return [{ path: "$", message: "a theme must be a JSON object" }];
  const sections = ["colors", "fonts", "spacing", "icons"];
  for (const key of Object.keys(theme)) {
    if (!sections.includes(key)) problems.push({ path: key, message: `unknown theme section ${JSON.stringify(key)} (allowed: ${sections.join(", ")})` });
  }
  const known = require("./lu-ui-theme-keys.json");
  for (const section of sections) {
    if (!(section in theme)) continue;
    const values = theme[section];
    if (!isObject(values)) { problems.push({ path: section, message: "must be an object" }); continue; }
    for (const key of Object.keys(values)) {
      const here = `${section}.${key}`;
      if (!known[section].includes(key)) {
        problems.push({ path: here, message: `unknown key ${JSON.stringify(key)} (allowed: ${known[section].join(", ")})` });
        continue;
      }
      const value = values[key];
      if (section === "colors") {
        if (key === "tones") {
          if (!isObject(value)) { problems.push({ path: here, message: "must be an object of tone -> [hex, rgba]" }); continue; }
          for (const tone of Object.keys(value)) {
            const pair = value[tone];
            if (!Array.isArray(pair) || pair.length !== 2 || !HEX.test(pair[0])) {
              problems.push({ path: `${here}.${tone}`, message: 'must be ["0xaarrggbb", [r, g, b, a]]' });
            } else checkRgba(pair[1], `${here}.${tone}[1]`, problems);
          }
        } else if (key === "careers") {
          if (!isObject(value)) { problems.push({ path: here, message: "must be an object of career -> [r, g, b, a]" }); continue; }
          for (const career of Object.keys(value)) checkRgba(value[career], `${here}.${career}`, problems);
        } else if (key.endsWith("_rgba")) checkRgba(value, here, problems);
        else if (typeof value !== "string" || !HEX.test(value)) problems.push({ path: here, message: 'must be a colour string "0xaarrggbb"' });
      } else if (section === "spacing") {
        if (key === "card_padding") {
          if (!Array.isArray(value) || value.length !== 4 || value.some((n) => !isNumber(n) || n < 0)) {
            problems.push({ path: here, message: "must be four numbers [left, top, right, bottom], 0 or more" });
          }
        } else if (!isNumber(value) || value < 0) problems.push({ path: here, message: "must be a number, 0 or more" });
      } else if (typeof value !== "string" || !value) problems.push({ path: here, message: "must be a non-empty string" });
    }
  }
  return problems;
}

function looksLikeTheme(file, data) {
  return path.basename(file) === "theme.json" || (isObject(data) && !("blocks" in data) && ("colors" in data || "fonts" in data));
}

function checkFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return [{ path: "$", message: `cannot read file: ${error.message}` }];
  }
  if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)) {
    return [{ path: "$", message: "file is not plain ASCII (the client takes ASCII only; write other characters as text it can show or leave them out)" }];
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return [{ path: "$", message: `not valid JSON: ${error.message}` }];
  }
  return looksLikeTheme(file, data) ? checkTheme(data) : checkLayout(data, file);
}

function shippedFiles() {
  const layouts = fs.readdirSync(path.join(CLIENT_DIR, "layouts")).filter((name) => name.endsWith(".json")).sort();
  return [...layouts.map((name) => path.join(CLIENT_DIR, "layouts", name)), path.join(CLIENT_DIR, "theme.json")];
}

function main(argv) {
  const files = argv.includes("--shipped") ? shippedFiles() : argv.filter((arg) => !arg.startsWith("--"));
  if (!files.length || argv.some((arg) => arg.startsWith("--") && arg !== "--shipped")) {
    console.error("usage: node tools/lu-command/lu-ui-check.js <file.json> [...] | --shipped");
    return 2;
  }
  let failed = 0;
  for (const file of files) {
    const problems = checkFile(file);
    if (!problems.length) console.log(`OK   ${file}`);
    else {
      failed += 1;
      for (const problem of problems) console.log(`${file}: ${problem.path}: ${problem.message}`);
    }
  }
  console.log(`checked ${files.length} file(s): ${files.length - failed} ok, ${failed} with problems`);
  return failed ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { checkLayout, checkTheme, checkFile, shippedFiles, SCHEMA };
