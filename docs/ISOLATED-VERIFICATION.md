# Disposable PORT verification

Run the integration suite without regenerating, copying or swapping a played world:

```bash
node tools/xeve-port/verify-isolated.js --working-tree --session "<session-name>"
```

This tests tracked local edits and non-ignored untracked files, including new verifiers. The report
records the base commit and a SHA-256 of the copied source files. Generated files and ignored local
configuration are excluded. Run from a worktree owned by this session so files do not change while
the snapshot is being made.

For a committed revision, use `--revision <branch-or-commit>`. This explicitly excludes local edits.
Without either option, the command tests HEAD only if the worktree is clean. A dirty worktree is an
error, never an implicit test of an older commit. The revision must contain the isolated-runner
support files; older revisions fail setup with retained diagnostics.

## Queue and run ownership

Concurrent invocations wait in order for the shared install lock. Each request names its session,
source checkout, branch, commit and selection. The run ID stays the same from queue entry to final
report. These fields appear in the active lock and report, so inspect your exact run rather than
the newest directory in the shared test area:

```bash
node tools/xeve-port/verify-isolated.js --status
node tools/xeve-port/verify-isolated.js --status --run-id <printed-run-id>
```

The first command shows the active owner and queued requests. The second reads only that run's
report and fails if it has not been created yet. A dead queued process is skipped; its ticket
remains visible for diagnosis. The active install lock is never stolen, including an older
runner's lock that has only a PID. The recovery procedure below applies to abandoned locks.

Waiting defaults to one hour. `--wait-seconds 0` fails immediately if busy; a positive value sets
a bounded wait. Cancelling while queued removes only that request. A working-tree request checks
its source again after waiting and after capture; changed files require a new request rather than
a claim that an earlier version passed.

Full verification belongs immediately before an explicitly requested PR opening. An implementation
session that has pushed and is offering a PR has finished its fast/world gates; the offer alone
does not start the full suite. Use selected checkpoints during implementation.

## What the command owns

The default test area is `../port-verification-runs`. `--root <directory>` selects another dedicated
area. The command creates a marker and refuses an existing unmarked directory, a root containing
a source checkout or overlapping a world, and generation targets that resolve through links outside its area.
An exclusive lock covers installation, builds, verification and cleanup. Every invocation creates
a new installation, even after a failed run. It never reuses runtime data from an earlier run.

Source comes from a Git archive, with optional local source files copied over it. Source links and
submodules are refused. The command installs dependencies from the revision's lockfiles, generates
new game tables, fills missing runtime placeholders, migrates to SQLite, builds the market binaries,
and seeds an independent `jita_only` market. Download and Cargo build caches remain in the test area.
No directory is linked to another checkout's game data or dependencies.

The generated server manifest approves only the exact `better-sqlite3` version in
its captured registry lock entry. Existing manifest script policy is preserved. An explicit
SQLite denial or malformed identity or policy stops setup. The report records the original
and approved manifest hashes separately from captured source hashes. A fresh process opens
an in-memory SQLite database and runs a query with the installed package before migration.
If the packaged binding fails that check, the runner rebuilds it and repeats the query.

