# Mod API qualification

The [mod API](../MOD-API.md) gives secondary mods named engine domains, delivers
six owner events, and returns explicit command success and manual-order IDs.
Existing Living Universe dispatch remains in place.

## Performance evidence

Baseline is `59c4a614e8f17b6f063a98e5054fd7b105ccf2f0`, the `origin/dev` revision
used to create this worktree on 2026-09-07. The baseline fast lane passed 1,902
tests, deferred 130 world cases, and took 18.83 seconds. After the API migration,
the same cases passed in 15.76 seconds. These single runs establish no speedup.

The required before-and-after player-observed fight has not been run. There is
no qualified tick-cost or hull-capacity claim for the new events. A headless
fight or emitter microbenchmark cannot replace that measurement. Live comparison
must retain the same enabled combat lanes, hulls, fits and observing client,
with `EVEJS_TICK_PROFILE=1` and the same machine and configuration on both runs.
Record whole-tick cost and actual tick intervals, including telemetry listeners
that execute after the existing tick-duration sample.

## Existing characterization drift

The unmodified baseline fails the saved hook-argument fingerprint. Current scene
keys include universe-site initialization and mining-summary state, while the
saved fingerprint includes older startup and sweep state. The six hook names
still fire. This failure predates the API work and must not be described as a
passing comparison or fixed by silently replacing the saved fixture.

A comparison against a fresh capture of the starting revision passed with six
calls and six identical whole-object argument fingerprints. Both sides were also
run through `tools/with-scratch-store.js --world`. The tracked historical fixture
was preserved. Its stale baseline remains separate follow-up work.

## Automated coverage

The complete world lane passed 2,037 cases and skipped one SDE-location check.
After linking this machine's existing SDE read-only into the worktree, that
nine-case test file passed without skips. The three new integration cases passed
through real NPC, command and scene owners. The panel suite passed all 430 cases
after generating its disposable fixture and names cache.

`node tools/fast-lane-profile.js --top 20 --split` completed. The API itself is
idle at import, as checked in a child process that refuses engine imports and
timers. Profiling ran alongside other validation, so its per-file timings do not
establish a performance improvement.

The isolated `--filter verifyExtensionHost` checkpoint passed all 14 host checks
with no failure. Its report records one executed verifier and 56 unexecuted, and
therefore exits 2 for incomplete coverage. This is a filtered checkpoint, not a
green full suite. Full isolated verification is deferred until an authorized PR.

Final fast-lane run: 1,906 passed, 132 world cases deferred, zero failures,
19.02 seconds. The starting run took 18.83 seconds, so this single comparison
shows no material change in suite time. All 24 changed source/document files
passed the line-ending guard.

Historical fingerprint repair is tracked in
[issue 129](https://github.com/Clogs/living-universe-dac/issues/129).
The implementation issue remains open for the required live-fight measurement.
