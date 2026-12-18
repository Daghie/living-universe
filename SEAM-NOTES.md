# Extension host seam pilot

What got built, what it moved, and why the moving part was taken back out. The pilot converted the
six Living Universe hook points in `server/src/space/runtime.js` from mod-specific calls into stock
emission points, measured whether that made the next EveJS upgrade cheaper, and then reverted the
conversion.

**It did not make the upgrade cheaper.** 137 lines of mod code left `runtime.js` and the hunk count
stayed at 35. The conversion also created a failure mode that did not exist before, and 137 lines
did not pay for it. Both numbers are below, and
[what the metric got wrong](#what-the-anchor-metric-could-not-see) is the part worth carrying
forward.

`space/runtime.js` is back to its pre-conversion bytes. The host, the harness and the measurements
stayed. The suite held at 51 of 53 through every step, with no PORT failures, before and after.

## Status

| Piece | State |
| --- | --- |
| Extension host (`server/src/extensions/`) | Kept, 14/14 checks (`scripts/verifyExtensionHost.js`) |
| Boot wiring (`runtimeContext.extensions`) | Kept |
| Characterization harness | Kept, 6 hooks captured, drift detection proven |
| Six hooks converted | **Reverted.** Built, measured, removed |
| Census of the other 55 `.js` files | Kept (`tools/xeve-port/seam-census.json`) |

Nothing registers against the host today. It is 122 lines waiting for the first thing that wants a
clean hook, and the two boot blocks under [next targets](#next-targets) are the candidates.

## What was built

Three files, no build step, no core edit to reach them.

`extensions/points.js` declares the six point names and freezes them. The host rejects any name
not in that set, at registration and at notify. This matters more than it looks: a mistyped point
name in a `notify()` is a silent no-op. The mod stops working and nothing reports it. Declaring the
names turns that into a throw at boot.

`extensions/host.js` implements two kinds of hook. `notify(point, a, b, c)` fans out to every
listener and swallows each one's exceptions, so a broken mod listener cannot take down a tick.
Arity is fixed at three arguments on purpose. Rest args would allocate an array on every call, and
these fire inside the 100 ms space tick. `resolve(point, fallback, a, b, c)` lets one provider
replace a stock value and falls back to the stock value if the provider throws. Nothing uses
`resolve` yet. It is there because the design called for it, and it is tested.

`extensions/index.js` exports a process-wide singleton. `space/runtime.js` reaches it with a
top-level require, the same way it reaches `config` and `log`. Threading a context through 56,000
lines was never an option.

Living Universe registers from `server/src/_secondary/xEveRuntime/server.js`, which
`secondaryServiceLoader` discovers with no core edit. That is the part of the design that works
exactly as advertised. Registration ordering holds too: `server/index.js` calls
`loadSecondaryServices` at line 229 and first requires `space/runtime` at line 258, so every
listener is in place before the first tick.

### Verified

`scripts/verifyExtensionHost.js` runs 14 checks: notify with no listeners, three-argument delivery,
one listener throwing without stopping the next, undeclared names rejected at both registration and
notify, non-function listeners rejected, resolve returning fallback and provider result, resolve
falling back when the provider throws, a second resolver rejected, `POINTS` frozen, the singleton
sharing that same `POINTS`, and `runtimeContext` carrying the host both explicitly and by default.

## What was converted, and why it was reverted

Six hooks, in five diff hunks. The two hireling scene functions sit next to each other and share
one hunk.

| Hook | Point | Lines in `runtime.js` |
| --- | --- | --- |
| Hireling scene observed and unobserved | `space.scene.observed`, `space.scene.unobserved` | 67 |
| Family estate entity destroyed | `space.entity.destroyed` | 24 |
| Employer session detaching | `space.session.detaching` | 29 |
| Ambient traffic tick | `space.tick.ambient` | 32 |
| Runtime performance telemetry | `space.tick.telemetry` | 7 |

`runtime.js` now carries one require and nine notify calls in place of all of it.

Measured against pristine `Fresh v0.12.6`:

| | Before | After |
| --- | --- | --- |
| Added lines | 824 | 690 |
| Removed lines | 7 | 7 |
| Hunks | 35 | 35 |
| File length | 55,986 | 55,849 |

The plan predicted roughly 9 hunks would close. None did. Three of the five hooks were inline
`try`/`catch` blocks sitting at their own call sites, so converting one shrinks its hunk to a single
line without closing it. The two top-level function definitions did vanish, and that gain was spent
on the new require line and on hunk A4 splitting in two once the ambient block shrank away from the
`livingUniverse` block beside it.

Two details of the conversion were worth knowing because the plan's draft got them wrong. The
employer detach block checks `result.success === false` and logs a hireling stand-down warning; that
check had been dropped in transcription. And every moved block kept its original `[SpaceRuntime]`
log prefix. Renaming those to `[xEveRuntime]` would read tidier and would silently break anyone
grepping server logs. Both matter again if anyone repeats this.

### Why it went back out

The 134 lines that stopped conflicting were real. They cost a failure mode that was not.

Before the conversion each of the six hooks was inline at its own call site with its own
`try`/`catch`. One hook breaking left the other five running. After it, all six registered from one
`exec()` in `_secondary/xEveRuntime/server.js`, and `secondaryServiceLoader` wraps each service in a
try/catch that logs one line and continues. A single bad require in that service therefore killed
all six hooks at once, silently, while the server booted normally. Failure isolation went from six
independent sites to one.

That is a poor trade for 134 lines in one file, when the hunk count that drives merge effort did not
move at all. So `space/runtime.js` went back to its pre-conversion bytes: 1,908,874 bytes, 55,953
CRLF lines and 33 LF lines, 824 added lines against `Fresh v0.12.6`, 35 hunks.

The host and the harness stayed, because neither carries that risk. The host does nothing until
something registers. The harness is test-only, and it captures the same 6 calls across the same 6
hooks whether the hooks are called directly or routed through the host, which is a useful thing to
have proven.

Anyone repeating this should register each hook module in its own `try`/`catch` inside `exec()`, so
one bad module cannot take the others down. That restores the isolation the inline blocks had, and
it is the first thing I would change.

### Verified

`scripts/characterizeSpaceRuntimeHooks.js` captures which hooks fire and with what argument shapes,
then compares later runs against that baseline. Nothing else covers the hook contract: the 53
`verify*.js` scripts test mod features, not whether `runtime.js` still calls out at the right
moments. It reported 6 calls across 6 hooks before the conversion and the same 6 after each of the
three conversion steps.

Getting all six hooks to fire took four fixes the plan did not anticipate:

- `destroyCombatEntityForTesting` lives on `runtimeExports._testing`, not on the runtime.
- The family estate hook only runs past a successful destruction. A dynamic ship entity with no
  owning session and no gameStore item fails the wreck path with `OWNER_CHARACTER_REQUIRED` and
  takes the transient fallback, which reaches the hook.
- The observe and unobserve drivers cancelled each other while they shared Jita. Attaching leaves a
  session in `scene.sessions`, and the unobserved hook only fires when that map empties. The
  unobserved driver uses Perimeter now.
- `runtime.js` starts a 100 ms interval the moment it loads. Left running, it fires the two tick
  hooks on its own schedule and the captured call count depends on how long the process took.

A harness that cannot fail is worthless, so that was checked too. Deleting one call site trips the
hook-set assertion and exits 1, and `runtime.js` restores byte for byte at 1,908,874 bytes.

One caveat on reading a failure from it. Arguments are fingerprinted as whole object key sets, so
adding a field to `Scene` or to the runtime singleton will trip it. That sensitivity is the point,
but it means a red harness is worth reading before it is worth believing.

## What was not converted, and why

`tools/xeve-port/seam-census.js` scores every hunk in every modified `.js` file. A hunk is Group A
if it only adds lines and carries a Living Universe config gate or a `lazyRequire`, which means the
mod already decides at runtime whether to act and that decision can move to a listener. Group B
only adds a top-level declaration. Group C is everything else, and always anything that removes a
stock line, because a deletion has no off state and cannot be expressed as an emission point.

Across 56 modified `.js` files and 555 hunks: **A=7, B=57, C=491.** Seam-able share, 1.3%.

Five of those seven Group A hunks were in `space/runtime.js` and this pilot converted all of them.
**Two remain in the entire mod.**

Group B was deferred as planned. Those 57 hunks are top-level declarations that cost almost nothing
to hand-merge, and seaming them buys nothing at the next release.

Group C deserves a correction, because the design spec called it "unconditional rewrite of stock
combat presentation" and the measurement disagrees. In `space/runtime.js`, only 6 of the 26 Group C
hunks remove any lines at all, and the whole file deletes **7 stock lines**. The mod is not
rewriting this file. It is inserting into it, in volume, without flags. The largest single hunk adds
376 lines and removes none.

That distinction changes what a seam would have to be. Un-flagged inserted code cannot hide behind
one emission point, because stock paths call into it at many places, and each of those would need
its own point. The blocker is not that Group C is unconditional. It is that the code has no single
entry to emit from.

The classifier has a known blind spot worth fixing before anyone leans on it. Group B requires the
first non-blank added line to start a declaration, so a leading comment defeats the test. That 376
line hunk is a pure top-level insertion and scores C only because it opens with a `//` comment.

## What the anchor metric could not see

`space/runtime.js` was picked for this pilot by the anchor metric, which counts where the mod hooks
into stock code. On that ranking it comes first by a wide margin. It is close to the worst possible
seam target.

Anchors count *where* a mod hooks in. Seam-ability depends on whether the hook is *optional*. Those
are different questions and the anchor metric cannot tell them apart. A five-line grep for
`config.livingUniverse|config.industrial|lazyRequire(` over the mod's patch files answers the second
one in seconds, and it would have shown 7 seam-able hunks in the whole overlay before any of this
was built.

I would still build the host. It is 122 lines, it is tested, and `_secondary/` registration works.
But it should have been sized against 7 hunks, not against a file with 35.

## The tooling hazard

Two traps, both cheap to hit again.

Sixteen `tools/xeve-port` scripts hardcoded the live port path. That landed in the play tree as
commit `a01db01` before this clone was taken, so both trees carry the fix. Any future sandbox should
confirm it rather than assume it.

Line endings bit three times, in exactly the way `CLAUDE.md` warns about. `runtime.js` is mixed,
55,953 CRLF lines and 33 LF lines, and every whole-file edit flattened those 33 to CRLF. The flattened
lines were at 32440 to 33133, nowhere near any change, and `git diff` on line content shows nothing:
a CRLF line carries its CR into the diff text, so an ending-only change reads as an ordinary
removal plus addition. `node tools/xeve-port/restore-eol.js <file>` fixed it every time. Run it
after any edit to a mixed file, and count bytes to confirm.

## Next targets

The two remaining Group A hunks are both boot-time startup blocks, and neither wants an extension
point.

`server/index.js` adds 81 lines starting the live-events scheduler and the X-Eve economic kernel,
each gated on its own config flag. `server/src/network/tcp/index.js` adds 22 lines bootstrapping the
family estate, gated on `config.familyEstateEnabled`.

Both are startup work that runs once. Neither needs a new point in `points.js`, because
`_secondary/` already covers this case: a `server.js` exporting `{ enabled, serviceName, exec }`
would carry both with zero core edits. That is a small, real win and it is the one I would take
next.

Both should register each hook in its own `try`/`catch`, for the reason in
[why it went back out](#why-it-went-back-out).

Beyond those two, the census says stop. 98.7% of the mod's hunks are not seam-able by this
definition, and the overlay plus `xeve-patch` is the right long-term shape for them. The host owns
no hooks today. It is worth keeping for whatever gets written next, not for what already exists.

## Can the mod ever stop touching core files?

Yes, and I would not do it that way. This is the question the seam pilot was really about, so it
deserves the measured answer rather than the one the pilot's own scope implies.

`classify-hooks.js` puts 419 of the 555 hunks inside stock function bodies, spread over roughly 143
distinct stock functions. Extension points cannot reach inside a function body, which is what capped
this pilot at 7 hunks. A `_secondary/` service can replace a whole stock function at boot, and a
replaced function can contain anything. So zero core edits is reachable: the mod ships its own copy
of about 143 stock functions and swaps them in at startup.

Treat 143 as approximate. The tool walks backwards to name the enclosing function and sometimes
lands on `if` or `for`, so the real count of distinct functions is near it, not exactly it.

The reason to refuse is the same number. Today, when EveJS changes one of those functions, git
raises a conflict and you resolve it. Under function replacement the mod never touches the file, so
git says nothing and the mod keeps running its stale copy of a function stock has moved on from. You
find out in play, not at merge time. That trades 66 visible merges for 143 invisible ones.

Two things keep this in proportion. 136 of the mod's 202 files are already new files that touch no
core code, so the problem was never the whole mod, only the 66 modified ones. And the git-tag path
in `CLAUDE.md` already reconciles those 66 in one pass from `stock-0.12.6`, which cuts the real cost
without changing the mod's shape at all. That path needs none of this work.

The figure that would settle it, and that nobody has measured: how many of those 143 functions
EveJS actually changed between 0.12.3.1 and 0.12.6. That is how often the silent drift would bite.
