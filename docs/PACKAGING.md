# Packaging your work for other people

Everything in this repository can be shipped as an overlay that installs on top of somebody else's
stock EveJS. They never download your server tree; they download a ~7 MB patch set and a 4 MB
installer, point it at their own copy of EveJS 0.12.6, and get the same server you play.

## The one thing to understand

**`packaging/patches/` is generated. Do not hand-edit it.**

It used to be hand-maintained, and that is exactly how it went wrong. The overlay was written
against EveJS 0.12.3.1 while the playable server was a hand-merged 0.12.6 tree, so the two drifted
apart. LU-Monitor, the bot panel, the extension host, the bounty fix and the living-economy
fix all existed only in the tree. None of them could reach anyone else's install, and nothing
reported that — the overlay looked fine, because it was internally consistent with a baseline
nobody was running.

The tree is the source of truth now. The overlay is `diff(stock-0.12.6, main)`, packaged.

**That fact now says itself where it is needed.** It used to live only here and in CLAUDE.md, so
anyone who arrived by grepping into `manifest.json` or `modules.json` — which is how you arrive,
because they list every shipped path — saw two ordinary-looking JSON files checked into git.
[`packaging/patches/README.md`](../packaging/patches/README.md) covers the directory, and both
JSON files carry a `_generated` key naming the command that rebuilds them and the file to edit
instead. The key is stamped by the writer, not the caller, so no write path can omit it.
`main` is the important half of it: the overlay lags `dev` by however long promotion lags, so
these files are not a way to check what the tree contains.

## Rebuilding it

```bash
node tools/overlay/build-overlay.js
```

Reads the `sourceRef` and `baselineTag` from `tools/overlay/overlay.config.json` (default: `main`
against `stock-0.12.6`), works out which files were added and which were modified, writes them
into `packaging/patches/files/`, and regenerates `manifest.json` and `modules.json` with the mod's
own `xeve-patch` commands. It prunes files that no longer differ from stock.

It compares git blob object IDs rather than reading file contents, so classifying 1,600 files
costs two `ls-tree` calls. Content is written straight out of `git cat-file`, which means mixed
CRLF/LF endings survive byte for byte — reading the working tree instead would be correct today
and wrong the first time somebody sets `core.autocrlf`.

Useful flags:

```bash
node tools/overlay/build-overlay.js --dry-run     # report, write nothing
node tools/overlay/build-overlay.js --ref dev     # package a branch instead of main
```

## Proving it works

```bash
node tools/overlay/verify-overlay.js
```

This is the part that makes shipping checkable rather than hopeful. It checks out a clean
`stock-0.12.6`, runs the real `xeve-patch install` against it exactly as a community user would,
then compares every file the overlay is responsible for against the source tree.

```
PASS: stock EveJS 0.12.6 + this overlay reproduces main exactly (1626 files).
```

Anything else is a file the overlay cannot deliver. Run it after every rebuild — it caught a live
defect the first time it ran, described at the bottom of this page.

## What is deliberately not shipped

`overlay.config.json` carries the exclude list. These paths exist in the repository but are not
part of a server install:

| Excluded | Why |
| --- | --- |
| `packaging/` | the installer and the overlay itself; shipping it inside itself is circular |
| `docs/` | notes about running and porting this server |
| `tools/xeve-port/` | the port harness, aimed at this repository's own history |
| `tools/overlay/` | this generator |
| `tools/eol-guard.js`, `tools/install-hooks.ps1` | development guardrails |
| `AGENTS.md`, `CLAUDE.md`, `.claude/`, `.codex/` | instructions for agents working on this repository |
| `PORT-NOTES.md`, `SEAM-NOTES.md` | archaeology on the port and the seam pilot |
| `.gitignore`, `.gitattributes` | repository configuration |

`tools/lu-monitor/` **is** shipped — it is a player-facing panel, not development tooling.

## Adding a new file to the mod

The manifest refuses to describe a file with no module, so a new file needs a classification rule
before it can ship:

