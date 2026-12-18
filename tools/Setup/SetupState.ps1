function Get-EvEJSSetupState {
  param([string]$Root)
  $file = Join-Path $Root '_local\setup-state.json'
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $null }
  $state = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
  if ($state.schema -ne 1 -or $state.mode -notin @('native', 'docker')) {
    throw "Invalid setup state in $file."
  }
  return $state
}

function Save-EvEJSSetupState {
  param([string]$Root, [string]$Mode, [string]$ClientPath, [string]$MarketSeed,
    [bool]$Firewall, [string]$PendingVersion, [string]$Backup)
  $folder = Join-Path $Root '_local'
  [void][IO.Directory]::CreateDirectory($folder)
  $file = Join-Path $folder 'setup-state.json'
  $temporary = Join-Path $folder ("setup-state-{0}.tmp" -f [guid]::NewGuid())
  $state = [ordered]@{
    schema = 1; mode = $Mode; clientPath = $ClientPath; marketSeed = $MarketSeed
    firewall = $Firewall; pendingVersion = $PendingVersion; backup = $Backup
  }
  try {
    [IO.File]::WriteAllText($temporary, ($state | ConvertTo-Json))
    if ([IO.File]::Exists($file)) { [IO.File]::Replace($temporary, $file, [NullString]::Value) }
    else { [IO.File]::Move($temporary, $file) }
  } finally {
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
  }
}

function Enter-EvEJSSetupLock {
  param([string]$Root)
  $folder = Join-Path $Root '_local'
  [void][IO.Directory]::CreateDirectory($folder)
  try {
    return [IO.File]::Open((Join-Path $folder 'setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
  } catch [IO.IOException] {
    throw "Another setup or update is using $Root, or its setup lock could not be opened. Check permissions and retry."
  }
}
