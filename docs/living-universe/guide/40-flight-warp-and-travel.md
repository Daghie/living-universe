# Flight, warp and travel

How AI ships really move, when you can see them, and how workers run away.

For files and code, see the [technical page](../technical/40-flight-and-hired-crews.md).

## Real ships and unseen journeys

Every AI pilot has a lasting identity and job, but a physical ship only exists near players.

- **Docked pilots** can show in Local and the station guest list with no ship outside.
- **In a system with a player**, ships can become real ships, within limits.
- **Elsewhere**, their journeys carry on as saved progress, with no physical ship.
- **In the same system** does not mean on your overview. Your overview shows ordinary uncloaked ships in your grid area. Cloaking, leaving the grid, docking or jumping can remove a ship from view, and a warping ship can vanish from your overview while still flying.

## A normal trip

1. The flight waits at its station, then undocks under power and flies clear.
2. It aligns and warps to the next gate or workplace. Slower ships in the wing are ordered first so they leave together.
3. It lands close to the gate and normally waits 8 seconds.
4. It jumps. The old ship stays visible for 3 seconds with a jump effect.
5. In a system with a player, it appears about 12 km off the gate under a short jump cloak of about 3 seconds, then warps on. If you follow through a gate you may find it there, subject to placement limits.
6. At a station it lands about 26 km out, waits 8 seconds, turns toward the station and disappears after 4 seconds. This is a scripted AI docking, not the full player docking path.

**Catching an arrival.** The design idea is a gate camp: you wait at a gate, and when a ship jumps in you lock and point it before it finishes aligning. The arrival appears inside a 45 degree cone off the gate. Its jump cloak ends early if the ship gets any move, warp or module command.

While the jump cloak lasts, nearby players see neither the ship nor its jump-in flash. The ship appears with its decloak effect on the next server movement update after the cloak ends, about 4 seconds after arrival with the default 3-second cloak.

**Why a flight may sit still.** No spare hull, no suitable job, a pending delivery, a danger report or a pirate raid being set up against it can all hold it. While a raid is being staged against a hauler or miner on a trip, it stays where it is and cannot leave the system (since bundle 22, installed 9 Nov 2026). A ship may look idle while its journey clock is still running.

**Stuck warps are retried** (since b21, installed 7 Nov 2026). If a job flight (for example a guard leaving after a protection job, or a miner or hauler trip) stays aligning or warping for more than 120 seconds, it plans that leg again from where its ships really are. Time held by a fight does not count.

## Entering a system

Ships are not sent back to the gate when you arrive. A wing may appear at its undock, partway along its warp, at a belt or already at its destination. A wing placed mid-warp begins a real warp toward its target. This keeps its progress, but it is an estimate of the same trip, not an identical flight path.

If the last player leaves, ships can go back to being unseen, and flights keep the progress that can be worked out from where they were.

## How long travel takes

