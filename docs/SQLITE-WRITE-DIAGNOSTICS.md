# Finding the write that blocks saving

The server records slow SQLite transactions so a lease-loss crash can be traced
back to the operation that was running. This records evidence; it does not change
lease deadlines, lock waits, transaction boundaries or ownership checks.

Capture is on by default for the world, wallet, scheduler and maintenance process
roles. It starts when each writable gameStore connection initializes. Restart
the server after installing this change. Standalone tools and read-only
connections do not start observers by default.

`EVEJS_SQLITE_WRITE_DIAGNOSTICS=0` disables capture. Set it to `1` to enable capture
for a standalone reproduction. These variables must be set before starting Node.

## What to keep after another crash

Keep the server log, Node crash report, and the directory named by appending
`.diagnostics` to the **actual SQLite database filename**. For example,
`gamestore.sqlite.diagnostics` sits beside `gamestore.sqlite`. This makes capture
follow a custom or isolated database rather than mixing it with another world's
logs. Copy the entire diagnostics directory, including `.1` files.

Files are named by process ID, thread ID, connection startup timestamp and stream:

- `active.jsonl` contains observations from a separate thread. It observes a
  transaction even while the connection's thread is blocked. A transaction is
  reported after 250 ms, then at most every five seconds while it continues.
- `completed.jsonl` records transactions taking at least 250 ms and failed
  transactions, each with `savePhases` (diff, journal INSERT, commit and
  worker-wait milliseconds). Table saves of 250 ms or more add a `slow-save`
  record with the same phases. The connection queues them to the observer, which writes them
  off the connection thread. A stuck diagnostic write cannot delay delivery of
  a SQLite error to the lease keeper. Abrupt exit may lose queued records.
- Each stream rotates at 1 MiB and retains one `.1` backup. Old connection files
  remain across restarts for investigation. Archive or remove old captures when
  no longer needed; the limit is per connection, not per directory.

Records contain the database, process and thread, operation, table where known,
row counts where available, owner role and epoch, and lease time remaining.
Completed records also include the caller stack. Row contents, SQL parameters,
owner instance IDs and error messages are excluded.

## Reading the evidence

Match records by database path and overlapping wall-clock timestamps. Within a
connection, `sequence` identifies one outer transaction. Do not match sequence
numbers across connections.

- `waiting` means `BEGIN IMMEDIATE` has not returned. This is a waiter, not proof
  of the culprit. `waitMs` measures time before entry into the transaction body.
- `holding` means the body is running after `BEGIN IMMEDIATE` acquired the write
  lock. Look for overlapping records in another connection with this phase.
- `finishing` means the body has ended and SQLite is committing or rolling back.
  This can include checkpoint work. `heldMs` measures time since transaction
  entry, **not** the exact internal instant SQLite releases its lock.
- `commitMs` measures the finishing interval, including rollback on failure.
  It is not a separate measurement of checkpoint duration.
- Nested work keeps the outer transaction's timing and names the inner operation
  in `currentOperation`. For example, a publication can hold the lock while a
  nested `replaceAll` serializes a specific table.

An `active` record is an observation at `observedAt`, not a claim that the process
is still alive. A killed process may have no corresponding completion record.
Elapsed timings use a monotonic clock; `leaseRemainingMs` uses the wall clock,
as the leases themselves do. The last supplied fence may lag a lease renewed by
another connection, so that field alone does not establish lease loss.

An overlapping `holding` record identifies instrumented work to reproduce. If
there is only a waiter, investigate an external database connection, startup
SQL, or machine-wide scheduling and I/O stalls. Direct SQL outside gameStore's
transaction helpers is not covered. The observer also needs CPU time; it cannot
guarantee a capture during a whole-machine freeze or power loss.

## Operating cost and failure behavior

Each instrumented connection adds one unreferenced observer thread polling shared
memory every 250 ms. Short successful transactions update shared memory but do
not write diagnostic logs. The observer does not open SQLite. It records process
RSS and system free memory with slow observations to help assess memory pressure.

At most 64 completion records per connection may await acknowledgement. Further
records are dropped while the observer is behind. The next accepted record's
`droppedRecords` counts that loss; normal close writes a separate `dropped` record
if there is no next accepted record. A crash can lose that count too. Active
observations also pause while this observer is blocked on file I/O.

