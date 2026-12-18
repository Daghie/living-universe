# Port-rehearsal fixtures

These two files are the recorded inputs and output of the one-off 261126.2 port trial
(2026-11-27, `lu/port-261126.2/work/trial.py`). They let `port-next.js rehearse` prove
it still reproduces a known port before anyone trusts its counts for the next one.

- `trial-merge-261126.2.tsv` — `path<TAB>conflict hunks<TAB>real|eolonly`, 226 rows.
  Counts: 116 real clean, 79 EOL-only clean, 30 real conflicts, 1 EOL-only conflict.
  SHA-256 `9947eb59dfb2c2956251af3bf2697dde682be2391dd66b8049c9aa2992fd44f1`.
- `eol-only-mods-261126.2.txt` — the codemap's list of LU files whose difference from
  the 261115.2 baseline was line endings only. The trial used it to label a conflict
  EOL-only; without it `rehearse` computes the label from the blobs.
  SHA-256 `431443b87ec8a8b255281a0910930449e7dc9124dd23f69dd02126402fd8d4bd`.

The replay is the acceptance row for `port-next.js`:

```bash
node tools/xeve-port/port-next.js rehearse \
  --from stock-261115.2 --to stock-261126.2 --ours 74b38254b \
  --paths tools/xeve-port/fixtures/trial-merge-261126.2.tsv \
  --eol-file tools/xeve-port/fixtures/eol-only-mods-261126.2.txt \
  --expect tools/xeve-port/fixtures/trial-merge-261126.2.tsv \
  --out <scratch dir outside the repo>
```

`74b38254b` is the LU `dev` head the trial actually merged (`git merge-base` of the
pre-port dev merge, PR #708). Anything later carries changes that landed while the
port ran and will not reproduce the recorded counts.
