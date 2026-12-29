// Repair the persisted living-economy source journal after a suite run left it invalid.
//
// Running the WHOLE verify suite with a live market daemon attached breaks six scripts with:
//
//   Error: Living Economy source journal is invalid at /createdAtMs:
//          a non-empty journal requires a positive source epoch
//
// With a reachable market the living-economy runtime stops no-opping and places real procurement
// orders, and one of them appends a `procurement_order_placed` event to the persisted
// `npcRuntimeState./livingEconomy` document while its `createdAtMs` is still 0 -
// `buildDefaultState()`'s value. `validateSourceJournal` rejects exactly that pair, and because
// the X-Eve kernel is always on, `readState` runs strict and
// throws rather than rebuilding.
//
// It PERSISTS: stopping the daemon does not fix it. This resets the journal fields to
// buildDefaultState()'s values and clears the journal table, which is the state a freshly
// generated database is in. Nothing else in the document is touched.
//
// Not a port defect - none of this code was modified by the port. See PORT-NOTES.md,
// "Do not attach a live market daemon to the whole suite".
//
//   node reset-living-economy-journal.js [--check]
const path = require('path');

const PORT = path.resolve(__dirname, '../..');
const DB = path.join(PORT, '_local/gameStore/gamestore.sqlite');
const check = process.argv.includes('--check');

let Database;
try {
  Database = require(path.join(PORT, 'server/node_modules/better-sqlite3'));
} catch (error) {
  console.error('better-sqlite3 is not installed - run `npm --prefix server ci` first.');
  process.exit(2);
}

const db = new Database(DB, { readonly: check });
if (!check) require('../../server/src/_secondary/luWorldLevelGate').assertWorldLevelBeforeUpgrade(db);
const row = db.prepare("SELECT json FROM npcRuntimeState WHERE key='livingEconomy'").get();
if (!row) {
  console.log('no npcRuntimeState./livingEconomy document - nothing to repair');
  process.exit(0);
}

const state = JSON.parse(row.json);
const events = Array.isArray(state.events) ? state.events.length : 0;
const epoch = Number(state.createdAtMs) || 0;
// The exact condition validateSourceJournal() rejects.
const invalid = events > 0 && !(Number.isSafeInteger(epoch) && epoch > 0);
const journalRows = db.prepare('SELECT COUNT(*) AS n FROM livingEconomyEventJournal').get().n;

console.log(`createdAtMs=${epoch}  events=${events}  nextEventNumber=${state.nextEventNumber}` +
  `  livingEconomyEventJournal rows=${journalRows}`);

if (!invalid) {
  console.log(journalRows > 0
    ? 'document is valid; journal rows are residue but harmless'
    : 'document is valid - nothing to repair');
  process.exit(0);
}
if (check) {
  console.log('INVALID - re-run without --check to reset it');
  process.exit(1);
}

state.createdAtMs = 0;
state.events = [];
state.nextEventNumber = 1;
db.prepare("UPDATE npcRuntimeState SET json=? WHERE key='livingEconomy'")
  .run(JSON.stringify(state));
const cleared = db.prepare('DELETE FROM livingEconomyEventJournal').run().changes;
db.close();
console.log(`reset to createdAtMs=0 events=0 nextEventNumber=1; cleared ${cleared} journal row(s)`);
