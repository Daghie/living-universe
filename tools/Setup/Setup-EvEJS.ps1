<#
.SYNOPSIS
    EvEJS one-stop setup.

.DESCRIPTION
    Runs the whole first-time setup in the one order that works, and can be
    re-run at any time: every phase checks the real state on disk first and only
    does work when something is actually missing.

    This exists because the setup steps have ordering dependencies that used to
    be tribal knowledge -- most importantly, certificates must be generated
    before the client wizard can trust them, and the Node packages must be
    installed before certificates can be generated at all.

    Setup is for a local installation. It leaves listener configuration to the
    server's versioned config loader.

.EXAMPLE
    .\SetupEveJS.bat
    .\SetupEveJS.bat -Status
    .\SetupEveJS.bat -Mode native -SkipClient
#>
[CmdletBinding()]
param(
  [ValidateSet("auto", "native", "docker")]
  [string]$Mode = "auto",

  # Report what each phase would do without changing anything.
  [switch]$Status,

  # Check prerequisites only. Never run an installation phase.
  [switch]$Preflight,

  # Path to a separate copy of the supported EVE shared cache.
  [string]$ClientPath,

  # Never prompt. Optional phases are skipped instead of asked about.
  [switch]$NonInteractive,

  [ValidateSet('v1', 'v2', 'v3', 'v4')]
  [string]$MarketSeed,

  [switch]$InstallFirewall,

  # The WPF launcher reads these events and can request a stop between phases.
  [switch]$EventStream,
  [string]$CancelFile,

  # Skip the standalone market (native only -- Docker requires it).
  [switch]$SkipMarket,

  # Skip EVE client preparation (for a server-only or headless host).
  [switch]$SkipClient,

  # Run only these phase ids.
  [string[]]$Only,

  # Run everything except these phase ids.
  [string[]]$Skip
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version 1.0
$ClientPathSpecified = $PSBoundParameters.ContainsKey('ClientPath')

# SetupEveJS.bat launches Windows PowerShell, but it can inherit a PSModulePath
# from a PowerShell 7 parent (typing .\SetupEveJS.bat in a PowerShell 7
# terminal). Command autoload then tries PowerShell 7's Microsoft.PowerShell.Security
# first, Get-PfxCertificate fails, and every certificate check reads as missing.
# Import the security module shipped with this host, as Install-EvEJSCerts.ps1 does.
function Import-HostPowerShellSecurityModule {
  $securityModuleManifestPath = Join-Path `
    $PSHOME `
    "Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"

  if (-not (Test-Path -LiteralPath $securityModuleManifestPath -PathType Leaf)) {
    throw "The built-in Microsoft.PowerShell.Security module was not found for this PowerShell host at $securityModuleManifestPath."
  }

  Import-Module `
    -Name $securityModuleManifestPath `
    -Force `
    -ErrorAction Stop
  Get-Command `
    -Name "Get-PfxCertificate" `
    -CommandType Cmdlet `
    -ErrorAction Stop | Out-Null
}

Import-HostPowerShellSecurityModule

# ═══════════════════════════════════════════════════════════════════════════════
# PATHS
# ═══════════════════════════════════════════════════════════════════════════════
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path

$ClientSetupScripts = Join-Path $RepoRoot "tools\ClientSETUP\scripts"
$InstallCertsPs1 = Join-Path $ClientSetupScripts "Install-EvEJSCerts.ps1"
$FirewallPs1 = Join-Path $ClientSetupScripts "Set-EvEJSFirewall.ps1"
. (Join-Path $PSScriptRoot 'Test-EvEJSNode.ps1')
. (Join-Path $PSScriptRoot 'SetupPreflight.ps1')
. (Join-Path $PSScriptRoot 'DockerDeployment.ps1')
. (Join-Path $PSScriptRoot 'SetupState.ps1')
$script:DockerDeployment = $null
$script:DockerImageBuilt = $false
$script:DockerNeedsReconcile = $false
. (Join-Path $ClientSetupScripts 'ClientPreparation.ps1')
$script:PreparedClientPath = $null
$LauncherConfig = Join-Path $ClientSetupScripts "EvEJSConfig.bat"
$CreateDatabaseBat = Join-Path $RepoRoot "tools\DatabaseCreator\CreateDatabase.bat"
$UpgradeSaveJs = Join-Path $RepoRoot "tools\Maintenance\upgrade-legacy-save.js"
$InstallRustBat = Join-Path $RepoRoot "tools\InstallRustForMarket.bat"
$BuildMarketSeedBat = Join-Path $RepoRoot "tools\market-seed\BuildMarketSeedGui.bat"
$BuildMarketSeedV2Bat = Join-Path $RepoRoot "tools\market-seederv2\BuildMarketSeedV2.bat"
$BuildMarketSeedV3Bat = Join-Path $RepoRoot "tools\market-seederv3\BuildMarketSeedV3.bat"
$BuildMarketSeedV4Bat = Join-Path $RepoRoot "tools\market-seederv4\BuildMarketSeedV4.bat"

# The certificates live in the data root's certs folder: EVEJS_DATA_ROOT, else <repo>\_local,
# so <repo>\_local\certs on a native install. compose.yaml mounts that folder into the
# container, so Docker uses it too.
function Set-CertificatePaths {
  param([string]$CertDir)

  $script:CertDir = $CertDir
  $script:CaCertPath = Join-Path $CertDir "xmpp-ca-cert.pem"
  $script:CaKeyPath = Join-Path $CertDir "xmpp-ca-key.pem"
  $script:XmppCertPath = Join-Path $CertDir "xmpp-dev-cert.pem"
  $script:XmppKeyPath = Join-Path $CertDir "xmpp-dev-key.pem"
  $script:GatewayCertDir = $CertDir
  $script:GatewayCertPath = Join-Path $CertDir "gateway-dev-cert.pem"
  $script:GatewayKeyPath = Join-Path $CertDir "gateway-dev-key.pem"
  $script:GatewayDnsCertPath = Join-Path $CertDir "gateway-dns-cert.pem"
  $script:GatewayDnsKeyPath = Join-Path $CertDir "gateway-dns-key.pem"
}
$DataRoot = if ($env:EVEJS_DATA_ROOT) { [System.IO.Path]::GetFullPath($env:EVEJS_DATA_ROOT) } else { Join-Path $RepoRoot "_local" }
Set-CertificatePaths -CertDir (Join-Path $DataRoot "certs")

$GameStoreRoot = Join-Path $RepoRoot "_local\gameStore"
$GameStoreManifest = Join-Path $GameStoreRoot "manifest.json"
$GameStoreDatabase = Join-Path $GameStoreRoot "gamestore.sqlite"
$MoonCompositionPack = Join-Path $GameStoreRoot "moon-compositions.json"

$NativeMarketDatabase = Join-Path $RepoRoot "externalservices\market-server\data\generated\market.sqlite"

# Must match LOCAL_TLS_DNS_ALT_NAMES in
# server\src\_secondary\express\localTlsCertificate.js and $gatewayDnsNames in
# tools\ClientSETUP\scripts\Install-EvEJSCerts.ps1.
$GatewayDnsNames = @(
  "app.launchdarkly.com",
  "clientstream.launchdarkly.com",
  "clientsdk.launchdarkly.com",
  "dev-public-gateway.evetech.net",
  "events.launchdarkly.com",
  "mobile.launchdarkly.com",
  "public-gateway.evetech.net",
  "sdk.launchdarkly.com",
  "sentry.io",
  "stream.launchdarkly.com",
  "localhost"
)
$GatewayIpNames = @("127.0.0.1")

# Where the Docker volume keeps persistent state (see docker\entrypoint.sh).
$DockerDataRoot = "/var/lib/evejs"

# ═══════════════════════════════════════════════════════════════════════════════
# OUTPUT
# ═══════════════════════════════════════════════════════════════════════════════
function Write-Banner {
  param([string]$Text)
  Write-Host ""
  Write-Host "  ============================================================" -ForegroundColor DarkCyan
  Write-Host "    $Text" -ForegroundColor Cyan
  Write-Host "  ============================================================" -ForegroundColor DarkCyan
  Write-Host ""
}

function Write-Info {
  param([string]$Text)
  Write-Host "  $Text" -ForegroundColor Gray
}

function Write-Detail {
  param([string]$Text)
  Write-Host "        $Text" -ForegroundColor DarkGray
}

function Write-PhaseResult {
  param(
    [string]$Label,
    [string]$Title,
    [string]$Detail,
    [string]$Color,
    [string]$Action
  )
  Write-SetupEvent -Kind 'result' -Label $Label -Title $Title -Detail $Detail -Action $Action
  Write-Host ("  {0,-8}" -f $Label) -ForegroundColor $Color -NoNewline
  Write-Host $Title -ForegroundColor White
  if ($Detail) {
    Write-Detail $Detail
  }
}

function Write-SetupEvent {
  param([string]$Kind, [string]$Label, [string]$Title, [string]$Detail, [string]$Action)
  if ($EventStream) {
    $record = @{ kind = $Kind; label = $Label; title = $Title; detail = $Detail; action = $Action }
    Write-Host ('@evejs-setup ' + ($record | ConvertTo-Json -Compress))
  }
}

# ═══════════════════════════════════════════════════════════════════════════════
# SMALL HELPERS
# ═══════════════════════════════════════════════════════════════════════════════
function Get-CommandPath {
  param([string[]]$Names)
  foreach ($name in $Names) {
    $command = Get-Command $name -ErrorAction SilentlyContinue
    if ($command) {
      return $command.Source
    }
  }
  return $null
}

function Invoke-Native {
  <#
    Run an external command and return @{ ExitCode; Output }.

    Two things this has to get right, because both have bitten this script:
      * $ErrorActionPreference is Stop for the rest of the file, which would
        turn any stderr line from a native command into a terminating error.
        npm and docker both write warnings to stderr on a successful run, so
        that has to be relaxed here.
      * The command's stdout must not leak into the caller's return value, so
        it is either captured or sent explicitly to the host.
  #>
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @(),
    [string]$WorkingDirectory,
    [switch]$ShowOutput
  )

  $ErrorActionPreference = "Continue"
  $previousLocation = Get-Location
  if ($WorkingDirectory) {
    Set-Location -LiteralPath $WorkingDirectory
  }
  try {
    # "$_" flattens the merged stderr records to plain strings. Without it a
    # routine npm or docker warning is rendered as a red PowerShell error block
    # complete with a stack trace, which reads as a crash to anyone following
    # the setup for the first time.
    if ($ShowOutput) {
      & $FilePath @Arguments 2>&1 | ForEach-Object { "$_" } | Out-Host
      return @{ ExitCode = $LASTEXITCODE; Output = "" }
    }
    $captured = @(& $FilePath @Arguments 2>&1)
    return @{
      ExitCode = $LASTEXITCODE
      Output = ($captured -join [Environment]::NewLine)
      Stdout = (($captured | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] }) -join [Environment]::NewLine)
    }
  } catch {
    return @{ ExitCode = 1; Output = "$($_.Exception.Message)" }
  } finally {
    Set-Location -LiteralPath $previousLocation
  }
}

