# This whole directory is generated. Do not edit it by hand.

Everything here is derived from the server tree by one command:

```bash
node tools/overlay/build-overlay.js           # rebuild
node tools/overlay/build-overlay.js --dry-run # report what would change, write nothing
```

A hand edit survives review — these files are checked into git and diff like source — and is
then silently overwritten by the next build. If a file here is wrong, the fix is upstream of it.

| Path | What it is | Fix it by editing |
| --- | --- | --- |
| `files/` | Every file the overlay installs, byte for byte, taken straight out of git. | The file in the server tree. |
| `docker-overlay/` | The three files the container variant installs last, over `files/`. Refreshed from the same bytes as `files/`. | The file in the server tree. |
| `manifest.json` | Path, operation, baseline and installed hashes, and owning module for all 231 files. | Nothing directly — it is measured. |
| `modules.json` | Which subsystem owns which file, and the config gate that switches it off. | The prefix table in [`../internal/modules/classify.go`](../internal/modules/classify.go). |

## It describes `prod`, not the tree you are standing in

The overlay is `diff(baselineTag, sourceRef)`, and both refs come from
[`tools/overlay/overlay.config.json`](../../tools/overlay/overlay.config.json) —
`stock-0.12.6` against **`prod`** by default. So this directory lags `dev` by however long
promotion lags, and reading it as "what the server tree contains" gives a confidently wrong
answer. Anything built on `dev` and not yet merged to `prod` is simply absent from here.

Build a branch instead with `--ref`:

```bash
node tools/overlay/build-overlay.js --ref dev --dry-run
```

## A new file with no module classification fails the build

That is deliberate, not a nuisance. `xeve-patch modules generate` refuses to guess which
subsystem owns a file, so a new one stops the build with the path that needs a rule. Add the
rule to `../internal/modules/classify.go` and answer the only question that matters: is it
always-installed platform, or does it disappear when its module's gate goes off?

## Proving it

```bash
node tools/overlay/verify-overlay.js   # clean baseline + real install == sourceRef, byte for byte
cd packaging && make audit             # manifest and module index internally consistent
```

`build-overlay.js` is idempotent: run it on an unchanged `prod` and nothing in this directory
moves. A diff after a rebuild means the source ref moved, not that the build is unstable.

Fuller context in [`docs/PACKAGING.md`](../../docs/PACKAGING.md) and in CLAUDE.md
§ *Shipping it to other people*.
