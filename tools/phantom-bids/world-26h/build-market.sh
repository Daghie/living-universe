#!/usr/bin/env bash
# Builds the test tree's LU market seed and the market daemon (release, jobs 1). From the Market Job3 rerun recipe; the tree is a
# merged final head (P1 daemon + P2 universe + P3 service). Never run this against an installed or played folder.
set -uo pipefail
: "${TREE:?TREE (test tree under lu-work/test-tree) is required}"
S="${SCRATCH:-/home/USER/.cache/evejs-lu/scratch/phantom-26h}"
export CARGO_HOME="$S/cargo-home" TMPDIR="$S/tmp" SQLITE_TMPDIR="$S/tmp" PATH="/home/USER/.cargo/bin:/home/USER/.nvm/versions/node/v24.18.0/bin:$PATH"
mkdir -p "$TMPDIR"
date -u +%FT%TZ
echo "== seed build (cargo release, locked, jobs 1)"; cd "$TREE/tools/market-seed" && cargo build --release --locked --jobs 1 || exit 11
echo "== seed run jita_new_caldari"; ./target/release/market-seed --config config/market-seed.local.toml build --preset jita_new_caldari || exit 12
echo "== topology sync"; node server/scripts/syncLivingEconomyMarketTopology.js --database externalservices/market-server/data/generated/market.sqlite --static-data _local/gameStore/data || exit 13
echo "== market daemon build (release)"; cd "$TREE/externalservices/market-server" && cargo build --release --locked --jobs 1 || exit 14
sha256sum Cargo.lock target/release/market-server 2>/dev/null
date -u +%FT%TZ; echo BUILD-DONE