function Invoke-Tool {
  # Run a command, show its output, return the exit code.
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @(),
    [string]$WorkingDirectory
  )
  $result = Invoke-Native -FilePath $FilePath -Arguments $Arguments -WorkingDirectory $WorkingDirectory -ShowOutput
  return $result.ExitCode
}

function Invoke-ToolQuiet {
  # Run a command silently, return the exit code. For probes.
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @(),
    [string]$WorkingDirectory
  )
  $result = Invoke-Native -FilePath $FilePath -Arguments $Arguments -WorkingDirectory $WorkingDirectory
  return $result.ExitCode
}

function Read-Choice {
  param(
    [string]$Question,
    [string[]]$Options,
    [int]$DefaultIndex = 0
  )

  if ($NonInteractive) {
    return $DefaultIndex
  }

  Write-Host ""
  Write-Host "  $Question" -ForegroundColor Yellow
  for ($index = 0; $index -lt $Options.Count; $index++) {
    $marker = " "
    if ($index -eq $DefaultIndex) {
      $marker = "*"
    }
    Write-Host ("    [{0}]{1} {2}" -f ($index + 1), $marker, $Options[$index])
  }
  Write-Host ""
  $answer = Read-Host "  Choose [1-$($Options.Count)]"
  if (-not $answer) {
    return $DefaultIndex
  }
  $parsed = 0
  if ([int]::TryParse($answer, [ref]$parsed) -and $parsed -ge 1 -and $parsed -le $Options.Count) {
    return ($parsed - 1)
  }
  return $DefaultIndex
}

function Read-YesNo {
  param(
    [string]$Question,
    [bool]$DefaultYes = $true
  )

  if ($NonInteractive) {
    return $DefaultYes
  }

  $suffix = "[y/N]"
  if ($DefaultYes) {
    $suffix = "[Y/n]"
  }
  Write-Host ""
  $answer = Read-Host "  $Question $suffix"
  if (-not $answer) {
    return $DefaultYes
  }
  return ($answer -match '^(y|yes)$')
}

function Get-MarketSeedChoice {
  if ($MarketSeed) { return [int]$MarketSeed.Substring(1) - 1 }
  return Read-Choice -Question 'Which market do you want?' -DefaultIndex 0 -Options @(
    'v1 Synthetic starter (Jita + New Caldari)',
    'v2 Tranquility snapshot (Jita and NPC stock)',
    'v3 Cost-priced Jita hub and NPC stock',
    'v4 Iron Man (NPC stock and buybacks)'
  )
}

function Get-LauncherConfigValue {
  <#
    Read one `set "NAME=value"` entry out of EvEJSConfig.bat and expand the
    %EVEJS_REPO_ROOT% placeholder. Parsing beats running the batch file: this
    has to work when the config does not exist yet.
  #>
  param([string]$Name)

  if (-not (Test-Path $LauncherConfig)) {
    return $null
  }

  foreach ($line in Get-Content -LiteralPath $LauncherConfig) {
    if ($line -match ('^\s*set\s+"' + [regex]::Escape($Name) + '=(.*)"\s*$')) {
      $value = $Matches[1]
      $value = $value.Replace('%EVEJS_REPO_ROOT%', $RepoRoot)
      if (-not $value) {
        return $null
      }
      return $value
    }
  }
  return $null
}

function Get-ConfiguredClientPath {
  $configured = Get-LauncherConfigValue -Name "EVEJS_CLIENT_PATH"
  if ($configured -and (Test-Path -LiteralPath $configured)) {
    return (Resolve-Path -LiteralPath $configured).Path
  }
  return $null
}

function Get-ClientPath {
  if ($script:PreparedClientPath) { return $script:PreparedClientPath }
  return Get-ConfiguredClientPath
}

function Get-DatabaseClientPath {
  if ($env:EVEJS_DATABASE_CLIENT_ROOT) { return $env:EVEJS_DATABASE_CLIENT_ROOT }
  if ($ClientPathSpecified) { return Resolve-EvEJSClientCopy -Path $ClientPath }
  return Get-ClientPath
}

function Test-NativeStaticDataCurrent {
  if (-not (Test-Path -LiteralPath $GameStoreManifest -PathType Leaf)) { return $false }
  $node = Get-CommandPath -Names @("node.exe", "node")
  if (-not $node) { return $false }
  $refresh = Join-Path $RepoRoot "tools\Maintenance\refresh-static-data.js"
  return ((Invoke-ToolQuiet -FilePath $node -Arguments @($refresh, "--store-root", $GameStoreRoot, "--check") -WorkingDirectory $RepoRoot) -eq 0)
}

