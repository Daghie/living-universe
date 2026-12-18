"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert");
const { combatSitesIn } = require("../src/_secondary/playerCorporations/wiring");

const engine = (instances, template = {}) => ({
  dungeonRuntime: { listActiveInstancesBySystem: () => instances },
  dungeonAuthority: { getTemplateByID: () => template },
});
const inst = (extra) => ({ siteFamily: "combat", siteKind: "signature", templateID: 1, instanceID: 7, difficulty: 2, metadata: { siteID: "s1" }, ...extra });

test("anomalies are always targets", () => {
  assert.equal(combatSitesIn(engine([inst({ siteKind: "anomaly" })]), 1).length, 1);
});
test("a combat signature is a target only once scanned out", () => {
  assert.equal(combatSitesIn(engine([inst()]), 1).length, 0);
  assert.equal(combatSitesIn(engine([inst()]), 1, () => new Set(["s1"])).length, 1);
});
test("AEGIS sites are targets once scanned: the fleet clears the rats, explorers hack the cans", () => {
  assert.equal(combatSitesIn(engine([inst()], { hackingCombatSite: true }), 1, () => new Set(["s1"])).length, 1);
  assert.equal(combatSitesIn(engine([inst()], { hackingCombatSite: true }), 1).length, 0);
});
test("booster signatures are targets once scanned", () => {
  assert.equal(combatSitesIn(engine([inst({ siteFamily: "booster_lab" })]), 1, () => new Set(["s1"])).length, 1);
  assert.equal(combatSitesIn(engine([inst({ siteFamily: "booster_lab" })]), 1).length, 0);
});
test("other families are ignored", () => {
  assert.equal(combatSitesIn(engine([inst({ siteFamily: "data", siteKind: "anomaly" })]), 1).length, 0);
});
test("the scanned keys are read once per system, not once per signature", () => {
  let reads = 0;
  const two = [inst(), inst({ metadata: { siteID: "s2" } })];
  combatSitesIn(engine(two), 1, () => { reads += 1; return new Set(["s1", "s2"]); });
  assert.equal(reads, 1);
});
test("a site handed to the explorers is no target until its To Hack bookmark is gone", () => {
  const scanned = () => new Set(["s1"]);
  assert.equal(combatSitesIn(engine([inst()]), 1, scanned, () => new Set(["7"])).length, 0);
  assert.equal(combatSitesIn(engine([inst({ siteKind: "anomaly" })]), 1, scanned, () => new Set(["7"])).length, 0);
  assert.equal(combatSitesIn(engine([inst()]), 1, scanned, () => new Set()).length, 1);
});

test("reads the read-only template, never a copy", () => {
  const calls = [];
  const eng = {
    dungeonRuntime: { listActiveInstancesBySystem: () => [inst({ siteKind: "anomaly" })] },
    dungeonAuthority: {
      getTemplateByID: () => { calls.push(["copy"]); return {}; },
      getTemplateByIDReadOnly: (id) => { calls.push(["readOnly", id]); return Object.freeze({ name: "Frozen" }); },
    },
  };
  assert.equal(combatSitesIn(eng, 1)[0].name, "Frozen");
  assert.deepEqual(calls, [["readOnly", 1]]);
});

test("an eve.js without the read-only template falls back to the copy", () => {
  assert.equal(combatSitesIn(engine([inst({ siteKind: "anomaly" })], { name: "Copied" }), 1)[0].name, "Copied");

});

test("lists summaries, not full copies, and reads templates only for the sites kept", () => {
  const calls = [];
  const eng = {
    dungeonRuntime: { listActiveInstancesBySystem: (systemID, options) => { calls.push(["list", systemID, options]); return [inst({ siteKind: "anomaly" }), inst({ instanceID: 8, templateID: 2, metadata: { siteID: "s2" } })]; } },
    dungeonAuthority: { getTemplateByID: (id) => { calls.push(["template", id]); return { name: "Site" }; } },
  };
  assert.equal(combatSitesIn(eng, 1).length, 1, "the unscanned signature is skipped");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].slice(0, 2), ["list", 1]);
  assert.ok(!(calls[0][2] && calls[0][2].full), "no { full: true } copies");
  assert.deepEqual(calls[1], ["template", 1]);
});

test("a site carries its template's strongest wave and hull count; without notes it has none (issue 516)", () => {
  const template = {
    name: "Guristas Hidden Hideaway",
    populationHints: { encounters: [
      { notes: ["1 x Sentry Guristas Sentry Gun", "6 x Frigate Pithi Infiltrator/Invader", "2 x Cruiser Pithum Ascriber/Silencer"] },
      { notes: ["2-3 x Destroyer Pithior Guerilla/Renegade"] },
    ] },
  };
  const [site] = combatSitesIn(engine([inst({ siteKind: "anomaly" })], template), 1);
  assert.equal(site.strength, 5.7);
  assert.equal(site.hulls, 12);
  const [plain] = combatSitesIn(engine([inst({ siteKind: "anomaly" })], { name: "Plain" }), 1);
  assert.equal("strength" in plain, false);
  assert.equal("hulls" in plain, false);
});
