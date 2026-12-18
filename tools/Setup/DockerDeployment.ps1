function Read-EvEJSDocker {
  param([string]$Docker, [string]$Root, [string[]]$Arguments)
  $ErrorActionPreference = 'Continue'
  Push-Location -LiteralPath $Root
  try {
    $lines = @(& $Docker @Arguments 2>&1)
    if ($LASTEXITCODE -ne 0) { throw "Docker $($Arguments -join ' ') failed. $($lines -join ' ')" }
    return ($lines | Where-Object { $_ -is [string] }) -join "`n"
  } finally {
    Pop-Location
  }
}

function Get-EvEJSDockerDeployment {
  param([string]$Docker, [string]$Root, [switch]$CheckTools)
  if (-not $Docker) { throw 'Start Docker Desktop in Linux containers mode and retry.' }
  $arguments = @('compose')
  $services = @('init', 'market', 'server')
  if ($CheckTools) {
    $arguments += @('--profile', 'tools')
    $services += @('maintenance', 'market-tools')
  }
  $compose = Read-EvEJSDocker $Docker $Root ($arguments + @('config', '--format', 'json')) | ConvertFrom-Json
  foreach ($service in $services) {
    if ($service -notin $compose.services.PSObject.Properties.Name) {
      throw "Compose must enable the '$service' service. Check compose.override.yaml and COMPOSE_PROFILES."
    }
  }
  $projectContainers = Read-EvEJSDocker $Docker $Root @(
    'ps', '-aq', '--filter', "label=com.docker.compose.project=$($compose.name)")
  $ids = @($projectContainers -split '\s+' | Where-Object { $_ })
  $containers = if ($ids.Count) { Read-EvEJSDocker $Docker $Root (@('inspect') + $ids) | ConvertFrom-Json }
  foreach ($container in $containers) {
    $owner = $container.Config.Labels.'com.docker.compose.project.working_dir'
    if (-not $owner -or $owner.TrimEnd('\', '/') -ne $Root.TrimEnd('\', '/')) {
      throw "Docker project '$($compose.name)' belongs to '$owner'. Choose the original installation or use a separate project and data volume."
    }
  }

  $dataMount = @($compose.services.init.volumes | Where-Object target -eq '/var/lib/evejs')
  if ($dataMount.Count -ne 1 -or $dataMount[0].type -ne 'volume') {
    throw 'The init service must use a named Docker volume for /var/lib/evejs. For another layout, use the manual Docker procedures.'
  }
  $dataSource = $dataMount[0].source
  foreach ($service in $services | Where-Object { $_ -ne 'init' }) {
    $mount = @($compose.services.$service.volumes | Where-Object target -eq '/var/lib/evejs')
    if ($mount.Count -ne 1 -or $mount[0].type -ne 'volume' -or $mount[0].source -ne $dataSource) {
      throw "The '$service' service must use the same data volume as 'init'."
    }
    if ($CheckTools -and $compose.services.$service.image -ne $compose.services.init.image) {
      throw "The '$service' service must use the same image built by 'init'."
    }
  }
  $volume = $compose.volumes.$dataSource.name
  $volumes = (Read-EvEJSDocker $Docker $Root @('volume', 'ls', '--format', '{{.Name}}')) -split '\s+'
  $logsMount = @($compose.services.server.volumes | Where-Object { $_.target -eq '/var/lib/evejs/logs' -and $_.type -eq 'volume' })
  $stateMounts = $dataMount + $logsMount
  foreach ($mount in $stateMounts) {
    $name = $compose.volumes.($mount.source).name
    if (-not $name) { throw "Compose did not resolve the name of volume '$($mount.source)'." }
    if ($name -notin $volumes) { continue }
    $attached = Read-EvEJSDocker $Docker $Root @('ps', '-aq', '--filter', "volume=$name")
    $attachedIds = @($attached -split '\s+' | Where-Object { $_ })
    if (@($attachedIds | Where-Object { $_ -notin $ids }).Count) {
      throw "Volume '$name' is attached to another Docker project. Use the original deployment or select an independent volume."
    }
    $volumeInfo = @(Read-EvEJSDocker $Docker $Root @('volume', 'inspect', $name) | ConvertFrom-Json)[0]
    $label = $volumeInfo.Labels.'com.docker.compose.project'
    if (($label -and $label -ne $compose.name) -or (-not $attachedIds.Count -and -not $label)) {
      throw "Setup could not verify that volume '$name' belongs to '$($compose.name)'. Check your Compose configuration."
    }
  }
  return @{ Compose = $compose; Containers = @($containers | Where-Object { $_ })
    DataVolume = $volume; VolumeExists = $volume -in $volumes }
}
