"use strict";

// Shared helpers for building immutable evejs.content-pack.v1 files.
//
// A pack version is immutable: once a file exists at the output path it is only
// kept when the newly built pack is byte- or canonical-identical, otherwise the
// build refuses to overwrite it and the maintainer bumps the version.

const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "../../..");
const manager = require(path.join(repoRoot, "server/src/contentPacks/contentPackManager"));

function parseArguments(argv, booleanFlags = []) {
  const options = { positional: [] };
  for (const flag of booleanFlags) {
    options[flag] = false;
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      options.positional.push(token);
      continue;
    }
    const key = token.slice(2);
    if (booleanFlags.includes(key)) {
      options[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`${token} requires a value`);
    }
    options[key] = value;
    index += 1;
  }
  return options;
}

function required(options, key) {
  if (!options[key]) {
    throw new Error(`Missing --${key}`);
  }
  return String(options[key]);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8"));
}

function immutableOutputConflict(outputPath, detail, cause = null) {
  const error = new Error(
    `Refusing to overwrite immutable pack output ${outputPath}: ${detail}`,
  );
  error.code = "CONTENT_PACK_IMMUTABLE_OUTPUT_CONFLICT";
  error.outputPath = outputPath;
  if (cause) {
    error.cause = cause;
  }
  return error;
}

// Returns null when nothing exists at the path, "byte" when the existing file
// is byte-identical, "canonical" when it is the same pack serialized
// differently, and throws for anything else.
function inspectExistingOutput(outputPath, serializedPack, expectedValidation) {
  let existingBytes;
  try {
    existingBytes = fs.readFileSync(outputPath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return null;
    }
    throw immutableOutputConflict(
      outputPath,
      `the existing path could not be read (${error && error.message || "unknown error"})`,
      error,
    );
  }

  const expectedBytes = Buffer.from(serializedPack, "utf8");
  if (existingBytes.equals(expectedBytes)) {
    return "byte";
  }

  let existingPack;
  let existingValidation;
  try {
    existingPack = JSON.parse(existingBytes.toString("utf8"));
    existingValidation = manager.validateContentPack(existingPack);
  } catch (error) {
    throw immutableOutputConflict(
      outputPath,
      "the existing file is not the same valid content pack",
      error,
    );
  }
  if (existingValidation.packSha256 === expectedValidation.packSha256) {
    return "canonical";
  }
  throw immutableOutputConflict(
    outputPath,
    `existing pack hash ${existingValidation.packSha256} differs from ` +
      `the built pack hash ${expectedValidation.packSha256}`,
  );
}

// Writes a validated pack to an immutable path. Returns { written, existingMatch }.
function writeImmutablePack(outputPath, pack, validation) {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const serializedPack = `${JSON.stringify(pack, null, 2)}\n`;
  const existingMatch = inspectExistingOutput(outputPath, serializedPack, validation);
  if (existingMatch) {
    return { written: false, existingMatch, serializedPack };
  }
  try {
    fs.writeFileSync(outputPath, serializedPack, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (!error || error.code !== "EEXIST") {
      throw error;
    }
    const racedMatch = inspectExistingOutput(outputPath, serializedPack, validation);
    return { written: false, existingMatch: racedMatch, raced: true, serializedPack };
  }
  return { written: true, existingMatch: null, serializedPack };
}

function assertClientOverlay(overlay, expectedFamily = null) {
  if (!overlay || overlay.schema !== "evejs.dungeon-client-content.v1") {
    throw new Error("Client overlay schema is not evejs.dungeon-client-content.v1");
  }
  if (expectedFamily && overlay.family !== expectedFamily) {
    throw new Error(`Client overlay family ${overlay.family || "missing"} is not ${expectedFamily}`);
  }
  const templates = Object.values(overlay.templatesByID || {});
  const badAudit = templates.find((template) =>
    template?.clientDungeonContent?.audit?.valid !== true);
  if (badAudit) {
    throw new Error(`${badAudit.templateID} has no valid embedded client-content audit`);
  }
  for (const [templateID, template] of Object.entries(overlay.templatesByID || {})) {
    if (String(template && template.templateID || "") !== templateID) {
      throw new Error(`${templateID} does not match its templateID field`);
    }
  }
  return templates;
}

function buildPack({
  id,
  version,
  title,
  description,
  engine,
  capabilities,
  builtAgainst,
  provenance,
  payload,
}) {
  const templateCount = Object.keys(payload && payload.dungeon && payload.dungeon.templatesByID || {}).length;
  const spawnProfileCount = Object.keys(payload && payload.dungeon && payload.dungeon.spawnProfilesByFamily || {}).length;
  return {
    schema: manager.CONTENT_PACK_SCHEMA,
    manifest: {
      id,
      version,
      title,
      description,
      contentApi: manager.DUNGEON_CONTENT_API,
      engine,
      capabilities,
      builtAgainst,
      counts: {
        dungeonTemplates: templateCount,
        spawnProfiles: spawnProfileCount,
      },
      provenance,
      payloadSha256: manager.sha256Canonical(payload),
    },
    payload,
  };
}

module.exports = {
  assertClientOverlay,
  buildPack,
  immutableOutputConflict,
  inspectExistingOutput,
  manager,
  parseArguments,
  readJson,
  repoRoot,
  required,
  writeImmutablePack,
};
