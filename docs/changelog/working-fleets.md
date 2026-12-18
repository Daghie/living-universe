# Working fleets

Ordinary freight now uses one hauler and two escorts in every equipment band.
Feeder, regional and bulk fleets have frigate escorts. Secure and trunk fleets
have cruiser escorts. Frontier convoys keep their existing secure composition.
Cargo stays in the hauler's hold; the escorts use the existing defensive combat
policy. Their hulls and fittings require the same finite supplies as other pilots.

Mining wings, patrols and pirate gangs already travel as fleets. Lowsec mining
expeditions borrow supplied escort wings for their recorded journeys. Defence and
escort reserves stay docked until assigned. Research workers remain a solo
exception for recorded research, datacore collection and return journeys.

There is no ambient shuttle quota, remainder allocation or population top-up.
The population setting limits fleet pilots. A role without a legal base or route
remains absent, and a remainder too small for a whole fleet stays unused. The
current 1,000-pilot world plan places 957 pilots. Industry workers are counted
separately. Resizing and restarting preserve the planned fleet count rather than
trying to reach the ceiling by creating ships.

Every new fleet begins at its assigned berth. Freight departs for its own loaded
job, a recorded pickup or an estate return. Empty freight remains docked even
when the economy is disabled. Mining wings work finite deposits; patrols and
pirates have assigned operating routes. The old scripted convoy demo is suppressed
while Living Universe runs because it has no real freight work.

Escorts use part of the existing pilot budget. More of that budget now goes to
freight, using places that previously became shuttles, but there are still fewer
simultaneous cargo carriers than with solo haulers. Cargo capacity per hauler and
the mining and security shares have not been increased. Sustained throughput and
pirate encounter balance still need qualification in play.

## Applying the change

Population revision 19 requires the [NPC reset workflow](../NPC-WORLD-RESET.md).
Startup refuses an obsolete population; it does not automatically delete or
migrate it. Stop the server, settle hired crews and take the backup through that
workflow before resetting. Player property is preserved, and crews must be
rehired afterwards. This development session did not reset a played world.

## Verification

The fast and world lanes cover fleet composition, freight admission, finite hull
supplies, population resizing and restart adoption below the ceiling. The doctrine
snapshot records 40 added regional escort fits and no changes to existing fits.

All ten selected `verifyLivingUniverse` scripts passed in a fresh disposable
installation. The separate `verifyLowsecWarzone` run passed its four integrated
checks. These selections leave 50 and 59 of the 60 scripts unexecuted respectively;
neither is a full isolated-suite pass. Movement verification uses an explicit
legacy-geography fixture for ice and ore, while population verification tests the
current specialist placement rules. No in-client qualification was performed.
