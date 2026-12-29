# Gas sites

Ordinary gas sites are cosmic anomalies: find them in the system scanner and warp
without probes. Mykoserocin nebulae, Cytoserocin nebulae and all nine fullerite
reservoir types can appear in known space. Fullerite reservoirs also keep their
wormhole class rules inside wormholes.
EveJS's own gas sites (scanner signatures) appear beside them; LU's site for a group first appears when a ship
enters the group's lowest-numbered system.

**EveJS's own gas sites stand in only 1 of 4 systems**, known space and wormholes each with its own setting (25
percent; 100 is EveJS as it is), and an emptied one comes back in its own system. With LU's sites that is about 2.3
times the gas of 1.0.2 in known space and twice as much in wormholes. What follows describes Living Universe's
sites, which stay beside them in known space; wormholes have EveJS's sites only.

One LU gas slot is shared by each group of four eligible systems in
the same security band. Only one system in that group normally holds the site.
The last group can contain two or three systems; an isolated single system gets
no slot. Existing surplus sites drain before this limit takes over. An operator's
zero family count disables new sites; larger counts cannot add a second slot.

Placement follows the value of the **whole finite deposit**, using a fixed price
snapshot from 2 October 2026. This value decides placement, not a promised sale
price:

| Deposit value | New known-space placement |
| --- | --- |
| Up to 150 million ISK | Highsec |
| Above 150 million, up to 650 million ISK | Nullsec |
| Above 650 million ISK | Lowsec |

About 30% of lowsec generations instead choose from the middle-value nullsec
pool. Each cloud contains its authored finite quantity. Harvesting moves gas
into the ship's hold and reduces that cloud; a restart does not refill it.

A depleted site waits **at least 24 real hours** before replacement. Normal expiry
also starts this wait. Its replacement moves to the next eligible system in the
same group and band. The saved site and deadline survive restart. A long offline
interval can create one current generation, never a backlog of old generations.
An occupied old grid must release before a replacement can appear.

Defenders keep their existing behavior. Sites with authored defenders have a
**(Defended)** scanner label. They may attack on arrival; no safe harvesting window
is promised. Clearing them does not replace unharvested gas. Sites without authored
NPC defenders can still be attacked by other players.

Existing wrong-band sites and excess clouds remain until depleted or normally
expired. Gas already in inventory stays there. Their successors use the new
placement and finite amounts. Chartreuse Cytoserocin, Gamboge Cytoserocin and
Hiemal Vapor remain event-only.

In **LU Monitor**, open a system and choose **Gas sites**. The tab shows cloud names,
original and remaining units, remaining volume, defender risk, legacy status and
replacement timing. A replacement moves away; the deadline is not a promise that
the inspected system will receive it.

NPC mining wings stay on their ordinary work until a real production recipe needs
gas at an authorized faction station. The current production recipes have no gas
inputs, so **no automatic NPC gas trip is scheduled**. There is no gas stock grant,
invented reserve or guaranteed buyer. Reaction production is not added here.

When that demand exists, a qualified whole wing refits at its home station using
finite equipment stock, travels to an existing deposit and returns its actual gas
cargo to the requesting station. Fully booked deposits refuse another wing. NPCs
refuse sites whose authored defenders are active or whose defender state is unknown.
Harvesting uses the fitted modules, skills, cycle times, waste and hold limits;
support ships do not produce gas. Players and NPCs consume the same finite clouds.

A destroyed miner loses its carried gas to its wreck, without replenishing the
cloud or crediting the destination. Its pilot clones at home and draws a finite
replacement. It rejoins a continuing gas task when equipment is available; a wing
already returning leaves the replacement pilot waiting at home. A saved task hold
keeps its one-hour deadline across restart. Station delivery is credited once,
and the returning wing refits for ore after its normal home recovery.
Cloning and travel produce no gas. A rejoining miner starts a fresh cycle; a wing
that moved away for crew recovery resumes work after returning to its source.

Monitor's fleet card shows the gas site, named gas, requested and carried units,
delivery station, delivered units, wreck losses and any saved hold or blocker.
Travel, paused tasks and crew recovery are shown separately from active harvesting.
These are task and cargo records; the system's **Gas sites** tab owns the current
finite-source view.
