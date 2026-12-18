# Contributing

[AGENTS.md](AGENTS.md) holds the working rules: branches, when to run each test lane, where code
goes. This page holds setup, test and CI detail, and the changelog rules.

## Setup

Run `npm install` and `npm --prefix server install` after cloning, and again after any
checkout, rebase or merge that changes a `package-lock.json`; a test failing with
`MODULE_NOT_FOUND` usually means this was skipped. Git does not clone hooks: run
`node tools/install-hooks.js` (`--check` reports without changing). A worktree added with
`node tools/worktree.js add` gets both. [Worktree setup and shared data](docs/WORKTREES.md).

On Windows, write scratch files under `packaging/tmp/` rather than Git Bash's `/tmp`,
which Node cannot read. Inspect junctions with PowerShell
`Get-Item <path> | Select-Object LinkType, Target`; Git Bash misreads them. Give GNU
`tar` relative paths, because it reads `F:` as a remote host.

## Branches

`dev` is the integration branch. `main` is the release branch, and promotion into it requires a
stopped server. `upstream` carries pristine EveJS releases.
[Upstream history and porting](docs/PORTING.md).

## Tests

A skipped test is unverified coverage. Report missing reference data and world-only skips
separately from failures. Isolated verification needs complete coverage and no failures,
including ENV and TEARDOWN failures. Use disposable databases.

At feature checkpoints, target isolated verification with `--module` or `--filter`. The full run
is `node tools/xeve-port/verify-isolated.js --working-tree --session "<name>"`.

CI ([test.yml](.github/workflows/test.yml)) runs on Ubuntu with no generated data: the
fast lane, the restart files (`node tools/fast-lane.js --restart`),
`typecheck:route-geometry`, `tools/eol-guard.test.js` and
`tools/dev-terminal.test.js`. A test that reads item names needs a reference-data
skip guard. Reproduce a CI failure in a tree added with
`node tools/worktree.js add <path> --no-link`. CI does not replace local world, panel
or isolated verification.

[Test prerequisites: scratch stores, reference-data guards, single-file runs](docs/RUNNING.md#unit-tests-the-fast-lane).
[Isolated verification and queued runs](docs/ISOLATED-VERIFICATION.md).

## The changelog

Add a [CHANGELOG.md](CHANGELOG.md) entry only for a change players or operators
would notice relative to the released version. Docs, tooling, refactors and fixes
to bugs introduced within the same development window get no entry.

Use at most three wrapped lines, newest first under New features, Improvements,
Fixes or Known issues. Preserve the upgrade note. No commit hashes or private
tracker paths. Known issues describe consequences of shipped work.

```markdown
- **What a player notices.** What it does and what to expect.
  [Why](docs/changelog/<page>.md#<heading>).
```

Put details in the document that owns the subject, or a
[changelog deep dive](docs/changelog/README.md).

## Where new work goes

Add new top-level Living Universe and economy behaviour as a `livingModules/` descriptor rather
than extending the central runtime dispatchers:
[LIVING-UNIVERSE.md § Modules](docs/LIVING-UNIVERSE.md#modules). Engine calls and events:
[MOD-API.md](docs/MOD-API.md). Client behaviour: [CLIENT-CODE.md](docs/CLIENT-CODE.md).
