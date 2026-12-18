"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  CONFIG_SCHEMA_VERSION,
  DOMAIN_NAMES,
  EVEJS_VERSION,
  ConfigValidationError,
  createConfigManager,
} = require(path.join(__dirname, "../src/config/manager"));

// Why this module runs in the five-second lane at all.
//
// `config/index.js` is the thing that cannot be tested: it calls
// `createConfigManager` against the repository root at require time, so merely
// naming it resolves the whole shipped config off disk and pins every assertion
// to whatever the operator last edited. `config/manager.js` is the same code
// with both of its inputs lifted into arguments -- `rootDir` and
// `schemaDefinitions` are the only option keys the factory reads -- and its own
// top-level requires are `fs` and `path` and nothing else. So this file requires
// `../src/config/manager` DIRECTLY, never `../src/config`, and hands it a
// nine-key hand-written schema over an `fs.mkdtempSync` directory.
//
// The factory is not lazy: it reads disk during construction, which is why every
// test here builds its own temp root and tears it down. Missing files are
// tolerated, so an empty directory is a valid root.
//
// Everything actually under test -- `stripJsonComments`, `validateRelations`,
// `normalizeLegacyValues`, `loadXEveProfiles`, `atomicWriteJson`, and the
// `validate*` family -- is private and reached only through the eight
// non-enumerable methods on the returned values bag. The schema seam is what
// makes that reachable with nine keys instead of the shipped several hundred.

// Nine keys, each chosen because a private function in manager.js keys off it:
// the two mining volumes are a `validateRelations` pair, `clusterDowntimeStarts`
// and `defaultCountryCode` are the two one-line regex validators,
// `imageServerUrl` is `validateHttpUrl`, `serverPort` carries the integer and
// range overrides, `miningNpcFleetProfileOrPool` is in OPTIONAL_BLANK_KEYS, and
// `newCharacterExperienceMode` is both the target of the legacy migration and
// the `allowedValues` key. A tenth, `livingUniversePopulationSize`, carries
// `multipleOf` -- the stepped setting.
//
// `allowedValues` used to be covered by `proxyUnhandledHostPolicy`, which 0.12.9
// retired into LEGACY_TOMBSTONES along with `proxyAllowedHosts`. A tombstoned key
// is refused as unknown before any per-key validator runs, so it could no longer
// demonstrate the rule it was here for.
// The same happened to `playerConnectToken`, which 261126.2 retired into LEGACY_TOMBSTONES:
// `miningNpcFleetProfileOrPool` (in OPTIONAL_BLANK_KEYS, a free string with no validator, mining
// domain) now carries the blank-string and comment-shaped-string rows.
const SCHEMA = Object.freeze([
  {
    key: "livingUniversePopulationSize",
    defaultValue: 1000,
    minValue: 1000,
    maxValue: 20000,
    multipleOf: 1000,
    allowedValues: [1000, 2000, 3000, 4000, 5000, 10000, 15000, 20000],
    description: "population",
  },
  { key: "miningBeltMinimumAsteroidVolumeM3", defaultValue: 10, description: "min" },
  { key: "miningBeltMaximumAsteroidVolumeM3", defaultValue: 100, description: "max" },
  { key: "clusterDowntimeStarts", defaultValue: "11:00:00", description: "downtime" },
  { key: "defaultCountryCode", defaultValue: "US", description: "country" },
  { key: "imageServerUrl", defaultValue: "http://localhost:26005/", description: "images" },
  { key: "serverPort", defaultValue: 26000, description: "port" },
  { key: "miningNpcFleetProfileOrPool", defaultValue: "", description: "token" },
  { key: "hyperNetSeedShips", defaultValue: 0, description: "seed ships" },
  {
    key: "newCharacterExperienceMode",
    defaultValue: "disabled",
    allowedValues: ["disabled", "tutorial", "cinematic"],
    description: "new character experience",
  },
]);

function withRoot(run) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-config-manager-"));
  try {
    return run(rootDir);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
}

function manager(rootDir) {
  return createConfigManager({ rootDir, schemaDefinitions: SCHEMA });
}

function writeFile(rootDir, relativePath, text) {
  const filePath = path.join(rootDir, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, "utf8");
  return filePath;
}

