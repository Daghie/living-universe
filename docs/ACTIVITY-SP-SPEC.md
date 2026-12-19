# Activity SP implementation specification

Status: implementation proposal, 2026-09-19. No gameplay code has been changed.
The reward basis and level-boundary behavior below are confirmed user decisions.
Other defaults are recommendations, identified where they affect gameplay.

## Goal and agreed behavior

Build a separately installable EveJS mod, provisionally named Activity SP, that
also works alongside Living Universe. LU must not be a dependency. Keep the mod's
release, configuration, client sources and player balances independent of LU.
This document lives in LU's project documentation because this is the integration
codebase inspected; the eventual mod should have its own repository/package.

- Characters have separate Combat, Navigation and Mining SP banks.
- Combat rewards scale with actual damage dealt to other ships or rats.
- Mining rewards scale with successful mining output.
- Completed warps, gate jumps and docking earn Navigation SP.
- Newly earned points automatically enter the currently training skill when its
  category matches. Other points accumulate in their own category's bank.
- Players can manually spend a matching bank on the currently training skill.
  Any positive whole-SP amount can be applied; completing a level is unnecessary.
- An injection stops at the current queued level. Overflow stays banked, even
  when the next queued entry has the same category or is the same skill.
- Existing banks are not automatically consumed when training changes or when
  new rewards arrive. Manual injection is the mechanism for spending old banks.
- Each skill has exactly one category initially. The schema supports additional
  categories and explicit balance migrations later.

Recommended v1 details: banks belong to characters, not accounts; they do not
expire or have a gameplay cap; no cross-category exchange; no rewards from LU
employees or autonomous NPCs. A paused or empty queue banks all awards. Normal
training continues independently. Disabling/removing the mod retains bank data
and already trained SP; it stops new rewards and removes the companion UI after
restart/reconnect. Enabling does not require the UI to remain open to earn SP.

## Evidence and implementation boundaries

Primary code baseline is `dev` commit
`9f0aea3a7cf82676ffd3113eea02a91e6553d973`, an EveJS 0.12.8 merge, in the clean
`docs/activity-sp-spec` worktree. Relative source links and line numbers below
refer to that baseline. The original working checkout has additional changes;
their presence is not evidence that they have shipped in `dev`.

The local generated skill catalog was read without modification from the original
checkout. It identifies static-data build 3396210 and contains 588 records across
25 groups, of which 511 are published. It is not committed source and is not a
promise that every future EveJS build contains the same skills.

The launcher documentation and pinned AutoMining implementation are additional
primary sources. They demonstrate integration patterns, not compatibility with
this exact combined mod set. Live-client verification is still required.

### Recommended package and adapter design

