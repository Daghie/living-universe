# The Industry tab

LU Monitor's view of the gather-to-build chain: what an NPC corporation's miners brought in, what it
holds, what it has finished, what is on the line right now, and what it is still short of for its
own pilots.

## What did not exist

Every half of the chain was already built and running, and **nothing showed the line between them.**
Mined ore became a durable deposit and the economy pulse credited it as station stock; industry
installed blueprint jobs against corporation-owned originals and finished them into the same stock;
a loss raised a replacement demand and production credited the hull back. Six subsystems, each with
its own chat formatter printing a paragraph of prose, and no way to ask the one question an operator
actually has: *is this corporation's chain working?*

The chat commands could not answer it, because they are cluster-wide. `formatIndustry` names the
twelve soonest jobs across every corporation in New Eden. `formatStations` gives a fill percentage
per station. Neither groups by owner, and the owner is the only thing that makes the chain one story
rather than six.

## A corporation is the unit, and it always was

The chain has exactly one owner at every step and it is the same one. A corporation owns the
station, its stock sits at that station, its industrialists install the jobs there, and its pilots
are issued the hulls that come out. So the tab groups by corporation and nothing else, and the
corporation list doubles as the navigation: everything beside it belongs to the row you clicked.

**Which is why it is a rail and not a band.** The first version stacked six bands down one page, and
that quietly gave up the thing the design rested on: with four of the five tables below the fold and
the selected row above it, the choice and the answer were never on screen together — the exact
failing that made a selected row better than a dropdown in the first place. So the corporation list
is a 274 px rail with its own scroll, the five bands are five views with one on screen, and the tab
pins the viewport the way Fitting and Map do. The detail arrives whole in one answer, so switching
view is a re-render and not a request.

`livingEconomyIndustry.getStationCorporationID` is the resolution used, rather than a second one
written for the panel — it is the same function that stamps `corporationID` onto every job, so a
station's stock and the jobs run at it cannot be attributed to two different owners.

## Ore is attributed by where it landed, and the crew is joined on

A mining deposit carries `assignedFlightID` and no corporation at all, so ore is attributed by the
station it was delivered to. Who mined it is a *flight*, and a flight is one to a dozen hulls — so
the crew is joined on through `livingUniverseRuntime.inspect.getFlightByID` → `getActorByID` and
reported as a crew rather than as a pilot, bounded at six names with the true count beside it.

Three answers there, kept apart because they mean different things:

| On the page | What happened |
| --- | --- |
| the pilots' names | the flight and its actors are both still there |
| "flight is gone" | the flight was reconciled away — normal after a population resize |
| "crew has stood down" | the flight survived with no actors left in it |

The ore is counted and attributed in all three cases. Losing the crew must not lose the delivery.

## Replacement coverage was already the right audit, one slice short

`livingEconomyRuntime.auditReplacementCoverage(actors)` builds every actor's whole replacement
requirement package and reports which hulls, modules and rounds the world is short of. It takes a
collection of actors, so slicing it per corporation is a grouping rather than a new audit — which is
why "can a corporation track what it is missing for its pilots" cost a grouping function and no new
mechanism. `livingUniverseRuntime.inspect.getReplacementCoverageByCorporation` groups its own actors
by `corporationID` and runs the existing audit once per group, so the per-corporation figures cannot
disagree with the cluster-wide one beyond the rounding in the percentages.

## The factory floor reads like the client's industry window

The Factory view was two plain tables of jobs. The client's industry window is the same data
arranged so a page of it can be read at a glance, and the panel was already most of the way there:
it serves the client's item art, it had a progress bar, and every row carried a typeID. So the view
is now **three lists behind one strip of filters — Blueprints, Facilities, Jobs** — in the client's
own idioms, with four departures, all of them because this is an NPC corporation's library and not
yours:

- **The efficiency bars mean something.** The client fills ME and TE against a nominal maximum.
  These blueprints are being ground toward `BLUEPRINT_TARGET_ME = 8` and `BLUEPRINT_TARGET_TE = 16`
  by the research lane, so the fill is progress to that target and green means arrived. The targets
  ride the payload (`totals.blueprintTargets`) so the panel never copies the planner's constants.
