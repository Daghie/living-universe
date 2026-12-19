# Hired crews

Crews of NPC pilots a player can hire to mine, haul or escort. **Hired crews are an early concept and are being removed after 1.0.** **This feature is off in the shipped settings**, so everything below applies only if the server owner turns it on. Turning it on takes effect after a server restart.

For files and code, see the [technical page](../technical/40-flight-and-hired-crews.md).

## While it is off

- Trying to hire or check status reports that hirelings are disabled.
- Saved contracts are kept, but they do not move, expire or deliver cargo.
- Contract end dates are fixed dates, so turning the feature off does not give extra time.

## How it plays if turned on

**Hiring.** Dock to hire. You can hold up to 10 active or paused contracts in the shipped settings. The default for any other settings is 2. The default term is 24 hours. Older single miner and hauler hires also exist, with their own switch.

| Package | Ships | Mobilization (quoted) | Payroll per hour (quoted) |
| --- | --- | ---: | ---: |
| Venture Crew | 3 Venture, 1 Miasmos | 5 million ISK | 250,000 ISK |
| Barge Crew | 3 Retriever, 1 Porpoise, 1 Miasmos | 55 million ISK | 1.5 million ISK |
| Exhumer Security Crew | 3 Skiff, 1 Porpoise, 1 Bustard | 285 million ISK | 8 million ISK |
| Exhumer Yield Crew | 4 Hulk, 1 Porpoise, 1 Bustard | 350 million ISK | 10 million ISK |
| Orca Extraction Company | 4 Hulk, 2 Skiff, 1 Orca, 1 Bustard | 800 million ISK | 23 million ISK |
| Rorqual Industrial Division | 6 Hulk, 2 Skiff, 1 Rorqual, 1 Orca, 2 Bustard | 2.5 billion ISK | 72 million ISK |
| Frigate Escort Wing | 3 Merlin | 12 million ISK | 600,000 ISK |
| Cruiser Escort Wing | 2 Caracal, 1 Moa | 90 million ISK | 4 million ISK |
| Gas Venture Crew | 3 Venture with gas scoops, 1 Miasmos | 5 million ISK | 250,000 ISK |
| Gas Barge Crew | 3 Retriever with gas harvesters, 1 Porpoise, 1 Miasmos | 55 million ISK | 1.5 million ISK |

The two gas crews are for hire only when the gas switch is on (off by default).

**Seeing your crew.** Crew pilots show as "excellent standing" contacts. They are pushed to you live when you hire, so they show blue on your overview and brackets at once. A crew at a fixed site also gets warpable bookmarks in an "Industrial Operations" bookmark folder.

**When a crew leaves instead of fighting.** A crew defends itself only if it out-matches the local threat by a set factor. It also ignores any pirate whose bounty is above a ceiling, which measures how tough the pirate is. So it retreats from a group it cannot beat.

| Package | Must out-match by | Biggest pirate bounty it engages |
| --- | ---: | ---: |
| Venture Crew | 3 | 30,000 ISK |
| Barge Crew | 2.75 | 40,000 ISK |
| Exhumer Security Crew | 2.25 | 55,000 ISK |
| Exhumer Yield Crew | 3 | 55,000 ISK |
| Orca Extraction Company | 2 | 75,000 ISK |
| Rorqual Industrial Division | 1.75 | 120,000 ISK |
| Frigate Escort Wing | 1.5 | 5 million ISK |
| Cruiser Escort Wing | 1.25 | 20 million ISK |
| Gas Venture Crew | 3 | 30,000 ISK |
| Gas Barge Crew | 2.75 | 40,000 ISK |

**You are not actually charged.** These prices, and the loss escrow, are quotes. The code does not take them from your wallet.

The Rorqual package works only in low-sec and null-sec.

