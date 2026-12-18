# Recording a real fight

These switches record where the main server thread spends time during ship
destruction. Both default **off**. They change no combat rule, timer, work
budget, save fence, bounty, loot roll or recovery result. They take effect at
server startup; enabling them in a terminal cannot change an already running
server. No database migration or new dependency is needed.

## Turn it on in the Linux launcher

After the diagnostic build has been installed in the owner's chosen game
folder, close clients and stop the game server with **[2] Start/stop Game** in
that folder's launcher. Quit that launcher with **[Q]**. In a terminal, from
the same game folder, run:

```bash
EVEJS_KILL_PROFILE=1 EVEJS_STALL_CPU_PROFILE=1 bash ./evejs-linux-launcher.sh
```

Let the launcher start its normal Market → Game → Client sequence. Before
fighting, check `_local/logs/server.log` for this startup line:

```text
[KillProfile] enabled recorder=true stallCpu=true directory=...
```

Use `EVEJS_KILL_PROFILE=1` alone for timings without CPU sampling. Use
`EVEJS_STALL_CPU_PROFILE=1` alone for stall sampling without kill JSON lines.
The launcher's `.evejs-linux.conf` is a sourced shell configuration; exported
variables set there also reach the server runner, for example
`export EVEJS_KILL_PROFILE=1`. Remove those exports after the experiment.
No LU gameplay setting or source edit is required.

The Linux launcher's `write_server_runner` invokes Node in a child shell
without clearing the environment. Its default Konsole path uses a separate
terminal process. A custom terminal command or a terminal server that replaces
the environment must preserve the two variables; the startup line above is
the confirmation. A restart from an old launcher retains that launcher's old
environment.

## Turn it off

Close clients, use **[2]** to stop the game server cleanly and **[Q]** to quit
the diagnostic launcher. Remove any diagnostic exports added to
`.evejs-linux.conf`, then start the normal launcher, or explicitly run:

```bash
EVEJS_KILL_PROFILE=0 EVEJS_STALL_CPU_PROFILE=0 bash ./evejs-linux-launcher.sh
```

Check the new server process's startup log: it should have no enabled
`[KillProfile]` line. Old capture files remain until rotated or removed by the
owner. A new server process starts a fresh CPU-capture allowance.

For a direct server launch, set the same environment variables on the usual
Node command. Windows launchers inherit variables set with PowerShell's
`$env:EVEJS_KILL_PROFILE = '1'` and `$env:EVEJS_STALL_CPU_PROFILE = '1'` before
running `./StartServer.bat`; set both to `'0'` and restart to disable.

## Files and limits

Files land beside the normal `server.log`: `<dataRoot>/logs/`, normally
`_local/logs/`. `EVEJS_DATA_ROOT` changes the data root in the usual way.

- `kill-profile.jsonl` is the current compact JSON-lines file. Archives are
  `kill-profile.1.jsonl` through `.3.jsonl`, newest first. Each is at most
  5,000,000 bytes: at most **20 MB total** across these four files, including
  across restarts. Rotation and appends use asynchronous filesystem calls.
- `[KillProfile] minute` INFO lines in `server.log` report the count and each
  phase's median, p95 and maximum. At most the latest 4,096 rows in a reporting
  minute supply percentiles; `samples` makes truncation explicit. Count and
  maximum cover all rows in that minute. Shutdown reports a partial minute.
- `kill-stall-<boot>-<pid>-<sequence>.cpuprofile` holds a V8 main-isolate CPU
  profile. The completion INFO line gives its full path. Open it in the
  browser developer tools' Performance profile importer. These files are
  separate from the 20 MB JSON cap; retain or delete them after review.

The recorder keeps at most 2,048 pending kills and 2 MB of queued output.
Slow or failed diagnostic storage drops output rather than delaying combat;
summary `output.dropped` and `output.failed` identify that condition. A pending
LU kill flushed because the capacity or 60-second wait was reached carries
an explicit incomplete `lossStatus`. There is no guaranteed delivery after a
crash or forced kill.

CPU sampling starts **after** a tick exceeding the stall watch's threshold
(`EVEJS_TICK_STALL_MS`, default 1,000 ms), only if that tick destroyed a ship.
It captures the **next** ten seconds; it cannot recover the stack of the tick
that triggered it. At most three attempts occur per server boot, with one
capture or profile write at a time. The existing pause profiler and stall
captures share an inspector-session owner and cannot stop each other's
profiles. Session.connect opens no inspector network port.
JSON encoding and asynchronous profile writes run in a short-lived worker
thread, so a large profile is not serialized on the simulation's thread.

`EVEJS_STALL_CPU_PROFILE_SECONDS` accepts 1–30 seconds, default 10;
`EVEJS_STALL_CPU_PROFILE_LIMIT` accepts 1–3 attempts, default 3. Invalid values
fall back to defaults. These switches work even with the automatic stall
watch's reports disabled. Clean server shutdown stops an active capture,
disconnects its session and awaits asynchronous output.

## Reading a kill row

The row identifies its boot and sequence, numeric system/type/entity IDs,
victim kind (`LU pilot`, `ambient NPC`, `player`), and the scene's static plus
dynamic entity count before destruction. `tick` is a recorder-local runtime
tick sequence and `tickKills` is the final number of kills sharing that tick.
Both are `null` for destruction outside a runtime tick; it is not attributed
to the last completed tick. No character names, cargo contents, credentials,
session payloads or custody tokens are recorded.

Acknowledging an already completed native destruction receipt does not record
another kill. A hull removed before its confirmation returns an error or throws
still gets one row with `destructionResult=removal-pending`; a completed call
has `destructionResult=completed`. The diagnostic preserves the original return
value or exception and does not retry or complete that confirmation itself.

`phasesMs` has exclusive addends:

| Phase | Main-thread work |
| --- | --- |
| `destruction` | Hull/scene removal, including removal's grid bookkeeping |
| `wreck` | Wreck creation/projection/grid insertion and remaining wreck orchestration |
| `loot` | Native fitted/cargo/rolled-drop construction and player death-item resolution |
| `killmail` | Main-thread killmail preparation/record/enqueue call |
| `bountySecurity` | NPC bounty accrual, security-status recovery and Fast Talk |
| `dungeon` | Dungeon destruction/progression hook |
| `luLossRecovery` | Native outcome preparation/confirmation and correlated LU loss intake |
| `syncFlush` | Outermost synchronous waits/flushes observed by mainThreadBlockLedger |
| `gc` | Observed GC overlapping these measured segments |
| `other` | Measured destruction orchestration outside those phases |

`totalMs` is the measured duration of the synchronous destruction, killmail
and correlated loss-intake segments; phases sum to it within rounding.
`elapsedMs` also includes the time waiting between those segments and can
be much larger. Delayed LU loss intake remains in the original kill row,
which is written after intake or the wait limit. `lossStatus=observed` means
the loss call accepted/acknowledged intake, not that later clone travel and
replacement have finished. The recorder never advances that recovery itself.

GC and synchronous waits are removed from their containing phases, avoiding
double counting. `syncByLabel` is additional inclusive ledger context, so do
not add it again. `gcAvailable=false` means GC observation was unavailable;
`detailTruncated=true` means bounded GC/segment detail was exhausted. Neither
is evidence that the missing work took zero time. Shared flight-level work
outside the per-pilot loss call, asynchronous killmail workers, other process
CPU, pre-lethal damage calculations and subsequent ordinary saves are outside
these kill segments; the existing tick profiler/stall ledger reports them.
