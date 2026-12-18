# Real presence: LU ships at their true position

Owner Idea 1 (29 Oct 2026): every Living Universe pilot in the same solar system as a player is
physical at the place its journey says it is; pilots in other systems stay virtual.

## What the player sees

- A flight that jumps into your system is on the grid at once, ~12 km off the gate, cloaked for ~3 s
  (the stock jump cloak, `_secondary/livingGateTravel`), then it aligns and warps on at its real
  speed. Jump one second behind a fleeing ship and it is there.
- A flight that was in the middle of a leg when you arrived is placed where the leg's clock puts it:
  at the station aligning, mid-warp on the line between the two ends (already warping, with the
  same time left), or landed and waiting to jump or dock. Nothing is teleported to the gate it
  arrived by unless that is where it is.
- When a system has more flights than the cap, ships you are involved with (they fled you, jumped
  from your grid, hunt you) go first, then ships that just jumped in, then the nearest. The rest wait
  a few seconds; a flight whose leg ends while it waits is held, not moved on unseen (up to 90 s).
- While you are in the system a warp timeout or a failed plan no longer removes a ship: it plans
  again from where it is. Ships leave your grid by jumping or docking, or when you leave.
- A ship that goes off your grid keeps its progress: the next time somebody watches, the same leg
  carries on.

## Operators

- `[LivingArrival] flight= system= at=gate|warp|station|belt reason=jump-in|observed|resume` once per
  placement; `[LivingMaterialize] refused ... reason=BATCH|SYSTEM_LIMIT|GLOBAL_LIMIT|SUPPLY|SAFE_RETURN`
  at most once per flight and reason every 30 s; `[LivingPresence] kept on grid` / `forced virtualize
  while observed` say why a ship stayed or left.
- Cost: placement is held to an 8 ms per-tick time budget (at least one flight a tick), retries back
  off 3 s, nothing is saved per pass; progress is written once, when a flight leaves a grid.
- The caps are now 128 per system and 360 global (`livingUniverseMaxMaterializedPerSystem`,
  `livingUniverseMaxMaterializedGlobal`), batch 6 (`livingUniverseMaterializationsPerTick`, an upper
  bound: the 8 ms spawn time budget paces ordinary traffic). An involved ship may exceed them by
  max(12, 50%). 128 per system (owner's play profile, kept 30 Oct) follows a fix to the per-warper cost of the stock destiny tick
  (120 travelling hulls add about 16 ms p95 per scene tick).
- Dev staging for Gridcheck: `/population stage crossing <count> <percent> [system]` and
  `/population stage gate <count> [seconds] [busiest] [system]` move real flights; test trees only.
  `busiest` picks the gate of your system most flights leave by and moves your ship beside it;
  a crossing percent may be `<n>s` (n seconds of the crossing left; shorter crossings are skipped).
- Dev staging, 1 Nov: `/population stage arrive <count> [seconds] [busiest | gateID]` jumps flights whose route enters your
  system through that incoming gate (default: the busiest) in through the real jump-in -- hulls ~12 km off the gate under the jump
  cloak, the `jumpIn` and `LivingArrival ... reason=jump-in` lines, the gateArrival record -- held `seconds`; it does not wait for
  the due queue and does not move you. Every stage mode takes `faction=empire|pirate|<factionID>` to pick only that faction's
  flights. Test trees only; no gameplay path changes.
