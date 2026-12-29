"use strict";

// The small folder of luBigWorldLocks.test.js: what is in it, and which checks of the machine are modelled. Run as a
// program (<folder> <lock times>) it is the migrate command that the system kills in the middle of its first read.
const fs = require("node:fs");
const path = require("node:path");

const WORLD = "_local/gameStore/gamestore.sqlite";
const MARKET = "externalservices/market-server/data/generated/market.sqlite";

function inventoryOf(root) {
  const entries = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), rel = path.relative(root, file).split(path.sep).join("/");
      if (rel === "_backup" || /-(?:wal|shm|journal)$/.test(rel)) continue;
      if (entry.isDirectory()) { walk(file); continue; }
      const store = rel === WORLD || rel === MARKET;
      entries.push({ path: rel, absPath: file, type: "file", linkTarget: null, size: fs.statSync(file).size,
        category: rel === WORLD ? "world" : rel === MARKET ? "market" : "settings",
        sqlite: store ? "main" : null, sqliteMain: null, copyMethod: store ? "vacuum-into" : "copy" });
    }
  })(root);
  const bytes = entries.reduce((sum, row) => sum + row.size, 0);
  return { installRoot: root, entries, excluded: [], warnings: [], preservationIssues: [], dataRootOverride: {},
    reference: { entries: [], tables: 0, fingerprint: null }, worldDatabase: WORLD, marketDatabase: MARKET,
    totals: { files: entries.length, links: 0, bytes, sqliteBytes: bytes, estimateBytes: bytes, neededBytes: bytes * 2 } };
}
const DEPS = Object.freeze({
  inventory: { buildInventory: inventoryOf,
    detectInstallShape: () => ({ shape: "full-tree", adapter: "full-tree", isGit: false, backupAllowed: true, updateAllowed: true }),
    checkServersStopped: async () => ({ ok: true, ports: [], leases: [], refusals: [] }),
    checkDiskSpace: () => ({ ok: true, backup: { freeBytes: 1e12 }, install: { freeBytes: 1e12 }, sameDrive: true, refusals: [] }) },
  checkWriterBaseline: () => ({ ok: true, protocol: 1 }), checkWorldWriterBaseline: () => ({ ok: true, protocol: 1 }),
});

module.exports = { DEPS, MARKET, WORLD };

if (require.main === module) {
  const [root, times] = process.argv.slice(2);
  const audit = require("../../../tools/lu-update/continuityAudit");
  const real = audit.captureDatabase;
  audit.captureDatabase = (target, options) => {
    let call = 0;
    return real(target, { ...options, onRead(rows) { options.onRead?.(rows); if ((call += 1) === 4) process.kill(process.pid, "SIGKILL"); } });
  };
  require("../../../tools/lu-update/update").migrateSavedWorld(root, { codeRoot: path.resolve(__dirname, "../../.."), yes: true, deps: DEPS,
    lockTimes: JSON.parse(times) }).then(() => process.exit(9));
}
