# Combat

How AI ships fight: choosing targets, locking, firing, drones, tackle, overheat and retreat.

For files and code, see the [technical page](../technical/30-combat-and-losses.md).

## How it plays

**Before contact.** A passing ship need not attack you. Police and escorts answer aggression, and pirate groups can pick prey in dangerous space. Miners and haulers try to escape with guns and combat drones silent, and they can call for help when shot.

**Quiet ships sleep.** Guards and rats that the server's own startup rules place (not the LU population, hired crews, the alliance war or corporation operations) are put to sleep while no player is in their system, if they are idle at home. They wake when a player arrives. A ship attacked in the last 15 seconds is never put to sleep. An operator setting can turn this off.

**Landing apart.** A wing warping in reserves its landing point and keeps 200 m clear of ships and stations, so wings landing together do not stack.

**Rookies and veterans.** The shipped NPC pilots come in four grades: 20% entry, 40% competent, 30% experienced and 10% specialist. A pilot keeps their grade for good, even when the population changes size. When it grows, only the shortfall is filled.

**Fight or leave.** An armed group compares itself and nearby friends with the hostiles on its grid. It fights if strong enough and tries to leave if not. The comparison uses hull mass and damage, so it is a rough estimate. It does not weigh full fits, skills or tactics.

**Choosing a target.** A ship refuses:
- Friends.
- Cloaked or invulnerable targets, and targets outside its visible area.
- Ships already in active warp.
- **Capsules. AI pilots never target pods, even under manual NPC orders.** The one exception is a hostile-wing hunt (on by default): in null sec the hunting wing can kill your capsule 5 seconds after your ship dies.

An attacker can earn retaliation even from a victim with no faction. A live help call lets responders engage the attackers it names. A ship remembers attackers for 60 seconds, and switches target only if a new one out-damages the current one by more than 20%.

**Locking and firing.**
1. The ship requests a lock and waits. Lock time depends on its scan resolution and the target's signature, so small ships are locked more slowly. Since bundle 29 no NPC locks in under 2.5 seconds, and sentry guns and towers lock by your ship's size (about 4.4 s on a Rifter, 4.2 s on a Venture, 2.6 s on a cruiser, 2.5 s on bigger ships; before, a flat 2 s). Your own locks are unchanged. Setting `livingNpcLockBalanceEnabled`, on by default; off gives the stock EVE lock times.
2. It fires within usable range.
3. Changing target stops the old weapons before the new ones start.

Ships recheck their modules every few seconds. That is not the fire rate, which comes from the real weapon cycle.

**Tackle.** A tackler uses its point first, then its web, and its guns wait for its own point. It orbits at 70% of its shortest tackle range, at least 500 m. Other damage ships can hold fire for group tackle. They shoot anyway if fired on, or after 20 seconds if nobody can point the target.

**Staying alive.** Damage goes through shields, armor and hull, with resistances. Defensive modules can run while a ship waits for a lock. A logistics ship repairs injured friends, even when it is not allowed to fire its own guns.

**Drones.** A fighting ship with drones can launch at its target, and checks protect friends. Workers recall combat drones. After an update, pilots in gun ships whose doctrine gained drones get a drone bay once, at server start, so old saved pilots begin carrying drones. A wing can stay out during a short gap between targets, and is recalled after 60 seconds with no target and no drone fighting.

**When a target warps.** Aligning still counts as part of the fight, so ships can shoot during it. Once the target is in active warp, drones drop it. When an AI wing recalls drones to leave, the drones **disappear back into the bay** rather than flying home. Nothing shows them flying back.

**Overheat.** The shared combat engine supports it. It starts at the next cycle boundary, can damage the module and its neighbours, and a burned-out module stops. The server crash when overheating weapons was fixed in b20.1.

**AI pilots do not appear to use overheat.** A search of the AI combat code found no such decision. **Unverified** beyond that search.

