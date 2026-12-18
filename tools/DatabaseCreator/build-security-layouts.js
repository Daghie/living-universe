"use strict";

// Native mission/layout facts only. Pack selection, encounters, rewards and
// captured scene choreography stay in separately retained mission authoring.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { createInterface } = require("node:readline");
const native = require("../ClientDungeonCompiler/lib/dungeonCompiler");
const { findRowsByKeys } = require("../ClientDungeonCompiler/lib/compiler");
const { resolveClientBuild } = require("../ClientDungeonCompiler/lib/clientSdeRoot");
const { buildClientLayoutFingerprint } = require("../ClientDungeonCompiler/lib/anomalyPackCompiler");
const nativeRoomFacts = require("./native-room-layout-facts");
const { jsonLayout } = require("./build-anomaly-layouts");
const BASIC_KILL = "agent.missionTemplatizedContent_BasicKillMission";
async function buildSecurityLayouts({ sourceRoot, build, clientData }) {
  resolveClientBuild(sourceRoot, { clientBuild: build });
  assert.equal(clientData?.build, build, "Security facts require matching native dungeon facts");
  const missionFile = path.join(sourceRoot, "missions.jsonl");
  assert.ok(fs.existsSync(missionFile), "Missing native missions.jsonl; export matching client records and run CreateDatabase.bat /force");
  const missions = new Map(), ids = new Set(), messageIDs = new Set();
  for await (const line of createInterface({ input: fs.createReadStream(missionFile, "utf8"), crlfDelay: Infinity })) {
    if (!line) continue; const { _key, ...row } = JSON.parse(line);
    if (row.contentTemplate !== BASIC_KILL) continue;
    assert.ok(Number.isSafeInteger(_key) && _key > 0 && !missions.has(_key), `Invalid native security mission key ${_key}`);
    missions.set(_key, row);
    if (Number.isSafeInteger(row.killMission?.dungeonID) && row.killMission.dungeonID > 0) ids.add(row.killMission.dungeonID);
    for (const id of [row.nameID, ...Object.values(row.messages || {})]) {
      assert.ok(Number.isSafeInteger(id) && id > 0, `Invalid native security message ${id}`); messageIDs.add(id);
    }
  }
  assert.ok(missions.size > 0 && ids.size > 0, "Missing native BasicKill mission/layout records");
  const inputs = await native.loadDungeonInputs(sourceRoot, [...ids].sort((a, b) => a - b), { clientBuild: build });
  const localized = await findRowsByKeys(path.join(sourceRoot, "localization_fsd_en-us.jsonl"), messageIDs);
  for (const id of messageIDs) assert.equal(typeof localized.get(id)?.text, "string", `Missing native security localization ${id}`);
  const layoutsByDungeonID = {}, targets = [], unavailableMissionsByID = {};
  const counts = { missionCount: missions.size, layoutCount: 0, sourceObjectCount: 0, roomCount: 0,
    gateCount: 0, entityAnchorCount: 0, guardCommandCount: 0, triggerCount: 0 };
  for (const [id, dungeon] of [...inputs.dungeonsByID].sort(([a], [b]) => a - b)) {
    const ir = native.compileDungeonIR(dungeon, inputs, { clientBuild: build });
    assert.equal(ir.audit.valid, true, `Invalid native security layout ${id}`);
    const { objectsByID: _lookup, ...layout } = ir, projected = nativeRoomFacts(layout);
    layoutsByDungeonID[id] = { sourceDungeonID: id, layoutFingerprint: buildClientLayoutFingerprint(projected), ...projected };
    targets.push({ templateID: `client-dungeon:${id}`, sourceDungeonID: id, objectCount: ir.objects.length,
      roomCount: ir.rooms.length, gateCount: ir.gates.length, entityAnchorCount: ir.entityAnchors.length });
    counts.layoutCount++; counts.sourceObjectCount += ir.objects.length; counts.roomCount += ir.rooms.length;
    counts.gateCount += ir.gates.length; counts.entityAnchorCount += ir.entityAnchors.length;
    counts.guardCommandCount += ir.guardCommands.length; counts.triggerCount += ir.triggers.length;
  }
  for (const [missionID, row] of missions) if (!layoutsByDungeonID[row.killMission?.dungeonID])
    unavailableMissionsByID[missionID] = { missionID, dungeonID: row.killMission?.dungeonID ?? null,
      reason: row.killMission?.dungeonID ? "native_dungeon_record_unavailable" : "native_dungeon_id_unavailable" };
  counts.unavailableMissionCount = Object.keys(unavailableMissionsByID).length;
  const targetManifest = { schema: "evejs.client-dungeon-target-manifest.v1", family: "security_missions",
    source: { clientBuild: build }, summary: { targetCount: targets.length }, targets };
  const resources = JSON.parse(fs.readFileSync(path.join(sourceRoot, "resources.json"), "utf8"));
  const resourceNames = ["missions", "dungeons", "localization_fsd_en-us"];
  for (const name of resourceNames) assert.match(resources[name]?.sha256 || "", /^[a-f0-9]{64}$/, `Missing native security ${name} provenance`);
  const serializationAudit = { signedZeroNormalizationCount: 0 };
  const result = jsonLayout({ schema: "evejs.generated-pack-security-missions.v1", clientBuild: build,
    source: { provider: "Installed EVE client", clientBuild: build,
      resources: Object.fromEntries(resourceNames.map(name => [name, resources[name]])),
      files: await native.buildSourceFileManifest(sourceRoot, [...native.CORE_FILES, ...Object.values(native.COMPANION_FILES), "missions.jsonl"]) },
    targetManifest, targetManifestSha256: crypto.createHash("sha256").update(JSON.stringify(targetManifest, null, 2) + "\n").digest("hex"),
    counts, missionRecordsByID: Object.fromEntries(missions),
    missionLocalizationByID: Object.fromEntries([...localized].map(([id, { _key: _key, ...row }]) => [id, row])),
    layoutsByDungeonID, unavailableMissionsByID }, serializationAudit);
  result.serializationAudit = serializationAudit;
  return result;
}
module.exports = { BASIC_KILL, buildSecurityLayouts };
