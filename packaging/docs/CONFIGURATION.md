# Configuration

The patch installs an X-Eve profile that is loaded automatically by the ordinary
EveJS server. Starting `Play.bat` or `StartServer.bat` enables the Living
Universe, economy, conflict, industrial crews, live events, family estate, and
X-Eve with 5,000 persistent pilots. No X-Eve-specific launcher is used.

## Where to put your settings

**Two files are yours to edit.** Both survive install, verify, repair and
uninstall:

- **`evejs.config.x-eve.local.json`**, at the EveJS root — a flat override
  fragment holding only the settings you want to change. Create it if it is not
  there. The patch never ships it, so the installer cannot see it at all.
- **`config/xeve.json`** — the seed file of X-Eve settings, nearly all at their defaults (a few differ, and the server adds any
  key it lacks at start-up). The
  patch writes it once, when it is not already there, and never touches it
  again. Edit it in place if you would rather work from the full list than an
  override fragment.

`EVEJS_*` environment variables work too, and beat both.

**One file is not yours: `evejs.config.x-eve.json`, the installed play profile.**
It is hash-verified, and a new release updates it, which is why the patch keeps
ownership. Editing it means `xeve-patch uninstall` refuses to run until you
`xeve-patch repair` — and repair restores the shipped copy, discarding your
changes. Put the same values in `evejs.config.x-eve.local.json` instead; it wins
over the profile anyway.

## Economy saves only what changed

`livingEconomyDeltaPulseEnabled` (default `true` since b35; absent = on) makes the living economy save only the rows
its pulse changed, instead of re-checking every row after every pulse. A big world sees fewer save hitches (the
slowest economy save slice measured 37 ms against 499 ms at 10,000 pilots). A full save of every row still runs every
10 pulses (`livingEconomyFullRestateEveryPulses`, default `10`, 1-1000, about 2.6 minutes) and at shutdown, so a hard
crash loses at most about 10 pulses of an unnamed change. Set `livingEconomyDeltaPulseEnabled` to `false` to go back to
saving everything every pulse.

## Optional NPC station trading

`livingEconomyStationTradingEnabled` defaults to `true` since bundle 26 (it needs the living economy). It makes
specialist NPC factions pay for shortages, list reserve-protected surplus and
collect remote purchases with existing haulers. It preserves existing money and
stock; it never reseeds the market. Fresh faction treasuries use
`livingEconomyStationTradingStartingCapitalISK` (50 million ISK) and a once-daily
`livingEconomyStationTradingDailyAllowanceISK` (5 million ISK, or zero for no
allowance). Missed days do not accumulate.

`livingEconomyPirateProcurementEnabled` (default `true` since b30, needs station trading)
lets pirate factions post funded buy orders at their own stations, paid from their
own wallet. `livingEconomyPirateProcurementPremiumPercent` (default `10`, 0-50) is
the low-sec premium over an empire bid. Each review caps the bid below 98% of the
region's lowest ask at that moment; with no ask the premium applies uncapped.

`livingEconomyMarketSideSurplusHaulEnabled` (default `true`, needs station trading) carries faction goods that sit at a
side station of a system, and that the sale review could list, to the system's main station on real faction
hauler jobs (lowest priority, at most 8 offers per pass and 8 jobs at once). Only the kinds enabled in
`livingEconomyFactionSurplusCategories` move (minerals, ice products, moon materials above their tier quota,
finished goods); factory inputs, reserves, spare fits, minerals refined for a factory request, ore and datacores never do. Off: side-station stock stays where it is.

`livingEconomyMarketImportsEnabled` (default `true`, needs station trading) lets an
empire station that has been short of a good for 24 hours of server time buy it in a
nearby region of its own high-sec space (at most 12 jumps) and bring it home with an
idle faction hauler; at most 20% of a faction's haulers do this at once.
`livingEconomyCrossFactionTradeEnabled` (default `false`, needs market imports) lets an empire station short for
the same 24 hours buy a friendly empire's faction surplus (Amarr-Caldari, Gallente-Minmatar) at one of that empire's 2 nearest bases (at most 12 jumps)
and fetch it with its own hauler through the two empires' high-sec: at most 2 open trips, half of one sell order and
10% of spendable cash per faction per world day. Turning it off stops new trips; open ones finish.
`livingEconomyDeadStockMarkdownEnabled` (default `false`, needs surplus sales)
relists a faction surplus sell order that sold nothing for 7 days about 10% cheaper,
at most 5 times, never below half its normal price or what the faction paid.

