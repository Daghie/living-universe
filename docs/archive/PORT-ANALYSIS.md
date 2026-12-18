# Porting Living Universe v0.3.0 to EveJS 0.12.6 — analysis

> **ARCHIVED. Superseded, and wrong in places.** This is the *pre-port* analysis, kept for the
> record. The port is complete.
>
> - **The anchor figures here are from a buggy `anchors.js`.** It reported 83 lost anchors and 34
>   zero-loss files; the corrected numbers are **44** and **55**. Everything in §1 and §3 that
>   ranks files by that metric is unreliable.
> - **The effort estimate (2–4 weeks) and the file rankings were both wrong**, in both directions.
> - What replaced it: [PORTING.md](../PORTING.md) for the reusable playbook,
>   [SEAM-REFACTOR.md](../SEAM-REFACTOR.md) for §5's seam analysis (updated), and
>   [PORT-NOTES.md](../../EveJs/v0.12.6-xeve/PORT-NOTES.md) for what actually happened.

Measured 2026-08-21 against `evejs-living-universe-main/patches` (manifest schema v3,
`release.evejs = 0.12.3.1`), `EveJs/v0.12.3.1`, and `EveJs/Fresh v0.12.6`.

Every number here is reproducible — see [Reproducing the measurements](#reproducing-the-measurements).
Scripts live in `EveJs/v0.12.6-xeve/tools/xeve-port/`.

---

## Verdict

**Port it. Rebuilding on top of 0.12.6 would be strictly worse.**

The port is substantially more viable than the earlier assessment in `CLAUDE.md` suggested,
because that assessment used the wrong metric. Estimated effort: **2–4 weeks** focused, with
risk concentrated in the Rust market layer.

A rebuild re-derives the same hooks against the same core files, without a reference
implementation and with **zero tests**, discarding 2.75 MB of working logic plus the solved
design problems in the mod's `docs/ARCHITECTURE.md` (deadline-queue simulation for unobserved
travel, budget-reserved materialization, replay-safe settlement receipts). That is months, not
weeks, and it starts with no oracle for correctness.

---

## 1. The metric problem

`CLAUDE.md` originally ranked merge difficulty by **diff-line counts** — the mod's delta
(~29,500 lines) against baseline drift 3.1→6 over the same files (~55,700 lines).

That metric is misleading. Diff-lines measure how much the *baseline* moved, which costs
nothing if the mod's hooks still land. What predicts merge cost is **hook-site anchor
survival**: how many discrete places the mod inserts code, and whether the surrounding context
still exists in 0.12.6.

Measured by diffing the 3.1 baseline against the mod's installed bytes (`diff -U4`), then
searching each hunk's trailing context in the corresponding 0.12.6 file:

| Measure | Count |
| --- | --- |
| LU hook sites across all 66 modified files | **610** |
| Exact anchor found in 0.12.6 (3-line context run) | 220 |
| Partial anchor (majority of context lines present) | 307 |
| **Anchor genuinely lost** | **83 (13.6%)** |
| Modified files with **zero** lost anchors | **34 of 66** |
| Files byte-identical 3.1 → 0.12.6 | 11 |

86% of hook sites still have a locatable anchor.

### What this changes

`space/runtime.js` carries **14,563 lines of baseline drift** — the single largest number in
the old ranking, and the reason it was flagged as a problem file. It is **35 hook sites, 33 of
which still anchor**. The drift is almost entirely in code the mod never touches.

Conversely, `config/index.js` looked mid-tier by diff-lines and is the only file where *every*
anchor is lost — because the file was replaced by a 10-line shim.

---

## 2. Scope

The patch is an **overlay**, not a plugin: `patches/files/` holds the exact final bytes of every
added or modified file. 202 files — **136 added, 66 modified**.

### The added files are effectively free

- 136 added files hold **2.75 MB**. All 66 modified files together grow by only **445 KB net**.
  The mod's feature logic is overwhelmingly in drop-in files.
- **441 of 441** relative `require()` targets in the added `.js` files resolve against a clean
  0.12.6 tree. (The single miss is `better-sqlite3` under `node_modules`, absent only because
  `Fresh v0.12.6` is uninstalled.)
- No added path collides with anything in 0.12.6.
- No patched path disappeared between 0.12.3.1 and 0.12.6 — all 66 still exist.

Where they land:

| Count | Location |
| --- | --- |
| 65 | `server/scripts/verify*.js` — the test suite, ports for free |
| 28 | `server/src/space/npc/` |
| 13 | `server/src/services/industrialHirelings/` |
| 7 | `server/src/services/estate/` |
| 6 | `server/src/services/xEve/` |
| 6 | `server/src/space/liveEvents/` |
| 11 | singletons + `tools/ServerStack/*.ps1` + `evejs.config.x-eve.json` |

Only 71 of the 136 are runtime code, and they cluster in self-contained new directories.

**The 65 verify scripts are the hidden prize.** They are the oracle for whether the rest of the
port is correct. A rebuild starts at zero on that.

### Per-module split

| Module | Added | Modified |
| --- | --- | --- |
| core | 7 | 39 |
| livingEconomy | 38 | 11 |
| industrialHirelings | 23 | 2 |
| livingUniverse | 22 | 2 |
| livingConflict | 14 | 6 |
| familyEstate | 13 | 6 |
| liveEvents | 10 | 0 |
| xEve | 9 | 0 |

`core` owns the cross-cutting files, so module selection can never be a pure file subset.

---

## 3. Where the work actually is

83 lost anchors, **54 of them in seven files**. Everything else is mechanical.

| File | Lost / total hooks | Note |
| --- | --- | --- |
| `src/config/index.js` | 21 / 21 | Structural — and the easiest piece, see §4 |
| `services/mining/miningNpcOperations.js` | 10 / 85 | Baseline drift is 29 lines (3092→3121); near-adoption |
| `services/market/marketProxyService.js` | 9 / 30 | Genuinely hard |
| `market-server/src/state.rs` | 4 / 15 | Genuinely hard — Rust, 7.5k lines drift, **unread** |
| `services/corporation/corporationRuntimeState.js` | 4 / 16 | |
| `gameStore/sqliteStore.js` | 3 / 8 | docker-overlay file, small |
| `services/character/characterState.js` | 3 / 39 | |

### Files the old ranking got wrong

| File | Old verdict | Actual |
| --- | --- | --- |
| `corpRegistryRuntime.js` | "genuinely hard" | 51 hooks, **2** lost |
| `characterState.js` | "genuinely hard" | 39 hooks, 3 lost |
| `wormholeCommandHandlers.js` | "genuinely hard" | 1 hook, 1 lost |
| `corpMemberQueryState.js` | "genuinely hard" | 1 hook, 1 lost |
| `space/runtime.js` | "huge drift" | 35 hooks, 33 anchor |

---

## 4. The config system is mechanical, not a design decision

**Status: done.** See `EveJs/v0.12.6-xeve/PORT-NOTES.md`.

The config system was rewritten in 0.12.4. In 0.12.3.1, `server/src/config/index.js` is a 103 KB
monolith holding the entire schema and manager, with all values in a single root
`evejs.config.local.json`. From 0.12.4 on, `index.js` is a 10-line shim delegating to
`config/manager.js` plus `config/schema/*.js`, with values in root `config/*.json`.

`CLAUDE.md` called this "the one structural blocker" needing "a design decision rather than a
merge." Measurement says otherwise:

- LU's change to `config/index.js` is **+1,589 / −8 lines** — essentially pure insertion, in
  five contiguous blocks (1244 + 111 + 81 + 68 + 35 = 1,539 of the 1,589 added lines).
- The inserted content is **145 declarative descriptor objects in exactly the shape 0.12.6's
  `config/schema/*.js` modules already use** (`key` / `defaultValue` / `envVar` / `envType` /
  `description` / `validValues`; the optional `valueType` / `allowBlank` / `integer` fields are
  inferred by `buildDefinitions` anyway).
- **Zero collisions** between the mod's 145 keys and 0.12.6's 168 existing schema keys.
- 131 of the 145 keys share six prefixes: `living*` (69), `industrial*` (20), `x*` (13),
  `ambient*` (12), `family*` (10), `live*` (6).

0.12.6's config architecture suits the mod **better** than the monolith it was written against.

### How it was ported

Rather than reconstructing the monolith, the 145 settings became a new **`xeve` config domain**.
The enabling change is three lines in `buildDefinitions` — a schema module can now declare its
own domain and section instead of relying on key-prefix routing:

