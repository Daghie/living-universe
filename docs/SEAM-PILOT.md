# The seam pilot — what happened when we ran it

**State: run, measured, and reverted. Do not restart the plan.** The extension host was built and
kept. The six conversions it existed to prove were made, measured, and taken back out.

Current work adds [six events for new mods](MOD-API.md#events-for-new-services) alongside
existing dispatch. It does not repeat the conversions recorded below. Live event-cost
qualification remains open.

Read this before [SEAM-REFACTOR.md](SEAM-REFACTOR.md). That document is the design, and its central
cost estimate does not survive contact with the measurement below.

Worked detail, commit by commit, is in `dev/SEAM-NOTES.md`. This file carries the part
that outlives the branch.

## The one-line result

Converting 5 of `space/runtime.js`'s 35 hunks to extension points moved 137 lines out of the file
and left the hunk count at 35.

## What survives in the tree

| Thing | Where | State |
| --- | --- | --- |
| Extension host, 122 lines | `dev/server/src/extensions/` | Kept, 14/14 checks, nothing registers against it |
| Boot wiring | `runtimeContext.extensions`, `server/index.js` | Kept |
| Characterization harness | `server/scripts/characterizeSpaceRuntimeHooks.js` | Kept, 6 hooks, drift detection proven |
| Seam census | `tools/xeve-port/seam-census.js` | Kept |
| The six conversions | `space/runtime.js` | **Reverted**, byte-identical to before |

The suite held at 51 of 53 with no PORT failures throughout, before, during and after.

## The three claims in SEAM-REFACTOR.md that need correcting

### "610 scattered edits become roughly 150 stable ones. Still a large win."

This is the load-bearing claim and it is wrong about the win. An emission point does not remove a
hunk. It changes what the line in the hunk says. Stock EveJS has no `extensions.notify(...)` call at
that spot, so the diff against pristine 0.12.6 still has a hunk there, and someone still has to
place it at the next release.

Measured on `space/runtime.js` against `stock-0.12.6`:

| | Before | After |
| --- | ---: | ---: |
| Added lines | 824 | 690 |
| Removed lines | 7 | 7 |
| Hunks | 35 | 35 |

134 lines stopped being able to conflict, which is real. The number of merge decisions did not
change, and that is what merge effort tracks.

The design's "103 dispatch-shaped hooks, convert to an emission" is not wrong, it is answering a
different question. It counts call sites short enough to become a one-line notify. The seam census
counts places where the mod's *decision* is gated and can leave the file entirely. There are 7 of
those in the whole overlay, 5 of them in this one file. Both counts are correct. Only the second one
predicts anything about upgrade cost, and it predicts almost nothing available.

### "Group C is unconditional rewrites of stock NPC combat and presentation"

Mostly it is unconditional *insertion*, which is a materially different problem. `space/runtime.js`
deletes **7 stock lines** in total, and only 6 of its 26 Group C hunks remove any line at all. The
largest single hunk adds 376 lines and removes none.

The design already noticed this about that specific 376-line block and called it the cheapest kind
of hook to port. That observation generalises to almost all of Group C.

It also changes why Group C resists seaming. The blocker is not that the code has no off state. It
is that inserted code inside a function body has no single place to emit from, so each insertion
would need its own point.

One caveat on the census tool: Group B requires the first non-blank added line to start a
declaration, so a leading comment defeats the test. That 376-line hunk scores C only because it
opens with a `//` comment. Fix that before leaning on the B and C split.

### "Risk 2: nothing would catch it"

Addressed, and worth keeping. `characterizeSpaceRuntimeHooks.js` captures which hooks fire and with
what argument shapes, and fails on drift. It reported the same 6 calls across 6 hooks before the
conversion, after each of the three conversion steps, and after the revert. Deleting a call site
trips it and exits 1.

Two things to know before trusting a red result. It fingerprints plain arguments as key sets; the space
runtime, a scene, a session and an entity are typed tokens (an entity also lists the keys its hook reads),
so a new field on a scene or the runtime no longer trips it (#129). And driving all six hooks needed
four fixes worth re-reading in `SEAM-NOTES.md` if anyone rebuilds it, the sharpest being that
`runtime.js` starts a 100 ms interval on load, which fires the tick hooks on its own schedule and
makes the capture count depend on how long the process took.

Risk 4, the per-tick cost of a generic emitter against the 130 ms p95 ceiling, was never measured.
The conversion was reverted before it mattered. It is still open if anyone emits from a tick path.

## Why the conversion was reverted

The 134 conflict-free lines cost a failure mode that did not exist before.

Each of the six hooks was inline at its own call site with its own `try`/`catch`. One breaking left
the other five running. After conversion all six registered from one `exec()` in
`_secondary/xEveRuntime/server.js`, and `secondaryServiceLoader` wraps each service in a try/catch
that logs one line and continues. So one bad require killed all six hooks at once, silently, while
the server booted normally. Failure isolation went from six independent sites to one.

That is a poor trade for 134 lines in a file whose hunk count did not move. If anyone repeats this,
register each hook module in its own `try`/`catch` inside `exec()`. That restores the isolation the
inline blocks had and it is cheap.

**Half of that is now the loader's problem rather than yours (2026-09-01).** `secondaryServiceLoader`
no longer logs one line and carries on looking normal. A failed require and a failed `exec()` are
separate stages, both are counted, and a boot that lost a service ends with a critical-alert block
naming the service, the stage and the error — so "one bad require silently killed all six" is no
longer silent. It is still one `exec()`, so the *isolation* advice above stands unchanged: the loader
can tell you a service did not start, and only the service can keep five of its six hooks running
when the sixth breaks.

That was the live defect behind this revert, and it is why the extension host was kept rather than
deleted when the question was put to the user on 2026-09-01. The measurement in this document is the
value here, not the 129 lines — retain existing inline dispatch and use events for new work, with each listener registered independently.

## Can Living Universe ever stop touching core files?

Yes, and I recommend against it.

`classify-hooks.js` puts 419 of the 555 hunks inside stock function bodies, across roughly 143
distinct stock functions. Extension points cannot reach inside a function body, which is what capped
the pilot at 7. But a `_secondary/` service can replace a whole stock function at boot, and a
replaced function can contain anything. So zero core edits is reachable: ship copies of about 143
stock functions and swap them in at startup.

Treat 143 as approximate. The tool walks backwards to name the enclosing function and sometimes
lands on `if` or `for`.

The reason to refuse is that same number. Today, when EveJS changes one of those functions, git
raises a conflict and you resolve it. Under function replacement the mod never touches the file, git
says nothing, and the mod keeps running a stale copy of a function stock has moved on from. You find
out in play, not at merge. That trades 66 visible merges for 143 invisible ones.

Keep two things in proportion. 136 of the mod's 202 files are already new files touching no core
code, so the problem was only ever the 66 modified ones. And the `stock-0.12.6` tag path in
[PORTING.md](PORTING.md#the-baselines-are-tags-not-directories) already reconciles those 66 in one pass, which cuts the real cost and
needs none of this work.

The figure that would settle it, and that nobody has measured: how many of the 143 functions EveJS
actually changed between 0.12.3.1 and 0.12.6. That is how often the silent drift would bite.

## What to do instead

1. **Use the git-tag upgrade path.** Branch from `stock-0.12.6`, drop the new EveJS tree on it,
   commit, merge into `master`. It is the cheapest option available and it exists today.
2. **Move the last two seam-able hunks into `_secondary/` services.** `server/index.js` adds 81
   lines starting the live-events scheduler and the X-Eve kernel; `server/src/network/tcp/index.js`
   adds 22 lines bootstrapping the family estate. Both are once-at-startup work, both are config
   gated, and neither needs a new point in `points.js`. That takes 66 modified files to 64 for real.
3. **Use the host for new work only.** It is built, tested and dormant. Anything written from now on
   can hook cleanly without adding to the 66. Retrofitting what already exists does not pay.

## The trap that will bite the next person

Line endings, exactly as [AGENTS.md](../AGENTS.md) warns. `space/runtime.js` is mixed: 55,953 CRLF
lines and 33 LF lines. Every whole-file edit during the pilot flattened those 33 to CRLF, three
times. The flattened lines sit at 32440 to 33133, nowhere near any change, and `git diff` on line
content shows nothing, because a CRLF line carries its CR into the diff text so an ending-only
change reads as an ordinary removal plus addition.

`node tools/xeve-port/restore-eol.js <file>` fixes it. Run it after any edit to a mixed file, and
count bytes to confirm.
