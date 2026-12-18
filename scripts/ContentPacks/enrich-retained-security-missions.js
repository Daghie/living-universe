#!/usr/bin/env node
"use strict";

// Offline authoring for the retained observed missions. Writes a candidate only.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { loadDungeonInputs, compileDungeonIR, clone } = require("../../tools/ClientDungeonCompiler/lib/dungeonCompiler");
const { buildClientDungeonContent } = require("../../tools/ClientDungeonCompiler/lib/securityMissionCompiler");

const PAIRS = Object.freeze([[909, 209], [1182, 283], [2504, 875], [2925, 1940], [2956, 1979],
  [2964, 1986], [4715, 2554], [4752, 2543], [4901, 2638], [13490, 2734], [13492, 2735],
  [13493, 2744], [13735, 3030], [13779, 3093], [13780, 3090]]);
const CONVERSION_HASH = "78d3ed60c87efa441a2b81b0ec560502a67387f1f788419692d869043e07c69d";
const AUTHORITY_PREIMAGE = "275b000a990fed80d6aa989d99db59ab4f82dc009d7b7311e0642a151505d692";
const FILES = Object.freeze(["missions.jsonl", "dungeons.jsonl", "archetypes.jsonl", "dungeonobjectives.jsonl",
  "objectivechains.jsonl", "objectivetypes.jsonl", "objectivetasktypes.jsonl", "nodegraphs.jsonl", "nodetypes.jsonl",
  "typelist.jsonl", "dungeonenvironmenttemplates.jsonl", "environmenttemplates.jsonl", "localization_fsd_en-us.jsonl",
  "types.jsonl", "groups.jsonl", "categories.jsonl", "asteroidcountbytypeidroomiddungeonid.jsonl"]);