```js
const configFile = entry.domain || configDomainForKey(entry.key);
const section = entry.section || configSectionForKey(configFile, entry.key);
```

Total footprint: **54 insertions, 5 deletions** across `manager.js` and `schema/index.js`, plus
a generated `schema/xeve.js` and `config/xeve.json`.

Verified 15/15, including the check that matters most: **all 168 stock 0.12.6 settings resolve
identically to `Fresh v0.12.6`**.

### Four settings the mod also edits

| Setting | Decision |
| --- | --- |
| `miningNpcMinerCargoCapacityM3` | Dropped — in 0.12.6 `DECONFIGURED_KEYS`; capacity is now dogma-derived, the direction the mod's own edit was heading |
| `miningNpcHaulerCargoCapacityM3` | Dropped — in 0.12.6 `DELETE_KEYS`, same reason |
| `miningNpcStartupFleetProfileOrPool` | Deferred — default → `industrial_crew_venture`, an NPC profile that ships with the added files |
| `miningNpcStartupHaulerProfileOrPool` | Deferred — default → `industrial_crew_miasmos`; note 0.12.6 already changed this to blank with `allowBlank: true`, so reconcile rather than overwrite |

---

## 5. The `secondaryServiceLoader` question

Would restructuring the mod behind the secondary-service seam make future ports cheaper, and
what does it cost?

**Answer: roughly +20–30% over a straight port if targeted; 2–3× if attempted wholesale. And it
is riskier — but the risk is almost entirely a sequencing problem.**

### The mod already did most of the decoupling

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

The core file holds only the dispatcher; real logic lives in the mod's own module. The call
sites are bare one-liners at natural lifecycle points. That is already an event emission in all
but name.

### But only a quarter of hooks look like that

Classification of the 555 hook sites in the `.js` modified files (the 610 total also covers
`.bat`, `.rs`, `.sh`, `.md`):

| Hook shape | Count | Share |
| --- | --- | --- |
| INLINE insertion (inside a function body) | 212 | 38.2% |
| INLINE edit (**rewrites existing lines**) | 207 | 37.3% |
| New definition (top level) | 74 | 13.3% |
| Import (top level) | 39 | 7.0% |
| Other (top level) | 20 | 3.6% |
| Exports (top level) | 3 | 0.5% |

**419 of 555 (75.5%) are inline.** They touch **143 distinct (file, function) sites**.

Sizing the inline population:

| | Count | Seam-ability |
| --- | --- | --- |
| Dispatch-shaped (≤3 added lines, no rewrite) | **103** | Convert to an emission — easy |
| Heavy inline logic (>15 added lines) | 72 | Entangled |
| Rewrites touching >5 existing lines | 68 | Entangled |

A rewrite is not "call my code here" — it changes what the host function *does*. You cannot
express that as a registration hook without redesigning the host function to ask the plugin.

### The seam is thinner than the docs imply

`runtimeContext` is the entire contract:

```js
Object.freeze({ serviceManager, gatewayRuntime: options.gatewayRuntime || null })
```

No tick access, no gameStore, no event bus. `secondaryServiceLoader.js` recurses directories and
calls `service.exec(runtimeContext)` on any `server.js` exporting `{enabled, serviceName, exec}`.

So "move it behind the seam" really means: **build an extension API that does not exist yet,
then edit core files to call it.** You do not escape core edits — you trade **610 scattered,
fragile edits for roughly 150 stable ones**. Still a large win, but `CLAUDE.md`'s "needs no core
file edits" framing oversells it for anything beyond registering a service.

### The inversion that matters

Easiest-to-hard-port and easiest-to-seam-port are close to opposites:

| File | Lost anchors (hard port) | Entangled hooks (seam port) | Verdict |
| --- | --- | --- | --- |
| `space/runtime.js` | 2 of 35 | mostly dispatch-shaped | **Seam it** — best payoff |
| `corpRegistryRuntime.js` | 2 of 51 | **37** | Hard-port; worst seam candidate |
| `characterState.js` | 3 of 39 | 22 | Hard-port |
| `droneRuntime.js` | 1 of 15 | 13 | Hard-port |
| `miningNpcOperations.js` | 10 of 85 | 20 | Hard-port |

Applying the seam uniformly would spend the most effort exactly where it buys least.

### Risk

1. **You would be refactoring *stock* code, not just inserting mod code.** A hard port that goes
   wrong breaks the mod. A seam port that goes wrong can break stock EveJS.