function Get-EvEJSNpmLockHash {
  param([string]$Directory)
  $lock = Join-Path $Directory 'package-lock.json'
  if (Test-Path -LiteralPath $lock) { return (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash }
}

function Test-EvEJSNpmInstallCurrent {
  param([string]$Directory)
  $hash = Get-EvEJSNpmLockHash $Directory
  if (-not $hash) { return $true }
  $stamp = Join-Path $Directory 'node_modules\.evejs-setup-lock'
  return (Test-Path -LiteralPath $stamp -PathType Leaf) -and (Get-Content -LiteralPath $stamp -Raw).Trim() -eq $hash
}

function Save-EvEJSNpmInstall {
  param([string]$Directory)
  $hash = Get-EvEJSNpmLockHash $Directory
  if ($hash) { Set-Content -LiteralPath (Join-Path $Directory 'node_modules\.evejs-setup-lock') -Value $hash -Encoding ASCII }
}

# ═══════════════════════════════════════════════════════════════════════════════
# CERTIFICATE INSPECTION
# ═══════════════════════════════════════════════════════════════════════════════
function Get-CertificateOrNull {
  param([string]$Path)
  if (-not (Test-Path $Path)) {
    return $null
  }
  try {
    return Get-PfxCertificate -FilePath $Path
  } catch {
    return $null
  }
}

function Test-IssuedByCa {
  param([string]$LeafPath)

  $leaf = Get-CertificateOrNull -Path $LeafPath
  $ca = Get-CertificateOrNull -Path $CaCertPath
  if (-not $leaf -or -not $ca) {
    return $false
  }
  if ([string]::Equals($leaf.Subject, $leaf.Issuer, [System.StringComparison]::OrdinalIgnoreCase)) {
    return $false
  }
  return [string]::Equals($leaf.Issuer, $ca.Subject, [System.StringComparison]::OrdinalIgnoreCase)
}

function Test-GatewayCertificateCurrent {
  <#
    The server rebuilds the gateway leaf on boot unless its SAN set matches
    exactly, so "current" here means the same thing it means to the server.
  #>
  $node = Get-CommandPath -Names @("node.exe", "node")
  if (-not $node) { return $false }
  $builder = Join-Path $ClientSetupScripts "build-gateway-cert.js"
  foreach ($leaf in @(
    @{ Cert = $GatewayCertPath; Key = $GatewayKeyPath; DnsOnly = $false },
    @{ Cert = $GatewayDnsCertPath; Key = $GatewayDnsKeyPath; DnsOnly = $true }
  )) {
    if (-not (Test-Path -LiteralPath $leaf.Cert) -or -not (Test-Path -LiteralPath $leaf.Key)) { return $false }
    if (-not (Test-IssuedByCa -LeafPath $leaf.Cert)) { return $false }
    $arguments = @($builder, '--check-only', '--ca-cert', $CaCertPath, '--ca-key', $CaKeyPath,
      '--out-cert', $leaf.Cert, '--out-key', $leaf.Key, '--dns', ($GatewayDnsNames -join ','))
    if ($leaf.DnsOnly) { $arguments += '--dns-only' }
    else { $arguments += @('--ip', ($GatewayIpNames -join ',')) }
    $verified = Invoke-Native -FilePath $node -Arguments $arguments
    if ($verified.ExitCode -ne 0) { return $false }
  }
  return $true
}

function Test-ConstrainedCaFiles {
  $builder = Join-Path $ClientSetupScripts "build-gateway-cert.js"
  $node = Get-CommandPath -Names @("node.exe", "node")
  if (-not $node) { return $false }
  $probe = Invoke-Native -FilePath $node -Arguments @($builder, "--check-only", "--ca-only", "--ca-cert", $CaCertPath, "--ca-key", $CaKeyPath)
  return ($probe.ExitCode -eq 0)
}

function Get-OfflineClientStatus {
  $clientPath = Get-ClientPath
  if (-not $clientPath) { return @{ Ok = $false; Detail = "configure an EveJS client copy first" } }
  $identity = Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $FirewallPs1, "-ClientPath", $clientPath, "-Mode", "Plan")
  if ($identity.ExitCode -ne 0) { return @{ Ok = $false; Detail = $identity.Output.Trim() } }
  $resourceScript = Join-Path $ClientSetupScripts "Test-EvEJSResources.ps1"
  $resources = Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $resourceScript, "-ClientPath", $clientPath)
  if ($resources.ExitCode -ne 0) { return @{ Ok = $false; Detail = $resources.Output.Trim() } }
  $patchTool = Join-Path $ClientSetupScripts "Set-EvEJSClientNetworkPatches.ps1"
  try {
    if ((Get-EvEJSBluePatchState -Path $clientPath) -ne 'already_patched') {
      return @{ Ok = $false; Detail = 'The selected client needs its blue.dll patch' }
    }
  } catch {
    return @{ Ok = $false; Detail = $_.Exception.Message }
  }
  $patches = Invoke-Native -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $patchTool, '-Mode', 'Check', '-ClientPath', $clientPath)
  if ($patches.ExitCode -ne 0) { return @{ Ok = $false; Detail = $patches.Output.Trim() } }
  $certs = Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $InstallCertsPs1, "-CheckOnly", "-ClientPath", $clientPath)
  return @{ Ok = ($certs.ExitCode -eq 0); Detail = $certs.Output.Trim() }
}

function Repair-EvEJSClientTrust {
  param([string]$Path)
  $patchTool = Join-Path $ClientSetupScripts 'Set-EvEJSClientNetworkPatches.ps1'
  $patched = Invoke-Tool -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $patchTool, '-Mode', 'Apply', '-ClientPath', $Path)
  if ($patched -ne 0) { return $false }
  $certs = Invoke-Tool -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $InstallCertsPs1, '-ClientPath', $Path)
  return ($certs -eq 0)
}

# ═════════════════════════════════════════════════════════════════════════════
# DOCKER HELPERS
# ═══════════════════════════════════════════════════════════════════════════════
function Get-DockerPath {
  return Get-CommandPath -Names @("docker.exe", "docker")
}

function Invoke-Compose {
  param(
    [string[]]$Arguments,
    [switch]$Quiet
  )
  $docker = Get-DockerPath
  if (-not $docker) {
    return 1
  }
  $composeArguments = @("compose") + $Arguments
  if ($Quiet) {
    return (Invoke-ToolQuiet -FilePath $docker -Arguments $composeArguments -WorkingDirectory $RepoRoot)
  }
  return (Invoke-Tool -FilePath $docker -Arguments $composeArguments -WorkingDirectory $RepoRoot)
}

function Build-EvEJSSetupImage {
  if ($script:DockerImageBuilt) { return $true }
  if ((Invoke-Compose -Arguments @('build', 'init')) -ne 0) { return $false }
  $script:DockerImageBuilt = $true
  $script:DockerNeedsReconcile = $true
  return $true
}

function Test-DockerLinuxEngine {
  $docker = Get-DockerPath
  if (-not $docker) {
    return $false
  }
  $result = Invoke-Native -FilePath $docker -Arguments @("info", "--format", "{{.OSType}}")
  return ($result.ExitCode -eq 0 -and $result.Output.Trim() -eq "linux")
}

function Test-DockerImageExists {
  $docker = Get-DockerPath
  if (-not $docker) {
    return $false
  }
  # Compose overrides can change the image tag. Check the image actually built
  # for init, rather than accepting an unrelated image with the default tag.
  $resolved = Invoke-Native -FilePath $docker -Arguments @("compose", "config", "--images", "init") -WorkingDirectory $RepoRoot
  if ($resolved.ExitCode -ne 0 -or -not $resolved.Output.Trim()) { return $false }
  return ((Invoke-ToolQuiet -FilePath $docker -Arguments @("image", "inspect", $resolved.Output.Trim())) -eq 0)
}

function Test-ComposeServerEnabled {
  $docker = Get-DockerPath
  if (-not $docker) { return $false }
  $result = Invoke-Native -FilePath $docker -Arguments @("compose", "config", "--services") -WorkingDirectory $RepoRoot
  if ($result.ExitCode -ne 0) { return $false }
  return (@($result.Output -split "`r?`n" | ForEach-Object { $_.Trim() }) -contains "server")
}

function Test-DockerCa {
  # Use the same certificate validation and mounted paths as the containerized
  # server. Docker-only installations do not need a host Node.js installation.
  if ($Status) {
    return ((Test-Path -LiteralPath $CaCertPath -PathType Leaf) -and (Test-Path -LiteralPath $CaKeyPath -PathType Leaf))
  }
  $program = "const c=require('/app/server/src/_secondary/express/localTlsCertificate'),f=require('fs');try{process.exit(c.certificateAuthorityPemPairIsValid(f.readFileSync(c.CA_CERT_PATH,'utf8'),f.readFileSync(c.CA_KEY_PATH,'utf8'))?0:1)}catch(e){process.exit(1)}"
  return ((Invoke-Compose -Quiet -Arguments @("run", "--rm", "--no-deps", "--entrypoint", "node", "server", "-e", $program)) -eq 0)
}

function Test-DockerVolumeFile {
  <#
    Probe for a file inside the persistent evejs-data volume by running a
    throwaway shell in the project image.
  #>
  param([string]$RelativePath)

  if ($Status) {
    if ((Get-ComposeServiceHealth -Service 'market') -notin @('healthy', 'running', 'starting')) { return $false }
    return ((Invoke-Compose -Quiet -Arguments @('exec', '-T', 'market', 'test', '-s', "$DockerDataRoot/$RelativePath")) -eq 0)
  }
  if (-not (Test-DockerImageExists)) {
    return $false
  }
  $target = "$DockerDataRoot/$RelativePath"
  $result = Invoke-Native -FilePath (Get-DockerPath) -WorkingDirectory $RepoRoot -Arguments @(
    'compose', 'run', '--rm', '--no-deps', '--entrypoint', 'sh', 'init', '-c', "test -s '$target' || exit 3"
  )
  if ($result.ExitCode -eq 3) { return $false }
  if ($result.ExitCode -ne 0) { throw "Could not check $RelativePath in the Docker data volume: $($result.Output)" }
  return $true
}

