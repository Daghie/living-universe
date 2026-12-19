# Autonomous T2 invention, shelved

> Historical. NPC invention and Manufacturer datacore trips exist again (see docs/EXOTIC-MATERIALS.md and docs/LU-INDUSTRY-AGENT-GUIDE.md); this page records the September 2026 removal only.

The NPC invention project is shelved as of 14 September 2026. Its two integrations
into the consolidation branch were `4989155` and `12fa723`. The implementation and
its installation notes remain recoverable from those commits and the original
`feat/manufacturer-t2-industry` branch history.

The consolidation removal retires autonomous demand plans, R&D journeys, datacore
collection, copying adapters, invention and native manufacturing orchestration,
and their monitor telemetry. It retains the earlier industrial workforce skill
policy, ordinary Living Economy industry, faction employers and shared supplies,
lowsec expeditions, and general stock and event-recovery fixes.

[Faction replacement production](FACTION-ADVANCED-PRODUCTION.md) replaced this
chain with permanent manufacturing access and direct material recipes. Since
#261/#262, T2 and pirate products again depend on invention, in a new form:
station-accrued datacores and finite copies, without research journeys
([Exotic materials](EXOTIC-MATERIALS.md)).

This source removal is not a played-world migration. It does not settle an old
research journey, refund datacores, deliver native jobs or reconcile their cargo.
Do not use it as an in-place conversion of a world that ran the abandoned chain.
Keep that world's backup and original code if those holdings need recovery.
Use a fresh disposable world for acceptance; the operator-controlled
[NPC reset workflow](NPC-WORLD-RESET.md) documents population and economy retirement
separately and preserves native industry jobs. No reset or data deletion is part
of this change.