Capture errors produce one warning per writer or observer and do not change the
database operation's result. `SQLiteDiagnostics` warnings mean the evidence may
be missing. Closing the connection asks its observer to drain queued records,
with a one-second grace period before termination is requested. It never waits
for a diagnostic disk write on the connection thread. Forced exit can lose logs.

## A stop that could not save a table

When the server stops it saves every table that still has unsaved changes or a
save in progress. A save can fail at that moment for the same reason it failed
while running: the database is locked or the disk is too slow. Each table used
to get exactly one attempt. Now a failed table is retried.

**What a stop does with a failed save.** Only a storage failure is retried: a
save that met "database is locked" (in the save thread or on the main
connection), one whose wait for the save thread timed out, or one still pending
(`FLUSH_PENDING`). Retries come after 250 ms, 500 ms, 1 s, 2 s, 4 s, and no new
attempt starts once 8 s have passed, not even for the other tables of the round
in progress. Every round writes one warning:

```
shutdown flush retry 2 — 1 table(s) still NOT committed: npcRuntimeState (FLUSH_ERROR); 6s of 8s left
```

The 8 s is set by the launcher, not by the database. The Linux launcher gives a
stopping server 30 s and then kills it, and closing the save thread can take up
to 20 s of that. Against a held lock one attempt can block about 10 s on its own
(5 s re-checking the owner row, 5 s waiting for the save thread), so a stop with
locked tables can still run past 30 s and be killed: with three unsaved tables
the first attempt at each already takes 30 s. That is why the record for the
next start (below) is written at the **first failed save**, before the other
tables are attempted and before any retry.

A `FLUSH_ERROR` that is not a storage failure (a code error, a row the database
refuses) fails the same way every time and is not retried; the stop reports it at
once. A table that is deliberately not saved is not retried either, because
waiting changes nothing: one a service has quarantined (`FLUSH_SUSPENDED`) or is holding
(`TABLE_FLUSH_HELD`), one whose save condition was rejected
(`FLUSH_PREREQUISITE_*`), and any table once another process has taken over the
role this server holds. They are still named as not committed.

**What the log says.** After any failure the stop states the result per table,
as a normal line if everything was saved in the end and as an error otherwise:

```
shutdown flush result — committed: items, characters; NOT committed: npcRuntimeState (FLUSH_ERROR)
shutdown NOT clean — 1 table(s) NOT committed: npcRuntimeState (FLUSH_ERROR). Their changes since their last successful save are not confirmed committed and may be lost; the next boot reports this.
```

The last line is the verdict. It is taken after the save thread has closed, from
the list the store keeps of tables that are still unsaved or still waiting for an
acknowledgement, so it also catches a table the flush itself did not report
(`SAVE_NOT_ACKNOWLEDGED`, `DIRTY_AFTER_SHUTDOWN_FLUSH`). With that line the
process exits with code 1, never 0. "NOT committed" is conservative: a save that
was still in progress may have landed, but nothing confirmed it.

**What the next start says.** At the first failed save of a stop, it writes
`unclean-shutdown.<role>.json` beside `gamestore.sqlite` (a file, because the
locked database is usually the cause), before the next table is attempted and
before any retry, and rewrites it at each further failed save. If
everything commits in the end the file is removed again and the log says
`...the unclean-stop marker was withdrawn`; if not, the final verdict replaces
it. If the process is killed mid-retry, the early file stays. The next start of
that role reports it once as an error and renames the file to
`unclean-shutdown.<role>.reported.json`:

```
previous stop at 2026-11-14T03:05:09.000Z was NOT clean: 1 table(s) were NOT committed: npcRuntimeState (FLUSH_ERROR). Their changes since their last successful save were not confirmed committed and may be lost.
```

A stop killed mid-retry adds `(it ended while its failed saves were still being
retried)` after "NOT clean". A retry may have landed before the kill, so this
means "not confirmed", not "certainly lost". A stop killed before it had even
attempted every unsaved table also ends the line with those tables, about which
nothing is known either way:

```
... and may be lost. 2 other table(s) had not been attempted yet: items, characters.
```