`livingEconomyMarketEscortedRoutesEnabled` (default `true` since b30, needs station trading) lets
an empire faction buy from a sell order at an NPC station in low-sec (at most 12 jumps,
never through null-sec) and fetch it with its own hauler and a wing of its freight escort.
`livingEconomyMarketEscortGiveUpMinutes` (default `30`, 0 = wait for ever) calls a pick-up
off and refunds it when no escort comes; `livingEconomyMarketLowsecPickupsPerFaction`
(default `2`) limits open low-sec pick-ups per faction;
`livingEconomyMarketLowsecPickupPriceLimit` (default `1.1`) is the most it pays as a
multiple of the faction's valuation; `livingEconomyMarketLowsecLossCooloffHours` (default
`24`) stops pick-ups at a station where a pick-up hauler was lost.

`livingEconomyMarketPirateHaulersEnabled` (default `false`, needs escorted routes) lets a
pirate faction buy from sell orders and fetch the goods with its own hauler: in its own
null-sec home region without an escort, or at a low-sec NPC station with one of its own
escort wings, under the same low-sec limits. `livingEconomyMarketPiratePickupDailyCashPercent`
(default `1`, 0-5, 0 = none) is the most its pick-ups spend in a day, as a percent of its
cash at its first pick-up of that day.

`livingEconomyBuildToOrderEnabled` (default `false`, needs station trading) lets a faction
build for a player buy order for a T1 item at one of its factory stations when the price is at
least `livingEconomyBuildToOrderMarginPercent` (default `15`) above its material value, from
spare factory slots and materials already there, and sell the built units into that order;
`livingEconomyBuildToOrderDailyLimit` (default `3`) orders per faction per day. While a player's order waits, one factory job
slot is kept free for it.

`livingEconomyMarketFreightFeesEnabled` (default `true`, needs station trading) charges a
faction a freight fee when its hauler brings home goods bought at another station:
`livingEconomyMarketFreightFeeBaseIsk` (default `50000`) plus jumps x cargo m3 x
`livingEconomyMarketFreightFeeRatePerM3Jump` (default `5`). The ISK leaves the game. At most 5% of
the delivered value per trip and 0.25% of spendable cash per faction per day.

`livingEconomyTradeWarsEnabled` (default `true` since b33, needs faction surplus sales) lets an empire faction
at war in a region run a 7-day market campaign there (undercut the enemy's faction offers, pay a
premium for goods the enemy buys) on a budget of 2% of its spendable cash.

`livingEconomyTradeWarBorderTensionEnabled` (default `true`) acts only while `livingEconomyTradeWarsEnabled` is
on (default `true` since b33, so a default install now runs both). It lets a war
start when both empires keep armed patrols at the same low-sec border gate at two hourly checks within 24 hours;
high-sec gates never count. Off: only conflict engagements between empires start a war.

`livingEconomyFactionOrderExpiryEnabled` (default `true` since go1q 74, 6 Dec 2026)
makes faction market orders expire after 30 days like player orders; older long buy
orders get 30 days from the first pulse plus 0-7 days by order, so they run out over a week.

Every faction treasury receives `livingEconomyFactionOpeningGrantISK` (10 billion
ISK) once, at the next start on an existing world or when a new world opens the
treasury; changing it later grants nothing more. The wartime buy-order subsidy no
longer exists. `livingEconomyFactionTreasuryEnabled` (default `false`) splits each
treasury into regional shares with a central reserve and an emergency budget, and
stops new start-up seed stock. `livingEconomyFactionSurplusSalesEnabled` (default
`true` since b30) lets the nine factions list surplus at their factory stations: `datacore`, `mineral`, `ice`, `moon` and `finished`
by default since b30; `livingEconomyFactionSurplusCategories` narrows the list. Both need station trading on. Turning surplus selling
off again takes the factions' open surplus sell orders off the market within a few passes (free, goods
back in faction stock; the broker fee already paid is not refunded).

