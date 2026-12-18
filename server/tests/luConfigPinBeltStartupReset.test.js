"use strict";
// Owner decision D2 (port onto EveJS 261108.1, 10 Nov 2026): Living Universe keeps
// asteroidBeltStartupReset = true. Ordinary belts have no runtime regrowth in LU; the startup reset
// is their only refill (docs/changelog/mining.md), so with stock's new default (false) belts that
// LU miners empty would stay empty and the faction ore economy would slowly run dry.
// Stock 261108.1 flipped the default to false and a clean merge took it silently. This pin makes a
// future stock merge that flips the shipped value fail here instead.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");

test("the shipped LU mining config keeps the startup belt reset on (owner D2)", () => {
  const mining = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "mining.json"), "utf8"));
  const value = mining.asteroidBeltStartupReset ?? Object.values(mining)
    .find((section) => section && typeof section === "object" && "asteroidBeltStartupReset" in section)
    ?.asteroidBeltStartupReset;
  assert.equal(value, true, "config/mining.json asteroidBeltStartupReset must stay true for LU (owner D2)");
});

test("the effective setting and the schema default are true, so a config file without the key keeps it on", () => {
  const schema = require("../src/config/schema/mining.js").find((entry) => entry.key === "asteroidBeltStartupReset");
  assert.equal(schema && schema.defaultValue, true, "schema default must stay true for LU (stock ships false)");
  assert.equal(require("../src/config").asteroidBeltStartupReset, true, "effective config value");
});

test("the boot path still resets belts only when the setting is true", () => {
  const bootstrap = fs.readFileSync(path.join(ROOT, "server", "bootstrap.js"), "utf8");
  assert.match(bootstrap, /stages\.resetAsteroidBelts && config\.asteroidBeltStartupReset === true/,
    "if stock moves or renames the startup reset, re-check owner D2 before merging");
});

test("the first-boot belt redraw is marker-version driven, not an opt-in key (owner 4 Dec 2026)", () => {
  const config = require("../src/config");
  assert.equal(config.miningBeltRerollOnFirstBoot, undefined,
    "PR #696's opt-in key is not shipped on the 1.0 line: the owner one-time ore redraw wins");
  const bootstrap = fs.readFileSync(path.join(ROOT, "server", "bootstrap.js"), "utf8");
  assert.doesNotMatch(bootstrap, /rerollOnFirstBoot/,
    "bootstrap must not route a reroll key; the marker version decides");
});
