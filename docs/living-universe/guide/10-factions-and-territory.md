# Factions and territory

Who lives in the LU galaxy, where they are based, and who fights whom.

For files and code, see the [technical page](../technical/10-factions-and-pilots.md).

## How it plays

**Who lives here.** Nine factions supply the LU population:
- **Empires:** Caldari State, Minmatar Republic, Amarr Empire, Gallente Federation.
- **Pirates:** Guristas, Angel Cartel, Blood Raiders, Sansha's Nation, Serpentis.

Each empire has five companies: Mining, Industrial, Defence Navy, Escort Corps and Patrol Corps. Pirate pilots work for their faction's existing corporations. A pilot's employer decides which side they are on.

**Empire bases.** Normal empire bases are in that empire's own high-sec, at stations belonging to the same empire. A company can use a station without owning it. Each kind of company needs a suitable spot:
- Mining companies need resources nearby.
- Industrial companies need freight routes.
- Defence needs a border it can reach.
- Escorts need work to protect.
- Patrols need stargates.

A base on the map does not mean guards are present. A company's registered headquarters can also be different from where its pilots actually work.

**Pirate homes.** Each pirate faction has one home region and a wider area where it operates. Passing through or hunting in a system does not make it their territory.

| Pirate faction | Home region |
| --- | --- |
| Guristas | Venal |
| Angel Cartel | Curse |
| Blood Raiders | Delve |
| Sansha's Nation | Stain |
| Serpentis | Fountain |

Normal pirate bases are never in high-sec. Since 1.0.2 only patrol gangs on old saved routes, and trips already under way at the update, can still cross high-sec.

**Where pilots may travel.** Normal flights stay in the area around their base, up to 4 jumps by default. Approved freight and special expeditions may go further. A pirate corporation's outposts can sit up to 6 jumps from its base, at most 2 outposts. Empire companies instead get up to 12 bases each (see Numbers). In the older scheduled-conflict path, raiders can pick targets up to 10 jumps from their source. If a saved route becomes illegal, the flight is re-checked every minute; after the third refusal (about 3 minutes) it goes home (since bundle 22, installed 9 Nov 2026). A flight out of sight is docked at its base straight away and its job ends there; a flight you can see warps to a station, docks and goes home (1.0.2), or waits if it cannot. A flight with no base stays where it is. Ships on a mission, ice trip or escort job are the exception: they stand still (see Known gaps).

**Friends and enemies.**
- Caldari and Amarr are friends.
- Gallente and Minmatar are friends.
- Angel Cartel, Guristas and Serpentis are all friends with each other.
- Blood Raiders and Sansha's Nation have no friends on this list.

Friends never count as opponents. Having a different flag does not start a fight by itself, because the pilot's orders and target checks still decide.

**How you make enemies.**
- Attack a faction and it stays hostile to you for 15 minutes. Each new attack restarts the timer.
- A standing below −5 also counts as hostile. Even so, police and bystanders will not attack you for bad standing alone.
- Killing a faction's pilot can lower your standing with it, and can raise it slightly with up to two of its enemies.
- Repeat kills of the same faction in the same system share a 10-minute standing window.

**Working together.** Defence and escort pilots wait in reserve until called, while patrols keep flying their routes. A flight sent on a job stays busy until it is back. Supplies are limited: a pilot whose ship and fallback ship cannot be supplied waits for stock.

**The optional alliance war.** This is a separate demonstration and is off by default. When switched on:
- Two alliances, the Otosela Compact and the Uemon Directorate, set up Fortizar homes in Otosela and Uemon.
- Each runs 3 mining wings and 1 raiding fleet.
- A raid fleet is 10 battleships. A mining fleet is 3 miners and 1 hauler. Defence has no fleet of its own: it borrows ready ships (see below).
- Mined ore is credited only when a mining fleet docks. It docks when its hold reaches 8,000 m³, or after a 180-second mining cycle, whichever comes first.
- A defence fleet launches when a raid reaches the home Fortizar, or when an alliance ship is attacked at home. It stands down 90 seconds after the last shot at it, and will not launch again for the same attack within 30 seconds.
- The war's decisions are made every 5 seconds.
- The war's own fleets fight as separate ships with the same orders. They do not use the fleet-commander rules described on the [AI pilots page](11-ai-pilots-and-corporations.md).
- Raids fly to the enemy Fortizar, fight any defenders there while a player watches, then return. The Fortizar itself takes no damage.
- Home defence must borrow up to 2 ready flights from NPC corporations that were explicitly signed up. With none signed up, a raid goes unopposed.

**Sovereignty.** EVE-style sovereignty records exist, including hubs, campaigns, fuel and ownership changes. They are separate from the faction map. No AI decides to conquer new space or redraw empire borders.

## Compared with real EVE

**Same**
- The four empires, the pirate factions, corporations, alliances and standings all exist.
- Sovereignty belongs to alliances and systems. Working out of a station is a different thing.

**Different**
- LU adds working NPC populations with fixed budgets per faction and job.
- High-sec is measured so that the true value 0.45 counts as high-sec, matching the 0.5 the game client displays.
- The friends list is a simple LU rule, not EVE diplomacy.
- Killing a faction's pilot can raise your standing with its enemies. The code itself notes this differs from real EVE.

**Missing**
- No AI that founds corporations, negotiates, chooses wars or expands territory across the galaxy.

## Numbers

| What | Value |
| --- | --- |
| Empire bases per company | 12 |
| Normal reach from a base | 4 jumps |
| Most empire bases in one system | 2 |
| Hostility after attacking a faction | 15 minutes |
| Standing that counts as hostile | below −5 |
| Standing change window | 10 minutes |
| Alliance war raid | 45 s crossing, 240 s raid, 60 s at home |
| Alliance war fleet size | raid 10 battleships; defence up to 2 borrowed flights; mining 3 miners and 1 hauler |
| Alliance defence | stands down 90 s after the last shot, no relaunch for the same attack within 30 s |
| Pirate corporation outposts | up to 6 jumps from base, at most 2 per corporation |

## Known gaps

- **Alliance war mining:** a mining wing you are watching adds no ore to its alliance; the ore stays in jetcans that vanish when the wing leaves. Unwatched wings are credited a fixed amount.
- **Ships that stand still:** an AI ship on a mission, ice trip or escort job whose route is no longer allowed does not move.
- **Unopposed raids:** turning the war on does not sign up any defenders, so a raid can meet no defence. This is intended.
- **War restarts:** the alliance mining and raid fleets are held in memory and start fresh after a server restart.
- **Hostility timers:** a restart can end a hostility timer early and reset the standing window. Your standing itself is saved.

## Not confirmed

**Unverified:** how this looks in a running game, and the actual settings or staffing in any installed world. This page comes from reading the code only.

## See also

- [AI pilots and corporations](11-ai-pilots-and-corporations.md)
- [Real EVE primer](00-EVE-Online-primer.md)