function Get-ComposeServiceHealth {
  param([string]$Service)

  $docker = Get-DockerPath
  if (-not $docker) {
    return "missing"
  }

  $ids = Invoke-Native -FilePath $docker -Arguments @("compose", "ps", "--all", "--quiet", $Service) -WorkingDirectory $RepoRoot
  if ($ids.ExitCode -ne 0) {
    return "missing"
  }
  $containerId = ($ids.Output -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
  if (-not $containerId) {
    return "missing"
  }

  $health = Invoke-Native -FilePath $docker -Arguments @(
    "inspect",
    "--format", "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}",
    $containerId.Trim()
  )
  if ($health.ExitCode -ne 0) {
    return "missing"
  }
  return $health.Output.Trim()
}

function Test-ComposeStackHealthy {
  $market = Get-ComposeServiceHealth -Service "market"
  $server = Get-ComposeServiceHealth -Service "server"
  return ($market -eq "healthy" -and $server -eq "healthy")
}

function Wait-ComposeStackHealthy {
  param([int]$TimeoutSeconds = 600)

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $lastReport = ""
  while ((Get-Date) -lt $deadline) {
    $market = Get-ComposeServiceHealth -Service "market"
    $server = Get-ComposeServiceHealth -Service "server"

    if ($market -eq "healthy" -and $server -eq "healthy") {
      return $true
    }
    $report = "market=$market server=$server"
    if ($report -ne $lastReport) {
      Write-Detail "waiting: $report"
      $lastReport = $report
    }
    if ($market -in @("unhealthy", "exited", "dead") -or $server -in @("unhealthy", "exited", "dead", "missing")) {
      Write-Info "A backend container stopped or failed its health check."
      return $false
    }
    Start-Sleep -Seconds 5
  }
  return $false
}

# ═══════════════════════════════════════════════════════════════════════════════
# PHASE DEFINITIONS
#
# Every phase answers two questions with no stored state: is this already done
# (Check), and how do I do it (Fix). Deriving status from the filesystem is what
# makes the script safe to re-run and safe to interrupt.
# ═══════════════════════════════════════════════════════════════════════════════
function New-Phase {
  param(
    [string]$Id,
    [string]$Title,
    [string[]]$Modes,
    [scriptblock]$Check,
    [scriptblock]$Fix,
    [switch]$Optional,
    # How long the Fix can take, shown while it runs ("up to 15 minutes").
    [string]$Estimate
  )
  return [pscustomobject]@{
    Id = $Id
    Title = $Title
    Modes = $Modes
    Check = $Check
    Fix = $Fix
    Optional = [bool]$Optional
    Estimate = $Estimate
  }
}

function Get-AllPhases {
  $phases = @()

  # ── Node.js ────────────────────────────────────────────────────────────────
  $phases += New-Phase -Id "node" -Title "Node.js runtime" -Modes @("native", "docker") -Check {
    return Get-EvEJSNodeStatus
  } -Fix {
    Write-Host ""
    Write-Host "  Node.js LTS is required and cannot be installed automatically." -ForegroundColor Yellow
    Write-Host "  Install it from https://nodejs.org, close this window, and run" -ForegroundColor Yellow
    Write-Host "  SetupEveJS.bat again." -ForegroundColor Yellow
    Write-Host ""
    return $false
  }

  # ── Setup-tool packages ────────────────────────────────────────────────────
  $phases += New-Phase -Id "root-deps" -Title "Setup packages (certificate tooling)" -Modes @("native", "docker") -Check {
    $node = Get-CommandPath -Names @("node.exe", "node")
    if (-not $node) {
      return @{ Ok = $false; Detail = "Node.js is not available yet" }
    }
    $exit = Invoke-ToolQuiet -FilePath $node -Arguments @("-e", "require('node-forge')") -WorkingDirectory $RepoRoot
    if ($exit -eq 0 -and (Test-EvEJSNpmInstallCurrent $RepoRoot)) {
      return @{ Ok = $true; Detail = "Setup packages match the lockfile" }
    }
    return @{ Ok = $false; Detail = "Setup packages are missing or the lockfile changed" }
  } -Fix {
    $npm = Get-CommandPath -Names @("npm.cmd", "npm")
    if (-not $npm) {
      Write-Info "npm was not found on PATH."
      return $false
    }
    $arguments = @("install", "--no-audit", "--no-fund")
    if (Test-Path (Join-Path $RepoRoot "package-lock.json")) {
      $arguments = @("ci", "--no-audit", "--no-fund")
    }
    Write-Info "Running npm $($arguments[0]) in the project root ..."
    $exit = Invoke-Tool -FilePath $npm -Arguments $arguments -WorkingDirectory $RepoRoot
    if ($exit -eq 0) { Save-EvEJSNpmInstall $RepoRoot }
    return ($exit -eq 0)
  }

  # ── Certificates (server side only -- no EVE client needed) ────────────────
  $phases += New-Phase -Id "certs" -Title "Local TLS certificates" -Modes @("native") -Check {
    if (-not (Test-ConstrainedCaFiles)) {
      return @{ Ok = $false; Detail = "CA rotation required: missing, expired or unconstrained per-install CA" }
    }
    if (-not (Test-Path $CaCertPath) -or -not (Test-Path $CaKeyPath)) {
      return @{ Ok = $false; Detail = "the local certificate authority has not been created yet" }
    }
    if (-not (Test-Path $XmppCertPath) -or -not (Test-Path $XmppKeyPath) -or -not (Test-IssuedByCa -LeafPath $XmppCertPath)) {
      return @{ Ok = $false; Detail = "the chat (XMPP) certificate is missing or was not signed by the local CA" }
    }
    if (-not (Test-GatewayCertificateCurrent)) {
      return @{ Ok = $false; Detail = "the loopback or DNS gateway certificate is missing or out of date" }
    }
    $ca = Get-CertificateOrNull -Path $CaCertPath
    return @{ Ok = $true; Detail = "CA $($ca.Thumbprint)" }
  } -Fix {
    if (-not (Test-Path $InstallCertsPs1)) {
      Write-Info "Install-EvEJSCerts.ps1 is missing from this copy."
      return $false
    }
    # Generate the server-side material only. Trusting the CA in Windows and in
    # the client's bundles belongs to the client phase, which runs later and
    # needs these files to already exist -- that ordering is the whole point.
    try {
      & $InstallCertsPs1 -RotateCa -ServerFilesOnly | Out-Host
      return $true
    } catch {
      Write-Info "Certificate generation failed: $($_.Exception.Message)"
      return $false
    }
  }

  # ── Server packages ────────────────────────────────────────────────────────
  $phases += New-Phase -Id "server-deps" -Title "Server packages" -Modes @("native") -Check {
    $node = Get-CommandPath -Names @('node.exe')
    $directory = Join-Path $RepoRoot 'server'
    $probe = "require('express'); require('./src/utils/checkSqliteVersions')"
    if ($node -and (Test-EvEJSNpmInstallCurrent $directory) -and
        (Invoke-ToolQuiet -FilePath $node -Arguments @('-e', $probe) -WorkingDirectory $directory) -eq 0) {
      return @{ Ok = $true; Detail = 'Express and SQLite load under the selected Node.js runtime' }
    }
    return @{ Ok = $false; Detail = 'Server dependencies are missing or incompatible with the selected Node.js runtime' }
  } -Fix {
    $npm = Get-CommandPath -Names @("npm.cmd", "npm")
    if (-not $npm) {
      Write-Info "npm was not found on PATH."
      return $false
    }
    Write-Info "Running npm ci in the server directory (this downloads the server packages and can take a few minutes) ..."
    $directory = Join-Path $RepoRoot 'server'
    $exit = Invoke-Tool -FilePath $npm -Arguments @("ci", "--no-audit", "--no-fund") -WorkingDirectory $directory
    if ($exit -eq 0) { Save-EvEJSNpmInstall $directory }
    return ($exit -eq 0)
  }

  # ── Game save format ───────────────────────────────────────────────────────
  # A save from before the shared game schema stops the database creator and the
  # server. Upgrade it first, as doc/UPDATING.md says: install the converted save,
  # then regenerate static tables. The helper keeps the original files unchanged
  # in a backup folder next to the save.
  $phases += New-Phase -Id "save-upgrade" -Title "Game save format" -Modes @("native") -Estimate "up to 15 minutes" -Check {
    $node = Get-CommandPath -Names @("node.exe", "node")
    if (-not $node) { return @{ Ok = $false; Detail = "Node.js is not available yet" } }
    $probe = Invoke-Native -FilePath $node -Arguments @($UpgradeSaveJs, "--check", "--store-root", $GameStoreRoot) -WorkingDirectory $RepoRoot
    $message = if ($probe.Stdout) { $probe.Stdout.Trim() } else { "$($probe.Output)".Trim() }
    if ($probe.ExitCode -eq 0) { return @{ Ok = $true; Detail = $message } }
    if ($probe.ExitCode -eq 3) { return @{ Ok = $false; Detail = $message } }
    return @{ Ok = $false; Detail = "The saved game cannot be checked: $("$($probe.Output)".Trim())" }
  } -Fix {
    $node = Get-CommandPath -Names @("node.exe", "node")
    if (-not $node) { return $false }
    $probe = Invoke-Native -FilePath $node -Arguments @($UpgradeSaveJs, "--check", "--store-root", $GameStoreRoot) -WorkingDirectory $RepoRoot
    if ($probe.ExitCode -ne 3) {
      # Not an old save, so there is nothing setup can convert. The check's
      # detail already says what startup will refuse.
      Write-Info "$("$($probe.Output)".Trim())"
      return $false
    }
    Write-Info "Upgrading the saved game. Keep the server stopped until this finishes."
    return ((Invoke-Tool -FilePath $node -Arguments @($UpgradeSaveJs, "--store-root", $GameStoreRoot) -WorkingDirectory $RepoRoot) -eq 0)
  }

  # ── Game database ──────────────────────────────────────────────────────────
  $phases += New-Phase -Id "gamedb" -Title "Game database and moon composition" -Modes @("native") -Estimate "up to 15 minutes" -Check {
    if (-not (Test-NativeStaticDataCurrent)) {
      return @{ Ok = $false; Detail = "static game data needs to be generated" }
    }
    if (-not (Test-Path -LiteralPath $GameStoreDatabase -PathType Leaf)) {
      return @{ Ok = $false; Detail = "the runtime game database has not been created yet" }
    }
    if (-not (Test-Path -LiteralPath $MoonCompositionPack -PathType Leaf)) {
      return @{ Ok = $false; Detail = "moon composition pack has not been generated yet" }
    }
    return @{ Ok = $true; Detail = "_local\gameStore" }
  } -Fix {
    if (-not (Test-NativeStaticDataCurrent)) {
      if (-not (Test-Path $CreateDatabaseBat)) {
        Write-Info "tools\DatabaseCreator\CreateDatabase.bat is missing from this copy."
        return $false
      }
      Write-Info "Building the game database. The first run downloads about 100 MB and takes a while ..."
      $databaseArguments = @("/force")
      $databaseClient = Get-DatabaseClientPath
      if ($databaseClient) {
        $databaseArguments += @("--client-root", $databaseClient)
      }
      if ((Invoke-Tool -FilePath $CreateDatabaseBat -Arguments $databaseArguments -WorkingDirectory $RepoRoot) -ne 0) {
        return $false
      }
    }
    $node = Get-CommandPath -Names @("node.exe", "node")
    if (-not $node) {
      Write-Info "Node.js is required to initialize the game database."
      return $false
    }
    $prepareStore = Join-Path $RepoRoot "server\src\gameStore\startupSharedStore.js"
    if ((Invoke-Tool -FilePath $node -Arguments @($prepareStore, $GameStoreDatabase) -WorkingDirectory $RepoRoot) -ne 0) {
      return $false
    }
    if (Test-Path -LiteralPath $MoonCompositionPack -PathType Leaf) { return $true }
    Write-Info "Generating the moon composition pack ..."
    $generator = Join-Path $RepoRoot "tools\moon-data\generate-moon-composition-pack.js"
    $previousDataDir = $env:EVEJS_GAMESTORE_DATA_DIR
    try {
      $env:EVEJS_GAMESTORE_DATA_DIR = Join-Path $GameStoreRoot "data"
      $exit = Invoke-Tool -FilePath $node -Arguments @($generator, "--if-missing", "--out", $MoonCompositionPack) -WorkingDirectory $RepoRoot
      return ($exit -eq 0)
    } finally {
      $env:EVEJS_GAMESTORE_DATA_DIR = $previousDataDir
    }
  }

  # The same upgrade inside Docker. The helper ships in the image, so an image
  # from an older release is rebuilt first; the server and market are stopped
  # so nothing writes the save while it is moved. "Backend services" restarts them.
  $phases += New-Phase -Id "save-upgrade" -Title "Game save format" -Modes @("docker") -Estimate "up to 15 minutes" -Check {
    $check = @('node', '/app/tools/Maintenance/upgrade-legacy-save.js', '--check', '--store-root', "$DockerDataRoot/gameStore")
    if ($Status) {
      if ((Get-ComposeServiceHealth -Service 'market') -notin @('healthy', 'running', 'starting')) {
        return @{ Ok = $false; Detail = 'The saved game could not be checked without a running market container' }
      }
      $probe = Invoke-Native -FilePath (Get-DockerPath) -WorkingDirectory $RepoRoot -Arguments (@('compose', 'exec', '-T', 'market') + $check)
    } else {
      if (-not (Test-DockerImageExists)) { return @{ Ok = $false; Detail = 'The saved game is checked once the Docker image is built' } }
      $probe = Invoke-Native -FilePath (Get-DockerPath) -WorkingDirectory $RepoRoot -Arguments @(
        'compose', 'run', '--rm', '--no-deps', 'maintenance', 'upgrade-save', '--check')
    }
    $message = if ($probe.Stdout) { $probe.Stdout.Trim() } else { "$($probe.Output)".Trim() }
    if ($probe.ExitCode -eq 0) { return @{ Ok = $true; Detail = $message } }
    if ($probe.ExitCode -eq 3) { return @{ Ok = $false; Detail = $message } }
    # An image from an older release has no upgrade helper yet.
    return @{ Ok = $false; Detail = 'Setup checks the saved game after it updates the Docker image' }
  } -Fix {
    Write-Info "Updating the Docker image ..."
    if (-not (Build-EvEJSSetupImage)) { return $false }
    $probe = Invoke-Native -FilePath (Get-DockerPath) -WorkingDirectory $RepoRoot -Arguments @(
      'compose', 'run', '--rm', '--no-deps', 'maintenance', 'upgrade-save', '--check')
    if ($probe.ExitCode -eq 0) { return $true }
    if ($probe.ExitCode -ne 3) {
      Write-Info "$("$($probe.Output)".Trim())"
      return $false
    }
    Write-Info "Stopping the server and market so the saved game is not in use ..."
    if ((Invoke-Compose -Arguments @("stop", "server", "market")) -ne 0) { return $false }
    Write-Info "Upgrading the saved game."
    return ((Invoke-Compose -Arguments @("run", "--rm", "--no-deps", "maintenance", "upgrade-save")) -eq 0)
  }

  $phases += New-Phase -Id "gamedb" -Title "Game database and moon composition" -Modes @("docker") -Estimate "up to 15 minutes" -Check {
    if ((Test-DockerVolumeFile -RelativePath "gameStore/manifest.json") -and
        (Test-DockerVolumeFile -RelativePath "gameStore/gamestore.sqlite") -and
        (Test-DockerVolumeFile -RelativePath "gameStore/moon-compositions.json")) {
      $check = @('node', '/app/tools/Maintenance/refresh-static-data.js', '--check')
      $command = if ($Status) { @('exec', '-T', 'market') + $check } else {
        @('run', '--rm', '--no-deps', '--entrypoint', 'node', 'init') + $check[1..2]
      }
      if ((Invoke-Compose -Quiet -Arguments $command) -eq 0) {
        return @{ Ok = $true; Detail = "evejs-data volume" }
      }
    }
    if ($Status) { return @{ Ok = $false; Detail = 'Data file could not be verified through a running market container' } }
    return @{ Ok = $false; Detail = "game data in the evejs-data volume needs setup" }
  } -Fix {
    $hasStore = (Test-DockerVolumeFile -RelativePath "gameStore/manifest.json") -or
      (Test-DockerVolumeFile -RelativePath "gameStore/gamestore.sqlite")
    $needsSetup = -not $hasStore -or ((Invoke-Compose -Quiet -Arguments @(
      "run", "--rm", "--no-deps", "--entrypoint", "node", "init", "/app/tools/Maintenance/refresh-static-data.js", "--check"
    )) -ne 0)
    if ($needsSetup) {
      if (-not (Write-EvEJSClientRecordsPreflight -SelectedMode 'docker' -RequireInputs)) { return $false }
      $recordsRoot = Get-EvEJSDockerRecordsRoot
      $recipe = Get-Content -LiteralPath (Join-Path $RepoRoot 'tools\ClientSETUP\blue_patch_recipe.json') -Raw | ConvertFrom-Json
      if (-not (Test-EvEJSClientRecords -RecordsRoot $recordsRoot -Build $recipe.supportedBuild)) {
        $databaseClient = Get-DatabaseClientPath
        $arguments = @('--export-client-records', '--client-root', $databaseClient)
        $originalRecordsRoot = $env:EVEJS_CLIENT_RECORDS_ROOT
        try {
          $env:EVEJS_CLIENT_RECORDS_ROOT = $recordsRoot
          if ((Invoke-Tool -FilePath $CreateDatabaseBat -Arguments $arguments -WorkingDirectory $RepoRoot) -ne 0) { return $false }
        } finally {
          $env:EVEJS_CLIENT_RECORDS_ROOT = $originalRecordsRoot
        }
      }
      if ($hasStore) {
        if (-not (Build-EvEJSSetupImage)) { return $false }
        if ((Invoke-Compose -Arguments @('stop', 'server', 'market')) -ne 0) { return $false }
        $script:DockerNeedsReconcile = $true
        if ((Invoke-Compose -Arguments @("run", "--rm", "--no-deps", "maintenance", "refresh-static-data")) -ne 0) {
          return $false
        }
      }
    }
    Write-Info "Initializing persistent game data in the Docker volume ..."
    if (-not (Build-EvEJSSetupImage)) { return $false }
    $exit = Invoke-Compose -Arguments @("run", "--rm", "init")
    return ($exit -eq 0)
  }

  # ── Content packs ──────────────────────────────────────────────────────────
  # Runs after the game database in both modes: installing a pack builds the
  # effective dungeon authority to check for collisions, which needs the base
  # tables to exist. Optional, because most installations have no packs.
  # ── Market ─────────────────────────────────────────────────────────────────
  $phases += New-Phase -Id "market" -Title "Standalone market" -Modes @("native") -Check {
    if (Test-Path $NativeMarketDatabase) {
      return @{ Ok = $true; Detail = "market.sqlite is built" }
    }
    return @{ Ok = $false; Detail = "not built (optional -- you can log in and play without it)" }
  } -Fix {
    if ($NonInteractive -and $MarketSeed) {
      $previous = $env:EVEJS_SETUP_UNATTENDED
      try {
        $env:EVEJS_SETUP_UNATTENDED = '1'
        $launcher, $action = switch ($MarketSeed) {
          'v1' { (Join-Path $RepoRoot 'tools\market-seed\BuildMarketSeed.bat'); 'jita' }
          'v2' { $BuildMarketSeedV2Bat; 'setup' }
          'v3' {
            if ((Invoke-Tool -FilePath $BuildMarketSeedV3Bat -Arguments @('snapshot') -WorkingDirectory $RepoRoot) -ne 0) {
              return $false
            }
            $BuildMarketSeedV3Bat; 'setup'
          }
          'v4' { $BuildMarketSeedV4Bat; 'setup' }
        }
        return ((Invoke-Tool -FilePath $launcher -Arguments @($action) -WorkingDirectory $RepoRoot) -eq 0)
      } finally {
        $env:EVEJS_SETUP_UNATTENDED = $previous
      }
    }
    if (Test-Path $InstallRustBat) {
      Write-Info "Installing the Rust toolchain ..."
      $exit = Invoke-Tool -FilePath $InstallRustBat -WorkingDirectory $RepoRoot
      if ($exit -ne 0) {
        return $false
      }
    }
    $choice = Get-MarketSeedChoice
    $seedLauncher = $BuildMarketSeedBat
    $seedLabel = "tools\market-seed\BuildMarketSeedGui.bat"
    switch ($choice) {
      1 {
        $seedLauncher = $BuildMarketSeedV2Bat
        $seedLabel = "tools\market-seederv2\BuildMarketSeedV2.bat"
      }
      2 {
        $seedLauncher = $BuildMarketSeedV3Bat
        $seedLabel = "tools\market-seederv3\BuildMarketSeedV3.bat"
      }
      3 {
        $seedLauncher = $BuildMarketSeedV4Bat
        $seedLabel = "tools\market-seederv4\BuildMarketSeedV4.bat"
      }
    }
    if (-not (Test-Path $seedLauncher)) {
      Write-Info "$seedLabel is missing from this copy."
      return $false
    }
    if ($choice -eq 1) {
      Write-Info "Opening the v2 snapshot seed builder. Choose [1] to build the latest snapshot."
    } elseif ($choice -eq 2) {
      # Only the native v3 path needs this said out loud: a v3 build never
      # downloads, and its launcher keeps the download as an explicit menu entry.
      # (The Docker rebuild caches the snapshot itself, so it says nothing there.)
      Write-Host ""
      Write-Host "  The v3 builder opens next. Its first build needs the Tranquility" -ForegroundColor Yellow
      Write-Host "  snapshot cached once, because a build never downloads:" -ForegroundColor Yellow
      Write-Host "    1. choose [C] Download the TQ snapshot and let it finish" -ForegroundColor Yellow
      Write-Host "    2. the builder closes, so open it again from" -ForegroundColor Yellow
      Write-Host "       tools\market-seederv3\BuildMarketSeedV3.bat" -ForegroundColor Yellow
      Write-Host "    3. choose [1] Build the Jita index seed" -ForegroundColor Yellow
      Write-Host "  Already have the snapshot? Just choose [1]." -ForegroundColor Yellow
      Write-Host ""
    } elseif ($choice -eq 3) {
      Write-Info "Opening the v4 Iron Man builder. Choose [1] to import only NPC stock and buybacks."
    } else {
      Write-Info "Opening the market seed builder. Choose 'Jita + New Caldari' if you are unsure."
    }
    $exit = Invoke-Tool -FilePath $seedLauncher -WorkingDirectory $RepoRoot
    return ($exit -eq 0)
  }

  $phases += New-Phase -Id "market" -Title "Market database" -Modes @("docker") -Estimate "up to 15 minutes" -Check {
    if (Test-DockerVolumeFile -RelativePath "market/market.sqlite") {
      return @{ Ok = $true; Detail = "evejs-data volume" }
    }
    if ($Status) { return @{ Ok = $false; Detail = 'Market database could not be verified through a running market container' } }
    return @{ Ok = $false; Detail = "no market database -- the server cannot start without one" }
  } -Fix {
    $choice = Get-MarketSeedChoice
    if ($choice -eq 0) {
      Write-Info "Building the v1 starter market ..."
      $exit = Invoke-Compose -Arguments @(
        "run", "--rm", "--no-deps", "market-tools", "rebuild", "v1", "--preset", "jita_new_caldari"
      )
    } elseif ($choice -eq 1) {
      Write-Info "Building the v2 snapshot market ..."
      $exit = Invoke-Compose -Arguments @(
        "run", "--rm", "--no-deps", "market-tools", "rebuild", "v2",
        "--order-filter", "market-scope-with-npc", "--market-solar-system-id", "30000142"
      )
    } elseif ($choice -eq 2) {
      # v3 takes no preset and no order filter. The rebuild caches the Tranquility
      # snapshot itself before building, so there is no separate download step here.
      Write-Info "Building the v3 cost-priced Jita market with the NPC catalog ..."
      $exit = Invoke-Compose -Arguments @(
        "run", "--rm", "--no-deps", "market-tools", "rebuild", "v3"
      )
    } else {
      Write-Info "Building the v4 Iron Man market with only authentic NPC stock and buybacks ..."
      $exit = Invoke-Compose -Arguments @(
        "run", "--rm", "--no-deps", "market-tools", "rebuild", "v4"
      )
    }
    return ($exit -eq 0)
  }

  # ── Docker-only phases ─────────────────────────────────────────────────────
  $phases += New-Phase -Id "docker" -Title "Docker engine" -Modes @("docker") -Check {
    if (-not (Get-DockerPath)) {
      return @{ Ok = $false; Detail = "the docker command is not on PATH" }
    }
    if (-not (Test-DockerLinuxEngine)) {
      return @{ Ok = $false; Detail = "Docker is not running, or is not in Linux containers mode" }
    }
    if (-not (Test-ComposeServerEnabled)) {
      return @{ Ok = $false; Detail = "Compose does not enable the game server; check compose.override.yaml and COMPOSE_PROFILES" }
    }
    return @{ Ok = $true; Detail = "Linux containers" }
  } -Fix {
    Write-Host ""
    Write-Host "  Make sure Docker Desktop is running in Linux containers mode and" -ForegroundColor Yellow
    Write-Host "  Compose enables the server service. A local override may reserve" -ForegroundColor Yellow
    Write-Host "  it for a profile: stop any native server before enabling that profile." -ForegroundColor Yellow
    Write-Host "  See doc\SETUP.md, then run SetupEveJS.bat again." -ForegroundColor Yellow
    Write-Host ""
    return $false
  }

  $phases += New-Phase -Id "image" -Title "Docker image" -Modes @("docker") -Estimate "up to 15 minutes" -Check {
    if ($script:DockerImageBuilt -or ($Status -and (Test-DockerImageExists))) {
      return @{ Ok = $true; Detail = "the Compose init image is available" }
    }
    return @{ Ok = $false; Detail = "Compose will build the image from these release files, reusing cached layers" }
  } -Fix {
    Write-Info "Building the Docker image. This compiles the Rust market and takes a while ..."
    return (Build-EvEJSSetupImage)
  }

  $phases += New-Phase -Id "up" -Title "Backend services" -Modes @("docker") -Estimate "up to 15 minutes" -Check {
    if (-not $script:DockerNeedsReconcile -and (Test-ComposeStackHealthy)) {
      return @{ Ok = $true; Detail = "market and server are healthy" }
    }
    return @{ Ok = $false; Detail = "the containers are not running or not healthy yet" }
  } -Fix {
    Write-Info "Starting the backend ..."
    $exit = Invoke-Compose -Arguments @("up", "--detach")
    if ($exit -ne 0) {
      return $false
    }
    Write-Info "Waiting for the containers to report healthy ..."
    if (Wait-ComposeStackHealthy -TimeoutSeconds 900) {
      $script:DockerNeedsReconcile = $false
      return $true
    }
    Write-Info "Backend startup failed or timed out. Recent container logs:"
    $null = Invoke-Compose -Arguments @("logs", "--tail", "40", "init", "market", "server")
    return $false
  }

  $phases += New-Phase -Id "certs" -Title "Local TLS certificates" -Modes @("docker") -Check {
    if (Test-DockerCa) {
      $detail = if ($Status) { 'CA files are present on the host. Setup validates the pair in Docker.' } else { 'constrained CA is ready in the Docker certificate mount' }
      return @{ Ok = $true; Detail = $detail }
    }
    return @{ Ok = $false; Detail = "a valid CA is not yet available to the Docker server" }
  } -Fix {
    # This also adopts legacy certificate files. It refuses an existing invalid
    # CA instead of silently rotating a CA that a client may already trust.
    Write-Info "Preparing the local CA using the Docker image ..."
    $program = "try{require('/app/server/src/_secondary/express/localTlsCertificate').ensureCertificateAuthority()}catch(e){console.error(e.message);process.exit(1)}"
    $exit = Invoke-Compose -Arguments @("run", "--rm", "--no-deps", "--entrypoint", "node", "server", "-e", $program)
    if ($exit -ne 0) { Write-Info "If CA rotation is required, run the certificate installer with -RotateCa, then retry." }
    return ($exit -eq 0)
  }

  # ── EVE client (omitted for a server-only installation) ────────────────────
  $phases += New-Phase -Id "client" -Title "EVE client setup and certificate trust" -Modes @("native", "docker") -Check {
    $clientPath = Get-ClientPath
    if (-not $clientPath -or $clientPath -ne (Get-ConfiguredClientPath)) {
      return @{ Ok = $false; Detail = 'The selected EVE client copy has not been configured' }
    }
    return Get-OfflineClientStatus
  } -Fix {
    $clientPath = Get-ClientPath
    $state = Test-EvEJSClientCopy -Path $clientPath
    $patchTool = Join-Path $RepoRoot 'tools\ClientSETUP\blue_dll_patch.ps1'
    $blue = Join-Path $clientPath 'bin64\blue.dll'
    if ($state -eq 'patchable_original') {
      $patched = Invoke-Tool -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $patchTool, '--input', $blue, '--in-place', '--backup-suffix', '.original')
      if ($patched -ne 0) { return $false }
    }
    Set-EvEJSClientIni -Path $clientPath
    if (-not (Repair-EvEJSClientTrust -Path $clientPath)) { return $false }
    $verify = Get-OfflineClientStatus
    if (-not $verify.Ok) { throw $verify.Detail }
    Save-EvEJSClientPath -Path $clientPath -ConfigFile $LauncherConfig
    return $true
  }

  $phases += New-Phase -Id "client-offline" -Title "Mandatory offline client gates" -Modes @("native", "docker") -Check {
    return Get-OfflineClientStatus
  } -Fix {
    $clientPath = Get-ClientPath
    if (-not $clientPath) { return $false }
    return (Repair-EvEJSClientTrust -Path $clientPath)
  }

  # ── Client firewall (recommended; never required) ──────────────────────────
  # The two Windows Firewall blocks for the client are offered, not demanded:
  # Setup finishes without them and Play warns and starts. The check passes no
  # launcher gate value, so it is the helper's strict test and missing blocks
  # read as not installed. Declining, a cancelled administrator prompt and a
  # Windows Firewall that is off all end as [skip], never as a failed Setup.
  # Only a client that fails the identity check stops Setup here.
  $phases += New-Phase -Id "firewall" -Title "Recommended client firewall" -Modes @("native", "docker") -Optional -Check {
    $clientPath = Get-ClientPath
    if (-not $clientPath) { return @{ Ok = $false; Detail = "recommended, not installed: configure an EveJS client copy first" } }
    $probe = Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $FirewallPs1, "-ClientPath", $clientPath, "-Mode", "Check")
    if ($probe.ExitCode -eq 0) { return @{ Ok = $true; Detail = $probe.Output.Trim() } }
    $reason = @($probe.Output -split "\r?\n" | Where-Object { $_.Trim() }) | Select-Object -First 1
    # The helper stops at a client that fails the identity check before it reads
    # any rule, so only a firewall reason can say the blocks are not installed.
    if ("$reason" -notmatch 'Firewall \w+ gate:') { return @{ Ok = $false; Detail = "recommended, not checked: $reason" } }
    return @{ Ok = $false; Detail = "recommended, not installed: $reason" }
  } -Fix {
    $clientPath = Get-ClientPath
    if (-not $clientPath) {
      Write-Info "No EveJS client copy is configured, so there is nothing to block yet. Skipped."
      return $true
    }
    # Naming the phase in -Only is the player asking for the blocks, so do not ask again.
    if (-not $InstallFirewall -and @(Expand-IdList -Values $Only) -notcontains "firewall") {
      if ($NonInteractive) {
        Write-Info "Skipped, because this run cannot ask. Add the recommended blocks later with SetupEveJS.bat -Only firewall."
        return $true
      }
      if (-not (Read-YesNo -Question "Add the two recommended Windows Firewall blocks for the EveJS client now? Windows asks for administrator approval once." -DefaultYes $true)) {
        Write-Info "Skipped. Play warns and starts without the blocks, unless you made it strict in EvEJSConfig.bat. Add them later with SetupEveJS.bat -Only firewall."
        return $true
      }
    }
    # A client that fails the identity check is not a firewall problem. Play
    # refuses it too, so Setup stops here as it does for any other failed gate.
    $identity = Invoke-Native -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $FirewallPs1, "-ClientPath", $clientPath, "-Mode", "Plan")
    if ($identity.ExitCode -ne 0) { throw "No firewall block was added. $($identity.Output.Trim())" }
    $exit = Invoke-Tool -FilePath "powershell.exe" -Arguments @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $FirewallPs1, "-ClientPath", $clientPath, "-Mode", "Install")
    if ($exit -ne 0) {
      Write-Info "The firewall blocks were not added. They are recommended, not required: Play warns and starts without them, unless you made it strict in EvEJSConfig.bat."
      Write-Info "Try again any time with SetupEveJS.bat -Only firewall."
    }
    return $true
  }

  return $phases
}

