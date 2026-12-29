# LU 1.0.3: a new world, and moving your 1.0.2 world
Windows has been tried on one test PC, and nobody has played the game there yet. Move your world only with a copy of your old folder. The release page says what we have tried ourselves.

Never unpack 1.0.3 over your 1.0.2 folder, and never run UpdateEveJS.bat or "Update from ZIP" on it. If you did: LU refuses to start. Your save is unchanged, but programs and some settings files are overwritten. If LU then names "migrate", do not run it: go back to your copy and use move-world, or ask us. The Linux Setup's "Update" refuses a 1.0.2 folder and changes nothing.

**Three rules**
1. Your own LU folder stays untouched. Test only in new folders and with copies.
2. Never run two LU servers at the same time.
3. Keep it on your PC: do not open ports in your router. If Windows asks to let `node.exe` or `market-server.exe` through the firewall, press **Cancel**.

## What you need
- Windows 10 or 11 (64-bit), 16 GB RAM, about 60 GB free space. For Linux see the end of this page.
- Node.js 26 (26.13.1 or newer) and Python 3.10 or newer (64-bit). Setup checks both.
- Your own copy of the EVE client, build 3724492: the whole folder, with `ResFiles`. The number is in `tq\start.ini`. Never the one you play live on.
- Nothing in the download is signed, so Windows asks first. Mostly it is the window "Open File - Security Warning": press **Run**. It comes at `SetupEveJSGui.bat` and at `StartServer.bat`, every time while "Always ask before opening this file" stays ticked. If it says "Windows protected your PC" instead: **More info**, **Run anyway**. If a virus scanner blocks `market-server.exe`, see "The market program is blocked" below.
- Windows 11 only: look at Windows Security, App & browser control, **Smart App Control**. If it is **On**, LU may not run: Windows blocks the setup and start files of the download, with no **Run anyway**, and it can block our unsigned market program, sometimes only later, even after it has run. **Unblock** in the properties of the ZIP is not enough. That alone does not mean a virus was found. Leave it on, do not use LU on that PC, and tell us.
- No Rust and no Git: the download brings a ready-built market program. (If the regional format of your Windows is Albanian, Frisian, Hawaiian, Latvian, Lithuanian, Mapuche, Uyghur or Vietnamese, it is built on your PC, and that needs Rust: `tools\InstallRustForMarket.bat`.)

## Test 1: a new world
1. Unpack `LU-261229.3-windows.zip` into a new folder, for example `D:\LU Test`.
2. Open the folder `LU-261229.3` inside it and run `SetupEveJSGui.bat`. For 10 to 15 seconds nothing is shown. The setup window then starts with two red "Blocked" lines: the one about Docker goes away with Native Windows, the one about the EVE client copy when you have chosen it. Under "Backend" choose **Native Windows** (not Docker). Leave **Play on this PC** and **No standalone market** (LU brings its own). Choose your client copy with **Browse...**.
3. Press **Check this PC**, then **Install**, and **OK** when it asks about the client copy. If Windows asks about a certificate, answer **Yes**. It downloads game data and can take 15 minutes or more. At the end its bright button is **Start server + Play** and it says "Choose 2 (Server + Play)": do not use that for this test, press **Close**.
4. Run `StartServer.bat`, choice 1, and wait for "EveJS Elysian is running!" in the server window. The first start takes longest, 15 minutes or more is normal.
   - "shutdown flush - writing ... dirty table(s)" in the middle of the start is normal. Nothing is stopping: wait.
   - On the first start on a slow PC lines with "Start-up before logins stopped" and "STARTUP_SAVE_PENDING" can follow right after it. That is no error: wait until they stop, then log in.
5. Leave the server running and start `Play.bat`. It also opens a page in your browser, the LU Monitor; that is normal. Make a character and play as you normally would: undock, warp to a belt, mine a little, dock, run one mission, buy and sell one thing, open the LU Corp window (its button is in the bar on the left of the game).
6. Close the game. Click into the server window (title "npm" or "npm start", or a tab "LU Server" if you have Windows Terminal), press Ctrl+C once and wait: after a clean stop it closes by itself. Do not close it with the X, the window's or the tab's: that is like pulling the plug, and the last moments may be missing. The same goes for signing out, restarting or shutting down your PC: stop LU first. If you closed the window with the X while other Terminal windows were open, LU can go on running without a window: a new start then waits about two minutes and says that the world is active in another instance. Close all other Terminal windows too: that ends LU as well. If that does not help: Ctrl+Shift+Esc, search for node, choose Node.js JavaScript Runtime, End task. This also ends other Node programs on your PC. Then start LU once and wait: like after a crash, the world is checked by itself. Pressed Ctrl+C while it was still loading? Then it shows "Server exited with code -1073741510", and after a key it asks "Terminate batch job (Y/N)?": that is normal, answer Y. The same question can also appear while a loaded server is stopping: that is normal too, wait until no new lines appear for half a minute, then answer Y (most times you see "shutdown flush complete"; a server with nothing left to save does not print it). If it stays open with "Server exited with code" and any other number, send us a picture. Then close the market window (title: the path of `market-server.exe`, or a tab "LU Market"), with Ctrl+C or the X. If you ended it in Task Manager instead, wait up to 10 minutes at the next start: it starts by itself.
7. Run `StartServer.bat` and `Play.bat` again; the market starts by itself. Is everything still there?
   - If the market was cut off the last time (PC restarted or lost power while it ran), it can take up to 10 minutes until it starts. Red "living economy is STALLED" lines can show in the server window meanwhile; they stop when the market is back.

