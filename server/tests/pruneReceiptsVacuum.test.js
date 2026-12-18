"use strict";

// #58: `tools/Maintenance/prune-xeve-receipts.js --vacuum` against a real SQLite file. It shipped with two defects
// that no in-memory test could see: the vacuum was gated on the SAME run having pruned something (so the documented
// "prune, then --vacuum" sequence did nothing), and a plain VACUUM in WAL mode never shrank the file below its
// high-water mark (only journal_mode = delete around the rewrite releases the tail).
//
// Honest note on defect 2: on the SQLite bundled with better-sqlite3 a plain VACUUM of a small, otherwise idle scratch file
// ALSO shrinks it (the closing checkpoint truncates), so removing `journal_mode = delete` does not turn the shrink assertion
// red here; the defect needed the real world's conditions (a 1.1 GB file other processes had open). What this test pins is the
// observable contract of the tool: the file really shrinks, it is back in WAL mode afterwards (mutation-checked: dropping the
// `journal_mode = WAL` line fails it), the rows are intact, and `--vacuum` works on its own.
//
// The database here is a scratch file this test creates and deletes: a table of 4 KB rows grown and then mostly
// deleted. It is never a world or market database, and the vacuum mode opens no GameStore, so no store is touched.
// A few MB and about a second; skipped where better-sqlite3 cannot load.

const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let Database = null;
let loadProblem = "";
try { Database = require("better-sqlite3"); } catch (error) { loadProblem = `better-sqlite3 not available: ${error.message}`; }
const skip = Database ? false : loadProblem;

const SCRIPT = path.join(__dirname, "..", "..", "tools", "Maintenance", "prune-xeve-receipts.js");
const ROWS = 6000;
const KEPT = 600;

// <root>/data is the "data dir" the tool is pointed at; the database sits beside it, as the tool expects.
function scratchStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-prune-vacuum-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir);
  const databasePath = path.join(root, "gamestore.sqlite");
  const handle = new Database(databasePath);
  handle.pragma("journal_mode = WAL");
  handle.exec("CREATE TABLE receipts (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  const insert = handle.prepare("INSERT INTO receipts (id, body) VALUES (?, ?)");
  const filler = "x".repeat(4000);
  handle.transaction(() => { for (let id = 1; id <= ROWS; id += 1) insert.run(id, `${id}:${filler}`); })();
  handle.pragma("wal_checkpoint(TRUNCATE)");
  handle.prepare("DELETE FROM receipts WHERE id > ?").run(KEPT);
  handle.pragma("wal_checkpoint(TRUNCATE)");
  handle.close();
  return { root, dataDir, databasePath, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function runTool(args, dataDir) {
  return cp.spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8", timeout: 60_000,
    env: { ...process.env, EVEJS_GAMESTORE_DATA_DIR: dataDir },
  });
}

test("--vacuum on its own shrinks a WAL database file below its high-water mark and leaves it in WAL mode", { skip }, () => {
  const store = scratchStore();
  try {
    const grown = fs.statSync(store.databasePath).size;
    assert.ok(grown > 20_000_000, `the scratch file grew (${grown} bytes)`);
    // Plain deletes (what the prune does) do not give the pages back: the file stays at its high-water mark.
    const check = new Database(store.databasePath, { readonly: true });
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM receipts").get().n, KEPT);
    check.close();

    const run = runTool(["--vacuum"], store.dataDir);
    assert.equal(run.status, 0, `exit ${run.status}\n${run.stdout}\n${run.stderr}`);
    // Defect 1: nothing was pruned in this run, and the vacuum still did its work.
    assert.match(run.stdout, /Vacuuming; this rewrites the whole database\./);
    assert.doesNotMatch(run.stdout, /Pruned|Would prune/, "a vacuum run prunes nothing");

    // Defect 2: the file on disk really shrank (a plain VACUUM in WAL mode leaves it where it was).
    const shrunk = fs.statSync(store.databasePath).size;
    assert.ok(shrunk < grown / 4, `file ${grown} -> ${shrunk} bytes: the tail was not released`);
    assert.match(run.stdout, /Database file .* -> .*\./);

    // The rewrite goes back to WAL, and the rows are intact.
    const after = new Database(store.databasePath);
    assert.equal(String(after.pragma("journal_mode", { simple: true })).toLowerCase(), "wal");
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM receipts").get().n, KEPT);
    assert.equal(after.prepare("SELECT body FROM receipts WHERE id = 1").get().body.startsWith("1:xxxx"), true);
    after.close();
  } finally {
    store.cleanup();
  }
});

test("--vacuum is a pass of its own: it refuses --dry-run and a policy override, and changes nothing", { skip }, () => {
  const store = scratchStore();
  try {
    const before = fs.statSync(store.databasePath).size;
    for (const [args, pattern] of [[["--vacuum", "--dry-run"], /cannot be combined with --dry-run/],
      [["--vacuum", "--max-rows", "10"], /prunes nothing, so a policy override does nothing/]]) {
      const run = runTool(args, store.dataDir);
      assert.equal(run.status, 1, `${args.join(" ")}: exit ${run.status}`);
      assert.match(run.stderr, pattern);
    }
    assert.equal(fs.statSync(store.databasePath).size, before, "a refused run leaves the file alone");
  } finally {
    store.cleanup();
  }
});