```
[xeve-patch] error: manifest file has no module assignment: server/src/whatever.js
```

Add a prefix to the right block in `packaging/internal/modules/classify.go` and rebuild. The
modules are `core`, `livingUniverse`, `livingEconomy`, `livingConflict`, `industrialHirelings`,
`familyEstate`, `liveEvents` and `xEve`; everything but `core` sits behind a feature gate, so
putting a file in a gated module means it disappears when that gate is off. That failure is
working as intended — it is the only thing stopping a new file from being shipped unclassified and
installed unconditionally.

## Files the patch installs but does not own

Every manifest entry carries a `kind`, and the kind is the whole of what the installer will do to
that path:

| Kind | Install | Verified while installed | Repair | Uninstall |
| --- | --- | --- | --- | --- |
| `modified` | replaces a baseline file, backing the original up | yes | restores it | restores the original |
| `added` | writes a file stock does not have; refuses if one is already there | yes | restores it | removes it |
| `seeded` | writes it **only if absent**; keeps the existing one otherwise | no | puts it back only if missing | removes it only if still untouched |

`seeded` exists for settings. `config/xeve.json` is the only one, listed in `SeededPaths` in
`packaging/internal/manifest/manifest.go` — the manifest refuses a `seeded` kind on any path not in
that list, and refuses to seed a path stock also ships, because then there is an original the patch
would be unable to restore.

**A seeded file is never updated by a later release**, so only content the server itself can bring
up to date belongs here: `initializeConfigFiles()` creates `config/xeve.json` and tops it up with any
setting a new schema added, on every boot. That is why the play profile `evejs.config.x-eve.json` is
deliberately **not** seeded — nothing regenerates it, so a new release's profile changes would never
reach an existing install.

The reason any of this exists is that an operator's obvious move — open the file with all 152
settings in it and change one — used to block their next uninstall and get silently overwritten by
`repair`. [packaging/docs/CONFIGURATION.md](../packaging/docs/CONFIGURATION.md) is what they read.

## Checking the installer itself

```bash
cd packaging
make check       # gofmt, go vet, go test ./..., then audit the release package
```

**It passes on Windows, which it did not until 2026-08-27.** Two cases in `internal/verify` faked
the `node` binary with a `#!/bin/sh` script in an extensionless file, so they could only ever fail
here and `make check` was red for a reason that had nothing to do with your change. The fake is the
test binary re-executed now — no shell, no platform branch. If `make check` goes red again, believe
it.

## Cutting a release

```bash
cd packaging
make release     # cross-compiles six platforms, zips each with patches/ -> dist/
```

`dist/` is generated and ignored. The version comes from `packaging/VERSION`.

That is the last step of a longer process, and it is not run from `dev`. A numbered release is
built from a release branch in a throwaway worktree, which carries no `packaging/` of its own —
[RELEASING.md](RELEASING.md) is the whole sequence, and the traps it ends with are each an error
message you would otherwise have to diagnose from scratch.

## Two things worth knowing

**The manifest's `archiveSha256` is not an upstream hash.** Nobody here has an official EveJS
0.12.6 archive to hash, so the generator records the SHA-256 of
`git archive --format=zip stock-0.12.6` and says so in the manifest's `note` field. Replace it
with the real archive hash when you have it.

**The docker overlay wins, on every install.** `patches/docker-overlay/` holds three files —
`.dockerignore`, `docker/entrypoint.sh` and `server/src/gameStore/sqliteStore.js` — and the
installer applies them last, for container and native installs alike. Their copies were built
against 0.12.3.1, so installing on a 0.12.6 tree wrote a 27 KB `sqliteStore.js` over the working
56 KB one. `verify-overlay.js` found this on its first run.

The generator now refreshes those three from the same bytes as the main overlay, because there is
no 0.12.6 container variant of them anywhere in this repository — the tree has exactly one copy of
each and that is the copy that runs. If a genuinely container-only difference is ever needed, it
has to be authored deliberately and `build-overlay.js` taught to leave it alone.
