param([switch]$Prepared)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms

# Process callbacks have no PowerShell runspace. The dispatcher drains the
# queue and remains the only thread that writes to WPF controls.
Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Threading;

namespace EveJs.Setup {
    public sealed class Worker : IDisposable {
        private readonly Process process;
        private int streamsClosed;
        public readonly ConcurrentQueue<string> Lines = new ConcurrentQueue<string>();

        public Worker(string shell, string directory, string[] arguments) {
            var command = new StringBuilder();
            foreach (var argument in arguments) {
                if (command.Length != 0) command.Append(' ');
                command.Append('"');
                int slashes = 0;
                foreach (char c in argument) {
                    if (c == '\\') { slashes++; continue; }
                    command.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
                    command.Append(c);
                    slashes = 0;
                }
                command.Append('\\', slashes * 2).Append('"');
            }
            process = new Process {
                StartInfo = new ProcessStartInfo(shell, command.ToString()) {
                    WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
                }
            };
            process.OutputDataReceived += ReadLine;
            process.ErrorDataReceived += ReadLine;
            try {
                process.Start();
                process.StandardInput.Close();
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
            } catch {
                process.Dispose();
                throw;
            }
        }

        private void ReadLine(object sender, DataReceivedEventArgs args) {
            if (args.Data == null) Interlocked.Increment(ref streamsClosed);
            else Lines.Enqueue(args.Data);
        }

        public bool Finished { get { return Volatile.Read(ref streamsClosed) == 2 && process.HasExited && Lines.IsEmpty; } }
        public int ExitCode { get { return process.ExitCode; } }
        public void Dispose() { process.Dispose(); }
    }
}
'@