test("an empty root directory is a valid root and every setting resolves to its default", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    assert.equal(config.serverPort, 26000);
    assert.equal(config.defaultCountryCode, "US");
    assert.equal(config.miningNpcFleetProfileOrPool, "");
    const snapshot = config.getConfigStateSnapshot();
    for (const entry of SCHEMA) {
      assert.equal(snapshot.sources[entry.key], "default");
    }
    assert.equal(snapshot.version.source, "default");
    assert.equal(snapshot.version.evejsVersion, EVEJS_VERSION);
    assert.equal(snapshot.version.configSchemaVersion, CONFIG_SCHEMA_VERSION);
  });
});

// The highest-value test in the file. The legacy reader is the only path that
// strips comments, and its state machine has to know the difference between a
// comment and two characters inside a string. A naive stripper -- a regex over
// `//.*$` and `/\*[\s\S]*?\*/` -- cuts the middle out of both string values
// below and produces either a mangled token or invalid JSON.
test("the legacy json reader strips comments but leaves comment-shaped text inside strings alone", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.json", [
      "{",
      "  // \"serverPort\": 65000,",
      "  /* \"defaultCountryCode\": \"ZZ\", */",
      "  \"miningNpcFleetProfileOrPool\": \"keep//not/a/comment and /*not a block*/ tail\",",
      "  \"defaultCountryCode\": \"GB\" /* trailing block */",
      "}",
      "",
    ].join("\n"));

    const config = manager(rootDir);
    const result = config.initializeConfigFiles();

    assert.equal(result.migratedFromLegacy, true);
    // Both commented-out assignments were removed rather than applied.
    assert.equal(config.serverPort, 26000);
    assert.equal(config.defaultCountryCode, "GB");
    // Both in-string sequences survived, byte for byte.
    assert.equal(
      config.miningNpcFleetProfileOrPool,
      "keep//not/a/comment and /*not a block*/ tail",
    );
  });
});

// The comment tolerance is legacy-only. config/*.json goes through readJsonFile,
// which hands the raw text to JSON.parse -- so a comment there is a hard boot
// failure, not a stripped line. Asserted because the asymmetry is easy to
// mistake for a bug in the other direction.
test("a comment in a domain config file is a hard error, unlike the legacy file", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, path.join("config", "server.json"), [
      "{",
      "  // not tolerated here",
      "  \"network\": { \"serverPort\": 26001 }",
      "}",
      "",
    ].join("\n"));
    assert.throws(() => manager(rootDir), (error) => {
      assert.ok(error instanceof ConfigValidationError);
      assert.match(error.message, /Invalid JSON in .*server\.json/u);
      return true;
    });
  });
});

test("an inverted pair of related settings is refused by name through buildValidatedConfigValues", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    assert.throws(
      () => config.buildValidatedConfigValues({
        miningBeltMinimumAsteroidVolumeM3: 500,
        miningBeltMaximumAsteroidVolumeM3: 5,
      }),
      /miningBeltMaximumAsteroidVolumeM3 must be greater than or equal to miningBeltMinimumAsteroidVolumeM3/u,
    );
    // Equal is legal -- the relation is "greater than or equal to".
    const values = config.buildValidatedConfigValues({
      miningBeltMinimumAsteroidVolumeM3: 7,
      miningBeltMaximumAsteroidVolumeM3: 7,
    });
    assert.equal(values.miningBeltMaximumAsteroidVolumeM3, 7);
  });
});

test("the cinematic legacy flag wins over the tutorial flag when both are enabled", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.json", JSON.stringify({
      newCharacterIntroCinematicEnabled: true,
      newCharacterTutorialEnabled: true,
    }));
    const config = manager(rootDir);
    config.initializeConfigFiles();
    assert.equal(config.newCharacterExperienceMode, "cinematic");
  });
});

test("the tutorial legacy flag alone migrates to tutorial and neither flag migrates to disabled", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.json", JSON.stringify({
      newCharacterIntroCinematicEnabled: false,
      newCharacterTutorialEnabled: true,
    }));
    const config = manager(rootDir);
    config.initializeConfigFiles();
    assert.equal(config.newCharacterExperienceMode, "tutorial");
  });

  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.json", JSON.stringify({
      newCharacterTutorialEnabled: false,
    }));
    const config = manager(rootDir);
    config.initializeConfigFiles();
    assert.equal(config.newCharacterExperienceMode, "disabled");
  });
});