const MESSAGE = Object.freeze({ headerID: 125324, textID: 95520, icon: "1553" });
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pointer = (key) => String(key).replace(/~/g, "~0").replace(/\//g, "~1");

function messageRoom(authority) {
  const rooms = authority.templatesByID["client-dungeon:209"].siteSceneProfile.roomProfiles;
  const matches = rooms.filter((room) => room.roomID === 13938 && room.roomKey === "room:13938");
  if (matches.length !== 1) throw new Error("Mission 909 requires exactly roomID 13938 and roomKey room:13938");
  return matches[0];
}

function stripAdditions(authority) {
  const stripped = clone(authority);
  for (const [, dungeonID] of PAIRS) {
    const template = stripped.templatesByID && stripped.templatesByID[`client-dungeon:${dungeonID}`];
    if (!template || template.templateID !== `client-dungeon:${dungeonID}` || template.sourceDungeonID !== dungeonID) {
      throw new Error(`Missing or mismatched canonical retained dungeon ${dungeonID}`);
    }
    delete template.clientDungeonContent;
  }
  const room = messageRoom(stripped);
  if (Object.hasOwn(room, "message")) {
    if (!same(room.message, MESSAGE)) throw new Error("Conflicting mission 909 room message");
    delete room.message;
  }
  return stripped;
}

function metadataFor(template, rawDungeon, ir, missionID, dungeonID, evidence) {
  const content = buildClientDungeonContent(rawDungeon, ir, dungeonID, evidence.clientBuild);
  const todos = [];
  const add = (fieldPath, value, detail, sourceRefs = []) => todos.push({ fieldPath, value: clone(value),
    evidenceClass: "provisional_interpretation", sourceRefs: clone(sourceRefs), validationTODO: `TODO: ${detail}` });
  content.retainedSourceEvidence = { version: 1, missionID,
    nativeClientBuild: evidence.clientBuild ?? 3579973, targetClientBuild: evidence.clientBuild ?? 3396210,
    strippedTemplateSHA256: sha256(JSON.stringify(template)), rawDungeonRecordSHA256: sha256(JSON.stringify(rawDungeon)),
    sourceConversionSHA256: evidence.sourceConversionSHA256, compilerInputs: clone(evidence.compilerInputs) };
  content.audit = clone(ir.audit);
  add("/clientDungeonContent/retainedSourceEvidence", content.retainedSourceEvidence,
    evidence.clientBuild
      ? "Validate the native layout and type/group classifications against the observed mission before binding native geometry to gameplay."
      : "Validate native 3579973 layout against target 3396210 type/group classifications. Raw snapshots, including synthetic_key, remain converted source facts; build tags on compiler projections do not prove cross-build parity.");
  content.objects.forEach((object, index) => {
    add(`/clientDungeonContent/objects/${index}/role`, object.role,
      "Validate inferred type/group object role; raw typeID/groupTag/guard fields are evidence, not a verified runtime classification.");
    add(`/clientDungeonContent/objects/${index}/position`, object.position,
      "Validate compiler entry-relative coordinate interpretation against retained observed placement; exact sourcePosition and observed coordinates are preserved separately.");
  });
  content.rooms.forEach((room, index) => add(`/clientDungeonContent/rooms/${index}/position`, room.position,
    "Validate room-grid scaling and derived position; retained observed room placement remains authoritative for current gameplay."));
  content.guardCommands.forEach((command, index) => {
    for (const [field, value] of Object.entries(command.sourceFields)) add(
      `/clientDungeonContent/guardCommands/${index}/sourceFields/${pointer(field)}`, value,
      "Validate this native guard field's meaning, units and runtime application, including defaults. The raw value is preserved; aggression, orbit, delay, respawn and lifecycle parity are unverified.");
  });
  content.triggers.forEach((trigger, index) => add(`/clientDungeonContent/triggers/${index}`, trigger,
    "Validate inferred trigger semantics and wave ordering. Native flags remain facts; no observed wave is rebound to this trigger."));
  content.connections.forEach((connection, index) => add(`/clientDungeonContent/connections/${index}`, connection,
    "Validate gate destination, restrictions and initial/unlock state. A native connection alone does not prove the observed traversal or its trigger."));
  content.entityAnchors.forEach((anchor, index) => add(`/clientDungeonContent/entityAnchors/${index}`, anchor,
    "Resolve native entity anchor to observed NPC evidence before linking. npcGroupingID does not identify an observed ship type; no native-to-observed roster match is invented."));
  const observed = template.populationHints && template.populationHints.encounters || [];
  observed.forEach((encounter, encounterIndex) => (encounter.spawnEntries || []).forEach((entry, entryIndex) => {
    if (entry.entityKind !== "npc") return;
    add(`/populationHints/encounters/${encounterIndex}/spawnEntries/${entryIndex}`, entry,
      "Observed NPC anchor has no proven native entity/guard join. Preserve its roster, type, room, wave and coordinates; validate any future mapping independently.");
  }));
  content.validationTODOs = todos;
  return content;
}

function enrichAuthority(authority, inputs, evidence) {
  const stripped = stripAdditions(authority);
  const candidate = clone(authority);
  const counts = { templates: 0, rooms: 0, objects: 0, entityAnchors: 0, guardCommands: 0, validationTODOs: 0 };
  for (const [missionID, dungeonID] of PAIRS) {
    const key = `client-dungeon:${dungeonID}`;
    const rawDungeon = inputs.dungeonsByID.get(dungeonID);
    if (!rawDungeon || Number(rawDungeon.dungeonID) !== dungeonID) throw new Error(`Missing native dungeon ${dungeonID}`);
    const ir = compileDungeonIR(rawDungeon, inputs);
    const expected = metadataFor(stripped.templatesByID[key], rawDungeon, ir, missionID, dungeonID, evidence);
    const current = candidate.templatesByID[key];
    if (Object.hasOwn(current, "clientDungeonContent") && !same(current.clientDungeonContent, expected)) {
      throw new Error(`Conflicting or partial clientDungeonContent on ${key}`);
    }
    current.clientDungeonContent = expected;
    counts.templates += 1;
    for (const field of ["rooms", "objects", "entityAnchors", "guardCommands", "validationTODOs"]) counts[field] += expected[field].length;
  }
  messageRoom(candidate).message = clone(MESSAGE);
  if (!same(stripAdditions(candidate), stripped)) throw new Error("Observed authority changed beyond the allowed additions");
  return { candidate, counts };
}

// Splice only the appended fields into trusted local JSON. Reserializing the
// whole authority would reorder its pre-existing integer-keyed maps.
function closingBracket(text, start) {
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") { if (--depth === 0) return index; }
  }
  throw new Error("Unclosed authority object");
}

function templateRange(text, dungeonID) {
  const key = `"client-dungeon:${dungeonID}":`;
  const keyStart = text.indexOf(key);
  if (keyStart < 0) throw new Error(`Missing retained JSON key ${key}`);
  const start = text.indexOf("{", keyStart + key.length);
  return { start, end: closingBracket(text, start) };
}

