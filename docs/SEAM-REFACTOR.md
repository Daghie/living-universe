# The seam refactor — moving Living Universe behind an extension host

> **Superseded. The plan below was run in full and the conversions were reverted.**
> Read [SEAM-PILOT.md](SEAM-PILOT.md) first. It corrects three claims in this document, including
> the "610 becomes ~150, still a large win" estimate in [the seam is thinner than it
> sounds](#the-seam-is-thinner-than-it-sounds). Converting 5 of `space/runtime.js`'s 35 hunks moved
> 137 lines out and left the hunk count at 35, because an emission point changes what a hunk says
> rather than removing it. This document is kept as the design record and for its hook population
> numbers, which held up.

**State: designed, planned, and executed.** The design and its 10-task plan were both completed
before the work started; this document is what survives of them. The extension host and the
characterization harness were kept; the six conversions were not.

Task 1 was **done** ahead of the plan: the dev tree `dev/` exists, and the port
tooling that would have written to the play tree now derives every path from `__dirname`. Work on a
branch there. The tree is shared with the other projects.

## The problem

Living Universe is a file overlay carrying **610 hook sites** into 66 core files. Every one has to
be reconciled again at the next EveJS release. The goal is to replace mod-specific call sites with
**mod-agnostic extension points that are stock EveJS code**, so that the emission describes an
*EveJS event* (a scene was observed) rather than a *Living Universe function*
(`handleIndustrialHirelingSceneObserved`) — and a second mod costs zero further core edits.

## What the hook population looks like

Classification of the 555 hook sites in the modified `.js` files (the 610 total also covers `.bat`,
`.rs`, `.sh`, `.md`):

| Hook shape | Count | Share |
| --- | ---: | ---: |
| Inline insertion (inside a function body) | 212 | 38.2% |
| Inline edit — **rewrites existing lines** | 207 | 37.3% |
| New definition (top level) | 74 | 13.3% |
| Import (top level) | 39 | 7.0% |
| Other (top level) | 20 | 3.6% |
| Exports (top level) | 3 | 0.5% |

**419 of 555 are inline**, across 143 distinct (file, function) sites. Sizing them:

| | Count | Seam-ability |
| --- | ---: | --- |
| Dispatch-shaped — ≤3 added lines, no rewrite | **103** | Convert to an emission |
| Heavy inline logic — >15 added lines | 72 | Entangled |
| Rewrites touching >5 existing lines | 68 | Entangled |

A rewrite is not "call my code here" — it changes what the host function *does*. You cannot express
that as a registration hook without redesigning the host to ask the plugin.

## The mod already did most of the decoupling

Its core hooks are a hand-rolled plugin dispatch. From `space/runtime.js`:

```js
function handleIndustrialHirelingSceneObserved(scene, session) {
  if (config.livingUniverseEnabled !== true ||
      config.industrialHirelingsEnabled !== true) return;              // config-gated
  try {
    const lifecycle = lazyRequire("../services/industrialHirelings/…"); // lazy
    if (!lifecycle || typeof lifecycle.handleSceneObserved !== "function") return;  // duck-typed
    …
  } catch (error) { log.warn(…); }                                     // fails soft
}
```

Real logic lives in the mod's own module; the core file holds only the dispatcher, and the call
sites are bare one-liners at natural lifecycle points. That is an event emission in all but name.

## The seam is thinner than it sounds

`runtimeContext` is the entire contract:

```js
Object.freeze({ serviceManager, gatewayRuntime: options.gatewayRuntime || null })
```

No tick access, no gameStore, no event bus. `secondaryServiceLoader.js` recurses directories and
calls `service.exec(runtimeContext)` on any `server.js` exporting `{enabled, serviceName, exec}`.

So "move it behind the seam" means **build an extension API that does not exist yet, then edit core
files to call it**. You do not escape core edits — you trade 610 scattered, fragile ones for
roughly 150 stable ones. Still a large win, but "needs no core file edits" is only true for
*registering a service*, not for emitting from core.

## Where the payoff is, and is not

Easiest-to-hard-port and easiest-to-seam-port are close to opposites, so applying the seam
uniformly spends the most effort where it buys least:

| File | Lost anchors (hard port) | Entangled hooks (seam port) | Verdict |
| --- | ---: | ---: | --- |
| `space/runtime.js` | 2 of 35 | mostly dispatch-shaped | **Seam it** — best payoff |
| `corpRegistryRuntime.js` | 2 of 51 | 37 | Hard-port; worst seam candidate |
| `characterState.js` | 3 of 39 | 22 | Hard-port |
| `droneRuntime.js` | 1 of 15 | 13 | Hard-port |
| `miningNpcOperations.js` | 10 of 85 | 20 | Hard-port |

**And "610 → ~150" is an upper bound that assumes every dispatch-shaped hook is seam-able.** In
`space/runtime.js` it is not. Measured against the ported tree, the file is 35 hunks / +861 lines,
which split three ways:

- **Group A — genuine extension points (6 hooks, ~173 lines).** Config-gated, fail-soft,
  fire-and-forget, calling into mod-owned modules. This is the pilot.
- **Group B — API extensions, not hooks.** New *methods* on stock objects. Pure additions that
  merge cleanly and cost almost nothing to port. Deferred.
- **Group C — not extension points at all (~600 of the 861 lines).** Unconditional rewrites of
  stock NPC combat and presentation, including a 376-line overload attribute notify referencing 27
  `runtime.js` internals. There is **no off state** for any of it; putting it behind a plugin
  boundary would change stock behaviour, in combat paths, with no stock test coverage. It stays.

Grepping `runtime.js` for Living Universe's config flags returns **five lines**. Everything else
the mod adds to that file is unconditional. Task 9 of the plan re-measures the other 65 files
against the same A/B/C test, so later targets are chosen on evidence rather than on the anchor
census.

Note also that Group C's 376-line block is a **pure top-level insertion** — the cheapest kind of
hook to port. It never conflicts and has zero lost anchors. Leaving it costs nearly nothing.

## Risks

1. **You would be refactoring *stock* code, not just inserting mod code.** A hard port that goes
   wrong breaks the mod; a seam port that goes wrong breaks stock EveJS.
2. **Nothing would catch it.** No test suite ships with stock EveJS, and the mod's 65 `verify*.js`
   scripts cover *mod features*. The plan therefore builds a characterization harness capturing
   current behaviour **before** anything moves.
3. **The 207 rewrites are semantic-drift bait.** Turning "this line behaves differently now" into
   "the host asks a plugin what to do" is a real control-flow change.
4. **Some hooks sit in combat resolution paths.** A generic emitter with per-event iteration and
   try/catch is not free against a 130 ms p95 ceiling — hence fixed-arity `notify` with no rest
   args and no allocation on the hot path.
5. **The port tooling would drive the wrong tree.** Sixteen scripts in `tools/xeve-port/`
   hardcoded the port tree's absolute path, and `run-verify.js` drives its gameStore SQLite.
   Closed — every path now derives from `__dirname`.

## Next action

None here. The plan ran and [SEAM-PILOT.md](SEAM-PILOT.md) carries the result and the three
recommendations that came out of it. The short version: use the `stock-0.12.6` tag merge path, move
the last two seam-able hunks into `_secondary/` services, and use the extension host only for code
written from now on.
