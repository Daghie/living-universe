# FitALL community fits

The player's Fitting window has a Hulls & Fits > Filter: Community Fittings list. Stock EveJS
answers it from the world's saved fittings of the community pseudo-corp 1000282, which stays
empty unless an outside tool writes fits into the world database. Living Universe now ships the
FitALL community list itself and serves it read-only.

## What the player gets

- Every world, new or existing, shows the same list: about one killmail fit per hull from the
  FitALL library, with Abyssal and unpublished modules replaced by the strongest same-kind
  module that still fits (the data side is `tools/community-fits/`).
- The list is read-only. Saving, renaming, updating or deleting a community fit is refused
  exactly as before (`COMMUNITY_FITTINGS_READ_ONLY`). The player saves a copy to their own
  fittings to change it.
- "Fit ship" works as for a player's own fit: the client sends the fit's modules, drones and
  cargo to `invBroker.FitFitting`.
- Fits a world already seeded for 1000282 (for example by the FitALL desktop app) still show.
  A seeded fit with the same name and hull as a shipped one is shown once, as the shipped one.
- A later LU update refreshes the list. Nothing is written into any world save.

## Player only, never AI pilots

Owner rule (28 Oct 2026, permanent): these fits never go to any LU or AI pilot. The AI fit
library (`space/npc/governance/realFitLibrary.js`, `authority/real-fit-library-v1.json`) and the
doctrine catalogs are separate and unchanged. `communityFitsAiIsolation.test.js` fails if any
file other than the saved-fitting store requires the list or names its file, if anything other
than `corpFittingMgr` asks for the community fittings, or if loading the AI fit library loads it.

## How it is built

- `server/src/_secondary/fitting/communityFits/communityFitCatalog.js` reads
  `fitall-community-fits-v1.json` (schema `x-eve.community-fits.fitall.v1`) once per process,
  checks every fit with the saved-fitting store's own `validateFittingRecord` and normaliser,
  drops and logs a bad or duplicate fit, and freezes the result. A missing file is an empty list
  and one log line.
- Fitting IDs are derived, not allocated: `2,000,000,000 + hull typeID x 100 + rank by name`
  among that hull's fits. They are stable across restarts and file order, stay inside a signed
  32-bit int, and sit far above the IDs player, corp and alliance fittings allocate from 1.
- `fittingStore.js` (stock file, three commented hunks): `getCommunityFittingsResponse` answers
  from the catalog plus the world's 1000282 fittings without creating an owner record;
  `getOwnerFittingsResponse(1000282)` routes there; `findFittingByID` resolves catalog IDs after
  the world's own fittings.

Tests: `communityFitCatalog.test.js` (handler output, payload shape, read-only, no world write,
stable IDs, missing file, bad records, seeded dedup, ID lookup), `communityFitShipFitting.test.js`
(a community fit fitted onto a docked hull through `invBroker.FitFitting`),
`communityFitsAiIsolation.test.js`.

## Open

- The Community Fittings filter itself is client UI; it is confirmed only in a running client.