Back up both game and market databases together before changing these switches.
Disabling the flag stops new trading while existing orders and collections recover;
a rollback must restore both databases from the same stopped-server backup.

`livingEconomyLocalPricing` (default `auto`; `on` or `off` overrides) prices goods by distance and
danger and opens a new world with a small mineral stock at the stations that use it. `auto` is on for a
world created now and stays off for an existing one. [Rules](../../docs/LOCAL-MARKET-PRICES.md).

## Resolution order

Each later source wins over the ones above it:

1. Schema defaults, compiled into the server.
2. `config/xeve.json`, alongside the other `config/*.json` domain files.
   **Yours.** The server creates it if it is missing and adds any setting a new
   release introduced, so it stays complete without the installer touching it.
3. `evejs.config.x-eve.json` — the installed play profile. **Patch-owned**, and
   the reason the shipped feature gates are on.
4. `evejs.config.x-eve.local.json` — yours. Never supplied, never verified,
   never removed.
5. `EVEJS_*` environment variables.

Because the profile at step 3 sits above `config/xeve.json`, a setting the
profile names cannot be changed by editing `config/xeve.json` — use the local
override at step 4 for those. The profile is listed under
[Installed play profile](#installed-play-profile) below.

The old flat `evejs.config.json` and `evejs.config.local.json` are **not** live
layers. If they exist, the server migrates them into `config/*.json` once on
startup and archives the originals under `_local/config-backups/`.

A setting that a release retires is ignored rather than rejected, so a settings
file written against an older version still starts the server. A key that is
simply misspelled is still refused, by name.

Local configuration, credentials, addresses, certificates, and databases should
never be committed to this patch repository.

## Installed play profile

The installed profile uses these principal values:

| JSON key | Source default | Installed value |
| --- | ---: | ---: |
| `familyEstateEnabled` | `true` | `true` |
| `livingUniverseEnabled` | `true` | `true` |
| `livingEconomyEnabled` | `true` | `true` |
| `livingConflictEnabled` | `true` | `true` |
| `livingConflictCampaignsEnabled` | `true` | `true` |
| `livingConflictProtectionEnabled` | `true` | `true` |
| `livingConflictRoamingEnabled` | `true` | `true` |
| `industrialHirelingsEnabled` | `false` | `false` |
| `industrialMiningCrewsEnabled` | `true` | `true` |
| `liveEventsEnabled` | `true` | `true` |
| `xEveEnabled` | `true` | `true` |
| `xEveMaxJobsPerPass` | `32` | `32` |
| `livingUniversePopulationSize` | `10000` | `10000` |
| `livingUniverseOreAnomalyMiningPercent` | `50` | `50` |
| `livingUniverseSoloPilotPercent` | `50` | `50` |
| `livingUniverseStockCustodyBounded` | `true` | `true` |
| `livingUniverseMaxMaterializedPerSystem` | `128` | `128` |
| `livingUniverseMaxMaterializedGlobal` | `360` | `360` |
| `livingUniverseMaterializationsPerTick` | `6` | `6` |

Persistent pilots appear in the Local roster for their current solar system.
Pilots in a gate-transition window are intentionally hidden until their arrival
is committed, so they do not appear in two systems at once. The 10,000-pilot
population is distributed across New Eden; it is not placed in one Local list.

The setting is a ceiling for fleet pilots. Unplaceable roles and partial fleets
leave unused budget instead of creating shuttles. Freight includes two escorts
per hauler, so the same ceiling supports fewer simultaneous cargo runs. All fresh
fleets start docked. The scripted `ambientTrafficEnabled` demo is suppressed
while Living Universe runs.

X Command configuration is not part of this profile or repository. A future
X Command release will be a separate overlay on these core services.

## Optional lower-capacity override

On a lower-capacity host, create `evejs.config.x-eve.local.json` at the EveJS
root with a small override such as:

```json
{
  "livingUniversePopulationSize": 1000,
  "livingUniverseMaxMaterializedPerSystem": 48,
  "livingUniverseMaxMaterializedGlobal": 120,
  "livingUniverseMaterializationsPerTick": 2
}
```

This file is an override fragment: a flat object of setting names, with no
section nesting. Only include values you want to replace. Restart the normal
server after changing it. Nothing else needs doing — no reinstall, no repair.

## Principal feature gates

| JSON key | Environment variable | Installed | Purpose |
| --- | --- | ---: | --- |
| `ambientTrafficEnabled` | `EVEJS_AMBIENT_TRAFFIC_ENABLED` | `false` | Small authored convoy pilot, separate from the distributed population. |
| `livingUniverseEnabled` | `EVEJS_LIVING_UNIVERSE_ENABLED` | `true` | Persistent pilots, virtual travel, and observed materialization. |
| `livingEconomyEnabled` | `EVEJS_LIVING_ECONOMY_ENABLED` | `true` | Conserved regional stock, mining, hauling, procurement, and production. |
| `liveEventsEnabled` | `EVEJS_LIVE_EVENTS_ENABLED` | `true` | Deadline-driven optional event framework. |
| `xEveEnabled` | `EVEJS_X_EVE_ENABLED` | `true` | Experimental economic kernel and adaptive scheduler. |
| `familyEstateEnabled` | `EVEJS_FAMILY_ESTATE_ENABLED` | `true` | Optional shared-corporation estate and restoration flow. |

Some dependent settings default to `true`, but remain inert while their parent
feature gate is off. In particular, conflict settings do nothing without the
Living Universe, and estate logistics require the estate plus the relevant
economy and traffic systems.

## Population and physical presence

| JSON key | Installed | Meaning |
| --- | ---: | --- |
| `livingUniversePopulationSize` | `10000` | Persistent pilot count: `1000`, `2000`, `3000`, `4000`, `5000`, `10000`, `15000` or `20000`. Any other value is refused at start-up. Above 5,000 the server needs much more memory and a new world takes longer to start. Every size gives each NPC corporation one flight of every role. A start at a different count grows or shrinks the saved world evenly across factions and roles. The LU Monitor Sandbox card "AI pilots living in your world" saves 5,000, 10,000, 15,000 or 20,000 to `evejs.config.x-eve.local.json` for the next start. |
| `livingUniverseMaxMaterializedPerSystem` | `128` | Maximum physical simulation in one occupied system. |
| `livingUniverseMaxMaterializedGlobal` | `360` | Shared global physical-NPC budget. |
| `livingUniverseMaterializationsPerTick` | `6` | Flight groups allowed to materialize per one-second scheduler pass. |
| `livingUniverseGenesisSliceMs` | `250` | Start-up only: milliseconds per second spent building or loading the AI pilot population, so the server does not freeze once. `0` builds it all in one go. |
| `livingUniverseSchedulerBudgetMs` | `8` | Smallest work budget a living-universe pass gets for due flights, and the most one call of the flight step may use in one tick. |
| `livingUniverseMaxDueFlightsPerTick` | `64` | Maximum unobserved flight transitions handled per call of the flight step; a pass calls again while flights are due and its budget lasts. |
| `livingUniverseFlightBudgetPerThousandMs` | `15` | Due-flight work time per second per 1,000 flights (0-200); `0` = the fixed budget above per pass. |
| `livingUniverseTickSliceMs` | `10` | How much of one 100 ms tick the once-a-second pass may use (0-50); a late pass gets up to 3 times this. `0` = the whole pass in one tick. |
| `livingUniversePilotSyncBatchSize` | `128` | Maximum changed synthetic Local records synchronized per pass. |

A larger persistent population is comparatively cheap while virtual. Physical
caps, scene entry, combat, and player-observed behavior are more expensive.
Increase population and physical caps independently.

The installed profile starts at 5,000. If it does not stabilize on a particular
host, use the private override to step down to 4,000, 3,000, 2,000 or 1,000 before
changing the physical caps. A maximum accepted configuration value is not a
capacity promise for a particular host.

`livingNpcLockBalanceEnabled` (default `true`, since bundle 29) makes every NPC take at least 2.5 s to lock a
target, and sentry guns and towers lock by the target's size (about 4.4 s on a Rifter, 2.5 s on anything bigger
than a cruiser). Players' own lock times are unchanged; `false` restores the stock EVE lock times.