function messageRange(text) {
  const template = templateRange(text, 209);
  const marker = text.indexOf('"roomProfiles":', template.start);
  if (marker < 0 || marker > template.end) throw new Error("Missing observed room profiles");
  const arrayStart = text.indexOf("[", marker), arrayEnd = closingBracket(text, arrayStart);
  const matches = [];
  for (let index = arrayStart + 1; index < arrayEnd; index += 1) {
    if (text[index] !== "{") continue;
    const end = closingBracket(text, index), room = JSON.parse(text.slice(index, end + 1));
    if (room.roomID === 13938 && room.roomKey === "room:13938") matches.push({ start: index, end });
    index = end;
  }
  if (matches.length !== 1) throw new Error("Missing exact observed room message location");
  return matches[0];
}

function removeAppendedField(text, range, field) {
  const marker = text.indexOf(`"${field}":`, range.start);
  if (marker < 0 || marker > range.end) throw new Error(`Missing authored ${field}`);
  let comma = marker - 1;
  while (/\s/.test(text[comma])) comma -= 1;
  if (text[comma] !== ",") throw new Error(`Expected appended ${field}`);
  const start = text.indexOf("{", marker), end = closingBracket(text, start);
  return text.slice(0, comma) + text.slice(end + 1);
}

function stripAddedText(text, authority) {
  for (const [, id] of PAIRS) if (Object.hasOwn(authority.templatesByID[`client-dungeon:${id}`], "clientDungeonContent")) {
    text = removeAppendedField(text, templateRange(text, id), "clientDungeonContent");
  }
  if (Object.hasOwn(messageRoom(authority), "message")) text = removeAppendedField(text, messageRange(text), "message");
  return text;
}

function appendField(text, range, field, value, compact = false) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  let end = range.end;
  while (/\s/.test(text[end - 1])) end -= 1;
  const closingIndent = text.slice(text.lastIndexOf("\n", range.end) + 1, range.end);
  if (!/^ *$/.test(closingIndent)) throw new Error("Expected formatted authority object");
  const indent = `${closingIndent}  `;
  const added = compact ? JSON.stringify(value) : JSON.stringify(value, null, 2).replace(/\n/g, `${newline}${indent}`);
  return text.slice(0, end) + `,${newline}${indent}"${field}": ${added}` + text.slice(end);
}

function serializeAdditions(originalText, candidate, compact = false) {
  let text = originalText;
  for (const [, id] of PAIRS) text = appendField(text, templateRange(text, id), "clientDungeonContent",
    candidate.templatesByID[`client-dungeon:${id}`].clientDungeonContent, compact);
  return appendField(text, messageRange(text), "message", MESSAGE);
}