**Capital ships.** Stock capital NPCs have a titan superweapon with rearm and retry timers. It can hit a point or an item. It is not part of the LU population, but a capital NPC placed by staff can fire it. Not seen in play.

**Retreat.**
- A group held by a scram stays and fights.
- A group held only by a disruptor tries to burn free.
- Otherwise it warps to a station or celestial.
- Shooting a player or player property gives a 60-second weapons timer that blocks docking and gate jumps.

**Watched and unwatched fights.** This is the biggest thing to know about LU combat.
- **Watched:** participants become real ships, a distress beacon can show, and a response can come.
- **Unwatched:** the result is a seeded casualty choice, influenced by security and ship survivability. Police can answer a raid without a player present (#285), and their strength helps the defenders only after they arrive. No locks or weapon cycles are simulated.
- An observed encounter can also get a scripted ending after its window, if no live combat is holding it.

**Ending a fight.** A route timer or one death does not clear survivors still fighting or tackled. Locks, active effects and recent aggression hold a flight in place, and normal travel resumes when that ends. A help call stops hunting an attacker who turns from ship to pod; it goes on against any others it covers.

**Scheduled conflict.** New encounters are tried about every 20 minutes (15 to 25), with at most 4 at once. The first can come 90 seconds after they start. An encounter's nominal length is 10 minutes, but a live fight can run past that.

**Raid wings arrive beside their target** (since bundle 22, installed 9 Nov 2026). A new attacker wing appears 28 km from the ship it attacks (each further wing 4 km further out), and a new response wing 34 km from the first defender, instead of on a random side of the belt or station. Wings already on the grid are not moved.

**Late attackers get more time** (since bundle 22, installed 9 Nov 2026). The time allowed for attackers to arrive is now based on their own travel times, at least 1.5 times the estimate plus 2 minutes. If they are still making progress, the deadline moves out a step at a time, up to twice the first window; otherwise the raid is called off.

## Compared with real EVE

**Same**
- Locks come before fire, and tackle holds a target.
- Weapons, drones, self repair and logistics have different jobs.
- Damage goes through shield, armor and hull.
- Overheat trades module damage for a boost.
- Groups flee, call help, use gates and stations, and lose ships.

**Different**
- AI pilots never shoot pods (players still can), except a hostile-wing hunt in null sec: the wing can kill your capsule 5 seconds after your ship dies.
- Unwatched fights are calculated results.
- Fight-or-leave uses mass and damage, not a player's judgement of fits.

**Missing**
- Full simulation of unwatched fights.
- AI use of overheat (**unverified**).

## Numbers

| What | Value |
| --- | --- |
| Attacker memory | 60 seconds, up to 64 attackers |
| Target switch | new attacker must do more than 1.2× the current damage |
| Group tackle wait | 20 seconds |
| Weapons timer | 60 seconds, forgotten on restart |
| Back to ambient after a fight | 60 seconds with no combat |
| Idle drone wing recall | 60 seconds |
| Encounters at once | 4 |
| Quiet-ship sleep grace after an attack | 15 seconds |
| Landing clearance | 200 m |
| NPC grades | 20% entry, 40% competent, 30% experienced, 10% specialist |
| Encounter cadence | about 20 minutes, 15 to 25 |
| Failed spawn of a watched encounter | called off after 30 seconds |
| Real AI ships | 128 per system and 360 total, up to 192 and 540 for ships involved in a fight |

## Known gaps

- **Drone retargeting:** a wing already out may not switch promptly to a new hostile.

## Not confirmed

**Unverified:** how beams, heat displays and fights look in a running client, exact lock times per hull, and the settings in any installed world. This page comes from reading the code only.

## See also

- [Capsules and losses](33-capsules-and-losses.md)
- [Fitting](24-fitting.md)
- [Flight, warp and travel](40-flight-warp-and-travel.md)
- [Real EVE primer](00-EVE-Online-primer.md)