## Economy controls

| JSON key | Default | Meaning |
| --- | ---: | --- |
| `livingEconomyPulseSeconds` | `15` | Interval between bounded economy passes. |
| `livingEconomyWorkBudgetMs` | `4` | Maximum synchronous work slice before yielding. |
| `livingEconomyStockReconcileBatchSize` | `320` | Minimum stock rows checked from one region per pulse. |
| `livingEconomyFullStockReconcileSeconds` | `14400` | Four-hour target for a rolling full stock review. |
| `livingEconomyRoutePlanningSeconds` | `300` | Minimum interval between universe freight-opportunity rebuilds. |
| `livingEconomyMaxActiveJobs` | `320` | Global reserved or in-transit freight cap. |
| `livingEconomyMaxJobsPerPulse` | `24` | Maximum new freight reservations per pulse. |
| `livingEconomyMaxActiveIndustryJobs` | `320` | Global persistent NPC industry cap. |
| `livingEconomyMaxProductionRunsPerPulse` | `24` | Maximum new industry jobs installed per pulse. |
| `livingEconomyStockInputProductsPerStation` | `2` | Short products per Manufacturer station that may pull inputs by freight, refining and mining, ranked below replacement demand. `0` disables. |
| `livingEconomyStockInputMaxRowsPerPulse` | `24` | Cap on ordinary stock input requests per pulse. |
| `livingEconomyTelemetryIntervalSeconds` | `600` | Ten-minute economic snapshot interval. |
| `livingEconomyMobilizationEnabled` | `true` | Scales replacement logistics and industry from measured backlog, age, and creation-to-fulfillment pressure. |
| `livingEconomyMobilizationTargetBacklogPackages` | `30` | Backlog at or below which mobilization pressure is zero. |
| `livingEconomyMobilizationFullBacklogPackages` | `120` | Backlog that contributes full package pressure. |
| `livingEconomyMobilizationMaxLevel` | `1` | Operator ceiling for every mobilization ramp. |
| `livingEconomyMobilizationWarTimeScaleFactor` | `0.1` | Full-mobilization time factor for demand-driven manufacturing and its blueprint science. |
| `livingEconomyProcurementWarPremiumMaxPercent` | `150` | Maximum anchor-price percentage NPC buyers offer for replacement-input shortages. |
| `livingEconomyNpcRefineryEfficiencyPercent` | `100` | Global multiplier on the calculated NPC refining yield, frozen on each mining deposit and reprocessing run for replay safety. |
| `livingEconomyOreReprocessingMaxRunsPerPulse` | `8` | Ore-to-mineral conversions a corporation may start per economy pulse. |
| `livingEconomyMiningDemandBlockedMinutes` | `10` | How long a line stays blocked on an unobtainable mineral before miners are sent for the ore. |
| `livingEconomyFactionSmugglerDeliveryMinutes` | `30` | Wall-clock pirate-hull fallback delivery window. |

