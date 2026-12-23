# Combat pilots, protection and police

Who patrols, who answers when you shoot someone, how a group decides to fight, and how CONCORD fits in.

For files and code, see the [technical page](../technical/31-combat-pilots-and-pirates.md).

## How it plays

**Quiet patrols.** A police wing in a player's system can stop at gates and belts before moving on. Normal stops last 30 to 60 seconds. A stop with a player nearby, or with 3 or more LU arrivals in 10 minutes, holds 12 to 35 seconds, about as long as a player stays at a gate. While it holds, a ship with a cloaking device cloaks 5 to 8 seconds after a player arrives on the grid and stands still; a ship without one orbits at 2.5 to 5 km. A tour visits up to 3 stops, then its outgoing gate. A job, a help call, a fight or an escape interrupts it, and ends any cloak at once so the wing can lock and fight.

**Reserves.** Free guards can wait at their base. Pirate police keep patrolling and go home when short of supplies or damaged. **In their own home space** (since bundle 22, installed 9 Nov 2026), a pirate police wing wakes while a non-friendly player is on its grid, reports you to its faction, and opens fire only if it expects to win; it stays alert for 60 seconds after you leave. It never attacks pods, players with standing above zero towards it, or its own corporation or alliance. **On new worlds**, a pirate corporation with no police route within 5 jumps of its home gets one home-guard route there (for example Sansha). A response needs free pilots, issued equipment and a permitted route.

**Calling for help.** Shooting an LU miner or hauler can open a help call against you. Since 1.0.2 one call covers the attackers of an area: another attacker within 5 gates of the system where the call began, on the same side of the high-sec line, joins it, gets their own waves and shares its 12 wings. When fewer than 4 of those places are free, the newcomer gets a call of their own, as long as a call is free. Members of a player fleet count as one attacker. A witnessed attack names the attacker. A lost delivery alone reveals nothing about who did it.

**Who answers.** Nearby police and defence wings of that faction and its friends. Corporation guards protect their own clients. Patrols must stay within their permitted area. A patrol answering a call is a different job from a shipment's own escort. Since bundle 28, when no wing may answer a raid, the server log line says which rule turned the wings away and how many were considered.

