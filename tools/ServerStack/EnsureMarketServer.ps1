param(
    [Parameter(Mandatory = $true)]
    [string]$RepoRoot,

    # 10 minutes of it is for a market lease left by a server that was not stopped cleanly:
    # the market service then counts down in its tab and starts by itself.
    [ValidateRange(10, 900)]
    [int]$StartupTimeoutSeconds = 780
)

$ErrorActionPreference = "Stop"

$script:RepoRoot = [System.IO.Path]::GetFullPath($RepoRoot)
$script:MarketRoot = Join-Path $script:RepoRoot "externalservices\market-server"
$script:MarketExe = Join-Path $script:MarketRoot "target\release\market-server.exe"
$script:MarketBuildStamp = Join-Path $script:MarketRoot "target\release\market-server.sources.sha256"
$script:MarketConfig = Join-Path $script:MarketRoot "config\market-server.local.toml"
$script:MarketDatabase = Join-Path $script:MarketRoot "data\generated\market.sqlite"
# Where a release puts the sealed LU Standard Market (file + SHA256SUMS). The only place this path is written.
$script:StandardMarketFolder = Join-Path $script:MarketRoot "standard-market"
$script:MarketBuildLauncher = Join-Path $script:RepoRoot "StartMarketServer.bat"
$script:MarketTopologySync = Join-Path $script:RepoRoot "server\scripts\syncLivingEconomyMarketTopology.js"
$script:DevTerminal = Join-Path $script:RepoRoot "tools\dev-terminal.js"