The world as saved is still consistent table by table; what is missing is the
last changes to the named tables. Look in the log before the stop for
`sync flush FAILED` lines and the slow-write records described above to find
what held the lock.

**A healthy stop is unchanged.** With no failed save there is no retry, no wait,
no extra line and no file. `EVEJS_SHUTDOWN_FLUSH_RETRY_MS` sets the retry budget in
milliseconds (default 8000); `0` restores the single attempt, and the result
lines, exit code and next-start report stay.

Implementation: `server/src/gameStore/shutdownCommit.js` (retry, wording,
marker) and `flushAllSync` / `shutdown` in `server/src/gameStore/index.js`.
Tests: `server/tests/shutdownCommit.test.js` and the four
`server/tests/b23Shutdown*.test.js` files. The retry file holds a real write
lock from another process for 12 s, so it runs with the restart files.

## Background WAL checkpoints

Since b29 only the world process runs a checkpoint worker for the world file
(wallet and scheduler helpers used to start their own, so three threads folded
the same file about every 10 seconds). The helpers' connections and the
persistence worker's own keep SQLite's automatic checkpoint as a safety net at
30,000 pages, just above the world worker's threshold, so it normally never
fires. If the world worker fails, the main connection returns to 10,000 pages
and the persistence worker's stays at 30,000 (a journal of about 120 MB at
most before SQLite folds it). Automatic checkpoints remain
enabled during startup, then switch off only after that worker reports ready.
If startup fails or the worker exits unexpectedly, the owner restores the
10,000-page automatic threshold and reports a `SQLiteCheckpoint` warning.
Read-only connections never start a checkpointer. Standalone tools retain the
automatic policy unless explicitly enabled.

The worker checks SQLite's logical WAL counters once per second. It runs a
PASSIVE checkpoint after 25,000 pending pages (about 100 MB), or after 90
seconds if there is pending work (b29; was 10,000 pages or 30 seconds). PASSIVE allows active readers and writers to prevent completion;
it retries later rather than forcing them out. The 64 MiB journal size setting
limits retained size after recycling, not growth while a reader pins the WAL.
Each enabled connection adds a worker with SQLite's small default page cache.

`EVEJS_SQLITE_BACKGROUND_CHECKPOINT=0` restores the previous automatic policy on
the next launch. `1` also enables the worker in standalone tools. The worker
does not change synchronous=NORMAL, transaction boundaries, owner leases or
row data. NORMAL already permits loss of recent commits after a power failure;
background checkpointing changes when those commits are synced. With the
90-second window a power loss or OS crash can lose up to about 90 seconds of
the newest saves (was 10-30 seconds); it never corrupts the world, and a killed
server process loses nothing.

Page caches (b29): `cache_size` is 64 MB on the main connection and 32 MB on
the persistence worker's (was 200 MB on each, two private caches of one file;
the memory-mapped window still serves hot reads).
`EVEJS_SQLITE_CACHE_SIZE` and `EVEJS_SQLITE_WORKER_CACHE_SIZE` take a raw
`cache_size` value (negative is KiB) and restore any size; `-200000` is the old
one. Normal process
restarts retain the WAL and recover committed transactions.

Storage-footprint telemetry includes `checkpoint.mode` and `lastCheckpoint`,
with elapsed time and SQLite's log/checkpointed frame counts. Checkpoints over
one second also write a bounded `checkpoints.jsonl` stream beside the transaction
diagnostics, unless diagnostic capture is disabled. This distinguishes actual
checkpoint time from the broader transaction-completion measurement.

Each checkpointer also keeps cumulative `counters`: `role`, `pid`, `checkpoints`,
`framesCopied`, `busyCheckpoints` (SQLite reported the checkpoint as blocked),
`lockBusy` (skipped on `SQLITE_BUSY`), `elapsedMs` and `maximumElapsedMs`. The
storage-footprint telemetry carries the owner process's copy as
`checkpoint.counters`. Every process, the wallet and scheduler helpers included,
also appends an `"event": "counters"` record to its `checkpoints.jsonl` once a
minute and once at a clean close; `EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS` sets the
period and `0` turns the record off. Comparing the roles' `framesCopied` shows how
much of the checkpoint writing each helper process does.