- **Assumed figures are dimmed.** The blueprint authority describes 13 of the 168 producing
  corporations; everywhere else `ensureBlueprintOriginal` invents an original at ME6/TE10. An
  invented original has no `blueprintItemID`, and the row says "assumed original" in grey — an ME6
  the world assumed and an ME6 somebody researched are not the same fact and must not be the same
  colour.
- **Invention is drawn dark**, because the economy runs four activities and a missing tile would
  not say so.
- **Location is a column.** A corporation holds one original and produces at up to 33 stations, so
  "where" is a question the client never has to ask and this one must answer.

The Jobs list leads with the client's countdown-over-bar status cell, which answers "which of these
is nearly off the line" for a page of jobs at once. Two states the client has no word for are kept:
a job whose material ran out reads **stalled** in amber with the error inline rather than as a bar
that is honestly 31% of nothing, and a job past its own finish time — the `remainingMs < 0` case, a
completion the pulse has not settled — reads **overdue** in red rather than as a fake 100%.

Facilities is a group-by of the jobs over the stations the corporation owns, with the system's
security beside each. What the client's facility list says that this cannot is *lines free of lines
installed*: the economy does not cap a station's concurrent jobs the way the client does, so that
denominator would be invented. A station holding blueprints and building nothing reads **idle**,
which is the useful version of the same alarm.

The blueprint list is `livingEconomyInspector.projectIndustryBlueprints`, run for the one
corporation asked for and bounded at 500 rows with the true count beside it. It rides the same
projection the offline reader fills, so it survives a stopped server — the ledger is one of the row
groups `industryOffline.js` already mirrors.

## Losses have a page, and the runtime keeps the log to fill it

The Shortfalls view kept implying a question it could not answer: *what died, where, and to what?*
Every fact existed at the moment of the loss — `buildConflictVictimDescriptor` carried the hull,
corporation and system; `recordShipDestruction` knew conflict from physical; the kill-credit ledger
knew which player landed the final blow — and none of it was retained. The runtime kept eleven
counters (`shipLossesByType`, `byRole`, `byFaction`, conflict against physical, player-credited
against not) and threw the events away.

So the runtime now keeps a **loss log**: `livingUniverseInspector.recordShipLoss`, a bounded ring on
the population state — **500 entries for 30 days, the build log's own terms** — written from
`recordShipDestruction` at both places a hull dies. Each row carries the hull *that died* (read
before the ledger swaps in the replacement), the pilot's name (captured then, because a reconciled
population forgets it), corporation, role, home station, the system the loss happened in, the
cause, the encounter and campaign, who was on the other side (the opposing flight's home
corporation or faction, read off whichever side the victim was not on), and the killer's character
ID when a player is credited. `inspect.listShipLosses` reads it back, narrowed by corporation and
window, with the total before the cut.

The Losses view is a killboard that ends in an invoice. Each row is joined to the replacement
demand it raised — on `encounterID` + `actorID`, the pair the economy already de-duplicates demands
by, and the projection's demand rows now carry both plus `valueISK` — so the row says what
replacing hull and fitting costs in the economy's own number and how far the re-ship has got. A loss
with no demand is shown as "no demand raised", which is the replacement package that failed
validation and exactly what an operator opened the page to find. Rolled up by hull and by system
underneath, with what mostly dies in each system and to what.

**Live only, and it says so.** The log is the runtime's memory; the meta row it persists in is not
one the offline reader mirrors. On a snapshot read the view says the log is not in the game store,
and the button on the sub-nav claims no count.

## Live only, and the page says so

The economy's stock snapshot, job table and ore deposits are the runtime's own memory, and
`tools/lu-monitor/gamestoreRows.js` mirrors 3 of the 14 `npcRuntimeState` row groups — the 11
`livingEconomy*V2` ones are not among them. So unlike the Universe tab there is no game-store half
to fall back to, and a stopped server costs this tab rather than ageing it. Building the offline
half is the mirror work already filed as
`2026-09-01-the-operator-read-model-is-built-three-times`.

