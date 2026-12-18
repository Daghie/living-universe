function Resolve-EvEJSClientCopy {
  param([string]$Path)
  if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Container)) {
    throw "Select an existing, separate EVE shared-cache copy with -ClientPath, or use -SkipClient for backend-only setup."
  }
  $root = (Resolve-Path -LiteralPath $Path).Path
  foreach ($candidate in @($root, (Join-Path $root 'tq'), (Join-Path $root 'EVE\tq'), (Join-Path $root 'SharedCache\tq'))) {
    if (Test-Path -LiteralPath (Join-Path $candidate 'bin64\exefile.exe') -PathType Leaf) { return $candidate }
  }
  throw "Could not find tq\bin64\exefile.exe under $root. Select the full EVE shared-cache copy."
}

function Get-EvEJSClientBuild {
  param([string]$Path)
  $tq = Resolve-EvEJSClientCopy -Path $Path
  $line = @(Get-Content -LiteralPath (Join-Path $tq 'start.ini') | Where-Object { $_ -match '^\s*build\s*=' })
  if ($line.Count -eq 1 -and $line[0] -match '^\s*build\s*=\s*(\d+)\s*$') { return [int]$Matches[1] }
  return $null
}

function Assert-EvEJSSeparateClientCopy {
  param([string]$Path)
  $launcher = Get-ItemProperty -LiteralPath 'HKCU:\Software\CCP\EVEONLINE' -Name CACHEFOLDER -ErrorAction SilentlyContinue
  if (-not $launcher -or -not $launcher.CACHEFOLDER) { return }
  $official = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($launcher.CACHEFOLDER)).TrimEnd('\', '/')
  $selected = [IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
  if ($selected -eq $official -or $selected.StartsWith("$official\", [StringComparison]::OrdinalIgnoreCase)) {
    throw "This folder belongs to the official EVE launcher: $official. Copy the full shared cache to a separate folder and select that copy."
  }
}

# Setup writes client records and game data under the EvEJS folder, and the
# Database Creator refuses to write inside the client's shared-cache folder (the
# parent of tq). Catch an EvEJS folder placed inside that folder here, before
# setup spends time on Docker and the database. Mirrors cacheRoot in
# tools\DatabaseCreator\client-static-resources.js.
function Assert-EvEJSClientOutsideProject {
  param(
    [string]$Path,
    [string]$ProjectRoot = (Join-Path $PSScriptRoot '..\..\..')
  )
  $tq = [IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
  $cache = if ((Split-Path -Leaf $tq) -ieq 'tq') { Split-Path -Parent $tq } else { $tq }
  $project = [IO.Path]::GetFullPath($ProjectRoot).TrimEnd('\', '/')
  if ($project -eq $cache -or $project.StartsWith("$cache\", [StringComparison]::OrdinalIgnoreCase)) {
    throw "EvEJS is installed inside the EVE client folder $cache. Move the EvEJS files to their own folder outside it (for example next to it, not in it), then run setup again from there."
  }
}

function Test-EvEJSClientCopy {
  param([string]$Path)
  Assert-EvEJSSeparateClientCopy -Path $Path
  Assert-EvEJSClientOutsideProject -Path $Path
  $recipe = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\blue_patch_recipe.json') -Raw | ConvertFrom-Json
  $ini = Join-Path $Path 'start.ini'
  $blue = Join-Path $Path 'bin64\blue.dll'
  $cache = Split-Path -Parent $Path
  & {
    . (Join-Path $PSScriptRoot 'Set-EvEJSFirewall.ps1')
    foreach ($item in @($Path, $ini, $blue, (Join-Path $cache 'index_tranquility.txt'), (Join-Path $Path 'bin64\eve_crashmon.exe'))) {
      Assert-EvEJSLocalPath $item
      if (-not (Test-Path -LiteralPath $item)) { throw "Missing $item. Use a complete copy of EVE build $($recipe.supportedBuild)." }
    }
  }
  $buildLine = @(Get-Content -LiteralPath $ini | Where-Object { $_ -match '^\s*build\s*=' })
  if ($buildLine.Count -ne 1 -or $buildLine[0] -notmatch "^\s*build\s*=\s*$($recipe.supportedBuild)\s*$") {
    throw "Expected EVE build $($recipe.supportedBuild) in $ini. Found: $($buildLine -join ', ')."
  }
  $powershell = Join-Path $PSHOME 'powershell.exe'
  $resources = & $powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Test-EvEJSResources.ps1') -ClientPath $Path
  if ($LASTEXITCODE -ne 0) { throw ($resources -join ' ') }
  $bundles = @(Get-ChildItem -LiteralPath $Path -Recurse -Filter 'cacert.pem' -File)
  if (-not $bundles.Count) {
    throw "Missing the client cacert.pem bundle under $Path. Restore the complete client copy."
  }
  $network = & $powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Set-EvEJSClientNetworkPatches.ps1') -Mode Preflight -ClientPath $Path
  if ($LASTEXITCODE -ne 0) { throw ($network -join ' ') }
  foreach ($file in @($ini, $blue, (Join-Path $Path 'bin64\exefile.exe'),
      (Join-Path $Path 'bin64\launchdarkly_stackless_client_sdk.pyd')) + $bundles.FullName) {
    & {
      . (Join-Path $PSScriptRoot 'Set-EvEJSFirewall.ps1')
      Assert-EvEJSLocalPath $file
    }
    try {
      # Request access to the existing file without creating, writing, or truncating it.
      [IO.File]::Open($file, 'Open', 'ReadWrite', 'ReadWrite').Dispose()
    } catch {
      throw "Setup cannot modify $file. Close the copied client and check the file permissions. $($_.Exception.Message)"
    }
  }
  return Get-EvEJSBluePatchState -Path $Path
}

function Get-EvEJSBluePatchState {
  param([string]$Path)
  $powershell = Join-Path $PSHOME 'powershell.exe'
  $blue = Join-Path $Path 'bin64\blue.dll'
  $output = & $powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot '..\blue_dll_patch.ps1') --status --input $blue
  $state = @($output -match '^state=(already_patched|patchable_original)$')
  if ($LASTEXITCODE -ne 0 -or $state.Count -ne 1) {
    throw "Unsupported blue.dll in $Path. Restore the original file for the supported build. $($output -join ' ')"
  }
  return $state[0].Substring('state='.Length)
}

function Set-EvEJSClientIni {
  param([string]$Path)
  $ini = Join-Path $Path 'start.ini'
  $lines = [IO.File]::ReadAllLines($ini)
  $settings = [ordered]@{ 'cryptoPack|cryptopack' = 'cryptoPack = Placebo'; 'server|serverip' = 'server = 127.0.0.1' }
  foreach ($key in $settings.Keys) {
    $pattern = "^\s*(?:$key)\s*="
    $selected = @($lines -match $pattern)
    if ($selected.Count -eq 1 -and $selected[0] -ceq $settings[$key]) { continue }
    $updated = [Collections.Generic.List[string]]::new()
    $written = $false
    $anchor = if ($key -like 'crypto*') { 'region' } else { 'socketIO' }
    foreach ($line in $lines) {
      if ($line -match $pattern) {
        if (-not $written) { $updated.Add($settings[$key]); $written = $true }
      } else {
        $updated.Add($line)
        if (-not $selected.Count -and -not $written -and $line -match "^\s*$anchor\s*=") {
          $updated.Add($settings[$key]); $written = $true
        }
      }
    }
    if (-not $written) { $updated.Add($settings[$key]) }
    $lines = $updated.ToArray()
  }
  if (([IO.File]::ReadAllLines($ini) -join "`n") -ceq ($lines -join "`n")) { return }
  if (-not (Test-Path -LiteralPath "$ini.original")) { [IO.File]::Copy($ini, "$ini.original") }
  [IO.File]::WriteAllLines($ini, $lines)
}

function Save-EvEJSClientPath {
  param([string]$Path, [string]$ConfigFile)
  # The path goes in a batch file read by launchers with delayed expansion.
  if ($Path -match '[%!"\r\n]') { throw 'Choose a client folder without %, !, or double quotes in its path.' }
  $source = if (Test-Path -LiteralPath $ConfigFile) { $ConfigFile } else { Join-Path (Split-Path -Parent $ConfigFile) 'EvEJSConfig.example.bat' }
  $entry = "set `"EVEJS_CLIENT_PATH=$Path`""
  $found = $false
  $lines = @(foreach ($line in [IO.File]::ReadAllLines($source)) {
    if ($line -match '^\s*set\s+"?EVEJS_CLIENT_PATH=') {
      if (-not $found) { $entry; $found = $true }
    } else { $line }
  })
  if (-not $found) { $lines += $entry }
  [IO.File]::WriteAllLines($ConfigFile, $lines)
}
