"use strict";

// #320: authored LU labels must reach the client as resolvable localization IDs.
const isolation = require("./helpers/testEnv")();
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? reference.requireTables(["dungeonAuthority", "dungeonClientContent"]) || false : linked.reason;
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const unpack = value => value && value.type === "object" ? unpack(value.args)
  : value && value.type === "dict" ? Object.fromEntries(value.entries.map(([key, val]) => [key, unpack(val)]))
  : Array.isArray(value) ? value.map(unpack) : value;

// IDs and English text verified in build 3396210's localization_fsd_en-us.pickle.
const cases = [
  { label: "Curse mixed ore", templateID: "living-universe:curse-ore:3", systemID: 30001001,
    siteID: 9_800_000_000, nameID: 1019737, name: "Ore Deposit", flag: "luOwnedSite" },
  { label: "home Veldspar", templateID: "living-universe:pirate-home:Veldspar", systemID: 30001290,
    siteID: 9_705_000_100, nameID: 710483, name: "Veldspar Deposit", flag: "pirateHomeDeposit" },
  { label: "home Omber", templateID: "living-universe:pirate-home:Omber", systemID: 30001290,
    siteID: 9_705_000_101, nameID: 112344, name: "Small Omber Deposit", flag: "pirateHomeDeposit" },
  { label: "stock ore", templateID: "client-dungeon:1345", systemID: 30001290,
    siteID: 9_600_000_000, nameID: 112344, name: "Small Omber Deposit" },
];

for (const fixture of cases) test(`${fixture.label}: scanner full state and updates carry ${fixture.name}`, { skip }, t => {
  if (!fixture.flag) {
    process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "ore-packs");
    require("../src/contentPacks/contentPackManager").installContentPack(
      path.join(__dirname, "../../content-packs/evejs-ore-anomalies-1.3.1.json"), { engineVersion: "0.12.9" });
    // Stock 261115.2 scenes read the dungeon authority for agent scenery, so the earlier cases
    // have already built its cache; drop it so the pack installed here is seen.
    require("../src/services/dungeon/dungeonAuthority").clearCache();
  }
  const dungeon = require("../src/services/dungeon/dungeonRuntime");
  const space = require("../src/space/runtime");
  const sites = require("../src/services/dungeon/dungeonUniverseSiteService");
  sites.startRuntimeSync();
  t.after(() => sites.stopRuntimeSync());
  const Scanner = require("../src/services/exploration/scanMgrService");
  const signatures = require("../src/services/exploration/signatures/signatureRuntime");
  const instance = dungeon.createInstance({
    templateID: fixture.templateID, solarSystemID: fixture.systemID,
    siteKey: `test:site-name:${fixture.label}`, lifecycleState: "active", instanceScope: "shared",
    position: { x: 200_000_000_000, y: 0, z: 0 }, expiresAtMs: 0,
    runtimeFlags: { universeSeeded: true, ...(fixture.flag ? { [fixture.flag]: true } : {}) },
    spawnState: { siteID: fixture.siteID },
    metadata: { siteID: fixture.siteID, providerID: "sceneAnomalySite", label: fixture.label },
  });
  const scene = space.ensureScene(fixture.systemID);
  const anchor = scene.getEntityByID(fixture.siteID);
  assert.ok(anchor, "the real dungeon service creates the scanner anchor");
  assert.equal(anchor.signalTrackerSiteTemplateID, fixture.templateID);

  // A saved pre-fix instance/anchor can still have a null name. Scanner enrichment
  // must resolve its existing template without replacing the site or its rocks.
  anchor.dungeonNameID = null;
  const session = { solarsystemid: fixture.systemID, solarsystemid2: fixture.systemID,
    _space: { systemID: fixture.systemID } };
  const full = unpack(new Scanner().Handle_GetFullState([], session))[0][fixture.siteID];
  const delta = unpack(signatures.buildSignalTrackerAnomalyEntries(fixture.systemID, { scene }))
    .find(([id]) => id === fixture.siteID)?.[1];
  for (const payload of [full, delta]) {
    assert.ok(payload, "the anomaly reaches the scanner wire builders");
    assert.equal(payload.dungeonNameID, fixture.nameID, fixture.name);
    assert.equal(payload.dungeonID, instance.sourceDungeonID || 0);
    assert.equal(typeof payload.targetID, "string");
    assert.ok(payload.targetID.length > 0, "the warp target is retained");
  }
  assert.equal(dungeon.getInstance(instance.instanceID).lifecycleState, "active");
  assert.equal(scene.getEntityByID(fixture.siteID), anchor, "the same site anchor remains");
});
