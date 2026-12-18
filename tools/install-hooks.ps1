# Install the EOL guard, all three halves: the commit-time pre-commit hook, the edit-time Claude
# Code PreToolUse hook, and the PostToolUse repair.
#
# The third one is the net for the 244 mixed-ending files, not a belt-and-braces extra. Saving an
# edit to a mixed file rewrites it in the file's dominant convention whatever the edit said, so
# PreToolUse cannot see it coming; --posttool restores the original endings against HEAD
# afterwards. Measured 2026-08-28 -- docs/LINE-ENDINGS.md.
#
# Git hooks are not cloned and the hooks directory is not versioned, so this has to be re-run
# after any fresh clone. It copies eol-guard.js next to the hook rather than pointing at a fixed
# path, so the hook works on itself even if the tree is moved or copied.
#
#   pwsh -File tools/install-hooks.ps1            install or refresh
#   pwsh -File tools/install-hooks.ps1 -Check     report what is installed, change nothing
#
# There is one repository now, checked out as two worktrees (dev and prod). Both resolve
# `--git-path hooks` to the same shared directory in .bare, so installing once covers both --
# run this from either one.

param([switch]$Check)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$guard = Join-Path $PSScriptRoot 'eol-guard.js'
if (-not (Test-Path $guard)) { throw "missing $guard" }

$repos = @($root)

$shim = @'
#!/bin/sh
# EOL guard. Installed by tools/install-hooks.ps1 -- refresh it there, do not edit this copy.
# Bypass a deliberate line-ending change with: EOL_GUARD=off git commit ...
exec node "$(dirname "$0")/eol-guard.js" --staged
'@

foreach ($repo in $repos) {
    if (-not (Test-Path (Join-Path $repo '.git'))) {
        Write-Host "skip   $repo (not a git repository)"
        continue
    }
    # In a worktree this comes back absolute and already pointing at the shared hooks directory
    # in .bare; in a plain repository it is relative to the tree. Join only when it is relative,
    # or the absolute form gets appended to the tree path and the hook lands nowhere.
    $hooks = & git -C $repo rev-parse --git-path hooks
    if (-not [IO.Path]::IsPathRooted($hooks)) { $hooks = Join-Path $repo $hooks }
    $target = Join-Path $hooks 'pre-commit'

    if ($Check) {
        $autocrlf = & git -C $repo config --get core.autocrlf
        $state = if (Test-Path $target) { 'installed' } else { 'MISSING' }
        Write-Host "$state`t$repo (core.autocrlf=$(if ($autocrlf) { $autocrlf } else { '<unset>' }))"
        continue
    }

    if (-not (Test-Path $hooks)) { New-Item -ItemType Directory -Path $hooks -Force | Out-Null }
    Copy-Item $guard (Join-Path $hooks 'eol-guard.js') -Force

    # LF endings and no BOM: git runs this through sh, which chokes on both.
    [IO.File]::WriteAllText($target, ($shim -replace "`r`n", "`n") + "`n",
        (New-Object Text.UTF8Encoding $false))

    # A plain clone on Windows defaults core.autocrlf to true, which is how a mixed-ending tree
    # quietly stops being byte-exact. docs/PORTING.md#setup-when-you-are-doing-it-by-hand
    & git -C $repo config core.autocrlf false
    Write-Host "ok     $repo"
}


# ------------------------------------------------------------------ edit-time (Claude Code)

# Claude Code loads .claude/settings.json from the *workspace root* only -- never from a
# subdirectory -- so every directory a session can be opened at needs its own copy. dev/ and
# prod/ carry theirs in git. The workspace root above them is a plain folder with no version
# control at all, so nothing but this script puts one there, and a session opened at
# `C:\Eve EMU` had no edit-time guard until it did.

$common = & git -C $root rev-parse --git-common-dir
if (-not [IO.Path]::IsPathRooted($common)) { $common = Join-Path $root $common }
$workspace = Split-Path -Parent (Resolve-Path $common).Path

$roots = @($workspace)
foreach ($line in (& git -C $root worktree list --porcelain)) {
    if ($line.StartsWith('worktree ')) { $roots += $line.Substring(9) }
}
# .bare has no working tree to edit, and _local is generated -- the guard skips it anyway.
$roots = $roots |
    Where-Object { Test-Path $_ } |
    ForEach-Object { (Resolve-Path $_).Path } |
    Where-Object { $_ -notmatch '[\\/](\.bare|_local)([\\/]|$)' } |
    Select-Object -Unique