## Test 2: a copy of your LU 1.0.2 world
1. Close the game, the server and the market. **Copy your whole LU 1.0.2 folder.** Use only that copy.
2. Note your ISK, your ships and one or two market orders.
3. Do steps 1 to 3 of Test 1 again in **another** new folder. Do not start its server yet.
4. In that new `LU-261229.3` folder type `cmd` in the address bar, press Enter, and run:
   `node tools/lu-update.js move-world --from "D:\path to\copy of LU 1.0.2"`
   (no `\` before the last quote). It shows what it will do and how long it takes. Answer `y` and wait for "Done: your world is in the new folder." If it stops, run the same line again; do not start either folder in between.
5. Start the server once with `StartServer.bat`, choice 1. Do not log in yet. Wait for "EveJS Elysian is running!" and then for a line with **TIDI autoscaler**, mostly 1 to 3 minutes later. The window can stand still before it, on a very slow PC for several minutes and more than once: LU is checking your moved world. Let it run.
   - Only if "The updated world is not checked yet" stands above the TIDI line: your PC needs longer. Wait for "the updated world is checked and ready". There is no time limit. It can stand still once more after that: stop it only when new lines appear again.
   - If the server stops by itself with "[LU update] Stopping.", change nothing and send us a picture.
6. Stop the server the normal way (step 6 of Test 1).
7. In the same command window run `node tools/lu-update.js confirm-update`. It takes a few minutes, wait. It must say "Update confirmed." If it says "has not published verified NPC readiness", the server was stopped too early. Nothing is lost: do steps 5 and 6 again.
8. Start again and play. ISK, ships and orders as before?

**Back to your normal world:** if it uses the same client copy, open your own LU folder, type `cmd` in the address bar, press Enter and run `SetupEveJS.bat -Only certs,client-offline` once. Otherwise the game cannot connect. On Linux the launcher does this by itself.

## The market program is blocked
You see "Living Universe market startup failed" when you start, or "The new folder's market program is not built" when you move a world. Leave the virus scanner on and tell us which one it was. That alone is a useful result. To go on:
1. Delete `market-server.exe` in `externalservices\market-server\target\release`, if it is still there.
2. Run `tools\InstallRustForMarket.bat` once. It is a big download.
3. In Test 1 run `StartServer.bat` again. **In Test 2 run the move command again, not `StartServer.bat`**, unless the move already said "Done": a folder that was started first can no longer take a world. LU then builds the program on your PC at the next start, which takes some minutes.

## Linux
You need Steam with a Proton version installed, `zstd`, and the EveJS Linux Setup v1.24.3. It brings Node, offers to install Rust if it is missing, and builds the market program. If your PC has no C++ compiler, it offers to install one with your system's package manager and asks for your password: answer **Yes**, otherwise it stops. It does not work with LU on SteamOS (Steam Deck) yet.

**Test 1:**
1. Make a new empty folder.
2. Open a terminal in the unpacked Setup folder and run `./install-evejs-linux.sh --mode lu-install --lu-tag v261229.3`. Choose "EveJS + Living Universe combined", the LU Standard Market, your client copy and the new empty folder. Answer **No** to "Sandbox options" and to "Launch EveJS now?". For the rest take the first choice or **Yes**.
3. Start `./evejs-linux-launcher.sh` in the new folder. It starts the market, the server and the game. It may ask for your password once, to open a local port.
4. The first start is slow. "Game server did not reach full readiness" and "[STARTUP STOPPED] One required stage failed" are normal then: keep the launcher open, wait for "EveJS Elysian is running!" in the server window, then choose **3** to start the game. If the launcher then says "Gateway is not healthy", wait half a minute and choose **3** again.
5. Play as in step 5 of Test 1 above. To stop, press **Q** in the launcher: it closes the game, the server and the market in the right order. It must say "game server stopped gracefully". If it says "did not exit within 30s", write that in your report.
6. Start it again. Is everything still there?

**Test 2:**
1. Close everything, copy your whole LU 1.0.2 folder and note your ISK, ships and orders.
2. Do steps 1 and 2 of Test 1 again with **another** new folder. Do not start it yet.
3. Open a terminal in that new folder:
   `node tools/lu-update.js move-world --from "/path/to/copy of LU 1.0.2"`
   Answer `y` and wait for "Done: your world is in the new folder." If `node` is not found, type `~/.local/share/evejs-linux/node26/bin/node` in its place.
4. Start `./evejs-linux-launcher.sh` once. "Game server did not reach full readiness" and "[STARTUP STOPPED] One required stage failed" are normal here; keep the launcher open. If the game opens, do not log in. In the server window wait for "EveJS Elysian is running!" and then for a line with **TIDI autoscaler**, mostly 1 to 3 minutes later. Only if "The updated world is not checked yet" stands above it, wait for "the updated world is checked and ready". It can stand still once more after that: stop it only when new lines appear again. Then press **Q**.
5. In the same terminal: `node tools/lu-update.js confirm-update`. It takes a few minutes, wait. It must say "Update confirmed." If it says "has not published verified NPC readiness", do step 4 again.
6. Start again and play. ISK, ships and orders as before?

## Tell us (copy and fill in)
- LU version (in `config/lu-version.json`):
- Windows or Linux, which version:
- RAM, and SSD or hard disk:
- Test 1 worked: yes / no, stopped at step:
- Test 2 worked: yes / no / not done, stopped at step:
- Minutes until the server was ready:
- Freezes or anything strange:

For a problem, add a picture of the window with the last lines. Never send your save, passwords or account names. Your Windows user name can be in folder paths: cover it.