# The run order per mode. This is the actual dependency chain and the reason
# this script exists, so it is declared here rather than being implied by the
# order the phases happen to be defined in: certificates must exist before the
# client wizard can trust them, and the packages must exist before certificates
# can be generated at all.
$PhaseOrder = @{
  native = @("node", "root-deps", "server-deps", "save-upgrade", "gamedb","certs", "market", "client", "client-offline", "firewall")
  docker = @("docker", "node", "root-deps", "image", "save-upgrade", "gamedb","market", "certs", "up", "client", "client-offline", "firewall")
}

function Expand-IdList {
  # SetupEveJS.bat forwards arguments to powershell -File, which parses them
  # literally -- so "-Only root-deps,certs" arrives as one string rather than
  # two. Split on commas so both forms work.
  param([string[]]$Values)

  if (-not $Values) {
    return @()
  }
  return @($Values |
    ForEach-Object { $_ -split "," } |
    ForEach-Object { $_.Trim() } |
    Where-Object { $_ })
}

function Get-PhasesForMode {
  param([string]$SelectedMode)

  $onlyIds = Expand-IdList -Values $Only
  $skipIds = Expand-IdList -Values $Skip
  $order = $PhaseOrder[$SelectedMode]
  $phases = @(Get-AllPhases |
    Where-Object { $_.Modes -contains $SelectedMode } |
    Sort-Object { [array]::IndexOf($order, $_.Id) })

  foreach ($phase in $phases) {
    if ([array]::IndexOf($order, $phase.Id) -lt 0) {
      throw "Phase '$($phase.Id)' is not listed in the $SelectedMode run order."
    }
  }

  if ($SkipMarket) {
    $phases = @($phases | Where-Object { $_.Id -ne "market" -or $SelectedMode -eq "docker" })
  }
  if ($SkipClient) {
    $phases = @($phases | Where-Object { $_.Id -notin @("client", "client-offline", "firewall") })
    if ($SelectedMode -eq "docker") {
      $phases = @($phases | Where-Object { $_.Id -notin @("node", "root-deps") })
    }
  }
  if ($onlyIds.Count -gt 0) {
    $unknown = @($onlyIds | Where-Object { $order -notcontains $_ })
    if ($unknown.Count -gt 0) {
      throw "Unknown phase id: $($unknown -join ', '). Valid ids for $SelectedMode mode: $($order -join ', ')."
    }
    $phases = @($phases | Where-Object { $onlyIds -contains $_.Id })
  }
  if ($skipIds.Count -gt 0) {
    $unknown = @($skipIds | Where-Object { $order -notcontains $_ })
    if ($unknown.Count) { throw "Unknown phase id: $($unknown -join ', '). Valid ids for $SelectedMode mode: $($order -join ', ')." }
    if ($skipIds -contains "client-offline" -and -not $SkipClient) {
      throw "The offline client phase is mandatory. Use -SkipClient only for a server-only host."
    }
    $phases = @($phases | Where-Object { $skipIds -notcontains $_.Id })
  }
  return $phases
}

