# Performance and scheduling

How one server keeps thousands of AI pilots going without slowing the game to a crawl.

For files and code, see the [technical page](../technical/60-performance-and-saves.md).

## How it plays

**Most pilots are records, not ships.** The shipped settings ask for 10,000 pilots. The server keeps their records and journeys, and creates real ships only for flights you could watch. See [flight, warp and travel](40-flight-warp-and-travel.md).

**Start-up is spread out (bundle 29).** When the server starts, it builds or loads the AI pilots in short slices of up to a quarter of a second, one after another, before it lets anyone log in. Logins open about 10 to 15 seconds later than before at 5,000 to 10,000 pilots (longer on a new 15,000 or 20,000 world), and the AI pilots are already there when you log in. On a new world's very first start, giving the pilots their ships takes a few seconds more, also before logins open. If this start-up fails or takes more than 2 minutes, logins open anyway and the server finishes it a quarter of a second in every second; until then `/population status` says "Living universe is starting up: pass k of about N", and a departure or battle command answers that it is starting up.

**Regular passes.**
- Space work gets a chance every 100 milliseconds.
- AI population decisions normally run once a second. Since bundle 29 that work is spread over the ticks of the second, about 10 milliseconds per tick (up to 30 when it runs late), so there is no single long hitch each second.
- Flights you are watching are handled first.
- Other flights wait in queues. One go takes up to 64 of them and may use about 8 milliseconds of one tick; since bundle 29 a pass goes again while flights are due and its time lasts, and that time grows with the world: about 15 milliseconds a second for every 1,000 flights, never less than 8.

The time allowance does not cap everything the server does in a pass, so a due flight can still make progress when it runs out.

**NPCs in fights (EveJS 261115.2 base).** An NPC thinks when something happens to it, such as a hit, a lost lock or a timer running out, not on every pass. NPCs that are due go most overdue first. A system with a fight in it gets a larger allowance for NPC thinking: about 8 milliseconds per pass in LU, where EveJS itself uses 20.

**Fewer pauses after a start (1.0.2).** A corporation's first plan after a start now works out its planet prices in small pieces (a new corporation or a free slot can still cost one pause of 0.3 to 3 seconds, once). Creating pirate home ore sites saves once instead of once per site. Corporation explorers wait with new sites while saves are behind. The server log now says how long the X-Eve start took and on what.

**A failed save tries again by itself (EveJS 261115.2 base).** It retries after 4 seconds, then waits twice as long each time, up to a minute, until the save works.

**Arrivals.** Several wings arriving together can appear over a few passes. The normal limit is 6 flights per pass, within a time allowance of about 8 milliseconds. Flights involved with a player, recent arrivals and a player entering a system can change the order or skip the count limit, but not the time check. Busy queues or missing hull stock can delay a flight. Nothing wipes the population automatically.

**Taking turns.** Each module tick opens the shared world records, runs enabled activities in a set order, then saves when due. Only one of the slower activities gets in per pass, the most overdue first. If one activity throws an error, its neighbours carry on. An activity whose setup failed sits that pass out.

**The economy pulse.** A pulse normally starts every 15 seconds. It checks supply, moves work on and records the result. It pauses after about 4 milliseconds of work to let the rest of the server run. So a long pulse can take a while, and a second never starts while one is running. A lasting failure can stall supply work.

**xEve.** This is LU's own event and work scheduler, running beside the economy. It records economic events, checks for repeated deliveries and runs its own jobs, normally once a second with up to 32 jobs. When server ticks run late:

| Tick pressure | What xEve does |
| --- | --- |
| Warning: typical late ticks of 120 ms or more | At most 1 important job, with a tiny time allowance |
| Overload: 130 ms or more | At most 1 important job, with half that allowance |
| Emergency: a single tick of 500 ms or more | Stops its own work |
| Unplayable: 600 ms or more | Stops its own work |

"Typical late ticks" means the slow end of the last 20 ticks (the 95th percentile). xEve needs a warm-up of 20 ticks of history before it can leave its warming state. A single very late tick acts at once: 500 ms or more is an emergency and 600 ms or more is unplayable, without waiting for the 20-tick view. It recovers once ticks stay under 119 ms for 5 seconds. If xEve cannot confirm that events are safely saved, economy production and the normal flight pass can pause, while presence and hostility checks keep running.

**Time dilation.** Time dilation can slow a system's clock down to 10%. **Automatic time dilation is off in the shipped settings.** Slowing xEve's work is a separate thing.

**Empty systems sleep.** A system with no players and no immediate work can sleep until its next deadline, and systems with players keep ticking. The server also shares some reference tables and loads large ones only when needed. This saves work and memory, but no maximum fleet size has been measured from it.

