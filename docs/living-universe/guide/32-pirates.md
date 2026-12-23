# Pirates

Where pirates live, how they roam and camp, and how they hunt you.

For files and code, see the [technical page](../technical/31-combat-pilots-and-pirates.md).

## How it plays

**Home and hunting ground.** Each pirate faction has home systems and set low-sec corridors where it works. New gangs hunt within that area. Since 1.0.2 a new pirate trip, hunt or pursuit is planned through low and null-sec only, and no fight moves a pirate into empire high-sec. This does not cover everything yet: patrol gangs on their saved routes, and trips already under way when you update, can still cross high-sec. A pirate wing or pilot that this rule leaves with no way home is put back at base without flying, and one fetching a new ship through high-sec simply arrives, never while you can see it. See [factions and territory](10-factions-and-territory.md) for the home regions.

**Watching home space.** Pirate raiders can notice players in their home area without first checking if they could win. This special report requires your raw standing with them to be zero or below, so positive standing blocks it. It excludes friends, workers, escorts, help-call ships and fleeing ships. Since bundle 22 pirate police do this too, but they first check whether they could win (see [protection and police](31-combat-pilots-protection-and-police.md)). If you shoot first, normal self-defence applies regardless.

**Roaming.** Gangs leave on staggered schedules instead of all at once. They aim for at most 2 groups per system, counting those on the way. A gang can pick a less crowded route or pass through a busy junction without stopping. Up to 96 groups can roam.

**Quiet gaps and camps.** Roams have a starting wait (5 to 90 minutes), pauses between jumps (1 to 5 minutes), temporary camps (15 to 90 minutes) and a break before the next one (15 to 60 minutes).
- **Gate camps** sit on the low-sec side of gates into high-sec, with up to 6 at once.
- **Belt camps** sit at belts where LU miners worked in the last 30 minutes, with up to 2 at once. The memory of worked belts holds 2,048 belts.
- Camps avoid occupied sites. A camp that chases and comes back resumes only the time it had left.

**When you land on a camp.** The camp checks its strength against you. Among ships with tackle:
- The fastest to lock you becomes the tackler.
- Another fast one stays in reserve, not shooting or pointing.
- The rest fight behind the tackle.

If the tackler dies, the roles are chosen again.

**When you jump out.** The reserve tackler can follow you first, and the others wait for their weapons timers. A camp chase is limited to 3 jumps, stays in pirate area and refuses high-sec. Ordinary stalking can go 6 legs. A scout-led hunt may plan its way back over up to 24 jumps, while an ordinary hunt keeps it within 6. Losing track of you sends survivors back.

**Scouts.** Dedicated scouts spread across their work area and favour empty, useful hunting systems. They rethink their patrol once a minute, but hold position when they have a contact. They go to public places where prey is present, then mining sites, gates and landmarks. A scout can turn a sighting into a hunt and call nearby gangs.

**What scouts actually know.**
- Being in Local gives no ship type and no warp point.
- Direct sight works within 250 km.
- A scan reaches 14 AU every 10 seconds and narrows you down to a public landmark.
- A probe takes 30 seconds and fails if you move more than 10 km.
- Reports last a minute, and precise fixes last 10 seconds.
- Cloaked, protected or warping ships are not normal sightings.

**Capped hunts** (since bundle 22, installed 9 Nov 2026). A player has at most one live hunt at a time. A hunt started from sightings shared across the faction is always **small**. A hunt from a pirate's own sighting is small 80% of the time; it can be **big** only if you are in low or null-sec, fly a cruiser or larger (or fly with 2 or more players) and no big hunt against you ended in the last hour. A small hunt is at most 2 combat wings and 1 scout wing, with no replacement waves. After a small hunt against you ends, the next one from shared sightings waits 30 minutes (a pirate's own sighting is not held back). Since 1.0.2 these waits survive a restart: a big hunt still out stays your one live hunt, a small hunt still under way ends and its wait counts, and an ended hunt keeps the rest of its wait. One exception: if the same pirate group finished another hunt after yours, your older wait is forgotten.

**Raids on trips** (since bundle 22, installed 9 Nov 2026). In low and null-sec a pirate raid can now pick an empire or civilian hauler or miner on a tracked trip (freight, collection, mining, ice and gas trips). Escorts, security standby, capsule recovery, retiring flights and trips already heading home are left alone, and high-sec is excluded. Help calls work as before. Since bundle 25, 60% of raid attempts pick only miners and haulers (was 35%), and at most one raid on a police patrol runs at a time.

**Choosing prey.** An ordinary leader stalks for 10 seconds before it asks for support. Hunts take the freshest valid report. **They do not read your cargo or estimate your loot.** Corporation, alliance and faction friendship rules limit targets and helpers. Help comes from existing, supplied, uncommitted flights, and home defence stays back.

**Committing.** Reinforcements stage away from your grid. A scout-led hunt waits for confirmed prey nearby, fitted tackle and combat support in the system. Only a **real active point** sends the attackers to the tackler. A helper already fighting someone else does not abandon that fight.

**From a fight to a hunt.** If a gang already in a fight (a camp fight, or one it joined after being shot) gets a hunt order, its ships drop their fight jobs at once, including tackler, and follow the hunt. The other pirates in that fight pick new jobs. While the hunt order is live, new hits and camp landings do not give those ships fight jobs again.

