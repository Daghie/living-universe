# The Rust market daemon on 0.12.6

`620e35a`, 2026-08-21. `externalservices/market-server/src/state.rs`, `src/rpc.rs`,
`crates/market-common/src/lib.rs`, `tools/market-seed/src/main.rs`.

Port step 5. `PORT-NOTES.md` has the per-conflict record; this is what changed and what it caught.

## The file that looked hard and was not

`state.rs` reads as 7,500 lines of drift between the 0.12.3.1 baseline and 0.12.6. That number is a
line-ending artefact. The 3.1 baseline is pure CRLF, 0.12.6's copy is pure LF, so a plain diff
calls every line changed. The real 0.12.6 change is 13 hunks, +418/-19, none of it in the seed
stock code Living Universe touches.

`state.rs` must stay pure LF.

Two conflicts, both mechanical. The `market_common` import list is a union: 0.12.6 adds
`try_decode_seed_sell_order_id`, the mod adds three seed-stock types. Both sides append a trailing
`#[cfg(test)] mod tests`, folded into one. The merge takes 619 of the mod's 624 added lines; the
five it drops are the folded module's wrapper.

## The defect nothing had ever compiled

Building the crate for the first time is what found this. With `state.rs` at the pristine baseline,
`cargo check` fails with three errors. `rpc.rs` had been dispatching `AdjustSeedStocks` and
`GetSeedStocks` since port step 3 against methods that did not exist. The crate did not compile
between steps 3 and 5, and no check in the port could see it, because every other verifier reads
JavaScript.

`tools/market-seed/src/main.rs` merged clean in step 3 and carried two `mod tests` blocks. The
mod's one calls `build_region_seed_plans`, which 0.12.6 deleted when it replaced region-plan
seeding with station-id chunks. Only the test target sees it, so a bare `cargo check` is green.
Reconciled by intent: three lines changed, every assertion untouched, and it passes. That is
evidence 0.12.6's chunk model preserves the mod's scoped seeding.

## What verifies it

`tools/xeve-port/verify-rust.js`, 12 checks, and the only check in this port with a real compiler
behind it. `--all-targets` throughout, both sides' test names pinned, and the two unpatched seeders
checked against the mod's `market-common`. Its three negative cases were exercised rather than
assumed. 204 Rust tests pass across five crates.

## End to end

The ported seeder builds a Jita-only market in 1.9 s and the ported daemon serves `GetSeedStocks`
and `AdjustSeedStock`, so `verifyLivingEconomy.js` passes for the first time.

Run it on its own. A live daemon attached to the whole suite makes the living-economy runtime place
real orders and leaves persisted state its own validator rejects, which costs six unrelated
scripts and survives the daemon stopping. `reset-living-economy-journal.js` repairs it. That
cascade is fixed as of `4b3fb92`; see
[the living economy journal reseed](living-economy.md#reseeding-a-source-journal-that-fails-its-own-validation).