// A retired key in an operator's file written against an older release is
// dropped, not fatal. Refusing to boot over a setting that no longer does
// anything is the worse failure.
test("tombstoned legacy keys are dropped rather than refused as unknown settings", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.json", JSON.stringify({
      devMode: true,                    // bare tombstone
      abyssalRoomVisualsEnabled: false, // DELETE_KEYS
      clientVersion: "1.2.3",           // DECONFIGURED_KEYS
      defaultCountryCode: "GB",
    }));
    const config = manager(rootDir);
    const result = config.initializeConfigFiles();
    assert.equal(result.migratedFromLegacy, true);
    assert.equal(config.defaultCountryCode, "GB");
    assert.equal(Object.prototype.hasOwnProperty.call(config, "devMode"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(config, "clientVersion"), false);
  });
});

// The other half of the tombstone story: a REPLACED key is not merely dropped,
// it feeds the key that replaced it. The seed range collapsed to a single count,
// and the maximum is the value that survives.
test("the legacy seed range collapses to a single count with the maximum winning", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.json", JSON.stringify({
      hyperNetSeedMinShips: 4,
      hyperNetSeedMaxShips: 9,
    }));
    const config = manager(rootDir);
    config.initializeConfigFiles();
    assert.equal(config.hyperNetSeedShips, 9);
  });

  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.json", JSON.stringify({ hyperNetSeedMinShips: 4 }));
    const config = manager(rootDir);
    config.initializeConfigFiles();
    assert.equal(config.hyperNetSeedShips, 4);
  });

  // Fractional and negative legacy values are truncated toward zero and floored
  // at zero rather than rejected -- the migration is not a place to fail a boot.
  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.json", JSON.stringify({ hyperNetSeedMaxShips: -3.7 }));
    const config = manager(rootDir);
    config.initializeConfigFiles();
    assert.equal(config.hyperNetSeedShips, 0);
  });
});

test("the migrated legacy file is archived under _local and the version file is stamped", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.json", JSON.stringify({ serverPort: 26123 }));
    const config = manager(rootDir);
    const result = config.initializeConfigFiles();

    assert.equal(config.serverPort, 26123);
    assert.equal(result.archivedLegacyPaths.length, 1);
    assert.equal(fs.existsSync(path.join(rootDir, "evejs.config.json")), false);
    assert.equal(fs.existsSync(result.archivedLegacyPaths[0]), true);
    assert.equal(result.createdFiles.length, DOMAIN_NAMES.length);

    const version = JSON.parse(
      fs.readFileSync(path.join(rootDir, "config", "version.json"), "utf8"),
    );
    assert.deepEqual(version, {
      evejsVersion: EVEJS_VERSION,
      configSchemaVersion: CONFIG_SCHEMA_VERSION,
    });
  });
});

test("the x-eve local profile layer beats the base profile for the same key", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.x-eve.json", JSON.stringify({
      serverPort: 26100,
      defaultCountryCode: "FR",
    }));
    writeFile(rootDir, "evejs.config.x-eve.local.json", JSON.stringify({
      serverPort: 26200,
    }));

    const config = manager(rootDir);
    assert.equal(config.serverPort, 26200);
    // A key only the base profile names still comes from the base profile.
    assert.equal(config.defaultCountryCode, "FR");

    const snapshot = config.getConfigStateSnapshot();
    assert.equal(snapshot.sources.serverPort, "evejs.config.x-eve.local.json");
    assert.equal(snapshot.sources.defaultCountryCode, "evejs.config.x-eve.json");
    assert.equal(snapshot.sources.clusterDowntimeStarts, "default");
  });
});

test("an x-eve profile names the file it failed in, and drops retired keys quietly", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.x-eve.json", JSON.stringify({
      neverShipped: 1,
      devMode: true,
    }));
    assert.throws(() => manager(rootDir), (error) => {
      assert.ok(error instanceof ConfigValidationError);
      assert.deepEqual(error.errors, [
        "evejs.config.x-eve.json contains unknown setting \"neverShipped\".",
      ]);
      return true;
    });
  });

  withRoot((rootDir) => {
    writeFile(rootDir, "evejs.config.x-eve.local.json", JSON.stringify({
      defaultCountryCode: "usa",
    }));
    assert.throws(
      () => manager(rootDir),
      /evejs\.config\.x-eve\.local\.json defaultCountryCode: defaultCountryCode must be a two-letter uppercase country code/u,
    );
  });
});

