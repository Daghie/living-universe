# Capsules and losses

What happens when a ship dies: wrecks, pods, killmails, replacements, and how an AI pilot gets back to work.

For files and code, see the [technical page](../technical/30-combat-and-losses.md).

## How it plays

**The ship dies.** Destruction works out the wreck, plus which fittings and cargo survive. The system records the outcome before removing the hull, so a failure retries the same result instead of inventing a second loss or a second set of loot.

**The wreck.** Surviving items can be looted. The wreck type follows the destroyed hull, and loot rights are recorded. Wrecks last 2 hours.

**Your pod and theirs.**
- **You:** you go into a capsule. If your pod dies, you leave a corpse and wake at your home clone station.
- **An AI pilot:** recovery starts at their home station straight away. **There is no visible escaping pod between the wreck and home**, so you cannot normally hunt an AI pod after a kill.

**The same pilot comes back.** An AI pilot keeps their identity, employer and job. The lost fit settles against the original stock record. They can board again after 5 minutes at the earliest, but only if a complete fit is available. Otherwise they wait. This recovery does not cover ordinary rats, mission NPCs or hired crews.

**Replacement demand.** A loss can request the hull and fit needed at home. Partial supplies can be staged, but a pilot needs a complete issued package. When complete packages compete, older requests go first.

**Fetching a ship: the pods you can see.** After 45 minutes without a complete fit at home, a pilot can reserve one elsewhere in their faction and fly there in a capsule. Confirmed loss of the freight bringing their supplies can release them sooner. If that capsule dies, the reservation is released and the home wait restarts. If it arrives, the pilot boards and flies home. See [hauling](22-hauling-and-logistics.md).

**Back to work.**
- Fighters can travel to rejoin their group.
- Manufacturers return to their workplace.
- Haulers return for the next job.
- Miners, salvagers and transport pilots can release the old task, which is then held for 1 hour. Pilots lost together on one task share that one hold (since bundle 31). Before that, such a pair could each keep re-applying the hold and never leave recovery.
- Ice and gas miners whose replacement pilot may not travel the wing's mining road go home and join the next job (since bundle 25), instead of retrying every minute until the trip ends.

**Surviving groups.** A group continues only with its required crew and cover. Otherwise it tries to reach a legal station within 5 jumps and waits for reinforcements. After an hour it cancels the task and returns surviving goods. Destroyed cargo stays lost.

**Killmails and credit.** A named AI pilot can appear as a killmail victim and in combat history. Your final blow is also passed to LU's loss accounting separately. Killing a native NPC with a named pilot does not count as a player-ship killmark. Since bundle 28 the server also keeps a record of each ship lost in a fight no player watched (its fit and who killed it) for 30 days, at most 5,000 records and 16 attackers each. Since bundle 29 the Monitor's Killmails tab lists them as off-grid battles (only fights between pilots; [LU Monitor](50-lu-monitor.md#off-grid-battles-in-killmails-since-bundle-29)).

**Quiet returns.** Sometimes a pilot is removed without combat, and docks at home with the same ship, damage, ammo and drones. Their cargo goes back once. It is not a casualty and creates no replacement. If a real combat loss has also happened, the loss takes priority.

**Orphaned fits.** A fit issued to a pilot who no longer holds it goes back, once, into the faction's stock at the station where it sits. This happens when a world is rebuilt beside an old ledger that reuses pilot numbers. Without it that stock would stay locked for ever and never be counted.

**Retirement.** When the population changes size, a pilot's retirement waits for work, cargo, losses and equipment to settle. A busy flight may finish or return first. This is separate from recovering a casualty.

## Compared with real EVE

**Same**
- Physical capsules exist, and a player losing a pod returns through a clone.
- Wrecks and killmails record the consequences.
- Lost ships lose their cargo and fit.

**Different**
- AI pilots skip the escaping pod and start recovery at home.
- AI pilots never shoot pods, except a hostile-wing hunt in null sec: the wing can kill your capsule 5 seconds after your ship dies.
- Enemies in Abyssal sites and Drifters can shoot your pod, as in EveJS itself. Belt rats, mission rats, CONCORD and Triglavians outside the Abyss never do.
- Quiet returns and retirement can remove a ship without destroying it.

**Missing**
- A full "ship lost, pod escapes, pod may die" sequence for ordinary AI losses.
- AI insurance and clone choices (**unverified**).

## Numbers

| What | Value |
| --- | --- |
| Wreck lifetime | 2 hours |
| Earliest replacement boarding | 5 minutes, stock permitting |
| Wait before fetching a ship | 45 minutes |
| Fetch waves | 24 pilots every 30 seconds, 60 seconds boarding |
| Task claim hold | 1 hour |
| Fallback station for a group | within 5 jumps |
| Group wait before giving up | 1 hour |
| Player kill credit held | 30 minutes |

## Known gaps

- **Silent Board button:** one report says clicking Board after a player loss did nothing until reconnecting. Server-side capsule controls looked healthy, and no cause is confirmed. Whether it happens on this version is **unverified**.
- **Statistics after a restart:** the short-lived kill-credit record is not saved, so credit can be understated. This does not undo a killmail or reissue stock.

## Not confirmed

**Unverified:** what any of this looks like in a running game, actual stock and wrecks in any world, and the settings in any installed world. This page comes from reading the code only.

## See also

- [Combat](30-combat.md)
- [Hauling and logistics](22-hauling-and-logistics.md)
- [Fitting](24-fitting.md)
- [Real EVE primer](00-EVE-Online-primer.md)