# The edit-time half has one source of truth: the tracked .claude/settings.json itself. This
# script used to carry its own copy in a heredoc, which is two copies of one thing, and the copies
# forked -- twice. Both times the stale one won and every worktree lost the Serena-aware matcher
# and the serena-hooks blocks; once the revert was laundered into an unrelated feature commit
# (5db233c), because the installed copy differs from the tracked one and so sits permanently dirty
# in `git status`.
#
# It is read from git, not from disk, because the installed copy is NOT the tracked copy: every
# worktree's is marked skip-worktree below, so it can drift from the index without `git status`
# saying so, and reading disk would feed a drifted copy back in as the template.
#
# It is read from `dev`, not from `$root`, because this script rewrites every worktree in the
# workspace rather than only its own. A worktree parked on an old branch carries that branch's
# settings.json, so an `npm install` there would broadcast it over all the others -- which is
# exactly how it broke before.
#
# The serena-hooks entries ride along in that file. `serena-hooks` is installed beside `serena`
# and resolved from PATH; if it is absent the hook fails and the session continues, so a machine
# without Serena still gets the guard.

$source = Join-Path $workspace 'dev'
if (-not (Test-Path (Join-Path $source '.claude/settings.json'))) { $source = $root }
$source = (Resolve-Path $source).Path  # $roots are resolved; compared against this below
# `:path` is the index, which is what skip-worktree makes authoritative -- not HEAD, so a staged
# change to the canonical file reaches the worktrees without a commit first.
$settingsTemplate = (& git -C $source show :.claude/settings.json) -join "`n"
if ($LASTEXITCODE -ne 0 -or -not $settingsTemplate) {
    throw "cannot read .claude/settings.json from the index of $source -- no template to install"
}

# The tracked copy names the guard the way a worktree sees it. Only the workspace root, which has
# no tools/ of its own, needs that path rewritten.
$guardRel = 'tools/eol-guard.js'

foreach ($dir in $roots) {
    # Prefer the tree's own copy of the guard so a worktree stays self-contained; the workspace
    # root has no tools/ of its own and reaches into dev/ for it. --pretool never touches git or
    # the working directory, only the absolute path in the hook payload, so one copy correctly
    # judges an edit anywhere in the workspace.
    $rel = if (Test-Path (Join-Path $dir 'tools/eol-guard.js')) {
        $guardRel
    } else {
        [IO.Path]::GetRelativePath($dir, $guard) -replace '\\', '/'
    }
    $settings = Join-Path $dir '.claude/settings.json'
    $want = (($settingsTemplate -replace [regex]::Escape($guardRel), $rel) -replace "`r`n", "`n") + "`n"
    $have = if (Test-Path $settings) { [IO.File]::ReadAllText($settings) } else { $null }

    if ($Check) {
        $state = if ($null -eq $have) { 'MISSING' } elseif ($have -ne $want) { 'differs' } else { 'installed' }
        Write-Host "$state`t$settings"
        continue
    }

    if ($have -eq $want) {
        Write-Host "ok     $settings (unchanged)"
    } else {
        New-Item -ItemType Directory -Path (Split-Path -Parent $settings) -Force | Out-Null
        [IO.File]::WriteAllText($settings, $want, (New-Object Text.UTF8Encoding $false))
        Write-Host "ok     $settings"
    }

    # What a tree now holds is deliberately not what its own branch tracks: the workspace root gets
    # a rewritten guard path, and a worktree on an old branch gets dev's file rather than its own.
    # skip-worktree keeps that divergence out of `git status`, so no `git add -A` can sweep a
    # worktree-local copy back into a commit -- which is how the matcher got reverted once already.
    #
    # dev is exempt: it is the source of truth, and has to stay editable and committable. To change
    # the hooks, edit dev/.claude/settings.json, stage it, and re-run this.
    if ($dir -ne $source -and (Test-Path (Join-Path $dir '.git'))) {
        & git -C $dir update-index --skip-worktree .claude/settings.json 2>$null
        $global:LASTEXITCODE = 0  # a branch that never tracked the file is not an error here
    }
}

if (-not $Check) {
    Write-Host ''
    Write-Host 'The edit-time half loads at session start, so it takes effect in the next'
    Write-Host 'Claude Code session -- not this one.'
}