The normal production time scale remains `1`. Mobilization accelerates only
replacement-driven work and returns toward peacetime as pressure falls; routine
stock production retains its ordinary pacing. `livingEconomyIndustryTimeScale`
is still a global development control and should remain `1` for normal play.

Player sales that match a Living Economy procurement order settle through the
same replay-safe stock path used by NPC supply. The item enters station stock,
the shortage is reduced, and the seller receives the matched payment. War
premium bids are capped below a same-station sell order so the mechanic cannot
be used for immediate local arbitrage.

## Faction hostility

| JSON key | Default | Meaning |
| --- | ---: | --- |
| `livingHostilityEnabled` | `true` | Enables per-player aggression and standing-based target admission for living factions. |
| `livingHostilityMinutes` | `15` | Wall-clock hostility after attacking a living faction; repeat aggression refreshes it. |
| `livingHostilityStandingFloor` | `-5` | Effective faction standing at or below which living forces treat that player as shoot-on-sight. |
| `factionStandingGainOnKillEnabled` | `true` | Allows small standing gains with authored enemies of a destroyed faction. |

Hostility is scoped to the attacking player. Industrial crews and simulated
NPC pilots are not mistaken for player aggressors, and kill-credit records are
short-lived, restart-safe understatements rather than a source of duplicate
standing changes.