# ═══════════════════════════════════════════════════════════════════════════════
# RUNNER
# ═══════════════════════════════════════════════════════════════════════════════
function Invoke-Phase {
  param([pscustomobject]$Phase)

  Write-SetupEvent -Kind 'phase' -Title $Phase.Title
  $result = & $Phase.Check
  if ($result.Ok) {
    Write-PhaseResult -Label "[ok]" -Title $Phase.Title -Detail $result.Detail -Color Green
    return "ok"
  }

  if ($Status) {
    Write-PhaseResult -Label "[todo]" -Title $Phase.Title -Detail $result.Detail -Color Yellow
    return "todo"
  }

  Write-PhaseResult -Label "[work]" -Title $Phase.Title -Detail $result.Detail -Color Yellow
  if ($Phase.Estimate) {
    # The setup window shows this beside the step with the elapsed time.
    $estimate = "This can take $($Phase.Estimate). Keep this window open."
    Write-SetupEvent -Kind 'phase' -Title $Phase.Title -Detail $estimate
    Write-Info $estimate
  }

  $fixed = & $Phase.Fix
  if (-not $fixed) {
    Write-PhaseResult -Label "[FAIL]" -Title $Phase.Title -Detail "could not complete this step" -Color Red
    return "fail"
  }

  $verify = & $Phase.Check
  if ($verify.Ok) {
    Write-PhaseResult -Label "[done]" -Title $Phase.Title -Detail $verify.Detail -Color Green
    return "done"
  }

  if ($Phase.Optional) {
    Write-PhaseResult -Label "[skip]" -Title $Phase.Title -Detail $verify.Detail -Color DarkYellow
    return "skip"
  }

  Write-PhaseResult -Label "[FAIL]" -Title $Phase.Title -Detail $verify.Detail -Color Red
  return "fail"
}

