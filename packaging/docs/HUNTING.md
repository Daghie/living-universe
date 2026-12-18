# Hunter sightings and search

Living Universe hunters need evidence before they can intercept a ship. Local presence starts
an alert without revealing a hull type or destination. Scans suggest public places to investigate.
A private safe spot requires a completed probe cycle before it becomes a warp destination.
Player and NPC ships pass through the same sensors and contact rules.

## Chosen simulation rules

These values are server approximations for this mod. They are not claims of stock client scanning
parity, fitted probe strength or an encounter deadline. No manual scan-angle simulation runs.

- A direct sighting requires an uncloaked, unprotected ship within 250 km, in the observer's
  interaction scope and bubble. A hunter publishes at most one sighting of that target every
  two simulation seconds. Combat acquisition also respects this visibility limit.
- A scan starts ten simulation seconds after the hunter appears, then repeats ten seconds after
  its previous sweep finishes. Its range is 14 AU. The sensor approximates a broad bearing sector
  of 45 degrees and a one-AU range tolerance, returning at most eight matching public locations.
  Stations, gates, planets, moons and asteroid belts qualify. A scan never returns the prey's
  exact coordinates. Investigating a public place may find nothing.
- After those candidates have been investigated, or if there are none, one synthetic combat-probe
  cycle can run per hunter. It takes at least 30 simulation seconds. For signatures below 100 m,
  duration scales by `100 / signatureRadius`; missing signature data uses 100 m. The cycle fails
  if the target moves more than 10 km from the initial sample, leaves range, warps, cloaks, becomes
  protected or leaves the interaction scope. Warp and cloak events invalidate it even if they
  start and finish between samples. This is an abstract NPC sensor capability, not an added
  launcher, charge or pilot skill. `hunterProbingDisabled` disables it on an individual ship.
- A successful probe produces a copied position usable for ten seconds. Moving more than 10 km,
  warping or cloaking invalidates the fix. Its old position is never replaced with a live one.
  `hunterSensorsDisabled`, a collapsed scan resolution, cloaking and warping disable the observer's
  sensors. Timed undock protection and other invulnerability prevent detection of prey.
- Reports retain their source, observer, target identity, observation time, original system,
  location, certainty and expiry for 60 simulation seconds. Expired reports cannot renew a hunt.
  A sighting remains history after its precise location stops being actionable.

The range and probe timings deliberately leave room to move between samples. A busy scene can
delay scanning beyond these minimums. Successful probes and failed searches cost simulation work;
they do not spawn ships or bypass existing warp-scramble and warp-cooldown checks.

## Sharing and gates

Present flight mates, corporation members and members of the same explicit alliance receive
copies of actual reports. A bounded radio pass also delivers them to other corporation/alliance
flights, including virtual responders. It checks up to 128 flights every two simulation seconds,
so a large population adds delivery delay. Recipients keep the original observation time and
expiry. A delivered report grants no live target tracking and does not reserve or deploy backup.

A hunter must be present, able to see the departing ship and within sighting range when a gate
departure happens to learn its exit system. Both player and materialized NPC departures publish
through that check. Arriving later cannot reconstruct the event. A remote recipient must travel
to the reported departure gate before the flight can follow it.

Pirate hunts can follow a witnessed exit outside their patrol corridor. Each crossing uses a
reserved gate journey, with physical approach and dwell when observed. An unwitnessed turn changes
nothing in the report. Hunters search the last observed system until evidence expires and then
travel home. A highsec exit report cancels the hunt and its support orders immediately when a
participating corporation or ally receives it. Ordinary local highsec policing is separate.

## Stalking, tackle and commitment

New population plans replace every second pirate gang per employer with a single
Slasher scout. Combat gangs round up for odd counts, keeping at least one per
employer. The removed gang slots do not buy extra combat gangs. Existing saved
populations keep their ships until an explicit population resize or rebuild.

Scouts carry a microwarpdrive, disruptor and web. They patrol the admitted lowsec
moon-mining corridors using ordinary gate journeys, preferring systems without
another scout or an incoming scout. They revisit the least recently visited
available systems, reconsidering patrol movement every fifteen seconds. They do
not join scheduled fleet battles or long gate camps. Scouts use local and the
directional-scan approximation above, without synthetic combat probes.

A scout that sees prey immediately requests existing combat gangs, nearest by
gate distance first. Public hull classes estimate strength: small hulls count
as one, cruisers two, battlecruisers four, battleships eight and capitals sixteen.
The call seeks 1.5 times the observed strength, up to six combat gangs. It still
attacks if fewer gangs are available. Unrelated cargo and fitting data are not
read. Home defense, supply and reservation checks still apply.

The scout dives as soon as the first responding combat gang enters the system;
it does not wait for the others or the old ten-second stalking minimum. The
warp-out and return tackle run below uses its copied sighting, then fitted
propulsion closes the remaining distance. Confirmed tackle releases backup to
the scout's reported position. Up to four additional scouts within two jumps
can receive separate tackle targets when several ships have been sighted.

The following legacy gang rules also cover saved populations without separate
scout flights. Shared travel, visibility, tackle and cancellation rules apply
to both kinds of hunt.

`xeve.livingUniversePirateHuntsEnabled` defaults to `true`. Set it to `false` to
send active hunts home and keep ordinary encounter combat. Its environment override is
`EVEJS_LIVING_UNIVERSE_PIRATE_HUNTS_ENABLED`.

