#!/bin/bash
# v35 world subset lane (R26/coord 28 Nov): the pinned LU files in v35-world-lane-files.txt, run on a throwaway store stamped as a
# v35 shared-schema DB (EVEJS_TEST_STORE_V35=1) with EVEJS_LOG_LEVEL=1 so 'save refused' prints, then a digest incl. refused-rows-check STRICT.
# Usage (inside the slice wrapper): bash tools/v35-world-lane.sh <log-file> [concurrency 1-2]
# Needs Node 26 on PATH. exit 0 = all files pass AND refused-rows-check CLEAN.
set -u
LOG=${1:?usage: v35-world-lane.sh <log-file> [concurrency]}; CONC=${2:-2}
ROOT=$(cd "$(dirname "$0")/.." && pwd); CHK=${REFUSED_CHECK:-/srv/drive1/lu/port-261126.2/gates/refused-rows-check.sh}
RUNTMP=/srv/drive1/lu/test-tmp/v35lane-tmp/run-$$; mkdir -p "$RUNTMP"; export TMPDIR=$RUNTMP   # own scratch dir per run (never an inherited TMPDIR)
cd "$ROOT/server" || exit 3
files=(); absent=(); while IFS= read -r l; do case "$l" in ''|'#'*) ;; *) if [ -f "tests/$l" ]; then files+=("tests/$l"); elif [ "${LANE_ALLOW_ABSENT:-0}" = 1 ]; then absent+=("$l"); else echo "MISSING listed file $l" | tee "$LOG"; exit 3; fi;; esac; done < "$ROOT/tools/v35-world-lane-files.txt"
[ "${INCLUDE_EXCLUDED:-0}" = 1 ] && while IFS=$'\t' read -r l _; do case "$l" in ''|'#'*) ;; *) files+=("tests/$l");; esac; done < "$ROOT/tools/v35-world-lane-excluded.txt"
[ -n "${LANE_FILES:-}" ] && files=($LANE_FILES)   # ad-hoc: space-separated tests/<file> paths replace the pinned list
# Serial group (R26/TO 28 Nov): load-sensitive files (10 s cold-process deadlines) run at conc 1 AFTER the main group; scheduling only.
serial=(); while IFS= read -r l; do case "$l" in ''|'#'*) ;; *) serial+=("tests/$l");; esac; done < "$ROOT/tools/v35-world-lane-serial.txt"
main=(); sfiles=()
for f in "${files[@]}"; do s=0; for x in "${serial[@]}"; do [ "$f" = "$x" ] && s=1; done; [ $s = 1 ] && sfiles+=("$f") || main+=("$f"); done
RUN="env EVEJS_TEST_STORE_V35=1 EVEJS_LOG_LEVEL=1 node --env-file=tests/world.env --test --test-reporter=spec --test-timeout=300000"
rc=0
if [ ${#main[@]} -gt 0 ]; then $RUN --test-concurrency="$CONC" "${main[@]}" > "$LOG" 2>&1 || rc=1; else : > "$LOG"; fi
if [ ${#sfiles[@]} -gt 0 ]; then echo "=== SERIAL GROUP (conc 1): ${sfiles[*]}" >> "$LOG"; $RUN --test-concurrency=1 "${sfiles[@]}" >> "$LOG" 2>&1 || rc=1; fi
rm -rf "${RUNTMP:?}"   # disk is tight: this run's scratch stores go after the run
pass=$(grep -cE '^\s*✔' "$LOG"); fail=$(grep -cE '^\s*✖' "$LOG")
sum(){ grep -E "^ℹ $1 " "$LOG" | awk '{t+=$3} END{print t+0}'; }; tests=$(sum tests); p=$(sum pass); f=$(sum fail); s=$(sum skipped)
echo "V35-LANE files=${#files[@]} absent=${#absent[@]}${absent[*]:+ (${absent[*]})} conc=$CONC nodeRc=$rc tests=${tests:-?} pass=${p:-?} fail=${f:-?} skipped=${s:-?}" | tee "$LOG.digest"
bash "$CHK" "$LOG" | tee -a "$LOG.digest"; crc=${PIPESTATUS[0]}
grep -E '^\s*✖' "$LOG" | sort -u | head -40 | sed 's/^/RED /' >> "$LOG.digest"
[ "$rc" = 0 ] && [ "$crc" = 0 ] && [ "${tests:-0}" -gt 0 ] && echo "V35-LANE GREEN" | tee -a "$LOG.digest" || { echo "V35-LANE RED" | tee -a "$LOG.digest"; exit 1; }
