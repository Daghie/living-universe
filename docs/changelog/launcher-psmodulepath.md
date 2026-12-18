# Launchers clear PSModulePath before calling PowerShell

`3f97c08`, 2026-08-23. `StartServer.bat`, `Play.bat`, `PlayDebug.bat`.

## What was wrong

Starting a `.bat` from a PowerShell 7 terminal broke the certificate step and the market build
stamp. From cmd.exe or Explorer the same launcher worked.

cmd passes `PSModulePath` through untouched, so a launcher started from a PowerShell 7 terminal
handed Windows PowerShell the Core module directories. Windows PowerShell then autoloaded a Core
module manifest whose assembly it cannot load, and the cmdlet it was supposed to provide simply
disappeared. No error, no exception. `Get-FileHash` and `Get-PfxCertificate` were both casualties,
which is the certificate step and the sources stamp that `EnsureMarketServer.ps1` compares against.

## What it does now

Each launcher clears `PSModulePath` before invoking PowerShell, so the host computes its own
default module path.

Worth remembering when adding a launcher: the failure mode is a missing cmdlet, not an error
message, so it looks like a script bug rather than an environment one.