Ship a CommonJS loader package, initially claiming only the native backend.
The launcher example uses manifest schema 3, `kind: "loader"`,
`activation.strategy: "loader_rename"`, and `restart: "game_server"`.
Start disabled and preserve a stable mod ID. The final repository contains an
authored loader, reward service, category registry, bank repository, RPC service,
Python 2.7 bootstrap/window, supported-build adapters and tests.
[Package contract](https://github.com/V0nCleef/evejs-launcher/blob/main/docs/how-to-make-a-mod/01-first-mod.md)
and [activation contract](https://github.com/V0nCleef/evejs-launcher/blob/main/docs/how-to-make-a-mod/02-activation.md).

Keep all gameplay policy in factories taking explicit dependencies. Proposed
logical components, not existing files or APIs:

| Component | Responsibility |
| --- | --- |
| `activitySources` | Convert successful engine operations into attributed events. |
| `rewardPolicy` | Convert output to SP, retaining fractional credit. |
| `categoryRegistry` | Resolve each skill to one stable category. |
| `activitySpStore` | Own banks, revisions and operation receipts. |
| `trainingAwardAdapter` | Plan and commit an award through skill/character owners. |
| `activitySpService` | Authenticate UI calls and return bounded DTOs. |
| `loginDelivery` | Compose authored client code with the existing handshake. |

The clean baseline starts secondary services with an explicit runtime context
containing the service manager and extension host
([bootstrap](../server/bootstrap.js#L320),
[runtime context](../server/src/runtimeContext.js)). A secondary entry can
register the mod's RPC service there. `ServiceManager.register` overwrites an
existing same-named registration after warning, so the adapter must explicitly
reject a name collision before calling it
([service manager](../server/src/services/serviceManager.js#L23)).

External loaders do not automatically become discovered secondary services.
Supply a reviewed startup adapter that calls the same service factory at the
appropriate bootstrap boundary. For development, an owned secondary entry can
exercise that factory. The packaged loader must prove its startup order and
early recovery before enabling activity hooks.

Some required functions are lexical locals, so replacing an exported helper is
insufficient. Prefer small additive engine events and one training-owner API.
Until those are available upstream, use reviewed, version-specific in-memory
source insertions packaged with the mod. The pinned
[AutoMining loader](https://github.com/V0nCleef/EveJS-Automining/blob/05a2924b3bf2fe4baa1caf5cdc1413a9d3128b0b/loader.js)
shows `_compile`/`_load` composition and compatibility checks. It is an example,
not a stable EveJS plugin API. Never ship a replacement copy of LU's runtime.

Validate every required insertion before activating rewards. Check incoming source
after earlier loaders have transformed it, preserve previous wrappers, and do not
silently run with mining or travel missing. Support explicit stock and LU adapter
profiles. An unknown build reports unsupported and leaves ordinary gameplay
unchanged. Test both relevant loader orders; `loadAfter` only orders preloads and
does not make source patches compatible.
[Dependency contract](https://github.com/V0nCleef/evejs-launcher/blob/main/docs/how-to-make-a-mod/10-dependencies.md).

```mermaid
flowchart TD
    A[Successful engine activity] --> B[Resolve player and output]
    B --> C[Reward policy and fractional carry]
    C --> D{Active skill matches?}
    D -->|No| E[Credit category bank]
    D -->|Yes| F[Apply newly earned SP up to current level]
    F --> G[Bank overflow]
    H[Player clicks Inject] --> I[Validate current skill and preview]
    I --> J[Apply selected bank up to current level]
    E --> K[Durable owner-coordinated commit]
    G --> K
    J --> K
    K --> L[Refresh skill queue and Activity SP window]
```

## Reward quantities and event contract

Proposed internal event shape:

```js
{
  eventID,             // authoritative operation ID plus target/sub-operation
  kind,                // damageApplied, miningTransferred, warp, gate, dock
  characterID,         // resolved by the server, never supplied by the UI
  sourceKind,          // pilotedShip, controlledDrone, controlledFighter
  sourceEntityID,
  targetEntityID,
  occurredAt,          // server time in the adapter's documented clock
  output,              // effective HP or successfully transferred volume
  resourceTypeID,      // mining only
  rulesVersion
}
```

Events are synchronous owner-phase facts, not client claims. Reject nonfinite or
negative quantities. Preserve distinct targets for area attacks. Stable operation
identity must survive retries; timestamp-only identity is insufficient.

Use these configurable equations, with no proposed production rates yet:

```text
combat award = effective HP removed * combatSpPerHp
mining award = transferred volume in m3 * miningSpPerM3 * resource multiplier
navigation award = configured SP for completed warp, gate jump or dock
```

Start resource multipliers at 1 unless balance testing justifies differences.
Damage to repaired HP can earn again, and repeating a real route earns again.
Those follow output/event-based rewards. Caps, cooldowns, PvP exclusions and
diminishing returns would be additional gameplay choices, not implicit anti-abuse
rules. Reject duplicate events and self-damage regardless of balancing policy.

Keep fractional reward carry per category; truncating every small hit separately
would disadvantage rapid weapons. Recommended representation is integer micro-SP
with decimal-string serialization for durable/transport values and integer/rational
rate arithmetic. Define output quantization once in the source adapter, carry the
division remainder, and test equivalent split/combined output within that declared
precision. Only whole SP enters the skill engine. Do not overflow JavaScript safe
integers when converting amounts; clamp the injection request to the small number
of points the current level can accept before converting to Number.

No daily/world activity polling is necessary. Admit each qualifying event once.
UI notification coalescing may occur, but must not change reward or training
ordering. A subsequent event can award into a newly advanced queue entry; leftover
points from the preceding event cannot.

## Complete initial category policy

This is a proposed mapping policy, not a user-approved assignment for every edge
skill. Navigation is deliberately limited to the Navigation group as requested.
Resolve exact canonical skill names to runtime IDs at startup; do not match
substrings such as "Engineering" across unrelated groups.

| Default category | Exact skill groups |
| --- | --- |
| Combat | Armor; Drones; Electronic Systems; Engineering; Fake Skills; Fleet Support; Gunnery; Missiles; Neural Enhancement; Rigging; Scanning; Shields; Social; Spaceship Command; Structure Management; Subsystems; Targeting |
| Navigation | Navigation |
| Mining | Corporation Management; Planet Management; Production; Resource Processing; Science; Sequencing; Trade |

Apply these exact-name overrides to Mining:

- Mining Drone Operation; Mining Drone Specialization; Ice Harvesting Drone
  Operation; Ice Harvesting Drone Specialization; Salvage Drone Operation;
  Salvage Drone Specialization; Survey; Anchoring.
- Mining Frigate; Mining Destroyer; Mining Barge; Exhumers; Expedition Frigates;
  Expedition Command Ships; Industrial Command Ships; Capital Industrial Ships.
- Amarr Hauler; Caldari Hauler; Gallente Hauler; Minmatar Hauler; Jove Hauler;
  ORE Hauler; Upwell Hauler; Transport Ships.
- Amarr Freighter; Caldari Freighter; Gallente Freighter; Minmatar Freighter;
  ORE Freighter; Upwell Freighter; Jump Freighters.

General drone support, general Spaceship Command and general fitting skills stay
Combat despite helping industrial fits. All current rigging stays Combat; the
inspected catalog has no dedicated mining rigging skill. Science defaults to
Mining even where its name resembles a combat subsystem. Combat structure skills
remain Combat. Scanning/Social, corporation administration and cosmetic Sequencing
are broad v1 allocations that can become separate categories later.

At build qualification, generate an exhaustive report from the actual catalog:
skill name, group, assigned category and override reason. Require all 588 inspected
records to resolve exactly once and all listed overrides to resolve exactly once.
Unpublished/test skills receive a classification but gain no new trainability.
An unknown group or missing/ambiguous override fails compatibility qualification;
do not silently allocate it to Combat. New skills in known groups inherit that
group and appear in the next review report.

Store `categorySchemaVersion` separately from `rewardRulesVersion`. A future split
must define how old balances migrate. Never duplicate the full parent balance into
each child category. Historical trained SP does not get reallocated.

## Training-owner operation

### What the code already provides

[`getQueueSnapshot`](../server/src/services/skills/training/skillQueueRuntime.js#L792)
first settles completed training, then exposes `active`, `currentEntry`,
`trainingDestinationSP`, `trainingToLevel` and projected skill records. Partial
elapsed training is projected; it is not necessarily already in the base record.
[`rebaseActiveTrainingProgress`](../server/src/services/skills/training/skillQueueRuntime.js#L999)
shows how the existing owner materializes it and resets the start time.

[`applyFreeSkillPoints`](../server/src/services/skills/training/skillQueueRuntime.js#L1622)
explicitly rejects applying to the actively training skill. Its internal sibling
uses the unrestricted character free-SP balance, updates skills/queue/character
state, emits dogma and queue notifications and reschedules completion
([internal application](../server/src/services/skills/training/skillQueueRuntime.js#L1493)).
Calling the internal function after temporarily crediting unrestricted SP would
expose category points to stock spending and does not solve partial progress or
transaction safety. Do not implement that workaround.

### New contract to implement

Add a narrow skill-owner operation, provisionally `applyActivitySkillPoints`,
accepting an internal award request and injected bank/commit capabilities. Expose
it through the reviewed adapter, and through the mod API on supported LU builds.
The client never supplies an authoritative character, skill point total or rate.

For each synchronous operation:

1. Serialize mutation for the character and reject/recover an unfinished commit.
   Capture one authoritative timestamp for settlement, projection and rebase.
2. Settle ordinary completed training. For manual requests, compare the resulting
   queue identity with the preview before spending anything. If it changed, return
   a fresh snapshot and `TRAINING_CHANGED`.
3. Resolve the active entry, injected skill, category and clone/training eligibility
   using the owning skill code. Paused/empty/mismatched queues cannot consume SP.
   Award requests still bank their newly earned points in these cases.
4. Materialize partial passive training in the planned after-state, once. The
   production helper currently writes immediately; factor its math into a planner
   rather than calling it before a durable intent exists.
5. Let `capacity = max(0, destinationSP - projectedTrainedSP)`.
   Manual allowance is the previewed bank amount, limited by current balance.
   Automatic allowance is only the new whole-SP award.
   Apply `min(allowance, capacity)`.
6. Plan skill record, category balance, total trained SP, history, queue and
   operation receipt changes together. Ordinary unrestricted free SP is unchanged.
7. If the level is complete, remove satisfied queue entries and resume normal
   queue progression. Do not carry the remaining award into a second entry.
8. Commit through the durable protocol below, then invalidate skill/queue caches,
   emit existing skill/dogma/queue notifications and schedule the next completion.
   Emit a separate Activity SP snapshot; do not report category balances as stock
   unrestricted free SP.

Use the existing history event semantics where compatible and a mod receipt for
the category/source; do not invent client event IDs without checking the client.
Also update completion metadata such as finished skills when a level finishes.
All owner results must be checked; a failed write is not a successful injection.

Example: old Mining bank 500, new award 100, active level needs 30. Auto-apply 30,
leaving 570 banked. The next event earns 20 and may apply those 20 to the new active
level. It must not spend the pre-existing 570. A manual injection against that
level can use up to the previewed bank amount, and again stops at its boundary.

## Persistence, ownership and crash recovery

The current store does not expose the required atomic cross-owner operation.
[`flushTablesSync`](../server/src/gameStore/index.js#L2074) loops through individual
table flushes; it is not one transaction. The skills owner writes skills through
[`replaceCharacterSkillRecords`](../server/src/services/skills/skillState.js#L997),
which also updates character totals. Queue state has its own
[owner](../server/src/services/skills/training/skillQueueState.js). Preserve these
ownership boundaries rather than writing raw SQLite from the mod.

Recommended first implementation: a durable per-character intent journal plus
idempotent owner operations. This is new work, not an existing guarantee.

- Declare flat runtime tables `activitySpCharacters` and `activitySpOperations`
  under `service:activitySp`, and register them in the SQLite runtime table set.
  The ownership registry and SQLite classification are separate requirements
  ([ownership](../server/src/gameStore/tableOwnership.js),
  [runtime tables](../server/src/gameStore/index.js#L229)). The stock-build adapter
  must provide equivalent persistence without requiring LU's registry.
- Character rows contain schema version, category balances and fractional carry,
  a monotonic bank revision, and at most one pending mutation reference. Store
  rows by character key; never clone an all-character root for one reward.
- Before applying any award mutation, durably write an operation intent containing
  its immutable request identity, before-revisions, exact after-values and result.
  After-values include only the affected skill-owned fields, queue state, bank
  row and character skill metadata. Do not replay an entire old character record
  over wallet, location or other unrelated changes.
- Apply through owner methods, durably flush the affected changes, then durably
  mark the operation complete. Only then acknowledge spending and publish the
  resulting client state. Reapplication sets exact after-values rather than adding
  the delta again. History entries carry operation identity to avoid duplicates.
- Until completion, all competing skill mutations for that character must either
  finish recovery or refuse with `RECOVERY_REQUIRED`. Cover queue RPCs, passive
  settlement/scheduler callbacks, grants, extraction and administrative changes.
  A mutex in the mod alone is insufficient because stock writers do not use it.
- On restart, replay pending intents before skill reads/training jobs/player login
  can observe them. A disabled mod must still complete pending persistence recovery
  before its integration can be removed. Normal disable should drain operations;
  a launcher removal after an unclean exit must retain/run the recovery adapter or
  refuse removal until recovery is complete.
- If a flush has an uncertain outcome, keep the intent and fence the character's
  skill mutations. Do not refund optimistically or acknowledge success. Expose the
  pending operation and failure to the operator for recovery.

This protocol requires owner integration and crash-injection tests before it is
safe to ship. A grouped gameStore transaction may replace it if implemented with
the same cache/worker fencing and ownership rules, but direct writes on a second
SQLite connection are not an acceptable shortcut. Ordinary gameplay remains
available when an unsupported adapter never activated; an already pending mutation
must be recovered, not ignored to achieve that fallback.

Use durable bank-only operations for unmatched rewards too. Dedupe internal events
by server-generated IDs; preserve IDs across retries. For manual RPCs, issue an
opaque, session-bound preview token containing the revision/target identity and
spend ceiling. Consume it once, persist its receipt, and return the same result
for retries. Invalid old tokens cannot become new requests after receipt pruning.
Keep only the latest 128 completed manual receipts per character as a proposed
retry window; expired tokens return `REQUEST_EXPIRED`. Pending records never expire.
Completed internal event receipts can compact behind a durable producer watermark
only when that producer guarantees ordered delivery and no replay below it.

Receipt/cache limits must never discard unpaid authoritative work. Fail reward
admission visibly on durable-storage failure instead of silently dropping a queue
entry. No claim of exactly-once replay across a crash between world activity and
reward admission is made by the existing code. Proving that stronger property
requires durable source-operation identity and coordinated activity/reward commit;
the acceptance boundary for v1 is that every durably admitted reward and every
acknowledged injection survives without loss or duplication.

## In-game RPC and client delivery

Register a distinct service, provisionally `activitySp`, with these new methods:

| Method | Request and result |
| --- | --- |
| `GetStatus` | No character argument. Returns three balances, bank revision, active skill/level/category, projected progress, rates and injection eligibility. |
| `PreviewInjection` | Category only. Returns maximum applicable amount, overflow, current target and a single-use preview token. |
| `InjectBank` | Preview token and request ID. Returns actual applied amount and refreshed status, or a specific refusal. |
| `GetSkillCategories` | Catalog version and bounded page request; returns names, groups and category assignments. |
| `ClientReady` | Validated payload version/generation bound to the authenticated session. |

Decode bounded JSON strings with the existing marshaling conventions. Reject
unexpected fields, invalid categories and malformed tokens. The example's
[server handlers](https://github.com/V0nCleef/evejs-launcher/blob/main/examples/ingame-settings/settings-handlers.js)
illustrate tagged text/Buffer decoding and session-derived character identity.
Copy the pattern, not its demonstration settings or service identity.

Reject stale bank revisions and target changes with a fresh preview; do not spend
more than the player saw. Automatic rewards can invalidate a preview, so show
"Balance changed; review updated amount" and allow a new click. Replayed successful
requests return their receipt even if the current queue has since advanced.

The window shows category balances, current training, SP needed to finish the
queued level, automatic-injection status and an Inject button for the compatible
bank. The inline preview states applied amount and overflow. It needs no modal
confirmation for every click. Show useful disabled reasons: no training, paused,
different category, empty bank, pending recovery or unsupported client. Include a
searchable category list. Rates are operator settings, not editable client claims.

Open through `/activitysp`, implemented with a narrow command adapter.
[`chatCommands`](../server/src/services/chat/chatCommands.js#L13390) exports a
dispatcher, not a generic registration API. Compose its wrapper before callers
capture it, or use an anchored dispatch insertion. Preserve its handled/success
semantics and pass every other command through untouched.

Deliver authored Python 2.7 code at login; never modify the client's archive or
shared command classes. The existing handshake's lexical
[`buildTidiSignedFunc`](../server/src/network/tcp/handshake.js#L164) composes TiDi,
portrait and optional skill-extractor behavior. Extending `_testing` exports alone
will not alter that lexical call. Preserve the original expression and return
value, then run the mod's bootstrap in a private namespace.

Follow the [login walkthrough](https://github.com/V0nCleef/evejs-launcher/blob/main/examples/ingame-settings/LOGIN-HANDSHAKE.md)
and the pinned
[composition example](https://github.com/V0nCleef/EveJS-Automining/blob/05a2924b3bf2fe4baa1caf5cdc1413a9d3128b0b/lib/loginDelivery.js).
The latter checks a marshaled-string envelope and bounds encoded payload size;
its hashes, mod names and legacy fallback must not be copied as this mod's policy.
Use bounded cooperative readiness retries, validate character/connection/generation,
install one controller, acknowledge success, and only then permit the open event.
Dispose handlers and pending work on disconnect, character change or replacement.
Keep normal login functional if the companion fails.

Send coalesced change notifications while the window is open and reload on open,
reconnect or stale revision. The client may animate training progress locally but
cannot calculate authoritative spendable points. No background status polling of
all characters and no new HTTP listener are needed.

## Work bounds and invalidation

Avoid calling the existing full snapshot/application pipeline per projectile.
Even cached [`getQueueSnapshot`](../server/src/services/skills/training/skillQueueRuntime.js#L815)
clones projected skills and constructs Maps; `getCharacterBaseSkillMap` also clones
the character's skills ([skill state](../server/src/services/skills/skillState.js#L807)).
`persistSkillMap` replaces all the character's records. Root writes also require
review of downstream dirty-row detection, serialization and persistence work.

Implement narrow per-character active-training reads and affected-skill writes
inside the owners. Resolve category IDs once per catalog version. Eligibility for
NPC-only activity must return before reading any bank or player skill state.
Do not build a world/player index for each question. Coalesce notifications and
storage handoffs only when preserving the event sequence and stopping boundary;
do not delay category decisions until a later skill has started training.

If derived active-training caches are introduced, the skill owner owns them.
Bound them by online/recently active characters with explicit eviction. Invalidate
through actual mutation paths for queue start/pause/reorder/completion, SP grant,
extraction, skill removal, clone/attribute/implant/booster changes, and catalog
replacement. No authoritative bank or pending write may disappear on eviction.
Initial implementation may avoid that cache if targeted reads meet measurements.

Instrument owner calls, records cloned, rows serialized, receipts retained and
notification counts. Use at least 5,000 unrelated NPCs and 10,000 unrelated
character bank rows in deterministic work-count fixtures. Increasing unrelated
population must not increase work for one award. Measure a representative busy
combat/mining session separately; a work-count test is not a tick-latency claim.

## Four implementation phases

Build in order. Each phase leaves a testable result and must pass its completion
checks before the next phase enables dependent behavior. The detailed contracts
elsewhere in this specification remain the scope for these phases.

| Phase | Result | Depends on |
| --- | --- | --- |
| 1. Mod foundation and skill categories | Independently loadable mod with a validated category catalog and client delivery proof. | Supported build selection. |
| 2. SP banks and safe training injection | Persistent banks and a tested partial-injection operation with crash recovery. | Phase 1. |
| 3. Activity rewards and automatic injection | Combat, mining and navigation earn correctly attributed SP during play. | Phase 2. |
| 4. Player window and release qualification | Usable in-game controls and a qualified standalone package compatible with LU. | Phase 3. |

### Phase 1: Mod foundation and skill categories

- Create the standalone package, configuration and service factories. Pin stock
  and LU adapter profiles, validate required integration points, and register the
  distinct RPC service without replacing an existing service.
- Prove login delivery with a minimal window, preserving normal handshake behavior
  and cleaning up on reconnect. This is the delivery proof; the complete player
  window belongs to phase 4.
- Implement the category registry, all group defaults and named exceptions.
  Generate the exhaustive mapping report and validate unknown-catalog handling.
- Establish disposable test stores and supported-build fixtures for later phases.

Complete when the package enables/disables independently of LU, unsupported builds
remain inactive with a clear reason, a live client receives exactly one minimal
window, and every skill in each supported catalog resolves to one category. For
the inspected catalog, verify all 588 records and 31 overrides. No rewards or
training mutations are enabled in this phase.

### Phase 2: SP banks and safe training injection

- Implement character banks, fractional carry, revisions, operation receipts and
  declared storage ownership.
- Add the training-owner planner and coordinated durable commit/recovery path,
  including early startup recovery and protection against competing stock writers.
- Implement manual preview/injection service methods and the internal award
  operation. Exercise them through test fixtures before connecting real activity.
- Preserve elapsed passive training, ordinary unrestricted SP, queue progression,
  cache invalidation, dogma notifications and completion scheduling.

Complete when a one-SP partial injection works on an active skill, completion banks
overflow at exactly one queued level, and old banks remain untouched by automatic
award tests. Pass the training and crash cases below, including duplicate requests,
uncertain persistence outcomes and recovery with the gameplay mod disabled. This
is the largest phase because later rewards depend on its persistence guarantees.

### Phase 3: Activity rewards and automatic injection

- Add the authoritative damage, module/drone mining, warp, gate and docking hooks
  documented in the activity research below.
- Resolve player control, exclude autonomous NPC/hireling work and self-damage,
  and prevent duplicate credit across overlapping engine paths.
- Implement output-based Combat and Mining conversion, Navigation event amounts
  and fractional carry using configurable rates.
- Connect newly earned points to phase 2's award operation. Apply only new points
  to a matching active skill; bank mismatches and overflow.
- Add deterministic work-count coverage and instrument reward/storage costs at
  representative activity rates. Test event ordering across level boundaries.

Complete when all activity integration cases below pass through production owner
paths, all three categories earn in game, and automatic injection obeys the same
partial-use and overflow rules as manual injection. Demonstrate bounded work with
large unrelated populations. Synthetic rates are sufficient for correctness;
final balance tuning and measured release qualification belong to phase 4.

### Phase 4: Player window and release qualification

- Finish the in-game balances, current-training status, injection preview/button,
  category search, disabled reasons and live refresh. Add `/activitysp` opening
  and complete reconnect/character-change cleanup.
- Verify the stock skill window and dogma effects alongside the new window.
- Tune and document reward rates, settle the remaining category/target decisions,
  and record the final package identity and supported builds.
- Qualify stock-only, LU-enabled and mod-disabled installations, relevant loader
  orders, two clients, restart/reconnect and disable/removal recovery.
- Run measured load replay and applicable test lanes, then build the installable
  package with operator instructions and explicit compatibility limits.

Complete when the live UI cases below pass, pending operations survive the tested
failure/recovery paths, player banks persist through lifecycle changes, and the
package has reproducible installation and validation results. Report failures,
skips and unverified compatibility claims; do not infer live-client support from
Python mocks. Publishing the release remains a separate explicitly requested step.

### Acceptance cases shared across phases

Required training cases include 1 SP partial use; exact completion; overflow;
same-skill next level; same/different-category next skill; paused/empty queue;
existing bank preserved during auto-use; passive completion just before a click;
concurrent reward and queue edit; two clients; duplicate click/retry; level V and
clone restrictions; ordinary free-SP balance unchanged; cache invalidation and
rescheduled completion actually firing at the new time.

Required crash cases stop the process after intent persistence, each owner write,
each table flush, completion marking and before reply. On restart, bank debit and
skill credit must converge once, passive progress must not be replayed twice,
history must not duplicate, and other character fields must remain unchanged.
Test uncertain worker outcomes and restart with the gameplay mod disabled.

Required live UI cases include character selection before readiness, repeated
delivery, first open/reopen, error responses, character switching, reconnect,
two clients, disabled mod, normal portrait/TiDi behavior and client archive hashes
unchanged. Python mocks alone cannot establish client compatibility.

Add focused Node tests for pure policy and owner integration; use disposable stores
for persistence tests. Run the repository fast lane and applicable world/client
integration coverage during implementation, following
[CONTRIBUTING](../CONTRIBUTING.md). Never exercise crash/reset tests against played
worlds. Report world-only skips and missing static data separately from failures.

## Decisions still needed before release

- Production reward rates, including Navigation event amounts, and whether
  resource multipliers should differ from 1.
- Approval of the broad category allocations and named exceptions above.
- Whether damage to capsules or drones should qualify as combat targets beyond
  ship hulls; controlled drones/fighters as damage sources are included in this
  proposed scope.
- Mod display name, package ID, supported stock/LU versions, and any additional
  launcher backend. Native-only is the initial recommendation.

These do not prevent building the adapters, owner operation and tests. Rate tests
should use explicit synthetic values; do not mistake them for tuned defaults.

## Verification of this specification

Read-only catalog validation resolved all 25 groups and all 31 named overrides,
with no missing or ambiguous names. The proposed policy assigns 361 catalog
records to Combat, 15 to Navigation and 212 to Mining, totaling 588. These counts
include unpublished entries; classification does not unlock them.

All relative source links were checked for existing targets. The new Markdown
file passed the repository line-ending guard. A second code review corrected
the warp-persistence wording below: completion attempts a write but does not prove
durable position storage. No server/client implementation, gameplay test, restart
test or performance measurement was performed for this documentation-only change.
The clean spec worktree has no linked generated data or installed dependencies;
the catalog check read the original checkout's static file without changing it.

## Activity integration research

Inspected the `dev` baseline at an earlier commit on 2026-09-19. These are code findings and
proposed integration points, not implemented APIs or tested client behavior.

### Reward events must be added

The existing extension [point registry](../server/src/extensions/points.js#L6)
declares scene observation, entity destruction, session detaching, ambient ticks
and telemetry. It does not declare damage, mining, warp, gate or docking completion
events. Existing daily-goal and achievement calls are direct integrations rather
than reusable activity subscriptions. Do not infer an available event from them.

Proposed: add synchronous, bounded owner-phase events for applied weapon damage,
successful mining transfer and completed player travel. Keep reward policy in the
standalone mod. An absent subscriber must leave stock activity behavior unchanged.
Emit primitive snapshots, not mutable entities retained by listeners. Resolve player
eligibility before any bank access so LU's NPC-versus-NPC work incurs only bounded
checks. No tick-time character enumeration or world-table reads.

### Combat: actual damage, once per target application

The central owner is `applyWeaponDamageToTarget` in
[space/runtime.js](../server/src/space/runtime.js#L20951). It rejects missing or
already destroyed targets, blocked cross-scene damage, tethered targets, nonpositive
damage and reinforced depots before applying health changes. At line 21027 it
obtains the damage result, using fighter-squadron handling for fighter victims.
The ordinary ship calculation is
[`applyDamageToEntity`](../server/src/space/combat/damage.js#L284).

[`getAppliedDamageAmount`](../server/src/space/runtime.js#L20219) sums
`damageResult.data.perLayer[].appliedEffective`. The damage solver applies
resistances and limits each layer to its available health
([damage.js](../server/src/space/combat/damage.js#L306)); raw overkill remains
unconsumed after hull depletion. This is the correct output measure, not raw weapon
damage or combat-message amounts. A tiny numerical tolerance exists in the solver;
using nonnegative `beforeHP - afterHP` per layer is an alternative strict clamp if
the reward contract requires never exceeding removed HP even at that tolerance.

Proposed event location: inside the successful result branch, after confirming
positive effective damage and before victim destruction removes controller state.
Snapshot attacker attribution and victim identity there. The lethal path calls
`destroyCombatEntity` at [runtime.js](../server/src/space/runtime.js#L21214).
Emit exactly once here, not again from killmail tracking, weapon cycles or the
entity-destroyed event. Misses and fully absorbed hits earn zero. Environmental
damage has a separate
[`applyResolvedEnvironmentalDamageToTarget`](../server/src/space/runtime.js#L20562)
path and must not award combat SP.

Ship turrets, missiles, vorton arcs, smartbombs and point defense reach this common
weapon function. Area attacks produce one legitimate application per target;
multiple applications are not duplicates merely because their timestamps match.
Test the adapters individually rather than relying only on the central unit test.

The initial user scope is other ships and rats. Proposed target filter: qualifying
ship/NPC hulls, excluding structures, deployables, scenery, self-damage and friendly
fighter self-destruction. Do not accidentally widen eligibility to every entity
with HP. Whether capsule and drone victims qualify should be an explicit category
rule; the safe initial scope is ship hulls.

### Player drones and fighters require controller attribution

Drone combat passes the actual drone entity into the common damage function
([droneRuntime.js](../server/src/services/drone/droneRuntime.js#L7687)). The enriched
`combatSourceEntity` is used afterward for killmail attribution, so a common damage
listener must not assume `attackerEntity.session` exists for every player attack.

[`copyControllerIdentity`](../server/src/services/drone/droneRuntime.js#L2700)
sets `controllerOwnerID` and `pilotCharacterID` and preserves companion-scope
metadata. [`resolveDroneControllerOwnerCharacterID`](../server/src/services/drone/droneRuntime.js#L1529)
and [`buildDroneCombatSourceEntity`](../server/src/services/drone/droneRuntime.js#L2936)
show current attribution precedence. Do not reuse owner-ID fallback alone to prove
that the attacker is player controlled: NPCs and LU employees can also have owners.

Proposed adapter: use direct scene controller lookup (`controllerID`) and verify
that the controller is the player's currently piloted hull; preserve explicit
player-companion scope where applicable. Attribute to the controlling character,
not inventory ownership. Include the source kind and controller ship ID in the
event. Pass attribution as an optional damage context where the caller already has
it, avoiding whole-entity cloning just to create a reward event.

Fighter area damage also reaches the common function
([fighterRuntime.js](../server/src/services/fighter/fighterRuntime.js#L3069)).
Kamikaze deliberately invokes it against its own squadron with enormous damage
([fighterRuntime.js](../server/src/services/fighter/fighterRuntime.js#L2944)); exclude
`destructionReason: "fighter-kamikaze"` and owned self-loss from rewards. Do not
double-credit fighter caller killmail hooks.

### Mining: two successful transfer owners

Modules run through [`executeMiningCycle`](../server/src/services/mining/miningRuntime.js#L1014).
The inventory grant uses `transferredQuantity`, then `applyMiningDelta` updates the
resource; failures return before the player ledger branch
([miningRuntime.js](../server/src/services/mining/miningRuntime.js#L1131)). The
existing native-NPC branch is separate from the player branch at line 1172.
Emit after both operations succeed, alongside the player ledger recording at
[line 1208](../server/src/services/mining/miningRuntime.js#L1208).

Mining drones have a separate execution owner,
[`tickDroneMining`](../server/src/services/drone/droneRuntime.js#L7768). Inventory
grant, depletion and failure checks precede its ledger recording at
[line 7979](../server/src/services/drone/droneRuntime.js#L7979). Add the same proposed
event here, with independently validated player-controller attribution. Hooking
only the module runtime would silently omit mining drones. Hooking ledger writes
as well as these two owners would double-credit yields.

Reward volume is `transferredQuantity * yieldType.volume`, with an optional
configured resource multiplier. This includes successfully transferred critical
bonus output exactly once, excludes `wastedQuantity`, and respects cargo-limited
transfer. Read the yield item's volume, not requested laser capacity or source
depletion. Support ore, ice and gas explicitly; the current daily goal hook is
ore-only and therefore is not a complete mining source.

Existing inventory grant and source depletion are separate operations. This spec
does not claim they form a crash-atomic mining transaction. SP must only be granted
after successful completion; persistent exactly-once replay would additionally
require a durable operation ID carried through those owners. Do not invent such a
guarantee from the current ledger's aggregated records.

### Navigation: completion owners, not commands

- **Warp:** the scene movement pass handles `result.warpCompleted` at
  [runtime.js](../server/src/space/runtime.js#L51700), with
  `result.completedWarpState` available. It subsequently attempts ship persistence
  at [line 51854](../server/src/space/runtime.js#L51854), but the call is conditional
  and its result is not checked there. `persistShipEntity` can fail and schedule a
  retry. Admit the reward from authoritative warp completion for a player session,
  once for that completed warp; a persistence retry must not award again. This is
  not a claim that position and reward have committed atomically. Never award from
  `WarpTo`, presentation notifications, NPC wakeups or login movement repair.
- **Gate:** [`completeStargateJump`](../server/src/space/transitions.js#L2038)
  already records successful travel after handoff. Add the event beside the
  achievement hook at [line 2218](../server/src/space/transitions.js#L2218), before
  `endTransition`. The queued request and handoff scheduler are not success points.
  This excludes teleports, cynos, clone travel and login restoration unless future
  rules explicitly include them.
- **Dock:** [`dockSession`](../server/src/space/transitions.js#L2691) checks the
  character-session application, sends docking completion, and invokes its estate
  hook before returning success. Emit at that completed branch
  ([line 2835](../server/src/space/transitions.js#L2835)), covering both stations and
  dockable structures. Do not use docked-session rebuilding, GM movement or login
  as evidence that the player docked.

Assign event identities from the authoritative operation, not only character and
timestamp. Simultaneous weapon modules can share a cycle timestamp. Warp, jump and
docking presentation retries must retain one operation identity. Event deduplication
must be bounded; an ever-growing set of every shot is unacceptable.

### Integration acceptance cases

Verify post-resistance damage, overkill, missed shots, multiple simultaneous guns,
missile impacts after target loss, vorton multi-target arcs, smartbombs, player and
NPC drones, fighter bombs and kamikaze, and structure/scenery exclusions. Verify
ore/ice/gas, critical yield, waste, partial cargo capacity, depletion, module and
drone mining, failed inventory grants, and LU hireling exclusion. Verify successful
warp/gate/dock completion, failed or interrupted actions, reconnect and duplicate
notifications. A deterministic work-count test must demonstrate that processing a
player activity does not enumerate LU characters, fleets or the whole world.
