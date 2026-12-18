# Space runtime startup and observation

Importing the space runtime no longer starts the world. The game TCP bootstrap
calls `initializeRuntime()` before preloading systems, then calls
`startTicking()` after its listener opens and its shutdown hooks are
registered. Shutdown stops the world timer before stopping the other game
schedulers. Import, failed startup, and a stopped runtime leave no space timer.
Scripts that need a ticking world must call `startTicking()` and `stopTicking()`
explicitly. `EVEJS_SPACE_RUNTIME_AUTOSTART` no longer controls engine startup;
the test preamble still accepts its legacy option for callers that set it.

The mining mission service also starts only in a process that owns world
simulation. Wallet, scheduler-database and reader processes leave pending flight
releases untouched; the loaded world scheduler completes those releases.

Living Universe preparation records its progress before setup begins. A failed
preparation retains the built population and world epoch privately; later passes
resume unfinished substeps, including mining baselines, without rebuilding pilots
or reseeding completed sites. Reads report `LIVING_UNIVERSE_STARTUP_PENDING` until
startup completes. Private pilot identities are prepared and durably saved before
capsuleer adoption or stock initialization can create identity-dependent records.
Legacy recovery addresses use a durable forwarding fence to the actor-and-epoch
identity, retaining the original loss, hold and custody receipts. After the final
save, those identities are published to the directory and Local. A failed publication retries in full
using those saved identities.

## Identity and initialization

The engine keeps its original CommonJS exports object. Transitions, ship
destruction, and NPC services import that object while the engine is loading
their dependencies. Replacing it would leave those consumers holding an
unfinished object. The prototype and methods are attached to that same object.
State is allocated on first use through temporary accessors, which replace
themselves with ordinary writable fields. Boot's preload can therefore use the
runtime before its timer starts, as can existing tests and tools.

Previously construction started a timer on a separate instance, then copied
that instance's fields onto the exports object. Timer callbacks and callers
could consequently read or write different summaries and timer handles. There
is now one receiver for timer callbacks, observations, and stop/start calls.

Direct engine imports still load its dependencies and their configuration. They
are compatibility access, not the recommended dependency for read-only tools.
The config and store isolation rules in the test preamble still apply.

## Repeated capabilities

`node tools/runtime-capability-census.js` reports each literal importer and the
members it accesses through `spaceRuntime`. `--json` provides the same census
for grouping. This is a literal census, not a complete JavaScript call graph;
aliased and computed access is marked for manual review.

On the implementation branch based on `89051cd`, the post-migration scan finds
111 importers. Its largest repeated groups are session scene lookup, 46 files;
entity lookup, 29; scene creation, 19; dynamic inventory spawning, 12; structure
scene synchronization, 9; and dynamic removal, 9. These groups overlap. A scene
lookup also exposes a large mutable scene, so moving all of those calls behind
a differently named function would not narrow their dependency.

The first bounded migration takes two coherent read groups:

- Loaded-system observations, used by Redshift and the TiDi autoscaler.
- Tick observations, used by Redshift and the live-event operator.

They use `runtimeObservation`, which imports no engine. Before the engine loads,
it reports empty observations. Once the engine initializes and publishes its adapter, reads use
the same runtime as gameplay. It exposes copied public solar-system tick
snapshots rather than mutable scenes. Private Abyssal scenes remain excluded.
The focused fake used in tests supplies only scene/tick observations, with no
inventory, combat, persistence, or timer implementation.

Movement, spawning, combat, and one-off capabilities retain their existing
owners. This change does not split the engine or change extension dispatch.
Future migrations should demonstrate repeated consumers and a useful fake
before adding another interface.

## Validation

Focused tests cover import without the legacy startup gate, deferred state,
live summary identity, repeated start/stop and restart, timer callback receiver,
shutdown failure handling, private-scene filtering, and copied histories.
The fast and world lanes cover the existing consumers. No played world or
client cache is used for verification.
