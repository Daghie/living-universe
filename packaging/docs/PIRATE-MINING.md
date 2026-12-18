# Pirate mining and supplies

Pirate factions use their existing ore miners and escorts to supply their factories.
Moon crews keep their dedicated escorts. Every trip leaves an actual berth, follows
legal gates, consumes finite ore and returns surviving cargo to a real dock.

Supply wings choose the shortest legal route containing an ore that yields a
missing mineral. They can meet a supplied escort from another system at the
miner's departure berth before leaving together. Each crew keeps its own return
berth. Mining aims for useful cargo or the shortage it can cover, using fitted
holds and yields, with at most 30 minutes at the site.

Supply trips have no per-dispatch, per-faction or worldwide count cap.
Available miners, supplied escorts, free sites and current shortages determine
which trips can leave. Returns with pending deposits retain their crew and cargo.
No ships or pilots are created to meet a shortage;
moon work, cargo custody and recovery claims keep their crews.

Supply planning runs at most once a minute and returns up to 16 origin lists
in the existing rotating order, with each current faction represented.
It inspects every current want in the existing order and offers at most eight
destinations. Ore enters the list only when an active site or the exact native
belt survey proves it is present now; saved depletion takes precedence.
Within a want, shortest legal distance, ore volume per mineral output and item
number retain their existing order. Ordinary home belts and sites and escorted
lowsec sources come before backup home deposits across the faction's current
origins. When an initial origin cannot offer real ore, or offers only backup,
remaining origins of that faction are checked when a current source could
help. A backup is offered only when none of its current wants has another
real source in legal reach from any of its current eligible origins.
Measured deficits get priority, followed by other factory working gaps. Dispatch
tries up to eight supply offers per wing, then up to eight ordinary home choices.
Ordinary ore wings reserve separate asteroid belts, shared with empire miners;
several wings can work one system. A taken belt sends a wing to another free belt
with compatible ore there. Home deposits, anomalies and moon sites keep their
existing system exclusions. A ready miner can continue its ordinary home rotation when a supply
site or escort is unavailable. Shortages grant no additional corridor or station
rights.

The owner's 14 October 2026 decision accepts escort waits and the changed mineral
mix: more ore and Tritanium can arrive sooner while some minerals arrive more
slowly, and more Angel wings may leave home on supply trips. No additional escort
or pilot allocation accompanies the removal of the trip caps.

## Backup home deposits

Each faction has four finite Veldspar deposits of 20,000 m3 each in its mining
home territory. Angel and Serpentis also have one small 6,000 m3 Omber deposit
for Isogen. These are ordinary ore anomalies that players can scan, warp to and
mine; NPCs and players consume the same remaining ore.

A deposit renews 24 real hours after it is depleted (time the server was off counts). Its remaining ore and
renewal clock survive a restart, and ordinary anomaly rotation does not refill a
partially mined deposit.
The backups supply needed minerals when no other current home or legally
reachable corridor source can do so. A restored or renewed real source is read
on the next planning pass rather than hidden by an older empty-source hint.
Routine clock updates share the normal save batch. Creation, depletion and
renewal keep their durable checkpoints. A damaged or unavailable deposit is
reported separately while the other deposits and mining dispatch continue;
failed checkpoints retry before issuing any new ore.

ORE miners and their Orca foreman use their faction's Industrial Livery when
they appear in space. Angel, Blood Raider, Guristas and Sansha liveries are
available in the static catalog. It has no Serpentis Industrial Livery; those
hulls retain their default appearance. This also applies when saved flights
next materialize and does not require a population rebuild.

All five factions use their authorized factory bases and reserve docks. Newly
mined ore stays in faction custody, earns no automatic cash payment, and is
refined at its actual authorized landing dock. A real cargo crew carries ore
from other berths and moves minerals between authorized bases. Factories may
consume strategic minerals; working buffers and strategic reserves share supply.

An arrival at a physical berth outside faction stock authority holds its ore in
separate drop-off custody. A real hauler must deliver it to an authorized base
before factories can use it. Saved settlement splits, custody receipts, refining
runs and delivery receipts prevent repeat stock or income after a restart.

Pirates receive no daily station-trading allowance. Mineral sell orders require
real excess above the reserve floors; broader market imports remain deferred.
Supplies require finite stock and spend existing cash. Starting
allocation and capital are unchanged. Losing the equipment needed to mine or
escort a return can still strand a faction. Existing pirate feeder cargo crews
can serve the full length of an authorized factory route. Their fitted holds,
security access, endpoint rights and operating territory still constrain freight.

## Stock targets

The shared [mineral reserve policy](../../docs/MINERAL-RESERVES.md) owns the
working and strategic targets. Each factory keeps three online days of measured
input use plus a recovery burst costed from about 24 of its actual assigned
pilots, including its largest mining wing and existing escorts. Reserve-only
docks have no second manufacturing burst. The faction's strategic Tritanium
floor is 500 million ready units across all authorized bases.
Each headquarters receives its 200,000-unit Tritanium shelf through actual
refining and freight. Shelf delivery can use strategic placement stock while
protecting real source factory requests and the shelves at other headquarters.
Full working bursts remain true-cost goals that can take weeks to fill.

Native refining yields pool ore grades toward mineral gaps while cargo and
receipts retain exact item types. All delivered ore is refined, including
advanced and moon ores; incomplete portions wait for more real ore. Existing
minerals, inbound freight, pending refining, deposits and open mining requests
cover each obligation once. At most 16 rotating factory docks receive reserve
input plans per pulse. A target grants no ore or minerals.

## Existing worlds

This fleet layout requires population revision 21. Startup refuses an older
population rather than silently replacing its pilots, bases and history. Back up
the world and use the operator's explicit NPC population rebuild procedure before
adopting it. Deploying the source alone does not migrate a saved population.
No played world is reset by this change. Worlds already on a supported population
derive the new targets when loaded, without a population rebuild or stock grant.
Old frozen sale/retention splits and committed receipts keep their original terms.

The normal lowsec moon-ore content pack must be installed for moon sites to exist.
Disabling `livingUniversePirateMiningEnabled` stops new pirate mining trips;
already assigned expeditions still return home. It defaults to enabled.
`livingUniversePirateMiningSliceMs` (default 10, whole milliseconds 0-1000)
limits the game-thread time one pirate mining pass spends on launch attempts in
one go; the rest of the pass continues about a second later, so wings that are
ready together launch over a few seconds instead of freezing the server in one
tick. `0` runs the whole pass at once.

Automated checks cover escorted supply, legal routes, finite deposits and real-time
renewal, refining and freight, restart custody and factory installs
for all five factions. Live-client observation is a separate check.