- There is no fixed time per jump.
- A wing's time depends on distance, hulls, fits and skills. It waits for its slowest ship.
- In normal play, unseen travel runs at normal speed (1×).
- Help-call wings: with `livingHelpCallTrueSpeedEnabled` (on by default since bundle 25) help-call wings fly at real speed everywhere, so far wings arrive later, and the ETA a wing is picked by is its real travel time; with it off they cross systems with no player in them at 3× speed. [Details](../technical/31-combat-pilots-and-pirates.md#help-call-true-speed-setting-b26).

## Limits on visible ships

| What | Shipped value |
| --- | --- |
| Real AI ships per system | 128 |
| Real AI ships in total | 360 |
| Extra allowance for ships already involved with a player | half the limit, at least 12 |
| New flights placed each tick of the population pass | up to 6 |
| Spawn time allowance per tick | about 8 ms, and at least one flight always passes |

Flights involved with a player, recent jump-ins and a player entering a system skip the count of 6, but not the 8 ms time allowance. So a big jump-in is spread over a few ticks. Flights involved with a player are placed first, then recent arrivals and nearer ones. A flight can also be refused for a named reason: the batch is full, the system limit, the global limit, no supply, or a safe-return rule. The last two block a flight even when there is room. A flight that cannot be placed waits up to 90 seconds past its deadline, then continues unseen. So you can miss a passing flight in a very busy system.

## Workers running away

**What scares them.**
- **Low-sec and null-sec:** a player completing a lock, or a non-member player landing on their grid, can make them leave. Known hostiles in Local warn miners.
- **High-sec:** a lock normally makes a worker stop and face a refuge. It leaves if the locker comes within 30 km, tackles it or shoots it. Shuttles, couriers and workers on mission journeys leave on the lock.
- Repeated warnings are ignored within a 60-second episode.
- A worker can dock only within 10 km of a station. A hiding worker rechecks every 5 seconds.

**Where they go, in order.**
1. Back through a nearby arrival gate.
2. Through the exit gate.
3. Dock nearby.
4. Warp to an allowed station, or else a planet, moon or belt not used recently.

A scrambler away from a gate or station holds the wing. A disruptor alone makes it burn out of range first. Tackle alone does not stop a jump or docking. Workers also obey their own 60-second weapons timer.

**Waiting it out.** A hiding worker waits for the attackers recorded in that episode to leave the system. A capsule, or a drone from a capsule, does not keep it hiding. After a gate escape it avoids that system for 10 minutes (since 1.0.2 also after a server restart), except on the way home. Mission miners earn nothing while hiding and flying back.

## Fighting wings

A wing held in a fight cancels warps that have not started, and can pull back ships that already warped. A leave order sends everyone to one refuge. If any member is scrammed, the others stay with it until it can leave. Some fighters who left wait nearby for 3 minutes, up to 10 minutes while a help call stays open. See the combat page for how fighting decisions are made. Every warp a real LU ship starts writes one log line naming who ordered it, with the distance and whether the ship was fighting or leaving. Operators can use it to find out why a wing warped.

## When a ship may not go on (1.0.2)

If the next route of a visible AI ship on an ordinary flight is not allowed for its faction, it no longer sits still. It warps to a station (its base if that is in this system), docks like a player would, and then goes home out of sight. Its weapons timer and a scramble still hold it. If there is no station here, it waits. A ship on a mission, ice trip or escort job does not do this yet (see Known gaps).

## Incursion systems (bundle 25)

While an Incursion is live, Living Universe traffic stays out of its systems: haulers, miners, patrols, escorts and pirates. A trip that would pass through one takes a detour; if there is none, it waits docked and is checked again every 5 minutes. A flight that reaches the gate into an Incursion system turns back, docks at its route end, or waits there. Pilots already flying inside finish and leave, and pilots based inside stay docked until the Incursion ends. Help calls and police going to a player still go. LU Monitor's Server tab shows how many systems are avoided and how many flights were rerouted or made to wait since the server started.

`livingUniverseIncursionAvoidEnabled` (on by default) switches this; a change takes effect at the next Incursion change or restart.

## Compared with real EVE

**Same**
- Ships clear stations, align, warp and use gates.
- Slow industrials take time to move, and fits and skills matter.
- Workers watch Local, react to locks and flee, dock and wait.
- Scramblers and disruptors can stop a warp.

**Different**
- Physical ships exist only near players, while journeys continue as saved progress.
- Group travel uses a slowest-ship estimate and scripted waits.
- Help-call wings get a speed boost when unseen only while `livingHelpCallTrueSpeedEnabled` is off (it is on by default).

**Missing**
- No promise that every pilot is physically visible in a busy system.
- Real wormhole, capital jump and jump fatigue rules were not established for these routes.

## Known gaps

- A restart can forget a worker's hiding episode and the mining pause.
- An AI ship on a mission, ice trip or escort job whose route is no longer allowed stands still.

## Not confirmed

**Unverified:** how jumps, cloaks, warps and docking look in a running client, and the settings in any installed world. Virtual timings are estimates. This page comes from reading the code only.

## See also

- [Hired crews](41-hired-crews.md)
- [Hauling and logistics](22-hauling-and-logistics.md)
- [Mining](21-mining.md)
- [Real EVE primer](00-EVE-Online-primer.md)
