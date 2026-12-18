#!/usr/bin/env bash
# Phantom bids 26 h batch master (P3). One test job: waits for a free test slot (1, then 2, then 3), builds the market, boots, runs the sim, collects evidence.
#   TREE=<test-tree/phantom-26h-YYYYMMDD> HEAD=<commit> [PHANTOM_ON=1|0] [SIM_HOURS=27] [RESTART_AT_HOUR=12] bash master.sh
set -uo pipefail
: "${TREE:?}"; : "${HEAD:?}"
ROOT="/srv/lu-work"
PHANTOM_ON="${PHANTOM_ON:-1}"
RUN_NAME="${RUN_NAME:-phantom-26h-$([ "$PHANTOM_ON" = 1 ] && echo on || echo off)}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$ROOT/.internal-tools/scratch/$RUN_NAME"
SL="$ROOT/internal-docs/SLOTS.md"
S="${SCRATCH:-/home/USER/.cache/evejs-lu/scratch/phantom-26h}"
export PATH="/home/USER/.nvm/versions/node/v24.18.0/bin:/home/USER/.cargo/bin:$PATH"
export TREE HEAD PHANTOM_ON RUN_NAME SCRATCH="$S"
mkdir -p "$OUT" "$OUT/logs" "$OUT/snap" "$S/tmp"
SLOT=""
echo "$(date -u +%FT%TZ) master waiting for a test slot" >> "$OUT/master.log"
while [ -z "$SLOT" ]; do
  for n in 1 2 3; do exec 9>"/home/USER/.cache/evejs-lu/lu-test-slot-$n.lock"; if flock -n 9; then SLOT=$n; break; fi; done
  [ -z "$SLOT" ] && sleep 30
done
echo "- $(date -u +%FT%T.000Z) START $RUN_NAME (P3 phantom bids 26 h batch, phantom=$PHANTOM_ON) on $HEAD in $TREE; slot-$SLOT held for the whole job; nice19/ionice3; no client; ports 42360-42370 only" >> "$SL"
finish() { echo "- $(date -u +%FT%T.000Z) DONE $RUN_NAME ($1). Slot free." >> "$SL"; }
UNIT_P=(-p CPUQuota=100% -p MemoryMax=6G -p MemoryHigh=5500M -p Nice=19 -p IOSchedulingClass=idle)
systemd-run --user --unit="lu-$RUN_NAME-build" --collect --wait "${UNIT_P[@]}" --setenv=TREE="$TREE" --setenv=SCRATCH="$S" \
  -p "StandardOutput=file:$OUT/logs/build-market.out" -p "StandardError=file:$OUT/logs/build-market.err" bash "$HERE/build-market.sh"
rc=$?; echo "$(date -u +%FT%TZ) build rc=$rc" >> "$OUT/master.log"
if [ $rc -ne 0 ] || ! grep -q BUILD-DONE "$OUT/logs/build-market.out"; then finish "build-failed rc=$rc"; exit 21; fi
( cd "$TREE" && node tools/gridcheck/bin/gridcheck.js init --mode managed --force && node tools/gridcheck/bin/gridcheck.js ports ) > "$OUT/logs/gridcheck-init.out" 2>&1
cp "$TREE/gridcheck.config.json" "$OUT/gridcheck.config.json"
python3 - <<PY >> "$OUT/master.log" 2>&1
import json
c=json.load(open('$TREE/gridcheck.config.json'))
assert c['daemons']['market']['enabled'] is True
print('market daemon enabled')
PY
if [ $? -ne 0 ]; then finish "market-not-enabled"; exit 22; fi
systemd-run --user --unit="lu-$RUN_NAME-run" --collect --wait "${UNIT_P[@]}" --setenv=PATH="$PATH" --setenv=TREE="$TREE" --setenv=HEAD="$HEAD" \
  --setenv=PHANTOM_ON="$PHANTOM_ON" --setenv=RUN_NAME="$RUN_NAME" --setenv=SIM_HOURS="${SIM_HOURS:-27}" --setenv=RESTART_AT_HOUR="${RESTART_AT_HOUR:-12}" \
  -p "StandardOutput=file:$OUT/logs/driver.out" -p "StandardError=file:$OUT/logs/driver.err" python3 "$HERE/driver.py"
rc=$?; echo "$(date -u +%FT%TZ) driver rc=$rc" >> "$OUT/master.log"
ss -H -ltn | awk '{print $4}' | grep -E ':423[6-7][0-9]$' > "$OUT/ports-after.txt" || true
rm -rf "$S/tmp"
finish "driver rc=$rc; verdict in $OUT/phantom-summary.json"
