[CmdletBinding()]
param([string]$ProxyUrl, [string]$RepoRoot)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-EvEJSLocalJson {
    param([string]$Url)
    $uri = [Uri]$Url
    if ($uri.Host -ne '127.0.0.1' -or $uri.Scheme -notin @('http', 'https') -or $uri.UserInfo) {
        throw 'Offline server gate: only numeric loopback HTTP(S) probes are permitted.'
    }
    $request = [Net.HttpWebRequest]::Create($uri)
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.Timeout = 4000
    $request.ReadWriteTimeout = 4000
    $request.Accept = 'application/json'
    $response = $request.GetResponse()
    try {
        if ([int]$response.StatusCode -ne 200) { throw "Offline server gate: $Url did not return HTTP 200." }
        $reader = [IO.StreamReader]::new($response.GetResponseStream())
        try { return ($reader.ReadToEnd() | ConvertFrom-Json) }
        finally { $reader.Dispose() }
    } finally { $response.Dispose() }
}

function Get-EvEJSExactJsonProperty {
    param($Value, [string]$Name)
    if ($Value -isnot [pscustomobject]) { return $null }
    # Health protocol member names are case-sensitive.
    # PowerShell's indexed PSObject.Properties lookup does not.
    foreach ($property in $Value.PSObject.Properties) {
        if ([string]::Equals($property.Name, $Name, [StringComparison]::Ordinal)) { return $property }
    }
    return $null
}

function Assert-EvEJSOfflineServer {
    param([string]$Url, [string]$Root)
    $base = [Uri]$Url
    if ($base.Scheme -ne 'http' -or $base.Host -ne '127.0.0.1' -or $base.UserInfo -or
        $base.AbsolutePath -ne '/' -or $base.Query -or $base.Fragment) {
        throw 'Proxy endpoint gate: configure http://127.0.0.1:<proxy port>/ as the local proxy URL.'
    }
    # Both listeners must advertise the same narrow local feature contract.
    foreach ($probe in @([Uri]::new($base, 'health').AbsoluteUri, 'https://127.0.0.1/health')) {
        $health = Get-EvEJSLocalJson $probe
        $healthPolicy = Get-EvEJSExactJsonProperty $health 'offlinePolicy'
        if ($null -eq $healthPolicy) {
            throw 'Proxy policy gate: restart the current EveJS server; offline policy status is missing.'
        }
        $offline = $healthPolicy.Value
        foreach ($key in @('version', 'proxyForwarding', 'clientFeatureFlags', 'clientFeatureFlagValues')) {
            if ($null -eq (Get-EvEJSExactJsonProperty $offline $key)) {
                throw "Proxy policy gate: /health is missing $key. Restart the current EveJS server."
            }
        }
        if (($offline.version -isnot [int] -and $offline.version -isnot [long]) -or $offline.version -ne 4 -or
            $offline.proxyForwarding -isnot [string] -or $offline.proxyForwarding -cne 'disabled' -or
            $offline.clientFeatureFlags -isnot [string] -or $offline.clientFeatureFlags -cne 'local-supported-features') {
            throw 'Proxy policy gate: restart the current EveJS server with forwarding disabled and the supported local UI flags enabled.'
        }
        # Client build 3724492 reads no achievement or character-title flag (both features are always on),
        # so the one flag every server must serve is Aura guidance. The other flags EveJS may serve follow
        # the Tranquility 24.02 profile (doc/TQ_CLIENT_FLAGS_24_02.md). Any other name means a stale or altered
        # server (an older server still serves the achievement and character-title flags). Each served value
        # must have the type below: the boolean true, or for the market sales tax a number in percent.
        $requiredFlags = @('eve_ag_guidance_enabled')
        $booleanFlags = @(
            'eve_ag_guidance_enabled',
            'academy_ships_enabled', 'academy_ships_tutorial_enabled',
            'default-overview-offer-update',
            'pathfinder-custom-color-themes-available', 'pathfinder-new-font-size-options-available',
            'enforcer_diminishing_blinks')
        $numberFlags = @('market-transaction-tax')
        $flags = $offline.clientFeatureFlagValues
        if ($flags -isnot [pscustomobject]) {
            throw 'Proxy policy gate: expected the local Aura guidance flag (and optionally the other supported local flags).'
        }
        foreach ($served in @($flags.PSObject.Properties)) {
            if (($booleanFlags + $numberFlags) -cnotcontains $served.Name) {
                throw "Proxy policy gate: unexpected local flag $($served.Name). Restart the current EveJS server."
            }
            if ($numberFlags -ccontains $served.Name) {
                # Windows PowerShell 5.1 reads a JSON fraction as [decimal]; PowerShell 7 reads it as [double].
                $isNumber = $served.Value -is [double] -or $served.Value -is [decimal] -or $served.Value -is [int] -or $served.Value -is [long]
                if (-not $isNumber -or [double]::IsNaN([double]$served.Value) -or $served.Value -le 0 -or $served.Value -gt 100) {
                    throw "Proxy policy gate: invalid local flag $($served.Name). Restart the current EveJS server."
                }
            } elseif ($served.Value -isnot [bool] -or $served.Value -ne $true) {
                throw "Proxy policy gate: invalid local flag $($served.Name). Restart the current EveJS server."
            }
        }
        foreach ($flag in $requiredFlags) {
            if ($null -eq (Get-EvEJSExactJsonProperty $flags $flag)) {
                throw "Proxy policy gate: missing local flag $flag. Restart the current EveJS server."
            }
        }
    }
    Write-Host 'Offline server gate passed: forwarding disabled, supported local UI flags enabled, shared gateway TLS verified.'

}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        if (-not $RepoRoot) { $RepoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..')) }
        Assert-EvEJSOfflineServer -Url $ProxyUrl -Root $RepoRoot
        exit 0
    } catch {
        Write-Host "[Offline server gate] $($_.Exception.Message)"
        Write-Host 'Check the named policy gate, local HTTPS listener, and certificate setup; then restart the server and run Play again.'
        exit 1
    }
}