2. **Nothing would catch it.** No test suite ships with stock EveJS. The mod's 65 `verify*.js`
   scripts cover *mod features*, not stock behavior.
3. **The 207 rewrites are semantic-drift bait.** Converting "this line behaves differently now"
   into "the host asks a plugin what to do" is a real control-flow change, easy to get subtly
   wrong in ways tests will not catch.
4. **Some hooks sit in combat resolution paths** (weapon-bank context, overload heat damage,
   entity destroy). A generic emitter with per-event iteration and try/catch is not free there,
   against a documented 130 ms p95 ceiling.

---

## 6. Recommendation

**Hard-port first, seam second — as separate phases.**

1. Complete the hard port. Get the 65 `verify*.js` scripts green.
2. *Then* seam-ify the 103 dispatch-shaped call sites and the 74 top-level definitions, with the
   suite green underneath.

This sequencing is the whole recommendation. It turns the risk into a manageable one: the verify
suite becomes a regression net for the refactor, instead of something you are trying to get
passing *while* refactoring. Doing both at once means debugging two unknowns simultaneously —
which is where buggy ports actually come from, more than from the seam work itself.

Expected outcome: **610 hooks → roughly 200–250**, for about **+20–30%** over a straight port.
The next version bump goes from reconciling 610 sites to reconciling ~250, most of them
one-liners.

Leave the ~140 entangled hooks inline. They are 2–3 lost anchors each — cheap to re-port by
hand — and they are precisely where a seam costs most and returns least.

### Order of work

| Step | State |
| --- | --- |
| 1. Config schema | **Done** — 15/15 checks |
| 2. Drop in the 136 added files | Not started |
| 3. The 34 zero-loss modified files | Not started |
| 4. The ~25 light modified files (1–2 lost anchors) | Not started |
| 5. The 6 hard modified files, market last | Not started |
| 6. Seam pass (only after 5 verifies green) | Not started |

Work happens in `EveJs/v0.12.6-xeve/`, a copy of `Fresh v0.12.6` under `git init` with
`core.autocrlf=false` so every step is reversible and byte-exact. Both pristine trees are
untouched.

---

## 7. Caveats — what this analysis does not establish

- **Anchor survival proves a hook site exists, not that the semantics hold.** A function that
  kept its name and changed its contract anchors cleanly and still breaks. Treat 86% as a lower
  bound on correctness; the `verify*.js` suite is what actually settles it.
- **The 307 "partial" anchors matched on a majority of context lines, not an exact run.** The 220
  exact and 83 lost figures are solid; the middle band is soft.
- **The Rust market side was measured but not read** — `market-server/src/state.rs` (7,467 lines
  drift), `market-common/src/lib.rs`, `tools/market-seed/src/main.rs`. This is where I would
  expect an unpleasant surprise.
- **Enclosing-function attribution in the hook classifier is crude** — it scans backwards for the
  nearest declaration and falls back to `if` / `for` / `(top)` inside class methods and object
  literals. The 143 distinct-site count is right in magnitude, not exact.
- **Nothing has been run.** Only the config subsystem has been executed and verified. No server
  has been booted with any part of the mod installed on 0.12.6.

---

## Reproducing the measurements

Scripts are in `EveJs/v0.12.6-xeve/tools/xeve-port/`. Paths are absolute constants at the top of
each file; edit them to retarget a future baseline.

```bash
node tools/xeve-port/anchors.js          # §1, §3 - hook-site anchor survival -> anchors.json
node tools/xeve-port/imports.js          # §2 - resolve added-file requires against a target tree
node tools/xeve-port/classify-hooks.js   # §5 - hook shape breakdown -> inline-sites.json
node tools/xeve-port/size-hooks.js       # §5 - inline hook sizing and seam-ability
node tools/xeve-port/extract-schema.js   # §4 - parse CONFIG_ENTRY_DEFINITIONS, diff 3.1 vs mod
node tools/xeve-port/gen-xeve.js         # §4 - regenerate config/schema/xeve.js
node tools/xeve-port/verify-config.js    # §4 - the 15-check config suite
```

`wire-config.js` is a one-shot record of the eight edits applied to `manager.js` and
`schema/index.js`. It asserts each match is unique, so re-running against an already-wired tree
fails loudly rather than double-applying.
