function Find-EvEJSDockerDesktop {
  $locations = @()
  if ($env:ProgramFiles) { $locations += Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe' }
  if ($env:LOCALAPPDATA) { $locations += Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\Docker Desktop.exe' }
  return $locations | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}

function Get-EvEJSDockerStatus {
  $docker = Get-DockerPath
  if (-not $docker) {
    if (Find-EvEJSDockerDesktop) {
      return @{ Ok = $false; Action = 'docker-help'; Detail = 'Docker Desktop is installed, but docker.exe is missing from PATH. Reopen the wizard after installing Docker, or use the Docker setup guide to repair PATH.' }
    }
    return @{ Ok = $false; Action = 'docker-download'; Detail = 'Docker CLI was not found. Install Docker Desktop, start it in Linux containers mode, then reopen the wizard.' }
  }
  $compose = Invoke-Native -FilePath $docker -Arguments @('compose', 'version', '--short')
  if ($compose.ExitCode -ne 0) {
    return @{ Ok = $false; Action = 'docker-help'; Detail = 'Docker CLI was found, but Docker Compose is unavailable. Install or update Docker Desktop, then reopen the wizard.' }
  }
  $engine = Invoke-Native -FilePath $docker -Arguments @('info', '--format', '{{.OSType}}')
  if ($engine.ExitCode -ne 0) {
    $action = if (Find-EvEJSDockerDesktop) { 'docker-start' } else { 'docker-help' }
    return @{ Ok = $false; Action = $action; Detail = 'Docker Compose was found, but its engine is unavailable. Open Docker Desktop, wait for the engine to start, then select Recheck.' }
  }
  if ($engine.Stdout.Trim() -ne 'linux') {
    return @{ Ok = $false; Action = 'docker-linux'; Detail = 'Docker is running Windows containers. Switch to Linux containers from the Docker Desktop tray menu, then select Recheck.' }
  }
  return @{ Ok = $true; Action = ''; Detail = "Linux containers, Docker Compose $($compose.Stdout.Trim())." }
}

function Get-EvEJSSetupPorts {
  param([string]$SelectedMode)
  $dockerPorts = @()
  $ownedPorts = @()
  if ($SelectedMode -eq 'docker') {
    $script:DockerDeployment = Get-EvEJSDockerDeployment -Docker (Get-DockerPath) -Root $RepoRoot -CheckTools
    $compose = $script:DockerDeployment.Compose
    foreach ($service in @('market', 'server')) {
      $publications = $compose.services.$service.PSObject.Properties['ports']
      if ($publications) {
        $dockerPorts += @($publications.Value | Where-Object protocol -eq tcp | ForEach-Object { [int]$_.published })
      }
      foreach ($container in @($script:DockerDeployment.Containers | Where-Object {
        $_.State.Running -and $_.Config.Labels.'com.docker.compose.service' -eq $service
      })) {
        foreach ($mapping in $container.NetworkSettings.Ports.PSObject.Properties) {
          if ($mapping.Name -notlike '*/tcp') { continue }
          $ownedPorts += @($mapping.Value | Where-Object { $_ } | ForEach-Object { [int]$_.HostPort })
        }
      }
    }
    return @{ Ports = $dockerPorts; Owned = $ownedPorts }
  }

  # Read shipped native defaults, then the same process overrides the server uses.
  $configPath = Join-Path $RepoRoot 'config\server.json'
  $config = if (Test-Path -LiteralPath $configPath) { Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json }
  $imageUrl = if ($env:EVEJS_IMAGE_SERVER_URL) { $env:EVEJS_IMAGE_SERVER_URL } else { Get-EvEJSSetupSetting $config images imageServerUrl 'http://127.0.0.1:26001/' }
  $gatewayUrl = @($env:EVEJS_MICROSERVICES_PUBLIC_URL, $env:EVEJS_MICROSERVICES_PUBLIC_BASE_URL, $env:EVEJS_MICROSERVICES_REDIRECT_URL) |
    Where-Object { $_ } | Select-Object -First 1
  $ports = @(
    $(if ($env:EVEJS_SERVER_PORT) { $env:EVEJS_SERVER_PORT } else { Get-EvEJSSetupSetting $config network serverPort 26000 })
    ([uri]$imageUrl).Port
    $(if ($env:EVEJS_MICROSERVICES_PORT) { $env:EVEJS_MICROSERVICES_PORT } elseif ($gatewayUrl) { ([uri]$gatewayUrl).Port } else { Get-EvEJSSetupSetting $config gateway microservicesPort 26002 })
    $(if ($env:EVEJS_REDSHIFT_MONITOR_PORT) { $env:EVEJS_REDSHIFT_MONITOR_PORT } else { Get-EvEJSSetupSetting $config redshift redshiftMonitorPort 26400 })
    443
    5222
  )
  return @{ Ports = $ports; Owned = @() }
}

function Get-EvEJSSetupSetting {
  param($Config, [string]$Section, [string]$Name, $Default)
  if ($Config) {
    $group = $Config.PSObject.Properties[$Section]
    if ($group -and $group.Value) {
      $property = $group.Value.PSObject.Properties[$Name]
      if ($property -and $null -ne $property.Value) { return $property.Value }
    }
  }
  return $Default
}

function Get-EvEJSSdeSource {
  param([string]$DatabaseLauncher)
  $source = Get-Content -LiteralPath $DatabaseLauncher -Raw
  $match = [regex]::Match($source, '(?im)^set "SDE_ARCHIVE_BUILD=(\d+)"\s*$')
  if (-not $match.Success) { throw "The database launcher does not pin a CCP SDE archive: $DatabaseLauncher" }
  $archive = "eve-online-static-data-$($match.Groups[1].Value)-jsonl.zip"
  return @{ Archive = $archive; Url = "https://developers.eveonline.com/static-data/tranquility/$archive" }
}

function Test-EvEJSClientRecords {
  param([string]$RecordsRoot, [int]$Build)
  if (-not $RecordsRoot) { return $false }
  $folder = Join-Path $RecordsRoot $Build
  try {
    $manifest = Get-Content -LiteralPath (Join-Path $folder 'records.json') -Raw | ConvertFrom-Json
    $datasets = Get-Content -LiteralPath (Join-Path $RepoRoot 'tools\DatabaseCreator\client-record-datasets.json') -Raw | ConvertFrom-Json
    $expected = @($datasets | ForEach-Object { "$_.jsonl" }) + @(
      '_sde.jsonl', 'code.sha256', 'fighter-bindings.json', 'probe-contracts.json', 'skinr-contracts.json', 'resources.json')
    if ($manifest.version -ne 1 -or $manifest.build -ne $Build -or
        @($manifest.files.PSObject.Properties).Count -ne $expected.Count) { return $false }
    foreach ($name in $expected) {
      $entry = $manifest.files.PSObject.Properties[$name]
      $file = Get-Item -LiteralPath (Join-Path $folder $name)
      if (-not $entry -or $file.PSIsContainer -or $file.Length -le 0 -or $file.Length -ne $entry.Value.size -or
          $entry.Value.sha256 -notmatch '^[0-9a-f]{64}$') { return $false }
    }
    return $true
  } catch { return $false }
}

function Get-EvEJSPythonStatus {
  $python = Get-CommandPath -Names @('py.exe')
  $arguments = @()
  if ($python) { $arguments += '-3' }
  else { $python = Get-CommandPath -Names @('python.exe') }
  if (-not $python) { return $false }
  $probe = Invoke-Native -FilePath $python -Arguments ($arguments + @('-c',
    'import sys; sys.exit(0 if sys.version_info >= (3, 10) and sys.maxsize > 2**32 else 1)'))
  return $probe.ExitCode -eq 0
}

function Get-EvEJSDockerRecordsRoot {
  $bind = @($script:DockerDeployment.Compose.services.init.volumes | Where-Object target -eq '/opt/evejs-client-records')
  if ($bind.Count -ne 1 -or $bind[0].type -ne 'bind') {
    throw 'Setup requires a host folder mounted at /opt/evejs-client-records in the init service.'
  }
  return $bind[0].source
}

function Write-EvEJSClientRecordsPreflight {
  param([string]$SelectedMode, [switch]$RequireInputs)
  $title = 'Client records for game data'
  $recipe = Get-Content -LiteralPath (Join-Path $RepoRoot 'tools\ClientSETUP\blue_patch_recipe.json') -Raw | ConvertFrom-Json
  $build = $recipe.supportedBuild
  $recordsRoot = Join-Path $RepoRoot '_local\client-records'
  $possiblyCurrent = $false
  if ($SelectedMode -eq 'docker') {
    if (-not $script:DockerDeployment) { return $true }
    $recordsRoot = Get-EvEJSDockerRecordsRoot
    $possiblyCurrent = $script:DockerDeployment.VolumeExists -and -not $RequireInputs
  } else {
    if (Test-NativeStaticDataCurrent) { return $true }
    if ($env:EVEJS_CLIENT_RECORDS_ROOT) { $recordsRoot = $env:EVEJS_CLIENT_RECORDS_ROOT }
  }
  if (Test-EvEJSClientRecords -RecordsRoot $recordsRoot -Build $build) {
    Write-PhaseResult -Label '[ok]' -Title $title -Detail "Found an export for build $build in $recordsRoot." -Color Green
    return $true
  }
  $source = Get-DatabaseClientPath
  if ($source) {
    if ((Get-EvEJSClientBuild -Path $source) -ne $build) {
      Write-PhaseResult -Label '[FAIL]' -Title $title -Detail "Use an EVE cache for build $build to generate client records." -Color Red
      return $false
    }
    $needsWindowsNode = $SelectedMode -eq 'docker' -and $SkipClient -and -not (Get-EvEJSNodeStatus).Ok
    if ($needsWindowsNode) {
      $detail = 'Install Windows Node.js and npm to extract records on this PC, or supply an export in the configured records folder.'
      $action = 'node-download'
    } elseif (Get-EvEJSPythonStatus) {
      Write-PhaseResult -Label '[ok]' -Title $title -Detail "Python is available to extract build $build records." -Color Green
      return $true
    } else {
      $detail = 'Install 64-bit Python 3.10 or later, reopen the setup wizard, and recheck.'
      $action = 'python-download'
    }
  } else {
    $detail = "Game data generation requires an export for EVE build $build in $recordsRoot. See Manual Docker setup or Command-line setup in doc\SETUP.md."
    $action = ''
  }
  $label = if ($possiblyCurrent) { '[warn]' } else { '[FAIL]' }
  $color = if ($possiblyCurrent) { 'Yellow' } else { 'Red' }
  Write-PhaseResult -Label $label -Title $title -Detail $detail -Color $color -Action $action
  return $possiblyCurrent
}

function Write-EvEJSSetupPreflight {
  param([string]$SelectedMode, [object[]]$Phases)
  $failed = $false
  $ids = @($Phases.Id)
  Write-Banner 'Checking setup prerequisites'

  $hostNodePhases = @('node', 'root-deps', 'server-deps', 'client', 'client-offline')
  if ($SelectedMode -eq 'native') { $hostNodePhases += @('certs', 'save-upgrade', 'gamedb') }
  if (@($ids | Where-Object { $_ -in $hostNodePhases }).Count) {
    $node = Get-EvEJSNodeStatus
    $failed = $failed -or -not $node.Ok
    $nodeTitle = if ($SelectedMode -eq 'docker') { 'Node.js and npm for the EVE client' } else { 'Windows Node.js and npm' }
    Write-PhaseResult -Label $(if ($node.Ok) { '[ok]' } else { '[FAIL]' }) -Title $nodeTitle -Detail $node.Detail `
      -Color $(if ($node.Ok) { 'Green' } else { 'Red' }) -Action $(if (-not $node.Ok) { 'node-download' })
  }

  $dockerPhases = @('docker', 'image', 'save-upgrade', 'gamedb', 'market', 'certs', 'up')
  $checkBackend = ($SelectedMode -eq 'docker' -and @($ids | Where-Object { $_ -in $dockerPhases }).Count -gt 0) -or
    ($SelectedMode -eq 'native' -and $ids -contains 'gamedb')
  if ($checkBackend -and $SelectedMode -eq 'docker') {
    $docker = Get-EvEJSDockerStatus
    Write-PhaseResult -Label $(if ($docker.Ok) { '[ok]' } else { '[FAIL]' }) -Title 'Docker Desktop and Compose' `
      -Detail $docker.Detail -Color $(if ($docker.Ok) { 'Green' } else { 'Red' }) -Action $docker.Action
    if (-not $docker.Ok) {
      $failed = $true
      $checkBackend = $false
    }
  }
  if ($checkBackend) {
    try {
      $ports = Get-EvEJSSetupPorts -SelectedMode $SelectedMode
      foreach ($port in $ports.Ports) {
        $number = 0
        if (-not [int]::TryParse([string]$port, [ref]$number) -or $number -lt 1 -or $number -gt 65535) {
          throw "Invalid listener port '$port'. Check the server and Compose settings."
        }
      }
      $requested = @($ports.Ports | ForEach-Object { [int]$_ })
      $duplicates = @($requested | Group-Object | Where-Object Count -gt 1 | ForEach-Object Name)
      if ($duplicates.Count) { throw "More than one service is configured for port(s) $($duplicates -join ', ')." }
      $conflicts = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object {
        $_.LocalPort -in $requested -and $_.LocalPort -notin $ports.Owned -and $_.LocalAddress -in @('127.0.0.1', '::1', '0.0.0.0', '::')
      } | ForEach-Object {
        $owner = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
        if ($owner) { "$($_.LocalAddress):$($_.LocalPort) (PID $($_.OwningProcess), $($owner.ProcessName))" }
        else { "$($_.LocalAddress):$($_.LocalPort) (PID $($_.OwningProcess))" }
      })
      if ($conflicts.Count) { throw "Required ports are in use: $($conflicts -join ', '). Free them or change the supported configurable ports, then retry." }
      $detail = "Local ports $($requested -join ', ')"
      if ($SelectedMode -eq 'docker') {
        $detail += ". Project $($script:DockerDeployment.Compose.name), data volume $($script:DockerDeployment.DataVolume)."
      }
      Write-PhaseResult -Label '[ok]' -Title 'Backend configuration and local ports' -Detail $detail -Color Green
    } catch {
      $failed = $true
      Write-PhaseResult -Label '[FAIL]' -Title 'Backend configuration and local ports' -Detail $_.Exception.Message -Color Red
    }
  }

  if ($ids -contains 'client' -or $ids -contains 'client-offline') {
    try {
      $selected = if ($ClientPathSpecified) { $ClientPath } else { Get-ConfiguredClientPath }
      if (-not $selected -and -not ($NonInteractive -or $Preflight)) {
        Write-Info 'Select a separate copy of the full EVE shared cache. Press Enter to cancel and use -SkipClient for backend-only setup.'
        $selected = (Read-Host '  Client copy folder').Trim().Trim('"')
      }
      $script:PreparedClientPath = Resolve-EvEJSClientCopy -Path $selected
      if ($script:PreparedClientPath -match '[%!"\r\n]') { throw 'Choose a client folder without %, !, or double quotes in its path.' }
      $clientExe = Get-LauncherConfigValue -Name 'EVEJS_CLIENT_EXE'
      if ($clientExe -and $clientExe.Replace('%EVEJS_CLIENT_PATH%', $script:PreparedClientPath) -ne (Join-Path $script:PreparedClientPath 'bin64\exefile.exe')) {
        throw 'EVEJS_CLIENT_EXE points to a different executable. Clear that override in tools\ClientSETUP\scripts\EvEJSConfig.bat before selecting this copy.'
      }
      Test-EvEJSClientCopy -Path $script:PreparedClientPath | Out-Null
      Write-PhaseResult -Label '[ok]' -Title 'EVE client copy' -Detail $script:PreparedClientPath -Color Green
    } catch {
      $failed = $true
      Write-PhaseResult -Label '[FAIL]' -Title 'EVE client copy' -Detail $_.Exception.Message -Color Red -Action 'browse-client'
    }
  }

  if (-not $failed -and $ids -contains 'gamedb' -and -not (Write-EvEJSClientRecordsPreflight -SelectedMode $SelectedMode)) {
    $failed = $true
  }

  if ($SelectedMode -eq 'native' -and $ids -contains 'market' -and $NonInteractive -and $MarketSeed -and
      -not (Test-Path -LiteralPath $NativeMarketDatabase)) {
    $cargo = Get-CommandPath -Names @('cargo.exe')
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $compiler = if (Test-Path -LiteralPath $vswhere) {
      & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    }
    if ((-not $cargo -and -not (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'))) -or -not $compiler) {
      $failed = $true
      Write-PhaseResult -Label '[FAIL]' -Title 'Standalone market build tools' -Detail 'Install Rust, Microsoft C++ Build Tools, and a Windows SDK. Then recheck, or select No standalone market.' -Color Red -Action 'market-tools'
    } else {
      Write-PhaseResult -Label '[ok]' -Title 'Standalone market build tools' -Detail 'Rust and Microsoft C++ Build Tools were found.' -Color Green
    }
  } elseif ($SelectedMode -eq 'native' -and $ids -contains 'market' -and -not $Preflight -and
      -not (Test-Path -LiteralPath $NativeMarketDatabase)) {
    if (-not (Test-Path -LiteralPath $InstallRustBat -PathType Leaf)) {
      $failed = $true
      Write-PhaseResult -Label '[FAIL]' -Title 'Standalone market' -Detail 'The Rust and C++ tools installer is missing. Restore tools\InstallRustForMarket.bat or use -SkipMarket.' -Color Red
    } elseif (-not (Get-CommandPath -Names @('cargo.exe'))) {
      Write-PhaseResult -Label '[todo]' -Title 'Standalone market' -Detail 'Setup will offer to install Rust and the Microsoft C++ build tools.' -Color Yellow
    }
  }

  if ($SelectedMode -eq 'native' -and $ids -contains 'gamedb' -and
      -not (Test-Path -LiteralPath $GameStoreManifest)) {
    $source = Get-EvEJSSdeSource -DatabaseLauncher $CreateDatabaseBat
    $curl = Get-CommandPath -Names @('curl.exe')
    $archive = Join-Path $RepoRoot "_local\downloads\sde\$($source.Archive)"
    $recipe = Get-Content -LiteralPath (Join-Path $RepoRoot 'tools\ClientSETUP\blue_patch_recipe.json') -Raw | ConvertFrom-Json
    $extracted = Join-Path $RepoRoot "_local\sde\eve-online-static-data-$($recipe.supportedBuild)-jsonl\_sde.jsonl"
    if ($curl -and -not (Test-Path -LiteralPath $archive) -and -not (Test-Path -LiteralPath $extracted)) {
      $probe = Invoke-Native -FilePath $curl -Arguments @('--head', '--location', '--fail', '--silent', '--show-error', '--max-time', '5',
        $source.Url)
      if ($probe.ExitCode -ne 0) {
        Write-PhaseResult -Label '[warn]' -Title 'CCP static data download' -Detail 'Could not reach the archive from this terminal. First setup needs access to developers.eveonline.com or a cached archive.' -Color Yellow
      }
    }
  }

  return (-not $failed)
}