Two things the tab therefore has to admit on the footnote line under the chain strip, rather than
drawing as fact:

- **A warming stock cache reports zero** for stock it has not read yet. An empty warehouse drawn
  without that caveat reads as a finding.
- **The replacement audit is up to a minute old.** It is cached, and a page that did not say so
  would look like it was disagreeing with itself between views.

## Two guards, because this runs on the tick thread

Measured on a generated world — **1,684 stations across 168 corporations** — the summary projection
is about **44 ms**, and it runs on the thread that owns the 100 ms tick.

- `getReplacementCoverageByCorporation` caches its audit for 60 s and invalidates on a population
  change, the same terms the cluster-wide `getReplacementCoverageStatus` already used.
- The bridge caches the projection on the same five-second window as the universe status walk,
  **keyed by the corporation asked for**. Without the key, switching corporations inside the window
  would hand back the previous one's tables under the newly highlighted row.
- The detail is a second request rather than part of the poll: `/industry` is the summary rows,
  `/industry?corporationID=<id>` adds one corporation's stock, jobs and deposits. Every station's
  stock for every owner is thousands of rows and the page polls every five seconds.

## Where it lives

| File | What it carries |
| --- | --- |
| `livingEconomyRuntime.getIndustryProjection` | The projection: stations grouped by owner, stock split into materials and products, the job rollups, the deposits. Returns IDs and names no corporation. |
| `livingUniverseRuntime.inspect.getReplacementCoverageByCorporation` | The existing audit, sliced and cached per corporation. |
| `livingUniverseInspector.recordShipLoss` / `listShipLosses`, `livingUniverseRuntime.inspect.listShipLosses` | The loss log: a 500-entry, 30-day ring on the population state, written by `recordShipDestruction` with what the moment knew, read back per corporation. |
| `livingEconomyInspector.projectIndustryBlueprints` | The owner's blueprint ledger as the client draws it, with the invented-original and in-use facts the client never has to state. |
| `_secondary/luMonitor/server.js` — `collectIndustry`, `describeDepositCrew`, `cachedIndustry` | The join: corporation names off the corporation table, the crew off the living universe, the type names off the item registry, and the tick-thread guard. |
| `tools/lu-monitor/bridge.js` — `industry()` | The panel's client. |
| `tools/lu-monitor/panel.js` — `/api/industry` | Straight through to the bridge; no offline merge. |
| `tools/lu-monitor/app/industry.js` | The chain strip, the corporation rail as the navigation, and six views with one on screen — Factory as the client's three lists behind a filter strip, Losses as the killboard. Item icons through the fitting ring's own `thumb()` and `icon/<typeID>`. Written as part of `panel.html`'s inline script; a module of its own since the page was split. |
| `tools/lu-monitor/panelIndustry.test.js` | The tab's own cases: the real module graph, mounted in a `vm` against a fake DOM and a synthetic payload. |

Covered by `server/tests/livingEconomyIndustryProjection.test.js` — the grouping cases need the
world lane, because with no world linked there are 11 authored stations and not one of them has an
owner, so a fast-lane grouping case would assert an empty list and pass forever — and by the
Industry cases in `tools/lu-monitor/bridge_service.test.js`, `bridge.test.js` and
`panelIndustry.test.js` (`npm --prefix server run test:all`).

## What is still open

- **No offline half.** Filed as `2026-09-01-the-operator-read-model-is-built-three-times`.
- **The headquarters is two answers.** The corporation table's registered station is used when it
  has one; otherwise the highest-tier station the corporation owns in the economy, labelled as such
  on the row. The two disagree and only one of them is a fact about the corporation.
- **The page is tested for this tab only.** `panelIndustry.test.js` mounts the module graph in a
  `vm` against a fake DOM, which covers the Industry views and nothing else. The general problem is
  still `2026-08-27-panel-html-has-no-tests`, and the split since made it a smaller one: the harness
  is `panelDom.js` now, and a tab is a module a test can mount on its own. `appModules.test.js`
  covers the whole of `app/` for the one failure the split introduced, which is a module using a
  name it never imported.
