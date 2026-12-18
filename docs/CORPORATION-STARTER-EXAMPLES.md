# Corporation starter examples

A new LU corporation gets a small set of T1 fittings and matching training plans the first time
LU sees its player CEO. This gives players a working example to start from, instead of requiring
hours of fitting and skill-plan setup before recruiting their first members.

These are initial defaults, not a prescribed fleet composition or a claim that these are the best
ships for every job. Maintainers can change the selection. Players can edit, add to or replace
everything in the normal Corporation Fittings and Corporation Skill Plans windows. The defaults
do not add a new settings screen or restrict the corporation to particular ship races.

| Step 1 role | Initial ship | Purpose |
| --- | --- | --- |
| Miner | Pioneer | T1 mining lasers, yield upgrades, survey chipset and shield buffer |
| Combat | Thrasher | Autocannon escort with a passive shield buffer |
| Fleet Logistics | Scythe | Shield repairs with enough capacitor support for its starter skills |
| Explorer | Heron | Core probes, data and relic analyzers |
| Industrial | Nereus | General transport for industrial work |
| Salvager | Catalyst | Salvagers, tractor beams and capacitor support |
| Hauler | Badger | Cargo space and a shield buffer |
| Trader | Nereus | Travel/cargo example; the current sub-track uses the Industrial ship |
| Scientist | Nereus | Travel/cargo example; the current sub-track uses the Industrial ship |
| Mining Logistics | Porpoise | Mining and shield bursts; this optional track is not flown by LU yet |

Only one example is supplied per occupation/step. Alternative racial fittings at the same step
would make pilots train both; adding more variants should be a deliberate choice by the CEO.

`[Auto Corp] All 1` teaches the Magic 14 to III. Each occupation's plan includes its fit's hull,
module, drone and ammunition prerequisites, plus basic work skills. The Industrial plan also
covers the active starter fleet's T1 manufacturing recipes; Trader adds basic market skills and
Scientist adds basic blueprint research/copying skills. Every prerequisite level is stored in
training order. T1 still requires training, and the Porpoise's normal hull prerequisites are
substantial; that optional plan does not make every miner train a command ship.

Ships, modules, ammo and drones are authored by name in
`server/src/_secondary/playerCorporations/careers/starterExamples.js`. The same file owns the
deliberate work-skill targets. Other requirements are derived from the installed game's data.
The corporation still needs its normal office, blueprints, materials and funds to build ships:
the examples are saved fittings and training goals, not free ships or instant skills.

The existing once-per-corporation example marker is retained. A corporation that already received
examples keeps its setup, including empty plans it has not filled. On first-time initialization,
existing named fittings and plans are preserved; a different existing hull gets its own native
requirements rather than another race's starter training. Once initialization succeeds, deleted
examples are not recreated on restart. Legacy ladder migration runs before this initialization.

Fitting or plan capacity errors and failed persistence flushes leave initialization incomplete.
The next server start retries missing records without duplicates. Fittings and plans are flushed
before the completion marker is recorded.
