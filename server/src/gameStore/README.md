# gameStore (gameStore) — runtime data layer

In-memory cached data layer with two on-disk backends. Every consumer uses the
same synchronous API — `read(table, path)`, `write(table, path, value)`,
`remove(table, path)` — and reads are served from an in-memory cache, so call
sites never change regardless of backend.

## The three kinds of data

| Kind | Examples | Backend | Regenerable? |
|------|----------|---------|--------------|
| **SDE-generated** | celestials, typeDogma, itemTypes, stations | JSON → in-memory | Yes — `tools/DatabaseCreator` |
| **Static-sourced** | npcProfiles, expertSystems, newEdenStore | JSON → in-memory | No (hand-curated, in git) |
| **Runtime** | characters, items, skills, mail, market escrow, … | **SQLite** | No (live world state) |

SDE and static tables stay as JSON loaded into memory (they must be instant and
read-only). All **runtime** tables persist to SQLite.

## SQLite backend

Schema v35 stores runtime state in typed SQLite tables. The logical names in
the `SQLITE_TABLES` set, such as `items` and `characters`, are compatibility views
that project `(key, json)` for the JavaScript cache and read-only tools. The
GameStore adapter writes those views through their insert and delete triggers.
Flushes diff the cache against a per-row baseline and apply changes in a
transaction. The field mappings are in the [shared schema map](../../../doc/SHARED_GAME_SCHEMA.md).

### Flat vs nested ("wrapper") tables

Most tables are **flat** — each top-level key is an entity (`characters[id]`),
so it's already one row per entity. A few tables nest their entities one level
under a named group (`notifications.boxes[characterID]`,
`wormholeRuntimeState.pairsByID[pairID]`). Storing the whole group as one row
would mean a change to one entity rewrites the entire group blob.

The `ROW_GROUPS` map in `sqliteStore.js` opts a table in to **per-entity rows**
for those groups: each entity becomes its own row (`group<US>entityID`, plus a
small skeleton row so an empty group still round-trips). A single change then
upserts a single small row. To add a table, list its group key(s):

```js
const ROW_GROUPS = {
  notifications: ["boxes"],
  wormholeRuntimeState: ["pairsByID", "staticSlotsByKey", "polarizationByCharacter"],
};
```

Loading reassembles the nested object. When converting a legacy SQLite save,
the manual converter expands whole-group blobs and gives per-entity rows precedence.

### First load / auto-seed

The first time a runtime table is read, if a legacy `data.json` with content
exists it is imported once and recorded in a `_migrations` marker table, so a
later delete is never resurrected from the stale JSON. After that, SQLite is
authoritative and the `data.json` is ignored.

Chat runtime tables (`chatState`, `chatStaticContracts`, `chatBacklog`) also
seed once from the older `_secondary/data/chat` sidecars when their SQLite
tables are empty. Those sidecars are legacy import sources only; runtime writes
go to `gamestore.sqlite`.

### Fresh / containerized first run

Setup and server startup initialize the shared schema for a new installation.
The owning processes then seed starter rows on first load.

## Where the database file lives

`<DATA_DIR>/../gamestore.sqlite`, where `DATA_DIR` is resolved as:

1. `$EVEJS_GAMESTORE_DATA_DIR` if set, else
2. `_local/gameStore/data`, including on a fresh clone.

Use a runtime directory outside `server/src/gameStore`. If you have a legacy
save in the source tree, move the database and its sidecars together before
running startup or conversion.

The `.sqlite` file (and its `-wal`/`-shm` sidecars) is gitignored. For Docker,
set `EVEJS_GAMESTORE_DATA_DIR` to a path on a mounted volume so runtime state
persists across containers.

## Converting an existing SQLite save

Server startup stops on a legacy SQLite save and prints the manual
`db:migrate-shared` command and the paths to back up and install. See the
[upgrade instructions](../../../doc/UPDATING.md#upgrade-an-existing-sqlite-save).

## Importing per-table runtime JSON

If you have an older runtime JSON backup or want to replace selected runtime
tables from JSON, use the offline import command. The target server must be stopped.

```bash
cd server
npm run db:migrate                 # replace all runtime tables from data.json
node src/gameStore/migrateJsonToSqlite.js accounts mail   # specific tables
node src/gameStore/migrateJsonToSqlite.js --help
```

It reads each `<DATA_DIR>/<table>/data.json` and replaces the selected tables in
SQLite. A new target uses the shared schema. Back up an existing target first
because the command replaces its live rows with the contents of those files.

## Upgrading a pre-rename install

Older installations used `_local/newDatabase` and `newdatabase.sqlite`.
This command updates that layout. Stop the server before running it.

```bash
cd server
npm run db:migrate-legacy
```

It moves `_local/newDatabase` to `_local/gameStore` when the destination is absent
and renames the database and its sidecars together. If both file families are
present, it stops so both saves can be backed up separately. Use
`db:migrate-shared` to convert a legacy SQLite schema.

## Inspecting / querying

The file is plain SQLite — open it in DB Browser for SQLite, DBeaver, or the
`sqlite3` CLI while the server runs (WAL allows concurrent readers). Use the
typed tables directly or query the JSON projected by the compatibility views:

```sql
SELECT key, json_extract(json, '$.characterName') AS name
FROM   characters
WHERE  json_extract(json, '$.corporationID') = 98000000;
```