function Resolve-Mode {
  if ($Mode -ne "auto") {
    return $Mode
  }
  if ($script:SetupState) { return $script:SetupState.mode }

  $dockerReady = (Get-DockerPath) -and (Test-DockerLinuxEngine)
  $nodeReady = (Get-EvEJSNodeStatus).Ok

  if ($NonInteractive) {
    if ($dockerReady) {
      return "docker"
    }
    return "native"
  }

  $options = @(
    "Docker  -  recommended; the backend runs in containers",
    "Native  -  run the server directly on Windows with Node.js"
  )
  $defaultIndex = 0
  if (-not $dockerReady -and $nodeReady) {
    $defaultIndex = 1
  }

  Write-Host "  Docker available : " -NoNewline
  if ($dockerReady) {
    Write-Host "yes" -ForegroundColor Green
  } else {
    Write-Host "no" -ForegroundColor DarkGray
  }
  Write-Host "  Node.js available: " -NoNewline
  if ($nodeReady) {
    Write-Host "yes" -ForegroundColor Green
  } else {
    Write-Host "no" -ForegroundColor DarkGray
  }

  $choice = Read-Choice -Question "How do you want to run the EvEJS backend?" -Options $options -DefaultIndex $defaultIndex
  if ($choice -eq 0) {
    return "docker"
  }
  return "native"
}

