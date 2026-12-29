# Troubleshooting

This is the calm "something is being annoying" guide.

## Start Here First

Open `SetupEveJSGui.bat`, select your backend and **Play on this PC**, then
review **Check this PC**. Use the action beside a failed check and select
**Recheck**. If installation fails, use **Open log** for the full output.

Before launching the client, confirm the backend is healthy. For Native
Terminal, start it from the wizard or with `StartServer.bat`. For Docker,
check `docker compose ps`.

## Problem: The Setup Wizard Cannot Find My Game

Usually this means one of these happened:

- you picked the wrong folder
- you picked your live EVE install instead of a copied one
- you picked a launcher folder instead of the actual copied client folder

Best fix:

1. Open `SetupEveJSGui.bat` and choose **Play on this PC**.
2. Use **Browse for client copy** to select the complete copied shared cache.
3. Select **Recheck** and confirm the client build and cache pass.

## Problem: Play.bat Says Setup Is Still Needed

This usually means one of the required setup pieces is still missing.

Best fix:

1. Close the client. If the native server is running, stop it before rerunning setup.
2. Open `SetupEveJSGui.bat`, select your backend and **Play on this PC**, and
   select **Install** after the checks pass.
3. Choose **Play** for Docker or **Start server + Play** for Native Windows.

## Problem: The Game Opens But Will Not Log In

Check these:

1. Is the selected backend running and healthy?
2. Did the wizard finish the client patching and certificate steps under
   **Play on this PC**?
3. Did the game database finish initializing?

Close the client and use the backend's [daily launch instructions](LAUNCHERS.md#first-setup-and-daily-play). If the client reports a setup error, rerun the wizard.

## Problem: Database Generation Failed

`StartServer.bat` runs `tools\DatabaseCreator\CreateDatabase.bat` automatically when `_local\gameStore\manifest.json` is missing.

Check these:

1. Node.js 26 LTS (26.13.1 or later) and npm are available in the terminal.
2. your internet connection can download the public EVE SDE
3. the repo path is not read-only
4. there is enough free disk space for the SDE download and generated database

To retry from scratch, run:

```text
tools\DatabaseCreator\CreateDatabase.bat /force
```

## Problem: Windows Blocked A Setup Step

Try this:

1. Open the wizard's log and identify the blocked step.
2. For patch errors, close the game and check that your copied client folder
   is writable by your Windows account.
3. For the optional firewall rules or market build tools, respond to the
   Windows elevation prompt when the selected tool requests it.
4. Return to the wizard and select **Retry**.

## Problem: Windows Blocks A File, Or The Market Does Not Start

With **Smart App Control** On (Windows Security > App & browser control >
Smart App Control), Windows 11 blocks files Living Universe needs: "Smart App
Control blocked a file that may be unsafe", or "... was blocked by your
organization's Device Guard policy." LU may not run on such a PC: leave Smart
App Control on and tell us. More in the
[install guide](../docs/living-universe/guide/71-install-and-updates.md#windows-11-check-smart-app-control-first).

## Problem: The Optional Market Looks Empty

Check these in order:

1. did `BuildMarketSeed.bat` finish successfully?
2. is `StartMarketServer.bat` running?
3. did you reseed and forget to restart the market server?

If in doubt:

1. run `BuildMarketSeed.bat`
2. choose `v1 - Synthetic starter market`, then `Jita + New Caldari`
3. start `StartMarketServer.bat` again

## Problem: The Config Editor Will Not Open

Try:

1. run `tools\ConfigEditor\OpenServerConfig.bat` again
2. allow PowerShell if Windows prompts you

If it still closes instantly, keep the error window open and read the first error line.

## Problem: The Store Editor Will Not Open

`tools\NewEdenStoreEditor\StartStoreEditor.bat` needs Python 3.

If it says Python is missing:

1. install Python 3
2. run the same launcher again

## Sending The Team An Error Report

If you are stuck, or something crashed, send us a report bundle instead of
screenshots. Run:

```text
tools\ErrorReport\ErrorReport.bat
```

It asks one optional question ("describe what happened"), then packs your
most recent server logs, crash reports, settings, and version numbers into a
single zip file like `EveJS-ErrorReport_v0.12.4.1_2026-08-06_153045.zip` and
shows it to you in Explorer.

Upload that zip to the Discord bug channel with a sentence about what you were
doing. That one file usually answers every question we would have asked.

Good to know:

- it works for Docker installs too, even when the server container crashed
- it never includes certificates, keys, or your game database
- it does include your logs and settings, which contain your character names
  and folder paths — look inside the zip first if that concerns you

## The Fast Recovery Path

If you just want to get back in quickly:

1. Close the client and stop the native server if it is running.
2. Open `SetupEveJSGui.bat`, select your backend and **Play on this PC**, and
   complete the setup checks and installation.
3. Choose **Play** for Docker or **Start server + Play** for Native Windows.

## More Guides

- [PAUSE_PROFILING.md](PAUSE_PROFILING.md): capture multi-second login, jump and warp pauses
- [SETUP.md](SETUP.md)
- [LAUNCHERS.md](LAUNCHERS.md)
- [MARKET_SETUP.md](MARKET_SETUP.md)
- [TOOLS.md](TOOLS.md)