test("saving the same values twice leaves the file byte-identical and no temp files behind", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    const configDir = path.join(rootDir, "config");
    const serverJson = path.join(configDir, "server.json");

    config.saveConfig({ serverPort: 26010 });
    const first = fs.readFileSync(serverJson, "utf8");
    config.saveConfig({ serverPort: 26010 });
    const second = fs.readFileSync(serverJson, "utf8");

    assert.equal(first, second);
    assert.equal(first.endsWith("\n"), true);
    assert.equal(JSON.parse(first).network.serverPort, 26010);
    assert.equal(config.serverPort, 26010);

    const leftovers = fs.readdirSync(configDir).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
    assert.deepEqual(
      fs.readdirSync(configDir).sort(),
      [...DOMAIN_NAMES.map((name) => `${name}.json`), "version.json"].sort(),
    );
  });
});

test("saveConfig writes only the domains it is asked for and refuses a domain that does not exist", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    const configDir = path.join(rootDir, "config");

    config.saveConfig({ serverPort: 26011 }, { domains: ["server"] });
    assert.deepEqual(fs.readdirSync(configDir).sort(), ["server.json", "version.json"]);

    assert.throws(
      () => config.saveConfig({}, { domains: ["server", "elsewhere"] }),
      /Unknown config domain "elsewhere"/u,
    );
  });
});

test("validateUtcTime accepts HH:MM:SS and refuses anything else by name", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    assert.equal(
      config.buildValidatedConfigValues({ clusterDowntimeStarts: "23:59:59" })
        .clusterDowntimeStarts,
      "23:59:59",
    );
    for (const bad of ["24:00:00", "11:60:00", "1:00:00", "11:00", "11:00:00Z"]) {
      assert.throws(
        () => config.buildValidatedConfigValues({ clusterDowntimeStarts: bad }),
        /clusterDowntimeStarts must use HH:MM:SS UTC format/u,
        `expected ${bad} to be refused`,
      );
    }
  });
});

test("validateCountryCode demands exactly two uppercase letters", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    assert.equal(
      config.buildValidatedConfigValues({ defaultCountryCode: "GB" }).defaultCountryCode,
      "GB",
    );
    for (const bad of ["gb", "GBR", "G", "G1"]) {
      assert.throws(
        () => config.buildValidatedConfigValues({ defaultCountryCode: bad }),
        /defaultCountryCode must be a two-letter uppercase country code/u,
        `expected ${bad} to be refused`,
      );
    }
  });
});

test("validateHttpUrl demands an absolute http or https url and returns the parsed form", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    assert.equal(
      config.buildValidatedConfigValues({ imageServerUrl: "https://images.example" })
        .imageServerUrl,
      "https://images.example/",
    );
    assert.throws(
      () => config.buildValidatedConfigValues({ imageServerUrl: "/images" }),
      /Configured URL must be absolute/u,
    );
    assert.throws(
      () => config.buildValidatedConfigValues({ imageServerUrl: "ftp://images.example/" }),
      /Configured URL must use http or https/u,
    );
  });
});