function Test-TcpPort {
    param(
        [Parameter(Mandatory = $true)]
        [int]$Port
    )

    $client = [System.Net.Sockets.TcpClient]::new()
    try {
        $connect = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
        if (-not $connect.AsyncWaitHandle.WaitOne(750, $false)) {
            return $false
        }
        $client.EndConnect($connect)
        return $true
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Test-MarketReady {
    if (-not (Test-TcpPort -Port 40111)) {
        return $false
    }

    try {
        $response = Invoke-WebRequest `
            -UseBasicParsing `
            -TimeoutSec 2 `
            -Uri "http://127.0.0.1:40110/health"
        return $response.StatusCode -ge 200 -and $response.StatusCode -lt 500
    } catch {
        return $false
    }
}

function Invoke-BatchFile {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,

        [string[]]$Arguments = @()
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Required launcher not found: $Path"
    }

    $quotedPath = '"' + $Path.Replace('"', '""') + '"'
    $commandLine = @($quotedPath) + $Arguments
    # Start-Process -Wait waits for the complete descendant process tree on
    # Windows. Rust/MSVC builds can leave a descendant alive after the batch
    # file itself has completed, which stranded the ordinary first-start path.
    # Invoke cmd directly so completion follows the batch command's exit code.
    Push-Location -LiteralPath $script:RepoRoot
    try {
        & $env:ComSpec /d /c ($commandLine -join " ")
        $exitCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }

    if ($exitCode -ne 0) {
        throw "$([System.IO.Path]::GetFileName($Path)) exited with code $exitCode."
    }
}

function Get-MarketSourceDigest {
    $buildInputs = @()
    foreach ($relativePath in @("Cargo.toml", "Cargo.lock", "build.rs")) {
        $candidate = Join-Path $script:MarketRoot $relativePath
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $buildInputs += Get-Item -LiteralPath $candidate
        }
    }
    foreach ($relativePath in @("src", "crates")) {
        $candidate = Join-Path $script:MarketRoot $relativePath
        if (Test-Path -LiteralPath $candidate -PathType Container) {
            $buildInputs += Get-ChildItem -LiteralPath $candidate -Recurse -File |
                Where-Object {
                    $_.Extension -eq ".rs" -or
                    $_.Name -eq "Cargo.toml" -or
                    $_.Name -eq "build.rs"
            }
        }
    }

    $rootPrefix = $script:MarketRoot.TrimEnd("\", "/") + [IO.Path]::DirectorySeparatorChar
    $records = @(
        $buildInputs |
            Sort-Object FullName -Unique |
            ForEach-Object {
                $relativePath = $_.FullName.Substring($rootPrefix.Length).Replace("\", "/")
                $fileHash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
                "$relativePath $fileHash"
            }
    )
    if ($records.Count -eq 0) {
        throw "No market-service source files were found under $script:MarketRoot"
    }
    $digestBytes = [Text.Encoding]::UTF8.GetBytes(($records -join "`n"))
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try {
        return ([BitConverter]::ToString($sha256.ComputeHash($digestBytes))).Replace("-", "")
    } finally {
        $sha256.Dispose()
    }
}

function Test-MarketBuildRequired {
    param(
        [Parameter(Mandatory = $true)]
        [string]$SourceDigest
    )

    if (
        -not (Test-Path -LiteralPath $script:MarketExe -PathType Leaf) -or
        -not (Test-Path -LiteralPath $script:MarketBuildStamp -PathType Leaf)
    ) {
        return $true
    }
    $builtDigest = (Get-Content -LiteralPath $script:MarketBuildStamp -Raw).Trim()
    return $builtDigest -ne $SourceDigest
}

function Write-MarketBuildStamp {
    param(
        [Parameter(Mandatory = $true)]
        [string]$SourceDigest
    )

    $stampDirectory = Split-Path -Parent $script:MarketBuildStamp
    if (-not (Test-Path -LiteralPath $stampDirectory -PathType Container)) {
        New-Item -ItemType Directory -Path $stampDirectory -Force | Out-Null
    }
    [IO.File]::WriteAllText(
        $script:MarketBuildStamp,
        $SourceDigest + [Environment]::NewLine,
        [Text.UTF8Encoding]::new($false)
    )
}

if ($MyInvocation.InvocationName -eq ".") {
    return
}

$marketSourceDigest = Get-MarketSourceDigest
$marketBuildRequired = Test-MarketBuildRequired -SourceDigest $marketSourceDigest
$marketReady = Test-MarketReady
if ($marketReady) {
    if ($marketBuildRequired) {
        throw "The running market service is older than the installed sources. Stop EveJS, then start it again with the regular Play.bat."
    }
    Write-Host "  Market service is already ready."
    exit 0
}

if (-not (Test-Path -LiteralPath $script:MarketConfig -PathType Leaf)) {
    throw "Market server config not found: $script:MarketConfig"
}

if (-not (Test-Path -LiteralPath $script:MarketDatabase -PathType Leaf)) {
    # Owner, 17 Dec 2026: LU never builds a generated seed for itself. With no market file the
    # LU Standard Market (sealed file + SHA256SUMS, source lu-standard-market) is copied in; an
    # existing market file is never replaced. If the sealed file is not there, stop with the reason.
    $sealed = Join-Path $script:StandardMarketFolder "market.sqlite"
    $sealedSums = Join-Path $script:StandardMarketFolder "SHA256SUMS"
    if (-not ((Test-Path -LiteralPath $sealed -PathType Leaf) -and (Test-Path -LiteralPath $sealedSums -PathType Leaf))) {
        throw "No market database and no LU Standard Market file ($sealed with SHA256SUMS). Place the sealed Standard Market there, or put your own market.sqlite at $script:MarketDatabase. LU does not build a market seed by itself."
    }
    $expected = ((Get-Content -LiteralPath $sealedSums | Select-Object -First 1) -split '\s+')[0].ToLowerInvariant()
    if ((Get-FileHash -LiteralPath $sealed -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) {
        throw "The LU Standard Market file does not match its SHA256SUMS; not installing it."
    }
    Write-Host ""
    Write-Host "  First Living Universe launch: installing the LU Standard Market."
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $script:MarketDatabase) | Out-Null
    # Copy beside the final path, hash the COPY, then move it in: an interrupted start never leaves a
    # truncated market.sqlite behind (it would count as an existing market and never be replaced).
    $partial = "$script:MarketDatabase.partial"
    Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
    Copy-Item -LiteralPath $sealed -Destination $partial
    # The sealed file may be read-only; the live market must be writable.
    Set-ItemProperty -LiteralPath $partial -Name IsReadOnly -Value $false
    if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) {
        Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
        throw "The copy of the LU Standard Market does not match its SHA256SUMS; nothing was installed."
    }
    Move-Item -LiteralPath $partial -Destination $script:MarketDatabase
    Write-Host ""
}

if (-not (Test-Path -LiteralPath $script:MarketTopologySync -PathType Leaf)) {
    throw "Living Economy market topology synchronizer not found: $script:MarketTopologySync"
}
Write-Host "  Checking Living Economy market station topology..."
& node $script:MarketTopologySync `
    --database $script:MarketDatabase `
    --static-data (Join-Path $script:RepoRoot "_local\gameStore\data")
if ($LASTEXITCODE -ne 0) {
    throw "Living Economy market station topology synchronization failed with code $LASTEXITCODE."
}

if ($marketBuildRequired) {
    Write-Host ""
    Write-Host "  Compiling the Living Universe market service."
    Write-Host "  Later launches reuse this build until its sources change."
    Write-Host ""
    Invoke-BatchFile -Path $script:MarketBuildLauncher -Arguments @("build-release")
    if (-not (Test-Path -LiteralPath $script:MarketExe -PathType Leaf)) {
        throw "The market build completed without creating $script:MarketExe"
    }
    Write-MarketBuildStamp -SourceDigest $marketSourceDigest
}

# Without Windows Terminal the market gets a plain console, which prints colour codes as text ("<-[2m").
& node $script:DevTerminal probe | Out-Null
if ($LASTEXITCODE -ne 0) { $env:NO_COLOR = "1" }

if (-not (Test-Path -LiteralPath $script:MarketDatabase -PathType Leaf)) {
    throw "The market database is missing after startup preparation: $script:MarketDatabase"
}
if (-not (Test-Path -LiteralPath $script:MarketExe -PathType Leaf)) {
    throw "The market build completed without creating $script:MarketExe"
}

Write-Host "  Starting Living Universe market service..."
# An old market that is still closing has the same name: only a process that is new since this launch
# counts as ours having run.
$marketProcessName = [System.IO.Path]::GetFileNameWithoutExtension($script:MarketExe)
$marketIdsBefore = @(Get-Process -Name $marketProcessName -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
# Started through tools/dev-terminal.js so it lands as a named tab in the shared window rather
# than in a console titled with the full path to market-server.exe. On a machine without Windows
# Terminal that helper opens the same separate console as before, titled.
& node $script:DevTerminal `
    tab --title "LU Market" --hold --cwd $script:MarketRoot -- `
    $script:MarketExe --config "config/market-server.local.toml" serve
if ($LASTEXITCODE -ne 0) {
    throw "Could not launch the market service tab (dev-terminal exited with code $LASTEXITCODE)."
}

# The launcher no longer owns the market process handle, so liveness is read from the process
# table instead of an exit code. The trade is a diagnostic: a crash during startup leaves its own
# output on screen in the held-open tab, which the exit code never carried.
$marketSeenRunning = $false

# A process that has not appeared by then did not start. A slow PC that does start shows the
# process long before the service answers, and is left to finish.
$appearSeconds = 30
$saidWaiting = $false
$launched = [DateTime]::UtcNow
$deadline = $launched.AddSeconds($StartupTimeoutSeconds)
do {
    if (Test-MarketReady) {
        Write-Host "  Market service is ready."
        exit 0
    }
    $marketProcesses = @(Get-Process -Name $marketProcessName -ErrorAction SilentlyContinue)
    $marketRunning = $marketProcesses.Count -gt 0
    if (@($marketProcesses | Where-Object { $marketIdsBefore -notcontains $_.Id }).Count -gt 0) {
        $marketSeenRunning = $true
    }
    $waited = ([DateTime]::UtcNow - $launched).TotalSeconds
    if ($marketRunning) {
        # still loading or counting down
    } elseif ($marketSeenRunning) {
        throw "The market service stopped during startup. If you closed or stopped it, just start again; if not, the LU Market tab holds its message."
    } elseif ($waited -ge $appearSeconds) {
        throw "The market service did not start: no market-server process after $appearSeconds seconds. Its message stands in the LU Market tab."
    }
    if (-not $saidWaiting -and $waited -ge 15) {
        $saidWaiting = $true
        Write-Host "  Still waiting for the market service: the LU Market tab shows why it waits and how long."
    }
    Start-Sleep -Milliseconds 500
} while ([DateTime]::UtcNow -lt $deadline)

throw "The market service did not become ready within $StartupTimeoutSeconds seconds. The LU Market tab shows why."