Player and NPC prey use the same policy. Pirates select recent sensor evidence without
estimating loot, enemy strength or their chances of winning. Hidden cargo and fittings do not
enter the decision.

One or two designated scouts inspect public landmarks at 100 km after a directional scan.
Once they see the prey, they stay on grid at 100 km. A private probe fix alone does not send an
uncommitted scout onto the target. Reserving a visible scout preserves its position.

Scouts spend at least ten seconds stalking before commitment. They request existing corporation
flights first, then members of the same explicit alliance. Busy, unsupplied or reserved flights
cannot respond. At least one available flight stays in its home system for each contributing
corporation/base. No player action creates backup ships or replacement stock.

A ship under attack may defend itself while its hunt is still stalking, staging or returning.
That exception admits the recorded aggressor and its player's ships for the existing one-minute
retaliation window. It does not commit the hunt against unrelated traffic.

Support travels to the reported system through the gate graph and waits at a public landmark
away from the reported grid. Once support arrives and fitted tackle is available, the hunt
commits. The designated tacklers warp out and back onto their copied sighting. A ship already
within tackle range fights immediately; a scrambled tackler approaches and fights instead.
There is one outbound tackle run, so normal combat cannot restart a warp-away loop.

An active fitted scrambler or disruptor on the prey releases the response ships. They warp to
the tackler's reported position, acquire the prey and fire. Losing the tackle later does not
recall the response. Tacklers orbit inside their fitted module's range. Other hostile modules
and weapons retain their normal activation checks. Hunt orders wake their assigned native
controllers without requiring the player to shoot first.

A hunt can reserve three supporting flights. At most 32 hunts run at once. Searching lasts at
most five minutes, accepts six pursuit legs and requires a return path of no more than six gates
outside highsec. These search limits do not interrupt a committed fight with visible prey.

Once committed, the fleet fights until its ships or its prey are dead. Bad odds, damage and
casualties never order a retreat. Escaped or hidden prey can still exhaust the available evidence,
and a witnessed highsec exit still ends pursuit. Returned ships retain damage, ammunition and
losses. The same scouts wait two minutes before starting another hunt.

The server records discovery, support reservations, commitment and cancellation reasons
under `PirateHunt`. The flight row retains the current decision and a bounded recent trace.
Pirates can hunt NPC prey, lack available support or lose contact.
[Travel implementation](../../docs/changelog/pirate-hunts.md).

The flight stores its report in the existing Living Universe flight row. Virtual travel preserves
that history. Rematerialization carries the original observation time and binds the same prey
pilot to its new physical ship ID. It cannot generate past sightings.

## Hunts without players nearby

A supplied pirate camping a public gate can observe supplied NPC traffic during that traffic's
timed post-jump dwell. Ships at the same duty anchor or an arrived mission anchor can also meet.
Sharing a system or route is insufficient: docked ships, gate transit protection, crossing warps,
other anchors and ships already owned by a scheduled encounter produce no virtual report.

These observations name a public anchor, expire after sixty seconds and carry the observed hull
classes, including escorts. They reveal no cargo, fitting or private position. A scout can reserve
a hunt from this evidence without a player session. Support must complete its ordinary journey
before its issued hulls and tackle count toward commitment. At least one home flight remains.
Physical ships resume the same hunt when a player arrives, using physical visibility and fittings.

Virtual scouting does not reconstruct unwitnessed gate departures. Prey that leaves the observed
anchor cannot renew that contact; stale information or the expedition deadline sends hunters home.
It adds no separate damage or loss resolver. Existing physical combat and scheduled off-grid
conflicts retain their respective combat accounting.

Each two-second pass rotates through at most 32 new scouts, also services active hunts, and checks
at most 16 traffic candidates per scout and 512 candidate pairs in total. Candidate grouping makes
one pass over the flight list. Busy systems can delay or miss a sighting. The existing world metrics
`virtualHuntObservations` and `virtualHuntComparisons` count these observations and the latest scan
work separately from scheduled conflict encounters.

These rules govern Living Universe predators. Scripted Drifter boss behavior and explicit manual
escort movement retain their existing separate movement rules.

## Runtime budget and verification

Each scene permits at most 64 candidate samples per simulation tick. Pending hunters rotate
through that budget, including unfinished sweeps, so a large sweep cannot indefinitely exclude
another hunter. Each batch shares one scan report. Each controller retains at most 32 reports.
Public search history expires too.

Run `node tools/hunter-intel-profile.js` from the repository root for a database-free workload of
32 hunters, 1,000 prey, 80 public locations and 1,250 radio recipients over ten simulated minutes.
It reports per-tick CPU time and the maximum sample count. This excludes world simulation,
materialization and database flush costs.

Measured on the development machine on 2026-09-07, that workload took 0.72 ms median and
1.27 ms at the 95th percentile per tick, with a 2.68 ms maximum over 6,000 ticks. The maximum
candidate count was 64. These are synthetic measurements, not a live-server latency promise.

Automated tests exercise player/NPC parity, hidden-destination rejection, cloak/warp cancellation,
probe completion, public search, expiry, sharing, late observers and budget limits. The cross-gate
tests run the actual flight pursuit and NPC departure paths, including direction reversal and
highsec give-up. They are not a live-client encounter test.