$script:RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$script:SetupScript = Join-Path $PSScriptRoot 'Setup-EvEJS.ps1'
$script:PowerShellExe = Join-Path $PSHOME 'powershell.exe'
. (Join-Path $PSScriptRoot 'SetupPreflight.ps1')
. (Join-Path $PSScriptRoot 'SetupState.ps1')
$script:window = [Windows.Markup.XamlReader]::Parse([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Setup-EvEJSGui.xaml')))
$script:ui = @{}
foreach ($name in @('Options', 'Backend', 'Purpose', 'ClientOptions', 'ClientPath', 'Browse', 'Firewall',
    'DockerMarket', 'NativeMarket', 'MarketHelp', 'BuildText', 'StageTitle', 'StageDetail',
    'Activity', 'Results', 'Output', 'Check', 'Install', 'Update', 'Stop', 'StartMarket', 'StartServer', 'Play', 'OpenLog', 'Close')) {
    $script:ui[$name] = $script:window.FindName($name)
}

$recipe = Get-Content -LiteralPath (Join-Path $script:RepoRoot 'tools\ClientSETUP\blue_patch_recipe.json') -Raw | ConvertFrom-Json
$script:ui.BuildText.Text = "Windows setup for EVE client build $($recipe.supportedBuild)"
$launcherConfig = Join-Path $script:RepoRoot 'tools\ClientSETUP\scripts\EvEJSConfig.bat'
if (Test-Path -LiteralPath $launcherConfig) {
    foreach ($line in [IO.File]::ReadLines($launcherConfig)) {
        if ($line -match '^\s*set\s+"EVEJS_CLIENT_PATH=(.*)"\s*$') {
            $script:ui.ClientPath.Text = $Matches[1].Replace('%EVEJS_REPO_ROOT%', $script:RepoRoot)
            break
        }
    }
}

$script:setupState = Get-EvEJSSetupState -Root $script:RepoRoot
if ($script:setupState) {
    $script:ui.Backend.SelectedIndex = if ($script:setupState.mode -eq 'native') { 1 } else { 0 }
    if (-not $script:setupState.clientPath -and $script:setupState.mode -eq 'docker') {
        $script:ui.Purpose.SelectedIndex = 1
    }
    if ($script:setupState.clientPath) { $script:ui.ClientPath.Text = $script:setupState.clientPath }
    $script:ui.Firewall.IsChecked = $script:setupState.firewall
    $market = if ($script:setupState.mode -eq 'native') { $script:ui.NativeMarket } else { $script:ui.DockerMarket }
    $chosen = $market.Items | Where-Object Tag -eq $script:setupState.marketSeed | Select-Object -First 1
    if ($chosen) { $market.SelectedItem = $chosen }
    if ($script:setupState.pendingVersion) { $script:ui.Backend.IsEnabled = $false }
}
$nativeMarketDb = Join-Path $script:RepoRoot 'externalservices\market-server\data\generated\market.sqlite'
if ($script:ui.NativeMarket.SelectedItem.Tag -eq 'none' -and -not $script:setupState.marketSeed -and
    (Test-Path -LiteralPath $nativeMarketDb)) {
    # The seed choice is ignored while the database exists.
    $script:ui.NativeMarket.SelectedIndex = 1
}

$script:run = $null
$script:approved = $false
$script:lastLog = $null
$script:closeWhenDone = $false
$script:startupCheckPending = $true
$script:marketLauncher = $null
$script:prerequisiteActions = @{
    'node-download' = 'Download Node.js LTS'
    'docker-download' = 'Download Docker Desktop'
    'docker-help' = 'Docker setup guide'
    'docker-start' = 'Open Docker Desktop'
    'docker-linux' = 'How to switch to Linux containers'
    'market-tools' = 'Install market build tools'
    'browse-client' = 'Browse for client copy'
    'python-download' = 'Download Python for Windows'
}
$script:timer = [Windows.Threading.DispatcherTimer]::new()
$script:timer.Interval = [TimeSpan]::FromMilliseconds(125)

function Get-SetupSelection {
    $mode = [string]$script:ui.Backend.SelectedItem.Tag
    $playing = $script:ui.Purpose.SelectedItem.Tag -eq 'play'
    $market = if ($mode -eq 'docker') { $script:ui.DockerMarket.SelectedItem.Tag } else { $script:ui.NativeMarket.SelectedItem.Tag }
    return @{
        Mode = $mode
        Playing = $playing
        ClientPath = $script:ui.ClientPath.Text.Trim().Trim('"')
        Firewall = $playing -and ($script:ui.Firewall.IsChecked -eq $true)
        Market = [string]$market
    }
}

function Get-SetupArguments {
    param([hashtable]$Selection, [string]$Operation, [string]$CancelFile)
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-NonInteractive', '-File', $script:SetupScript,
        '-Mode', $Selection.Mode, '-NonInteractive', '-EventStream')
    if ($Operation -eq 'check') { $arguments += '-Preflight' }
    if ($CancelFile) { $arguments += @('-CancelFile', $CancelFile) }
    if (-not $Selection.Playing) { $arguments += '-SkipClient' }
    else { $arguments += @('-ClientPath', $Selection.ClientPath) }
    if ($Selection.Firewall) { $arguments += '-InstallFirewall' }
    if ($Selection.Market -eq 'none') { $arguments += '-SkipMarket' }
    else { $arguments += @('-MarketSeed', $Selection.Market) }
    return $arguments
}

function Set-SetupOptions {
    # Backend-only is offered in the wizard for Docker.
    $lan = $script:ui.Purpose.Items | Where-Object { $_.Tag -eq 'backend' } | Select-Object -First 1
    if ($lan) {
        $nativeBackend = [string]$script:ui.Backend.SelectedItem.Tag -eq 'native'
        $lan.Visibility = if ($nativeBackend) { 'Collapsed' } else { 'Visible' }
        if ($nativeBackend -and $script:ui.Purpose.SelectedItem -eq $lan) {
            # Changing the selection runs this function again for the new choice.
            $script:ui.Purpose.SelectedIndex = 0
            return
        }
    }
    $selection = Get-SetupSelection
    $native = $selection.Mode -eq 'native'
    $script:ui.ClientOptions.Visibility = if ($selection.Playing) { 'Visible' } else { 'Collapsed' }
    $script:ui.DockerMarket.Visibility = if ($native) { 'Collapsed' } else { 'Visible' }
    $script:ui.NativeMarket.Visibility = if ($native) { 'Visible' } else { 'Collapsed' }
    $script:ui.MarketHelp.Visibility = if ($selection.Market -eq 'none') { 'Collapsed' } else { 'Visible' }
    if ($selection.Market -ne 'none') {
        $scope = switch ($selection.Market) {
            'v1' { 'Synthetic buy and sell orders in Jita and New Caldari.' }
            'v2' {
                if ($native) { 'Tranquility orders in Jita, NPC orders across the snapshot, and stock at the configured custom station.' }
                else { 'Tranquility orders in Jita and NPC orders across the snapshot.' }
            }
            'v3' { 'Cost-priced orders in Jita 4-4 plus Tranquility NPC orders at their original stations.' }
            'v4' { 'Tranquility NPC stock and buybacks at their original stations.' }
        }
        $fullUniverse = if ($native) {
            'For full-universe synthetic seeding, open tools\market-seed\BuildMarketSeedGui.bat and choose Full Universe.'
        } else {
            'For full-universe synthetic seeding in Docker, see Market seed engines and maintenance in the setup guide.'
        }
        $script:ui.MarketHelp.Text = "$scope`n`nSetup seeds only when the market database is missing.`n`n$fullUniverse"
    }
    $script:approved = $false
    $script:ui.Install.IsEnabled = $false
    $script:ui.Install.Content = if ($script:setupState.pendingVersion) { '_Resume setup' }
        elseif ($script:setupState) { '_Repair setup' } else { '_Install' }
    $script:ui.Update.IsEnabled = -not $script:setupState.pendingVersion
    $script:ui.Check.Content = '_Check this PC'
    $script:ui.StageTitle.Text = 'Check this PC'
    $script:ui.StageDetail.Text = 'Choose your options, then check prerequisites before installing.'
    $script:ui.Results.Items.Clear()
    $script:ui.Output.Clear()
    foreach ($action in @('StartMarket', 'StartServer', 'Play')) { $script:ui[$action].Visibility = 'Collapsed' }
}

function Show-SetupPlayActions {
    param([hashtable]$Selection)
    $native = $Selection.Mode -eq 'native'
    $script:ui.StageTitle.Text = 'Setup complete'
    $script:ui.StageDetail.Text = if ($native) { 'Start the native server when you are ready.' }
        else { 'The Docker backend is healthy. Its services can stay running after this window closes.' }
    $script:ui.StartServer.Visibility = if ($native) { 'Visible' } else { 'Collapsed' }
    $script:ui.StartMarket.Visibility = if ($native -and $Selection.Market -ne 'none') { 'Visible' } else { 'Collapsed' }
    $script:ui.StartMarket.IsEnabled = $true
    $script:ui.Play.Visibility = if ($Selection.Playing) { 'Visible' } else { 'Collapsed' }
    $script:ui.Play.Content = if ($native) { 'Start server + Play' } else { 'Play' }
    $script:ui.StartServer.IsEnabled = $true
}

$script:step = $null

function Update-StageDetail {
    if (-not $script:step) { return }
    $text = "Current step: $($script:step.Title)"
    if ($script:step.Estimate) {
        $elapsed = [DateTime]::UtcNow - $script:step.Started
        $text += "`n$($script:step.Estimate)  Elapsed: {0}:{1:00}" -f [int][Math]::Floor($elapsed.TotalMinutes), $elapsed.Seconds
    }
    if ($script:ui.StageDetail.Text -ne $text) { $script:ui.StageDetail.Text = $text }
}

function Add-SetupResult {
    param($Record)
    if ($Record.kind -eq 'phase') {
        # A phase record with a detail is a long step announcing its estimate.
        $script:step = @{ Title = [string]$Record.title; Estimate = [string]$Record.detail; Started = [DateTime]::UtcNow }
        Update-StageDetail
        return
    }
    if ($Record.kind -ne 'result') { return }
    $state, $tone = switch ($Record.label) {
        '[FAIL]' { 'Blocked'; '#FFADA6' }
        '[work]' { 'Running'; '#8DE1D6' }
        '[warn]' { 'Warning'; '#FFD08B' }
        '[todo]' { 'Pending'; '#FFD08B' }
        '[skip]' { 'Skipped'; '#A8B8C8' }
        '[done]' { 'Done'; '#8DE1D6' }
        default { 'Ready'; '#8DE1D6' }
    }
    $action = [string]$Record.action
    $row = [pscustomobject]@{
        State = $state; Tone = $tone; Title = $Record.title; Detail = $Record.detail
        Action = $action
        ActionLabel = $script:prerequisiteActions[$action]
        ActionVisibility = if ($script:prerequisiteActions.ContainsKey($action)) { 'Visible' } else { 'Collapsed' }
    }
    if ($script:run.Rows.ContainsKey($Record.title)) {
        $index = $script:run.Rows[$Record.title]
        $script:ui.Results.Items[$index] = $row
    } else {
        $script:run.Rows[$Record.title] = $script:ui.Results.Items.Add($row)
    }
    $script:ui.Results.ScrollIntoView($row)
    if ($Record.label -eq '[FAIL]') { $script:run.Failure = $Record.detail }
}

function Complete-SetupRun {
    $finished = $script:run
    $script:run = $null
    $script:step = $null
    $script:timer.Stop()
    $exitCode = $finished.Worker.ExitCode
    $finished.Worker.Dispose()
    $finished.Log.Dispose()
    if (Test-Path -LiteralPath $finished.CancelFile) { Remove-Item -LiteralPath $finished.CancelFile }
    $script:ui.Activity.IsIndeterminate = $false
    $script:ui.Activity.Visibility = 'Collapsed'
    $script:ui.Stop.Visibility = 'Collapsed'
    $script:ui.Options.IsEnabled = $true
    $script:ui.Check.IsEnabled = $true
    $script:ui.OpenLog.IsEnabled = $true
    $script:ui.Check.Content = '_Recheck'

    if ($finished.Operation -eq 'check') {
        $script:approved = $exitCode -eq 0
        $script:ui.StageTitle.Text = if ($script:approved) { 'Ready to install' } else { 'Check needs attention' }
        $script:ui.StageDetail.Text = if ($script:approved) { 'Review the selected options and choose Install.' }
            else { 'Review the blocked checks below, correct the issues, and recheck.' }
        $blocked = $script:ui.Results.Items | Where-Object State -eq 'Blocked' | Select-Object -First 1
        if ($blocked) { $script:ui.Results.ScrollIntoView($blocked) }
    } elseif ($exitCode -eq 0) {
        $script:approved = $false
        $script:setupState = Get-EvEJSSetupState -Root $script:RepoRoot
        $script:ui.Backend.IsEnabled = $true
        Show-SetupPlayActions $finished.Selection
    } else {
        $script:ui.StageTitle.Text = if ($exitCode -eq 2) { 'Setup stopped' } else { 'Setup needs attention' }
        $script:ui.StageDetail.Text = if ($exitCode -eq 2) { 'Completed steps were kept. Choose Retry to continue.' }
            elseif ($finished.Failure) { $finished.Failure } else { 'See the setup output for details, then retry.' }
        $script:ui.Install.Content = '_Retry'
    }
    $script:ui.Install.IsEnabled = $script:approved
    $script:ui.Update.IsEnabled = -not $script:setupState.pendingVersion
    if ($script:closeWhenDone) { $script:window.Close() }
}

function Read-SetupOutput {
    if (-not $script:run) { return }
    $display = [Text.StringBuilder]::new()
    $line = $null
    for ($index = 0; $index -lt 400 -and $script:run.Worker.Lines.TryDequeue([ref]$line); $index++) {
        if ($line.StartsWith('@evejs-setup ')) {
            try {
                Add-SetupResult ($line.Substring('@evejs-setup '.Length) | ConvertFrom-Json)
                continue
            } catch {
                # Keep malformed records in the log for troubleshooting.
            }
        }
        $script:run.Log.WriteLine($line)
        [void]$display.AppendLine($line)
    }
    if ($display.Length) {
        $script:run.Log.Flush()
        $tail = $script:ui.Output.Text + $display.ToString()
        if ($tail.Length -gt 36000) { $tail = $tail.Substring($tail.Length - 36000) }
        $script:ui.Output.Text = $tail
        $script:ui.Output.ScrollToEnd()
    }
    if ($script:run.Worker.Finished) { Complete-SetupRun } else { Update-StageDetail }
}

function Start-SetupRun {
    param([ValidateSet('check', 'install')][string]$Operation)
    if ($script:run -or ($Operation -eq 'install' -and -not $script:approved)) { return }
    $selection = Get-SetupSelection
    if ($Operation -eq 'install' -and $selection.Playing -and $selection.ClientPath -ne $script:setupState.clientPath) {
        if (-not (Confirm-SetupClientCopy $selection.ClientPath)) { return }
    }
    $log = $null
    try {
        $logFolder = Join-Path ([IO.Path]::GetTempPath()) 'EveJS-Setup'
        [void][IO.Directory]::CreateDirectory($logFolder)
        $file = Join-Path $logFolder ("setup-{0}-{1}.log" -f $selection.Mode, [Guid]::NewGuid().ToString('N'))
        $cancel = $file + '.stop'
        $log = [IO.File]::CreateText($file)
        $arguments = Get-SetupArguments -Selection $selection -Operation $Operation -CancelFile $cancel
        $worker = [EveJs.Setup.Worker]::new($script:PowerShellExe, $script:RepoRoot, $arguments)
        $script:run = @{ Worker = $worker; Operation = $Operation; Selection = $selection; Log = $log
            CancelFile = $cancel; Rows = @{}; Failure = '' }
        $script:lastLog = $file
    } catch {
        if ($log) { $log.Dispose() }
        $script:ui.StageTitle.Text = 'Could not start setup'
        $script:ui.StageDetail.Text = $_.Exception.Message
        return
    }

    $script:ui.Options.IsEnabled = $false
    $script:ui.Check.IsEnabled = $false
    $script:ui.Install.IsEnabled = $false
    $script:ui.Update.IsEnabled = $false
    $script:ui.OpenLog.IsEnabled = $false
    foreach ($action in @('StartMarket', 'StartServer', 'Play')) { $script:ui[$action].Visibility = 'Collapsed' }
    $script:ui.Results.Items.Clear()
    $script:ui.Output.Clear()
    $script:ui.Stop.Visibility = if ($Operation -eq 'install') { 'Visible' } else { 'Collapsed' }
    $script:ui.Stop.IsEnabled = $true
    $script:ui.Activity.Visibility = 'Visible'
    $script:ui.Activity.IsIndeterminate = $true
    $script:ui.StageTitle.Text = if ($Operation -eq 'check') { 'Checking this PC' } else { 'Installing EVE.js' }
    $script:ui.StageDetail.Text = 'Checking prerequisites...'
    $script:timer.Start()
}

function Confirm-SetupClientCopy {
    param([string]$Path)
    return [Windows.MessageBox]::Show($script:window,
        "Setup patches this folder for local play:`n$Path`n`nConfirm that this is a separate copy of the EVE shared cache.",
        'Confirm the client copy', 'OKCancel', 'Question') -eq 'OK'
}

function Request-SetupStop {
    try {
        [IO.File]::WriteAllText($script:run.CancelFile, '')
        $script:ui.Stop.IsEnabled = $false
        $script:ui.StageTitle.Text = 'Stopping after this step'
    } catch { $script:ui.StageDetail.Text = $_.Exception.Message }
}

function Start-SetupLauncher {
    param([string]$Command, [switch]$PassThru)
    try {
        $process = Start-Process -FilePath $env:ComSpec -WorkingDirectory $script:RepoRoot -ArgumentList "/d /c call $Command" -PassThru
        if ($PassThru) { return $process }
        return $true
    } catch {
        $script:ui.StageDetail.Text = $_.Exception.Message
        return $false
    }
}

function Test-SetupNativeMarketReady {
    if ($script:ui.StartMarket.Visibility -ne 'Visible') { return $true }
    $config = Join-Path $script:RepoRoot 'externalservices\market-server\config\market-server.local.toml'
    $workingDirectory = Join-Path $script:RepoRoot 'externalservices\market-server'
    try {
        $target = if ([IO.Path]::IsPathRooted([string]$env:CARGO_TARGET_DIR)) { $env:CARGO_TARGET_DIR }
            else { Join-Path $workingDirectory $(if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'target' }) }
        $target = [IO.Path]::GetFullPath($target).TrimEnd('\') + '\'
        $match = [regex]::Match((Get-Content -LiteralPath $config -Raw), '(?ms)^\[network\]\s*$(?<section>.*?)(?=^\[|\z)')
        if ($match.Groups['section'].Value -match '(?m)^\s*port\s*=\s*(\d+)') {
            $port = [int]$Matches[1]
            $listeners = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
            foreach ($listener in $listeners) {
                $owner = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
                if ($owner.ProcessName -eq 'market-server' -and $owner.Path.StartsWith($target, [StringComparison]::OrdinalIgnoreCase)) {
                    $health = Invoke-WebRequest "http://127.0.0.1:$port/health" -UseBasicParsing -TimeoutSec 2
                    if ($health.StatusCode -eq 200) { return $true }
                }
            }
        }
    } catch {
        $script:ui.StageDetail.Text = "Couldn't check the market: $($_.Exception.Message)"
        return $false
    }
    $script:ui.StageDetail.Text = "The standalone market for this installation isn't ready. Check its console, then try again."
    return $false
}

function Select-SetupClientCopy {
    # The path box may be empty, quoted or half typed. Test-Path refuses an
    # empty path and one with illegal characters, so only a folder that exists
    # is handed to the picker as its starting point.
    $current = $script:ui.ClientPath.Text.Trim().Trim('"')
    $start = $null
    if ($current) {
        try { if (Test-Path -LiteralPath $current -PathType Container) { $start = $current } } catch { }
    }
    $picker = [Windows.Forms.FolderBrowserDialog]::new()
    $owner = [Windows.Forms.NativeWindow]::new()
    try {
        $picker.Description = 'Choose the separate EVE shared-cache copy'
        $picker.ShowNewFolderButton = $false
        if ($start) { $picker.SelectedPath = $start }
        # Owning the picker keeps it in front of the wizard instead of behind it.
        $owner.AssignHandle([Windows.Interop.WindowInteropHelper]::new($script:window).Handle)
        if ($picker.ShowDialog($owner) -eq 'OK') { $script:ui.ClientPath.Text = $picker.SelectedPath }
    } finally {
        $owner.ReleaseHandle()
        $picker.Dispose()
    }
}

function Set-SetupClipboard {
    param([string]$Text)
    [Windows.Clipboard]::SetText($Text)
}

function Open-SetupPage {
    # Opens a download or help page in the default browser. When Windows cannot
    # open one, the address is shown and copied so the user can paste it.
    param([string]$Url)
    try {
        Start-Process $Url
        $script:ui.StageDetail.Text = "Opened $Url in your web browser."
    } catch {
        $copied = try { Set-SetupClipboard $Url; ' The address is copied to the clipboard.' } catch { '' }
        $script:ui.StageDetail.Text = "Could not open your web browser. Open this page yourself: $Url$copied"
    }
}

function Open-SetupPrerequisiteAction {
    param([string]$Action)
    $dockerGuide = 'https://docs.docker.com/desktop/setup/install/windows-install/'
    try {
        switch ($Action) {
            'node-download' { Open-SetupPage 'https://nodejs.org/en/download' }
            'python-download' { Open-SetupPage 'https://www.python.org/downloads/windows/' }
            { $_ -in 'docker-download', 'docker-help' } { Open-SetupPage $dockerGuide }
            'docker-linux' { Open-SetupPage ($dockerGuide + '#windows-containers') }
            'docker-start' {
                $desktop = Find-EvEJSDockerDesktop
                if ($desktop) { Start-Process -FilePath $desktop }
                else { Open-SetupPage ($dockerGuide + '#start-docker-desktop') }
            }
            'market-tools' { [void](Start-SetupLauncher 'tools\InstallRustForMarket.bat') }
            'browse-client' { Select-SetupClientCopy }
        }
    } catch { $script:ui.StageDetail.Text = $_.Exception.Message }
}

$script:timer.Add_Tick({ Read-SetupOutput })
$script:ui.Backend.Add_SelectionChanged({
    Set-SetupOptions
    if (-not $script:startupCheckPending) { Start-SetupRun -Operation 'check' }
})
foreach ($name in @('Purpose', 'DockerMarket', 'NativeMarket')) {
    $script:ui[$name].Add_SelectionChanged({ Set-SetupOptions })
}
$script:ui.ClientPath.Add_TextChanged({ Set-SetupOptions })
$script:ui.Firewall.Add_Click({ Set-SetupOptions })
$script:ui.Browse.Add_Click({
    try { Select-SetupClientCopy } catch { $script:ui.StageDetail.Text = "Could not open the folder picker: $($_.Exception.Message)" }
})
$script:ui.Results.AddHandler([Windows.Controls.Primitives.ButtonBase]::ClickEvent, [Windows.RoutedEventHandler]{
    param($sender, $eventArgs)
    # The buttons live in the list's item template, so by the time the click
    # reaches the list its Source is the ListBox. OriginalSource is the button.
    $button = $eventArgs.OriginalSource
    while ($button -and $button -isnot [Windows.Controls.Button] -and $button -is [Windows.Media.Visual]) {
        $button = [Windows.Media.VisualTreeHelper]::GetParent($button)
    }
    if (-not $script:run -and $button -is [Windows.Controls.Button] -and $button.Tag) {
        Open-SetupPrerequisiteAction -Action ([string]$button.Tag)
    }
})
$script:ui.Check.Add_Click({ Start-SetupRun -Operation 'check' })
$script:ui.Install.Add_Click({ Start-SetupRun -Operation 'install' })
$script:ui.Update.Add_Click({
    if (Start-SetupLauncher 'UpdateEveJS.bat') { $script:window.Close() }
})
$script:ui.Stop.Add_Click({ Request-SetupStop })
$script:ui.OpenLog.Add_Click({
    try { Start-Process -FilePath 'notepad.exe' -ArgumentList ('"{0}"' -f $script:lastLog) }
    catch { $script:ui.StageDetail.Text = $_.Exception.Message }
})
$script:ui.StartMarket.Add_Click({
    if (Test-SetupNativeMarketReady) {
        $script:ui.StageDetail.Text = 'The standalone market is ready.'
        return
    }
    if (-not $script:marketLauncher -or $script:marketLauncher.HasExited) {
        $script:marketLauncher = Start-SetupLauncher 'StartMarketServer.bat release' -PassThru
    }
    if ($script:marketLauncher) {
        $script:ui.StageDetail.Text = 'Wait for the standalone market to report ready in its console before starting the server.'
    }
})
$script:ui.StartServer.Add_Click({
    if (-not (Test-SetupNativeMarketReady)) { return }
    if (Start-SetupLauncher 'StartServer.bat --server-only') {
        $script:ui.StartServer.IsEnabled = $false
        $script:ui.Play.Content = 'Play'
        $script:ui.StageDetail.Text = 'The server console shows startup progress.'
    }
})
$script:ui.Play.Add_Click({
    if (-not (Test-SetupNativeMarketReady)) { return }
    if ($script:ui.StartServer.Visibility -eq 'Visible' -and $script:ui.StartServer.IsEnabled) {
        if (Start-SetupLauncher 'StartServer.bat --play') {
            $script:ui.StartServer.IsEnabled = $false
            $script:ui.Play.Content = 'Play'
        }
    } else { [void](Start-SetupLauncher 'Play.bat') }
})
$script:ui.Close.Add_Click({ $script:window.Close() })
$script:window.Add_Closing({
    param($sender, $eventArgs)
    if (-not $script:run) { return }
    $eventArgs.Cancel = $true
    if ($script:run.Operation -eq 'install') { Request-SetupStop }
    $script:closeWhenDone = $true
    $script:ui.Close.IsEnabled = $false
})

# An error thrown by any button or timer handler would otherwise end the
# script and close the window with no message. Show it and keep the wizard open.
$script:window.Dispatcher.Add_UnhandledException({
    param($sender, $eventArgs)
    $eventArgs.Handled = $true
    $script:ui.StageDetail.Text = "Something went wrong: $($eventArgs.Exception.Message)"
})

Set-SetupOptions
$script:window.Add_ContentRendered({
    if ($script:startupCheckPending) {
        $script:startupCheckPending = $false
        if ($Prepared -and $script:setupState -and -not $script:setupState.pendingVersion) {
            $selection = Get-SetupSelection
            $selection.Playing = [bool]$script:setupState.clientPath
            Show-SetupPlayActions $selection
        } else {
            Start-SetupRun -Operation 'check'
        }
    }
})
if ($MyInvocation.InvocationName -ne '.') { [void]$script:window.ShowDialog() }
