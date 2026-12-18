function Get-EvEJSNodeStatus {
  $ErrorActionPreference = 'Continue'
  $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $install = 'Use the Windows Installer (.msi) for Node.js 26 LTS from https://nodejs.org/en/download, then reopen the wizard or terminal.'
  if (-not $node) { return @{ Ok = $false; Detail = "Node.js is missing. $install" } }
  $version = & $node.Source --version 2>$null
  if ($LASTEXITCODE -ne 0 -or "$version" -notmatch '^v26\.\d+\.\d+$' -or [version]("$version".Substring(1)) -lt [version]'26.13.1') {
    return @{ Ok = $false; Detail = "Found Node.js '$version'. Setup requires Node.js 26 LTS (26.13.1 or later). $install" }
  }
  if (-not $npm) { return @{ Ok = $false; Detail = "npm is missing. $install" } }
  $npmVersion = & $npm.Source --version 2>$null
  if ($LASTEXITCODE -ne 0 -or "$npmVersion" -notmatch '^\d+\.\d+\.\d+') {
    return @{ Ok = $false; Detail = "npm.cmd could not report a version. $install" }
  }
  return @{ Ok = $true; Detail = "Node.js $version, npm $npmVersion" }
}

if ($MyInvocation.InvocationName -ne '.') {
  $status = Get-EvEJSNodeStatus
  if (-not $status.Ok) {
    Write-Host "  [ERROR] $($status.Detail)" -ForegroundColor Red
    exit 1
  }
}