**Ending a hunt.** Searches get 5 minutes, and pursuit through gates is limited. Once committed, a fight can run past that while you stay visible. Old evidence, a forbidden destination, a witnessed jump into high-sec or losing the group sends them home. Members then wait 2 minutes before another hunt.

**How often.** Natural hunts are limited to **3 per hour per pirate faction**, and 30 minutes between starts in one system. These are limits, not schedules. A hunt also needs a free scout, fresh evidence, stock, support and a route.

**Hostile-wing hunts (on by default).** An AI combat wing that carries a warp scrambler or disruptor (pirates included; never police) can search for you and come for you. Only in low-sec and null-sec, never in high-sec or wormholes.
- **Friends are safe.** A wing never ganks you if your standing with its faction, or your player corporation's, is above 0 (the standing as the Standings window shows it, skills not counted). This is checked again when the scan starts and just before the attack, so raising your standing in time calls it off.
- **The roll.** When you land on a grid or enter a system, or such a wing arrives where you are, one roll is made for all the wings there: 20% in low-sec, 30% in null-sec. You are not rolled for again for 10 minutes.
- **Where it looks.** The wing checks public warp spots (planets, moons, belts, anomalies) and looks around with its own sensors. At a private safe spot it cannot find you.
- **The wait.** The chosen wing waits 10 minutes unseen, then searches for up to 10 minutes, about 20 seconds at each public spot. No probes appear on D-scan.
- **The attack.** When the scan ends, the whole wing warps in 10 km from you to tackle and kill you.
- **Getting away.** Cloak, dock, jump or log out and the wing gives up. A warp once the scan has started also ends it; a warp during the wait only delays the scan until you land.
- **Your pod.** In low-sec the wing never shoots your capsule. In null-sec a gank wing can kill your capsule 5 seconds after your ship dies.
- **After.** The same wing leaves you alone for 2 hours. At most 4 ganks run at once in the whole universe.

**The pirate economy.** Pirate crews use limited ships, fits, ammo and drones, and losses create real replacement demand. Their factories, refining and freight are real, and new mining deliveries are refined instead of sold to an invented buyer. See:
- [Mining](21-mining.md) for pirate mining and home deposits.
- [Industry](20-industry.md) for pirate hulls.
- [Hauling](22-hauling-and-logistics.md) for moving supplies.

**Pirate friendships.** Angel Cartel, Guristas and Serpentis help each other. Blood Raiders and Sansha's Nation do not share that friendship.

## Compared with real EVE

**Same**
- Small gangs roam, camp gates and tackle targets.
- Pirates have home territory, and standings matter.
- Losses create replacement needs.

**Different**
- Hunts and camps run on fixed limits and schedules.
- The Angel, Guristas and Serpentis friendship is an LU rule.
- Pirate recipes and limited stock are LU's own economy.

**Missing**
- Cargo-value piracy, ransom and bait judgement.
- Bubble warfare and large alliance wars in these pilot rules.

## Numbers

| What | Value |
| --- | --- |
| Roaming groups | 96 |
| Gate camps at once | 6 |
| Belt camps at once | 2 |
| Groups per system (target) | 2 |
| Camp chase | 3 jumps |
| Stalking pursuit | 6 legs |
| Scout-led hunt return path | up to 24 jumps |
| Ordinary leader stalks before asking for support | 10 seconds |
| Worked-belt memory | 2,048 belts |
| Hunt search | 5 minutes |
| Hunt cooldown for members | 2 minutes |
| Hunts at once | 32 flights with hunt records |
| Hunt helpers | big hunts: ordinary leader 3 flights; scout up to 6 combat flights and 4 extra scouts; small hunts: 2 combat wings and 1 scout |
| Small hunt chance | 80% of a pirate's own sightings; always for shared sightings |
| Big hunt needs | low or null-sec, a cruiser or larger (or 2 or more players), no big hunt ended in the last hour |
| Hunt starts | 3 per hour per faction, 30 minutes per system |
| Scout sight | 250 km |
| Scout scan | 14 AU every 10 seconds |
| Scout probe | 30 seconds |
| Hostile-wing hunt (on by default) | 20% in low-sec, 30% in null-sec, one roll per arrival; no new roll for 10 minutes |
| Hunt wait and search | 10 minutes unseen, then up to 10 minutes of searching |
| Hostile-wing hunt warp-in | 10 km from you |
| Hostile-wing hunt repeat | same wing waits 2 hours; at most 4 ganks at once |
| Hostile-wing hunt pod | null-sec only, 5 seconds after your ship dies |

## Known gaps

- **Crowded home:** the special home sensing has 32 slots per faction. When full, some players go unreported.
- **Restarts:** the limits on how often pirates start new hunts (per faction and per system) are held in memory, so a restart resets them.
- **Hostile-wing hunt wings can back off:** a gank wing still checks whether it would win, so one that thinks it would lose can hold fire or leave.
- **Hostile-wing hunt and camps:** a wing already on your grid, such as a gate camp, can still win the roll; it then waits out the gank timer instead of camping.

## Not confirmed

**Unverified:** how hunts and camps look in play, and the settings or population in any installed world. This page comes from reading the code only.

## See also

- [Combat pilots, protection and police](31-combat-pilots-protection-and-police.md)
- [Combat](30-combat.md)
- [Mining](21-mining.md)
- [Real EVE primer](00-EVE-Online-primer.md)
