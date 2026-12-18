# The unit test lane

`34176e4` and `86a504e`, 2026-08-22 and 2026-08-23. `server/package.json`,
`server/src/space/runtime.js`, `server/tests/helpers/isolatedGameStore.js`.

## What was wrong

Before this there was one way to test anything: `node tools/xeve-port/run-verify.js`, which runs 54
integration scripts in isolated processes against a freshly generated game database with the game
server stopped. Minutes, not seconds, and it needs the world in a particular state. Nobody runs
that on every edit, so in practice most edits were tested by launching the server.

Two things blocked a fast lane.

`space/runtime.js` starts a 100 ms interval on load. Requiring it constructs the world, runs a
persistence prune and a warm pass, and starts ticking. 140 of the 206 services reach it
transitively, so almost any test that touched a service paid for a running world.

`server/tests` could not run at all in this tree. gameStore's `node:test` guard demands an
attestation helper at `server/tests/helpers/isolatedGameStore.js`, and the file was missing, so
every test in the directory failed at load.

## What it does now

`EVEJS_SPACE_RUNTIME_AUTOSTART=0` imports the runtime idle. No prune, no warm, no tick.
`startTicking()` brings the world up when a test wants it.

`isolatedGameStore.js` is restored, so `server/tests` runs.

`npm --prefix server test` runs the `node:test` unit tests and finishes in under a second. That is
the every-edit loop. The 54-script verify suite moves to feature checkpoints and merges, where
52/54 is green.

## What this does not cover

Stock EveJS ships no tests at all, so nothing here covers stock behaviour the mod does not touch.
The fast lane only sees code written as factories taking explicit dependencies, which is why
`services/industrialHirelings/` is the model for new work.


## The lane became two lanes, 2026-08-26

Six of the 429 server test files link the static universe and boot a real scene to put an actual hull
on an actual grid — the only honest way to test spawning, derived fits, hull classes or fleet movement,
and between them **three quarters of the suite's wall clock for a tenth of the cases**. It had crept to
sixteen seconds, which is not an edit loop.

`linkWorldData()` is off unless `EVEJS_TEST_WORLD=1`. Both lanes discover the same cases, so the count
never moves and every skip prints the command that runs it — no silent green. A switch rather than a
`tests/world/` directory because two of the six files are half pure and half world-backed, and moving
either wholesale would have taken real fast-lane coverage with it. `test:all` runs the world lane plus
the panel, so pre-merge is unchanged.

`server/tests/helpers/referenceData.js`, `server/tests/world.env`, `server/package.json`. The
invocations and what each lane covers are
[RUNNING.md § Two lanes](../RUNNING.md#unit-tests-the-fast-lane).

## How a test got a world at all, 2026-08-23

**A test starts with no world**: its store is an empty directory, so item types, dogma, skills and solar
systems all read as empty, and anything that validates a fit failed on every hull with
`SHIP_TYPE_NOT_FOUND`. That is why fit validation only ever ran in the verify suite against a generated
database.

`server/tests/helpers/referenceData.js` junctions the read-only half of that generated data into the
scratch store, as an explicit list of tables — each entry a statement that nothing writes it — unlinked
on exit rather than trusting a recursive delete to step over a junction into the world you play.
`linkReferenceData()` brings in item types, dogma and skills, enough to validate a fit.
`linkWorldData()` adds the static universe — solar systems, celestials, belts, stargates, structure
types — so `space/runtime.js` bootstraps a real scene in about two seconds and a test can spawn a hull
and look at it instead of asserting against a stub.

Both report themselves unavailable rather than half-working, which is why a bare checkout skips instead
of failing.

Two more things that made the lane usable. `npm --prefix server test` loads
`server/tests/quiet.env` (`EVEJS_LOG_LEVEL=0`), which keeps warnings and errors and drops info and
debug — the pass/fail summary used to sit under roughly two `[NpcDestruction]` INFO lines per destroyed
entity, so every run went through `| tail -25`. And `npm --prefix server run test:all` runs the crew
panel's own suite beside the server's, which sat entirely unrun for anyone editing
`tools/lu-monitor/` with nothing in `package.json`, `CLAUDE.md` or `docs/RUNNING.md` saying so.