test("the numeric overrides enforce integer, minimum and maximum with the bound in the message", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    assert.throws(
      () => config.buildValidatedConfigValues({ serverPort: 26000.5 }),
      /serverPort must be an integer/u,
    );
    assert.throws(
      () => config.buildValidatedConfigValues({ serverPort: 0 }),
      /serverPort must be at least 1/u,
    );
    assert.throws(
      () => config.buildValidatedConfigValues({ serverPort: 70000 }),
      /serverPort must be at most 65535/u,
    );
    assert.throws(
      () => config.buildValidatedConfigValues({ serverPort: "soon" }),
      /serverPort must be a finite number/u,
    );
    // exclusiveMinValue: zero is refused for a volume, and says "greater than".
    assert.throws(
      () => config.buildValidatedConfigValues({ miningBeltMinimumAsteroidVolumeM3: 0 }),
      /miningBeltMinimumAsteroidVolumeM3 must be greater than 0/u,
    );
    // multipleOf: the population moves in thousands. A value between two steps
    // is refused by name rather than rounded, and the steps themselves pass.
    assert.throws(
      () => config.buildValidatedConfigValues({ livingUniversePopulationSize: 1234 }),
      /livingUniversePopulationSize must be a multiple of 1000/u,
    );
    assert.throws(
      () => config.buildValidatedConfigValues({ livingUniversePopulationSize: 400 }),
      /livingUniversePopulationSize must be at least 1000/u,
    );
    assert.equal(
      config.buildValidatedConfigValues({ livingUniversePopulationSize: "3000" })
        .livingUniversePopulationSize,
      3000,
    );
    // Above 5,000 the population moves in steps of 5,000 (owner, 15 Nov 2026):
    // 7,000 is a whole thousand but not a size, and 20,000 is the ceiling.
    assert.throws(
      () => config.buildValidatedConfigValues({ livingUniversePopulationSize: 7000 }),
      /livingUniversePopulationSize must be one of 1000, 2000, 3000, 4000, 5000, 10000, 15000, 20000/u,
    );
    assert.throws(
      () => config.buildValidatedConfigValues({ livingUniversePopulationSize: 25000 }),
      /livingUniversePopulationSize must be at most 20000/u,
    );
    for (const size of [5000, 10000, 15000, 20000]) {
      assert.equal(
        config.buildValidatedConfigValues({ livingUniversePopulationSize: String(size) })
          .livingUniversePopulationSize,
        size,
      );
    }
    // A numeric setting still accepts a numeric string, because env vars are strings.
    assert.equal(config.buildValidatedConfigValues({ serverPort: " 26050 " }).serverPort, 26050);
  });
});

test("allowedValues and the blank-string exemption are both enforced per key", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    assert.throws(
      () => config.buildValidatedConfigValues({ newCharacterExperienceMode: "drop" }),
      /newCharacterExperienceMode must be one of "disabled", "tutorial", "cinematic"/u,
    );
    // miningNpcFleetProfileOrPool is in OPTIONAL_BLANK_KEYS, so empty is legal for it...
    assert.equal(
      config.buildValidatedConfigValues({ miningNpcFleetProfileOrPool: "" }).miningNpcFleetProfileOrPool,
      "",
    );
    // ...and not for a string key that is not.
    assert.throws(
      () => config.buildValidatedConfigValues({ clusterDowntimeStarts: "" }),
      /clusterDowntimeStarts cannot be blank/u,
    );
  });
});

test("a key the schema does not declare is refused before any value is coerced", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    assert.throws(
      () => config.buildValidatedConfigValues({ neverShipped: 1 }),
      /Unknown setting "neverShipped"/u,
    );
    assert.throws(
      () => config.buildValidatedConfigValues([]),
      /Config values must be an object/u,
    );
  });
});

test("the validation error deduplicates and lists every failure at once", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    try {
      config.buildValidatedConfigValues({
        defaultCountryCode: "usa",
        clusterDowntimeStarts: "nope",
        serverPort: 70000,
      });
      assert.fail("expected a ConfigValidationError");
    } catch (error) {
      assert.ok(error instanceof ConfigValidationError);
      assert.equal(error.name, "ConfigValidationError");
      assert.equal(error.errors.length, 3);
      assert.equal(new Set(error.errors).size, 3);
    }
    assert.equal(config.ConfigValidationError, ConfigValidationError);
  });
});

test("the methods on the values bag are non-enumerable so the object is still a plain values map", () => {
  withRoot((rootDir) => {
    const config = manager(rootDir);
    assert.deepEqual(
      Object.keys(config).sort(),
      SCHEMA.map((entry) => entry.key).sort(),
    );
    for (const method of [
      "getNextBoundId",
      "getConfigDefinitions",
      "getConfigStateSnapshot",
      "buildValidatedConfigValues",
      "initializeConfigFiles",
      "saveConfig",
      "saveLocalConfig",
      "ConfigValidationError",
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(config, method), true, method);
      assert.equal(Object.keys(config).includes(method), false, method);
    }
    assert.equal(config.saveLocalConfig, config.saveConfig);
    assert.equal(config.getNextBoundId(), 1);
    assert.equal(config.getNextBoundId(), 2);
    assert.equal(config.getNextBoundId(), 3);
  });
});