**Lag lines name their cause.** A `[TickGap]` line in the server log names any repeating job that held the game for a quarter of a second or more, instead of ending "cause unknown". Opening a new belt now saves only that belt's rocks, not the whole system's mining state.
**Busy mining no longer pauses the game at each save** (since bundle 24). With many rocks being mined, each save of the mining state used to hold the game for about a quarter of a second (two thirds of a second at worst in one long test). The save is now prepared in small pieces between ticks and still written in one piece; since bundle 25 the pieces are half as big (128 KB), and the saves started when an asteroid belt loads and the moon-belt saves are spread out the same way. `EVEJS_BUDGETED_DIFF=0` goes back to the old way.

**The mining save after an off-grid mining trip is spread out too** (since bundle 26). It was the last mining save still done in one go. Moon belts that wait for a mining save now write one summary line a minute to the server log ("moon belts waiting for a mining save") instead of one line per belt. Since bundle 28 the server log writes one `[MiningHandover]` line at most every 5 minutes saying how long off-grid mining trips waited for that save (typical, slow and worst case); it only reports.

**Economy events with no job no longer hold the game while saves are busy** (since bundle 26, #438). Such an event used to wait up to 5 seconds for the save queue and, when that ran out, skipped the work after it (demand, deposit and stock records), so X-Eve missed the event until the next start. It is now kept and handed to X-Eve at the next economy pulse, and the work around it always finishes. A crash at the wrong moment can lose one such event's X-Eve count (never money or stock); the next start logs a warning if that happened.

**A save stuck on a slow disk holds the game for at most 5 seconds** (since bundle 25). One economy save wait (faction freight and the economy checkpoints that share its label, plus the salvage checkpoint) used to wait up to 5 seconds for the save already running and then up to 5 seconds for its own; both now share one 5-second limit. A save that runs out of time still lands with the next save, and a faction freight job caught by it tries again quietly instead of logging `STALLED`. All other saves, including every stock EveJS save, keep 5 seconds per wait. `EVEJS_SYNC_FENCE_ONE_DEADLINE=0` goes back to the old way.

**Fresh worlds no longer use twice the CPU** (bundle 25, #511). On EveJS 261115.2 the server spent about twice the CPU of bundle 24 for the first hours of a new world, because the base game rebuilds a mining module's numbers from a full fit every time and LU asked for the same fits over and over. LU now keeps those results (up to 512 fits or about 20 MB). In the test this brought the server from about 42% to about 18% of one core, and the slowest ticks (95th percentile of tick work) from 303 ms to 57 ms; in the bundle 25 world run the server used 19.5% of one core with a 62 ms 95th percentile.

**Save-wait warnings say how long the queue was** (since bundle 24). Each `sync fence` warning in the server log, and each 10-second performance snapshot, shows how many saves were waiting and how old the oldest one was. A long wait with a short save time means a full queue or a busy disk, not a slow save. Waits inside the scheduler helper no longer claim to block the game: they never did.

## Compared with real EVE

**Same**
- Pilots keep going as a connected galaxy.
- Mining, hauling, manufacture and losses have lasting effects.

**Different**
- LU creates real NPC ships only when needed.
- The owner can change population size and work budgets.
- xEve is LU's own scheduling layer.

**Missing**
- This guide's EVE primer does not cover real EVE's server internals, so no exact comparison is made.
- No claim here shows the same capacity or reliability as real EVE.

## Numbers

| What | Shipped value |
| --- | --- |
| Population | 10,000 (allowed 1,000 to 5,000 in steps of 1,000, or 10,000, 15,000 or 20,000; above 5,000 the server needs much more memory; 15,000 is supported in 1.0, 20,000 is experimental) |
| Real ships | 128 per system, 360 total, up to 192 and 540 when involved |
| Space tick | 100 ms |
| Population pass | 1 second |
| Flights per pass | 64 per go, about 8 ms a go; since bundle 29 a pass goes again while flights are due, up to about 15 ms a second per 1,000 flights (at least 8 ms) |
| New flights placed per pass | 6, about 8 ms |
| Economy pulse | 15 seconds, works in slices of about 4 ms |
| Full stock check | 4 hours |
| Route planning | 5 minutes |
| Automatic time dilation | off, range 10% to 100% |

## Known gaps

- **Budgets are not hard limits.** Individual steps can overrun, watched flights are exempt, and some saving is done in one go. Delays and pauses are possible. No current size was measured for this page.
- **Economy trouble can look quiet.** Supply can stall while other counters still move, so departures or replenishment may just wait.
- **Telemetry report script:** one operator script reads an old storage area, so its report can be out of date or empty.

## Not confirmed

**Unverified:** real scale and lag. Nothing was run for this page, so these limits do not prove smooth play at any fleet size. The settings in any installed world were not read.

## See also

- [Saves and world reset](61-saves-and-world-reset.md)
- [Flight, warp and travel](40-flight-warp-and-travel.md)
- [LU Monitor](50-lu-monitor.md)
