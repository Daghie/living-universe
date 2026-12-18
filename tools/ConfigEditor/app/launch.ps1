# EvEJS Config Editor launcher.
#
# 1. Makes sure Node.js is available (and offers to install it if not).
# 2. Reuses an editor that is already running, or starts the app server.
# 3. Opens the editor in its own window (WebView2, built into Windows), falling
#    back to an Edge/Chrome app window, then the default browser.
#
# Every problem ends in a plain-language dialog, never a console error.

param(
  [switch]$NoWindow
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName PresentationFramework

$AppRoot = $PSScriptRoot
$RepoRoot = (Resolve-Path (Join-Path $AppRoot "..\..\..")).Path
$StateDir = Join-Path $RepoRoot "_local\config-editor"
$InstanceFile = Join-Path $StateDir "instance.json"
$LogFile = Join-Path $StateDir "server.log"
$ErrorLogFile = Join-Path $StateDir "server-errors.log"
$MinimumNodeMajor = 18

New-Item -ItemType Directory -Force -Path $StateDir | Out-Null

function Show-Message {
  param([string]$Text, [string]$Title = "EvEJS Config Editor", [string]$Icon = "Information", [string]$Buttons = "OK")
  return [System.Windows.MessageBox]::Show($Text, $Title, [System.Windows.MessageBoxButton]::$Buttons, [System.Windows.MessageBoxImage]::$Icon)
}

function Update-PathFromRegistry {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ";"
}

function Find-Node {
  $command = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($command) { return $command.Source }
  foreach ($candidate in @(
    (Join-Path $env:ProgramFiles "nodejs\node.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe")
  )) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  return $null
}

function Get-NodeMajor {
  param([string]$NodePath)
  try {
    $version = (& $NodePath --version) 2>$null
    if ("$version" -match '^v(\d+)\.') { return [int]$Matches[1] }
  } catch {
  }
  return 0
}

function Install-Node {
  $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
  if (-not $winget) {
    Start-Process "https://nodejs.org/en/download"
    Show-Message ("Your PC can't install Node.js automatically, so the Node.js download page is now open in your browser.`n`n" +
      "1. Download the Windows Installer (.msi) for the LTS version.`n" +
      "2. Run it and click Next until it finishes.`n" +
      "3. Open the Config Editor again.") "Install Node.js" "Information" | Out-Null
    return $false
  }
  $note = Show-Message ("EvEJS will now install Node.js for you using Windows' own installer (winget).`n`n" +
    "Windows may ask for permission. Click Yes when it does. This takes a minute or two.") "Installing Node.js" "Information" "OKCancel"
  if ($note -ne [System.Windows.MessageBoxResult]::OK) { return $false }
  $process = Start-Process -FilePath $winget.Source -ArgumentList @(
    "install", "--id", "OpenJS.NodeJS.LTS", "--exact", "--silent",
    "--accept-source-agreements", "--accept-package-agreements"
  ) -Wait -PassThru -WindowStyle Normal
  Update-PathFromRegistry
  if ($process.ExitCode -ne 0 -and -not (Find-Node)) {
    Start-Process "https://nodejs.org/en/download"
    Show-Message ("The automatic install didn't finish (code $($process.ExitCode)).`n`n" +
      "The Node.js download page is open in your browser instead: install the LTS version, then open the Config Editor again.") "Install Node.js" "Warning" | Out-Null
    return $false
  }
  return $true
}

function Resolve-Node {
  $node = Find-Node
  if ($node -and (Get-NodeMajor $node) -ge $MinimumNodeMajor) { return $node }
  $reason = if ($node) { "The Node.js on this PC is too old for the Config Editor." } else { "The Config Editor runs on Node.js, which isn't installed on this PC yet." }
  $answer = Show-Message ("$reason`n`nInstall it now? It's free, safe, and takes a couple of minutes.`n`nYes = install it for me`nNo = open the download page") "EvEJS needs Node.js" "Question" "YesNoCancel"
  if ($answer -eq [System.Windows.MessageBoxResult]::Yes) {
    if (-not (Install-Node)) { return $null }
    $node = Find-Node
    if ($node -and (Get-NodeMajor $node) -ge $MinimumNodeMajor) { return $node }
    Show-Message "Node.js was installed, but Windows needs a fresh start of this launcher to see it. Open the Config Editor again." | Out-Null
    return $null
  }
  if ($answer -eq [System.Windows.MessageBoxResult]::No) {
    Start-Process "https://nodejs.org/en/download"
  }
  return $null
}

function Get-RunningInstance {
  if (-not (Test-Path $InstanceFile)) { return $null }
  try {
    $instance = Get-Content $InstanceFile -Raw | ConvertFrom-Json
    $ping = Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/api/ping" -f $instance.port) -TimeoutSec 2 -UseBasicParsing
    if ($ping.app -eq "evejs-config-editor") { return $instance }
  } catch {
  }
  return $null
}

function Start-AppServer {
  param([string]$NodePath)
  Remove-Item $InstanceFile -ErrorAction SilentlyContinue
  $server = Start-Process -FilePath $NodePath -ArgumentList @("`"$(Join-Path $AppRoot 'server.js')`"") `
    -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput $LogFile -RedirectStandardError $ErrorLogFile
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    if ($server.HasExited) { break }
    $instance = Get-RunningInstance
    if ($instance) { return $instance }
    Start-Sleep -Milliseconds 250
  }
  $detail = ""
  if (Test-Path $ErrorLogFile) { $detail = (Get-Content $ErrorLogFile -Tail 8) -join "`n" }
  if (-not $detail) { $detail = "No error was reported. The log is in $StateDir." }
  Show-Message ("The Config Editor's background service didn't start.`n`n$detail") "EvEJS Config Editor" "Error" | Out-Null
  return $null
}

function Find-AppBrowser {
  $roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | Where-Object { $_ }
  foreach ($relative in @("Microsoft\Edge\Application\msedge.exe", "Google\Chrome\Application\chrome.exe", "BraveSoftware\Brave-Browser\Application\brave.exe")) {
    foreach ($root in $roots) {
      $candidate = Join-Path $root $relative
      if (Test-Path $candidate) { return $candidate }
    }
  }
  return $null
}

# The editor's own window: WebView2 (built into Windows 10/11) inside a plain
# window, so no browser, browser profile or first-run prompt is involved. The
# host is compiled once from window\EditorWindow.cs and cached by content hash.
function Open-NativeWindow {
  param([string]$Url)
  try {
    $source = Join-Path $AppRoot "window\EditorWindow.cs"
    $hash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.Substring(0, 12)
    $dll = Join-Path $StateDir "EditorWindow-$hash.dll"
    if (-not (Test-Path $dll)) {
      Get-ChildItem -Path $StateDir -Filter "EditorWindow-*.dll" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
      Add-Type -Path $source -ReferencedAssemblies System.Windows.Forms, System.Drawing -OutputAssembly $dll -OutputType Library
    }
    Add-Type -Path $dll
    $failure = [EvEJS.EditorWindow]::Run($Url, (Join-Path $StateDir "webview"), "EvEJS Config Editor")
    if ($failure) {
      Add-Content -Path $ErrorLogFile -Value "[window] $failure"
      return $false
    }
    return $true
  } catch {
    Add-Content -Path $ErrorLogFile -Value "[window] $($_.Exception.Message)"
    return $false
  }
}

# Fallback: Edge or Chrome as an app window, using the normal browser profile
# (already set up, so no first-run screens), then the default browser.
function Open-BrowserWindow {
  param([string]$Url)
  $browser = Find-AppBrowser
  if ($browser) {
    Start-Process -FilePath $browser -ArgumentList @("--app=$Url", "--window-size=1540,980") | Out-Null
    return
  }
  Start-Process $Url
}

$node = Resolve-Node
if (-not $node) { exit 1 }

$instance = Get-RunningInstance
if (-not $instance) { $instance = Start-AppServer -NodePath $node }
if (-not $instance) { exit 1 }

if (-not $NoWindow) {
  if (-not (Open-NativeWindow -Url $instance.url)) { Open-BrowserWindow -Url $instance.url }
}
exit 0
