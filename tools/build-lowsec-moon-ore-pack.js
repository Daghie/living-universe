#!/usr/bin/env node
"use strict";
// Builds content-packs/living-universe-lowsec-moon-ore-<version>.json from the lowsec
// resource policy: five R4-R64 moon ore anomaly templates and the moon_ore spawn profile.
// Reads item names from _local/gameStore/data when present (labels only); writes one file.
//
//   node tools/build-lowsec-moon-ore-pack.js [--version 1.0.0] [--out path]
const fs = require("node:fs");
const path = require("node:path");

const policy = require(path.join(__dirname, "../server/src/services/mining/lowsecResourcePolicy"));
const { sha256Canonical, CONTENT_PACK_SCHEMA, DUNGEON_CONTENT_API } =
  require(path.join(__dirname, "../server/src/contentPacks/contentPackManager"));

const PACK_ID = "living-universe.lowsec-moon-ore";

function readTypeNames() {
  const file = path.join(__dirname, "../_local/gameStore/data/itemTypes/data.json");
  if (!fs.existsSync(file)) return {};
  const rows = Object.values(JSON.parse(fs.readFileSync(file, "utf8"))).find(Array.isArray) || [];
  const wanted = new Set(policy.MOON_TYPE_IDS);
  return Object.fromEntries(rows.filter(row => wanted.has(row.typeID)).map(row => [row.typeID, row.name]));
}

function buildPack({ version = "1.0.0", typeNames = readTypeNames() } = {}) {
  const payload = policy.buildMoonOrePackPayload({ typeNames });
  const templates = Object.values(payload.dungeon.templatesByID);
  const missing = policy.MOON_TYPE_IDS.filter(typeID => !typeNames[typeID]);
  return {
    schema: CONTENT_PACK_SCHEMA,
    manifest: {
      id: PACK_ID,
      version,
      title: "Living Universe Lowsec Moon Ore Fields",
      description: "Retired artificial moon ore templates retained for existing fields; new moon ore appears in finite asteroid belts.",
      contentApi: DUNGEON_CONTENT_API,
      engine: { minVersion: "0.12.8", maxVersionExclusive: "0.13.0" },
      capabilities: ["dungeon.templates.moon-ore-anomaly", "dungeon.spawn-profile.moon_ore",
        "dungeon.spawn-profile.system-spawn-chance", "dungeon.template-security-bands"],
      builtAgainst: { serverSdeBuild: 3396210, lowsecResourcePolicyVersion: policy.POLICY_VERSION },
      counts: { dungeonTemplates: templates.length, spawnProfiles: Object.keys(payload.dungeon.spawnProfilesByFamily).length },
      provenance: {
        design: "Delta0070 moon-ore anomaly patch, repackaged as MoonOreAnomalies v0.12.8-v1 (SHA-256 68E7AA676CFC93472476DCC3DDB944BC2C18B458307D9A149FA636C5C241227E)",
        adaptation: "Rules and identities re-authored in server/src/services/mining/lowsecResourcePolicy.js; no client dungeon is repurposed.",
        builder: "tools/build-lowsec-moon-ore-pack.js",
        typeNamesResolved: missing.length === 0,
      },
      payloadSha256: sha256Canonical(payload),
    },
    payload,
  };
}

function main(argv) {
  const versionIndex = argv.indexOf("--version");
  const outIndex = argv.indexOf("--out");
  const version = versionIndex >= 0 ? argv[versionIndex + 1] : "1.0.0";
  const pack = buildPack({ version });
  const out = outIndex >= 0 ? argv[outIndex + 1] : path.join(__dirname, `../content-packs/${PACK_ID.replace(/\./g, "-")}-${version}.json`);
  fs.writeFileSync(out, `${JSON.stringify(pack, null, 1)}\n`);
  console.log(JSON.stringify({ out, templates: pack.manifest.counts.dungeonTemplates, payloadSha256: pack.manifest.payloadSha256,
    typeNamesResolved: pack.manifest.provenance.typeNamesResolved }));
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { buildPack, PACK_ID };