**Raids without a player nearby** (#285). Police now answer raids in systems with no player present. Empire police can also answer raids on their own faction’s tracked hauler and mining trips in lowsec, up to 5 lowsec jumps from their own space. Ordinary patrols and help calls keep their existing territory limits. One existing, capable wing can respond within its permitted area. A wing whose estimated arrival is more than 5 minutes after the fight would end stays on its current job; otherwise the fight allows at least 2 minutes after that arrival. Its strength helps the defenders only once it arrives. Unwatched responses produce no Local messages. If you arrive during the response, the ships appear through normal travel and encounter materialisation. An unsuccessful unwatched request still allows one normal distress request when you arrive.

**Wider police reach (since bundle 25).** Empire police may cross any lowsec to reach their own faction's ship, still at most 5 lowsec jumps. When the first patrol that can arrive in time is too weak, up to 3 patrols are asked. The server log line `[LivingConflict] response decision` now says why nobody came (for example `none-in-time`).

**Returning from lowsec.** A response that cannot arrive within 5 minutes of the fight's end gives up and goes home along its saved route. It also goes home when the fight ends. The normal check that home is still covered applies. Police only consider the ten eligible wings with the shortest allowed routes; if none of those can arrive in time, no farther wing is tried. Each wing uses one stored route of at most 32 jumps. If that route crosses more than 5 lowsec systems, the wing does not come, even if another route exists.

**The first wave.** Up to 4 existing wings can come. Each must be:
- Within 5 route jumps.
- Able to arrive within 15 minutes.
- Able to start within 10 minutes. An idle guard docked at its base counts as ready at once (since bundle 22, installed 9 Nov 2026).

**If no suitable wing is free, nobody comes.** Nothing is spawned to fill the gap, and a partial response is allowed.

**Later waves.** A new wave can come after 2 minutes, then at 5-minute steps. Those are earliest times, and **more ships come only after every wing already sent has failed** (and never for a small hunt, see [pirates](32-pirates.md)): left, died, gone home, lost you for long enough, or lost a quarter of its strength. A wing still on the way holds up the next wave. **Each wave asks for a heavier ship.** The first wave matches or beats the attacker's hull class, and a Tech 2 or faction hull counts one step up. Each later wave is one step heavier on this ladder: frigate, cruiser, battlecruiser, battleship. A destroyer attacker steps to cruiser, and the ladder stops at battleship. If no wing of the asked step is free, the heaviest free one is sent. So staying in the fight brings bigger ships, not only more. **Home stays defended:** the last free wing at a base never leaves for a call outside its own system.

**Travel and pursuit.** Responders fly to the attacker and engage as they arrive, and new sightings can redirect them through gates. A wing that has fired must wait out its weapons timer before crossing a gate. If you dock, 2 wings hold the undock and the others cover gates, and they wait out your 30-second undock protection.

**How a call ends.**
- You escape at least 5 jumps and go unseen.
- You stay docked for 30 minutes. Logging off counts as staying docked, not an instant end.
- Your attacking ship dies. The wings then leave your pod alone and head home within seconds (since b21.y, installed 8 Nov 2026). Ships still shot at or locked by someone else, or in a defence stay, keep fighting.

After an escape, a long dock or a logout, you stay marked by that faction for 15 minutes, and a patrol that meets you can open a new call.

**Deciding to fight.** A group adds up its own armed ships on the grid and compares them with hostile players' ships there. Strength comes from hull mass and remaining armour and hull. **Shields are not counted.** They fight when their total at least matches. Friends on another grid do not count.

**Changing their mind.**
- The first hit is judged straight away, and new attackers or arrivals can trigger a new judgement.
- While being shot, a group rechecks every 10 seconds and after losing a quarter of its strength.
- A minute with no hits resets the fight.

**Jobs inside a fight.** A tackler holds the target, repair ships fly with and stay near the most damaged wing-mate (even out of repair range; with nobody damaged they hold at the wing centre, alone they hold) (since b21, installed 7 Nov 2026), heavy ships keep range, and others orbit or hold range by weapon. The group favours whoever tackled or killed a friend. Damage ships usually wait for tackle, but self-defence, no surviving tackler or a 20-second hold releases them.

**Natural opening** (since b21, installed 7 Nov 2026). LU wings no longer lock, tackle, shoot and launch drones in the same instant. Each ship waits a short seeded delay before each step (before it starts a lock 0.2 to 0.6 s, tackle modules 0.1 to 0.35 s, guns 0.25 to 0.6 s, drones 0.6 to 1.2 s), a wing's next step waits 0.6 s, and each ship acts at least 0.2 s after the one before. Capitals and special ships are not paced. Since bundle 29 the lock itself then takes at least 2.5 seconds, like every NPC lock (setting `livingNpcLockBalanceEnabled`, on by default; see [Combat](30-combat.md)).

**Escorts.** Escorts stay and fight while their client flees, even when outmatched. Recent attackers come first, biggest damage first. When attackers threaten their client, escorts engage them for a stay of up to 90 seconds, also while the client aligns and warps off, and then regroup with the client (since b21, installed 7 Nov 2026). Tackle on the escort delays regrouping but does not restart the stay. Drones already fighting keep their target while the wing is held. If the raider is only out of lock range but still nearby (within 250 km, not warping), the escort keeps after it instead of flying back (since bundle 22, installed 9 Nov 2026). An escort wing is claimed for a shipment's trip. Guards are not extra ships built into each hauler flight. An escort answers only fights within 250 km of its shipment.

**Leaving.**
- An outmatched wing tries to dock, warp to a celestial, or burn away from a disruptor.
- If any member using the shared escape plan is scrammed, the whole wing stays and fights, then leaves together when it can.
- Help-call responders keep fighting.
- A hopeless hunt with no backup can give up.
- A preventive escort kept for a mining wing is no longer dropped and called again every time one of its checks blinks: checks that can recover must fail for 5 minutes first, also while the miner makes a short dock to unload (since bundle 22, installed 9 Nov 2026). A real attack report, a lost wing or a long dock still ends it at once.
- An escort weaker than full cover that its call accepted stays; it is withdrawn only when it gets weaker than when it was sent (for example it loses a ship). After such a hard withdrawal that wing is not paired with the same miner again for 10 minutes; another wing may answer (#404, #381).
- **Shift change.** An empire escort (and a pirate patrol on a call) goes for supplies after its shift: 15 minutes plus a fixed 0-5 minutes that differs per escort, so escorts called together do not all leave at once. If its client still needs cover, a relief wing is sent first and the old wing leaves only when the relief is on station; with no relief free the old wing stays up to 15 minutes longer, then leaves (a relief still on its way then takes over). A client that has docked or stopped working is released at the shift end. Reliefs on their way are kept in memory, so after a restart they go home and the next check sends a new one (#404).
- A docked, idle pirate hauler no longer triggers a new help call every pass (since b21.y, installed 8 Nov 2026).
- A repair ship added to a combat wing now leaves with that wing when it flees, and a ship left behind on its own can leave properly (since b21.y, installed 8 Nov 2026).
- When an escort's client leaves (including expeditions), the released ships drop their own target locks so they can travel and warp away (since b21, installed 7 Nov 2026).

**After escaping.** A wing at a celestial avoids returning to the grid it left for 3 minutes, longer with an open help call, and 10 minutes at most. Damage and spent ammo carry over between seen and unseen travel. A home repair takes 5 minutes, and missing stock can add more.

**CONCORD.** High-sec crime also triggers CONCORD, alongside LU's own patrols and help calls. It is on, and **CONCORD pod killing is off**. Response depends on system security:

| Security | Response time |
| --- | ---: |
| 0.9 and above | 6 seconds |
| 0.8 | 7 seconds |
| 0.7 | 10 seconds |
| 0.6 | 14 seconds |
| 0.5 | 19 seconds |

With `crimewatchLivingPilotCriminalEnabled` (on by default; set it to false for the old behaviour), the same rules apply to LU ships in high-sec. A player who attacks an LU ship that is not a legal target becomes criminal. An LU ship that attacks an innocent player is a criminal for 15 minutes, any player may shoot it, and CONCORD attacks it. Suspect or criminal players, war targets and the ship's own corporation are legal. An LU ship is also a legal target when it belongs to a pirate faction (any job, miners included), is an LU pirate, is aggressing anyone (an offensive module running, or a weapons timer from acting on a player), or acted on the shooter in the last 5 minutes (return fire). An LU ship you attacked may shoot back at you for 5 minutes without becoming a criminal; a peaceful miner, hauler, police ship or idle escort is not. Rats never trigger CONCORD. The flag also lets a criminal player's capsule warp, dock and jump. An LU ship's criminal flag lives in memory against that hull: it is lost when the hull dematerialises or the server restarts, and CONCORD then stands down.

## Compared with real EVE

**Same**
- Ships have combat jobs, and friends can repair, tackle or deal damage.
- Haulers and miners need protection.
- Fighters leave, dock or find shelter.
- High-sec crime gets a CONCORD response.

**Different**
- LU uses fixed schedules and limits on who can respond.
- Fight decisions use mass and armour and hull condition, not a player's reading of fits, skills, shields or tactics.
- Escorts and help-call wings stay fighting even when an ordinary group would leave.
- CONCORD does not kill pods here.

**Missing**
- Player-style fleet command, spotting bait, or war planning.
- Pilot mistakes.

## Numbers

| What | Value |
| --- | --- |
| Wings per wave | 4 |
| Live wings on one call | 12 |
| Live calls | 5 per faction, 24 in the world |
| Responder reach | 5 jumps, 15 minutes to arrive |
| Wave timing | +2 minutes, then every 5 minutes |
| Wings holding the undock | 2 |
| Escort response radius | 250 km |
| Docked end | 30 minutes |
| Mark after escape | 15 minutes |
| Escort shift | 15-20 minutes (fixed per escort); with no relief at most 15 minutes longer |
| Same wing after a hard withdrawal | not sent to that client again for 10 minutes |
| Group recheck | every 10 seconds, or after losing 25% |
| Fight reset | 60 seconds with no hits |
| Guns waiting for tackle | up to 20 seconds |
| Long-range rule | a ship keeps its distance when 0.75 × its weapon range is 20 km or more, so a weapon range of about 26.7 km; heavy ships hold up to 100 km |
| Crimewatch timers | weapons 60 seconds, criminal 15 minutes, NPC engagement 5 minutes |

## Known gaps

- Help calls, marks and start limits are held in memory, so a restart can change them. Saved travel is kept separately.
- Fight choices can look too brave or too timid, because they ignore fits and shields.
- Since bundle 29 no NPC locks a target in under 2.5 seconds. Volleys after the lock can still come faster than a human group would manage.

## Not confirmed

**Unverified:** how encounters look in a running client, actual numbers of ships, and the settings in any installed world. This page comes from reading the code only.

## See also

- [Combat](30-combat.md)
- [Pirates](32-pirates.md)
- [Hauling and logistics](22-hauling-and-logistics.md)
- [Factions and territory](10-factions-and-territory.md)
