# Cutting a Living Universe release

How a version like `0.3.2` becomes six zips other people install on stock EveJS. This is the
process; [PACKAGING.md](PACKAGING.md) is the overlay generator it calls and is worth reading first.

## Numbered installer downloads

The installer and launcher offer **one source branch**. Before LU 1.0, use `dev` for both the
numbered installer and its downloads. Switch both to `main` when LU 1.0 lands there.
Contributors working on `dev` get it directly from GitHub.

Build from the exact commit selected on that branch. Use the LU release name and bundle number
already assigned to the commit, for example `261122.2` and bundle `30`. Reuse its version stamp
for the full-tree release and the installer. For a numbered build, start at [Build the overlay](#3-build-the-overlay).

## Legacy overlay release branches

Steps 1 and 2 describe the earlier workflow. Its release branch forks from the previous release,
which forks from the port commit. It carries the mod and tools needed to run and update it.
Keep `packaging/`, `tools/overlay/`, `tools/xeve-port/` and the development test scripts in the
dev tree. Copy the packaging tools into a disposable worktree to build the installer.

`git log --oneline dev..release/living-universe-<previous>` shows what the last release carried on
top of the port.

## 1. Branch and pick

```bash
git worktree add -b release/living-universe-<new> <scratch>/lu-<new> release/living-universe-<previous>
```

`<scratch>` is any directory outside the repository — the worktree is disposable and you delete it
at the end. Everything below calls it `<scratch>/lu-<new>` and this tree `<dev>`.

Cherry-pick from `dev` only what a user with none of your in-flight work would want: engine fixes,
launcher fixes, defects the last release shipped. Feature work stays on `dev`.

A pick will conflict on `docs/`, `packaging/` and the changelogs, because the branch has none of
them. Use `-n`, `git rm` those paths, and commit with a message that names the `dev` commit it came
from and says what did not come with it.

**Run `node <dev>/tools/eol-guard.js --check <file>` after every pick.** A cherry-pick commits
without running the pre-commit hook. The dev tree's line-ending guard catches any file that
lost its original line endings. See [Line endings](LINE-ENDINGS.md).

## 2. Make the change, and prove it against a control

New work for the release goes in here as ordinary commits.

Measure before and after on the same world with the same settings, and put both numbers in the
commit message. A claim without a before is not a result.

**The verify suite cannot run in this worktree.** It has no world of its own, so it reports a dozen
failures that say nothing about your change — 5/17 on `livingEconomy` whether the change is present
or not. Run it in `dev` instead, as a **control run**: the same suite, same world, same market
daemon state, once with your files and once without.

```bash
cd <dev>
git status --short -- <each file you are about to touch>      # every one must come back blank
node tools/xeve-port/run-verify.js --module <module>          # control
# bring the change across, then:
node tools/xeve-port/run-verify.js --module <module>          # with the change
git stash push -- <those files> && git stash drop             # back to clean
```

**A file that is blank in that first `git status` is restorable with `git checkout`. A file with
uncommitted work on it is not**, and writing over it destroys that work with nothing to recover
from — no stash, no backup, no shadow copy. Check every file, every time, before writing.

`dev` and the release branch have drifted, so their copies of a file are rarely identical. **Apply
the change, not the file**: a whole-file copy of `server/src/config/schema/xeve.js` in this
direction drops the schema entries `dev` has and the release branch does not, and every verify
script then dies on `ConfigValidationError` against a `config/xeve.json` that still names them.

The suite passes when your run matches its control. A number on its own — 51/54, 17/17 — proves
nothing without the control beside it.

## 3. Build the overlay

The worktree needs the tooling and a seeded `docker-overlay` directory before the generator will
finish:

```bash
cd <scratch>/lu-<new>
mkdir -p tools/lu-update
cp -r <dev>/tools/overlay tools/overlay
cp <dev>/tools/lu-update/stamp.js tools/lu-update/stamp.js
cp -r <dev>/packaging packaging
rm -rf packaging/dist packaging/tmp packaging/patches
mkdir -p packaging/patches
cp -r <dev>/packaging/patches/docker-overlay packaging/patches/docker-overlay
```

`build-overlay.js` refreshes those three docker files from the main overlay's bytes, but it will
not create the directory. Without it the manifest step fails on
`scan docker overlay tree: ... cannot find the file`.

Set `baselineTag` and `evejsVersion` in `tools/overlay/overlay.config.json` to the stock
EveJS base for this release. Write the installer package version into `packaging/VERSION`.
Commit the release contents before building. The overlay takes its source files from the
selected commit.

For a numbered LU release, stage that exact commit in an empty release folder. The staged tree
must include its own `tools/lu-update/stamp.js` and world-data migrations. Use the LU release
name and positive bundle number assigned to that commit.

```bash
release_ref='release/living-universe-<new>'
staged_release='<scratch>/lu-<new>-full-tree'
lu_release='<LU release name>'
lu_bundle='<LU bundle number>'

release_commit=$(git rev-parse --verify "${release_ref}^{commit}")
mkdir "$staged_release"
git archive "$release_commit" | tar -x -C "$staged_release"
node "$staged_release/tools/lu-update/stamp.js" write \
  --root "$staged_release" --release "$lu_release" --bundle "$lu_bundle" --commit "$release_commit"

lu_stamp="$staged_release/config/lu-version.json"
node tools/overlay/build-overlay.js --ref "$release_commit" --lu-stamp "$lu_stamp"
node tools/overlay/verify-overlay.js --ref "$release_commit" --lu-stamp "$lu_stamp"
```

Keep `config/lu-version.json` in the staged full-tree release for the existing updater. The
same file goes into the Go installer payload. The build checks its commit and EveJS version
against the selected release tree. To build or verify a legacy or unnumbered overlay, omit
`--lu-stamp`.

**A file that differs from stock for the first time stops the build**, by design:

```
[xeve-patch] error: unclassified files:
  PlayDebug.bat
```

Add it to the owning rule in `packaging/internal/modules/classify.go` — **and to `dev`'s copy of
that file**, or the next release hits the same error again.

`verify-overlay.js` installs the real overlay onto the configured clean stock baseline and
compares the installed files with the selected release tree. For a numbered release it checks
that the installed stamp matches the staged stamp byte for byte.

## 4. Write the changelog

`packaging/CHANGELOG.md` is what a user reads to decide whether to upgrade. Newest version first,
with the EveJS version it is compatible with. Lead each entry with what the operator notices and
the number that shows it — `16.0 MiB/s -> 3.5 MiB/s` — then what it costs them. A behaviour change
that trades something away says so in the same bullet.

The 0.3.1 entry was written in a build tree that was deleted, and had to be reconstructed for
0.3.2. **Copy the finished `CHANGELOG.md` back into `dev/packaging/` before you remove the
worktree.**

## 5. Package and publish

```bash
cd packaging && make release
```

Six zips land in `dist/`, named `X-Eve-Living-Universe-<version>-<platform>.zip`. The published
names carry the EveJS version as well, so copy them out with it inserted:

```
X-Eve-Living-Universe-0.3.2-EveJs[12.6]-windows-amd64.zip
```

and keep them beside the previous release, in whatever directory you archive releases to.

Before publishing, open one zip and confirm it carries the release rather than the last one:

```bash
./dist/xeve-patch-windows-amd64.exe version          # the new version
./dist/xeve-patch-windows-amd64.exe verify --integrity
```

Inside the zip, check `patches/manifest.json` for the package version and the file you changed.
For a numbered LU release, confirm that `patches/files/config/lu-version.json` is byte-for-byte
identical to the stamp in the staged full-tree release.

## 6. Leave the tree as you found it

`dev` should end with the same uncommitted file count it started with. Count it before you begin.

Keep the worktree until the changelog and any `classify.go` rule are back in `dev`, then
`git worktree remove`. The release branch stays; the worktree is scratch.

## The traps, in one place

| Symptom | Cause |
| --- | --- |
| `packaging/patches/modules.json` not found | The branch has no `packaging/`; copy it in from `dev`. |
| `scan docker overlay tree: cannot find the file` | `packaging/patches/docker-overlay/` was not seeded. |
| `error: unclassified files` | A file differs from stock for the first time; add a `classify.go` rule, in `dev` too. |
| `npm error Missing script: "test"` | The release branch keeps the stock `server/package.json`. Unit tests live on `dev`. |
| Verify suite fails a dozen scripts in the worktree | It has no world. Run the control run in `dev`. |
| `ConfigValidationError` after adding a setting | The schema and `config/xeve.json` disagree — a copied schema file dropped entries the config still names. |
| The overlay packaged the wrong state | The generator reads the committed ref, not the working tree. |