A disposable F: replay of 12,000 transactions measured a maximum completion of
159.43 ms with automatic checkpoints and 0.61 ms with the worker. The worker
spent 152 ms checkpointing while the writer continued. This addresses the
reproduced checkpoint pause, not proof that every observed 8–22 second storage
stall is gone. Confirm on the restarted server and retain both diagnostic
streams if stalls recur. SQLite describes the same strategy in its
[WAL performance guidance](https://www.sqlite.org/wal.html#performance_considerations).

Tests cover worker progress while the owner event loop is blocked, reader
contention, integrity, writable/read-only startup, and automatic fallback:

```bash
node --test server/tests/sqliteCheckpoint.test.js
```

## A slow flush is usually a lock wait, not serialization

On 2026-09-19 a world tick stalled 6,224 ms, 5,516 ms of it inside a single
`gameStore.flushTableSync:xEveRuntime`. The obvious reading — that re-serializing
a 20,000-row table is expensive — is wrong, and it is worth not re-deriving.

That flush ran from roughly 15:28:04.4 to 15:28:09.9. The `checkpoints.jsonl`
record covers 15:27:35.424 plus 64,166 ms, so the flush sat entirely inside the
checkpoint window and ended alongside `database is locked` from every other
subsystem. It was waiting for the write lock. The same checkpointer had done
8,672 pages in 4,207 ms half an hour earlier and managed only 3,036 pages in
64,166 ms here, which is a storage stall rather than work.

Measured cost of the serialization itself, on a scratch store seeded through the
real X-Eve state store:

| Receipts in `xEveRuntime` | Ordinary commit | Forced full re-serialization |
|---|---|---|
| 1,000 | 0.9 ms | 2.2 ms |
| 5,000 | 0.9 ms | 11.7 ms |
| 10,000 | 0.5 ms | 21.7 ms |
| 20,000 | 0.6 ms | 34.2 ms |

An ordinary ledger commit — one receipt row plus `/meta` — already takes
`flushSqliteTable`'s incremental path, and its cost is flat in table size.
Nothing sets a transient path on `xEveRuntime`; only `items` does. `markRowDirty`
routes both `/meta` and `/receiptsByOperationID/<id>` to `dirtyRowKeys` rather
than `fullDirty`, so the fast-path gate is never closed. Even the full path, which
the ledger does not take, costs 34 ms at the 20,000-row receipt ceiling — two
orders of magnitude short of 5,516 ms.

Moving X-Eve's synchronous commits off the tick thread would therefore not have
prevented this stall. It would have moved the wait somewhere less visible while
giving up the ledger's synchronous durability on commit. Treat a multi-second
`flushTableSync` as evidence about the lock, and check `checkpoints.jsonl` for an
overlapping entry before optimizing the serializer.

To re-measure, seed receipts through `xEveState.createStateStore()` on top of
`server/tests/helpers/isolatedGameStore`, then read `database._flushStatsForTests`
across a `flushDurably()` to see which path the commit took.

## Continuous CPU profiling can look like a server leak

Do not leave `--cpu-prof` in a launcher's `NODE_OPTIONS` for normal play. It
retains samples until shutdown and instruments child processes and worker
isolates too. A 120-second idle reproduction with six workers showed growing
RSS with profiling enabled and stable RSS without it, while JS heap remained
nearly flat. This explains a source of native-memory growth, not every possible
server leak. Keep CPU captures short and remove the flag afterward.

Check the environment of the server process (your start script or service unit) as well as the process
command line. Inherited `NODE_OPTIONS` does not appear in that command line.
After removing the temporary setting, restart through the normal launcher and
compare at least 90 minutes with the passive memory recorder, including the
same post-warmup window and similar population. Keep the recorder output and
diagnostic directory if another restart occurs. This change does not repair
storage stalls inside SQLite commit or weaken ownership fencing.

The regression test deliberately blocks a real nested gameStore write, makes a
second process's renewal fail, then kills the holder. It checks that the saved
evidence names the waiting renewal, holding process, nested table and row count.
It also checks rollback, quiet short writes, capture failure, rotation, bounded
completion buffering, and observation during an injected finishing delay. A
slow file-write regression verifies that the connection thread returns the
original transaction failure without performing diagnostic file I/O:

```bash
node --test server/tests/sqliteWriteDiagnostics.test.js
```