async function hashFile(file) {
  const hash = crypto.createHash("sha256");
  for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

function stripPackAuthoringPaths(text) {
  // Pack ownership stays in the base. Its original compiler manifests belong
  // with the pack's authoring evidence.
  const marker = /^([ ]*)"extractedContentPacks":\s*\[/m.exec(text);
  if (!marker) return text;
  const start = marker.index + marker[0].length - 1;
  const end = closingBracket(text, start);
  const packs = JSON.parse(text.slice(start, end + 1));
  for (const pack of packs) {
    delete pack.targetManifest;
    delete pack.targetManifests;
  }
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const serialized = JSON.stringify(packs, null, 2).replace(/\n/g, newline + marker[1]);
  return text.slice(0, start) + serialized + text.slice(end + 1);
}

async function refreshFromClient(authorityText, sourceRoot) {
  const { DEFAULT_CLIENT_BUILD } = require("../../tools/DatabaseCreator/database-creator");
  const metadataPath = path.join(sourceRoot, "_sde.jsonl");
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8").trim());
  const clientBuild = Number(metadata.clientBuild);
  if (clientBuild !== DEFAULT_CLIENT_BUILD) throw new Error(`Expected a client export for build ${DEFAULT_CLIENT_BUILD}`);
  const compilerInputs = await Promise.all(FILES.map(async (file) => ({
    file, clientBuild, outputSHA256: await hashFile(path.join(sourceRoot, file)),
  })));
  const authority = JSON.parse(authorityText);
  const baseText = stripAddedText(authorityText, authority);
  const base = JSON.parse(baseText);
  const inputs = await loadDungeonInputs(sourceRoot, PAIRS.map(([, id]) => id));
  const result = enrichAuthority(base, inputs, { clientBuild, compilerInputs });
  const serialized = serializeAdditions(baseText, result.candidate, true);
  if (!same(JSON.parse(serialized), result.candidate) || stripAddedText(serialized, result.candidate) !== baseText) {
    throw new Error("Regeneration changed observed authority outside the generated fields");
  }
  for (const { file, outputSHA256 } of compilerInputs) {
    if (await hashFile(path.join(sourceRoot, file)) !== outputSHA256) throw new Error(`Client export changed: ${file}`);
  }
  return { serialized: stripPackAuthoringPaths(serialized), counts: result.counts };
}

async function main(argv = process.argv.slice(2)) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    if (!["--authority", "--source-root", "--source-conversion", "--output"].includes(key) ||
        Object.hasOwn(options, key) || !argv[index + 1] || argv[index + 1].startsWith("--")) throw new Error(`Invalid option ${key}`);
    options[key] = path.resolve(argv[index + 1]);
  }
  for (const name of ["--authority", "--source-root", "--output"]) {
    if (!options[name]) throw new Error("Required: --authority --source-root --output");
  }
  const authorityBytes = fs.readFileSync(options["--authority"]);
  if (!options["--source-conversion"]) {
    const { serialized, counts } = await refreshFromClient(authorityBytes.toString("utf8"), options["--source-root"]);
    fs.writeFileSync(options["--output"], serialized, { flag: "wx" });
    const summary = { output: options["--output"], sha256: sha256(serialized), counts };
    console.log(JSON.stringify(summary));
    return summary;
  }
  const authority = JSON.parse(authorityBytes);
  // The original retained document is pinned, including all global headers.
  stripAdditions(authority);
  const originalText = stripAddedText(authorityBytes.toString("utf8"), authority);
  if (sha256(originalText) !== AUTHORITY_PREIMAGE) {
    throw new Error(`Authority preimage changed: ${sha256(authorityBytes)}`);
  }
  const conversionBytes = fs.readFileSync(options["--source-conversion"]);
  if (sha256(conversionBytes) !== CONVERSION_HASH) throw new Error("Source conversion SHA256 mismatch");
  const conversion = JSON.parse(conversionBytes);
  if (Number(conversion.nativeSourceBuild) !== 3579973 || Number(conversion.targetBuild) !== 3396210 ||
      !Array.isArray(conversion.files) || conversion.files.length !== FILES.length ||
      new Set(conversion.files.map((entry) => entry.file)).size !== FILES.length ||
      conversion.files.some((entry) => !FILES.includes(entry.file))) throw new Error("Expected all 17 pinned native/target source files");
  const pins = new Map([[options["--authority"], sha256(authorityBytes)], [options["--source-conversion"], CONVERSION_HASH]]);
  for (const entry of conversion.files) {
    const expectedBuild = ["types.jsonl", "groups.jsonl", "categories.jsonl", "asteroidcountbytypeidroomiddungeonid.jsonl"].includes(entry.file) ? 3396210 : 3579973;
    if (Number(entry.clientBuild) !== expectedBuild) throw new Error(`Source build mismatch: ${entry.file}`);
    const file = path.join(options["--source-root"], entry.file);
    if (await hashFile(file) !== entry.outputSHA256) throw new Error(`Source SHA256 mismatch: ${entry.file}`);
    pins.set(file, entry.outputSHA256);
  }
  const inputs = await loadDungeonInputs(options["--source-root"], PAIRS.map(([, id]) => id));
  const result = enrichAuthority(authority, inputs, { sourceConversionSHA256: CONVERSION_HASH,
    compilerInputs: conversion.files.map(({ file, clientBuild, outputSHA256 }) => ({ file, clientBuild, outputSHA256 })) });
  const serialized = serializeAdditions(originalText, result.candidate);
  if (!same(JSON.parse(serialized), result.candidate) || stripAddedText(serialized, result.candidate) !== originalText) throw new Error("Serialized additions changed the original authority text");
  if (!same(enrichAuthority(result.candidate, inputs, { sourceConversionSHA256: CONVERSION_HASH,
    compilerInputs: conversion.files.map(({ file, clientBuild, outputSHA256 }) => ({ file, clientBuild, outputSHA256 })) }).candidate, result.candidate)) throw new Error("Enrichment is not idempotent");
  for (const [file, hash] of pins) if (await hashFile(file) !== hash) throw new Error(`Input changed during authoring: ${file}`);
  const output = options["--output"];
  if (pins.has(output)) throw new Error("Output must be a separate candidate file");
  if (fs.existsSync(output)) {
    if (!fs.readFileSync(output).equals(Buffer.from(serialized))) throw new Error(`Conflicting output: ${output}`);
  } else fs.writeFileSync(output, serialized, { flag: "wx" });
  const summary = { output, sha256: sha256(serialized), counts: result.counts };
  console.log(JSON.stringify(summary));
  return summary;
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { PAIRS, MESSAGE, stripAdditions, enrichAuthority, stripAddedText, serializeAdditions, refreshFromClient, main };