## Roaming conflict controls

Roaming conflict is a dependent Living Universe feature. It remains inert
unless both `livingUniverseEnabled` and `livingConflictEnabled` are enabled.
The default caps deliberately create a small set of persistent operations from
the existing pilot and flight population; they do not add another unbounded
population.

| JSON key | Default | Meaning |
| --- | ---: | --- |
| `livingConflictRoamingEnabled` | `true` | Enables deadline-driven pirate, security, patrol, and gate-camp operations under the parent conflict gates. |
| `livingConflictRoamingGroupLimit` | `96` | Maximum persistent roaming operation groups. |
| `livingConflictRoamingWorkBudgetMs` | `1.5` | Enforced synchronous time budget for one roaming-kernel pass. |
| `livingConflictRoamingMaxTransitionsPerTick` | `16` | Maximum due group phase changes processed in one pass. |
| `livingConflictRoamingMaxPresenceChecksPerTick` | `192` | Maximum indexed co-location checks in one pass. |
| `livingConflictGateCampLimit` | `6` | Maximum groups simultaneously holding a gate-camp phase. |
| `livingUniverseGankEnabled` | `false` | Off by default; needs only Living Universe. On: in low and null sec an AI combat wing with a warp scrambler or disruptor (never police) may scan a player down with simulated probes and attack. Nine more `livingUniverseGank*` keys tune it; see `docs/changelog/living-universe-gank.md`. |

Operation deadlines are jittered, and groups meet through indexed
co-location windows rather than an all-pairs scan. A visible gate camp still
uses the ordinary global and per-system materialized-ship budgets. If roaming
work falls behind, reduce the group and camp limits before increasing the work
budget; a larger budget spends more uninterrupted server time and does not
create more physical-scene capacity.

## Off-grid travel acceleration

`livingUniverseOffGridTravelTimeMultiplier` defaults to `1`. A value of `10`
makes eligible empty-system virtual legs advance ten times faster. It does not
speed up a materialized ship or a flight in a system with a connected player
scene. If observation begins during an accelerated leg, remaining time is
rebased to normal timing instead of teleporting the ship.

Use `10` only to shorten development tests. Use `1` for ordinary play,
transit-time validation, balance observations, and performance comparisons.

Environment-variable equivalent:

```powershell
$env:EVEJS_LIVING_UNIVERSE_OFFGRID_TRAVEL_TIME_MULTIPLIER = '10'
```

Remove that process-local override after the test.

## X-Eve admission controls

X-Eve is independently gated in source and enabled by the installed profile.
Its important installed latency values are:

| JSON key | Installed | Behavior |
| --- | ---: | --- |
| `xEveSchedulerBudgetMs` | `2` | Healthy-load work budget per pass. |
| `xEveTickWarningMs` | `120` | Rolling p95 where planning and maintenance defer. |
| `xEveTickOverloadMs` | `130` | Rolling p95 where only small due continuations are admitted. |
| `xEveEmergencyShedMs` | `500` | Single-tick boundary that immediately stops background work. |
| `xEveRecoveryThresholdMs` | `119` | p95 required before the recovery window can begin. |
| `xEveRecoverySeconds` | `5` | Healthy interval required before normal planning resumes. |

Do not raise the warning or overload thresholds to hide a capacity problem.
Reduce physical caps or background work first.

## Change discipline

1. Keep a copy of the last known-good private configuration.
2. Change one capacity family at a time.
3. Warm up the server before comparing telemetry.
4. Compare p95 tick interval, maximum tick work, scheduler backlog, memory, and
   economy throughput.
5. Revert the change if latency or backlog does not stabilize.

See [Performance](PERFORMANCE.md) for the measurement targets.
