"use strict";

// Keep node:sqlite source reads in a separate process from the native game's
// SQLite binding. Only a copied source and a sibling JSON output are accepted.
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const crypto = require("node:crypto"), { DatabaseSync } = require("node:sqlite");
const [copiedSnapshot, output] = process.argv.slice(2);
assert.ok(copiedSnapshot && output, "usage: export-economy.js <copied-snapshot.sqlite> <output.json>");
const input = fs.realpathSync(copiedSnapshot);
assert.equal(path.dirname(input), fs.realpathSync(path.dirname(output)));
async function digest(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
(async () => {
  const before = await digest(input), table = {};
  const readonly = new DatabaseSync(input, { readOnly: true });
  readonly.exec("PRAGMA query_only = ON; PRAGMA mmap_size = 0;");
  for (const row of readonly.prepare("SELECT key,json FROM npcRuntimeState WHERE key >= 'livingEconomy' AND key < 'livingEconomz' ORDER BY length(key),key").all()) {
    const keys = row.key.replaceAll("\x1f", "/").split("/").filter(Boolean);
    let parent = table;
    for (const key of keys.slice(0, -1)) parent = parent[key] ||= {};
    parent[keys.at(-1)] = JSON.parse(row.json);
  }
  readonly.close();
  assert.ok(table.livingEconomyStorageV2, "the copied source has a native V2 manifest");
  const after = await digest(input);
  assert.equal(after, before, "source read leaves the copied database unchanged");
  fs.writeFileSync(output, JSON.stringify({ copiedSnapshot: input, beforeSHA: before, afterSHA: after, table }));
  console.log(JSON.stringify({ output, copiedSnapshot: input, beforeSHA: before, afterSHA: after, bytes: fs.statSync(output).size }));
})().catch(error => { console.error(error); process.exitCode = 1; });
