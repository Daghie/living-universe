#!/usr/bin/env node
"use strict";

// Projects expert-system rows from client data and build-matched item types.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const constants = require("../../tools/DatabaseCreator/setupInputs/overrides/expertSystems.json");

function readArguments(argv) {
  const options = { compare: false, check: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (["--compare", "--check"].includes(token)) {
      options[token.slice(2)] = true;
    } else if (["--client-build", "--client-rows", "--item-types", "--sde", "--table"].includes(token)) {
      options[token.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = argv[++index];
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  for (const required of ["clientBuild", "clientRows", "itemTypes"]) {
    if (!options[required]) {
      throw new Error(`Missing --${required.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`);
    }
  }
  if ((options.compare || options.check) && !options.table) {
    throw new Error("--table <generated expertSystems data.json> is required for comparison");
  }
  return options;
}

function readJsonLines(filePath) {
  return fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function readTypes(filePath) {
  const table = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const rows = Array.isArray(table) ? table : table.types;
  assert.ok(Array.isArray(rows), "itemTypes table has no types list");
  return new Map(rows.map((row) => [row.typeID, row]));
}

function buildRows(clientRows, typesByID, clientBuild, skipped = null) {
  const seen = new Set();
  return [...clientRows].sort((left, right) => left._key - right._key).flatMap((row) => {
    const typeID = row._key;
    assert.ok(Number.isSafeInteger(typeID) && typeID > 0 && !seen.has(typeID), `Bad or repeated expert system ${typeID}`);
    seen.add(typeID);
    const type = typesByID.get(typeID);
    if (!type && skipped) {
      skipped.push(typeID);
      return [];
    }
    assert.ok(type, `Expert system ${typeID} is not an item type`);
    const skills = Object.entries(row.skillsGranted || {})
      .map(([skillTypeID, level]) => ({ typeID: Number(skillTypeID), level }))
      .sort((left, right) => left.typeID - right.typeID);
    assert.ok(skills.every((skill) => skill.typeID > 0 && Number.isInteger(skill.level)), `Bad skill grant on ${typeID}`);
    return [{
      typeID,
      name: type.name,
      durationDays: row.durationDays,
      hidden: !type.published,
      retired: Boolean(row.esRetired),
      skillsGranted: skills,
      associatedTypeIDs: [...(row.associatedShipTypes || [])].sort((left, right) => left - right),
      sourceRefs: [`ClientSDE:eve-online-client-static-data-${clientBuild}-jsonl/expertsystems.jsonl`],
      groupID: type.groupID,
      groupName: type.groupName,
      published: Boolean(type.published),
    }];
  });
}

// The public SDE publishes the same table (build 3693310 onward). Skills, duration, retired flag
// and ships must agree with the client rows; its `hidden` flag is the client's esHidden.
function crossCheckSde(sdeRows, clientRows) {
  const sdeByID = new Map(sdeRows.map((row) => [row._key, row]));
  assert.equal(sdeByID.size, clientRows.length, "SDE and client list different expert systems");
  for (const row of clientRows) {
    const sde = sdeByID.get(row._key);
    assert.ok(sde, `Expert system ${row._key} is missing from the SDE`);
    const sdeSkills = Object.fromEntries(sde.skillsGranted.map((skill) => [skill.typeID, skill.level]));
    assert.deepEqual(sdeSkills, Object.fromEntries(Object.entries(row.skillsGranted).map(([id, level]) => [Number(id), level])),
      `Skills differ for ${row._key}`);
    assert.equal(sde.durationDays, row.durationDays, `Duration differs for ${row._key}`);
    assert.equal(Boolean(sde.retired), Boolean(row.esRetired), `Retired flag differs for ${row._key}`);
    assert.equal(Boolean(sde.hidden), Boolean(row.esHidden), `Hidden flag differs for ${row._key}`);
    assert.deepEqual([...(sde.associatedShipTypes || [])].sort((a, b) => a - b),
      [...(row.associatedShipTypes || [])].sort((a, b) => a - b), `Ships differ for ${row._key}`);
  }
}

function buildTable(rows, clientBuild, generatedAt) {
  return {
    source: {
      provider: "Elysian EVE Expert Systems authority",
      authority: "ClientSDE expertsystems.jsonl + itemTypes metadata",
      clientBuild: Number(clientBuild),
      generatedAt,
      notes: [
        "Runtime rows are mirrored from the client expertsystems table so server activation matches the shipped client authority.",
        "Item type metadata supplies names, group names, and published state; skill grants and associated ship types come from expertsystems.jsonl.",
        `Rebuilt from client build ${clientBuild} by scripts/DataSync/generate-expert-systems.js. hidden is the opposite of the item type's published state.`,
      ],
    },
    constants,
    expertSystems: rows,
  };
}

function serialize(table) {
  return `${JSON.stringify(table, null, 2).replace(/\n/g, "\r\n")}\r\n`;
}

function compare(previousRows, rows) {
  const previousByID = new Map(previousRows.map((row) => [row.typeID, row]));
  const byID = new Map(rows.map((row) => [row.typeID, row]));
  const report = { identical: 0, added: [], removed: [], changed: [] };
  for (const [typeID, row] of byID) {
    const old = previousByID.get(typeID);
    if (!old) {
      report.added.push(typeID);
      continue;
    }
    const fields = Object.keys({ ...old, ...row }).filter((field) =>
      field !== "sourceRefs" && JSON.stringify(old[field]) !== JSON.stringify(row[field]));
    if (fields.length === 0) {
      report.identical += 1;
    } else {
      report.changed.push({ typeID, fields });
    }
  }
  for (const typeID of previousByID.keys()) {
    if (!byID.has(typeID)) {
      report.removed.push(typeID);
    }
  }
  return report;
}

function main(argv = process.argv.slice(2)) {
  const options = readArguments(argv);
  const clientRows = readJsonLines(options.clientRows);
  if (options.sde) {
    crossCheckSde(readJsonLines(options.sde), clientRows);
  }
  // A comparison against older item types reports the expert systems they do not know; every
  // other mode refuses them.
  const skipped = options.compare ? [] : null;
  const rows = buildRows(clientRows, readTypes(options.itemTypes), options.clientBuild, skipped);
  const previous = options.table ? JSON.parse(fs.readFileSync(options.table, "utf8")) : null;
  if (options.compare) {
    console.log(JSON.stringify({ shippedRows: previous.expertSystems.length, generatedRows: rows.length, withoutItemType: skipped, ...compare(previous.expertSystems, rows) }, null, 2));
    return;
  }
  const generatedAt = options.check ? previous.source.generatedAt : new Date().toISOString();
  const table = buildTable(rows, options.clientBuild, generatedAt);
  if (options.check) {
    const same = require("node:util").isDeepStrictEqual(table, previous);
    console.log(same ? `expertSystems matches the build ${options.clientBuild} source (${rows.length} rows).` : "expertSystems differs from the generated table.");
    process.exitCode = same ? 0 : 1;
    return;
  }
  process.stdout.write(serialize(table));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[generate-expert-systems] ${error && error.stack || error}`);
    process.exitCode = 1;
  }
}

module.exports = { buildRows, buildTable, compare, crossCheckSde, serialize };