function Write-NextSteps {
  param([string]$SelectedMode, [bool]$ClientReady)

  Write-Host ""
  Write-Host "  What to do next" -ForegroundColor Cyan
  Write-Host "  ---------------" -ForegroundColor DarkCyan

  if ($SelectedMode -eq "docker") {
    Write-Info "The Docker backend is healthy. Start it again with: docker compose up --detach"
    Write-Info "Stop it with:  docker compose down"
  } else {
    if (Test-Path -LiteralPath $NativeMarketDatabase) { Write-Info 'Start the standalone market: StartMarketServer.bat' }
    Write-Info 'Start the server: StartServer.bat'
  }

  if ($ClientReady) {
    if ($SelectedMode -eq 'docker') { Write-Info 'Launch the game: Play.bat' }
    else { Write-Info 'Choose 2 (Server + Play) to launch the client with the server.' }
  } else {
    Write-Info 'Backend-only setup complete. To add a client, rerun setup with -ClientPath.'
  }
  Write-Host ""
  Write-Info "Re-run SetupEveJS.bat any time. It only redoes what is missing."
  Write-Info "See what is done without changing anything:  SetupEveJS.bat -Status"
  Write-Host ""
}

function Main {
  Write-Banner "EvEJS Setup"
  Write-Info "Project: $RepoRoot"
  Write-Host ""

  $selectedMode = Resolve-Mode
  if ($script:SetupState -and $script:SetupState.pendingVersion) {
    if ($script:SetupState.mode -ne $selectedMode) { throw "Resume setup using the $($script:SetupState.mode) backend selected for this update." }
    $version = Get-Content -LiteralPath (Join-Path $RepoRoot 'config\version.json') -Raw | ConvertFrom-Json
    if ($version.evejsVersion -ne $script:SetupState.pendingVersion) {
      throw 'The files do not match the pending update. Review the backup and manual recovery instructions in doc\UPDATING.md.'
    }
  }
  Write-Host ""
  Write-Info "Mode: $selectedMode"
  if ($Status) {
    Write-Info "Status only -- nothing will be changed."
  }
  Write-Host ""

  if ($Preflight -and $Status) { throw 'Choose either -Preflight or -Status.' }
  if ($ClientPath -and $SkipClient) { throw 'Choose either -ClientPath or -SkipClient.' }
  if ($SkipMarket -and $selectedMode -eq 'docker') { throw '-SkipMarket applies to native setup. The Docker stack needs its market service.' }
  if ($MarketSeed -and $SkipMarket) { throw 'Choose either -MarketSeed or -SkipMarket.' }
  $phases = Get-PhasesForMode -SelectedMode $selectedMode
  if ($phases.Count -eq 0) {
    Write-Info "No phases matched the requested filters."
    return 0
  }

  if ($selectedMode -eq 'native' -and -not ($Status -or $Preflight -or $MarketSeed) -and 'market' -in $phases.Id -and
      -not (Test-Path -LiteralPath $NativeMarketDatabase)) {
    if (-not (Read-YesNo -Question 'Install the optional standalone market? It may download Rust and Microsoft C++ Build Tools.' -DefaultYes $false)) {
      $phases = @($phases | Where-Object Id -ne 'market')
      if (-not $phases.Count) { return 0 }
    }
  }
  if (-not $Status) {
    if (-not (Write-EvEJSSetupPreflight -SelectedMode $selectedMode -Phases $phases)) {
      Write-Info 'Setup stopped before making changes. Fix the prerequisites above and retry.'
      return 1
    }
    if ($Preflight) { return 0 }
  } else {
    if ($selectedMode -eq 'docker') {
      $script:DockerDeployment = Get-EvEJSDockerDeployment -Docker (Get-DockerPath) -Root $RepoRoot -CheckTools
    }
    if ($ClientPath) { $script:PreparedClientPath = Resolve-EvEJSClientCopy -Path $ClientPath }
  }

  $failed = $false
  foreach ($phase in $phases) {
    if ($CancelFile -and (Test-Path -LiteralPath $CancelFile)) {
      Write-Info 'Setup stopped between steps. Run setup again to continue.'
      return 2
    }
    $outcome = Invoke-Phase -Phase $phase
    if ($outcome -eq "fail") {
      if (-not $phase.Optional) {
        $failed = $true
        break
      }
    }
  }

  Write-Host ""
  if ($failed) {
    Write-Host "  ============================================================" -ForegroundColor Red
    Write-Host "    Setup stopped. Fix the step above, then run this again." -ForegroundColor Red
    Write-Host "  ============================================================" -ForegroundColor Red
    Write-Host ""
    return 1
  }

  if ($Status) {
    Write-Host "  Status check complete." -ForegroundColor Cyan
    Write-Host ""
    return 0
  }

  if ((Expand-IdList -Values $Only).Count -gt 0 -or (Expand-IdList -Values $Skip).Count -gt 0) {
    Write-Host "  Selected setup steps completed." -ForegroundColor Green
    Write-Host ""
    return 0
  }

  Write-Host "  ============================================================" -ForegroundColor Green
  Write-Host "    Setup complete." -ForegroundColor Green
  Write-Host "  ============================================================" -ForegroundColor Green

  $clientPhase = @(Get-AllPhases | Where-Object { $_.Id -eq "client" })[0]
  $clientReady = $false
  if (-not $SkipClient) {
    $finalClientStatus = & $clientPhase.Check
    if (-not $finalClientStatus.Ok) { throw $finalClientStatus.Detail }
    $clientReady = $true
  }
  $client = if ($clientReady) { Get-ClientPath }
  $seed = if ($SkipMarket) { 'none' }
    elseif ($MarketSeed) { $MarketSeed }
    elseif ($script:SetupState -and $script:SetupState.mode -eq $selectedMode) { $script:SetupState.marketSeed }
  $backup = if ($script:SetupState) { $script:SetupState.backup }
  Save-EvEJSSetupState -Root $RepoRoot -Mode $selectedMode -ClientPath $client -MarketSeed $seed -Firewall ($InstallFirewall.IsPresent) -Backup $backup
  Write-NextSteps -SelectedMode $selectedMode -ClientReady $clientReady
  return 0
}

$setupLock = $null
try {
  if (-not ($Status -or $Preflight)) { $setupLock = Enter-EvEJSSetupLock -Root $RepoRoot }
  $script:SetupState = Get-EvEJSSetupState -Root $RepoRoot
  if ($script:SetupState -and $script:SetupState.pendingVersion) {
    if (-not ($ClientPathSpecified -or $SkipClient)) {
      if ($script:SetupState.clientPath) {
        $ClientPath = $script:SetupState.clientPath
        $ClientPathSpecified = $true
      } else { $SkipClient = $true }
    }
    if (-not $PSBoundParameters.ContainsKey('InstallFirewall')) { $InstallFirewall = $script:SetupState.firewall }
    if (-not ($SkipMarket -or $MarketSeed) -and $script:SetupState.marketSeed -in @('v1', 'v2', 'v3', 'v4')) {
      $MarketSeed = $script:SetupState.marketSeed
    }
  }
  exit (Main)
} catch {
  # Anything that escapes a phase lands here. Print it as a sentence rather than
  # a wall of red PowerShell exception formatting.
  Write-Host ""
  Write-Host "  ============================================================" -ForegroundColor Red
  Write-Host "    Setup could not continue." -ForegroundColor Red
  Write-Host "  ============================================================" -ForegroundColor Red
  Write-Host ""
  Write-SetupEvent -Kind 'result' -Label '[FAIL]' -Title 'Setup stopped' -Detail $_.Exception.Message
  Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
  Write-Host ""
  exit 1
} finally {
  if ($setupLock) { $setupLock.Dispose() }
}
