"use strict";

// A separate, read-only process proves that the split rows reached SQLite.
// A saved actor or flight is its main row plus, since LU storage schema 5 (L11 step 2c, d5cdf514b),
// a cold sibling row; since schema 6 (L11 lever A, e29e6509b) an actor row may carry a marker in
// place of the currentSystemID it shares with its flight. The records are rebuilt with the store's
// own codec (gameStore/splitStorage.js rowCodec) and the product's collection specs (argv[3], from
// livingUniverseState), so a new cold or mirrored field cannot make this reader drift. Every field is
// compared; the digest is key-order free because a rebuilt record lists its cold fields last.
const { DatabaseSync } = require("node:sqlite");
const { createHash } = require("node:crypto");
const { rowCodec } = require("../../src/gameStore/splitStorage");
const { canonicalJson } = require("./canonicalJson");
const specs = JSON.parse(process.argv[3]);
const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  const meta = JSON.parse(db.prepare("SELECT json FROM npcRuntimeState WHERE key=?")
    .get("livingUniverseMetaV2").json);
  const rows = rowPath => {
    const group = rowPath.replace(/^\//, ""), out = {};
    for (const row of db.prepare("SELECT key, json FROM npcRuntimeState WHERE key LIKE ?").all(group + "\u001f%")) {
      out[row.key.slice(group.length + 1)] = JSON.parse(row.json);
    }
    return out;
  };
  const load = spec => {
    const main = rows(spec.path), cold = spec.coldPath ? rows(spec.coldPath) : {}, out = {};
    for (const [id, row] of Object.entries(main)) {
      if (row.coldRev !== undefined && cold[id]?.coldRev !== row.coldRev) {
        throw Error(`${spec.stateKey} ${id}: cold row missing or at another revision`);
      }
      out[id] = rowCodec.mergeColdRecord(row, cold[id]);
    }
    return out;
  };
  // Every collection is loaded before any mirrored field is put back from its source collection.
  const sources = {};
  for (const spec of specs) sources[spec.stateKey] = load(spec);
  for (const spec of specs) sources[spec.stateKey] = rowCodec.mirrorRestoreCollection(spec, sources[spec.stateKey], sources);
  const digest = collection => {
    const hash = createHash("sha256");
    for (const id of Object.keys(collection).sort()) hash.update(canonicalJson(collection[id]) + "\n");
    return { count: Object.keys(collection).length, sha256: hash.digest("hex") };
  };
  console.log(JSON.stringify({ version: meta.shuttleHaulersVersion || 0,
    actors: digest(sources.actors), flights: digest(sources.flights) }));
} finally {
  db.close();
}