The selected revision supplies the SDE and client builds from
`server/src/gameStore/releaseBuilds.js`. The command searches registered worktrees for the
matching stamped JSONL SDE, or accepts `--sde <directory>`. For revisions with release pins,
pass `--client-records <directory>` pointing directly at a matching exported bundle containing
`records.json`. On Windows, export from the matching client with
`tools/DatabaseCreator/CreateDatabase.bat --export-client-records --client-root "<EVE shared cache>"`,
as described in the [database setup guide](../doc/SETUP.md#manual-docker-setup). Pass the
resulting `_local/client-records/<build>` folder to the verifier. It validates and fingerprints
both inputs and stages the verified SDE inside the disposable installation. Newer revisions
generate the typed Game database directly and check its schema. Revisions predating release
pins still use their 3396210 JSONL SDE and the legacy migration with no client records.

The test market has two separately chosen loopback ports, its own configuration and database.
The launcher waits for HTTP health before running checks. The verifier receives the test RPC port;
its Node processes refuse other service connections and refuse starting listeners. Inherited
application, module-loading, Git and output-path overrides are cleared. Temporary files, images,
configuration and logs all belong to this run.

Filesystem write guards resolve existing ancestors and links before a write. Native SQLite
constructors receive the same check. Verifier subprocesses must be Node processes and inherit these
guards. These checks protect against mistakes in trusted code. They are not an OS sandbox for
hostile revisions or native extensions. Node 24's permission mode cannot substitute for them here
because it disables `fsync`, which the persistence checks require.

Concurrent play was demonstrated on native Windows on 2026-09-07. All 57 scripts ran while the
playtest server and market stayed up with the same process IDs. The isolated market used its own
database and ports and stopped afterward. Native POSIX hosts have the same isolation code but have
not received a live-play demonstration. Container execution is refused because this revision's
market binds beyond loopback inside Docker. The command never starts, stops or attaches to the
playable server or its market.

## Fixtures and coverage

The fixture builder creates a deterministic 5,000-pilot population using the revision's population
planner. It awaits the world owner’s durable population save before writing the portraits and
closes the store before the verification scripts run. Portrait-routing checks use copies of the
tracked default JPEG at synthetic identity paths, plus the two direct-portrait fixtures expected
by the verifier. These test identity routing and file precedence. The fixtures are synthetic
and the report records their origin and epoch.

The low-level runner discovers every `server/scripts/verify*.js` in the tested source, runs each in
its own process, and keeps its ENV / PORT / TEARDOWN classifications. It now refuses use outside an
isolated installation. Scripts still run sequentially and still disable the persistence worker.
This lane does not add worker-handoff coverage or repair existing verifier assertions and teardown.

Run the full suite only immediately before opening a PR. During development, use a smaller checkpoint:

```bash
node tools/xeve-port/verify-isolated.js --working-tree --filter verifyLivingEconomy.js
node tools/xeve-port/verify-isolated.js --revision dev --module livingConflict
```

`--filter` matches a case-sensitive substring of the script filename. `--module` uses the module
key in the overlay index. Neither selector substitutes for the other. A filtered run records the
unselected scripts as unexecuted coverage and returns 2 even if the selected checks pass.
`--timeout <seconds>` changes the per-script limit from 120 seconds.

## Results and recovery

Each run retains `report.json`, JUnit XML, stage logs and full per-script output. The JSON records
the tested commit, local source hash when applicable, SDE identity, prerequisites, ports, fixture
description, script classifications, timeouts and scripts not executed. Results and JUnit are
checkpointed after each script so an interrupted suite cannot look like a smaller passing suite.
Setup failures are visible in the report and stage log, with the suite marked incomplete.

- Exit 0 means every discovered script passed.
- Exit 1 means at least one PORT failure. Other incomplete coverage remains visible in the report.
- Exit 2 means setup, ENV, TEARDOWN, timeout, cleanup failure or incomplete selection without a PORT failure.
- Exit 130 means interruption.

Successful runs discard the exported installation, temporary state and source archive. Use
`--keep` to retain them. Failed or interrupted runs keep their worlds and logs for inspection.
The next run always generates new state. Allow several GB for generated game data, market data,
portraits and dependency/build caches, plus retained failures. Generation and verification compete
with other applications for CPU, memory and disk bandwidth.

Retained installations do not accumulate without bound. Each run, while holding the install lock,
removes the installation, temporary state and source archive of every retained run except the
newest `--retain` (default 2). Reports, JUnit and logs are never pruned, so an old run stays
inspectable at roughly a megabyte instead of a gigabyte, and its report records
`disposableState: "pruned"`. Pass `--retain 0` to keep only the current run's payload, or a larger
number when comparing several failures side by side. A run whose payload cannot be removed is
reported but never fails the verification.

Ctrl-C or termination stops only children launched by this invocation, including the test market.
On Windows the command kills those process trees; on POSIX it stops their owned process groups.
Cleanup checks the marked test area and unlinks junctions and symlinks before deleting directories.
It never calls recursive removal on a linked tree.

A hard kill or power loss can leave `install.lock`. Its contents name the launcher, run directory
and child PIDs. Confirm those exact test processes have exited before removing that lock. Do not
kill a process solely because it now has a recorded PID, since operating systems reuse PIDs.
Keep the interrupted run for diagnosis. The next invocation makes a different world.
