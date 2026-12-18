# Line endings

The tree mixes CRLF and LF, sometimes within one file, and the installer ships byte-exact files, so
a line's ending is part of its content. Hooks keep endings right for agent edits; this page covers
what they leave to you and how they work.

## What you do

- **Edit tracked files with `Edit`, `Write` or Serena.** The edit-time hooks repair any line whose
  ending changed. There is nothing to check by hand.
- **Give a new file one convention throughout.** Either one is fine; a new file has no `HEAD` to
  restore from, so only a mix inside it is refused.
- **Write files from a script with Node.** `fs.writeFileSync` writes the bytes it is given. On
  Windows, Python's text mode turns every `\n` into `\r\n` unless the file is opened with
  `newline=''`; one such script flipped all 783 lines of a pure-LF file, and five more files with
  it. PowerShell's `Set-Content` and `Out-File` rewrite every ending too.
- **Repair what a shell command wrote.** The shell hook reports files that scripts, heredocs and
  `sed -i` change, and repairs none of them. Run `node tools/xeve-port/restore-eol.js <file>`.
  The guard accepts lines a script inserts into a mixed file in either ending, so give them the
  ending of the lines around them.
- **Check before committing.** `node tools/eol-guard.js --check` with no file checks the branch's
  whole change: everything since `HEAD` left its upstream (or `origin/dev`), uncommitted and
  untracked files included. Exit 1 means a file failed. `--rev <rev>` compares against another
  revision.
- **Make a deliberate ending change from a script**, so the shell hook reports it and leaves it,
  then commit with `EOL_GUARD=off git commit ...` from Git Bash, or
  `$env:EOL_GUARD='off'; git commit ...` from PowerShell. That turns off only the line-ending
  check. The editor's commit tool cannot set it, so commit this one from the shell.
- **Install the hooks after a fresh clone** with `node tools/install-hooks.js` (`--check` reports
  without changing). `node tools/worktree.js add` does it for you.
- **Treat a hook error naming `eol-guard.js` as hooks being off.** A `Cannot find module` or
  other "non-blocking" hook error means no edit in that tree is being repaired. One tree ran six
  sessions that way, with its hooks pointing at a deleted worktree. Run
  `node tools/install-hooks.js`, then `--check` every file edited since.

### Read endings through the guard

MSYS tools open files in text mode and strip the `CR` first, so every one of these reports a mixed
file as pure LF:

```bash
awk 'NR==38 { if (/\r$/) print "CRLF"; else print "LF" }' server/src/gameStore/index.js   # says LF
grep -c $'\r' server/src/gameStore/index.js                                              # says 0
sed -n '38p' server/src/gameStore/index.js | cat -A                                      # no ^M
```

Line 38 of that file is CRLF. PowerShell's `Get-Content` discards the ending too. Two things read
bytes and give the true answer:

- `node tools/eol-guard.js --check <file>...` for per-file counts (`--staged` for a commit).
- A `node -e` byte read for one line:
  `node -e 'const t=require("fs").readFileSync(F,"utf8"); /* inspect around the offset */'`.

`node tools/eol-guard.js --sweep [<minLines>]` lists every mixed file, smallest minority first:
the files most likely to be flattened silently.

### Adding a setting to `server/src/config/schema/xeve.js`

Inside each schema entry the endings alternate line by line: `},`, `{`, `domain:` and `section:`
are LF, every other line is CRLF. An `Edit` anchor spanning an entry boundary carries both
conventions and can never match byte-exactly. **End the anchor mid-line, before the CR**: take the
LF run at the boundary and stop partway into the first CRLF line, with no trailing newline:

```
  },
  {
    domain: "xeve",
    section: "livingEconomy",
    key: "livingEconomyFullStockReconcileSeconds",     <- anchor ends here, no newline after it
```

Every newline inside that string is LF, so it matches, and the post-edit repair fixes whatever you
insert.

## How the guard works

This section is for changing `tools/eol-guard.js`. `tools/eol-guard.test.js` is the proof it works:
each case builds a real file and feeds the guard a real hook payload, including both flattening
directions seen in real damage. Check that any new rule fails on what it should catch.

### Saving any edit to a mixed file flattens it

The editor normalises the whole file to its dominant convention on save, whatever the edit said.
A 20-line file of 15 CRLF and 5 LF comes back 20 CRLF after **any** `Edit`, including a byte-exact
single-line one. So no `PreToolUse` rule can prevent the damage: the text that lands is not the
text the hook judged. Repair after the write is what closes it. A pure file takes no damage,
because its dominant convention is its only one.

### Four places

- **`PostToolUse` on file edits: repair.** If the write changed endings on lines the edit was not
  touching, the hook runs `restore-eol.js` against `HEAD`: byte-exact, idempotent, keeps the edit,
  and reports what it did. Tracked files only. Serena's `replace_in_files` names no file, so after
  it the guard heals every tracked file under the call's scope that changed since the last shell
  call. Serena resolves relative paths against its active project, so the guard records each
  `activate_project` per session and resolves against that tree. The matchers in
  `.claude/settings.json` and `.codex/hooks.json` define coverage.
- **`PreToolUse` on file edits: simulate.** A violation on a tracked file is let through for the
  repair to fix. It denies only what repair cannot reach: an untracked file.
- **`PostToolUse` on shell commands: report.** A shell write carries no `file_path`, so the guard
  finds tracked files changed against `HEAD` since the last shell call by mtime. It reports rather
  than repairs, because a shell write is also how a deliberate ending change is made.
- **`pre-commit`: the backstop** for hand edits, merge tools and scripts. Installed per repository
  by `install-hooks.js`. It repairs and restages a flipped file when the working copy matches the
  index, sets `core.autocrlf=false` when a fresh clone left it wrong, and blocks only when it
  cannot heal: the working copy drifted from the index, or the repair failed.

### The rules, in order

1. **Purity.** A file with no LF-only lines must not gain one, and vice versa. Covers most of the
   tree.
2. **Untouched lines keep their endings**, for mixed files. The guard aligns the file against
   `HEAD` (common prefix and suffix, then a Myers diff on the middle) and fails only when a line
   that survived the change came back with the other terminator. Deleting lines never trips it.
   It checks both directions: a 400-CRLF / 120-LF file rewritten as pure LF takes CRLF to zero
   while the minority count rises. When the diff is too large to align (roughly fifty million line
   comparisons), lines that occur once on each side anchor it and only the gaps between them are
   diffed; only a gap still too large falls back to per-convention counts with a 15% tolerance.
3. **Local convention**, for a targeted edit to a mixed file: inserted text must match the
   convention where it lands, read from a multi-line `old_string` or the matched line's
   terminator.
4. **The mismatched anchor**, for mixed files. An `old_string` that matches only once CRLF and LF
   are treated alike still succeeds through the editor's newline-insensitive fallback, and
   flattens. On a tracked file the repair restores it; on an untracked one it is denied, with
   instructions to copy `old_string` from the file's own bytes.

Rule 1 catches what agents hit most: an LF block inserted into a CRLF file. `verify-merged.js`
check C allows that rise, correctly, because in a merge a rise is legitimate.

## Line endings during a release port

Merge tools and upstream releases flatten and re-end files too:
[PORTING.md § Line endings in a port](PORTING.md#line-endings-in-a-port).