test("published definitions carry the routed file, section path and inferred value type", () => {
  withRoot((rootDir) => {
    const byKey = new Map(
      manager(rootDir).getConfigDefinitions().map((entry) => [entry.key, entry]),
    );
    assert.equal(byKey.size, SCHEMA.length);

    const port = byKey.get("serverPort");
    assert.equal(port.configFile, "server");
    assert.deepEqual(port.configPath, ["network", "serverPort"]);
    assert.equal(port.configPathString, "network.serverPort");
    assert.equal(port.valueType, "number");
    assert.equal(port.integer, true);

    assert.equal(byKey.get("miningBeltMinimumAsteroidVolumeM3").configFile, "mining");
    assert.equal(byKey.get("newCharacterExperienceMode").configFile, "gameplay");
    assert.deepEqual(
      byKey.get("newCharacterExperienceMode").configPath,
      ["characters", "newCharacterExperienceMode"],
    );
    assert.deepEqual(byKey.get("imageServerUrl").configPath, ["images", "imageServerUrl"]);
    assert.deepEqual(
      byKey.get("miningNpcFleetProfileOrPool").configPath,
      ["npcFleets", "miningNpcFleetProfileOrPool"],
    );
    assert.equal(byKey.get("miningNpcFleetProfileOrPool").allowBlank, true);
    // The description is normalized to an array whether or not the schema used one.
    assert.deepEqual(port.description, ["port"]);
  });
});

test("a domain file missing settings is hydrated in place rather than rewritten from defaults", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, path.join("config", "server.json"), JSON.stringify({
      network: { serverPort: 26042 },
    }));
    const config = manager(rootDir);
    assert.equal(config.serverPort, 26042);

    const result = config.initializeConfigFiles();
    assert.equal(result.migratedFromLegacy, false);
    assert.ok(result.hydratedFiles.includes(path.join(rootDir, "config", "server.json")));

    const written = JSON.parse(
      fs.readFileSync(path.join(rootDir, "config", "server.json"), "utf8"),
    );
    assert.equal(written.network.serverPort, 26042);
    assert.equal(written.cluster.defaultCountryCode, "US");
    assert.equal(written.images.imageServerUrl, "http://localhost:26005/");
  });
});

test("a config schema newer than this build is refused rather than silently downgraded", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, path.join("config", "version.json"), JSON.stringify({
      evejsVersion: EVEJS_VERSION,
      configSchemaVersion: CONFIG_SCHEMA_VERSION + 1,
    }));
    assert.throws(
      () => manager(rootDir),
      new RegExp(
        `Config schema ${CONFIG_SCHEMA_VERSION + 1} is newer than supported schema ` +
        `${CONFIG_SCHEMA_VERSION}`,
        "u",
      ),
    );
  });
});

test("an unknown key in version.json is named, and a known key with the wrong type is too", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, path.join("config", "version.json"), JSON.stringify({
      evejsVersion: "",
      configSchemaVersion: 0,
      surprise: true,
    }));
    try {
      manager(rootDir);
      assert.fail("expected a ConfigValidationError");
    } catch (error) {
      assert.ok(error instanceof ConfigValidationError);
      assert.deepEqual(error.errors, [
        "version.json contains unknown key \"surprise\".",
        "version.json evejsVersion must be a non-empty string.",
        "version.json configSchemaVersion must be a positive integer.",
      ]);
    }
  });
});

test("an unknown section or setting in a domain file is named with its dotted path", () => {
  withRoot((rootDir) => {
    writeFile(rootDir, path.join("config", "server.json"), JSON.stringify({
      network: { serverPort: 26000, serverPortTypo: 1 },
      nowhere: { thing: 1 },
      cluster: [],
    }));
    try {
      manager(rootDir);
      assert.fail("expected a ConfigValidationError");
    } catch (error) {
      assert.deepEqual(error.errors, [
        "server.json contains unknown setting \"network.serverPortTypo\".",
        "server.json contains unknown setting \"nowhere\".",
        "server.json section \"cluster\" must be an object.",
      ]);
    }
  });
});
