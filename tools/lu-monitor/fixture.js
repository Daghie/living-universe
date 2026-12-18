"use strict";
// Build a throwaway game store: hireling contracts and an ambient population.
//
// Runs fixture_contracts.js in a child Node process to produce contract
// records from Living Universe's own contract service, takes a hand-built
// population from fixturePopulation.js, and writes both into a scratch SQLite
// file using the same (key, json) schema and row-key encoding the real game
// store uses. Nothing here touches a real database.
//
// The two halves are sourced differently on purpose, and fixturePopulation.js
// explains why the population cannot be generated the way the contracts are.
//
//   node fixture.js                      # writes .\fixture-gamestore.sqlite
//   node fixture.js --out path\to.sqlite
//   node fixture.js --no-node            # population only, skip the contracts
//
// The contract half stays a child process even though this is Node too:
// requiring the contract service transitively loads SpaceWorld, which logs a
// startup banner and would pollute this process.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const { buildTableObject } = require("./fixturePopulation.js");
const {
  CONTRACTS_ROW_GROUPS,
  CONTRACTS_TABLE,
  NPC_ROW_GROUPS,
  NPC_TABLE,
  explodeToRows,
} = require("./gamestoreRows.js");

const HERE = __dirname;
const GENERATOR = path.join(HERE, "fixture_contracts.js");
const DEFAULT_OUTPUT = path.join(HERE, "fixture-gamestore.sqlite");

// Not a game store key. Lets a test read the fixture as of the moment it was
// built, instead of failing on the file's age.
const BUILT_AT_KEY = "__fixtureBuiltAt";

// Run the generator in a child Node and return the table object it produced.
function generateTableObject(nodeExecutable = process.execPath) {
  if (!fs.existsSync(GENERATOR)) {
    throw new Error(`generator not found: ${GENERATOR}`);
  }
  const temporaryPath = path.join(
    os.tmpdir(),
    `hireling-fixture-${process.pid}-${Date.now()}.json`
  );
  try {
    const completed = spawnSync(nodeExecutable, [GENERATOR, temporaryPath], {
      cwd: HERE,
      encoding: "utf8",
    });
    if (completed.status !== 0) {
      process.stderr.write(completed.stderr || "");
      throw new Error(`fixture_contracts.js exited ${completed.status}`);
    }
    // The generator reports each scenario, and any transition it could not
    // reach, on stderr. Pass that through so a thin fixture is visible.
    for (const line of (completed.stderr || "").split(/\r?\n/)) {
      if (line.startsWith("*") || line.trim().startsWith("- skipped")) {
        console.log(line);
      }
    }
    return JSON.parse(fs.readFileSync(temporaryPath, "utf8"));
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

// Write {tableName: [tableObject, rowGroups]} into a fresh SQLite file.
function writeGamestore(tables, outputPath) {
  fs.rmSync(outputPath, { force: true });
  for (const suffix of ["-wal", "-shm"]) {
    fs.rmSync(outputPath + suffix, { force: true });
  }

  let written = 0;
  const connection = new DatabaseSync(outputPath);
  try {
    for (const [tableName, [tableObject, rowGroups]] of Object.entries(tables)) {
      const rows = explodeToRows(tableObject, rowGroups);
      connection.exec(
        `CREATE TABLE IF NOT EXISTS "${tableName}" ` +
        "(key TEXT PRIMARY KEY, json TEXT NOT NULL)"
      );
      const insert = connection.prepare(
        `INSERT OR REPLACE INTO "${tableName}" (key, json) VALUES (?, ?)`
      );
      for (const [key, value] of Object.entries(rows)) {
        insert.run(key, JSON.stringify(value));
        written += 1;
      }
    }
  } finally {
    connection.close();
  }
  return written;
}

function parseArguments(argv) {
  const options = { out: DEFAULT_OUTPUT, node: process.execPath, noNode: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--out") options.out = argv[++index];
    else if (argument === "--node") options.node = argv[++index];
    else if (argument === "--no-node") options.noNode = true;
    else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  const options = parseArguments(argv);

  const contracts = options.noNode ? {} : generateTableObject(options.node);
  // Both halves bake absolute timestamps, so tests have to be able to ask when
  // "now" was when they were written. The population records it in its own
  // manifest; contracts get this key, which loadContractRows never sees
  // because it only selects rows under the "contracts" group.
  contracts[BUILT_AT_KEY] = { builtAtMs: Date.now() };
  const population = buildTableObject();

  const rowCount = writeGamestore(
    {
      [CONTRACTS_TABLE]: [contracts, CONTRACTS_ROW_GROUPS],
      [NPC_TABLE]: [population, NPC_ROW_GROUPS],
    },
    options.out
  );
  console.log(
    `${Object.keys(contracts.contracts || {}).length} contracts, ` +
    `${Object.keys(population.livingUniverseFlightsV2).length} flights, ` +
    `${Object.keys(population.livingUniverseActorsV2).length} pilots ` +
    `in ${rowCount} rows -> ${options.out}`
  );
  return 0;
}

module.exports = { BUILT_AT_KEY, DEFAULT_OUTPUT, generateTableObject, writeGamestore, main };

if (require.main === module) {
  process.exitCode = main();
}