**Giving orders.**
- Miners mine beside your ship or at a named belt.
- Older single haulers collect your containers and deliver the cargo to a station.
- **Mining crews** (since bundle 22, installed 9 Nov 2026): every hauler in a crew collects cans on its own, using your loot rights. The ore is handed over as real items at the station you hired from: to your corporation's Deliveries hangar in a player corporation, or to your own hangar in an NPC corporation. A crew no longer leaves after two hours; it stays until the contract ends or you send it home, and when a crew is removed its ships first drop their ore into cans you own. A crew that stood down is removed rather than left in space, so it no longer appears twice.
- **Mining crews at an ore anomaly:** `/hireling order <crew> mine <siteID>` takes an ore anomaly's site ID as well as a belt's. The crew mines that anomaly, and its Industrial Operations bookmark points at it. When the anomaly runs out or ends, the crew moves on within about 30 seconds, also with nobody in the system: to the next free ore anomaly there, or to a free belt. With no free site it stands down and tries again later. A crew takes only an open ore anomaly with ore left and no rats still there, never a pirate home-backup deposit. It counts as that anomaly's one mining wing: NPC wings and other hired crews keep off it (NPC solo miners may still join), and a crew is refused an anomaly a wing already holds. A refused order says why (rats still there, no ore left, or another wing on it).
- **The crew's booster parks where its bursts reach the miners:** a crew's Orca, Rorqual or Porpoise no longer stays where it landed. It flies to the point that covers the most ore left in burst reach, stays at least 5 minutes, and moves on once the ore in reach falls below a quarter of what was there when it arrived. A Rorqual crew's Orca covers the rocks the Rorqual does not. A miner working a rock outside every booster's reach is sent to one inside it. Orders you give a hull in LU Command come first. This works only while you watch the crew's system. Burst reach is assumed per hull (15 km Porpoise, 28 km Orca and Rorqual), not read from the fit.
- **The crew compresses its ore:** the crew Orca fits a Large Asteroid Ore Compressor I and the Rorqual a Capital Asteroid Ore Compressor I. A miner with a full hold compresses it when the compressor is in range and jettisons the compressed ore, so the hauler collects compressed cans. A miner out of range stops mining and flies to the compressor first; if it cannot reach it within 3 minutes it jettisons raw ore and mines on. Ice and gas are jettisoned raw. A Porpoise crew, with no free high slot, does not compress. Haulers also deliver after carrying ore for 30 minutes, because compressed cans fill a hold slowly. Mined-ore totals keep the ore's own type. Only while the crew is on grid: a crew mining with nobody watching delivers raw ore.
- **Switches:** ore anomalies, booster parking and ore compression can each be turned off in the LU Monitor's Sandbox (LU features); all three are on by default. Compression changes apply to crews that come on grid after the change.
- Escort wings follow you.
- Orders are checked against the crew's role, and you can give them in LU Monitor's My crews tab or in LU Command.

**Getting there.** A remote order plans a gate route. The crew stays virtual the whole way, even through watched systems, so it cannot be caught on route. Each jump takes 30 seconds, or 5 seconds when following you. A crew with a suitable local station launches from it, flies clear for 8 seconds and warps to the job. Otherwise it warps in from off-grid.

**Standing down.**
- Standby, Home and Withdraw clean the crew up. Do not expect a full visible flight home.
- Pause and Resume both leave the crew on standby, so give a new work order afterwards.
- Pausing does not extend the contract.
- A crew paused in the middle of a trip stays where it is and its contract does not run out until you resume it. It still counts toward your contract limit.
- Cargo in progress blocks dismissal or a destination change. A refused dismissal still sends the crew's ships away; the contract stays until the cargo finishes.
- At expiry, the crew finishes any accepted route and cargo first, then stands down and the contract is archived.

**When you are away.**
- A crew at a fixed site can stay assigned. Its ships appear when a player watches the site and stand down when nobody does.
- **An unseen hired crew does not keep mining.** There is no passive output in this version; its setting (`industrialMiningCrewsVirtualProductionEnabled`) has no effect.
- A crew that lost members does not automatically rebuild them on arrival.

## Compared with real EVE

**Different:** this is an added feature. Real EVE has no NPC crews to hire for mining, hauling or fleet work. Real players do this with other players or their own extra characters.

**Missing**
- A working payment system for crews.
- Crews you could intercept along their route.

## Known gaps

- Prices are not collected, so hiring is effectively free.
- A separate setting declares a 40-ship limit for crews, but no code was found reading it. The shared ship limit applies instead.
- Logout cleanup handles 8 contracts at a pass, while the limit is 10. Later cleanup may catch the rest. Not reproduced.

## Not confirmed

**Unverified:** what happens when the feature is turned off and on again, how old cargo recovers, and how any of this looks in a running game. This page comes from reading the code only. Second-pass tests ran on 6 Nov 2026 on the code under test, as documentation evidence only. Checks passed that a hire is refused and nothing is written while the master switch is off. They did not run a real world with it off, so the turn-off and turn-on question stays open.

## See also

- [LU Monitor and the in-game panels](50-lu-monitor.md)
- [AI pilots and corporations](11-ai-pilots-and-corporations.md), for NPC members in your corporation, which are a different feature
- [Flight, warp and travel](40-flight-warp-and-travel.md)
- [Real EVE primer](00-EVE-Online-primer.md)
