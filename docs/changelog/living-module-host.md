# One module contract instead of six copied concerns, 2026-08-28

`2922ba6`. [LIVING-UNIVERSE.md § Modules](../LIVING-UNIVERSE.md#modules) is what each module *does*;
this page is only how a module is now wired into the tick, and the tests that arrived with it.

## What was wrong

Ambient traffic and the living universe each hand-rolled the same six concerns: its gate, its tick
throttle, its config clamps, its metrics, its status and its disabled-cleanup. Adding a top-level
module meant pasting another `try`/`catch` block into stock `space/runtime.js` — a stock file, so
every paste is one more hunk to hand-merge at the next EveJS release.

The duplication had already produced a live defect: the cap on simultaneous roaming conflicts read
2 or 4 depending on which module asked for it first.

## What it does now

A module registers a **descriptor** with `livingModuleHost` and writes only behaviour. The two
blocks in the stock file are one call, so `space/runtime.js`'s diff against pristine EveJS carries
one hunk here instead of two.

Each module still ticks inside its own `try`/`catch`. That failure isolation is what
[the seam pilot](../SEAM-PILOT.md) lost and was reverted for, and keeping it was the constraint the
descriptor was designed around.

The encounter cap is declared once, as a clamp on one descriptor, rather than twice with two
defaults.

## The two runtimes got their first unit tests

The roaming kernel and the conflict runtime were the two biggest untested Living Universe modules,
and both turned out to need almost nothing: neither had process-wide state, and the conflict
runtime's only global was the config singleton, which is an injectable seam now.

24 cases — encounter scheduling, the off-grid time multiplier, the deadline heap, a group's phase
progression — plus 18 for the host itself. All in the five-second fast lane rather than behind the
3.7-minute verify loop.

## The clamps followed, and the duplicate reader was the real bug, 2026-08-29

The section above says the encounter cap "is declared once, as a clamp on one descriptor, rather
than twice with two defaults". Half of that was true. The declaration existed; **both original
readers were still there**, inline at `livingConflictRuntime.js:118` and
`livingUniverseRuntime.js:4513`, each with its own literal `4`. Nothing in production called
`readClamp` at all — the host's clamp mechanism had tests and no callers. Two readers that agree
because someone edited both is the arrangement that failed the first time; it is not a fix.

Eight keys across three runtimes now resolve through one declaration in
`livingModuleClamps.js`, and the duplicate readers are gone — including a **third** shared key
nobody had noticed: `getOffGridActivityTimeMultiplier` existed byte-identically in both the conflict
and the universe runtime.

Checking every literal against `config/schema/xeve.js`, which is the authority, found three
disagreements:

| Key | code said | schema says |
| --- | --- | --- |
| `livingConflictEncounterIntervalSeconds` | default 2700 | **1200** |
| `ambientTrafficOriginStationID` | default 0 | **60003760** (Jita IV-4) |
| `ambientTrafficDestinationStationID` | default 0 | **60005203** (Tama) |
| `ambientTrafficConvoyCount` | no ceiling | **max 8** |

**None of them changed how the server behaves**, and that is worth stating plainly rather than
claiming a fix. The config manager materialises every schema default and rejects out-of-range values
at load, so a running server already had 1200 and the real station IDs. The literals only fired when
a *partial config object was injected* — which is exactly the seam the previous session built and
wrote its new tests against. The tests were describing a server that does not exist.

The guard against a fourth instance is `server/tests/livingClampDeclarations.test.js`: every clamp's
fallback, floor and ceiling is asserted equal to the schema's, and any key declared twice fails.
Reintroducing the 2700 literal fails it by name.

`livingModuleClamps.js` ships as **core**, not with either module, because its consumers straddle two
separately installable ones — `livingConflictRuntime.js` is `livingConflict`, the universe runtime and
both descriptors are `livingUniverse`. A file named `livingUniverseClamps.js` would have matched the
`livingUniverse` prefix in `classify.go` and shipped there silently, giving a `livingConflict`-only
install a `MODULE_NOT_FOUND`. First matching prefix wins, so the name is load-bearing.

## What is still open

**61 of the 72 config reads are still inline**, in `livingUniverseRuntime` and `livingEconomyRuntime`
(`2026-08-28-living-clamps-still-read-config-directly`). Note that the "72" counts config *reads*, not
clamps: measured as clamps, the two small runtimes held 8 rather than the 11 the item budgeted, so the
same over-count probably applies to the 61.

**The two biggest Living Universe runtimes still have no unit tests** — the roaming kernel and the
conflict runtime are tested, but the other pair really is process-wide: 42 module-scope bindings and
74 test-only exports between them, none used
(`2026-08-28-the-two-big-living-runtimes-are-still-process-wide`).
