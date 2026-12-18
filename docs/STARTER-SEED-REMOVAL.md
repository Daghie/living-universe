# Starter seed removal (removed)

Issue #335 added a first-start cleanup of the old Jita/New Caldari starter market. It was removed on 17 Dec 2026.

Removed 17 Dec 2026 (owner decision): LU no longer removes or edits any market seed. Any market
seed is left as installed. The daemon has no `RemoveStarterSeed` RPC, the server makes no cleanup
call, and the launcher no longer runs `removeStarterMarketCopy.js`. A new world gets no LU start
stock, no starter shop and no starter price correction (`localPricingPolicy.seedLeftAsInstalled`);
normal living-economy trading is the only thing that touches a seed's rows.
