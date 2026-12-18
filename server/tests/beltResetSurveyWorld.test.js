"use strict";
// Market (09 Nov) + TO S3 row for the port, turned round for #608 (22 Nov): asteroidBeltStartupReset (owner D2:
// true) refills every ordinary belt at boot by clearing the rock depletion rows, and KEEPS stock 261108.1's persisted
// belt generations (/systems/<id>/belts). It used to delete them, so every boot drew each belt again from the
// current ore catalog and turning on the empire deep-ores switch changed the ore in belts players had already seen
// (#608, D6 aged-world FAIL). A generation now freezes a belt's ore types for good; only belts first generated after a
// catalog change take the new mix. The LU belt survey (asteroidYieldSurvey) reads the saved generation, so it still
// names the same rock identities and ore types as the live rocks. Two separate processes: seed with the switch OFF,
// then boot with it ON.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { spawnSync } = require("node:child_process");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;

function child(root, data, env) {
  const out = path.join(root, `out-${env.BELTRESET_RUN}.json`);
  const run = spawnSync(process.execPath, ["--max-old-space-size=1024", path.join(__dirname, "fixtures/beltResetSurveyWorker.cjs")], {
    encoding: "utf8", timeout: 300000,
    env: { ...process.env, EVEJS_TEST_STORE_ROOT: root, EVEJS_GAMESTORE_DATA_DIR: data, BELTRESET_OUT: out, ...env },
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(fs.readFileSync(out, "utf8"));
}

test("startup belt reset keeps saved belt generations across a deep-ores switch flip; live rocks == LU survey (highsec, lowsec, corridor, nullsec)", { skip }, t => {
  const world = require("../src/space/worldData"), policy = require("../src/services/mining/lowsecResourcePolicy");
  const asteroidData = require("../src/space/asteroids/asteroidData");
  const withBelts = band => world.getSolarSystems().filter(row =>
    policy.resolveSystemResourceBand(row.solarSystemID) === band && asteroidData.getBeltsForSystem(row.solarSystemID).length >= 4)
    .map(row => row.solarSystemID);
  const systems = ["highsec", "lowsec", "corridor", "nullsec"].map(band => withBelts(band)[0]);
  assert.ok(systems.every(Boolean), JSON.stringify(systems));
  const corridor = systems[2], unseen = withBelts("corridor").slice(1, 5);
  assert.equal(unseen.length, 4, JSON.stringify(unseen));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "beltreset-"));
  const data = path.join(root, "data"); fs.mkdirSync(data);
  fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({ schemaVersion: 1,
    kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js", storeRoot: root,
    dataDir: data, createdAtMs: Date.now(), pid: process.pid }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { BELTRESET_SYSTEMS: JSON.stringify(systems), BELTRESET_UNSEEN: JSON.stringify(unseen) };
  const seeded = child(root, data, { ...env, BELTRESET_RUN: "seed", EVEJS_LIVING_ECONOMY_EMPIRE_DEEP_ORES_ENABLED: "false" });
  assert.equal(seeded.flushed, true);
  const boot = child(root, data, { ...env, BELTRESET_RUN: "boot", EVEJS_LIVING_ECONOMY_EMPIRE_DEEP_ORES_ENABLED: "true" });
  assert.equal(boot.flushed, true);
  const deep = families => ["Arkonor", "Bistot"].filter(name => families.includes(name));
  assert.deepEqual(deep(seeded.pools[corridor]), [], "switch OFF: no Arkonor/Bistot in the corridor pool");
  assert.deepEqual(deep(boot.pools[corridor]), ["Arkonor", "Bistot"], "switch ON: the corridor pool gains Arkonor and Bistot");
  assert.ok(seeded.pools[corridor].includes("Mercoxit") && boot.pools[corridor].includes("Mercoxit"), "Mercoxit is in corridor belts either way");
  let belts = 0, rocks = 0;
  for (const systemID of systems) {
    assert.ok(boot.before[systemID].every(Boolean), "the seed process saved every sampled generation");
    assert.ok(boot.afterReset[systemID].every(Boolean), "the startup reset kept every saved belt generation");
    const { beltID: tamperedID, typeID } = seeded.tampered[systemID];
    for (const [beltID, live] of Object.entries(boot.live[systemID])) {
      assert.ok(live.length > 0);
      assert.deepEqual(live, boot.surveyed[systemID][beltID], `${systemID}/${beltID}: live rocks == LU survey after restart`);
      if (Number(beltID) === Number(tamperedID)) {
        assert.ok(live.every(([, type]) => type === typeID), `${systemID}/${beltID}: the older-catalog generation survived the restart`);
        assert.deepEqual(live.map(([id]) => id), seeded.live[systemID][beltID].map(([id]) => id), "same rock identities");
      } else {
        assert.deepEqual(live, seeded.live[systemID][beltID], `${systemID}/${beltID}: same rocks and ore types as before the switch flip`);
      }
      belts += 1; rocks += live.length;
    }
  }
  // R14 N2: a kept row this build rejects is dropped and the belt generated again, not a load error.
  assert.equal(boot.failSoft.beltIDs.length, 2);
  for (const beltID of boot.failSoft.beltIDs) {
    const belt = boot.fresh[boot.failSoft.systemID].find(row => row.beltID === beltID);
    assert.ok(belt.saved && belt.rocks > 0, `${beltID}: the belt with a rejected row still loads rocks (${belt.error || "no error"})`);
    assert.equal(belt.after.length, belt.after.count, `${beltID}: a valid generation replaced the rejected one`);
    assert.ok(!belt.after.typeIDs.includes(34) && belt.after.count !== 3, `${beltID}: not the rejected row`);
    // R15 S1: before the live load, the survey read the rejected row as none and named the rocks the live scene then drew.
    assert.deepEqual(boot.failSoft.survey1[beltID], belt.types, `${beltID}: survey over a rejected row == the live draw`);
    assert.deepEqual(boot.failSoft.survey2[beltID], belt.types, `${beltID}: a second survey is the same`);
  }
  assert.equal(boot.failSoft.surveyWarns, 2, "one warning per rejected belt across two surveys");
  // Belts the seed never loaded have no saved generation and draw from the switched-on pool.
  const fresh = Object.values(boot.fresh).flat().filter(belt => !boot.failSoft.beltIDs.includes(belt.beltID));
  assert.ok(fresh.length > 0 && fresh.every(belt => belt.saved === false), "unseen belts had no saved generation");
  const freshDeep = fresh.filter(belt => deep(belt.families).length > 0).length;
  assert.ok(freshDeep > 0, `some newly generated corridor belt holds Arkonor or Bistot (${JSON.stringify(boot.fresh)})`);
  const unseenBytes = unseen.map(id => boot.bytes[id]);
  t.diagnostic(`BELTGEN bytes per fully generated corridor system (all belts): ${JSON.stringify(unseenBytes)}`);
  t.diagnostic(`BELTRESET systems=${systems.join(",")} unseen=${unseen.join(",")} freshBelts=${fresh.length} freshDeep=${freshDeep} belts=${belts} rocks=${rocks} resetMs=${boot.resetMs} reset=${JSON.stringify(boot.reset)}`);
});
